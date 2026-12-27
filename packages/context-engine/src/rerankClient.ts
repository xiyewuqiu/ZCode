import type { ContextRerankSettings, ContextRerankTestResult } from "@zcode/shared";
import type { ContextRerankHit, ContextRerankProvider } from "./contract.js";
import {
  httpModelKey,
  readErrorSummary,
  sanitizeContextTextInput,
  withModelTimeout,
  type HttpProviderNetworkOptions,
} from "./embeddingClient.js";

const DEFAULT_RERANK_TIMEOUT_MS = 12_000;
const MAX_RERANK_QUERY_CHARS = 8_000;
const MAX_RERANK_DOC_CHARS = 8_000;

/**
 * 构建基于标准 `/v1/rerank`（Cohere / Jina / vLLM / BGE 兼容格式）的交叉重排提供方。
 * 仅使用受控 HTTP 请求与超时取消信号，API Key 由调用方从安全凭据库传入。
 */
export function createHttpRerankProvider(
  settings: ContextRerankSettings | null | undefined,
  apiKey?: string,
  networkOptions?: HttpProviderNetworkOptions,
): ContextRerankProvider | null {
  if (!settings || !settings.enabled) return null;
  const endpoint = resolveRerankEndpoint(settings.baseUrl);
  const model = settings.model.trim();
  if (!endpoint || !model) return null;

  const trimmedKey = apiKey?.trim() || undefined;
  const fetchImpl = networkOptions?.fetch ?? globalThis.fetch;
  const defaultTopN =
    typeof settings.topN === "number" && Number.isFinite(settings.topN) && settings.topN >= 1
      ? Math.min(100, Math.floor(settings.topN))
      : undefined;

  return {
    modelKey: httpModelKey("rerank", endpoint, model),
    ...(defaultTopN !== undefined ? { defaultTopN } : {}),
    async rerank(query, documents, topN, signal) {
      signal?.throwIfAborted();
      const safeQuery = sanitizeContextTextInput(query, MAX_RERANK_QUERY_CHARS).trim();
      if (!safeQuery || documents.length === 0) return [];
      const originalIndices: number[] = [];
      const nonEmptyDocs: string[] = [];
      // 原文非空不代表截断后仍有正文（例如超长前导空格）。过滤后必须还原原始候选下标。
      for (let i = 0; i < documents.length; i += 1) {
        const safeDoc = sanitizeContextTextInput(documents[i] ?? "", MAX_RERANK_DOC_CHARS);
        if (safeDoc.trim()) {
          originalIndices.push(i);
          nonEmptyDocs.push(safeDoc);
        }
      }
      if (nonEmptyDocs.length === 0) return [];
      // 过滤空文档后再裁剪 top_n（1..documents.length），避免网关报 400 invalid_top_n / invalid_documents。
      // NaN 序列化后会变成 null，网关拿到的就不再是合法的 top_n。
      const boundedTopN = Math.max(1, Math.min(nonEmptyDocs.length, Math.floor(topN) || 1));
      const hits = await withModelTimeout(DEFAULT_RERANK_TIMEOUT_MS, signal, (requestSignal) =>
        callRerankEndpoint({
          endpoint,
          model,
          query: safeQuery,
          documents: nonEmptyDocs,
          topN: boundedTopN,
          apiKey: trimmedKey,
          signal: requestSignal,
          fetchImpl,
        }),
      );
      signal?.throwIfAborted();
      return hits.map(({ index, score }) => ({ index: originalIndices[index]!, score }));
    },
  };
}

export async function testRerankProviderConnection(
  settings: ContextRerankSettings,
  apiKey?: string,
  networkOptions?: HttpProviderNetworkOptions,
): Promise<ContextRerankTestResult> {
  const startedAt = Date.now();
  const endpoint = resolveRerankEndpoint(settings.baseUrl);
  const model = settings.model.trim();
  if (!endpoint || !model) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: "Base URL and rerank model name are required",
    };
  }

  const probe = createHttpRerankProvider(
    { ...settings, enabled: true, model },
    apiKey,
    networkOptions,
  );
  if (!probe) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: "Invalid rerank endpoint URL (must use http:// or https://)",
    };
  }

  try {
    const hits = await probe.rerank(
      "Verify user session cookie authentication",
      [
        "export function verifySessionCookie(token: string): boolean { return token.startsWith('sid_'); }",
        "export function formatCurrency(amount: number): string { return amount.toFixed(2); }",
      ],
      2,
    );
    const first = hits[0];
    if (!first || !Number.isFinite(first.score)) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: "Rerank endpoint returned empty results",
      };
    }
    return {
      ok: true,
      topScore: Number(first.score.toFixed(6)),
      latencyMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function assertRerankCount(hits: readonly unknown[], poolSize: number): void {
  if (!Array.isArray(hits) || hits.length > poolSize) {
    throw new Error("Rerank response has an unexpected result count");
  }
}

// HTTP 和自定义 provider 走相同校验；在修改 RRF 分数前拒绝整批异常响应，
// 避免小数索引被截断、重复覆盖同一候选，或无效分数污染整组归一化。
export function validateRerankHits(hits: readonly ContextRerankHit[], poolSize: number): void {
  assertRerankCount(hits, poolSize);
  const seen = new Set<number>();
  for (const { index, score } of hits) {
    if (!Number.isInteger(index) || index < 0 || index >= poolSize || seen.has(index)) {
      throw new Error("Rerank response contains an invalid or duplicate index");
    }
    if (!Number.isFinite(score)) throw new Error("Rerank response contains an invalid score");
    seen.add(index);
  }
}

// 有些网关忽略 top_n 返回全量。先校验整批，再统一按预算取分数最高的结果；
// 复制出稳定的数值快照，避免精排回写到一半才读到非法项或改动 provider 的数组。
export function selectRerankHits(
  hits: readonly ContextRerankHit[],
  poolSize: number,
  topN: number,
): ContextRerankHit[] {
  assertRerankCount(hits, poolSize);
  const ranked = hits.map(({ index, score }) => ({ index, score }));
  validateRerankHits(ranked, poolSize);
  ranked.sort((a, b) => b.score - a.score || a.index - b.index);
  return ranked.slice(0, topN);
}

function resolveRerankEndpoint(rawBaseUrl: string): string | null {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/u, "");
  if (!/^https?:\/\/[^/\s]+/i.test(trimmed)) return null;
  if (trimmed.endsWith("/rerank")) return trimmed;
  if (trimmed.endsWith("/v1")) return `${trimmed}/rerank`;
  return `${trimmed}/v1/rerank`;
}

async function callRerankEndpoint(input: {
  endpoint: string;
  model: string;
  query: string;
  documents: readonly string[];
  topN: number;
  apiKey?: string;
  signal: AbortSignal;
  fetchImpl: typeof globalThis.fetch;
}): Promise<ContextRerankHit[]> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (input.apiKey) headers.Authorization = `Bearer ${input.apiKey}`;

  const res = await input.fetchImpl(input.endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: input.model,
      query: input.query,
      documents: input.documents,
      top_n: input.topN,
      return_documents: false,
    }),
    signal: input.signal,
  });
  input.signal.throwIfAborted();
  if (!res.ok) throw new Error(await readErrorSummary(res));
  const payload = (await res.json()) as { results?: unknown; data?: unknown; error?: unknown } | null;
  input.signal.throwIfAborted();
  // 部分网关用 HTTP 200 包装错误；只有明确返回的空数组是零命中。主字段损坏时不能借 data 抹掉错误。
  if (!payload || typeof payload !== "object" || payload.error) {
    throw new Error("Rerank endpoint returned an invalid or failed response");
  }
  const rawList = payload.results === undefined ? payload.data : payload.results;
  if (!Array.isArray(rawList)) throw new Error("Rerank response missing `results` array");
  // 先挡住超出文档总量的响应，避免为无效数据再分配整批对象。
  assertRerankCount(rawList, input.documents.length);
  const hits = rawList.map((item): ContextRerankHit => {
    const rec = item as { index: number; relevance_score?: number; score: number };
    return { index: rec.index, score: rec.relevance_score ?? rec.score };
  });
  return selectRerankHits(hits, input.documents.length, input.topN);
}

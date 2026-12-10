import type { ContextRerankSettings, ContextRerankTestResult } from "@zcode/shared";
import type { ContextRerankHit, ContextRerankProvider } from "./contract.js";
import {
  sanitizeContextTextInput,
  type HttpProviderNetworkOptions,
} from "./embeddingClient.js";

const DEFAULT_RERANK_TIMEOUT_MS = 12_000;
const TEST_RERANK_TIMEOUT_MS = 12_000;
const MAX_ERROR_BODY_CHARS = 240;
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
    typeof settings.topN === "number" && Number.isFinite(settings.topN) && settings.topN > 0
      ? Math.min(100, Math.floor(settings.topN))
      : undefined;

  return {
    modelKey: `rerank:${endpoint}:${model}`,
    ...(defaultTopN !== undefined ? { defaultTopN } : {}),
    async rerank(query, documents, topN, signal) {
      const safeQuery = sanitizeContextTextInput(query, MAX_RERANK_QUERY_CHARS).trim();
      if (!safeQuery || documents.length === 0) return [];
      const originalIndices: number[] = [];
      const nonEmptyDocs: string[] = [];
      for (let i = 0; i < documents.length; i += 1) {
        const safeDoc = sanitizeContextTextInput(documents[i] ?? "", MAX_RERANK_DOC_CHARS);
        if (safeDoc.length > 0) {
          originalIndices.push(i);
          nonEmptyDocs.push(safeDoc);
        }
      }
      if (nonEmptyDocs.length === 0) return [];
      // 过滤空文档后再裁剪 top_n（1..documents.length），避免网关报 400 invalid_top_n / invalid_documents。
      const boundedTopN = Math.max(1, Math.min(nonEmptyDocs.length, Math.floor(topN)));
      const hits = await callRerankEndpoint({
        endpoint,
        model,
        query: safeQuery,
        documents: nonEmptyDocs,
        topN: boundedTopN,
        apiKey: trimmedKey,
        timeoutMs: DEFAULT_RERANK_TIMEOUT_MS,
        signal,
        fetchImpl,
      });
      return hits
        .map((hit) => {
          const originalIdx = originalIndices[hit.index];
          return originalIdx === undefined ? null : { index: originalIdx, score: hit.score };
        })
        .filter((item): item is ContextRerankHit => item !== null);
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

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TEST_RERANK_TIMEOUT_MS);
  try {
    const hits = await probe.rerank(
      "Verify user session cookie authentication",
      [
        "export function verifySessionCookie(token: string): boolean { return token.startsWith('sid_'); }",
        "export function formatCurrency(amount: number): string { return amount.toFixed(2); }",
      ],
      2,
      controller.signal,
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
  } finally {
    clearTimeout(timer);
  }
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
  timeoutMs: number;
  signal?: AbortSignal;
  fetchImpl: typeof globalThis.fetch;
}): Promise<ContextRerankHit[]> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (input.signal) {
    if (input.signal.aborted) {
      controller.abort();
    } else {
      input.signal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (input.apiKey) {
    headers.Authorization = `Bearer ${input.apiKey}`;
  }

  try {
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
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(await readErrorSummary(res));
    }
    const payload = (await res.json()) as {
      results?: unknown;
      data?: unknown;
    };
    const rawList = Array.isArray(payload.results)
      ? payload.results
      : Array.isArray(payload.data)
        ? payload.data
        : null;
    if (!rawList) {
      throw new Error("Rerank response missing `results` array");
    }

    const hits: ContextRerankHit[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== "object") continue;
      const rec = item as {
        index?: unknown;
        relevance_score?: unknown;
        score?: unknown;
      };
      const index = typeof rec.index === "number" ? Math.floor(rec.index) : -1;
      const score =
        typeof rec.relevance_score === "number"
          ? rec.relevance_score
          : typeof rec.score === "number"
            ? rec.score
            : Number.NaN;
      if (index < 0 || index >= input.documents.length || !Number.isFinite(score)) {
        continue;
      }
      hits.push({ index, score });
    }
    hits.sort((a, b) => b.score - a.score || a.index - b.index);
    return hits.slice(0, input.topN);
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onParentAbort);
  }
}

async function readErrorSummary(res: Response): Promise<string> {
  try {
    const body = (await res.text()).trim();
    if (!body) return `HTTP ${res.status} ${res.statusText}`;
    const compact = body.replace(/\s+/gu, " ");
    return `HTTP ${res.status}: ${
      compact.length > MAX_ERROR_BODY_CHARS
        ? `${compact.slice(0, MAX_ERROR_BODY_CHARS)}...`
        : compact
    }`;
  } catch {
    return `HTTP ${res.status} ${res.statusText}`;
  }
}

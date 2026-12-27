import { createHash } from "node:crypto";
import { isFloat32Array } from "node:util/types";
import type { ContextEmbeddingSettings, ContextEmbeddingTestResult } from "@zcode/shared";
import type { ContextEmbeddingProvider } from "./contract.js";

const DEFAULT_EMBED_TIMEOUT_MS = 25_000;
const TEST_EMBED_TIMEOUT_MS = 15_000;
const MAX_ERROR_BODY_CHARS = 240;
const MAX_CLIENT_EMBED_CHARS = 18_000;
const MAX_CHUNK_EMBED_CHARS = 12_000;
const MAX_BATCH_EMBED_CHARS = 64_000;

/** 后台切片和前台草稿遵守同一字符上限，按原始项回填，过滤空项不能移动对应关系。 */
export function packEmbeddingBatches<T>(
  items: readonly T[],
  getText: (item: T) => string,
  maxItems: number,
): Array<Array<{ item: T; text: string }>> {
  const batches: Array<Array<{ item: T; text: string }>> = [];
  let current: Array<{ item: T; text: string }> = [];
  let chars = 0;
  for (const item of items) {
    const text = getText(item);
    if (!text) continue;
    if (current.length && (current.length >= maxItems || chars + text.length > MAX_BATCH_EMBED_CHARS)) {
      batches.push(current);
      current = [];
      chars = 0;
    }
    current.push({ item, text });
    chars += text.length;
  }
  if (current.length) batches.push(current);
  return batches;
}

/** 剥离空字节并按 UTF-16 代理对安全边界截断，防止网关报 400 invalid_input/input_too_long。 */
export function sanitizeContextTextInput(raw: string, maxChars: number): string {
  const cleaned = raw.replaceAll("\u0000", " ");
  if (!cleaned.trim()) return "";
  if (cleaned.length <= maxChars) return cleaned;
  let end = maxChars;
  if (end > 0) {
    const code = cleaned.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return cleaned.slice(0, end);
}

export interface HttpProviderNetworkOptions {
  fetch?: typeof globalThis.fetch;
}

// URL 与模型名都可能含冒号，拼接会把不同路由映射到同一个缓存键。只落盘带版本的
// 结构化摘要，不持久化网关地址；凭据轮换只撤销在途请求，不改变向量空间。
export function httpModelKey(provider: string, endpoint: string, model: string, dimensions?: number): string {
  const digest = createHash("sha256").update(JSON.stringify([provider, endpoint, model, dimensions])).digest("hex");
  return `${provider}:v2:${digest}`;
}

// 与 chunker 的 contentHash 同源：缓存只认路径 + 正文。导入、文件摘要和外围符号会在
// 切片未变化时独立更新，不能混进该键对应的输入；文件上下文由文件向量与精排单独融合。
export function chunkEmbeddingText(filePath: string, content: string): string {
  return sanitizeContextTextInput(`File: ${filePath}\n${content}`, MAX_CHUNK_EMBED_CHARS);
}

/**
 * 构建可插拔量化语义向量提供方（Ollama 本地或任意 OpenAI 兼容 `/v1/embeddings`）。
 * 仅使用标准 HTTP `fetch` 与受控超时/取消信号，API Key 由调用方从安全凭据库传入。
 */
export function createHttpEmbeddingProvider(
  settings: ContextEmbeddingSettings | null | undefined,
  apiKey?: string,
  networkOptions?: HttpProviderNetworkOptions,
): ContextEmbeddingProvider | null {
  if (!settings || !settings.enabled) return null;
  const baseUrl = normalizeBaseUrl(settings.baseUrl);
  const model = settings.model.trim();
  if (!baseUrl || !model) return null;

  const trimmedKey = apiKey?.trim() || undefined;
  const fetchImpl = networkOptions?.fetch ?? globalThis.fetch;
  // 请求路由和 modelKey 必须来自同一份配置快照，不能在热更新后沿用旧键调用新渠道。
  const { provider, dimensions } = settings;
  if (provider !== "ollama" && provider !== "openai-compatible") return null;
  if (dimensions !== undefined && (!Number.isSafeInteger(dimensions) || dimensions <= 0)) return null;
  // 完整 endpoint 与服务根都可以填写。先归一化再构造请求与键，避免 404 时拼出 /api/embed/api/embeddings。
  const endpoint = provider === "ollama"
    ? baseUrl.replace(/\/api\/embed(?:dings)?$/u, "")
    : resolveOpenAiEndpoint(baseUrl);
  let useLegacyOllamaEndpoint = provider === "ollama" && baseUrl.endsWith("/api/embeddings");
  const modelKey = httpModelKey(provider, endpoint, model, dimensions);

  return {
    modelKey,
    ...(dimensions !== undefined ? { dimensions } : {}),
    async embed(texts, _inputType, signal) {
      signal?.throwIfAborted();
      if (texts.length === 0) return [];
      const nonEmptyIndices: number[] = [];
      const nonEmptyTexts: string[] = [];
      for (let i = 0; i < texts.length; i += 1) {
        const sanitized = sanitizeContextTextInput(texts[i] ?? "", MAX_CLIENT_EMBED_CHARS);
        // 截断后可能只剩前导空格，仍需保留原输入槽位，不能把整批送去触发 400。
        if (sanitized.trim()) {
          nonEmptyIndices.push(i);
          nonEmptyTexts.push(sanitized);
        }
      }
      if (nonEmptyTexts.length === 0) {
        return texts.map(() => new Float32Array(0));
      }

      // 旧版 Ollama 逐条请求，整个批次（含 404 回退）共用一次预算，不能按条重置超时。
      const rawVectors = await withModelTimeout(
        DEFAULT_EMBED_TIMEOUT_MS,
        signal,
        async (requestSignal) => {
          const input = { baseUrl: endpoint, model, texts: nonEmptyTexts, signal: requestSignal, fetchImpl };
          if (provider !== "ollama") {
            return callOpenAiEmbeddings({ ...input, dimensions, apiKey: trimmedKey });
          }
          if (!useLegacyOllamaEndpoint) {
            const modern = await callOllamaModernEmbed(input);
            requestSignal.throwIfAborted();
            if (modern !== null) return modern;
            useLegacyOllamaEndpoint = true;
          }
          return callOllamaLegacyEmbeddings(input);
        },
      );
      signal?.throwIfAborted();
      validateEmbeddingBatch(rawVectors, nonEmptyTexts.length, dimensions);
      const out: Float32Array[] = texts.map(() => new Float32Array(0));
      for (let idx = 0; idx < nonEmptyIndices.length; idx += 1) {
        out[nonEmptyIndices[idx]!] = rawVectors[idx]!;
      }
      return out;
    },
  };
}

export async function testEmbeddingProviderConnection(
  settings: ContextEmbeddingSettings,
  apiKey?: string,
  networkOptions?: HttpProviderNetworkOptions,
): Promise<ContextEmbeddingTestResult> {
  const startedAt = Date.now();
  const baseUrl = normalizeBaseUrl(settings.baseUrl);
  const model = settings.model.trim();
  if (!baseUrl || !model) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: "Base URL and model name are required",
    };
  }

  const probeProvider = createHttpEmbeddingProvider(
    { ...settings, enabled: true, baseUrl, model },
    apiKey,
    networkOptions,
  );
  if (!probeProvider) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: "Invalid embedding provider, HTTP(S) endpoint, or dimensions (expected a positive integer)",
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TEST_EMBED_TIMEOUT_MS);
  try {
    const vectors = await probeProvider.embed(
      ["function zcodeContextEmbeddingHealthCheck(): number { return 1; }"],
      "query",
      controller.signal,
    );
    const first = vectors[0];
    if (!first || first.length === 0) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: "Provider returned an empty embedding vector",
      };
    }
    return {
      ok: true,
      dimensions: first.length,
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

function normalizeBaseUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  if (!/^https?:\/\/[^/\s]+/i.test(trimmed)) return null;
  return trimmed;
}

// 自定义 provider / fetch 不一定响应 abort。既要通知下游停工，也要让等待方立即退出；
// 只包模型请求，不把查库、打分或写库放进可能迟到的回调。
export async function withModelTimeout<T>(
  timeoutMs: number,
  parent: AbortSignal | undefined,
  request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  parent?.throwIfAborted();
  const timeout = new Error("Context model request timed out");
  timeout.name = "TimeoutError";
  if (timeoutMs <= 0) throw timeout;
  const deadline = performance.now() + timeoutMs;
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const cancelled = Promise.withResolvers<never>();
  const onAbort = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(timeout), timeoutMs);
  try {
    const outcome = await Promise.race([cancelled.promise, Promise.try(request, signal)]).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    // 同步阻塞或微任务链可让超时定时器晚于模型返回。成功和失败都要复核截止点，
    // 不能回写逾期向量，也不能把迟到的 400/429 当作本轮降级或限流依据。
    if (!signal.aborted && performance.now() >= deadline) controller.abort(timeout);
    signal.throwIfAborted();
    if ("error" in outcome) throw outcome.error;
    return outcome.value;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

// 返回结构与所请求的模型不一致，重发同一批不能修复协议错误。
export class EmbeddingResponseError extends Error {}

// 自定义模型可能复用输出缓冲区。逐条回退和并发批次都会再次调用模型，必须先取得自己
// 的快照，否则上一行校验过的向量可能在量化前被下一次请求原地改写。
export function snapshotEmbeddingBatch(
  vectors: readonly Float32Array[],
  count: number,
  dimensions?: number,
): Float32Array[] {
  validateEmbeddingBatch(vectors, count, dimensions);
  return vectors.map((vector) => new Float32Array(vector));
}

// 不能把残缺批次按位置写回，也不能把 NaN、溢出或零向量当作成功的模型响应。
export function validateEmbeddingBatch(
  vectors: readonly Float32Array[],
  count: number,
  dimensions?: number,
): void {
  if (!Array.isArray(vectors) || vectors.length !== count || !count) {
    throw new EmbeddingResponseError("Embedding response has an unexpected vector count");
  }
  const expected = dimensions ?? vectors[0]?.length;
  for (const vector of vectors) {
    if (!isFloat32Array(vector) || !expected || vector.length !== expected) {
      throw new EmbeddingResponseError("Embedding dimension does not match the requested model");
    }
    let normSq = 0;
    for (const value of vector) normSq += value * value;
    if (!Number.isFinite(normSq) || normSq <= 1e-12) {
      throw new EmbeddingResponseError("Embedding response contains an invalid or zero vector");
    }
  }
}

export async function readErrorSummary(res: Response): Promise<string> {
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

interface EmbeddingRequest {
  baseUrl: string;
  model: string;
  texts: readonly string[];
  signal: AbortSignal;
  fetchImpl: typeof globalThis.fetch;
}

async function readEmbeddingResponse<T>(response: Response, signal: AbortSignal): Promise<T> {
  const payload: unknown = await response.json();
  signal.throwIfAborted();
  // 有的网关用 HTTP 200 返回 error 与占位向量，不能将它们作为模型成功结果永久缓存。
  if (!payload || typeof payload !== "object" || ("error" in payload && payload.error)) {
    throw new EmbeddingResponseError("Embedding endpoint returned an invalid or failed response");
  }
  return payload as T;
}

async function callOllamaModernEmbed(input: EmbeddingRequest): Promise<Float32Array[] | null> {
  const endpoint = `${input.baseUrl}/api/embed`;
  const res = await input.fetchImpl(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: input.model, input: input.texts, truncate: true }),
    signal: input.signal,
  });
  input.signal.throwIfAborted();
  if (res.status === 404) {
    await res.body?.cancel();
    return null;
  }
  if (!res.ok) throw new Error(await readErrorSummary(res));
  const payload = await readEmbeddingResponse<{ embeddings?: unknown }>(res, input.signal);
  if (!Array.isArray(payload.embeddings)) {
    throw new EmbeddingResponseError("Ollama /api/embed response missing `embeddings` array");
  }
  return payload.embeddings.map(toFloat32Vector);
}

async function callOllamaLegacyEmbeddings(input: EmbeddingRequest): Promise<Float32Array[]> {
  const endpoint = `${input.baseUrl}/api/embeddings`;
  const out: Float32Array[] = [];
  for (const prompt of input.texts) {
    input.signal.throwIfAborted();
    const res = await input.fetchImpl(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: input.model, prompt }),
      signal: input.signal,
    });
    input.signal.throwIfAborted();
    if (!res.ok) throw new Error(await readErrorSummary(res));
    const payload = await readEmbeddingResponse<{ embedding?: unknown }>(res, input.signal);
    out.push(toFloat32Vector(payload.embedding));
  }
  return out;
}

function resolveOpenAiEndpoint(baseUrl: string): string {
  if (baseUrl.endsWith("/embeddings")) return baseUrl;
  return baseUrl.endsWith("/v1") ? `${baseUrl}/embeddings` : `${baseUrl}/v1/embeddings`;
}

async function callOpenAiEmbeddings(
  input: EmbeddingRequest & { dimensions?: number; apiKey?: string },
): Promise<Float32Array[]> {
  const endpoint = input.baseUrl;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (input.apiKey) {
    headers.Authorization = `Bearer ${input.apiKey}`;
  }
  const res = await input.fetchImpl(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: input.model,
      input: input.texts,
      ...(input.dimensions !== undefined ? { dimensions: input.dimensions } : {}),
    }),
    signal: input.signal,
  });
  input.signal.throwIfAborted();
  if (!res.ok) throw new Error(await readErrorSummary(res));
  const { data } = await readEmbeddingResponse<{
    data?: Array<{ index?: number; embedding?: unknown }>;
  }>(res, input.signal);
  if (!Array.isArray(data) || data.length !== input.texts.length ||
      data.some((entry) => !entry || typeof entry !== "object")) {
    throw new EmbeddingResponseError("Embeddings API response missing or incomplete `data` array");
  }
  // 全部省略 index 的兼容端按顺序返回；只要声明了索引，就必须是完整排列。
  // 直接排序会把重复、缺失索引之后的向量串到别的切片。
  if (data.every((entry) => entry.index === undefined)) {
    return data.map((entry) => toFloat32Vector(entry.embedding));
  }
  const vectors: Float32Array[] = new Array(data.length);
  for (const { index, embedding } of data) {
    if (
      index === undefined || !Number.isInteger(index) ||
      index < 0 || index >= data.length || vectors[index]
    ) {
      throw new EmbeddingResponseError("Embeddings API response contains an invalid or duplicate index");
    }
    vectors[index] = toFloat32Vector(embedding);
  }
  return vectors;
}

function toFloat32Vector(raw: unknown): Float32Array {
  if (!Array.isArray(raw) || !raw.every(Number.isFinite)) {
    throw new EmbeddingResponseError("Embedding response must contain finite numbers");
  }
  return Float32Array.from(raw);
}

import type { ContextEmbeddingSettings, ContextEmbeddingTestResult } from "@zcode/shared";
import type { ContextEmbeddingProvider } from "./contract.js";

const DEFAULT_EMBED_TIMEOUT_MS = 25_000;
const TEST_EMBED_TIMEOUT_MS = 15_000;
const MAX_ERROR_BODY_CHARS = 240;
const MAX_CLIENT_EMBED_CHARS = 18_000;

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
  const dimensions = settings.dimensions;
  const modelKey = `${settings.provider}:${baseUrl}:${model}:${dimensions ?? "auto"}`;
  let useLegacyOllamaEndpoint = false;

  return {
    modelKey,
    ...(dimensions !== undefined ? { dimensions } : {}),
    async embed(texts, _inputType, signal) {
      if (texts.length === 0) return [];
      const nonEmptyIndices: number[] = [];
      const nonEmptyTexts: string[] = [];
      for (let i = 0; i < texts.length; i += 1) {
        const sanitized = sanitizeContextTextInput(texts[i] ?? "", MAX_CLIENT_EMBED_CHARS);
        if (sanitized.length > 0) {
          nonEmptyIndices.push(i);
          nonEmptyTexts.push(sanitized);
        }
      }
      if (nonEmptyTexts.length === 0) {
        return texts.map(() => new Float32Array(0));
      }

      let rawVectors: Float32Array[];
      if (settings.provider === "ollama") {
        if (!useLegacyOllamaEndpoint) {
          const modern = await callOllamaModernEmbed({
            baseUrl,
            model,
            texts: nonEmptyTexts,
            timeoutMs: DEFAULT_EMBED_TIMEOUT_MS,
            signal,
            fetchImpl,
          });
          if (modern !== null) {
            rawVectors = modern;
          } else {
            useLegacyOllamaEndpoint = true;
            rawVectors = await callOllamaLegacyEmbeddings({
              baseUrl,
              model,
              texts: nonEmptyTexts,
              timeoutMs: DEFAULT_EMBED_TIMEOUT_MS,
              signal,
              fetchImpl,
            });
          }
        } else {
          rawVectors = await callOllamaLegacyEmbeddings({
            baseUrl,
            model,
            texts: nonEmptyTexts,
            timeoutMs: DEFAULT_EMBED_TIMEOUT_MS,
            signal,
            fetchImpl,
          });
        }
      } else {
        rawVectors = await callOpenAiEmbeddings({
          baseUrl,
          model,
          texts: nonEmptyTexts,
          dimensions,
          apiKey: trimmedKey,
          timeoutMs: DEFAULT_EMBED_TIMEOUT_MS,
          signal,
          fetchImpl,
        });
      }

      const out: Float32Array[] = texts.map(() => new Float32Array(0));
      for (let idx = 0; idx < nonEmptyIndices.length; idx += 1) {
        const vec = rawVectors[idx];
        if (vec && vec.length > 0) {
          out[nonEmptyIndices[idx]!] = vec;
        }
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
      error: "Invalid embedding endpoint URL (must use http:// or https://)",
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

function createRequestSignal(
  timeoutMs: number,
  parentSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort();
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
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

async function callOllamaModernEmbed(input: {
  baseUrl: string;
  model: string;
  texts: readonly string[];
  timeoutMs: number;
  signal?: AbortSignal;
  fetchImpl: typeof globalThis.fetch;
}): Promise<Float32Array[] | null> {
  const endpoint = input.baseUrl.endsWith("/api/embed")
    ? input.baseUrl
    : `${input.baseUrl}/api/embed`;
  const req = createRequestSignal(input.timeoutMs, input.signal);
  try {
    const res = await input.fetchImpl(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: input.model,
        input: input.texts,
        truncate: true,
      }),
      signal: req.signal,
    });
    if (res.status === 404) {
      return null;
    }
    if (!res.ok) {
      throw new Error(await readErrorSummary(res));
    }
    const payload = (await res.json()) as { embeddings?: unknown };
    if (!Array.isArray(payload.embeddings)) {
      throw new Error("Ollama /api/embed response missing `embeddings` array");
    }
    return payload.embeddings.map((vec) => toFloat32Vector(vec));
  } finally {
    req.cleanup();
  }
}

async function callOllamaLegacyEmbeddings(input: {
  baseUrl: string;
  model: string;
  texts: readonly string[];
  timeoutMs: number;
  signal?: AbortSignal;
  fetchImpl: typeof globalThis.fetch;
}): Promise<Float32Array[]> {
  const endpoint = input.baseUrl.endsWith("/api/embeddings")
    ? input.baseUrl
    : `${input.baseUrl}/api/embeddings`;
  const out: Float32Array[] = [];
  for (const prompt of input.texts) {
    const req = createRequestSignal(input.timeoutMs, input.signal);
    try {
      const res = await input.fetchImpl(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: input.model,
          prompt,
        }),
        signal: req.signal,
      });
      if (!res.ok) {
        throw new Error(await readErrorSummary(res));
      }
      const payload = (await res.json()) as { embedding?: unknown };
      out.push(toFloat32Vector(payload.embedding));
    } finally {
      req.cleanup();
    }
  }
  return out;
}

async function callOpenAiEmbeddings(input: {
  baseUrl: string;
  model: string;
  texts: readonly string[];
  dimensions?: number;
  apiKey?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  fetchImpl: typeof globalThis.fetch;
}): Promise<Float32Array[]> {
  const endpoint = input.baseUrl.endsWith("/embeddings")
    ? input.baseUrl
    : input.baseUrl.endsWith("/v1")
      ? `${input.baseUrl}/embeddings`
      : `${input.baseUrl}/v1/embeddings`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (input.apiKey) {
    headers.Authorization = `Bearer ${input.apiKey}`;
  }
  const req = createRequestSignal(input.timeoutMs, input.signal);
  try {
    const res = await input.fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: input.model,
        input: input.texts,
        ...(input.dimensions !== undefined ? { dimensions: input.dimensions } : {}),
      }),
      signal: req.signal,
    });
    if (!res.ok) {
      throw new Error(await readErrorSummary(res));
    }
    const payload = (await res.json()) as {
      data?: Array<{ index?: number; embedding?: unknown }>;
    };
    if (!Array.isArray(payload.data)) {
      throw new Error("Embeddings API response missing `data` array");
    }
    const sorted = [...payload.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    return sorted.map((entry) => toFloat32Vector(entry.embedding));
  } finally {
    req.cleanup();
  }
}

function toFloat32Vector(raw: unknown): Float32Array {
  if (!Array.isArray(raw) || raw.length === 0) return new Float32Array(0);
  const out = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    const n = raw[i];
    out[i] = typeof n === "number" && Number.isFinite(n) ? n : 0;
  }
  return out;
}

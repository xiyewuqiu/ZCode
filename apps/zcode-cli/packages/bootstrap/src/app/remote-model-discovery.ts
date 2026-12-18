import { z } from "zod";
import type { ProviderConfig } from "@zcode/provider";
import type { ProviderRegistryModelSource } from "./provider-registry-model-runtime.js";

/**
 * 拉取供应商远程模型列表。
 *
 * 只做一件事：按供应商的 baseUrl 与凭据请求发现端点，回传上游给的模型 id 列表。
 * 不写配置、不落盘、不 diff——哪些该加是 UI 的决策，这里只负责「把远程事实取回来」。
 *
 * 为什么放在 Agent 侧：请求需要明文 API Key，而 Host 侧 provider 视图是脱敏的。
 * 只有这里同时持有解密凭据、baseUrl 与供应商级代理策略。
 *
 * 存在性判断走 `getProviderConfig`（解析层），不走 `getProvider`（Registry 可执行层）：
 * 「能不能拉模型」只取决于连接事实，与当前有没有可执行模型无关。
 */

/** 发现端点响应：OpenAI 兼容实现回 `{ data: [{ id, name? }] }`，部分实现直接回数组。 */
const remoteModelsResponseSchema = z.union([
  z.object({
    data: z.array(
      z
        .object({
          id: z.string().min(1),
          name: z.string().min(1).nullable().optional(),
          display_name: z.string().min(1).nullable().optional(),
        })
        .loose(),
    ),
  }),
  z.array(
    z
      .object({
        id: z.string().min(1),
        name: z.string().min(1).nullable().optional(),
        display_name: z.string().min(1).nullable().optional(),
      })
      .loose(),
  ),
]);

export interface RemoteModelEntry {
  modelId: string;
  displayName?: string;
}

export interface RemoteModelListing {
  endpoint: string;
  models: RemoteModelEntry[];
}

export class RemoteModelDiscoveryError extends Error {
  constructor(
    readonly code:
      | "provider-not-found"
      | "provider-not-configured"
      | "no-credentials"
      | "unsupported-format"
      | "http-error"
      | "invalid-response",
    message: string,
  ) {
    super(message);
    this.name = "RemoteModelDiscoveryError";
  }
}

/**
 * 从 baseUrl 推导发现端点。
 *
 * 各家的 models 端点都挂在 API 根下（`{root}/models`），而 baseUrl 可能已经带了
 * `/v1`、`/v1/chat/completions` 甚至尾斜杠。这里统一去掉已知的 API 子路径再拼 `/models`，
 * 避免出现 `/v1/chat/completions/models` 这种必然 404 的地址。
 */
export function resolveRemoteModelsEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/u, "");
  if (!trimmed) throw new RemoteModelDiscoveryError("provider-not-configured", "供应商未配置 Base URL");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new RemoteModelDiscoveryError(
      "provider-not-configured",
      `供应商 Base URL 不是合法地址：${baseUrl}`,
    );
  }
  // Anthropic 原生协议没有公开的 models 发现端点，明确拒绝而不是发一个必然 404 的请求。
  if (/\/v1\/messages$/u.test(parsed.pathname)) {
    throw new RemoteModelDiscoveryError(
      "unsupported-format",
      "该供应商使用 Anthropic Messages 协议，不提供模型发现端点",
    );
  }
  const root = parsed.pathname.replace(
    /\/(v1\/)?(chat\/completions|responses|generative-ai|interactions)\/?$/u,
    "",
  );
  // 根路径本身可能已经以 /v1 结尾（用户直接填了 API 根），此时不能再补一层。
  const trimmedRoot = root.replace(/\/+$/u, "");
  const withVersion = /\/v1$/u.test(trimmedRoot) ? trimmedRoot : `${trimmedRoot}/v1`;
  parsed.pathname = `${withVersion}/models`.replace(/\/{2,}/gu, "/");
  parsed.search = "";
  parsed.hash = "";
  return parsed.href;
}

/**
 * 供应商是否具备请求发现端点的全部前提：有 baseUrl、API Key 型访问且有 key。
 *
 * 只读**连接事实**，不读 Registry 的可执行性。历史上这里查 `registry.getProvider()`，
 * 而 Registry 只发布有可执行模型的供应商——于是「成员为空的供应商」在拉取模型时
 * 被报成「供应商不存在」，用户失去唯一的自愈入口（详见
 * docs/model-provider-remote-model-discovery.md）。
 */
function assertProviderReady(config: ProviderConfig | undefined, providerId: string): ProviderConfig {
  if (!config) {
    throw new RemoteModelDiscoveryError(
      "provider-not-found",
      `供应商不存在：${providerId}。它可能已被删除，请刷新供应商列表。`,
    );
  }
  if (!config.api?.baseUrl) {
    throw new RemoteModelDiscoveryError(
      "provider-not-configured",
      "尚未填写有效的 Base URL，请先完成供应商连接配置。",
    );
  }
  // 账号型（zhipu-account）走 OAuth，没有可直接用于发现端点的 apiKey；
  // 这类供应商的模型由内置目录提供，不做远程拉取。
  if (config.access?.type !== "api-key") {
    throw new RemoteModelDiscoveryError(
      "no-credentials",
      "该供应商使用账号授权，不支持按 API Key 拉取模型列表，请手动添加模型。",
    );
  }
  if (!config.access.apiKey) {
    throw new RemoteModelDiscoveryError(
      "no-credentials",
      "缺少可用于拉取的 API Key，请先填写后再拉取。",
    );
  }
  return config;
}

export interface ListRemoteModelsDeps {
  registry: ProviderRegistryModelSource;
  /** 与模型请求同一层 proxy-aware fetch，保证发现端点也遵守供应商出口策略。 */
  fetch: typeof globalThis.fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const DEFAULT_DISCOVERY_TIMEOUT_MS = 20_000;

/**
 * 解析发现所需的连接配置。
 *
 * 优先走解析层的 `getProviderConfig`；`getProviderConfig` 缺席时（旧装配/测试替身）
 * 退回 Registry 的 `getProvider`，保持既有行为不变。
 */
function readProviderConnectionConfig(
  registry: ProviderRegistryModelSource,
  providerId: string,
): ProviderConfig | undefined {
  if (registry.getProviderConfig) return registry.getProviderConfig(providerId);
  return registry.getProvider(providerId)?.config;
}

export async function listRemoteModels(
  providerId: string,
  deps: ListRemoteModelsDeps,
): Promise<RemoteModelListing> {
  const provider = assertProviderReady(
    readProviderConnectionConfig(deps.registry, providerId),
    providerId,
  );
  const endpoint = resolveRemoteModelsEndpoint(provider.api!.baseUrl!);
  const access = provider.access;
  const apiKey = access?.type === "api-key" ? access.apiKey : undefined;

  const timeoutSignal = AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS);
  const signal = deps.signal
    ? AbortSignal.any([deps.signal, timeoutSignal])
    : timeoutSignal;

  const headers: Record<string, string> = { accept: "application/json" };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  let response: Response;
  try {
    response = await deps.fetch(endpoint, { method: "GET", headers, signal });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new RemoteModelDiscoveryError("http-error", `请求发现端点失败：${message}`);
  }

  if (!response.ok) {
    // 只保留状态码，不落响应体：上游错误体可能回显请求头或内部路径。
    throw new RemoteModelDiscoveryError(
      "http-error",
      `发现端点返回 HTTP ${response.status}`,
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new RemoteModelDiscoveryError("invalid-response", "发现端点返回的不是合法 JSON");
  }

  const parsed = remoteModelsResponseSchema.safeParse(payload);
  if (!parsed.success) {
    throw new RemoteModelDiscoveryError(
      "invalid-response",
      "发现端点响应结构不符合预期（既不是 {data:[...]} 也不是数组）",
    );
  }

  const rows = Array.isArray(parsed.data) ? parsed.data : parsed.data.data;
  // 同一 id 只保留一条：部分实现会为同一模型按不同版本重复返回。
  const seen = new Set<string>();
  const models: RemoteModelEntry[] = [];
  for (const row of rows) {
    const modelId = row.id.trim();
    if (!modelId || seen.has(modelId)) continue;
    seen.add(modelId);
    const displayName = (row.display_name ?? row.name ?? undefined)?.trim();
    models.push(displayName ? { modelId, displayName } : { modelId });
  }

  return { endpoint, models };
}

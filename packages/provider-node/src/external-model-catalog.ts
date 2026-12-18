/**
 * models.dev 目录抓取与缓存。
 *
 * 能力事实的定义、归一化与叠加逻辑都在 `@zcode/provider`（`external-model-capability.ts`），
 * 因为 UI 预览与运行时 Registry 都必须用同一份实现。这里只负责两件宿主进程的事：
 * 把 7MB 目录抓回来，并缓存成一个可同步查询的 lookup。
 *
 * 字段映射（models.dev → ZCode 能力）：
 *   attachment + modalities.input → supportsImage / supportsVideo / supportsPdf
 *   limit.context / limit.output  → contextWindow / maxOutputTokens
 *   reasoning + reasoning_options → reasoningLevels（只认 effort 型档位）
 *   tool_call / structured_output → supportsToolCall / supportsJsonSchemaOutput
 *
 * 设计边界：
 * - 只提供「能力事实」，不碰连接配置（baseUrl / api.type / access 仍必须本地）。
 * - 任何失败都返回 null：目录不可用绝不能把模型能力清空，那会让所有模型
 *   退化成不支持图片/工具，比查不准更糟。
 */

import {
  buildCatalogBaseUrlIndex,
  deriveSelectableModelIds,
  normalizeModelIdForCatalog,
  resolveCatalogProviderId,
  type CatalogProviderRecord,
  type ExternalModelCapability,
  type ExternalModelCapabilityLookup,
} from "@zcode/provider";

export type { ExternalModelCapability };
// 归一化是这套匹配的核心契约，宿主侧调用方和测试都从这里取，避免两处各写一份。
export { normalizeModelIdForCatalog };

interface ModelsDevReasoningOption {
  type?: string;
  values?: unknown;
}

interface ModelsDevModel {
  attachment?: unknown;
  reasoning?: unknown;
  reasoning_options?: unknown;
  tool_call?: unknown;
  structured_output?: unknown;
  modalities?: { input?: unknown; output?: unknown };
  limit?: { context?: unknown; output?: unknown };
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((item): item is string => typeof item === "string" && item.length > 0);
  return out.length > 0 ? out : undefined;
}

/**
 * 提取推理档位。
 *
 * models.dev 用 reasoning_options 描述控制方式：`{type:"toggle"}` 只有开关，
 * `{type:"effort"|"budget_tokens", values/min}` 才有具体档位。ZCode 的
 * reasoningLevel 是「档位下拉」，所以只有带 values 的能映射；其余返回空数组
 * 表示「支持推理但不可选档位」，而不是瞎猜一个默认档。
 */
function extractReasoningLevels(model: ModelsDevModel): string[] {
  if (model.reasoning !== true) return [];
  const options = Array.isArray(model.reasoning_options) ? model.reasoning_options : [];
  for (const option of options as ModelsDevReasoningOption[]) {
    const values = asStringArray(option?.values);
    if (values) return values;
  }
  return [];
}

/** 从 models.dev 的单条模型记录提取 ZCode 需要的能力。 */
function toCapability(model: ModelsDevModel): ExternalModelCapability {
  const inputModalities = asStringArray(model.modalities?.input) ?? [];
  const hasInput = (name: string): boolean => inputModalities.includes(name);
  // attachment 是 models.dev 对「非纯文本输入」的派生标记，modalities 更精确。
  // 两者取并集：任一为真即认为支持图片，宁可多支持也不要静默降级成纯文本。
  const supportsImage = model.attachment === true || hasInput("image");
  return Object.freeze({
    supportsImage,
    supportsVideo: hasInput("video"),
    supportsPdf: hasInput("pdf"),
    ...(typeof model.limit?.context === "number" ? { contextWindow: model.limit.context } : {}),
    ...(typeof model.limit?.output === "number" ? { maxOutputTokens: model.limit.output } : {}),
    reasoningLevels: Object.freeze(extractReasoningLevels(model)),
    ...(model.tool_call === true ? { supportsToolCall: true } : {}),
    ...(model.structured_output === true ? { supportsJsonSchemaOutput: true } : {}),
  });
}

const DEFAULT_CATALOG_URL = "https://models.dev/api.json";
const DEFAULT_TIMEOUT_MS = 20_000;

export interface ExternalModelCatalogOptions {
  url?: string;
  timeoutMs?: number;
  /** 缓存有效期；目录是社区维护的，一天刷新一次足够。 */
  ttlMs?: number;
  fetch?: typeof globalThis.fetch;
}

/**
 * 目录 lookup：归一化 id → 能力的只读索引。
 *
 * 同一归一化键可能对应多个 provider 的同名模型（不同托管方）。先到先得足够——
 * 能力事实应当一致，后到的覆盖反而可能拿到更差的记录。
 */
export class ExternalModelCatalog implements ExternalModelCapabilityLookup {
  readonly #byNormalizedId: ReadonlyMap<string, ExternalModelCapability>;
  /** 目录 provider id → 原始记录，用于派生在售名单。 */
  readonly #providersById: ReadonlyMap<string, CatalogProviderRecord>;
  readonly #baseUrlIndex: ReadonlyMap<string, readonly string[]>;

  constructor(
    byNormalizedId: ReadonlyMap<string, ExternalModelCapability>,
    providersById: ReadonlyMap<string, CatalogProviderRecord> = new Map(),
    baseUrlIndex: ReadonlyMap<string, readonly string[]> = new Map(),
  ) {
    this.#byNormalizedId = byNormalizedId;
    this.#providersById = providersById;
    this.#baseUrlIndex = baseUrlIndex;
  }

  get size(): number {
    return this.#byNormalizedId.size;
  }

  lookup(modelId: string): ExternalModelCapability | null {
    return this.#byNormalizedId.get(normalizeModelIdForCatalog(modelId)) ?? null;
  }

  /**
   * 派生某供应商的在售模型名单。
   *
   * 返回 null 而不是空数组表示「无法确定」：目录里没有这个 provider 时，
   * 调用方必须回退本地名单。把「查不到」当成「一个都没有」会让用户在目录
   * 改版或离线时突然失去所有模型——那是最糟的失败方式。
   */
  deriveModelIds(catalogProviderId: string): readonly string[] | null {
    const provider = this.#providersById.get(catalogProviderId);
    if (!provider) return null;
    return deriveSelectableModelIds(provider);
  }

  /** baseUrl → 目录 provider id。找不到返回 null（调用方回退本地名单）。 */
  resolveProviderIdForBaseUrl(baseUrl: string | undefined): string | null {
    const providers: Record<string, CatalogProviderRecord> = {};
    for (const [id, record] of this.#providersById) providers[id] = record;
    return resolveCatalogProviderId({
      baseUrl,
      baseUrlIndex: this.#baseUrlIndex,
      catalog: providers,
    });
  }
}

/** 解析 models.dev 原始 JSON 成 lookup；结构不符时返回 null。 */
export function parseExternalModelCatalog(payload: unknown): ExternalModelCatalog | null {
  if (!payload || typeof payload !== "object") return null;
  const byNormalizedId = new Map<string, ExternalModelCapability>();
  const providersById = new Map<string, CatalogProviderRecord>();
  for (const [providerId, provider] of Object.entries(payload as Record<string, unknown>)) {
    if (!provider || typeof provider !== "object") continue;
    const models = (provider as { models?: unknown }).models;
    if (!models || typeof models !== "object") continue;
    providersById.set(providerId, provider as CatalogProviderRecord);
    for (const [modelId, raw] of Object.entries(models as Record<string, unknown>)) {
      if (!raw || typeof raw !== "object") continue;
      const key = normalizeModelIdForCatalog(modelId);
      if (byNormalizedId.has(key)) continue;
      byNormalizedId.set(key, toCapability(raw as ModelsDevModel));
    }
  }
  if (byNormalizedId.size === 0) return null;
  // baseUrl 索引在解析期一次建好：名单派生发生在每次 Registry 解析的同步路径上，
  // 不能在那里重新遍历 330 个 provider。
  const baseUrlIndex = buildCatalogBaseUrlIndex(
    Object.fromEntries(providersById) as Record<string, CatalogProviderRecord>,
  );
  return new ExternalModelCatalog(
    byNormalizedId,
    providersById,
    baseUrlIndex as ReadonlyMap<string, readonly string[]>,
  );
}

export interface ExternalModelCatalogLoaderOptions extends ExternalModelCatalogOptions {
  /** 注入时钟只为测试 TTL，不改变生产行为。 */
  now?: () => number;
}

/**
 * 带 TTL 的目录加载器。
 *
 * 关键取舍：7MB 目录不能每次解析模型都抓一遍，也不能让「抓取失败」阻塞模型解析。
 * 因此这里有三个状态——有新鲜缓存就秒回、缓存过期则后台刷新并继续用旧值、
 * 从未成功过则返回 null（调用方回退本地规则）。任何情况下都不抛错。
 */
export class ExternalModelCatalogLoader {
  readonly #options: ExternalModelCatalogLoaderOptions;
  readonly #now: () => number;
  #catalog: ExternalModelCatalog | null = null;
  #fetchedAt = 0;
  #inFlight: Promise<ExternalModelCatalog | null> | null = null;

  constructor(options: ExternalModelCatalogLoaderOptions = {}) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  /** 同步取当前缓存，不触发网络。从未成功抓取过时返回 null。 */
  peek(): ExternalModelCatalog | null {
    return this.#catalog;
  }

  /**
   * 取目录：缓存新鲜则直接返回；过期则刷新（刷新失败仍返回旧值）。
   *
   * 并发调用共享同一次网络请求——多个 Provider 同时解析不能放大成 N 个 7MB 下载。
   */
  async get(): Promise<ExternalModelCatalog | null> {
    const ttl = this.#options.ttlMs ?? 24 * 60 * 60 * 1000;
    if (this.#catalog && this.#now() - this.#fetchedAt < ttl) return this.#catalog;
    return this.refresh();
  }

  /** 强制刷新；失败保留旧缓存。 */
  async refresh(): Promise<ExternalModelCatalog | null> {
    if (this.#inFlight) return this.#inFlight;
    const task = this.#load().finally(() => {
      this.#inFlight = null;
    });
    this.#inFlight = task;
    return task;
  }

  async #load(): Promise<ExternalModelCatalog | null> {
    const fetchImpl = this.#options.fetch ?? globalThis.fetch;
    const timeoutSignal = AbortSignal.timeout(this.#options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    let payload: unknown;
    try {
      const response = await fetchImpl(this.#options.url ?? DEFAULT_CATALOG_URL, {
        method: "GET",
        headers: { accept: "application/json" },
        signal: timeoutSignal,
      });
      if (!response.ok) return this.#catalog;
      payload = await response.json();
    } catch {
      return this.#catalog;
    }
    const parsed = parseExternalModelCatalog(payload);
    if (!parsed) return this.#catalog;
    this.#catalog = parsed;
    this.#fetchedAt = this.#now();
    return parsed;
  }
}

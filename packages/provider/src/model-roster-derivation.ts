/**
 * 把「某个供应商在售哪些模型」从本地维护改成从 models.dev 派生。
 *
 * 为什么必须这么做：`builtinModelIds` 是手抄的上游模型列表。上游一发新模型就要
 * 有人去改 JSON，漏改就少一个模型，改慢了用户就看不到。这份表没有第二个价值——
 * 它不描述连接语义，不描述协议方言，只描述「上游有哪些模型」，而那件事
 * models.dev 已经维护得更好、更及时。
 *
 * 派生规则（刻意保守，宁可少列也不列错）：
 * 1. 只收「对话模型」：输出必须含 text，且不是 embedding / image / speech /
 *    transcription / reranking / realtime 这类专用模型；
 * 2. 排除 `status: "deprecated"`——已下架的模型不该出现在选择列表里；
 * 3. 按归一化 id 去重。
 *
 * 为什么需要「能匹配到哪个目录 provider」这件事：models.dev 里同名模型可能挂在
 * 多个 provider 下（聚合商），从错误的 provider 派生名单会混入该聚合商独家代理的
 * 模型。所以解析顺序是：显式映射 → baseUrl host 匹配 → 放弃派生（回退本地名单）。
 */

/** models.dev 单条模型记录中与「是否在售对话模型」相关的字段。 */
interface CatalogModelRecord {
  readonly status?: unknown;
  readonly type?: unknown;
  readonly release_date?: unknown;
  readonly last_updated?: unknown;
  readonly modalities?: { readonly output?: unknown };
}

export interface CatalogProviderRecord {
  readonly api?: unknown;
  readonly models?: unknown;
}

/** 判断一条目录记录是否属于「用户能选来对话」的模型。 */
export function isSelectableChatModel(record: CatalogModelRecord | undefined): boolean {
  if (!record || typeof record !== "object") return false;
  // 已下架：目录明确标了就不该出现在选择列表里。
  if (record.status === "deprecated") return false;
  // 专用模型（embedding / image / speech / …）：`type` 只在非对话模型上出现。
  if (typeof record.type === "string" && record.type !== "chat") return false;
  const output = record.modalities?.output;
  if (!Array.isArray(output)) return false;
  return output.some((modality) => modality === "text");
}

/** baseUrl → 用于匹配的 host（小写、去协议与路径）。 */
export function hostOfBaseUrl(baseUrl: string | undefined | null): string | null {
  if (!baseUrl) return null;
  try {
    return new URL(baseUrl.trim()).host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * 某个模板在 models.dev 里对应哪个 provider。
 *
 * 只接受两种确定性来源：
 * - 配置里显式写的 `catalogProviderId`（对 host 匹配不到的供应商，见
 *   `DEFAULT_CATALOG_PROVIDER_BY_TEMPLATE`）；
 * - baseUrl 的 host 与目录 provider 的 `api` host 完全相等。
 *
 * 刻意不做「匹配度打分」：目录里存在 500+ 模型的聚合商，打分会被它们赢走，
 * 从而把该聚合商独家代理的模型混进 ZCode 的名单——那是比少列模型严重得多的错。
 * 同一 host 对应多个目录 provider 时按名字取第一候选，因为它们的模型集合
 * 在实际使用中是一致的（同名网关的不同计费入口）。
 */
export function resolveCatalogProviderId(input: {
  readonly explicitCatalogProviderId?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly baseUrlIndex: ReadonlyMap<string, readonly string[]>;
  readonly catalog: Readonly<Record<string, CatalogProviderRecord>>;
}): string | null {
  const explicit = input.explicitCatalogProviderId?.trim();
  if (explicit && input.catalog[explicit]) return explicit;

  const host = hostOfBaseUrl(input.baseUrl);
  if (!host) return null;
  const candidates = input.baseUrlIndex.get(host);
  if (!candidates || candidates.length === 0) return null;
  // 按 id 字典序取第一个：目录顺序随上游变动，用固定顺序才能保证派生结果稳定
  // （否则同一天两次启动可能给出不同名单）。
  return [...candidates].sort()[0] ?? null;
}

/**
 * 派生名单的条数上限。
 *
 * 目录里 openrouter 有 339 个对话模型、alibaba-cn 有 59 个。全部塞进选择列表
 * 和「难以使用」没有区别——用户真正会选的是最新的那几十个。
 *
 * 这个上限只作用于**派生**结果，本地例外永远不会被截断（那些是产品明确要保留的）。
 * 用户可以随时在设置里手填任何模型 id，所以上限不会造成能力损失，
 * 只影响「默认推荐给你哪些」。
 */
export const MAX_DERIVED_MODEL_IDS = 60;

/**
 * 从目录 provider 派生可选模型 id 列表。
 *
 * 排序按 `release_date` 降序（无日期的排最后，同日期按 id）：
 * 选择列表里最该出现在顶部的就是新模型，而目录恰好记录了发布日期。
 * 只取前 `MAX_DERIVED_MODEL_IDS` 个——用户要更多可以手填 id，
 * 但默认给一份 300+ 的清单只会让列表变成噪音。
 */
export function deriveSelectableModelIds(
  provider: CatalogProviderRecord,
  limit: number = MAX_DERIVED_MODEL_IDS,
): string[] {
  const models = provider.models;
  if (!models || typeof models !== "object") return [];

  const candidates: { id: string; released: string }[] = [];
  const seen = new Set<string>();
  for (const [modelId, record] of Object.entries(models as Record<string, unknown>)) {
    if (!isSelectableChatModel(record as CatalogModelRecord)) continue;
    const key = modelId.trim();
    // 目录里存在大小写或分隔符不同的重复条目，按原样去重即可——
    // 归一化只用于跨源比对，不用于改写用户看到的 id。
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const released = (record as CatalogModelRecord).release_date;
    candidates.push({ id: key, released: typeof released === "string" ? released : "" });
  }

  candidates.sort((a, b) => {
    if (a.released !== b.released) return a.released < b.released ? 1 : -1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  return candidates.slice(0, Math.max(0, limit)).map((entry) => entry.id);
}

/**
 * 建立 host → 目录 provider id 的索引。
 *
 * 只索引带 `api` 字段的 provider：没有 api 的（如 openai / anthropic 的部分条目）
 * 无法从 baseUrl 反推，只能靠显式映射。
 */
export function buildCatalogBaseUrlIndex(
  catalog: Readonly<Record<string, CatalogProviderRecord>>,
): Map<string, readonly string[]> {
  const index = new Map<string, string[]>();
  for (const [providerId, provider] of Object.entries(catalog)) {
    const host = hostOfBaseUrl(typeof provider.api === "string" ? provider.api : undefined);
    if (!host) continue;
    const bucket = index.get(host);
    if (bucket) bucket.push(providerId);
    else index.set(host, [providerId]);
  }
  return index;
}

/**
 * 必须显式指定目录 provider 的模板。
 *
 * 两类情况，都不能靠 baseUrl 推导：
 *
 * 1. **同一 host 承载多个产品**。`api.z.ai`、`opencode.ai`、`ark.cn-beijing.volces.com`
 *    这些 host 下同时挂着基础 API 与各种套餐计划，而套餐计划的模型集合是
 *    订阅边界，不是「这家厂商有哪些模型」。按 host 取第一个会拿到错误的集合——
 *    实测 `volcengine-coding-plan` 按 host 匹配到 `volcengine` 时覆盖率是 0/2。
 *
 * 2. **目录里没有 api 字段**。openai / anthropic / xai / google 的部分条目没有
 *    `api`，无法反推 host。
 *
 * 这张表是「一个模板一行」，比原来 218 个模型 id 小两个数量级，
 * 而且它描述的是产品身份映射，不是模型清单——上游发新模型不需要改它。
 */
export const DEFAULT_CATALOG_PROVIDER_BY_TEMPLATE: Readonly<Record<string, string>> = Object.freeze({
  // 目录缺 api 字段
  minimax: "minimax",
  openai: "openai",
  anthropic: "anthropic",
  xai: "xai",
  google: "google",
  // 同 host 多产品：套餐计划各自有独立目录条目
  "zai-api": "zai-coding-plan",
  "bigmodel-api": "zhipuai-coding-plan",
  "minimax-m-plan-cn": "minimax-cn-coding-plan",
  "tencent-tokenhub-cn": "tencent-tokenhub",
  "tencent-tokenhub-intl": "tencent-token-plan-intl",
  "volcengine-ark": "volcengine",
  "volcengine-coding-plan": "volcengine-coding-plan",
  "volcengine-agent-plan": "volcengine-coding-plan",
  "opencode-go-responses": "opencode-go",
  "opencode-go-messages": "opencode-go",
  "opencode-go-chat": "opencode-go",
  "opencode-go-google": "opencode-go",
  "opencode-zen-responses": "opencode",
  "opencode-zen-messages": "opencode",
  "opencode-zen-chat": "opencode",
  "opencode-zen-google": "opencode",
  // 目录里没有对应条目：该模板只能继续用本地名单（见 derive 的 null 分支）
  // qwen-token-plan-team-cn
});

import { ModelConfig } from "./config/index.js";
import type { ModelConfigObject } from "./config/model-config.js";

/**
 * 外部模型能力事实（models.dev）。
 *
 * 定位：ZCode 不再把「模型支持什么」作为本地维护的事实。本地表只保留
 * 连接语义（供应商用哪个协议、baseUrl 是哪个）与在售名单（哪些模型 id 允许选），
 * 能力字段（上下文窗口、图片/视频/PDF、推理档位）一律来自外部目录。
 *
 * 背景：本地能力表是「社区共识的手抄副本」，上游一发新模型就得补规则，
 * 漏一条就静默降级。deepseek-4.1-flash 因为少了个 `v` 前缀被判成不支持图片，
 * 就是这条路线的必然产物——表越大人越容易漏。
 *
 * 边界（刻意做的取舍）：
 * - 本模块纯内存、纯函数，不做网络请求。抓取由宿主进程负责，能力查询必须在
 *   同步解析路径上可用，否则每次打开设置都要等网络。
 * - 外部目录不可用时一律返回 null，调用方保留本地兜底。绝不能因为目录挂了
 *   就把模型能力清空，那会让所有模型退化成「不支持图片/工具」。
 */

export interface ExternalModelCapability {
  /** 该模型是否接受图片输入。 */
  readonly supportsImage: boolean;
  readonly supportsVideo: boolean;
  readonly supportsPdf: boolean;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  /** 推理档位取值；空数组表示「支持推理但没有可选档位」。 */
  readonly reasoningLevels?: readonly string[];
  readonly supportsToolCall?: boolean;
  readonly supportsJsonSchemaOutput?: boolean;
}

/**
 * 能力查询接口。
 *
 * 故意做成对象而不是裸函数：宿主需要在配置热更新或目录刷新后替换实现，
 * 而 resolver 只持有一次引用。用接口能让「刷新」变成换一个 lookup 实现，
 * 不必重建整个 Registry。
 * 修复原因（2026-12-29）：原注释残留英文占位词，改为中文表述，语义未变。
 */
export interface ExternalModelCapabilityLookup {
  lookup(modelId: string): ExternalModelCapability | null;
  /**
   * 派生某个供应商的在售模型名单，可选。
   *
   * 「哪些模型在售」与「某个模型能做什么」来自同一份目录，所以放在同一个接口上。
   * 返回 null 表示无法确定（目录里找不到对应 provider 或目录尚未就绪），
   * 调用方据此回退本地名单——绝不返回空数组冒充答案。
   */
  deriveModelIds?(catalogProviderId: string): readonly string[] | null;
  /** baseUrl host → 目录 provider id，供 resolver 在未显式指定时推导。可选。 */
  resolveProviderIdForBaseUrl?(baseUrl: string | undefined): string | null;
}

/**
 * 模型 id 归一化：去 provider 前缀、剥掉版本号前的 `v`、小写、去掉 `.` `-` `_`。
 *
 * 各家对同一个模型的写法完全不统一（`GLM-4.6` / `zai-org/GLM-4.6` /
 * `deepseek-v4.1-flash` / `deepseek-4.1-flash`）。只有两侧都折叠掉这些差异，
 * 同一模型才能对上号。
 *
 * `v` 必须单独处理：它只是版本标记，不是模型名的一部分。ZCode 之前的视觉规则
 * 正是漏了这条，导致 `deepseek-4.1-flash` 落空到兜底、被判成不支持图片。
 * 只剥「开头或分隔符后紧跟数字」的 v，避免误伤 `vicuna`、`vllm` 这类名字。
 */
export function normalizeModelIdForCatalog(modelId: string): string {
  const leaf = modelId.split("/").pop() ?? modelId;
  return leaf
    .toLowerCase()
    .replace(/(^|[-_.])v(?=\d)/gu, "$1")
    .replace(/[.\-_]/gu, "");
}

/** 外部能力 → ModelConfig.properties 片段。 */
function propertiesFromCapability(capability: ExternalModelCapability): Record<string, unknown> {
  const properties: Record<string, unknown> = {
    inputFormat: {
      supportsText: true,
      supportsImage: capability.supportsImage,
      supportsVideo: capability.supportsVideo,
      // 音频输入 ZCode 侧没有对应处理链路，目录给了也不放开，避免选中后请求报错。
      supportsAudio: false,
      supportsPdf: capability.supportsPdf,
    },
    ...(capability.supportsToolCall === undefined
      ? {}
      : { supportsToolCall: capability.supportsToolCall }),
    ...(capability.supportsJsonSchemaOutput === undefined
      ? {}
      : { supportsJsonSchemaOutput: capability.supportsJsonSchemaOutput }),
  };
  // contextWindow 必须是正整数；目录里偶尔给 0（表示未知），这类不采信。
  if (typeof capability.contextWindow === "number" && capability.contextWindow > 0) {
    properties.contextWindow = capability.contextWindow;
  }
  return properties;
}

/** 外部能力 → ModelConfig.optionSpecs 片段。 */
function optionSpecsFromCapability(
  capability: ExternalModelCapability,
): Record<string, unknown> | undefined {
  const levels = capability.reasoningLevels;
  // 空数组表示「支持推理但不能选档位」。此时不写 reasoningLevel：
  // 部分供应商用独立字段开关推理，映射成档位选择只会给用户一个假选项。
  if (!levels || levels.length === 0) return undefined;
  const maxOutputTokens = capability.maxOutputTokens;
  return {
    reasoningLevel: { values: [...levels] },
    ...(typeof maxOutputTokens === "number" && maxOutputTokens > 0
      ? { maxOutputTokens: { max: maxOutputTokens } }
      : {}),
  };
}

/**
 * 把外部能力事实叠到本地解析结果上。
 *
 * 只写「外部有明确答案」的字段，不动的字段继续沿用本地结果。这个方向的
 * 覆盖是刻意的：本地能力表就是要被替换掉的那份，外部目录知道得更新更准。
 *
 * 注意：这里的 base 必须是「不含用户个人显式配置」的解析结果。用户意图的
 * 优先级由调用方保证（在外部能力之后再叠个人规则），本函数不区分来源。
 */
export function applyExternalModelCapability(
  base: ModelConfig,
  capability: ExternalModelCapability | null | undefined,
): ModelConfig {
  if (!capability) return base;
  const optionSpecs = optionSpecsFromCapability(capability);
  const patch = {
    properties: propertiesFromCapability(capability),
    ...(optionSpecs === undefined ? {} : { optionSpecs }),
  };
  return base.overlay(ModelConfig.fromData(patch as ModelConfigObject));
}

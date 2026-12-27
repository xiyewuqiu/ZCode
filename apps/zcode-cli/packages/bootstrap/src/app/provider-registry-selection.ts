import { ModelErrorCode, ModelProtocolError } from "@zcode/contracts";
import type {
  ModelSelection,
  Provider,
  ProviderModel,
  ProviderRegistryView,
} from "@zcode/provider";
import { isHighspeedProviderId, OFF_PEAK_PROVIDER_IDS, type ZCodeModelOption } from "@zcode/shared";
import type {
  ProviderRegistryModelSource,
  RegistrySelectionFailure,
  ResolvedRegistrySelection,
} from "./provider-registry/index.js";

export type { ResolvedRegistrySelection };

type RegistrySelectionOptions = { allowMissingReasoning?: boolean };

/** 档位属于选择而非身份。只比较 modelId 会让不同供应商的同名模型串用能力或档位。 */
export function sameModelIdentity(a: ModelSelection, b: ModelSelection): boolean {
  return a.providerId === b.providerId && a.modelId === b.modelId;
}

/** 加速卡和闲时票据只服务所属执行，不能随历史消息或 actor pin 变成普通会话偏好。 */
export function isExecutionOnlyProvider(providerId: string): boolean {
  return isHighspeedProviderId(providerId) ||
    providerId === OFF_PEAK_PROVIDER_IDS.zai || providerId === OFF_PEAK_PROVIDER_IDS.bigmodel;
}

// 隐藏供应商仍可供带执行凭据的内部请求精确查找，但不能作为普通会话的选择。
function isPublicProvider(provider: Provider): boolean {
  return provider.config.visibility !== "hidden" && !isExecutionOnlyProvider(provider.providerId);
}

function isEnabledModel(model: ProviderModel): boolean {
  return model.config.enabled !== false;
}

/** 默认推荐和目录共用一次已应用的视图。嵌入宿主也可直接提供 Registry，不能假设已剔除停用成员。 */
export function getRegistrySelectionView(registry: ProviderRegistryModelSource): ProviderRegistryView {
  const view = registry.getView();
  return {
    revision: view.revision,
    providers: view.providers.filter(isPublicProvider).map((provider) =>
      provider.models.every(isEnabledModel)
        ? provider
        : { ...provider, models: provider.models.filter(isEnabledModel) },
    ),
  };
}

/** 一次枚举只读一个已应用版本，不缓存候选或某个会话的当前项。 */
export function listRegistryBackedModels(
  registry: ProviderRegistryModelSource,
): ZCodeModelOption[] {
  return getRegistrySelectionView(registry).providers.flatMap((provider) =>
    provider.models.map((model) => toModelOption(provider, model)),
  );
}

export function getRegistryBackedModel(
  registry: ProviderRegistryModelSource,
  selection: ModelSelection,
): ZCodeModelOption | undefined {
  const resolved = resolveRegistryModelSelection(registry, selection);
  return resolved && toModelOption(resolved.provider, resolved.model);
}

/**
 * 为连通性等辅助调用补齐最低推理档位。Factory 只接受完整执行选择，
 * 因而必须在创建 Model 之前完成，不能等 Model 创建后再 bind。
 */
export function completeAuxiliaryRegistryModelSelection(
  registry: ProviderRegistryModelSource,
  selection: ModelSelection,
): ModelSelection {
  const { providerId, modelId } = selection;
  // 探测是公开选型，不是携带执行凭据的内部请求。只用目标身份查找，既不能从
  // 原始索引捞回隐藏/停用成员，也不能把当前会话的档位带入连接测试。
  const target = resolveRegistryOwnedModelSelection(
    registry,
    { providerId, modelId },
    { allowMissingReasoning: true },
  );
  if (!target) {
    throw createRegistrySelectionProtocolError({ ok: false, code: "provider-not-found", providerId });
  }
  const reasoningLevel = target.model.config.optionSpecs.reasoningLevel.values[0];
  if (!reasoningLevel) {
    throw createRegistrySelectionProtocolError({
      ok: false,
      code: "reasoning-level-missing",
      providerId,
      modelId,
    });
  }
  return { providerId, modelId, options: { reasoningLevel } };
}

export function resolveRegistryOwnedSelection(
  registry: ProviderRegistryModelSource,
  requested: string,
  configuredDefault?: ModelSelection,
  options?: RegistrySelectionOptions,
): ResolvedRegistrySelection | undefined {
  // 旧字符串只含身份，先对整张视图 normalize 会把已下架的型号抹成 undefined，
  // 绕过所属 Provider 的精确报错。与结构化切换共用当前索引即可。
  const selection = requested.trim() === "main"
    ? configuredDefault
    : parseProviderQualifiedModelSelection(requested);
  return selection ? resolveRegistryOwnedModelSelection(registry, selection, options) : undefined;
}

export function parseProviderQualifiedModelSelection(
  requested: string,
): ModelSelection | undefined {
  const normalized = requested.trim();
  const separator = normalized.indexOf("/");
  if (separator <= 0 || separator === normalized.length - 1) return undefined;
  const providerId = normalized.slice(0, separator).trim();
  const modelId = normalized.slice(separator + 1).trim();
  return providerId && modelId ? { providerId, modelId } : undefined;
}

/**
 * 解析由 Registry 已接管 Provider 的模型选择。
 *
 * 返回 undefined 表示该 Provider 不属于公开候选。公开 Provider 缺少指定 Model 时，
 * 必须直接报错，不能再回退 Turn Overlay 或临时 Provider 快照。
 */
export function resolveRegistryOwnedModelSelection(
  registry: ProviderRegistryModelSource,
  selection: ModelSelection,
  options?: RegistrySelectionOptions,
): ResolvedRegistrySelection | undefined {
  // 结构化 setModel、main 和兼容字符串入口都可以绕过目录，不能仅靠列表隐藏。
  const provider = registry.getProvider(selection.providerId);
  if (!provider || !isPublicProvider(provider)) return undefined;
  const result = resolveRegistryExecutionSelection(registry, selection);
  if (result.ok) return result.resolved;
  if (result.code === "provider-not-found") return undefined;
  // 只有旧选型入口允许暂存缺档位的身份，绝不把此兼容规则带入执行工厂。
  if (result.code === "reasoning-level-missing" && options?.allowMissingReasoning) {
    return resolveRegistryModelSelection(registry, selection);
  }
  throw createRegistrySelectionProtocolError(result);
}

/** 主会话、子代理、增强器和工作流在建模时重新校验同一份精确身份，不能信任旧候选快照。 */
export function resolveRegistryExecutionSelection(
  registry: ProviderRegistryModelSource,
  selection: ModelSelection,
): { ok: true; resolved: ResolvedRegistrySelection } | RegistrySelectionFailure {
  const validation = registry.validateSelection(selection);
  if (!validation.ok && (validation.code === "provider-not-found" || validation.code === "model-not-found")) {
    return validation;
  }
  const resolved = lookupRegistrySelection(registry, selection);
  if (!resolved) throw new Error("Registry Selection 校验与索引结果不一致");
  // 停用优先于档位问题。否则旧档位会把下架成员误报成仍可重新选档的候选。
  if (!isEnabledModel(resolved.model)) {
    return {
      ok: false,
      code: "model-not-found",
      providerId: selection.providerId,
      modelId: selection.modelId,
    };
  }
  return validation.ok ? { ok: true, resolved } : validation;
}

/** Registry 选择校验失败到稳定 Model 协议错误的唯一映射。 */
export function createRegistrySelectionProtocolError(
  validation: RegistrySelectionFailure,
): ModelProtocolError {
  switch (validation.code) {
    case "provider-not-found":
      return new ModelProtocolError(
        ModelErrorCode.ProviderNotFound,
        `Provider Registry 中不存在 Provider: ${validation.providerId}`,
      );
    case "model-not-found":
      return new ModelProtocolError(
        ModelErrorCode.ModelNotFound,
        `Provider Registry 中不存在 Model: ${validation.providerId}/${validation.modelId}`,
      );
    case "reasoning-level-missing":
      return new ModelProtocolError(
        ModelErrorCode.InvalidModelRequest,
        `Reasoning level is required for ${validation.providerId}/${validation.modelId}`,
      );
    case "reasoning-level-not-supported":
      return new ModelProtocolError(
        ModelErrorCode.InvalidModelRequest,
        `Reasoning effort "${validation.reasoningLevel}" is not supported by ${validation.providerId}/${validation.modelId}`,
      );
  }
}

export function resolveRegistryModelSelection(
  registry: ProviderRegistryModelSource,
  selection: ModelSelection,
): ResolvedRegistrySelection | undefined {
  const resolved = lookupRegistrySelection(registry, selection);
  return resolved && isPublicProvider(resolved.provider) && isEnabledModel(resolved.model)
    ? resolved
    : undefined;
}

/** 按完整身份复制选择，能力仍由 Registry 持有。内部执行和用户选型的可见范围不同。 */
function lookupRegistrySelection(
  registry: ProviderRegistryModelSource,
  selection: ModelSelection,
): ResolvedRegistrySelection | undefined {
  const provider = registry.getProvider(selection.providerId);
  const model = registry.getModel(selection.providerId, selection.modelId);
  if (!provider || !model) return undefined;
  return {
    provider,
    model,
    selection: {
      providerId: selection.providerId,
      modelId: selection.modelId,
      ...(selection.options ? { options: { ...selection.options } } : {}),
    },
  };
}

export function resolveRegistryThoughtLevel(
  selection: ResolvedRegistrySelection | undefined,
  requested?: string,
): string | undefined {
  const spec = selection?.model.config.optionSpecs.reasoningLevel;
  if (!spec) return undefined;
  return requested && spec.values.includes(requested) ? requested : undefined;
}

export function requireRegistryThoughtLevel(
  selection: ResolvedRegistrySelection,
  requested: string,
): string {
  const spec = selection.model.config.optionSpecs.reasoningLevel;
  if (!spec.values.includes(requested)) {
    throw new Error(`Unsupported reasoning effort: ${requested}`);
  }
  return requested;
}

// 协议容量是正整数。嵌入式目录或发现端点返回非法值时保持未知，不污染会话预算。
export function modelTokenLimit(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function toModelOption(provider: Provider, model: ProviderModel): ZCodeModelOption {
  const properties = model.config.properties;
  const optionSpecs = model.config.optionSpecs;
  const reasoning = optionSpecs.reasoningLevel;
  const providerLabel = provider.providerName?.trim();
  const contextWindow = modelTokenLimit(properties.contextWindow);
  const maxOutputTokens = modelTokenLimit(optionSpecs.maxOutputTokens.max);
  const defaultLevel = reasoning.values.at(-1);
  return {
    ref: { providerId: provider.providerId, modelId: model.modelId },
    label: model.modelId,
    // 未命名时由读侧显示 providerId，不能把合成的名字当作真实名称交给工作流。
    ...(providerLabel ? { providerLabel } : {}),
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    reasoning: {
      levels: reasoning.values.map((level) => ({ value: level, label: level })),
      ...(defaultLevel === undefined ? {} : { defaultLevel }),
    },
    properties: {
      // 协议候选是独立快照，不能把 Registry 的格式对象交给各会话共享。
      inputFormat: { ...properties.inputFormat },
      outputFormat: { ...properties.outputFormat },
    },
  };
}

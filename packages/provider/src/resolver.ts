/* oxlint-disable eslint(max-lines) -- Resolver 同时产出 Settings 分层结果与唯一 Registry 完整类型证明。 */
import type { z } from "zod";
import type { completeModelConfigDataSchema } from "@zcode/shared/model-config";
import type {
  completeApiKeyAccessDataSchema,
  completeZhipuAccountAccessDataSchema,
  completeProviderConfigDataSchema,
} from "./config/provider-data-schema.js";
import type { ConfigValidationIssue } from "./config-overlay.js";
import {
  type ApiKeyAccessConfig,
  ModelConfig,
  ModelConfigRules,
  type ModelConfigRuleResolutionInput,
  type ZhipuAccountAccessConfig,
  type ModelId,
  ProviderConfig,
  type ProviderConfigRule,
  ProviderConfigMap,
  type ProviderTemplateMap,
  type ProviderId,
} from "./config/index.js";
import { applyExternalModelCapability } from "./external-model-capability.js";
import type { ExternalModelCapabilityLookup } from "./external-model-capability.js";
import { resolveOwnedOrder } from "./owned-order.js";
import type { AccountProviderStates } from "./account-provider-state.js";

export type RegistryZhipuAccountAccessConfig = ZhipuAccountAccessConfig &
  z.infer<typeof completeZhipuAccountAccessDataSchema>;

export type RegistryProviderAccessConfig =
  | (ApiKeyAccessConfig & z.infer<typeof completeApiKeyAccessDataSchema>)
  | RegistryZhipuAccountAccessConfig;

export type RegistryProviderConfig = ProviderConfig &
  z.infer<typeof completeProviderConfigDataSchema> & {
    readonly access: RegistryProviderAccessConfig;
  };

export type RegistryProviderConfigObject = z.infer<typeof completeProviderConfigDataSchema>;

export function serializeRegistryProviderConfig(
  config: RegistryProviderConfig,
): RegistryProviderConfigObject {
  return {
    group: config.group,
    ...(config.logo === undefined ? {} : { logo: config.logo }),
    access:
      config.access.type !== "zhipu-account"
        ? {
            type: config.access.type,
            apiKey: config.access.apiKey,
            ...(config.access.apiKeyManagementUrl === undefined
              ? {}
              : { apiKeyManagementUrl: config.access.apiKeyManagementUrl }),
          }
        : {
            type: config.access.type,
            accountType: config.access.accountType,
            mode: config.access.mode,
            entitled: config.access.entitled,
          },
    api: {
      type: config.api.type,
      baseUrl: config.api.baseUrl,
      ...(config.api.headers == null ? {} : { headers: config.api.headers }),
    },
    ...(config.builtinModelIds == null ? {} : { builtinModelIds: [...config.builtinModelIds] }),
    ...(config.personalModelIds == null ? {} : { personalModelIds: [...config.personalModelIds] }),
    ...(config.modelOrder == null ? {} : { modelOrder: [...config.modelOrder] }),
    ...(config.visibility === undefined ? {} : { visibility: config.visibility }),
  };
}

export type RegistryModelConfig = ModelConfig & z.infer<typeof completeModelConfigDataSchema>;

export type RegistryModelConfigObject = z.infer<typeof completeModelConfigDataSchema>;

export function serializeRegistryModelConfig(
  config: RegistryModelConfig,
): RegistryModelConfigObject {
  return {
    enabled: config.enabled,
    properties: {
      requiresMfjsToolSchema: config.properties.requiresMfjsToolSchema,
      contextWindow: config.properties.contextWindow,
      inputFormat: {
        supportsText: config.properties.inputFormat.supportsText,
        supportsImage: config.properties.inputFormat.supportsImage,
        supportsVideo: config.properties.inputFormat.supportsVideo,
        supportsAudio: config.properties.inputFormat.supportsAudio,
        supportsPdf: config.properties.inputFormat.supportsPdf,
      },
      outputFormat: { supportsText: config.properties.outputFormat.supportsText },
      supportsToolCall: config.properties.supportsToolCall,
      supportsJsonSchemaOutput: config.properties.supportsJsonSchemaOutput,
      supportsNativeWebSearch: config.properties.supportsNativeWebSearch,
      supportsMidConversationSystem: config.properties.supportsMidConversationSystem,
    },
    optionSpecs: {
      reasoningLevel: config.optionSpecs.reasoningLevel,
      maxOutputTokens: config.optionSpecs.maxOutputTokens,
    },
  };
}

export type RegistryConfigResult<T> =
  | { readonly ok: true; readonly config: T }
  | { readonly ok: false; readonly issues: readonly ConfigValidationIssue[] };

export function createRegistryProviderConfig(
  config: ProviderConfig,
  path: readonly string[] = ["provider"],
): RegistryConfigResult<RegistryProviderConfig> {
  const issues = config.validateComplete(path);
  return issues.length > 0
    ? { ok: false, issues: Object.freeze([...issues]) }
    : { ok: true, config: config as RegistryProviderConfig };
}

export function createRegistryModelConfig(
  config: ModelConfig,
  path: readonly string[] = ["model"],
): RegistryConfigResult<RegistryModelConfig> {
  const issues = config.validateComplete(path);
  return issues.length > 0
    ? { ok: false, issues: Object.freeze([...issues]) }
    : { ok: true, config: config as RegistryModelConfig };
}

export interface ProviderConfigResolverInput {
  readonly zcodeBuiltinProviders: ProviderConfigMap;
  readonly zcodeBuiltinProviderTemplates?: ProviderTemplateMap;
  readonly personalProviders: ProviderConfigMap;
  readonly zcodeBuiltinModelRules: ModelConfigRules;
  readonly personalModels: ModelConfigRules;
  readonly accountProviders: ProviderConfigMap;
  readonly accountStates?: AccountProviderStates;
  readonly personalProviderOrder?: readonly ProviderId[];
  /**
   * 外部模型能力目录（models.dev），可选。
   *
   * 定位：ZCode 不再以本地表作为模型能力的权威源。模型「支持什么」由这份外部
   * 目录提供，本地规则退化为查不到时的兜底。缺省或为 null 时行为与改造前一致——
   * 目录暂时不可用绝不能把模型能力清空。
   */
  readonly externalModelCapabilities?: ExternalModelCapabilityLookup | null;
}

export interface ResolvedProviderModelCandidate {
  readonly kind: "candidate";
  readonly modelId: ModelId;
  readonly source: "builtin" | "personal";
  readonly config: ModelConfig;
  readonly effectiveBuiltinConfig: ModelConfig;
  readonly issues: readonly ConfigValidationIssue[];
  readonly enabled: boolean;
  readonly executable: boolean;
  readonly selectable: boolean;
}

export type ResolvedProviderModel = ResolvedProviderModelCandidate;

export interface ResolvedProvider extends Pick<ProviderConfigRule, "templateId" | "providerName"> {
  readonly enabled: boolean;
  readonly providerId: ProviderId;
  readonly config: ProviderConfig;
  readonly templateConfig?: ProviderConfig;
  readonly effectiveBuiltinConfig?: ProviderConfig;
  readonly providerIssues: readonly ConfigValidationIssue[];
  readonly models: readonly ResolvedProviderModel[];
}

export interface ProviderModel {
  readonly modelId: ModelId;
  readonly config: RegistryModelConfig;
}

export interface Provider extends Pick<ProviderConfigRule, "templateId" | "providerName"> {
  readonly providerId: ProviderId;
  readonly config: RegistryProviderConfig;
  readonly models: readonly ProviderModel[];
}

export interface ProviderConfigResolution {
  readonly effectiveBuiltinProviders: ProviderConfigMap;
  readonly effectiveProviders: ProviderConfigMap;
  readonly resolvedProviders: readonly ResolvedProvider[];
  readonly registryProviders: readonly Provider[];
  readonly issues: readonly ConfigValidationIssue[];
}

export class ProviderConfigResolver {
  resolve(input: ProviderConfigResolverInput): ProviderConfigResolution {
    const accountProviders = new ProviderConfigMap(
      input.accountProviders
        .entries()
        .filter(([providerId]) => input.zcodeBuiltinProviders.has(providerId))
        .map(([providerId, config]) => [providerId, config.withoutGroup()] as const),
    );
    const concreteBuiltinProviders = input.zcodeBuiltinProviders.overlay(accountProviders);
    const providerTemplates = input.zcodeBuiltinProviderTemplates;
    const effectiveBuiltinProviders = concreteBuiltinProviders.mapConfigs((concrete, _id, rule) => {
      const template = rule.templateId
        ? providerTemplates?.get(rule.templateId)?.config
        : undefined;
      return template ? template.overlay(concrete) : concrete;
    });
    const personalProviders = input.personalProviders.mapConfigs((config, providerId) =>
      effectiveBuiltinProviders.has(providerId) ? config.withoutGroup() : config,
    );
    const templatePersonalProviders = personalProviders.mapConfigs((personal, providerId, rule) => {
      if (effectiveBuiltinProviders.has(providerId)) return personal;
      const template = rule.templateId
        ? providerTemplates?.get(rule.templateId)?.config
        : undefined;
      return template ? template.overlay(personal) : personal;
    });
    // 旧版模型配置迁移可能只保留 API 地址，缺失 templateId。只补展示素材，
    // 不补整份模板，避免更改用户的模型成员、认证或请求行为。
    const templateLogos = new Map<string, ProviderConfig["logo"]>();
    for (const [, template] of providerTemplates?.entries() ?? []) {
      const { api, logo } = template.config;
      if (!api?.type || !api.baseUrl || !logo) continue;
      const key = `${api.type}:${api.baseUrl.replace(/\/+$/, "")}`;
      if (templateLogos.has(key) && templateLogos.get(key)?.key !== logo.key) {
        templateLogos.set(key, undefined);
      } else if (!templateLogos.has(key)) {
        templateLogos.set(key, logo);
      }
    }
    const effectiveProviders = effectiveBuiltinProviders
      .overlay(templatePersonalProviders)
      .mapConfigs((config) => {
        if (config.logo !== undefined || !config.api?.type || !config.api.baseUrl) return config;
        const logo = templateLogos.get(
          `${config.api.type}:${config.api.baseUrl.replace(/\/+$/, "")}`,
        );
        return logo ? config.overlay(new ProviderConfig({ logo })) : config;
      });
    const issues: ConfigValidationIssue[] = [];
    const resolvedProviders: ResolvedProvider[] = [];
    const registryProviders: Provider[] = [];
    // 外部能力目录只在「内置规则之后、个人规则之前」生效：
    // 内置规则负责连接语义，外部目录负责能力事实，用户显式配置必须最后落地。
    const externalCapabilities = input.externalModelCapabilities ?? null;
    const personalModelRules = ModelConfigRules.composeEffective(
      ModelConfigRules.empty(),
      input.personalModels,
    );

    for (const providerId of resolveProviderOrder(input, effectiveProviders)) {
      const rule = effectiveProviders.getRule(providerId)!;
      const { config, providerName } = rule;
      // 账号不再支持总禁用；旧覆盖值不能让无开关的账号永久失效，其他资格仍正常校验。
      const enabled = config.access?.type === "zhipu-account" || (rule.enabled ?? true);
      const providerPath = ["providers", providerId];
      const registryProviderResult = createRegistryProviderConfig(config, providerPath);
      const providerIssues: ConfigValidationIssue[] = registryProviderResult.ok
        ? []
        : [...registryProviderResult.issues];
      const templateId = rule.templateId ?? undefined;
      const templateConfig = templateId ? providerTemplates?.get(templateId)?.config : undefined;
      if (templateId && !templateConfig) {
        providerIssues.push({
          code: "missing-template",
          path: [...providerPath, "templateId"],
          message: `Provider Template 不存在: ${templateId}`,
        });
      }
      issues.push(...providerIssues);
      // 在售名单：目录派生为主，本地只保留目录查不到的例外。
      //
      // 过去 `builtinModelIds` 是手抄的上游模型表——上游发新模型就得有人改 JSON，
      // 改慢了用户就看不到。现在名单从 models.dev 派生：目录里该 provider 下的
      // 对话模型即为在售集合；本地 JSON 只留 `catalogModelExceptions`，
      // 用来表达「目录还没收录、但我们确认在售」的极少数模型。
      //
      // 目录不可用时 `resolveBuiltinModelIds` 会原样返回本地名单，
      // 行为退回改造前，绝不让用户因为网络问题看不到任何模型。
      const builtinModelIds = resolveBuiltinModelIds(config, externalCapabilities);
      const personalModelIds = config.personalModelIds ?? [];
      const builtinIdsInOrder = uniqueInOrder(builtinModelIds);
      const builtinIds = new Set(builtinIdsInOrder);
      const personalIdsInOrder = uniqueInOrder(personalModelIds).filter(
        (modelId) => !builtinIds.has(modelId),
      );
      const orderedModelIds = resolveOwnedOrder(
        builtinIdsInOrder,
        personalIdsInOrder,
        config.modelOrder ?? [],
      );
      const accessEntitled =
        config.access?.type !== "zhipu-account" || config.access.entitled === true;
      // 账号权益与当前连接是两件事。非当前账号仍保留设置展示，不向普通 Registry 发布模型。
      // Off-Peak 不定义 current，沿用其独立调度、隐藏和鉴权规则。
      const accountCurrent = input.accountStates?.[providerId]?.current !== false;
      const providerExecutable =
        enabled && accessEntitled && accountCurrent && providerIssues.length === 0;
      const models = orderedModelIds.map((modelId): ResolvedProviderModel => {
        const ruleInput: ModelConfigRuleResolutionInput = {
          providerId,
          templateId,
          modelId,
          apiType: config.api?.type,
          baseUrl: config.api?.baseUrl,
        };
        // 能力事实来源的优先级：外部目录 > 本地内置规则。
        // 本地能力表是「社区共识的手抄副本」，漏一条就静默降级；外部目录是同一份
        // 共识的权威源。目录查不到时退回内置规则，绝不清空能力。
        const capability = externalCapabilities?.lookup(modelId) ?? null;
        const modelConfig = personalModelRules.resolveOver(
          applyExternalModelCapability(input.zcodeBuiltinModelRules.resolve(ruleInput), capability),
          ruleInput,
        );
        // 「恢复默认」的基线不叠加外部能力：它是用户回退的目标，必须保持
        // 内置语义本身。否则用户永远回不到真正的默认值。
        const effectiveBuiltinConfig = input.zcodeBuiltinModelRules.resolve(ruleInput);
        const registryModelResult = createRegistryModelConfig(modelConfig, [
          ...providerPath,
          "models",
          modelId,
        ]);
        const modelIssues = registryModelResult.ok ? [] : registryModelResult.issues;
        issues.push(...modelIssues);
        const modelEnabled = modelConfig.enabled === true;
        const executable = providerExecutable && modelEnabled && modelIssues.length === 0;
        const selectable = executable && config.visibility !== "hidden";
        return Object.freeze({
          kind: "candidate",
          modelId,
          source: builtinIds.has(modelId) ? "builtin" : "personal",
          config: modelConfig,
          effectiveBuiltinConfig,
          issues: Object.freeze(modelIssues),
          enabled: modelEnabled,
          executable,
          selectable,
        });
      });

      const resolvedProvider = Object.freeze({
        providerId,
        enabled,
        providerName,
        templateId,
        config,
        ...(templateConfig ? { templateConfig } : {}),
        ...(effectiveBuiltinProviders.get(providerId)
          ? { effectiveBuiltinConfig: effectiveBuiltinProviders.get(providerId) }
          : {}),
        providerIssues: Object.freeze([...providerIssues]),
        models: Object.freeze(models),
      });
      resolvedProviders.push(resolvedProvider);

      if (!registryProviderResult.ok || providerIssues.length > 0) {
        continue;
      }
      const validModels = models
        .filter((model) => model.executable)
        .map(({ modelId, config: modelConfig }) => {
          const result = createRegistryModelConfig(modelConfig, [
            ...providerPath,
            "models",
            modelId,
          ]);
          if (!result.ok)
            throw new Error(`Registry Model 完整性结果不一致: ${providerId}/${modelId}`);
          return Object.freeze({ modelId, config: result.config });
        });
      if (validModels.length === 0) continue;
      registryProviders.push(
        Object.freeze({
          providerId,
          providerName,
          templateId,
          config: registryProviderResult.config,
          models: Object.freeze(validModels),
        }),
      );
    }

    return Object.freeze({
      effectiveBuiltinProviders,
      effectiveProviders,
      resolvedProviders: Object.freeze(resolvedProviders),
      registryProviders: Object.freeze(registryProviders),
      issues: Object.freeze(issues),
    });
  }
}

function uniqueInOrder(modelIds: readonly ModelId[]): readonly ModelId[] {
  const seen = new Set<ModelId>();
  return modelIds.filter((modelId) => {
    if (seen.has(modelId)) return false;
    seen.add(modelId);
    return true;
  });
}

/**
 * 计算某个供应商的在售模型名单。
 *
 * 顺序：目录派生 → 合并本地例外 → 目录不可用时退回本地名单。
 *
 * 为什么以目录为主：`builtinModelIds` 曾经是手抄的上游模型表，上游发新模型
 * 就得有人改 JSON，改慢一步用户就看不到新模型。这件事 models.dev 做得更好——
 * 它由社区持续维护同一份事实。
 *
 * 本地仍然保留两样东西，因为它们不是「上游有哪些模型」：
 * - `catalogProviderId`：这个模板对应目录里的哪个 provider（产品身份，一行一个）；
 * - `catalogModelExceptions`：目录尚未收录、但确认在售的极少数模型。
 *
 * 关键约束：目录派生失败时**必须**返回本地名单而不是空数组。
 * 返回空数组会让用户在离线或目录改版时突然一个模型都看不到——
 * 那比名单稍微过时严重得多。
 */
function resolveBuiltinModelIds(
  config: ProviderConfig,
  capabilities: ExternalModelCapabilityLookup | null,
): readonly ModelId[] {
  const local = config.builtinModelIds ?? [];
  if (!capabilities?.deriveModelIds) return local;

  const catalogProviderId =
    config.catalogProviderId?.trim() ||
    (config.api?.baseUrl
      ? capabilities.resolveProviderIdForBaseUrl?.(config.api.baseUrl) ?? null
      : null);
  if (!catalogProviderId) return local;

  const derived = capabilities.deriveModelIds(catalogProviderId);
  // deriveModelIds 返回 null 表示「无法确定」，不是「一个都没有」。
  if (!derived) return local;

  const exceptions = config.catalogModelExceptions ?? [];
  const seen = new Set<ModelId>();
  const merged: ModelId[] = [];
  // 例外在前：它们是产品明确要保留的模型，不应该因为目录顺序而后移。
  for (const modelId of [...exceptions, ...derived]) {
    if (seen.has(modelId)) continue;
    seen.add(modelId);
    merged.push(modelId);
  }
  return merged;
}

function resolveProviderOrder(
  input: ProviderConfigResolverInput,
  effectiveProviders: ProviderConfigMap,
): readonly ProviderId[] {
  const sourceIds = effectiveProviders.keys();
  const familyIds = sourceIds.filter((providerId) => {
    const group = effectiveProviders.get(providerId)?.group;
    return group === "zai-family" || group === "bigmodel-family";
  });
  const familySet = new Set(familyIds);
  const builtinIds = input.zcodeBuiltinProviders
    .keys()
    .filter((providerId) => !familySet.has(providerId));
  const builtinSet = new Set(builtinIds);
  const personalIds = input.personalProviders
    .keys()
    .filter((providerId) => !builtinSet.has(providerId) && !familySet.has(providerId));
  return [
    ...familyIds,
    ...resolveOwnedOrder(builtinIds, personalIds, input.personalProviderOrder ?? []),
  ];
}

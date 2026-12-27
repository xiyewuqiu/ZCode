import type { ModelCatalogEntry, ModelCatalogPort } from "@zcode/contracts";
import type { ModelSelection } from "@zcode/shared/model-selection";
import type { ProviderRegistryModelSource } from "./provider-registry-model-runtime.js";
import { listRegistryBackedModels, sameModelIdentity } from "./provider-registry-selection.js";

interface ModelCatalogPortDeps {
  registry: ProviderRegistryModelSource;
  /** 读取发起工作流的会话，而不是进程默认值或上次列举时的选择。 */
  currentSelection: () => ModelSelection | undefined;
}

/** ListModels 与工作流只裁剪主模型候选，不另算可见性、能力或默认档位。 */
export function createModelCatalogPort(deps: ModelCatalogPortDeps): ModelCatalogPort {
  return {
    listModels(): ModelCatalogEntry[] {
      // Registry 和 Session 都能在两次工具调用之间变更。只保留读取入口，不冻结构造期目录。
      const current = deps.currentSelection();
      return listRegistryBackedModels(deps.registry).map((option) => {
        const { ref, providerLabel, reasoning, contextWindow, disabledReason } = option;
        return {
          providerId: ref.providerId,
          modelId: ref.modelId,
          ...(providerLabel ? { providerLabel } : {}),
          reasoningLevels: reasoning?.levels.map((level) => level.value) ?? [],
          ...(reasoning?.defaultLevel === undefined
            ? {}
            : { defaultReasoningLevel: reasoning.defaultLevel }),
          ...(contextWindow === undefined ? {} : { contextWindow }),
          ...(disabledReason === undefined ? {} : { disabledReason }),
          current: current !== undefined && sameModelIdentity(current, ref),
        };
      });
    },
  };
}

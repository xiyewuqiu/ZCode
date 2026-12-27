import type { IDisposable } from "@zcode/rpc";
import type { ModelSelectionView } from "@zcode/provider";

/**
 * Provider Registry 的只读选择投影来源。
 *
 * Host 只用这份投影判断模型执行是否可以启动；Worker 仍持有完整 Registry，
 * 这里不能扩张成 runtimeModel 并覆盖 Worker 的执行事实源。
 */
export interface ModelSelectionReadinessSource {
  getView(): Promise<ModelSelectionView>;
  onDidChange?: (listener: (view: ModelSelectionView) => void) => IDisposable;
}

export interface ZCodeAgentProviderReadinessSnapshot {
  readonly providerCount: number;
  readonly revision: string;
  readonly readiness: {
    readonly ready: boolean;
    readonly providerId?: string;
    readonly modelId?: string;
  };
}

export function createProviderReadinessSnapshotFromSelectionView(
  view: ModelSelectionView,
): ZCodeAgentProviderReadinessSnapshot {
  for (const provider of view.providers) {
    const model = provider.models[0];
    if (!model) continue;
    return {
      providerCount: view.providers.length,
      revision: `model-selection:${view.revision}`,
      readiness: {
        ready: true,
        providerId: provider.providerId,
        modelId: model.modelId,
      },
    };
  }
  return {
    providerCount: view.providers.length,
    revision: `model-selection:${view.revision}`,
    readiness: { ready: false },
  };
}

/**
 * 这些命令会触发模型执行，必须先刷新 Worker 内的 Provider Registry。
 * 修复原因：模型切换遗漏刷新屏障，会用存量 Worker 的旧 Registry 校验新下发的 Provider。
 * 复用同一刷新队列，成功后才下发切换命令，失败则直接拒绝本次切换。
 */
export function requiresProviderRegistryRefresh(commandType: string): boolean {
  switch (commandType) {
    case "createSession":
    case "createSelectionSideSession":
    case "sendText":
    case "sendGoalCommand":
    case "compact":
    case "forkAssistant":
    case "editUserQuery":
    case "retryTurn":
    case "sendQueuedNow":
    case "switchModelConfig":
      return true;
    default:
      return false;
  }
}

import { traceContextToLogContext } from "../../deps.js";
import type { Model, ModelSelection } from "../../deps.js";
import type { AgentRuntimeInternal } from "../../internal.js";
import type { TurnAdmission } from "../turn/admission.js";
import { createTurnModel, resolveExecutionModelRetryBudget } from "../turn-model.js";
import {
  matchExecutionSelectionCreationFallback,
  resolveExecutionFallbackCandidates,
} from "../turn-execution-fallback.js";

/** 建模只报告本次结果。普通输入的持久化和 /compact 的失败终态由调用方分别处理。 */
export function createAdmittedModel(this: AgentRuntimeInternal, admission: TurnAdmission) {
  const {
    options,
    admittedModelSelection,
    highspeedFallbackSelection,
    rewindCommand,
    turnTraceContext,
  } = admission;
  let admittedModel: Model | undefined;
  let effectiveExecutionSelection = admittedModelSelection;
  let effectiveRequestDependencies = options?.modelExecution?.requestDependencies;
  let creationFallback:
    | {
        reason: "highspeed_selection_unavailable";
        fromModelSelection: ModelSelection;
        toModelSelection: ModelSelection;
      }
    | undefined;
  // 普通轮创建模型失败后仍要保留已接纳输入；这里只记下原始错误，由主生命周期落库并收尾。
  let creationFailure: { error: unknown } | undefined;
  // 创建期退回声明命中但所有候选都无法创建：TurnError 归因要带上该事实，Renderer 才能作废匹配卡。
  let creationFallbackUnavailable = false;
  try {
    admittedModel =
      rewindCommand === null
        ? createTurnModel(this, {
            requestDependencies: options?.modelExecution?.requestDependencies,
            selection: admittedModelSelection,
            // 带退回声明的执行句柄 0 次重试：失败立刻交给 turn step 退回会话模型。
            retryBudget: resolveExecutionModelRetryBudget({
              selection: admittedModelSelection,
              selectionFallback: options?.modelExecution?.selectionFallback,
            }),
          })
        : undefined;
  } catch (error) {
    let reportedCreationError = error;
    const creationFallbackMatch = matchExecutionSelectionCreationFallback({
      error,
      selection: admittedModelSelection,
      selectionFallback: options?.modelExecution?.selectionFallback,
      selectionScope: options?.modelExecution?.selectionScope,
    });
    const selectionFallback = options?.modelExecution?.selectionFallback;
    if (creationFallbackMatch && admittedModelSelection && selectionFallback) {
      const skippedCandidates: Array<{
        source: string;
        providerId: string;
        modelId: string;
        error: string;
      }> = [];
      const candidates = resolveExecutionFallbackCandidates({
        declaredTarget: selectionFallback.target,
        executionProviderId: admittedModelSelection.providerId,
        sessionSelection: highspeedFallbackSelection,
      });
      for (const candidate of candidates) {
        try {
          admittedModel = createTurnModel(this, { selection: candidate.selection });
          effectiveExecutionSelection = candidate.selection;
          effectiveRequestDependencies = undefined;
          creationFallback = {
            reason: creationFallbackMatch.reason,
            fromModelSelection: admittedModelSelection,
            toModelSelection: candidate.selection,
          };
          this.logger?.warn(
            "Execution model selection was unavailable; falling back before the request",
            {
              ...traceContextToLogContext(turnTraceContext),
              event: "model.execution_selection.creation_fallback",
              module: "core.runtime",
              status: "completed",
              reason: creationFallbackMatch.reason,
              fromProviderId: admittedModelSelection.providerId,
              fromModelId: admittedModelSelection.modelId,
              toProviderId: candidate.selection.providerId,
              toModelId: candidate.selection.modelId,
              toSource: candidate.source,
              ...(skippedCandidates.length > 0 ? { skippedCandidates } : {}),
              errorMessage: error instanceof Error ? error.message : String(error),
            },
          );
          break;
        } catch (fallbackError) {
          // Highspeed 已确认不可用后，若普通模型也无法创建，用户应看到可操作的普通模型错误，
          // 不能继续暴露隐藏执行 Provider 的 Registry 错误。
          reportedCreationError = fallbackError;
          skippedCandidates.push({
            source: candidate.source,
            providerId: candidate.selection.providerId,
            modelId: candidate.selection.modelId,
            error:
              fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
          });
        }
      }
      if (!creationFallback) {
        creationFallbackUnavailable = true;
        this.logger?.warn(
          "Execution model selection was unavailable and no fallback model could be created",
          {
            ...traceContextToLogContext(turnTraceContext),
            event: "model.execution_selection.creation_fallback_unavailable",
            module: "core.runtime",
            status: "failed",
            reason: creationFallbackMatch.reason,
            fromProviderId: admittedModelSelection.providerId,
            fromModelId: admittedModelSelection.modelId,
            skippedCandidates,
            errorMessage: error instanceof Error ? error.message : String(error),
          },
        );
      }
    }
    // Bug 根因：Provider/Model 在 Registry 中短暂缺失时，旧逻辑在请求前直接结束 Turn，
    // 请求期 selectionFallback 永远没有机会运行。成功创建声明目标后继续既有 Turn 主链。
    if (!admittedModel) {
      // Bug 根因：edit/retry 的 branch cut 已提交后，Registry 仍可能在 Core 创建模型前变化；
      // 已接纳输入必须提升为 TurnStarted + 持久消息，否则只剩历史截断，重启也无法恢复文本。
      // CR-01：上一版复制了一份落库流程并在主 try 外执行，附件、取消或存储失败会直接穿出，
      // TurnStarted 之后没有终态，原始创建错误也被覆盖。这里只记下错误，落库与终态交给主链。
      creationFailure = { error: reportedCreationError };
    }
  }
  return {
    admittedModel,
    effectiveExecutionSelection,
    effectiveRequestDependencies,
    creationFallback,
    creationFailure,
    creationFallbackUnavailable,
  };
}

export type AdmittedModel = ReturnType<typeof createAdmittedModel>;

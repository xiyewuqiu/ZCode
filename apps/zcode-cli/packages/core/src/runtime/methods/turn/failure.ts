import { CoreErrorType, traceContextToLogContext } from "../../deps.js";
import type { MessageId, TurnMachineImpl } from "../../deps.js";
import {
  appendTurnOutcomeEvent,
  createTurnFailureError,
  isExternalTurnFault,
  isTurnCancellationError,
} from "../../helpers/turn-errors.js";
import type { AgentRuntimeInternal } from "../../internal.js";
import type { ActiveTurnSteeringState } from "../../types.js";
import { appendInterruptMarker } from "../interrupt-marker.js";
import type { AdmittedModel } from "../model/creation.js";
import type { RegularTurnLoopState } from "../turn-loop-state.js";
import { recordTurnUsageFact } from "../usage-observability.js";
import type { TurnAdmission } from "./admission.js";

export const MODEL_CREATION_FAILED_MESSAGE = "Model creation failed";
export const MODEL_CREATION_TURN_PHASE = "model_creation";
const TURN_EXECUTION_FAILED_MESSAGE = "Turn execution failed";

export function resolveTurnFailure(
  this: AgentRuntimeInternal,
  error: unknown,
  turnAbortSignal: AbortSignal,
  { turnTraceContext }: TurnAdmission,
  { creationFailure }: AdmittedModel,
) {
  // CR-01：创建失败轮进入主链只为保留已接纳输入。落库中的普通失败不能覆盖模型创建错误，
  // 只记 warn。用户取消仍收口为 cancelled；宿主 fault 只经 abort signal 传入，
  // createTurnFailureError 会先于创建错误识别它。
  const reportedCreationFailure =
    creationFailure && !isTurnCancellationError(error, turnAbortSignal)
      ? creationFailure
      : undefined;
  if (reportedCreationFailure && error !== reportedCreationFailure.error) {
    this.logger?.warn("Accepted input persistence failed after model creation failed", {
      ...traceContextToLogContext(turnTraceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "turn.model_creation.input_persistence_failed",
      module: "core.runtime",
      status: "failed",
    });
  }
  const fallbackMessage = reportedCreationFailure
    ? MODEL_CREATION_FAILED_MESSAGE
    : TURN_EXECUTION_FAILED_MESSAGE;
  const coreError = createTurnFailureError(
    reportedCreationFailure ? reportedCreationFailure.error : error,
    turnAbortSignal,
    fallbackMessage,
  );
  const preserveQueueAutoDrainOnCancel =
    coreError.type === CoreErrorType.TurnCancelled &&
    this.activeForegroundExecution?.preserveQueueAutoDrainOnCancel === true;
  return { coreError, fallbackMessage, preserveQueueAutoDrainOnCancel, reportedCreationFailure };
}

export async function recordFailedTurn(
  this: AgentRuntimeInternal,
  admission: TurnAdmission,
  failure: ReturnType<typeof resolveTurnFailure>,
  context: {
    activeTurn: ActiveTurnSteeringState | undefined;
    creationFallbackUnavailable: boolean;
    loopState: RegularTurnLoopState | undefined;
    turnAbortSignal: AbortSignal;
    turnMachine: TurnMachineImpl;
    userMessageId: MessageId | undefined;
  },
): Promise<never> {
  const { events, options, turnId, turnStartedAtMs, turnTraceContext } = admission;
  const { coreError, fallbackMessage, preserveQueueAutoDrainOnCancel, reportedCreationFailure } =
    failure;
  const {
    activeTurn,
    creationFallbackUnavailable,
    loopState,
    turnAbortSignal,
    turnMachine,
    userMessageId,
  } = context;
  // 停止的轮次给模型留中断标记；send-now 抢占是为了交付下一条输入，不加标记。
  // 修复原因：宿主外部故障中止本轮时，被取消的工具结果已写成停止文字，却没有标记；
  // 它同样是中止，与用户停止一样留标记。
  const abortedTurn =
    coreError.type === CoreErrorType.TurnCancelled ||
    isExternalTurnFault(turnAbortSignal?.reason);
  if (loopState && abortedTurn && !preserveQueueAutoDrainOnCancel) {
    await appendInterruptMarker(this, loopState, turnTraceContext);
  }
  if (coreError.type === CoreErrorType.TurnCancelled) {
    await this.pauseActiveTargetForCancellation(turnTraceContext);
    if (activeTurn) {
      await this.fallbackPendingGuidesToQueue({
        activeTurn,
        events,
        reasonCode: "guide.turnInterrupted",
        traceContext: turnTraceContext,
      });
    }
  }
  // 普通 TurnError 只结束当前 turn，不撤销已经 accepted 的 future input。
  // V4 TurnError 投影将队列切成 error-paused，runtime 同步关闭行内 drain，
  // 保留排队输入，等待用户显式继续。
  if (activeTurn && coreError.type !== CoreErrorType.TurnCancelled) {
    const pendingInputs = (await this.rebuildProjection()).pendingSteerInputs;
    if (pendingInputs.length > 0) {
      this.queueAutoDrain = false;
      this.queueExternalDrainActive = false;
    }
  } else if (
    activeTurn &&
    coreError.type === CoreErrorType.TurnCancelled &&
    !preserveQueueAutoDrainOnCancel &&
    activeTurn.pendingInputs.length > 0
  ) {
    // runtime 授权位与投影同步：投影在 TurnComplete(cancelled)+queue>0 时把
    // queue.autoDrain 置 false（held），runtime 的 drain 门也必须同步翻转，
    // 否则 held 期间新起的 turn 会把后续入队项 drain 掉，与投影语义分叉。
    this.queueAutoDrain = false;
    this.queueExternalDrainActive = false;
  }

  // background wake 可能在 loopState 初始化前取消；此时仍要保留已 dequeue 的结果事实。
  const backgroundSubagentResultConsumed =
    options?.backgroundSubagentResultConsumed === true ||
    loopState?.backgroundSubagentResultConsumed === true;
  const workflowResultConsumed =
    options?.workflowResultConsumed === true || loopState?.workflowResultConsumed === true;
  await appendTurnOutcomeEvent(this, {
    coreError,
    events,
    durationMs: Date.now() - turnMachine.state.startedAt.getTime(),
    turnPhase: reportedCreationFailure ? MODEL_CREATION_TURN_PHASE : turnMachine.state.phase,
    inputId: options?.inputId,
    highspeedCardId: options?.intent?.highspeed?.cardId,
    highspeedFallbackUnavailable:
      creationFallbackUnavailable || loopState?.highspeedFallbackUnavailable === true,
    traceContext: turnTraceContext,
    fallbackMessage,
    logEvent: "turn.failed",
    logLabel: "Turn",
    preserveQueueAutoDrainOnCancel,
    backgroundSubagentResultConsumed,
    workflowResultConsumed,
    historyRoundCount: loopState?.historyRoundCount,
  });
  await recordTurnUsageFact(this, {
    completedAt: Date.now(),
    error: coreError,
    events,
    startedAt: turnStartedAtMs,
    status: coreError.type === CoreErrorType.TurnCancelled ? "cancelled" : "error",
    traceContext: turnTraceContext,
    turnId,
    userMessageId,
  });
  throw coreError;
}

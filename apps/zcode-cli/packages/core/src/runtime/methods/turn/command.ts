import { beginLocalTurnPreparation } from "@zcode/contracts";
import {
  CoreErrorType,
  SessionEventType,
  runWithContextAsync,
  traceContextToLogContext,
  TurnMachineImpl,
} from "../../deps.js";
import type { HookRunResult, SessionGoal, TurnState } from "../../deps.js";
import {
  appendTurnOutcomeEvent,
  createTurnAbortScope,
  createTurnFailureError,
  isTurnCancellationError,
  throwIfTurnAborted,
} from "../../helpers/turn-errors.js";
import type { AgentRuntimeInternal } from "../../internal.js";
import type {
  ActiveTurnStartReservation,
  ActiveTurnSteeringState,
  ExecuteTurnOptions,
  TurnResult,
} from "../../types.js";
import { rebuildContextPrefix } from "../context-refresh.js";
import {
  closeGoalStateChangeReminderDeferral,
  openGoalStateChangeReminderDeferral,
} from "../goal-state-reminder.js";
import { stageSessionStartContext } from "../hooks.js";
import { createAdmittedModel } from "../model/creation.js";
import { maybeStartSessionTitleGeneration } from "../session-title.js";
import type { RegularTurnLoopState } from "../turn-loop-state.js";
import { applySubmissionExecutionState } from "../turn-model.js";
import { finishOutputTokenRecovery } from "../turn-output-token-continuation.js";
import { captureTurnAdmission } from "./admission.js";
import { completeBlockedPrompt, completeRegularTurn } from "./completion.js";
import {
  MODEL_CREATION_FAILED_MESSAGE,
  MODEL_CREATION_TURN_PHASE,
  recordFailedTurn,
  resolveTurnFailure,
} from "./failure.js";
import { runRegularTurnLoop } from "./loop.js";
import { prepareRegularTurnLoop } from "./prepare-loop.js";
import { persistTurnPrompt } from "./prompt.js";
import { createTurnPhases, persistTurnStart } from "./start.js";
import { releaseTurnResources } from "./release.js";

const TARGET_RUN_HEARTBEAT_MS = 15_000;

export async function executeTurnCommand(
  this: AgentRuntimeInternal,
  input: string,
  attachments?: TurnState["attachments"],
  options?: ExecuteTurnOptions,
  startReservation?: ActiveTurnStartReservation,
): Promise<TurnResult> {
  const admission = captureTurnAdmission.call(this, input, attachments, options, startReservation);
  options = admission.options;
  const {
    compactInstructions,
    displayInput,
    events,
    rewindCommand,
    targetRunInputID,
    traceId,
    turnId,
    turnStartedAtMs,
    turnTraceContext,
  } = admission;
  let turnMachine = TurnMachineImpl.create(this.sessionId, this.turnNumber, input, traceId, turnId);
  this.currentTurnFileChanges = new Map();
  if (!startReservation) this.reserveTurnStart(turnId, turnTraceContext, "regular");

  const turnAbortScope = createTurnAbortScope(options?.abortSignal);
  const turnAbortSignal = turnAbortScope.signal;
  let activeTurn: ActiveTurnSteeringState | undefined;
  let startedTarget: SessionGoal | null = null;
  let targetRunHeartbeat: ReturnType<typeof setInterval> | undefined;
  let loopState: RegularTurnLoopState | undefined;
  let shouldRetryTitleGenerationAfterTurn = false;
  let turnFailureHandled = false;
  const phases = createTurnPhases.call(this, turnTraceContext);
  const { startTurnPhase, completeTurnPhase } = phases;
  const turnTelemetry = this.agentTelemetry.turn({
    inputSource: options?.inputSource,
    traceContext: turnTraceContext,
    turnNumber: this.turnNumber,
  });

  const execute = () =>
    runWithContextAsync(turnTraceContext, async () => {
      const executionStartedAt = performance.timeOrigin + performance.now();
      beginLocalTurnPreparation(turnTraceContext, "execution")();
      throwIfTurnAborted(turnAbortSignal);
      const creation = createAdmittedModel.call(this, admission);
      const { admittedModel, creationFailure, creationFallback, creationFallbackUnavailable } = creation;
      if (creationFailure && compactInstructions !== null) {
        // /compact 不产生用户消息，创建失败直接写终态。
        turnFailureHandled = true;
        const coreError = createTurnFailureError(
          creationFailure.error,
          turnAbortSignal,
          MODEL_CREATION_FAILED_MESSAGE,
        );
        await appendTurnOutcomeEvent(this, {
          coreError,
          events,
          durationMs: Date.now() - turnStartedAtMs,
          turnPhase: MODEL_CREATION_TURN_PHASE,
          inputId: options?.inputId,
          // 卡身份仍以接纳时冻结的 intent 为准，不能依赖分页窗口中的 userInput 反查。
          highspeedCardId: options?.intent?.highspeed?.cardId,
          highspeedFallbackUnavailable: creationFallbackUnavailable,
          traceContext: turnTraceContext,
          fallbackMessage: MODEL_CREATION_FAILED_MESSAGE,
          logEvent: "turn.failed",
          logLabel: "Turn",
        });
        throw coreError;
      }
      let phaseStartedAt: number;
      // Bug 根因：创建错误确定后仍执行 Context/SessionStart，会在 TurnStarted 前被二次 I/O 错误覆盖，
      // 并提前消费一次性 SessionStart。失败轮跳过它们，只复用后续输入持久化与终态主链。
      if (!creationFailure) {
        phaseStartedAt = startTurnPhase("context_initialization");
        if (this.contextInitialized) {
          // 每个后续 model step 都按该步骤实际持有的 Model 重新投影 Context；
          // Session Selection 只决定未来创建哪个 Model，不能充当执行事实。
          rebuildContextPrefix(this, { model: admittedModel });
        } else {
          // 首轮初始化已经用 admitted Model 构造并安装完整 Context，随后再 rebuild
          // 会把同一 Prefix 连续构造两次。未初始化与已初始化分支互斥，每个 model step 只构造一次。
          await this.ensureContextInitialized(turnTraceContext, admittedModel);
        }
        completeTurnPhase("context_initialization", phaseStartedAt);
        throwIfTurnAborted(turnAbortSignal);
        phaseStartedAt = startTurnPhase("session_start_hooks");
        const sessionStartHookResult = await this.runSessionStartHooks(
          "startup",
          turnTraceContext,
          turnAbortSignal,
          admittedModel,
        );
        completeTurnPhase("session_start_hooks", phaseStartedAt);
        // 首轮会话行还没创建，结果先放进待写槽，会话写库后再提交（见下方 session_persistence）。
        stageSessionStartContext(this, sessionStartHookResult.additionalContexts);
      }

      if (compactInstructions !== null) {
        const compactModel = await applySubmissionExecutionState(
          this,
          options?.intent,
          turnTraceContext,
          options?.modelExecution,
          admittedModel,
        );
        return this.executeManualCompact(
          input,
          compactInstructions,
          turnId,
          turnTraceContext,
          turnAbortSignal,
          options?.inputId,
          compactModel,
        );
      }
      if (rewindCommand !== null) {
        return this.executeRewindCommand(
          input,
          rewindCommand,
          turnId,
          turnTraceContext,
          turnAbortSignal,
          options?.inputId,
        );
      }
      // 创建失败轮不会进入 model step，guide 无法被消费；不可 steer 时调用方会改走队列。
      activeTurn = this.beginActiveTurn(
        turnId,
        turnTraceContext,
        "regular",
        creationFailure === undefined,
        {
          ...(options?.inputId === undefined ? {} : { inputId: options.inputId }),
        },
      );
      this.logger?.info("Turn started", {
        ...traceContextToLogContext(turnTraceContext),
        event: "turn.started",
        inputLength: input.length,
        module: "core.runtime",
        status: "started",
      });

      turnMachine = new TurnMachineImpl(turnMachine.start());
      const { startedTarget: target, submissionModel, userMessageId } = await persistTurnStart.call(
        this,
        admission,
        creation,
        phases,
        executionStartedAt,
      );
      startedTarget = target;
      phaseStartedAt = startTurnPhase("target_accounting");
      startedTarget = await this.startTargetTurnAccounting({
        inputID: targetRunInputID,
        startedAtMs: turnStartedAtMs,
        startedTarget,
        traceContext: turnTraceContext,
      });
      completeTurnPhase("target_accounting", phaseStartedAt);
      if (startedTarget && this.sessionStore?.heartbeatTargetRun) {
        targetRunHeartbeat = setInterval(() => {
          void this.trackResidencyBlockingWork(
            this.heartbeatTargetTurnAccounting({
              inputID: targetRunInputID,
              seenAtMs: Date.now(),
              startedTarget,
              traceContext: turnTraceContext,
            }),
          );
        }, TARGET_RUN_HEARTBEAT_MS);
        if (typeof targetRunHeartbeat === "object" && "unref" in targetRunHeartbeat) {
          targetRunHeartbeat.unref();
        }
      }

      try {
        phaseStartedAt = startTurnPhase("user_prompt_hooks");
        const userPromptHookResult: HookRunResult = options?.skipUserPromptSubmitHooks
          ? { additionalContexts: [] }
          : await this.runUserPromptSubmitHooks(
              input,
              attachments,
              turnTraceContext,
              turnAbortSignal,
            );
        completeTurnPhase("user_prompt_hooks", phaseStartedAt);
        if (userPromptHookResult.preventContinuation) {
          const response =
            userPromptHookResult.stopReason ?? "Prompt blocked by UserPromptSubmit hook.";
          if (activeTurn) activeTurn.steerable = false;
          turnMachine = new TurnMachineImpl(turnMachine.complete(response, "success"));
          return await completeBlockedPrompt.call(this, admission, turnMachine, startedTarget, response);
        }
        const userPromptHookContext = await persistTurnPrompt.call(
          this,
          admission,
          userMessageId,
          userPromptHookResult,
          turnAbortSignal,
        );
        if (creationFailure) {
          // 已接纳输入已随 TurnStarted 和用户消息落库；不准备 Agent、不生成标题、不请求模型，
          // 终态由下方 catch 统一写入。
          throw creationFailure.error;
        }
        if (creationFallback) {
          // TurnStarted 与用户消息已先落库，continuous/replayable 投影都能把退回事实关联到同一输入行。
          const fallbackEvent = this.createEvent(
            SessionEventType.TurnExecutionModelFallback,
            {
              ...(options?.inputId ? { inputId: options.inputId } : {}),
              reason: creationFallback.reason,
              fromModelSelection: creationFallback.fromModelSelection,
              toModelSelection: creationFallback.toModelSelection,
            },
            turnTraceContext,
          );
          await this.appendEvent(fallbackEvent, turnTraceContext);
          events.push(fallbackEvent);
        }
        // 配置读取曾早于输入展示/持久化，失败会让已发送消息从界面消失。
        // 在原有输入记录后固定本轮定义，错误/取消复用本层收尾，且不启动标题或模型请求。
        await this.prepareAgentDefinitions({
          signal: turnAbortSignal,
          traceContext: turnTraceContext,
        });
        throwIfTurnAborted(turnAbortSignal);
        if (options?.skipInputRecord !== true && options?.inputVisibility !== "model-only") {
          // 修复原因：标题生成以前等主 turn 成功后才启动，用户 stop/cancel 首轮请求时
          // generated title 永远没有机会发起。首条 query 持久化后即可异步生成，避免被主链路取消拖死。
          const titleGenerationStarted = maybeStartSessionTitleGeneration.call(
            this,
            displayInput,
            userMessageId,
            turnTraceContext,
            {
              deferIfProviderRuntimeHeadersRefresh: true,
              offPeakExecutionId: options?.offPeakExecutionId,
            },
          );
          shouldRetryTitleGenerationAfterTurn = !titleGenerationStarted;
        }
        loopState = prepareRegularTurnLoop.call(this, admission, creation, {
          activeTurn,
          submissionModel,
          turnAbortSignal,
          turnMachine,
          userMessageId,
          userPromptHookContext,
        });

        openGoalStateChangeReminderDeferral(activeTurn);
        phaseStartedAt = startTurnPhase("regular_turn_loop");
        try {
          await runRegularTurnLoop.call(this, loopState);
          completeTurnPhase("regular_turn_loop", phaseStartedAt);
        } finally {
          finishOutputTokenRecovery(loopState.turnRequestState);
          await closeGoalStateChangeReminderDeferral.call(this, activeTurn, turnTraceContext);
        }
        turnMachine = loopState.turnMachine;

        return await completeRegularTurn.call(
          this,
          admission,
          loopState,
          startedTarget,
          userMessageId,
          shouldRetryTitleGenerationAfterTurn,
        );
      } catch (error) {
        turnFailureHandled = true;
        const failure = resolveTurnFailure.call(this, error, turnAbortSignal, admission, creation);
        const { coreError } = failure;
        const finishedTarget = await this.finishTargetTurnAccounting({
          endedAtMs: Date.now(),
          inputID: targetRunInputID,
          startedTarget,
          status: coreError.type === CoreErrorType.TurnCancelled ? "paused" : undefined,
          traceContext: turnTraceContext,
        });
        if (finishedTarget?.targetID === startedTarget?.targetID) {
          startedTarget = finishedTarget;
        }
        return recordFailedTurn.call(this, admission, failure, {
          activeTurn,
          creationFallbackUnavailable,
          loopState,
          turnAbortSignal,
          turnMachine,
          userMessageId,
        });
      }
    }).then(
      (result) => {
        turnTelemetry.finishCompleted("assistant_message");
        return result;
      },
      (error: unknown) => {
        if (!turnFailureHandled) {
          this.logger?.warn("Turn execution escaped lifecycle handler", {
            ...traceContextToLogContext(turnTraceContext),
            durationMs: Date.now() - turnStartedAtMs,
            errorMessage: error instanceof Error ? error.message : String(error),
            event: "turn.lifecycle.unhandled_rejection",
            module: "core.runtime",
            phase: phases.current(),
            status: "failed",
          });
        }
        if (isTurnCancellationError(error, turnAbortSignal)) {
          turnTelemetry.finishCancelled("abort_signal");
        } else {
          turnTelemetry.finishFailed("unhandled", "unknown", error);
        }
        throw error;
      },
    );
  return turnTelemetry.run(execute).finally(() =>
    releaseTurnResources.call(this, admission, turnAbortScope, activeTurn, targetRunHeartbeat),
  );
}

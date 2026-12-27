import { beginLocalTurnPreparation, type LocalTtftDetail } from "@zcode/contracts";
import { createMessageId, SessionEventType, traceContextToLogContext } from "../../deps.js";
import type { TraceContext } from "../../deps.js";
import { summarizeTurnAttachmentsForEvent } from "../../helpers/attachments.js";
import type { AgentRuntimeInternal } from "../../internal.js";
import { commitPendingSessionStartContext } from "../hooks.js";
import { ensureGroupTaskPermissionScope, readFirstMessageAttribution } from "../input-intent-persistence.js";
import { applySubmissionExecutionState } from "../turn-model.js";
import type { TurnAdmission } from "./admission.js";
import type { AdmittedModel } from "../model/creation.js";

export function createTurnPhases(this: AgentRuntimeInternal, turnTraceContext: TraceContext) {
  // 线上“已工作 N 秒”但没有终态的根因候选是：内层 Turn try/catch 之前的 await
  // 拒绝直接穿出。记录当前阶段并区分是否已被内层处理，便于生产日志还原卡点。
  let turnPhase = "queued";
  let finishPreparation: () => void = () => {};
  const preparationStages: Record<string, LocalTtftDetail["stage"]> = {
    context_initialization: "context",
    session_start_hooks: "hooks",
    user_prompt_hooks: "hooks",
    session_persistence: "persistence",
    turn_started_event: "persistence",
    target_accounting: "persistence",
  };
  const startTurnPhase = (phase: string): number => {
    const stage = preparationStages[phase];
    finishPreparation =
      stage && stage !== "attempt" && stage !== "retry_wait" && stage !== "user_confirmation"
        ? beginLocalTurnPreparation(turnTraceContext, stage)
        : () => {};
    turnPhase = phase;
    const startedAt = Date.now();
    this.logger?.info("Turn phase started", {
      ...traceContextToLogContext(turnTraceContext),
      event: "turn.phase.started",
      module: "core.runtime",
      phase,
      status: "started",
    });
    return startedAt;
  };
  const completeTurnPhase = (phase: string, startedAt: number): void => {
    finishPreparation();
    this.logger?.info("Turn phase completed", {
      ...traceContextToLogContext(turnTraceContext),
      durationMs: Date.now() - startedAt,
      event: "turn.phase.completed",
      module: "core.runtime",
      phase,
      status: "completed",
    });
  };
  return { startTurnPhase, completeTurnPhase, current: () => turnPhase };
}

export async function persistTurnStart(
  this: AgentRuntimeInternal,
  admission: TurnAdmission,
  { admittedModel, creationFailure }: AdmittedModel,
  { startTurnPhase, completeTurnPhase }: ReturnType<typeof createTurnPhases>,
  executionStartedAt: number,
) {
  const { attachments, displayInput, events, inputOrigin, options, queryId, turnTraceContext } = admission;
  let phaseStartedAt = startTurnPhase("session_persistence");
  await this.ensureSessionPersisted(displayInput, turnTraceContext);
  // SessionStart（startup / resume / fork）的上下文写在本轮输入之前。
  // 修复原因：以前只写内存，冷恢复后丢失，请求前缀改变、缓存失效。
  await commitPendingSessionStartContext(this, turnTraceContext);
  await this.persistPendingWorktreeCreationTimeline(turnTraceContext);
  await ensureGroupTaskPermissionScope(this.sessionStore, this.sessionId, options?.intent);
  // execution-scoped 临时 Provider（例如闲时任务）拥有本轮自己的模型，不改写
  // Session Selection；普通 Submission 才在真正开跑时应用其原子选择。
  // 创建失败轮不再应用：重复建模会在主 try 之外再次抛错；也不改写选择、mode、plan，
  // 不占用目标轮次。
  const submissionModel = creationFailure
    ? undefined
    : await applySubmissionExecutionState(
        this,
        options?.intent,
        turnTraceContext,
        options?.modelExecution,
        admittedModel,
      );
  let startedTarget = creationFailure
    ? null
    : await this.readSessionTargetForContext(turnTraceContext);
  completeTurnPhase("target_read", phaseStartedAt);
  if (startedTarget?.status !== "active") {
    startedTarget = null;
  }
  const userMessageId =
    options?.skipInputRecord === true
      ? (options.recordedInputMessageId ?? createMessageId())
      : createMessageId();
  // 附件展示元信息随 TurnStarted 下发（v4 投影 → userInput row.attachments）。
  // workspace checkpoint 挂在 user messageId 上；先生成 id 再发 TurnStarted，
  // v4 投影才能用 turn rowId 找回该轮文件 checkpoint，避免摘要有计数但展开查空。
  const attachmentMetas = summarizeTurnAttachmentsForEvent(attachments);
  const isFirstMessage = await readFirstMessageAttribution(
    this.sessionStore,
    this.sessionId,
    options?.intent?.queueItemId ?? options?.inputId,
    this.turnNumber,
  ).catch((error: unknown) => {
    this.logger?.warn("First message telemetry attribution unavailable", {
      ...traceContextToLogContext(turnTraceContext),
      event: "telemetry.first_message.unavailable",
      module: "core.runtime",
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  });
  const turnStartedEvent = this.createEvent(
    SessionEventType.TurnStarted,
    {
      isFirstMessage,
      executionStartedAt,
      turnNumber: this.turnNumber,
      input: displayInput,
      messageId: userMessageId,
      inputId: options?.inputId,
      ...(options?.automationId
        ? { automationId: options.automationId }
        : options?.offPeakTaskId
          ? {
              offPeakTaskId: options.offPeakTaskId,
              ...(options.offPeakRunType ? { offPeakRunType: options.offPeakRunType } : {}),
            }
          : {}),
      foregroundExecutionId: this.activeForegroundExecution?.foregroundExecutionId,
      queryId,
      inputSource: options?.inputSource,
      ...(inputOrigin ? { inputOrigin } : {}),
      inputVisibility: options?.inputVisibility,
      originMeta: options?.originMeta,
      ...(options?.epilogueStart === undefined ? {} : { epilogueStart: options.epilogueStart }),
      ...(options?.backgroundSource ? { backgroundSource: options.backgroundSource } : {}),
      targetId: options?.targetId,
      ...(options?.intent ? { intent: options.intent } : {}),
      ...(attachmentMetas ? { attachments: attachmentMetas } : {}),
    },
    turnTraceContext,
  );
  phaseStartedAt = startTurnPhase("turn_started_event");
  await this.appendEvent(turnStartedEvent, turnTraceContext);
  completeTurnPhase("turn_started_event", phaseStartedAt);
  events.push(turnStartedEvent);
  return { startedTarget, submissionModel, userMessageId };
}

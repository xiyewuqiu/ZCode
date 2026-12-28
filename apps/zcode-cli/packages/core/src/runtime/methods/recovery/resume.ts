import { restorePermissionGrantMarker } from "../../helpers/permission-grant-resume.js";
import { executionStateSchema, resolveExecutionState } from "@zcode/shared";
import {
  SESSION_ENTRY_EXECUTION_STATE,
  type MessageWithParts,
  type RecoveryCheckpointProjection,
  type SessionResumedPayload,
} from "@zcode/contracts";
import {
  CoreErrorType,
  SessionEventType,
  createCoreError,
  traceContextToLogContext,
  selectActiveConversationBranch,
  hydrateReadFileStateFromSession,
  hydrateMessageHistoryFromSession,
} from "../../deps.js";
import { isHiddenReminderMessage } from "../../helpers/conversation.js";
import type { ResumeSessionOptions, ResumeSessionResult } from "../../types.js";
import type { AgentRuntimeInternal } from "../../internal.js";
import { restoreDynamicWorkflowActivationOnResume } from "../dynamic-workflow-activation.js";
import { restoreSessionFeaturesOnResume } from "../../session-features/contract.js";
import { repairPersistedRemoteSessionPaths } from "../../helpers/persisted-remote-session-path-repair.js";
import {
  restoreWorkspaceCheckpointEntries,
  restoreWorkspaceFileRewindEntries,
} from "../workspace-checkpoint-persistence.js";
import { mainTurnCacheHitAggregateFromMessages } from "../turn-model-step-usage.js";
import { loadPromptSnapshot } from "../../helpers/prompt-snapshot.js";
import { stageSessionStartContext } from "../hooks.js";
import { collectPreviousRuntimeAgentInterruptions } from "../background-notifications.js";
import { projectRecoveryCheckpoint } from "../resume-recovery-checkpoint.js";
import {
  captureRecoveryAtOpen,
  finishRecovery,
  reconcileColdInputs,
} from "../resume-recovery.js";
import { discardPersistedPendingSteerInputs } from "./steer-inputs.js";
import { readSessionTargetForContext, readSessionTodosForContext } from "./context.js";
import {
  initializeResumeTranscript,
  restoreTranscriptAnchors,
  sessionStartSourceForResume,
  syncPersistedSessionTitleForResume,
} from "./transcript.js";

// 跨进程归属由生命周期独占登记；这里仅防同一 Runtime 在首个 await 后重入，
// 否则两次水化会同时拿到旧账本快照，且后者可能覆盖前者刚重建的运行上下文。
const resuming = new WeakSet<AgentRuntimeInternal>();

export async function resumeFromStore(
  this: AgentRuntimeInternal,
  options?: ResumeSessionOptions,
): Promise<ResumeSessionResult> {
  if (resuming.has(this) || (options?.coldRecoveryOwner && this.hasActiveOrQueuedTurnWork())) {
    throw createCoreError(CoreErrorType.TurnInProgress, "Cannot resume while the runtime is busy", {
      context: { sessionId: this.sessionId },
      recoverable: true,
    });
  }
  resuming.add(this);
  try {
    return await hydrateFromStore.call(this, options);
  } finally {
    resuming.delete(this);
  }
}

async function hydrateFromStore(
  this: AgentRuntimeInternal,
  options?: ResumeSessionOptions,
): Promise<ResumeSessionResult> {
  if (!this.sessionStore) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "Cannot resume session without a session store",
      { recoverable: false },
    );
  }

  const traceContext = options?.traceContext ?? this.rootTraceContext;
  const signal = options?.abortSignal;
  signal?.throwIfAborted();
  const [persistedSession, opening] = await Promise.all([
    this.sessionStore.getSession(this.sessionId),
    captureRecoveryAtOpen(this, options?.coldRecoveryOwner, signal),
  ]);
  signal?.throwIfAborted();
  // 删除 = CLI 软删除（time_deleted）。归档已归 Host 组织态，CLI 不再有归档列；
  // 旧的 time.archived 判断永远为 false，这里改为拒绝恢复已软删除的会话。
  if (!persistedSession || persistedSession.id !== this.sessionId || persistedSession.time.deleted !== undefined) {
    throw createCoreError(CoreErrorType.SessionNotFound, `Session not found: ${this.sessionId}`, {
      context: { sessionId: this.sessionId },
      recoverable: true,
    });
  }
  const session = await repairPersistedRemoteSessionPaths(this.sessionStore, persistedSession, {
    onPersistenceFailure: (error) => {
      this.logger?.warn("Session path repair persistence failed; using in-memory repair", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session.path_repair.persist_failed",
        module: "core.runtime",
        sessionId: this.sessionId,
      });
    },
  });

  const messages =
    options?.persistedMessages ??
    (await this.sessionStore.messages({
      sessionID: this.sessionId,
    }));
  // 恢复只能消费当前 session 的 materialization；混入其他会话的预取结果不能被过滤后继续水化，
  // 否则后续 transcript / part 写回会把别人的历史带进当前 runtime。
  assertSessionHistoryOwnership(this.sessionId, messages);
  const branch = initializeResumeTranscript.call(this, session, messages, traceContext);
  const { rewindCreatedMessageId, rewindKeptMessageIds, rewindTargetMessageId } = branch;
  // cold resume 的历史 hydration 会先清空 runtime-local read-state；必须在
  // Context 初始化前完成，确保随后单次加载的 MEMORY.md 状态与 provider 所见内容一致。
  const readFileStateHydration = await hydrateReadFileStateFromSession({
    ...branch,
    markRestoredFromSession: true,
    messages,
    readFileState: this.readFileState,
    workingDirectory: this.workingDirectory,
    workspaceRoot: this.workspaceRoot,
  });
  await this.ensureContextInitialized(traceContext);
  // 第一个轮次重建前缀前装好 prompt 快照，恢复后的请求发送会话记录的 system。
  await loadPromptSnapshot(this, traceContext);
  // 恢复的 envInfo 来自存储，不是刚读的 Git，不能当预取；恢复的窗口还没决定过时，下一次请求重新读取。
  this.sessionStartGitPrefetch = false;
  // 存储里的"是否仓库"不是本 runtime 读的；第一次环境公告重读一次，变化时宣告。
  this.repositoryRecheckPending = true;
  signal?.throwIfAborted();
  // 普通重读可能正好看见在途的 compact；不能把仍在运行的操作写成 interrupted。
  await opening?.refresh();
  // 账本对的是消费事实，不是模型窗口：压缩前的原始回执仍有效，回退分支和 fork 副本不属于本次执行。
  const recoveryMessages = opening
    ? selectActiveConversationBranch(messages, branch).filter(({ info }) => info.metadata?.forkOrigin === undefined)
    : [];
  const recoveredCompactTimelineCount = opening
    ? await this.recoverInterruptedCompactTimelines(recoveryMessages, traceContext)
    : 0;
  const hydration = await hydrateMessageHistoryFromSession({
    logger: this.logger,
    artifactStore: this.artifactStore,
    ...branch,
    history: this.messageHistory,
    messages,
  });
  const activeMessages = restoreTranscriptAnchors.call(this, messages, branch);

  await restoreWorkspaceCheckpointEntries(this, traceContext);
  await restoreWorkspaceFileRewindEntries(this, traceContext);
  const restoredEvents = await this.eventStore.getEvents(this.sessionId);
  const restoredModeEvents = restoredEvents.filter(
    (event) =>
      event.type === SessionEventType.SessionCreated ||
      event.type === SessionEventType.SessionModeChanged,
  );
  const restoredMode =
    restoredModeEvents.length > 0 ? this.eventReducer.reduce(restoredModeEvents).mode : undefined;
  const resolvedMode = options?.modeOverride ?? restoredMode ?? session.permission?.mode;
  if (resolvedMode !== undefined) {
    // cold resume 会先把 checkpoint/rewind 等局部事件恢复到新的内存 eventStore。
    // 这些事件不携带 mode，若仅按“存在任意事件”reduce，会用默认 build 覆盖 headless yolo。
    // 只有权威 mode 事件能恢复历史值；本次 invocation 的显式/default mode 仍保持最高优先级。
    Object.assign(this.config, resolveExecutionState({ mode: resolvedMode }));
  }
  // 会话自己的新记录优先于项目偏好；旧记录仅兼容读取，不批量回填。
  const executionEntries = await this.sessionStore.sessionEntries?.({
    sessionID: this.sessionId,
    type: SESSION_ENTRY_EXECUTION_STATE,
  });
  const savedExecution = executionStateSchema.safeParse(executionEntries?.at(-1)?.data);
  if (savedExecution.success && options?.modeOverride === undefined) {
    Object.assign(this.config, savedExecution.data);
  }
  // 修复原因：子会话恢复曾沿用落盘的执行状态，父会话从 yolo 改为 build 后，恢复的子会话仍免审批执行命令；
  // 调用方给出的完整执行状态最后生效，覆盖上面的历史 mode 与落盘状态。
  if (options?.executionStateOverride) Object.assign(this.config, options.executionStateOverride);
  // onDemand 会话的工具面随记录恢复（launch.md「On demand: activation」）：entry 在场，或历史里
  // 有过 `/workflow` / 十个工具的调用。要在首轮之前完成，所以放在 resume 里而不是等下一次 turn。
  await restoreDynamicWorkflowActivationOnResume.call(this, messages);
  // 会话能力标签只增不减：entry ∪ 持久化历史，要在首个模型请求之前完成
  // （docs/design/v2/model/session-features-header.md「继承与恢复」）。
  await restoreSessionFeaturesOnResume.call(this, messages, traceContext);

  await restorePermissionGrantMarker(this, traceContext);

  this.mainTurnCacheHitAggregate = mainTurnCacheHitAggregateFromMessages({
    activeMessages,
    persistedMessages: messages,
  });
  // 隐藏提醒不是对话消息，不算一轮（与 rewind-message.ts 同一判据）。
  this.turnNumber = activeMessages.filter(
    (message) =>
      message.info.role === "user" && !message.info.summary && !isHiddenReminderMessage(message),
  ).length;
  signal?.throwIfAborted();
  const { acceptedIntents, reconciledInputCount } = await reconcileColdInputs(
    this.sessionStore,
    recoveryMessages,
    opening,
  );
  signal?.throwIfAborted();
  const retiredSteerInputCount = await discardPersistedPendingSteerInputs.call(this, traceContext, opening);
  signal?.throwIfAborted();
  await syncPersistedSessionTitleForResume.call(this, {
    restoredEvents,
    session,
    traceContext,
  });
  this.pendingPreviousRuntimeAgentNotice = await collectPreviousRuntimeAgentInterruptions
    .call(this, activeMessages)
    .catch((error: unknown) => {
      // 对账只补一条提醒；读取 child 失败不能让会话恢复失败。
      this.logger?.warn("Previous runtime agent reconciliation failed", {
        ...traceContextToLogContext(traceContext),
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "session.resume.previous_runtime_agents_failed",
        module: "core.runtime",
      });
      return undefined;
    });
  const state: RecoveryCheckpointProjection["state"] = {
    branchGeneration: this.branchGeneration,
    executionConfig: options?.executionStateOverride || options?.modeOverride !== undefined ? "override"
      : savedExecution.success ? "persisted" : executionEntries?.length ? "invalid" : "fallback",
    todos: "unavailable",
    target: "unavailable",
  };
  // 修复原因（2026-12-27）：读取失败沿用空值降级，但不能把不可读的目标和待办报告为已恢复。
  const resumedTodos = await readSessionTodosForContext.call(this, traceContext, state);
  const resumedTarget = await readSessionTargetForContext.call(this, traceContext, state);
  this.injectTargetStateIntoMessageHistory(resumedTarget);
  await opening?.refresh();
  signal?.throwIfAborted();
  const unconfirmedQueue = opening?.unconfirmedQueue ?? [];
  // 暖重读会重建 messageHistory。只沿用本实例已发布的风险提示，不再读账本或处置旧执行。
  const prior = restoredEvents.findLast((event) => event.type === SessionEventType.SessionResumed)
    ?.payload as { recovery?: { requiresConfirmation?: boolean } } | undefined;
  const recovery = await projectRecoveryCheckpoint(this, recoveryMessages, opening, opening
    ? acceptedIntents.length > 0 || unconfirmedQueue.length > 0
    : prior?.recovery?.requiresConfirmation === true);
  signal?.throwIfAborted();
  const { safeToContinue, unknownEffects, requiresConfirmation } = recovery;
  if (requiresConfirmation || (!opening && hydration.interruptedToolCount > 0)) {
    // 已受理但无回执的命令也可能已产生外部效果。只加入固定提示，不能把接纳正文、
    // 工具参数或客户端提供的标识提升成新的模型指令。
    this.messageHistory.addAttachment(
      "diagnostics",
      "Interrupted tool calls or accepted commands from the previous runtime may have changed external state. " +
        "Their outcomes are unknown. Do not retry them or assume success or failure. " +
        "Verify the effects first and ask the user for confirmation before repeating any action.",
    );
  }

  const resumedEvent = this.createEvent(
    SessionEventType.SessionResumed,
    {
      directory: session.directory,
      interruptedToolCount: hydration.interruptedToolCount,
      messageCount: hydration.messageCount,
      partCount: hydration.partCount,
      recoveredCompactTimelineCount,
      // 对账补写 promotion 和退役旧投影都没有把任何输入重新投递给模型。
      recoveredSteerInputCount: 0,
      recovery: {
        mode: opening ? "coldRecovery" : "historyOnly",
        executionResumed: false,
        ...recovery,
        state,
        history: { messageCount: hydration.messageCount, appliedMessageCount: hydration.appliedMessageCount },
        acceptedIntents,
        unconfirmedQueue,
        retiredSteerInputCount,
        reconciledInputCount,
      },
      resumedTodoCount: resumedTodos.length,
      resumedTarget: resumedTarget?.status,
    } satisfies SessionResumedPayload,
    traceContext,
  );
  await this.appendEvent(resumedEvent, traceContext);
  // 发布失败时同实例仍需允许重试，从账本中重新呈现已收口但尚未发布的未知结果。
  finishRecovery(this);
  const sessionStartHookResult = await this.runSessionStartHooks(
    sessionStartSourceForResume(activeMessages),
    traceContext,
    options?.abortSignal,
  );
  // 只打开会话不写库，否则每次打开都多一行；结果等下一轮会话写库后再提交。
  stageSessionStartContext(this, sessionStartHookResult.additionalContexts);

  if (messages.length > 0 && activeMessages.length === 0) {
    this.logger?.warn("Session resume produced zero active messages", {
      ...traceContextToLogContext(traceContext),
      activeMessageCount: activeMessages.length,
      appliedMessageCount: hydration.appliedMessageCount,
      directory: session.directory,
      event: "session.resume.active_messages_zero",
      hydrationMessageCount: hydration.messageCount,
      module: "core.runtime",
      persistedMessageCount: messages.length,
      recoveredCompactTimelineCount,
      rewindCreatedMessageId,
      rewindKeptMessageCount: rewindKeptMessageIds?.length ?? 0,
      sessionId: this.sessionId,
      rewindTargetMessageId,
    });
  }
  if (activeMessages.length > 0 && hydration.appliedMessageCount === 0) {
    this.logger?.warn("Session resume applied zero history messages", {
      ...traceContextToLogContext(traceContext),
      activeMessageCount: activeMessages.length,
      directory: session.directory,
      event: "session.resume.applied_messages_zero",
      hydrationMessageCount: hydration.messageCount,
      module: "core.runtime",
      persistedMessageCount: messages.length,
      recoveredCompactTimelineCount,
      rewindCreatedMessageId,
      rewindKeptMessageCount: rewindKeptMessageIds?.length ?? 0,
      rewindTargetMessageId,
      sessionId: this.sessionId,
    });
  }

  this.logger?.info("Session resumed", {
    ...traceContextToLogContext(traceContext),
    appliedMessageCount: hydration.appliedMessageCount,
    directory: session.directory,
    event: "session.resumed",
    interruptedToolCount: hydration.interruptedToolCount,
    acceptedIntentCount: acceptedIntents.length,
    reconciledInputCount,
    safeToContinueCount: safeToContinue.length,
    unknownEffectCount: unknownEffects.length,
    messageCount: hydration.messageCount,
    module: "core.runtime",
    partCount: hydration.partCount,
    readFileStateRestoredCount: readFileStateHydration.restoredCount,
    readFileStateSkippedUnreadableEditCount: readFileStateHydration.skippedUnreadableEditCount,
    recoveredCompactTimelineCount,
    resumedTodoCount: resumedTodos.length,
    resumedTargetStatus: resumedTarget?.status,
    sessionId: this.sessionId,
    status: "completed",
  });

  return {
    ...hydration,
    directory: session.directory,
    // 中断 compact 恢复会写回 timeline part；bootstrap 不能继续把恢复前
    // messages 交给 V4，否则首帧会短暂复活 started/retrying 状态。
    persistedMessagesReloadRequired: recoveredCompactTimelineCount > 0,
    readFileStateRestoredCount: readFileStateHydration.restoredCount,
    readFileStateSkippedUnreadableEditCount: readFileStateHydration.skippedUnreadableEditCount,
    traceId: traceContext.traceId,
  };
}

function assertSessionHistoryOwnership(
  sessionId: AgentRuntimeInternal["sessionId"],
  messages: readonly MessageWithParts[],
): void {
  if (
    messages.some(
      ({ info, parts }) =>
        info.sessionID !== sessionId ||
        parts.some((part) => part.sessionID !== sessionId || part.messageID !== info.id),
    )
  ) {
    throw createCoreError(CoreErrorType.SessionCorrupted, "Session history ownership mismatch", {
      context: { sessionId },
      recoverable: true,
    });
  }
}

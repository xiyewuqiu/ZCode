// fork/edit/retry 命令组：forkAssistant / editUserQuery / retryTurn。
// 共同点：都以 {rowId, entityId} 定位历史实体，经 host 的 v4 投影翻译面换成 transcript messageId
// （翻译是 v4 原生决策，翻译不到直接 reject，绝不静默兜底 latestCheckpoint——会错点）。
// - editUserQuery = prepare 新输入 → rewind 截断该 turn → 执行新输入意图。
// - retryTurn = rewind 截断 + 重发原 user prompt（原文必须在 rewind 前解析，截断后拿不到）。
// - forkAssistant = stable resolver + conversation-only copy；running parent 与 workspace 不动。
import type {
  CommandEnvelope,
  CommandPayloadMap,
  CommandResult,
} from "@zcode/shared/zcode-protocol-v4";
import {
  RewindStrategy,
  traceContextToLogContext,
  type MessageId,
  type TurnId,
} from "@zcode/contracts";
import { mapAttachmentRefsToTurnAttachments } from "../attachment-refs.js";
import { commandAdmissionOf } from "../executor.js";
import { V4InputAdmissionRejectedError } from "../input-admission.js";
import { assertCurrent, captureExecutionTarget, captureRecordOwner, hasActiveExecution, requireRecord } from "../record-access.js";
import { V4CommandNoopError } from "../../v4-gateway.js";
import {
  residentChildBindingIdOf,
  type V4CommandCoreHost,
  type V4SessionRecordView,
} from "../types.js";
import {
  preflightCanonicalIntent,
  prepareEditReplacement,
  stableAttachmentRefs,
  startCanonicalIntent,
} from "./canonical-intent-replay.js";
import { preemptActiveTurnAndWait } from "./session-flow.js";

const CONVERSATION_COMMAND_LOG_MODULE = "bootstrap.zcode_protocol_v4.commands";
const EDIT_USER_QUERY_COMPLETED_EVENT = "conversation.command.edit_user_query.completed";
const FORK_ASSISTANT_COMPLETED_EVENT = "conversation.command.fork_assistant.completed";

/** row target → messageId 翻译失败（非 assistant 行 / 迟到实体 / 会话无投影）。 */
export class V4RowTranslationError extends Error {
  readonly reasonCode = "fault.command.executionFailed";

  constructor(command: string, targetRowId: number) {
    super(`${command} targetRowId ${targetRowId} 无法解析到 transcript messageId`);
    this.name = "V4RowTranslationError";
  }
}

/** fork 目标不是所属轮最后一段 assistantText → 明确拒绝。 */
export class V4ForkTargetNotLatestSegmentError extends Error {
  readonly reasonCode = "fault.command.executionFailed";

  constructor(targetRowId: number) {
    super(
      `forkAssistant targetRowId ${targetRowId} 不是所属轮的最后一段 assistant（fork 只挂轮尾段）`,
    );
    this.name = "V4ForkTargetNotLatestSegmentError";
  }
}

export class V4ForkTargetGuardError extends Error {
  constructor(
    readonly reasonCode: string,
    targetRowId: number,
  ) {
    super(`forkAssistant targetRowId ${targetRowId} 被稳定目标解析器拒绝: ${reasonCode}`);
    this.name = "V4ForkTargetGuardError";
  }
}

/** latestQueryEditOnly：旧 row / 非 realUser row / 无投影均直接拒绝，不 stop 当前 turn。 */
export class V4EditTargetNotLatestError extends Error {
  readonly reasonCode = "guard.latestQueryEditOnly";

  constructor(targetRowId: number) {
    super(`editUserQuery targetRowId ${targetRowId} 不是最后一轮 real user query`);
    this.name = "V4EditTargetNotLatestError";
  }
}

/** latestAssistantRetryOnly：历史 assistant 回复 retry 会回退 active branch，必须拒绝。 */
export class V4RetryTargetNotLatestError extends Error {
  readonly reasonCode = "guard.latestAssistantRetryOnly";

  constructor(targetRowId: number) {
    super(`retryTurn targetRowId ${targetRowId} 不是最后一轮 assistant 回复`);
    this.name = "V4RetryTargetNotLatestError";
  }
}

/**
 * rewind 截断（直驱 core）：edit/retry 不再伪造 `/rewind` slash turn，而是
 * 直接提交 same-session active branch cut。workspaceMode=rewind 会在文件写入全部
 * 成功后，于同一 commit gate 调用这个 primitive。
 *
 * 组合 rewind 过去在 file transaction callback 中调用 app.submitPrompt，
 * 它会把 `/rewind` 再排入 runtime command queue；当前 edit 命令等待回调，
 * 嵌套 rewind 又等待当前命令释放队列，最终 UI 永久停在编辑态。
 * 完成后 legacy 广播 session_rewound（过渡钩子，旧侧栏消费者感知；v4 投影走
 * RewindTriggered 事件自收口，不依赖本广播）。
 */
async function submitConversationRewind(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
  anchorMessageId: string,
): Promise<void> {
  const result = await record.app.runtime.rewindConversationToMessage({
    events: [],
    targetMessageId: anchorMessageId as MessageId,
    traceContext: record.traceContext,
  });
  if (result.strategy !== RewindStrategy.ActiveChain) {
    throw new Error(`conversation rewind unavailable for ${anchorMessageId}: ${result.strategy}`);
  }
  await host.afterLegacyStateMutation?.(record, "session_rewound");
}

/**
 * editUserQuery：target 是 user 实体，用其 canonical transcript messageId 作 rewind
 * 锚点 → 整段截断 → 原生 prompt turn 重发 newText。
 * 附件命令面：attachments（AttachmentRef → TurnAttachment）随重发提交。
 */
async function editUserQuery(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["editUserQuery"];
  const record = requireRecord(host, envelope.sessionId);
  const resolution = host.resolveRowActionTarget?.(
    record.app.sessionId,
    payload.target,
    "editUserQuery",
  );
  if (!resolution?.ok || !resolution.editTarget) {
    throw new V4EditTargetNotLatestError(payload.target.rowId);
  }
  const editTarget = resolution.editTarget;
  // 附件 / 模型预检跨 await，旧编辑不能在预检后改为抢占新轮并截断它的分支。
  const preemption = captureExecutionTarget(host, record);
  const recordApp = record.app;
  const { runtime } = recordApp;
  const replacement = await prepareEditReplacement(host, record, envelope, editTarget);
  if (!preemption.isCurrent()) throw new V4CommandNoopError("guard.stopTargetChanged");
  // CommandInbox serializes external commands; Core's lease also excludes internal auto-drain
  // between Stop, branch cut and replacement admission.
  const leaseId = `edit:${envelope.commandId}`;
  const lease = runtime.acquireForegroundPromotionLease?.({
    leaseId,
    mode: "after-current",
    promotedInputId: envelope.commandId,
  });
  if (lease && lease.kind !== "acquired")
    throw new V4InputAdmissionRejectedError(
      "fault.command.inputRejected",
      "Edit foreground promotion is busy",
    );
  let leaseTransferred = false;
  const assertOwnedAndIdle = () => {
    // 修复依据：branch cut 是破坏性写入；旧编辑在任一 await 后若实例换绑或新轮已接管，
    // 继续 rewind 会截断新分支。租约负责正常准入互斥，这里负责把迟到旧执行变成 noop。
    if (
      host.getRecord(recordApp.sessionId) !== record ||
      record.app !== recordApp ||
      recordApp.runtime !== runtime ||
      record.activeAbortController !== undefined ||
      runtime?.getActiveTurnInfo?.() !== undefined ||
      runtime?.getActiveForegroundExecutionId?.() !== undefined
    ) {
      throw new V4CommandNoopError("guard.stopTargetChanged");
    }
  };
  try {
    const runtimeHasActiveTurn =
      record.app.runtime?.getActiveTurnInfo?.() !== undefined ||
      record.app.runtime?.getActiveForegroundExecutionId?.() !== undefined;
    if (record.activeAbortController || runtimeHasActiveTurn) {
      // Bug 根因：Highspeed/notification turn 由 Core runtime 持有时没有 Bootstrap
      // activeAbortController；只检查后者会让 rewind 与旧模型请求并发，随后新 prompt 被
      // turn_not_steerable 拒绝。必须把 runtime-owned active turn 也纳入 preempt barrier。
      await preemptActiveTurnAndWait(host, record, {
        execution: preemption,
        abortMessage: "v4 editUserQuery preempts active turn",
        goalPausedMutationReason: "edit_user_query_goal_paused",
      });
    }
    assertOwnedAndIdle();
    let conversationRewindCommitted = false;

    if ((payload.workspaceMode ?? "preserve") === "rewind") {
      const turnMessageIds = resolution.messageIds ??
        host.getMessageIdsForTurnRow?.(record.app.sessionId, resolution.row.rowId) ?? [
          editTarget.transcriptMessageId,
        ];
      const fileOptions = {
        targetMessageIds: turnMessageIds as MessageId[],
        targetTurnId: resolution.row.turnId as TurnId,
        traceContext: record.traceContext,
      };
      const preview = await record.app.runtime.previewWorkspaceFileRewind(fileOptions);
      assertOwnedAndIdle();
      // shell/ignored 变更无法证明完整回滚。组合模式 fail closed，并把最新 preview 原样返回 UI。
      if (!preview.canApply || preview.ignoredFiles.length > 0 || preview.safeFiles.length === 0) {
        const reasonCode =
          preview.unsafeFiles.length > 0
            ? "guard.workspaceRewindUnsafeFiles"
            : preview.ignoredFiles.length > 0
              ? "guard.workspaceRewindIgnoredFiles"
              : preview.safeFiles.length === 0
                ? "guard.workspaceRewindUnavailable"
                : "guard.workspaceRewindApplyConflict";
        await host.cancelInputCommand?.(
          record.app.sessionId,
          commandAdmissionOf(envelope).queueItemId,
          reasonCode,
        );
        return {
          type: "editUserQuery",
          disposition: "blocked",
          sessionId: record.app.sessionId,
          reasonCode,
          preview,
        };
      }
      const applied = await record.app.runtime.applyWorkspaceFileRewind({
        ...fileOptions,
        commitAfterApply: async () => {
          assertOwnedAndIdle();
          await submitConversationRewind(host, record, editTarget.transcriptMessageId);
          conversationRewindCommitted = true;
        },
      });
      assertOwnedAndIdle();
      if (!applied.applied) {
        await host.cancelInputCommand?.(
          record.app.sessionId,
          commandAdmissionOf(envelope).queueItemId,
          "guard.workspaceRewindApplyConflict",
        );
        return {
          type: "editUserQuery",
          disposition: "blocked",
          sessionId: record.app.sessionId,
          reasonCode: "guard.workspaceRewindApplyConflict",
          preview: applied.preview,
        };
      }
    }
    if (!conversationRewindCommitted) {
      assertOwnedAndIdle();
      await submitConversationRewind(host, record, editTarget.transcriptMessageId);
      assertOwnedAndIdle();
    }
    const execution = await replacement.execute(lease ? leaseId : undefined);
    leaseTransferred = execution.leaseTransferred;
    // Bugfix：生产 renderer 不落日志，过去只能从通用 rewind + send 猜测发生过编辑，
    // 无法与 retry 稳定区分。命令副作用完成后由 Agent server 写低频 info 审计索引。
    host.logger?.info?.("v4 editUserQuery completed", {
      ...traceContextToLogContext(record.traceContext),
      attachmentCount: replacement.attachmentCount,
      clientId: envelope.clientId,
      commandId: envelope.commandId,
      event: EDIT_USER_QUERY_COMPLETED_EVENT,
      intentKind: replacement.kind,
      module: CONVERSATION_COMMAND_LOG_MODULE,
      sessionId: record.app.sessionId,
      status: "completed",
      targetEntityId: payload.target.entityId,
      targetRowId: payload.target.rowId,
      workspaceMode: payload.workspaceMode ?? "preserve",
    });
    return (
      execution.result ?? {
        type: "editUserQuery",
        disposition: "rewind",
        sessionId: record.app.sessionId,
        ...(payload.replacementKind || replacement.kind === "compact"
          ? { replacementKind: replacement.kind }
          : {}),
      }
    );
  } finally {
    if (lease && !leaseTransferred) runtime.releaseForegroundPromotionLease(leaseId);
  }
}

/**
 * retryTurn：assistant target → canonical 输入 messageId → rewind 截断 + 重发
 * canonical user intent。intent 在 projection resolver 阶段、rewind **之前**完成解析，
 * 截断后不再回读可见文本或 transcript parent 猜测原输入。
 */
async function retryTurn(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["retryTurn"];
  const record = requireRecord(host, envelope.sessionId);
  const resolution = host.resolveRowActionTarget?.(
    record.app.sessionId,
    payload.target,
    "retryTurn",
  );
  if (!resolution?.ok || !resolution.messageId || !resolution.editTarget) {
    throw new V4RetryTargetNotLatestError(payload.target.rowId);
  }
  const attachmentRefs = stableAttachmentRefs(resolution.editTarget);
  const recordApp = record.app;
  const { runtime } = recordApp;
  // retry 与 edit 共用破坏性 branch cut；模型预检和附件解析期间固定旧执行目标，
  // 不能等 rewind 前重新读取 controller，否则迟到 retry 会误杀后来启动的新轮。
  const preemption = captureExecutionTarget(host, record);
  const attachments = await mapAttachmentRefsToTurnAttachments(recordApp, attachmentRefs);
  const preparedIntent = await preflightCanonicalIntent(
    host,
    record,
    envelope,
    resolution.editTarget,
    resolution.editTarget.intent.text,
    attachmentRefs,
    attachments,
  );
  if (!preemption.isCurrent()) throw new V4CommandNoopError("guard.stopTargetChanged");
  const leaseId = `retry:${envelope.commandId}`;
  const lease = runtime.acquireForegroundPromotionLease?.({
    leaseId,
    mode: "after-current",
    promotedInputId: envelope.commandId,
  });
  if (lease && lease.kind !== "acquired")
    throw new V4InputAdmissionRejectedError(
      "fault.command.inputRejected",
      "Retry foreground promotion is busy",
    );
  // 只有续跑确已接管才移交；不能按 intent 预判，否则抢占或 rewind 失败会永久占住租约。
  let leaseTransferred = false;
  const assertOwnedAndIdle = () => {
    // 修复依据：branch cut 只能作用于捕获的 record/runtime 代际；任何换绑或新轮接管都
    // 必须 noop，不能把旧 retry 的 rewind 写进新 branch。
    if (
      host.getRecord(recordApp.sessionId) !== record ||
      record.app !== recordApp ||
      recordApp.runtime !== runtime ||
      record.activeAbortController !== undefined ||
      runtime?.getActiveTurnInfo?.() !== undefined ||
      runtime?.getActiveForegroundExecutionId?.() !== undefined
    ) {
      throw new V4CommandNoopError("guard.stopTargetChanged");
    }
  };
  try {
    const runtimeHasActiveTurn =
      runtime?.getActiveTurnInfo?.() !== undefined ||
      runtime?.getActiveForegroundExecutionId?.() !== undefined;
    if (record.activeAbortController || runtimeHasActiveTurn) {
      await preemptActiveTurnAndWait(host, record, {
        execution: preemption,
        abortMessage: "v4 retryTurn preempts active turn",
        goalPausedMutationReason: "retry_turn_goal_paused",
      });
    }
    assertOwnedAndIdle();
    // 从 assistant 就近回溯 user 会误选中途的合成提醒；使用已解析的原始输入边界。
    await submitConversationRewind(host, record, resolution.editTarget.transcriptMessageId);
    assertOwnedAndIdle();
    await startCanonicalIntent(
      host,
      record,
      envelope,
      resolution.editTarget,
      resolution.editTarget.intent.text,
      attachmentRefs,
      attachments,
      undefined,
      {
        preparedIntent,
        ...(lease ? { requireIdle: true, foregroundPromotionLeaseId: leaseId } : {}),
      },
    );
    leaseTransferred = resolution.editTarget.intent.kind === "sendGoalCommand";
    return undefined;
  } finally {
    if (lease && !leaseTransferred) runtime.releaseForegroundPromotionLease(leaseId);
  }
}

/**
 * forkAssistant：唯一 stable resolver 固定 logical-turn/message boundary，再走
 * conversation-only fork。此路径不读取 activeAbortController、不 stop parent，也不进入
 * legacy forkSession（后者含 ensureNoActiveTurn + workspace rewind）。
 */
async function forkAssistant(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult | undefined> {
  const payload = envelope.payload as CommandPayloadMap["forkAssistant"];
  const record = requireRecord(host, envelope.sessionId);
  const targetResolution = host.resolveRowActionTarget?.(
    record.app.sessionId,
    payload.target,
    "forkAssistant",
  );
  if (!targetResolution?.ok) {
    throw new V4ForkTargetGuardError("guard.forkTargetNotStable", payload.target.rowId);
  }
  if (!host.resolveStableForkTarget) {
    throw new Error("v4 forkAssistant requires host.resolveStableForkTarget capability");
  }
  const { app } = record;
  const { runtime } = app;
  const resolution = await host.resolveStableForkTarget(app.sessionId, payload.target.rowId);
  if (!resolution.ok) {
    throw new V4ForkTargetGuardError(resolution.reasonCode, payload.target.rowId);
  }
  // 解析稳定边界需要读历史，不能将旧实例的边界提交给同名新实例；允许原实例继续运行。
  if (host.getRecord(app.sessionId) !== record || record.app !== app || app.runtime !== runtime) {
    throw new V4CommandNoopError("guard.stopTargetChanged");
  }
  if (!host.forkStableConversation) {
    throw new Error("v4 forkAssistant requires host.forkStableConversation capability");
  }
  const { requestIdentity } = commandAdmissionOf(envelope);
  const { forkedSessionId } = await host.forkStableConversation(app.sessionId, {
    target: resolution.target,
    goalBoundary: resolution.goalBoundary,
    sourceCommandId: envelope.commandId,
    ...(requestIdentity ? { requestIdentity } : {}),
    revisionAtDecision: envelope.baseRevision ?? 0,
    ...(residentChildBindingIdOf(envelope)
      ? { residentChildBindingId: residentChildBindingIdOf(envelope) }
      : {}),
    // 目标 cwd 只改变 child 的执行目录；仍是 conversation-only fork，不触发 checkpoint 回退。
    ...(payload.targetCwd ? { targetCwd: payload.targetCwd } : {}),
  });
  // fork 完成事实过去只在 session event/debug 中，生产默认 JSONL 无法直接检索。
  // child 已创建并完成宿主注册后再写 info，避免把被拒绝或失败的请求误记为成功。
  host.logger?.info?.("v4 forkAssistant completed", {
    ...traceContextToLogContext(record.traceContext),
    childSessionId: forkedSessionId,
    clientId: envelope.clientId,
    commandId: envelope.commandId,
    event: FORK_ASSISTANT_COMPLETED_EVENT,
    module: CONVERSATION_COMMAND_LOG_MODULE,
    parentSessionId: record.app.sessionId,
    revisionAtDecision: envelope.baseRevision ?? 0,
    sessionId: record.app.sessionId,
    status: "completed",
    targetBoundaryMessageId: resolution.target.boundaryMessageId,
    targetEntityId: payload.target.entityId,
    targetRowId: payload.target.rowId,
    ...(payload.targetCwd ? { targetCwd: payload.targetCwd.cwd } : {}),
  });
  const result = { type: "forkAssistant" as const, sessionId: forkedSessionId };
  return result;
}

export const forkEditRetryHandlers = {
  forkAssistant,
  editUserQuery,
  retryTurn,
};

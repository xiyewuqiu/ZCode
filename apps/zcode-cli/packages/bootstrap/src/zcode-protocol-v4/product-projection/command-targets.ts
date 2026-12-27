import type { ConversationRowTarget } from "@zcode/shared/zcode-protocol-v4";
import type { ProjectionContext } from "./context.js";
import type {
  ConversationEditTarget,
  ConversationRowTargetAction,
  ConversationRowTargetResolution,
  StableForkCandidateResolution,
} from "./types.js";

// 只读取本次物化已落下的资格、实体和消息锚点；不另存命令目标或推导新权限。
interface CommandTargetContext extends Pick<
  ProjectionContext,
  | "editTargetByEntityId"
  | "entityIdByRowId"
  | "findRow"
  | "messageIdByRowId"
  | "runtimeTurnIdByProductTurnId"
  | "snapshot"
  | "turnHeaderRowIdByTurnId"
> {
  getMessageIdsForTurnRow(rowId: number): string[];
  isLatestAssistantSegmentRow(rowId: number): boolean;
  resolveEditTargetByEntityId(entityId: string): ConversationEditTarget | null;
}

/**
 * V3 行动作的唯一解析器。展示 rowId 与稳定 entityId 必须同时命中当前 projection；
 * action 可用性直接读取同一次 materialization 生成的 row.actions，handler/preview
 * 不得再各自按位置、phase 或文本重算。
 */
export function resolveRowActionTarget(
  ctx: CommandTargetContext,
  target: ConversationRowTarget,
  action: ConversationRowTargetAction,
): ConversationRowTargetResolution {
  const row = ctx.findRow(target.rowId);
  if (!row || ctx.entityIdByRowId.get(target.rowId) !== target.entityId) {
    return { ok: false, status: "stale", reasonCode: "proto.staleTarget" };
  }
  if (action === "editUserQuery") {
    const editTarget = ctx.resolveEditTargetByEntityId(target.entityId);
    if (row.actions?.canEdit !== true || !row.actions.editDisposition || !editTarget) {
      return {
        ok: false,
        status: "rejected",
        reasonCode: "guard.actionUnavailable",
      };
    }
    return { ok: true, action, row, editTarget };
  }
  if (action === "retryTurn") {
    const messageId = ctx.messageIdByRowId.get(row.rowId);
    const userRow = ctx.snapshot.rows.window.find(
      (candidate) =>
        candidate.turnId === row.turnId &&
        candidate.kind === "userInput" &&
        candidate.origin === "realUser",
    );
    const userEntityId = userRow ? ctx.entityIdByRowId.get(userRow.rowId) : undefined;
    const editTarget = userEntityId ? ctx.editTargetByEntityId.get(userEntityId) : undefined;
    if (row.actions?.canRetry !== true || !messageId || !editTarget) {
      return {
        ok: false,
        status: "rejected",
        reasonCode: "guard.actionUnavailable",
      };
    }
    return { ok: true, action, row, messageId, editTarget };
  }
  if (action === "forkAssistant") {
    const messageId = ctx.messageIdByRowId.get(row.rowId);
    // 行级资格与 session 锁分开下发（02-projection「会话锁与行级资格」），这里取两者的与。
    if (row.actions?.canFork !== true || !ctx.snapshot.availability.fork.allowed || !messageId) {
      return {
        ok: false,
        status: "rejected",
        reasonCode: "guard.actionUnavailable",
      };
    }
    return { ok: true, action, row, messageId };
  }
  if (action === "setAssistantFeedback") {
    const messageId = ctx.messageIdByRowId.get(row.rowId);
    if (row.kind !== "assistantText" || !messageId) {
      return {
        ok: false,
        status: "rejected",
        reasonCode: "guard.actionUnavailable",
      };
    }
    return { ok: true, action, row, messageId };
  }
  if (action === "setHighspeedMetrics") {
    const messageId = ctx.messageIdByRowId.get(row.rowId);
    if (row.kind !== "userInput" || !row.highspeed || !messageId) {
      return {
        ok: false,
        status: "rejected",
        reasonCode: "guard.actionUnavailable",
      };
    }
    return { ok: true, action, row, messageId };
  }
  if (row.kind !== "turnHeader") {
    return {
      ok: false,
      status: "rejected",
      reasonCode: "guard.actionUnavailable",
    };
  }
  if (
    (action === "applyFileRewind" || action === "fileRewindPreview") &&
    (!row.fileChanges ||
      row.actions?.canRewindFiles !== true ||
      // CLI 自己的快照总带 rewindFiles；schema 的 optional 只为客户端兼容旧 CLI。
      ctx.snapshot.availability.rewindFiles?.allowed !== true)
  ) {
    return {
      ok: false,
      status: "rejected",
      reasonCode: "guard.actionUnavailable",
    };
  }
  return {
    ok: true,
    action,
    row,
    messageIds: ctx.getMessageIdsForTurnRow(row.rowId),
  };
}

/**
 * running fork 的同步投影闸门：这里只解析 row/product-turn 与 message 边界；完整
 * orderedMessageIds 由 host 再用 session store 权威顺序补齐并持久化 anchor。
 */
export function resolveStableForkCandidate(
  ctx: CommandTargetContext,
  rowId: number,
): StableForkCandidateResolution {
  if (ctx.snapshot.control.activeWorks.some((work) => work.kind === "compact")) {
    return { ok: false, reasonCode: "guard.compactOperationLock" };
  }
  const row = ctx.findRow(rowId);
  if (row?.kind !== "assistantText") {
    return { ok: false, reasonCode: "guard.forkAssistantOnly" };
  }
  const headerRowId = ctx.turnHeaderRowIdByTurnId.get(row.turnId);
  const header = headerRowId === undefined ? undefined : ctx.findRow(headerRowId);
  if (
    row.state !== "complete" ||
    row.actions?.canFork !== true ||
    header?.kind !== "turnHeader" ||
    header.state !== "completedSuccess" ||
    !ctx.isLatestAssistantSegmentRow(rowId)
  ) {
    return { ok: false, reasonCode: "guard.forkTargetNotStable" };
  }
  const boundaryMessageId = ctx.messageIdByRowId.get(rowId);
  if (!boundaryMessageId) {
    return { ok: false, reasonCode: "guard.forkTargetAmbiguous" };
  }
  const startMessageId =
    ctx.snapshot.rows.window
      .filter((candidate) => candidate.turnId === row.turnId && candidate.kind === "userInput")
      .map((candidate) => ctx.messageIdByRowId.get(candidate.rowId))
      .find((messageId): messageId is string => Boolean(messageId)) ?? null;
  return {
    ok: true,
    candidate: {
      productTurnId: row.turnId,
      transcriptTurnId: ctx.runtimeTurnIdByProductTurnId.get(row.turnId) ?? row.turnId,
      startMessageId,
      boundaryMessageId,
    },
  };
}

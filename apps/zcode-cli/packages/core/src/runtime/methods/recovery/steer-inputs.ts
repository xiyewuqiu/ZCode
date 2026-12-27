import { createSessionEvent, SessionEventType, traceContextToLogContext } from "../../deps.js";
import type { PendingSteerInputInfo, TraceContext, TurnId } from "../../deps.js";
import type { AgentRuntimeInternal } from "../../internal.js";
import type { RecoveryOpening } from "../resume-recovery.js";

export async function discardPersistedPendingSteerInputs(
  this: AgentRuntimeInternal,
  traceContext: TraceContext,
  opening?: Pick<RecoveryOpening, "pending" | "readInput" | "refresh" | "eligible" | "unconfirmedQueue">,
): Promise<number> {
  // 没有打开时的快照就没有清理资格。不能回退为扫描当前队列，误删本次刚接受的命令。
  if (!opening?.pending.length) return 0;

  const pendingByTurn = new Map<TurnId, PendingSteerInputInfo[]>();
  for (const pendingInput of opening.pending) {
    const group = pendingByTurn.get(pendingInput.targetTurnId) ?? [];
    group.push(pendingInput);
    pendingByTurn.set(pendingInput.targetTurnId, group);
  }

  let discardedCount = 0;
  for (const [targetTurnId, group] of pendingByTurn) {
    const candidates: string[] = [];
    const withoutReceipt = new Set<string>();
    for (const { pendingInputId: id } of group) {
      if (!opening.eligible(id)) continue;
      // admission 先于 queued 事件提交。即使旧快照只有队列投影，也不能以事件尚未到达
      // 为由清掉同 ID 的新接纳。旧代 admitted 在走到这里前已经完成条件结算。
      const row = await opening.readInput(id);
      if (row && (row.sessionID !== this.sessionId || row.id !== id || row.status === "admitted")) continue;
      if (!row) withoutReceipt.add(id);
      candidates.push(id);
    }
    await opening.refresh();
    const pendingInputIds = candidates.filter(opening.eligible);
    if (!pendingInputIds.length) continue;
    const event = createSessionEvent(
      SessionEventType.TurnSteerDiscarded,
      this.sessionId,
      {
        pendingInputIds,
        reason: "session_resumed",
        targetTurnId,
      },
      {
        traceId: traceContext.traceId,
        turnId: targetTurnId,
      },
    );
    await this.appendEvent(event, traceContext);
    // 摘除旧队列不是确定丢弃或成功执行的证据；仅记录本批确实摘除且无账本的输入身份。
    for (const inputId of pendingInputIds) {
      if (withoutReceipt.has(inputId)) {
        opening.unconfirmedQueue.push({ inputId, targetTurnId, requiresConfirmation: true });
      }
    }
    discardedCount += pendingInputIds.length;
    this.logger?.debug("Turn steer discarded", {
      ...traceContextToLogContext(traceContext),
      discardedCount: pendingInputIds.length,
      event: "turn.steer.discarded",
      module: "core.runtime",
      pendingInputIds,
      reason: "session_resumed",
      status: "completed",
      targetTurnId,
    });
  }

  return discardedCount;
}

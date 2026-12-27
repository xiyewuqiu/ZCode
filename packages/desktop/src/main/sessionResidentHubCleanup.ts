// 主进程只校验路由归属、释放跨 Host 等待者，不解释会话内容。
import {
  SESSION_RESIDENT_ERROR_CODES,
  SessionResidentMessageTypes,
} from "@zcode/shared/session-resident";
import type {
  PendingOwnerRead,
  PendingOwnerResync,
  PendingOwnerSubscribe,
  PendingOwnerUnsubscribe,
  PendingTakeover,
  ReadonlyLease,
  SessionResidentRecord,
} from "./sessionResidentHubTypes.js";

export interface SessionResidentHostGoneContext {
  hostId: string;
  sessions: Map<string, SessionResidentRecord>;
  leasesById: Map<string, ReadonlyLease>;
  pendingOwnerSubscribes: Map<string, PendingOwnerSubscribe>;
  pendingOwnerUnsubscribes: Map<string, PendingOwnerUnsubscribe>;
  pendingOwnerResyncs: Map<string, PendingOwnerResync>;
  pendingOwnerReads: Map<string, PendingOwnerRead>;
  pendingTakeovers: Map<string, PendingTakeover>;
  ownerRequestByLeaseId: Map<string, string>;
  captureReceiver(hostId: string): (message: unknown) => boolean;
}

/** 整树摘完后才回投；每条通知绑定原物理进程及窗口代，不能在回调里按同名 hostId 重新寻址。 */
export function retireSessionResidentRoutes(
  context: SessionResidentHostGoneContext,
  record: SessionResidentRecord,
  reason: string,
  error: string,
): (grantedHostId?: string) => void {
  const { sessionId, ownerHostId } = record;
  const code = SESSION_RESIDENT_ERROR_CODES.ownerUnavailable;
  const replies: Array<(grantedHostId?: string) => void> = [];
  const reply = (hostId: string, message: unknown, observer = false) => {
    const send = context.captureReceiver(hostId);
    replies.push((grantedHostId) => {
      if (!observer || grantedHostId !== hostId) send(message);
    });
  };
  const retired = record.readonlyLeaseIds;
  record.readonlyLeaseIds = new Set();
  for (const leaseId of retired) {
    const lease = context.leasesById.get(leaseId);
    context.leasesById.delete(leaseId);
    const subscribeId = context.ownerRequestByLeaseId.get(leaseId);
    if (subscribeId) {
      const pending = context.pendingOwnerSubscribes.get(subscribeId);
      context.pendingOwnerSubscribes.delete(subscribeId);
      context.ownerRequestByLeaseId.delete(leaseId);
      if (pending) reply(pending.originHostId, {
        type: SessionResidentMessageTypes.AcquireResult,
        requestId: pending.acquireRequestId,
        ok: false, error, code,
      });
    } else if (lease) {
      reply(lease.subscriberHostId, {
        type: SessionResidentMessageTypes.ReadonlyUnavailable,
        leaseId,
        sessionId,
        workspacePath: lease.workspacePath,
        ...(lease.workspaceIdentity ? { workspaceIdentity: lease.workspaceIdentity } : {}),
        reason,
      }, true);
    }
  }
  for (const [id, pending] of context.pendingOwnerResyncs) {
    if (!retired.has(pending.leaseId)) continue;
    context.pendingOwnerResyncs.delete(id);
    reply(pending.subscriberHostId, {
      type: SessionResidentMessageTypes.ResyncResult,
      requestId: pending.subscriberRequestId,
      ok: false, error, code,
    });
  }
  // 生命周期探测可以没有 lease，显式退订也已先行摘除 lease，必须同时匹配原写代。
  for (const [id, pending] of context.pendingOwnerReads) {
    if (pending.ownerHostId !== ownerHostId || pending.sessionId !== sessionId ||
        pending.writeLeaseId !== record.writeOwner.leaseId) continue;
    context.pendingOwnerReads.delete(id);
    reply(pending.originHostId, {
      type: SessionResidentMessageTypes.ReadResult,
      requestId: pending.originRequestId,
      ok: false, error, code,
    });
  }
  for (const [id, pending] of context.pendingOwnerUnsubscribes) {
    if (pending.ownerHostId !== ownerHostId || pending.sessionId !== sessionId ||
        pending.writeLeaseId !== record.writeOwner.leaseId) continue;
    const { subscriberHostId, subscriberRequestId } = pending;
    // stopping/faulted 只撤观察者，不能用它替代仍存活的原写代的真实退订回执。
    if (context.sessions.get(sessionId) === record) {
      delete pending.subscriberHostId;
      delete pending.subscriberRequestId;
    } else {
      context.pendingOwnerUnsubscribes.delete(id);
    }
    if (subscriberHostId && subscriberRequestId) {
      reply(subscriberHostId, {
        type: SessionResidentMessageTypes.ReleaseResult,
        requestId: subscriberRequestId,
        ok: true,
      });
    }
  }
  return (grantedHostId) => {
    for (const send of replies) send(grantedHostId);
  };
}

/** Dispose 先封住旧进程，真实 exit 才释放归属；磁盘遗留 hostId 不代表当前进程持有会话。 */
export function cleanupSessionResidentHostGone(
  context: SessionResidentHostGoneContext,
  disposing = false,
): () => void {
  const { hostId } = context;
  const error = "Session owner host exited";
  const records = [...context.sessions.values()].filter((record) => !record.recoverable && record.ownerHostId === hostId);
  if (!disposing) {
    for (const record of records) context.sessions.delete(record.sessionId);
  }
  const replies: Array<() => void> = [];
  for (const [requestId, pending] of context.pendingTakeovers) {
    if (pending.ownerHostId !== hostId) continue;
    context.pendingTakeovers.delete(requestId);
    if (pending.originGone) continue;
    const send = context.captureReceiver(pending.originHostId);
    replies.push(() => send({
      type: SessionResidentMessageTypes.TakeoverResult,
      requestId: pending.originRequestId,
      ok: false, error, code: SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
    }));
  }
  const reason = disposing ? "owner-host-disposed" : "owner-host-exited";
  for (const record of records) replies.push(retireSessionResidentRoutes(context, record, reason, error));
  return () => {
    for (const send of replies) send();
  };
}

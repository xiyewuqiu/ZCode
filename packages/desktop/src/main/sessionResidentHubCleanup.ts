// SessionResidentHub 的 Host 退出清理逻辑（从 hub 主文件拆出，保持单文件行数纪律）。
import {
  SESSION_RESIDENT_ERROR_CODES,
  SessionResidentMessageTypes,
  type SessionResidentOwnerUnsubscribeMessage,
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
  postToHost(hostId: string, message: unknown): boolean;
  replyAcquireError(requestId: string, originHostId: string, error: string, code?: string): void;
  replyTakeoverError(requestId: string, originHostId: string, error: string, code?: string): void;
}

function removeLease(context: SessionResidentHostGoneContext, leaseId: string): void {
  const lease = context.leasesById.get(leaseId);
  if (!lease) return;
  context.leasesById.delete(leaseId);
  context.sessions.get(lease.sessionId)?.readonlyLeaseIds.delete(leaseId);
}

function sendOwnerUnsubscribeFireAndForget(
  context: SessionResidentHostGoneContext,
  ownerHostId: string,
  leaseId: string,
): void {
  const ownerRequestId = `cleanup-unsub-${context.hostId}-${leaseId}`;
  context.pendingOwnerUnsubscribes.set(ownerRequestId, { ownerHostId, leaseId });
  if (
    !context.postToHost(ownerHostId, {
      type: SessionResidentMessageTypes.OwnerUnsubscribe,
      requestId: ownerRequestId,
      leaseId,
    } satisfies SessionResidentOwnerUnsubscribeMessage)
  ) {
    context.pendingOwnerUnsubscribes.delete(ownerRequestId);
  }
}

function replyError(
  context: SessionResidentHostGoneContext,
  type:
    | typeof SessionResidentMessageTypes.ReleaseResult
    | typeof SessionResidentMessageTypes.ResyncResult
    | typeof SessionResidentMessageTypes.ReadResult,
  requestId: string,
  hostId: string,
  error: string,
  code?: string,
): void {
  context.postToHost(hostId, {
    type,
    requestId,
    ok: false,
    error,
    ...(code ? { code } : {}),
  });
}

function workspaceTargetOf(record: {
  workspacePath: string;
  workspaceIdentity?: string;
}): { workspacePath: string; workspaceIdentity?: string } {
  return {
    workspacePath: record.workspacePath,
    ...(record.workspaceIdentity ? { workspaceIdentity: record.workspaceIdentity } : {}),
  };
}

/**
 * Host 已从 hostsById 移除后的收口：
 * 1) 该 Host 作为 owner：通知只读订阅者不可用，删除 owner 记录（不转移写所有权）；
 * 2) 该 Host 作为订阅者：摘除 lease 并通知仍存活的 owner 退订；
 * 3) 所有 pending 请求明确失败/完成，不悬挂、不依赖超时。
 */
export function cleanupSessionResidentHostGone(context: SessionResidentHostGoneContext): void {
  const { hostId } = context;

  // 0. 接管握手：目标 owner 退出时明确失败；requester 退出时保留 pending 等 owner 结果收口，
  //    避免旧 owner 已撤销后记录悬空。
  for (const [requestId, pending] of context.pendingTakeovers) {
    if (pending.ownerHostId === hostId) {
      context.pendingTakeovers.delete(requestId);
      if (!pending.originGone && pending.originHostId !== hostId) {
        context.replyTakeoverError(
          pending.originRequestId,
          pending.originHostId,
          "Session owner host exited",
          SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
        );
      }
      continue;
    }
    if (pending.originHostId === hostId) {
      pending.originGone = true;
    }
  }

  // 1. Pending owner-side requests targeted to this host: fail closed to subscribers/origins.
  for (const [requestId, pending] of context.pendingOwnerSubscribes) {
    if (pending.ownerHostId !== hostId) continue;
    context.pendingOwnerSubscribes.delete(requestId);
    context.ownerRequestByLeaseId.delete(pending.leaseId);
    removeLease(context, pending.leaseId);
    if (!pending.canceled) {
      context.replyAcquireError(
        pending.acquireRequestId,
        pending.originHostId,
        "Session owner host exited",
        SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
      );
    }
  }
  for (const [requestId, pending] of context.pendingOwnerResyncs) {
    if (pending.ownerHostId !== hostId) continue;
    context.pendingOwnerResyncs.delete(requestId);
    replyError(
      context,
      SessionResidentMessageTypes.ResyncResult,
      pending.subscriberRequestId,
      pending.subscriberHostId,
      "Session owner host exited",
      SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
    );
  }
  for (const [requestId, pending] of context.pendingOwnerReads) {
    if (pending.ownerHostId !== hostId) continue;
    context.pendingOwnerReads.delete(requestId);
    replyError(
      context,
      SessionResidentMessageTypes.ReadResult,
      pending.originRequestId,
      pending.originHostId,
      "Session owner host exited",
      SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
    );
  }
  for (const [requestId, pending] of context.pendingOwnerUnsubscribes) {
    if (pending.ownerHostId !== hostId) continue;
    context.pendingOwnerUnsubscribes.delete(requestId);
    if (pending.subscriberHostId && pending.subscriberRequestId) {
      context.postToHost(pending.subscriberHostId, {
        type: SessionResidentMessageTypes.ReleaseResult,
        requestId: pending.subscriberRequestId,
        ok: true,
      });
    }
  }

  // 2. Sessions owned by this host: notify readonly subscribers, drop ownership (no takeover).
  for (const [sessionId, record] of context.sessions) {
    if (record.ownerHostId !== hostId) continue;
    const target = workspaceTargetOf(record);
    for (const leaseId of record.readonlyLeaseIds) {
      const lease = context.leasesById.get(leaseId);
      if (!lease) continue;
      removeLease(context, leaseId);
      context.postToHost(lease.subscriberHostId, {
        type: SessionResidentMessageTypes.ReadonlyUnavailable,
        leaseId,
        sessionId,
        ...target,
        reason: "owner-host-exited",
      });
    }
    context.sessions.delete(sessionId);
  }

  // 3. Leases whose subscriber is this host: detach locally and unsubscribe owner best effort.
  for (const lease of context.leasesById.values()) {
    if (lease.subscriberHostId !== hostId) continue;
    if (lease.state === "pending-owner-subscribe") {
      const ownerRequestId = context.ownerRequestByLeaseId.get(lease.leaseId);
      const pending = ownerRequestId
        ? context.pendingOwnerSubscribes.get(ownerRequestId)
        : undefined;
      if (pending) pending.canceled = true;
      removeLease(context, lease.leaseId);
      continue;
    }
    removeLease(context, lease.leaseId);
    sendOwnerUnsubscribeFireAndForget(context, lease.ownerHostId, lease.leaseId);
  }

  // 4. Pending requests initiated by this host: drop waiters so nothing hangs.
  for (const [requestId, pending] of context.pendingOwnerResyncs) {
    if (pending.subscriberHostId === hostId) context.pendingOwnerResyncs.delete(requestId);
  }
  for (const [requestId, pending] of context.pendingOwnerReads) {
    if (pending.originHostId === hostId) context.pendingOwnerReads.delete(requestId);
  }
  for (const [requestId, pending] of context.pendingOwnerUnsubscribes) {
    if (pending.subscriberHostId === hostId) context.pendingOwnerUnsubscribes.delete(requestId);
  }
  for (const pending of context.pendingOwnerSubscribes.values()) {
    if (pending.originHostId === hostId) pending.canceled = true;
  }
}

import {
  SESSION_RESIDENT_ERROR_CODES,
  SessionResidentMessageTypes,
  residentReadMatchesTarget,
  sessionResidentWorkspaceKey,
  type SessionResidentAcquireMessage,
  type SessionResidentFrameMessage,
  type SessionResidentOwnerReadMessage,
  type SessionResidentOwnerReadResultMessage,
  type SessionResidentOwnerResyncMessage,
  type SessionResidentOwnerResyncResultMessage,
  type SessionResidentOwnerSubscribeMessage,
  type SessionResidentOwnerSubscribeResultMessage,
  type SessionResidentOwnerUnsubscribeResultMessage,
  type SessionResidentReadMessage,
  type SessionResidentReleaseMessage,
  type SessionResidentResyncMessage,
} from "@zcode/shared/session-resident";
import { conversationTopic } from "@zcode/shared/zcode-protocol-v4";
import type {
  PendingOwnerUnsubscribe,
  ReadonlyLease,
  SessionResidentRecord,
} from "./sessionResidentHubTypes.js";
import { cleanupSessionResidentHostGone } from "./sessionResidentHubCleanup.js";
import { matchesWorkspace, SessionResidentHubRouting } from "./sessionResidentHubRouting.js";

/** 订阅、只读查询及关闭时的原代清理，与路由共用同一 Hub。 */
export abstract class SessionResidentHubSubscriptions extends SessionResidentHubRouting {
  protected handleAcquire(originHostId: string, message: SessionResidentAcquireMessage): void {
    const origin = this.hostsById.get(originHostId);
    if (!origin) return;
    const { sessionId, requestId, childOf } = message;
    const reject = (error: string, code: string) => this.replyAcquireError(requestId, originHostId, error, code);
    // 关窗不能给新端口授权，但已准入的父命令可能刚完成 child commit，仍须原代登记。
    if (origin.retiring || (origin.detached && !childOf)) {
      return reject("Subscriber window closed", SESSION_RESIDENT_ERROR_CODES.hostUnavailable);
    }
    const workspaceKey = sessionResidentWorkspaceKey(message);
    const existing = this.sessions.get(sessionId);
    if (existing && !matchesWorkspace(existing, message)) {
      return reject(`Session workspace mismatch for ${sessionId}`, SESSION_RESIDENT_ERROR_CODES.workspaceMismatch);
    }
    if (this.findPendingTakeoverForSession(sessionId) ||
        (childOf && this.findPendingTakeoverForSession(childOf.parentSessionId))) {
      return reject("Session takeover is in progress", SESSION_RESIDENT_ERROR_CODES.takeoverInProgress);
    }
    // 继承不是 first-wins：只有同一物理 Host、同一父写代、同一工作区能登记或重放同一关系。
    let parent: SessionResidentRecord | undefined;
    if (childOf) {
      parent = this.sessions.get(childOf.parentSessionId);
      if (!parent || this.liveOwner(parent) !== origin || parent.writeOwner.leaseId !== childOf.parentWriteLeaseId ||
          parent.workspaceKey !== workspaceKey || parent.workspacePath !== message.workspacePath ||
          parent.workspaceIdentity !== message.workspaceIdentity || this.retiredChildIds.has(sessionId) ||
          (existing && (this.parentOf(existing) !== parent || existing.childOf?.kind !== childOf.kind))) {
        return reject("Child binding no longer belongs to this parent", SESSION_RESIDENT_ERROR_CODES.ownerRevoked);
      }
    }
    if (!existing || existing.recoverable) {
      const generation = origin.windowGeneration;
      const running = this.getRunOwnerHostId?.(workspaceKey, sessionId);
      if (this.hostsById.get(originHostId) !== origin || generation !== origin.windowGeneration) return;
      // 修复原因（2026-12-28）：运行租约回查能同步触发退出，入口检查不能授权冻结后的首次写代。
      if (this.registryFrozenForShutdown) return reject("Execution is closing", SESSION_RESIDENT_ERROR_CODES.hostUnavailable);
      // 运行租约回查不能跨过另一轮首次发布或父代交接覆盖已有归属。
      if ((running && running !== originHostId) || this.sessions.get(sessionId) !== existing || origin.retiring ||
          (origin.detached && !parent) || (parent && (this.liveOwner(parent) !== origin ||
            this.findPendingTakeoverForSession(parent.sessionId) || this.retiredChildIds.has(sessionId)))) {
        return reject("Session has an active execution owner", SESSION_RESIDENT_ERROR_CODES.ownerBusy);
      }
      // 恢复时只继承历史身份约束，不把旧路径或写代复制给新的物理执行者。
      const record: SessionResidentRecord = {
        sessionId, workspaceKey, ...this.workspaceTargetOf(message),
        ...(childOf ? { childOf } : {}),
        ownerHostId: originHostId,
        ownerWindowId: parent?.ownerWindowId ?? origin.windowId,
        ownerWindowDetached: origin.detached,
        recoverable: false,
        writeOwner: this.newWriteOwner(origin, !!childOf),
        readonlyLeaseIds: new Set(),
      };
      this.sessions.set(sessionId, record);
      if (!this.replyAcquireOwner(requestId, record) && !record.writeOwner.delivered) {
        // 同步回投中可能发生退出、重获或同代重试。只回滚本次尚未成功发布的对象。
        if (this.sessions.get(sessionId) === record) {
          this.retireOwnerTree(record, "owner-unavailable", "Owner grant was not delivered", existing);
          this.persistRegistry();
          if (this.hostsById.get(originHostId) === origin && origin.windowGeneration === generation) {
            reject("Owner grant was not delivered", SESSION_RESIDENT_ERROR_CODES.hostUnavailable);
          }
        }
        return;
      }
      if (this.sessions.get(sessionId) !== record) return;
      this.persistRegistry();
      this.logger.info("[session-resident] owner acquired", {
        sessionId, ownerHostId: originHostId, recovered: Boolean(existing), inherited: !!childOf,
      });
      return;
    }
    const owner = this.liveOwner(existing, origin);
    if (!owner) return reject("Session owner host is unavailable", SESSION_RESIDENT_ERROR_CODES.ownerUnavailable);
    if (owner === origin) {
      this.replyAcquireOwner(requestId, existing);
      return;
    }
    if (message.writeOnly) {
      return reject("Session is owned by another host", SESSION_RESIDENT_ERROR_CODES.readonlyWriteBlocked);
    }
    // 同一 Host 下多个 attachment 可以同时订阅同一会话。只有同一在途请求的重投才应去重。
    for (const id of existing.readonlyLeaseIds) {
      const lease = this.leasesById.get(id);
      if (lease?.subscriberHostId === originHostId && lease.acquireRequestId === message.requestId) return;
    }
    const leaseId = this.nextId("readonly");
    const lease: ReadonlyLease = {
      leaseId,
      writeLeaseId: existing.writeOwner.leaseId,
      sessionId: message.sessionId,
      workspaceKey,
      workspacePath: message.workspacePath,
      ...(message.workspaceIdentity ? { workspaceIdentity: message.workspaceIdentity } : {}),
      ownerHostId: existing.ownerHostId,
      ownerWindowId: existing.ownerWindowId,
      ownerWindowDetached: existing.ownerWindowDetached,
      subscriberHostId: originHostId,
      subscriberWindowId: origin.windowId,
      state: "pending-owner-subscribe",
      acquireRequestId: message.requestId,
      createdAt: Date.now(),
    };
    existing.readonlyLeaseIds.add(leaseId);
    this.leasesById.set(leaseId, lease);
    const ownerRequestId = this.nextId("owner-sub");
    this.pendingOwnerSubscribes.set(ownerRequestId, {
      ownerHostId: existing.ownerHostId,
      leaseId,
      originHostId,
      acquireRequestId: message.requestId,
      sessionId: message.sessionId,
    });
    this.ownerRequestByLeaseId.set(leaseId, ownerRequestId);
    const sent = this.postOwnerRoute(existing.ownerHostId, {
      type: SessionResidentMessageTypes.OwnerSubscribe,
      requestId: ownerRequestId,
      leaseId,
      sessionId: message.sessionId,
      ...this.workspaceTargetOf(message),
      options: message.options,
    } satisfies SessionResidentOwnerSubscribeMessage);
    if (!sent) {
      // 同步 ACK 或摘窗已经结算请求时，外层投递异常不能再撤销订阅或重复回错。
      if (!this.pendingOwnerSubscribes.delete(ownerRequestId)) return;
      this.ownerRequestByLeaseId.delete(leaseId);
      this.removeLease(leaseId);
      this.withRoute(owner, () => this.replyAcquireError(
        message.requestId,
        originHostId,
        "Session owner host is unavailable",
        SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
      ));
      return;
    }
    this.logger.info("[session-resident] readonly lease requested", {
      leaseId,
      sessionId: message.sessionId,
      ownerHostId: existing.ownerHostId,
      subscriberHostId: originHostId,
    });
  }

  protected handleOwnerSubscribeResult(
    sourceHostId: string,
    message: SessionResidentOwnerSubscribeResultMessage,
  ): void {
    const pending = this.pendingOwnerSubscribes.get(message.requestId);
    if (!pending || pending.ownerHostId !== sourceHostId) return;
    this.pendingOwnerSubscribes.delete(message.requestId);
    this.ownerRequestByLeaseId.delete(pending.leaseId);
    const lease = this.leasesById.get(pending.leaseId);
    const origin = this.hostsById.get(pending.originHostId);
    const originAvailable = origin && !origin.detached && !origin.retiring;
    // 修复原因（2026-12-28）：显式退出冻结后，已投递的只读订阅成功回包不能再发布新 lease；
    // 只向原 owner 退订一次，并向仍在的原请求方明确拒绝。
    const closing = this.registryFrozenForShutdown;
    if (message.ok && lease && this.hasCurrentLease(lease) && originAvailable && !closing) {
      lease.state = "active";
      lease.ownerSubscriptionId = message.result.ack.subscriptionId;
      const sent = this.postToHost(pending.originHostId, {
        type: SessionResidentMessageTypes.AcquireResult,
        requestId: pending.acquireRequestId,
        ok: true,
        mode: "readonly",
        leaseId: lease.leaseId,
        ownerHostId: lease.ownerHostId,
        result: message.result,
      });
      if (!sent) {
        this.failReadonlyPublication(lease, true);
        return;
      }
      this.logger.info("[session-resident] readonly lease active", {
        leaseId: lease.leaseId,
        sessionId: lease.sessionId,
        ownerSubscriptionId: lease.ownerSubscriptionId,
        subscriberHostId: lease.subscriberHostId,
      });
      return;
    }
    const unsubscribe = message.ok && lease ? this.prepareUnsubscribe(lease) : undefined;
    this.removeLease(pending.leaseId);
    if (originAvailable) {
      this.replyAcquireError(
        pending.acquireRequestId,
        pending.originHostId,
        closing ? "Execution is closing" : message.ok ? "Readonly lease was released before subscribe completed" : message.error,
        closing ? SESSION_RESIDENT_ERROR_CODES.hostUnavailable : message.ok ? SESSION_RESIDENT_ERROR_CODES.ownerUnavailable : message.code,
      );
    }
    unsubscribe?.();
  }

  protected handleRelease(sourceHostId: string, message: SessionResidentReleaseMessage): void {
    const lease = this.leasesById.get(message.leaseId);
    if (!lease) {
      this.postToHost(sourceHostId, {
        type: SessionResidentMessageTypes.ReleaseResult,
        requestId: message.requestId,
        ok: true,
        alreadyReleased: true,
      });
      return;
    }
    if (lease.subscriberHostId !== sourceHostId) {
      this.postToHost(sourceHostId, {
        type: SessionResidentMessageTypes.ReleaseResult,
        requestId: message.requestId,
        ok: false,
        error: "Readonly lease does not belong to this host",
        code: SESSION_RESIDENT_ERROR_CODES.leaseNotOwned,
      });
      return;
    }
    // 在任何可能重入的回投前先摘观察者、登记原写代退订。失效的 ACK 不能二次退订或完成旧 acquire。
    const subscribeId = this.ownerRequestByLeaseId.get(lease.leaseId);
    if (subscribeId) {
      this.pendingOwnerSubscribes.delete(subscribeId);
      this.ownerRequestByLeaseId.delete(lease.leaseId);
    }
    const unsubscribe = this.prepareUnsubscribe(lease, message.requestId);
    this.removeLease(lease.leaseId);
    if (subscribeId) {
      this.replyAcquireError(lease.acquireRequestId, sourceHostId,
        "Readonly lease was released before subscribe completed", SESSION_RESIDENT_ERROR_CODES.ownerUnavailable);
    }
    this.settlePendingRequestsForLease(lease.leaseId, "Readonly lease was released");
    unsubscribe();
  }

  protected handleOwnerUnsubscribeResult(
    sourceHostId: string,
    message: SessionResidentOwnerUnsubscribeResultMessage,
  ): void {
    const pending = this.pendingOwnerUnsubscribes.get(message.requestId);
    if (!pending || pending.ownerHostId !== sourceHostId) return;
    this.pendingOwnerUnsubscribes.delete(message.requestId);
    this.maybeNotifyRetainedHostIdle(sourceHostId);
    if (!pending.subscriberHostId || !pending.subscriberRequestId) return;
    if (message.ok) {
      this.postToHost(pending.subscriberHostId, {
        type: SessionResidentMessageTypes.ReleaseResult,
        requestId: pending.subscriberRequestId,
        ok: true,
      });
      return;
    }
    // owner 侧退订失败不重新放回 lease：订阅者已放弃视图，残留订阅由 owner Host 退出/重启回收。
    this.postToHost(pending.subscriberHostId, {
      type: SessionResidentMessageTypes.ReleaseResult,
      requestId: pending.subscriberRequestId,
      ok: false,
      error: message.error,
      ...(message.code ? { code: message.code } : {}),
    });
  }

  protected handleResync(sourceHostId: string, message: SessionResidentResyncMessage): void {
    const lease = this.leasesById.get(message.leaseId);
    if (!lease || !this.hasCurrentLease(lease) || lease.subscriberHostId !== sourceHostId || lease.state !== "active") {
      this.replyResyncError(
        message.requestId,
        sourceHostId,
        "Readonly lease is unavailable",
        SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
      );
      return;
    }
    if (this.findPendingTakeoverForSession(lease.sessionId)) {
      this.replyResyncError(message.requestId, sourceHostId, "Session takeover is in progress", SESSION_RESIDENT_ERROR_CODES.takeoverInProgress);
      return;
    }
    if (!this.hostsById.has(lease.ownerHostId)) {
      this.replyResyncError(
        message.requestId,
        sourceHostId,
        "Session owner host is unavailable",
        SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
      );
      return;
    }
    const ownerRequestId = this.nextId("owner-resync");
    this.pendingOwnerResyncs.set(ownerRequestId, {
      ownerHostId: lease.ownerHostId,
      leaseId: lease.leaseId,
      subscriberHostId: sourceHostId,
      subscriberRequestId: message.requestId,
    });
    const sent = this.postOwnerRoute(lease.ownerHostId, {
      type: SessionResidentMessageTypes.OwnerResync,
      requestId: ownerRequestId,
      leaseId: lease.leaseId,
      base: message.base,
      ...(message.forceSnapshot !== undefined ? { forceSnapshot: message.forceSnapshot } : {}),
    } satisfies SessionResidentOwnerResyncMessage);
    if (!sent && this.pendingOwnerResyncs.delete(ownerRequestId)) {
      this.replyResyncError(
        message.requestId,
        sourceHostId,
        "Session owner host is unavailable",
        SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
      );
    }
  }

  protected handleOwnerResyncResult(
    sourceHostId: string,
    message: SessionResidentOwnerResyncResultMessage,
  ): void {
    const pending = this.pendingOwnerResyncs.get(message.requestId);
    if (!pending || pending.ownerHostId !== sourceHostId) return;
    this.pendingOwnerResyncs.delete(message.requestId);
    if (!this.hostsById.has(pending.subscriberHostId)) return;
    const lease = this.leasesById.get(pending.leaseId);
    if (!lease || !this.hasCurrentLease(lease) ||
        (message.ok && message.result.ack.subscriptionId !== lease.ownerSubscriptionId)) {
      this.replyResyncError(pending.subscriberRequestId, pending.subscriberHostId,
        "Readonly subscription changed", SESSION_RESIDENT_ERROR_CODES.ownerUnavailable);
      this.maybeNotifyRetainedHostIdle(sourceHostId);
      return;
    }
    if (message.ok) {
      this.postToHost(pending.subscriberHostId, {
        type: SessionResidentMessageTypes.ResyncResult,
        requestId: pending.subscriberRequestId,
        ok: true,
        result: message.result,
      });
      return;
    }
    this.replyResyncError(
      pending.subscriberRequestId,
      pending.subscriberHostId,
      message.error,
      message.code,
    );
  }

  protected handleRead(sourceHostId: string, message: SessionResidentReadMessage): void {
    const source = this.hostsById.get(sourceHostId);
    if (!source) return;
    if (source.detached || source.retiring || !residentReadMatchesTarget(message)) {
      this.replyReadError(message.requestId, sourceHostId, "Readonly target does not match its lease",
        SESSION_RESIDENT_ERROR_CODES.leaseNotOwned);
      return;
    }
    if (this.findPendingTakeoverForSession(message.sessionId)) {
      this.replyReadError(message.requestId, sourceHostId, "Session takeover is in progress",
        SESSION_RESIDENT_ERROR_CODES.takeoverInProgress);
      return;
    }
    const workspaceKey = sessionResidentWorkspaceKey(message);
    let ownerHostId: string;
    let writeLeaseId: string;
    let connectionId: string;
    if (message.leaseId) {
      const lease = this.leasesById.get(message.leaseId);
      if (!lease) {
        this.replyReadError(
          message.requestId,
          sourceHostId,
          "Readonly lease is unavailable",
          SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
        );
        return;
      }
      if (lease.subscriberHostId !== sourceHostId) {
        this.replyReadError(
          message.requestId,
          sourceHostId,
          "Readonly lease does not belong to this host",
          SESSION_RESIDENT_ERROR_CODES.leaseNotOwned,
        );
        return;
      }
      if (
        lease.sessionId !== message.sessionId ||
        lease.workspaceKey !== workspaceKey ||
        lease.workspacePath !== message.workspacePath ||
        lease.workspaceIdentity !== message.workspaceIdentity ||
        lease.state !== "active" || !this.hasCurrentLease(lease)
      ) {
        this.replyReadError(
          message.requestId,
          sourceHostId,
          "Readonly lease is unavailable",
          SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
        );
        return;
      }
      writeLeaseId = lease.writeLeaseId;
      ownerHostId = lease.ownerHostId;
      connectionId = `session-resident:${lease.leaseId}`;
    } else {
      const record = this.sessions.get(message.sessionId);
      if (!record) {
        this.postToHost(sourceHostId, {
          type: SessionResidentMessageTypes.ReadResult,
          requestId: message.requestId,
          ok: true,
          route: "local",
        });
        return;
      }
      if (!matchesWorkspace(record, message)) {
        this.replyReadError(
          message.requestId,
          sourceHostId,
          `Session workspace mismatch for ${message.sessionId}`,
          SESSION_RESIDENT_ERROR_CODES.workspaceMismatch,
        );
        return;
      }
      // 可恢复条目没有 live owner Host：不把查询路由到已退出的旧 host，也不伪造结果；
      // 回落 local 让 Host 走自己的 CLI/session-store 重新读取/打开，显式 subscribe 时才接管 owner。
      if (!record.recoverable && !this.liveOwner(record)) {
        return this.replyReadError(message.requestId, sourceHostId, "Session owner is unavailable",
          SESSION_RESIDENT_ERROR_CODES.ownerUnavailable);
      }
      if (record.recoverable || record.ownerHostId === sourceHostId) {
        this.postToHost(sourceHostId, {
          type: SessionResidentMessageTypes.ReadResult,
          requestId: message.requestId,
          ok: true,
          route: "local",
        });
        return;
      }
      ownerHostId = record.ownerHostId;
      writeLeaseId = record.writeOwner.leaseId;
      connectionId = this.nextId("session-resident:read");
    }
    const owner = this.hostsById.get(ownerHostId);
    if (!owner || owner.retiring) {
      this.replyReadError(
        message.requestId,
        sourceHostId,
        "Session owner is unavailable",
        SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
      );
      return;
    }
    const ownerRequestId = this.nextId("owner-read");
    this.pendingOwnerReads.set(ownerRequestId, {
      ownerHostId,
      writeLeaseId,
      ...(message.leaseId ? { leaseId: message.leaseId } : {}),
      originHostId: sourceHostId,
      originRequestId: message.requestId,
      sessionId: message.sessionId,
    });
    const sent = this.postOwnerRoute(ownerHostId, {
      type: SessionResidentMessageTypes.OwnerRead,
      requestId: ownerRequestId,
      ...(message.leaseId ? { leaseId: message.leaseId } : {}),
      connectionId,
      sessionId: message.sessionId,
      ...this.workspaceTargetOf(message),
      method: message.method,
      params: {
        ...message.params,
        ...this.workspaceTargetOf(message),
        ...(message.method === "queryConversationCommandsV4" ? {} : { sessionId: message.sessionId }),
      },
    } satisfies SessionResidentOwnerReadMessage);
    if (!sent && this.pendingOwnerReads.delete(ownerRequestId)) {
      this.withRoute(owner, () => this.replyReadError(
        message.requestId,
        sourceHostId,
        "Session owner is unavailable",
        SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
      ));
    }
  }

  protected handleOwnerReadResult(
    sourceHostId: string,
    message: SessionResidentOwnerReadResultMessage,
  ): void {
    const pending = this.pendingOwnerReads.get(message.requestId);
    if (!pending || pending.ownerHostId !== sourceHostId) return;
    this.pendingOwnerReads.delete(message.requestId);
    const record = this.sessions.get(pending.sessionId);
    const lease = pending.leaseId ? this.leasesById.get(pending.leaseId) : undefined;
    const current = record && !record.recoverable && record.ownerHostId === sourceHostId &&
      record.writeOwner.leaseId === pending.writeLeaseId &&
      (!pending.leaseId || (lease && lease.subscriberHostId === pending.originHostId && this.hasCurrentLease(lease)));
    this.maybeNotifyRetainedHostIdle(sourceHostId);
    if (!this.hostsById.has(pending.originHostId)) return;
    if (!current) {
      this.replyReadError(pending.originRequestId, pending.originHostId,
        "Readonly subscription changed", SESSION_RESIDENT_ERROR_CODES.ownerUnavailable);
      return;
    }
    if (message.ok) {
      this.postToHost(pending.originHostId, {
        type: SessionResidentMessageTypes.ReadResult,
        requestId: pending.originRequestId,
        ok: true,
        route: "remote",
        result: message.result,
      });
      return;
    }
    this.replyReadError(
      pending.originRequestId,
      pending.originHostId,
      message.error,
      message.code,
    );
  }

  protected handleFrame(sourceHostId: string, message: SessionResidentFrameMessage): void {
    const lease = this.leasesById.get(message.leaseId);
    if (!lease || lease.state !== "active" || lease.ownerHostId !== sourceHostId || !this.hasCurrentLease(lease)) return;
    if (lease.ownerSubscriptionId !== message.frame.subscriptionId ||
        message.frame.topic !== conversationTopic(lease.sessionId)) return;
    if (!this.postToHost(lease.subscriberHostId, {
      type: SessionResidentMessageTypes.ReadonlyFrame,
      leaseId: lease.leaseId,
      frame: message.frame,
    })) this.failReadonlyPublication(lease, false);
  }

  /** 先占住原代的退订，再摘 lease 和回投。同步回调即使发起接管也必须等本次退订结算。 */
  private prepareUnsubscribe(lease: ReadonlyLease, subscriberRequestId?: string): () => void {
    const { ownerHostId, leaseId, sessionId, writeLeaseId } = lease;
    const owner = this.hostsById.get(ownerHostId);
    const requestId = this.nextId("owner-unsub");
    const pending: PendingOwnerUnsubscribe = {
      ownerHostId, leaseId, sessionId, writeLeaseId,
      ...(subscriberRequestId ? { subscriberHostId: lease.subscriberHostId, subscriberRequestId } : {}),
    };
    this.pendingOwnerUnsubscribes.set(requestId, pending);
    return () => {
      if (this.pendingOwnerUnsubscribes.get(requestId) !== pending) return;
      if (owner && this.hostsById.get(ownerHostId) === owner && this.postOwnerRoute(ownerHostId, {
        type: SessionResidentMessageTypes.OwnerUnsubscribe, requestId, leaseId,
      })) return;
      // 确认已同步回投后才抛错，不能再结算；真正发送失败不伪造成功回执。
      if (!this.pendingOwnerUnsubscribes.delete(requestId)) return;
      if (pending.subscriberHostId && pending.subscriberRequestId) {
        this.postToHost(pending.subscriberHostId, {
          type: SessionResidentMessageTypes.ReleaseResult, requestId: pending.subscriberRequestId,
          ok: false, code: SESSION_RESIDENT_ERROR_CODES.ownerUnavailable, error: "Owner unsubscribe failed",
        });
      }
      if (owner && this.hostsById.get(ownerHostId) === owner) this.maybeNotifyRetainedHostIdle(ownerHostId);
    };
  }

  private failReadonlyPublication(lease: ReadonlyLease, acquiring: boolean): void {
    if (this.leasesById.get(lease.leaseId) !== lease) return;
    const reply = this.captureReceiver(lease.subscriberHostId);
    const unsubscribe = this.prepareUnsubscribe(lease);
    this.removeLease(lease.leaseId);
    const error = "Readonly subscription delivery failed";
    this.settlePendingRequestsForLease(lease.leaseId, error);
    reply(acquiring ? {
      type: SessionResidentMessageTypes.AcquireResult, requestId: lease.acquireRequestId,
      ok: false, error, code: SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
    } : {
      type: SessionResidentMessageTypes.ReadonlyUnavailable, leaseId: lease.leaseId,
      sessionId: lease.sessionId, ...this.workspaceTargetOf(lease), reason: "delivery-failed",
    });
    unsubscribe();
  }

  private removeLease(leaseId: string): void {
    const lease = this.leasesById.get(leaseId);
    if (!lease) return;
    this.leasesById.delete(leaseId);
    const record = this.sessions.get(lease.sessionId);
    record?.readonlyLeaseIds.delete(leaseId);
  }

  private settlePendingRequestsForLease(leaseId: string, error: string): void {
    for (const [requestId, pending] of this.pendingOwnerResyncs) {
      if (pending.leaseId !== leaseId) continue;
      this.pendingOwnerResyncs.delete(requestId);
      this.replyResyncError(
        pending.subscriberRequestId,
        pending.subscriberHostId,
        error,
        SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
      );
    }
    // 显式退订已登记独立屏障，不能在这里把它误当成旧等待者一起删除。
    for (const [requestId, pending] of this.pendingOwnerReads) {
      if (pending.leaseId !== leaseId) continue;
      this.pendingOwnerReads.delete(requestId);
      this.replyReadError(pending.originRequestId, pending.originHostId, error, SESSION_RESIDENT_ERROR_CODES.ownerUnavailable);
    }
  }

  /** 已关闭窗口留给 retained Host 的订阅者侧 pending 请求全部明确失败/完成，不悬挂。 */
  protected cancelPendingSubscriberRequestsForHost(hostId: string): void {
    for (const pending of this.pendingTakeovers.values()) {
      if (pending.originHostId !== hostId || pending.originGone) continue;
      // 旧 owner 可能已经执行了不可逆的卸载；保留握手直至它回包，但禁止授权给重绑的新窗口。
      pending.originGone = true;
      this.replyTakeoverError(pending.originRequestId, hostId, "Subscriber window closed",
        SESSION_RESIDENT_ERROR_CODES.hostUnavailable);
    }
    for (const [requestId, pending] of this.pendingOwnerReads) {
      if (pending.originHostId !== hostId) continue;
      this.pendingOwnerReads.delete(requestId);
      this.replyReadError(
        pending.originRequestId,
        pending.originHostId,
        "Subscriber window closed",
        SESSION_RESIDENT_ERROR_CODES.hostUnavailable,
      );
    }
    for (const [requestId, pending] of this.pendingOwnerResyncs) {
      if (pending.subscriberHostId !== hostId) continue;
      this.pendingOwnerResyncs.delete(requestId);
      this.replyResyncError(
        pending.subscriberRequestId,
        pending.subscriberHostId,
        "Subscriber window closed",
        SESSION_RESIDENT_ERROR_CODES.hostUnavailable,
      );
    }
    const reply = this.captureReceiver(hostId);
    const retire: Array<() => void> = [];
    for (const [requestId, pending] of this.pendingOwnerSubscribes) {
      if (pending.originHostId !== hostId) continue;
      this.pendingOwnerSubscribes.delete(requestId);
      this.ownerRequestByLeaseId.delete(pending.leaseId);
      retire.push(() => reply({
        type: SessionResidentMessageTypes.AcquireResult, requestId: pending.acquireRequestId,
        ok: false, error: "Subscriber window closed", code: SESSION_RESIDENT_ERROR_CODES.hostUnavailable,
      }));
    }
    for (const pending of this.pendingOwnerUnsubscribes.values()) {
      if (pending.subscriberHostId !== hostId || !pending.subscriberRequestId) continue;
      const requestId = pending.subscriberRequestId;
      delete pending.subscriberHostId;
      delete pending.subscriberRequestId;
      retire.push(() => reply({ type: SessionResidentMessageTypes.ReleaseResult, requestId, ok: true }));
    }
    for (const lease of this.leasesById.values()) {
      if (lease.subscriberHostId !== hostId) continue;
      // 同步摘完整批 lease 再执行外部回调。潜在的重挂端口不属于这次关窗。
      retire.push(this.prepareUnsubscribe(lease));
      this.removeLease(lease.leaseId);
    }
    for (const finish of retire) finish();
    for (const ownerHostId of this.hostsById.keys()) {
      if (ownerHostId !== hostId) this.maybeNotifyRetainedHostIdle(ownerHostId);
    }
  }

  protected handleHostGone(hostId: string): void {
    for (const record of this.sessions.values()) {
      if (record.ownerHostId === hostId && record.childOf) this.retiredChildIds.add(record.sessionId);
    }
    // 清理返回的是延迟投递函数；漏调会使只读方一直等待已退出的进程。
    const notify = cleanupSessionResidentHostGone(this.routingContext(hostId));
    this.cancelPendingSubscriberRequestsForHost(hostId);
    notify();
    this.persistRegistry();
    // 订阅者 Host 退出可能摘掉 detached owner Host 的最后一个只读 lease，此时明确回调回收。
    for (const hostId of this.hostsById.keys()) {
      this.maybeNotifyRetainedHostIdle(hostId);
    }
  }
}

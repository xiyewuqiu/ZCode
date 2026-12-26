// SessionResidentHub —— main 进程里唯一的会话常驻注册表。
//
// 所有权：
// - 只有本 hub 记录 sessionId → 拥有它的 window/Host、workspaceIdentity、写 owner/lease、
//   只读订阅者 lease；Host 侧 bridge 只是传输适配器，不保存第二份任务/会话投影。
// - main 单线程 + first-wins：首个 acquire 的 Host 成为写 owner；其他存活 Host 只能拿到只读 lease。
// - 只读帧沿用既有 v4 物理帧（ConversationTopicWireCandidate），原样路由，不转换、不缓存、不重放。
// - owner Host 退出/上报不可用时，只读订阅者收到 readonly-unavailable；不自动夺取写所有权。
import {
  SESSION_RESIDENT_ERROR_CODES,
  SessionResidentMessageTypes,
  isSessionResidentMessageType,
  sessionResidentMessageSchema,
  sessionResidentWorkspaceKey,
  type SessionResidentAcquireMessage,
  type SessionResidentFrameMessage,
  type SessionResidentOwnerReadMessage,
  type SessionResidentOwnerReadResultMessage,
  type SessionResidentOwnerReleaseMessage,
  type SessionResidentOwnerResyncMessage,
  type SessionResidentOwnerResyncResultMessage,
  type SessionResidentOwnerSubscribeMessage,
  type SessionResidentOwnerSubscribeResultMessage,
  type SessionResidentOwnerUnavailableMessage,
  type SessionResidentOwnerUnsubscribeMessage,
  type SessionResidentOwnerUnsubscribeResultMessage,
  type SessionResidentReadMessage,
  type SessionResidentReleaseMessage,
  type SessionResidentResyncMessage,
} from "@zcode/shared/session-resident";

import { cleanupSessionResidentHostGone } from "./sessionResidentHubCleanup.js";
import type {
  PendingOwnerRead,
  PendingOwnerResync,
  PendingOwnerSubscribe,
  PendingOwnerUnsubscribe,
  ReadonlyLease,
  RegisteredHost,
  SessionResidentHubLogger,
  SessionResidentHubOptions,
  SessionResidentHostProcess,
  SessionResidentRecord,
  SessionResidentSessionDescriptor,
} from "./sessionResidentHubTypes.js";

export type {
  SessionResidentHubLogger,
  SessionResidentHubOptions,
  SessionResidentHostProcess,
  SessionResidentSessionDescriptor,
} from "./sessionResidentHubTypes.js";

const NOOP_LOGGER: SessionResidentHubLogger = {
  info: () => {},
  warn: () => {},
};

export class SessionResidentHub {
  private readonly logger: SessionResidentHubLogger;
  private readonly hostsById = new Map<string, RegisteredHost>();
  private readonly hostIdByWindowId = new Map<number, string>();
  private readonly sessions = new Map<string, SessionResidentRecord>();
  private readonly leasesById = new Map<string, ReadonlyLease>();
  private readonly pendingOwnerSubscribes = new Map<string, PendingOwnerSubscribe>();
  private readonly pendingOwnerUnsubscribes = new Map<string, PendingOwnerUnsubscribe>();
  private readonly pendingOwnerResyncs = new Map<string, PendingOwnerResync>();
  private readonly pendingOwnerReads = new Map<string, PendingOwnerRead>();
  private readonly ownerRequestByLeaseId = new Map<string, string>();
  private sequence = 0;

  constructor(options: SessionResidentHubOptions = {}) {
    this.logger = options.logger ?? NOOP_LOGGER;
  }

  registerHost(params: {
    hostId: string;
    windowId: number;
    child: SessionResidentHostProcess;
  }): void {
    const existingHostId = this.hostIdByWindowId.get(params.windowId);
    if (existingHostId && existingHostId !== params.hostId) {
      this.unregisterHost(params.windowId);
    }
    const onMessage = (message: unknown) => {
      this.handleHostMessage(params.hostId, message);
    };
    const onExit = () => {
      this.unregisterHost(params.windowId);
    };
    params.child.on("message", onMessage);
    params.child.once("exit", onExit);
    this.hostsById.set(params.hostId, {
      hostId: params.hostId,
      windowId: params.windowId,
      child: params.child,
      onMessage,
      onExit,
    });
    this.hostIdByWindowId.set(params.windowId, params.hostId);
    this.logger.info("[session-resident] registered host", {
      hostId: params.hostId,
      windowId: params.windowId,
    });
  }

  unregisterHost(windowId: number): void {
    const hostId = this.hostIdByWindowId.get(windowId);
    if (!hostId) return;
    const host = this.hostsById.get(hostId);
    this.hostIdByWindowId.delete(windowId);
    this.hostsById.delete(hostId);
    if (host) {
      host.child.off?.("message", host.onMessage);
      this.handleHostGone(hostId);
      this.logger.info("[session-resident] unregistered host", { hostId, windowId });
    }
  }

  /** 仅诊断/测试：当前注册表快照，不包含消息投影。 */
  describeSession(sessionId: string): SessionResidentSessionDescriptor | undefined {
    const record = this.sessions.get(sessionId);
    if (!record) return undefined;
    return {
      sessionId: record.sessionId,
      workspacePath: record.workspacePath,
      ...(record.workspaceIdentity ? { workspaceIdentity: record.workspaceIdentity } : {}),
      ownerHostId: record.ownerHostId,
      ownerWindowId: record.ownerWindowId,
      writeLeaseId: record.writeOwner.leaseId,
      acquiredAt: record.writeOwner.acquiredAt,
      readonlyLeaseIds: [...record.readonlyLeaseIds],
    };
  }

  private nextId(prefix: string): string {
    this.sequence += 1;
    return `${prefix}-${this.sequence}`;
  }

  private workspaceTargetOf(params: {
    workspacePath: string;
    workspaceIdentity?: string;
  }): { workspacePath: string; workspaceIdentity?: string } {
    return {
      workspacePath: params.workspacePath,
      ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
    };
  }

  private postToHost(hostId: string, message: unknown): boolean {
    const host = this.hostsById.get(hostId);
    if (!host) return false;
    try {
      host.child.postMessage(message);
      return true;
    } catch (error) {
      this.logger.warn("[session-resident] failed to post message to host", {
        hostId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  private replyAcquireOwner(requestId: string, originHostId: string, ownerHostId: string): void {
    this.postToHost(originHostId, {
      type: SessionResidentMessageTypes.AcquireResult,
      requestId,
      ok: true,
      mode: "owner",
      ownerHostId,
    });
  }
  private replyAcquireError(requestId: string, originHostId: string, error: string, code?: string): void {
    this.postToHost(originHostId, {
      type: SessionResidentMessageTypes.AcquireResult,
      requestId,
      ok: false,
      error,
      ...(code ? { code } : {}),
    });
  }
  private replyError(
    type:
      | typeof SessionResidentMessageTypes.ReleaseResult
      | typeof SessionResidentMessageTypes.ResyncResult
      | typeof SessionResidentMessageTypes.ReadResult,
    requestId: string,
    hostId: string,
    error: string,
    code?: string,
  ): void {
    this.postToHost(hostId, { type, requestId, ok: false, error, ...(code ? { code } : {}) });
  }

  private replyResyncError(requestId: string, hostId: string, error: string, code?: string): void {
    this.replyError(SessionResidentMessageTypes.ResyncResult, requestId, hostId, error, code);
  }

  private replyReadError(requestId: string, hostId: string, error: string, code?: string): void {
    this.replyError(SessionResidentMessageTypes.ReadResult, requestId, hostId, error, code);
  }

  private handleHostMessage(sourceHostId: string, raw: unknown): void {
    if (!isSessionResidentMessageType(raw)) return;
    const parsed = sessionResidentMessageSchema.safeParse(raw);
    if (!parsed.success) {
      this.logger.warn("[session-resident] invalid host message", {
        hostId: sourceHostId,
        issues: parsed.error.issues.map((issue) => ({
          code: issue.code,
          message: issue.message,
          path: issue.path.join("."),
        })),
      });
      return;
    }
    const message = parsed.data;
    switch (message.type) {
      case SessionResidentMessageTypes.Acquire:
        this.handleAcquire(sourceHostId, message);
        return;
      case SessionResidentMessageTypes.Release:
        this.handleRelease(sourceHostId, message);
        return;
      case SessionResidentMessageTypes.Resync:
        this.handleResync(sourceHostId, message);
        return;
      case SessionResidentMessageTypes.Read:
        this.handleRead(sourceHostId, message);
        return;
      case SessionResidentMessageTypes.OwnerSubscribeResult:
        this.handleOwnerSubscribeResult(sourceHostId, message);
        return;
      case SessionResidentMessageTypes.OwnerUnsubscribeResult:
        this.handleOwnerUnsubscribeResult(sourceHostId, message);
        return;
      case SessionResidentMessageTypes.OwnerResyncResult:
        this.handleOwnerResyncResult(sourceHostId, message);
        return;
      case SessionResidentMessageTypes.OwnerReadResult:
        this.handleOwnerReadResult(sourceHostId, message);
        return;
      case SessionResidentMessageTypes.Frame:
        this.handleFrame(sourceHostId, message);
        return;
      case SessionResidentMessageTypes.OwnerUnavailable:
        this.handleOwnerUnavailable(sourceHostId, message);
        return;
      case SessionResidentMessageTypes.OwnerRelease:
        this.handleOwnerRelease(sourceHostId, message);
        return;
      default:
        // main → host 方向的消息被 Host 误发回来时忽略，不做二次转发。
        return;
    }
  }

  private handleAcquire(originHostId: string, message: SessionResidentAcquireMessage): void {
    const origin = this.hostsById.get(originHostId);
    if (!origin) return;
    const workspaceKey = sessionResidentWorkspaceKey(message);
    const existing = this.sessions.get(message.sessionId);
    if (!existing) {
      const acquiredAt = Date.now();
      const record: SessionResidentRecord = {
        sessionId: message.sessionId,
        workspaceKey,
        workspacePath: message.workspacePath,
        ...(message.workspaceIdentity ? { workspaceIdentity: message.workspaceIdentity } : {}),
        ownerHostId: originHostId,
        ownerWindowId: origin.windowId,
        writeOwner: {
          leaseId: this.nextId("write"),
          ownerHostId: originHostId,
          acquiredAt,
        },
        readonlyLeaseIds: new Set(),
      };
      this.sessions.set(message.sessionId, record);
      this.logger.info("[session-resident] owner acquired", {
        sessionId: message.sessionId,
        ownerHostId: originHostId,
        workspaceKey,
      });
      this.replyAcquireOwner(message.requestId, originHostId, originHostId);
      return;
    }
    if (existing.workspaceKey !== workspaceKey) {
      this.replyAcquireError(
        message.requestId,
        originHostId,
        `Session workspace mismatch for ${message.sessionId}`,
        SESSION_RESIDENT_ERROR_CODES.workspaceMismatch,
      );
      return;
    }
    if (existing.ownerHostId === originHostId) {
      this.replyAcquireOwner(message.requestId, originHostId, originHostId);
      return;
    }
    if (!this.hostsById.has(existing.ownerHostId)) {
      this.replyAcquireError(
        message.requestId,
        originHostId,
        "Session owner host is unavailable",
        SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
      );
      return;
    }
    // 同一订阅窗口重复 acquire 同一会话：先摘除旧 lease，避免 owner 侧旧 base 订阅泄漏/双帧。
    for (const staleLeaseId of existing.readonlyLeaseIds) {
      const stale = this.leasesById.get(staleLeaseId);
      if (!stale || stale.subscriberHostId !== originHostId) continue;
      if (stale.sessionId !== message.sessionId) continue;
      const ownerRequestId = this.ownerRequestByLeaseId.get(staleLeaseId);
      const pending = ownerRequestId ? this.pendingOwnerSubscribes.get(ownerRequestId) : undefined;
      if (pending) pending.canceled = true;
      else if (stale.state === "active") {
        this.sendOwnerUnsubscribeFireAndForget(stale.ownerHostId, staleLeaseId);
      }
      this.removeLease(staleLeaseId);
    }
    const leaseId = this.nextId("readonly");
    const lease: ReadonlyLease = {
      leaseId,
      sessionId: message.sessionId,
      workspaceKey,
      workspacePath: message.workspacePath,
      ...(message.workspaceIdentity ? { workspaceIdentity: message.workspaceIdentity } : {}),
      ownerHostId: existing.ownerHostId,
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
      canceled: false,
    });
    this.ownerRequestByLeaseId.set(leaseId, ownerRequestId);
    const sent = this.postToHost(existing.ownerHostId, {
      type: SessionResidentMessageTypes.OwnerSubscribe,
      requestId: ownerRequestId,
      leaseId,
      sessionId: message.sessionId,
      ...this.workspaceTargetOf(message),
      options: message.options,
    } satisfies SessionResidentOwnerSubscribeMessage);
    if (!sent) {
      this.pendingOwnerSubscribes.delete(ownerRequestId);
      this.ownerRequestByLeaseId.delete(leaseId);
      this.removeLease(leaseId);
      this.replyAcquireError(
        message.requestId,
        originHostId,
        "Session owner host is unavailable",
        SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
      );
      return;
    }
    this.logger.info("[session-resident] readonly lease requested", {
      leaseId,
      sessionId: message.sessionId,
      ownerHostId: existing.ownerHostId,
      subscriberHostId: originHostId,
    });
  }

  private handleOwnerSubscribeResult(
    sourceHostId: string,
    message: SessionResidentOwnerSubscribeResultMessage,
  ): void {
    const pending = this.pendingOwnerSubscribes.get(message.requestId);
    if (!pending || pending.ownerHostId !== sourceHostId) return;
    this.pendingOwnerSubscribes.delete(message.requestId);
    this.ownerRequestByLeaseId.delete(pending.leaseId);
    const lease = this.leasesById.get(pending.leaseId);
    const originAvailable = this.hostsById.has(pending.originHostId);
    if (message.ok && lease && !pending.canceled && originAvailable) {
      lease.state = "active";
      lease.ownerSubscriptionId = message.result.ack.subscriptionId;
      this.postToHost(pending.originHostId, {
        type: SessionResidentMessageTypes.AcquireResult,
        requestId: pending.acquireRequestId,
        ok: true,
        mode: "readonly",
        leaseId: lease.leaseId,
        ownerHostId: lease.ownerHostId,
        result: message.result,
      });
      this.logger.info("[session-resident] readonly lease active", {
        leaseId: lease.leaseId,
        sessionId: lease.sessionId,
        ownerSubscriptionId: lease.ownerSubscriptionId,
        subscriberHostId: lease.subscriberHostId,
      });
      return;
    }
    this.removeLease(pending.leaseId);
    if (message.ok) {
      // 订阅在 owner 侧已建立，但订阅释放/退出与 ACK 竞态：必须反向退订，避免 owner CLI 残留。
      this.sendOwnerUnsubscribeFireAndForget(pending.ownerHostId, pending.leaseId);
    }
    if (originAvailable && !pending.canceled) {
      this.replyAcquireError(
        pending.acquireRequestId,
        pending.originHostId,
        message.ok ? "Readonly lease was released before subscribe completed" : message.error,
        message.ok ? SESSION_RESIDENT_ERROR_CODES.ownerUnavailable : message.code,
      );
    }
  }

  private handleRelease(sourceHostId: string, message: SessionResidentReleaseMessage): void {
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
    const pendingOwnerRequestId = this.ownerRequestByLeaseId.get(lease.leaseId);
    if (pendingOwnerRequestId) {
      const pending = this.pendingOwnerSubscribes.get(pendingOwnerRequestId);
      if (pending) pending.canceled = true;
    }
    this.removeLease(lease.leaseId);
    if (!this.hostsById.has(lease.ownerHostId)) {
      this.postToHost(sourceHostId, {
        type: SessionResidentMessageTypes.ReleaseResult,
        requestId: message.requestId,
        ok: true,
      });
      return;
    }
    const ownerRequestId = this.nextId("owner-unsub");
    this.pendingOwnerUnsubscribes.set(ownerRequestId, {
      ownerHostId: lease.ownerHostId,
      leaseId: lease.leaseId,
      subscriberHostId: sourceHostId,
      subscriberRequestId: message.requestId,
    });
    const sent = this.postToHost(lease.ownerHostId, {
      type: SessionResidentMessageTypes.OwnerUnsubscribe,
      requestId: ownerRequestId,
      leaseId: lease.leaseId,
    } satisfies SessionResidentOwnerUnsubscribeMessage);
    if (!sent) {
      this.pendingOwnerUnsubscribes.delete(ownerRequestId);
      this.postToHost(sourceHostId, {
        type: SessionResidentMessageTypes.ReleaseResult,
        requestId: message.requestId,
        ok: true,
      });
    }
  }

  private handleOwnerUnsubscribeResult(
    sourceHostId: string,
    message: SessionResidentOwnerUnsubscribeResultMessage,
  ): void {
    const pending = this.pendingOwnerUnsubscribes.get(message.requestId);
    if (!pending || pending.ownerHostId !== sourceHostId) return;
    this.pendingOwnerUnsubscribes.delete(message.requestId);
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

  private handleResync(sourceHostId: string, message: SessionResidentResyncMessage): void {
    const lease = this.leasesById.get(message.leaseId);
    if (!lease || lease.subscriberHostId !== sourceHostId || lease.state !== "active") {
      this.replyResyncError(
        message.requestId,
        sourceHostId,
        "Readonly lease is unavailable",
        SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
      );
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
    const sent = this.postToHost(lease.ownerHostId, {
      type: SessionResidentMessageTypes.OwnerResync,
      requestId: ownerRequestId,
      leaseId: lease.leaseId,
      base: message.base,
      ...(message.forceSnapshot !== undefined ? { forceSnapshot: message.forceSnapshot } : {}),
    } satisfies SessionResidentOwnerResyncMessage);
    if (!sent) {
      this.pendingOwnerResyncs.delete(ownerRequestId);
      this.replyResyncError(
        message.requestId,
        sourceHostId,
        "Session owner host is unavailable",
        SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
      );
    }
  }

  private handleOwnerResyncResult(
    sourceHostId: string,
    message: SessionResidentOwnerResyncResultMessage,
  ): void {
    const pending = this.pendingOwnerResyncs.get(message.requestId);
    if (!pending || pending.ownerHostId !== sourceHostId) return;
    this.pendingOwnerResyncs.delete(message.requestId);
    if (!this.hostsById.has(pending.subscriberHostId)) return;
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

  private handleRead(sourceHostId: string, message: SessionResidentReadMessage): void {
    if (!this.hostsById.has(sourceHostId)) return;
    const workspaceKey = sessionResidentWorkspaceKey(message);
    let ownerHostId: string;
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
        lease.state !== "active"
      ) {
        this.replyReadError(
          message.requestId,
          sourceHostId,
          "Readonly lease is unavailable",
          SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
        );
        return;
      }
      const record = this.sessions.get(lease.sessionId);
      if (!record) {
        this.replyReadError(
          message.requestId,
          sourceHostId,
          "Session owner is unavailable",
          SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
        );
        return;
      }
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
      if (record.workspaceKey !== workspaceKey) {
        this.replyReadError(
          message.requestId,
          sourceHostId,
          `Session workspace mismatch for ${message.sessionId}`,
          SESSION_RESIDENT_ERROR_CODES.workspaceMismatch,
        );
        return;
      }
      if (record.ownerHostId === sourceHostId) {
        this.postToHost(sourceHostId, {
          type: SessionResidentMessageTypes.ReadResult,
          requestId: message.requestId,
          ok: true,
          route: "local",
        });
        return;
      }
      ownerHostId = record.ownerHostId;
      connectionId = `session-resident:read:${message.requestId}`;
    }
    if (!this.hostsById.has(ownerHostId)) {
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
      originHostId: sourceHostId,
      originRequestId: message.requestId,
      sessionId: message.sessionId,
    });
    const sent = this.postToHost(ownerHostId, {
      type: SessionResidentMessageTypes.OwnerRead,
      requestId: ownerRequestId,
      ...(message.leaseId ? { leaseId: message.leaseId } : {}),
      connectionId,
      sessionId: message.sessionId,
      ...this.workspaceTargetOf(message),
      method: message.method,
      params: message.params,
    } satisfies SessionResidentOwnerReadMessage);
    if (!sent) {
      this.pendingOwnerReads.delete(ownerRequestId);
      this.replyReadError(
        message.requestId,
        sourceHostId,
        "Session owner is unavailable",
        SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
      );
    }
  }

  private handleOwnerReadResult(
    sourceHostId: string,
    message: SessionResidentOwnerReadResultMessage,
  ): void {
    const pending = this.pendingOwnerReads.get(message.requestId);
    if (!pending || pending.ownerHostId !== sourceHostId) return;
    this.pendingOwnerReads.delete(message.requestId);
    if (!this.hostsById.has(pending.originHostId)) return;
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

  private handleFrame(sourceHostId: string, message: SessionResidentFrameMessage): void {
    const lease = this.leasesById.get(message.leaseId);
    if (!lease || lease.state !== "active" || lease.ownerHostId !== sourceHostId) return;
    if (lease.ownerSubscriptionId !== message.frame.subscriptionId) return;
    if (!this.hostsById.has(lease.subscriberHostId)) return;
    this.postToHost(lease.subscriberHostId, {
      type: SessionResidentMessageTypes.ReadonlyFrame,
      leaseId: lease.leaseId,
      frame: message.frame,
    });
  }

  private handleOwnerUnavailable(
    sourceHostId: string,
    message: SessionResidentOwnerUnavailableMessage,
  ): void {
    const record = this.sessions.get(message.sessionId);
    if (!record || record.ownerHostId !== sourceHostId) return;
    if (record.workspaceKey !== sessionResidentWorkspaceKey(message)) return;
    const target = this.workspaceTargetOf(message);
    for (const leaseId of record.readonlyLeaseIds) {
      const lease = this.leasesById.get(leaseId);
      if (!lease) continue;
      const pendingOwnerRequestId = this.ownerRequestByLeaseId.get(leaseId);
      const pending = pendingOwnerRequestId
        ? this.pendingOwnerSubscribes.get(pendingOwnerRequestId)
        : undefined;
      if (lease.state === "pending-owner-subscribe") {
        if (pendingOwnerRequestId) this.pendingOwnerSubscribes.delete(pendingOwnerRequestId);
        this.ownerRequestByLeaseId.delete(leaseId);
        this.removeLease(leaseId);
        if (pending && !pending.canceled) {
          this.replyAcquireError(
            pending.acquireRequestId,
            pending.originHostId,
            "Session owner became unavailable",
            SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
          );
        }
        continue;
      }
      this.removeLease(leaseId);
      this.postToHost(lease.subscriberHostId, {
        type: SessionResidentMessageTypes.ReadonlyUnavailable,
        leaseId,
        sessionId: message.sessionId,
        ...target,
        reason: message.reason,
      });
    }
    for (const [requestId, pending] of this.pendingOwnerReads) {
      if (pending.ownerHostId !== sourceHostId || pending.sessionId !== message.sessionId) continue;
      this.pendingOwnerReads.delete(requestId);
      this.replyReadError(
        pending.originRequestId,
        pending.originHostId,
        "Session owner became unavailable",
        SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
      );
    }
    this.sessions.delete(message.sessionId);
    this.logger.info("[session-resident] owner unavailable", {
      sessionId: message.sessionId,
      ownerHostId: sourceHostId,
      reason: message.reason,
    });
  }

  private handleOwnerRelease(
    sourceHostId: string,
    message: SessionResidentOwnerReleaseMessage,
  ): void {
    const record = this.sessions.get(message.sessionId);
    if (!record || record.ownerHostId !== sourceHostId) return;
    if (record.workspaceKey !== sessionResidentWorkspaceKey(message)) return;
    if (record.readonlyLeaseIds.size > 0) return;
    this.sessions.delete(message.sessionId);
  }

  private removeLease(leaseId: string): void {
    const lease = this.leasesById.get(leaseId);
    if (!lease) return;
    this.leasesById.delete(leaseId);
    const record = this.sessions.get(lease.sessionId);
    record?.readonlyLeaseIds.delete(leaseId);
  }

  private sendOwnerUnsubscribeFireAndForget(ownerHostId: string, leaseId: string): void {
    if (!this.hostsById.has(ownerHostId)) return;
    const ownerRequestId = this.nextId("owner-unsub");
    this.pendingOwnerUnsubscribes.set(ownerRequestId, { ownerHostId, leaseId });
    const sent = this.postToHost(ownerHostId, {
      type: SessionResidentMessageTypes.OwnerUnsubscribe,
      requestId: ownerRequestId,
      leaseId,
    } satisfies SessionResidentOwnerUnsubscribeMessage);
    if (!sent) this.pendingOwnerUnsubscribes.delete(ownerRequestId);
  }

  private handleHostGone(hostId: string): void {
    cleanupSessionResidentHostGone({
      hostId,
      sessions: this.sessions,
      leasesById: this.leasesById,
      pendingOwnerSubscribes: this.pendingOwnerSubscribes,
      pendingOwnerUnsubscribes: this.pendingOwnerUnsubscribes,
      pendingOwnerResyncs: this.pendingOwnerResyncs,
      pendingOwnerReads: this.pendingOwnerReads,
      ownerRequestByLeaseId: this.ownerRequestByLeaseId,
      postToHost: (targetHostId, message) => this.postToHost(targetHostId, message),
      replyAcquireError: (requestId, originHostId, error, code) =>
        this.replyAcquireError(requestId, originHostId, error, code),
    });
  }
}

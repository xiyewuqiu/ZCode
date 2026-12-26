/* eslint-disable max-lines -- 唯一注册表集中 owner/lease 生命周期、保留 Host 与 pending 请求收口；拆分需保证 hostId 唯一所有权不漂移。 */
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
  type SessionResidentOwnerTakeoverRequestMessage,
  type SessionResidentOwnerTakeoverResultMessage,
  type SessionResidentOwnerUnavailableMessage,
  type SessionResidentOwnerUnsubscribeMessage,
  type SessionResidentOwnerUnsubscribeResultMessage,
  type SessionResidentReadMessage,
  type SessionResidentReleaseMessage,
  type SessionResidentResyncMessage,
  type SessionResidentTakeoverMessage,
  type SessionResidentTakeoverResultMessage,
} from "@zcode/shared/session-resident";

import { cleanupSessionResidentHostGone } from "./sessionResidentHubCleanup.js";
import {
  createSessionResidentRegistryStore,
  type SessionResidentRegistryEntry,
  type SessionResidentRegistryStore,
} from "./sessionResidentRegistryStore.js";
import type {
  PendingOwnerRead,
  PendingOwnerResync,
  PendingOwnerSubscribe,
  PendingOwnerUnsubscribe,
  PendingTakeover,
  ReadonlyLease,
  RegisteredHost,
  RetainedHostWindowDetachResult,
  SessionResidentHubLogger,
  SessionResidentHubOptions,
  SessionResidentHostProcess,
  SessionResidentRecord,
  SessionResidentSessionDescriptor,
} from "./sessionResidentHubTypes.js";

export type {
  RetainedHostWindowDetachResult,
  SessionResidentHubLogger,
  SessionResidentHubOptions,
  SessionResidentHostProcess,
  SessionResidentSessionDescriptor,
} from "./sessionResidentHubTypes.js";

const NOOP_LOGGER: SessionResidentHubLogger = {
  info: () => {},
  warn: () => {},
};

/** 从 `write-12` 这类本地序号 id 反推已用序号，避免重启恢复后新 id 与持久化记录冲突。 */
function sequenceOfLocalId(id: string | undefined): number {
  if (!id) return 0;
  const index = id.lastIndexOf("-");
  if (index < 0) return 0;
  const parsed = Number(id.slice(index + 1));
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

export class SessionResidentHub {
  private readonly logger: SessionResidentHubLogger;
  private readonly onRetainedHostIdle?: (hostId: string) => void;
  private readonly registryStore?: SessionResidentRegistryStore;
  private readonly hostsById = new Map<string, RegisteredHost>();
  private readonly hostIdByWindowId = new Map<number, string>();
  private readonly sessions = new Map<string, SessionResidentRecord>();
  private readonly leasesById = new Map<string, ReadonlyLease>();
  private readonly pendingOwnerSubscribes = new Map<string, PendingOwnerSubscribe>();
  private readonly pendingOwnerUnsubscribes = new Map<string, PendingOwnerUnsubscribe>();
  private readonly pendingOwnerResyncs = new Map<string, PendingOwnerResync>();
  private readonly pendingOwnerReads = new Map<string, PendingOwnerRead>();
  private readonly pendingTakeovers = new Map<string, PendingTakeover>();
  private readonly ownerRequestByLeaseId = new Map<string, string>();
  private sequence = 0;
  /** 应用正常退出前冻结：Host 退出清理不得再删除盘上的可恢复条目。 */
  private registryFrozenForShutdown = false;
  private lastPersistedRegistryJson: string | undefined;

  constructor(options: SessionResidentHubOptions = {}) {
    this.logger = options.logger ?? NOOP_LOGGER;
    this.onRetainedHostIdle = options.onRetainedHostIdle;
    this.registryStore =
      options.registryStore ??
      (options.registryFilePath || options.registryRootDir
        ? createSessionResidentRegistryStore({
            ...(options.registryFilePath ? { filePath: options.registryFilePath } : {}),
            ...(options.registryRootDir ? { rootDir: options.registryRootDir } : {}),
            logger: this.logger,
          })
        : undefined);
    this.restorePersistedRegistry();
  }

  /**
   * 启动时加载磁盘注册表：上次进程的 owner 记录转为 recoverable（无 live owner Host）。
   * 这里不伪造任何投影/帧/lease；真正的会话内容仍由 Host/CLI/session-store 在显式 acquire 时重新打开。
   */
  private restorePersistedRegistry(): void {
    const entries = this.registryStore?.load() ?? [];
    for (const entry of entries) {
      this.sessions.set(entry.sessionId, {
        sessionId: entry.sessionId,
        workspaceKey: sessionResidentWorkspaceKey(entry),
        workspacePath: entry.workspacePath,
        ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}),
        ownerHostId: entry.ownerHostId,
        ownerWindowId: entry.ownerWindowId,
        ownerWindowDetached: false,
        recoverable: true,
        writeOwner: {
          leaseId: entry.writeLeaseId,
          ownerHostId: entry.ownerHostId,
          acquiredAt: entry.acquiredAt,
        },
        readonlyLeaseIds: new Set(),
      });
      this.sequence = Math.max(this.sequence, sequenceOfLocalId(entry.writeLeaseId));
    }
    if (entries.length > 0) {
      this.logger.info("[session-resident] restored persisted sessions as recoverable", {
        count: entries.length,
      });
    }
  }

  /**
   * 应用正常退出前调用：先把当前 owner 归属快照落盘并冻结，
   * 后续 Host 退出触发的 cleanup 只清内存、不再把盘上可恢复条目删掉。
   */
  freezeRegistryForShutdown(): void {
    if (this.registryFrozenForShutdown) return;
    this.registryFrozenForShutdown = true;
    this.persistRegistry({ force: true });
  }

  /** 清除全部数据（clear-all-data）时清空盘上注册表，避免已清除的会话重启后复活。 */
  clearPersistedRegistryForDataClear(): void {
    this.registryFrozenForShutdown = true;
    this.registryStore?.clear();
    this.lastPersistedRegistryJson = "[]";
  }

  private persistRegistry(options: { force?: boolean } = {}): void {
    const store = this.registryStore;
    if (!store) return;
    if (this.registryFrozenForShutdown && !options.force) return;
    const entries: SessionResidentRegistryEntry[] = [...this.sessions.values()]
      .map((record) => ({
        sessionId: record.sessionId,
        workspacePath: record.workspacePath,
        ...(record.workspaceIdentity ? { workspaceIdentity: record.workspaceIdentity } : {}),
        ownerHostId: record.ownerHostId,
        ownerWindowId: record.ownerWindowId,
        writeLeaseId: record.writeOwner.leaseId,
        acquiredAt: record.writeOwner.acquiredAt,
      }))
      .sort((left, right) => left.sessionId.localeCompare(right.sessionId));
    const serialized = JSON.stringify(entries);
    if (!options.force && serialized === this.lastPersistedRegistryJson) return;
    this.lastPersistedRegistryJson = serialized;
    store.save(entries);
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
    // 修复：exit 必须按 hostId 注销。Host 可能已被重新绑定到新窗口（windowId 已变化），
    // 捕获旧 windowId 会在退出时找不到映射，导致 owner 记录与只读 lease 泄漏。
    const onExit = () => {
      this.unregisterHostById(params.hostId);
    };
    params.child.on("message", onMessage);
    params.child.once("exit", onExit);
    this.hostsById.set(params.hostId, {
      hostId: params.hostId,
      windowId: params.windowId,
      child: params.child,
      onMessage,
      onExit,
      detached: false,
      retentionIdleNotified: false,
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
    this.unregisterHostById(hostId);
  }

  /** 按 hostId 注销（含已 detached 的保留 Host）；窗口映射已移除时仍可收口。 */
  unregisterHostById(hostId: string): void {
    const host = this.hostsById.get(hostId);
    if (!host) return;
    if (host.windowId !== 0 && this.hostIdByWindowId.get(host.windowId) === hostId) {
      this.hostIdByWindowId.delete(host.windowId);
    }
    this.hostsById.delete(hostId);
    host.child.off?.("message", host.onMessage);
    host.child.off?.("exit", host.onExit);
    this.handleHostGone(hostId);
    this.logger.info("[session-resident] unregistered host", {
      hostId,
      windowId: host.windowId,
      detached: host.detached,
    });
  }

  getHostIdByWindowId(windowId: number): string | undefined {
    return this.hostIdByWindowId.get(windowId);
  }

  getHostProcess(hostId: string): SessionResidentHostProcess | undefined {
    return this.hostsById.get(hostId)?.child;
  }

  isHostDetached(hostId: string): boolean {
    return this.hostsById.get(hostId)?.detached ?? false;
  }

  /**
   * 新窗口显式重新 attach 到仍存活的 owner Host（不复制会话状态）：
   * 只更新 Host→window 绑定、owner 记录的 ownerWindowId 与只读 lease 的 owner 路由元数据；
   * pending 请求以 hostId 为键继续有效，不因 windowId 变化重挂/丢失。
   */
  rebindHostWindow(hostId: string, windowId: number): boolean {
    const host = this.hostsById.get(hostId);
    if (!host) return false;
    const mappedHostId = this.hostIdByWindowId.get(windowId);
    if (mappedHostId && mappedHostId !== hostId) return false;
    if (host.windowId !== 0 && host.windowId !== windowId) {
      if (this.hostIdByWindowId.get(host.windowId) === hostId) {
        this.hostIdByWindowId.delete(host.windowId);
      }
    }
    host.windowId = windowId;
    host.detached = false;
    host.retentionIdleNotified = false;
    this.hostIdByWindowId.set(windowId, hostId);
    for (const record of this.sessions.values()) {
      if (record.ownerHostId !== hostId) continue;
      record.ownerWindowId = windowId;
      record.ownerWindowDetached = false;
    }
    for (const lease of this.leasesById.values()) {
      if (lease.ownerHostId === hostId) {
        lease.ownerWindowId = windowId;
        lease.ownerWindowDetached = false;
      }
      if (lease.subscriberHostId === hostId) {
        lease.subscriberWindowId = windowId;
      }
    }
    this.persistRegistry();
    this.logger.info("[session-resident] rebound host to window", { hostId, windowId });
    return true;
  }

  /**
   * owner 窗口关闭时的显式生命周期边界：
   * - 仅当该 Host 仍拥有至少一个带只读 lease 的会话时返回保留结果并摘除窗口映射；
   * - 无只读订阅者时不保留，调用方按既有路径 dispose Host，退出后由 cleanup 通知 unavailable；
   * - 保留期间不写任何会话投影/第二份状态，只读帧和查询继续路由到同一 ownerHostId。
   */
  detachHostWindowIfRetained(windowId: number): RetainedHostWindowDetachResult | null {
    const hostId = this.hostIdByWindowId.get(windowId);
    if (!hostId) return null;
    const host = this.hostsById.get(hostId);
    if (!host) return null;
    const retainedSessions = [...this.sessions.values()].filter(
      (record) => record.ownerHostId === hostId && record.readonlyLeaseIds.size > 0,
    );
    if (retainedSessions.length === 0) return null;
    this.hostIdByWindowId.delete(windowId);
    host.windowId = 0;
    host.detached = true;
    host.retentionIdleNotified = false;
    for (const record of retainedSessions) {
      record.ownerWindowDetached = true;
      for (const leaseId of record.readonlyLeaseIds) {
        const lease = this.leasesById.get(leaseId);
        if (lease) lease.ownerWindowDetached = true;
      }
    }
    // 该 Host 作为只读订阅者持有的 lease 属于已关闭窗口的 renderer；保留 Host 只保 owner 会话，
    // 因此显式退订这些 lease 并通知仍存活的 owner Host，避免无消费者的后台订阅泄漏。
    const detachHostId = hostId;
    for (const lease of this.leasesById.values()) {
      if (lease.subscriberHostId !== detachHostId) continue;
      this.cancelPendingSubscriberRequestsForHost(detachHostId);
      this.removeLease(lease.leaseId);
      this.sendOwnerUnsubscribeFireAndForget(lease.ownerHostId, lease.leaseId);
    }
    this.logger.info("[session-resident] owner host retained after window close", {
      hostId,
      windowId,
      sessionIds: retainedSessions.map((record) => record.sessionId),
    });
    return {
      hostId,
      sessionIds: retainedSessions.map((record) => record.sessionId),
    };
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
      ownerWindowDetached: record.ownerWindowDetached,
      recoverable: record.recoverable,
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
  private replyTakeoverError(
    requestId: string,
    originHostId: string,
    error: string,
    code?: string,
  ): void {
    this.postToHost(originHostId, {
      type: SessionResidentMessageTypes.TakeoverResult,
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
      case SessionResidentMessageTypes.Takeover:
        this.handleTakeover(sourceHostId, message);
        return;
      case SessionResidentMessageTypes.OwnerTakeoverResult:
        this.handleOwnerTakeoverResult(sourceHostId, message);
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
        ownerWindowDetached: false,
        recoverable: false,
        writeOwner: {
          leaseId: this.nextId("write"),
          ownerHostId: originHostId,
          acquiredAt,
        },
        readonlyLeaseIds: new Set(),
      };
      this.sessions.set(message.sessionId, record);
      this.persistRegistry();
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
    // 接管握手期间拒绝新的 acquire，避免旧 owner 尚未撤销时建立新的只读订阅或并发升级。
    if (this.findPendingTakeoverForSession(message.sessionId)) {
      this.replyAcquireError(
        message.requestId,
        originHostId,
        "Session takeover is in progress",
        SESSION_RESIDENT_ERROR_CODES.takeoverInProgress,
      );
      return;
    }
    if (existing.recoverable) {
      // 应用重启后的可恢复条目没有 live owner Host：显式 acquire 按 first-wins 接管为新 owner。
      // 不重放旧订阅/旧帧，Host 侧照常走本地 subscribeConversationV4 经 CLI/session-store 打开会话。
      const previousOwnerHostId = existing.ownerHostId;
      existing.recoverable = false;
      existing.ownerHostId = originHostId;
      existing.ownerWindowId = origin.windowId;
      existing.ownerWindowDetached = false;
      existing.writeOwner = {
        leaseId: this.nextId("write"),
        ownerHostId: originHostId,
        acquiredAt: Date.now(),
      };
      this.persistRegistry();
      this.logger.info("[session-resident] recovered session owner acquired", {
        sessionId: message.sessionId,
        previousOwnerHostId,
        ownerHostId: originHostId,
        workspaceKey,
      });
      this.replyAcquireOwner(message.requestId, originHostId, originHostId);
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
        this.settlePendingRequestsForLease(staleLeaseId, "Readonly lease was released");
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
    // 显式 release 后该 lease 的 pending resync/release 明确收口，不等待 owner 回包。
    this.settlePendingRequestsForLease(lease.leaseId, "Readonly lease was released");
    this.removeLease(lease.leaseId);
    this.maybeNotifyRetainedHostIdle(lease.ownerHostId);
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
      sessionId: lease.sessionId,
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
      // 可恢复条目没有 live owner Host：不把查询路由到已退出的旧 host，也不伪造结果；
      // 回落 local 让 Host 走自己的 CLI/session-store 重新读取/打开，显式 subscribe 时才接管 owner。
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
    this.failPendingTakeoversForSession(message.sessionId, "Session owner became unavailable", {
      ownerHostId: sourceHostId,
    });
    const target = this.workspaceTargetOf(message);
    for (const leaseId of record.readonlyLeaseIds) {
      const lease = this.leasesById.get(leaseId);
      if (!lease) continue;
      const pendingOwnerRequestId = this.ownerRequestByLeaseId.get(leaseId);
      const pending = pendingOwnerRequestId
        ? this.pendingOwnerSubscribes.get(pendingOwnerRequestId)
        : undefined;
      // lease 因 owner 不可用被摘除时，以该 lease 为目标的 pending resync/release 明确收口。
      this.settlePendingRequestsForLease(leaseId, "Session owner became unavailable");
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
    // 该会话已经发起的 release 在 owner 不可用时明确成功收口（lease 已摘除，无需等待退订回执）。
    for (const [requestId, pending] of this.pendingOwnerUnsubscribes) {
      if (
        pending.ownerHostId !== sourceHostId ||
        pending.sessionId !== message.sessionId ||
        !pending.subscriberHostId ||
        !pending.subscriberRequestId
      ) {
        continue;
      }
      this.pendingOwnerUnsubscribes.delete(requestId);
      this.postToHost(pending.subscriberHostId, {
        type: SessionResidentMessageTypes.ReleaseResult,
        requestId: pending.subscriberRequestId,
        ok: true,
      });
    }
    this.sessions.delete(message.sessionId);
    this.persistRegistry();
    this.maybeNotifyRetainedHostIdle(sourceHostId);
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
    this.failPendingTakeoversForSession(message.sessionId, "Session ownership was released");
    this.sessions.delete(message.sessionId);
    this.persistRegistry();
    this.maybeNotifyRetainedHostIdle(sourceHostId);
  }

  private findPendingTakeoverForSession(sessionId: string): PendingTakeover | undefined {
    for (const pending of this.pendingTakeovers.values()) {
      if (pending.sessionId === sessionId) return pending;
    }
    return undefined;
  }

  private failPendingTakeoversForSession(
    sessionId: string,
    error: string,
    options: { ownerHostId?: string } = {},
  ): void {
    for (const [requestId, pending] of [...this.pendingTakeovers]) {
      if (pending.sessionId !== sessionId) continue;
      if (options.ownerHostId && pending.ownerHostId !== options.ownerHostId) continue;
      this.pendingTakeovers.delete(requestId);
      if (!pending.originGone) {
        this.replyTakeoverError(
          pending.originRequestId,
          pending.originHostId,
          error,
          SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
        );
      }
    }
  }

  /**
   * 接管前后统一清理该会话的只读 lease 与 pending 请求：
   * - requester 自己的旧只读 lease 静默摘除（它成为新 owner）；
   * - 其他只读订阅者收到明确 readonly-unavailable(reason=owner-takeover)，需显式重新 acquire；
   * - pending 的 owner-subscribe/read/resync/release 全部明确失败或成功，不悬挂。
   */
  private cleanupTakeoverSessionLeases(
    record: SessionResidentRecord,
    options: { requesterHostId?: string } = {},
  ): void {
    const sessionId = record.sessionId;
    const target = this.workspaceTargetOf(record);
    for (const leaseId of [...record.readonlyLeaseIds]) {
      const lease = this.leasesById.get(leaseId);
      this.settlePendingRequestsForLease(leaseId, "Session ownership was taken over");
      this.removeLease(leaseId);
      if (!lease) continue;
      if (options.requesterHostId && lease.subscriberHostId === options.requesterHostId) continue;
      if (!this.hostsById.has(lease.subscriberHostId)) continue;
      this.postToHost(lease.subscriberHostId, {
        type: SessionResidentMessageTypes.ReadonlyUnavailable,
        leaseId,
        sessionId,
        ...target,
        reason: "owner-takeover",
      });
    }
    for (const [requestId, pending] of [...this.pendingOwnerSubscribes]) {
      if (pending.sessionId !== sessionId) continue;
      this.pendingOwnerSubscribes.delete(requestId);
      this.ownerRequestByLeaseId.delete(pending.leaseId);
      this.removeLease(pending.leaseId);
      if (!pending.canceled) {
        this.replyAcquireError(
          pending.acquireRequestId,
          pending.originHostId,
          "Session ownership was taken over",
          SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
        );
      }
    }
    for (const [requestId, pending] of [...this.pendingOwnerReads]) {
      if (pending.sessionId !== sessionId) continue;
      this.pendingOwnerReads.delete(requestId);
      this.replyReadError(
        pending.originRequestId,
        pending.originHostId,
        "Session ownership was taken over",
        SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
      );
    }
    for (const [requestId, pending] of [...this.pendingOwnerUnsubscribes]) {
      if (pending.sessionId !== sessionId) continue;
      this.pendingOwnerUnsubscribes.delete(requestId);
      if (pending.subscriberHostId && pending.subscriberRequestId) {
        this.postToHost(pending.subscriberHostId, {
          type: SessionResidentMessageTypes.ReleaseResult,
          requestId: pending.subscriberRequestId,
          ok: true,
        });
      }
    }
  }

  /** 原子转移 writeOwner（main 单线程，中间无 await）；返回旧归属用于回包与日志。 */
  private applySessionTakeover(
    record: SessionResidentRecord,
    originHostId: string,
    originWindowId: number,
  ): { previousOwnerHostId: string; previousOwnerWindowId: number } {
    const previousOwnerHostId = record.ownerHostId;
    const previousOwnerWindowId = record.ownerWindowId;
    this.cleanupTakeoverSessionLeases(record, { requesterHostId: originHostId });
    record.recoverable = false;
    record.ownerHostId = originHostId;
    record.ownerWindowId = originWindowId;
    record.ownerWindowDetached = false;
    record.writeOwner = {
      leaseId: this.nextId("write"),
      ownerHostId: originHostId,
      acquiredAt: Date.now(),
    };
    this.persistRegistry();
    return { previousOwnerHostId, previousOwnerWindowId };
  }

  private handleTakeover(originHostId: string, message: SessionResidentTakeoverMessage): void {
    const origin = this.hostsById.get(originHostId);
    if (!origin) return;
    const record = this.sessions.get(message.sessionId);
    if (!record) {
      this.replyTakeoverError(
        message.requestId,
        originHostId,
        `Session ${message.sessionId} has no resident owner to take over`,
        SESSION_RESIDENT_ERROR_CODES.sessionNotFound,
      );
      return;
    }
    const workspaceKey = sessionResidentWorkspaceKey(message);
    if (record.workspaceKey !== workspaceKey) {
      this.replyTakeoverError(
        message.requestId,
        originHostId,
        `Session workspace mismatch for ${message.sessionId}`,
        SESSION_RESIDENT_ERROR_CODES.workspaceMismatch,
      );
      return;
    }
    if (this.findPendingTakeoverForSession(message.sessionId)) {
      this.replyTakeoverError(
        message.requestId,
        originHostId,
        "Session takeover is already in progress",
        SESSION_RESIDENT_ERROR_CODES.takeoverInProgress,
      );
      return;
    }
    if (!record.recoverable && record.ownerHostId === originHostId) {
      this.replyTakeoverError(
        message.requestId,
        originHostId,
        "Session is already owned by this host",
        SESSION_RESIDENT_ERROR_CODES.alreadyOwner,
      );
      return;
    }
    const ownerHost = this.hostsById.get(record.ownerHostId);
    if (record.recoverable || !ownerHost) {
      // 无 live owner（重启可恢复条目或 owner Host 已不可用）：显式接管无需握手。
      const { previousOwnerHostId } = this.applySessionTakeover(
        record,
        originHostId,
        origin.windowId,
      );
      this.replyTakeoverOwner(
        message.requestId,
        originHostId,
        originHostId,
        previousOwnerHostId,
      );
      this.logger.info("[session-resident] session ownership taken over without live owner", {
        sessionId: message.sessionId,
        previousOwnerHostId,
        ownerHostId: originHostId,
      });
      return;
    }
    if (!ownerHost.detached && !record.ownerWindowDetached) {
      // 默认不自动升级，也不在 owner 正常活跃时抢走写权限。
      this.replyTakeoverError(
        message.requestId,
        originHostId,
        "Session owner host is still active",
        SESSION_RESIDENT_ERROR_CODES.takeoverRejected,
      );
      return;
    }
    const ownerRequestId = this.nextId("owner-takeover");
    this.pendingTakeovers.set(ownerRequestId, {
      ownerHostId: record.ownerHostId,
      originHostId,
      originRequestId: message.requestId,
      sessionId: message.sessionId,
      workspaceKey,
      originGone: false,
    });
    const sent = this.postToHost(record.ownerHostId, {
      type: SessionResidentMessageTypes.OwnerTakeoverRequest,
      requestId: ownerRequestId,
      sessionId: message.sessionId,
      ...this.workspaceTargetOf(message),
      reason: "owner-window-detached",
    } satisfies SessionResidentOwnerTakeoverRequestMessage);
    if (!sent) {
      this.pendingTakeovers.delete(ownerRequestId);
      this.replyTakeoverError(
        message.requestId,
        originHostId,
        "Session owner host is unavailable",
        SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
      );
      return;
    }
    this.logger.info("[session-resident] takeover requested from detached owner host", {
      sessionId: message.sessionId,
      ownerHostId: record.ownerHostId,
      originHostId,
      ownerRequestId,
    });
  }

  private replyTakeoverOwner(
    requestId: string,
    originHostId: string,
    ownerHostId: string,
    previousOwnerHostId?: string,
  ): void {
    this.postToHost(originHostId, {
      type: SessionResidentMessageTypes.TakeoverResult,
      requestId,
      ok: true,
      mode: "owner",
      ownerHostId,
      ...(previousOwnerHostId ? { previousOwnerHostId } : {}),
    } satisfies SessionResidentTakeoverResultMessage);
  }

  private handleOwnerTakeoverResult(
    sourceHostId: string,
    message: SessionResidentOwnerTakeoverResultMessage,
  ): void {
    const pending = this.pendingTakeovers.get(message.requestId);
    if (!pending || pending.ownerHostId !== sourceHostId) return;
    this.pendingTakeovers.delete(message.requestId);
    const origin = pending.originGone ? undefined : this.hostsById.get(pending.originHostId);
    if (!message.ok) {
      if (origin) {
        this.replyTakeoverError(
          pending.originRequestId,
          pending.originHostId,
          message.error,
          message.code,
        );
      }
      this.logger.info("[session-resident] takeover rejected by owner host", {
        sessionId: pending.sessionId,
        ownerHostId: pending.ownerHostId,
        error: message.error,
      });
      return;
    }
    const record = this.sessions.get(pending.sessionId);
    if (
      !record ||
      record.ownerHostId !== pending.ownerHostId ||
      record.workspaceKey !== pending.workspaceKey
    ) {
      // 握手期间归属已变：owner 已撤销本地写能力（ok），失败关闭不制造重复 owner。
      if (origin) {
        this.replyTakeoverError(
          pending.originRequestId,
          pending.originHostId,
          "Session ownership changed during takeover",
          SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
        );
      }
      this.maybeNotifyRetainedHostIdle(sourceHostId);
      return;
    }
    if (!origin) {
      // requester 在握手期间退出：旧 owner 已撤销写能力，删除记录并通知只读订阅者，不留半撤销状态。
      const target = this.workspaceTargetOf(record);
      this.cleanupTakeoverSessionLeases(record);
      // cleanupTakeoverSessionLeases 已移除全部 lease，这里补齐无 lease 的 pending 收口。
      this.sessions.delete(pending.sessionId);
      this.persistRegistry();
      this.maybeNotifyRetainedHostIdle(sourceHostId);
      this.logger.warn("[session-resident] takeover origin exited during handshake; session released", {
        sessionId: pending.sessionId,
        ownerHostId: pending.ownerHostId,
        workspacePath: target.workspacePath,
      });
      return;
    }
    const { previousOwnerHostId } = this.applySessionTakeover(
      record,
      pending.originHostId,
      origin.windowId,
    );
    this.replyTakeoverOwner(
      pending.originRequestId,
      pending.originHostId,
      pending.originHostId,
      previousOwnerHostId,
    );
    this.maybeNotifyRetainedHostIdle(sourceHostId);
    this.logger.info("[session-resident] session ownership taken over", {
      sessionId: pending.sessionId,
      previousOwnerHostId,
      ownerHostId: pending.originHostId,
    });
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
    for (const [requestId, pending] of this.pendingOwnerUnsubscribes) {
      if (pending.leaseId !== leaseId || !pending.subscriberHostId || !pending.subscriberRequestId) {
        continue;
      }
      this.pendingOwnerUnsubscribes.delete(requestId);
      this.postToHost(pending.subscriberHostId, {
        type: SessionResidentMessageTypes.ReleaseResult,
        requestId: pending.subscriberRequestId,
        ok: true,
      });
    }
  }

  /**
   * 窗口关闭后保留的 Host 只在其 owner 会话还有只读 lease 时有意义；
   * 最后一个 lease 消失时回调 main 回收 Host，不靠 timeout 猜测。
   */
  private maybeNotifyRetainedHostIdle(hostId: string): void {
    const host = this.hostsById.get(hostId);
    if (!host || !host.detached || host.retentionIdleNotified) return;
    const hasRetainedSession = [...this.sessions.values()].some(
      (record) => record.ownerHostId === hostId && record.readonlyLeaseIds.size > 0,
    );
    if (hasRetainedSession) return;
    host.retentionIdleNotified = true;
    this.logger.info("[session-resident] retained owner host is idle", { hostId });
    this.onRetainedHostIdle?.(hostId);
  }

  /** 已关闭窗口留给 retained Host 的订阅者侧 pending 请求全部明确失败/完成，不悬挂。 */
  private cancelPendingSubscriberRequestsForHost(hostId: string): void {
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
    for (const [requestId, pending] of this.pendingOwnerSubscribes) {
      if (pending.originHostId !== hostId) continue;
      this.pendingOwnerSubscribes.delete(requestId);
      this.ownerRequestByLeaseId.delete(pending.leaseId);
      this.removeLease(pending.leaseId);
      if (!pending.canceled) {
        this.replyAcquireError(
          pending.acquireRequestId,
          pending.originHostId,
          "Subscriber window closed",
          SESSION_RESIDENT_ERROR_CODES.hostUnavailable,
        );
      }
    }
    for (const [requestId, pending] of this.pendingOwnerUnsubscribes) {
      if (pending.subscriberHostId !== hostId || !pending.subscriberRequestId) continue;
      this.pendingOwnerUnsubscribes.delete(requestId);
      this.postToHost(hostId, {
        type: SessionResidentMessageTypes.ReleaseResult,
        requestId: pending.subscriberRequestId,
        ok: true,
      });
    }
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
      pendingTakeovers: this.pendingTakeovers,
      ownerRequestByLeaseId: this.ownerRequestByLeaseId,
      postToHost: (targetHostId, message) => this.postToHost(targetHostId, message),
      replyAcquireError: (requestId, originHostId, error, code) =>
        this.replyAcquireError(requestId, originHostId, error, code),
      replyTakeoverError: (requestId, originHostId, error, code) =>
        this.replyTakeoverError(requestId, originHostId, error, code),
    });
    this.persistRegistry();
    // 订阅者 Host 退出可能摘掉 detached owner Host 的最后一个只读 lease，此时明确回调回收。
    for (const hostId of this.hostsById.keys()) {
      this.maybeNotifyRetainedHostIdle(hostId);
    }
  }
}

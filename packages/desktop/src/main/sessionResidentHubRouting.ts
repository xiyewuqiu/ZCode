import { executionBackgroundRoute } from "#src/local-execution/contract.js";
import { randomUUID } from "node:crypto";
import {
  SESSION_RESIDENT_ERROR_CODES,
  SessionResidentMessageTypes,
  sessionResidentWorkspaceKey,
  type SessionResidentOwnerReadMessage,
  type SessionResidentOwnerReleaseMessage,
  type SessionResidentOwnerResyncMessage,
  type SessionResidentOwnerSubscribeMessage,
  type SessionResidentOwnerTakeoverRequestMessage,
  type SessionResidentOwnerTakeoverResultMessage,
  type SessionResidentOwnerUnavailableMessage,
  type SessionResidentOwnerUnsubscribeMessage,
  type SessionResidentTakeoverMessage,
  type SessionResidentTakeoverResultMessage,
} from "@zcode/shared/session-resident";

import {
  cleanupSessionResidentHostGone,
  retireSessionResidentRoutes,
  type SessionResidentHostGoneContext,
} from "./sessionResidentHubCleanup.js";
import {
  createSessionResidentRegistryPersistence,
  type SessionResidentRegistryPersistence,
} from "./sessionResidentHubPersistence.js";
import {
  createSessionResidentRegistryStore,
} from "./sessionResidentRegistryStore.js";
import type {
  PendingOwnerRead,
  PendingOwnerResync,
  PendingOwnerSubscribe,
  PendingOwnerUnsubscribe,
  PendingTakeover,
  ReadonlyLease,
  RegisteredHost,
  SessionResidentHubLogger,
  SessionResidentHubOptions,
  SessionResidentRecord,
} from "./sessionResidentHubTypes.js";

const NOOP_LOGGER: SessionResidentHubLogger = {
  info: () => {},
  warn: () => {},
};

export function matchesWorkspace(
  record: SessionResidentRecord,
  target: { workspacePath: string; workspaceIdentity?: string },
): boolean {
  // 恢复条目只约束身份；活跃写代还必须命中 Host 当初绑定的物理目标。
  return record.workspaceKey === sessionResidentWorkspaceKey(target) && (record.recoverable ||
    (record.workspacePath === target.workspacePath && record.workspaceIdentity === target.workspaceIdentity));
}

function matchesOwner(
  record: SessionResidentRecord,
  hostId: string,
  message: SessionResidentOwnerUnavailableMessage | SessionResidentOwnerReleaseMessage,
): boolean {
  return !record.recoverable && record.ownerHostId === hostId && matchesWorkspace(record, message) &&
    record.writeOwner.leaseId === message.writeLeaseId;
}

type OwnerRoute = SessionResidentOwnerSubscribeMessage | SessionResidentOwnerUnsubscribeMessage |
  SessionResidentOwnerReadMessage | SessionResidentOwnerResyncMessage | SessionResidentOwnerTakeoverRequestMessage;

/** 单个 Hub 实例上的 owner 树、接管和回投；子类使用原代对象，不复制注册表。 */
export abstract class SessionResidentHubRouting {
  // 只记已经收口的 child ID，防止历史登记重放或 Cron 在显式冷开前另投；不保存归属或 Runtime。
  protected readonly retiredChildIds = new Set<string>();
  protected readonly logger: SessionResidentHubLogger;
  private readonly onRetainedHostIdle?: (hostId: string) => void;
  private readonly registryPersistence: SessionResidentRegistryPersistence;
  protected readonly hostsById = new Map<string, RegisteredHost>();
  protected readonly hostIdByWindowId = new Map<number, string>();
  protected readonly sessions = new Map<string, SessionResidentRecord>();
  protected readonly leasesById = new Map<string, ReadonlyLease>();
  protected readonly pendingOwnerSubscribes = new Map<string, PendingOwnerSubscribe>();
  protected readonly pendingOwnerUnsubscribes = new Map<string, PendingOwnerUnsubscribe>();
  protected readonly pendingOwnerResyncs = new Map<string, PendingOwnerResync>();
  protected readonly pendingOwnerReads = new Map<string, PendingOwnerRead>();
  protected readonly pendingTakeovers = new Map<string, PendingTakeover>();
  protected readonly ownerRequestByLeaseId = new Map<string, string>();
  /** 主进程重启、损坏注册表或复用 hostId 时，都不得重用旧租约和请求 ID。 */
  private readonly instanceId = randomUUID();
  private sequence = 0;
  /** 应用正常退出前冻结：Host 退出清理不得再删除盘上的可恢复条目。 */
  protected registryFrozenForShutdown = false;

  protected readonly onRetainedHostRouted?: (hostId: string) => void;
  protected readonly getRunOwnerHostId: SessionResidentHubOptions["getRunOwnerHostId"];

  constructor(options: SessionResidentHubOptions = {}) {
    this.getRunOwnerHostId = options.getRunOwnerHostId;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.onRetainedHostIdle = options.onRetainedHostIdle;
    this.onRetainedHostRouted = options.onRetainedHostRouted;
    const registryStore =
      options.registryStore ??
      (options.registryFilePath || options.registryRootDir
        ? createSessionResidentRegistryStore({
            ...(options.registryFilePath ? { filePath: options.registryFilePath } : {}),
            ...(options.registryRootDir ? { rootDir: options.registryRootDir } : {}),
            logger: this.logger,
          })
        : undefined);
    this.registryPersistence = createSessionResidentRegistryPersistence({
      logger: this.logger,
      registryStore,
      sessions: this.sessions,
      isFrozenForShutdown: () => this.registryFrozenForShutdown,
      freezeForShutdownState: () => {
        this.registryFrozenForShutdown = true;
      },
    });
    this.registryPersistence.restore();
  }

  /**
   * 应用正常退出前调用：先把当前 owner 归属快照落盘并冻结，
   * 后续 Host 退出触发的 cleanup 只清内存、不再把盘上可恢复条目删掉。
   */
  freezeRegistryForShutdown(): void {
    this.registryPersistence.freezeForShutdown();
  }

  /** 清除全部数据（clear-all-data）时清空盘上注册表，避免已清除的会话重启后复活。 */
  clearPersistedRegistryForDataClear(): void {
    this.registryPersistence.clearForDataRemoval();
  }

  protected persistRegistry(options: { force?: boolean } = {}): void {
    this.registryPersistence.persist(options);
  }

  hasLiveExecution(hostId: string): boolean {
    const host = this.hostsById.get(hostId);
    const root = host?.executionRoute?.root;
    return host?.role === "window" && !host.retiring && (!root || (!root.retiring && this.hostsById.get(root.hostId) === root));
  }

  protected nextId(prefix: string): string {
    this.sequence += 1;
    return `${prefix}-${this.instanceId}-${this.sequence}`;
  }

  protected newWriteOwner(host: RegisteredHost, inherited = false): SessionResidentRecord["writeOwner"] {
    return {
      leaseId: this.nextId(inherited ? "binding" : "write"),
      ownerHostId: host.hostId,
      acquiredAt: Date.now(),
    };
  }

  /** child 只有原父代仍有效时才可路由。新绑定只能指向已存在的父记录，不能形成环。 */
  protected parentOf(record: SessionResidentRecord): SessionResidentRecord | undefined {
    const link = record.childOf;
    if (!link) return;
    const parent = this.sessions.get(link.parentSessionId);
    if (parent && !parent.recoverable && parent.ownerHostId === record.ownerHostId &&
        parent.workspaceKey === record.workspaceKey && parent.writeOwner.leaseId === link.parentWriteLeaseId) {
      return parent;
    }
    return undefined;
  }

  protected liveOwner(record: SessionResidentRecord, retryingHost?: RegisteredHost): RegisteredHost | undefined {
    if (record.recoverable || this.sessions.get(record.sessionId) !== record) return;
    const host = this.hostsById.get(record.ownerHostId);
    if (!host || host.retiring || (host.role === "window" && !this.hasLiveExecution(host.hostId)) ||
        (!record.writeOwner.delivered && host !== retryingHost)) return;
    let node = record;
    while (node.childOf) {
      const parent = this.parentOf(node);
      if (!parent?.writeOwner.delivered) return;
      node = parent;
    }
    return host;
  }

  private ownerTree(root: SessionResidentRecord): Set<SessionResidentRecord> {
    const tree = new Set([root]);
    // 只在父记录已发布后才允许插入 child，Map 顺序天然是父先子后；全树按对象与父代匹配。
    for (const record of this.sessions.values()) {
      const parent = this.parentOf(record);
      if (parent && tree.has(parent)) tree.add(record);
    }
    return tree;
  }

  protected hasCurrentLease(lease: ReadonlyLease): boolean {
    const record = this.sessions.get(lease.sessionId);
    return record !== undefined && this.liveOwner(record) !== undefined &&
      record.ownerHostId === lease.ownerHostId && record.writeOwner.leaseId === lease.writeLeaseId &&
      record.readonlyLeaseIds.has(lease.leaseId);
  }

  protected workspaceTargetOf(params: {
    workspacePath: string;
    workspaceIdentity?: string;
  }): { workspacePath: string; workspaceIdentity?: string } {
    return {
      workspacePath: params.workspacePath,
      ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
    };
  }

  protected captureReceiver(hostId: string): (message: unknown) => boolean {
    const host = this.hostsById.get(hostId);
    const generation = host?.windowGeneration;
    return (message) => !!host && this.hostsById.get(hostId) === host &&
      host.windowGeneration === generation && this.postToHost(hostId, message);
  }

  /** 同步回执可在 postMessage 返回前摘掉最后一条关联；出栈前不允许回收原进程。 */
  protected withRoute<T>(host: RegisteredHost, operation: () => T): T {
    host.routeDepth++;
    try {
      return operation();
    } finally {
      host.routeDepth--;
      if (!host.routeDepth && this.hostsById.get(host.hostId) === host) {
        this.maybeNotifyRetainedHostIdle(host.hostId);
      }
    }
  }

  protected postOwnerRoute(hostId: string, message: OwnerRoute): boolean {
    const host = this.hostsById.get(hostId);
    if (!host || host.retiring || host.cancellingProbe) return false;
    const requestId = message.requestId;
    host.retentionIdleNotified = false;
    return this.withRoute(host, () => {
      if (host.detached && host.workPending && this.onRetainedHostRouted) {
        // 撤销回调也能重入退订、摘窗和退出。只允许仍登记在原进程上的本次路由继续投递。
        host.cancellingProbe = true;
        try {
          this.onRetainedHostRouted(hostId);
          host.workPending = false;
        } catch (error) {
          this.logger.warn("[session-resident] cannot resume retained host", { hostId, error });
          return false;
        } finally {
          host.cancellingProbe = false;
        }
      }
      if (this.hostsById.get(hostId) !== host || host.retiring) return false;
      // 修复原因（2026-12-28）：撤销探测可同步进入退出屏障。只拦尚未投递的卸载，不截断退订和收尾。
      if (this.registryFrozenForShutdown && message.type === SessionResidentMessageTypes.OwnerTakeoverRequest) return false;
      if (!this.pendingOwnerSubscribes.has(requestId) && !this.pendingOwnerUnsubscribes.has(requestId) &&
          !this.pendingOwnerReads.has(requestId) && !this.pendingOwnerResyncs.has(requestId) &&
          !this.pendingTakeovers.has(requestId)) return false;
      return this.postToHost(hostId, message);
    });
  }

  protected postExecutionControl(host: RegisteredHost, type: "execution/retire" | "execution/lost", routeId: string): void {
    try {
      host.child.postMessage({ type, routeId });
    } catch (error) {
      this.logger.warn("[session-resident] execution route cleanup unavailable", { hostId: host.hostId, error });
    }
  }

  protected postToHost(hostId: string, message: unknown): boolean {
    const host = this.hostsById.get(hostId);
    if (!host) return false;
    try {
      const route = host.executionRoute;
      if (route) {
        if (this.hostsById.get(route.root.hostId) !== route.root || route.root.retiring) return false;
        route.root.child.postMessage({ type: "execution/route", routeId: route.routeId, message });
      } else if (host.role === "execution-root") {
        host.child.postMessage({ type: "execution/route", routeId: executionBackgroundRoute, message });
      } else {
        host.child.postMessage(message);
      }
      return true;
    } catch (error) {
      this.logger.warn("[session-resident] failed to post message to host", {
        hostId,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  protected replyAcquireOwner(requestId: string, record: SessionResidentRecord): boolean {
    const sent = this.postToHost(record.ownerHostId, {
      type: SessionResidentMessageTypes.AcquireResult,
      requestId,
      ok: true,
      mode: "owner",
      ownerHostId: record.ownerHostId,
      writeLeaseId: record.writeOwner.leaseId,
    });
    if (sent) record.writeOwner.delivered = true;
    return sent;
  }
  protected replyAcquireError(requestId: string, originHostId: string, error: string, code?: string): void {
    this.postToHost(originHostId, {
      type: SessionResidentMessageTypes.AcquireResult,
      requestId,
      ok: false,
      error,
      ...(code ? { code } : {}),
    });
  }
  protected replyTakeoverError(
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

  protected replyResyncError(requestId: string, hostId: string, error: string, code?: string): void {
    this.replyError(SessionResidentMessageTypes.ResyncResult, requestId, hostId, error, code);
  }

  protected replyReadError(requestId: string, hostId: string, error: string, code?: string): void {
    this.replyError(SessionResidentMessageTypes.ReadResult, requestId, hostId, error, code);
  }

  protected handleOwnerUnavailable(
    sourceHostId: string,
    message: SessionResidentOwnerUnavailableMessage,
  ): void {
    const record = this.sessions.get(message.sessionId);
    if (!record || !matchesOwner(record, sourceHostId, message) || this.hostsById.get(sourceHostId)?.retiring) return;
    // stopping/faulted 只撤观察者。尤其 releaseIdle 自身的 stopping 不是交接结果，不能解开封写屏障。
    const error = "Session owner became unavailable";
    if (message.reason === "session-closed" || message.reason === "session-deleted") {
      this.retireOwnerTree(record, message.reason, error);
      this.persistRegistry();
    } else if (message.reason === "owner-host-disposed") {
      // Dispose 不是 exit；在原执行者真实退出前不允许冷抢占。
      const host = this.hostsById.get(sourceHostId);
      if (host) host.retiring = true;
      cleanupSessionResidentHostGone(this.routingContext(sourceHostId), true)();
    } else if (message.reason !== "stopping" || !this.findPendingTakeoverForSession(record.sessionId)) {
      retireSessionResidentRoutes(this.routingContext(sourceHostId), record, message.reason, error)();
    }
    this.maybeNotifyRetainedHostIdle(sourceHostId);
  }

  protected handleOwnerRelease(
    sourceHostId: string,
    message: SessionResidentOwnerReleaseMessage,
  ): void {
    const record = this.sessions.get(message.sessionId);
    if (!record || !matchesOwner(record, sourceHostId, message) || this.hostsById.get(sourceHostId)?.retiring) return;
    // 首订失败时没有已发布的执行者，尚在等待订阅 ACK 的观察者不能把空 grant 留成永久 owner。
    if (!record.childOf && [...record.readonlyLeaseIds].some((id) => this.leasesById.get(id)?.state === "active")) return;
    this.retireOwnerTree(record, "owner-released", "Session ownership was released");
    this.persistRegistry();
    this.maybeNotifyRetainedHostIdle(sourceHostId);
  }

  protected findPendingTakeoverForSession(sessionId: string): PendingTakeover | undefined {
    if (!this.pendingTakeovers.size) return;
    let node = this.sessions.get(sessionId);
    while (node) {
      for (const pending of this.pendingTakeovers.values()) {
        if (pending.sessionId === node.sessionId && pending.writeLeaseId === node.writeOwner.leaseId &&
            pending.ownerHostId === node.ownerHostId) return pending;
      }
      node = this.parentOf(node);
    }
    return undefined;
  }

  /**
   * 旧树整体摘除 → 可选发布新根 → 回投旧代结果。先完成归属变更再允许消息重入；
   * 只有新根的 requester 可静默摘掉旧订阅，child 观察者即使同 Host 也必须收到失效。
   */
  protected retireOwnerTree(
    root: SessionResidentRecord,
    reason: string,
    error: string,
    replacement?: SessionResidentRecord,
    publish?: () => boolean,
  ): void {
    if (this.sessions.get(root.sessionId) !== root) return;
    const tree = this.ownerTree(root);
    const pending = this.findPendingTakeoverForSession(root.sessionId);
    for (const node of tree) {
      this.sessions.delete(node.sessionId);
      if (node.childOf) this.retiredChildIds.add(node.sessionId);
    }
    const context = this.routingContext(root.ownerHostId);
    const notifications = [...tree].map((node) => retireSessionResidentRoutes(context, node, reason, error));
    const rejectPending = pending && !pending.originGone ? this.captureReceiver(pending.originHostId) : undefined;
    if (pending?.sessionId === root.sessionId) {
      for (const [id, handshake] of this.pendingTakeovers) {
        if (handshake === pending) this.pendingTakeovers.delete(id);
      }
    }
    // 旧树整批摘除、捕获旧接收者后才能发布新根；重入创建的路由不属于这批清理。
    if (replacement) this.sessions.set(root.sessionId, replacement);
    const granted = publish?.();
    if (pending?.sessionId === root.sessionId) {
      rejectPending?.({
        type: SessionResidentMessageTypes.TakeoverResult, requestId: pending.originRequestId,
        ok: false, error, code: SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
      });
    }
    notifications.forEach((notify, index) => notify(index === 0 && granted ? replacement?.ownerHostId : undefined));
  }

  private applySessionTakeover(
    record: SessionResidentRecord,
    origin: RegisteredHost,
    requestId: string,
  ): void {
    const next: SessionResidentRecord = {
      ...record,
      recoverable: false,
      ownerHostId: origin.hostId,
      ownerWindowId: origin.windowId,
      ownerWindowDetached: false,
      writeOwner: this.newWriteOwner(origin),
      readonlyLeaseIds: new Set(),
    };
    this.retireOwnerTree(record, "owner-takeover", "Session ownership was taken over", next, () => {
      const sent = this.postToHost(origin.hostId, {
        type: SessionResidentMessageTypes.TakeoverResult,
        requestId,
        ok: true,
        mode: "owner",
        ownerHostId: origin.hostId,
        writeLeaseId: next.writeOwner.leaseId,
        previousOwnerHostId: record.ownerHostId,
      } satisfies SessionResidentTakeoverResultMessage);
      // Worker 已不可逆地卸载。新授权投递失败只能等待显式冷开，不能复活旧写代或撤掉后继。
      if (!sent && this.sessions.get(record.sessionId) === next && !next.writeOwner.delivered) {
        this.retireOwnerTree(next, "owner-unavailable", "Takeover grant was not delivered",
          { ...next, recoverable: true, readonlyLeaseIds: new Set() });
      }
      if (sent) next.writeOwner.delivered = true;
      return next.writeOwner.delivered === true;
    });
    this.persistRegistry();
  }

  protected handleTakeover(originHostId: string, message: SessionResidentTakeoverMessage): void {
    const origin = this.hostsById.get(originHostId);
    if (!origin) return;
    const generation = origin.windowGeneration;
    // 修复原因（2026-12-28）：接管和冷开都能签发写代。先由入口合并在途重投，再按同一退出边界拒绝新请求。
    const rejectClosing = () => this.replyTakeoverError(
      message.requestId, originHostId, "Execution is closing", SESSION_RESIDENT_ERROR_CODES.hostUnavailable,
    );
    if (this.registryFrozenForShutdown) return rejectClosing();
    if (origin.detached || origin.retiring || origin.changingWindow) {
      this.replyTakeoverError(message.requestId, originHostId, "Subscriber window closed",
        SESSION_RESIDENT_ERROR_CODES.hostUnavailable);
      return;
    }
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
    if (record.childOf) {
      this.replyTakeoverError(message.requestId, originHostId, "Inherited sessions cannot be taken over independently",
        SESSION_RESIDENT_ERROR_CODES.takeoverRejected);
      return;
    }
    if (!record.recoverable && record.ownerHostId === originHostId) {
      this.replyTakeoverError(message.requestId, originHostId, "Session is already owned by this host",
        SESSION_RESIDENT_ERROR_CODES.alreadyOwner);
      return;
    }
    // 退订时 lease 已先摘下，必须等原 owner 真正回执。运行租约仍由 TaskRealtimeBus 判定。
    const tree = this.ownerTree(record);
    const retiringLeases = new Set(Array.from(this.pendingOwnerUnsubscribes.values(), (item) => item.writeLeaseId));
    for (const node of tree) {
      // 修复原因（2026-12-28）：查 run 可抛错或同步换窗。查不到证明就拒绝，不能把旧请求的忙回执投给同号后继。
      let running: string | undefined;
      try {
        running = this.getRunOwnerHostId?.(node.workspaceKey, node.sessionId);
      } catch (error) {
        this.logger.warn("[session-resident] cannot verify takeover run owner", { sessionId: node.sessionId, error });
        if (this.hostsById.get(originHostId) === origin && origin.windowGeneration === generation) {
          this.replyTakeoverError(message.requestId, originHostId, "Cannot verify session execution",
            SESSION_RESIDENT_ERROR_CODES.ownerUnavailable);
        }
        return;
      }
      if (this.hostsById.get(originHostId) !== origin || origin.windowGeneration !== generation) return;
      if (running !== undefined || retiringLeases.has(node.writeOwner.leaseId) ||
          [...node.readonlyLeaseIds].some((id) => this.ownerRequestByLeaseId.has(id))) {
        this.replyTakeoverError(message.requestId, originHostId, "Session tree has a run or subscription in progress",
          SESSION_RESIDENT_ERROR_CODES.ownerBusy);
        return;
      }
    }
    const currentTree = this.ownerTree(record);
    // 回查运行租约会进入其它组件。回来时必须仍是原请求端、原树和原代，不能覆盖重入的胜者。
    if (this.hostsById.get(originHostId) !== origin || origin.windowGeneration !== generation) return;
    if (this.registryFrozenForShutdown) return rejectClosing();
    if (origin.detached || origin.retiring || this.sessions.get(message.sessionId) !== record ||
        !matchesWorkspace(record, message) || this.findPendingTakeoverForSession(record.sessionId) ||
        currentTree.size !== tree.size || [...currentTree].some((node) => !tree.has(node))) {
      return this.replyTakeoverError(message.requestId, originHostId, "Session ownership changed",
        SESSION_RESIDENT_ERROR_CODES.ownerUnavailable);
    }
    const ownerHost = this.liveOwner(record);
    if (record.recoverable) {
      this.applySessionTakeover(record, origin, message.requestId);
      return;
    }
    if (!ownerHost || ownerHost.changingWindow || ownerHost.cancellingProbe) {
      this.replyTakeoverError(message.requestId, originHostId, "Session owner is unavailable",
        SESSION_RESIDENT_ERROR_CODES.ownerUnavailable);
      return;
    }
    if (!ownerHost.detached || !record.ownerWindowDetached) {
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
      writeLeaseId: record.writeOwner.leaseId,
      originHostId,
      originWindowId: origin.windowId,
      originRequestId: message.requestId,
      sessionId: message.sessionId,
      workspaceKey,
      originGone: false,
    });
    const sent = this.postOwnerRoute(record.ownerHostId, {
      type: SessionResidentMessageTypes.OwnerTakeoverRequest,
      requestId: ownerRequestId,
      writeLeaseId: record.writeOwner.leaseId,
      sessionId: message.sessionId,
      ...this.workspaceTargetOf(record),
      reason: "owner-window-detached",
    } satisfies SessionResidentOwnerTakeoverRequestMessage);
    if (!sent) {
      const pending = this.pendingTakeovers.get(ownerRequestId);
      if (!pending) return;
      this.pendingTakeovers.delete(ownerRequestId);
      this.withRoute(ownerHost, () => {
        if (pending.originGone) return;
        if (this.registryFrozenForShutdown) return rejectClosing();
        this.replyTakeoverError(
          message.requestId, originHostId, "Session owner host is unavailable",
          SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
        );
      });
      return;
    }
    this.logger.info("[session-resident] takeover requested from detached owner host", {
      sessionId: message.sessionId,
      ownerHostId: record.ownerHostId,
      originHostId,
      ownerRequestId,
    });
  }

  protected handleOwnerTakeoverResult(
    sourceHostId: string,
    message: SessionResidentOwnerTakeoverResultMessage,
  ): void {
    const pending = this.pendingTakeovers.get(message.requestId);
    if (!pending || pending.ownerHostId !== sourceHostId) return;
    const record = this.sessions.get(pending.sessionId);
    const sameOwner = record !== undefined && record.ownerHostId === pending.ownerHostId &&
      record.writeOwner.leaseId === pending.writeLeaseId && record.workspaceKey === pending.workspaceKey;
    if (message.ok && sameOwner && this.registryFrozenForShutdown) {
      // 修复原因（2026-12-28）：卸载成功不可逆，但退出已冻结授权。让摘树逻辑连同原握手一起
      // 结算，不能先删 pending 丢掉请求方，也不能复活旧主或向正在关闭的窗口签发新写代。
      this.retireOwnerTree(record, "owner-unavailable", "Execution is closing");
      return;
    }
    this.pendingTakeovers.delete(message.requestId);
    const requester = this.hostsById.get(pending.originHostId);
    const origin = !pending.originGone && requester && !requester.detached &&
      requester.windowId === pending.originWindowId ? requester : undefined;
    if (!message.ok) {
      this.maybeNotifyRetainedHostIdle(sourceHostId);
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
    if (!sameOwner) {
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
      this.retireOwnerTree(record, "owner-takeover", "Session ownership was taken over");
      this.persistRegistry();
      this.maybeNotifyRetainedHostIdle(sourceHostId);
      this.logger.warn("[session-resident] takeover origin exited during handshake; session released", {
        sessionId: pending.sessionId,
        ownerHostId: pending.ownerHostId,
        workspacePath: target.workspacePath,
      });
      return;
    }
    this.applySessionTakeover(record, origin, pending.originRequestId);
    this.maybeNotifyRetainedHostIdle(sourceHostId);
  }

  /** 工作探测等待期间可能增加新路由，必须在实际回收的同步片重读，不能沿用关窗快照。 */
  protected hasOwnerRoutes(hostId: string): boolean {
    // 终态投递会同步重入。最后一条关联已摘除也必须等本次投递出栈再通知 Main 取证。
    const root = this.hostsById.get(hostId);
    if (root?.routeDepth) return true;
    // 即使没有任何会话或订阅，接入窗也可以在下一条 initialize/create 使用原执行根。
    if (root?.executionEnvironment) {
      for (const peer of this.hostsById.values()) if (peer.executionRoute?.root === root) return true;
    }
    for (const routes of [
      this.leasesById, this.pendingOwnerSubscribes, this.pendingOwnerUnsubscribes,
      this.pendingOwnerResyncs, this.pendingOwnerReads, this.pendingTakeovers,
    ]) {
      for (const route of routes.values()) {
        if (route.ownerHostId === hostId) return true;
      }
    }
    return false;
  }

  protected maybeNotifyRetainedHostIdle(hostId: string): void {
    const host = this.hostsById.get(hostId);
    if (!host || !host.detached || host.workPending || host.retentionIdleNotified) return;
    if (this.hasOwnerRoutes(hostId)) return;
    // 回调可同步设置 workPending、重绑或注销；必须在调用前置位，调用后不再写旧 host。
    host.retentionIdleNotified = true;
    this.logger.info("[session-resident] retained owner host is idle", { hostId });
    this.onRetainedHostIdle?.(hostId);
  }

  protected routingContext(hostId: string): SessionResidentHostGoneContext {
    return {
      hostId,
      sessions: this.sessions,
      leasesById: this.leasesById,
      pendingOwnerSubscribes: this.pendingOwnerSubscribes,
      pendingOwnerUnsubscribes: this.pendingOwnerUnsubscribes,
      pendingOwnerResyncs: this.pendingOwnerResyncs,
      pendingOwnerReads: this.pendingOwnerReads,
      pendingTakeovers: this.pendingTakeovers,
      ownerRequestByLeaseId: this.ownerRequestByLeaseId,
      captureReceiver: (targetHostId) => this.captureReceiver(targetHostId),
    };
  }
}

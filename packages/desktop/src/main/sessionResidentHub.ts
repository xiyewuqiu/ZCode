/* eslint-disable max-lines -- 唯一注册表集中 owner/lease 生命周期、保留 Host 与 pending 请求收口；拆分需保证 hostId 唯一所有权不漂移。 */
// SessionResidentHub —— main 进程里唯一的会话常驻注册表。
//
// 所有权：
// - 只有本 hub 记录 sessionId → 拥有它的 window/Host、workspaceIdentity、写 owner/lease、
//   只读订阅者 lease；Host 侧 bridge 只是传输适配器，不保存第二份任务/会话投影。
// - main 单线程 + first-wins：首个 acquire 的 Host 成为写 owner；其他存活 Host 只能拿到只读 lease。
// - 只读帧沿用既有 v4 物理帧（ConversationTopicWireCandidate），原样路由，不转换、不缓存、不重放。
// - owner Host 退出/上报不可用时，只读订阅者收到 readonly-unavailable；不自动夺取写所有权。
import { randomUUID } from "node:crypto";
import {
  SESSION_RESIDENT_ERROR_CODES,
  SessionResidentMessageTypes,
  isSessionResidentMessageType,
  residentReadMatchesTarget,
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
import { conversationTopic } from "@zcode/shared/zcode-protocol-v4";

import {
  cleanupSessionResidentHostGone,
  retireSessionResidentRoutes,
  type SessionResidentHostGoneContext,
} from "./sessionResidentHubCleanup.js";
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

function matchesWorkspace(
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

type RegistrySnapshot = { entries: SessionResidentRegistryEntry[]; force: boolean; clear: boolean };
type OwnerRoute = SessionResidentOwnerSubscribeMessage | SessionResidentOwnerUnsubscribeMessage |
  SessionResidentOwnerReadMessage | SessionResidentOwnerResyncMessage | SessionResidentOwnerTakeoverRequestMessage;

export class SessionResidentHub {
  // 只记已经收口的 child ID，防止历史登记重放或 Cron 在显式冷开前另投；不保存归属或 Runtime。
  private readonly retiredChildIds = new Set<string>();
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
  /** 主进程重启、损坏注册表或复用 hostId 时，都不得重用旧租约和请求 ID。 */
  private readonly instanceId = randomUUID();
  private sequence = 0;
  /** 应用正常退出前冻结：Host 退出清理不得再删除盘上的可恢复条目。 */
  private registryFrozenForShutdown = false;
  private lastPersistedRegistryJson: string | undefined;
  private registryCommit?: { latest: RegistrySnapshot };

  private readonly onRetainedHostRouted?: (hostId: string) => void;
  private readonly getRunOwnerHostId: SessionResidentHubOptions["getRunOwnerHostId"];

  constructor(options: SessionResidentHubOptions = {}) {
    this.getRunOwnerHostId = options.getRunOwnerHostId;
    this.logger = options.logger ?? NOOP_LOGGER;
    this.onRetainedHostIdle = options.onRetainedHostIdle;
    this.onRetainedHostRouted = options.onRetainedHostRouted;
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
    let entries: SessionResidentRegistryEntry[];
    try {
      entries = this.registryStore?.load() ?? [];
    } catch (error) {
      this.logger.warn("[session-resident] failed to restore registry", { error });
      return;
    }
    for (const entry of entries) {
      // 注入的 store 也必须与文件加载同样首条优先，不能让重复 ID 改写首次恢复的工作区约束。
      if (this.sessions.has(entry.sessionId)) continue;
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
    this.commitRegistry({ entries: [], force: true, clear: true });
  }

  private persistRegistry(options: { force?: boolean } = {}): void {
    if (!this.registryStore || (this.registryFrozenForShutdown && !options.force)) return;
    const entries: SessionResidentRegistryEntry[] = [...this.sessions.values()]
      // 回投可重入冻结或另一条归属变更。未送达的占位与临时 child 都不是可恢复写代。
      .filter((record) => !record.childOf && (record.recoverable || record.writeOwner.delivered))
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
    this.commitRegistry({ entries, force: !!options.force, clear: false });
  }

  private commitRegistry(snapshot: RegistrySnapshot): void {
    const store = this.registryStore;
    if (!store) return;
    // store 或其日志可同步重入。只保留最新元数据快照，旧写返回之后再提交；清空不能被覆盖。
    if (this.registryCommit) {
      if (!this.registryCommit.latest.clear) this.registryCommit.latest = snapshot;
      return;
    }
    const commit = { latest: snapshot };
    this.registryCommit = commit;
    try {
      for (;;) {
        const current = commit.latest;
        const serialized = JSON.stringify(current.entries);
        if (!current.force && serialized === this.lastPersistedRegistryJson) break;
        try {
          const saved = current.clear ? store.clear() : store.save(current.entries);
          this.lastPersistedRegistryJson = saved === false ? undefined : serialized;
        } catch (error) {
          this.lastPersistedRegistryJson = undefined;
          this.logger.warn("[session-resident] failed to commit registry", { error });
        }
        if (current === commit.latest) break;
      }
    } finally {
      delete this.registryCommit;
    }
  }

  registerHost(params: {
    hostId: string;
    windowId: number;
    child: SessionResidentHostProcess;
  }): void {
    const registered = this.hostsById.get(params.hostId);
    if (registered?.child === params.child && registered.windowId === params.windowId) return;
    // 新进程抢占映射不等于旧进程退出。冲突交给启动方撤销本次创建，重挂只走 rebindHostWindow。
    if (registered || this.hasHostProcess(params.child) || this.hostIdByWindowId.has(params.windowId) ||
        !Number.isSafeInteger(params.windowId) || params.windowId <= 0) {
      throw new Error("Session resident host or window binding is unavailable");
    }
    // 仅凭 hostId 无法区分替换前后的 child；off 不存在或事件已在途时，旧回调必须自行失效。
    const onMessage = (message: unknown) => {
      if (this.hostsById.get(params.hostId)?.onMessage !== onMessage) return;
      this.handleHostMessage(params.hostId, message);
    };
    const onExit = () => {
      if (this.hostsById.get(params.hostId)?.onExit !== onExit) return;
      this.unregisterHostById(params.hostId);
    };
    const host: RegisteredHost = {
      hostId: params.hostId,
      windowId: params.windowId,
      child: params.child,
      onMessage,
      onExit,
      detached: false,
      workPending: false,
      retiring: false,
      changingWindow: false,
      windowGeneration: 0,
      routeDepth: 0,
      cancellingProbe: false,
      retentionIdleNotified: false,
    };
    this.hostsById.set(params.hostId, host);
    this.hostIdByWindowId.set(params.windowId, params.hostId);
    try {
      params.child.once("exit", onExit);
      if (this.hostsById.get(params.hostId) !== host) return;
      params.child.on("message", onMessage);
    } catch (error) {
      onExit();
      throw error;
    }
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
    this.handleHostGone(hostId);
    try {
      host.child.off?.("message", host.onMessage);
      host.child.off?.("exit", host.onExit);
    } catch (error) {
      this.logger.warn("[session-resident] failed to detach retired host listeners", { hostId, error });
    }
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

  hasHostProcess(child: SessionResidentHostProcess): boolean {
    for (const host of this.hostsById.values()) {
      if (host.child === child) return true;
    }
    return false;
  }

  isHostDetached(hostId: string): boolean {
    return this.hostsById.get(hostId)?.detached ?? false;
  }

  /**
   * 新窗口显式重新 attach 到仍存活的 owner Host（不复制会话状态）：
   * 只更新 Host→window 绑定、owner 记录的 ownerWindowId 与只读 lease 的 owner 路由元数据；
   * pending 请求以 hostId 为键继续有效，不因 windowId 变化重挂/丢失。
   */
  rebindHostWindow(
    hostId: string,
    windowId: number,
    prepare?: (child: SessionResidentHostProcess) => (() => void) | undefined,
  ): boolean {
    const host = this.hostsById.get(hostId);
    if (!host || host.changingWindow || !Number.isSafeInteger(windowId) || windowId <= 0) return false;
    const canBind = () => {
      if (this.hostsById.get(hostId) !== host || !host.detached || host.retiring || host.cancellingProbe) return false;
      if (this.hostIdByWindowId.has(windowId)) return false;
      // 旧 owner 正在封写、排空，不能在收到不可逆的撤销确认前又把它交给新窗口。
      for (const pending of this.pendingTakeovers.values()) {
        if (pending.ownerHostId === hostId || (pending.originHostId === hostId && !pending.originGone)) {
          return false;
        }
      }
      return true;
    };
    if (!canBind()) return false;
    if (prepare) {
      // 先安装原生监听再发布路由。同步回调也可能触发进程退出，复核失败只撤本次绑定。
      host.changingWindow = true;
      try {
        const rollback = prepare(host.child);
        if (!rollback) return false;
        if (!canBind()) {
          rollback();
          return false;
        }
      } catch (error) {
        this.logger.warn("[session-resident] failed to prepare window binding", { hostId, windowId, error });
        return false;
      } finally {
        host.changingWindow = false;
      }
    }
    host.windowGeneration++;
    host.windowId = windowId;
    host.detached = false;
    host.workPending = false;
    host.retentionIdleNotified = false;
    this.hostIdByWindowId.set(windowId, hostId);
    for (const record of this.sessions.values()) {
      if (record.recoverable || record.ownerHostId !== hostId) continue;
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
    return this.hostsById.get(hostId) === host && !host.retiring && host.windowId === windowId;
  }

  /** 工作可能先于首个 acquire。保留的是整个 Host，不是碰巧还有观察者的几个会话。 */
  detachHostWindowIfRetained(
    windowId: number,
    hasWork = false,
    expectedChild?: SessionResidentHostProcess,
  ): RetainedHostWindowDetachResult | null {
    const hostId = this.hostIdByWindowId.get(windowId);
    if (!hostId) return null;
    const host = this.hostsById.get(hostId);
    if (!host || host.retiring || host.changingWindow || (expectedChild && host.child !== expectedChild)) return null;
    if (!hasWork && !host.workPending && !this.hasOwnerRoutes(hostId)) return null;
    this.hostIdByWindowId.delete(windowId);
    host.windowId = 0;
    host.detached = true;
    host.workPending ||= hasWork;
    host.retentionIdleNotified = false;
    const sessionIds: string[] = [];
    for (const record of this.sessions.values()) {
      if (record.recoverable || record.ownerHostId !== hostId) continue;
      sessionIds.push(record.sessionId);
      record.ownerWindowDetached = true;
      for (const leaseId of record.readonlyLeaseIds) {
        const lease = this.leasesById.get(leaseId);
        if (lease) lease.ownerWindowDetached = true;
      }
    }
    // 只摘除关窗一侧的观察者；即使没有 lease，也可能有探测或接管在途。
    host.changingWindow = true;
    try {
      this.cancelPendingSubscriberRequestsForHost(hostId);
    } finally {
      host.changingWindow = false;
    }
    if (this.hostsById.get(hostId) !== host || host.retiring) return null;
    this.logger.info("[session-resident] owner host retained after window close", {
      hostId, windowId, sessionIds,
    });
    return { hostId, sessionIds };
  }

  /** 有路由时由最后一条路由结算唤醒探测，不把只读订阅当作可丢弃的 CLI 工作。 */
  beginHostIdleProbe(hostId: string, child: SessionResidentHostProcess): boolean {
    const host = this.hostsById.get(hostId);
    if (!host?.detached || host.child !== child || host.retiring) return false;
    // 最后一条路由结算可以唤醒探测，但已提交 Dispose 后任何重入都不得重新发布路由。
    host.retentionIdleNotified = false;
    host.workPending = !this.hasOwnerRoutes(hostId);
    return host.workPending;
  }

  /** 工作事实由 Main 的目标 child 提供；回收回调可以同步重入、再次挂起探测。 */
  setHostWorkPending(hostId: string, hasWork: boolean): void {
    const host = this.hostsById.get(hostId);
    if (!host?.detached || host.retiring) return;
    host.workPending = hasWork;
    if (hasWork) host.retentionIdleNotified = false;
    else if (!this.hasOwnerRoutes(hostId)) {
      host.retiring = true;
      host.retentionIdleNotified = false;
      this.maybeNotifyRetainedHostIdle(hostId);
    }
  }

  /** 先取得运行租约和先发布驻留会话，两种顺序都不能产生两个写者。 */
  conflictingRunOwner(hostId: string, workspaceKey: string, sessionId: string): string | undefined {
    const record = this.sessions.get(sessionId);
    if (this.hostsById.get(hostId)?.retiring) return hostId;
    if (!record) return this.retiredChildIds.has(sessionId) ? hostId : undefined;
    if (record.workspaceKey !== workspaceKey || this.findPendingTakeoverForSession(sessionId)) {
      return record.ownerHostId;
    }
    if (record.recoverable) return;
    if (record.ownerHostId !== hostId || !this.liveOwner(record)) return record.ownerHostId;
    return undefined;
  }

  /** 调度不签发租约。已有会话和在飞 run 的执行者必须一致，绝不能在交接空档改投另一进程。 */
  resolveExecutionHost(
    target: { workspacePath: string; workspaceIdentity?: string; targetTaskId?: string },
    runOwnerHostId?: string,
  ): string | undefined {
    const key = sessionResidentWorkspaceKey(target);
    const sessionId = target.targetTaskId;
    const record = sessionId ? this.sessions.get(sessionId) : undefined;
    if (record && !matchesWorkspace(record, target)) return;
    if (sessionId && ((!record && this.retiredChildIds.has(sessionId)) || this.findPendingTakeoverForSession(sessionId))) return;
    const running = sessionId ? this.getRunOwnerHostId?.(key, sessionId) : undefined;
    if (sessionId && (this.sessions.get(sessionId) !== record || this.findPendingTakeoverForSession(sessionId))) return;
    if (running && runOwnerHostId && running !== runOwnerHostId) return;
    const required = running ?? runOwnerHostId;
    if (record && !record.recoverable) {
      if (required && record.ownerHostId !== required) return;
      return this.liveOwner(record)?.hostId;
    }
    if (required) {
      const host = this.hostsById.get(required);
      return host && !host.retiring ? required : undefined;
    }
    // 尚无执行者时优先复用已驻留同一工作区的进程。摘窗不隐式授予新会话的写权。
    for (const session of this.sessions.values()) {
      if (session.recoverable || session.workspaceKey !== key) continue;
      const host = this.liveOwner(session);
      if (host && !host.detached) return host.hostId;
    }
    for (const host of this.hostsById.values()) {
      if (!host.detached && !host.retiring) return host.hostId;
    }
    return undefined;
  }

  /** 只选进程，不转移会话写权。持久化的旧 hostId 不代表当前存在可用执行者。 */
  preferredDetachedHost(workspace: { workspacePath: string; workspaceIdentity?: string }): string | undefined {
    const key = sessionResidentWorkspaceKey(workspace);
    for (const record of this.sessions.values()) {
      if (record.recoverable || record.workspaceKey !== key) continue;
      const host = this.liveOwner(record);
      if (host?.detached && !host.changingWindow && !this.findPendingTakeoverForSession(record.sessionId)) return host.hostId;
    }
    return undefined;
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
    return `${prefix}-${this.instanceId}-${this.sequence}`;
  }

  private newWriteOwner(host: RegisteredHost, inherited = false): SessionResidentRecord["writeOwner"] {
    return {
      leaseId: this.nextId(inherited ? "binding" : "write"),
      ownerHostId: host.hostId,
      acquiredAt: Date.now(),
    };
  }

  /** child 只有原父代仍有效时才可路由。新绑定只能指向已存在的父记录，不能形成环。 */
  private parentOf(record: SessionResidentRecord): SessionResidentRecord | undefined {
    const link = record.childOf;
    if (!link) return;
    const parent = this.sessions.get(link.parentSessionId);
    if (parent && !parent.recoverable && parent.ownerHostId === record.ownerHostId &&
        parent.workspaceKey === record.workspaceKey && parent.writeOwner.leaseId === link.parentWriteLeaseId) {
      return parent;
    }
    return undefined;
  }

  private liveOwner(record: SessionResidentRecord, retryingHost?: RegisteredHost): RegisteredHost | undefined {
    if (record.recoverable || this.sessions.get(record.sessionId) !== record) return;
    const host = this.hostsById.get(record.ownerHostId);
    if (!host || host.retiring || (!record.writeOwner.delivered && host !== retryingHost)) return;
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

  private hasCurrentLease(lease: ReadonlyLease): boolean {
    const record = this.sessions.get(lease.sessionId);
    return record !== undefined && this.liveOwner(record) !== undefined &&
      record.ownerHostId === lease.ownerHostId && record.writeOwner.leaseId === lease.writeLeaseId &&
      record.readonlyLeaseIds.has(lease.leaseId);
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
      // 探测已封住 owner 入口；先撤销证明再投递已登记的路由，否则新请求会被误判为旧代。
      if (host.detached && host.workPending && this.onRetainedHostRouted && this.hasOwnerRoutes(hostId)) {
        // 只有原探测撤销成功，后续路由才允许略过撤销；失败必须继续封住下一次投递。
        this.onRetainedHostRouted(hostId);
        if (this.hostsById.get(hostId) !== host) return false;
        host.workPending = false;
      }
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

  private replyAcquireOwner(requestId: string, record: SessionResidentRecord): boolean {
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
    // 重投按原发起 Host + 请求号合并，先于目标存活与接管判断。不能让第二次拒绝提前结算第一次等待。
    switch (message.type) {
      case SessionResidentMessageTypes.Acquire:
        for (const pending of this.pendingOwnerSubscribes.values()) {
          if (pending.originHostId === sourceHostId && pending.acquireRequestId === message.requestId) return;
        }
        this.handleAcquire(sourceHostId, message);
        return;
      case SessionResidentMessageTypes.Release:
        for (const pending of this.pendingOwnerUnsubscribes.values()) {
          if (pending.subscriberHostId === sourceHostId && pending.subscriberRequestId === message.requestId) return;
        }
        this.handleRelease(sourceHostId, message);
        return;
      case SessionResidentMessageTypes.Resync:
        for (const pending of this.pendingOwnerResyncs.values()) {
          if (pending.subscriberHostId === sourceHostId && pending.subscriberRequestId === message.requestId) return;
        }
        this.handleResync(sourceHostId, message);
        return;
      case SessionResidentMessageTypes.Read:
        for (const pending of this.pendingOwnerReads.values()) {
          if (pending.originHostId === sourceHostId && pending.originRequestId === message.requestId) return;
        }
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
        for (const pending of this.pendingTakeovers.values()) {
          if (!pending.originGone && pending.originHostId === sourceHostId && pending.originRequestId === message.requestId) return;
        }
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
    const { sessionId, requestId, childOf } = message;
    const reject = (error: string, code: string) => this.replyAcquireError(requestId, originHostId, error, code);
    // 关窗不能给新端口授权，但已准入的父命令可能刚完成 child commit，仍须原代登记。
    if (origin.retentionIdleNotified || (origin.detached && !childOf)) {
      return reject("Subscriber window closed", SESSION_RESIDENT_ERROR_CODES.hostUnavailable);
    }
    const workspaceKey = sessionResidentWorkspaceKey(message);
    const existing = this.sessions.get(sessionId);
    if (existing && existing.workspaceKey !== workspaceKey) {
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
      const running = this.getRunOwnerHostId?.(workspaceKey, sessionId);
      if (running && running !== originHostId) {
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
      if (!this.replyAcquireOwner(requestId, record)) {
        // 同步回投中可能发生退出、重获或同代重试。只回滚本次尚未成功发布的对象。
        if (this.sessions.get(sessionId) === record && !record.writeOwner.delivered) {
          this.retireOwnerTree(record, "owner-unavailable", "Owner grant was not delivered", existing);
          this.persistRegistry();
        }
        return;
      }
      this.persistRegistry();
      this.logger.info("[session-resident] owner acquired", {
        sessionId, ownerHostId: originHostId, recovered: Boolean(existing), inherited: !!childOf,
      });
      return;
    }
    const owner = this.liveOwner(existing);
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
      this.maybeNotifyRetainedHostIdle(existing.ownerHostId);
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
    if (message.ok && lease && this.hasCurrentLease(lease) && originAvailable) {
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
        this.removeLease(lease.leaseId);
        this.sendOwnerUnsubscribeFireAndForget(sourceHostId, lease.leaseId, lease.sessionId);
        this.maybeNotifyRetainedHostIdle(sourceHostId);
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
    this.removeLease(pending.leaseId);
    if (message.ok) {
      // 订阅在 owner 侧已建立，但订阅释放/退出与 ACK 竞态：必须反向退订，避免 owner CLI 残留。
      this.sendOwnerUnsubscribeFireAndForget(pending.ownerHostId, pending.leaseId, pending.sessionId);
    }
    this.maybeNotifyRetainedHostIdle(sourceHostId);
    if (originAvailable) {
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
    // 在任何可能重入的回投前先摘观察者、登记原写代退订。失效的 ACK 不能二次退订或完成旧 acquire。
    const subscribeId = this.ownerRequestByLeaseId.get(lease.leaseId);
    if (subscribeId) {
      this.pendingOwnerSubscribes.delete(subscribeId);
      this.ownerRequestByLeaseId.delete(lease.leaseId);
    }
    this.removeLease(lease.leaseId);
    const ownerRequestId = this.nextId("owner-unsub");
    this.pendingOwnerUnsubscribes.set(ownerRequestId, {
      ownerHostId: lease.ownerHostId,
      leaseId: lease.leaseId,
      sessionId: lease.sessionId,
      writeLeaseId: lease.writeLeaseId,
      subscriberHostId: sourceHostId,
      subscriberRequestId: message.requestId,
    });
    if (subscribeId) {
      this.replyAcquireError(lease.acquireRequestId, sourceHostId,
        "Readonly lease was released before subscribe completed", SESSION_RESIDENT_ERROR_CODES.ownerUnavailable);
    }
    this.settlePendingRequestsForLease(lease.leaseId, "Readonly lease was released");
    if (!this.pendingOwnerUnsubscribes.has(ownerRequestId)) return;
    const sent = this.postToHost(lease.ownerHostId, {
      type: SessionResidentMessageTypes.OwnerUnsubscribe,
      requestId: ownerRequestId,
      leaseId: lease.leaseId,
    } satisfies SessionResidentOwnerUnsubscribeMessage);
    if (!sent && this.pendingOwnerUnsubscribes.delete(ownerRequestId)) {
      this.maybeNotifyRetainedHostIdle(lease.ownerHostId);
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

  private handleResync(sourceHostId: string, message: SessionResidentResyncMessage): void {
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

  private handleRead(sourceHostId: string, message: SessionResidentReadMessage): void {
    const source = this.hostsById.get(sourceHostId);
    if (!source) return;
    if (source.detached || !residentReadMatchesTarget(message)) {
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
      writeLeaseId = record.writeOwner.leaseId;
      connectionId = this.nextId("session-resident:read");
    }
    const owner = this.hostsById.get(ownerHostId);
    if (!owner || owner.retentionIdleNotified) {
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
    const sent = this.postToHost(ownerHostId, {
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
    if (!sent) {
      this.pendingOwnerReads.delete(ownerRequestId);
      this.maybeNotifyRetainedHostIdle(ownerHostId);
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

  private handleFrame(sourceHostId: string, message: SessionResidentFrameMessage): void {
    const lease = this.leasesById.get(message.leaseId);
    if (!lease || lease.state !== "active" || lease.ownerHostId !== sourceHostId || !this.hasCurrentLease(lease)) return;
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
    if (!record || !matchesOwner(record, sourceHostId, message) || this.hostsById.get(sourceHostId)?.retiring) return;
    // stopping/faulted 只撤观察者。尤其 releaseIdle 自身的 stopping 不是交接结果，不能解开封写屏障。
    const error = "Session owner became unavailable";
    if (message.reason === "session-closed" || message.reason === "session-deleted" ||
        message.reason === "owner-host-disposed") {
      this.retireOwnerTree(record, message.reason, error);
      this.persistRegistry();
    } else if (message.reason !== "stopping" || !this.findPendingTakeoverForSession(record.sessionId)) {
      retireSessionResidentRoutes(this.routingContext(sourceHostId), record, message.reason, error);
    }
    this.maybeNotifyRetainedHostIdle(sourceHostId);
  }

  private handleOwnerRelease(
    sourceHostId: string,
    message: SessionResidentOwnerReleaseMessage,
  ): void {
    const record = this.sessions.get(message.sessionId);
    if (!record || !matchesOwner(record, sourceHostId, message) || this.hostsById.get(sourceHostId)?.retiring) return;
    // 普通首订失败不能撤掉仍有观察者的 owner；child 解绑定则必须让所有旧观察者失效。
    if (!record.childOf && record.readonlyLeaseIds.size > 0) return;
    this.retireOwnerTree(record, "owner-released", "Session ownership was released");
    this.persistRegistry();
    this.maybeNotifyRetainedHostIdle(sourceHostId);
  }

  private findPendingTakeoverForSession(sessionId: string): PendingTakeover | undefined {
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
  private retireOwnerTree(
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
    if (replacement) this.sessions.set(root.sessionId, replacement);
    const granted = publish?.();
    if (pending?.sessionId === root.sessionId) {
      for (const [id, handshake] of this.pendingTakeovers) {
        if (handshake !== pending) continue;
        this.pendingTakeovers.delete(id);
        if (!pending.originGone) this.replyTakeoverError(pending.originRequestId, pending.originHostId,
          error, SESSION_RESIDENT_ERROR_CODES.ownerUnavailable);
        break;
      }
    }
    const context = this.routingContext(root.ownerHostId);
    for (const record of tree) {
      retireSessionResidentRoutes(context, record, reason, error,
        record === root && granted ? replacement?.ownerHostId : undefined);
    }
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
      return sent;
    });
    this.persistRegistry();
  }

  private handleTakeover(originHostId: string, message: SessionResidentTakeoverMessage): void {
    const origin = this.hostsById.get(originHostId);
    if (!origin) return;
    if (origin.detached || origin.retentionIdleNotified) {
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
      if (this.getRunOwnerHostId?.(node.workspaceKey, node.sessionId) || retiringLeases.has(node.writeOwner.leaseId) ||
          [...node.readonlyLeaseIds].some((id) => this.ownerRequestByLeaseId.has(id))) {
        this.replyTakeoverError(message.requestId, originHostId, "Session tree has a run or subscription in progress",
          SESSION_RESIDENT_ERROR_CODES.ownerBusy);
        return;
      }
    }
    const ownerHost = this.liveOwner(record);
    if (record.recoverable) {
      this.applySessionTakeover(record, origin, message.requestId);
      return;
    }
    if (!ownerHost || ownerHost.retentionIdleNotified) {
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
    const sent = this.postToHost(record.ownerHostId, {
      type: SessionResidentMessageTypes.OwnerTakeoverRequest,
      requestId: ownerRequestId,
      writeLeaseId: record.writeOwner.leaseId,
      sessionId: message.sessionId,
      ...this.workspaceTargetOf(record),
      reason: "owner-window-detached",
    } satisfies SessionResidentOwnerTakeoverRequestMessage);
    if (!sent) {
      this.pendingTakeovers.delete(ownerRequestId);
      // 转发前可能已撤销旧的空闲探测；失败也必须像收到拒绝回执一样唤醒最后一条路由的收尾。
      this.maybeNotifyRetainedHostIdle(record.ownerHostId);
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

  private handleOwnerTakeoverResult(
    sourceHostId: string,
    message: SessionResidentOwnerTakeoverResultMessage,
  ): void {
    const pending = this.pendingTakeovers.get(message.requestId);
    if (!pending || pending.ownerHostId !== sourceHostId) return;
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
    const record = this.sessions.get(pending.sessionId);
    if (
      !record ||
      record.ownerHostId !== pending.ownerHostId ||
      record.writeOwner.leaseId !== pending.writeLeaseId ||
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

  /** 工作探测等待期间可能增加新路由，必须在实际回收的同步片重读，不能沿用关窗快照。 */
  private hasOwnerRoutes(hostId: string): boolean {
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

  private maybeNotifyRetainedHostIdle(hostId: string): void {
    const host = this.hostsById.get(hostId);
    if (!host || !host.detached || host.workPending || host.retentionIdleNotified) return;
    if (this.hasOwnerRoutes(hostId)) return;
    // 回调可同步设置 workPending、重绑或注销；必须在调用前置位，调用后不再写旧 host。
    host.retentionIdleNotified = true;
    this.logger.info("[session-resident] retained owner host is idle", { hostId });
    this.onRetainedHostIdle?.(hostId);
  }

  /** 已关闭窗口留给 retained Host 的订阅者侧 pending 请求全部明确失败/完成，不悬挂。 */
  private cancelPendingSubscriberRequestsForHost(hostId: string): void {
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
    for (const [requestId, pending] of this.pendingOwnerSubscribes) {
      if (pending.originHostId !== hostId) continue;
      this.pendingOwnerSubscribes.delete(requestId);
      this.ownerRequestByLeaseId.delete(pending.leaseId);
      this.removeLease(pending.leaseId);
      this.sendOwnerUnsubscribeFireAndForget(pending.ownerHostId, pending.leaseId, pending.sessionId);
      // 在途条目本身就是唯一结算凭据。先从两张关联表摘除，迟到 ACK 再也不能完成旧窗口的请求。
      this.replyAcquireError(
        pending.acquireRequestId,
        pending.originHostId,
        "Subscriber window closed",
        SESSION_RESIDENT_ERROR_CODES.hostUnavailable,
      );
    }
    for (const pending of this.pendingOwnerUnsubscribes.values()) {
      if (pending.subscriberHostId !== hostId || !pending.subscriberRequestId) continue;
      const requestId = pending.subscriberRequestId;
      // 原窗口不再等 ACK，但 retained owner 仍须等真实退订结束才能回收。
      delete pending.subscriberHostId;
      delete pending.subscriberRequestId;
      this.postToHost(hostId, { type: SessionResidentMessageTypes.ReleaseResult, requestId, ok: true });
    }
    for (const lease of this.leasesById.values()) {
      if (lease.subscriberHostId !== hostId) continue;
      this.removeLease(lease.leaseId);
      this.sendOwnerUnsubscribeFireAndForget(lease.ownerHostId, lease.leaseId, lease.sessionId);
    }
    for (const ownerHostId of this.hostsById.keys()) {
      if (ownerHostId !== hostId) this.maybeNotifyRetainedHostIdle(ownerHostId);
    }
  }

  private sendOwnerUnsubscribeFireAndForget(ownerHostId: string, leaseId: string, sessionId: string): void {
    const record = this.sessions.get(sessionId);
    if (!record || record.recoverable || record.ownerHostId !== ownerHostId || !this.hostsById.has(ownerHostId)) return;
    const ownerRequestId = this.nextId("owner-unsub");
    this.pendingOwnerUnsubscribes.set(ownerRequestId, {
      ownerHostId, leaseId, sessionId, writeLeaseId: record.writeOwner.leaseId,
    });
    const sent = this.postToHost(ownerHostId, {
      type: SessionResidentMessageTypes.OwnerUnsubscribe,
      requestId: ownerRequestId,
      leaseId,
    } satisfies SessionResidentOwnerUnsubscribeMessage);
    if (!sent) this.pendingOwnerUnsubscribes.delete(ownerRequestId);
  }

  private routingContext(hostId: string): SessionResidentHostGoneContext {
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
      postToHost: (targetHostId, message) => this.postToHost(targetHostId, message),
      replyAcquireError: (requestId, originHostId, error, code) =>
        this.replyAcquireError(requestId, originHostId, error, code),
      replyTakeoverError: (requestId, originHostId, error, code) =>
        this.replyTakeoverError(requestId, originHostId, error, code),
    };
  }

  private handleHostGone(hostId: string): void {
    for (const record of this.sessions.values()) {
      if (record.ownerHostId === hostId && record.childOf) this.retiredChildIds.add(record.sessionId);
    }
    // 先摘原进程的整棵树，再向其他 Host 发退订，防止同步回调把同号后继当作本次退出者。
    cleanupSessionResidentHostGone(this.routingContext(hostId));
    this.cancelPendingSubscriberRequestsForHost(hostId);
    this.persistRegistry();
    // 订阅者 Host 退出可能摘掉 detached owner Host 的最后一个只读 lease，此时明确回调回收。
    for (const hostId of this.hostsById.keys()) {
      this.maybeNotifyRetainedHostIdle(hostId);
    }
  }
}

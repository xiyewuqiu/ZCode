// SessionResidentHub —— main 进程里唯一的会话常驻注册表。
//
// 所有权：
// - 只有本 hub 记录 sessionId → 拥有它的 window/Host、workspaceIdentity、写 owner/lease、
//   只读订阅者 lease；Host 侧 bridge 只是传输适配器，不保存第二份任务/会话投影。
// - main 单线程 + first-wins：首个 acquire 的 Host 成为写 owner；其他存活 Host 只能拿到只读 lease。
// - 只读帧沿用既有 v4 物理帧（ConversationTopicWireCandidate），原样路由，不转换、不缓存、不重放。
// - owner Host 退出/上报不可用时，只读订阅者收到 readonly-unavailable；不自动夺取写所有权。
import { executionBackgroundRoute } from "#src/local-execution/contract.js";
import { randomUUID } from "node:crypto";
import {
  SESSION_RESIDENT_ERROR_CODES,
  SessionResidentMessageTypes,
  isSessionResidentMessageType,
  residentExecutionControlSchema,
  sessionResidentMessageSchema,
  sessionResidentWorkspaceKey,
} from "@zcode/shared/session-resident";
import type {
  RegisteredHost,
  RetainedHostWindowDetachResult,
  SessionResidentHostProcess,
  SessionResidentSessionDescriptor,
} from "./sessionResidentHubTypes.js";

import { matchesWorkspace } from "./sessionResidentHubRouting.js";
import { SessionResidentHubSubscriptions } from "./sessionResidentHubSubscriptions.js";

export type {
  RetainedHostWindowDetachResult,
  SessionResidentHubLogger,
  SessionResidentHubOptions,
  SessionResidentHostProcess,
  SessionResidentSessionDescriptor,
} from "./sessionResidentHubTypes.js";

export class SessionResidentHub extends SessionResidentHubSubscriptions {
  registerHost(params: {
    hostId: string;
    windowId: number;
    child: SessionResidentHostProcess;
  }): void {
    this.registerProcess({ ...params, role: "window" });
  }

  /** 发现包含正在启动的根。关闭中的同代必须拒绝，而不是谎报缺失触发第二次 fork。 */
  findLocalExecutionRoot(environment: string): SessionResidentHostProcess | undefined {
    if (!environment.trim() || this.registryFrozenForShutdown) throw new Error("Execution registry unavailable");
    for (const root of this.hostsById.values()) {
      if (root.executionEnvironment !== environment) continue;
      if (root.role !== "execution-root" || root.retiring) throw new Error("Execution environment occupied");
      return root.child;
    }
    return undefined;
  }

  registerLocalExecutionRoot(params: {
    hostId: string;
    child: SessionResidentHostProcess;
    environment: string;
  }): void {
    const current = this.findLocalExecutionRoot(params.environment);
    if (current && current === params.child && this.hostsById.get(params.hostId)?.child === current) return;
    if (current) throw new Error("Duplicate local execution root");
    this.registerProcess({ ...params, role: "execution-root", windowId: 0 });
  }

  listLocalExecutionRoots(): SessionResidentHostProcess[] {
    return [...this.hostsById.values()].filter((host) => host.role === "execution-root").map((host) => host.child);
  }

  private registerProcess(params: { hostId: string; windowId: number; child: SessionResidentHostProcess } & (
    | { role: "window" }
    | { role: "execution-root"; environment: string }
  )): void {
    const registered = this.hostsById.get(params.hostId);
    if (this.registryFrozenForShutdown) throw new Error("Session resident registry is closing");
    if (registered?.role === params.role && registered.child === params.child && registered.windowId === params.windowId) return;
    // 新进程抢占映射不等于旧进程退出。冲突交给启动方撤销本次创建，重挂只走 rebindHostWindow。
    if (!params.hostId.trim() || registered || this.hasHostProcess(params.child) || (params.role === "window" &&
        (this.hostIdByWindowId.has(params.windowId) || !Number.isSafeInteger(params.windowId) || params.windowId <= 0))) {
      throw new Error("Session resident host or window binding is unavailable");
    }
    // 仅凭 hostId 无法区分替换前后的 child；off 不存在或事件已在途时，旧回调必须自行失效。
    const onMessage = (message: unknown) => {
      if (this.hostsById.get(params.hostId)?.onMessage !== onMessage) return;
      if ((message as { type?: unknown } | null)?.type === "execution/route") {
        const routed = residentExecutionControlSchema.safeParse(message);
        if (!routed.success || routed.data.type !== "execution/route") return;
        // 修复原因（2026-12-27）：无窗 Bot 也必须经过同一 Hub，不借第一扇窗的 grant。
        if (host.role === "execution-root" && routed.data.routeId === executionBackgroundRoute) {
          this.handleHostMessage(host.hostId, routed.data.message);
          return;
        }
        // 路由代不是权限；只有 Main 当初接线的那一个物理执行根才能代此窗口申请租约。
        for (const peer of this.hostsById.values()) {
          if (peer.executionRoute?.root === host && peer.executionRoute.routeId === routed.data.routeId) {
            this.handleHostMessage(peer.hostId, routed.data.message);
            return;
          }
        }
        return;
      }
      if (host.role === "window" && !host.executionRoute) this.handleHostMessage(params.hostId, message);
    };
    const onExit = () => {
      if (this.hostsById.get(params.hostId)?.onExit !== onExit) return;
      this.removeProcess(host);
    };
    const host: RegisteredHost = {
      role: params.role,
      ...(params.role === "execution-root" ? { executionEnvironment: params.environment } : {}),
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
    if (host.role === "window") this.hostIdByWindowId.set(params.windowId, params.hostId);
    try {
      params.child.once("exit", onExit);
      if (this.hostsById.get(params.hostId) !== host) return;
      params.child.on("message", onMessage);
    } catch (error) {
      if (host.role === "execution-root") host.retiring = true;
      else onExit();
      throw error;
    }
    this.logger.info("[session-resident] registered host", {
      hostId: params.hostId,
      windowId: params.windowId,
    });
  }

  /** 同步选择且只绑定一次。先发布引用再接线；启动中、摘窗或等候 Worker 均不是另开执行根的许可。 */
  bindLocalExecution(hostId: string, child: SessionResidentHostProcess, environment: string,
    expectedRoot?: SessionResidentHostProcess): { root: SessionResidentHostProcess; routeId: string } | undefined {
    const host = this.hostsById.get(hostId);
    if (this.registryFrozenForShutdown || host?.role !== "window" || host.child !== child || host.detached || host.retiring || !environment.trim() ||
        host.executionEnvironment || host.executionRoute) throw new Error("Invalid execution binding");
    for (const root of this.hostsById.values()) {
      if (root.executionEnvironment !== environment) continue;
      if (expectedRoot && (root.role !== "execution-root" || root.child !== expectedRoot)) {
        throw new Error("Local execution root changed during startup");
      }
      if (root.retiring || root.cancellingProbe) throw new Error("Local execution root is draining");
      const routeId = randomUUID();
      host.executionRoute = { root, routeId };
      root.retentionIdleNotified = false;
      if (root.detached && root.workPending) {
        // 取消消息和后续 serve 消息沿同一 parentPort 顺序送达。失败时保持原代，绝不降级直写。
        if (!this.onRetainedHostRouted) throw new Error("Cannot wake the local execution root");
        this.onRetainedHostRouted(root.hostId);
        root.workPending = false;
      }
      if (!this.hasLiveExecution(hostId) || this.hostsById.get(hostId) !== host) {
        throw new Error("Local execution root exited during binding");
      }
      return { root: root.child, routeId };
    }
    // 修复原因（2026-12-27）：专用根在 fork 窗口期间退出，不能让首窗悄悄成为第二个执行者。
    if (expectedRoot) throw new Error("Local execution root exited before binding");
    host.executionEnvironment = environment;
    return undefined;
  }

  unregisterHost(windowId: number): void {
    const hostId = this.hostIdByWindowId.get(windowId);
    if (!hostId) return;
    this.unregisterHostById(hostId);
  }

  /** 按 hostId 注销（含已 detached 的保留 Host）；窗口映射已移除时仍可收口。 */
  unregisterHostById(hostId: string): void {
    const host = this.hostsById.get(hostId);
    if (host?.role === "window") this.removeProcess(host);
  }

  private removeProcess(host: RegisteredHost): void {
    const { hostId } = host;
    if (this.hostsById.get(hostId) !== host) return;
    if (host.windowId !== 0 && this.hostIdByWindowId.get(host.windowId) === hostId) {
      this.hostIdByWindowId.delete(host.windowId);
    }
    this.hostsById.delete(hostId);
    // 只有真实 exit 结算执行业务地址。root 退场必须连带失效其代理的 lease；不能让仍活的
    // 原生窗口接管旧 Worker，或把同号后继的回包转给已丢失的执行根。
    // 修复原因（2026-12-28）：retire/lost 投递可同步触发注销并重用 hostId。先清原代，
    // 再通知对端；不能在回投返回后按同一个字符串清掉后继刚取得的写代。
    this.handleHostGone(hostId);
    const route = host.executionRoute;
    if (route && this.hostsById.get(route.root.hostId) === route.root) {
      this.postExecutionControl(route.root, "execution/retire", route.routeId);
    }
    for (const peer of [...this.hostsById.values()]) {
      if (peer.executionRoute?.root !== host || this.hostsById.get(peer.hostId) !== peer) continue;
      const { routeId } = peer.executionRoute;
      this.handleHostGone(peer.hostId);
      if (this.hostsById.get(peer.hostId) === peer) this.postExecutionControl(peer, "execution/lost", routeId);
    }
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
    if (this.registryFrozenForShutdown || host?.role !== "window" || host.changingWindow || !Number.isSafeInteger(windowId) || windowId <= 0) return false;
    const canBind = () => {
      if (this.registryFrozenForShutdown || !this.hasLiveExecution(hostId)) return false;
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
    // 修复原因（2026-12-28）：冻结后只走显式退出屏障，迟到探测不能再触发独立回收。
    if (this.registryFrozenForShutdown || !host?.detached || host.child !== child || host.retiring) return false;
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
    // 修复原因（2026-12-28）：显式退出冻结后不再签发新路由；迟到查询不能把旧根当成可调度执行者。
    if (this.registryFrozenForShutdown) return;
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
      const owner = this.liveOwner(record);
      return owner?.role === "window" ? owner.hostId : undefined;
    }
    if (required) return this.hasLiveExecution(required) ? required : undefined;
    // 尚无执行者时优先复用已驻留同一工作区的进程。摘窗不隐式授予新会话的写权。
    for (const session of this.sessions.values()) {
      if (session.recoverable || session.workspaceKey !== key) continue;
      const host = this.liveOwner(session);
      if (host?.role === "window" && !host.detached) return host.hostId;
    }
    for (const host of this.hostsById.values()) {
      if (!host.detached && this.hasLiveExecution(host.hostId)) return host.hostId;
    }
    return undefined;
  }

  /** 仅在 InitLocal 前同步占位。不同窗口仍有独立服务，不能把启动优化当成写路由。 */
  reserveStartupWarmup(
    hostId: string,
    child: SessionResidentHostProcess,
    target: { workspacePath: string; workspaceIdentity?: string },
  ): boolean {
    const host = this.hostsById.get(hostId);
    // 修复原因（2026-12-28）：冻结后只走退出屏障，预热不能借旧活代重新占位。
    if (this.registryFrozenForShutdown || host?.role !== "window" || host.child !== child || host.detached || !this.hasLiveExecution(hostId) || host.startupWarmupKey) return false;
    const key = sessionResidentWorkspaceKey(target);
    const root = host.executionRoute?.root ?? host;
    for (const other of this.hostsById.values()) {
      const otherRoot = other.executionRoute?.root ?? other;
      if (root.executionEnvironment && root !== otherRoot) continue;
      if (this.hasLiveExecution(other.hostId) && other.startupWarmupKey === key) return false;
    }
    for (const session of this.sessions.values()) {
      if (session.workspaceKey === key && this.liveOwner(session)) return false;
    }
    host.startupWarmupKey = key;
    return true;
  }

  /** 只选进程，不转移会话写权。持久化的旧 hostId 不代表当前存在可用执行者。 */
  preferredDetachedHost(workspace: { workspacePath: string; workspaceIdentity?: string }): string | undefined {
    const key = sessionResidentWorkspaceKey(workspace);
    for (const record of this.sessions.values()) {
      if (record.recoverable || record.workspaceKey !== key) continue;
      const host = this.liveOwner(record);
      if (host?.role === "window" && host.detached && !host.changingWindow && !this.findPendingTakeoverForSession(record.sessionId)) return host.hostId;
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
    const source = this.hostsById.get(sourceHostId);
    if (!source || source.retiring || (source.role === "window" && !this.hasLiveExecution(sourceHostId))) return;
    if (source.role === "execution-root" && message.type === SessionResidentMessageTypes.Takeover) return;
    // 重投按原发起 Host + 请求号合并，先于目标存活与接管判断。不能让第二次拒绝提前结算第一次等待。
    switch (message.type) {
      case SessionResidentMessageTypes.Acquire:
        for (const pending of this.pendingOwnerSubscribes.values()) {
          if (pending.originHostId === sourceHostId && pending.acquireRequestId === message.requestId) return;
        }
        // 修复原因（2026-12-27）：冻结后丢弃在途申请会让退出屏障一直等不到结果。
        if (this.registryFrozenForShutdown) {
          this.replyAcquireError(message.requestId, sourceHostId, "Execution is closing", SESSION_RESIDENT_ERROR_CODES.hostUnavailable);
          return;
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
        return this.withRoute(source, () => this.handleOwnerSubscribeResult(sourceHostId, message));
      case SessionResidentMessageTypes.OwnerUnsubscribeResult:
        return this.withRoute(source, () => this.handleOwnerUnsubscribeResult(sourceHostId, message));
      case SessionResidentMessageTypes.OwnerResyncResult:
        return this.withRoute(source, () => this.handleOwnerResyncResult(sourceHostId, message));
      case SessionResidentMessageTypes.OwnerReadResult:
        return this.withRoute(source, () => this.handleOwnerReadResult(sourceHostId, message));
      case SessionResidentMessageTypes.Frame:
        return this.withRoute(source, () => this.handleFrame(sourceHostId, message));
      case SessionResidentMessageTypes.OwnerUnavailable:
        return this.withRoute(source, () => this.handleOwnerUnavailable(sourceHostId, message));
      case SessionResidentMessageTypes.OwnerRelease:
        return this.withRoute(source, () => this.handleOwnerRelease(sourceHostId, message));
      case SessionResidentMessageTypes.Takeover:
        for (const pending of this.pendingTakeovers.values()) {
          if (!pending.originGone && pending.originHostId === sourceHostId && pending.originRequestId === message.requestId) return;
        }
        this.handleTakeover(sourceHostId, message);
        return;
      case SessionResidentMessageTypes.OwnerTakeoverResult:
        return this.withRoute(source, () => this.handleOwnerTakeoverResult(sourceHostId, message));
      default:
        // main → host 方向的消息被 Host 误发回来时忽略，不做二次转发。
        return;
    }
  }
}

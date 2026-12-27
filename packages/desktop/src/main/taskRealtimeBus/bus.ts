import { randomUUID } from "node:crypto";
import type { UtilityProcess as ElectronUtilityProcess } from "electron";
import {
  isRemoteWorkspaceIdentity,
  resolveWorkspaceKey,
  type TaskOwnerCommandDelivery,
  type TaskOwnerCommandRequest,
  type TaskOwnerCommandResult,
  type TaskRealtimeEvent,
  type TaskRealtimeHostDeliveryKind,
  type TaskRunLeaseAcquireRequest,
  type TaskRunLeaseResult,
  type TaskRunLeaseTarget,
  type TaskStreamMirrorPublishOp,
  formatZodError,
  HostMessageTypes,
  HostResponseTypes,
  hostResponseMessageSchema,
  type sessionMessageDeliveryResultSchema,
  type sessionMessageRequestSchema,
} from "@zcode/shared";
import { logger as defaultLogger } from "../logger.js";
import type { SessionResidentSessionDescriptor } from "../sessionResidentHubTypes.js";
import { createRealtimeBroadcast } from "./broadcast.js";
import { isTerminalEventType, isTerminalOrImmediateOp } from "./stream-batch.js";
import type { PendingStreamBatch, RegisteredRealtimeHost, TaskRealtimeBusLogger, TaskRunLease } from "./types.js";

const STREAM_MIRROR_FLUSH_INTERVAL_MS = 1000;
const OWNER_COMMAND_TIMEOUT_MS = 30_000;
const SESSION_MESSAGE_DELIVERY_TIMEOUT_MS = 30_000;
const TASK_REALTIME_MESSAGE_TYPES = new Set<string>([
  HostResponseTypes.TaskRealtimePublish,
  HostResponseTypes.TaskRunLeaseAcquire,
  HostResponseTypes.TaskRunLeaseRelease,
  HostResponseTypes.TaskStreamOpPublish,
  HostResponseTypes.TaskOwnerCommandRequest,
  HostResponseTypes.TaskOwnerCommandResult,
  HostResponseTypes.SessionMessageSendRequested,
  HostResponseTypes.SessionRouteAnnounce,
  HostResponseTypes.SessionMessageDeliverResult,
]);

interface PendingRoute {
  source: RegisteredRealtimeHost;
  target: RegisteredRealtimeHost;
  timeout: ReturnType<typeof setTimeout>;
  fail(error: string): void;
}

interface PendingOwnerCommandRoute extends PendingRoute {
  command: TaskOwnerCommandRequest;
}

// 关联记录使用共享校验后的邮箱信封，不在 Main 重写一套字段定义。
type SessionMessageRequest = ReturnType<typeof sessionMessageRequestSchema.parse>;
type SessionMessageDeliveryResult = ReturnType<typeof sessionMessageDeliveryResultSchema.parse>;

interface PendingSessionMessageDelivery extends PendingRoute {
  request: SessionMessageRequest;
}

type ConflictingRunOwner = (hostId: string, workspaceKey: string, taskId: string) => string | undefined;

interface TaskRealtimeBusOptions {
  logger?: TaskRealtimeBusLogger;
  seenEventLimit?: number;
  conflictingRunOwner?: ConflictingRunOwner;
  getResidentSession?: (sessionId: string) => SessionResidentSessionDescriptor | undefined;
  beforeHostWork?: (hostId: string, child: ElectronUtilityProcess) => boolean;
}

export class TaskRealtimeBus {
  private readonly conflictingRunOwner?: ConflictingRunOwner;
  private readonly getResidentSession: TaskRealtimeBusOptions["getResidentSession"];
  private readonly beforeHostWork: TaskRealtimeBusOptions["beforeHostWork"];
  private readonly logger: TaskRealtimeBusLogger;
  private readonly seenEventLimit: number;
  private readonly hosts = new Map<string, RegisteredRealtimeHost>();
  private readonly seenEventIds = new Set<string>();
  private readonly seenEventOrder: string[] = [];
  private readonly leases = new Map<string, TaskRunLease>();
  private readonly streamBatches = new Map<TaskRunLease, PendingStreamBatch>();
  private readonly delivery: ReturnType<typeof createRealtimeBroadcast>;
  private readonly pendingOwnerCommands = new Map<string, PendingOwnerCommandRoute>();
  private readonly sessionRoutes = new Map<string, RegisteredRealtimeHost>();
  private readonly pendingSessionMessageDeliveries = new Map<
    string,
    PendingSessionMessageDelivery
  >();

  constructor(options: TaskRealtimeBusOptions = {}) {
    this.logger = options.logger ?? defaultLogger;
    this.conflictingRunOwner = options.conflictingRunOwner;
    this.getResidentSession = options.getResidentSession;
    this.beforeHostWork = options.beforeHostWork;
    this.seenEventLimit = Math.max(1, options.seenEventLimit ?? 1000);
    this.delivery = createRealtimeBroadcast(this.hosts, this.streamBatches, this.logger);
  }

  registerHost(params: {
    hostId: string;
    windowId: number;
    child: ElectronUtilityProcess;
    workspaceKeys: Iterable<string>;
    deliveryKind?: TaskRealtimeHostDeliveryKind;
  }): void {
    const { hostId, windowId, child } = params;
    const workspaceKeys = new Map<string, symbol>();
    for (const key of params.workspaceKeys) workspaceKeys.set(key, Symbol());
    // 重挂走 updateHostWorkspaceKeys。重复登记不能模拟原进程 exit，抢走运行租约或在途回执。
    for (const current of this.hosts.values()) {
      if (current.hostId === hostId || current.child === child ||
          (windowId > 0 && current.windowId === windowId)) {
        this.logger.warn("[task-realtime] host binding already registered", { hostId, windowId });
        return;
      }
    }

    const host: RegisteredRealtimeHost = {
      hostId, windowId, child, workspaceKeys, activePosts: 0,
      deliveryKind: params.deliveryKind ?? "desktop_window",
      onMessage: (message) => {
        if (this.hosts.get(hostId) !== host) return;
        // 终态、异步 ACK 会先摘最后一条关联。整个回投栈退出前，原物理进程仍在工作。
        host.activePosts++;
        try {
          this.handleHostMessage(host, message);
        } finally {
          host.activePosts--;
        }
      },
      onExit: () => {
        if (this.hosts.get(hostId) === host) this.unregisterHost(hostId);
      },
    };
    this.hosts.set(hostId, host);
    try {
      child.once("exit", host.onExit);
      if (this.hosts.get(hostId) !== host) return;
      child.on("message", host.onMessage);
    } catch (error) {
      if (this.hosts.get(hostId) === host) this.unregisterHost(hostId);
      throw error;
    }
    this.delivery.replayVisibleRunsToHost(host, workspaceKeys.keys());
    this.logger.info("[task-realtime] registered host", {
      hostId, windowId, workspaceKeyCount: workspaceKeys.size, deliveryKind: host.deliveryKind,
    });
  }

  unregisterHost(hostId: string): void {
    const registered = this.hosts.get(hostId);
    if (!registered) {
      return;
    }

    this.hosts.delete(hostId);
    for (const [sessionId, route] of this.sessionRoutes) {
      if (route === registered) this.sessionRoutes.delete(sessionId);
    }
    // off、末批及失败回执都可能重入。先摘下全部旧租约，锁定本批原接收端，不能向同名后继广播。
    const released = this.releaseLeasesForHost(registered);
    const notifyFailures = this.takePendingFailuresForHost(registered);
    registered.child.off?.("message", registered.onMessage);
    registered.child.off?.("exit", registered.onExit);
    for (const { lease, batch, recipients } of released) {
      if (batch) this.delivery.flushBatch(batch, recipients);
      this.delivery.ownerLost(recipients, lease);
    }
    notifyFailures();

    this.logger.info("[task-realtime] unregistered host", {
      hostId,
      windowId: registered.windowId,
    });
  }

  updateHostWorkspaceKeys(hostId: string, workspaceKeys: Iterable<string>, windowId?: number): void {
    const registered = this.hosts.get(hostId);
    if (!registered) {
      this.logger.warn("[task-realtime] workspace update for unknown host", { hostId });
      return;
    }

    const previous = registered.workspaceKeys;
    const reattached = windowId !== undefined && windowId !== registered.windowId;
    const next = new Map<string, symbol>();
    for (const key of workspaceKeys) next.set(key, (!reattached && previous.get(key)) || Symbol());
    if (this.hosts.get(hostId) !== registered || registered.workspaceKeys !== previous) return;
    if (windowId !== undefined && reattached) {
      for (const other of this.hosts.values()) {
        if (windowId > 0 && other.windowId === windowId) return;
      }
      registered.windowId = windowId;
    }
    // 换窗保留进程及执行租约，但即使工作区没变，新观察端仍需完整前缀或当前水位。
    registered.workspaceKeys = next;
    this.delivery.replayVisibleRunsToHost(registered, [...next.keys()].filter((key) => reattached || !previous.has(key)));
    this.logger.info("[task-realtime] updated host workspace scopes", { hostId, workspaceKeyCount: next.size });
  }

  /** 只报告原物理进程的在途工作；不从窗口可见性、最后路由或镜像水位推导执行状态。 */
  hasPendingWork(hostId: string, child: ElectronUtilityProcess): boolean {
    const host = this.hosts.get(hostId);
    if (!host || host.child !== child) return false;
    if (host.activePosts) return true;
    for (const lease of this.leases.values()) {
      if (lease.owner === host) return true;
    }
    for (const routes of [this.pendingOwnerCommands, this.pendingSessionMessageDeliveries]) {
      for (const pending of routes.values()) {
        if (pending.source === host || pending.target === host) return true;
      }
    }
    return false;
  }

  private prepareHost(host: RegisteredRealtimeHost): boolean {
    if (this.hosts.get(host.hostId) !== host) return false;
    try {
      if (this.beforeHostWork && !this.beforeHostWork(host.hostId, host.child)) return false;
      return this.hosts.get(host.hostId) === host;
    } catch {
      this.logger.warn("[task-realtime] cannot resume host", { hostId: host.hostId });
      return false;
    }
  }

  getHostDeliveryKindForTest(hostId: string): TaskRealtimeHostDeliveryKind | undefined {
    return this.hosts.get(hostId)?.deliveryKind;
  }

  private handleHostMessage(origin: RegisteredRealtimeHost, message: unknown): void {
    const messageType =
      typeof message === "object" && message !== null
        ? (message as { type?: unknown }).type
        : undefined;
    if (typeof messageType !== "string" || !TASK_REALTIME_MESSAGE_TYPES.has(messageType)) {
      return;
    }
    const parsed = hostResponseMessageSchema.safeParse(message);
    if (!parsed.success) {
      this.logger.warn(
        "[task-realtime] invalid host response message:",
        formatZodError(parsed.error),
      );
      return;
    }

    if (this.hosts.get(origin.hostId) !== origin) return;

    switch (parsed.data.type) {
      case HostResponseTypes.TaskRealtimePublish:
        this.handleRealtimePublish(origin, parsed.data.event as TaskRealtimeEvent);
        break;
      case HostResponseTypes.TaskRunLeaseAcquire:
        this.handleLeaseAcquire(origin, parsed.data.request);
        break;
      case HostResponseTypes.TaskRunLeaseRelease:
        this.releaseLease(origin, parsed.data.target);
        break;
      case HostResponseTypes.TaskStreamOpPublish:
        this.handleStreamOpPublish(
          origin,
          parsed.data.target,
          parsed.data.op as TaskStreamMirrorPublishOp,
        );
        break;
      case HostResponseTypes.TaskOwnerCommandRequest:
        this.handleOwnerCommandRequest(origin, parsed.data.command);
        break;
      case HostResponseTypes.TaskOwnerCommandResult:
        this.handleOwnerCommandResult(origin, parsed.data.result);
        break;
      case HostResponseTypes.SessionMessageSendRequested:
        this.handleSessionMessageSendRequested(origin, parsed.data.request);
        break;
      case HostResponseTypes.SessionRouteAnnounce:
        this.sessionRoutes.set(parsed.data.route.sessionId, origin);
        break;
      case HostResponseTypes.SessionMessageDeliverResult:
        this.handleSessionMessageDeliverResult(origin, parsed.data.result);
        break;
      default:
        break;
    }
  }

  private handleRealtimePublish(origin: RegisteredRealtimeHost, event: TaskRealtimeEvent): void {
    // 只有租约路径能分配镜像序号；通用 publish 不能伪造整批、跨轮终态或缺口。
    if (event.type === "task_stream_mirror_batch" || event.reason === "stream_mirror_gap" ||
        event.reason === "stream_mirror_owner_lost" || !this.rememberEventId(event.eventId)) return;
    const recipients = this.delivery.recipients(event.workspaceKey);
    this.flushMatchingStreamBatchBeforeInvalidation(origin, event);
    this.delivery.publish(recipients, origin, event);
  }

  private handleLeaseAcquire(
    origin: RegisteredRealtimeHost,
    request: TaskRunLeaseAcquireRequest,
  ): void {
    const { leaseRequestId, ...target } = request;
    const key = this.getLeaseKey(target.workspaceKey, target.taskId);
    const conflict = this.prepareHost(origin) ? this.runConflict(origin, target) : origin.hostId;
    if (this.hosts.get(origin.hostId) !== origin) return;
    const existing = this.leases.get(key);
    const denied = conflict !== undefined || (existing && !this.matchesLease(existing, origin, target));
    // 同轮重投复用原对象。先占位挡住并发 acquire，回投成功才可供其他进程路由。
    const lease = existing ?? { ...target, key, owner: origin, delivered: false };
    if (!denied && !existing) this.leases.set(key, lease);
    const result: TaskRunLeaseResult = denied
      ? {
          leaseRequestId,
          acquired: false,
          // 现有租约的物理 owner 优先于本次 beforeHostWork 的拒绝哨兵，不能把
          // draining 的 requester 冒充成实际执行者；没有现有租约时才使用冲突校验结果。
          ownerHostId: existing?.owner.hostId ?? conflict ?? lease.owner.hostId,
          reason: "owned_by_other_host",
        }
      : { leaseRequestId, acquired: true, ownerHostId: origin.hostId };
    try {
      origin.child.postMessage({ type: HostMessageTypes.TaskRunLeaseResult, result });
      if (!denied) lease.delivered = true;
    } catch {
      // 重入的同轮已回投成功、或终态已摘下并换代时，外层异常无权撤销胜者。
      if (!denied && !existing && !lease.delivered) this.detachLease(lease);
      this.logger.warn("[task-realtime] lease result recipient unavailable", { hostId: origin.hostId });
      return;
    }
    if (!denied && !existing && this.leases.get(key) === lease) {
      this.logger.info("[task-realtime] task run lease acquired", {
        hostId: origin.hostId, workspaceKey: lease.workspaceKey, taskId: lease.taskId, runId: lease.runId,
      });
    }
  }

  /** Hub 冷开与交接也须看见同步回投中的占位，不能以最后一次消息公告代替运行租约。 */
  getRunOwnerHostId(workspaceKey: string, taskId: string): string | undefined {
    return this.leases.get(this.getLeaseKey(workspaceKey, taskId))?.owner.hostId;
  }

  private getLeaseKey(workspaceKey: string, taskId: string): string {
    return JSON.stringify([workspaceKey, taskId]);
  }

  private runConflict(origin: RegisteredRealtimeHost, target: TaskRunLeaseTarget): string | undefined {
    const identity = target.workspaceIdentity?.trim();
    if (identity && isRemoteWorkspaceIdentity(identity)) return;
    // 只查询 Hub，不把本地写权、接管或回收标志复制到总线。无法核实时拒绝新准入。
    try {
      const resident = this.getResidentSession?.(target.taskId);
      if (resident && !resident.recoverable && (resident.ownerHostId !== origin.hostId ||
          !this.sameWorkspace(target, resident))) return resident.ownerHostId;
      return this.conflictingRunOwner?.(origin.hostId, target.workspaceKey, target.taskId);
    } catch {
      this.logger.warn("[task-realtime] cannot verify execution owner", { hostId: origin.hostId });
      return origin.hostId;
    }
  }

  /** 内存诊断计数器；只读 size。 */
  collectMemoryDiagnostics(): Record<string, number> {
    return {
      streamBatches: this.streamBatches.size,
      leases: this.leases.size,
      sessionRoutes: this.sessionRoutes.size,
    };
  }

  private sameWorkspace(
    lease: Pick<TaskRunLeaseTarget, "workspaceKey" | "workspacePath" | "workspaceIdentity">,
    target: Pick<TaskRunLeaseTarget, "workspacePath" | "workspaceIdentity">,
  ): boolean {
    return lease.workspaceKey === resolveWorkspaceKey(target) && lease.workspacePath === target.workspacePath &&
      lease.workspaceIdentity?.trim() === target.workspaceIdentity?.trim();
  }

  private matchesLease(lease: TaskRunLease, owner: RegisteredRealtimeHost, target: TaskRunLeaseTarget): boolean {
    return lease.owner === owner && lease.runId === target.runId &&
      lease.traceId === target.traceId && this.sameWorkspace(lease, target);
  }

  private releaseLease(owner: RegisteredRealtimeHost, target: TaskRunLeaseTarget): void {
    const lease = this.leases.get(this.getLeaseKey(target.workspaceKey, target.taskId));
    if (!lease || !this.matchesLease(lease, owner, target)) return;
    const batch = this.detachLease(lease);
    if (batch) this.delivery.flushBatch(batch);
    this.logger.info("[task-realtime] task run lease released", {
      hostId: owner.hostId, workspaceKey: target.workspaceKey, taskId: target.taskId, runId: target.runId,
    });
  }

  private releaseLeasesForHost(owner: RegisteredRealtimeHost) {
    const released = [];
    for (const lease of this.leases.values()) {
      if (lease.owner !== owner) continue;
      released.push({ lease, batch: this.detachLease(lease), recipients: this.delivery.recipients(lease.workspaceKey) });
    }
    return released;
  }

  /** 先按对象撤销本代，再 flush 已摘下的独立批次。投递回来后不能按 key 清理后继。 */
  private detachLease(lease: TaskRunLease): PendingStreamBatch | undefined {
    if (this.leases.get(lease.key) !== lease) return;
    this.leases.delete(lease.key);
    const batch = this.streamBatches.get(lease);
    if (!batch) return;
    this.streamBatches.delete(lease);
    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }
    return batch;
  }

  private handleStreamOpPublish(
    origin: RegisteredRealtimeHost,
    target: TaskRunLeaseTarget,
    op: TaskStreamMirrorPublishOp,
  ): void {
    const lease = this.leases.get(this.getLeaseKey(target.workspaceKey, target.taskId));
    if (!lease || !this.matchesLease(lease, origin, target)) return;
    // 旧轮动态流可能在下一轮监听期间迟到，不能借新 target 的身份结束新租约。
    if (op.kind === "stream_event" && (op.event.taskId !== target.taskId ||
        op.event.traceId !== target.traceId)) return;

    const batch = this.getOrCreateBatch(lease);
    batch.pendingOps.push(op);

    if (isTerminalOrImmediateOp(op)) {
      if (op.kind === "stream_event" && isTerminalEventType(op.event.type)) {
        this.releaseLease(origin, target);
      } else {
        this.delivery.flushBatch(batch);
      }
      return;
    }

    if (!batch.timer) {
      batch.timer = setTimeout(() => {
        batch.timer = null;
        if (this.streamBatches.get(lease) === batch) this.delivery.flushBatch(batch);
      }, STREAM_MIRROR_FLUSH_INTERVAL_MS);
    }
  }

  private getOrCreateBatch(lease: TaskRunLease): PendingStreamBatch {
    let batch = this.streamBatches.get(lease);
    if (batch) return batch;
    batch = {
      lease,
      missed: new WeakMap(),
      nextBatchSeq: 1,
      nextOpSeq: 1,
      pendingOps: [],
      replay: [],
      replayBytes: 0,
      replayUnavailable: false,
      timer: null,
    };
    this.streamBatches.set(lease, batch);
    return batch;
  }

  private flushMatchingStreamBatchBeforeInvalidation(
    origin: RegisteredRealtimeHost,
    event: TaskRealtimeEvent,
  ): void {
    if (
      event.type === "task_stream_mirror_batch" ||
      !("taskId" in event) ||
      !event.taskId ||
      (event.reason !== "user_message_saved" &&
        event.reason !== "assistant_message_saved" &&
        event.reason !== "task_status_changed")
    ) {
      return;
    }
    const lease = this.leases.get(this.getLeaseKey(event.workspaceKey, event.taskId));
    if (!lease || lease.owner !== origin || lease.traceId !== event.traceId ||
        !this.sameWorkspace(lease, event)) return;
    const batch = this.streamBatches.get(lease);
    if (batch) this.delivery.flushBatch(batch);
  }

  private forwardRoute<T extends PendingRoute>(
    routes: Map<string, T>,
    routeId: string,
    route: T,
    stillCurrent: () => boolean,
    send: () => void,
  ): void {
    const { source, target } = route;
    // 先占用两端，再撤原 child 的探测。撤销和投递均可同步回调、换代或结算本请求。
    routes.set(routeId, route);
    target.activePosts++;
    try {
      const ready = this.prepareHost(source) && routes.get(routeId) === route &&
        (source === target || this.prepareHost(target));
      if (routes.get(routeId) !== route) return;
      if (!ready || !stillCurrent() || this.hosts.get(source.hostId) !== source ||
          this.hosts.get(target.hostId) !== target || routes.get(routeId) !== route) {
        this.failRoute(routes, routeId, "Original host route is unavailable.");
        return;
      }
      send();
    } catch {
      // 不能由异常推断对端没执行。同步 ACK 若已摘掉关联，则不再回第二份失败，更不能换目标补发。
      this.failRoute(routes, routeId, "Host delivery failed; outcome unknown.");
    } finally {
      target.activePosts--;
    }
  }

  private failRoute<T extends PendingRoute>(routes: Map<string, T>, routeId: string, error: string): void {
    const pending = routes.get(routeId);
    if (!pending) return;
    routes.delete(routeId);
    clearTimeout(pending.timeout);
    pending.fail(error);
  }

  private handleOwnerCommandRequest(
    requester: RegisteredRealtimeHost,
    command: TaskOwnerCommandRequest,
  ): void {
    // 在途请求先于目标复核去重，否则重投可能在租约释放后给原请求抢回一条失败回执。
    const { commandRequestId } = command;
    for (const pending of this.pendingOwnerCommands.values()) {
      if (pending.source === requester && pending.command.commandRequestId === commandRequestId) return;
    }
    const lease = this.leases.get(this.getLeaseKey(command.workspaceKey, command.taskId));
    if (!lease?.delivered) {
      this.postOwnerCommandResult(requester, {
        commandRequestId, success: false, error: "No active task owner.", code: "NO_ACTIVE_TASK_OWNER",
      });
      return;
    }
    if (lease.runId !== command.runId || !this.sameWorkspace(lease, command) ||
        (command.type === "enqueue_task_command" && (command.taskCommand.taskId !== lease.taskId ||
          command.taskCommand.workspaceKey !== lease.workspaceKey || !this.sameWorkspace(lease, command.taskCommand)))) {
      this.postOwnerCommandResult(requester, {
        commandRequestId, success: false, error: "Stale task owner command.", code: "STALE_TASK_OWNER_COMMAND",
      });
      return;
    }

    const routeId = randomUUID();
    const routes = this.pendingOwnerCommands;
    this.forwardRoute(routes, routeId, {
      command,
      source: requester,
      target: lease.owner,
      timeout: setTimeout(() => this.failRoute(routes, routeId, "Owner command timed out; outcome unknown."),
        OWNER_COMMAND_TIMEOUT_MS),
      fail: (error) => this.postOwnerCommandResult(requester, {
        commandRequestId, success: false, error, code: "OWNER_COMMAND_FAILED",
      }),
    }, () => this.runConflict(lease.owner, lease) === undefined && this.leases.get(lease.key) === lease,
    () => lease.owner.child.postMessage({
      type: HostMessageTypes.TaskOwnerCommandDeliver,
      command: { ...command, commandRequestId: routeId, requesterHostId: requester.hostId } satisfies TaskOwnerCommandDelivery,
    }));
  }

  private handleOwnerCommandResult(
    owner: RegisteredRealtimeHost,
    result: TaskOwnerCommandResult,
  ): void {
    const pending = this.pendingOwnerCommands.get(result.commandRequestId);
    if (!pending || pending.target !== owner) return;
    if (result.success && result.taskCommand) {
      const { command } = pending;
      const commandId = command.type === "enqueue_task_command" ? command.taskCommand.commandId :
        "commandId" in command ? command.commandId : undefined;
      if (result.taskCommand.taskId !== command.taskId || !this.sameWorkspace(command, result.taskCommand) ||
          result.taskCommand.workspaceKey !== command.workspaceKey || result.taskCommand.commandId !== commandId) return;
    }
    clearTimeout(pending.timeout);
    this.pendingOwnerCommands.delete(result.commandRequestId);
    // stop 的成功 ACK 可以晚于该轮终态。只结算原关联，不能按现在的 owner 改投。
    this.postOwnerCommandResult(pending.source, {
      ...result, commandRequestId: pending.command.commandRequestId,
    });
  }

  private postOwnerCommandResult(source: RegisteredRealtimeHost, result: TaskOwnerCommandResult): void {
    this.postResult(source, { type: HostMessageTypes.TaskOwnerCommandResult, result });
  }

  private postResult(source: RegisteredRealtimeHost, message: unknown): void {
    if (this.hosts.get(source.hostId) !== source) return;
    source.activePosts++;
    try {
      source.child.postMessage(message);
    } catch {
      this.logger.warn("[task-realtime] original requester unavailable", { hostId: source.hostId });
    } finally {
      source.activePosts--;
    }
  }

  private messageTarget(sessionId: string) {
    try {
      const resident = this.getResidentSession?.(sessionId);
      if (resident?.recoverable) return;
      // 邮箱信封只有 sessionId，不能按路径猜环境。多环境同号或签发尚未成功时不可改投公告端。
      let run: TaskRunLease | undefined;
      for (const lease of this.leases.values()) {
        if (lease.taskId !== sessionId) continue;
        if (run || !lease.delivered) return;
        run = lease;
      }
      if (resident) {
        if (run && (run.owner.hostId !== resident.ownerHostId || !this.sameWorkspace(run, resident))) return;
        if (this.conflictingRunOwner?.(resident.ownerHostId, resolveWorkspaceKey(resident), sessionId) !== undefined) return;
      } else if (run && this.runConflict(run.owner, run) !== undefined) return;
      // SessionRouteAnnounce 来自元数据读取，只为没有已知执行者的会话提供物理地址，不授予写权。
      const host = resident ? this.hosts.get(resident.ownerHostId) : run?.owner ?? this.sessionRoutes.get(sessionId);
      if (host && this.hosts.get(host.hostId) === host) return { host, run, writeLeaseId: resident?.writeLeaseId };
    } catch {
      this.logger.warn("[task-realtime] cannot verify message destination");
    }
  }

  private handleSessionMessageSendRequested(
    source: RegisteredRealtimeHost,
    request: SessionMessageRequest,
  ): void {
    const routes = this.pendingSessionMessageDeliveries;
    for (const pending of routes.values()) {
      if (pending.source === source && pending.request.requestId === request.requestId) return;
    }
    const fail = (error: string) => this.postSessionMessageDeliveryResult(source, {
      error, messageId: request.messageId, requestId: request.requestId,
      sessionId: request.fromSessionId, status: "failed",
    });
    const target = this.messageTarget(request.toSessionId);
    if (!target) {
      fail("Target session is unavailable.");
      return;
    }
    // messageId 是业务去重键；只替换本次物理投递号，超时或退出不能触发二次发送。
    const routeId = randomUUID();
    this.forwardRoute(routes, routeId, {
      request, source, target: target.host, fail,
      timeout: setTimeout(() => this.failRoute(routes, routeId, "Session message delivery timed out; outcome unknown."),
        SESSION_MESSAGE_DELIVERY_TIMEOUT_MS),
    }, () => {
      const current = this.messageTarget(request.toSessionId);
      return current?.host === target.host && current.run === target.run && current.writeLeaseId === target.writeLeaseId;
    }, () => target.host.child.postMessage({
      type: HostMessageTypes.SessionMessageDeliver,
      request: { ...request, requestId: routeId },
    }));
  }

  private handleSessionMessageDeliverResult(
    target: RegisteredRealtimeHost,
    result: SessionMessageDeliveryResult,
  ): void {
    const pending = this.pendingSessionMessageDeliveries.get(result.requestId);
    if (!pending || pending.target !== target ||
        pending.request.messageId !== result.messageId || pending.request.fromSessionId !== result.sessionId) {
      return;
    }
    clearTimeout(pending.timeout);
    this.pendingSessionMessageDeliveries.delete(result.requestId);
    this.postSessionMessageDeliveryResult(pending.source, {
      ...result, requestId: pending.request.requestId,
    });
  }

  private postSessionMessageDeliveryResult(
    source: RegisteredRealtimeHost,
    result: SessionMessageDeliveryResult,
  ): void {
    this.postResult(source, { type: HostMessageTypes.SessionMessageDeliveryResult, result });
  }

  private takePendingFailuresForHost(host: RegisteredRealtimeHost): () => void {
    const notifications: Array<() => void> = [];
    for (const routes of [this.pendingSessionMessageDeliveries, this.pendingOwnerCommands]) {
      for (const [routeId, pending] of routes) {
        if (pending.source !== host && pending.target !== host) continue;
        clearTimeout(pending.timeout);
        if (pending.source === host) {
          routes.delete(routeId);
          continue;
        }
        // 一批失效通知中，尚未回投的请求仍须拦截同号重投。原源端若先退场，不向后继补投。
        notifications.push(() => {
          if (routes.get(routeId) !== pending) return;
          routes.delete(routeId);
          pending.fail("Host exited; outcome unknown.");
        });
      }
    }
    return () => {
      for (const notify of notifications) notify();
    };
  }

  private rememberEventId(eventId: string): boolean {
    if (this.seenEventIds.has(eventId)) {
      return false;
    }

    this.seenEventIds.add(eventId);
    this.seenEventOrder.push(eventId);

    while (this.seenEventOrder.length > this.seenEventLimit) {
      const removed = this.seenEventOrder.shift();
      if (removed) {
        this.seenEventIds.delete(removed);
      }
    }

    return true;
  }
}

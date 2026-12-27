/* oxlint-disable eslint(max-lines) -- task realtime bus owns lease, stream batching, replay and command routing state in one main-process coordinator. */
import { randomUUID } from "node:crypto";
import type { UtilityProcess as ElectronUtilityProcess } from "electron";
import {
  isRemoteWorkspaceIdentity,
  resolveWorkspaceKey,
  type TaskOwnerCommandDelivery,
  type TaskOwnerCommandRequest,
  type TaskOwnerCommandResult,
  type TaskRealtimeDeliveredEvent,
  type TaskRealtimeEvent,
  type TaskRealtimeHostDeliveryKind,
  type TaskRunLeaseAcquireRequest,
  type TaskRunLeaseResult,
  type TaskRunLeaseTarget,
  type TaskStreamMirrorBatchEvent,
  type TaskStreamMirrorOp,
  type TaskStreamMirrorPublishOp,
  type TaskStreamWatermark,
  formatZodError,
  HostMessageTypes,
  HostResponseTypes,
  hostResponseMessageSchema,
} from "@zcode/shared";
import { logger as defaultLogger } from "./logger.js";

const STREAM_MIRROR_FLUSH_INTERVAL_MS = 1000;
const STREAM_MIRROR_MAX_REPLAY_BATCHES = 60;
const STREAM_MIRROR_MAX_REPLAY_BYTES = 512 * 1024;
const STREAM_MIRROR_MAX_BATCH_BYTES = 512 * 1024;
const STREAM_MIRROR_TEXT_OP_MAX_CHARS = 64 * 1024; // 控制字符 JSON 转义后每个码元最多 6 字节。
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

type HostMessageListener = (message: unknown) => void;
type HostExitListener = () => void;

interface RegisteredRealtimeHost {
  hostId: string;
  windowId: number;
  child: ElectronUtilityProcess;
  // 同一进程换窗、移除再加入工作区都要建立新投递代；其他工作区变更不影响本代。
  workspaceKeys: Map<string, symbol>;
  deliveryKind: TaskRealtimeHostDeliveryKind;
  onMessage: HostMessageListener;
  onExit: HostExitListener;
}

interface RealtimeRecipient {
  host: RegisteredRealtimeHost;
  scope: symbol;
}

interface TaskRunLease extends TaskRunLeaseTarget {
  key: string;
  owner: RegisteredRealtimeHost;
  delivered: boolean;
}

interface PendingStreamBatch {
  lease: TaskRunLease;
  missed: WeakMap<RegisteredRealtimeHost, symbol>;
  nextBatchSeq: number;
  nextOpSeq: number;
  pendingOps: TaskStreamMirrorPublishOp[];
  replay: TaskStreamMirrorBatchEvent[];
  replayBytes: number;
  replayUnavailable: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

interface PendingRoute {
  source: RegisteredRealtimeHost;
  target: RegisteredRealtimeHost;
  timeout: ReturnType<typeof setTimeout>;
  fail(error: string): void;
}

interface PendingOwnerCommandRoute extends PendingRoute {
  command: TaskOwnerCommandRequest;
}

interface SessionMessageRequest {
  content: string;
  createdAt: string;
  fromSessionId: string;
  messageId: string;
  requestId: string;
  toSessionId: string;
}

interface SessionMessageDeliveryResult {
  error?: string;
  messageId: string;
  requestId: string;
  sessionId: string;
  status: "success" | "failed";
}

interface PendingSessionMessageDelivery extends PendingRoute {
  request: SessionMessageRequest;
}

interface TaskRealtimeBusLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
}

type ConflictingRunOwner = (hostId: string, workspaceKey: string, taskId: string) => string | undefined;

interface TaskRealtimeBusOptions {
  logger?: TaskRealtimeBusLogger;
  seenEventLimit?: number;
  conflictingRunOwner?: ConflictingRunOwner;
}

export class TaskRealtimeBus {
  private readonly conflictingRunOwner?: ConflictingRunOwner;
  private readonly logger: TaskRealtimeBusLogger;
  private readonly seenEventLimit: number;
  private readonly hosts = new Map<string, RegisteredRealtimeHost>();
  private readonly seenEventIds = new Set<string>();
  private readonly seenEventOrder: string[] = [];
  private readonly leases = new Map<string, TaskRunLease>();
  private readonly streamBatches = new Map<TaskRunLease, PendingStreamBatch>();
  // 只在同步广播栈内有内容。先完成本批所有收件人，再投递 postMessage 重入产生的下一批。
  private readonly broadcasts: Array<() => void> = [];
  private readonly pendingOwnerCommands = new Map<string, PendingOwnerCommandRoute>();
  private readonly sessionRoutes = new Map<string, RegisteredRealtimeHost>();
  private readonly pendingSessionMessageDeliveries = new Map<
    string,
    PendingSessionMessageDelivery
  >();

  constructor(options: TaskRealtimeBusOptions = {}) {
    this.logger = options.logger ?? defaultLogger;
    this.conflictingRunOwner = options.conflictingRunOwner;
    this.seenEventLimit = Math.max(1, options.seenEventLimit ?? 1000);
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
      hostId, windowId, child, workspaceKeys,
      deliveryKind: params.deliveryKind ?? "desktop_window",
      onMessage: (message) => {
        if (this.hosts.get(hostId) === host) this.handleHostMessage(host, message);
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
    this.replayVisibleRunsToHost(host, workspaceKeys.keys());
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
      if (batch) this.flushBatch(batch, recipients);
      this.broadcast(() => {
        for (const target of recipients) {
          this.postInvalidation(target, lease, "stream_mirror_owner_lost");
        }
      });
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
    this.replayVisibleRunsToHost(registered, [...next.keys()].filter((key) => reattached || !previous.has(key)));
    this.logger.info("[task-realtime] updated host workspace scopes", { hostId, workspaceKeyCount: next.size });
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
        this.rememberSessionRoute(origin, parsed.data.route);
        break;
      case HostResponseTypes.SessionMessageDeliverResult:
        this.handleSessionMessageDeliverResult(origin, parsed.data.result);
        break;
      default:
        break;
    }
  }

  private rememberSessionRoute(
    origin: RegisteredRealtimeHost,
    route: {
      sessionId: string;
    },
  ): void {
    this.sessionRoutes.set(route.sessionId, origin);
  }

  private handleRealtimePublish(origin: RegisteredRealtimeHost, event: TaskRealtimeEvent): void {
    // 只有租约路径能分配镜像序号；通用 publish 不能伪造整批、跨轮终态或缺口。
    if (event.type === "task_stream_mirror_batch" || event.reason === "stream_mirror_gap" ||
        event.reason === "stream_mirror_owner_lost" || !this.rememberEventId(event.eventId)) return;
    const recipients = this.recipients(event.workspaceKey);
    this.flushMatchingStreamBatchBeforeInvalidation(origin, event);
    this.broadcast(() => {
      const delivered = { ...event, originHostId: origin.hostId };
      for (const target of recipients) this.postRealtime(target, delivered);
    });
  }

  private handleLeaseAcquire(
    origin: RegisteredRealtimeHost,
    request: TaskRunLeaseAcquireRequest,
  ): void {
    const { leaseRequestId, ...target } = request;
    const key = this.getLeaseKey(target.workspaceKey, target.taskId);
    const conflict = this.runConflict(origin, target);
    if (this.hosts.get(origin.hostId) !== origin) return;
    const existing = this.leases.get(key);
    const denied = conflict !== undefined || (existing && !this.matchesLease(existing, origin, target));
    // 同轮重投复用原对象。先占位挡住并发 acquire，回投成功才可供其他进程路由。
    const lease = existing ?? { ...target, key, owner: origin, delivered: false };
    if (!denied && !existing) this.leases.set(key, lease);
    const result: TaskRunLeaseResult = denied
      ? { leaseRequestId, acquired: false, ownerHostId: conflict ?? lease.owner.hostId, reason: "owned_by_other_host" }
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

  private sameWorkspace(lease: TaskRunLease, target: Pick<TaskRunLeaseTarget, "workspacePath" | "workspaceIdentity">): boolean {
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
    if (batch) this.flushBatch(batch);
    this.logger.info("[task-realtime] task run lease released", {
      hostId: owner.hostId, workspaceKey: target.workspaceKey, taskId: target.taskId, runId: target.runId,
    });
  }

  private releaseLeasesForHost(owner: RegisteredRealtimeHost) {
    const released = [];
    for (const lease of this.leases.values()) {
      if (lease.owner !== owner) continue;
      released.push({ lease, batch: this.detachLease(lease), recipients: this.recipients(lease.workspaceKey) });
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

    if (this.isTerminalOrImmediateOp(op)) {
      if (op.kind === "stream_event" && this.isTerminalEventType(op.event.type)) {
        this.releaseLease(origin, target);
      } else {
        this.flushBatch(batch);
      }
      return;
    }

    if (!batch.timer) {
      batch.timer = setTimeout(() => {
        batch.timer = null;
        if (this.streamBatches.get(lease) === batch) this.flushBatch(batch);
      }, STREAM_MIRROR_FLUSH_INTERVAL_MS);
    }
  }

  private getOrCreateBatch(lease: TaskRunLease): PendingStreamBatch {
    let batch = this.streamBatches.get(lease);
    if (batch) return batch;
    batch = {
      lease,
      missed: new WeakMap(),
      nextOpSeq: 1,
      pendingOps: [],
      replay: [],
      replayBytes: 0,
      replayUnavailable: false,
      timer: null,
    };
    this.streamBatches.set(batchKey, batch);
    return batch;
  }

  private flushMatchingStreamBatchBeforeInvalidation(event: TaskRealtimeEvent): void {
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
    if (!lease || lease.traceId !== event.traceId) return;
    const batch = this.streamBatches.get(this.getBatchKey(event.workspaceKey, event.taskId, lease.runId));
    if (batch) this.flushBatch(batch);
  }

  private flushBatch(batch: PendingStreamBatch): void {
    if (batch.pendingOps.length === 0) {
      return;
    }
    if (batch.timer) {
      clearTimeout(batch.timer);
      batch.timer = null;
    }

    const coalesced = this.splitLargeTextOps(this.coalesceOps(batch.pendingOps));
    batch.pendingOps = [];
    const ops: TaskStreamMirrorOp[] = coalesced.map((op) => ({
      ...op,
      seq: batch.nextOpSeq++,
    }));
    const event: TaskStreamMirrorBatchEvent = {
      type: "task_stream_mirror_batch",
      eventId: `stream-${batch.workspaceKey}-${batch.taskId}-${batch.runId}-${batch.nextBatchSeq}`,
      workspacePath: batch.workspacePath,
      workspaceIdentity: batch.workspaceIdentity,
      workspaceKey: batch.workspaceKey,
      traceId: batch.traceId,
      createdAt: Date.now(),
      taskId: batch.taskId,
      runId: batch.runId,
      ownerClientId: batch.ownerClientId,
      ownerDeviceLabel: batch.ownerDeviceLabel,
      batchSeq: batch.nextBatchSeq++,
      fromSeq: ops[0]?.seq ?? batch.nextOpSeq,
      toSeq: ops[ops.length - 1]?.seq ?? batch.nextOpSeq - 1,
      ops,
      terminal: ops.some(
        (op) => op.kind === "stream_event" && this.isTerminalEventType(op.event.type),
      ),
    };
    const bytes = Buffer.byteLength(JSON.stringify(event), "utf8");
    if (bytes > STREAM_MIRROR_MAX_BATCH_BYTES) {
      this.deliverOversizedStreamBatchFallback(batch, event);
      return;
    }
    this.rememberReplayBatch(batch, event, bytes);
    this.deliverStreamBatch(batch, event);
  }

  private deliverOversizedStreamBatchFallback(
    batch: PendingStreamBatch,
    event: TaskStreamMirrorBatchEvent,
  ): void {
    // 不能丢弃 owner 的 mirror seq。ZCode Agent 有 realtime port 时 owner direct stream 会被关闭，
    // 如果 oversized batch 只发 gap，service 会因为后续 seq 缺口禁用 mirror，桌面端就停到终态快照。
    // 这里只给 owner 发送连续小批次；observer 和 late subscriber 统一走快照补齐，避免大 payload 扩散。
    batch.replayUnavailable = true;
    batch.replay.length = 0;
    batch.replayBytes = 0;
    const owner = this.hosts.get(batch.ownerHostId);
    const chunks = this.splitOversizedBatchForOwner(batch, event);
    if (owner?.workspaceKeys.has(batch.workspaceKey)) {
      // 单条不可拆分的结构化事件也可能超限；不能投递残缺序列，改让 owner 同样拉快照。
      if (!chunks.length || !chunks.every((chunk) => this.postRealtime(owner, {
        ...chunk, originHostId: batch.ownerHostId, deliveryPurpose: "relay_owner",
      }))) {
        this.deliverSnapshotInvalidation(this.batchToLeaseLike(batch), batch.ownerHostId,
          "stream_mirror_gap", owner.hostId, { runId: event.runId, opSeq: event.toSeq });
      }
    }
    this.deliverSnapshotInvalidation(
      this.batchToLeaseLike(batch),
      batch.ownerHostId,
      "stream_mirror_gap",
      undefined,
      { runId: event.runId, opSeq: event.toSeq },
    );
  }

  private splitOversizedBatchForOwner(
    batch: PendingStreamBatch,
    event: TaskStreamMirrorBatchEvent,
  ): TaskStreamMirrorBatchEvent[] {
    const chunks: TaskStreamMirrorBatchEvent[] = [];
    let pendingOps: TaskStreamMirrorOp[] = [];

    const createChunk = (
      ops: TaskStreamMirrorOp[],
      batchSeq: number,
    ): TaskStreamMirrorBatchEvent => ({
      ...event,
      eventId: `stream-${batch.workspaceKey}-${batch.taskId}-${batch.runId}-${batchSeq}`,
      batchSeq,
      fromSeq: ops[0]?.seq ?? event.fromSeq,
      toSeq: ops[ops.length - 1]?.seq ?? event.toSeq,
      ops,
      terminal: ops.some(
        (op) => op.kind === "stream_event" && this.isTerminalEventType(op.event.type),
      ),
    });

    // 原 batchSeq 已经预留，首片必须复用它。空壳按当前 from/to 计量，正文只序列化一次，
    // 不在每次追加时重建并序列化整个前缀。false 比 true 多一个字节，预算以 false 为准。
    let batchSeq = event.batchSeq;
    let opsBytes = 0;
    const fits = (op: TaskStreamMirrorOp, bytes: number) => {
      const fromSeq = pendingOps[0]?.seq ?? op.seq;
      const envelope = { ...createChunk([], batchSeq), fromSeq, toSeq: op.seq };
      return Buffer.byteLength(JSON.stringify(envelope)) + opsBytes + bytes +
        (pendingOps.length ? 1 : 0) <= STREAM_MIRROR_MAX_BATCH_BYTES;
    };
    for (const op of event.ops) {
      const bytes = Buffer.byteLength(JSON.stringify(op));
      if (!fits(op, bytes)) {
        if (!pendingOps.length) return [];
        chunks.push(createChunk(pendingOps, batchSeq));
        pendingOps = [];
        opsBytes = 0;
        batchSeq++;
        if (!fits(op, bytes)) return [];
      }
      opsBytes += bytes + (pendingOps.length ? 1 : 0);
      pendingOps.push(op);
    }
    if (pendingOps.length) chunks.push(createChunk(pendingOps, batchSeq));
    batch.nextBatchSeq = batchSeq + 1;
    return chunks;
  }

  private coalesceOps(ops: TaskStreamMirrorPublishOp[]): TaskStreamMirrorPublishOp[] {
    const coalesced: TaskStreamMirrorPublishOp[] = [];
    for (const op of ops) {
      const previous = coalesced[coalesced.length - 1];
      if (this.canMergeTextChunk(previous, op)) {
        const current = op as Extract<TaskStreamMirrorPublishOp, { kind: "stream_event" }> & {
          event: { content: string };
        };
        coalesced[coalesced.length - 1] = {
          kind: "stream_event",
          event: {
            ...previous.event,
            content: previous.event.content + current.event.content,
          },
        };
        continue;
      }
      if (
        previous?.kind === "stream_event" &&
        op.kind === "stream_event" &&
        this.isRedundantStateEvent(op.event.type) &&
        previous.event.type === op.event.type &&
        previous.event.taskId === op.event.taskId
      ) {
        coalesced[coalesced.length - 1] = op;
        continue;
      }
      coalesced.push(op);
    }
    return coalesced;
  }

  private splitLargeTextOps(ops: TaskStreamMirrorPublishOp[]): TaskStreamMirrorPublishOp[] {
    const splitOps: TaskStreamMirrorPublishOp[] = [];
    for (const op of ops) {
      if (
        op.kind !== "stream_event" ||
        (op.event.type !== "agent_message_chunk" && op.event.type !== "agent_thought_chunk") ||
        op.event.content.length <= STREAM_MIRROR_TEXT_OP_MAX_CHARS
      ) {
        splitOps.push(op);
        continue;
      }

      // 文本 chunk 可能被 coalesce 合成超大单 op；后续即使按 op 分 batch，
      // 单个 op 仍会超过 RPC 安全预算。这里先把文本切成连续小 op，再统一分配 seq。
      const content = op.event.content;
      for (let offset = 0; offset < content.length;) {
        let end = Math.min(content.length, offset + STREAM_MIRROR_TEXT_OP_MAX_CHARS);
        // 分片不能把一个 UTF-16 代理对劈开；每片都可能被独立编码后交给前端。
        if (end < content.length && content.charCodeAt(end - 1) >= 0xd800 &&
            content.charCodeAt(end - 1) <= 0xdbff && content.charCodeAt(end) >= 0xdc00 &&
            content.charCodeAt(end) <= 0xdfff) end--;
        splitOps.push({
          kind: "stream_event",
          event: { ...op.event, content: content.slice(offset, end) },
        });
        offset = end;
      }
    }
    return splitOps;
  }

  private canMergeTextChunk(
    previous: TaskStreamMirrorPublishOp | undefined,
    op: TaskStreamMirrorPublishOp,
  ): previous is Extract<TaskStreamMirrorPublishOp, { kind: "stream_event" }> & {
    event: {
      type: "agent_message_chunk" | "agent_thought_chunk";
      taskId: string;
      traceId: string;
      content: string;
    };
  } {
    return (
      previous?.kind === "stream_event" &&
      op.kind === "stream_event" &&
      (op.event.type === "agent_message_chunk" || op.event.type === "agent_thought_chunk") &&
      previous.event.type === op.event.type &&
      previous.event.taskId === op.event.taskId &&
      previous.event.traceId === op.event.traceId &&
      "content" in previous.event &&
      "content" in op.event &&
      typeof previous.event.content === "string" &&
      typeof op.event.content === "string"
    );
  }

  private isRedundantStateEvent(type: string): boolean {
    return type === "usage_update" || type === "session_info_update" || type === "plan";
  }

  private isTerminalEventType(type: string): boolean {
    return type === "task_complete" || type === "task_error";
  }

  private isTerminalOrImmediateOp(op: TaskStreamMirrorPublishOp): boolean {
    return (
      op.kind === "stream_event" &&
      (op.event.type === "permission_request" || this.isTerminalEventType(op.event.type))
    );
  }

  private postRealtime(target: RegisteredRealtimeHost, event: TaskRealtimeDeliveredEvent): boolean {
    if (this.hosts.get(target.hostId) !== target) return false;
    try {
      target.child.postMessage({ type: HostMessageTypes.TaskRealtimeDeliver, event });
      return true;
    } catch {
      // 一个已断开的观察端不能阻断其余广播，也不能把 run lease 卡在 flush 中。
      this.logger.warn("[task-realtime] event recipient unavailable", { hostId: target.hostId });
      return false;
    }
  }

  private deliverStreamBatch(batch: PendingStreamBatch, event: TaskStreamMirrorBatchEvent): void {
    for (const target of this.hosts.values()) {
      if (!target.workspaceKeys.has(batch.workspaceKey)) continue;
      this.postRealtime(target, {
        ...event,
        originHostId: batch.ownerHostId,
        deliveryPurpose: target.hostId === batch.ownerHostId ? "relay_owner" : "observer",
      });
    }
  }

  private rememberReplayBatch(
    batch: PendingStreamBatch,
    event: TaskStreamMirrorBatchEvent,
    bytes: number,
  ): void {
    if (batch.replayUnavailable) return;
    // 仅允许从 seq=1 重放。丢失前缀后尾部不能独立消费，保留水位即可。
    if (batch.replay.length >= STREAM_MIRROR_MAX_REPLAY_BATCHES ||
        batch.replayBytes + bytes > STREAM_MIRROR_MAX_REPLAY_BYTES) {
      batch.replayUnavailable = true;
      batch.replay.length = 0;
      batch.replayBytes = 0;
      return;
    }
    batch.replay.push(event);
    batch.replayBytes += bytes;
  }

  private replayVisibleRunsToHost(hostId: string, workspaceKeys: Iterable<string>): void {
    const host = this.hosts.get(hostId);
    if (!host) {
      return;
    }
    const visible = new Set(workspaceKeys);
    for (const batch of this.streamBatches.values()) {
      if (!visible.has(batch.workspaceKey)) {
        continue;
      }
      // register 和工作区新增是唯一入口；同名新进程、移除后重加都必须重新取水位。
      if (batch.replayUnavailable || batch.replay[0]?.fromSeq !== 1) {
        this.deliverSnapshotInvalidation(
          this.batchToLeaseLike(batch),
          batch.ownerHostId,
          "stream_mirror_gap",
          hostId,
          this.getReplaySnapshotWatermark(batch),
        );
        continue;
      }
      for (const event of batch.replay) {
        if (!this.postRealtime(host, {
          ...event,
          originHostId: batch.ownerHostId,
          deliveryPurpose: hostId === batch.ownerHostId ? "relay_owner" : "observer",
        })) break;
      }
    }
  }

  private batchToLeaseLike(batch: PendingStreamBatch): TaskRunLease {
    return {
      key: this.getLeaseKey(batch.workspaceKey, batch.taskId),
      workspaceKey: batch.workspaceKey,
      workspacePath: batch.workspacePath,
      workspaceIdentity: batch.workspaceIdentity,
      taskId: batch.taskId,
      runId: batch.runId,
      traceId: batch.traceId,
      ownerClientId: batch.ownerClientId,
      ownerDeviceLabel: batch.ownerDeviceLabel,
      ownerHostId: batch.ownerHostId,
      acquiredAt: Date.now(),
      updatedAt: Date.now(),
    };
  }

  private deliverSnapshotInvalidation(
    lease: TaskRunLease,
    originHostId: string,
    reason: "stream_mirror_owner_lost" | "stream_mirror_gap",
    onlyHostId?: string,
    streamWatermark?: TaskStreamWatermark,
  ): void {
    this.deliverRealtimeEvent(
      {
        type: "task_snapshot_invalidated",
        eventId: `${reason}-${lease.workspaceKey}-${lease.taskId}-${lease.runId}-${Date.now()}`,
        workspacePath: lease.workspacePath,
        workspaceIdentity: lease.workspaceIdentity,
        workspaceKey: lease.workspaceKey,
        reason,
        traceId: lease.traceId,
        createdAt: Date.now(),
        taskId: lease.taskId,
        ...(streamWatermark ? { streamWatermark } : {}),
        originHostId,
      },
      (target) => (onlyHostId ? target.hostId === onlyHostId : target.hostId !== originHostId),
    );
  }

  private getReplaySnapshotWatermark(batch: PendingStreamBatch): TaskStreamWatermark {
    return {
      runId: batch.runId,
      opSeq: batch.replay.at(-1)?.toSeq ?? Math.max(batch.nextOpSeq - 1, 0),
    };
  }

  private deliverRealtimeEvent(
    delivered: TaskRealtimeDeliveredEvent,
    shouldDeliver: (target: RegisteredRealtimeHost) => boolean,
  ): void {
    for (const target of this.hosts.values()) {
      if (!shouldDeliver(target) || !target.workspaceKeys.has(delivered.workspaceKey)) {
        continue;
      }
      this.postRealtime(target, delivered);
    }
  }

  private handleOwnerCommandRequest(
    requester: RegisteredRealtimeHost,
    command: TaskOwnerCommandRequest,
  ): void {
    // 在途请求先于目标复核去重，否则重投可能在租约释放后给原请求抢回一条失败回执。
    for (const pending of this.pendingOwnerCommands.values()) {
      if (pending.requesterHostId === requester.hostId && pending.commandRequestId === command.commandRequestId) return;
    }
    const lease = this.leases.get(this.getLeaseKey(command.workspaceKey, command.taskId));
    if (!lease) {
      this.postOwnerCommandResult(requester.hostId, {
        commandRequestId: command.commandRequestId,
        success: false,
        error: "No active task owner.",
        code: "NO_ACTIVE_TASK_OWNER",
      });
      return;
    }
    if (lease.runId !== command.runId) {
      this.postOwnerCommandResult(requester.hostId, {
        commandRequestId: command.commandRequestId,
        success: false,
        error: "Stale task owner command.",
        code: "STALE_TASK_OWNER_COMMAND",
      });
      return;
    }
    const owner = this.hosts.get(lease.ownerHostId);
    if (!owner) {
      this.postOwnerCommandResult(requester.hostId, {
        commandRequestId: command.commandRequestId,
        success: false,
        error: "No active task owner.",
        code: "NO_ACTIVE_TASK_OWNER",
      });
      return;
    }

    // 请求号属于发起端，物理投递使用独立关联号，隔离同号迟到 ACK。
    const routeId = randomUUID();
    const commandRequestId = command.commandRequestId;
    const fail = (error: string) => {
      const pending = this.pendingOwnerCommands.get(routeId);
      if (!pending) return;
      this.pendingOwnerCommands.delete(routeId);
      clearTimeout(pending.timeout);
      this.postOwnerCommandResult(requester.hostId, {
        commandRequestId, success: false, error, code: "OWNER_COMMAND_FAILED",
      });
    };
    this.pendingOwnerCommands.set(routeId, {
      commandRequestId,
      requesterHostId: requester.hostId,
      ownerHostId: owner.hostId,
      createdAt: Date.now(),
      timeout: setTimeout(() => fail("Owner command timed out; outcome unknown."), OWNER_COMMAND_TIMEOUT_MS),
    });
    try {
      owner.child.postMessage({
        type: HostMessageTypes.TaskOwnerCommandDeliver,
        command: { ...command, commandRequestId: routeId, requesterHostId: requester.hostId } satisfies TaskOwnerCommandDelivery,
      });
    } catch {
      fail("Could not deliver owner command.");
    }
  }

  private handleOwnerCommandResult(
    owner: RegisteredRealtimeHost,
    result: TaskOwnerCommandResult,
  ): void {
    const pending = this.pendingOwnerCommands.get(result.commandRequestId);
    if (!pending || pending.ownerHostId !== owner.hostId) {
      return;
    }
    clearTimeout(pending.timeout);
    this.pendingOwnerCommands.delete(result.commandRequestId);
    this.postOwnerCommandResult(pending.requesterHostId, {
      ...result, commandRequestId: pending.commandRequestId,
    });
  }

  private postOwnerCommandResult(hostId: string, result: TaskOwnerCommandResult): void {
    try {
      this.hosts.get(hostId)?.child.postMessage({ type: HostMessageTypes.TaskOwnerCommandResult, result });
    } catch {
      this.logger.warn("[task-realtime] owner command requester unavailable", { hostId });
    }
  }

  private handleSessionMessageSendRequested(
    source: RegisteredRealtimeHost,
    request: SessionMessageRequest,
  ): void {
    // 路由换代不能使原请求收到第二次投递或提前失败。
    for (const pending of this.pendingSessionMessageDeliveries.values()) {
      if (pending.sourceHostId === source.hostId && pending.request.requestId === request.requestId) return;
    }
    const targetHostId = this.sessionRoutes.get(request.toSessionId);
    if (!targetHostId) {
      this.postSessionMessageDeliveryResult(source.hostId, {
        error: `target session not found: ${request.toSessionId}`,
        messageId: request.messageId,
        requestId: request.requestId,
        sessionId: request.fromSessionId,
        status: "failed",
      });
      return;
    }

    const target = this.hosts.get(targetHostId);
    if (!target) {
      this.sessionRoutes.delete(request.toSessionId);
      this.postSessionMessageDeliveryResult(source.hostId, {
        error: `target host not found for session: ${request.toSessionId}`,
        messageId: request.messageId,
        requestId: request.requestId,
        sessionId: request.fromSessionId,
        status: "failed",
      });
      return;
    }

    // messageId 是业务去重键；转发只替换请求关联号，避免另一个窗口的同号请求劫持回执。
    const routeId = randomUUID();
    const fail = (error: string) => {
      const pending = this.pendingSessionMessageDeliveries.get(routeId);
      if (!pending) return;
      this.pendingSessionMessageDeliveries.delete(routeId);
      clearTimeout(pending.timeout);
      this.postSessionMessageDeliveryResult(source.hostId, {
        error, messageId: request.messageId, requestId: request.requestId,
        sessionId: request.fromSessionId, status: "failed",
      });
    };
    this.pendingSessionMessageDeliveries.set(routeId, {
      request,
      sourceHostId: source.hostId,
      targetHostId: target.hostId,
      timeout: setTimeout(() => fail("Session message delivery timed out; outcome unknown."),
        SESSION_MESSAGE_DELIVERY_TIMEOUT_MS),
    });
    try {
      target.child.postMessage({
        type: HostMessageTypes.SessionMessageDeliver,
        request: { ...request, requestId: routeId },
      });
    } catch {
      fail("Could not deliver session message.");
    }
  }

  private handleSessionMessageDeliverResult(
    target: RegisteredRealtimeHost,
    result: SessionMessageDeliveryResult,
  ): void {
    const pending = this.pendingSessionMessageDeliveries.get(result.requestId);
    if (!pending || pending.targetHostId !== target.hostId ||
        pending.request.messageId !== result.messageId || pending.request.fromSessionId !== result.sessionId) {
      return;
    }
    clearTimeout(pending.timeout);
    this.pendingSessionMessageDeliveries.delete(result.requestId);
    this.postSessionMessageDeliveryResult(pending.sourceHostId, {
      ...result, requestId: pending.request.requestId,
    });
  }

  private postSessionMessageDeliveryResult(
    hostId: string,
    result: SessionMessageDeliveryResult,
  ): void {
    try {
      this.hosts.get(hostId)?.child.postMessage({ type: HostMessageTypes.SessionMessageDeliveryResult, result });
    } catch {
      this.logger.warn("[task-realtime] session message sender unavailable", { hostId });
    }
  }

  private unregisterSessionRoutesForHost(hostId: string): void {
    for (const [sessionId, routeHostId] of this.sessionRoutes) {
      if (routeHostId === hostId) {
        this.sessionRoutes.delete(sessionId);
      }
    }
  }

  private takePendingFailuresForHost(hostId: string): () => void {
    const notifications: Array<() => void> = [];
    for (const [routeId, pending] of this.pendingSessionMessageDeliveries) {
      if (pending.sourceHostId !== hostId && pending.targetHostId !== hostId) continue;
      this.pendingSessionMessageDeliveries.delete(routeId);
      clearTimeout(pending.timeout);
      const source = this.hosts.get(pending.sourceHostId);
      if (!source) continue;
      notifications.push(() => {
        if (this.hosts.get(source.hostId) !== source) return;
        this.postSessionMessageDeliveryResult(source.hostId, {
          error: "Session message host exited; outcome unknown.",
          messageId: pending.request.messageId,
          requestId: pending.request.requestId,
          sessionId: pending.request.fromSessionId,
          status: "failed",
        });
      });
    }
    for (const [routeId, pending] of this.pendingOwnerCommands) {
      if (pending.ownerHostId !== hostId && pending.requesterHostId !== hostId) continue;
      this.pendingOwnerCommands.delete(routeId);
      clearTimeout(pending.timeout);
      const requester = this.hosts.get(pending.requesterHostId);
      if (!requester) continue;
      notifications.push(() => {
        if (this.hosts.get(requester.hostId) !== requester) return;
        this.postOwnerCommandResult(requester.hostId, {
          commandRequestId: pending.commandRequestId,
          success: false,
          error: "Owner command host exited; outcome unknown.",
          code: "OWNER_COMMAND_FAILED",
        });
      });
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

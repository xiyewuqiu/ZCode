import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { IZCodeAgentService } from "@zcode/services";
import {
  PROTOCOL_V4_LIMITS, TopicWireFrameAssembler, conversationSnapshotSchema, conversationTopic,
  conversationTopicWireCandidateSchema, createTopicFrameSchema, v4ConversationSubscribeResultSchema,
  type ConversationTopicWireCandidate,
} from "@zcode/shared/zcode-protocol-v4";
import {
  externalApiEventSchema,
  externalApiEventsSubscribeResultSchema,
  externalApiEventNotificationMessageSchema,
  type ZCodeSessionStateSnapshot,
  type ExternalApiWorkspaceTarget,
  EXTERNAL_API_EVENTS_SUBSCRIBE_DEFAULT_MAX_DURATION_MS,
  EXTERNAL_API_EVENTS_SUBSCRIBE_DEFAULT_MAX_EVENTS,
  EXTERNAL_API_EVENTS_SUBSCRIBE_DEFAULT_POLL_INTERVAL_MS,
  type ExternalApiEvent,
  type ExternalApiEventsSubscribeParams,
  type ExternalApiEventsSubscribeResult,
  type ExternalApiSubscriptionClosedMessage,
  type ExternalApiSubscriptionCloseReason,
} from "@zcode/shared";
import { ExternalApiRequestError } from "./errors.js";
import { assertSessionTarget, openExternalApiScope, waitForExternalResult, type ExternalApiScopeFactory } from "./connections.js";
import type { ExternalApiConnection, ExternalApiEventSink } from "./types.js";

type SessionTarget = ExternalApiWorkspaceTarget & { sessionId: string };
const MAX_RECOVERY_WINDOW = 4096;

function eventGap(afterSeq: number): ExternalApiRequestError {
  return new ExternalApiRequestError("event_gap", "Event cursor cannot be repaired; resume the session", { afterSeq });
}

/**
 * CLI readProtocolSessionEvents 的 limit 是 slice(-limit)，不是游标后的第一页。
 * 有界扩窗找回前序；超过能力或缺失 live-only 事件就明确报告缺口，不能把尾页当续页。
 */
export async function readExternalApiEventPage(
  service: Pick<IZCodeAgentService, "readSessionEvents">,
  target: SessionTarget,
  { afterSeq = 0, limit = DEFAULT_PAGE_LIMIT }: Partial<ExternalApiReadEventsRequest>,
  boundary?: {
    observer: ExternalApiObservation;
    eventSeq: number;
    deliveryKind?: string;
    identity: Awaited<ReturnType<IZCodeAgentService["getWorkspaceRuntimeIdentity"]>>;
  },
): Promise<ExternalApiEvent[]> {
  let window = limit;
  for (;;) {
    boundary?.observer.assertCurrent();
    const request = service.readSessionEvents({
      ...target, runtimePolicy: "existing-only", afterSeq, limit: window,
    });
    const batch = boundary ? await boundary.observer.wait(request) : await request;
    if (boundary) {
      // 观察通知可能晚于 RPC 返回。丢失退出通知或同路径 Worker 被换代时，
      // 旧游标不能直接消费新实例恰好连续的序号。这里只核对身份，不重读或迁移订阅。
      const { observer, identity } = boundary;
      observer.assertCurrent();
      const current = await observer.wait(observer.service.getWorkspaceRuntimeIdentity(target));
      observer.assertCurrent();
      if (current.workspaceKey !== identity.workspaceKey || current.identity !== identity.identity ||
          current.generation !== identity.generation) throw eventGap(afterSeq);
    }
    const candidates = batch.filter((event) => {
      if (event.sessionId !== target.sessionId) return false;
      if (!Number.isSafeInteger(event.seq) || event.seq < 0 ||
          (boundary && event.deliveryKind !== boundary.deliveryKind)) throw eventGap(afterSeq);
      return event.seq > afterSeq;
    }).sort((a, b) => a.seq - b.seq);
    // live-only 尾部也可能完全缺失，此时空页不等于已追平快照水位。
    if (!candidates.length && boundary && afterSeq < boundary.eventSeq) throw eventGap(afterSeq);
    const page: ExternalApiEvent[] = [];
    const ids = new Set<string>();
    let gap = false;
    for (const event of candidates) {
      const previous = page.at(-1);
      if (previous?.seq === event.seq) {
        if (previous.eventId !== event.eventId) throw eventGap(afterSeq);
        continue;
      }
      if (page.length === limit) break;
      if (event.seq !== (previous?.seq ?? afterSeq) + 1) {
        gap = true;
        break;
      }
      if (ids.has(event.eventId)) throw eventGap(afterSeq);
      ids.add(event.eventId);
      const { eventId, sessionId, seq, type, timestamp, turnId } = event;
      // 权限事件包含工具原参、授权规则，用户提问的回答也可能是凭据。分页和订阅
      // 共用这个出口：保留序号与关联键，不能靠删掉事件制造伪缺口，或绕过交互投影。
      let payload: unknown = event.payload;
      if (type === "permission.requested" || type === "permission.resolved" ||
          type === "userInput.requested" || type === "userInput.resolved") {
        const refs = payload && typeof payload === "object" ? payload : {};
        payload = {
          ...("requestId" in refs && typeof refs.requestId === "string" ? { requestId: refs.requestId } : {}),
          ...("toolCallId" in refs && typeof refs.toolCallId === "string" ? { toolCallId: refs.toolCallId } : {}),
        };
      }
      page.push(externalApiEventSchema.parse({ eventId, sessionId, seq, type, timestamp, turnId, payload }));
    }
    if (!gap) return page;
    if (batch.length < window || window >= MAX_RECOVERY_WINDOW) throw eventGap(afterSeq);
    window = Math.min(MAX_RECOVERY_WINDOW, window * 2);
  }
}

// 只解码本适配层真正使用的初始投影；绝不把完整内部快照交给外部客户端。
const ownerSnapshotSchema = conversationSnapshotSchema.pick({
  protocolVersion: true, sessionId: true, logEpoch: true, seq: true, revision: true,
  queue: true, pendingInteractions: true, runtimeInitialization: true,
});
const initialFrameSchema = createTopicFrameSchema(ownerSnapshotSchema, z.never());
type OwnerSnapshot = z.infer<typeof ownerSnapshotSchema>;

function collectInitialSnapshot() {
  const assembler = new TopicWireFrameAssembler(initialFrameSchema);
  const early: ConversationTopicWireCandidate[] = [];
  let bytes = 0;
  let route: { subscriptionId: string; logEpoch: string; sessionId: string } | undefined;
  let settled = false;
  let resolve!: (snapshot: OwnerSnapshot) => void;
  let reject!: (error: unknown) => void;
  const result = new Promise<OwnerSnapshot>((ok, fail) => { resolve = ok; reject = fail; });
  // 首帧可能早于订阅 RPC 返回；ACK 之前失败也必须由后续 wait 接住。
  void result.catch(() => undefined);
  const accept = (wire: ConversationTopicWireCandidate) => {
    if (settled || (route && route.subscriptionId !== wire.subscriptionId)) return;
    try {
      if (!route) {
        bytes += Buffer.byteLength(JSON.stringify(wire));
        if (early.length >= PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxFragments ||
            bytes > PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxStagedBytes) throw eventGap(0);
        early.push(wire);
        return;
      }
      const candidate = conversationTopicWireCandidateSchema.safeParse(wire);
      if (!candidate.success || candidate.data.deliveryKind !== "initial") throw eventGap(0);
      for (const event of assembler.accept(candidate.data)) {
        if (event.kind === "fault" || event.frame.payload.kind !== "snapshot") throw eventGap(0);
        const { snapshot } = event.frame.payload;
        if (snapshot.sessionId !== route.sessionId || snapshot.logEpoch !== route.logEpoch ||
            event.frame.fromSeq !== 0 || event.frame.toSeq !== snapshot.seq ||
            !Number.isSafeInteger(snapshot.seq) || snapshot.seq < 0 ||
            !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0 ||
            (snapshot.runtimeInitialization && snapshot.runtimeInitialization.status !== "ready")) throw eventGap(0);
        settled = true;
        resolve(snapshot);
      }
    } catch (error) {
      settled = true;
      reject(error);
    }
  };
  return {
    accept,
    bind(owned: NonNullable<typeof route>) {
      route = owned;
      for (const frame of early.splice(0)) accept(frame);
      return result;
    },
  };
}

interface ExternalApiObservation {
  service: IZCodeAgentService;
  logEpoch: string;
  initial?: OwnerSnapshot;
  wait<T>(task: Promise<T>): Promise<T>;
  assertCurrent(): void;
  watch(wake: () => void, invalidated: () => void): void;
  dispose(): Promise<void>;
}

export async function readExternalApiWatermark(
  observer: ExternalApiObservation,
  target: SessionTarget,
  { afterSeq = 0, eventEpoch }: { afterSeq?: number; eventEpoch?: string } = {},
  messageLimit = 1,
) {
  observer.assertCurrent();
  const [identity, snapshot] = await observer.wait(Promise.all([
    observer.service.getWorkspaceRuntimeIdentity(target),
    observer.service.readSession({ ...target, runtimePolicy: "existing-only", messageLimit }),
  ]));
  observer.assertCurrent();
  assertSessionTarget(target, snapshot.session, target.sessionId);
  const { eventSeq, deliveryKind }: ZCodeSessionStateSnapshot["runtime"] = snapshot.runtime;
  if (identity.workspaceKey !== (target.workspaceIdentity?.trim() || target.workspacePath) ||
      !identity.identity?.trim() || !Number.isSafeInteger(identity.generation) || identity.generation < 0 ||
      snapshot.projection.sessionId !== target.sessionId || !Number.isSafeInteger(eventSeq) || afterSeq > eventSeq) {
    throw eventGap(afterSeq);
  }
  // 仅作不可混用的游标标签，不作授权；绝不把内部订阅序号当成事件序号。
  const epoch = createHash("sha256").update(JSON.stringify([
    identity.workspaceKey, target.remoteSessionId, target.sessionId, identity.identity,
    identity.generation, observer.logEpoch, deliveryKind,
  ])).digest("hex");
  if (eventEpoch !== undefined && epoch !== eventEpoch) throw eventGap(afterSeq);
  return { snapshot, eventEpoch: epoch, boundary: { observer, identity, eventSeq, deliveryKind } };
}

/** V4 只负责冷挂接、代际和唤醒，不能把其投影帧序号拼进 session/events 水位。 */
export async function openExternalApiObservation(
  createScope: ExternalApiScopeFactory,
  connection: ExternalApiConnection,
  target: SessionTarget,
  signal?: AbortSignal,
  // 生产读、恢复和订阅都要等到首帧。只有 ACK 不能证明 CLI 已发布该代会话快照。
  readInitial = true,
  liveOnly = false,
): Promise<ExternalApiObservation> {
  const lifetime = new AbortController();
  const active = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
  const wait = <T>(task: Promise<T>) => waitForExternalResult(task, active);
  const key = target.workspaceIdentity?.trim() || target.workspacePath;
  const topic = conversationTopic(target.sessionId);
  const listeners: Array<{ dispose(): void }> = [];
  let scope: Awaited<ReturnType<typeof openExternalApiScope>> | undefined;
  let disposed = false;
  let generation: number | undefined;
  let onInvalidate: (() => void) | undefined;
  let onWake: (() => void) | undefined;
  const invalidate = () => {
    if (active.aborted) return;
    lifetime.abort(eventGap(0));
    onInvalidate?.();
  };
  const assertCurrent = () => active.throwIfAborted();
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    onInvalidate = onWake = undefined;
    lifetime.abort();
    // 单个监听器清理异常不能阻断其余监听器及 facade 释放，尤其是挂接中止后的迟到 ACK。
    for (const listener of listeners.splice(0)) {
      try {
        listener.dispose();
      } catch {
        process.emitWarning("External API observation listener cleanup failed");
      }
    }
    // facade 也负责迟到 ACK 的 owned 清理，不以裸 subscriptionId 退订其他端。
    await scope?.dispose();
  };
  const timer = setTimeout(invalidate, PROTOCOL_V4_LIMITS.logicalFrameAssemblyTimeoutMs);
  timer.unref?.();
  try {
    scope = await openExternalApiScope(createScope, connection, active,
      liveOnly ? { ...target, runtimePolicy: "existing-only" } : target);
    const { service } = scope;
    assertCurrent();
    if (!service.onAgentRuntimeLifecycle) throw new Error("Missing runtime lifecycle");
    listeners.push(service.onAgentRuntimeLifecycle((event) => {
      if (event.workspaceKey === key && event.state === "unavailable") invalidate();
    }));
    listeners.push(service.onDynamicSessionLifecycle(target)((snapshot) => {
      if (snapshot.sessionId !== target.sessionId) return;
      if (snapshot.state === "stopping" || snapshot.state === "faulted" || snapshot.state === "unloaded" ||
          (generation !== undefined && snapshot.generation !== generation)) invalidate();
      if (snapshot.state === "ready") generation = snapshot.generation;
    }));
    if (liveOnly) {
      // subscribe 可冷启会话。迟到的审批不能靠这条读路径重新建立控制归属；
      // 先确认原 CLI 仍认识该会话，真正的 pending 项仍只认随后的 V4 首帧和 broker。
      assertCurrent();
      const current = await wait(service.readSession({ ...target, runtimePolicy: "existing-only", messageLimit: 1 }));
      assertCurrent();
      assertSessionTarget(target, current.session, target.sessionId);
      if (current.projection.sessionId !== target.sessionId) throw eventGap(0);
    }
    let collector = readInitial ? collectInitialSnapshot() : undefined;
    let subscriptionId: string | undefined;
    listeners.push(service.onDynamicConversationFrame(target)((frame) => {
      if (active.aborted || frame.topic !== topic) return;
      if (collector) collector.accept(frame);
      else if (subscriptionId && frame.subscriptionId === subscriptionId) onWake?.();
    }));
    assertCurrent();
    const reply = await wait(service.subscribeConversationV4({ ...target, visibility: "background" }));
    const { ack } = v4ConversationSubscribeResultSchema.parse(reply);
    if (ack.mode !== "snapshot" || !ack.subscriptionId.trim() || !ack.logEpoch.trim()) throw eventGap(0);
    subscriptionId = ack.subscriptionId;
    const initial = collector ? await wait(collector.bind({ ...ack, sessionId: target.sessionId })) : undefined;
    collector = undefined;
    assertCurrent();
    return {
      service, dispose, assertCurrent, wait, initial, logEpoch: ack.logEpoch,
      watch(wake, invalidated) {
        assertCurrent();
        onInvalidate = invalidated;
        onWake = wake;
      },
    };
  } catch (error) {
    await dispose();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** 单次轮询读取参数：afterSeq 为游标水位（只取 seq > afterSeq），limit 有界。 */
export interface ExternalApiReadEventsRequest {
  afterSeq: number;
  limit: number;
}

export type ExternalApiReadEvents = (
  request: ExternalApiReadEventsRequest,
) => Promise<ExternalApiEvent[]>;

export interface ExternalApiSubscriptionManagerOptions {
  now?: () => number;
  createSubscriptionId?: () => string;
}

export interface ExternalApiSubscribeInput {
  connectionId: string;
  params: ExternalApiEventsSubscribeParams;
  sink: ExternalApiEventSink;
  observer?: ExternalApiObservation;
  /** 薄委托到 IZCodeAgentService.readSessionEvents；管理器不持有事件状态副本。 */
  readEvents: ExternalApiReadEvents;
}

export interface ExternalApiSubscriptionManager {
  /** 由管理器持有；可选以兼容已有的嵌入端实现。 */
  readonly disposed?: boolean;
  subscribe(input: ExternalApiSubscribeInput): ExternalApiEventsSubscribeResult;
  unsubscribe(input: { connectionId: string; subscriptionId: string }): boolean;
  cancelByOwner(ownerId: string): void;
  cancelByConnection(connectionId: string): void;
  size(): number;
  dispose(): void;
}

interface SubscriptionState {
  readonly id: string;
  readonly connectionId: string;
  readonly ownerId: string;
  readonly sessionId: string;
  readonly sink: ExternalApiEventSink;
  readonly observer?: ExternalApiObservation;
  /** 大小不超过 maxEvents，只记已写入的身份，不缓存帧。 */
  readonly seen: Set<string>;
  reading: boolean;
  pending: boolean;
  started: boolean;
  readonly readEvents: ExternalApiReadEvents;
  readonly intervalMs: number;
  readonly maxEvents: number;
  readonly maxDurationMs: number;
  readonly deadlineAt: number;
  /** 每个轮询最多读取条数，沿用 events/read 的 limit 语义。 */
  readonly pageLimit: number;
  cursor: number;
  delivered: number;
  closing: boolean;
  closed: boolean;
  writing?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  deadlineTimer?: ReturnType<typeof setTimeout>;
  abortListener?: () => void;
}

const DEFAULT_PAGE_LIMIT = 100;

function errorMessage(error: unknown): string {
  return error instanceof ExternalApiRequestError && error.code === "event_gap"
    ? "event_gap" : "Event source unavailable";
}

/**
 * 有界轮询式事件订阅管理器（HTTP SSE 与 stdio 共享同一语义）。
 *
 * 生命周期与背压：
 * - 每个订阅一次只跑一个定时轮询循环；上一轮 emit 全部完成后才安排下一轮，不积攒内存队列；
 * - cursor 单调推进（只取 seq > cursor），最多推 maxEvents 条，最长存活 maxDurationMs；
 * - 达到上限/时长/轮询失败时发送 external-subscription-closed（若传输仍可写）；
 * - sink.signal abort（连接/流关闭）或 dispose 时静默清理，不再尝试写回；
 * - 不缓存事件，不复制会话事件日志，所有数据都来自 readEvents（readSessionEvents）。
 */
export function createExternalApiSubscriptionManager(
  options: ExternalApiSubscriptionManagerOptions = {},
): ExternalApiSubscriptionManager {
  const now = options.now ?? Date.now;
  const createSubscriptionId =
    options.createSubscriptionId ?? (() => `sub_${randomUUID()}`);
  const subscriptions = new Map<string, SubscriptionState>();
  let disposed = false;

  const removeAbortListener = (state: SubscriptionState): void => {
    if (state.abortListener && state.sink.signal) {
      state.sink.signal.removeEventListener("abort", state.abortListener);
    }
    state.abortListener = undefined;
  };

  const stopReading = (state: SubscriptionState): void => {
    if (state.closing) return;
    state.closing = true;
    clearTimeout(state.timer);
    clearTimeout(state.deadlineTimer);
    state.timer = state.deadlineTimer = undefined;
    void state.observer?.dispose().catch(() => {
      process.emitWarning("External API observation cleanup failed");
    });
  };

  const cleanup = (state: SubscriptionState): void => {
    if (state.closed) return;
    state.closed = true;
    stopReading(state);
    removeAbortListener(state);
    if (subscriptions.get(state.id) === state) subscriptions.delete(state.id);
  };

  const terminateQuietly = (state: SubscriptionState): void => {
    if (state.closed) return;
    cleanup(state);
    state.sink.close?.();
  };

  const closeWithFrame = async (
    state: SubscriptionState,
    reason: ExternalApiSubscriptionCloseReason,
    message?: string,
  ): Promise<void> => {
    if (state.closing) return;
    // 立即停止轮询和释放 owner，但在响应/上一帧仍有背压时保留可取消的记录。
    // 过早从表中移除会让退订落空，甚至在 ID 重用后写出旧订阅的末帧。
    stopReading(state);
    const frame: ExternalApiSubscriptionClosedMessage = {
      type: "external-subscription-closed",
      subscriptionId: state.id,
      reason,
      ...(message !== undefined ? { message: message.slice(0, 1024) } : {}),
    };
    try {
      await state.sink.ready;
      await state.writing;
      if (state.closed || state.sink.signal?.aborted) return;
      await state.sink.emit(frame);
    } catch {
      terminateQuietly(state);
    } finally {
      cleanup(state);
    }
  };

  const scheduleNext = (state: SubscriptionState, delayMs: number): void => {
    if (state.closing) return;
    if (state.timer !== undefined) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      state.timer = undefined;
      state.reading = true;
      state.pending = false;
      void poll(state);
    }, delayMs);
    state.timer.unref?.();
  };

  const wake = (state: SubscriptionState): void => {
    if (state.closing || state.pending) return;
    state.pending = true;
    // 背压期间只合并一个唤醒，不能并发读两次同一水位。
    if (state.started && !state.reading) scheduleNext(state, 0);
  };

  const poll = async (state: SubscriptionState): Promise<void> => {
    if (state.closing) return;
    if (now() >= state.deadlineAt) {
      await closeWithFrame(state, "max_duration");
      return;
    }
    const remaining = state.maxEvents - state.delivered;
    if (remaining <= 0) {
      await closeWithFrame(state, "max_events");
      return;
    }

    let events: ExternalApiEvent[];
    try {
      events = await state.readEvents({
        afterSeq: state.cursor,
        limit: Math.min(state.pageLimit, remaining),
      });
    } catch (error) {
      if (state.closing) return;
      await closeWithFrame(state, "poll_failed", errorMessage(error));
      return;
    }
    if (state.closing) return;

    // 服务端已按 afterSeq 过滤，这里再按 seq 排序与水位过滤一次，避免乱序/重复推送。
    const ordered = [...events].sort((left, right) => left.seq - right.seq);
    for (const event of ordered) {
      if (state.closing) return;
      if (event.sessionId !== state.sessionId) continue;
      if (event.seq <= state.cursor) continue;
      if (state.delivered >= state.maxEvents) break;
      if (state.seen.has(event.eventId) || event.seq !== state.cursor + 1) {
        await closeWithFrame(state, "poll_failed", "event_gap");
        return;
      }
      const parsed = externalApiEventNotificationMessageSchema.safeParse({
        type: "external-event", subscriptionId: state.id, event,
      });
      if (!parsed.success) {
        await closeWithFrame(state, "poll_failed", "Invalid event");
        return;
      }
      try {
        state.writing = Promise.resolve(state.sink.emit(parsed.data));
        await state.writing;
        if (state.closing) return;
        // 背压解除且 observer 仍有效才推进，写失败不冒充已消费。
        state.cursor = event.seq;
        state.seen.add(event.eventId);
        state.delivered += 1;
      } catch {
        terminateQuietly(state);
        return;
      } finally {
        state.writing = undefined;
      }
    }
    if (state.closing) return;
    if (state.delivered >= state.maxEvents) {
      await closeWithFrame(state, "max_events");
      return;
    }
    if (now() >= state.deadlineAt) {
      await closeWithFrame(state, "max_duration");
      return;
    }
    state.reading = false;
    // 已读满时下一页仍可能有积压，不等下一次通知。
    scheduleNext(state, state.pending || events.length >= state.pageLimit ? 0 : state.intervalMs);
  };

  return {
    get disposed() {
      return disposed;
    },
    subscribe(input) {
      if (disposed || input.sink.signal?.aborted) {
        throw ExternalApiRequestError.invalidRequest(
          "Cannot subscribe events after the event stream has closed",
        );
      }
      const id = externalApiEventsSubscribeResultSchema.shape.subscriptionId.parse(createSubscriptionId());
      if (subscriptions.has(id)) {
        throw ExternalApiRequestError.invalidRequest(
          `Duplicate event subscription id: ${id}`,
          { subscriptionId: id },
        );
      }
      const intervalMs =
        input.params.pollIntervalMs ?? EXTERNAL_API_EVENTS_SUBSCRIBE_DEFAULT_POLL_INTERVAL_MS;
      const maxEvents =
        input.params.maxEvents ?? EXTERNAL_API_EVENTS_SUBSCRIBE_DEFAULT_MAX_EVENTS;
      const maxDurationMs =
        input.params.maxDurationMs ?? EXTERNAL_API_EVENTS_SUBSCRIBE_DEFAULT_MAX_DURATION_MS;
      const cursor = input.params.afterSeq ?? 0;
      const state: SubscriptionState = {
        id,
        connectionId: input.connectionId,
        ownerId: input.sink.ownerId,
        sessionId: input.params.sessionId,
        sink: input.sink,
        observer: input.observer,
        seen: new Set(),
        started: false,
        pending: false,
        reading: false,
        readEvents: input.readEvents,
        intervalMs,
        maxEvents,
        maxDurationMs,
        deadlineAt: now() + maxDurationMs,
        pageLimit: input.params.limit ?? DEFAULT_PAGE_LIMIT,
        cursor,
        delivered: 0,
        closing: false,
        closed: false,
      };
      subscriptions.set(id, state);

      if (input.sink.signal) {
        const abortListener = () => {
          terminateQuietly(state);
        };
        state.abortListener = abortListener;
        input.sink.signal.addEventListener("abort", abortListener, { once: true });
      }
      // 绝对时长兜底：即使轮询间隔很长/一直在等背压，也要按时结束订阅。
      state.deadlineTimer = setTimeout(() => {
        state.deadlineTimer = undefined;
        if (!state.closed) void closeWithFrame(state, "max_duration");
      }, maxDurationMs);
      state.deadlineTimer.unref?.();

      try {
        state.observer?.watch(
          () => wake(state),
          () => void closeWithFrame(state, "poll_failed", "event_gap"),
        );
      } catch (error) {
        cleanup(state);
        throw error;
      }
      // 先挂监听，再等 transport 写回创建结果，最后补读挂接期间的事件。
      void Promise.resolve(state.sink.ready).then(() => {
        if (state.closing) return;
        state.started = true;
        scheduleNext(state, state.observer ? 0 : intervalMs);
      }, () => terminateQuietly(state));

      return {
        subscriptionId: id,
        sessionId: state.sessionId,
        afterSeq: cursor,
        pollIntervalMs: intervalMs,
        maxEvents,
        maxDurationMs,
      };
    },

    unsubscribe(input) {
      const state = subscriptions.get(input.subscriptionId);
      if (!state || state.connectionId !== input.connectionId) return false;
      terminateQuietly(state);
      return true;
    },

    cancelByOwner(ownerId) {
      for (const state of [...subscriptions.values()]) {
        if (state.ownerId === ownerId) terminateQuietly(state);
      }
    },

    cancelByConnection(connectionId) {
      for (const state of [...subscriptions.values()]) {
        if (state.connectionId === connectionId) terminateQuietly(state);
      }
    },

    size() {
      return subscriptions.size;
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      for (const state of [...subscriptions.values()]) terminateQuietly(state);
    },
  };
}

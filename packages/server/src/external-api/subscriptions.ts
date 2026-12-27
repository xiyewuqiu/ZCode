import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { IZCodeAgentService } from "@zcode/services";
import {
  PROTOCOL_V4_LIMITS, TopicWireFrameAssembler, conversationSnapshotSchema, conversationTopic,
  conversationTopicWireCandidateSchema, createTopicFrameSchema, opaqueProtocolIdSchema, v4ConversationSubscribeResultSchema,
  type ConversationTopicWireCandidate,
} from "@zcode/shared/zcode-protocol-v4";
import {
  externalApiEventSchema,
  externalApiEventsSubscribeResultSchema,
  externalApiEventNotificationMessageSchema,
  externalApiSessionsStopParamsSchema,
  zcodeModelStreamingKindSchema,
  zcodeTurnStartedEventPayloadSchema,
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
type RuntimeIdentity = Awaited<ReturnType<IZCodeAgentService["getWorkspaceRuntimeIdentity"]>>;
const MAX_RECOVERY_WINDOW = 4096;

function eventGap(afterSeq: number): ExternalApiRequestError {
  return new ExternalApiRequestError("event_gap", "Event cursor cannot be repaired; resume the session", { afterSeq });
}

// 修复原因（2026-12-27）：AskUserQuestion 的问题还会进入 scheduled.input 和模型工具分片，
// 回答会进入 result.content。结果与分片常无工具名，续读也可能从中途开始，必须逐帧白名单投影。
const ref = z.string().optional();
const interactionRefs = z.object({ requestId: ref, toolCallId: ref });
const toolRefs = { toolCallId: ref, toolName: ref, assistantMessageId: ref };
const toolUpdate = z.object({
  ...toolRefs, parentToolCallId: ref, childToolCallId: ref,
  kind: z.enum(["scheduled", "started", "progress", "result", "error", "raw"]).optional().catch(undefined),
});
const toolBatch = z.object({
  kind: z.literal("batch"), toolCallIds: z.array(z.string()).optional(),
  successCount: z.number().int().nonnegative().optional(), errorCount: z.number().int().nonnegative().optional(),
});
const modelStream = z.object({
  ...toolRefs, kind: zcodeModelStreamingKindSchema.optional().catch(undefined), partId: ref,
  done: z.boolean().optional(), providerExecuted: z.boolean().optional(),
});
const toolMessage = z.object({
  content: z.string().optional(), type: ref, toolCalls: z.array(z.object({ id: ref, name: ref })),
});
const toolPart = z.object({
  type: z.literal("tool"), sessionId: ref, messageId: ref, partId: ref, callId: ref, tool: ref,
});
const toolPartDelta = z.object({ messageId: ref, partId: ref, field: z.enum(["input", "output"]) });
const turnStarted = zcodeTurnStartedEventPayloadSchema.pick({
  turnNumber: true, input: true, inputVisibility: true,
}).strip();

function eventFields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function publicEventPayload(type: string, payload: unknown): unknown {
  const fields = eventFields(payload);
  switch (type) {
    case "permission.requested":
    case "permission.resolved":
    case "userInput.requested":
    case "userInput.resolved":
      return interactionRefs.safeParse(fields).data ?? {};
    case "tool.updated":
      return (fields.kind === "batch" ? toolBatch : toolUpdate).safeParse(fields).data ?? {};
    case "model.streaming": {
      const stream = modelStream.safeParse(fields).data;
      if (!stream) return {};
      const text = stream.kind === "text_delta" || stream.kind === "reasoning_delta";
      return text && typeof fields.delta === "string" ? { ...stream, delta: fields.delta } : stream;
    }
    case "turn.started": {
      // 修复原因（2026-12-27）：分页和推送都需保留原执行 ID，不能 trim 后改停其他轮，也不能透出模型专用输入。
      const turn = turnStarted.safeParse(fields).data;
      if (!turn) return {};
      const target = externalApiSessionsStopParamsSchema.shape.expectedForegroundExecutionId.safeParse(fields.foregroundExecutionId);
      return {
        turnNumber: turn.turnNumber,
        ...(turn.inputVisibility !== "model-only" ? { input: turn.input } : {}),
        ...(target.success ? { foregroundExecutionId: target.data } : {}),
      };
    }
    // 修复原因（2026-12-27）：旧协议还允许在消息和工具分片中携带同一调用的 input/output 副本。
    case "message.upserted":
      if (fields.toolCalls !== undefined) return toolMessage.safeParse(fields).data ?? {};
      break;
    case "part.started":
    case "part.upserted": {
      const part = eventFields(fields.part);
      if (part.type === "tool") return { part: toolPart.safeParse(part).data ?? {} };
      break;
    }
    case "part.delta":
      if (fields.field === "input" || fields.field === "output") return toolPartDelta.safeParse(fields).data ?? {};
      break;
  }
  // 修复原因（2026-12-27）：外部事件类型允许向前兼容新增值，未知类型的原始 payload 可能含内部凭据、路径或运行时对象；白名单未命中时必须 fail-closed。
  return {};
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
  },
  signal?: AbortSignal,
): Promise<ExternalApiEvent[]> {
  let window = limit;
  for (;;) {
    boundary?.observer.assertCurrent();
    const request = service.readSessionEvents({
      ...target, runtimePolicy: "existing-only", afterSeq, limit: window,
    });
    const batch = boundary
      ? await boundary.observer.wait(request)
      : await waitForExternalResult(request, signal);
    if (boundary) await boundary.observer.verifyRuntime(afterSeq);
    const candidates = batch.filter((event) => {
      // 修复原因（2026-12-27）：错误 session 的回包不能静默丢弃，否则可能把跨会话事实伪装成连续事件页。
      if (event.sessionId !== target.sessionId) throw new ExternalApiRequestError("invalid_response", "Event session mismatch");
      if (!Number.isSafeInteger(event.seq) || event.seq < 0 || !opaqueProtocolIdSchema.safeParse(event.eventId).success ||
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
      // 先以外部 schema 确定最终类型，再投影载荷；保留原序号，不回写 owner 的事件对象。
      const projected = externalApiEventSchema.parse({ eventId, sessionId, seq, type, timestamp, turnId });
      projected.payload = publicEventPayload(projected.type, event.payload);
      page.push(projected);
    }
    // 修复原因（2026-12-27）：非空短页也可能缺失已知尾部；只有用满请求页或追平已知水位才能交付。
    if (boundary && page.length < limit && (page.at(-1)?.seq ?? afterSeq) < boundary.eventSeq) gap = true;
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

function collectInitialSnapshot(afterSeq: number) {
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
            bytes > PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxStagedBytes) throw eventGap(afterSeq);
        early.push(wire);
        return;
      }
      const candidate = conversationTopicWireCandidateSchema.safeParse(wire);
      if (!candidate.success || candidate.data.deliveryKind !== "initial") throw eventGap(afterSeq);
      for (const event of assembler.accept(candidate.data)) {
        if (event.kind === "fault" || event.frame.payload.kind !== "snapshot") throw eventGap(afterSeq);
        const { snapshot } = event.frame.payload;
        if (snapshot.sessionId !== route.sessionId || snapshot.logEpoch !== route.logEpoch ||
            event.frame.fromSeq !== 0 || event.frame.toSeq !== snapshot.seq ||
            !Number.isSafeInteger(snapshot.seq) || snapshot.seq < 0 ||
            !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0 ||
            (snapshot.runtimeInitialization && snapshot.runtimeInitialization.status !== "ready")) throw eventGap(afterSeq);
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
  initial: OwnerSnapshot;
  wait<T>(task: Promise<T>): Promise<T>;
  verifyRuntime(afterSeq?: number): Promise<RuntimeIdentity | undefined>;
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
  const snapshot = await observer.wait(
    observer.service.readSession({ ...target, runtimePolicy: "existing-only", messageLimit }),
  );
  // 修复原因（2026-12-27）：并行取身份和快照可把先返回的旧代身份配到新代快照，必须在读取后复核。
  const identity = await observer.verifyRuntime(afterSeq);
  observer.assertCurrent();
  assertSessionTarget(target, snapshot.session, target.sessionId);
  const { eventSeq, deliveryKind }: ZCodeSessionStateSnapshot["runtime"] = snapshot.runtime;
  if (!identity || snapshot.projection.sessionId !== target.sessionId || !Number.isSafeInteger(eventSeq) || afterSeq > eventSeq) {
    throw eventGap(afterSeq);
  }
  // 仅作不可混用的游标标签，不作授权；绝不把内部订阅序号当成事件序号。
  const epoch = createHash("sha256").update(JSON.stringify([
    identity.workspaceKey, target.remoteSessionId, target.sessionId, identity.identity,
    identity.generation, observer.logEpoch, deliveryKind,
  ])).digest("hex");
  if (eventEpoch !== undefined && epoch !== eventEpoch) throw eventGap(afterSeq);
  return { snapshot, eventEpoch: epoch, boundary: { observer, eventSeq, deliveryKind } };
}

/** V4 只负责冷挂接、代际和唤醒，不能把其投影帧序号拼进 session/events 水位。 */
export async function openExternalApiObservation(
  createScope: ExternalApiScopeFactory,
  connection: ExternalApiConnection,
  target: SessionTarget,
  signal?: AbortSignal,
  { liveOnly = false, afterSeq = 0 }: { liveOnly?: boolean; afterSeq?: number } = {},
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
    lifetime.abort(eventGap(afterSeq));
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
    // 修复原因（2026-12-27）：仅凭订阅返回后的身份无法发现 ACK 在途时换代。listSessions 已打开只读载体，
    // 此处只取现存实例的标识；观察者不启动、不保活、不接管运行时，也不以同路径的新实例补位。
    let observed: RuntimeIdentity | undefined;
    const sameRuntime = (identity: RuntimeIdentity) => observed && identity.workspaceKey === observed.workspaceKey &&
      identity.identity === observed.identity && identity.generation === observed.generation;
    const verifyRuntime = async (cursor = afterSeq) => {
      assertCurrent();
      if (!observed) return undefined; // 仅裁剪过的嵌入端可缺少该端口，不能提供代际恢复。
      // 修复原因（2026-12-27）：原实例退出后 existing-only 查身份会拒绝；此时无法证明仍同代，不能交付旧页。
      let current: RuntimeIdentity;
      try {
        current = await wait(service.getWorkspaceRuntimeIdentity(target));
      } catch {
        assertCurrent(); // 客户端取消仍按取消收口，不再写缺口帧。
        throw eventGap(cursor);
      }
      assertCurrent();
      if (!sameRuntime(current)) throw eventGap(cursor);
      return observed;
    };
    listeners.push(service.onAgentRuntimeLifecycle((event) => {
      // 修复原因（2026-12-27）：远程 workspace 的同一 identity 可能挂在多个连接句柄上，缺失或不同的
      // remoteSessionId 也不能唤醒当前观察者，否则旧连接的 frame 会进入新连接的事件循环。
      if (event.workspaceKey !== key || event.remoteSessionId !== target.remoteSessionId) return;
      if (event.state === "unavailable" || (observed && !sameRuntime(event.runtimeIdentity))) invalidate();
    }));
    listeners.push(service.onDynamicSessionLifecycle(target)((snapshot) => {
      if (snapshot.sessionId !== target.sessionId) return;
      if (snapshot.state === "stopping" || snapshot.state === "faulted" || snapshot.state === "unloaded" ||
          (generation !== undefined && snapshot.generation !== generation)) invalidate();
      if (snapshot.state === "ready") generation = snapshot.generation;
    }));
    if (typeof service.getWorkspaceRuntimeIdentity === "function") {
      assertCurrent();
      const identity = await wait(service.getWorkspaceRuntimeIdentity(target));
      assertCurrent();
      if (identity.workspaceKey !== key || !identity.identity?.trim() ||
          !Number.isSafeInteger(identity.generation) || identity.generation < 0) throw eventGap(afterSeq);
      observed = { ...identity };
    }
    if (liveOnly) {
      // subscribe 可冷启会话。迟到的审批不能靠这条读路径重新建立控制归属；
      // 先确认原 CLI 仍认识该会话，真正的 pending 项仍只认随后的 V4 首帧和 broker。
      assertCurrent();
      const current = await wait(service.readSession({ ...target, runtimePolicy: "existing-only", messageLimit: 1 }));
      assertCurrent();
      assertSessionTarget(target, current.session, target.sessionId);
      if (current.projection.sessionId !== target.sessionId) throw eventGap(afterSeq);
      await verifyRuntime();
    }
    // 修复原因（2026-12-27）：ACK 只是路由保留，任何观察都必须等到同路由的 initial，不能选择跳过。
    let collector: ReturnType<typeof collectInitialSnapshot> | undefined = collectInitialSnapshot(afterSeq);
    let subscriptionId: string | undefined;
    listeners.push(service.onDynamicConversationFrame(target)((frame) => {
      if (active.aborted || frame.topic !== topic) return;
      if (collector) collector.accept(frame);
      else if (subscriptionId && frame.subscriptionId === subscriptionId) onWake?.();
    }));
    assertCurrent();
    const reply = await wait(service.subscribeConversationV4({ ...target, visibility: "background" }));
    const parsed = v4ConversationSubscribeResultSchema.safeParse(reply);
    if (!parsed.success || parsed.data.ack.mode !== "snapshot") throw eventGap(afterSeq);
    const { ack } = parsed.data;
    subscriptionId = ack.subscriptionId;
    const initial = await wait(collector.bind({ ...ack, sessionId: target.sessionId }));
    collector = undefined;
    await verifyRuntime();
    assertCurrent();
    return {
      service, dispose, assertCurrent, wait, verifyRuntime, initial, logEpoch: ack.logEpoch,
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
  closeFrame?: Promise<void>;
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

  const closeWithFrame = (
    state: SubscriptionState,
    reason: ExternalApiSubscriptionCloseReason,
    message?: string,
  ): Promise<void> => {
    if (state.closed) return Promise.resolve();
    if (state.closeFrame) return state.closeFrame;
    // 修复原因（2026-12-27）：stopReading 会先标记 closing，旧实现随后用同一标记直接 return，导致
    // max_events/max_duration/poll_failed 永远不发关闭帧；单独记录 closeFrame，既停读又保证末帧只发一次。
    // 立即停止轮询和释放 owner，但在响应/上一帧仍有背压时保留可取消的记录。
    // 过早从表中移除会让退订落空，甚至在 ID 重用后写出旧订阅的末帧。
    stopReading(state);
    const frame: ExternalApiSubscriptionClosedMessage = {
      type: "external-subscription-closed",
      subscriptionId: state.id,
      reason,
      ...(message !== undefined ? { message: message.slice(0, 1024) } : {}),
    };
    const closing = (async (): Promise<void> => {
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
    })();
    state.closeFrame = closing;
    return closing;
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
      // 修复原因（2026-12-27）：慢读取或背压解除时微任务会抢在 deadline timer 前运行，不能再启动过期写回。
      if (now() >= state.deadlineAt) {
        await closeWithFrame(state, "max_duration");
        return;
      }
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

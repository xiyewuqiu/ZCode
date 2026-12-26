import { randomUUID } from "node:crypto";
import {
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
import type { ExternalApiEventSink, ExternalApiSubscriptionFrame } from "./types.js";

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
  /** 薄委托到 IZCodeAgentService.readSessionEvents；管理器不持有事件状态副本。 */
  readEvents: ExternalApiReadEvents;
}

export interface ExternalApiSubscriptionManager {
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
  readonly readEvents: ExternalApiReadEvents;
  readonly intervalMs: number;
  readonly maxEvents: number;
  readonly maxDurationMs: number;
  readonly deadlineAt: number;
  /** 每个轮询最多读取条数，沿用 events/read 的 limit 语义。 */
  readonly pageLimit: number;
  cursor: number;
  delivered: number;
  closed: boolean;
  timer?: ReturnType<typeof setTimeout>;
  deadlineTimer?: ReturnType<typeof setTimeout>;
  abortListener?: () => void;
}

const DEFAULT_PAGE_LIMIT = 100;

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message.slice(0, 1024);
  return "External API event subscription poll failed";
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

  const removeAbortListener = (state: SubscriptionState): void => {
    if (state.abortListener && state.sink.signal) {
      state.sink.signal.removeEventListener("abort", state.abortListener);
    }
    state.abortListener = undefined;
  };

  const cleanup = (state: SubscriptionState): void => {
    if (state.closed) return;
    state.closed = true;
    if (state.timer !== undefined) {
      clearTimeout(state.timer);
      state.timer = undefined;
    }
    if (state.deadlineTimer !== undefined) {
      clearTimeout(state.deadlineTimer);
      state.deadlineTimer = undefined;
    }
    removeAbortListener(state);
    // 只删除自己的记录，避免自定义 id 冲突时误删别人的订阅。
    if (subscriptions.get(state.id) === state) subscriptions.delete(state.id);
  };

  const terminateQuietly = (state: SubscriptionState): void => {
    cleanup(state);
  };

  const closeWithFrame = async (
    state: SubscriptionState,
    reason: ExternalApiSubscriptionCloseReason,
    message?: string,
  ): Promise<void> => {
    if (state.closed) return;
    cleanup(state);
    const frame: ExternalApiSubscriptionClosedMessage = {
      type: "external-subscription-closed",
      subscriptionId: state.id,
      reason,
      ...(message !== undefined ? { message: message.slice(0, 1024) } : {}),
    };
    try {
      await state.sink.emit(frame);
    } catch {
      // 传输已不可写：清理已完成，忽略写回失败。
    }
  };

  const scheduleNext = (state: SubscriptionState, delayMs: number): void => {
    if (state.closed) return;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      void poll(state);
    }, delayMs);
    state.timer.unref?.();
  };

  const poll = async (state: SubscriptionState): Promise<void> => {
    if (state.closed) return;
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
      if (state.closed) return;
      await closeWithFrame(state, "poll_failed", errorMessage(error));
      return;
    }
    if (state.closed) return;

    // 服务端已按 afterSeq 过滤，这里再按 seq 排序与水位过滤一次，避免乱序/重复推送。
    const ordered = [...events].sort((left, right) => left.seq - right.seq);
    for (const event of ordered) {
      if (state.closed) return;
      if (event.sessionId !== state.sessionId) continue;
      if (event.seq <= state.cursor) continue;
      if (state.delivered >= state.maxEvents) break;
      const frame: ExternalApiSubscriptionFrame = {
        type: "external-event",
        subscriptionId: state.id,
        event,
      };
      // 先推进游标再写回：写回失败时该事件不会在重连后被重复计费/重复尝试。
      state.cursor = event.seq;
      state.delivered += 1;
      try {
        await state.sink.emit(frame);
      } catch {
        terminateQuietly(state);
        return;
      }
    }
    if (state.closed) return;
    if (state.delivered >= state.maxEvents) {
      await closeWithFrame(state, "max_events");
      return;
    }
    if (now() >= state.deadlineAt) {
      await closeWithFrame(state, "max_duration");
      return;
    }
    scheduleNext(state, state.intervalMs);
  };

  return {
    subscribe(input) {
      if (input.sink.signal?.aborted) {
        throw ExternalApiRequestError.invalidRequest(
          "Cannot subscribe events after the event stream has closed",
        );
      }
      const id = createSubscriptionId();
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
        readEvents: input.readEvents,
        intervalMs,
        maxEvents,
        maxDurationMs,
        deadlineAt: now() + maxDurationMs,
        pageLimit: input.params.limit ?? DEFAULT_PAGE_LIMIT,
        cursor,
        delivered: 0,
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

      // 首次轮询延迟一个间隔：保证 subscribe 的 external-response 先于任何 external-event 写回。
      scheduleNext(state, intervalMs);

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
      for (const state of [...subscriptions.values()]) terminateQuietly(state);
    },
  };
}

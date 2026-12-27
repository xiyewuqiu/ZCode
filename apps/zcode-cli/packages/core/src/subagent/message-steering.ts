import { setTimeout as delay } from "node:timers/promises";
import type { TraceContext, TurnSteerInput, TurnSteerResult } from "@zcode/contracts";
import type { RuntimeTaskMessage, RuntimeTaskMessageSink } from "../runtime-task/registry.js";

interface SteerableRuntime {
  steerTurn(input: string | TurnSteerInput): Promise<TurnSteerResult>;
}

/** 后台子代理 parked 时没有正在跑的一轮，消息改为新的一轮放进 child 命令队列。 */
export interface ParkedSubagentInput {
  /** 仅在本次 parked 等待尚未结束时同步入队，不等待这一轮结束。 */
  startTurnIfParked(input: string, traceContext: TraceContext): boolean;
}

interface RevocableSubagentMessageSink extends RuntimeTaskMessageSink {
  revoke(): void;
  whenIdle(): Promise<void>;
}

export function createSubagentMessageSink(
  runtime: SteerableRuntime,
  request: { traceContext: TraceContext },
  parked?: ParkedSubagentInput,
): RevocableSubagentMessageSink {
  const shutdown = new AbortController();
  let pending = 0;
  let idle: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  return {
    async send(message) {
      shutdown.signal.throwIfAborted();
      // parked 入队和事件回调都能同步重入。先占用再调用，不能等 steerTurn 返回 promise 才记账。
      pending++;
      try {
        const result = await steerSubagentMessage(runtime, request, message, parked, shutdown.signal);
        if (result.kind === "new_turn") return "new_turn";
        if (result.kind === "rejected") throw new Error(`Subagent message rejected: ${result.reason}`);
        return "steered";
      } finally {
        if (--pending === 0) {
          idle?.resolve();
          idle = undefined;
        }
      }
    },
    revoke() {
      shutdown.abort(new Error("Subagent message sink revoked"));
    },
    whenIdle() {
      if (!pending) return Promise.resolve();
      return (idle ??= Promise.withResolvers<void>()).promise;
    },
  };
}

const MAX_STEER_RETRIES = 20;
const STEER_RETRY_MS = 10;

async function steerSubagentMessage(
  runtime: SteerableRuntime,
  request: { traceContext: TraceContext },
  message: RuntimeTaskMessage,
  parked: ParkedSubagentInput | undefined,
  signal: AbortSignal,
): Promise<TurnSteerResult | { kind: "new_turn" }> {
  // 只交付 message，summary 只用于 UI 预览。
  const input = message.message;
  const traceContext = message.traceContext ?? request.traceContext;
  // 重试只为跨过轮末到 parked 的空隙。旧调用即使捕获了 sink，撤销后也不能再写 TurnSteerRejected。
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    if (parked?.startTurnIfParked(input, traceContext)) return { kind: "new_turn" };
    signal.throwIfAborted();
    const result = await runtime.steerTurn({
      delivery: "guide",
      inputPresentation: "coordinator_steer",
      input,
      inputId: message.id,
      traceContext,
    });
    // 已接收的消息保留真实回执，不能因随后撤销而诱导调用方重投。
    if (result.kind !== "rejected" || result.reason !== "no_active_turn" || attempt === MAX_STEER_RETRIES) {
      return result;
    }
    signal.throwIfAborted();
    await delay(STEER_RETRY_MS, undefined, { signal });
  }
}

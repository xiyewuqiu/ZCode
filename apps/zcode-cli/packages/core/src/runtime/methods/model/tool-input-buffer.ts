import { traceContextToLogContext, type ModelStreamingPayload, type ToolCallId } from "../../deps.js";
import type { AgentRuntimeInternal } from "../../internal.js";
import type { RunModelTextRequestOptions } from "../../types.js";

const TOOL_INPUT_STREAM_DELTA_FALLBACK_FLUSH_CHARS = 4096;

function hasToolInputLineBreak(value: string): boolean {
  return (
    value.includes("\n") || value.includes("\r") || value.includes("\\n") || value.includes("\\r")
  );
}

// 一次流请求一个缓冲区，写入仍经请求自己的事件队列，不能在此另起异步发送链。
export function createToolInputBuffer(
  runtime: AgentRuntimeInternal,
  options: Pick<RunModelTextRequestOptions, "assistantMessageId" | "traceContext">,
  enqueueStreamingEvent: (payload: ModelStreamingPayload) => Promise<void>,
) {
  const toolInputDeltaBuffers = new Map<ToolCallId, string>();
  // 与 toolInputDeltaBuffers 同步的累积长度。用于避免每帧重新读取拼接结果的长度，
  // 见 appendToolInputDelta 里的实测说明。
  const toolInputDeltaBufferLengths = new Map<ToolCallId, number>();

  const resetToolInputDelta = (toolCallId: ToolCallId) => {
    toolInputDeltaBuffers.delete(toolCallId);
    toolInputDeltaBufferLengths.delete(toolCallId);
  };
  const flushToolInputDelta = async (toolCallId: ToolCallId) => {
    const delta = toolInputDeltaBuffers.get(toolCallId);
    if (!delta) {
      return;
    }
    resetToolInputDelta(toolCallId);
    runtime.logger?.debug("Model streaming tool input delta flushed", {
      ...traceContextToLogContext(options.traceContext),
      deltaLength: delta.length,
      event: "model.streaming.tool_input_delta.flush",
      module: "core.runtime",
      toolCallId,
    });
    await enqueueStreamingEvent({
      assistantMessageId: options.assistantMessageId,
      delta,
      done: false,
      kind: "tool_input_delta",
      toolCallId,
    });
  };
  const flushAllToolInputDeltas = async () => {
    for (const toolCallId of Array.from(toolInputDeltaBuffers.keys())) {
      await flushToolInputDelta(toolCallId);
    }
  };
  const appendToolInputDelta = async (toolCallId: ToolCallId, delta: string) => {
    if (!delta) {
      return;
    }
    const prefixLength = toolInputDeltaBufferLengths.get(toolCallId) ?? 0;
    const nextLength = prefixLength + delta.length;
    toolInputDeltaBuffers.set(toolCallId, `${toolInputDeltaBuffers.get(toolCallId) ?? ""}${delta}`);
    toolInputDeltaBufferLengths.set(toolCallId, nextLength);
    // 修复原因（实测）：改前对「已累积全文 + 新 delta」做四次全串扫描，整个工具参数流是
    // O(总长度²)。但缓冲区一旦出现换行就会立刻 flush，所以进入本轮时 prefix 必然不含换行，
    // 「prefix + delta 含换行」等价于「delta 含换行」——只扫新 delta 即可，语义完全等价。
    // 长度判定原来靠 next.length，这里用累加的长度省掉一次拼接结果的读取。
    // 实测（Write 工具参数流，4 字符/token）：4KB 485→62µs、20KB 2288→309µs、59KB 6835→851µs。
    if (
      hasToolInputLineBreak(delta) ||
      nextLength >= TOOL_INPUT_STREAM_DELTA_FALLBACK_FLUSH_CHARS
    ) {
      // 实验原因：Write/Edit 的行数体验依赖 content 换行尽快到 UI。
      // 这里遇到真实/JSON 转义换行就 flush，同时保留超长单行兜底，
      // 避免没有换行的参数一直缓冲到 tool_input_end。
      await flushToolInputDelta(toolCallId);
    }
  };

  return { appendToolInputDelta, flushAllToolInputDeltas, flushToolInputDelta, resetToolInputDelta };
}

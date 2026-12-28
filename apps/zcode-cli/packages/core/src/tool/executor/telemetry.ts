import type { ToolExecutionSpanWriter } from "@zcode/contracts";
import type { ToolEntry, ToolExecutionResult } from "../types.js";
import type { ToolExecutorDeps } from "./types.js";

export async function runToolCallWithTelemetry(
  deps: ToolExecutorDeps,
  toolCallId: string,
  entry: ToolEntry | undefined,
  signal: AbortSignal | undefined,
  execute: (telemetry: ToolExecutionSpanWriter | undefined) => Promise<ToolExecutionResult>,
): Promise<ToolExecutionResult> {
  // 修复原因（2026-12-28）：预取消和未注册都没有可信工具名。只投影已有注册项，
  // 不为遥测查表，也不把 unknown 当成可执行调用或把模型原名写进远端 Trace。
  const scope = deps.agentTelemetry?.startTool({
    registeredToolName: entry?.metadata.name ?? "unknown",
    toolCallId,
  });
  if (!scope) return execute(undefined);
  return scope.run(async () => {
    try {
      return await execute(scope);
    } catch (error) {
      // 业务执行器会在所有正常返回分支按事实收口；这里只负责连 ToolCallStarted/Error
      // 事件发布都直接抛出的非结构化异常，避免 Span 最终只能标记为 missing_terminal。
      if (signal?.aborted) {
        scope.finishCancelled("abort_signal");
      } else {
        scope.finishFailed("unhandled", "unknown", error);
      }
      throw error;
    }
  });
}

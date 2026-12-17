import type { ToolExecutionResult, TraceContext } from "../deps.js";
import type { UsageStorePort } from "@zcode/contracts";
import type { AgentRuntimeInternal } from "../internal.js";

export async function recordToolUsageFromResult(
  runtime: AgentRuntimeInternal,
  result: ToolExecutionResult,
  traceContext: TraceContext,
): Promise<void> {
  const usageStore = usageStoreFor(runtime);
  if (!usageStore) return;

  const metadata = runtime.registry.get(result.toolName)?.metadata;
  const outputBytes = outputSizeBytes(result);
  const errorType = result.error?.type;

  try {
    await usageStore.upsertToolUsage({
      id: toolUsageId(runtime.sessionId, result.toolCallId),
      sessionID: runtime.sessionId,
      turnID: traceContext.turnId,
      traceID: traceContext.traceId,
      toolCallID: result.toolCallId,
      toolName: result.toolName,
      sideEffectScope: metadata?.sideEffectScope,
      readOnly: metadata?.readOnly,
      destructive: metadata?.destructive,
      approvalStatus: "none",
      status: result.success ? "completed" : "error",
      startedAt: result.startedAt.getTime(),
      firstOutputAt: result.completedAt.getTime(),
      completedAt: result.completedAt.getTime(),
      durationMs: result.durationMs,
      exitCode:
        result.performance?.detail?.kind === "command"
          ? result.performance.detail.command.exitCode
          : undefined,
      timeToFirstOutputMs: result.completedAt.getTime() - result.startedAt.getTime(),
      outputBytes,
      truncated: result.serialization?.truncated,
      retryCount: 0,
      retryable: false,
      cancelledByUser: errorType?.includes("cancel") ?? false,
      errorType,
      errorMessage: result.error?.message,
    });
  } catch (error) {
    // 结果路径的 SQLite Usage 写入没有旁路保护，磁盘/锁异常会阻断后续
    // Tool Result 持久化与模型续跑；观测失败绝不能改变 Agent 业务语义。
    runtime.logger?.warn("Usage tool fact write failed", {
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "usage.tool.write.failed",
      module: "core.runtime",
      status: "failed",
      toolCallId: result.toolCallId,
      traceId: traceContext.traceId,
      turnId: traceContext.turnId,
    });
  }
}

function usageStoreFor(runtime: AgentRuntimeInternal): UsageStorePort | undefined {
  const candidate = runtime.sessionStore as Partial<UsageStorePort> | undefined;
  return candidate?.recordModelUsage && candidate.upsertTurnUsage && candidate.upsertToolUsage
    ? (candidate as UsageStorePort)
    : undefined;
}

function toolUsageId(sessionId: string, toolCallId: string): string {
  return `usage_tool_${sessionId}_${toolCallId}`;
}

function outputSizeBytes(result: ToolExecutionResult): number | undefined {
  if (result.serialization) return result.serialization.returnedBytes;
  if (typeof result.output === "string") {
    // 修复原因（实测）：改前 `new TextEncoder().encode(...)` 会把整个工具输出编码成新的
    // Uint8Array 只为读长度。改为 Buffer.byteLength 只扫描、不分配：2KB–391KB 文本实测
    // 快 20–30 倍，数值与 TextEncoder 逐值相等（311 个样本含 emoji/增补平面/组合字符）。
    // 这里每个工具结果执行一次，大输出（Read/Bash）最明显。
    return Buffer.byteLength(result.output, "utf8");
  }
  return undefined;
}

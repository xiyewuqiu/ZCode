import {
  dropTrailingHighSurrogate,
  type ModelUsage,
  type SubagentResultMeta,
  type SubagentStopOptions,
} from "@zcode/contracts";
import {
  formatTaskNotification,
  summarizeSubagentTodos,
  type SubagentTodoSnapshot,
} from "../runtime-task/notification.js";

export { summarizeSubagentTodos, type SubagentTodoSnapshot };

/**
 * parked：后台子代理 parked 时的中间通知，不是这次运行的终态（07-subagent.md「子代理自己的后台工作」）。
 * 崩溃后的对账按 `<status>` 区分中间通知和终态通知。
 */
export type LocalAgentTaskNotificationStatus = "completed" | "failed" | "killed" | "parked";

const UNKNOWN_ERROR = "Unknown error";
/** 结构化 error 的上限，与 workflow 行的 error 相同。 */
const SUBAGENT_RESULT_ERROR_MAX_CHARS = 2_000;
/**
 * 完成交接里最终报告的正文上限（Wave 1.2，对照 jcode swarm 的 4000 字截断）。
 * 上限施加在格式器里而不是调用方：任何终态通知都绕不过去。
 */
const SUBAGENT_RESULT_MAX_CHARS = 4_000;

export interface LocalAgentTaskNotificationInput {
  agentId: string;
  description: string;
  error?: string;
  outputFile: string;
  parentToolCallId: string;
  result?: string;
  status: LocalAgentTaskNotificationStatus;
  /** killed 时的停止者；缺席表示系统停止。 */
  stoppedBy?: SubagentStopOptions["initiator"];
  /** 车道快照；没有 todo 模型数据（或读库失败）时省略整节。 */
  todoSnapshot?: SubagentTodoSnapshot;
  totalDurationMs?: number;
  totalTokens?: number;
  totalToolUseCount?: number;
  usage?: ModelUsage;
}

export function formatLocalAgentTaskNotification(
  input: LocalAgentTaskNotificationInput,
): string {
  return formatTaskNotification({
    agentId: input.agentId,
    description: input.description,
    outputFile: input.outputFile,
    // 报告在格式器里统一截断：完成交接的正文 ≤4000 字，其余内容指向输出文件。
    result: boundSubagentResult(input.result, input.outputFile),
    status: input.status,
    summary: `Agent "${input.description}" ${formatLocalAgentOutcome(input)}`,
    taskId: input.agentId,
    taskType: "local_agent",
    todoSnapshot: input.todoSnapshot,
    toolUseId: input.parentToolCallId,
    // completed 与 parked（中间通知，统计到此为止）带 <usage>；failed / killed 不带。
    usage:
      input.status === "completed" || input.status === "parked"
        ? {
            durationMs: input.totalDurationMs,
            modelUsage: input.usage,
            toolUseCount: input.totalToolUseCount,
            totalTokens: input.totalTokens,
          }
        : undefined,
  });
}

/**
 * 与通知文本同一份输入生成的结构化终态，随 originMeta 下发。
 * App 的“执行失败”hover 读这里的 error，不解析 summary 文本。中间通知（parked）不是终态，没有这一项。
 */
export function localAgentSubagentResult(input: {
  error?: string;
  status: Exclude<LocalAgentTaskNotificationStatus, "parked">;
}): SubagentResultMeta {
  return input.status === "failed"
    ? { status: "failed", error: boundStructuredError(failureReason(input.error)) }
    : { status: input.status };
}

// 修复原因：结构化 error 随 originMeta 进入轮头和每一帧快照，原样复制超长的 provider 原文
// 会让快照和持久化 metadata 膨胀。只截这里；模型看到的 summary 仍是全文。
function boundStructuredError(error: string): string {
  if (error.length <= SUBAGENT_RESULT_ERROR_MAX_CHARS) return error;
  return `${dropTrailingHighSurrogate(error.slice(0, SUBAGENT_RESULT_ERROR_MAX_CHARS - 1))}…`;
}

/**
 * 报告正文的硬上限。整段 `<result>`（正文 + 截断说明）不超过 SUBAGENT_RESULT_MAX_CHARS：
 * 说明文字按输出文件路径动态算进预算，路径再长也不会把上限撑破。
 */
function boundSubagentResult(result: string | undefined, outputFile: string): string | undefined {
  if (result === undefined || result.length <= SUBAGENT_RESULT_MAX_CHARS) return result;
  const pointer = outputFile.trim()
    ? `\n[truncated: read the full report from ${outputFile.trim()}]`
    : "\n[truncated]";
  // 留一个字符给省略号；预算非正（病态长路径）时退回硬切，不输出负长度。
  const budget = SUBAGENT_RESULT_MAX_CHARS - pointer.length - 1;
  const body =
    budget > 0
      ? `${dropTrailingHighSurrogate(result.slice(0, budget))}…`
      : dropTrailingHighSurrogate(result.slice(0, SUBAGENT_RESULT_MAX_CHARS));
  return `${body}${pointer}`;
}

// 修复原因：用 `||` 兜底时，只有空白的 error 不会变成 Unknown error，
// summary 会以 "failed: " 加空白结尾，hover 也是空白。
function failureReason(error: string | undefined): string {
  return error?.trim() ? error : UNKNOWN_ERROR;
}

// summary 措辞。失败原因直接跟在 "failed: " 后面，与 localAgentSubagentResult 的 error 相同。
function formatLocalAgentOutcome(
  input: Pick<LocalAgentTaskNotificationInput, "error" | "status" | "stoppedBy">,
): string {
  if (input.status === "completed") return "finished";
  if (input.status === "parked") return "is waiting on its own background work";
  if (input.status === "failed") return `failed: ${failureReason(input.error)}`;
  // TaskStop 是模型自己停的。
  if (input.stoppedBy === "model") return "was stopped by ZCode";
  if (input.stoppedBy === "user") return "was stopped by user";
  return "was stopped";
}

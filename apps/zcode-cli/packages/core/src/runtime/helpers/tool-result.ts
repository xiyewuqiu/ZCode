import type { ModelCallWrapper, TokenUsageInfo } from "@zcode/contracts";
import type { ToolEntry } from "../../tool/index.js";
import {
  estimateToolResultTokens,
  formatCompactPersistedOutputContent,
  formatGenericPersistedOutputContent,
  normalizeToolResultBudgetValue,
  resolveToolResultTokenBudget,
  truncateMiddleForModel,
} from "../../tool/result-persistence-format.js";
import { reportedTokenCount } from "../../agent/message-history-usage.js";
import { modelMessageContentToText } from "../deps.js";
import { isToolOutputError } from "../../tool/executor/errors.js";
import { isEmptyToolName } from "../../tool/executor/live-entry-resolution.js";
import {
  createRuntimeToolResultEntry,
  systemReminderAttachmentEntry,
  type RuntimeAttachmentEntry,
  type RuntimeMessageMessageEntry,
} from "../../agent/message-history.js";
import type {
  ModelMessageContent,
  ToolCallId,
  ToolRegistry,
  ToolSchedule,
  ToolExecutionResult,
} from "../deps.js";

export function emptyTokenUsageInfo(): ReturnType<typeof toTokenUsageInfo> {
  return {
    input: 0,
    output: 0,
    reasoning: 0,
    cache: {
      read: 0,
      write: 0,
    },
  };
}

export function toTokenUsageInfo(usage?: {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}): TokenUsageInfo {
  const read = reportedTokenCount(usage?.cacheReadTokens);
  const write = reportedTokenCount(usage?.cacheWriteTokens);
  // 旧格式要求两个数字，先记录哪一侧确实上报，再补兼容值；显式 0 不能按缺失处理。
  const reported = read !== undefined
    ? (write !== undefined ? "both" : "read")
    : (write !== undefined ? "write" : "none");
  return {
    total: reportedTokenCount(usage?.totalTokens),
    input: reportedTokenCount(usage?.inputTokens) ?? 0,
    output: reportedTokenCount(usage?.outputTokens) ?? 0,
    reasoning: reportedTokenCount(usage?.reasoningTokens) ?? 0,
    cache: { read: read ?? 0, write: write ?? 0, reported },
  };
}

export function toRecordInput(input: unknown): Record<string, unknown> {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>;
  }
  return { value: input };
}

export function stringifyToolResultOutput(result: ToolExecutionResult): string {
  const content = modelContentForToolResult(result);
  return typeof content === "string" ? content : modelMessageContentToText(content);
}

// 未注册工具的兼容结果沿用 executor 默认上限；注册工具按自身模型预算，不按存储用的 inline 预算。
const MAX_UNPROJECTED_TOOL_RESULT_BYTES = 100_000;
const OUTPUT_RECOVERY_GUIDANCE =
  "Narrow a read-only query or inspect the recorded result. Verify side effects before retrying.";
const PERSISTED_OUTPUT_END = "\n</persisted-output>";
const EXECUTOR_NOTICE_TAIL = /^, maxModelBytes=\d+, strategy=[\w-]+\]/;

function hasArtifactEnvelope(content: string, persistedPath: string, originalBytes: number): boolean {
  // 预览也可能含有另一份落盘外壳；不能把两份引用拼成当前结果的一份完整凭据。
  if (
    !content.startsWith("<persisted-output>\n") || !content.endsWith(PERSISTED_OUTPUT_END) ||
    content.indexOf("<persisted-output>", 1) >= 0 ||
    content.indexOf("</persisted-output>") !== content.length - "</persisted-output>".length
  ) return false;
  // 只用空预览生成标准头，沿用两种大小进位及取整规则，既不读取原输出也不复制大段预览。
  for (const format of [formatGenericPersistedOutputContent, formatCompactPersistedOutputContent]) {
    const template = format({ content: "", persistedPath, originalBytes });
    const header = template.slice(0, template.indexOf("\n\n"));
    if (content === header + PERSISTED_OUTPUT_END ||
        content.startsWith(template.slice(0, -PERSISTED_OUTPUT_END.length))) return true;
  }
  return false;
}

function withRecoveryNotice(
  content: string,
  serialization: NonNullable<ToolExecutionResult["serialization"]>,
): string {
  const { artifactPath, budgetStrategy, originalBytes } = serialization;
  const path = budgetStrategy === "artifact" && artifactPath?.trim() && !/[\r\n\0]/.test(artifactPath)
    ? artifactPath : undefined;
  if (path && hasArtifactEnvelope(content, path, originalBytes)) return content;

  // 预览中的路径、大小和残缺标记不能拼成落盘证明，必须匹配同一条完整提示。
  const reference = path ? `artifactPath=${path}, ` : "";
  const start = `[Tool output truncated by resultBudget: ${reference}originalBytes=${originalBytes}`;
  const index = content.lastIndexOf(start);
  if (index >= 0) {
    const end = index + start.length;
    if (content[end] === "]" || EXECUTOR_NOTICE_TAIL.test(content.slice(end))) return content;
  }
  return `${content}\n\n${start}]${path ? "" : ` ${OUTPUT_RECOVERY_GUIDANCE}`}`;
}

export function modelContentForToolResult(
  result: ToolExecutionResult,
  budget?: ToolEntry["resultBudget"],
): ModelMessageContent {
  const { serialization } = result;
  // 部分执行器只提供序列化结果。重新 stringify 原对象会丢掉索引状态、工具引用和已执行的预算裁剪。
  // 兼容执行器的原始失败文案可能包含整段输出。只对尚无显式投影的错误沿用工具头尾规则。
  const content = result.modelContent ??
    (!result.success && result.error ? truncateMiddleForModel(result.error.message) : undefined) ??
    serialization?.modelContent ?? serialization?.content;
  if (content !== undefined) {
    return result.success && typeof content === "string" && serialization?.truncated
      ? withRecoveryNotice(content, serialization)
      : content;
  }
  if (result.output === undefined) return "";
  let raw: string | undefined;
  try {
    raw = typeof result.output === "string" ? result.output : JSON.stringify(result.output);
  } catch {
    // 循环引用会抛错，而自定义 toJSON 可能返回 undefined；两者都不是成功的空文本。
    raw = undefined;
  }
  if (raw === undefined) {
    return `Tool output unavailable: could not serialize the result. ${OUTPUT_RECOVERY_GUIDANCE}`;
  }

  // 修复原因（2026-12-27）：没有注册预算的兼容执行器也必须遵守环境上限。非法值不能
  // 经比较或截断变相关闭守卫；显式 token 零仍保留，UTF-8 字节上限独立生效。
  const byteLimit = normalizeToolResultBudgetValue(budget?.maxModelBytes) ?? MAX_UNPROJECTED_TOOL_RESULT_BYTES;
  const tokenLimit = resolveToolResultTokenBudget({
    maxModelBytes: byteLimit,
    maxModelTokens: normalizeToolResultBudgetValue(budget?.maxModelTokens),
  });
  const bytes = Buffer.byteLength(raw, "utf8");
  const tokens = estimateToolResultTokens(raw);
  const exceeded: string[] = [];
  if (bytes > byteLimit) exceeded.push(`${byteLimit}-byte`);
  if (tokenLimit > 0 && tokens > tokenLimit) exceeded.push(`${tokenLimit}-token`);
  if (!exceeded.length) return raw;
  return `Tool output withheld: ${bytes} bytes (~${tokens} tokens) exceeds the ${exceeded.join(" and ")} per-result budget. ${OUTPUT_RECOVERY_GUIDANCE}`;
}

export function isErrorForToolResult(result: ToolExecutionResult): boolean {
  return !result.success || isToolOutputError(result.toolName, result.output);
}

/**
 * 一批工具结果交给模型的 entries：每个调用一条 tool result，之后是这批的附件。
 * 附件先按结果顺序放工具 Hook 上下文，再放工具声明的批次提示（例如 Read 部分视图提示）。
 * Main 结算与 Memory Agent 循环共用这一个函数（00-tool-change-chain.md）。
 */
export function toolBatchModelEntries(
  results: readonly ToolExecutionResult[],
  options: {
    registry: Pick<ToolRegistry, "get">;
    /** Main 已按声明顺序归并；Memory 的准入仍由自身循环负责。 */
    toolCallById?: ReadonlyMap<string, { name: string; modelCallWrapper?: ModelCallWrapper }>;
  },
): {
  acceptedResults: ToolExecutionResult[];
  toolResults: RuntimeMessageMessageEntry[];
  attachments: RuntimeAttachmentEntry[];
} {
  // 一批只有一个声明能消费同一 ID。重复投递不能多出孤儿结果，也不能复制 Hook/批次提示。
  // 不跨批记忆 ID；新请求可复用旧 ID，正文相同的不同调用也必须各自闭合。
  const seen = new Set<string>();
  const acceptedResults: ToolExecutionResult[] = [];
  const toolResults: RuntimeMessageMessageEntry[] = [];
  const hookContexts: RuntimeAttachmentEntry[] = [];
  const batchNotices: RuntimeAttachmentEntry[] = [];
  for (const result of results) {
    if (seen.has(result.toolCallId)) continue;
    const call = options.toolCallById?.get(result.toolCallId);
    // 同 ID 异名不能消耗声明，否则正文、预算和持久化的执行事实会分属不同工具。
    if (options.toolCallById && (!call || call.name !== result.toolName)) continue;
    seen.add(result.toolCallId);
    acceptedResults.push(result);
    // 修复原因（2026-12-28）：空名失败已在执行器定稿，结算不能为查预算或批次提示重新查表。
    const tool = isEmptyToolName(result.toolName) ? undefined : options.registry.get(result.toolName);
    toolResults.push(
      createRuntimeToolResultEntry(
        result.toolCallId,
        result.toolName,
        modelContentForToolResult(result, tool?.resultBudget),
        isErrorForToolResult(result),
        call?.modelCallWrapper,
      ),
    );
    for (const content of result.hookAdditionalContexts ?? []) {
      hookContexts.push(systemReminderAttachmentEntry("tool_hook_context", content));
    }
    const notice = result.success ? tool?.formatBatchNotice?.(result.output) : undefined;
    if (notice) batchNotices.push(systemReminderAttachmentEntry(notice.source, notice.content));
  }
  return { acceptedResults, toolResults, attachments: [...hookContexts, ...batchNotices] };
}

export function stringifyForEstimation(value: unknown): string {
  try {
    const json = JSON.stringify(value);
    return json ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * 单条模型消息的估算文本（体积估算的唯一构造点）。
 *
 * 修复原因：classifier 的类别分解与 context-usage 的 role 拆分用的是同一份文本，改前两处各拼一次
 * JSON.stringify 并对整串重扫一遍 CJK 字符。实测 400 条 × 1500 字会话仅这条重复就约 0.78ms/请求；
 * 抽成单点后调用方只算一次再分发给两处。
 */
export function messageEstimationText(message: {
  role: string;
  content: unknown;
  toolCalls?: unknown;
  toolCallId?: string;
  toolName?: string;
}): string {
  return stringifyForEstimation({
    role: message.role,
    content: message.content,
    toolCalls: message.toolCalls,
    toolCallId: message.toolCallId,
    toolName: message.toolName,
  });
}

/** 单个工具契约的估算文本（与 classifier 的 toolCategory 使用的字段集合一致）。 */
export function toolEstimationText(tool: {
  name: string;
  description?: string;
  capability?: unknown;
  inputSchema?: unknown;
  outputSchema?: unknown;
  readOnly?: boolean;
  destructive?: boolean;
  sideEffectScope?: string;
  permission?: unknown;
  resultBudget?: unknown;
}): string {
  return stringifyForEstimation({
    name: tool.name,
    description: tool.description,
    capability: tool.capability,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema,
    readOnly: tool.readOnly,
    destructive: tool.destructive,
    sideEffectScope: tool.sideEffectScope,
    permission: tool.permission,
    resultBudget: tool.resultBudget,
  });
}

export function parseMcpToolName(
  name: string,
): { serverName: string; toolName: string } | undefined {
  if (!name.startsWith("mcp__")) {
    return undefined;
  }
  const [, serverName, ...toolParts] = name.split("__");
  if (!serverName || toolParts.length === 0) {
    return undefined;
  }
  return {
    serverName,
    toolName: toolParts.join("__"),
  };
}

export function findParallelGroupIndex(schedule: ToolSchedule, toolCallId: ToolCallId): number {
  return schedule.parallelGroups.findIndex((group) => group.includes(toolCallId));
}

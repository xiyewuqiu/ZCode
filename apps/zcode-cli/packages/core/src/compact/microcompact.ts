import {
  MicrocompactStrategy,
  MicrocompactTrigger,
  type MicrocompactBoundaryPayload,
  type ToolCallId,
} from "@zcode/contracts";
import type { CompactModelMessage } from "./manual.js";
import { estimateMessageTokens } from "./manual.js";
import { scanToolPairs } from "./rounds.js";
import { READ_FILE_UNCHANGED_STUB } from "../tool/handlers/read-text.js";
import { isPersistedOutputContent } from "../tool/result-persistence-format.js";
// 修复原因（2026-12-20）：候选集判定需要识别 MCP 工具名，避免旧的大输出永远留在上下文里。
import { isMcpToolName } from "../mcp/name.js";

export const MICROCOMPACT_CLEARED_TOOL_RESULT_PREFIX = "[Old tool result content cleared]";
export const MICROCOMPACT_CLEARED_TOOL_RESULT_MESSAGE = MICROCOMPACT_CLEARED_TOOL_RESULT_PREFIX;
const DUPLICATE_RESULT_MESSAGE = `${MICROCOMPACT_CLEARED_TOOL_RESULT_PREFIX} (duplicate of a later result from the same tool)`;
// 与两种落盘格式共用同一外壳；只接受有原大小、完整单行路径和标准预览行的结果。
const PERSISTED_HEADER = /^<persisted-output>\nOutput too large \(\d+(?:\.\d+)? ?(?:B|bytes|KB|MB|GB)\)\. Full output saved to: \S[^\r\n]*/;
const PERSISTED_PREVIEW = /^\n\nPreview \(first \d+(?:\.\d+)? ?(?:B|bytes|KB|MB|GB)\):\n/;
const PERSISTED_OUTPUT_END = "\n</persisted-output>";
export const DEFAULT_MICROCOMPACT_KEEP_RECENT_TOOL_RESULTS = 5;
export const DEFAULT_MICROCOMPACT_IDLE_THRESHOLD_MINUTES = 60;
export const DEFAULT_MICROCOMPACT_MIN_TOKEN_SAVINGS = 256;
export const DEFAULT_MICROCOMPACT_THRESHOLD_RATIO = 0.9;
export const DEFAULT_MICROCOMPACT_THRESHOLD_BUFFER_TOKENS = 2_000;
export const DEFAULT_MICROCOMPACT_COMPACTABLE_TOOLS = [
  "Read",
  "Bash",
  "Grep",
  "Glob",
  "search_symbols",
  "trace_references",
  "read_symbol_slice",
  "get_repo_map",
  "search_git_lineage",
  "WebFetch",
  "WebSearch",
  "Edit",
  "Write",
  "ApplyPatch",
] as const;

export interface LocalMicrocompactPolicyConfig {
  enabled?: boolean;
  thresholdTokens?: number;
  idleThresholdMinutes?: number;
  keepRecentToolResults?: number;
  compactableToolNames?: readonly string[];
  clearErrorResults?: boolean;
  minTokenSavings?: number;
}

export interface LocalMicrocompactMessage extends CompactModelMessage {
  isError?: boolean;
  toolCalls?: Array<{ id: string; input: unknown; name: string }>;
  toolCallId?: string;
  toolName?: string;
}

export type LocalMicrocompactBoundaryPayload = Omit<
  MicrocompactBoundaryPayload,
  "traceId" | "turnId"
>;

export interface LocalMicrocompactDecision {
  estimatedTokenCount: number;
  reason:
    | "disabled"
    | "not_triggered"
    | "no_candidates"
    | "nothing_to_clear"
    | "below_min_savings"
    | "applied";
  thresholdTokens?: number;
  trigger?: MicrocompactTrigger;
}

export interface LocalMicrocompactResult<T extends LocalMicrocompactMessage> {
  decision: LocalMicrocompactDecision;
  messages: T[];
  payload?: LocalMicrocompactBoundaryPayload;
}

interface ToolResultCandidate {
  index: number;
  toolCallId: string;
  toolName: string;
  text: string;
  artifactReference?: string;
}

export function buildDefaultMicrocompactThreshold(autoCompactThreshold: number): number {
  const ratioThreshold = Math.floor(autoCompactThreshold * DEFAULT_MICROCOMPACT_THRESHOLD_RATIO);
  const bufferThreshold = autoCompactThreshold - DEFAULT_MICROCOMPACT_THRESHOLD_BUFFER_TOKENS;
  return Math.max(0, Math.min(ratioThreshold, bufferThreshold));
}

export function maybeLocalMicrocompactMessages<T extends LocalMicrocompactMessage>(input: {
  config?: LocalMicrocompactPolicyConfig;
  lastAssistantCompletedAtMs?: number;
  messages: readonly T[];
  resolveToolResultName?: (message: T, index: number) => string | undefined;
  /** 配对使用包装之前的声明和回执；预算仍取实际发给模型的投影。 */
  resolvePairMessage?: (index: number) => T | undefined;
  /** 仅 Runtime 提供：同一持久化响应拆出的 assistant 分片一并保护，不进入 provider。 */
  resolveAssistantGroupKey?: (index: number) => string | undefined;
  nowMs?: number;
}): LocalMicrocompactResult<T> {
  const config = input.config ?? {};
  // 入口已经拿到本次请求的只读投影。仅在确定有净收益时替换选中的消息，
  // 不为每个模型步复制整段历史、媒体和 toolCalls。
  const messages = input.messages.slice();
  const estimatedTokenCount = estimateMessageTokens(messages);
  const thresholdTokens = positiveInt(config.thresholdTokens);

  if (config.enabled === false) {
    return {
      decision: { estimatedTokenCount, reason: "disabled", thresholdTokens },
      messages,
    };
  }

  const trigger = resolveMicrocompactTrigger({
    config,
    estimatedTokenCount,
    lastAssistantCompletedAtMs: input.lastAssistantCompletedAtMs,
    nowMs: input.nowMs,
    thresholdTokens,
  });
  if (!trigger) {
    return {
      decision: { estimatedTokenCount, reason: "not_triggered", thresholdTokens },
      messages,
    };
  }

  // DeferredToolCall 的不同目标在 provider 上都叫同一个名字；只在触发后按来源校验，
  // 不改投影顺序，也不把包装里的目标参数误当成工具结果正文。
  const candidateGroups = collectCompactableToolResultGroups(
    messages,
    config,
    input.resolveToolResultName,
    input.resolveAssistantGroupKey,
    input.resolvePairMessage,
  );
  if (candidateGroups.length === 0) {
    return {
      decision: { estimatedTokenCount, reason: "no_candidates", thresholdTokens, trigger },
      messages,
    };
  }

  const keepCount =
    positiveInt(config.keepRecentToolResults) ?? DEFAULT_MICROCOMPACT_KEEP_RECENT_TOOL_RESULTS;
  const changes = planResultReductions(candidateGroups, messages, Math.max(1, keepCount));
  if (changes.size === 0) {
    return {
      decision: { estimatedTokenCount, reason: "nothing_to_clear", thresholdTokens, trigger },
      messages,
    };
  }

  // 只重估发生变化的消息。未改变的 assistant 工具参数和 reasoning 无需再序列化一次。
  let tokensSaved = 0;
  const toClear: ToolResultCandidate[] = [];
  const toKeep: ToolResultCandidate[] = [];
  for (const group of candidateGroups) {
    for (const candidate of group) {
      const message = messages[candidate.index]!;
      const content = changes.get(candidate.index);
      if (content === undefined) {
        toKeep.push(candidate);
        continue;
      }
      const replacement = { ...message, content };
      const saving = estimateMessageTokens([message]) - estimateMessageTokens([replacement]);
      if (saving <= 0) {
        toKeep.push(candidate);
        continue;
      }
      messages[candidate.index] = replacement;
      tokensSaved += saving;
      toClear.push(candidate);
    }
  }
  const postTokenCount = estimatedTokenCount - tokensSaved;
  const minSavings = positiveInt(config.minTokenSavings) ?? DEFAULT_MICROCOMPACT_MIN_TOKEN_SAVINGS;
  if (tokensSaved <= 0 || tokensSaved < minSavings) {
    return {
      decision: { estimatedTokenCount, reason: "below_min_savings", thresholdTokens, trigger },
      messages: input.messages.slice(),
    };
  }

  return {
    decision: { estimatedTokenCount, reason: "applied", thresholdTokens, trigger },
    messages,
    payload: {
      clearedMessageCount: toClear.length,
      clearedToolCallIds: toClear.map((candidate) => candidate.toolCallId as ToolCallId),
      keptToolCallIds: toKeep.map((candidate) => candidate.toolCallId as ToolCallId),
      postMicrocompactTokenCount: postTokenCount,
      preMicrocompactTokenCount: estimatedTokenCount,
      strategy: MicrocompactStrategy.LocalToolResultClear,
      tokensSaved,
      trigger,
    },
  };
}

function resolveMicrocompactTrigger(input: {
  config: LocalMicrocompactPolicyConfig;
  estimatedTokenCount: number;
  lastAssistantCompletedAtMs?: number;
  nowMs?: number;
  thresholdTokens?: number;
}): MicrocompactTrigger | undefined {
  const idleThresholdMinutes =
    positiveInt(input.config.idleThresholdMinutes) ?? DEFAULT_MICROCOMPACT_IDLE_THRESHOLD_MINUTES;
  if (
    input.lastAssistantCompletedAtMs !== undefined &&
    Number.isFinite(input.lastAssistantCompletedAtMs)
  ) {
    const elapsedMs = (input.nowMs ?? Date.now()) - input.lastAssistantCompletedAtMs;
    if (elapsedMs > idleThresholdMinutes * 60_000) {
      return MicrocompactTrigger.TimeBased;
    }
  }

  if (input.thresholdTokens !== undefined && input.estimatedTokenCount >= input.thresholdTokens) {
    return MicrocompactTrigger.TokenPressure;
  }

  return undefined;
}

function collectCompactableToolResultGroups<T extends LocalMicrocompactMessage>(
  messages: readonly T[],
  config: LocalMicrocompactPolicyConfig,
  resolveToolResultName?: (message: T, index: number) => string | undefined,
  resolveAssistantGroupKey?: (index: number) => string | undefined,
  resolvePairMessage?: (index: number) => T | undefined,
): ToolResultCandidate[][] {
  const compactableTools = new Set(
    config.compactableToolNames ?? DEFAULT_MICROCOMPACT_COMPACTABLE_TOOLS,
  );
  // 按声明位置分批；同一持久化响应的连续分片共享批次，迟到结果仍写回声明所在批次。
  const groups: ToolResultCandidate[][] = [];
  const batchByAssistant = new Map<number, ToolResultCandidate[]>();
  let batch: ToolResultCandidate[] | undefined;
  // 来源与投影按位置对齐。原声明只读一次，避免为长历史额外分配全量来源数组。
  const source = resolvePairMessage
    ? { length: messages.length, at: (index: number) => resolvePairMessage(index) ?? messages[index] }
    : messages;
  const state = scanToolPairs<T>(source, {
    requireCallNames: true,
    assistantGroupKey: resolveAssistantGroupKey,
    assistant: (index, startsRound, message) => {
      if (startsRound) batch = undefined;
      if (!message.toolCalls?.length) return;
      if (!batch) {
        batch = [];
        groups.push(batch);
      }
      batchByAssistant.set(index, batch);
    },
    pair: (assistantIndex, index, callIndex, assistant, message) => {
      // scanToolPairs 只回调已闭合的回执，包括带 ID 的旧 user。缺名时只回看配对的那条声明。
      if (!message.toolCallId) return;
      const toolName = resolveToolResultName
        ? resolveToolResultName(message, index)
        : message.toolName ?? assistant.toolCalls![callIndex]!.name;
      if (!toolName || (!compactableTools.has(toolName) && !isMcpToolName(toolName))) return;
      if (message.isError && !config.clearErrorResults) return;
      // 工具引用、媒体、带 provider 元数据的结构化块不能退化成文本占位。
      const text = message.content;
      if (typeof text !== "string") return;
      const kind = classifyCompactToolText(text);
      if (kind !== "body" && typeof kind !== "object") return;
      batchByAssistant.get(assistantIndex)!.push({
        index,
        toolName,
        toolCallId: message.toolCallId,
        text,
        ...(kind === "body" ? {} : kind),
      });
    },
  });
  // 历史不完整不能证明最近一批已结算，不做有损替换。
  return state === "closed" ? groups.filter((group) => group.length > 0) : [];
}

/** 清理候选与 Read 恢复共用正文判定。引用/拒收/截断本身都是必须保留的事实。 */
export function classifyCompactToolText(
  text: string,
): "body" | "unchanged" | "cleared" | "protected" | { artifactReference: string } {
  if (text === READ_FILE_UNCHANGED_STUB) return "unchanged";
  if (text === MICROCOMPACT_CLEARED_TOOL_RESULT_MESSAGE || text === DUPLICATE_RESULT_MESSAGE) {
    return "cleared";
  }
  if (isPersistedOutputContent(text)) {
    // 只允许去除单个标准外壳的预览。不能把路径里的换行、嵌套引用或追加的正文当成预览删掉。
    const header = PERSISTED_HEADER.exec(text)?.[0];
    if (
      !header ||
      !text.endsWith(PERSISTED_OUTPUT_END) ||
      text.indexOf("<persisted-output>", 1) >= 0 ||
      text.indexOf("</persisted-output>") !== text.length - "</persisted-output>".length
    ) {
      return "protected";
    }
    const artifactReference = header + PERSISTED_OUTPUT_END;
    if (text === artifactReference) return "cleared";
    if (!PERSISTED_PREVIEW.test(text.slice(header.length))) return "protected";
    return { artifactReference };
  }
  if (
    !text.trim() || text.startsWith(MICROCOMPACT_CLEARED_TOOL_RESULT_PREFIX) ||
    text.includes("<persisted-output>") || text.includes("</persisted-output>") ||
    text.includes("[Tool output truncated by resultBudget:") ||
    text.includes("[Tool result text truncated by resultBudget]") ||
    text.includes("[Truncated: PARTIAL view") ||
    /\n\n\.\.\. \[\d+ characters truncated\] \.\.\.\n\n/.test(text) ||
    text.startsWith("Tool result withheld:") || text.startsWith("Tool output withheld:") ||
    text.startsWith("Tool output unavailable:")
  ) return "protected";
  return "body";
}

function planResultReductions(
  groups: readonly ToolResultCandidate[][],
  messages: readonly LocalMicrocompactMessage[],
  keepCount: number,
): Map<number, string> {
  const changes = new Map<number, string>();
  const seen = new Map<string, Set<string>>();
  for (let index = groups.length - 1; index >= 0; index--) {
    const group = groups[index]!;
    if (index < groups.length - keepCount) {
      for (const candidate of group) {
        changes.set(candidate.index, candidate.artifactReference ?? MICROCOMPACT_CLEARED_TOOL_RESULT_MESSAGE);
      }
      continue;
    }
    // 保留窗内只能折叠确有更新副本的正文。先比较全组再登记，避免同批并行结果互相吞掉。
    for (const candidate of group) {
      if (candidate.artifactReference || messages[candidate.index]!.isError) continue;
      if (seen.get(candidate.toolName)?.has(candidate.text)) {
        changes.set(candidate.index, DUPLICATE_RESULT_MESSAGE);
      }
    }
    for (const candidate of group) {
      if (candidate.artifactReference || messages[candidate.index]!.isError) continue;
      const texts = seen.get(candidate.toolName) ?? new Set<string>();
      texts.add(candidate.text);
      seen.set(candidate.toolName, texts);
    }
  }
  return changes;
}

function positiveInt(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}

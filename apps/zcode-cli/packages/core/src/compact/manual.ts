import { CompactTrigger } from "@zcode/contracts";
import { ESTIMATED_TOKEN_CHAR_DIVISOR } from "@zcode/shared";
import type {
  CompactBoundaryPayload,
  CompactPhase,
  CompactPreservedSegment,
  CompactReason,
  CompactTrigger as CompactTriggerValue,
  MessageId,
  ModelMessageContent,
  TraceContext,
} from "@zcode/contracts";
import { modelMessageContentBlockToText, modelMessageContentToText } from "@zcode/contracts";
import { groupByAssistantStartedRounds } from "./rounds.js";

const EMPTY_TOOL_CALL_INPUT_JSON = "{}";

export interface CompactModelMessage {
  role: string;
  content: ModelMessageContent;
  toolCalls?: readonly {
    name: string;
    input: unknown;
  }[];
}

export interface TokenUsageLike {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface BuildManualCompactBoundaryInput {
  preCompactDiscoveredTools?: string[];
  autoCompactThreshold?: number;
  boundaryId: string;
  compactReason?: CompactReason;
  customInstructions?: string;
  keptMessageCount?: number;
  lastSummarizedMessageId?: MessageId;
  phase?: CompactPhase;
  postCompactTokenCount?: number;
  preservedSegment?: CompactPreservedSegment;
  preCompactTokenCount: number;
  summarizedMessageCount: number;
  summaryMessageId: MessageId;
  traceContext: TraceContext;
  trigger?: CompactTriggerValue;
  truePostCompactTokenCount?: number;
  willRetriggerNextTurn?: boolean;
}

export const MAX_COMPACT_PROMPT_TOO_LONG_RETRIES = 3;
export const COMPACT_PROMPT_TOO_LONG_RETRY_MARKER =
  "[earlier conversation truncated for compaction retry]";
export const COMPACT_PROMPT_TOO_LONG_USER_MESSAGE =
  "Conversation too long to compact automatically. Try /compact again after narrowing the active context.";

export function getMessagesToSummarize(
  messages: readonly CompactModelMessage[],
): CompactModelMessage[] {
  // 前缀是连续区间，不能按内容从正文中间抽走 system 公告或形似 reminder 的工具结果。
  const start = messages.findIndex((message) => !isContextPrefixMessage(message));
  return start < 0 ? [] : messages.slice(start).map((message) => ({ ...message }));
}

export function hasEnoughMessagesToCompact(messages: readonly CompactModelMessage[]): boolean {
  const messagesToSummarize = getMessagesToSummarize(messages);
  return (
    groupMessagesByCompactRound(messagesToSummarize).length >= 2 &&
    messagesToSummarize.some((message) => message.role === "assistant")
  );
}

export function buildManualCompactBoundary(
  input: BuildManualCompactBoundaryInput,
): CompactBoundaryPayload {
  return {
    boundaryId: input.boundaryId,
    ...(input.preCompactDiscoveredTools
      ? { preCompactDiscoveredTools: input.preCompactDiscoveredTools }
      : {}),
    trigger: input.trigger ?? CompactTrigger.Manual,
    phase: input.phase,
    compactReason: input.compactReason,
    summarySource: "model",
    preCompactTokenCount: input.preCompactTokenCount,
    ...(input.postCompactTokenCount !== undefined ? { postCompactTokenCount: input.postCompactTokenCount } : {}),
    truePostCompactTokenCount: input.truePostCompactTokenCount,
    autoCompactThreshold: input.autoCompactThreshold,
    willRetriggerNextTurn: input.willRetriggerNextTurn,
    summarizedMessageCount: input.summarizedMessageCount,
    keptMessageCount: input.keptMessageCount ?? 0,
    lastSummarizedMessageId: input.lastSummarizedMessageId,
    preservedSegment: input.preservedSegment,
    summaryMessageIds: [input.summaryMessageId],
    customInstructions: input.customInstructions !== undefined,
    traceId: input.traceContext.traceId,
    turnId: input.traceContext.turnId,
  };
}

export function estimateMessageTokens(messages: readonly CompactModelMessage[], startIndex = 0): number {
  // 修复原因（2026-12-28）：锚点后的增量只需按下标读取，slice 会在压缩判据和输出预算中重复复制长后缀。
  let total = 0;
  const start = Number.isSafeInteger(startIndex) && startIndex > 0 ? startIndex : 0;
  for (let index = start; index < messages.length; index++) {
    const message = messages[index]!;
    let estimatedCharacterCount = modelMessageContentEstimateLength(message.content);
    // assistant toolCalls 独立保存在 content 之外，旧估算只读取 content，
    // 大型工具入参会被完整发给 provider，却在 auto compact 和 preflight 中计为 0。
    for (const toolCall of message.toolCalls ?? []) {
      estimatedCharacterCount += toolCall.name.length + stringifyToolCallInputForTokenEstimate(toolCall.input).length;
    }
    total += Math.ceil(estimatedCharacterCount / ESTIMATED_TOKEN_CHAR_DIVISOR);
  }
  return total;
}

function stringifyToolCallInputForTokenEstimate(input: unknown): string {
  try {
    return JSON.stringify(input ?? {}) ?? EMPTY_TOOL_CALL_INPUT_JSON;
  } catch {
    // tool_use 解析失败时降级为空对象的 JSON 表示，供 estimator 估算。
    // ZCode 的模型输入仍可能包含未知内容；异常输入不能让本地预算估算中断 compact。
    return EMPTY_TOOL_CALL_INPUT_JSON;
  }
}

function modelMessageContentEstimateLength(content: ModelMessageContent): number {
  if (typeof content === "string") return content.length;

  // 仅估长度，不拼长正文；与原来过滤空块后用双换行连接的字节投影同口径，reasoning 也计入。
  let length = 0;
  for (const block of content) {
    const text = block.type === "reasoning" ? block.text : modelMessageContentBlockToText(block);
    if (!text) continue;
    if (length > 0) length += "\n\n".length;
    length += text.length;
  }
  return length;
}

function isContextPrefixMessage<T extends CompactModelMessage>(message: T): boolean {
  return (
    message.role === "system" ||
    (message.role === "user" &&
      modelMessageContentToText(message.content).trimStart().startsWith("<system-reminder>"))
  );
}

function groupMessagesByCompactRound<T extends CompactModelMessage>(messages: readonly T[]): T[][] {
  return groupByAssistantStartedRounds(messages, (message) => message.role);
}

export function getUsageTotalTokens(usage?: TokenUsageLike): number | undefined {
  // 修复原因（2026-12-27）：缓存只是输入的子集，单侧缺报也不能补零凑出摘要总量。
  // 没有完整证据时边界保留缺报；只有必填的回合计数才在调用处回退到 0。
  const { totalTokens, inputTokens, outputTokens } = usage ?? {};
  if (totalTokens !== undefined && Number.isSafeInteger(totalTokens) && totalTokens >= 0) {
    return totalTokens;
  }
  if (inputTokens === undefined || !Number.isSafeInteger(inputTokens) || inputTokens < 0 ||
      outputTokens === undefined || !Number.isSafeInteger(outputTokens) || outputTokens < 0) {
    return undefined;
  }
  const sum = inputTokens + outputTokens;
  return Number.isSafeInteger(sum) ? sum : undefined;
}

export function createCompactBoundaryId(
  randomUUID: () => string = () => crypto.randomUUID(),
): string {
  return `compact_${randomUUID()}`;
}

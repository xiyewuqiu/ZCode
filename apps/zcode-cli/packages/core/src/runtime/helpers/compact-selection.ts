import {
  COMPACT_PROMPT_TOO_LONG_RETRY_MARKER,
  CompactTrigger,
  MAX_COMPACT_PROMPT_TOO_LONG_RETRIES,
  countContextPrefixMessages,
  estimateMessageTokens,
  modelMessageContentToText,
  traceContextToLogContext,
} from "../deps.js";
import type { TraceContext } from "../deps.js";
import {
  cloneRuntimeMessageEntry,
  isContextPrefixEntry,
  isRuntimeAttachmentEntry,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import { groupByAssistantStartedRounds } from "../../compact/rounds.js";
import { buildProviderRequestMessages } from "./provider-request-messages.js";

interface CompactRetryLogger {
  warn(message: string, context?: Record<string, unknown>): void;
}

// ---------------------------------------------------------------------------
// 压缩切点安全线（Wave 0.5）
//
// 对照 jcode 的 `safe_compaction_cutoff`
//（`_research/jcode/crates/jcode-compaction-core/src/lib.rs:277`）：压缩只在消息边界上切，
// 但 provider 语法要求 assistant 的 tool_use 与随后的 tool_result 成对出现。切点一旦落在
// 两者之间，摘要请求会带一个永远等不到结果的 tool_use，保留段则从一条悬空 tool_result
// 开始，下一轮请求直接被 provider 拒绝。
//
// `safeCutoff` 是纯函数、无 IO：输入 provider 形状的消息列表和“允许进入摘要前缀的消息条数”
// 预算，返回安全的切点下标。硬不变量：
// 1. 保留段 [cutoff, end) 里的每条 tool_result，都能在保留段内找到对应的 tool_use；
// 2. 完整保留的 tool pair 要么整体进摘要、要么整体留在保留段，绝不切在中间；
// 3. 永远不留下悬空 tool_result；保留段里已有真孤儿（历史里根本没有对应 tool_use，
//    或 tool_use 排在 result 之后）时，回退也无法修复，直接放弃压缩；
// 4. 返回的切点只会等于或小于 budget；返回 0 表示不能压缩（预算太小或历史自相矛盾），
//    绝不猜一个会破坏 provider 语法、或越过预算吞掉最新输入的下标。
//
// 不校验反方向（保留段末尾的 tool_use 暂时没有 result）：中断/流式场景下这属于正常形态，
// jcode 也只约束 result 一侧，压缩不应该因此拒绝工作。
// ---------------------------------------------------------------------------

export interface CompactCutoffMessage {
  readonly role: string;
  /** tool 消息对应的 tool_use id。 */
  readonly toolCallId?: string;
  /** assistant 消息上的工具调用；只需要 id，避免把 input 带进纯函数。 */
  readonly toolCalls?: readonly { readonly id: string }[];
}

/** 0 同时也是“无法安全切分”的哨兵：此时不允许压缩。 */
export const UNSAFE_COMPACT_CUTOFF = 0;

/**
 * 计算安全切点。
 *
 * @param messages provider 形状的历史消息（tool_use 在 assistant 的 toolCalls，tool_result 在 tool 的 toolCallId）。
 * @param budget 允许进入摘要前缀的消息条数上限，也就是期望切点；返回值为不超过它的安全切点。
 * @returns 安全切点下标；0 表示不能压缩（预算太小或历史自相矛盾）。
 */
export function safeCutoff(messages: readonly CompactCutoffMessage[], budget: number): number {
  const messageCount = messages.length;
  if (messageCount === 0) return UNSAFE_COMPACT_CUTOFF;

  const requestedCutoff = normalizeCutoffBudget(budget, messageCount);
  if (requestedCutoff <= 0) return UNSAFE_COMPACT_CUTOFF;

  // 预计算每个 tool_use 在历史里最后出现的位置：保留段需要回退时，取离切点最近的那次即可配对。
  const lastToolUseIndexById = indexLastToolUsePositions(messages);

  let cutoff = requestedCutoff;
  // 只会向更小的切点单调修复；每条消息最多被吸收一次，迭代上限取消息条数。
  for (let attempt = 0; attempt <= messageCount; attempt += 1) {
    const unpairedToolResultIds = collectUnpairedToolResults(messages, cutoff);
    if (unpairedToolResultIds.size === 0) return cutoff;

    let repairedCutoff = cutoff;
    for (const toolResultId of unpairedToolResultIds) {
      const toolUseIndex = lastToolUseIndexById.get(toolResultId);
      // 历史里没有这条 tool_use，或它本身也在保留段里却排在 result 之后：无论怎么回退
      // 都修不成“result 之前先有 use”。保留段已经坏了，安全线不能替它背书 → 放弃压缩。
      if (toolUseIndex === undefined || toolUseIndex >= cutoff) return UNSAFE_COMPACT_CUTOFF;
      // 对应的 tool_use 还在摘要前缀里：把切点回退到它，整对保留。
      repairedCutoff = Math.min(repairedCutoff, toolUseIndex);
    }

    if (repairedCutoff >= cutoff) return UNSAFE_COMPACT_CUTOFF;
    cutoff = repairedCutoff;
  }
  return UNSAFE_COMPACT_CUTOFF;
}

function normalizeCutoffBudget(budget: number, messageCount: number): number {
  if (!Number.isFinite(budget)) {
    // +Infinity 表示“全部可摘要”；NaN / -Infinity 都不能当作有效预算。
    return budget === Number.POSITIVE_INFINITY ? messageCount : 0;
  }
  return Math.min(messageCount, Math.max(0, Math.floor(budget)));
}

function indexLastToolUsePositions(
  messages: readonly CompactCutoffMessage[],
): ReadonlyMap<string, number> {
  const positions = new Map<string, number>();
  for (let index = 0; index < messages.length; index += 1) {
    for (const toolCall of messages[index]?.toolCalls ?? []) {
      positions.set(toolCall.id, index);
    }
  }
  return positions;
}

/** 保留段里所有找不到配对 tool_use 的 tool_result id。 */
function collectUnpairedToolResults(
  messages: readonly CompactCutoffMessage[],
  cutoff: number,
): ReadonlySet<string> {
  const pairedToolUseIds = new Set<string>();
  const unpairedToolResultIds = new Set<string>();

  for (let index = cutoff; index < messages.length; index += 1) {
    const message = messages[index]!;
    for (const toolCall of message.toolCalls ?? []) {
      pairedToolUseIds.add(toolCall.id);
      unpairedToolResultIds.delete(toolCall.id);
    }
    const toolResultId = message.toolCallId;
    if (toolResultId !== undefined && !pairedToolUseIds.has(toolResultId)) {
      unpairedToolResultIds.add(toolResultId);
    }
  }

  return unpairedToolResultIds;
}

export interface CompactEntrySelection {
  entriesForSummary: RuntimeMessageEntry[];
  groupsPreserved: number;
  preservedEntries: RuntimeMessageEntry[];
  totalGroups: number;
}

export function selectCompactEntries(input: {
  entries: readonly RuntimeMessageEntry[];
  minimumGroupsToPreserve?: number;
  trigger: CompactTrigger;
}): CompactEntrySelection {
  const split = splitRuntimeEntriesForCompactSelection(input.entries, input.trigger);
  const baseGroupsToPreserve = split.shouldPreserveRecent && split.groups.length > 1 ? 1 : 0;
  const requestedGroupsToPreserve = Math.max(
    baseGroupsToPreserve,
    positiveInt(input.minimumGroupsToPreserve) ?? 0,
  );
  const maxGroupsToPreserve = Math.max(0, split.groups.length - 1);
  const boundedGroupsToPreserve = split.shouldPreserveRecent
    ? Math.min(requestedGroupsToPreserve, maxGroupsToPreserve)
    : 0;
  // 修复原因（Wave 0.5）：组边界不一定等于 tool pair 边界（服务端内置工具一条 assistant 拆成
  // 多条 runtime entry）。切点若把 assistant 的 tool_use 留在摘要前缀、tool_result 留在保留段，
  // 摘要请求会带悬空 tool_use，冷恢复后的历史从悬空 tool_result 开始，provider 直接报语法错。
  // 安全线只允许把切点往“多保留一整组”回退，不改变正常的组选择结果。
  const groupsToPreserve = split.shouldPreserveRecent
    ? resolveSafeGroupsToPreserve(split, boundedGroupsToPreserve)
    : 0;
  const summaryGroups =
    groupsToPreserve > 0
      ? split.groups.slice(0, split.groups.length - groupsToPreserve)
      : split.groups;
  const preservedGroups = groupsToPreserve > 0 ? split.groups.slice(-groupsToPreserve) : [];

  return {
    entriesForSummary: [...split.prefixEntries, ...summaryGroups.flat()].map(cloneRuntimeEntry),
    groupsPreserved: groupsToPreserve,
    preservedEntries: preservedGroups.flat().map(cloneRuntimeEntry),
    totalGroups: split.groups.length,
  };
}

export function selectCompactEntriesAfterPromptTooLong(input: {
  entries: readonly RuntimeMessageEntry[];
  promptTooLongCause: unknown;
  trigger: CompactTrigger;
  useMidConversationSystem?: boolean;
  currentGroupsPreserved: number;
}): CompactEntrySelection | null {
  const split = splitRuntimeEntriesForCompactSelection(input.entries, input.trigger);
  if (!split.shouldPreserveRecent || split.groups.length < 2) {
    return null;
  }

  const maxGroupsToPreserve = split.groups.length - 1;
  if (input.currentGroupsPreserved >= maxGroupsToPreserve) {
    return null;
  }

  const summarizedGroupCount = split.groups.length - input.currentGroupsPreserved;
  const groupsForSummary = split.groups.slice(0, summarizedGroupCount);
  if (groupsForSummary.length < 2) {
    return null;
  }

  const groupsToMove = countRecentGroupsToPreserveAfterPromptTooLong(
    groupsForSummary,
    input.promptTooLongCause,
    { useMidConversationSystem: input.useMidConversationSystem },
  );
  const nextGroupsPreserved = Math.min(
    maxGroupsToPreserve,
    input.currentGroupsPreserved + groupsToMove,
  );
  if (nextGroupsPreserved <= input.currentGroupsPreserved) {
    return null;
  }

  const nextSelection = selectCompactEntries({
    entries: input.entries,
    minimumGroupsToPreserve: nextGroupsPreserved,
    trigger: input.trigger,
  });
  return hasEnoughRuntimeEntriesToCompact(nextSelection.entriesForSummary) ? nextSelection : null;
}

export function selectCompactEntriesForInitialPromptTooLong(input: {
  entries: readonly RuntimeMessageEntry[];
  promptTooLongCause: unknown;
  trigger: CompactTrigger;
  useMidConversationSystem?: boolean;
}): CompactEntrySelection | null {
  const split = splitRuntimeEntriesForCompactSelection(input.entries, input.trigger);
  if (!split.shouldPreserveRecent || split.groups.length <= 3) {
    return null;
  }

  const tokenGap = getPromptTooLongTokenGap(input.promptTooLongCause);
  if (tokenGap === undefined) {
    return null;
  }

  const groupTokenEstimates = estimateCompactGroupTokens(split.groups, {
    useMidConversationSystem: input.useMidConversationSystem,
  });
  const alreadyPreservedTokens = groupTokenEstimates.at(-1) ?? 0;
  const remainingTokenGap = tokenGap - alreadyPreservedTokens;
  if (remainingTokenGap <= 0) {
    return null;
  }

  const additionalGroupsToPreserve = countRecentGroupsToCoverTokenGap(
    groupTokenEstimates,
    split.groups.length - 1,
    remainingTokenGap,
  );
  const nextSelection = selectCompactEntries({
    entries: input.entries,
    minimumGroupsToPreserve: 1 + additionalGroupsToPreserve,
    trigger: input.trigger,
  });
  return hasEnoughRuntimeEntriesToCompact(nextSelection.entriesForSummary) ? nextSelection : null;
}

export function getRuntimeEntriesToSummarize(
  entries: readonly RuntimeMessageEntry[],
): RuntimeMessageEntry[] {
  return entries.filter((entry) => !isContextPrefixEntry(entry)).map(cloneRuntimeEntry);
}

export function hasEnoughRuntimeEntriesToCompact(entries: readonly RuntimeMessageEntry[]): boolean {
  // 只读判断，不拷贝条目：auto compact 每个模型步都会调用；分组和角色判断都不改条目，结果只有布尔值。
  const entriesToSummarize = entries.filter((entry) => !isContextPrefixEntry(entry));
  return (
    groupRuntimeEntriesByCompactRound(entriesToSummarize).length >= 2 &&
    entriesToSummarize.some((entry) => runtimeEntryRole(entry) === "assistant")
  );
}

export function estimateRuntimeEntryTokens(
  entries: readonly RuntimeMessageEntry[],
  options: { useMidConversationSystem?: boolean } = {},
): number {
  const providerMessages = buildProviderRequestMessages({
    entries,
    applyCacheControl: false,
    useMidConversationSystem: options.useMidConversationSystem,
  }).messages;
  return estimateMessageTokens(providerMessages);
}

export function truncateCompactSummaryRequestEntriesAfterPromptTooLong(options: {
  attempt: number;
  cause: unknown;
  entriesForSummary: readonly RuntimeMessageEntry[];
  logger?: CompactRetryLogger;
  traceContext: TraceContext;
  useMidConversationSystem?: boolean;
}): RuntimeMessageEntry[] | null {
  if (options.attempt >= MAX_COMPACT_PROMPT_TOO_LONG_RETRIES) {
    options.logger?.warn("Compact summary prompt was too long; retry limit reached", {
      ...traceContextToLogContext(options.traceContext),
      attempt: options.attempt,
      event: "compact.prompt_too_long.retry_limit",
      maxAttempts: MAX_COMPACT_PROMPT_TOO_LONG_RETRIES,
      module: "core.runtime",
      remainingMessages: options.entriesForSummary.length,
    });
    return null;
  }

  const truncated = truncateRuntimeEntriesForCompactRetry(
    options.entriesForSummary,
    options.cause,
    { useMidConversationSystem: options.useMidConversationSystem },
  );
  if (!truncated) {
    return null;
  }

  options.logger?.warn("Compact summary prompt was too long; retrying with older rounds dropped", {
    ...traceContextToLogContext(options.traceContext),
    attempt: options.attempt + 1,
    droppedMessages: options.entriesForSummary.length - truncated.length,
    event: "compact.prompt_too_long.retry",
    maxAttempts: MAX_COMPACT_PROMPT_TOO_LONG_RETRIES,
    module: "core.runtime",
    remainingMessages: truncated.length,
  });

  return truncated;
}

function splitRuntimeEntriesForCompactSelection(
  inputEntries: readonly RuntimeMessageEntry[],
  trigger: CompactTrigger,
): {
  bodyEntries: RuntimeMessageEntry[];
  groups: RuntimeMessageEntry[][];
  prefixEntries: RuntimeMessageEntry[];
  shouldPreserveRecent: boolean;
} {
  const entries = inputEntries.map(cloneRuntimeEntry);
  const prefixCount = countContextPrefixMessages(entries);
  const prefixEntries = entries.slice(0, prefixCount);
  const bodyEntries = entries.slice(prefixCount);

  return {
    bodyEntries,
    groups: groupRuntimeEntriesByCompactRound(bodyEntries),
    prefixEntries,
    shouldPreserveRecent: trigger === CompactTrigger.Auto || trigger === CompactTrigger.Reactive,
  };
}

/**
 * 把组边界的切点收敛到 tool pair 安全线。
 *
 * 返回的保留组数只会 ≥ 传入值：安全线要求某个 tool_use 也留在保留段时，就把包含它的整组
 * 一起保留，宁可在自动压缩时少摘要一轮，也不制造悬空 tool_result。安全切点退化到 0
 *（预算太小或历史自相矛盾）时返回全部组，让上层照常走“历史不足，跳过压缩”的既有分支。
 */
function resolveSafeGroupsToPreserve(
  split: {
    readonly bodyEntries: readonly RuntimeMessageEntry[];
    readonly groups: readonly RuntimeMessageEntry[][];
  },
  groupsToPreserve: number,
): number {
  if (groupsToPreserve <= 0 || split.groups.length === 0) return groupsToPreserve;

  const preservedEntryCount = split.groups
    .slice(-groupsToPreserve)
    .reduce((total, group) => total + group.length, 0);
  const desiredCutoff = split.bodyEntries.length - preservedEntryCount;
  if (desiredCutoff <= 0) return groupsToPreserve;

  const safe = safeCutoff(split.bodyEntries.map(toCompactCutoffMessage), desiredCutoff);
  if (safe >= desiredCutoff) return groupsToPreserve;

  const groupStarts: number[] = [];
  let offset = 0;
  for (const group of split.groups) {
    groupStarts.push(offset);
    offset += group.length;
  }

  // 切点回退到“包含 safe 位置的那一组”的起点；组边界永远整体保留或整体摘要。
  let firstPreservedGroup = split.groups.length - groupsToPreserve;
  while (firstPreservedGroup > 0 && (groupStarts[firstPreservedGroup] ?? 0) > safe) {
    firstPreservedGroup -= 1;
  }
  return split.groups.length - firstPreservedGroup;
}

/** runtime entry → 纯函数输入；附件按 user 处理，不参与 tool pair 配对。 */
function toCompactCutoffMessage(entry: RuntimeMessageEntry): CompactCutoffMessage {
  if (isRuntimeAttachmentEntry(entry)) return { role: "user" };
  const { message } = entry;
  return {
    role: message.role,
    ...(message.toolCallId === undefined ? {} : { toolCallId: message.toolCallId }),
    ...(message.toolCalls === undefined || message.toolCalls.length === 0
      ? {}
      : { toolCalls: message.toolCalls }),
  };
}

function countRecentGroupsToPreserveAfterPromptTooLong(
  groupsForSummary: readonly RuntimeMessageEntry[][],
  promptTooLongCause: unknown,
  options: { useMidConversationSystem?: boolean } = {},
): number {
  const tokenGap = getPromptTooLongTokenGap(promptTooLongCause);
  if (tokenGap === undefined) {
    return 1;
  }

  const groupTokenEstimates = estimateCompactGroupTokens(groupsForSummary, {
    useMidConversationSystem: options.useMidConversationSystem,
  });
  return countRecentGroupsToCoverTokenGap(groupTokenEstimates, groupsForSummary.length, tokenGap);
}

function countRecentGroupsToCoverTokenGap(
  groupTokenEstimates: readonly number[],
  groupCount: number,
  tokenGap: number,
): number {
  if (tokenGap <= 0 || groupCount <= 0) {
    return 0;
  }

  let tokensCovered = 0;
  let groupsCovered = 0;
  for (let index = groupCount - 1; index >= 0; index -= 1) {
    tokensCovered += groupTokenEstimates[index] ?? 0;
    groupsCovered += 1;
    if (tokensCovered >= tokenGap) break;
  }

  if (groupsCovered >= groupCount - 1) {
    return Math.max(1, Math.floor(groupCount / 2));
  }
  return Math.max(1, groupsCovered);
}

function estimateCompactGroupTokens(
  groups: readonly RuntimeMessageEntry[][],
  options: { useMidConversationSystem?: boolean } = {},
): number[] {
  return groups.map((group) =>
    estimateRuntimeEntryTokens(group, {
      useMidConversationSystem: options.useMidConversationSystem,
    }),
  );
}

function truncateRuntimeEntriesForCompactRetry(
  entries: readonly RuntimeMessageEntry[],
  promptTooLongCause: unknown,
  options: { useMidConversationSystem?: boolean } = {},
): RuntimeMessageEntry[] | null {
  const prefix: RuntimeMessageEntry[] = [];
  let index = 0;
  while (index < entries.length && isContextPrefixEntry(entries[index]!)) {
    prefix.push(cloneRuntimeEntry(entries[index]!));
    index += 1;
  }

  let candidates = entries.slice(index);
  if (candidates[0] && isCompactPromptTooLongRetryMarker(candidates[0])) {
    candidates = candidates.slice(1);
  }

  const groups = groupRuntimeEntriesByCompactRound(candidates);
  if (groups.length < 2) return null;

  const tokenGap = getPromptTooLongTokenGap(promptTooLongCause);
  let dropCount = 0;
  if (tokenGap !== undefined) {
    let droppedTokens = 0;
    for (const group of groups) {
      droppedTokens += estimateRuntimeEntryTokens(group, {
        useMidConversationSystem: options.useMidConversationSystem,
      });
      dropCount += 1;
      if (droppedTokens >= tokenGap) break;
    }
  } else {
    dropCount = Math.max(1, Math.floor(groups.length * 0.2));
  }

  dropCount = Math.min(dropCount, groups.length - 1);
  if (dropCount < 1) return null;

  const sliced = groups.slice(dropCount).flat().map(cloneRuntimeEntry);
  if (sliced.length === 0) return null;

  const needsMarker = sliced[0] && runtimeEntryRole(sliced[0]) === "assistant";
  return [
    ...prefix,
    ...(needsMarker
      ? [
          {
            message: {
              role: "user" as const,
              content: COMPACT_PROMPT_TOO_LONG_RETRY_MARKER,
            },
          },
        ]
      : []),
    ...sliced,
  ];
}

function isCompactPromptTooLongRetryMarker(entry: RuntimeMessageEntry): boolean {
  if (isRuntimeAttachmentEntry(entry)) return false;
  return (
    entry.message.role === "user" &&
    modelMessageContentToText(entry.message.content) === COMPACT_PROMPT_TOO_LONG_RETRY_MARKER
  );
}

function groupRuntimeEntriesByCompactRound(
  entries: readonly RuntimeMessageEntry[],
): RuntimeMessageEntry[][] {
  // 服务端内置工具把一条持久化 assistant 拆成多条 runtime assistant；共用 compactGroupKey 的
  // 必须算作一组，否则保留组数与 selectPersistedCompactTail 按数据库消息算出的边界不一致。
  return groupByAssistantStartedRounds(entries, runtimeEntryRole, runtimeEntryCompactGroupKey);
}

function runtimeEntryCompactGroupKey(entry: RuntimeMessageEntry): string | undefined {
  return isRuntimeAttachmentEntry(entry) ? undefined : entry.compactGroupKey;
}

function positiveInt(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value) || value < 0) return undefined;
  return Math.floor(value);
}

function getPromptTooLongTokenGap(cause: unknown): number | undefined {
  let current: unknown = cause;
  const seen = new WeakSet<object>();

  for (let depth = 0; depth <= 6; depth += 1) {
    if (typeof current === "string") {
      const gap = parsePromptTooLongTokenGap(current);
      if (gap !== undefined) return gap;
      return undefined;
    }
    if (current === undefined || current === null || typeof current !== "object") {
      return undefined;
    }
    if (seen.has(current)) return undefined;
    seen.add(current);

    const record = current as Record<string, unknown>;
    for (const key of ["message", "errorDetails", "details", "body"]) {
      const value = record[key];
      if (typeof value === "string") {
        const gap = parsePromptTooLongTokenGap(value);
        if (gap !== undefined) return gap;
      }
    }
    current = record.cause ?? record.lastError ?? record.error;
  }

  return undefined;
}

function parsePromptTooLongTokenGap(message: string): number | undefined {
  const match = message.match(/(\d[\d,]*)\s*tokens?\s*>\s*(\d[\d,]*)/i);
  if (!match) return undefined;

  const actual = Number(match[1]?.replace(/,/g, ""));
  const limit = Number(match[2]?.replace(/,/g, ""));
  if (!Number.isFinite(actual) || !Number.isFinite(limit) || actual <= limit) {
    return undefined;
  }
  return Math.ceil(actual - limit);
}

function cloneRuntimeEntry(entry: RuntimeMessageEntry): RuntimeMessageEntry {
  return cloneRuntimeMessageEntry(entry);
}

function runtimeEntryRole(entry: RuntimeMessageEntry): "system" | "user" | "assistant" | "tool" {
  if (isRuntimeAttachmentEntry(entry)) return "user";
  return entry.message.role;
}

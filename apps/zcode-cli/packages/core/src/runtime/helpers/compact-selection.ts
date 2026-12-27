import {
  COMPACT_PROMPT_TOO_LONG_RETRY_MARKER,
  CompactTrigger,
  MAX_COMPACT_PROMPT_TOO_LONG_RETRIES,
  countContextPrefixMessages,
  estimateMessageTokens,
  traceContextToLogContext,
} from "../deps.js";
import type { TraceContext } from "../deps.js";
import {
  cloneRuntimeMessageEntry,
  isContextPrefixEntry,
  isRuntimeAttachmentEntry,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import {
  groupByAssistantStartedRounds,
  scanToolPairs,
  type CompactCutoffMessage,
} from "../../compact/rounds.js";
export type { CompactCutoffMessage } from "../../compact/rounds.js";
import { buildProviderRequestMessages } from "./provider-request-messages.js";

interface CompactRetryLogger {
  warn(message: string, context?: Record<string, unknown>): void;
}

/** 0 表示当前预算内没有安全切点，不允许制造或重放工具结果。 */
export const UNSAFE_COMPACT_CUTOFF = 0;

/**
 * 两侧都要能作为独立历史：不能把孤儿藏到摘要里，也不能把未完成调用吞进摘要。
 * 只记录不超过预算的最后一个闭合边界；扫描继续到末尾以排除保留段中的孤儿。
 * 请求重试要直接发送后缀，因此与允许在途尾部的常规选组不同，后缀也必须完整。
 */
export function safeCutoff(
  messages: readonly CompactCutoffMessage[],
  budget: number,
  options: {
    groupEnds?: ReadonlySet<number>;
    requireClosedTail?: boolean;
    assistantGroupKey?: (index: number) => string | undefined;
  } = {},
): number {
  if (!(budget > 0)) return UNSAFE_COMPACT_CUTOFF;
  let cutoff = UNSAFE_COMPACT_CUTOFF;
  let beforeRound = UNSAFE_COMPACT_CUTOFF;
  const state = scanToolPairs(messages, {
    assistantGroupKey: options.assistantGroupKey,
    assistant: (_, startsRound) => {
      // 后续分片可能在预算之外才出现。即使前一片所有调用已闭合，也要撤销组内切点。
      if (startsRound) beforeRound = cutoff;
      else cutoff = beforeRound;
    },
    closedBoundary: (end) => {
      if (end <= budget && (!options.groupEnds || options.groupEnds.has(end))) cutoff = end;
    },
  });
  if (state === "invalid" || (options.requireClosedTail && state === "open")) {
    return UNSAFE_COMPACT_CUTOFF;
  }
  return cutoff;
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
  // 保留组数是下限，尤其 Partial 不能为了凑摘要悄悄吃掉最后一个必须保留的组。
  const groupsToPreserve = split.shouldPreserveRecent
    ? Math.max(1, positiveInt(input.minimumGroupsToPreserve) ?? 0)
    : 0;
  // 手动全量压缩不能悄悄改成部分压缩。无完整边界时保留全部，交给既有 skip 分支。
  const summaryCount = safeGroupCount(
    split.bodyEntries,
    split.groups,
    split.groups.length - groupsToPreserve,
    !split.shouldPreserveRecent,
  );
  // 切点退到零时没有任何正文可发；不能把孤立前缀误当摘要请求，也不能从原历史剥掉前缀。
  if (summaryCount === 0 || !hasSafeCompactPrefix(split.prefixEntries)) {
    return {
      entriesForSummary: [],
      groupsPreserved: split.groups.length,
      // 跳过时保留原条目；再克隆会丢弃空 ID，还可能对畸形 toolCalls 调用 map。
      preservedEntries: input.entries.slice(),
      totalGroups: split.groups.length,
    };
  }
  return {
    entriesForSummary: [...split.prefixEntries, ...split.groups.slice(0, summaryCount).flat()].map(
      cloneRuntimeEntry,
    ),
    groupsPreserved: split.groups.length - summaryCount,
    preservedEntries: split.groups.slice(summaryCount).flat().map(cloneRuntimeEntry),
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
): readonly RuntimeMessageEntry[] {
  // 与选组共用连续前缀长度；正文中的 system 或提醒形回执已实际发送，不能从边界计数剔除。
  const prefixCount = countContextPrefixMessages(entries);
  return prefixCount ? entries.slice(prefixCount) : entries;
}

export function hasEnoughRuntimeEntriesToCompact(entries: readonly RuntimeMessageEntry[]): boolean {
  // auto 每步只需要知道是否出现第二组。与 groupByAssistantStartedRounds 同口径，
  // 第一组可以是 user/attachment；只有新的 assistant（非同键分片）才能开始第二组。
  let hasFirstGroup = false;
  let firstAssistantKey: string | undefined;
  for (const entry of entries) {
    if (!hasFirstGroup && isContextPrefixEntry(entry)) continue;
    if (!isRuntimeAttachmentEntry(entry) && entry.message.role === "assistant") {
      if (hasFirstGroup && (!entry.compactGroupKey || entry.compactGroupKey !== firstAssistantKey)) {
        return true;
      }
      firstAssistantKey = entry.compactGroupKey;
    }
    hasFirstGroup = true;
  }
  return false;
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
    { retry: options.attempt > 0, useMidConversationSystem: options.useMidConversationSystem },
  );
  if (!truncated) {
    return null;
  }

  options.logger?.warn("Compact summary prompt was too long; retrying with older rounds dropped", {
    ...traceContextToLogContext(options.traceContext),
    attempt: options.attempt + 1,
    droppedMessages: truncated.droppedMessages,
    event: "compact.prompt_too_long.retry",
    maxAttempts: MAX_COMPACT_PROMPT_TOO_LONG_RETRIES,
    module: "core.runtime",
    remainingMessages: truncated.entries.length,
  });

  return truncated.entries;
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
  // 分组和预估只读；真正返回给摘要、保留段的条目才各拷贝一次。
  const prefixCount = countContextPrefixMessages(inputEntries);
  const prefixEntries = inputEntries.slice(0, prefixCount);
  const bodyEntries = inputEntries.slice(prefixCount);

  return {
    bodyEntries,
    groups: groupRuntimeEntriesByCompactRound(bodyEntries),
    prefixEntries,
    shouldPreserveRecent: preservesCompactTail(trigger),
  };
}

/** 部分摘要与自动压缩共享保留策略，初选和超窗重选不能走两套触发判断。 */
export function preservesCompactTail(trigger: CompactTrigger): boolean {
  return trigger === CompactTrigger.Auto || trigger === CompactTrigger.Reactive || trigger === CompactTrigger.Partial;
}

/**
 * 先求配对切点再向前取整，会把同一 compactGroupKey 内已闭合的另一对重新拆开。
 * 因此仅在整组末尾记录闭合点；组数还是持久化保留段的唯一定位依据。
 */
function safeGroupCount(
  entries: readonly RuntimeMessageEntry[],
  groups: readonly RuntimeMessageEntry[][],
  requestedGroups: number,
  requireClosedTail: boolean,
): number {
  if (requestedGroups <= 0) return 0;
  const ends: number[] = [];
  let end = 0;
  for (let index = 0; index < requestedGroups; index++) {
    end += groups[index]!.length;
    ends.push(end);
  }
  const cutoff = safeCutoff(
    entries.map((entry) => (isRuntimeAttachmentEntry(entry) ? { role: "user" } : entry.message)),
    end,
    {
      assistantGroupKey: (index) => runtimeEntryCompactGroupKey(entries[index]!),
      groupEnds: new Set(ends),
      requireClosedTail,
    },
  );
  return ends.indexOf(cutoff) + 1;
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

// 前缀也会发送给模型。旧版 user 回执可能以 <system-reminder> 起头，不能被前缀识别吞掉，
// 也不能让错误角色的声明或回执绕过正文的有序配对校验。
function hasSafeCompactPrefix(entries: readonly RuntimeMessageEntry[]): boolean {
  return scanToolPairs(
    entries.map((entry) => (isRuntimeAttachmentEntry(entry) ? { role: "user" } : entry.message)),
    {},
  ) === "closed";
}

function truncateRuntimeEntriesForCompactRetry(
  entries: readonly RuntimeMessageEntry[],
  promptTooLongCause: unknown,
  options: { retry: boolean; useMidConversationSystem?: boolean },
): { entries: RuntimeMessageEntry[]; droppedMessages: number } | null {
  const index = countContextPrefixMessages(entries);
  const prefixEntries = entries.slice(0, index);
  if (!hasSafeCompactPrefix(prefixEntries)) return null;
  const prefix = prefixEntries.map(cloneRuntimeEntry);
  let candidates = entries.slice(index);
  // 首次请求没有合成标记；不能因用户输入与标记同文就额外丢掉一整轮。
  if (options.retry && candidates[0] && isCompactPromptTooLongRetryMarker(candidates[0])) {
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

  // 摘要重试与首次选组共享配对截止。不能前进时停止，不能为满足 token gap 跨越安全边界。
  dropCount = safeGroupCount(candidates, groups, Math.min(dropCount, groups.length - 1), true);
  if (dropCount < 1) return null;

  const sliced = groups.slice(dropCount).flat().map(cloneRuntimeEntry);
  if (sliced.length === 0) return null;

  // 新增或沿用一个标记都不改变实际丢弃数。
  const droppedMessages = candidates.length - sliced.length;
  if (runtimeEntryRole(sliced[0]!) === "assistant") {
    prefix.push({ message: { role: "user", content: COMPACT_PROMPT_TOO_LONG_RETRY_MARKER } });
  }
  return { entries: [...prefix, ...sliced], droppedMessages };
}

function isCompactPromptTooLongRetryMarker(entry: RuntimeMessageEntry): boolean {
  return (
    !isRuntimeAttachmentEntry(entry) &&
    !entry.metadata &&
    entry.message.role === "user" &&
    entry.message.toolCallId === undefined &&
    entry.message.toolName === undefined &&
    entry.message.modelCallWrapper === undefined &&
    entry.message.toolCalls === undefined &&
    entry.message.content === COMPACT_PROMPT_TOO_LONG_RETRY_MARKER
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

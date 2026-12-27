// 修复原因（2026-12-27）：选组与文件补回共用消息视图，经 runtime/deps 取值会从历史恢复绕回 helpers。
import { CompactTrigger, traceContextToLogContext, type TraceContext } from "@zcode/contracts";
import {
  COMPACT_PROMPT_TOO_LONG_RETRY_MARKER,
  MAX_COMPACT_PROMPT_TOO_LONG_RETRIES,
  estimateMessageTokens,
} from "../../compact/manual.js";
import {
  cloneRuntimeMessageEntry,
  countContextPrefixMessages,
  isContextPrefixEntry,
  isRuntimeAttachmentEntry,
  type ModelInputMessage,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import {
  groupByAssistantStartedRounds,
  scanToolPairs,
  type CompactMessageSource,
} from "../../compact/rounds.js";
export type { CompactCutoffMessage } from "../../compact/rounds.js";
import { buildProviderRequestMessages } from "./provider-request-messages.js";

interface CompactRetryLogger {
  warn(message: string, context?: Record<string, unknown>): void;
}

/** 0 表示当前预算内没有安全切点，不允许制造或重放工具结果。 */
export const UNSAFE_COMPACT_CUTOFF = 0;
const MIN_SUMMARY_GROUPS = 2;
const MANUAL_RETRY_DROP_RATIO = 0.2;

/** 附件占原位置，但不声明或消费工具调用。只读视图避免为每次校验复制整个消息数组。 */
export function runtimeCompactMessages(
  entries: readonly RuntimeMessageEntry[],
): CompactMessageSource<ModelInputMessage> {
  const attachment: ModelInputMessage = { role: "user", content: "" };
  return {
    length: entries.length,
    at(index) {
      const entry = entries.at(index);
      return entry && (isRuntimeAttachmentEntry(entry) ? attachment : entry.message);
    },
  };
}

/** 投影会复制 toolCalls、改写包装名并省掉空 ID；必须在这些操作之前核对原始声明。 */
export function isSafeRuntimeCompactHistory(
  entries: readonly RuntimeMessageEntry[],
  requireClosedTail: boolean,
): boolean {
  const state = scanToolPairs(runtimeCompactMessages(entries), {
    requireCallNames: true,
    assistantGroupKey: (index) => runtimeEntryCompactGroupKey(entries[index]!),
  });
  return state === "closed" || (!requireClosedTail && state === "open");
}

/**
 * 两侧都要能作为独立历史：不能把孤儿藏到摘要里，也不能把未完成调用吞进摘要。
 * 只记录不超过预算的最后一个闭合边界；扫描继续到末尾以排除保留段中的孤儿。
 * 请求重试要直接发送后缀，因此与允许在途尾部的常规选组不同，后缀也必须完整。
 */
export function safeCutoff(
  messages: CompactMessageSource,
  budget: number,
  options: {
    groupEnds?: Pick<ReadonlySet<number>, "has">;
    requireClosedTail?: boolean;
    requireCallNames?: boolean;
    assistantGroupKey?: (index: number) => string | undefined;
  } = {},
): number {
  if (!(budget > 0)) return UNSAFE_COMPACT_CUTOFF;
  let cutoff = UNSAFE_COMPACT_CUTOFF;
  let beforeRound = UNSAFE_COMPACT_CUTOFF;
  const state = scanToolPairs(messages, {
    requireCallNames: options.requireCallNames,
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
  return selectFromSplit(split, groupsToPreserve);
}

function selectFromSplit(
  split: ReturnType<typeof splitRuntimeEntriesForCompactSelection>,
  groupsToPreserve: number,
): CompactEntrySelection {
  // 手动全量压缩不能悄悄改成部分压缩。无完整边界时保留全部，交给既有 skip 分支。
  const summaryCount = safeGroupCount(
    split.bodyEntries,
    split.groups,
    split.groups.length - groupsToPreserve,
    !split.shouldPreserveRecent,
  );
  // 切点退到零时没有任何正文可发；不能把孤立前缀误当摘要请求，也不能从原历史剥掉前缀。
  if (summaryCount === 0 || !isSafeRuntimeCompactHistory(split.prefixEntries, true)) {
    return {
      entriesForSummary: [],
      groupsPreserved: split.groups.length,
      // 跳过时保留原条目；再克隆会丢弃空 ID，还可能对畸形 toolCalls 调用 map。
      preservedEntries: split.entries.slice(),
      totalGroups: split.groups.length,
    };
  }
  const groupsPreserved = split.groups.length - summaryCount;
  let cutoff = split.entries.length;
  for (let index = summaryCount; index < split.groups.length; index++) cutoff -= split.groups[index]!.length;
  return {
    entriesForSummary: split.entries.slice(0, cutoff).map(cloneRuntimeMessageEntry),
    groupsPreserved,
    preservedEntries: split.entries.slice(cutoff).map(cloneRuntimeMessageEntry),
    totalGroups: split.groups.length,
  };
}

interface CompactOverflowInput {
  entries: readonly RuntimeMessageEntry[];
  promptTooLongCause: unknown;
  trigger: CompactTrigger;
  useMidConversationSystem?: boolean;
}

export function selectCompactEntriesAfterPromptTooLong(
  input: CompactOverflowInput & { currentGroupsPreserved: number },
): CompactEntrySelection | null {
  return selectForOverflow(input, input.currentGroupsPreserved);
}

export function selectCompactEntriesForInitialPromptTooLong(
  input: CompactOverflowInput,
): CompactEntrySelection | null {
  return selectForOverflow(input, undefined);
}

function selectForOverflow(
  input: CompactOverflowInput,
  currentGroupsPreserved: number | undefined,
): CompactEntrySelection | null {
  if (!preservesCompactTail(input.trigger)) return null;
  const initial = currentGroupsPreserved === undefined;
  let gap = getPromptTooLongTokenGap(input.promptTooLongCause);
  if (initial && gap === undefined) return null;
  const kept = currentGroupsPreserved ?? 1;
  if (!Number.isSafeInteger(kept) || kept < 0) return null;
  const split = splitRuntimeEntriesForCompactSelection(input.entries, input.trigger);
  const summaryGroups = split.groups.length - kept;
  if (summaryGroups <= MIN_SUMMARY_GROUPS || !isSafeRuntimeCompactHistory(input.entries, false)) return null;

  // 初选缺口来自主请求，先扣默认保留的最后一组；重选缺口来自摘要，不再计算已移出的组。
  // 按需从尾部估算，避免为了几条近期消息重复渲染整段历史、媒体和巨大工具参数。
  if (initial && gap !== undefined) {
    gap -= estimateRuntimeEntryTokens(split.groups[summaryGroups]!, input);
    if (gap <= 0) return null;
  }
  let move = 1;
  if (gap !== undefined) {
    move = 0;
    for (let index = summaryGroups - 1; index >= MIN_SUMMARY_GROUPS; index--) {
      gap -= estimateRuntimeEntryTokens(split.groups[index]!, input);
      move++;
      if (gap <= 0) break;
    }
    // 即使移走所有可移动组也填不满缺口时沿用折半策略，不能把必留的摘要正文也投影一遍。
    if (gap > 0) move = Math.min(move, Math.floor(summaryGroups / 2));
  }
  const next = selectFromSplit(split, kept + move);
  return hasEnoughRuntimeEntriesToCompact(next.entriesForSummary) ? next : null;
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

function compactRetryLogContext(context: TraceContext) {
  // 保持 runtime/deps 的优先级：契约投影最后展开 attributes，不能让其中的同名字段覆盖本次 queryId。
  return { ...traceContextToLogContext(context), queryId: context.queryId };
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
      ...compactRetryLogContext(options.traceContext),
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
  if (!truncated) return null;

  options.logger?.warn("Compact summary prompt was too long; retrying with older rounds dropped", {
    ...compactRetryLogContext(options.traceContext),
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
  entries: readonly RuntimeMessageEntry[],
  trigger: CompactTrigger,
) {
  // 分组和预估只读；真正返回给摘要、保留段的条目才各拷贝一次。
  const prefixCount = countContextPrefixMessages(entries);
  const bodyEntries = prefixCount ? entries.slice(prefixCount) : entries;
  return {
    entries,
    bodyEntries,
    groups: groupRuntimeEntriesByCompactRound(bodyEntries),
    prefixEntries: entries.slice(0, prefixCount),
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
  const groupEnds = new Map<number, number>();
  let end = 0;
  for (let index = 0; index < requestedGroups; index++) {
    end += groups[index]!.length;
    groupEnds.set(end, index + 1);
  }
  const cutoff = safeCutoff(runtimeCompactMessages(entries), end, {
    assistantGroupKey: (index) => runtimeEntryCompactGroupKey(entries[index]!),
    groupEnds,
    requireClosedTail,
    requireCallNames: true,
  });
  return groupEnds.get(cutoff) ?? 0;
}

function truncateRuntimeEntriesForCompactRetry(
  entries: readonly RuntimeMessageEntry[],
  promptTooLongCause: unknown,
  options: { retry: boolean; useMidConversationSystem?: boolean },
): { entries: RuntimeMessageEntry[]; droppedMessages: number } | null {
  // 重试后缀将直接发出，连末尾在途调用也不允许。不能先克隆或按组估算再发现损坏。
  if (!isSafeRuntimeCompactHistory(entries, true)) return null;
  const prefixCount = countContextPrefixMessages(entries);
  const first = entries[prefixCount];
  // 首次请求没有合成标记；不能因用户输入与标记同文就额外丢掉一整轮。
  const skipMarker = options.retry && first && isCompactPromptTooLongRetryMarker(first);
  const candidates = entries.slice(prefixCount + (skipMarker ? 1 : 0));
  const groups = groupRuntimeEntriesByCompactRound(candidates);
  if (groups.length < 2) return null;

  const tokenGap = getPromptTooLongTokenGap(promptTooLongCause);
  let dropCount = 0;
  if (tokenGap !== undefined) {
    let droppedTokens = 0;
    while (dropCount < groups.length - 1 && droppedTokens < tokenGap) {
      droppedTokens += estimateRuntimeEntryTokens(groups[dropCount]!, options);
      dropCount++;
    }
  } else {
    dropCount = Math.max(1, Math.floor(groups.length * MANUAL_RETRY_DROP_RATIO));
  }

  // 摘要重试与首次选组共享配对截止。不能前进时停止，不能为满足 token gap 跨越安全边界。
  dropCount = safeGroupCount(candidates, groups, dropCount, true);
  if (dropCount < 1) return null;
  let droppedMessages = 0;
  for (let index = 0; index < dropCount; index++) droppedMessages += groups[index]!.length;
  const prefix = entries.slice(0, prefixCount).map(cloneRuntimeMessageEntry);
  if (runtimeEntryRole(candidates[droppedMessages]!) === "assistant") {
    prefix.push({ message: { role: "user", content: COMPACT_PROMPT_TOO_LONG_RETRY_MARKER } });
  }
  return { entries: prefix.concat(candidates.slice(droppedMessages).map(cloneRuntimeMessageEntry)), droppedMessages };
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

function runtimeEntryRole(entry: RuntimeMessageEntry): "system" | "user" | "assistant" | "tool" {
  if (isRuntimeAttachmentEntry(entry)) return "user";
  return entry.message.role;
}

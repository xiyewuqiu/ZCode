import {
  CompactPhase,
  CompactReason,
  CompactTrigger,
  countContextPrefixMessages,
  isCoreError,
  maybeLocalMicrocompactMessages,
} from "../deps.js";
import type { LocalMicrocompactPolicyConfig } from "../deps.js";
import {
  cloneRuntimeMessageEntry,
  invalidateRuntimeTokenUsage,
  isRuntimeAttachmentEntry,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import { buildProviderRequestMessages } from "./provider-request-messages.js";
import { isSafeRuntimeCompactHistory } from "./compact-selection.js";

export {
  replaceReadFileStateAfterCompact,
  restorePostCompactFiles,
} from "./compact-post-reminders.js";
export type { CompactEntrySelection } from "./compact-selection.js";
export { countCompactPreservedRuntimeMessages } from "./compact-preservation.js";
export {
  estimateRuntimeEntryTokens,
  getRuntimeEntriesToSummarize,
  hasEnoughRuntimeEntriesToCompact,
  selectCompactEntries,
  selectCompactEntriesAfterPromptTooLong,
  selectCompactEntriesForInitialPromptTooLong,
  truncateCompactSummaryRequestEntriesAfterPromptTooLong,
} from "./compact-selection.js";

export interface RuntimeMicrocompactResult {
  decision: ReturnType<typeof maybeLocalMicrocompactMessages>["decision"];
  entries: readonly RuntimeMessageEntry[];
  payload?: ReturnType<typeof maybeLocalMicrocompactMessages>["payload"];
}

export function defaultCompactPhaseForTrigger(trigger: CompactTrigger): CompactPhase {
  switch (trigger) {
    case CompactTrigger.Auto:
      return CompactPhase.PreRequest;
    case CompactTrigger.Reactive:
      return CompactPhase.Reactive;
    case CompactTrigger.Manual:
    case CompactTrigger.Partial:
    case CompactTrigger.SessionMemory:
      return CompactPhase.StandaloneTurn;
  }
}

export function defaultCompactReasonForTrigger(trigger: CompactTrigger): CompactReason {
  switch (trigger) {
    case CompactTrigger.Auto:
      return CompactReason.ContextLimit;
    case CompactTrigger.Reactive:
      return CompactReason.ProviderOverflow;
    case CompactTrigger.Manual:
    case CompactTrigger.Partial:
      return CompactReason.UserRequested;
    case CompactTrigger.SessionMemory:
      return CompactReason.ContextLimit;
  }
}

export function compactFailureReasonFromError(error: unknown): string {
  if (isCoreError(error)) {
    return error.type;
  }
  return error instanceof Error && error.message.length > 0 ? error.message : "unknown";
}

export function buildPostCompactRuntimeEntries(
  activeEntries: readonly RuntimeMessageEntry[],
  summaryEntry: RuntimeMessageEntry,
  options: {
    leadingReminderEntries?: readonly RuntimeMessageEntry[];
    postCompactReminderEntries?: readonly RuntimeMessageEntry[];
    preservedEntries?: readonly RuntimeMessageEntry[];
  } = {},
): RuntimeMessageEntry[] {
  // compact 后只保留 metadata 标记的 prefix，避免用户 literal <system-reminder> 被文本规则误留。
  const prefixCount = countContextPrefixMessages(activeEntries);
  return [
    ...activeEntries.slice(0, prefixCount).map(cloneRuntimeEntry),
    ...(options.leadingReminderEntries ?? []).map(cloneRuntimeEntry),
    cloneRuntimeEntry(summaryEntry),
    ...(options.preservedEntries ?? []).map(cloneCompactPreservedRuntimeEntry),
    ...(options.postCompactReminderEntries ?? []).map(cloneRuntimeEntry),
  ];
}

export function getTrailingRuntimeUserEntries(
  entries: readonly RuntimeMessageEntry[],
): RuntimeMessageEntry[] {
  // 兼容历史用 user 承载回执，尾部提取不能把它从声明上拆开；长尾一次切片，避免逐项 unshift。
  let start = entries.length;
  while (start > 0) {
    const entry = entries[start - 1]!;
    if (!isRuntimeAttachmentEntry(entry)) {
      const { role, toolCallId, toolName, modelCallWrapper } = entry.message;
      if (role !== "user" || toolCallId !== undefined || toolName !== undefined || modelCallWrapper !== undefined) break;
    }
    start--;
  }
  return entries.slice(start).map(cloneRuntimeEntry);
}

export function maybeLocalMicrocompactRuntimeEntries(input: {
  config?: LocalMicrocompactPolicyConfig;
  entries: readonly RuntimeMessageEntry[];
  lastAssistantCompletedAtMs?: number;
  nowMs?: number;
  useMidConversationSystem?: boolean;
}): RuntimeMicrocompactResult {
  // provider 投影会先 map 工具声明并改写包装名；坏历史必须在此之前跳过，不能让清理路径抛错或吞掉孤儿。
  if (!isSafeRuntimeCompactHistory(input.entries, true)) {
    return {
      entries: input.entries,
      decision: {
        reason: "no_candidates",
        estimatedTokenCount: 0,
        thresholdTokens: input.config?.thresholdTokens,
      },
    };
  }
  const projection = buildProviderRequestMessages({
    entries: input.entries,
    applyCacheControl: false,
    useMidConversationSystem: input.useMidConversationSystem,
  });
  const result = maybeLocalMicrocompactMessages({
    config: input.config,
    lastAssistantCompletedAtMs: input.lastAssistantCompletedAtMs,
    messages: projection.messages,
    resolveAssistantGroupKey: (index) => {
      const source = projection.sourceEntries[index];
      return source && !isRuntimeAttachmentEntry(source) ? source.compactGroupKey : undefined;
    },
    resolvePairMessage: (index) => {
      const source = projection.sourceEntries[index];
      return source && !isRuntimeAttachmentEntry(source) ? source.message : undefined;
    },
    nowMs: input.nowMs,
  });

  if (!result.payload) {
    return {
      decision: result.decision,
      entries: input.entries,
    };
  }

  // MCS 会移动提醒，但不会打乱回执的相对顺序。同一条目可能借用多次，不能按对象或调用 ID
  // 全局回写；双游标按每次出现的位置核对来源，避免为整段历史再建一张映射表。
  let projectedIndex = 0;
  let prefixChanged = false;
  const entries = input.entries.slice();
  for (const [sourceIndex, entry] of input.entries.entries()) {
    if (isRuntimeAttachmentEntry(entry)) continue;
    if (entry.message.toolCallId) {
      while (projectedIndex < projection.messages.length && !projection.messages[projectedIndex]!.toolCallId) {
        projectedIndex++;
      }
      const index = projectedIndex++;
      const projected = result.messages[index];
      // 无法证明一一对应时撤销本次投影；不能跳过错位项，误改下一批同 ID 的结果。
      if (!projected || projection.sourceEntries[index] !== entry || projected.toolCallId !== entry.message.toolCallId) {
        return { entries: input.entries, decision: { ...result.decision, reason: "no_candidates" } };
      }
      if (projected !== projection.messages[index]) {
        prefixChanged = true;
        entries[sourceIndex] = { ...entry, message: { ...entry.message, content: projected.content } };
      }
    }
    // 新前缀不再等于已计量请求：仅失效改动之后的旧锚点。之前的真实 usage 仍然可用，
    // 后续 auto compact / preflight 从它开始估增量，不修改持久化的计费事实。
    if (prefixChanged && entry.message.role === "assistant" && entry.tokens) {
      entries[sourceIndex] = { ...entry, tokens: invalidateRuntimeTokenUsage(entry.tokens) };
    }
  }

  return {
    decision: result.decision,
    entries,
    payload: result.payload,
  };
}

function cloneRuntimeEntry(entry: RuntimeMessageEntry): RuntimeMessageEntry {
  return cloneRuntimeMessageEntry(entry);
}

function cloneCompactPreservedRuntimeEntry(entry: RuntimeMessageEntry): RuntimeMessageEntry {
  const cloned = cloneRuntimeEntry(entry);
  if (cloned.kind === "attachment" || cloned.message.role !== "assistant" || !cloned.tokens) {
    return cloned;
  }
  return {
    ...cloned,
    tokens: invalidateRuntimeTokenUsage(cloned.tokens),
  };
}

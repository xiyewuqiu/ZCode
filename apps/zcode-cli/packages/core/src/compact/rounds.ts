export interface CompactCutoffMessage {
  readonly role: string;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly compactGroupKey?: string;
  readonly modelCallWrapper?: string;
  readonly toolCalls?: readonly {
    readonly id: string;
    readonly name?: string;
    readonly modelCallWrapper?: string;
  }[];
}

/**
 * 只在本次扫描维护在途调用。结果消费一次声明，闭合后的 ID 能被下一批复用。
 * 修复原因：按全历史最后一次 ID 查找会把早到的孤儿配给未来调用；按结果相邻性
 * 分组又会把交错返回的旧结果归到新批次。摘要、微压缩及读取恢复共用同一条有序配对规则。
 */
export function scanToolPairs(
  messages: readonly CompactCutoffMessage[],
  visit: {
    assistantGroupKey?: (index: number) => string | undefined;
    assistant?: (index: number, startsRound: boolean) => void;
    closedBoundary?: (cutoff: number) => void;
    pair?: (assistantIndex: number, resultIndex: number, callIndex: number) => void;
  },
): "invalid" | "open" | "closed" {
  const pending = new Map<string, { assistantIndex: number; callIndex: number }>();
  const seenGroups = new Set<string>();
  let lastKey: string | undefined;
  for (const [index, message] of messages.entries()) {
    // 回执即使丢了 ID 也可能残留工具名或包装；投影会把它当结果，不能按普通 user 文本放行。
    if (!message) return "invalid";
    const calls = message.toolCalls;
    if (calls !== undefined && !Array.isArray(calls)) return "invalid";
    if (message.role !== "assistant" && calls?.length) return "invalid";
    if (message.toolName !== undefined && typeof message.toolName !== "string") return "invalid";
    const receipt = message.role === "tool" || message.toolCallId !== undefined ||
      message.toolName !== undefined || message.modelCallWrapper !== undefined;
    if (receipt && message.role !== "tool" && message.role !== "user") return "invalid";
    if (message.role === "assistant") {
      const key = visit.assistantGroupKey?.(index) ?? message.compactGroupKey;
      const startsRound = key === undefined || key !== lastKey;
      if (startsRound && key !== undefined) {
        // 分片键是持久化消息 ID。跨另一条 assistant 再出现时，无法用连续的保留区间准确恢复。
        if (typeof key !== "string" || !key.trim() || seenGroups.has(key)) return "invalid";
        seenGroups.add(key);
      }
      lastKey = key;
      visit.assistant?.(index, startsRound);
      for (const [callIndex, call] of (calls ?? []).entries()) {
        const id = call?.id;
        if (typeof id !== "string" || !id.trim() || pending.has(id)) return "invalid";
        if (call.name !== undefined && typeof call.name !== "string") return "invalid";
        pending.set(id, { assistantIndex: index, callIndex });
      }
    }
    if (receipt) {
      const id = message.toolCallId;
      if (typeof id !== "string" || !id.trim()) return "invalid";
      const pair = pending.get(id);
      if (!pair) return "invalid";
      const call = messages[pair.assistantIndex]!.toolCalls![pair.callIndex]!;
      // 旧回执可缺名称；目标名相同但只有一侧带包装时，实际发给 provider 的名称仍然不一致。
      if (call.modelCallWrapper !== message.modelCallWrapper ||
          (call.name !== undefined && message.toolName !== undefined && call.name !== message.toolName)) {
        return "invalid";
      }
      pending.delete(id);
      visit.pair?.(pair.assistantIndex, index, pair.callIndex);
    }
    if (pending.size === 0) visit.closedBoundary?.(index + 1);
  }
  return pending.size === 0 ? "closed" : "open";
}

export function groupByAssistantStartedRounds<T>(
  items: readonly T[],
  roleOf: (item: T) => string | undefined,
  assistantIdOf?: (item: T) => string | undefined,
): T[][] {
  const groups: T[][] = [];
  let current: T[] = [];
  let lastAssistantId: string | undefined;

  for (const item of items) {
    const role = roleOf(item);
    const assistantId = role === "assistant" ? assistantIdOf?.(item) : undefined;
    const startsNewAssistantRound =
      role === "assistant" &&
      current.length > 0 &&
      (assistantId === undefined || assistantId !== lastAssistantId);

    if (startsNewAssistantRound) {
      groups.push(current);
      current = [item];
    } else {
      current.push(item);
    }

    if (role === "assistant") {
      lastAssistantId = assistantId;
    }
  }

  if (current.length > 0) {
    groups.push(current);
  }

  return groups;
}

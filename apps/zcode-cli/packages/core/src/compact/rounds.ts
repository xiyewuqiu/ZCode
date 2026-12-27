import { DEFERRED_TOOL_CALL_NAME } from "@zcode/contracts";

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

// 同时接收普通数组和按投影位置取原消息的只读视图，避免再物化一份全长来源数组。
export type CompactMessageSource<T extends CompactCutoffMessage = CompactCutoffMessage> =
  Pick<readonly T[], "length" | "at">;

/**
 * 只在本次扫描维护在途调用。结果消费一次声明，闭合后的 ID 能被下一批复用。
 * 修复原因：按全历史最后一次 ID 查找会把早到的孤儿配给未来调用；按结果相邻性
 * 分组又会把交错返回的旧结果归到新批次。摘要、微压缩及读取恢复共用同一条有序配对规则。
 */
export function scanToolPairs<T extends CompactCutoffMessage>(
  messages: CompactMessageSource<T>,
  visit: {
    /** 低层切点也接收只有 ID 的简化消息；实际 Runtime 投影必须能读取调用名称。 */
    requireCallNames?: boolean;
    assistantGroupKey?: (index: number) => string | undefined;
    assistant?: (index: number, startsRound: boolean, message: T) => void;
    closedBoundary?: (cutoff: number) => void;
    pair?: (assistantIndex: number, resultIndex: number, callIndex: number, assistant: T, result: T) => void;
  },
): "invalid" | "open" | "closed" {
  const pending = new Map<string, { assistantIndex: number; callIndex: number; assistant: T }>();
  const seenGroups = new Set<string>();
  // 修复原因（2026-12-27）：同一响应有多个已闭合分片，pending 删除后仍不能再次声明
  // 该响应中的旧 ID。只保留当前带键响应的声明，跨响应仍可复用已闭合 ID。
  let fragmentIds: Set<string> | undefined;
  let lastKey: string | undefined;
  for (let index = 0; index < messages.length; index++) {
    const message = messages.at(index);
    // 回执即使丢了 ID 也可能残留工具名或包装；投影会把它当结果，不能按普通 user 文本放行。
    // 修复原因（2026-12-27）：无法投影的角色不能当作已闭合的普通正文贡献切点。
    if (!message || (message.role !== "assistant" && message.role !== "user" &&
        message.role !== "system" && message.role !== "tool")) return "invalid";
    const calls = message.toolCalls;
    if (calls !== undefined && !Array.isArray(calls)) return "invalid";
    if (message.role !== "assistant" && calls?.length) return "invalid";
    if (message.toolName !== undefined && typeof message.toolName !== "string") return "invalid";
    const receipt = message.role === "tool" || message.toolCallId !== undefined ||
      message.toolName !== undefined || message.modelCallWrapper !== undefined;
    if (receipt && message.role !== "tool" && message.role !== "user") return "invalid";
    if (message.role === "assistant") {
      const key = visit.assistantGroupKey ? visit.assistantGroupKey(index) : message.compactGroupKey;
      const startsRound = key === undefined || key !== lastKey;
      if (startsRound && key !== undefined) {
        // 分片键是持久化消息 ID。跨另一条 assistant 再出现时，无法用连续的保留区间准确恢复。
        if (typeof key !== "string" || !key.trim() || seenGroups.has(key)) return "invalid";
        seenGroups.add(key);
      }
      if (startsRound) fragmentIds = undefined;
      lastKey = key;
      visit.assistant?.(index, startsRound, message);
      for (const [callIndex, call] of (calls ?? []).entries()) {
        const id = call?.id;
        if (typeof id !== "string" || !id.trim() || pending.has(id)) return "invalid";
        if (key !== undefined) {
          fragmentIds ??= new Set<string>();
          if (fragmentIds.has(id)) return "invalid";
          fragmentIds.add(id);
        }
        if ((visit.requireCallNames || call.name !== undefined) && typeof call.name !== "string") return "invalid";
        // 修复原因（2026-12-27）：两侧同为损坏的包装名也会相等，但不能据此重放未知协议。
        if (call.modelCallWrapper !== undefined && call.modelCallWrapper !== DEFERRED_TOOL_CALL_NAME) return "invalid";
        pending.set(id, { assistantIndex: index, callIndex, assistant: message });
      }
    }
    if (receipt) {
      const id = message.toolCallId;
      if (typeof id !== "string" || !id.trim()) return "invalid";
      const pair = pending.get(id);
      if (!pair) return "invalid";
      // 来源可能只是按位置读取的投影视图。消费在途声明本身，不二次取值，也不按 ID 回查全史。
      const call = pair.assistant.toolCalls![pair.callIndex]!;
      // 旧回执可缺名称；目标名相同但只有一侧带包装时，实际发给 provider 的名称仍然不一致。
      if (call.modelCallWrapper !== message.modelCallWrapper ||
          (call.name !== undefined && message.toolName !== undefined && call.name !== message.toolName)) {
        return "invalid";
      }
      pending.delete(id);
      visit.pair?.(pair.assistantIndex, index, pair.callIndex, pair.assistant, message);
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

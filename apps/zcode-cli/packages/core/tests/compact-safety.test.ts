import { describe, expect, it } from "vitest";
import { CompactTrigger } from "@zcode/contracts";
import {
  UNSAFE_COMPACT_CUTOFF,
  safeCutoff,
  selectCompactEntries,
  type CompactCutoffMessage,
} from "../src/runtime/helpers/compact-selection.js";
import type { RuntimeMessageEntry } from "../src/agent/message-history.js";

const user = (): CompactCutoffMessage => ({ role: "user" });

const assistant = (...toolCallIds: string[]): CompactCutoffMessage => ({
  role: "assistant",
  ...(toolCallIds.length === 0 ? {} : { toolCalls: toolCallIds.map((id) => ({ id })) }),
});

const toolResult = (toolCallId: string): CompactCutoffMessage => ({ role: "tool", toolCallId });

describe("safeCutoff", () => {
  it("returns 0 for empty history", () => {
    expect(safeCutoff([], 10)).toBe(UNSAFE_COMPACT_CUTOFF);
    expect(safeCutoff([], Number.POSITIVE_INFINITY)).toBe(UNSAFE_COMPACT_CUTOFF);
  });

  it("keeps the requested cutoff when history has no tool pair", () => {
    const messages = [user(), assistant(), user(), assistant()];

    expect(safeCutoff(messages, 3)).toBe(3);
    expect(safeCutoff(messages, messages.length)).toBe(messages.length);
    expect(safeCutoff(messages, messages.length + 5)).toBe(messages.length);
  });

  it("never cuts between a tool_use and its tool_result at the boundary", () => {
    const messages = [assistant("call-1"), toolResult("call-1")];

    // 预算要求切在 tool_use / tool_result 之间；安全线回退到 0，宁可完全不压缩。
    expect(safeCutoff(messages, 1)).toBe(UNSAFE_COMPACT_CUTOFF);
    expect(safeCutoff(messages, 2)).toBe(2);
  });

  it("pulls every straddling tool_use back across multiple pairs", () => {
    const messages = [
      assistant("call-1"),
      toolResult("call-1"),
      assistant("call-2"),
      toolResult("call-2"),
      user(),
    ];

    // 期望切点 3 会把 call-2 的 tool_use 留给摘要、tool_result 留给保留段。
    expect(safeCutoff(messages, 3)).toBe(2);
    expect(safeCutoff(messages, 4)).toBe(4);
  });

  it("returns the safe fallback when a kept tool_result has no tool_use to pair with", () => {
    const messages = [user(), toolResult("orphan"), assistant(), user()];

    // 切点 1 会把没有 tool_use 的 orphan 留在保留段：回退也没法补出 use，只能放弃压缩。
    expect(safeCutoff(messages, 1)).toBe(UNSAFE_COMPACT_CUTOFF);
    // 切点 2 让 orphan 整体进入摘要前缀，保留段干净，可以安全压缩。
    expect(safeCutoff(messages, 2)).toBe(2);
  });

  it("returns the safe fallback when a kept pair and an orphan conflict", () => {
    const messages = [assistant("call-1"), toolResult("orphan"), toolResult("call-1")];

    // orphan 在 call-1 的 tool_use 之后：回退会重新把 orphan 留在保留段，修不成安全切点。
    expect(safeCutoff(messages, 1)).toBe(UNSAFE_COMPACT_CUTOFF);
  });

  it("treats a non-positive or invalid budget as the safe fallback", () => {
    const messages = [user(), assistant()];

    expect(safeCutoff(messages, 0)).toBe(UNSAFE_COMPACT_CUTOFF);
    expect(safeCutoff(messages, -3)).toBe(UNSAFE_COMPACT_CUTOFF);
    expect(safeCutoff(messages, Number.NaN)).toBe(UNSAFE_COMPACT_CUTOFF);
    expect(safeCutoff(messages, Number.NEGATIVE_INFINITY)).toBe(UNSAFE_COMPACT_CUTOFF);
  });

  it("keeps a complete pair in the kept suffix", () => {
    const messages = [user(), assistant("call-1"), toolResult("call-1"), assistant()];

    expect(safeCutoff(messages, 1)).toBe(1);
    expect(safeCutoff(messages, 2)).toBe(1);
    expect(safeCutoff(messages, 3)).toBe(3);
  });
});

describe("selectCompactEntries tool-pair safety", () => {
  const assistantEntry = (
    content: string,
    toolCallIds: string[] = [],
    compactGroupKey?: string,
  ): RuntimeMessageEntry => ({
    message: {
      role: "assistant",
      content,
      ...(toolCallIds.length === 0
        ? {}
        : { toolCalls: toolCallIds.map((id) => ({ id, input: {}, name: "Read" })) }),
    },
    ...(compactGroupKey === undefined ? {} : { compactGroupKey }),
  });

  const toolEntry = (toolCallId: string): RuntimeMessageEntry => ({
    message: { role: "tool", content: "tool output", toolCallId },
  });

  it("preserves one more round when the cut would split a tool pair", () => {
    const entries: RuntimeMessageEntry[] = [
      assistantEntry("older round"),
      assistantEntry("calls read", ["call-1"]),
      // 服务端内置工具会把一条 assistant 拆成多条 entry：第二条带 compactGroupKey，
      // 和它的 tool_result 单独成组，组边界正好落在 tool_use 之后。
      assistantEntry("builtin tool started", [], "builtin-round"),
      toolEntry("call-1"),
    ];

    const selection = selectCompactEntries({ entries, trigger: CompactTrigger.Auto });

    // 默认只保留最后一组是不够的：call-1 的 tool_use 在上一组，必须整组保留。
    expect(selection.groupsPreserved).toBe(2);
    expect(selection.preservedEntries).toHaveLength(3);
    expect(
      selection.preservedEntries.some(
        (entry) => "message" in entry && entry.message.toolCalls?.[0]?.id === "call-1",
      ),
    ).toBe(true);
    expect(selection.entriesForSummary).toHaveLength(1);
  });

  it("falls back to the existing skip path when no safe cut exists", () => {
    const entries: RuntimeMessageEntry[] = [
      assistantEntry("calls read", ["call-1"]),
      assistantEntry("builtin tool started", [], "builtin-round"),
      toolEntry("call-1"),
    ];

    const selection = selectCompactEntries({ entries, trigger: CompactTrigger.Auto });

    // 安全切点退化到 0：全部组都留在保留段，摘要候选为空，上层按“历史不足”跳过压缩。
    expect(selection.entriesForSummary).toHaveLength(0);
    expect(selection.preservedEntries).toHaveLength(entries.length);
    expect(selection.groupsPreserved).toBe(selection.totalGroups);
  });
});

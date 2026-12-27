import { describe, expect, it } from "vitest";
import { CompactPhase, CompactReason, CompactTrigger, createRootTraceContext, createSessionId } from "@zcode/contracts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestRuntimeModel } from "./test-runtime-model.js";
import { COMPACT_PROMPT_TOO_LONG_RETRY_MARKER, getMessagesToSummarize } from "../src/compact/index.js";
import {
  getRuntimeEntriesToSummarize,
  hasEnoughRuntimeEntriesToCompact,
  UNSAFE_COMPACT_CUTOFF,
  safeCutoff,
  selectCompactEntries,
  selectCompactEntriesAfterPromptTooLong,
  selectCompactEntriesForInitialPromptTooLong,
  truncateCompactSummaryRequestEntriesAfterPromptTooLong,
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
  it("skips malformed history before auto and reactive budget projections", async ({ onTestFinished }) => {
    const sessionId = createSessionId();
    const runtime = createTestAgentRuntime(sessionId, {}, { eventStore: createTestSessionEventStore() });
    onTestFinished(() => runtime.close());
    const owner = runtime as unknown as AgentRuntimeInternal;
    const entries: RuntimeMessageEntry[] = [
      { message: { role: "user", content: "begin" } },
      { message: { role: "assistant", content: "answer" } },
      { message: { role: "assistant", content: "", toolCalls: [null] as never } },
    ];
    const trace = createRootTraceContext({ sessionId });
    const context = {
      model: createTestRuntimeModel({ generateText: async () => { throw new Error("unexpected summary"); } }),
      modelStepIndex: 1,
      turnRequestState: { entries, outputTokenContinuationCount: 0 },
      getContinuationTools: () => { throw new Error("should not calculate exposure"); },
    };
    expect(await owner.autoCompactIfNeeded(trace, [], undefined, {
      ...context, phase: CompactPhase.PreRequest, compactReason: CompactReason.ContextLimit,
      rapidRefill: { shouldBlock: false, toolTurnsSinceCompact: 0, consecutiveRapidRefills: 0 },
    })).toBe("skipped");
    expect(await owner.reactiveCompactAfterContextExceeded(new Error("overflow"), trace, [], undefined, {
      ...context, rapidRefillCount: 0,
    })).toBe("skipped");
    expect(context.turnRequestState.entries).toBe(entries);
  });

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
    // 摘要前缀本身也是 provider 请求，不能把孤儿藏进摘要。
    expect(safeCutoff(messages, 2)).toBe(UNSAFE_COMPACT_CUTOFF);
  });

  it("consumes each call exactly once and never repairs an orphan with a later call", () => {
    for (const broken of [
      [toolResult("a"), assistant("a"), toolResult("a")],
      [assistant("a"), toolResult("a"), toolResult("a")],
      [assistant("a", "a"), toolResult("a")],
      [assistant(" "), toolResult(" ")],
      [{ role: "tool" }],
    ]) {
      expect(safeCutoff([user(), ...broken], 1)).toBe(UNSAFE_COMPACT_CUTOFF);
    }
    const reused = [user(), assistant("a"), toolResult("a"), assistant("a"), toolResult("a")];
    expect(safeCutoff(reused, 2)).toBe(1);
    expect(safeCutoff(reused, 4)).toBe(3);
  });

  it("rejects a conflicting target even if the ID matches, including legacy user receipts", () => {
    const call = { role: "assistant", toolCalls: [{ id: "same", name: "Read" }] };
    for (const role of ["tool", "user"]) {
      const receipt = { role, toolCallId: "same", toolName: "Write" };
      expect(safeCutoff([user(), call, receipt], Infinity)).toBe(UNSAFE_COMPACT_CUTOFF);
      expect(safeCutoff([user(), call, { ...receipt, toolName: "Read" }], Infinity)).toBe(3);
    }
  });

  it("rejects malformed declarations and misplaced receipts even beyond the requested cut", () => {
    const broken: CompactCutoffMessage[] = [
      { role: "user", toolCalls: [{ id: "a" }] },
      { role: "assistant", toolCallId: "a" },
      { role: "system", toolCallId: "a" },
      { role: "assistant", toolCalls: new Array<{ id: string }>(1) },
    ];
    for (const message of broken) {
      expect(safeCutoff([user(), message], 1)).toBe(UNSAFE_COMPACT_CUTOFF);
    }
    expect(safeCutoff([user(), { role: "user", toolCalls: [] }], 1)).toBe(1);
  });

  it("does not silently reinterpret broken tool receipts as ordinary model input", () => {
    const call = {
      role: "assistant",
      toolCalls: [{ id: "a", name: "Read", modelCallWrapper: "DeferredToolCall" }],
    };
    const wrapped = { ...toolResult("a"), toolName: "Read", modelCallWrapper: "DeferredToolCall" };
    expect(safeCutoff([user(), call, wrapped], 3)).toBe(3);
    for (const tail of [
      [{ role: "user", toolName: "Read" }],
      [{ role: "system", toolName: "Read" }],
      [{ role: "user", modelCallWrapper: "DeferredToolCall" }],
      [call, { ...toolResult("a"), toolName: "Read" }],
      [assistant("a"), wrapped],
    ]) {
      expect(safeCutoff([user(), ...tail], 1)).toBe(UNSAFE_COMPACT_CUTOFF);
    }
  });

  it("rejects unknown roles and matching but unsupported wrappers even inside a retained tail", () => {
    const modelCallWrapper = "unknown-wrapper";
    const start = { role: "assistant", toolCalls: [{ id: "a", name: "Read", modelCallWrapper }] };
    const end = { ...toolResult("a"), toolName: "Read", modelCallWrapper };
    expect(safeCutoff([user(), { role: "unexpected" }], 1)).toBe(UNSAFE_COMPACT_CUTOFF);
    expect(safeCutoff([user(), start, end], 1)).toBe(UNSAFE_COMPACT_CUTOFF);
  });

  it("allows closed IDs across distinct responses but not across fragments of one response", () => {
    const first = { ...assistant("a"), compactGroupKey: "response" };
    const entries = [user(), first, toolResult("a"), user()];
    expect(safeCutoff([...entries, first, toolResult("a")], 1)).toBe(UNSAFE_COMPACT_CUTOFF);
    const next = { ...first, compactGroupKey: "next" };
    expect(safeCutoff([...entries, next, toolResult("a")], Infinity)).toBe(6);
  });

  it("only exposes complete keyed responses, including a pending final fragment", () => {
    const first = { ...assistant("a"), compactGroupKey: "response" };
    const last = { ...assistant("b"), compactGroupKey: "response" };
    const messages = [user(), first, toolResult("a"), user(), last, toolResult("b")];
    expect(messages.map((_, index) => safeCutoff(messages, index + 1))).toEqual([1, 1, 1, 1, 1, 6]);
    expect(safeCutoff(messages.slice(0, -1), Infinity)).toBe(1);
    expect(safeCutoff([...messages, assistant(), first, toolResult("a")], Infinity)).toBe(0);
  });

  it("never summarizes a pending sibling, even with an unlimited budget", () => {
    const messages = [user(), assistant("a", "b"), toolResult("b"), assistant("c"), toolResult("c")];
    expect(safeCutoff(messages, Infinity)).toBe(1);
    messages.push(toolResult("a"));
    expect(messages.map((_, index) => safeCutoff(messages, index + 1))).toEqual([1, 1, 1, 1, 1, 6]);
  });

  it("handles long chains of overlapping calls without rescanning the suffix", () => {
    const messages = [user(), assistant("0")];
    for (let index = 1; index <= 4_000; index++) {
      messages.push(assistant(String(index)), toolResult(String(index - 1)));
    }
    messages.push(toolResult("4000"));
    expect(safeCutoff(messages, messages.length - 1)).toBe(1);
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

  it("only strips the leading prefix, never a mid-round system or a legacy reminder receipt", () => {
    const messages = [
      { role: "system" as const, content: "prefix" },
      { role: "user" as const, content: "request" },
      { role: "system" as const, content: "updated rules" },
      { role: "assistant" as const, content: "", toolCalls: [{ id: "a", input: {}, name: "Read" }] },
      { role: "user" as const, content: "<system-reminder>partial</system-reminder>", toolCallId: "a" },
    ];
    const entries = messages.map((message) => ({ message }));
    expect(getMessagesToSummarize(messages)).toEqual(messages.slice(1));
    expect(getRuntimeEntriesToSummarize(entries)).toEqual(entries.slice(1));
    expect(hasEnoughRuntimeEntriesToCompact(entries)).toBe(true);
  });

  it("keeps partial responses, Continue and late siblings together, even when reselecting", () => {
    const head = [assistantEntry("old"), assistantEntry("next")];
    const tail: RuntimeMessageEntry[] = [
      assistantEntry("part one", ["a", "b"], "split"),
      toolEntry("a"),
      assistantEntry("part two", [], "split"),
      { message: { role: "user", content: "Continue" }, metadata: { source: "output_token_continuation" } },
      assistantEntry("last"),
      toolEntry("b"),
    ];
    const entries = [...head, ...tail];
    const trigger = CompactTrigger.Partial;
    const selected = selectCompactEntries({ entries, trigger });
    expect(selected.entriesForSummary).toEqual(head);
    expect(selected.preservedEntries).toEqual(tail);
    expect(selected.groupsPreserved).toBe(2);
    const retry = selectCompactEntriesAfterPromptTooLong({
      entries: [...entries, assistantEntry("newest")],
      currentGroupsPreserved: 1,
      promptTooLongCause: "overflow",
      trigger,
    });
    expect(retry?.entriesForSummary).toEqual(head);
    expect(retry?.preservedEntries).toEqual([...tail, assistantEntry("newest")]);
    for (const mode of [trigger, CompactTrigger.Auto, CompactTrigger.Reactive]) {
      const all = selectCompactEntries({ entries, trigger: mode, minimumGroupsToPreserve: 4 });
      expect(all.entriesForSummary).toEqual([]);
      expect(all.preservedEntries).toEqual(entries);
    }
  });

  it("skips ambiguous noncontiguous fragments instead of persisting the wrong round count", () => {
    const entries = [assistantEntry("a", [], "split"), assistantEntry("b"), assistantEntry("c", [], "split")];
    for (const trigger of [CompactTrigger.Auto, CompactTrigger.Manual, CompactTrigger.Partial]) {
      expect(selectCompactEntries({ entries, trigger }).preservedEntries).toEqual(entries);
    }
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

  it("requires a closed boundary even after rounding back to a compactGroupKey", () => {
    const entries = [
      assistantEntry("old"),
      assistantEntry("a", ["a"]),
      assistantEntry("first part", [], "joined"),
      toolEntry("a"),
      assistantEntry("second part", ["b"], "joined"),
      assistantEntry("last"),
      toolEntry("b"),
    ];
    const selected = selectCompactEntries({ entries, trigger: CompactTrigger.Reactive });
    expect(selected.groupsPreserved).toBe(3);
    expect(selected.entriesForSummary).toEqual(entries.slice(0, 1));
    expect(selected.preservedEntries).toEqual(entries.slice(1));
  });

  it("never emits a prefix-only summary when a malformed tail invalidates the entire cut", () => {
    const prefix: RuntimeMessageEntry = { message: { role: "system", content: "s" } };
    const entries = [prefix, assistantEntry("first"), assistantEntry("next"), toolEntry("absent")];
    for (const trigger of [CompactTrigger.Auto, CompactTrigger.Manual, CompactTrigger.Reactive]) {
      const selected = selectCompactEntries({ entries, trigger });
      expect(selected.entriesForSummary).toEqual([]);
      expect(selected.preservedEntries).toEqual(entries);
      expect(selected.groupsPreserved).toBe(selected.totalGroups);
    }
  });

  it("validates leading system and legacy reminder entries before selection or retry", () => {
    const prefixes: RuntimeMessageEntry[] = [
      { message: { role: "system", content: "rules", toolCallId: "orphan" } },
      { message: { role: "user", content: "<system-reminder>legacy</system-reminder>", toolCallId: "orphan" } },
      { message: { role: "system", content: "rules", toolCalls: [{ id: "a", name: "Read", input: {} }] } },
    ];
    for (const prefix of prefixes) {
      const entries = [prefix, assistantEntry("one"), assistantEntry("two"), assistantEntry("three")];
      for (const trigger of [CompactTrigger.Auto, CompactTrigger.Reactive, CompactTrigger.Manual]) {
        const selection = selectCompactEntries({ entries, trigger });
        expect(selection.entriesForSummary).toEqual([]);
        expect(selection.preservedEntries).toEqual(entries);
      }
      expect(truncateCompactSummaryRequestEntriesAfterPromptTooLong({
        entriesForSummary: entries,
        attempt: 0,
        cause: "overflow",
        traceContext: createRootTraceContext({ sessionId: createSessionId("invalid-prefix") }),
      })).toBeNull();
    }
  });

  it("moves an entire interleaved batch back on overflow and rejects an open retry tail", () => {
    const first = [assistantEntry("early"), assistantEntry("later")];
    const batch = [assistantEntry("parallel", ["a", "b"]), toolEntry("b"), assistantEntry("split"), toolEntry("a")];
    const last = assistantEntry("new");
    const selected = selectCompactEntriesAfterPromptTooLong({
      entries: [...first, ...batch, last],
      promptTooLongCause: "overflow",
      trigger: CompactTrigger.Reactive,
      currentGroupsPreserved: 1,
    });
    expect(selected?.entriesForSummary).toEqual(first);
    expect(selected?.preservedEntries).toEqual([...batch, last]);
    expect(selected?.groupsPreserved).toBe(3);
    expect(truncateCompactSummaryRequestEntriesAfterPromptTooLong({
      attempt: 0,
      cause: "overflow",
      traceContext: createRootTraceContext({ sessionId: createSessionId("retry-open") }),
      entriesForSummary: [...first, ...batch.slice(0, -1)],
    })).toBeNull();
  });

  it("validates the entire batch before estimating any overflow candidate", () => {
    let estimates = 0;
    const first: RuntimeMessageEntry = {
      message: {
        role: "assistant", content: "old",
        toolCalls: [{ id: "old", name: "Read", input: { toJSON() { estimates++; return {}; } } }],
      },
    };
    const head = [first, toolEntry("old"), assistantEntry("second")];
    const batch = [assistantEntry("large".repeat(100), ["a", "b"]), toolEntry("b")];
    const tail = [assistantEntry("end"), toolEntry("a")];
    const trigger = CompactTrigger.Partial;
    const promptTooLongCause = "120 tokens > 100";
    const options = { trigger, promptTooLongCause, entries: [...head, ...batch, ...tail] };
    // 末组和跨组并行调用足以覆盖缺口。估算不应遍历更早的巨大入参，提交仍须保留它们。
    expect(selectCompactEntriesForInitialPromptTooLong(options)?.entriesForSummary).toEqual(head);
    expect(selectCompactEntriesAfterPromptTooLong({ ...options, currentGroupsPreserved: 1 })?.preservedEntries)
      .toEqual([...batch, ...tail]);
    expect(estimates).toBe(0);

    const malformed: RuntimeMessageEntry = {
      message: { role: "assistant", content: "", toolCalls: {} as never },
    };
    for (const broken of [malformed, toolEntry("orphan")]) {
      const entries = [...head, ...batch, broken, ...tail];
      const overflow = { ...options, entries, promptTooLongCause: "99999 tokens > 100" };
      expect(selectCompactEntriesForInitialPromptTooLong(overflow)).toBeNull();
      expect(selectCompactEntriesAfterPromptTooLong({ ...overflow, currentGroupsPreserved: 1 })).toBeNull();
      expect(truncateCompactSummaryRequestEntriesAfterPromptTooLong({
        attempt: 0, cause: overflow.promptTooLongCause, entriesForSummary: entries,
        traceContext: createRootTraceContext({ sessionId: createSessionId("invalid-parallel-retry") }),
      })).toBeNull();
    }
    expect(estimates).toBe(0);
  });

  it("never estimates the mandatory remainder or an already-preserved group on overflow", () => {
    let serialized = 0;
    const watched = (id: string): RuntimeMessageEntry[] => [
      { message: { role: "assistant", content: "", toolCalls: [
        { id, name: "Read", input: { toJSON() { serialized++; return {}; } } },
      ] } },
      toolEntry(id),
    ];
    const head = [...watched("first"), assistantEntry("second")];
    const tail = watched("last");
    const entries = [...head, assistantEntry("can move"), ...tail];
    const promptTooLongCause = "999999 tokens > 100";
    const retry = selectCompactEntriesAfterPromptTooLong({
      entries, currentGroupsPreserved: 1, promptTooLongCause, trigger: CompactTrigger.Auto,
    });
    expect(retry?.entriesForSummary).toEqual(head);
    expect(serialized).toBe(0);
    expect(truncateCompactSummaryRequestEntriesAfterPromptTooLong({
      attempt: 0, cause: promptTooLongCause, entriesForSummary: [assistantEntry("drop"), ...tail],
      traceContext: createRootTraceContext({ sessionId: createSessionId("required-tail") }),
    })?.slice(1)).toEqual(tail);
    expect(serialized).toBe(0);
  });

  it("rejects missing runtime names and invalid wrappers before rendering a request", () => {
    for (const call of [{ id: "a", input: {} }, { id: "a", name: "Read", modelCallWrapper: null, input: {} }]) {
      const entries: RuntimeMessageEntry[] = [
        assistantEntry("first"), assistantEntry("second"),
        { message: { role: "assistant", content: "", toolCalls: [call as never] } },
        { message: { role: "tool", content: "result", toolCallId: "a", modelCallWrapper: call.modelCallWrapper as never } },
      ];
      expect(selectCompactEntries({ entries, trigger: CompactTrigger.Auto }).entriesForSummary).toEqual([]);
    }
  });

  it("skips an incomplete manual summary rather than committing an unpaired call", () => {
    const entries = [assistantEntry("old"), assistantEntry("pending", ["a", "b"]), toolEntry("b")];
    const selected = selectCompactEntries({ entries, trigger: CompactTrigger.Manual });
    expect(selected.entriesForSummary).toEqual([]);
    expect(selected.preservedEntries).toEqual(entries);
  });

  it("counts the first user group even if its text looks exactly like the retry marker", () => {
    const warnings: Array<Record<string, unknown> | undefined> = [];
    const first: RuntimeMessageEntry = {
      message: { role: "user", content: COMPACT_PROMPT_TOO_LONG_RETRY_MARKER },
      metadata: { source: "real_user" },
    };
    const kept = [assistantEntry("still needed", ["call"]), toolEntry("call"), assistantEntry("latest")];
    const retry = truncateCompactSummaryRequestEntriesAfterPromptTooLong({
      attempt: 0,
      cause: "101 tokens > 100",
      traceContext: createRootTraceContext({ sessionId: createSessionId("compact-real-marker") }),
      entriesForSummary: [first, ...kept],
      logger: { warn: (_, context) => warnings.push(context) },
    });
    expect(retry?.slice(1)).toEqual(kept);
    expect(retry?.[0]).toMatchObject({ message: first.message });
    expect(warnings).toEqual([expect.objectContaining({ droppedMessages: 1 })]);
  });

  it("backs retry truncation up to a closed group and stops if no group can be dropped", () => {
    const prefix: RuntimeMessageEntry = { message: { role: "system", content: "policy" } };
    const marker: RuntimeMessageEntry = {
      message: { role: "user", content: COMPACT_PROMPT_TOO_LONG_RETRY_MARKER },
    };
    const body = [assistantEntry("start", ["a"]), assistantEntry("middle"), toolEntry("a"), assistantEntry("latest")];
    const retry = (entriesForSummary: RuntimeMessageEntry[]) =>
      truncateCompactSummaryRequestEntriesAfterPromptTooLong({
        attempt: 1,
        cause: "102 tokens > 100",
        traceContext: createRootTraceContext({ sessionId: createSessionId("compact-cutoff") }),
        entriesForSummary,
      });
    expect(retry([prefix, marker, assistantEntry("x"), ...body])).toEqual([prefix, marker, ...body]);
    expect(retry([prefix, marker, ...body])).toBeNull();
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

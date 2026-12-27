import { describe, expect, it } from "vitest";
import { MicrocompactTrigger } from "@zcode/contracts";
import { estimateMessageTokens, maybeLocalMicrocompactMessages } from "../src/compact/index.js";
import { READ_FILE_UNCHANGED_STUB } from "../src/tool/handlers/read-text.js";
import {
  formatGenericPersistedOutputContent,
  formatToolResultOverBudgetMessage,
  truncateMiddleForModel,
} from "../src/tool/result-persistence-format.js";
import { buildPostCompactFileRestore } from "../src/runtime/helpers/compact-post-reminders.js";
import { createReadFileStatePathKey } from "../src/tool/read-file-state.js";
import type { ReadFileStateMap } from "../src/tool/types.js";
import { resolve } from "node:path";
import { createRuntimeAssistantEntry, createRuntimeToolResultEntry } from "../src/agent/message-history.js";
import type { RuntimeMessageEntry } from "../src/agent/message-history.js";
import {
  estimateRuntimeEntryTokens,
  getTrailingRuntimeUserEntries,
  maybeLocalMicrocompactRuntimeEntries,
} from "../src/runtime/helpers/compact.js";

describe("local microcompact", () => {
  const config = { thresholdTokens: 1, keepRecentToolResults: 1, minTokenSavings: 1 };
  function round(id: string, text: string, name = "Read") {
    return [
      createRuntimeAssistantEntry("", [{ id, name, input: {} }]),
      createRuntimeToolResultEntry(id, name, text, false),
    ];
  }

  it("folds only exact same-tool duplicates in the recent window and keeps the last batch intact", () => {
    const text = "repeated content ".repeat(150);
    const messages = [
      ...round("first", text),
      ...round("other-tool", text, "Grep"),
      ...round("near-match", `${text} `),
      ...round("latest", text),
    ].map((entry) => entry.message);
    const options = { ...config, keepRecentToolResults: 5 };
    const result = maybeLocalMicrocompactMessages({ config: options, messages });
    expect(result.payload?.clearedToolCallIds).toEqual(["first"]);
    expect(result.messages[1]?.content).toContain("duplicate");
    expect(result.messages.slice(2)).toEqual(messages.slice(2));
    expect(messages[1]?.content).toBe(text);
    expect(result.payload?.tokensSaved).toBe(estimateMessageTokens(messages) - estimateMessageTokens(result.messages));
    expect(maybeLocalMicrocompactMessages({ config: options, messages: result.messages }).payload).toBeUndefined();
    expect(maybeLocalMicrocompactMessages({ config: { ...options, enabled: false }, messages }).payload).toBeUndefined();
  });

  it("keeps sibling fragments of the same persisted assistant in the latest batch", () => {
    const text = "same sibling result ".repeat(200);
    const siblings = [...round("left", text), ...round("right", text)].map((entry) =>
      entry.message.role === "assistant" ? { ...entry, compactGroupKey: "shared" } : entry,
    );
    const entries = [...round("older", text), ...siblings];
    const result = maybeLocalMicrocompactRuntimeEntries({ config, entries });
    expect(result.payload?.clearedToolCallIds).toEqual(["older"]);
    expect(result.entries.slice(2)).toEqual(siblings);
  });

  it("rewrites only the older occurrence even if both batches borrow the same receipt object", () => {
    const shared = round("shared", "shared read result ".repeat(500));
    const entries: RuntimeMessageEntry[] = [
      ...shared,
      { kind: "attachment", content: "rule", metadata: { source: "hook_context" } },
      ...shared,
    ];
    for (const useMidConversationSystem of [false, true]) {
      const result = maybeLocalMicrocompactRuntimeEntries({ entries, config, useMidConversationSystem });
      expect(result.payload?.clearedMessageCount).toBe(1);
      expect(result.entries[1]).not.toBe(entries[1]);
      expect(result.entries.at(-1)).toBe(entries.at(-1));
      expect(result.payload?.postMicrocompactTokenCount).toBe(
        estimateRuntimeEntryTokens(result.entries, { useMidConversationSystem }),
      );
    }
  });

  it("does not clear an ambiguous, open or misidentified tail or extract its receipt as input", () => {
    const first = round("a", "previous result ".repeat(150));
    const last = round("b", "newest result");
    const grouped = { ...first[0]!, compactGroupKey: "one" };
    const invalid: RuntimeMessageEntry[][] = [
      [grouped, first[1]!, grouped, first[1]!, ...last],
      [grouped, first[1]!, ...last, { ...grouped, message: { role: "assistant", content: "split" } }],
      [...first, ...last, round("pending", "missing")[0]!],
      [...first, ...last, { message: { role: "user", toolName: "Read", content: "no ID" } }],
    ];
    for (const entries of invalid) {
      expect(maybeLocalMicrocompactRuntimeEntries({ config, entries }).entries).toBe(entries);
    }
    const input = { message: { role: "user" as const, content: "actual prompt" } };
    const legacy = { message: { ...first[1]!.message, role: "user" as const } };
    expect(getTrailingRuntimeUserEntries([first[0]!, legacy, input])).toEqual([input]);
  });

  it("reads each projected source once and skips malformed raw histories before rendering", () => {
    const entries = [...round("old", "long result ".repeat(200)), ...round("new", "kept")];
    const messages = entries.map((entry) => entry.message);
    const reads: number[] = [];
    const result = maybeLocalMicrocompactMessages({
      config, messages, resolvePairMessage: (index) => {
        reads.push(index);
        return entries[index]!.message;
      },
    });
    expect(result.payload?.clearedToolCallIds).toEqual(["old"]);
    expect(reads).toEqual([0, 1, 2, 3]);
    for (const toolCalls of [{}, [null], [{ id: "missing-name", input: {} }]]) {
      const broken: RuntimeMessageEntry[] = [
        ...entries, { message: { role: "assistant", content: "", toolCalls: toolCalls as never } },
        { message: { role: "tool", content: "done", toolCallId: "missing-name" } },
      ];
      expect(maybeLocalMicrocompactRuntimeEntries({ config, entries: broken }).entries).toBe(broken);
    }
  });

  it("does not mistake a caption next to a tool reference for a preserved Read body", async () => {
    const path = resolve("mixed.txt");
    const state: ReadFileStateMap = new Map();
    state.set(createReadFileStatePathKey(path), { path, sourceTool: "Read", isPartialView: false, readAt: new Date(0) });
    const restored: string[] = [];
    await buildPostCompactFileRestore({
      readFileState: state,
      preservedEntries: [
        createRuntimeAssistantEntry("", [{ id: "a", name: "Read", input: { file_path: path } }]),
        createRuntimeToolResultEntry("a", "Read", [
          { type: "text", text: "see referenced tool" }, { type: "tool_reference", toolName: "Read" },
        ], false),
      ],
      readFiles: async (paths) => {
        restored.push(...paths);
        return paths.map(() => ({ type: "skipped" as const }));
      },
    });
    expect(restored).toEqual([path]);
  });

  it("does not let identical provider wrappers hide a mismatched target in the retained tail", () => {
    const entries = [
      ...round("old", "original ".repeat(200)),
      createRuntimeAssistantEntry("", [
        { id: "wrapped", name: "Read", input: {}, modelCallWrapper: "DeferredToolCall" },
      ]),
      createRuntimeToolResultEntry("wrapped", "Write", "latest", false, "DeferredToolCall"),
    ];
    const projection = maybeLocalMicrocompactRuntimeEntries({ config, entries });
    expect(projection.payload).toBeUndefined();
    expect(projection.entries).toBe(entries);
  });

  it("uses the paired declaration for nameless legacy receipts without touching ordinary user text", () => {
    const content = "legacy output ".repeat(200);
    const entries: RuntimeMessageEntry[] = [
      createRuntimeAssistantEntry("", [{ id: "legacy", name: "Read", input: {} }]),
      { message: { role: "user", toolCallId: "legacy", content } },
      { message: { role: "user", content } },
      ...round("latest", "newest result"),
    ];
    const projection = maybeLocalMicrocompactRuntimeEntries({ config, entries });
    expect(projection.payload?.clearedToolCallIds).toEqual(["legacy"]);
    expect(projection.entries[1]).toMatchObject({
      message: { role: "user", toolCallId: "legacy", content: "[Old tool result content cleared]" },
    });
    expect(projection.entries[2]).toBe(entries[2]);
    expect(entries[1]).toMatchObject({ message: { content } });
  });

  it("never counts a notice, unchanged stub or ambiguous artifact as a fresh result", () => {
    const body = "visible body ".repeat(150);
    const envelope = formatGenericPersistedOutputContent({
      content: body, persistedPath: "/session/data.log", originalBytes: 123_000,
    });
    const notices = [
      READ_FILE_UNCHANGED_STUB,
      "",
      formatToolResultOverBudgetMessage({ budgetTokens: 50, estimatedTokens: 500, originalBytes: 1500 }),
      truncateMiddleForModel(body.repeat(10)),
      `${body}\n[Tool result text truncated by resultBudget]`,
      `${body}\n[Tool output truncated by resultBudget: originalBytes=5000]`,
      `<system-reminder>[Truncated: PARTIAL view — read a range]</system-reminder>\n\n${body}`,
      envelope.replace("Output too large", "custom output"),
      envelope.replace("Preview (first 2 KB):", "Preview (first invalid):"),
      `${envelope}\n${envelope}`,
    ];
    const entries = [
      ...round("real", body),
      ...notices.flatMap((notice, index) => round(`notice-${index}`, notice)),
    ];
    expect(maybeLocalMicrocompactRuntimeEntries({ config, entries }).entries).toBe(entries);
    const result = maybeLocalMicrocompactRuntimeEntries({ config, entries: [...entries, ...round("new", "new")] });
    expect(result.payload?.clearedToolCallIds).toEqual(["real"]);
    expect(result.entries.slice(2, entries.length)).toEqual(entries.slice(2));
  });

  it("requires a successful paired body before suppressing a file restore", async () => {
    const workingDirectory = resolve("compact-work");
    const state: ReadFileStateMap = new Map();
    const entries: RuntimeMessageEntry[] = [];
    const read = (name: string, text?: string, failed = false) => {
      const path = resolve(workingDirectory, name);
      state.set(createReadFileStatePathKey(path), {
        path, sourceTool: "Read", isPartialView: false, readAt: new Date(0),
      });
      entries.push(createRuntimeAssistantEntry("", [{ id: "again", name: "Read", input: { file_path: name } }]));
      if (text !== undefined) entries.push(createRuntimeToolResultEntry("again", "Read", text, failed));
    };
    read("seen", "1\tread body");
    read("seen", READ_FILE_UNCHANGED_STUB);
    read("failed", "failed", true);
    read("empty", "   ");
    read("ref", "<persisted-output>\nreference\n</persisted-output>");
    read("pending");
    const restored: string[] = [];
    await buildPostCompactFileRestore({
      workingDirectory,
      preservedEntries: entries,
      readFileState: state,
      readFiles: async (paths) => {
        restored.push(...paths);
        return paths.map(() => ({ type: "skipped" as const }));
      },
    });
    expect(restored).toEqual(["failed", "empty", "ref", "pending"].map((name) => resolve(workingDirectory, name)));
  });

  it("does not suppress a restore using a Read from noncontiguous response fragments", async () => {
    const path = resolve("invalid-fragments.txt");
    const state: ReadFileStateMap = new Map();
    state.set(createReadFileStatePathKey(path), {
      path, sourceTool: "Read", isPartialView: false, readAt: new Date(0),
    });
    const first = createRuntimeAssistantEntry("", [{ id: "read", name: "Read", input: { file_path: path } }]);
    const restored: string[] = [];
    await buildPostCompactFileRestore({
      preservedEntries: [
        { ...first, compactGroupKey: "split" },
        createRuntimeToolResultEntry("read", "Read", "previous body", false),
        createRuntimeAssistantEntry("another response", []),
        { ...createRuntimeAssistantEntry("late fragment", []), compactGroupKey: "split" },
      ],
      readFileState: state,
      readFiles: async (paths) => {
        restored.push(...paths);
        return paths.map(() => ({ type: "skipped" as const }));
      },
    });
    expect(restored).toEqual([path]);
  });

  it("keeps the actual artifact reference, size and no preview after pressure", () => {
    const content = formatGenericPersistedOutputContent({
      content: "large preview".repeat(800),
      persistedPath: "/session/result 1.log",
      originalBytes: 123_000,
    });
    const entries = [...round("old", content), ...round("latest", "latest")];
    const result = maybeLocalMicrocompactRuntimeEntries({ config, entries });
    expect(result.payload?.clearedToolCallIds).toEqual(["old"]);
    const entry = result.entries[1]!;
    const reduced = entry.kind === "attachment" ? undefined : entry.message.content;
    expect(reduced).toContain("/session/result 1.log");
    expect(reduced).toContain("123 KB");
    expect(reduced).not.toContain("large preview");
    expect(maybeLocalMicrocompactRuntimeEntries({ config, entries: result.entries }).payload).toBeUndefined();
    expect(entries[1]?.message.content).toBe(content);
  });

  it("does not rewrite later uses of the same ID or confuse a delayed result with the newest group", () => {
    const [old, result] = round("old", "previous ".repeat(200));
    const entries = [old!, ...round("reused", "second ".repeat(200)), result!, ...round("reused", "latest")];
    const projection = maybeLocalMicrocompactRuntimeEntries({ config, entries });
    expect(projection.payload?.clearedToolCallIds).toEqual(["old", "reused"]);
    expect(projection.entries[2]).not.toBe(entries[2]);
    expect(projection.entries[3]).not.toBe(entries[3]);
    expect(projection.entries.at(-1)).toBe(entries.at(-1));
  });

  it("does not emit a boundary for zero or negative savings even at minimum zero", () => {
    const entries = [...round("old", "ok"), ...round("new", "ok")];
    const result = maybeLocalMicrocompactRuntimeEntries({ config: { ...config, minTokenSavings: 0 }, entries });
    expect(result.payload).toBeUndefined();
    expect(result.entries).toBe(entries);
  });

  it("estimates long mixed blocks without materializing joined history or rounding per block", () => {
    const chunk = "长正文".repeat(100);
    const repeats = 2_000;
    const content = Array.from({ length: repeats }, () => [
      { type: "reasoning" as const, text: "r" },
      { type: "text" as const, text: "" },
      { type: "text" as const, text: chunk },
    ]).flat();
    // 估算只需要长度；避免 map/filter/join 产生与多块正文同大的临时字符串。
    Object.defineProperty(content, "map", { value: () => { throw new Error("copied all blocks"); } });
    const chars = (chunk.length + 1) * repeats + (repeats * 2 - 1) * 2;
    expect(estimateMessageTokens([
      { role: "assistant", content, toolCalls: [{ name: "Read", input: {} }] },
      { role: "user", content: "x" },
    ])).toBe(Math.ceil((chars + "Read{}".length) / 3) + 1);
  });

  it("counts reasoning consistently in runtime-entry estimates", () => {
    expect(
      estimateRuntimeEntryTokens([
        {
          message: {
            role: "assistant",
            content: [{ type: "reasoning", text: "r".repeat(40) }],
          },
        },
      ]),
    ).toBe(14);
  });

  it("uses reasoning pressure when deciding whether to clear old tool results", () => {
    const result = maybeLocalMicrocompactMessages({
      config: {
        enabled: true,
        keepRecentToolResults: 1,
        minTokenSavings: 1,
        thresholdTokens: 500,
      },
      messages: [
        {
          role: "assistant",
          content: [{ type: "reasoning", text: "r".repeat(2_000) }],
          toolCalls: [{ id: "read-old", name: "Read", input: {} }],
        },
        {
          role: "tool",
          content: "old result ".repeat(10),
          toolCallId: "read-old",
          toolName: "Read",
        },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "read-latest", name: "Read", input: {} }],
        },
        {
          role: "tool",
          content: "latest result ".repeat(10),
          toolCallId: "read-latest",
          toolName: "Read",
        },
      ],
    });

    expect(result.payload).toMatchObject({
      clearedToolCallIds: ["read-old"],
      keptToolCallIds: ["read-latest"],
      trigger: MicrocompactTrigger.TokenPressure,
    });
  });

  it("clears old tool results by token pressure by default", () => {
    const result = maybeLocalMicrocompactMessages({
      config: {
        keepRecentToolResults: 1,
        minTokenSavings: 1,
        thresholdTokens: 1,
      },
      messages: [
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "read-old", name: "Read", input: {} }],
        },
        {
          role: "tool",
          content: "old-read-token ".repeat(120),
          toolCallId: "read-old",
          toolName: "Read",
        },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "read-latest", name: "Read", input: {} }],
        },
        {
          role: "tool",
          content: "latest-read-token ".repeat(40),
          toolCallId: "read-latest",
          toolName: "Read",
        },
      ],
    });

    expect(result.payload).toMatchObject({
      clearedToolCallIds: ["read-old"],
      keptToolCallIds: ["read-latest"],
      trigger: MicrocompactTrigger.TokenPressure,
    });
    expect(String(result.messages[1]?.content)).toBe("[Old tool result content cleared]");
    expect(String(result.messages[3]?.content)).toContain("latest-read-token");
  });

  it("clears old tool results after the idle threshold by default", () => {
    const result = maybeLocalMicrocompactMessages({
      config: {
        idleThresholdMinutes: 60,
        keepRecentToolResults: 1,
        minTokenSavings: 1,
        thresholdTokens: 999_999,
      },
      lastAssistantCompletedAtMs: 0,
      messages: [
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "read-old", name: "Read", input: {} }],
        },
        {
          role: "tool",
          content: "old-read-token ".repeat(120),
          toolCallId: "read-old",
          toolName: "Read",
        },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "read-latest", name: "Read", input: {} }],
        },
        {
          role: "tool",
          content: "latest-read-token ".repeat(40),
          toolCallId: "read-latest",
          toolName: "Read",
        },
      ],
      nowMs: 61 * 60_000,
    });

    expect(result.payload).toMatchObject({
      clearedToolCallIds: ["read-old"],
      keptToolCallIds: ["read-latest"],
      trigger: MicrocompactTrigger.TimeBased,
    });
    expect(String(result.messages[1]?.content)).toBe("[Old tool result content cleared]");
    expect(String(result.messages[3]?.content)).toContain("latest-read-token");
  });

  it("does not clear tool results below the token-pressure threshold", () => {
    const result = maybeLocalMicrocompactMessages({
      config: {
        enabled: true,
        keepRecentToolResults: 1,
        minTokenSavings: 1,
        thresholdTokens: 999_999,
      },
      messages: [
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "read-old", name: "Read", input: {} }],
        },
        {
          role: "tool",
          content: "old-read-token ".repeat(120),
          toolCallId: "read-old",
          toolName: "Read",
        },
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "read-latest", name: "Read", input: {} }],
        },
        {
          role: "tool",
          content: "latest-read-token ".repeat(40),
          toolCallId: "read-latest",
          toolName: "Read",
        },
      ],
    });

    expect(result.payload).toBeUndefined();
    expect(result.decision.reason).toBe("not_triggered");
    expect(String(result.messages[1]?.content)).toContain("old-read-token");
    expect(String(result.messages[3]?.content)).toContain("latest-read-token");
  });

  it("uses the provider-visible cleared marker and keeps the latest tool-result group", () => {
    const result = maybeLocalMicrocompactMessages({
      config: {
        enabled: true,
        keepRecentToolResults: 1,
        minTokenSavings: 1,
        thresholdTokens: 1,
      },
      messages: [
        {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "read-old", name: "Read", input: {} }],
        },
        {
          role: "tool",
          content: "old-read-token ".repeat(120),
          toolCallId: "read-old",
          toolName: "Read",
        },
        {
          role: "assistant",
          content: "",
          toolCalls: [
            { id: "read-latest-a", name: "Read", input: {} },
            { id: "read-latest-b", name: "Read", input: {} },
          ],
        },
        {
          role: "tool",
          content: "latest-a-token ".repeat(40),
          toolCallId: "read-latest-a",
          toolName: "Read",
        },
        {
          role: "tool",
          content: "latest-b-token ".repeat(40),
          toolCallId: "read-latest-b",
          toolName: "Read",
        },
      ],
    });

    expect(result.payload).toMatchObject({
      clearedToolCallIds: ["read-old"],
      keptToolCallIds: ["read-latest-a", "read-latest-b"],
      trigger: MicrocompactTrigger.TokenPressure,
    });
    expect(String(result.messages[1]?.content)).toBe("[Old tool result content cleared]");
    expect(String(result.messages[3]?.content)).toContain("latest-a-token");
    expect(String(result.messages[4]?.content)).toContain("latest-b-token");
  });

  it("does not clear image, video, or file tool result content", () => {
    const mediaContent = [
      { type: "text" as const, text: "old media result" },
      {
        type: "image" as const,
        mediaType: "image/png",
        dataUrl: "data:image/png;base64,aW1hZ2U=",
      },
      {
        type: "video" as const,
        mediaType: "video/mp4",
        dataUrl: "data:video/mp4;base64,dmlkZW8=",
      },
      {
        type: "file" as const,
        mediaType: "application/pdf",
        dataUrl: "data:application/pdf;base64,cGRm",
      },
    ];
    const result = maybeLocalMicrocompactMessages({
      config: {
        enabled: true,
        keepRecentToolResults: 1,
        minTokenSavings: 1,
        thresholdTokens: 1,
      },
      messages: [
        { role: "assistant", content: "", toolCalls: [{ id: "media-old", name: "Read", input: {} }] },
        {
          role: "tool",
          content: mediaContent,
          toolCallId: "media-old",
          toolName: "Read",
        },
        { role: "assistant", content: "", toolCalls: [{ id: "latest", name: "Read", input: {} }] },
        {
          role: "tool",
          content: "latest-output ".repeat(120),
          toolCallId: "latest",
          toolName: "Read",
        },
      ],
    });

    expect(result.payload).toBeUndefined();
    expect(result.decision.reason).toBe("nothing_to_clear");
    expect(result.messages[1]?.content).toEqual(mediaContent);
  });

  it("keeps error results by default", () => {
    const result = maybeLocalMicrocompactMessages({
      config: {
        enabled: true,
        keepRecentToolResults: 1,
        minTokenSavings: 1,
        thresholdTokens: 1,
      },
      messages: [
        { role: "assistant", content: "", toolCalls: [{ id: "bash-error", name: "Bash", input: {} }] },
        {
          role: "tool",
          content: "error-output ".repeat(120),
          isError: true,
          toolCallId: "bash-error",
          toolName: "Bash",
        },
        { role: "assistant", content: "", toolCalls: [{ id: "bash-success", name: "Bash", input: {} }] },
        {
          role: "tool",
          content: "success-output ".repeat(120),
          toolCallId: "bash-success",
          toolName: "Bash",
        },
      ],
    });

    expect(result.payload).toBeUndefined();
    expect(result.decision.reason).toBe("nothing_to_clear");
    expect(String(result.messages[1]?.content)).toContain("error-output");
  });

  it("reuses readonly runtime entries when microcompact does not apply", () => {
    const entries = [
      {
        message: {
          role: "user",
          content: "prompt below the microcompact threshold",
        },
      },
    ] satisfies RuntimeMessageEntry[];

    const result = maybeLocalMicrocompactRuntimeEntries({
      config: {
        enabled: true,
        minTokenSavings: 1,
        thresholdTokens: 999_999,
      },
      entries,
    });

    expect(result.payload).toBeUndefined();
    expect(result.entries).toBe(entries);
  });

  it("keeps runtime attachment metadata while clearing old tool results", () => {
    const latestTokens = {
      input: 100,
      output: 20,
      reasoning: 0,
      cache: { read: 0, write: 0 },
      total: 120,
    };
    const entries = [
      {
        kind: "attachment",
        content: "style body",
        metadata: { source: "output_style" },
      },
      {
        message: {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "read-old", name: "Read", input: {} }],
        },
      },
      {
        message: {
          role: "tool",
          content: "old-read-token ".repeat(120),
          toolCallId: "read-old",
          toolName: "Read",
        },
      },
      {
        message: {
          role: "assistant",
          content: "",
          toolCalls: [{ id: "read-latest", name: "Read", input: {} }],
        },
        tokens: latestTokens,
      },
      {
        message: {
          role: "tool",
          content: "latest-read-token ".repeat(40),
          toolCallId: "read-latest",
          toolName: "Read",
        },
      },
    ] satisfies RuntimeMessageEntry[];
    const originalEntries = structuredClone(entries);
    const result = maybeLocalMicrocompactRuntimeEntries({
      config: {
        enabled: true,
        keepRecentToolResults: 1,
        minTokenSavings: 1,
        thresholdTokens: 1,
      },
      entries,
    });

    expect(result.payload).toMatchObject({
      clearedToolCallIds: ["read-old"],
      keptToolCallIds: ["read-latest"],
      trigger: MicrocompactTrigger.TokenPressure,
    });
    expect(result.entries[0]).toEqual({
      kind: "attachment",
      content: "style body",
      metadata: { source: "output_style" },
    });
    expect(result.entries[2]).toMatchObject({
      message: {
        role: "tool",
        toolCallId: "read-old",
        toolName: "Read",
      },
    });
    expect(String(result.entries[2]?.message.content)).toBe("[Old tool result content cleared]");
    expect(entries).toEqual(originalEntries);
    expect(result.entries[0]).toBe(entries[0]);
    expect(result.entries[1]).toBe(entries[1]);
    expect(result.entries[2]).not.toBe(entries[2]);
    // 旧 usage 覆盖了已清理的结果，不能再拿它决定 full compact / preflight。
    expect(result.entries[3]).not.toBe(entries[3]);
    expect(result.entries[4]).toBe(entries[4]);
    expect(result.entries[3]).toMatchObject({
      tokens: { total: 0, input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    });
  });

  it("handles trailing runtime attachments as user-like entries", () => {
    const result = getTrailingRuntimeUserEntries([
      {
        message: {
          role: "assistant",
          content: "previous answer",
        },
      },
      {
        kind: "attachment",
        content: "<task-notification />",
        metadata: { source: "task_status" },
      },
    ]);

    expect(result).toEqual([
      {
        kind: "attachment",
        content: "<task-notification />",
        metadata: { source: "task_status" },
      },
    ]);
  });
});

import { describe, expect, it, vi } from "vitest";
import {
  SessionEventType,
  createSessionId,
  type MessagePart,
  type ModelInputMessage,
  type ModelRequest,
  type ModelStreamEvent as ModelEvent,
  type SessionStorePort,
  type ToolPart,
} from "@zcode/contracts";
import { MessageHistoryImpl } from "../src/agent/message-history.js";
import { hydrateMessageHistoryFromSession } from "../src/agent/session-history-hydrator.js";
import { buildProviderRequestMessages } from "../src/runtime/helpers/provider-request-messages.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import * as streamRecovery from "../src/runtime/methods/streaming-recovery.js";
import { createToolRegistry } from "../src/tool/registry.js";
import type { ToolExecutionContext } from "../src/tool/types.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createRecordingMessageStore } from "./runtime-output-token-continuation-test-helpers.js";
import { createTestModelFactory } from "./test-runtime-model.js";

const CALL_ID = "stream-read";
const READ_OUTPUT = "read succeeded";
const READ_ERROR = "read failed";
const WRITE_ERROR = "injected session write failure";
const INTERRUPTED_RESULT = "[Tool execution was interrupted before resume]";

type FallbackOutcome =
  | "success"
  | "tool-error"
  | "pending-error"
  | "running-error"
  | "result-error";

function createFixture(
  options: {
    outcome?: FallbackOutcome;
    wrapped?: boolean;
    streamFailure?: true | { after: Promise<void>; error: Error };
    earlyWriteFailure?: "pending" | "running" | false;
    delayEarlySchedule?: boolean;
    recordReadSnapshot?: boolean;
  } = {},
) {
  const sessionId = createSessionId("streaming-part-identity");
  const store = {
    ...createRecordingMessageStore(),
    async getProjectPermission() {
      return null;
    },
  };
  const writes: ToolPart[] = [];
  const requests: ModelRequest[] = [];
  const earlyFailure = Promise.withResolvers<void>();
  const scheduleStarted = Promise.withResolvers<void>();
  const releaseSchedule = Promise.withResolvers<void>();
  const registry = createToolRegistry();
  const handler = vi.fn(async (_input: unknown, context: ToolExecutionContext) => {
    if (options.outcome === "tool-error") throw new Error(READ_ERROR);
    if (options.recordReadSnapshot) {
      context.recordReadFileStateMetadata?.({
        content: READ_OUTPUT,
        isPartialView: false,
        mtimeMs: 1,
        path: "/tmp/stream-read.txt",
        readAtMs: 1,
        revisionId: "rev:stream-read",
        schemaVersion: 1,
        sizeBytes: READ_OUTPUT.length,
        tool: "Read",
      });
    }
    return READ_OUTPUT;
  });
  let earlyWriteFailed = false;
  const savePart = store.savePart.bind(store);
  store.savePart = async (part: MessagePart) => {
    if (part.type === "tool" && part.callID === CALL_ID) {
      writes.push(part);
      const earlyWriteFailure = options.earlyWriteFailure ?? "running";
      if (!earlyWriteFailed && part.state.status === earlyWriteFailure) {
        earlyWriteFailed = true;
        earlyFailure.resolve();
        throw new Error(WRITE_ERROR);
      }
      if (
        earlyWriteFailed &&
        ((options.outcome === "pending-error" && part.state.status === "pending") ||
          (options.outcome === "running-error" && part.state.status === "running") ||
          (options.outcome === "result-error" && part.state.status === "completed"))
      )
        throw new Error(WRITE_ERROR);
    }
    await savePart(part);
  };
  registry.register({
    capability: "Read fixture for streaming persistence failures",
    inputSchema: {},
    outputSchema: { type: "string" },
    timeout: { kind: "none" },
    cancellation: { supported: true, cleanup: "none", userVisibleMessage: "Read cancelled" },
    permission: {
      permission: "read",
      reason: "Read fixture",
      riskLevel: "low",
      sideEffectScope: "none",
      needsApproval: false,
      patternSources: ["none"],
      denyPriority: "beforeAsk",
    },
    resultBudget: { maxInlineBytes: 1024, maxModelBytes: 1024, strategy: "inline" },
    trace: {
      required: true,
      propagateToAdapters: true,
      recordInput: "summary",
      recordOutput: "summary",
    },
    metadata: {
      name: "StreamRead",
      shouldDefer: options.wrapped,
      concurrentSafe: true,
      destructive: false,
      needsApproval: false,
      readOnly: true,
      riskLevel: "low",
      sideEffectScope: "none",
    },
    handler,
  });
  const runtime = createTestAgentRuntime(
    sessionId,
    {
      mode: "yolo",
      toolSearch: { mode: options.wrapped ? "local" : "off" },
      modelStreaming: "on",
      titleGeneration: { enabled: false },
    },
    {
      eventStore: createTestSessionEventStore(),
      sessionStore: store as unknown as SessionStorePort,
      toolRegistry: registry,
      modelFactory: createTestModelFactory({
        async *streamText(request) {
          requests.push(request);
          if (requests.length === 1) {
            yield {
              type: "tool_call",
              toolCall: options.wrapped
                ? {
                    id: CALL_ID,
                    name: "DeferredToolCall",
                    input: { name: "StreamRead", input: {} },
                  }
                : { id: CALL_ID, name: "StreamRead", input: {} },
            };
            if (options.delayEarlySchedule) await scheduleStarted.promise;
            else if (options.earlyWriteFailure !== false) await earlyFailure.promise;
            if (options.streamFailure === true) throw new Error("Model request timed out.");
            if (options.streamFailure) {
              await options.streamFailure.after;
              throw options.streamFailure.error;
            }
            yield { type: "finish", finishReason: "tool-calls", usage: {} };
            return;
          }
          yield { type: "text_delta", text: "done" };
          yield { type: "finish", finishReason: "stop", usage: {} };
        },
      }),
    },
  );
  if (options.delayEarlySchedule) {
    const internal = runtime as unknown as AgentRuntimeInternal;
    const scheduleTools = internal.scheduleTools.bind(internal);
    vi.spyOn(internal, "scheduleTools").mockImplementationOnce(async (...args) => {
      scheduleStarted.resolve();
      await releaseSchedule.promise;
      return scheduleTools(...args);
    });
    vi.spyOn(internal, "executeTools");
  }
  const parts = () =>
    store.savedParts.filter(
      (part): part is ToolPart => part.type === "tool" && part.callID === CALL_ID,
    );
  const hydrate = async () => {
    const history = new MessageHistoryImpl();
    await hydrateMessageHistoryFromSession({ history, messages: await store.messages() });
    return buildProviderRequestMessages({ entries: history.toRuntimeEntries() }).messages;
  };
  return {
    runtime,
    parts,
    writes,
    requests,
    handler,
    hydrate,
    releaseSchedule,
    internal: runtime as unknown as AgentRuntimeInternal,
  };
}

function expectSingleRead(
  messages: readonly ModelInputMessage[],
  isError: boolean,
  content: string,
) {
  expect(
    messages.flatMap((message) => (message.role === "assistant" ? (message.toolCalls ?? []) : [])),
  ).toEqual([{ id: CALL_ID, name: "StreamRead", input: {}, blockIndex: 0 }]);
  const results = messages.filter((message) => message.role === "tool");
  expect(results).toHaveLength(1);
  expect(results[0]).toMatchObject({ toolCallId: CALL_ID, isError });
  expect(JSON.stringify(results[0]?.content)).toContain(content);
}

describe("streaming tool attempt history", () => {
  it.each([
    { outcome: "success", status: "completed", isError: false, content: READ_OUTPUT, calls: 1 },
    { outcome: "tool-error", status: "error", isError: true, content: READ_ERROR, calls: 1 },
    {
      outcome: "pending-error",
      status: "pending",
      isError: true,
      content: INTERRUPTED_RESULT,
      calls: 0,
    },
    {
      outcome: "running-error",
      status: "pending",
      isError: true,
      content: INTERRUPTED_RESULT,
      calls: 0,
    },
    {
      outcome: "result-error",
      status: "running",
      isError: true,
      content: INTERRUPTED_RESULT,
      calls: 1,
    },
  ] as const)(
    "hydrates one call from separate attempts when fallback ends in $outcome",
    async ({ outcome, status, isError, content, calls }) => {
      const fixture = createFixture({ outcome });
      const turn = fixture.runtime.executeTurn("read a file");
      if (outcome.endsWith("-error") && outcome !== "tool-error") {
        await expect(turn).rejects.toBeDefined();
      } else {
        expect((await turn).response).toBe("done");
        expectSingleRead(fixture.requests[1]!.messages, isError, content);
      }
      expect(fixture.handler).toHaveBeenCalledTimes(calls);
      expect(fixture.parts()).toHaveLength(outcome === "pending-error" ? 1 : 2);
      expect(fixture.parts()[0]).toMatchObject({
        id: fixture.writes[0]!.id,
        blockIndex: 0,
        state: { status: "pending" },
      });
      expect(fixture.parts().at(-1)).toMatchObject({
        blockIndex: 0,
        state: { status },
      });
      expectSingleRead(await fixture.hydrate(), isError, content);
      expect(new Set(fixture.writes.map((part) => part.id)).size).toBe(2);
    },
  );

  it("stores the read-state snapshot index on a result settled from early execution", async () => {
    const fixture = createFixture({ earlyWriteFailure: false, recordReadSnapshot: true });
    expect((await fixture.runtime.executeTurn("read a file")).response).toBe("done");
    expect(fixture.handler).toHaveBeenCalledTimes(1);
    expect(fixture.parts()).toEqual([
      expect.objectContaining({
        id: fixture.writes[0]!.id,
        blockIndex: 0,
        state: expect.objectContaining({
          status: "completed",
          metadata: expect.objectContaining({
            readFileState: expect.objectContaining({ snapshotIndex: expect.any(Number) }),
          }),
        }),
      }),
    ]);
  });

  it("persists fallback when the first pending write failed", async () => {
    const fixture = createFixture({ earlyWriteFailure: "pending" });
    expect((await fixture.runtime.executeTurn("read a file")).response).toBe("done");
    expect(fixture.handler).toHaveBeenCalledTimes(1);
    expect(fixture.parts()).toHaveLength(1);
    expect(fixture.parts()[0]?.id).not.toBe(fixture.writes[0]?.id);
    expectSingleRead(await fixture.hydrate(), false, READ_OUTPUT);
  });

  it("preserves target part and wrapper model identity during failed stream recovery", async () => {
    const fixture = createFixture({ wrapped: true, streamFailure: true });
    await fixture.runtime.executeTurn("call the deferred tool");
    expect(fixture.handler).not.toHaveBeenCalled();
    const call = {
      id: CALL_ID,
      name: "DeferredToolCall",
      input: { name: "StreamRead", input: {} },
      blockIndex: 0,
    };
    for (const messages of [fixture.requests[1]!.messages, await fixture.hydrate()]) {
      expect(messages.flatMap((message) => message.toolCalls ?? [])).toEqual([call]);
      expect(messages.find((message) => message.role === "tool")).toMatchObject({
        toolName: "DeferredToolCall",
        toolCallId: CALL_ID,
        isError: true,
      });
    }
    expect(fixture.parts().at(-1)).toMatchObject({
      tool: "StreamRead",
      metadata: { modelCallWrapper: "DeferredToolCall" },
      state: { input: {}, status: "error" },
    });
  });

  it("selects the new synthetic result after stream failure", async () => {
    const fixture = createFixture({ streamFailure: true });
    expect((await fixture.runtime.executeTurn("read a file")).response).toBe("done");
    expect(fixture.handler).not.toHaveBeenCalled();
    expect(fixture.parts()).toHaveLength(2);
    expect(fixture.parts().at(-1)?.id).not.toBe(fixture.writes[0]!.id);
    expect(fixture.parts().at(-1)).toMatchObject({
      state: { status: "error" },
    });
    expectSingleRead(fixture.requests[1]!.messages, true, "Side effects may be unknown");
    expectSingleRead(await fixture.hydrate(), true, "Side effects may be unknown");
  });

  it("keeps a delivered result when writing the batch event fails instead of rerunning the handler", async () => {
    const fixture = createFixture({ earlyWriteFailure: false });
    const append = fixture.internal.appendEvent.bind(fixture.internal);
    let failed = false;
    vi.spyOn(fixture.internal, "appendEvent").mockImplementation(async (event, trace) => {
      if (!failed && event.type === SessionEventType.ToolBatchComplete) {
        failed = true;
        throw new Error(WRITE_ERROR);
      }
      return append(event, trace);
    });
    try {
      await fixture.runtime.executeTurn("read a file");
      expect(failed).toBe(true);
      expect(fixture.handler).toHaveBeenCalledTimes(1);
      expect(fixture.parts()).toHaveLength(1);
      expectSingleRead(fixture.requests[1]!.messages, false, READ_OUTPUT);
      expectSingleRead(await fixture.hydrate(), false, READ_OUTPUT);
    } finally {
      await fixture.runtime.close();
    }
  });

  it.each([
    { scenario: "unclassified failure", error: new Error("Invalid provider response"), exhausted: false },
    {
      scenario: "explicitly terminal network error",
      error: Object.assign(new Error("Provider ECONNRESET"), {
        context: { reason: "network_error", retryable: false },
      }),
      exhausted: false,
    },
    {
      scenario: "exhausted retry budget",
      error: Object.assign(new Error("Provider unavailable"), { retryable: true }),
      exhausted: true,
    },
  ])("settles the delivered receipt once during a blocked batch write: $scenario", async ({ error, exhausted }) => {
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const fixture = createFixture({
      earlyWriteFailure: false,
      streamFailure: { after: writing.promise, error },
    });
    const { internal, runtime } = fixture;
    const append = internal.appendEvent.bind(internal);
    vi.spyOn(internal, "appendEvent").mockImplementation(async (event, trace) => {
      if (event.type === SessionEventType.ToolBatchComplete) {
        writing.resolve();
        await release.promise;
      }
      return append(event, trace);
    });
    const budget = exhausted
      ? vi.spyOn(streamRecovery, "hasStreamRecoveryBudget").mockReturnValue(false)
      : undefined;
    try {
      await expect(runtime.executeTurn("read once")).rejects.toMatchObject({ cause: error });
      expect(fixture.requests).toHaveLength(1);
      expect(fixture.handler).toHaveBeenCalledTimes(1);
      expect(fixture.parts()).toMatchObject([
        { id: fixture.writes[0]!.id, state: { status: "completed", output: READ_OUTPUT } },
      ]);
      const events = await internal.eventStore.getEvents(internal.sessionId);
      const ledger = events
        .filter((event) => event.type === SessionEventType.StreamingToolLedgerUpdated)
        .map((event) => (event.payload as { status: string }).status);
      expect(ledger.filter((status) => status === "tool_result_committed")).toHaveLength(1);
      expect(ledger).not.toContain("tool_abandoned");
      const types = events.map((event) => event.type);
      expect(types).not.toContain(SessionEventType.StreamRecoveryStarted);
      expect(types).not.toContain(SessionEventType.StreamRecoveryRetryStarted);
      expectSingleRead(await fixture.hydrate(), false, READ_OUTPUT);
      release.resolve();
      await runtime.executeTurn("continue after the failure");
      expectSingleRead(fixture.requests[1]!.messages, false, READ_OUTPUT);
      expect(fixture.handler).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      budget?.mockRestore();
      await runtime.close();
    }
  });

  it.each([true, false])("never reruns a same-ID wrong-name delivery (matching receipt: %s)", async (matched) => {
    const fixture = createFixture({ earlyWriteFailure: false });
    const execute = fixture.internal.executeTools.bind(fixture.internal);
    vi.spyOn(fixture.internal, "executeTools").mockImplementationOnce(async (calls, schedule, options) => {
      const batch = await execute(calls, schedule, {
        ...options,
        onBatchResults(results) {
          const first = results[0]!;
          const wrong = { ...first, toolName: "OtherRead", modelContent: "wrong" };
          options?.onBatchResults?.([wrong]);
          if (matched) {
            options?.onBatchResults?.([wrong, first]);
            options?.onBatchResults?.([{ ...first, modelContent: "late" }]);
          }
        },
      });
      return { ...batch, results: [] };
    });
    try {
      const turn = fixture.runtime.executeTurn("read once");
      if (matched) {
        await turn;
        expectSingleRead(fixture.requests[1]!.messages, false, READ_OUTPUT);
        expectSingleRead(await fixture.hydrate(), false, READ_OUTPUT);
        expect(fixture.parts()).toMatchObject([{ id: fixture.writes[0]!.id, tool: "StreamRead" }]);
      } else {
        await expect(turn).rejects.toMatchObject({
          cause: expect.objectContaining({ message: expect.stringContaining("Incomplete tool result batch") }),
        });
        expect(fixture.requests).toHaveLength(1);
        expectSingleRead(await fixture.hydrate(), true, INTERRUPTED_RESULT);
      }
      expect(fixture.handler).toHaveBeenCalledTimes(1);
    } finally {
      await fixture.runtime.close();
    }
  });

  it("does not dispatch a late schedule after synthetic recovery", async () => {
    const fixture = createFixture({
      earlyWriteFailure: false,
      streamFailure: true,
      delayEarlySchedule: true,
    });
    try {
      expect((await fixture.runtime.executeTurn("read a file")).response).toBe("done");
      const recoveredPart = structuredClone(fixture.parts().at(-1));
      fixture.releaseSchedule.resolve();
      await fixture.runtime.close();
      expect(fixture.internal.executeTools).not.toHaveBeenCalled();
      expect(fixture.parts().at(-1)).toEqual(recoveredPart);
      expect(fixture.parts().map((part) => part.state.status)).toEqual(["pending", "error"]);
      expect(fixture.handler).not.toHaveBeenCalled();
      expectSingleRead(await fixture.hydrate(), true, "Side effects may be unknown");
    } finally {
      fixture.releaseSchedule.resolve();
    }
  });
});

describe("assistant block index allocation", () => {
  async function runStream(events: ModelEvent[]) {
    const store = {
      ...createRecordingMessageStore(),
      async getProjectPermission() {
        return null;
      },
    };
    const requests: ModelRequest[] = [];
    const eventStore = createTestSessionEventStore();
    const sessionId = createSessionId("block-index");
    const runtime = createTestAgentRuntime(
      sessionId,
      { mode: "yolo", modelStreaming: "on", titleGeneration: { enabled: false } },
      {
        eventStore,
        sessionStore: store as unknown as SessionStorePort,
        toolRegistry: createToolRegistry(),
        modelFactory: createTestModelFactory({
          async *streamText(request) {
            requests.push(request);
            if (requests.length === 1) {
              yield* events;
              return;
            }
            yield { type: "text_delta", text: "done" };
            yield { type: "finish", finishReason: "stop", usage: {} };
          },
        }),
      },
    );
    await runtime.executeTurn("run");
    const firstAssistantId = store.savedMessages.find(
      (message) => message.role === "assistant",
    )?.id;
    const firstAssistantParts = store.savedParts.filter(
      (part: MessagePart) => part.messageID === firstAssistantId,
    ) as MessagePart[];
    const blocks = firstAssistantParts
      .filter((part) => part.type === "reasoning" || part.type === "text" || part.type === "tool")
      .map((part) => [
        part.type === "tool" ? part.callID : (part as { text: string }).text,
        (part as { blockIndex?: number }).blockIndex,
      ]);
    const streamingKinds = (await eventStore.getEvents(sessionId))
      .filter((event) => event.type === SessionEventType.ModelStreaming)
      .map((event) => (event.payload as { kind: string }).kind);
    return { blocks, requests, streamingKinds };
  }

  const finishToolCalls: ModelEvent = { type: "finish", finishReason: "tool-calls", usage: {} };

  it("shares one sequence across reasoning, text, and tools in arrival order", async () => {
    const { blocks, requests } = await runStream([
      { type: "reasoning_start", id: "r0" },
      { type: "reasoning_delta", id: "r0", text: "first thought" },
      { type: "reasoning_end", id: "r0" },
      { type: "text_start", id: "t0" },
      { type: "text_delta", id: "t0", text: "first" },
      { type: "text_end", id: "t0" },
      { type: "reasoning_start", id: "r1" },
      { type: "reasoning_delta", id: "r1", text: "second thought" },
      { type: "reasoning_end", id: "r1" },
      { type: "text_start", id: "t1" },
      { type: "text_delta", id: "t1", text: "second" },
      { type: "text_end", id: "t1" },
      { type: "tool_input_start", id: "call", toolName: "Missing" },
      { type: "tool_call", toolCall: { id: "call", name: "Missing", input: {} } },
      finishToolCalls,
    ]);
    expect(new Map(blocks as [string, number][])).toEqual(
      new Map([
        ["first thought", 0],
        ["first", 1],
        ["second thought", 2],
        ["second", 3],
        ["call", 4],
      ]),
    );
    expect(requests[1]?.messages.find((message) => message.role === "assistant")?.content).toEqual([
      expect.objectContaining({ type: "reasoning", text: "first thought", blockIndex: 0 }),
      { type: "text", text: "first", blockIndex: 1 },
      expect.objectContaining({ type: "reasoning", text: "second thought", blockIndex: 2 }),
      { type: "text", text: "second", blockIndex: 3 },
    ]);
  });

  it("opens a new text block when an id is reused after a tool call", async () => {
    // openai-compatible 在工具调用之后不关闭文字块，后续文字复用 txt-0。
    const { blocks, streamingKinds } = await runStream([
      { type: "text_start", id: "txt-0" },
      { type: "text_delta", id: "txt-0", text: "before" },
      { type: "tool_input_start", id: "call", toolName: "Missing" },
      { type: "tool_call", toolCall: { id: "call", name: "Missing", input: {} } },
      { type: "text_delta", id: "txt-0", text: "after" },
      finishToolCalls,
    ]);
    expect(new Map(blocks as [string, number][])).toEqual(
      new Map([
        ["before", 0],
        ["call", 1],
        ["after", 2],
      ]),
    );
    // 新块补发 text_start，live 界面和冷恢复一样分成两行。
    expect(streamingKinds.filter((kind) => kind === "text_start")).toHaveLength(2);
  });

  it("allocates at tool_call when there is no tool_input_start", async () => {
    const { blocks } = await runStream([
      { type: "text_delta", text: "before" },
      { type: "tool_call", toolCall: { id: "call", name: "Missing", input: {} } },
      finishToolCalls,
    ]);
    expect(new Map(blocks as [string, number][])).toEqual(
      new Map([
        ["before", 0],
        ["call", 1],
      ]),
    );
  });

  it("does not reset the counter across provider tool rounds", async () => {
    const { blocks } = await runStream([
      { type: "text_delta", id: "t0", text: "before" },
      {
        type: "tool_call",
        toolCall: { id: "server", name: "analyze_image", input: {}, providerExecuted: true },
      },
      { type: "provider_tool_result", toolCallId: "server", output: "ok", isError: false },
      { type: "text_delta", id: "t0", text: "after" },
      { type: "finish", finishReason: "stop", usage: {} },
    ]);
    expect(new Map(blocks as [string, number][])).toEqual(
      new Map([
        ["before", 0],
        ["server", 1],
        ["after", 2],
      ]),
    );
  });
});

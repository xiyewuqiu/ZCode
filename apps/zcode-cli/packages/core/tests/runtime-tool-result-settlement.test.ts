import { describe, expect, it, vi } from "vitest";
import * as streamingTools from "../src/runtime/methods/streaming-tool-coordinator.js";
import {
  createPartId,
  createSessionId,
  createToolCallId,
  SessionEventType,
  type MessagePart,
  type ModelInputMessage,
  type SessionStorePort,
  type ToolArtifactStorePort,
} from "@zcode/contracts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import { createToolRegistry } from "../src/tool/registry.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createRecordingMessageStore } from "./runtime-output-token-continuation-test-helpers.js";

// 修复原因（2026-12-28）：createToolCallId 会加前缀。模型与流式回执必须从同一批 ID 取值，
// 否则模拟回执会被当成无关调用，测试实际执行的是普通批量路径。
const CALL_IDS = ["settlement-first", "settlement-second", "settlement-third"].map((id) => createToolCallId(id));
const OUTPUTS = ["first output", "second output", "third output"];
const IMAGE_DATA = "data:image/png;base64,c2V0dGxlbWVudA==";
const IMAGE_CONTENT = [{ type: "image" as const, mediaType: "image/png", dataUrl: IMAGE_DATA }];
const INTERRUPTED_RESULT = "[Tool execution was interrupted before resume]";
type Failure = "part" | "media" | "usage";

function createFixture(
  options: { failure?: Failure; image?: boolean; blockSiblings?: boolean; rawBudget?: boolean } = {},
) {
  const sessionId = createSessionId("tool-result-settlement");
  const failure = new Error(`injected ${options.failure} persistence failure`);
  const store = {
    ...createRecordingMessageStore(),
    async getProjectPermission() {
      return null;
    },
  };
  const eventStore = createTestSessionEventStore();
  const firstCompleted = Promise.withResolvers<void>();
  const siblingsStarted = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const requests: Array<readonly ModelInputMessage[]> = [];
  const artifacts = new Map<string, string>();
  let injectFailure = Boolean(options.failure);
  const savePart = store.savePart.bind(store);
  store.savePart = async (part: MessagePart) => {
    if (
      injectFailure &&
      options.failure === "part" &&
      part.type === "tool" &&
      part.callID === CALL_IDS[1] &&
      part.state.status === "completed"
    )
      throw failure;
    await savePart(part);
  };
  const append = eventStore.append.bind(eventStore);
  vi.spyOn(eventStore, "append").mockImplementation(async (event) => {
    if (
      injectFailure &&
      options.failure === "usage" &&
      event.type === SessionEventType.ModelComplete &&
      (event.payload as { stopReason?: string }).stopReason === "tool_internal"
    )
      throw failure;
    const stored = await append(event);
    if (
      event.type === SessionEventType.ToolCallResult &&
      (event.payload as { toolCallId?: string }).toolCallId === CALL_IDS[0]
    )
      firstCompleted.resolve();
    return stored;
  });
  const writeArtifact = vi.fn<ToolArtifactStorePort["writeToolResultArtifact"]>(
    async (request, writeOptions) => {
      if (writeOptions?.signal?.aborted) throw writeOptions.signal.reason;
      if (injectFailure && options.failure === "media") throw failure;
      const uri = `zcode-artifact://settlement/${artifacts.size}`;
      artifacts.set(uri, request.content);
      return {
        id: uri,
        uri,
        path: uri,
        bytes: request.content.length,
        contentType: request.contentType ?? "text/plain",
        createdAt: new Date(),
      };
    },
  );
  const artifactStore: ToolArtifactStorePort = {
    writeToolResultArtifact: writeArtifact,
    async readToolResultArtifact({ uri }) {
      const content = artifacts.get(uri);
      if (!content) throw new Error(`Missing artifact ${uri}`);
      return { uri, content, bytes: content.length, contentType: "text/plain" };
    },
  };
  const handlers = CALL_IDS.map((_, index) => {
    return vi.fn(async (_input, context) => {
      if (options.blockSiblings && index > 0) {
        siblingsStarted[index - 1]!.resolve();
        await new Promise<void>((_resolve, reject) => {
          if (context.abortSignal.aborted) reject(context.abortSignal.reason);
          else
            context.abortSignal.addEventListener(
              "abort",
              () => reject(context.abortSignal.reason),
              { once: true },
            );
        });
      }
      return options.failure === "usage" && index === 0
        ? { text: OUTPUTS[index], modelUsage: { inputTokens: 1, outputTokens: 1 } }
        : OUTPUTS[index];
    });
  });
  // 修复原因（2026-12-28）：冷启动需独占新目录和新条目；共用 handler 探针，仍能发现恢复时重复执行。
  function createRegistry() {
    const registry = createToolRegistry();
    handlers.forEach((handler, index) => {
      registry.register({
        inputSchema: {},
        metadata: {
          name: `Read${index}`,
          concurrentSafe: true,
          destructive: false,
          needsApproval: false,
          readOnly: true,
          riskLevel: "low",
          sideEffectScope: "none",
        },
        handler,
        ...(options.rawBudget && index === 0
          ? { resultBudget: { maxInlineBytes: 1000, maxModelBytes: 1000, maxModelTokens: 50, strategy: "truncate" as const } }
          : {}),
        ...(options.image && index === 0 ? { formatModelContent: () => IMAGE_CONTENT } : {}),
      });
    });
    return registry;
  }
  const modelFactory = createTestModelFactory({
    async generateText(request) {
      requests.push(structuredClone(request.messages));
      if (requests.length === 1)
        return {
          text: "",
          finishReason: "tool-calls",
          usage: {},
          toolCalls: CALL_IDS.map((id, index) => ({ id, name: `Read${index}`, input: {} })),
        };
      return { text: "done", finishReason: "stop", usage: {} };
    },
  });
  const buildRuntime = (events = eventStore) =>
    createTestAgentRuntime(
      sessionId,
      { mode: "yolo", modelStreaming: "off", titleGeneration: { enabled: false } },
      {
        eventStore: events,
        sessionStore: store as unknown as SessionStorePort,
        artifactStore,
        toolRegistry: createRegistry(),
        modelFactory,
      },
    );
  return {
    runtime: buildRuntime(),
    requests,
    handlers,
    failure,
    store,
    writeArtifact,
    readyToStop: () =>
      Promise.all([firstCompleted.promise, ...siblingsStarted.map((item) => item.promise)]),
    recoverStorage: () => {
      injectFailure = false;
    },
    async durableCallIds() {
      const events = await eventStore.getEvents(sessionId);
      return {
        anchors: events
          .filter((event) => event.type === SessionEventType.StreamRecoveryAnchorCreated)
          .map((event) => (event.payload as { toolCallId: string }).toolCallId),
        committed: events
          .filter(
            (event) =>
              event.type === SessionEventType.StreamingToolLedgerUpdated &&
              (event.payload as { status: string }).status === "tool_result_committed",
          )
          .map((event) => (event.payload as { toolCallId: string }).toolCallId),
      };
    },
    async coldResume() {
      const resumed = buildRuntime(createTestSessionEventStore());
      await resumed.resumeFromStore();
      await resumed.executeTurn("continue after restart");
      return requests.at(-1)!;
    },
  };
}

const TOOL_INTERRUPT_MARKER = "[Request interrupted by user for tool use]";
// 用户停止时被取消的工具统一给模型这段文字。
const USER_STOPPED_TOOL_RESULT =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";

function userTextsAfterResults(messages: readonly ModelInputMessage[]): string[] {
  const lastResult = messages.findLastIndex((message) => message.role === "tool");
  return messages
    .slice(lastResult + 1)
    .filter((message) => message.role === "user")
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : message.content.map((block) => (block.type === "text" ? block.text : "")).join(""),
    )
    .filter((text) => !text.startsWith("<system-reminder>"));
}

function pairedResults(messages: readonly ModelInputMessage[]) {
  const calls = messages.flatMap((message) =>
    message.role === "assistant" ? (message.toolCalls ?? []) : [],
  );
  const results = messages.filter((message) => message.role === "tool");
  expect(calls.map((call) => call.id)).toEqual(CALL_IDS);
  expect(results.map((result) => result.toolCallId)).toEqual(CALL_IDS);
  return results;
}

describe("runtime tool result settlement", () => {
  it.each<Failure>(["part", "media", "usage"])(
    "retains the whole batch after %s persistence fails",
    async (failure) => {
      const fixture = createFixture({ failure, image: failure === "media" });
      await expect(fixture.runtime.executeTurn("run tools")).rejects.toMatchObject({
        cause: fixture.failure,
      });
      expect(fixture.requests).toHaveLength(1);
      const durableIds = failure === "part" ? [CALL_IDS[0]] : [];
      expect(await fixture.durableCallIds()).toEqual({
        anchors: durableIds,
        committed: durableIds,
      });
      fixture.recoverStorage();
      await expect(fixture.runtime.executeTurn("continue after recovery")).resolves.toMatchObject({
        response: "done",
      });
      const results = pairedResults(fixture.requests[1]!);
      expect(results.every((result) => !result.isError)).toBe(true);
      if (failure === "media") expect(results[0]!.content).toEqual(IMAGE_CONTENT);
      else expect(JSON.stringify(results[0]!.content)).toContain(OUTPUTS[0]);
      expect(results.slice(1).map((result) => result.content)).toEqual(OUTPUTS.slice(1));
      for (const handler of fixture.handlers) expect(handler).toHaveBeenCalledTimes(1);
      expect(await fixture.durableCallIds()).toEqual({
        anchors: durableIds,
        committed: durableIds,
      });
      if (failure === "part") {
        const cold = pairedResults(await fixture.coldResume());
        expect(cold[0]!.content).toBe(OUTPUTS[0]);
        expect(cold.slice(1).map((result) => [result.isError, result.content])).toEqual([
          [true, INTERRUPTED_RESULT],
          [true, INTERRUPTED_RESULT],
        ]);
        for (const handler of fixture.handlers) expect(handler).toHaveBeenCalledTimes(1);
      }
    },
  );

  it.each([true, false])("does not re-execute streamed calls (matching receipt: %s)", async (matched) => {
    const fixture = createFixture();
    const owner = fixture.runtime as unknown as AgentRuntimeInternal;
    const toolCallId = CALL_IDS[0]!;
    const first = {
      toolCallId, partID: createPartId(), input: { source: "first" },
      result: {
        toolCallId, toolName: "Read0", success: true, output: OUTPUTS[0],
        durationMs: 0, startedAt: new Date(), completedAt: new Date(),
      },
    };
    const wrong = { ...first, partID: createPartId(), result: { ...first.result, toolName: "Read1" } };
    const late = { ...first, partID: createPartId(), input: {}, result: { ...first.result, output: "late" } };
    const create = streamingTools.createStreamingToolCoordinator;
    const spy = vi.spyOn(streamingTools, "createStreamingToolCoordinator").mockImplementationOnce((...args) => {
      const coordinator = create(...args);
      return { ...coordinator, async drain(calls) {
        await coordinator.drain(calls);
        return matched ? [wrong, first, late] : [wrong];
      } };
    });
    const execute = owner.executeTools.bind(owner);
    vi.spyOn(owner, "executeTools").mockImplementationOnce(async (...args) => {
      const batch = await execute(...args);
      if (matched) batch.results.push({ ...first.result, output: "late batch" });
      return batch;
    });
    try {
      const turn = fixture.runtime.executeTurn("run tools");
      if (matched) {
        await turn;
        expect(pairedResults(fixture.requests[1]!).map((item) => item.content)).toEqual(OUTPUTS);
        const parts = (await fixture.store.messages()).flatMap((message) => message.parts);
        expect(parts.find((part) => part.type === "tool" && part.callID === toolCallId))
          .toMatchObject({ id: first.partID, state: { input: first.input, output: OUTPUTS[0] } });
      } else {
        await expect(turn).rejects.toMatchObject({
          cause: expect.objectContaining({ message: expect.stringContaining("Incomplete tool result batch") }),
        });
        expect(fixture.requests).toHaveLength(1);
      }
      const ids = matched ? CALL_IDS : CALL_IDS.slice(1);
      expect(await fixture.durableCallIds()).toEqual({ anchors: ids, committed: ids });
      expect(fixture.handlers[0]).not.toHaveBeenCalled();
      for (const handler of fixture.handlers.slice(1)) expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      await fixture.runtime.close();
    }
  });

  it("keeps the first matching receipt despite early mismatches and late duplicates", async () => {
    const fixture = createFixture();
    const owner = fixture.runtime as unknown as AgentRuntimeInternal;
    const execute = owner.executeTools.bind(owner);
    vi.spyOn(owner, "executeTools").mockImplementationOnce(async (...args) => {
      const batch = await execute(...args);
      const receipt = batch.results.find((item) => item.toolCallId === CALL_IDS[1])!;
      batch.results.unshift({ ...receipt, toolName: "Read0", modelContent: "wrong before" });
      batch.results.push({ ...receipt, modelContent: "same name after" });
      const sibling = batch.results.find((item) => item.toolCallId === CALL_IDS[2])!;
      batch.results.push({ ...sibling, toolName: "Read0", modelContent: "wrong after" });
      return batch;
    });
    await fixture.runtime.executeTurn("run tools");
    expect(pairedResults(fixture.requests[1]!).map((item) => item.content)).toEqual(OUTPUTS);
    expect(await fixture.durableCallIds()).toEqual({ anchors: CALL_IDS, committed: CALL_IDS });
    expect(pairedResults(await fixture.coldResume()).map((item) => item.content)).toEqual(OUTPUTS);
    for (const handler of fixture.handlers) expect(handler).toHaveBeenCalledTimes(1);
  });

  it.each(["missing", "mismatch"])("stops after saving only real siblings for a %s receipt", async (fault) => {
    const fixture = createFixture();
    const owner = fixture.runtime as unknown as AgentRuntimeInternal;
    const execute = owner.executeTools.bind(owner);
    vi.spyOn(owner, "executeTools").mockImplementationOnce(async (...args) => {
      const batch = await execute(...args);
      const index = batch.results.findIndex((result) => result.toolCallId === CALL_IDS[1]);
      if (fault === "missing") batch.results.splice(index, 1);
      else batch.results[index]!.toolName = "Read0";
      return batch;
    });
    await expect(fixture.runtime.executeTurn("run tools")).rejects.toMatchObject({
      cause: expect.objectContaining({ message: expect.stringContaining("Incomplete tool result batch") }),
    });
    expect(fixture.requests).toHaveLength(1);
    const matched = [CALL_IDS[0], CALL_IDS[2]];
    expect(await fixture.durableCallIds()).toEqual({ anchors: matched, committed: matched });
    const cold = pairedResults(await fixture.coldResume());
    expect(cold.map((result) => result.content)).toEqual([OUTPUTS[0], INTERRUPTED_RESULT, OUTPUTS[2]]);
    for (const handler of fixture.handlers) expect(handler).toHaveBeenCalledTimes(1);
  });

  it("replays only the bounded fallback error while retaining the original tool card error", async () => {
    const fixture = createFixture();
    const owner = fixture.runtime as unknown as AgentRuntimeInternal;
    const execute = owner.executeTools.bind(owner);
    const raw = `start-${"x".repeat(6000)}hidden-middle${"x".repeat(6000)}-end`;
    vi.spyOn(owner, "executeTools").mockImplementationOnce(async (...args) => {
      const batch = await execute(...args);
      const first = batch.results[0]!;
      delete first.modelContent;
      delete first.serialization;
      first.success = false;
      first.error = { type: "tool_error", message: raw };
      return batch;
    });
    await fixture.runtime.executeTurn("run tools");
    const live = pairedResults(fixture.requests[1]!)[0]!;
    expect(live.isError).toBe(true);
    expect(live.content).toContain("characters truncated");
    expect(live.content).not.toContain("hidden-middle");
    const part = (await fixture.store.messages()).flatMap((message) => message.parts)
      .find((item) => item.type === "tool" && item.callID === CALL_IDS[0]);
    expect(part).toMatchObject({ state: { status: "error", error: raw } });
    expect(pairedResults(await fixture.coldResume())[0]?.content).toBe(live.content);
  });

  it("persists the same budgeted receipt on cold resume for an unprojected executor result", async () => {
    const fixture = createFixture({ rawBudget: true });
    const owner = fixture.runtime as unknown as AgentRuntimeInternal;
    const execute = owner.executeTools.bind(owner);
    const raw = "unprojected body ".repeat(20);
    vi.spyOn(owner, "executeTools").mockImplementationOnce(async (...args) => {
      const batch = await execute(...args);
      // 模拟只返回执行事实的兼容执行器；正常 executor 已预算的结果不能走这条兜底。
      const first = batch.results[0]!;
      delete first.modelContent;
      delete first.serialization;
      first.output = raw;
      return batch;
    });
    await fixture.runtime.executeTurn("run tools");
    const live = pairedResults(fixture.requests[1]!);
    expect(live[0]!.content).toContain("50-token");
    expect(live[0]!.content).not.toContain("unprojected body");
    expect(live[0]!.isError).toBe(false);
    const cold = pairedResults(await fixture.coldResume());
    expect(cold.map((result) => result.content)).toEqual(live.map((result) => result.content));
    for (const handler of fixture.handlers) expect(handler).toHaveBeenCalledTimes(1);
  });

  it("preserves successful image and cancelled siblings across Stop and cold resume", async () => {
    const fixture = createFixture({ image: true, blockSiblings: true });
    const controller = new AbortController();
    const turn = fixture.runtime.executeTurn("read image and siblings", undefined, {
      abortSignal: controller.signal,
    });
    const rejection = expect(turn).rejects.toMatchObject({ type: "turn_cancelled" });
    try {
      await fixture.readyToStop();
      controller.abort(new Error("user stop"));
      await rejection;
      expect(fixture.requests).toHaveLength(1);
      expect(fixture.writeArtifact).toHaveBeenCalledTimes(1);
      expect(await fixture.durableCallIds()).toEqual({ anchors: CALL_IDS, committed: CALL_IDS });
      await fixture.runtime.executeTurn("continue after stop");
      const live = pairedResults(fixture.requests[1]!);
      expect(live[0]).toMatchObject({ content: IMAGE_CONTENT, isError: false });
      expect(live.slice(1).map((result) => [result.isError, result.content])).toEqual([
        [true, USER_STOPPED_TOOL_RESULT],
        [true, USER_STOPPED_TOOL_RESULT],
      ]);
      // 只换模型文字；工具卡片仍显示各工具自己的取消原因。
      const cancelledErrors = (await fixture.store.messages())
        .flatMap((message) => message.parts)
        .flatMap((part) =>
          part.type === "tool" && part.callID !== CALL_IDS[0] && part.state.status === "error"
            ? [part.state.error]
            : [],
        );
      expect(cancelledErrors).toHaveLength(2);
      expect(cancelledErrors).not.toContain(USER_STOPPED_TOOL_RESULT);
      // 工具执行中停止：tool result 之后是工具阶段的中断标记，紧接下一条输入。
      // 默认测试模型不合并相邻 user 内容，标记不补换行。
      expect(userTextsAfterResults(fixture.requests[1]!)).toEqual([
        TOOL_INTERRUPT_MARKER,
        "continue after stop",
      ]);
      const coldRequest = await fixture.coldResume();
      const cold = pairedResults(coldRequest);
      expect(cold[0]).toMatchObject({ content: IMAGE_CONTENT, isError: false });
      expect(cold.slice(1).map((result) => [result.isError, result.content])).toEqual([
        [true, USER_STOPPED_TOOL_RESULT],
        [true, USER_STOPPED_TOOL_RESULT],
      ]);
      expect(userTextsAfterResults(coldRequest).slice(0, 2)).toEqual([
        TOOL_INTERRUPT_MARKER,
        "continue after stop",
      ]);
      for (const handler of fixture.handlers) expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      controller.abort(new Error("test cleanup"));
      await turn.catch(() => undefined);
    }
  });

  it("returns a guide queued during a stopped tool batch to the queue", async () => {
    const fixture = createFixture({ blockSiblings: true });
    const controller = new AbortController();
    const turn = fixture.runtime.executeTurn("run tools", undefined, {
      abortSignal: controller.signal,
    });
    const rejection = expect(turn).rejects.toMatchObject({ type: "turn_cancelled" });
    try {
      await fixture.readyToStop();
      const guide = await fixture.runtime.steerTurn({
        delivery: "guide",
        input: "guide while tools run",
        intent: {
          sourceCommandId: "command-guide-tool-stop",
          queueItemId: "queue-guide-tool-stop",
          clientId: "desktop",
          kind: "sendText",
          admissionSeq: 1,
          admittedAt: 1,
          requestedDelivery: "guide",
          admittedDelivery: "guide",
        },
      });
      expect(guide.kind).toBe("queued");
      controller.abort(new Error("user stop"));
      await rejection;
      // 停止后不再消费挂起的 guide：它退回队列，不进入已停止的轮次。
      const projection = await fixture.runtime.getProjection();
      expect(projection.pendingSteerInputs.map((input) => input.intent)).toEqual([
        expect.objectContaining({
          queueItemId: "queue-guide-tool-stop",
          admittedDelivery: "queue",
          fallbackReasonCode: "guide.turnInterrupted",
        }),
      ]);
      await fixture.runtime.executeTurn("continue after stop");
      expect(userTextsAfterResults(fixture.requests[1]!)).toEqual([
        TOOL_INTERRUPT_MARKER,
        "continue after stop",
      ]);
    } finally {
      controller.abort(new Error("test cleanup"));
      await turn.catch(() => undefined);
    }
  });
});

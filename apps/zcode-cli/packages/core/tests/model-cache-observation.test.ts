import { describe, expect, it, onTestFinished as afterCurrentTest } from "vitest";
import {
  createMessageId,
  createRootTraceContext,
  createSessionId,
  SessionEventType,
  type MessageWithParts,
  type ModelCompletePayload,
  type ModelInputMessage,
  type ModelRequestPayload,
  type ModelToolContract,
  type ModelUsage,
} from "@zcode/contracts";
import { zcodeModelCacheObservationSchema } from "@zcode/shared";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestInputFormat, createTestModelFactory } from "./test-runtime-model.js";
import { parsePromptSnapshot } from "../src/runtime/helpers/prompt-snapshot.js";
import {
  CACHE_PREFIX_HEAD_MESSAGE_LIMIT,
  computeCachePrefixFingerprint,
} from "../src/context/builder.js";
import { ModelCacheObservationTracker } from "../src/agent/message-history-usage.js";
import { toTokenUsageInfo } from "../src/runtime/helpers/tool-result.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import {
  lastModelCacheObservation,
  mainTurnCacheHitAggregateFromMessages,
  recordMainTurnCacheHitUsage,
  recordModelCacheObservation,
  resetModelCacheObservation,
} from "../src/runtime/methods/turn-model-step-usage.js";

const baseModel = { providerId: "anthropic", modelId: "claude-sonnet-4-5" };

const readTool: ModelToolContract = {
  name: "Read",
  description: "Read a file",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" }, limit: { type: "number" } },
  },
};

const grepTool: ModelToolContract = {
  name: "Grep",
  description: "Search file contents",
  inputSchema: {
    type: "object",
    properties: { pattern: { type: "string" } },
  },
};

/** 与 builder.ts 装配顺序一致：CLI 前缀（无 marker）→ stable(1h) → dynamic(5m)。 */
function baseMessages(): ModelInputMessage[] {
  return [
    { role: "system", content: "CLI PREFIX v1" },
    { role: "system", content: "You are ZCode.", cacheControl: { type: "ephemeral", ttl: "1h" } },
    {
      role: "system",
      content: "Today is 2026-12-26",
      cacheControl: { type: "ephemeral" },
    },
    { role: "user", content: "first question" },
    { role: "assistant", content: "first answer" },
    { role: "user", content: "follow up" },
  ];
}

function fingerprint(
  input: {
    model?: { providerId: string; modelId: string };
    messages?: ModelInputMessage[];
    tools?: ModelToolContract[];
  } = {},
) {
  return computeCachePrefixFingerprint({
    model: input.model ?? baseModel,
    messages: input.messages ?? baseMessages(),
    tools: input.tools ?? [readTool, grepTool],
  });
}

describe("computeCachePrefixFingerprint", () => {
  it("同一可缓存前缀稳定，且与对象构造顺序无关", () => {
    const first = fingerprint();
    // 逐层重新构造、且 schema 键顺序相反：语义相同的输入必须得到同一个指纹。
    const rebuilt: ModelToolContract[] = [
      {
        name: "Read",
        description: "Read a file",
        inputSchema: {
          properties: { limit: { type: "number" }, path: { type: "string" } },
          type: "object",
        },
      },
      {
        description: "Search file contents",
        name: "Grep",
        inputSchema: { properties: { pattern: { type: "string" } }, type: "object" },
      },
    ];
    const second = fingerprint({ messages: baseMessages(), tools: rebuilt });

    expect(second.fingerprint).toBe(first.fingerprint);
    expect(second.expectedCacheableTokens).toBe(first.expectedCacheableTokens);
  });

  it("stable system 内容变化会换指纹（CLI 前缀与 1h 稳定主体都算）", () => {
    const original = fingerprint().fingerprint;

    const changedCliPrefix = baseMessages();
    changedCliPrefix[0] = { role: "system", content: "CLI PREFIX v2" };
    const changedStableBody = baseMessages();
    changedStableBody[1] = {
      role: "system",
      content: "You are ZCode. Act carefully.",
      cacheControl: { type: "ephemeral", ttl: "1h" },
    };

    expect(fingerprint({ messages: changedCliPrefix }).fingerprint).not.toBe(original);
    expect(fingerprint({ messages: changedStableBody }).fingerprint).not.toBe(original);
  });

  it("tools 的 name/description/schema 变化会换指纹", () => {
    const original = fingerprint().fingerprint;
    const changedDescription: ModelToolContract = { ...readTool, description: "Read many files" };
    const changedSchema: ModelToolContract = {
      ...readTool,
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" }, offset: { type: "number" } },
      },
    };

    expect(fingerprint({ tools: [changedDescription, grepTool] }).fingerprint).not.toBe(original);
    expect(fingerprint({ tools: [changedSchema, grepTool] }).fingerprint).not.toBe(original);
    expect(fingerprint({ tools: [grepTool, readTool] }).fingerprint).not.toBe(original);
  });

  it("provider/model 身份进指纹：换模型直接重置归因", () => {
    const original = fingerprint().fingerprint;

    expect(
      fingerprint({ model: { providerId: "anthropic", modelId: "claude-opus-4-5" } }).fingerprint,
    ).not.toBe(original);
    expect(
      fingerprint({ model: { providerId: "zai", modelId: "claude-sonnet-4-5" } }).fingerprint,
    ).not.toBe(original);
  });

  it("动态 system 段与对话尾部不进指纹：只哈希可缓存前缀", () => {
    const original = fingerprint();

    const changedDynamic = baseMessages();
    changedDynamic[2] = {
      role: "system",
      content: "Today is 2026-12-27",
      cacheControl: { type: "ephemeral" },
    };
    const appended = baseMessages();
    appended.push({ role: "user", content: "yet another follow up" });

    expect(fingerprint({ messages: changedDynamic }).fingerprint).toBe(original.fingerprint);
    expect(fingerprint({ messages: appended }).fingerprint).toBe(original.fingerprint);
    expect(fingerprint({ messages: appended }).expectedCacheableTokens).toBe(
      original.expectedCacheableTokens,
    );
  });

  it("expectedCacheableTokens 只由 stable system + tools + 最早消息构成", () => {
    const result = fingerprint();

    expect(result.prefixMessageCount).toBe(CACHE_PREFIX_HEAD_MESSAGE_LIMIT);
    expect(result.toolCount).toBe(2);
    expect(result.stableSystemTokens).toBeGreaterThan(0);
    expect(result.toolTokens).toBeGreaterThan(0);
    expect(result.prefixMessageTokens).toBeGreaterThan(0);
    expect(result.expectedCacheableTokens).toBe(
      result.stableSystemTokens + result.toolTokens + result.prefixMessageTokens,
    );
  });
});

describe("ModelCacheObservationTracker", () => {
  it("首次观测按冷前缀处理，不误报 cacheMiss", () => {
    const tracker = new ModelCacheObservationTracker();
    const observation = tracker.observe(fingerprint(), {
      cacheReadTokens: 0,
      cacheWriteTokens: 4200,
    });

    expect(observation).toBeDefined();
    expect(observation?.providerReportedCache).toBe(true);
    expect(observation?.previousFingerprint).toBeUndefined();
    expect(observation?.fingerprintChanged).toBe(true);
    expect(observation?.coldSinceLastTurn).toBe(true);
    expect(observation?.cacheMiss).toBe(false);
    expect(tracker.last).toBe(observation);
  });

  it("同前缀且读到缓存：warm，不报 cold/cacheMiss", () => {
    const tracker = new ModelCacheObservationTracker();
    tracker.observe(fingerprint(), { cacheReadTokens: 0, cacheWriteTokens: 4200 });

    const warm = tracker.observe(fingerprint(), { cacheReadTokens: 4000, cacheWriteTokens: 200 });

    expect(warm?.fingerprintChanged).toBe(false);
    expect(warm?.coldSinceLastTurn).toBe(false);
    expect(warm?.cacheMiss).toBe(false);
    expect(warm?.cacheReadTokens).toBe(4000);
  });

  it("同前缀却读到 0：cacheMiss，但不是冷前缀", () => {
    const tracker = new ModelCacheObservationTracker();
    tracker.observe(fingerprint(), { cacheReadTokens: 0, cacheWriteTokens: 4200 });

    const miss = tracker.observe(fingerprint(), { cacheReadTokens: 0, cacheWriteTokens: 4200 });

    expect(miss?.fingerprintChanged).toBe(false);
    expect(miss?.coldSinceLastTurn).toBe(false);
    expect(miss?.cacheMiss).toBe(true);
  });

  it("前缀变化后的 0 读取是冷前缀，不重复计成 cacheMiss", () => {
    const tracker = new ModelCacheObservationTracker();
    tracker.observe(fingerprint(), { cacheReadTokens: 4000, cacheWriteTokens: 200 });

    const cold = tracker.observe(fingerprint({ tools: [readTool] }), {
      cacheReadTokens: 0,
      cacheWriteTokens: 3800,
    });

    expect(cold?.fingerprintChanged).toBe(true);
    expect(cold?.coldSinceLastTurn).toBe(true);
    expect(cold?.cacheMiss).toBe(false);
    expect(cold?.previousFingerprint).toBe(fingerprint().fingerprint);
  });

  it("换模型后归因重置：指纹变化并进入冷前缀", () => {
    const tracker = new ModelCacheObservationTracker();
    tracker.observe(fingerprint(), { cacheReadTokens: 4000, cacheWriteTokens: 200 });

    const switched = tracker.observe(
      fingerprint({ model: { providerId: "anthropic", modelId: "claude-opus-4-5" } }),
      { cacheReadTokens: 0, cacheWriteTokens: 3000 },
    );

    expect(switched?.modelId).toBe("claude-opus-4-5");
    expect(switched?.fingerprintChanged).toBe(true);
    expect(switched?.coldSinceLastTurn).toBe(true);
    expect(switched?.cacheMiss).toBe(false);
  });

  it("provider 未上报 cache 字段：不产出观测，也不推进比对基线", () => {
    const tracker = new ModelCacheObservationTracker();
    tracker.observe(fingerprint(), { cacheReadTokens: 4000, cacheWriteTokens: 200 });
    const differentPrefix = fingerprint({ tools: [readTool] });
    expect(tracker.observe(differentPrefix, {})).toBeUndefined();
    expect(tracker.observe(differentPrefix, undefined)).toBeUndefined();
    expect(tracker.last).toBeUndefined();

    // 基线没被推进：仍与上一次真实上报的请求比对，同一前缀依旧是 warm。
    const warm = tracker.observe(fingerprint(), { cacheReadTokens: 3800 });
    expect(warm?.cacheReadTokens).toBe(3800);
    expect(warm).not.toHaveProperty("cacheWriteTokens");
    expect(warm?.coldSinceLastTurn).toBe(false);
    expect(warm?.cacheMiss).toBe(false);
  });

  it("同一前缀只写不读不是 miss；显式读零才是 miss", () => {
    const tracker = new ModelCacheObservationTracker();
    tracker.observe(fingerprint(), { cacheReadTokens: 42 });
    const writeOnly = tracker.observe(fingerprint(), { cacheWriteTokens: 0 });
    expect(writeOnly).toMatchObject({ cacheWriteTokens: 0, cacheMiss: false });
    expect(writeOnly).not.toHaveProperty("cacheReadTokens");
    expect(zcodeModelCacheObservationSchema.parse(writeOnly)).toEqual(writeOnly);

    const readZero = tracker.observe(fingerprint(), { cacheReadTokens: 0 });
    expect(readZero).toMatchObject({ cacheReadTokens: 0, cacheMiss: true });
    expect(readZero).not.toHaveProperty("cacheWriteTokens");
  });

  it("非法计数不能向下取整为未命中，另一侧有效值仍可用", () => {
    const tracker = new ModelCacheObservationTracker();
    tracker.observe(fingerprint(), { cacheReadTokens: 42 });
    expect(
      tracker.observe(fingerprint(), { cacheReadTokens: 0.5, cacheWriteTokens: -1 }),
    ).toBeUndefined();
    const observation = tracker.observe(fingerprint(), {
      cacheReadTokens: Number.NaN,
      cacheWriteTokens: 2,
    });
    expect(observation).toMatchObject({ cacheWriteTokens: 2, cacheMiss: false });
    expect(observation).not.toHaveProperty("cacheReadTokens");
  });

  it("空前缀即使连续实测读零也不归因为冷启动或未命中", () => {
    const tracker = new ModelCacheObservationTracker();
    const prefix = fingerprint({ messages: [], tools: [] });
    for (const fingerprintChanged of [true, false]) {
      expect(tracker.observe(prefix, { cacheReadTokens: 0 })).toMatchObject({
        expectedCacheableTokens: 0,
        fingerprintChanged,
        coldSinceLastTurn: false,
        cacheMiss: false,
      });
    }
  });

  it("观测结果满足 shared 的 strict schema（事件字段可被下游校验）", () => {
    const tracker = new ModelCacheObservationTracker();
    const observation = tracker.observe(fingerprint(), {
      cacheReadTokens: 0,
      cacheWriteTokens: 4200,
    });

    expect(observation).toBeDefined();
    expect(zcodeModelCacheObservationSchema.parse(observation)).toEqual(observation);
  });
});

describe("主轮 ModelComplete 缓存观测", () => {
  it.each(["on", "off"] as const)("按最终媒体投影计算指纹（streaming=%s）", async (modelStreaming) => {
    const sessionId = createSessionId();
    const eventStore = createTestSessionEventStore();
    const prefixes: ReturnType<typeof computeCachePrefixFingerprint>[] = [];
    const runtime = createTestAgentRuntime(
      sessionId,
      { modelStreaming, titleGeneration: { enabled: false } },
      {
        eventStore,
        modelFactory: createTestModelFactory({
          properties: { inputFormat: createTestInputFormat({ supportsImage: false }), supportsMidConversationSystem: true },
          generateText: async (request, { model }) => {
            const head = request.messages.filter((message) => message.role !== "system").slice(0, 2);
            expect(JSON.stringify(head)).toContain("does not support image input");
            prefixes.push(computeCachePrefixFingerprint({ model, messages: request.messages, tools: request.tools ?? [] }));
            return { text: "done", finishReason: "stop", usage: { inputTokens: 80, cacheReadTokens: 17 } };
          },
        }),
      },
    );
    afterCurrentTest(() => runtime.close());
    const owner = runtime as unknown as AgentRuntimeInternal;
    owner.messageHistory.addUser([
      { type: "image", mediaType: "image/png", dataUrl: "data:image/png;base64,AAAA" },
      { type: "text", text: "historical attachment" },
    ], { source: "real_user" });
    await runtime.executeTurn("inspect");
    const events = await eventStore.getEvents(sessionId);
    const request = events.find((event) => event.type === SessionEventType.ModelComplete)?.payload as ModelCompletePayload;
    expect(prefixes).toHaveLength(1);
    expect(request.cacheObservation).toMatchObject({ ...prefixes[0], cacheReadTokens: 17 });
    expect(lastModelCacheObservation(owner)).toEqual(request.cacheObservation);
    expect(request.cacheHit).toBeUndefined();
    expect(events.find((event) => event.type === SessionEventType.TurnComplete)?.payload)
      .toMatchObject({ cacheStats: { lastCacheHit: true, cacheReadTokens: 17 } });
  });

  it("只重放合法快照的 system 原文和缓存标记，不从坏记录恢复部分前缀", () => {
    const message = {
      role: "system", content: [{ type: "text", text: "  stable\r\n" }],
      cacheControl: { type: "ephemeral", ttl: "1h", scope: "org" },
    };
    const snapshot = { model: baseModel, system: [message] };
    expect(parsePromptSnapshot(snapshot)).toEqual(snapshot);
    expect(parsePromptSnapshot({ cleared: true })).toBeNull();
    expect(parsePromptSnapshot({ ...snapshot, system: [] })).toBeUndefined();
    expect(parsePromptSnapshot({ ...snapshot, model: { ...baseModel, modelId: " " } })).toBeUndefined();
    for (const malformed of [
      { content: [] }, { content: [null] }, { content: [{ type: "text", text: 1 }] },
      { content: [{ type: "tool_reference", toolName: "Read" }] }, { toolCalls: [] },
      { cacheControl: {} }, { cacheControl: { type: "ephemeral", ttl: "2h" } },
      { cacheControl: { type: "ephemeral", scope: "session" } },
    ]) {
      expect(parsePromptSnapshot({ ...snapshot, system: [message, { ...message, ...malformed }] })).toBeUndefined();
    }
  });

  it("跳过手动压缩只保留窗口估算，不收取模型用量或清空主请求观测", async ({ onTestFinished }) => {
    const sessionId = createSessionId();
    const eventStore = createTestSessionEventStore();
    const runtime = createTestAgentRuntime(sessionId, { titleGeneration: { enabled: false } }, { eventStore });
    onTestFinished(() => runtime.close());
    const owner = runtime as unknown as AgentRuntimeInternal;
    owner.messageHistory.addUser("nothing to compact yet");
    const before = recordModelCacheObservation(owner, {
      cachePrefix: fingerprint(), traceContext: createRootTraceContext({ sessionId }), usage: { cacheReadTokens: 7 },
    });
    await runtime.executeTurn("/compact");
    const events = await eventStore.getEvents(sessionId);
    expect(events.find((event) => event.type === SessionEventType.CompactCompleted)?.payload)
      .toMatchObject({ status: "skipped", preCompactTokenCount: expect.any(Number) });
    expect(events.find((event) => event.type === SessionEventType.TurnComplete)?.payload).toMatchObject({ tokenCount: 0 });
    expect(events.some((event) => event.type === SessionEventType.ModelRequest)).toBe(false);
    expect(lastModelCacheObservation(owner)).toBe(before);
  });

  it("相同前缀压缩后重新起算；另一个 Runtime 的前缀基线不受影响", async () => {
    const runtimes = [createSessionId(), createSessionId()].map((id) =>
      createTestAgentRuntime(id, {}, { eventStore: createTestSessionEventStore() }),
    );
    const [first, second] = runtimes as unknown as [AgentRuntimeInternal, AgentRuntimeInternal];
    const observe = (runtime: AgentRuntimeInternal) => recordModelCacheObservation(runtime, {
      cachePrefix: fingerprint(),
      traceContext: createRootTraceContext({ sessionId: runtime.sessionId }),
      usage: { cacheReadTokens: 0 },
    });
    try {
      observe(first);
      observe(second);
      expect(observe(first)?.cacheMiss).toBe(true);
      resetModelCacheObservation(first);
      expect(lastModelCacheObservation(first)).toBeUndefined();
      expect(observe(first)).toMatchObject({ coldSinceLastTurn: true, cacheMiss: false });
      expect(lastModelCacheObservation(first)).not.toHaveProperty("previousFingerprint");
      expect(observe(second)?.cacheMiss).toBe(true);
    } finally {
      await Promise.all(runtimes.map((runtime) => runtime.close()));
    }
  });

  it("同模型缺报保留基线，跨执行身份即使缺报也不能在切回时复活旧指纹", async ({ onTestFinished }) => {
    const sessionId = createSessionId();
    const runtime = createTestAgentRuntime(sessionId, {}, { eventStore: createTestSessionEventStore() });
    onTestFinished(() => runtime.close());
    const owner = runtime as unknown as AgentRuntimeInternal;
    const traceContext = createRootTraceContext({ sessionId });
    const observe = (model: typeof baseModel, usage?: ModelUsage) =>
      recordModelCacheObservation(owner, { cachePrefix: fingerprint({ model }), traceContext, usage });
    const zero = { cacheReadTokens: 0 };
    observe(baseModel, zero);
    expect(observe(baseModel)).toBeUndefined();
    expect(observe(baseModel, zero)?.cacheMiss).toBe(true);

    for (const other of [{ ...baseModel, providerId: "other" }, { ...baseModel, modelId: "other" }]) {
      expect(observe(other)).toBeUndefined();
      expect(lastModelCacheObservation(owner)).toBeUndefined();
      const restored = observe(baseModel, zero);
      expect(restored).toMatchObject({ coldSinceLastTurn: true, cacheMiss: false });
      expect(restored).not.toHaveProperty("previousFingerprint");
    }
  });

  it("请求中切模不改写实际执行身份，新模型首次上报重置比较但保留会话累计", async ({ onTestFinished }) => {
    const sessionId = createSessionId();
    const eventStore = createTestSessionEventStore();
    const next = { ...baseModel, modelId: "next" };
    const runtime = createTestAgentRuntime(
      sessionId,
      { modelSelection: baseModel, modelStreaming: "off", titleGeneration: { enabled: false } },
      {
        eventStore,
        modelFactory: createTestModelFactory({
          generateText: async (_request, { model }) => {
            const first = model.modelId === baseModel.modelId;
            if (first) runtime.setSessionModelSelection(next);
            return {
              text: "done",
              finishReason: "stop",
              usage: { inputTokens: 100, cacheReadTokens: first ? 80 : 0, cacheWriteTokens: 10 },
            };
          },
        }),
      },
    );
    onTestFinished(() => runtime.close());
    await runtime.executeTurn("first");
    await runtime.executeTurn("second");
    const events = await eventStore.getEvents(sessionId);
    // V4 只保留 ModelRequest 的执行身份，不从发出请求之后已切换的会话配置推断。
    const requests = events
      .filter((event) => event.type === SessionEventType.ModelRequest)
      .map((event) => event.payload as ModelRequestPayload)
      .filter((request) => request.querySource === "main_turn");
    expect(requests).toMatchObject([baseModel, next]);
    const main = events
      .filter((event) => event.type === SessionEventType.ModelComplete)
      .map((event) => event.payload as ModelCompletePayload)
      .filter((request) => request.querySource === "main_turn");
    expect(main).toHaveLength(2);
    expect(main[0]?.cacheObservation).toMatchObject({ ...baseModel, cacheReadTokens: 80 });
    expect(main[1]?.cacheObservation).toMatchObject({ ...next, cacheReadTokens: 0, cacheMiss: false });
    expect(main[1]?.cacheObservation).not.toHaveProperty("previousFingerprint");
    expect(main[1]?.cacheHit).toMatchObject({ hitRateRequestCount: 2, hitRate: 0.4 });
  });

  it("持久化后只累计完整实测，旧零不充当实测，双正值仍兼容", async () => {
    const sessionID = createSessionId();
    const runtime = createTestAgentRuntime(sessionID, {}, { eventStore: createTestSessionEventStore() });
    const owner = runtime as unknown as AgentRuntimeInternal;
    const samples: ModelUsage[] = [
      { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
      { inputTokens: 100, cacheReadTokens: 10 },
      { inputTokens: 100, cacheWriteTokens: 30 },
      { inputTokens: 100 },
      { inputTokens: 100, cacheReadTokens: 0.4, cacheWriteTokens: 10 },
      { inputTokens: 10, cacheReadTokens: 9, cacheWriteTokens: 2 },
      { totalTokens: 100, cacheReadTokens: 10, cacheWriteTokens: 30 },
    ];
    const tokens = samples.map(toTokenUsageInfo);
    expect(tokens.map((item) => item.cache.reported)).toEqual([
      "both", "read", "write", "none", "write", "both", "both",
    ]);
    const legacy = (read: number, write: number) => ({
      input: 100, output: 0, reasoning: 0, cache: { read, write },
    });
    const messages = [...tokens, legacy(0, 40), legacy(80, 0), legacy(80, 10)].map(
      (item): MessageWithParts => ({
        info: {
          id: createMessageId(), sessionID, role: "assistant", parentID: createMessageId(),
          time: { created: 1 }, mode: "build", agent: "test", cost: 0,
          path: { cwd: ".", root: "." }, tokens: JSON.parse(JSON.stringify(item)),
        },
        parts: [],
      }),
    );
    try {
      expect(recordMainTurnCacheHitUsage(owner, samples[0])).toMatchObject({ hitRate: 0 });
      for (const usage of samples.slice(1)) expect(recordMainTurnCacheHitUsage(owner, usage)).toBeUndefined();
      expect(owner.mainTurnCacheHitAggregate.requestCount).toBe(1);
      const recovered = (activeMessages: MessageWithParts[]) =>
        mainTurnCacheHitAggregateFromMessages({ activeMessages, persistedMessages: messages });
      expect(recovered(messages)).toEqual({
        requestCount: 2,
        totalInputTokens: 200,
        totalCacheReadTokens: 80,
        totalCacheWriteTokens: 10,
      });
      expect(recovered(messages.slice(0, -1)).requestCount).toBe(1);
      const last = messages.at(-1)!;
      if (last.info.role !== "assistant") throw new Error("测试夹具应为助手消息");
      last.info.summary = true;
      expect(recovered(messages).requestCount).toBe(1);
    } finally {
      await runtime.close();
    }
  });

  it("非法正小数不是回合命中，单侧写零保留为实测且不污染累计", async ({ onTestFinished }) => {
    const sessionId = createSessionId();
    const eventStore = createTestSessionEventStore();
    const runtime = createTestAgentRuntime(
      sessionId,
      { modelStreaming: "off", titleGeneration: { enabled: false } },
      {
        eventStore,
        modelFactory: createTestModelFactory({
          generateText: async () => ({
            text: "Answer",
            finishReason: "stop",
            usage: { inputTokens: 100, cacheReadTokens: 0.5, cacheWriteTokens: 0 },
          }),
        }),
      },
    );
    onTestFinished(() => runtime.close());
    await runtime.executeTurn("invalid read");

    const events = await eventStore.getEvents(sessionId);
    const request = events.find((event) => event.type === SessionEventType.ModelComplete)
      ?.payload as ModelCompletePayload;
    expect(request.usage).toEqual({ inputTokens: 100, cacheWriteTokens: 0 });
    expect(request.cacheObservation).toMatchObject({ cacheWriteTokens: 0, cacheMiss: false });
    expect(request.cacheObservation).not.toHaveProperty("cacheReadTokens");
    expect(request).not.toHaveProperty("cacheHit");
    expect(events.find((event) => event.type === SessionEventType.TurnComplete)?.payload)
      .toMatchObject({ cacheStats: { lastCacheHit: false } });
  });

  it("同轮续写只展示最后一次实测，缺报不沿用旧命中也不推进前缀基线", async ({ onTestFinished }) => {
    const sessionId = createSessionId();
    const eventStore = createTestSessionEventStore();
    const prefixes: ReturnType<typeof computeCachePrefixFingerprint>[] = [];
    const runtime = createTestAgentRuntime(
      sessionId,
      { modelStreaming: "off", titleGeneration: { enabled: false } },
      {
        eventStore,
        modelFactory: createTestModelFactory({
          generateText: async (request, { model }) => {
            // 用实际发往模型的文本请求复算，不能拿配置选型或 provider 的读数当估算值。
            prefixes.push(computeCachePrefixFingerprint({
              model,
              messages: request.messages,
              tools: request.tools ?? [],
            }));
            if (prefixes.length === 1) {
              return {
                text: "partial",
                finishReason: "length",
                usage: { inputTokens: 100, cacheReadTokens: 70, cacheWriteTokens: 10 },
              };
            }
            if (prefixes.length === 2) {
              return { text: "continued", finishReason: "length", usage: { inputTokens: 120 } };
            }
            return { text: "done", finishReason: "stop", usage: { cacheWriteTokens: 0 } };
          },
        }),
      },
    );
    onTestFinished(() => runtime.close());
    await runtime.executeTurn("continue");
    const events = await eventStore.getEvents(sessionId);
    const requests = events
      .filter((event) => event.type === SessionEventType.ModelComplete)
      .map((event) => event.payload as ModelCompletePayload)
      .filter((request) => request.querySource === "main_turn");
    expect(requests).toHaveLength(3);
    expect(requests[0]?.cacheObservation).toMatchObject({
      ...prefixes[0], cacheReadTokens: 70, cacheWriteTokens: 10, coldSinceLastTurn: true,
    });
    expect(requests[1]).not.toHaveProperty("cacheObservation");
    expect(requests[2]?.cacheObservation).toMatchObject({
      ...prefixes[2], previousFingerprint: prefixes[0]!.fingerprint, cacheWriteTokens: 0, cacheMiss: false,
    });
    expect(requests[2]?.cacheObservation).not.toHaveProperty("cacheReadTokens");
    expect(requests[2]).not.toHaveProperty("cacheHit");
    const summary = events.find((event) => event.type === SessionEventType.TurnComplete)?.payload;
    expect(summary).toMatchObject({ cacheStats: { lastCacheHit: false } });
    expect(summary).not.toHaveProperty("cacheStats.cacheReadTokens", 70);
  });

  it("实测与估算分开，缺项不进入旧聚合，成功压缩清除比较基线而不清累计", async ({ onTestFinished }) => {
    const sessionId = createSessionId();
    const eventStore = createTestSessionEventStore();
    let usage: ModelUsage = { inputTokens: 100, cacheWriteTokens: 25 };
    let text = "Answer";
    const runtime = createTestAgentRuntime(
      sessionId,
      { modelStreaming: "off", titleGeneration: { enabled: false } },
      {
        eventStore,
        modelFactory: createTestModelFactory({
          generateText: async () => ({ text, finishReason: "stop", usage }),
        }),
      },
    );

    onTestFinished(() => runtime.close());
    await runtime.executeTurn("write only");
    usage = { inputTokens: 100, cacheReadTokens: 30 };
    await runtime.executeTurn("read only");
    usage = { totalTokens: 95, outputTokens: 5, cacheReadTokens: 10, cacheWriteTokens: 15 };
    await runtime.executeTurn("no measured input");
    usage = { inputTokens: 100, cacheReadTokens: 80, cacheWriteTokens: 10 };
    await runtime.executeTurn("complete counters");
    text = "<summary>Work so far.</summary>";
    await runtime.executeTurn("/compact");
    text = "Next answer";
    usage = { inputTokens: 60, cacheReadTokens: 0, cacheWriteTokens: 40 };
    await runtime.executeTurn("after compact");
    usage = { inputTokens: 60 };
    await runtime.executeTurn("no cache counters");

    const requests = (await eventStore.getEvents(sessionId))
      .filter((event) => event.type === SessionEventType.ModelComplete)
      .map((event) => event.payload as ModelCompletePayload);
    const main = requests.filter((request) => request.querySource === "main_turn");
    expect(main).toHaveLength(6);
    expect(main[0]?.cacheObservation).toMatchObject({ cacheWriteTokens: 25 });
    expect(main[0]?.cacheObservation).not.toHaveProperty("cacheReadTokens");
    expect(main[1]?.cacheObservation).toMatchObject({ cacheReadTokens: 30 });
    expect(main[1]?.cacheObservation).not.toHaveProperty("cacheWriteTokens");
    expect(main[2]?.cacheObservation).toMatchObject({ cacheReadTokens: 10, cacheWriteTokens: 15 });
    for (const request of main.slice(0, 3)) expect(request).not.toHaveProperty("cacheHit");
    expect(main[3]?.cacheHit).toMatchObject({ hitRateRequestCount: 1, hitRate: 0.8 });
    expect(main[3]?.cacheObservation?.previousFingerprint).toBeDefined();
    const compact = requests.find((request) => request.querySource === "compact");
    expect(compact).toBeDefined();
    expect(compact).not.toHaveProperty("cacheObservation");
    expect(main[4]?.cacheObservation).toMatchObject({ cacheReadTokens: 0, cacheMiss: false });
    expect(main[4]?.cacheObservation).not.toHaveProperty("previousFingerprint");
    expect(main[4]?.cacheHit).toMatchObject({ hitRateRequestCount: 2, hitRate: 0.5 });
    expect(main[5]).not.toHaveProperty("cacheObservation");
    expect(main[5]).not.toHaveProperty("cacheHit");
  });
});

import { describe, expect, it, onTestFinished, vi } from "vitest";
import { CompactPhase, CompactReason, createRootTraceContext, createSessionId, SessionEventType } from "@zcode/contracts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory, createTestRuntimeModel } from "./test-runtime-model.js";

import {
  estimateMessageTokens,
  getAutoCompactOutputReserveTokens,
  getAutoCompactThreshold,
  getEffectiveContextWindowSize,
  getUsageTotalTokens,
  shouldAutoCompact,
} from "../src/compact/index.js";
import { estimateCurrentModelInputTokens, estimateRequestToolsTokens } from "../src/runtime/methods/compact.js";
import { autoCompactDecisionLogContext } from "../src/runtime/methods/compact-log-context.js";
import { findLatestCommittedAssistantUsage } from "../src/runtime/methods/turn-model-step-usage.js";
import { toTokenUsageInfo } from "../src/runtime/helpers/tool-result.js";
import {
  resolveModelStepMaxOutputTokens,
  resolveNormalRequestMaxOutputTokens,
} from "../src/runtime/methods/model-token-limits.js";

const ENOUGH_MESSAGES = [
  { role: "user" as const, content: "old context" },
  { role: "assistant" as const, content: "old answer" },
];

describe("compact usage evidence", () => {
  it.each([
    { usage: { inputTokens: 70, outputTokens: 8 }, total: 78, outputs: [8], skip: false },
    { usage: { totalTokens: 0, outputTokens: 0 }, total: 0, outputs: [0], skip: false },
    { usage: { cacheReadTokens: 5 }, total: undefined, outputs: [], skip: false },
    { usage: { cacheReadTokens: 5, cacheWriteTokens: 7 }, total: undefined, outputs: [], skip: false },
    { usage: { cacheReadTokens: 5, cacheWriteTokens: 7, outputTokens: 3 }, total: undefined, outputs: [3], skip: false },
    { usage: { totalTokens: 10 }, total: 10, outputs: [], skip: false },
    { usage: {}, total: undefined, outputs: [], skip: true },
  ])("separates boundary totals from span outputs ($usage, skip=$skip)", async ({ usage, total, outputs, skip }) => {
    const runtime = createTestAgentRuntime(createSessionId(), {
      modelStreaming: "off", titleGeneration: { enabled: false },
    }, {
      eventStore: createTestSessionEventStore(),
      modelFactory: createTestModelFactory({
        generateText: async () => ({ text: "<summary>facts</summary>", finishReason: "stop", usage }),
      }),
    });
    onTestFinished(() => runtime.close());
    const owner = runtime as unknown as AgentRuntimeInternal;
    const start = owner.agentTelemetry.compaction.bind(owner.agentTelemetry);
    const setOutputTokens = vi.fn();
    vi.spyOn(owner.agentTelemetry, "compaction").mockImplementationOnce((input) => ({ ...start(input), setOutputTokens }));
    owner.messageHistory.addUser("question");
    if (!skip) owner.messageHistory.addAssistant("answer");
    const { events } = await runtime.executeTurn("/compact");
    const boundary = events.find((event) => event.type === SessionEventType.CompactBoundary)?.payload;
    const completed = events.find((event) => event.type === SessionEventType.CompactCompleted)?.payload;
    if (skip) expect(boundary).toBeUndefined();
    else {
      for (const payload of [boundary, completed]) {
        expect(payload).toMatchObject({ truePostCompactTokenCount: expect.any(Number) });
        if (total === undefined) expect(payload).not.toHaveProperty("postCompactTokenCount");
        else expect(payload).toMatchObject({ postCompactTokenCount: total });
      }
    }
    expect(events.find((event) => event.type === SessionEventType.TurnComplete)?.payload)
      .toMatchObject({ tokenCount: total ?? 0 });
    expect(setOutputTokens.mock.calls.map(([value]) => value)).toEqual(outputs);
  });

  it.each([
    { total: undefined, expected: "compacted" },
    { total: 24_000, expected: "compacted" },
    { total: 64, expected: "skipped" },
  ])("reads continuation tools at each authorization boundary, skipping anchored estimates ($total)", async ({ total, expected }) => {
    const sessionId = createSessionId();
    const runtime = createTestAgentRuntime(sessionId, {
      compact: { contextWindow: 32_000, bufferTokens: 1_000 },
      titleGeneration: { enabled: false },
    }, { eventStore: createTestSessionEventStore() });
    onTestFinished(() => runtime.close());
    const owner = runtime as unknown as AgentRuntimeInternal;
    const entries = [
      { message: { role: "user" as const, content: "work".repeat(12_000) } },
      { message: { role: "assistant" as const, content: "older" } },
      { message: { role: "user" as const, content: "follow up" } },
      { message: { role: "assistant" as const, content: "recent" }, tokens: toTokenUsageInfo({ totalTokens: total }) },
      { message: { role: "user" as const, content: "pending" } },
    ];
    owner.messageHistory.replaceMessages(entries);
    // 空目录也是当轮策略的结果，不能在摘要或公告阶段回退到完整目录。
    const getContinuationTools = vi.fn(() => []);
    const generateText = vi.fn(async () => ({
      finishReason: "stop" as const, text: "<summary>facts</summary>", usage: { totalTokens: 32 },
    }));
    const outcome = await owner.autoCompactIfNeeded(createRootTraceContext({ sessionId }), [], undefined, {
      model: createTestRuntimeModel({ generateText }), modelStepIndex: 1,
      phase: CompactPhase.PreRequest, compactReason: CompactReason.ContextLimit,
      rapidRefill: { shouldBlock: false, toolTurnsSinceCompact: 0, consecutiveRapidRefills: 0 },
      turnRequestState: { entries, outputTokenContinuationCount: 0 },
      getAgentListingTools: () => [], getContinuationTools,
    });
    expect(outcome).toBe(expected);
    expect(generateText).toHaveBeenCalledTimes(expected === "skipped" ? 0 : 1);
    const decisionReads = total === undefined ? 1 : 0;
    expect(getContinuationTools).toHaveBeenCalledTimes(decisionReads + (expected === "skipped" ? 0 : 2));
    if (expected === "compacted") {
      const summaryCall = generateText.mock.invocationCallOrder[0]!;
      expect(getContinuationTools.mock.invocationCallOrder[decisionReads]).toBeLessThan(summaryCall);
      expect(getContinuationTools.mock.invocationCallOrder[decisionReads + 1]).toBeGreaterThan(summaryCall);
    }
  });

  it.each([
    { usage: { inputTokens: 100 }, includeAssistant: true },
    { usage: { inputTokens: 100, outputTokens: 0 }, includeAssistant: true },
    { usage: { inputTokens: 100, outputTokens: 0, totalTokens: 100 }, includeAssistant: false },
  ])("estimates only the uncovered suffix without copying history ($usage)", ({ usage, includeAssistant }) => {
    const assistant = { role: "assistant" as const, content: "unconfirmed output" };
    const next = { role: "user" as const, content: "next" };
    const messages = [{ role: "user" as const, content: "covered" }, assistant, next];
    const entries = [undefined, { message: assistant, tokens: toTokenUsageInfo(usage) }, undefined];
    const slice = vi.spyOn(messages, "slice");
    expect(estimateCurrentModelInputTokens(messages, entries, 500)).toBe(
      100 + estimateMessageTokens(includeAssistant ? [assistant, next] : [next]),
    );
    expect(slice).not.toHaveBeenCalled();
  });

  it.each([true, false])("uses one reactive decision for logging and telemetry (anchor: %s)", async (anchor) => {
    const sessionId = createSessionId();
    const warn = vi.fn();
    const logger = { child: () => logger, debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
    const runtime = createTestAgentRuntime(sessionId, {}, { logger, eventStore: createTestSessionEventStore() });
    onTestFinished(() => runtime.close());
    const owner = runtime as unknown as AgentRuntimeInternal;
    const messages = [...ENOUGH_MESSAGES, { role: "user" as const, content: "next input" }];
    const entries = messages.map((message) => ({
      message,
      tokens: message.role === "assistant" && anchor ? toTokenUsageInfo({ inputTokens: 700, outputTokens: 8 }) : undefined,
    }));
    const tools = [{ name: "Read", description: "read a file", inputSchema: {} }];
    const getContinuationTools = vi.fn(() => tools);
    const compact = vi.spyOn(owner, "compactActiveConversation").mockResolvedValueOnce({
      displayText: "skip", entries, outcome: "skipped", tokenCount: 0,
    });
    await owner.reactiveCompactAfterContextExceeded(new Error("overflow"), createRootTraceContext({ sessionId }), [], undefined, {
      model: createTestRuntimeModel({ generateText: async () => { throw new Error("unexpected summary"); } }),
      turnRequestState: { entries, outputTokenContinuationCount: 0 }, modelStepIndex: 1, rapidRefillCount: 0, getContinuationTools,
    });
    const incremental = estimateMessageTokens(messages.slice(2));
    const tokenCount = anchor ? 708 + incremental : estimateMessageTokens(messages) + estimateRequestToolsTokens(tools);
    const tokenSource = anchor ? "provider_usage" : "estimate";
    const log = warn.mock.calls.map((call) => call[1]).find((context) => context?.event === "compact.reactive.started");
    expect(log).toMatchObject({ tokenCount, tokenSource });
    expect(log.estimatedIncrementalTokenCount).toBe(anchor ? incremental : undefined);
    expect(compact.mock.calls[0]?.[3]?.compactContextTelemetry).toMatchObject({ inputTokens: tokenCount, tokenSource });
    expect(getContinuationTools).toHaveBeenCalledTimes(anchor ? 0 : 1);
    // 估算完成后若本轮收紧了授权，透传给真实 compact 的入口必须能看到空目录。
    getContinuationTools.mockReturnValueOnce([]);
    expect(compact.mock.calls[0]?.[3]?.getContinuationTools?.()).toEqual([]);
  });
});

describe("auto compact policy", () => {
  it("keeps missing summary totals distinct from a measured zero", () => {
    expect(getUsageTotalTokens()).toBeUndefined();
    expect(getUsageTotalTokens({ inputTokens: 80 })).toBeUndefined();
    expect(getUsageTotalTokens({ cacheReadTokens: 20, cacheWriteTokens: 5, outputTokens: 3 })).toBeUndefined();
    expect(getUsageTotalTokens({ totalTokens: 0 })).toBe(0);
    expect(getUsageTotalTokens({ totalTokens: 80, inputTokens: 70, outputTokens: 8 })).toBe(80);
    expect(getUsageTotalTokens({ inputTokens: 70, cacheReadTokens: 20, outputTokens: 8 })).toBe(78);
    expect(getUsageTotalTokens({ totalTokens: -1, outputTokens: 0.4, inputTokens: 1 })).toBeUndefined();
    expect(getUsageTotalTokens({ inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 1 })).toBeUndefined();
  });

  it("does not replace a window anchor with cache-only counters, nor treat compatibility zeros as reports", () => {
    const message = { role: "assistant" as const, content: "response" };
    const counters = { message, tokens: toTokenUsageInfo({ cacheReadTokens: 60, cacheWriteTokens: 30 }) };
    const anchor = { message, tokens: toTokenUsageInfo({ inputTokens: 200, outputTokens: 12, cacheWriteTokens: 0 }) };
    expect(estimateCurrentModelInputTokens([message], [counters], 40)).toBe(40 + estimateMessageTokens([message]));
    expect(estimateCurrentModelInputTokens([message, message], [anchor, counters], 40))
      .toBe(212 + estimateMessageTokens([message]));
    const usage = findLatestCommittedAssistantUsage([anchor, counters]);
    expect(usage?.messageIndex).toBe(0);
    expect(usage?.baseline.cacheReadTokens).toBeUndefined();
    expect(usage?.baseline.cacheWriteTokens).toBe(0);
    const legacy = { message, tokens: { ...anchor.tokens, cache: { read: 4, write: 0 } } };
    const restored = findLatestCommittedAssistantUsage([legacy]);
    expect(restored?.baseline.cacheReadTokens).toBe(4);
    expect(restored?.baseline.cacheWriteTokens).toBeUndefined();
    const malformed = { message, tokens: { ...anchor.tokens, input: 10.5 } };
    expect(findLatestCommittedAssistantUsage([malformed])).toBeUndefined();
  });

  it("counts reasoning blocks in the local fallback estimate", () => {
    expect(
      estimateMessageTokens([
        {
          role: "assistant",
          content: [{ type: "reasoning", text: "r".repeat(40) }],
        },
      ]),
    ).toBe(14);
    expect(
      estimateMessageTokens([
        {
          role: "assistant",
          content: [
            { type: "text", text: "text" },
            { type: "reasoning", text: "think" },
          ],
        },
      ]),
    ).toBe(4);
  });

  it("uses reasoning-inclusive fallback only when provider usage is unavailable", () => {
    const messages = [
      { role: "user" as const, content: "u" },
      {
        role: "assistant" as const,
        content: [{ type: "reasoning" as const, text: "r".repeat(4_000) }],
      },
    ];
    const config = {
      bufferTokens: 1_000,
      contextWindow: 3_000,
      maxOutputTokens: 1_000,
      modelContextBudgetStrategy: "preflight-v1" as const,
    };

    expect(shouldAutoCompact({ config, messages })).toMatchObject({
      estimatedTokenCount: 1_335,
      reason: "above_threshold",
      shouldCompact: true,
      tokenCount: 1_335,
      tokenSource: "estimate",
    });
    expect(
      shouldAutoCompact({
        config,
        messages,
        tokenOverride: { source: "provider_usage", tokenCount: 999 },
      }),
    ).toMatchObject({
      estimatedTokenCount: 1_335,
      reason: "below_threshold",
      shouldCompact: false,
      tokenCount: 999,
      tokenSource: "provider_usage",
    });
  });

  it("uses explicit output token reserve when it is below the compact cap", () => {
    const config = {
      contextWindow: 200_000,
      maxOutputTokens: 16_000,
    };

    expect(getAutoCompactOutputReserveTokens(config)).toBe(16_000);
    expect(getEffectiveContextWindowSize(config)).toBe(184_000);
    expect(getAutoCompactThreshold(config)).toBe(171_000);
  });

  it("uses small effective output limits without raising them to the default", () => {
    const config = {
      contextWindow: 200_000,
      maxOutputTokens: 8_000,
    };

    expect(getAutoCompactOutputReserveTokens(config)).toBe(8_000);
    expect(getEffectiveContextWindowSize(config)).toBe(192_000);
    expect(getAutoCompactThreshold(config)).toBe(179_000);
  });

  it("defaults to preflight-v1 when the effective output target is unknown", () => {
    const config = {
      contextWindow: 200_000,
    };

    expect(getEffectiveContextWindowSize(config)).toBe(179_000);
    expect(getAutoCompactThreshold(config)).toBe(166_000);
  });

  it("OTB06 兼容 legacy 输入也使用 21k reserve 和 94k threshold", () => {
    const config = {
      contextWindow: 128_000,
      maxOutputTokens: 64_000,
      modelContextBudgetStrategy: "legacy" as const,
    };

    expect(getAutoCompactOutputReserveTokens(config)).toBe(21_000);
    expect(getEffectiveContextWindowSize(config)).toBe(107_000);
    expect(getAutoCompactThreshold(config)).toBe(94_000);
  });

  it("OTB08 defaults to preflight-v1, preserves 21k, and removes the 95 percent threshold", () => {
    const config = {
      contextWindow: 128_000,
      maxOutputTokens: 64_000,
    };

    expect(getAutoCompactOutputReserveTokens(config)).toBe(21_000);
    expect(getEffectiveContextWindowSize(config)).toBe(107_000);
    expect(getAutoCompactThreshold(config)).toBe(94_000);
    expect(
      shouldAutoCompact({
        config,
        messages: ENOUGH_MESSAGES,
        tokenOverride: { source: "provider_usage", tokenCount: 94_000 },
      }),
    ).toMatchObject({
      effectiveContextWindow: 107_000,
      modelContextBudgetStrategy: "preflight-v1",
      outputReserveTokens: 21_000,
      shouldCompact: true,
      threshold: 94_000,
      thresholdPercent: 100,
    });
  });

  it("keeps output reserves below 21k unchanged for preflight-v1", () => {
    const config = {
      contextWindow: 128_000,
      maxOutputTokens: 16_000,
      modelContextBudgetStrategy: "preflight-v1" as const,
    };

    expect(getAutoCompactOutputReserveTokens(config)).toBe(16_000);
    expect(getEffectiveContextWindowSize(config)).toBe(112_000);
    expect(getAutoCompactThreshold(config)).toBe(99_000);
  });

  it("兼容 legacy 输入仍以 preflight 阈值压缩并记录真实策略", () => {
    const below = shouldAutoCompact({
      config: {
        contextWindow: 128_000,
        maxOutputTokens: 32_000,
        modelContextBudgetStrategy: "legacy",
      },
      messages: ENOUGH_MESSAGES,
      tokenOverride: {
        source: "provider_usage",
        tokenCount: 93_999,
      },
    });
    const above = shouldAutoCompact({
      config: {
        contextWindow: 128_000,
        maxOutputTokens: 32_000,
        modelContextBudgetStrategy: "legacy",
      },
      messages: ENOUGH_MESSAGES,
      tokenOverride: {
        source: "provider_usage",
        tokenCount: 94_000,
      },
    });

    expect(below).toMatchObject({
      effectiveContextWindow: 107_000,
      outputReserveTokens: 21_000,
      reason: "below_threshold",
      threshold: 94_000,
    });
    expect(above).toMatchObject({
      reason: "above_threshold",
      shouldCompact: true,
      thresholdPercent: 100,
      modelContextBudgetStrategy: "preflight-v1",
    });
  });

  it("旧 percent override 不再改变统一算法", () => {
    expect(
      getAutoCompactThreshold({
        contextWindow: 200_000,
        maxOutputTokens: 32_000,
        modelContextBudgetStrategy: "legacy",
        thresholdPercentOverride: 50,
      }),
    ).toBe(166_000);
  });

  it.each([
    // 8% 不足 21K 时保持 21K，阈值与旧算法相同。
    { contextWindow: 262_500, maxOutputTokens: 128_000, reserve: 21_000, threshold: 228_500 },
    { contextWindow: 500_000, maxOutputTokens: 128_000, reserve: 40_000, threshold: 447_000 },
    { contextWindow: 1_000_000, maxOutputTokens: 128_000, reserve: 80_000, threshold: 907_000 },
    // 比例 reserve 仍不超过模型输出上限。
    { contextWindow: 1_000_000, maxOutputTokens: 64_000, reserve: 64_000, threshold: 923_000 },
  ])(
    "reserves max(21K, 8% of $contextWindow) capped by $maxOutputTokens",
    ({ contextWindow, maxOutputTokens, reserve, threshold }) => {
      const config = { contextWindow, maxOutputTokens };

      expect(getAutoCompactOutputReserveTokens(config)).toBe(reserve);
      expect(getEffectiveContextWindowSize(config)).toBe(contextWindow - reserve);
      expect(getAutoCompactThreshold(config)).toBe(threshold);
      expect(
        shouldAutoCompact({
          config,
          messages: ENOUGH_MESSAGES,
          tokenOverride: { source: "provider_usage", tokenCount: threshold },
        }),
      ).toMatchObject({ outputReserveTokens: reserve, shouldCompact: true, threshold });
    },
  );

  it("surfaces provider context usage as the token count truth source", () => {
    const decision = shouldAutoCompact({
      config: {
        contextWindow: 200_000,
        maxOutputTokens: 131_072,
      },
      messages: ENOUGH_MESSAGES,
      tokenOverride: {
        contextUsageTokenCount: 170_000,
        incrementalTokenCount: 1_000,
        source: "provider_usage",
        tokenCount: 171_000,
      },
    });

    expect(autoCompactDecisionLogContext(decision)).toMatchObject({
      providerContextUsageTokenCount: 170_000,
      estimatedIncrementalTokenCount: 1_000,
    });
    expect(autoCompactDecisionLogContext(decision)).not.toHaveProperty("providerIncrementalTokenCount");
    expect(decision).toMatchObject({
      providerContextUsageTokenCount: 170_000,
      providerIncrementalTokenCount: 1_000,
      reason: "above_threshold",
      shouldCompact: true,
      tokenCount: 171_000,
    });
  });
});

describe("normal request output target", () => {
  it.each([
    { caseId: "OTB01", expected: 32_000, modelLimit: undefined },
    { caseId: "OTB02", expected: 16_000, modelLimit: 16_000 },
    { caseId: "OTB03", expected: 64_000, modelLimit: 64_000 },
    { caseId: "invalid zero", expected: 32_000, modelLimit: 0 },
    { caseId: "invalid negative", expected: 32_000, modelLimit: -1 },
    { caseId: "invalid non-finite", expected: 32_000, modelLimit: Number.NaN },
  ])("$caseId resolves model limit $modelLimit to $expected", ({ expected, modelLimit }) => {
    expect(
      resolveNormalRequestMaxOutputTokens({
        modelMaxOutputTokens: modelLimit,
      }),
    ).toBe(expected);
  });

  it.each([
    { available: 62_999, expected: 62_999 },
    { available: 3_000, expected: 3_000 },
    { available: 2_999, expected: 2_999 },
    { available: 1, expected: 1 },
    { available: 0, expected: 64_000 },
    { available: -1, expected: 64_000 },
  ])("preflight-v1 sends the positive available budget $available", ({ available, expected }) => {
    expect(
      resolveModelStepMaxOutputTokens({
        baselineMaxOutputTokens: 64_000,
        contextWindow: 128_000,
        estimatedCurrentUsage: 127_000 - available,
        modelContextBudgetStrategy: "preflight-v1",
      }),
    ).toBe(expected);
  });

  it("legacy 也应用 preflight cap，非法估算仍保留 baseline", () => {
    const common = {
      baselineMaxOutputTokens: 64_000,
      contextWindow: 128_000,
    };
    expect(
      resolveModelStepMaxOutputTokens({
        ...common,
        estimatedCurrentUsage: 64_001,
        modelContextBudgetStrategy: "legacy",
      }),
    ).toBe(62_999);
    expect(
      resolveModelStepMaxOutputTokens({
        ...common,
        estimatedCurrentUsage: Number.NaN,
        modelContextBudgetStrategy: "preflight-v1",
      }),
    ).toBe(64_000);
  });

  it("defaults a missing strategy to the preflight-v1 model-step cap", () => {
    expect(
      resolveModelStepMaxOutputTokens({
        baselineMaxOutputTokens: 64_000,
        contextWindow: 128_000,
        estimatedCurrentUsage: 64_001,
        modelContextBudgetStrategy: undefined,
      }),
    ).toBe(62_999);
  });

  it("keeps provider-specific reasoning out of the Core preflight calculation", () => {
    expect(
      resolveModelStepMaxOutputTokens({
        baselineMaxOutputTokens: 64_000,
        contextWindow: 128_000,
        estimatedCurrentUsage: 116_000,
        modelContextBudgetStrategy: "preflight-v1",
      }),
    ).toBe(11_000);
  });
});

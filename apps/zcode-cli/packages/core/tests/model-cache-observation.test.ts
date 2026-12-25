import { describe, expect, it } from "vitest";
import type { ModelInputMessage, ModelToolContract } from "@zcode/contracts";
import { zcodeModelCacheObservationSchema } from "@zcode/shared";
import {
  CACHE_PREFIX_HEAD_MESSAGE_LIMIT,
  computeCachePrefixFingerprint,
} from "../src/context/builder.js";
import { ModelCacheObservationTracker } from "../src/agent/message-history-usage.js";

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
    const previous = tracker.last;

    expect(tracker.observe(fingerprint(), {})).toBeUndefined();
    expect(tracker.observe(fingerprint(), undefined)).toBeUndefined();
    expect(tracker.last).toBe(previous);

    // 基线没被推进：仍与上一次真实上报的请求比对，同一前缀依旧是 warm。
    const warm = tracker.observe(fingerprint(), { cacheReadTokens: 3800 });
    expect(warm?.cacheReadTokens).toBe(3800);
    expect(warm?.cacheWriteTokens).toBe(0);
    expect(warm?.coldSinceLastTurn).toBe(false);
    expect(warm?.cacheMiss).toBe(false);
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

/**
 * 冷缓存预警判定回归（Wave 0.2）。
 *
 * 只测纯决策层：提醒时机、估算口径、以及“估算 TTL 不提示 / 每次 write 只提醒一次”。
 * 渲染与计时器接线不在单测里伪装（composer 运行时验证），这里保证规则本身可读、可钉死。
 */
import { describe, expect, it } from "vitest";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import {
  DECLARED_PROMPT_CACHE_TTL_MS,
  ESTIMATED_PROMPT_CACHE_TTL_MS,
  MIN_CACHEABLE_PREFIX_TOKENS,
  createPromptCacheColdWarningLedger,
  evaluatePromptCacheColdWarning,
  readPromptCacheColdWarningEvidence,
  resolvePromptCacheRetention,
  type PromptCacheRetention,
} from "@/v4/composer/promptCacheColdWarningRules.js";

const HOUR_MS = 60 * 60_000;
const TURN_ENDED_AT = 1_700_000_000_000;

const DECLARED: PromptCacheRetention = {
  ttlMs: DECLARED_PROMPT_CACHE_TTL_MS,
  confidence: "declared",
};
const ESTIMATED: PromptCacheRetention = {
  ttlMs: ESTIMATED_PROMPT_CACHE_TTL_MS,
  confidence: "estimate",
};

function makeSnapshot(input: {
  cache?: { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number } | null;
  rows?: unknown[];
}): Pick<ConversationSnapshot, "rows" | "usage"> {
  const rows = input.rows ?? [];
  const cache = input.cache === undefined ? { inputTokens: 40_000, cacheReadTokens: 36_000, cacheWriteTokens: 2_000 } : input.cache;
  return {
    rows: { window: rows, totalCount: rows.length, firstRowId: 0 },
    usage: {
      contextWindow:
        cache === null
          ? null
          : { usedTokens: 40_000, maxTokens: 200_000, autoCompactThresholdTokens: null, cache },
      cumulative: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    },
  } as unknown as Pick<ConversationSnapshot, "rows" | "usage">;
}

function turnHeader(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "turnHeader",
    turnId: "turn-1",
    state: "completedSuccess",
    endedAt: TURN_ENDED_AT,
    startedAt: TURN_ENDED_AT - 30_000,
    ...overrides,
  };
}

describe("resolvePromptCacheRetention", () => {
  it("官方 zai / bigmodel provider 用请求里声明的 1h 保留期", () => {
    expect(resolvePromptCacheRetention({ provider: "account:zai-individual-coding-plan" })).toEqual({
      ttlMs: HOUR_MS,
      confidence: "declared",
    });
    expect(resolvePromptCacheRetention({ provider: "zai-api" })).toEqual({
      ttlMs: HOUR_MS,
      confidence: "declared",
    });
    expect(resolvePromptCacheRetention({ provider: "bigmodel-standard-api" })).toEqual({
      ttlMs: HOUR_MS,
      confidence: "declared",
    });
  });

  it("自定义 provider 拿不到保留期声明，只给估算值", () => {
    expect(resolvePromptCacheRetention({ provider: "custom:my-zai-proxy" })).toEqual({
      ttlMs: ESTIMATED_PROMPT_CACHE_TTL_MS,
      confidence: "estimate",
    });
    // 名字里带 zai 也不能冒充官方保留期：只认前缀。
    expect(resolvePromptCacheRetention({ provider: "my-zai-proxy" })).toEqual({
      ttlMs: ESTIMATED_PROMPT_CACHE_TTL_MS,
      confidence: "estimate",
    });
    expect(resolvePromptCacheRetention({ provider: "new-provider" })).toEqual({
      ttlMs: ESTIMATED_PROMPT_CACHE_TTL_MS,
      confidence: "estimate",
    });
    expect(resolvePromptCacheRetention({ provider: null })).toEqual({
      ttlMs: ESTIMATED_PROMPT_CACHE_TTL_MS,
      confidence: "estimate",
    });
  });
});

describe("readPromptCacheColdWarningEvidence", () => {
  it("锚点取尾部窗口最后一个完成态 turnHeader", () => {
    const evidence = readPromptCacheColdWarningEvidence(
      makeSnapshot({
        rows: [
          turnHeader({ turnId: "turn-1", endedAt: TURN_ENDED_AT - 10_000 }),
          { kind: "assistantMessage" },
          turnHeader({ turnId: "turn-2", endedAt: TURN_ENDED_AT }),
          { kind: "toolCall" },
        ],
      }),
    );
    expect(evidence.lastCompletedTurnEndedAt).toBe(TURN_ENDED_AT);
    expect(evidence.anchorKey).toBe(`turn-2:${TURN_ENDED_AT}`);
  });

  it("跳过仍在跑的轮次，不拿未完成时间当锚点", () => {
    const evidence = readPromptCacheColdWarningEvidence(
      makeSnapshot({
        rows: [
          turnHeader({ turnId: "turn-1", endedAt: TURN_ENDED_AT }),
          turnHeader({ turnId: "turn-2", state: "running", endedAt: undefined }),
        ],
      }),
    );
    expect(evidence.lastCompletedTurnEndedAt).toBe(TURN_ENDED_AT);
  });

  it("没有缓存读写就不算有可失效前缀", () => {
    const evidence = readPromptCacheColdWarningEvidence(
      makeSnapshot({
        cache: { inputTokens: 40_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
        rows: [turnHeader()],
      }),
    );
    expect(evidence.anchorKey).toBeNull();
    expect(evidence.cachedPrefixTokens).toBe(0);
  });

  it("全价重算量按 min(input, read+write) 估算，不重复计算", () => {
    // inputTokens 已包含 cache read/write（docs/context-cache-hit-rate.md）。
    const evidence = readPromptCacheColdWarningEvidence(
      makeSnapshot({
        cache: { inputTokens: 10_000, cacheReadTokens: 9_000, cacheWriteTokens: 4_000 },
        rows: [turnHeader()],
      }),
    );
    expect(evidence.cachedPrefixTokens).toBe(10_000);
  });
});

describe("evaluatePromptCacheColdWarning", () => {
  const evidence = readPromptCacheColdWarningEvidence(makeSnapshot({ rows: [turnHeader()] }));

  it("声明保留期过后才提醒，并给出 token 估算", () => {
    const decision = evaluatePromptCacheColdWarning({
      evidence,
      retention: DECLARED,
      now: TURN_ENDED_AT + HOUR_MS + 60_000,
      turnRunning: false,
    });
    expect(decision).toEqual({
      kind: "cold",
      anchorKey: `turn-1:${TURN_ENDED_AT}`,
      tokens: 38_000,
      expiredForMs: 60_000,
    });
  });

  it("保留期内不提醒", () => {
    expect(
      evaluatePromptCacheColdWarning({
        evidence,
        retention: DECLARED,
        now: TURN_ENDED_AT + HOUR_MS - 1,
        turnRunning: false,
      }),
    ).toEqual({ kind: "hidden", reason: "within_retention" });
  });

  it("估算出来的 TTL 永远不单独触发提醒", () => {
    expect(
      evaluatePromptCacheColdWarning({
        evidence,
        retention: ESTIMATED,
        now: TURN_ENDED_AT + 12 * HOUR_MS,
        turnRunning: false,
      }),
    ).toEqual({ kind: "hidden", reason: "estimated_retention" });
  });

  it("主轮正在跑时不提醒，也不影响发送", () => {
    expect(
      evaluatePromptCacheColdWarning({
        evidence,
        retention: DECLARED,
        now: TURN_ENDED_AT + 2 * HOUR_MS,
        turnRunning: true,
      }),
    ).toEqual({ kind: "hidden", reason: "turn_running" });
  });

  it("前缀小于可缓存下限不提醒", () => {
    const small = readPromptCacheColdWarningEvidence(
      makeSnapshot({
        cache: {
          inputTokens: MIN_CACHEABLE_PREFIX_TOKENS - 1,
          cacheReadTokens: MIN_CACHEABLE_PREFIX_TOKENS - 1,
          cacheWriteTokens: 0,
        },
        rows: [turnHeader()],
      }),
    );
    expect(
      evaluatePromptCacheColdWarning({
        evidence: small,
        retention: DECLARED,
        now: TURN_ENDED_AT + 2 * HOUR_MS,
        turnRunning: false,
      }),
    ).toEqual({ kind: "hidden", reason: "no_cached_prefix" });
  });

  it("没有锚点（快照尾部窗口缺完成态轮次）不提醒", () => {
    const empty = readPromptCacheColdWarningEvidence(makeSnapshot({ rows: [] }));
    expect(
      evaluatePromptCacheColdWarning({
        evidence: empty,
        retention: DECLARED,
        now: TURN_ENDED_AT + 2 * HOUR_MS,
        turnRunning: false,
      }),
    ).toEqual({ kind: "hidden", reason: "no_anchor" });
  });
});

describe("createPromptCacheColdWarningLedger", () => {
  it("每次缓存写入只提醒一次，新一轮完成才重新武装", () => {
    const ledger = createPromptCacheColdWarningLedger();
    expect(ledger.wasHandled("ws\0session", "turn-1:100")).toBe(false);
    ledger.markHandled("ws\0session", "turn-1:100");
    expect(ledger.wasHandled("ws\0session", "turn-1:100")).toBe(true);
    // 新的一轮 = 新的锚点，必须能再次提醒。
    expect(ledger.wasHandled("ws\0session", "turn-2:200")).toBe(false);
  });

  it("会话之间互不影响，且账本有上限", () => {
    const ledger = createPromptCacheColdWarningLedger(2);
    ledger.markHandled("a", "anchor-a");
    ledger.markHandled("b", "anchor-b");
    ledger.markHandled("c", "anchor-c");
    expect(ledger.wasHandled("a", "anchor-a")).toBe(false);
    expect(ledger.wasHandled("c", "anchor-c")).toBe(true);
    ledger.clearSession("c");
    expect(ledger.wasHandled("c", "anchor-c")).toBe(false);
  });
});

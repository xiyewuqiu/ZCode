/**
 * 冷缓存预警的纯决策层（Wave 0.2，docs/specs/desktop-agent-evolution.md §5）。
 *
 * 这里**不新增第二套成本数字**，只读 v4 快照里已经存在的事实：
 * - `snapshot.usage.contextWindow.cache`：最近一次主轮 provider usage（input/cacheRead/cacheWrite），
 *   来源见 docs/context-cache-hit-rate.md。
 * - `snapshot.rows.window` 末尾的完成态 turnHeader：`endedAt` 就是最后一次主轮写缓存之后的时间锚点。
 *
 * TTL 也不是估的：zcode-cli 给 stable system 前缀显式声明了 `ttl: "1h"`
 * （apps/zcode-cli/packages/core/src/context/builder.ts 的 STABLE_SYSTEM_CACHE_CONTROL），
 * 官方 zai / bigmodel 走 Anthropic 兼容端点（apps/zcode-cli/packages/adapters/src/model/
 * official-coding-plan-gateway.ts），会收到这个声明，所以 1h 是我们自己写进请求的保留期。
 * 其它自定义 provider 拿不到可验证的保留期声明 → confidence 为 "estimate" → 不据此提醒，
 * 避免“按经验值吓唬用户”变成常态噪音。
 */
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";

/** stable system 前缀在请求里声明的保留期（context/builder.ts 的 STABLE_SYSTEM_CACHE_CONTROL）。 */
export const DECLARED_PROMPT_CACHE_TTL_MS = 60 * 60_000;
/** 无法声明保留期时的经验值；只用于产出 confidence="estimate"，永远不单独触发提醒。 */
export const ESTIMATED_PROMPT_CACHE_TTL_MS = 5 * 60_000;
/**
 * provider 侧可缓存前缀的下限：前缀小于这个量级时，“失效”省不下真实的成本，
 * 提醒只会变成噪音。
 */
export const MIN_CACHEABLE_PREFIX_TOKENS = 1024;

export type PromptCacheRetentionConfidence = "declared" | "estimate";

export interface PromptCacheRetention {
  /** provider 侧前缀保留期（毫秒） */
  ttlMs: number;
  /** declared = 请求里显式声明；estimate = 只是经验值，禁止据此告警 */
  confidence: PromptCacheRetentionConfidence;
}

/**
 * 保留期声明只对认识 Anthropic `cache_control.ttl` 的官方 provider 成立。
 *
 * 实际 id 形态（packages/provider/src/config-service.ts 的 nextPersonalProviderId，
 * 以及 shared 的 BUILTIN_MODEL_PROVIDER_IDS）：
 * - 模板创建的官方 API Key provider：`zai-api` / `bigmodel-standard-api`（重名时 `-2` 后缀）
 * - 账号托管套餐：`account:zai-individual-coding-plan`、`account:bigmodel-start-plan`
 *
 * 用**前缀**匹配而不是子串：`custom:my-zai-proxy`、`my-zai-proxy` 这类用户自建 id 必须落到
 * estimate，不能因为名字里带 zai 就被当成官方保留期。
 */
const DECLARED_RETENTION_PROVIDER_PATTERN =
  /^(?:account:|builtin:)?(?:zai|bigmodel|glm)(?:$|[-:._/])/iu;

export function resolvePromptCacheRetention(input: {
  provider?: string | null;
  model?: string | null;
}): PromptCacheRetention {
  const provider = (input.provider ?? "").trim();
  if (DECLARED_RETENTION_PROVIDER_PATTERN.test(provider)) {
    return { ttlMs: DECLARED_PROMPT_CACHE_TTL_MS, confidence: "declared" };
  }
  return { ttlMs: ESTIMATED_PROMPT_CACHE_TTL_MS, confidence: "estimate" };
}

/** 快照里参与判断的最小行形状；只认 turnHeader 的时间锚点。 */
interface PromptCacheRowLike {
  kind: string;
  state?: string;
  turnId?: string;
  endedAt?: number;
}

export interface PromptCacheColdWarningEvidence {
  /** 时间锚点身份（turnId + endedAt）；每次主轮完成都会换新值 = 一次新的缓存写入。 */
  anchorKey: string | null;
  /** 最后一次完成主轮的结束时间；null = 快照尾部窗口里没有可用锚点。 */
  lastCompletedTurnEndedAt: number | null;
  /** 缓存前缀失效时会被全价重算的 token 估算。 */
  cachedPrefixTokens: number;
}

const COMPLETED_TURN_STATES = new Set(["completedSuccess", "completedInterrupted"]);

function readCachedPrefixTokens(
  cache: { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number } | null,
): number {
  if (!cache) {
    return 0;
  }
  // AI SDK v6 的 inputTokens 已包含 cache read/write（见 docs/context-cache-hit-rate.md），
  // 所以“会被重算的前缀”取 min，避免把 output 或重复计数带进来。
  const cacheable = Math.max(0, cache.cacheReadTokens) + Math.max(0, cache.cacheWriteTokens);
  const input = Math.max(0, cache.inputTokens);
  if (cacheable <= 0) {
    return 0;
  }
  return input > 0 ? Math.min(cacheable, input) : cacheable;
}

function findLastCompletedTurn(
  rows: readonly PromptCacheRowLike[],
): { anchorKey: string; endedAt: number } | null {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (!row || row.kind !== "turnHeader" || typeof row.endedAt !== "number") {
      continue;
    }
    if (row.state !== undefined && !COMPLETED_TURN_STATES.has(row.state)) {
      continue;
    }
    const turnId = row.turnId ?? String(index);
    return { anchorKey: `${turnId}:${row.endedAt}`, endedAt: row.endedAt };
  }
  return null;
}

/**
 * 从快照读取预警证据。快照尾部窗口没有完成态 turnHeader（例如工具行占满窗口）时，
 * 宁可返回空锚点不提醒，也不用“最近一行时间”猜一个锚点出来。
 */
export function readPromptCacheColdWarningEvidence(
  snapshot: Pick<ConversationSnapshot, "rows" | "usage"> | null | undefined,
): PromptCacheColdWarningEvidence {
  const cache = snapshot?.usage?.contextWindow?.cache ?? null;
  const cachedPrefixTokens = readCachedPrefixTokens(cache);
  // 只有真看到缓存读写才算“有可失效的前缀”；没命中过缓存说明压根没有前缀可丢。
  if (!cache || cachedPrefixTokens <= 0) {
    return { anchorKey: null, lastCompletedTurnEndedAt: null, cachedPrefixTokens: 0 };
  }
  const lastTurn = findLastCompletedTurn(snapshot?.rows?.window ?? []);
  if (!lastTurn) {
    return { anchorKey: null, lastCompletedTurnEndedAt: null, cachedPrefixTokens };
  }
  return {
    anchorKey: lastTurn.anchorKey,
    lastCompletedTurnEndedAt: lastTurn.endedAt,
    cachedPrefixTokens,
  };
}

export type PromptCacheColdWarningHiddenReason =
  | "no_anchor"
  | "no_cached_prefix"
  | "estimated_retention"
  | "turn_running"
  | "within_retention";

export type PromptCacheColdWarningDecision =
  | { kind: "cold"; anchorKey: string; tokens: number; expiredForMs: number }
  | { kind: "hidden"; reason: PromptCacheColdWarningHiddenReason };

/**
 * 预警判定（纯函数）。
 *
 * 顺序即规则优先级，且每条拒绝理由都能在测试里定位：
 * 1. 没有时间锚点 / 没有可缓存前缀 → 不提醒；
 * 2. 保留期只是估算 → 不提醒（“估算 TTL 不提示”）；
 * 3. 主轮正在跑 → 不提醒（正在刷新缓存，提醒只能添乱，更不能挡住发送）；
 * 4. 未超过声明的保留期 → 不提醒；
 * 5. 其余情况才提醒，并给出会被全价重算的 token 估算。
 */
export function evaluatePromptCacheColdWarning(input: {
  evidence: PromptCacheColdWarningEvidence;
  retention: PromptCacheRetention;
  now: number;
  turnRunning: boolean;
}): PromptCacheColdWarningDecision {
  const { evidence, retention, now, turnRunning } = input;
  if (
    evidence.anchorKey === null ||
    evidence.lastCompletedTurnEndedAt === null ||
    !Number.isFinite(evidence.lastCompletedTurnEndedAt)
  ) {
    return { kind: "hidden", reason: "no_anchor" };
  }
  if (evidence.cachedPrefixTokens < MIN_CACHEABLE_PREFIX_TOKENS) {
    return { kind: "hidden", reason: "no_cached_prefix" };
  }
  if (retention.confidence !== "declared") {
    return { kind: "hidden", reason: "estimated_retention" };
  }
  if (turnRunning) {
    return { kind: "hidden", reason: "turn_running" };
  }
  const elapsedMs = now - evidence.lastCompletedTurnEndedAt;
  if (!Number.isFinite(elapsedMs) || elapsedMs < retention.ttlMs) {
    return { kind: "hidden", reason: "within_retention" };
  }
  return {
    kind: "cold",
    anchorKey: evidence.anchorKey,
    tokens: evidence.cachedPrefixTokens,
    expiredForMs: elapsedMs - retention.ttlMs,
  };
}

/**
 * “每次 cache write 只提醒一次”的账本。
 *
 * 一个会话只记住最近一次已提醒/已关闭的锚点；锚点来自完成态 turnHeader 的
 * `turnId:endedAt`，所以新的一轮完成（= 新的一次缓存写入）会自动重新武装。
 * 关闭（dismiss）与已提醒共用同一格：同一次写入丢掉后不会再弹第二次。
 */
export interface PromptCacheColdWarningLedger {
  wasHandled(sessionKey: string, anchorKey: string): boolean;
  markHandled(sessionKey: string, anchorKey: string): void;
  clearSession(sessionKey: string): void;
}

export function createPromptCacheColdWarningLedger(
  maxSessions = 32,
): PromptCacheColdWarningLedger {
  const handledBySession = new Map<string, string>();
  return {
    wasHandled(sessionKey, anchorKey) {
      return handledBySession.get(sessionKey) === anchorKey;
    },
    markHandled(sessionKey, anchorKey) {
      // 只保留最后一次，避免账本随会话生命周期无限增长。
      handledBySession.delete(sessionKey);
      handledBySession.set(sessionKey, anchorKey);
      while (handledBySession.size > maxSessions) {
        const oldest = handledBySession.keys().next();
        if (oldest.done) break;
        handledBySession.delete(oldest.value);
      }
    },
    clearSession(sessionKey) {
      handledBySession.delete(sessionKey);
    },
  };
}

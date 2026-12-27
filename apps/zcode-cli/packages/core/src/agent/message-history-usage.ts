import type { TokenUsageInfo } from "@zcode/contracts";
import { deriveModelCacheObservation, type ZCodeModelCacheObservation } from "@zcode/shared";
import type { CachePrefixFingerprint } from "../context/builder.js";

export interface PersistedTokenUsageBaseline {
  cacheReadTokens: number;
  cacheWriteTokens: number;
  contextUsageTokens?: number;
  inputTokens: number;
  outputTokens: number;
}

/** provider 上报的 cache 字段；缺省表示该 provider 没上报，而不是 0。 */
export interface ModelCacheUsageSample {
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

// 实测 token 必须是非负整数。向下取整会把异常小数变成一次「实测读零」。
export function reportedTokenCount(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * 每个 runtime 一个实例的缓存前缀比对器（Wave 1.5）。
 *
 * 只在「已完成的模型请求」上调用：用请求前算好的可缓存前缀指纹，与上次观测到的
 * 指纹比对，再结合 provider 上报的 cache_read / cache_write 产出结构化观测。
 * 无轮询、无定时器；状态只增不推导历史。
 */
export class ModelCacheObservationTracker {
  private previousFingerprint: string | undefined;
  private lastObservation: Readonly<ZCodeModelCacheObservation> | undefined;

  /**
   * 记录一次已完成请求。返回 undefined 表示 provider 完全没上报 cache 字段：
   * 此时既不能断言命中，也不能断言未命中，更不能把缺失当 0 推进比对基线。
   */
  observe(
    prefix: CachePrefixFingerprint,
    usage: ModelCacheUsageSample | undefined,
  ): Readonly<ZCodeModelCacheObservation> | undefined {
    const cacheReadTokens = reportedTokenCount(usage?.cacheReadTokens);
    const cacheWriteTokens = reportedTokenCount(usage?.cacheWriteTokens);

    const observation = deriveModelCacheObservation({
      providerId: prefix.providerId,
      modelId: prefix.modelId,
      fingerprint: prefix.fingerprint,
      ...(this.previousFingerprint !== undefined
        ? { previousFingerprint: this.previousFingerprint }
        : {}),
      expectedCacheableTokens: prefix.expectedCacheableTokens,
      // 只上报写入量时补读零会把未知误报为 cacheMiss。缺项不进入事件。
      ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
      ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
      providerReportedCache: cacheReadTokens !== undefined || cacheWriteTokens !== undefined,
      stableSystemTokens: prefix.stableSystemTokens,
      toolTokens: prefix.toolTokens,
      prefixMessageTokens: prefix.prefixMessageTokens,
      toolCount: prefix.toolCount,
      prefixMessageCount: prefix.prefixMessageCount,
    });

    if (!observation) {
      // 当前请求缺失不能沿用上一笔展示值；下一次比较仍以最近一次真实上报为准。
      this.lastObservation = undefined;
      return undefined;
    }
    this.previousFingerprint = prefix.fingerprint;
    this.lastObservation = Object.freeze(observation);
    return this.lastObservation;
  }

  /** 最近一次已完成主请求的观测；该次未上报时缺席。 */
  get last(): Readonly<ZCodeModelCacheObservation> | undefined {
    return this.lastObservation;
  }
}

export function persistedTokenUsageBaseline(
  tokens: TokenUsageInfo | undefined,
): PersistedTokenUsageBaseline | undefined {
  if (!tokens) return undefined;
  const inputTokens = persistedInputWindowTokens(tokens);
  if (inputTokens === undefined || inputTokens <= 0) return undefined;

  const outputTokens = reportedTokenCount(tokens.output) ?? 0;
  const cacheReadTokens = reportedTokenCount(tokens.cache.read) ?? 0;
  const cacheWriteTokens = reportedTokenCount(tokens.cache.write) ?? 0;
  const totalTokens = reportedTokenCount(tokens.total);
  // 修复原因（2026-12-27）：缺失 total 时只有完整 input + output 才能形成实测总量；缓存读写是
  // input 的子集，不能用来拼接窗口，也不能把历史兼容补零误当成 provider 事实。
  const contextUsageTokens =
    totalTokens !== undefined
      ? totalTokens
      : reportedTokenCount(tokens.input) !== undefined && reportedTokenCount(tokens.output) !== undefined
        ? inputTokens + outputTokens
        : undefined;

  return {
    cacheReadTokens,
    cacheWriteTokens,
    contextUsageTokens,
    inputTokens,
    outputTokens,
  };
}

function persistedInputWindowTokens(tokens: TokenUsageInfo): number | undefined {
  const inputTokens = reportedTokenCount(tokens.input);
  if (inputTokens !== undefined && inputTokens > 0) return inputTokens;

  const totalTokens = reportedTokenCount(tokens.total);
  if (totalTokens !== undefined) {
    const outputTokens = reportedTokenCount(tokens.output);
    return Math.max(0, totalTokens - (outputTokens ?? 0));
  }

  // 修复原因（2026-12-27）：cache read/write 只是 input 子集，缺少 input 或 total 时不能反推
  // 上下文窗口；否则缓存命中会伪装成可用于 compact admission 的 measured anchor。
  return undefined;
}

function positiveInteger(value: number | undefined): number | undefined {
  const integer = reportedTokenCount(value);
  return integer !== undefined && integer > 0 ? integer : undefined;
}

function nonNegativeInteger(value: number | undefined): number | undefined {
  return reportedTokenCount(value);
}

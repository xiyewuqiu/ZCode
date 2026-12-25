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
    const cacheReadTokens = nonNegativeInteger(usage?.cacheReadTokens);
    const cacheWriteTokens = nonNegativeInteger(usage?.cacheWriteTokens);
    if (cacheReadTokens === undefined && cacheWriteTokens === undefined) return undefined;

    const observation = deriveModelCacheObservation({
      providerId: prefix.providerId,
      modelId: prefix.modelId,
      fingerprint: prefix.fingerprint,
      ...(this.previousFingerprint !== undefined
        ? { previousFingerprint: this.previousFingerprint }
        : {}),
      expectedCacheableTokens: prefix.expectedCacheableTokens,
      cacheReadTokens: cacheReadTokens ?? 0,
      cacheWriteTokens: cacheWriteTokens ?? 0,
      providerReportedCache: true,
      stableSystemTokens: prefix.stableSystemTokens,
      toolTokens: prefix.toolTokens,
      prefixMessageTokens: prefix.prefixMessageTokens,
      toolCount: prefix.toolCount,
      prefixMessageCount: prefix.prefixMessageCount,
    });

    this.previousFingerprint = prefix.fingerprint;
    // 只读状态：UI/观测方以后直接读它，不能反向改比对基线。
    this.lastObservation = Object.freeze(observation);
    return this.lastObservation;
  }

  /** 最近一次观测；进程内首次或 provider 一直没上报时缺席。 */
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

  const outputTokens = positiveInteger(tokens.output) ?? 0;
  const cacheReadTokens = nonNegativeInteger(tokens.cache.read) ?? 0;
  const cacheWriteTokens = nonNegativeInteger(tokens.cache.write) ?? 0;
  const totalTokens = positiveInteger(tokens.total);
  // 历史 TokenUsageInfo 会把缺失的 provider outputTokens 归一化成 0。
  // 没有可用 total 时，0 无法证明 usage 已覆盖 assistant，必须把 assistant 留给本地估算。
  const contextUsageTokens =
    outputTokens > 0
      ? inputTokens + outputTokens
      : totalTokens !== undefined && totalTokens >= inputTokens
        ? totalTokens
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
  const inputTokens = positiveInteger(tokens.input);
  if (inputTokens !== undefined) return inputTokens;

  const totalTokens = positiveInteger(tokens.total);
  if (totalTokens !== undefined) {
    return Math.max(0, totalTokens - (nonNegativeInteger(tokens.output) ?? 0));
  }

  const cacheTokens =
    (nonNegativeInteger(tokens.cache.read) ?? 0) + (nonNegativeInteger(tokens.cache.write) ?? 0);
  return cacheTokens > 0 ? cacheTokens : undefined;
}

function positiveInteger(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  const integer = Math.floor(value);
  return integer > 0 ? integer : undefined;
}

function nonNegativeInteger(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  const integer = Math.floor(value);
  return integer >= 0 ? integer : undefined;
}

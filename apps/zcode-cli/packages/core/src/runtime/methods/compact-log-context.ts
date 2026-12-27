import type { AutoCompactDecision } from "../../compact/policy.js";

export function autoCompactDecisionLogContext(decision: AutoCompactDecision) {
  return {
    contextWindow: decision.contextWindow,
    effectiveContextWindow: decision.effectiveContextWindow,
    estimatedTokenCount: decision.estimatedTokenCount,
    inputBudgetTokens: decision.effectiveContextWindow,
    maxOutputTokens: decision.maxOutputTokens,
    modelContextBudgetStrategy: decision.modelContextBudgetStrategy,
    outputReserveTokens: decision.outputReserveTokens,
    providerBaseTokenCount: decision.providerBaseTokenCount,
    providerCacheReadTokens: decision.providerCacheReadTokens,
    providerCacheWriteTokens: decision.providerCacheWriteTokens,
    providerContextUsageTokenCount: decision.providerContextUsageTokenCount,
    // 修复原因（2026-12-27）：历史锚点之后的消息尚未送达模型，增量只能标为估算。
    estimatedIncrementalTokenCount: decision.providerIncrementalTokenCount,
    providerOutputTokens: decision.providerOutputTokens,
    threshold: decision.threshold,
    thresholdPercent: decision.thresholdPercent,
    tokenCount: decision.tokenCount,
    tokenSource: decision.tokenSource,
  };
}

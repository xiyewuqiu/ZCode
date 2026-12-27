import {
  CompactPhase,
  CompactReason,
  CompactTrigger,
  CoreErrorType,
  DEFAULT_COMPACT_CONTEXT_WINDOW,
  SessionEventType,
  createModelUsageSummaryFromEvents,
  runWithContextAsync,
  traceContextToLogContext,
  estimateMessageTokens,
  shouldAutoCompact,
} from "../deps.js";
import type { AutoCompactTokenOverride, SessionEvent, TraceContext, TurnId } from "../deps.js";
import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import {
  throwIfTurnAborted,
  createTurnFailureError,
  isTurnCancellationError,
  appendTurnOutcomeEvent,
  buildRuntimeProviderRequestMessages,
  hasEnoughRuntimeEntriesToCompact,
} from "../helpers/index.js";
import type { TurnResult, RunModelTextRequestOptions } from "../types.js";
// 修复原因（2026-12-20）：工具面 token 估算复用 UI 同一套算法，避免出现第三套口径。
import { estimateTokens } from "../../context/utils.js";
import { toolEstimationText } from "../helpers/tool-result.js";
import type { Model } from "../deps.js";
import type { ProviderContextUsageSnapshot } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { autoCompactDecisionLogContext } from "./compact-log-context.js";
import { resolveAutoCompactPolicyConfig } from "./model-token-limits.js";
import type {
  AutoCompactLoopContext,
  AutoCompactOutcome,
  CompactAttemptOutcome,
  ReactiveCompactLoopContext,
} from "./turn-loop-state.js";
import { recordTurnUsageFact } from "./usage-observability.js";
import {
  findLatestCommittedAssistantUsage,
  lastModelCacheObservation,
  latestContextTokens,
} from "./turn-model-step-usage.js";
import { isSafeRuntimeCompactHistory } from "../helpers/compact-selection.js";
import { rollOverTotalTokensBudget } from "../helpers/total-tokens-budget.js";

export async function executeManualCompact(
  this: AgentRuntimeInternal,
  input: string,
  customInstructions: string | undefined,
  turnId: TurnId,
  turnTraceContext: TraceContext,
  abortSignal?: AbortSignal,
  inputId?: string,
  model?: Model,
): Promise<TurnResult> {
  const events: SessionEvent[] = [];
  const startedAt = Date.now();
  const activeTurn = this.beginActiveTurn(turnId, turnTraceContext, "compact", false);
  return runWithContextAsync(turnTraceContext, async () => {
    this.logger?.info("Compact started", {
      ...traceContextToLogContext(turnTraceContext),
      event: "compact.started",
      inputLength: input.length,
      module: "core.runtime",
      status: "started",
    });

    await this.ensureSessionPersisted(input, turnTraceContext);

    const turnStartedEvent = this.createEvent(
      SessionEventType.TurnStarted,
      {
        turnNumber: this.turnNumber,
        input,
        inputId,
        // 手动 /compact 是维护命令，不是用户真实 query。
        // 事件仍保留 raw input 便于恢复/排查，但 v4 投影不能把它渲染成 user bubble。
        inputVisibility: "model-only",
      },
      turnTraceContext,
    );
    await this.appendEvent(turnStartedEvent, turnTraceContext);
    events.push(turnStartedEvent);

    try {
      throwIfTurnAborted(abortSignal);
      const compactResult = await this.compactActiveConversation(
        customInstructions,
        turnTraceContext,
        events,
        {
          abortSignal,
          compactReason: CompactReason.UserRequested,
          phase: CompactPhase.StandaloneTurn,
          ...(inputId ? { sourceCommandId: inputId } : {}),
          ...(model ? { model } : {}),
        },
      );
      throwIfTurnAborted(abortSignal);

      const turnUsage = createModelUsageSummaryFromEvents(events);
      const completeEvent = this.createEvent(
        SessionEventType.TurnComplete,
        {
          response: compactResult.displayText,
          tokenCount: compactResult.tokenCount,
          usage: turnUsage,
          toolCallCount: 0,
          historyRoundCount: 1,
          duration: Date.now() - startedAt,
          resultType: "success",
          cacheStats: this.messageHistory.getCacheStats(),
          inputId,
        },
        turnTraceContext,
      );
      await this.appendEvent(completeEvent, turnTraceContext);
      events.push(completeEvent);
      await recordTurnUsageFact(this, {
        completedAt: Date.now(),
        events,
        startedAt,
        status: "completed",
        traceContext: turnTraceContext,
        turnId,
      });

      this.turnNumber++;
      const projection = await this.rebuildProjection();
      this.logger?.info("Compact completed", {
        ...traceContextToLogContext(turnTraceContext),
        durationMs: Date.now() - startedAt,
        event: "compact.completed",
        module: "core.runtime",
        status: "completed",
      });

      return {
        response: compactResult.displayText,
        turnId,
        traceId: turnTraceContext.traceId,
        usage: turnUsage,
        events,
        projection,
      };
    } catch (error) {
      const coreError = createTurnFailureError(error, abortSignal, "Compact failed");
      const preserveQueueAutoDrainOnCancel =
        coreError.type === CoreErrorType.TurnCancelled &&
        this.activeForegroundExecution?.preserveQueueAutoDrainOnCancel === true;
      if (coreError.type === CoreErrorType.TurnCancelled && !preserveQueueAutoDrainOnCancel) {
        // Stop compact 与普通 Stop 语义一致：队列重新暂停，外层 FIFO 恢复窗口同时关闭。
        this.queueAutoDrain = false;
        this.queueExternalDrainActive = false;
      }
      await appendTurnOutcomeEvent(this, {
        coreError,
        events,
        durationMs: Date.now() - startedAt,
        turnPhase: "compact",
        inputId,
        traceContext: turnTraceContext,
        fallbackMessage: "Compact failed",
        logEvent: "compact.failed",
        logLabel: "Compact",
        preserveQueueAutoDrainOnCancel,
      });
      await recordTurnUsageFact(this, {
        completedAt: Date.now(),
        error: coreError,
        events,
        startedAt,
        status: coreError.type === CoreErrorType.TurnCancelled ? "cancelled" : "error",
        traceContext: turnTraceContext,
        turnId,
      });

      throw coreError;
    }
  }).finally(() => {
    this.finishActiveTurn(activeTurn);
  });
}

export async function autoCompactIfNeeded(
  this: AgentRuntimeInternal,
  turnTraceContext: TraceContext,
  events: SessionEvent[],
  abortSignal: AbortSignal | undefined,
  context: AutoCompactLoopContext,
): Promise<AutoCompactOutcome> {
  throwIfTurnAborted(abortSignal);

  const config = resolveAutoCompactPolicyConfig(this, context.model);
  const activeEntries = context.turnRequestState.entries;
  // 修复原因（2026-12-27）：决策投影早于选组，会先解引用损坏的声明；在原始条目上
  // 共用切点校验，仍允许合法在途调用整组留在尾部。
  if (!isSafeRuntimeCompactHistory(activeEntries, false)) return "skipped";
  const activeProjection = buildRuntimeProviderRequestMessages(this, {
    entries: activeEntries,
    applyCacheControl: false,
    model: context.model,
  });
  const { messages: activeMessages, sourceEntries } = activeProjection;
  const tokenOverride = buildProviderUsageTokenOverride(activeMessages, sourceEntries);
  // 修复原因（2026-12-20）：压缩判据此前只算 messages，忽略 tools（内置 + MCP 可达数万
  // token）。provider usage 是权威值（已含 tools），此时不再叠加；只有回落到本地估算时，
  // 才把工具面 token 补进来，让阈值与 provider 看到的请求体量对齐。
  // 工具来源与本次请求一致（getContinuationTools 就是 turn-loop 递给模型的那份）。
  const toolsTokenCount = tokenOverride
    ? 0
    : estimateRequestToolsTokens(context.getContinuationTools?.());
  const decision = shouldAutoCompact({
    messages: activeMessages,
    config,
    consecutiveFailures: this.autoCompactConsecutiveFailures,
    tokenOverride,
    toolsTokenCount,
    // 修复原因同 reactive compact：按投影后的消息判断时，被删的回复不算历史，可总结的部分没有 assistant 就不压缩。
    hasEnoughHistory: hasEnoughRuntimeEntriesToCompact(activeEntries),
  });

  if (!decision.shouldCompact) {
    this.logger?.debug("Auto compact skipped", {
      ...traceContextToLogContext(turnTraceContext),
      event: "compact.auto.skipped",
      module: "core.runtime",
      compactReason: context.compactReason,
      modelStepIndex: context.modelStepIndex,
      phase: context.phase,
      reason: decision.reason,
      ...autoCompactDecisionLogContext(decision),
    });
    return "skipped";
  }

  if (context.rapidRefill.shouldBlock) {
    this.logger?.warn("Autocompact rapid-refill breaker tripped", {
      ...traceContextToLogContext(turnTraceContext),
      event: "compact.rapid_refill_breaker",
      compactReason: context.compactReason,
      consecutiveRapidRefills: context.rapidRefill.consecutiveRapidRefills,
      modelStepIndex: context.modelStepIndex,
      module: "core.runtime",
      phase: context.phase,
      status: "failed",
      toolTurnsSinceCompact: context.rapidRefill.toolTurnsSinceCompact,
      trigger: CompactTrigger.Auto,
      ...autoCompactDecisionLogContext(decision),
    });
    return "rapid_refill_blocked";
  }

  // 跳过压缩时无需构建 listing 工具合同；读取失败仍向上抛出，不计入压缩失败。
  const agentListingTools = context.getAgentListingTools?.();
  this.logger?.info("Auto compact started", {
    ...traceContextToLogContext(turnTraceContext),
    event: "compact.auto.started",
    // 修复原因（2026-12-27）：最近主请求与窗口锚点未必同一条，仅用指纹关联诊断，不挪用读写数。
    lastMainCacheFingerprint: lastModelCacheObservation(this)?.fingerprint,
    compactReason: context.compactReason,
    modelStepIndex: context.modelStepIndex,
    module: "core.runtime",
    phase: context.phase,
    ...autoCompactDecisionLogContext(decision),
  });

  try {
    const compactResult = await this.compactActiveConversation(
      undefined,
      turnTraceContext,
      events,
      {
        abortSignal,
        compactContextTelemetry: {
          inputTokens: decision.tokenCount,
          policyContextWindowTokens: decision.contextWindow,
          thresholdTokens: decision.threshold,
          tokenSource: decision.tokenSource,
        },
        autoCompactThreshold: decision.threshold,
        compactReason: context.compactReason,
        phase: context.phase,
        trigger: CompactTrigger.Auto,
        agentListingTools,
        activeEntries,
        getContinuationTools: context.getContinuationTools,
        ...(context.model ? { model: context.model } : {}),
      },
    );
    if (compactResult.outcome === "skipped") {
      return "skipped";
    }
    context.turnRequestState.entries = compactResult.entries;
    rollOverTotalTokensBudgetAfterCompact(this, activeEntries);
    this.autoCompactConsecutiveFailures = 0;
    this.logger?.info("Auto compact completed", {
      ...traceContextToLogContext(turnTraceContext),
      event: "compact.auto.completed",
      compactReason: context.compactReason,
      modelStepIndex: context.modelStepIndex,
      module: "core.runtime",
      phase: context.phase,
      ...autoCompactDecisionLogContext(decision),
    });
    return "compacted";
  } catch (error) {
    if (isTurnCancellationError(error, abortSignal)) {
      throw error;
    }
    this.autoCompactConsecutiveFailures++;
    this.logger?.warn("Auto compact failed", {
      ...traceContextToLogContext(turnTraceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "compact.auto.failed",
      failureCount: this.autoCompactConsecutiveFailures,
      compactReason: context.compactReason,
      modelStepIndex: context.modelStepIndex,
      module: "core.runtime",
      phase: context.phase,
      ...autoCompactDecisionLogContext(decision),
    });
    return "failed";
  }
}

/**
 * 主循环里的 auto / reactive compaction 提交后，把 compact 前的上下文加进预算计数，数值不会跳回；
 * 手动 compact 不调用，下一条真实用户消息会重新起算。
 */
function rollOverTotalTokensBudgetAfterCompact(
  runtime: AgentRuntimeInternal,
  compactedEntries: readonly RuntimeMessageEntry[],
): void {
  runtime.totalTokensBudget = rollOverTotalTokensBudget(
    runtime.totalTokensBudget,
    latestContextTokens(compactedEntries),
  );
}

function buildProviderUsageTokenOverride(
  messages: RunModelTextRequestOptions["messages"],
  sourceEntries: readonly (RuntimeMessageEntry | undefined)[],
): AutoCompactTokenOverride | undefined {
  const latestUsage = findLatestCommittedAssistantUsage(sourceEntries);
  if (!latestUsage || latestUsage.messageIndex >= messages.length) {
    return undefined;
  }

  const { baseline, messageIndex } = latestUsage;
  const incrementalStartIndex =
    baseline.contextUsageTokens === undefined ? messageIndex : messageIndex + 1;
  const incrementalTokenCount = estimateMessageTokens(messages.slice(incrementalStartIndex));
  // usage 归属于已提交 assistant，反向扫描可随 history replacement 自然移动，
  // 不再依赖可能失效的绝对 message cursor。若 output 是否存在已被历史归一化抹平，
  // 则 provider input 只覆盖 assistant 之前的请求，assistant 本身仍进入本地增量。
  const providerBaseTokenCount = baseline.contextUsageTokens ?? baseline.inputTokens;
  return {
    baseTokenCount: providerBaseTokenCount,
    cacheReadTokens: baseline.cacheReadTokens,
    cacheWriteTokens: baseline.cacheWriteTokens,
    contextUsageTokenCount: baseline.contextUsageTokens,
    incrementalTokenCount,
    outputTokens: baseline.outputTokens,
    source: "provider_usage",
    tokenCount: providerBaseTokenCount + incrementalTokenCount,
  };
}

export function estimateCurrentModelInputTokens(
  messages: RunModelTextRequestOptions["messages"],
  sourceEntries: readonly (RuntimeMessageEntry | undefined)[] = [],
  /**
   * 工具定义占用的 token。
   *
   * 修复原因（2026-12-20）：此前估算只看 messages，而真实请求还带 tools
   *（turn/loop.ts 调用 prepareRuntimeProviderRequest，随消息一起发送 exposure.tools）。
   * 内置工具 + MCP 工具的定义可达数万 token，压缩阈值却对此完全失明：
   * 本地以为「还有余量」→ provider 侧 400/413 → 才走昂贵的 reactive compact。
   *
   * 口径是**保守上界**：toolEstimationText 比 wire 实际载荷多序列化 capability /
   * outputSchema / permission / resultBudget 等字段（adapters/src/model/tool-transform.ts:36-47
   * 只发 description + inputSchema + strict 等），所以多算的代价只是「更早压缩」，
   * 不会漏算到撞窗。不要把它当成与请求体量精确对齐。
   *
   * provider usage 路径**不叠加**：buildProviderUsageTokenOverride 返回的
   * contextUsageTokens/inputTokens 已包含上一次请求的 tools，再叠加就是重复计数
   *（那会把 estimatedCurrentUsage 虚高整个工具面，进而压小 output cap、截断回复）。
   * 与 autoCompactIfNeeded 的处理保持一致。
   */
  toolsTokenCount = 0,
): number {
  const override = buildProviderUsageTokenOverride(messages, sourceEntries);
  // 有 provider 权威用量时原样返回（其中已含工具面），只在本地估算路径上补 tools。
  if (override) return override.tokenCount;
  return estimateMessageTokens(messages) + Math.max(0, toolsTokenCount);
}

/**
 * 估算一次请求里工具定义占用的 token。
 *
 * 修复原因（2026-12-20）：请求预算是全仓最容易失准的一处——messages 有估算，
 * tools 没有。工具定义（name + description + inputSchema 序列化）在 mode=off 时
 * 55 个内置全量下发，加上 MCP 工具可轻松上万 token，而压缩阈值对此完全失明。
 *
 * 口径与 UI（context-usage.ts:175-177）完全一致：复用 toolEstimationText +
 * estimateTokens，不引入第三套算法。
 */
export function estimateRequestToolsTokens(
  tools: readonly RunModelTextRequestOptions["tools"][number][] | undefined,
): number {
  if (!tools || tools.length === 0) return 0;
  let total = 0;
  for (const tool of tools) total += estimateTokens(toolEstimationText(tool));
  return total;
}

export async function reactiveCompactAfterContextExceeded(
  this: AgentRuntimeInternal,
  originalError: unknown,
  turnTraceContext: TraceContext,
  events: SessionEvent[],
  abortSignal: AbortSignal | undefined,
  context: ReactiveCompactLoopContext,
): Promise<CompactAttemptOutcome> {
  throwIfTurnAborted(abortSignal);

  if (this.config.compact?.enabled === false) {
    this.logger?.warn("Reactive compact skipped because compact is disabled", {
      ...traceContextToLogContext(turnTraceContext),
      errorMessage: originalError instanceof Error ? originalError.message : String(originalError),
      event: "compact.reactive.skipped",
      modelStepIndex: context.modelStepIndex,
      module: "core.runtime",
      rapidRefillCount: context.rapidRefillCount,
      reason: "disabled",
    });
    return "skipped";
  }

  const activeEntries = context.activeEntries ?? context.turnRequestState.entries;
  // 修复原因（2026-12-27）：超窗恢复也不能先渲染坏历史，再等摘要选组拒绝它。
  if (!isSafeRuntimeCompactHistory(activeEntries, false)) return "skipped";
  const activeProjection = buildRuntimeProviderRequestMessages(this, {
    entries: activeEntries,
    applyCacheControl: false,
    model: context.model,
  });
  const { messages: activeMessages, sourceEntries } = activeProjection;
  // 入口按全部存储条目判断；compactActiveConversation 保留最后一轮后对其余部分再判断一次。
  // 修复原因：原来按投影后的消息判断；只有思考或空白的回复在投影第一步被删，可总结的部分没有 assistant
  // 时这里先跳过，用户直接看到超窗错误，而这些用户消息其实可以压缩。
  if (!hasEnoughRuntimeEntriesToCompact(activeEntries)) {
    this.logger?.warn("Reactive compact skipped because there is not enough history", {
      ...traceContextToLogContext(turnTraceContext),
      errorMessage: originalError instanceof Error ? originalError.message : String(originalError),
      event: "compact.reactive.skipped",
      messageCount: activeMessages.length,
      modelStepIndex: context?.modelStepIndex,
      module: "core.runtime",
      rapidRefillCount: context?.rapidRefillCount,
      reason: "not_enough_messages",
    });
    return "skipped";
  }

  const tokenOverride = buildProviderUsageTokenOverride(activeMessages, sourceEntries);
  const contextWindow = context.model.properties.contextWindow;
  // 修复原因（2026-12-27）：超窗日志原本只估算消息，和 span 不同源且漏掉工具面。
  // 只有无有效锚点时才取工具，摘要复用本次目录，避免第二次取值与估算漂移。
  const tools = tokenOverride ? undefined : (context.getContinuationTools?.() ?? this.getTools(context.model));
  const tokenCount = tokenOverride?.tokenCount ?? (estimateMessageTokens(activeMessages) + estimateRequestToolsTokens(tools));
  const tokenSource = tokenOverride?.source ?? "estimate";

  this.logger?.warn("Reactive compact started after model context overflow", {
    ...traceContextToLogContext(turnTraceContext),
    errorMessage: originalError instanceof Error ? originalError.message : String(originalError),
    event: "compact.reactive.started",
    messageCount: activeMessages.length,
    modelStepIndex: context?.modelStepIndex,
    module: "core.runtime",
    rapidRefillCount: context?.rapidRefillCount,
    tokenCount,
    tokenSource,
    estimatedIncrementalTokenCount: tokenOverride?.incrementalTokenCount,
    lastMainCacheFingerprint: lastModelCacheObservation(this)?.fingerprint,
  });

  try {
    const compactResult = await this.compactActiveConversation(
      undefined,
      turnTraceContext,
      events,
      {
        abortSignal,
        compactContextTelemetry: {
          inputTokens: tokenCount,
          policyContextWindowTokens:
            contextWindow !== undefined && Number.isFinite(contextWindow) && contextWindow > 0
              ? Math.floor(contextWindow)
              : DEFAULT_COMPACT_CONTEXT_WINDOW,
          tokenSource,
        },
        compactReason: CompactReason.ProviderOverflow,
        initialPromptTooLongCause: originalError,
        phase: CompactPhase.Reactive,
        trigger: CompactTrigger.Reactive,
        agentListingTools: context.agentListingTools,
        activeEntries,
        getContinuationTools: tools ? () => tools : context.getContinuationTools,
        model: context.model,
      },
    );
    if (compactResult.outcome === "skipped") {
      return "skipped";
    }
    context.turnRequestState.entries = compactResult.entries;
    rollOverTotalTokensBudgetAfterCompact(this, activeEntries);
    this.autoCompactConsecutiveFailures = 0;
    this.logger?.info("Reactive compact completed; retrying model request", {
      ...traceContextToLogContext(turnTraceContext),
      event: "compact.reactive.completed",
      modelStepIndex: context?.modelStepIndex,
      module: "core.runtime",
      rapidRefillCount: context?.rapidRefillCount,
    });
    return "compacted";
  } catch (error) {
    if (isTurnCancellationError(error, abortSignal)) {
      throw error;
    }
    this.autoCompactConsecutiveFailures++;
    this.logger?.warn("Reactive compact failed after model context overflow", {
      ...traceContextToLogContext(turnTraceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "compact.reactive.failed",
      failureCount: this.autoCompactConsecutiveFailures,
      modelStepIndex: context?.modelStepIndex,
      module: "core.runtime",
      rapidRefillCount: context?.rapidRefillCount,
    });
    return "failed";
  }
}

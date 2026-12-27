import {
  CoreErrorType,
  SessionEventType,
  createCoreError,
  createPartId,
  traceContextToLogContext,
  TurnMachineImpl,
} from "../../deps.js";
import {
  createContentFilteredModelResultError,
  createModelContextExceededFinishError,
  finalizeSuspiciousEmptyModelResult,
  isContentFilteredEmptyModelResult,
  isContextExceededFinishReason,
  isSuspiciousEmptyModelResult,
} from "../../helpers/model-errors.js";
import { projectExecutionErrorPayload, throwIfTurnAborted } from "../../helpers/turn-errors.js";
import { buildTurnFileChangeSummary } from "../../helpers/turn-file-changes.js";
import type { AgentRuntimeInternal } from "../../internal.js";
import { persistTextBlockParts } from "../message-persistence.js";
import type { ModelStepTextResult } from "../model.js";
import { recoverModelStepAfterContextExceeded } from "../recovery/context-exceeded.js";
import { recordModelHistoryRound, type RegularTurnLoopState } from "../turn-loop-state.js";
import {
  recordMainTurnCacheHitUsage,
  recordMainTurnModelUsage,
  recordModelCacheObservation,
} from "../turn-model-step-usage.js";
import {
  appendOutputTokenContinuation,
  commitAssistantToTurnRequest,
  completeOutputTokenRecovery,
  hasAssistantReasoningContent,
  OUTPUT_TOKEN_LIMIT_ERROR_MESSAGE,
} from "../turn-output-token-continuation.js";
import { executeToolCallsForModelStep } from "../turn-tools.js";
import type { ModelStepExecution, ModelStepResult } from "./step-context.js";
import { prepareStepResponse } from "./step-response.js";
import {
  finishModelStepWithoutToolCalls,
  persistCompletedAssistantStep,
  persistOutputTokenLimitErrorCarrier,
} from "./stop.js";

export async function settleModelStepResult(
  this: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  execution: ModelStepExecution,
  result: ModelStepTextResult,
): Promise<ModelStepResult> {
  const {
    assistantCreatedAt,
    assistantMessageId,
    assistantPersistenceAnchor,
    executionContextWindow,
    executionModelSelection,
    model,
    modelStartedAt,
    modelStepIndex,
    modelTraceContext,
    networkEventStartIndex,
    options,
    querySource,
    streamingToolCoordinator,
  } = execution;
  const {
    localTerminalResponse,
    outputTokenContinuation,
    providerExecutedToolCallCount,
    rawFinishReason,
    responseLength,
    toolCalls,
    usage,
  } = prepareStepResponse.call(this, state, result, modelTraceContext);
  if (
    !localTerminalResponse &&
    outputTokenContinuation === "none" &&
    toolCalls.length === 0 &&
    isContextExceededFinishReason(result.finishReason, rawFinishReason)
  ) {
    // 超窗 provider 可能返回空内容和 zero usage；必须先识别 overflow，
    // 否则会被 suspicious empty 包成普通 ModelError，后续 reactive compact 无法触发。
    const contextError = createModelContextExceededFinishError({
      finishReason: result.finishReason,
      rawFinishReason,
    });
    if (
      await recoverModelStepAfterContextExceeded.call(
        this,
        state,
        contextError,
        modelStepIndex,
        options.requestEntries,
      )
    ) {
      return "continue";
    }
    throw contextError;
  }
  if (
    !localTerminalResponse &&
    isContentFilteredEmptyModelResult(
      result.finishReason,
      rawFinishReason,
      responseLength,
      toolCalls.length + providerExecutedToolCallCount,
    )
  ) {
    this.logger?.warn("Model output was blocked by provider content filter", {
      ...traceContextToLogContext(modelTraceContext),
      event: "model.response.content_filtered",
      finishReason: result.finishReason,
      module: "core.runtime",
      rawFinishReason,
      status: "completed",
    });
    throw createContentFilteredModelResultError({
      finishReason: result.finishReason,
      model: executionModelSelection,
      rawFinishReason,
    });
  }
  if (
    !localTerminalResponse &&
    outputTokenContinuation === "none" &&
    isSuspiciousEmptyModelResult(
      result.finishReason,
      responseLength,
      toolCalls.length + providerExecutedToolCallCount,
      usage,
    )
  ) {
    this.logger?.warn("Model returned an empty non-stop result", {
      ...traceContextToLogContext(modelTraceContext),
      event: "model.response.suspicious_empty",
      finishReason: result.finishReason,
      module: "core.runtime",
      rawFinishReason,
      responseLength,
      status: "completed",
      toolCallCount: toolCalls.length,
      usageTotalTokens: usage.totalTokens,
    });
    finalizeSuspiciousEmptyModelResult({
      finishReason: result.finishReason,
      model: executionModelSelection,
      providerMetadata: result.providerMetadata,
      rawFinishReason,
    });
  }
  // AI SDK 可能把非标准 output-limit 归一化为 other；Runtime 已确认恢复语义后，
  // live 事件与持久化必须统一使用 length，同时由上方 diagnostics 保留 provider 原始事实。
  if (outputTokenContinuation !== "none") result.finishReason = "length";
  for (const reasoning of result.reasoning ?? []) {
    if (!hasAssistantReasoningContent(reasoning)) continue;
    await this.persistPart(
      {
        id: createPartId(),
        sessionID: this.sessionId,
        messageID: assistantMessageId,
        type: "reasoning",
        text: reasoning.text,
        ...(reasoning.blockIndex !== undefined ? { blockIndex: reasoning.blockIndex } : {}),
        metadata: reasoning.providerOptions,
        time: {
          start: modelStartedAt,
          end: Date.now(),
        },
      },
      modelTraceContext,
    );
  }
  await persistTextBlockParts(
    this,
    {
      messageId: assistantMessageId,
      textBlocks: result.textBlocks,
      text: state.modelResponse,
      time: { start: modelStartedAt, end: Date.now() },
    },
    modelTraceContext,
  );

  // 修复原因（2026-12-27）：单次观测和旧摘要必须消费同一份请求证据。没有实测读数时
  // 清除上一步命中，不代表实测 miss；旁路请求继续只更新其所属 Runtime 的旧摘要。
  const cachePrefix = querySource === "main_turn" ? result.cachePrefix : undefined;
  const cacheObservation = cachePrefix
    ? recordModelCacheObservation(this, { cachePrefix, traceContext: modelTraceContext, usage })
    : undefined;
  const readTokens = querySource === "main_turn" ? cacheObservation?.cacheReadTokens : usage.cacheReadTokens;
  if (readTokens !== undefined && readTokens > 0) {
    this.messageHistory.setCacheHit(readTokens);
  } else {
    this.messageHistory.setCacheMiss();
  }
  const cacheHit = cacheObservation
    ? recordMainTurnCacheHitUsage(this, {
        inputTokens: usage.inputTokens,
        cacheReadTokens: cacheObservation.cacheReadTokens,
        cacheWriteTokens: cacheObservation.cacheWriteTokens,
      })
    : undefined;
  // subagent 的文件 checkpoint 已经持久化，但旧 gate 只允许 main_turn 把
  // 汇总写入 ModelComplete，导致 child 详情无法从权威事件恢复摘要和撤销入口。
  const supportsTurnFileChanges = querySource === "main_turn" || querySource === "subagent";
  const fileChanges =
    supportsTurnFileChanges && toolCalls.length === 0
      ? buildTurnFileChangeSummary(this.currentTurnFileChanges, String(state.userMessageId))
      : undefined;
  const modelCompleteEvent = this.createEvent(
    SessionEventType.ModelComplete,
    {
      content: state.modelResponse,
      // 桌面 continuous 实时事件只携带当前 model_complete payload。
      // 如果主轮次只发 usage 不发 contextWindow，旧 task stream 无法生成 usage_update，
      // 长程任务中输入栏会拿不到 context meter 的 size 而隐藏。
      ...(querySource === "main_turn" && executionContextWindow !== undefined
        ? { contextWindow: executionContextWindow }
        : {}),
      querySource,
      stopReason: result.finishReason,
      usage,
      ...(cacheHit ? { cacheHit } : {}),
      ...(cacheObservation ? { cacheObservation } : {}),
      ...(fileChanges ? { fileChanges } : {}),
      ...(querySource === "main_turn" && result.contextUsageBreakdown
        ? { contextUsageBreakdown: result.contextUsageBreakdown }
        : {}),
      toolCallCount: toolCalls.length,
    },
    modelTraceContext,
  );
  await this.appendEvent(modelCompleteEvent, modelTraceContext);
  state.events.push(modelCompleteEvent);
  this.lastAssistantCompletedAtMs = Date.now();
  await recordMainTurnModelUsage(this, state, {
    assistantMessageId,
    model,
    modelTraceContext,
    networkEventStartIndex,
    result,
    startedAt: modelStartedAt,
    status: "completed",
    toolCallCount: toolCalls.length,
  });
  state.turnMachine = new TurnMachineImpl(
    state.turnMachine.receiveModelResponse(state.modelResponse),
  );
  throwIfTurnAborted(state.turnAbortSignal);

  this.logger?.info("Model request completed", {
    ...traceContextToLogContext(modelTraceContext),
    durationMs: Date.now() - modelStartedAt,
    event: "model.request.completed",
    module: "core.runtime",
    status: "completed",
    totalTokens: state.tokenCount,
    toolCallCount: toolCalls.length,
  });

  const executableToolCalls = toolCalls
    .filter((toolCall) => !toolCall.providerExecuted)
    .map((toolCall) => streamingToolCoordinator.admit(toolCall));
  const streamedToolResults = await streamingToolCoordinator.drain(executableToolCalls);
  if (outputTokenContinuation !== "none") {
    const assistantCommitted = await persistCompletedAssistantStep(this, state, {
      assistantPersistenceAnchor,
      assistantCreatedAt,
      assistantMessageId,
      includeEmptyAssistant: false,
      modelTraceContext,
      result,
    });
    if (assistantCommitted) recordModelHistoryRound(state);
    if (outputTokenContinuation === "continue") {
      await appendOutputTokenContinuation(this, state);
      state.reactiveCompactAttemptedInCurrentModelStep = false;
      state.turnMachine = new TurnMachineImpl(state.turnMachine.aggregateResults());
      return "output_continuation";
    }

    const exhaustedError = createCoreError(
      CoreErrorType.ModelError,
      OUTPUT_TOKEN_LIMIT_ERROR_MESSAGE,
      {
        context: {
          providerCode: "model_output_limit_exceeded",
          reason: "model_output_limit_exceeded",
          source: "provider",
        },
        recoverable: true,
      },
    );
    const exhaustedErrorProjection = projectExecutionErrorPayload(
      exhaustedError,
      OUTPUT_TOKEN_LIMIT_ERROR_MESSAGE,
    );
    completeOutputTokenRecovery(state.turnRequestState);
    await persistOutputTokenLimitErrorCarrier(this, state, {
      error: {
        name: exhaustedErrorProjection.code ?? exhaustedError.type,
        data: {
          ...(exhaustedErrorProjection.code ? { code: exhaustedErrorProjection.code } : {}),
          message: exhaustedErrorProjection.message,
          // 既有 cold hydration 用 retryable 恢复 UI recoverable；这里复用该字段，
          // 不为单一错误扩展 transcript/hydration schema。
          retryable: exhaustedError.recoverable,
          ...(exhaustedErrorProjection.attribution
            ? { attribution: exhaustedErrorProjection.attribution }
            : {}),
        },
      },
      finishReason: result.finishReason,
      model,
      modelTraceContext,
    });
    if (state.activeTurn) state.activeTurn.steerable = false;
    // 上游 query loop 会把 max_output_tokens API-error assistant 交给外层；这里复用
    // 既有 ModelError -> TurnError 收口表达同一实时错误，同时只结束当前 Turn command。
    throw exhaustedError;
  }
  completeOutputTokenRecovery(state.turnRequestState);
  if (executableToolCalls.length === 0) {
    return await finishModelStepWithoutToolCalls.call(this, state, {
      assistantPersistenceAnchor,
      assistantCreatedAt,
      assistantMessageId,
      modelTraceContext,
      result,
    });
  }

  state.toolCallCount += executableToolCalls.length;
  // 合并修复：工具调用 assistant 必须同时进入 canonical history 与本轮 request history。
  // 只写 canonical history 会让紧随其后的工具结果失去对应 assistant tool-call。
  if (commitAssistantToTurnRequest(this, state, result, executableToolCalls)) {
    recordModelHistoryRound(state);
  }
  const toolStepResult = await executeToolCallsForModelStep.call(this, state, {
    toolSearch: options.toolSearch,
    assistantCreatedAt,
    assistantMessageId,
    modelTraceContext,
    result,
    toolCalls: executableToolCalls,
    streamedToolResults,
  });
  return toolStepResult;
}

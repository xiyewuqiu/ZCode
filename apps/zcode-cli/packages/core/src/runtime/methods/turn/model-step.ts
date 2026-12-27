import { beginLocalTurnPreparation } from "@zcode/contracts";
import { SessionEventType, createChildTraceContext, createMessageId, createPartId } from "../../deps.js";
import type { MessageId, ModelNetworkStatusEvent } from "../../deps.js";
import { isTurnCancellationError, throwIfTurnAborted } from "../../helpers/turn-errors.js";
import type { AgentRuntimeInternal } from "../../internal.js";
import { estimateCurrentModelInputTokens } from "../compact.js";
import type { ModelStepTextResult } from "../model.js";
import {
  resolveModelStepMaxOutputTokens,
  resolveNormalRequestMaxOutputTokens,
} from "../model-token-limits.js";
import { recoverModelStep } from "../recovery/model-step.js";
import { createStreamingToolCoordinator } from "../streaming-tool-coordinator.js";
import type { RegularTurnLoopState } from "../turn-loop-state.js";
import { querySourceForTask } from "../turn-model-step-usage.js";
import {
  completeRepetitionGuardStep,
  createModelStepRepetitionGuard,
  takePendingAnomalyGuardMarkers,
} from "../turn-repetition-guard.js";
import type {
  ModelStepExecution,
  ModelStepOptions,
  ModelStepResult,
  ModelStepStream,
} from "./step-context.js";
import { settleModelStepResult } from "./step-result.js";
import { captureAssistantPersistenceAnchor } from "./stop.js";

export async function runModelBackedTurnStep(
  this: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  options: ModelStepOptions,
): Promise<ModelStepResult> {
  const assistantMessageId = createMessageId();
  const stepTelemetry = this.agentTelemetry.step({
    stepId: assistantMessageId,
    stepIndex: state.modelStepCount,
  });
  return stepTelemetry.run(async () => {
    try {
      const result = await runModelBackedTurnStepImpl.call(
        this,
        state,
        options,
        assistantMessageId,
      );
      stepTelemetry.finishCompleted(
        result === "output_continuation"
          ? "model_completed"
          : result === "continue"
            ? "tool_requested"
            : "turn_completed",
      );
      return result;
    } catch (error) {
      if (isTurnCancellationError(error, state.turnAbortSignal)) {
        stepTelemetry.finishCancelled("abort_signal");
      } else {
        stepTelemetry.finishFailed("unhandled", "unknown", error);
      }
      throw error;
    }
  });
}

async function runModelBackedTurnStepImpl(
  this: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  options: ModelStepOptions,
  assistantMessageId: MessageId,
): Promise<ModelStepResult> {
  const model = state.model;
  const modelStepIndex = state.modelStepCount;
  const modelStartedAt = Date.now();
  const assistantCreatedAt = modelStartedAt;
  const assistantPersistenceAnchor = captureAssistantPersistenceAnchor(this);
  const querySource = querySourceForTask(this.config.taskType);
  const executionModelSelection = { providerId: model.providerId, modelId: model.modelId };
  // 请求预算由 Agent 执行链显式决定。普通 Turn 选择打满模型声明的上限，
  // ModelFactory 不再把该请求参数伪装成长期 ModelSelection/Active Model 状态。
  const executionMaxOutputTokens = model.optionSpecs.maxOutputTokens.max;
  const executionContextWindow = model.properties.contextWindow;
  const modelTraceContext = createChildTraceContext(state.turnTraceContext, {
    attributes: {
      providerId: String(model.providerId),
      modelId: String(model.modelId),
      iteration: state.toolCallCount === 0 ? 0 : Math.ceil(state.toolCallCount / 10),
      querySource,
    },
  });

  this.logModelRequestSteeringContext({
    activeTurn: state.activeTurn,
    drained: options.drainedSteerForNextRequest,
    messages: options.messages,
    modelStepCount: state.modelStepCount,
    traceContext: modelTraceContext,
  });
  const finishPersistence = beginLocalTurnPreparation(modelTraceContext, "persistence");
  await this.persistAssistantMessage(
    assistantMessageId,
    state.currentUserMessageId,
    assistantCreatedAt,
    undefined,
    modelTraceContext,
    model,
  );
  await this.persistPart(
    {
      id: createPartId(),
      sessionID: this.sessionId,
      messageID: assistantMessageId,
      type: "step-start",
    },
    modelTraceContext,
  );

  const modelRequestEvent = this.createEvent(
    SessionEventType.ModelRequest,
    {
      messages: options.messages,
      // V4 用请求身份核对本次观测；与前缀共用持久化前截取的执行快照。
      ...executionModelSelection,
      querySource,
      toolCount: options.tools.length,
      iteration: state.toolCallCount === 0 ? 0 : Math.ceil(state.toolCallCount / 10),
    },
    modelTraceContext,
  );
  await this.appendEvent(modelRequestEvent, modelTraceContext);
  state.events.push(modelRequestEvent);
  finishPersistence();
  const streamingToolCoordinator = createStreamingToolCoordinator(this, state, {
    assistantMessageId,
    model,
    toolSearch: options.toolSearch,
    traceContext: modelTraceContext,
  });
  const networkEventStartIndex = state.events.length;
  const execution: ModelStepExecution = {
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
  };
  const stream: ModelStepStream = { latestStreamSnapshot: { reasoning: [], text: "" } };
  const streamRecoveryRequest = state.pendingStreamRecoveryRequest;
  state.pendingStreamRecoveryRequest = undefined;
  const recordModelNetworkStatus = (event: ModelNetworkStatusEvent): void => {
    if (event.type === "model_request_started") {
      stream.latestModelRequestId = event.requestId;
      return;
    }
    if (event.type === "model_stream_stalled" || event.type === "model_request_failed") {
      stream.latestFailedModelRequestId = event.requestId;
    }
  };

  // model-anomaly-fallbacks.md §5：按请求创建；重发预算用完时为空实现。
  const repetitionGuard = createModelStepRepetitionGuard(this, state);
  const anomalyGuardMarkers = takePendingAnomalyGuardMarkers(state);
  let result: ModelStepTextResult;
  try {
    const baselineMaxOutputTokens = resolveNormalRequestMaxOutputTokens({
      modelMaxOutputTokens: executionMaxOutputTokens,
    });
    result = await this.runModelTextRequest({
      abortSignal: state.turnAbortSignal,
      assistantMessageId,
      events: state.events,
      maxOutputTokens: resolveModelStepMaxOutputTokens({
        baselineMaxOutputTokens,
        contextWindow: executionContextWindow,
        // 刻意**不**把 tools token 加进这里（2026-12-20 修正）。
        // 这个值决定「本步还能输出多少」，加进去会把 output cap 从 62992 压到 18690
        // 之类的量级——直接截断模型回复，是远比「少算几万 token」严重的回归。
        // 工具面 token 只用于**压缩阈值**（compact.ts 的 autoCompactIfNeeded），
        // 那里多算的代价只是提早压缩，不会丢输出。
        estimatedCurrentUsage: estimateCurrentModelInputTokens(
          options.messages,
          options.sourceEntries,
        ),
        modelContextBudgetStrategy: this.config.modelContextBudgetStrategy,
      }),
      latestRealUserMessageIndex: options.latestRealUserMessageIndex,
      messages: options.messages,
      sourceEntries: options.sourceEntries,
      originEntries: options.originEntries,
      model,
      onStreamSnapshot: (snapshot) => {
        stream.latestStreamSnapshot = snapshot;
      },
      onModelNetworkStatus: recordModelNetworkStatus,
      onStreamReasoningDelta: (text) => {
        streamingToolCoordinator.recordReasoningDelta(text);
        repetitionGuard.onReasoningDelta(text);
      },
      onStreamTextDelta: (text) => {
        streamingToolCoordinator.recordTextDelta(text);
        repetitionGuard.onTextDelta(text);
      },
      onStreamToolInputDelta: (toolCallId, delta) => {
        streamingToolCoordinator.recordToolInputDelta(delta);
        repetitionGuard.onToolInputDelta(toolCallId, delta);
      },
      // 先检测再交给 coordinator：同一回复里第 5 个相同调用不应再被提前执行。
      onStreamToolCall: (toolCall) => {
        repetitionGuard.onToolCall(toolCall);
        streamingToolCoordinator.accept(toolCall);
      },
      streamRecovery: streamRecoveryRequest,
      ...(anomalyGuardMarkers ? { anomalyGuardMarkers } : {}),
      tools: options.tools,
      toolSearchEnabled: options.toolSearch?.mode === "native",
      traceContext: modelTraceContext,
    });
    throwIfTurnAborted(state.turnAbortSignal);
    completeRepetitionGuardStep(state);
  } catch (error) {
    return recoverModelStep.call(this, state, execution, stream, error);
  }

  // 成功后的历史、工具或事件提交失败不属于请求失败，不能进入流重试。
  return settleModelStepResult.call(this, state, execution, result);
}

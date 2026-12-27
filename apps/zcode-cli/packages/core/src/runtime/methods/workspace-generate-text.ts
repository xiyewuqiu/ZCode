import {
  SessionEventType,
  createChildTraceContext,
  runWithModelInvocationContext,
  traceContextToLogContext,
} from "../deps.js";
import {
  ModelRetryBudget,
  type ModelInputMessage,
  type ModelSelection,
  type ModelRequest,
  type ModelResult,
  type ModelToolCall,
  type ModelToolContract,
  type ModelUsage,
  type SessionEvent,
  type TraceContext,
} from "@zcode/contracts";
import type { AgentRuntimeInternal } from "../internal.js";
import { createRefreshRuntimeHeadersBeforeModelAttempt } from "./model-runtime-headers.js";
import { resolveNormalRequestMaxOutputTokens } from "./model-token-limits.js";
import { recordModelUsageFact } from "./usage-observability.js";
import { createRuntimeModel } from "./runtime-model.js";
import { normalizeStreamError, readRawFinishReason } from "../helpers/index.js";
import {
  isOutputTokenLimitFinishReason,
  OUTPUT_TOKEN_LIMIT_ERROR_MESSAGE,
} from "./turn-output-token-continuation.js";
import { auxiliaryModelOptions } from "../../model/auxiliary-model-options.js";
import { INPUT_PREDICTION_QUERY_SOURCE } from "./input-prediction-sidecar.js";

const WORKSPACE_GENERATE_TEXT_TIMEOUT_MS = 60_000;
const CONNECTIVITY_PROBE_MAX_OUTPUT_TOKENS = 512;
// 探测请求使用固定最小 prompt，避免多余推理开销；不可改写角色、文本或混入会话历史。
const CONNECTIVITY_PROBE_SYSTEM = "You are ZCode connectivity probe.";
const CONNECTIVITY_PROBE_USER = "hi";
const GIT_COMMIT_MESSAGE_QUERY_SOURCE = "git_commit_message";
const PROMPT_ENHANCE_QUERY_SOURCES = new Set(["prompt_enhancer", "prompt_enhance"]);

type WorkspaceTextCompletion = Pick<ModelResult, "finishReason" | "providerMetadata" | "usage">;

export interface WorkspaceGenerateTextInput {
  selection: ModelSelection;
  prompt?: string;
  messages?: ModelInputMessage[];
  tools?: ModelToolContract[];
  querySource: string;
  maxOutputTokens?: number;
  maxRetries?: number;
  stream?: boolean;
}

export interface WorkspaceGenerateTextResult {
  text: string;
  selection: ModelSelection;
  finishReason: string;
  usage?: ModelUsage;
  toolCalls?: ModelToolCall[];
}

export interface ModelConnectivityTestInput {
  selection: ModelSelection;
}

export async function testModelConnectivity(
  this: AgentRuntimeInternal,
  input: ModelConnectivityTestInput,
  options?: { abortSignal?: AbortSignal; traceContext?: TraceContext },
): Promise<void> {
  const baseModel = createRuntimeModel(this, { selection: input.selection, scope: "workspace" });
  // 1 Token 会被部分上游的输出下限校验拒绝；连接测试以独立的 512 预算为目标。
  // 预算不能超过模型上限，否则合法的小容量模型会在本地 bind 时失败，无法发出请求。
  const model = baseModel.bind({
    reasoningLevel: baseModel.optionSpecs.reasoningLevel.values[0]!,
    maxOutputTokens: Math.min(
      CONNECTIVITY_PROBE_MAX_OUTPUT_TOKENS,
      baseModel.optionSpecs.maxOutputTokens.max,
    ),
  });
  const traceContext = createChildTraceContext(options?.traceContext ?? this.rootTraceContext, {
    attributes: {
      providerId: String(model.providerId),
      modelId: String(model.modelId),
      querySource: "provider_settings_connectivity",
    },
  });
  const abortSignal =
    options?.abortSignal ?? AbortSignal.timeout(WORKSPACE_GENERATE_TEXT_TIMEOUT_MS);
  const request: ModelRequest = {
    abortSignal,
    messages: [
      { role: "system", content: CONNECTIVITY_PROBE_SYSTEM },
      { role: "user", content: CONNECTIVITY_PROBE_USER },
    ],
  };
  using statusSink = this.createModelStatusSink(traceContext, []);
  let finished = false;
  await runWithModelInvocationContext(
    {
      metadata: traceContextToLogContext(traceContext),
      modelCall: { operation: "workspace_generate_text" },
      statusSink,
      traceContext,
      refreshRuntimeHeadersBeforeAttempt: createRefreshRuntimeHeadersBeforeModelAttempt(this, {
        abortSignal,
        model,
        traceContext,
      }),
    },
    async () => {
      for await (const event of model.streamText(request)) {
        if (event.type === "error") throw normalizeStreamError(event.error);
        if (event.type === "finish") finished = true;
      }
    },
  );
  if (!finished) throw new Error("模型连通性测试流在 finish 事件前结束");
}

export async function generateWorkspaceText(
  this: AgentRuntimeInternal,
  input: WorkspaceGenerateTextInput,
  options?: {
    abortSignal?: AbortSignal;
    traceContext?: TraceContext;
    onTextDelta?: (text: string) => void;
  },
): Promise<WorkspaceGenerateTextResult> {
  assertWorkspaceModelInput(input);
  const querySource = input.querySource.trim() || "workspace_generate_text";
  const traceContext = options?.traceContext ?? this.rootTraceContext;
  const operationTelemetry = this.agentTelemetry.detached({
    executionKind: "foreground",
    operation:
      querySource === GIT_COMMIT_MESSAGE_QUERY_SOURCE
        ? "workspace_git_commit_message"
        : "workspace_generate_text",
    targetKind: "workspace",
    trigger: "user",
    traceContext,
  });
  return operationTelemetry.run(async () => {
    try {
      const result = await generateWorkspaceTextImpl.call(this, input, options);
      operationTelemetry.setResultType("text");
      operationTelemetry.finishCompleted();
      return result;
    } catch (error) {
      if (options?.abortSignal?.aborted) {
        operationTelemetry.finishCancelled("abort_signal");
      } else {
        operationTelemetry.finishFailed("execute", "unknown", error);
      }
      throw error;
    }
  });
}

async function generateWorkspaceTextImpl(
  this: AgentRuntimeInternal,
  input: WorkspaceGenerateTextInput,
  options?: {
    abortSignal?: AbortSignal;
    traceContext?: TraceContext;
    onTextDelta?: (text: string) => void;
  },
): Promise<WorkspaceGenerateTextResult> {
  assertWorkspaceModelInput(input);
  const requestedSelection = input.selection;
  const querySource = input.querySource.trim() || "workspace_generate_text";
  const baseModel = createRuntimeModel(this, {
    selection: requestedSelection,
    scope: "workspace",
    ...(input.maxRetries === 0 ? { retryBudget: ModelRetryBudget.SingleAttempt } : {}),
  });
  // 辅助请求需要的是最低公开档位，不是扫描 off/nothink 等名称后强制关闭。
  // 输入预测按键触发、要求低延迟，同样走最低档位。
  const model =
    querySource === GIT_COMMIT_MESSAGE_QUERY_SOURCE || querySource === INPUT_PREDICTION_QUERY_SOURCE
      ? baseModel.bind(auxiliaryModelOptions(baseModel))
      : baseModel;
  const baseTraceContext = options?.traceContext ?? this.rootTraceContext;
  const modelTraceContext = createChildTraceContext(baseTraceContext, {
    attributes: {
      model: `${model.providerId}/${model.modelId}`,
      querySource,
    },
  });

  const events: SessionEvent[] = [];
  const messages: ModelInputMessage[] = input.messages
    ? input.messages.map((message) => ({ ...message }))
    : [{ role: "user", content: input.prompt!.trim() }];
  const tools = input.tools ?? [];
  const modelRequestEvent = this.createEvent(
    SessionEventType.ModelRequest,
    {
      messages,
      providerId: String(model.providerId),
      modelId: String(model.modelId),
      querySource,
      toolCount: tools.length,
    },
    modelTraceContext,
  );
  await this.appendEvent(modelRequestEvent, modelTraceContext);
  events.push(modelRequestEvent);

  const modelStartedAt = Date.now();
  const networkEventStartIndex = events.length;
  const abortSignal =
    options?.abortSignal ?? AbortSignal.timeout(WORKSPACE_GENERATE_TEXT_TIMEOUT_MS);
  // 根因：ModelFactory 统一不再预先绑定 maxOutputTokens，非 auxiliary 调用（如 prompt_enhancer / prompt_enhance）
  // 省略 input.maxOutputTokens 时，adapter validateOptions 会因 undefined 报 maxOutputTokens is outside the model option range。
  // 这里按模型上限兜底并截断超限正整数请求，既有 git_commit_message / input_prediction 已绑定 options 则保持透传。
  const requestMaxOutputTokens = resolveWorkspaceRequestMaxOutputTokens(
    model,
    querySource,
    input.maxOutputTokens,
  );

  const modelRequest = {
    abortSignal,
    messages,
    tools,
    ...(requestMaxOutputTokens === undefined
      ? {}
      : { options: { maxOutputTokens: requestMaxOutputTokens } }),
  };

  using statusSink = this.createModelStatusSink(modelTraceContext, events);
  const result = await runWithModelInvocationContext(
    {
      metadata: traceContextToLogContext(modelTraceContext),
      modelCall: {
        operation:
          querySource === GIT_COMMIT_MESSAGE_QUERY_SOURCE
            ? "workspace_git_commit_message"
            : "workspace_generate_text",
        ...(querySource === GIT_COMMIT_MESSAGE_QUERY_SOURCE && model.options.reasoningLevel
          ? { reasoning: { requestedLevel: model.options.reasoningLevel } }
          : {}),
      },
      statusSink,
      traceContext: modelTraceContext,
      ...(input.maxRetries === 0
        ? { modelRetryBudget: ModelRetryBudget.SingleAttempt, modelMaxRetries: 0 }
        : input.maxRetries !== undefined
          ? { modelMaxRetries: input.maxRetries }
          : {}),
      refreshRuntimeHeadersBeforeAttempt: createRefreshRuntimeHeadersBeforeModelAttempt(this, {
        abortSignal,
        model,
        traceContext: modelTraceContext,
      }),
    },
    async () => {
      if (!input.stream || !options?.onTextDelta) {
        const response = await model.generateText(modelRequest);
        assertPromptEnhanceCompletion(querySource, response, abortSignal);
        return response;
      }
      let streamedText = "";
      let finish: WorkspaceTextCompletion | undefined;
      const streamedToolCalls: ModelToolCall[] = [];
      for await (const event of model.streamText(modelRequest)) {
        if (event.type === "error") {
          throw normalizeStreamError(event.error);
        }
        if (event.type === "text_delta" && event.text.length > 0) {
          streamedText += event.text;
          options.onTextDelta(event.text);
        } else if (event.type === "tool_call") {
          streamedToolCalls.push(event.toolCall);
        } else if (event.type === "finish") {
          finish = event;
        }
      }
      assertPromptEnhanceCompletion(querySource, finish, abortSignal);
      return {
        text: streamedText,
        finishReason: finish ? finish.finishReason : "stop",
        usage: finish?.usage ?? {},
        ...(streamedToolCalls.length > 0 ? { toolCalls: streamedToolCalls } : {}),
      };
    },
  ).catch(async (error: unknown) => {
    await recordModelUsageFact(this, {
      error,
      events,
      model,
      networkEventStartIndex,
      querySource,
      startedAt: modelStartedAt,
      status: "error",
      traceContext: modelTraceContext,
    });
    throw error;
  });

  const toolCalls = this.extractToolCallsFromResult(result);
  const modelCompleteEvent = this.createEvent(
    SessionEventType.ModelComplete,
    {
      content: result.text,
      querySource,
      stopReason: result.finishReason,
      toolCallCount: toolCalls.length,
      usage: result.usage,
    },
    modelTraceContext,
  );
  await this.appendEvent(modelCompleteEvent, modelTraceContext);
  events.push(modelCompleteEvent);
  await recordModelUsageFact(this, {
    events,
    model,
    networkEventStartIndex,
    querySource,
    result,
    startedAt: modelStartedAt,
    status: "completed",
    toolCallCount: toolCalls.length,
    traceContext: modelTraceContext,
  });

  return {
    text: result.text,
    selection: {
      providerId: requestedSelection.providerId,
      modelId: requestedSelection.modelId,
      ...(requestedSelection.options ? { options: { ...requestedSelection.options } } : {}),
    },
    finishReason: result.finishReason,
    usage: result.usage,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
  };
}

function assertPromptEnhanceCompletion(
  querySource: string,
  completion: WorkspaceTextCompletion | undefined,
  abortSignal: AbortSignal,
): void {
  if (!PROMPT_ENHANCE_QUERY_SOURCES.has(querySource)) return;
  abortSignal.throwIfAborted();
  // 增量只是预览，text_end 只结束一个文本块。EOF 时预设 stop 会把断流残稿当成终稿。
  // 旧端整包本身即完成凭据，不要求另有 finish 事件或显式的结束原因。
  if (!completion) throw new Error("提示词增强流在 finish 事件前结束");
  // Host 和 CLI 都只转交正文与工具调用，须在丢失结束原因前拦住明确截断的结果。
  const rawFinishReason = readRawFinishReason(completion.providerMetadata);
  if (isOutputTokenLimitFinishReason(completion.finishReason, rawFinishReason)) {
    throw new Error(OUTPUT_TOKEN_LIMIT_ERROR_MESSAGE);
  }
}

function resolveWorkspaceRequestMaxOutputTokens(
  model: {
    optionSpecs: { maxOutputTokens: { max: number } };
    options: { maxOutputTokens?: number };
  },
  querySource: string,
  requested: number | undefined,
): number | undefined {
  // Git Commit 调用方曾传入固定 256，Core 又按 querySource 丢弃，这里继续由 auxiliaryModelOptions 统一限定。
  if (querySource === GIT_COMMIT_MESSAGE_QUERY_SOURCE) return undefined;
  const maxAllowed = model.optionSpecs.maxOutputTokens.max;
  if (requested !== undefined) {
    if (
      typeof maxAllowed === "number" &&
      Number.isFinite(maxAllowed) &&
      maxAllowed > 0 &&
      Number.isInteger(requested) &&
      requested > 0
    ) {
      return Math.min(requested, maxAllowed);
    }
    return requested;
  }
  if (model.options.maxOutputTokens !== undefined) return undefined;
  const resolved = resolveNormalRequestMaxOutputTokens({ modelMaxOutputTokens: maxAllowed });
  return typeof maxAllowed === "number" && Number.isFinite(maxAllowed) && maxAllowed > 0
    ? Math.min(resolved, maxAllowed)
    : resolved;
}

function assertWorkspaceModelInput(input: WorkspaceGenerateTextInput): void {
  if (input.messages && input.messages.length > 0) return;
  if (input.prompt?.trim()) return;
  throw new Error("模型文本生成 prompt 或 messages 不能为空");
}

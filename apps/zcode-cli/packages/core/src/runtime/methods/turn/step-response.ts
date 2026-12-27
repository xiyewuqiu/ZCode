import { getModelUsageTotalTokens, traceContextToLogContext, type TraceContext } from "../../deps.js";
import { objectKeys } from "../../helpers/data.js";
import { readRawFinishReason } from "../../helpers/model-errors.js";
import type { AgentRuntimeInternal } from "../../internal.js";
import type { RuntimeModelTextResult } from "../../types.js";
import type { ModelStepTextResult } from "../model.js";
import type { RegularTurnLoopState } from "../turn-loop-state.js";
import { withReportedCacheCounts } from "../turn-model-step-usage.js";
import { classifyOutputTokenContinuation } from "../turn-output-token-continuation.js";

// 先区分 provider 已执行轮与仍待处理的调用，再决定是否续写或进入纯文本终态。
export function prepareStepResponse(
  this: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  result: ModelStepTextResult,
  modelTraceContext: TraceContext,
) {
  state.modelResponse = result.text;
  state.modelStepCount += 1;
  // 只在观测器内过滤异常值仍会让原始小数进入完成事件及总量回退；所有下游共用同一份有效读写。
  const usage = withReportedCacheCounts(result.usage ?? {});
  result.usage = usage;
  state.tokenCount += getModelUsageTotalTokens(usage);

  // 服务端内置工具在流中已切成独立的前序轮次（各自带结果提交），不是本 step 的最终调用：
  // 续写、超窗、fileChanges 不计它们；空结果判定仍算作有内容（最后一轮正文可以为空）。
  // web_search 等未切轮的 provider 调用仍按完整 tool call 处理（docs/model-request-output-tokens.md）。
  const extractedToolCalls = this.extractToolCallsFromResult(result);
  const providerRoundCallIds = new Set(
    (result.providerToolRounds ?? []).map((round) => round.toolCall.id),
  );
  let toolCalls = extractedToolCalls.filter((toolCall) => !providerRoundCallIds.has(toolCall.id));
  const providerExecutedToolCallCount = extractedToolCalls.length - toolCalls.length;
  const providerToolCallCount = toolCalls.length;
  const localTerminalResponse = state.automationCreateLimitReached === true;
  if (state.automationCreateLimitReached && toolCalls.length > 0) {
    // 即使 provider 在 tools=[] 后仍幻觉出工具调用，也不能重新进入执行器；
    // 上限命中后的当前用户 turn 已经是纯文本终止边界。
    this.logger?.warn("Ignored tool calls after automation create limit was reached", {
      event: "automation.create_limit.tool_calls_ignored",
      module: "core.runtime",
      status: "completed",
      toolCallCount: toolCalls.length,
    });
    toolCalls = [];
    state.modelResponse = buildAutomationCreateLimitFallback(state.input);
  } else if (state.automationCreateLimitReached && state.modelResponse.trim().length === 0) {
    state.modelResponse = buildAutomationCreateLimitFallback(state.input);
  }
  if (result.textBlocks && state.modelResponse !== result.text) {
    // fallback 替换了模型文字：只保留一个 fallback 文字块，序号排在已有块之后，
    // 写库与 live history 都读 result.textBlocks，两边保持一致。
    result.textBlocks = [
      {
        type: "text",
        text: state.modelResponse,
        blockIndex: maxResultBlockIndex(result) + 1,
      },
    ];
  }
  const responseLength = state.modelResponse.length;
  const rawFinishReason = readRawFinishReason(result.providerMetadata);
  // Automation create-limit 已经接管当前响应的终止语义；若在清空
  // provider tool calls 后仍重新解释 length/context reason，纯文本终态会再续跑 3 次。
  const outputTokenContinuation = localTerminalResponse
    ? "none"
    : classifyOutputTokenContinuation({
        continuationCount: state.turnRequestState.outputTokenContinuationCount,
        finishReason: result.finishReason,
        rawFinishReason,
        toolCallCount: providerToolCallCount,
      });
  this.logger?.info("Model response diagnostics", {
    ...traceContextToLogContext(modelTraceContext),
    event: "model.response.diagnostics",
    finishReason: result.finishReason,
    module: "core.runtime",
    providerMetadataKeys: objectKeys(result.providerMetadata),
    rawFinishReason,
    responseEmpty: responseLength === 0,
    responseLength,
    status: "completed",
    toolCallCount: toolCalls.length,
    usageCacheReadTokens: usage.cacheReadTokens,
    usageCacheWriteTokens: usage.cacheWriteTokens,
    usageInputTokens: usage.inputTokens,
    usageOutputTokens: usage.outputTokens,
    usageReasoningTokens: usage.reasoningTokens,
    usageTotalTokens: usage.totalTokens,
  });
  return {
    localTerminalResponse,
    outputTokenContinuation,
    providerExecutedToolCallCount,
    rawFinishReason,
    responseLength,
    toolCalls,
    usage,
  } as const;
}

function maxResultBlockIndex(result: RuntimeModelTextResult): number {
  const indices = [
    ...(result.reasoning ?? []),
    ...(result.textBlocks ?? []),
    ...(result.toolCalls ?? []),
    ...(result.providerToolRounds ?? []).flatMap((round) => [
      ...round.reasoning,
      ...(round.textBlocks ?? []),
      round.toolCall,
    ]),
  ].map((block) => block.blockIndex ?? -1);
  return Math.max(-1, ...indices);
}

function buildAutomationCreateLimitFallback(input: string): string {
  if (/\p{Script=Han}/u.test(input)) {
    return "定时任务已达到 20 个上限，本次未创建。请前往“自动化”手动删除一个已有任务后重试。";
  }
  return "The limit of 20 scheduled tasks has been reached, so no task was created. Manually delete an existing task on the Automations page, then try again.";
}

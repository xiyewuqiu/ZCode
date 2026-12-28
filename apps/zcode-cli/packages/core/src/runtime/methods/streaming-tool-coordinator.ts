import { isMcpToolName } from "../../mcp/name.js";
import { resolveDeferredToolCall } from "../../tool/deferred-call.js";
import { isEmptyToolName } from "../../tool/executor/live-entry-resolution.js";
import {
  LOCAL_TOOL_SEARCH_NAME,
  TOOL_SEARCH_NAME,
  providerReplayPartMetadata,
  sortByCompleteIndex,
  type ToolSearchExecutionContext,
} from "@zcode/contracts";
import { settleToolResults } from "./tool-result-settlement.js";
import { withUserStoppedToolResultContent } from "./interrupt-marker.js";
import type { ToolEntry } from "../../tool/types.js";
import { TurnMachineImpl, createPartId } from "../deps.js";
import type {
  MessageId,
  Model,
  ModelToolCall,
  SessionEvent,
  ToolCall,
  ToolCallId,
  TraceContext,
} from "../deps.js";
import {
  emitStreamingToolLedgerUpdate,
  requireRuntimeToolCallName,
  toRecordInput,
  throwIfTurnAborted,
} from "../helpers/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { StreamedToolExecutionResult } from "../types.js";
import {
  createSyntheticStreamedToolResult,
  emitSyntheticStreamedToolError,
} from "./streaming-tool-synthetic-result.js";
import { isRetryableStreamRecoveryFailure } from "./recovery/stream-errors.js";
import {
  beginStreamRecoveryAttempt,
  emitStreamRecoveryRetryEvents,
  emitStreamRecoveryStarted,
  hasStreamRecoveryBudget,
  recoverPartialAssistantOutputFailure,
} from "./streaming-recovery.js";
import { executeToolCallsForModelStep } from "./turn-tools.js";
import { mcpToolPartMetadata } from "./tool-part-metadata.js";
import { persistPendingToolPart } from "./tool-part-persistence.js";
import {
  isAutomationMutationRestrictedTurn,
  isOffPeakCreateRestrictedTurn,
  recordModelHistoryRound,
  type RegularTurnLoopState,
} from "./turn-loop-state.js";
import {
  buildAssistantEntries,
  createRuntimeAssistantEntry,
  hasOrderedAssistantHistoryBlocks,
  type AssistantHistoryBlock,
} from "../../agent/message-history.js";
import { commitTurnRequestEntries } from "./turn-output-token-continuation.js";

const STREAMING_TOOL_CANCEL_DRAIN_TIMEOUT_MS = 250;
const STREAMING_TOOL_EXECUTION_MODE = "readOnly";

interface StreamingToolHandleResult {
  streamed?: StreamedToolExecutionResult;
  events?: SessionEvent[];
}

/** 纯 ASCII 判定：这类文本的 UTF-8 字节数与 UTF-16 length 相等，可以免去编码。 */
function isAsciiOnly(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) > 0x7f) return false;
  }
  return true;
}

/**
 * 这段文本的 UTF-8 字节数。
 *
 * 只在流失败诊断里用（StreamRecoveryTailDiscardedPayload），但调用点是每个 token 一次。
 * 实测：真实 token（1–8 字符）下 ASCII 快路径比直接 encode 快约 3.3x，且字节数完全相等；
 * 长文本（数百字符）反而略慢，因为 V8 的 encode 是原生实现。所以按长度分流：
 * 短文本走字符扫描，长文本直接交给原生编码。
 */
const ASCII_SCAN_MAX_CHARS = 32;
function utf8ByteLengthOf(text: string, encoder: TextEncoder): number {
  if (text.length <= ASCII_SCAN_MAX_CHARS && isAsciiOnly(text)) return text.length;
  return encoder.encode(text).byteLength;
}

export function createStreamingToolCoordinator(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  options: {
    assistantMessageId: MessageId;
    model: Model;
    toolSearch?: ToolSearchExecutionContext;
    traceContext: TraceContext;
  },
) {
  const abortController = new AbortController();
  const handles = new Map<string, { done: Promise<void>; execution: StreamingToolHandleResult }>();
  const acceptedToolCalls = new Map<string, { call: ToolCall; error?: Error }>();
  let streamFenced = false;
  let discardedReasoningBytes = 0;
  let discardedTextBytes = 0;
  // 工具参数增量只用于判断「是否有未提交的 assistant tail」：参数里陷入重复循环时（多为 Write 的
  // content），正文和思考可能都是空的，不计入会让 recovery 误判为无内容可丢弃而直接失败。
  let discardedToolInputBytes = 0;
  // 这三个计数只在流失败时上报（StreamRecoveryTailDiscardedPayload），正常 token 全是白算。
  // 共享编码器避免每个 token 新建；短 ASCII 直接取 length，长文本交给原生编码。
  const discardedByteEncoder = new TextEncoder();

  const abortOnTurnCancel = () => abortController.abort();
  state.turnAbortSignal.addEventListener("abort", abortOnTurnCancel, { once: true });

  const admit = (toolCall: ModelToolCall) => {
    const accepted = acceptedToolCalls.get(toolCall.id);
    if (accepted) return accepted;
    const admission = resolveDeferredToolCall(toolCall, options.toolSearch, runtime.registry);
    // 修复原因（2026-12-28）：executor 以 ToolSearch 正名回执，原先按 LocalToolSearch 准入，
    // 真回执被严格同名校验拒收。仅在本步目录确认别名时统一调用身份，不改模型原件或放宽结算。
    if (toolCall.name === LOCAL_TOOL_SEARCH_NAME &&
        runtime.registry.getMetadata(toolCall.name)?.name === TOOL_SEARCH_NAME) {
      admission.call = { ...admission.call, name: TOOL_SEARCH_NAME };
    } else if (
      isMcpToolName(toolCall.name) && !state.turnAbortSignal.aborted && !abortController.signal.aborted
    ) {
      // 修复原因（2026-12-28）：执行器按规范名回执，审批中撤权后不能再靠新目录匹配旧别名。
      // 首次准入只认本步注册表实际命中的官方 CUA 别名，保留原调用 ID 和严格同名校验。
      const canonicalName = runtime.registry.getMetadata(toolCall.name)?.name;
      if (
        canonicalName && canonicalName !== toolCall.name &&
        runtime.registry.get(toolCall.name)?.permissionCapabilityGroup === "official_cua"
      ) {
        admission.call = { ...admission.call, name: canonicalName };
      }
    }
    acceptedToolCalls.set(toolCall.id, admission);
    return admission;
  };

  const collectResults = async (calls: readonly ModelToolCall[]) => {
    const { signal } = abortController;
    const done = Promise.all(Array.from(handles.values(), (handle) => handle.done));
    // Stop 也能落在正常 drain 中间。只给整次回收一个已有的等待窗口；超时不释放 lease，
    // 已经通过 onBatchResults 交付的回执不受后续事件存储耗时影响。
    try {
      if (!signal.aborted) {
        const stopped = Promise.withResolvers<void>();
        const onAbort = () => stopped.resolve();
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          await Promise.race([done, stopped.promise]);
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
      }
      if (signal.aborted) await raceWithTimeout(done, STREAMING_TOOL_CANCEL_DRAIN_TIMEOUT_MS);
    } finally {
      state.turnAbortSignal.removeEventListener("abort", abortOnTurnCancel);
    }
    const results = new Map<string, StreamedToolExecutionResult>();
    for (const call of calls) {
      const execution = handles.get(call.id)?.execution;
      if (!execution?.streamed || results.has(call.id)) continue;
      if (execution.events) state.events.push(...execution.events);
      results.set(call.id, execution.streamed);
    }
    return results;
  };

  const prepareAcceptedToolSettlement = async () => {
    abortController.abort();
    const accepted = Array.from(acceptedToolCalls.values(), ({ call }) => call);
    const toolCalls = sortByCompleteIndex(accepted, (call) => call.blockIndex) ?? accepted;
    const settledResultById = await collectResults(toolCalls);
    return {
      toolCalls,
      streamedToolResults: toolCalls.map((toolCall) => {
        const delivered = settledResultById.get(toolCall.id);
        if (delivered?.result.toolName === toolCall.name) return delivered;
        // 同号异名只能证明执行已尝试，不能拿别的工具输出作为断流恢复的锚点。
        return createSyntheticStreamedToolResult(
          toolCall,
          handles.has(toolCall.id) ? "unknown_execution_state" : "not_executed",
        );
      }),
    };
  };

  type Settlement = Awaited<ReturnType<typeof prepareAcceptedToolSettlement>>;
  const commitAcceptedToolCalls = (settlement: Settlement) => {
    state.modelResponse = "";
    state.modelStepCount += 1;
    recordModelHistoryRound(state);
    state.toolCallCount += settlement.streamedToolResults.length;
    // 完整 tool_call 已建立配对义务；切换模型前必须让 live、durable ToolPart 与冷恢复看到同一组 call/result。
    const toolBlocks = settlement.toolCalls.map(
      (call): AssistantHistoryBlock => ({ kind: "tool", call }),
    );
    commitTurnRequestEntries(
      runtime,
      state.turnRequestState,
      hasOrderedAssistantHistoryBlocks(toolBlocks)
        ? buildAssistantEntries({ blocks: toolBlocks, model: options.model })
        : [createRuntimeAssistantEntry("", settlement.toolCalls, undefined, options.model)],
    );
    state.turnMachine = new TurnMachineImpl(state.turnMachine.receiveModelResponse(""));
  };

  const settleTerminalToolCalls = async (reason: "cancelled" | "model_failed") => {
    if (acceptedToolCalls.size === 0) {
      abortController.abort();
      state.turnAbortSignal.removeEventListener("abort", abortOnTurnCancel);
      return;
    }
    // 修复原因（2026-12-27）：不可重试、预算耗尽和 Stop 都只结清已接纳调用，
    // 不执行未启动的工具，也不走正常 step-finish；原始错误或取消快照仍由 model step 保存。
    const settlement = await prepareAcceptedToolSettlement();
    const { toolCalls, streamedToolResults } = settlement;
    const schedule = await runtime.scheduleTools(toolCalls);
    const results = withUserStoppedToolResultContent(runtime, state, streamedToolResults.map((s) => s.result));
    const toolParts = new Map(streamedToolResults.map(({ toolCallId, input, partID, result }) => [
      toolCallId, { input, partID, startedAt: result.startedAt.getTime() },
    ] as const));
    const toolCallById = new Map(toolCalls.map((call) => [call.id, call]));
    const streamedResultsById = new Map(streamedToolResults.map((item) => [item.toolCallId, item]));
    commitAcceptedToolCalls(settlement);
    state.turnMachine = new TurnMachineImpl(
      state.turnMachine.scheduleTools(toolCalls, runtime.toScheduleState(schedule)),
    );
    state.turnMachine = new TurnMachineImpl(state.turnMachine.startToolExecution());
    if (reason === "cancelled" || state.turnAbortSignal.aborted) state.interruptedDuringToolBatch = true;
    await settleToolResults.call(runtime, state, {
      assistantMessageId: options.assistantMessageId,
      modelTraceContext: options.traceContext,
      results,
      toolParts,
      toolCallById,
      streamedResultsById,
    });
    for (const item of streamedToolResults) {
      if (item.ledgerRecorded === false) {
        await emitSyntheticStreamedToolError(runtime, state.events, options.traceContext, item.result);
      }
    }
    // 返回 false 后 model step 仍会调用 abandon；已结清的声明不能再提交或标成放弃。
    acceptedToolCalls.clear();
  };

  const commitAcceptedToolSettlement = async (
    assistantCreatedAt: number,
    providerMetadata: Record<string, unknown>,
    settlement: Settlement,
  ) => {
    commitAcceptedToolCalls(settlement);
    await executeToolCallsForModelStep.call(runtime, state, {
      toolSearch: options.toolSearch,
      assistantCreatedAt,
      assistantMessageId: options.assistantMessageId,
      modelTraceContext: options.traceContext,
      result: {
        finishReason: "tool-calls",
        providerMetadata,
        text: "",
        toolCalls: settlement.toolCalls,
        usage: {},
      },
      streamedToolResults: settlement.streamedToolResults,
      toolCalls: settlement.toolCalls,
    });
  };

  return {
    admit: (toolCall: ModelToolCall) => admit(toolCall).call,
    accept(toolCall: ModelToolCall) {
      if (toolCall.providerExecuted || acceptedToolCalls.has(toolCall.id) ||
          state.turnAbortSignal.aborted || abortController.signal.aborted) return;
      // 保留空名和被栅栏拦住的调用，正常 finish 由原计划执行，断流也要逐项配对。
      const admission = admit({ ...toolCall });
      const acceptedCall = admission.call;
      if (streamFenced || admission.error) return;
      // 修复原因（2026-12-28）：空名按缺失注册项建立栅栏，不能先查表或让后续读调用越过它。
      const entry = isEmptyToolName(acceptedCall.name)
        ? undefined
        : runtime.registry.get(acceptedCall.name);
      // 单项 schedule 看不到前面的独占调用，会把后置读提前到写入或终态之前。
      // 仅允许安全调用穿过同样可并发的前缀，真正执行仍交给现有 scheduler 和 lease。
      if (!entry || !entry.metadata.concurrentSafe || entry.metadata.destructive || entry.metadata.stopTurnOnSuccess) {
        streamFenced = true;
        return;
      }
      if (!shouldExecuteToolDuringStream(runtime, entry)) return;
      const execution: StreamingToolHandleResult = {};
      const done = executeDuringStream(runtime, state, {
        abortSignal: abortController.signal,
        assistantMessageId: options.assistantMessageId,
        model: options.model,
        toolSearch: options.toolSearch,
        toolCall: acceptedCall,
        traceContext: options.traceContext,
        execution,
      }).catch((error) => {
        runtime.logger?.warn(execution.streamed
          ? "Streaming tool result retained after batch event failure"
          : "Streaming tool execution failed before result delivery", {
          error: error instanceof Error ? error.message : String(error),
          event: "tool.streaming.execution_failed",
          module: "core.runtime",
          status: "failed",
          toolCallId: acceptedCall.id,
          toolName: acceptedCall.name,
        });
      });
      handles.set(acceptedCall.id, { done, execution });
      // abandon 有界返回仍可能留下工具 part 写入；session 关闭必须等真实执行落地。
      void runtime.trackResidencyBlockingWork(done).catch(() => undefined);
    },

    abandon: settleTerminalToolCalls,

    async drain(toolCalls: readonly ModelToolCall[]) {
      const ordered = sortByCompleteIndex(toolCalls, (call) => call.blockIndex) ?? toolCalls;
      return Array.from((await collectResults(ordered)).values());
    },

    recordReasoningDelta(text: string) {
      discardedReasoningBytes += utf8ByteLengthOf(text, discardedByteEncoder);
    },

    recordTextDelta(text: string) {
      discardedTextBytes += utf8ByteLengthOf(text, discardedByteEncoder);
    },

    recordToolInputDelta(text: string) {
      discardedToolInputBytes += utf8ByteLengthOf(text, discardedByteEncoder);
    },

    async recoverFromModelFailure(
      error: unknown,
      assistantCreatedAt: number,
      recoveryOptions: { failedRequestId?: string } = {},
    ) {
      if (state.turnAbortSignal.aborted) return false;
      // 修复原因（2026-12-27）：接纳调用只建立结算义务，不授予重试资格。
      // 无调用时由 recoverPartialAssistantOutputFailure 使用同一分类器判定未提交的尾部。
      if (
        !hasStreamRecoveryBudget(state) ||
        (acceptedToolCalls.size > 0 && !isRetryableStreamRecoveryFailure(error))
      ) {
        await settleTerminalToolCalls("model_failed");
        return false;
      }
      const recoveryEventOptions = {
        ...options,
        ...(recoveryOptions.failedRequestId
          ? { failedRequestId: recoveryOptions.failedRequestId }
          : {}),
      };
      if (acceptedToolCalls.size === 0) {
        return recoverPartialAssistantOutputFailure({
          abortController,
          assistantCreatedAt,
          discardedReasoningBytes,
          discardedTextBytes,
          discardedToolInputBytes,
          error,
          options: recoveryEventOptions,
          runtime,
          state,
          turnAbortListener: abortOnTurnCancel,
        });
      }
      const settlement = await prepareAcceptedToolSettlement();
      await commitAcceptedToolSettlement(
        assistantCreatedAt,
        { recoveredFromStreamFailure: true },
        settlement,
      );
      // 整批结清前的写入失败或 Stop 都不能消耗重试预算或发布重试事件。
      throwIfTurnAborted(state.turnAbortSignal);
      const recoveryAttempt = beginStreamRecoveryAttempt(state);
      await emitStreamRecoveryStarted(runtime, state, recoveryEventOptions, error, recoveryAttempt);
      await emitStreamRecoveryRetryEvents(runtime, state, recoveryEventOptions, {
        ...recoveryAttempt,
        discardedReasoningBytes,
        discardedTextBytes,
        reason: "latest_committed_tool_result",
        toolCallIds: settlement.streamedToolResults.map((result) => result.toolCallId),
      });
      return true;
    },

    async settleForModelFallback(assistantCreatedAt: number) {
      if (acceptedToolCalls.size === 0) {
        abortController.abort();
        state.turnAbortSignal.removeEventListener("abort", abortOnTurnCancel);
        return false;
      }
      const settlement = await prepareAcceptedToolSettlement();
      await commitAcceptedToolSettlement(
        assistantCreatedAt,
        { recoveredFromExecutionModelFallback: true },
        settlement,
      );
      return true;
    },
  };
}

async function executeDuringStream(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  options: {
    abortSignal: AbortSignal;
    assistantMessageId: MessageId;
    model: Model;
    toolSearch?: ToolSearchExecutionContext;
    toolCall: ToolCall;
    traceContext: TraceContext;
    execution: StreamingToolHandleResult;
  },
): Promise<void> {
  throwIfTurnAborted(state.turnAbortSignal);
  const toolCall = options.toolCall;
  requireRuntimeToolCallName(toolCall, {
    logger: runtime.logger,
    model: options.model,
    source: "streamingToolCoordinator.executeDuringStream",
    traceContext: options.traceContext,
  });
  const partID = createPartId();
  const input = toRecordInput(toolCall.input);
  const metadata = mcpToolPartMetadata(
    runtime.registry.getMetadata(toolCall.name)?.mcpPresentation,
  );
  // during_stream 是 pending/running part 的首个 durable writer；若绕过
  // turn-tools 的 metadata 写入，Stop 发生在 drain 前时冷恢复只能退化成通用工具卡。
  await persistPendingToolPart(runtime, {
    assistantMessageId: options.assistantMessageId,
    input,
    metadata,
    model: options.model,
    partID,
    toolCall,
    traceContext: options.traceContext,
  });
  if (options.abortSignal.aborted) return;
  await emitStreamingToolLedgerUpdate(runtime, state.events, options.traceContext, {
    assistantMessageId: options.assistantMessageId,
    toolCall,
    status: "tool_call_closed",
    executionTiming: "during_stream",
    input,
  });

  if (options.abortSignal.aborted) return;
  const schedule = await runtime.scheduleTools([toolCall]);
  // 等待计划期间可能已经中断并合成了终态。旧 handle 不得再发布排队/运行状态。
  if (options.abortSignal.aborted) return;
  const scheduledEvents = await runtime.emitToolScheduledEvents(
    [toolCall],
    schedule,
    options.assistantMessageId,
    options.traceContext,
  );
  if (options.abortSignal.aborted) return;
  state.events.push(...scheduledEvents);
  await emitStreamingToolLedgerUpdate(runtime, state.events, options.traceContext, {
    assistantMessageId: options.assistantMessageId,
    toolCall,
    status: "tool_queued",
    executionTiming: "during_stream",
    input,
  });

  if (options.abortSignal.aborted) return;
  const recordBatch = (results: readonly StreamedToolExecutionResult["result"][]) => {
    // 修复原因（2026-12-27）：早回执可能先同号异名、再交付真实结果。只锁定首个
    // ID 和解析后工具名都匹配的回执，后续批次事件写入失败或重复回交不能替换它。
    if (options.execution.streamed?.result.toolName === toolCall.name) return;
    const matched = results.find(
      (item) => item.toolCallId === toolCall.id && item.toolName === toolCall.name,
    );
    // 只有异名时也保留执行凭据：正常 drain 由 turn-tools 拒收并报告缺项，不能回退重跑。
    const result = matched ?? results.find((item) => item.toolCallId === toolCall.id);
    if (!result) return;
    options.execution.streamed = {
      input,
      ledgerRecorded: true,
      partID,
      result,
      toolCallId: toolCall.id as ToolCallId,
    };
  };
  const execution = await runtime.executeTools([toolCall], schedule, {
    onBatchResults: recordBatch,
    responseId: options.assistantMessageId,
    subagentModelOverride: state.subagentModelOverride,
    model: options.model,
    toolSearch: options.toolSearch,
    pluginDiscoveryUi: state.pluginDiscoveryUi,
    automationTurn: isAutomationMutationRestrictedTurn(state),
    automationId: state.automationId,
    offPeakTurn: isOffPeakCreateRestrictedTurn(state),
    signal: options.abortSignal,
    traceContext: options.traceContext,
    onBatchStart: async () => {
      if (options.abortSignal.aborted) return;
      const startedAt = Date.now();
      await runtime.persistPart(
        {
          id: partID,
          sessionID: runtime.sessionId,
          messageID: options.assistantMessageId,
          type: "tool",
          callID: toolCall.id,
          ...(toolCall.blockIndex !== undefined ? { blockIndex: toolCall.blockIndex } : {}),
          tool: toolCall.name,
          // 没有 wrapper 和 Gemini 签名时保持 undefined，已有协议写入内容不变。
          metadata:
            toolCall.modelCallWrapper || toolCall.providerReplay
              ? {
                  ...(toolCall.modelCallWrapper
                    ? { modelCallWrapper: toolCall.modelCallWrapper }
                    : {}),
                  ...providerReplayPartMetadata(toolCall.providerReplay),
                }
              : undefined,
          state: {
            status: "running",
            input,
            title: toolCall.name,
            metadata: metadata ?? {},
            time: {
              start: startedAt,
            },
          },
        },
        options.traceContext,
      );
      if (options.abortSignal.aborted) return;
      await emitStreamingToolLedgerUpdate(runtime, state.events, options.traceContext, {
        assistantMessageId: options.assistantMessageId,
        toolCall,
        status: "tool_started",
        executionTiming: "during_stream",
        input,
        startedAt: new Date(startedAt),
      });
    },
  });
  recordBatch(execution.results);
  options.execution.events = execution.events;
}

function shouldExecuteToolDuringStream(runtime: AgentRuntimeInternal, entry: ToolEntry): boolean {
  if (runtime.config.modelStreaming !== "on") return false;
  if ((runtime.config.streamingToolExecution ?? STREAMING_TOOL_EXECUTION_MODE) === "off") {
    return false;
  }
  const metadata = entry.metadata;
  const sideEffectScope = entry.permission?.sideEffectScope ?? metadata.sideEffectScope;
  const requiresUserInteraction = entry.requiresUserInteraction ?? metadata.requiresUserInteraction;
  return (
    metadata.readOnly &&
    !metadata.needsApproval &&
    !entry.permission?.needsApproval &&
    !requiresUserInteraction &&
    sideEffectScope === "none"
  );
}

async function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timeout = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

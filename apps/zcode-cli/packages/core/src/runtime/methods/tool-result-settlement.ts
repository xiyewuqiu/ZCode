import { modelMessageContentToText, providerReplayPartMetadata } from "@zcode/contracts";
import { isEmptyToolName } from "../../tool/executor/live-entry-resolution.js";
import { fileMutationCheckpointFiles } from "./tools.js";
import { traceContextToLogContext, TurnMachineImpl } from "../deps.js";
import type {
  MessageId,
  PartId,
  ToolCall,
  ToolCallId,
  ToolExecutionResult,
  TraceContext,
} from "../deps.js";
import {
  recordTurnFileChange,
  createStreamRecoveryAnchorId,
  emitStreamRecoveryAnchor,
  emitStreamingToolLedgerUpdate,
  isTurnCancellationError,
  toolBatchModelEntries,
} from "../helpers/index.js";
import { persistToolResultMediaAttachments } from "../helpers/tool-result-media-persistence.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { StreamedToolExecutionResult } from "../types.js";
import { recordBrowserTurnToolResult } from "../../repl/browser-turn-state.js";
import { completedToolPartMetadata, mcpToolPartMetadata } from "./tool-part-metadata.js";
import { projectToolNameForNonEmptyBoundary } from "./tool-part-persistence.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";
import { emitNestedModelUsageEvents } from "./turn-nested-model-usage.js";
import { commitTurnRequestEntries } from "./turn-output-token-continuation.js";
import { persistAnnouncements } from "./context-refresh.js";
import { recordToolUsageFromResult } from "./turn-tool-usage.js";
import { recordSessionFeaturesFromToolResults } from "../session-features/contract.js";
import { noteFileTouchConflicts } from "../file-touch/runtime.js";

export interface ToolResultPart {
  partID: PartId;
  input: Record<string, unknown>;
  startedAt: number;
}

export type PendingFileCheckpoints = Map<string, ReturnType<typeof fileMutationCheckpointFiles>>;

export function registerToolFileMutation(
  runtime: AgentRuntimeInternal,
  messageId: string,
  toolCallId: string,
  toolName: string,
  mutation: import("../../tool/types.js").FileMutationRecord,
  pending: PendingFileCheckpoints,
): void {
  if (
    !mutation.checkpointMissing &&
    !mutation.formatChanged &&
    mutation.beforeContent !== null &&
    mutation.beforeContent === mutation.afterContent
  )
    return;
  const files = pending.get(toolCallId) ?? [];
  files.push(mutation);
  pending.set(toolCallId, files);
  recordTurnFileChange(runtime.currentTurnFileChanges, { ...mutation, messageId, toolName });
  if (mutation.checkpointMissing) {
    const entry = runtime.currentTurnFileChanges.get(`${messageId}\0${mutation.path}`);
    if (entry) entry.checkpointMissing = true;
  }
}

export function registerToolFileChanges(
  runtime: AgentRuntimeInternal,
  messageId: string,
  results: ToolExecutionResult[],
  pending: PendingFileCheckpoints = new Map(),
): PendingFileCheckpoints {
  for (const result of results) {
    // 批次事件保存前已登记的结果不重复累计；流式结果仍由同一入口补齐。
    if (pending.has(result.toolCallId)) continue;
    const files = fileMutationCheckpointFiles(result);
    pending.set(result.toolCallId, files);
    for (const file of files)
      recordTurnFileChange(runtime.currentTurnFileChanges, {
        ...file,
        messageId,
        toolName: result.toolName,
      });
  }
  return pending;
}

export function markPendingFileCheckpointsMissing(
  runtime: AgentRuntimeInternal,
  messageId: string,
  pending: PendingFileCheckpoints,
): void {
  // 批次事件或 tool part 保存失败会跳过 checkpoint，已写盘路径不能从收尾证明消失。
  for (const files of pending.values())
    for (const file of files) {
      const entry = runtime.currentTurnFileChanges.get(`${messageId}\0${file.path}`);
      if (entry) entry.checkpointMissing = true;
    }
}

export async function settleToolResults(
  this: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  options: {
    registeredCheckpoints?: PendingFileCheckpoints;
    assistantMessageId: MessageId;
    modelTraceContext: TraceContext;
    results: ToolExecutionResult[];
    toolParts: ReadonlyMap<string, ToolResultPart>;
    toolCallById: ReadonlyMap<string, ToolCall>;
    streamedResultsById: ReadonlyMap<ToolCallId, StreamedToolExecutionResult>;
  },
): Promise<void> {
  const { toolParts, toolCallById, streamedResultsById } = options;
  // 已执行的文件变更不因回执损坏而消失；未完成结算的 checkpoint 在 finally 标为缺失。
  const pendingCheckpoints = registerToolFileChanges(
    this,
    String(state.userMessageId),
    options.results,
    options.registeredCheckpoints,
  );
  try {
    const batchEntries = toolBatchModelEntries(options.results, { registry: this.registry, toolCallById });
    const results = batchEntries.acceptedResults;
    // 根因：工具调用已进入历史，但旧逻辑在异步保存之后逐项加入结果；中途失败会
    // 留下缺失结果的调用。整批真实结果必须在任何异步收尾之前同步进入两份模型历史。
    // 这只保证当前进程历史完整，恢复锚点仍以各项持久化成功为前提。
    commitTurnRequestEntries(this, state.turnRequestState, batchEntries.toolResults);
    for (const result of results) {
      recordBrowserTurnToolResult({
        output: result.output,
        sessionId: this.sessionId,
        toolName: result.toolName,
        turnId: state.turnId,
      });
    }
    // 结果已进入历史后同步打能力标签，下一次模型请求就带上（session-features 只读结果）。
    recordSessionFeaturesFromToolResults.call(this, results, options.modelTraceContext);
    // 跨 CLI 发布涉及权限和文件 IO，不能把异步等待放到工具结果成对提交之前。
    // 结算等待本批元数据发布，不等待对端 steer；异常由 file-touch 边界隔离。
    await noteFileTouchConflicts(this, results, toolCallById, state);
    await emitNestedModelUsageEvents(this, {
      events: state.events,
      results,
      traceContext: options.modelTraceContext,
    });
    // 批次投影已经按注册工具预算生成唯一回执。重新从 output 序列化会绕过该预算，
    // 导致 live 拒收的正文在冷恢复时重新进入上下文；执行事实和 UI 错误仍取原结果。
    // acceptedResults 与 toolResults 在同一入口逐项产生，状态机和持久化不再遍历原始重复投递。
    for (const [index, toolResult] of results.entries()) {
      state.turnMachine = new TurnMachineImpl(
        state.turnMachine.completeTool(toolResult.toolCallId as ToolCallId, {
          success: toolResult.success,
          content: batchEntries.toolResults[index]!.message.content,
        }),
      );
    }
    const completeBatch = results.length === toolCallById.size;
    if (completeBatch) state.turnMachine = new TurnMachineImpl(state.turnMachine.aggregateResults());
    this.logger?.debug("Tools executed", {
      resultCount: results.length,
      results: results.map((r) => ({ toolName: r.toolName, success: r.success })),
    });

    this.logger?.debug("Injecting tool results", { resultCount: results.length });
    let deferredCheckpointCancellation: unknown;
    for (const [index, result] of results.entries()) {
      await recordToolUsageFromResult(this, result, options.modelTraceContext);
      const modelContent = batchEntries.toolResults[index]!.message.content;
      const content = typeof modelContent === "string" ? modelContent : modelMessageContentToText(modelContent);
      const projectedResultToolName = projectToolNameForNonEmptyBoundary(result.toolName);
      const persisted = toolParts.get(result.toolCallId);
      const toolCall = toolCallById.get(result.toolCallId);
      if (persisted) {
        const mediaPersistence = result.success
          ? await persistToolResultMediaAttachments({
              artifactStore: this.artifactStore,
              assistantMessageId: options.assistantMessageId,
              content: modelContent,
              sessionId: this.sessionId,
              sessionStore: this.sessionStore,
              toolCallId: result.toolCallId,
              toolName: result.toolName,
              traceContext: options.modelTraceContext,
              turnId: state.turnId,
            })
          : undefined;
        await this.persistPart(
          {
            id: persisted.partID,
            sessionID: this.sessionId,
            messageID: options.assistantMessageId,
            type: "tool",
            callID: result.toolCallId,
            ...(toolCall?.blockIndex !== undefined ? { blockIndex: toolCall.blockIndex } : {}),
            tool: projectedResultToolName.toolName,
            metadata: {
              ...projectedResultToolName.metadata,
              ...(toolCall?.modelCallWrapper
                ? { modelCallWrapper: toolCall.modelCallWrapper }
                : {}),
              ...providerReplayPartMetadata(toolCall?.providerReplay),
              // 修复原因：子代理身份与后台启动事实原来只在模型可见文本里（agentId 行、output_file 行、
              // 启动回执前缀），冷加载、子会话目录与崩溃对账只能用正则从文本里找，error 状态的 part
              // 还找不到；这里写成结构化字段（agentId / childSessionId / background / outputFile），读的一侧直接用。
              ...result.subagent,
            },
            state: result.success
              ? {
                  status: "completed",
                  input: persisted.input,
                  output: content,
                  title: projectedResultToolName.toolName,
                  metadata: {
                    // 兼容执行器仅在 serialization 中提供结构化工具引用时，冷恢复也要保留该投影。
                    ...completedToolPartMetadata({ ...result, modelContent }),
                    ...(mediaPersistence
                      ? { modelContentLayout: mediaPersistence.modelContentLayout }
                      : {}),
                  },
                  time: {
                    start: result.startedAt.getTime(),
                    end: result.completedAt.getTime(),
                  },
                  ...(mediaPersistence ? { attachments: mediaPersistence.attachments } : {}),
                }
              : {
                  status: "error",
                  input: persisted.input,
                  error: result.error?.message ?? content,
                  // 修复原因：state.error 面向 UI / 日志，可能比模型实际收到的
                  // modelContent 更笼统；仅附加保存 string 内容供冷恢复精确重放。
                  metadata: {
                    ...mcpToolPartMetadata(
                      // 修复原因（2026-12-28）：空名没有 MCP 身份，持久化不能再次查询注册表。
                      isEmptyToolName(result.toolName)
                        ? undefined
                        : this.registry.getMetadata(result.toolName)?.mcpPresentation,
                    ),
                    ...(typeof modelContent === "string" &&
                    (result.modelContent !== undefined || modelContent !== result.error?.message)
                      ? { modelContent }
                      : {}),
                  },
                  time: {
                    start: result.startedAt.getTime(),
                    end: result.completedAt.getTime(),
                  },
                },
          },
          options.modelTraceContext,
        );
      }
      this.logger?.debug("addToolResult", {
        toolCallId: result.toolCallId,
        toolName: result.toolName,
        success: result.success,
        contentLength: content.length,
      });
      try {
        // 修复原因：checkpoint 是 tool result 闭合后的附加操作。Stop 若在这里
        // 触发，必须先完成所有 sibling 的持久化收尾，不能提前进入 reminder flush。
        await this.emitFileMutationCheckpoint({
          abortSignal: state.turnAbortSignal,
          events: state.events,
          messageId: state.userMessageId,
          result,
          toolMessageId: options.assistantMessageId,
          traceContext: options.modelTraceContext,
        });
      } catch (error) {
        if (!isTurnCancellationError(error, state.turnAbortSignal)) throw error;
        deferredCheckpointCancellation ??= error;
        continue;
      } finally {
        // checkpoint 自身的失败已标记缺口；这里仅移除已走完该收尾阶段的结果。
        pendingCheckpoints.delete(result.toolCallId);
      }
      if (toolCall) {
        const resultPartId = persisted?.partID;
        const recoveryAnchorId = createStreamRecoveryAnchorId(
          options.assistantMessageId,
          result.toolCallId as ToolCallId,
        );
        await emitStreamRecoveryAnchor(this, state.events, options.modelTraceContext, {
          assistantMessageId: options.assistantMessageId,
          toolCallId: result.toolCallId as ToolCallId,
          toolName: projectedResultToolName.toolName,
          success: result.success,
          resultPartId,
          committedAt: result.completedAt,
        });
        await emitStreamingToolLedgerUpdate(this, state.events, options.modelTraceContext, {
          assistantMessageId: options.assistantMessageId,
          toolCall,
          status: "tool_result_committed",
          executionTiming: streamedResultsById.has(result.toolCallId as ToolCallId)
            ? "during_stream"
            : "end_of_stream",
          input: persisted?.input,
          startedAt: result.startedAt,
          committedAt: result.completedAt,
          resultPartId,
          recoveryAnchorId,
        });
      }
      await enqueueFollowUpUserInputFromToolResult.call(
        this,
        state,
        result,
        options.modelTraceContext,
      );
    }

    // 工具 Hook 的附加上下文与工具声明的批次提示（例如 Read 部分视图提示）紧跟在这批 tool result 之后
    // （顺序见 toolBatchModelEntries）。持久化后进入历史，resume 后位置不变。
    // 它们属于这批结果，Stop 打断 checkpoint 时也先写入再抛出：结果 → 附件 → 中断标记。
    // 先抛出会丢附件：tool result 已在历史里，模型之后只看到被截断的正文。
    await persistAnnouncements(
      this,
      state.turnRequestState,
      batchEntries.attachments,
      options.modelTraceContext,
    );
    if (deferredCheckpointCancellation) {
      throw deferredCheckpointCancellation;
    }
    // 不能提前抛错丢掉其他真实回执，也不能让未闭合的声明进入下一次模型请求。
    if (!completeBatch) {
      throw new Error(`Incomplete tool result batch: matched ${results.length} of ${toolCallById.size} calls`);
    }
  } finally {
    markPendingFileCheckpointsMissing(this, String(state.userMessageId), pendingCheckpoints);
  }
}

async function enqueueFollowUpUserInputFromToolResult(
  this: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  result: ToolExecutionResult,
  traceContext: TraceContext,
): Promise<void> {
  const followUp = result.followUpUserInput;
  if (!followUp) return;

  const input = followUp.input.trim();
  if (!input) return;

  const steerResult = await this.steerTurn({
    delivery: "guide",
    expectedTurnId: state.activeTurn?.turnId,
    input,
    source: followUp.reasonSource,
    traceContext,
  });

  if (steerResult.kind === "queued") {
    this.logger?.debug("Queued follow-up user input from tool result", {
      ...traceContextToLogContext(traceContext),
      event: "tool.follow_up_user_input.queued",
      module: "core.runtime",
      pendingInputId: steerResult.pendingInputId,
      reasonSource: followUp.reasonSource,
      status: "waiting",
      toolCallId: result.toolCallId,
      toolName: result.toolName,
    });
    return;
  }

  // 修复原因：ExitPlanMode 审批反馈必须升级成真实 user message；
  // 如果这里被拒绝，说明 active turn 状态异常或输入超过 steer 限制，不能静默吞掉。
  this.logger?.warn("Failed to queue follow-up user input from tool result", {
    ...traceContextToLogContext(traceContext),
    activeTurnId: steerResult.activeTurnId,
    event: "tool.follow_up_user_input.rejected",
    module: "core.runtime",
    reason: steerResult.reason,
    reasonSource: followUp.reasonSource,
    status: "failed",
    toolCallId: result.toolCallId,
    toolName: result.toolName,
  });
}

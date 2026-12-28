import {
  CoreErrorType,
  createCoreError,
  createRootTraceContext,
  traceContextToLogContext,
} from "@zcode/contracts";
import type { ToolSchedule } from "../scheduler.js";
import type { ExecutableToolCall, ToolBatchEvent, ToolExecutionResult } from "../types.js";
import { normalizeToolConcurrency } from "../concurrency-policy.js";
import { createErrorResult } from "./errors.js";
import {
  createToolLeaseAcquirer,
  independentGroupKeys,
  planWorkers,
  ToolCallAdmission,
  type BatchLane,
} from "./concurrency.js";
import { emitToolCallError } from "./events.js";
import { runToolCallWithTelemetry } from "./telemetry.js";
import type { ToolBatchExecuteOptions, ToolExecuteOptions, ToolExecutorDeps } from "./types.js";

const TOOL_CANCELLED_AFTER_TURN_STOP =
  "Tool cancelled because a previous tool result requested a turn stop.";
const TOOL_CANCELLED_BY_ADMISSION =
  "Tool cancelled before execution because its concurrency admission was cancelled.";

type ExecuteToolCall = (
  toolCall: ExecutableToolCall,
  options: ToolExecuteOptions | undefined,
  admission: ToolCallAdmission,
) => Promise<ToolExecutionResult>;

// 流式单调用共享同一对信号，复用组合信号才能让两层队列合用一个取消监听。
const turnSignals = new WeakMap<AbortSignal, WeakMap<AbortSignal, AbortSignal>>();

function executionSignal(turn?: AbortSignal, shutdown?: AbortSignal): AbortSignal | undefined {
  if (!turn || !shutdown || turn === shutdown) return turn ?? shutdown;
  let turns = turnSignals.get(shutdown);
  if (!turns) {
    turns = new WeakMap();
    turnSignals.set(shutdown, turns);
  }
  let combined = turns.get(turn);
  if (!combined) {
    combined = AbortSignal.any([turn, shutdown]);
    turns.set(turn, combined);
  }
  return combined;
}

export async function executeToolBatch(
  deps: ToolExecutorDeps,
  executeOne: ExecuteToolCall,
  toolCalls: ExecutableToolCall[],
  options?: ToolBatchExecuteOptions,
): Promise<ToolExecutionResult[]> {
  const results = new Array<ToolExecutionResult>(toolCalls.length);
  const signal = executionSignal(options?.signal, deps.runtimeShutdownSignal);
  const executionOptions = signal === options?.signal ? options : { ...options, signal };
  // shutdown 之后身份和注册表可能已经失效。未派发的组仍要补完整取消结果，不应再查工作区。
  if (toolCalls.length === 0 || signal?.aborted) return settleCancelled();
  const failed = new AbortController();
  const admission = toolCalls.length <= 1 ? signal : signal
    ? AbortSignal.any([signal, failed.signal])
    : failed.signal;
  const workers = planWorkers(deps, toolCalls, options);
  // runtime 在调用参数中传递本轮模型，不能只读构造时的 deps.model 或按 executor 分摊预算。
  const ownerLimit = normalizeToolConcurrency(deps.maxConcurrency);
  const acquire = createToolLeaseAcquirer(deps, options?.model, options?.maxConcurrency);
  let firstFailure: unknown;

  async function run(lane: BatchLane): Promise<void> {
    while (!admission?.aborted && lane.next < lane.jobs.length) {
      const { index, resource } = lane.jobs[lane.next++];
      let ticket: ToolCallAdmission | undefined;
      try {
        const lease = await acquire(resource, admission);
        ticket = new ToolCallAdmission(ownerLimit, acquire, resource, lease, admission);
        // 发放和 await 恢复之间也能发生取消；此时只还槽，不得调用 handler。
        if (admission?.aborted) return;
        results[index] = await executeOne(toolCalls[index], executionOptions, ticket);
      } catch (error) {
        if (!ticket && admission?.aborted) return;
        // 必须在归还槽位之前撤走同批等待者。失败信号只用于准入，不能取消已在写入的
        // sibling，也不能把普通 success:false 结果当作导致整组失败的异常。
        if (!failed.signal.aborted) {
          firstFailure = error;
          failed.abort();
        }
        throw error;
      } finally {
        ticket?.release();
      }
    }
  }

  const settled = await Promise.allSettled(workers.map(run));
  if (failed.signal.aborted) throw firstFailure;
  const rejected = settled.find((worker) => worker.status === "rejected");
  if (rejected?.status === "rejected") throw rejected.reason;
  return admission?.aborted ? settleCancelled() : results;

  async function settleCancelled(): Promise<ToolExecutionResult[]> {
    // 已发放、等待中和还没提交的调用只补未结算位置，保留真实返回及原输入顺序。
    for (const [index, tool] of toolCalls.entries()) {
      results[index] ??= await cancelAdmission(deps, tool, executionOptions);
    }
    return results;
  }
}

function cancelAdmission(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  options?: ToolExecuteOptions,
): Promise<ToolExecutionResult> {
  // 修复原因（2026-12-28）：未准入的调用绕过 call-runner，原来连取消 span 也一起跳过了。
  // 仅在补位时开作用域；发布成功后收口，发布抛错则由同一作用域按合并信号收口并原样抛出。
  return runToolCallWithTelemetry(deps, toolCall.id, undefined, options?.signal, async (telemetry) => {
    const result = createErrorResult(
      toolCall,
      createCoreError(CoreErrorType.ToolCancelled, TOOL_CANCELLED_BY_ADMISSION, {
        context: { toolCallId: toolCall.id, toolName: toolCall.name },
        recoverable: true,
      }),
    );
    const trace = options?.traceContext ?? deps.traceContext ??
      createRootTraceContext({ sessionId: deps.sessionId, turnId: deps.turnId });
    await emitToolCallError(deps, result.toolCallId, trace, trace.turnId ?? deps.turnId, result.error);
    telemetry?.finishCancelled("abort_signal");
    return result;
  });
}

export async function* executeToolSchedule(
  deps: ToolExecutorDeps,
  executeBatch: (
    toolCalls: ExecutableToolCall[],
    options?: ToolBatchExecuteOptions,
  ) => Promise<ToolExecutionResult[]>,
  toolCalls: ExecutableToolCall[],
  schedule: ToolSchedule,
  options?: ToolBatchExecuteOptions,
): AsyncGenerator<ToolBatchEvent, ToolExecutionResult[], void> {
  const toolMap = new Map(toolCalls.map((tc) => [tc.id, tc]));
  const allResults: ToolExecutionResult[] = [];
  const maxConcurrency = options?.maxConcurrency ?? deps.maxConcurrency;
  const groups = schedule.parallelGroups;
  const items = groups.length > 1 ? new Map(schedule.items.map((item) => [item.toolCallId, item])) : undefined;
  const cancelled = () => options?.signal?.aborted || deps.runtimeShutdownSignal?.aborted;

  for (let groupIndex = 0; groupIndex < groups.length; groupIndex++) {
    const firstIndex = groupIndex;
    const batch: ExecutableToolCall[] = [];
    const sizes: number[] = [];
    const used = new Set<string>();
    // 没拿票前先完成所有 batch_start 回调。消费方若写 running 失败，不能留下悬空的在飞批次。
    for (let index = firstIndex; index < groups.length; index++) {
      const group = groups[index];
      const keys = !cancelled() && (index !== firstIndex || index + 1 < groups.length)
        ? independentGroupKeys(group, items, toolMap, deps)
        : undefined;
      if (index !== firstIndex && (!keys || [...keys].some((key) => used.has(key)))) break;
      groupIndex = index;
      const offset = batch.length;
      for (const id of group) {
        const tool = toolMap.get(id);
        if (tool) batch.push(tool);
      }
      sizes.push(batch.length - offset);
      if (batch.length > offset && !cancelled()) {
        yield { type: "batch_start", parallelGroupIndex: index, toolCallIds: group };
      }
      if (!keys || cancelled()) break;
      for (const key of keys) used.add(key);
    }
    if (batch.length === 0) continue;

    // 共享同一批次窄额度、撤队信号与在飞结算。按原计划切回各组，不能按完成顺序交付。
    const groupResults = await executeBatch(batch, { ...options, maxConcurrency });
    let offset = 0;
    for (const [index, size] of sizes.entries()) {
      if (size === 0) continue;
      const results = sizes.length === 1 ? groupResults : groupResults.slice(offset, offset + size);
      offset += size;
      for (const result of results) allResults.push(result);
      yield { type: "batch_complete", parallelGroupIndex: firstIndex + index, results };
    }

    const shouldStopTurn = groupResults.some(
      (result) => result.turnControl?.stopTurnAfterResult === true,
    );
    if (shouldStopTurn) {
      const skippedTools = schedule.parallelGroups
        .slice(groupIndex + 1)
        .flat()
        .map((id) => toolMap.get(id))
        .filter((toolCall): toolCall is ExecutableToolCall => toolCall !== undefined);
      const eventTraceContext =
        options?.traceContext ??
        deps.traceContext ??
        createRootTraceContext({ sessionId: deps.sessionId, turnId: deps.turnId });
      const turnId = eventTraceContext.turnId ?? deps.turnId;

      for (const toolCall of skippedTools) {
        const result = createErrorResult(
          toolCall,
          createCoreError(CoreErrorType.ToolCancelled, TOOL_CANCELLED_AFTER_TURN_STOP, {
            context: { toolCallId: toolCall.id, toolName: toolCall.name },
            recoverable: true,
          }),
        );
        allResults.push(result);
        await emitToolCallError(deps, result.toolCallId, eventTraceContext, turnId, result.error);
        deps.logger?.warn("Tool call cancelled after turn stop", {
          ...traceContextToLogContext(eventTraceContext),
          event: "tool.call.cancelled_after_turn_stop",
          module: "core.tool.executor",
          status: "cancelled",
          toolCallId: result.toolCallId,
          toolName: result.toolName,
        });
      }

      break;
    }

    // 业务失败不是终态指令；下个窗口仍由原计划、权限和取消信号决定是否执行。
  }

  return allResults;
}

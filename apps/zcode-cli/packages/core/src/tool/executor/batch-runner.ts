import {
  CoreErrorType,
  DEFERRED_TOOL_CALL_NAME,
  createCoreError,
  createRootTraceContext,
  traceContextToLogContext,
} from "@zcode/contracts";
import { resolveDeferredToolCall } from "../deferred-call.js";
import type { ToolSchedule } from "../scheduler.js";
import type { ExecutableToolCall, ToolBatchEvent, ToolEntry, ToolExecutionResult } from "../types.js";
import {
  normalizeToolConcurrency,
  resolveToolConcurrencyResource,
  type ToolConcurrencyResource,
} from "../concurrency-policy.js";
import { createErrorResult } from "./errors.js";
import { createToolLeaseAcquirer, type AcquireToolLease, type ToolConcurrencyLease } from "./concurrency.js";
import { emitToolCallError } from "./events.js";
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

function resourceFor(
  tool: ExecutableToolCall,
  entry: ToolEntry | undefined,
  ownerLimit: number,
): ToolConcurrencyResource {
  const metadata = entry?.metadata;
  return resolveToolConcurrencyResource(
    {
      toolCallId: tool.id,
      // 同一工具的别名不能分别开桶。未注册时保留原名，晚到 entry 在执行前重新核对。
      toolName: metadata?.name ?? tool.name,
      readOnly: metadata?.readOnly,
      destructive: metadata?.destructive,
      concurrentSafe: metadata?.concurrentSafe,
      sideEffectScope: entry?.permission?.sideEffectScope ?? metadata?.sideEffectScope,
    },
    ownerLimit,
  );
}

/** 每次调用只持有一张票；在飞数量、FIFO 和背压始终由同一个 coordinator 管理。 */
export class ToolCallAdmission {
  private handlerRunning = false;
  private settled = false;

  constructor(
    private readonly ownerLimit: number,
    private readonly acquire: AcquireToolLease,
    private resource: ToolConcurrencyResource,
    private lease: ToolConcurrencyLease,
    private readonly admissionSignal?: AbortSignal,
  ) {}

  async useEntry(tool: ExecutableToolCall, entry: ToolEntry, signal?: AbortSignal): Promise<boolean> {
    const actual = resourceFor(tool, entry, this.ownerLimit);
    if (actual.key === this.resource.key && actual.capacity === this.resource.capacity &&
      actual.isolation === this.resource.isolation) {
      return !signal?.aborted;
    }
    // 同名工具也可能从本地控制槽切到共享预算。先退整票再排队，沿用本批工作区和实际模型。
    this.lease.release();
    const waiting = signal && this.admissionSignal && signal !== this.admissionSignal
      ? AbortSignal.any([signal, this.admissionSignal])
      : signal ?? this.admissionSignal;
    try {
      this.lease = await this.acquire(actual, waiting);
      this.resource = actual;
      return !waiting?.aborted;
    } catch (error) {
      if (waiting?.aborted) return false;
      throw error;
    }
  }

  guard(handler: ToolEntry["handler"]): ToolEntry["handler"] {
    return async (input, context) => {
      // executeWithTimeout 能先返回取消/超时结果，不能把它误当成底层 handler 已经退出。
      this.handlerRunning = true;
      try {
        return await handler(input, context);
      } finally {
        this.handlerRunning = false;
        if (this.settled) this.lease.release();
      }
    };
  }

  release(): void {
    this.settled = true;
    if (!this.handlerRunning) this.lease.release();
  }
}

interface BatchLane {
  jobs: { index: number; resource: ToolConcurrencyResource }[];
  next: number;
  workers: number;
}

function planWorkers(
  deps: ToolExecutorDeps,
  calls: ExecutableToolCall[],
  options?: ToolBatchExecuteOptions,
): BatchLane[] {
  const ownerLimit = normalizeToolConcurrency(deps.maxConcurrency);
  const width = normalizeToolConcurrency(options?.maxConcurrency, ownerLimit);
  const lanes = new Map<string, BatchLane>();
  const workers: BatchLane[] = [];
  // 只为每个资源的可用宽度建执行链，不为整个批次预建等待 Promise。实际调用仍走
  // call-runner 的原始校验，不能只从包装入参读取一个未经请求目录验证的目标名。
  for (const [index, tool] of calls.entries()) {
    const target = tool.name === DEFERRED_TOOL_CALL_NAME
      ? resolveDeferredToolCall(tool, options?.toolSearch, deps.registry).call
      : tool;
    const resource = resourceFor(target, deps.registry?.get?.(target.name), ownerLimit);
    // 显式收窄时叶子工具共用派发宽度，不能每个 key 再开一组 worker，也不能把批次
    // 宽度当成共享模型的上限。父调用、等待和控制工具须独立派发，否则会挡住子任务。
    const narrowed = width < ownerLimit && resource.isolation !== "executor";
    const laneKey = narrowed ? "batch" : resource.key;
    let lane = lanes.get(laneKey);
    if (!lane) {
      lane = { jobs: [], next: 0, workers: 0 };
      lanes.set(laneKey, lane);
    }
    // 同一 key 下仍可混有独占和普通工具，不能将首项容量沿用给后续调用。
    lane.jobs.push({ index, resource });
    const mixed = narrowed && lane.jobs[0].resource.key !== resource.key;
    const needed = Math.min(lane.jobs.length, width, mixed ? width : resource.capacity);
    while (lane.workers < needed) {
      workers.push(lane);
      lane.workers++;
    }
  }
  return workers;
}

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
  const failed = new AbortController();
  const signal = executionSignal(options?.signal, deps.runtimeShutdownSignal);
  const executionOptions = signal === options?.signal ? options : { ...options, signal };
  const admission = toolCalls.length <= 1 ? signal : signal
    ? AbortSignal.any([signal, failed.signal])
    : failed.signal;
  const workers = admission?.aborted ? [] : planWorkers(deps, toolCalls, options);
  // runtime 在调用参数中传递本轮模型，不能只读构造时的 deps.model 或按 executor 分摊预算。
  const ownerLimit = normalizeToolConcurrency(deps.maxConcurrency);
  const acquire = createToolLeaseAcquirer(deps, options?.model);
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
  if (admission?.aborted) {
    // 已发放、等待中和还没提交的调用只补未结算位置，保留真实返回及原输入顺序。
    for (const [index, tool] of toolCalls.entries()) {
      results[index] ??= await cancelAdmission(deps, tool, options);
    }
  }
  return results;
}

async function cancelAdmission(
  deps: ToolExecutorDeps,
  toolCall: ExecutableToolCall,
  options?: ToolBatchExecuteOptions,
): Promise<ToolExecutionResult> {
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
  return result;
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

  for (let groupIndex = 0; groupIndex < schedule.parallelGroups.length; groupIndex++) {
    const group = schedule.parallelGroups[groupIndex];
    const groupTools = group
      .map((id) => toolMap.get(id))
      .filter((tc): tc is ExecutableToolCall => tc !== undefined);

    if (groupTools.length === 0) continue;

    // runtime 会在 batch_start 处写入 running；已经取消的组只补结果，不投影为开始。
    if (!options?.signal?.aborted && !deps.runtimeShutdownSignal?.aborted) {
      yield { type: "batch_start", parallelGroupIndex: groupIndex, toolCallIds: group };
    }

    const groupResults = await executeBatch(groupTools, { ...options, maxConcurrency });
    allResults.push(...groupResults);

    yield { type: "batch_complete", parallelGroupIndex: groupIndex, results: groupResults };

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

    // 旧策略会在前序非 concurrentSafe 工具失败后，跳过所有后续调度组。
    // 连续 subagent 场景里，TodoWrite 这类本地失败会误截断后续 Agent；现在改为继续按
    // parallelGroups 顺序执行，后续工具由自己的权限、取消信号和 handler 决定结果。
  }

  return allResults;
}

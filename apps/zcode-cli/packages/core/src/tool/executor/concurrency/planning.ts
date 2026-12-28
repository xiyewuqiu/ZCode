import { DEFERRED_TOOL_CALL_NAME, type ToolCallId } from "@zcode/contracts";
import { resolveDeferredToolCall } from "../../deferred-call.js";
import type { ToolSchedule, ToolScheduleItem } from "../../scheduler.js";
import type { ExecutableToolCall, ToolEntry } from "../../types.js";
import {
  normalizeToolConcurrency,
  resolveToolConcurrencyResource,
  type ToolConcurrencyResource,
} from "../../concurrency-policy.js";
import { isEmptyToolName } from "../live-entry-resolution.js";
import type { ToolBatchExecuteOptions, ToolExecutorDeps } from "../types.js";

// 修复原因（2026-12-28）：并发规划先于 runner，空名若在这里查表就能误借真实工具的资源声明。
// 单批与跨组探测共用执行入口的空名判定，保留原调用给 registry-miss 生成配对错误。
function planningEntry(deps: ToolExecutorDeps, name: string): ToolEntry | undefined {
  return isEmptyToolName(name) ? undefined : deps.registry?.get?.(name);
}

export function resourceFor(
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

export interface BatchLane {
  jobs: { index: number; resource: ToolConcurrencyResource }[];
  next: number;
  workers: number;
}

export function planWorkers(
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
    const resource = resourceFor(target, planningEntry(deps, target.name), ownerLimit);
    // 收窄的是实际在飞叶子数，不能把不同资源塞进同一 worker 队列：等写锁时会饿死可用的读槽。
    // 每条泳道只提交自己的有限窗口，跨资源的本批额度与共享资源由 coordinator 一起发放。
    let lane = lanes.get(resource.key);
    if (!lane) {
      lane = { jobs: [], next: 0, workers: 0 };
      lanes.set(resource.key, lane);
    }
    // 同一 key 下仍可混有独占和普通工具，不能将首项容量沿用给后续调用。
    lane.jobs.push({ index, resource });
    const needed = Math.min(lane.jobs.length, width, resource.capacity);
    while (lane.workers < needed) {
      workers.push(lane);
      lane.workers++;
    }
  }
  return workers;
}

// scheduler 的宽度切片不是资源依赖。只合用相邻、明确独立的只读组的派发窗口；
// 旧计划、动态工具、写入、终态、任一依赖或重复资源都保留原屏障。不能用计划替代实际准入。
export function independentGroupKeys(
  group: ToolSchedule["parallelGroups"][number],
  items: ReadonlyMap<ToolCallId, ToolScheduleItem> | undefined,
  toolMap: ReadonlyMap<string, ExecutableToolCall>,
  deps: ToolExecutorDeps,
): Set<string> | undefined {
  const keys = new Set<string>();
  for (const id of group) {
    const item = items?.get(id);
    const call = toolMap.get(id);
    if (!call || !item?.resourceKey || !item.canRunParallel || item.dependencies.length ||
        !item.concurrentSafe || item.destructive) return undefined;
    const entry = planningEntry(deps, call.name);
    const metadata = entry?.metadata;
    if (!entry || !metadata?.readOnly || !metadata.concurrentSafe || metadata.destructive ||
        entry.resolveForExecution || metadata.stopTurnOnSuccess || metadata.needsApproval ||
        entry.permission?.needsApproval || entry.requiresUserInteraction || metadata.requiresUserInteraction) {
      return undefined;
    }
    const scope = entry.permission?.sideEffectScope ?? metadata.sideEffectScope;
    if (scope !== "none" && scope !== "network") return undefined;
    const actual = resourceFor(call, entry, deps.maxConcurrency);
    if (actual.key !== item.resourceKey || actual.isolation) return undefined;
    keys.add(actual.key);
  }
  return keys;
}

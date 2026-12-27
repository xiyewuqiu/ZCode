import { PLAN_TASK_STATUSES, PlanValidationError, type PlanDocument, type PlanTask, type PlanValidationIssue } from "./types.js";

const validKey = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.trim() === value;

/** 兼容旧 v1 回执；旧手工证据不凭当前版本伪造历史完成时间。 */
export function completionVersion(task: PlanTask): number | undefined {
  return task.completedVersion ?? (task.status === "completed" && task.dispatch ? task.dispatch.version + 1 : undefined);
}

export interface PlanGraph {
  readonly plan: PlanDocument;
  readonly nodes: ReadonlyMap<string, PlanTask>;
  readonly dependencies: ReadonlyMap<string, readonly string[]>;
  readonly dependents: ReadonlyMap<string, readonly string[]>;
  readonly laneOwners: ReadonlyMap<string, string>;
  readonly taskOrder: readonly string[];
  readonly order: readonly string[];
}

/**
 * 校验、ready 和认领共用一个构图入口。不能等到打印拓扑时才查环，否则独立的根会让
 * 一个局部有环的计划也能派发；重复 ID 也不能被 Map.set 静默覆盖。
 */
export function buildPlanGraph(plan: PlanDocument): PlanGraph {
  const nodes = new Map<string, PlanTask>();
  const dependencies = new Map<string, readonly string[]>();
  const dependents = new Map<string, string[]>();
  const laneOwners = new Map<string, string>();
  const taskOrder: string[] = [];
  const issues: PlanValidationIssue[] = [];
  if (!Array.isArray(plan.tasks) || !plan.tasks.length) {
    throw new PlanValidationError([{ code: "invalid_field", path: "/tasks", message: "Expected at least one task." }]);
  }
  for (const [index, task] of plan.tasks.entries()) {
    const path = `/tasks[${index}]`;
    if (!task || !validKey(task.id) || !Array.isArray(task.dependsOn) || !task.dependsOn.every(validKey) ||
        !PLAN_TASK_STATUSES.includes(task.status) || (task.lane !== undefined && !validKey(task.lane))) {
      issues.push({ code: "invalid_field", path, message: "Invalid task id, dependencies, lane or status." });
      continue;
    }
    if (nodes.has(task.id)) {
      issues.push({ code: "duplicate_task", path: `/tasks[${index}].id`, message: `Duplicate task: ${task.id}.` });
      continue;
    }
    // 失败或失联不代表副作用已停止。车道由快照推导，不建第二把锁，也不按文件顺序抢占。
    if (task.lane && (task.status === "claimed" || task.status === "failed" || task.status === "unknown")) {
      const owner = laneOwners.get(task.lane);
      if (owner) {
        issues.push({ code: "lane_conflict", path: `${path}.lane`, message: `Lane ${task.lane} already held by ${owner}.` });
      } else laneOwners.set(task.lane, task.id);
    }
    nodes.set(task.id, task);
    taskOrder.push(task.id);
    dependencies.set(task.id, [...task.dependsOn]);
    dependents.set(task.id, []);
  }
  if (issues.length) throw new PlanValidationError(issues);

  for (const [index, task] of plan.tasks.entries()) {
    const seen = new Set<string>();
    for (const id of task.dependsOn) {
      const children = dependents.get(id);
      const code = id === task.id ? "self_dependency" : !children ? "missing_dependency" :
        seen.has(id) ? "duplicate_dependency" : undefined;
      if (code) {
        issues.push({ code, path: `/tasks[${index}].dependsOn`, message: `${code}: ${id}.` });
        continue;
      }
      seen.add(id);
      children!.push(task.id);
    }
  }
  if (issues.length) throw new PlanValidationError(issues);
  const order = orderByLayer(taskOrder, dependencies, dependents);
  const graph = { plan, nodes, dependencies, dependents, taskOrder, order, laneOwners };
  for (const [index, task] of plan.tasks.entries()) {
    if (task.status !== "pending" && !dependenciesResolved(graph, task.id)) {
      issues.push({ code: "unresolved_dependency", path: `/tasks[${index}].dependsOn`,
        message: "Task started before its dependencies completed." });
    }
  }
  if (issues.length) throw new PlanValidationError(issues);
  return graph;
}

/** 不只看当前状态：后来补上的完成不能证明当时的检查点或派发已有可用输入。 */
export function dependenciesResolved(graph: PlanGraph, taskId: string): boolean {
  const task = graph.nodes.get(taskId);
  const dependencies = graph.dependencies.get(taskId);
  if (!task || !dependencies) return false;
  const firstRecord = task.checkpoint?.version ?? task.dispatch?.version ?? task.failure?.version ?? completionVersion(task);
  return dependencies.every((id) => {
    const parent = graph.nodes.get(id);
    if (parent?.status === "skipped") return true;
    if (parent?.status !== "completed") return false;
    const completed = completionVersion(parent);
    return firstRecord === undefined || completed === undefined || completed < firstRecord;
  });
}

export function taskAvailable(graph: PlanGraph, taskId: string): boolean {
  const lane = graph.nodes.get(taskId)?.lane;
  const owner = lane && graph.laneOwners.get(lane);
  return (!owner || owner === taskId) && dependenciesResolved(graph, taskId);
}

export function readyTaskIds(graph: PlanGraph): string[] {
  return graph.taskOrder.filter((id) => graph.nodes.get(id)?.status === "pending" && taskAvailable(graph, id));
}

export function topologicalOrder(graph: PlanGraph): string[] {
  return [...graph.order];
}

/** Kahn 分层而非递归 DFS；环中的节点没有拓扑位置，绝不能把它们补回可执行顺序。 */
function orderByLayer(
  taskOrder: readonly string[],
  dependencies: PlanGraph["dependencies"],
  dependents: PlanGraph["dependents"],
): string[] {
  const indegree = new Map<string, number>();
  const depth = new Map<string, number>();
  const queue: string[] = [];
  for (const id of taskOrder) {
    const count = dependencies.get(id)!.length;
    indegree.set(id, count);
    if (count === 0) queue.push(id);
  }
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const id = queue[cursor]!;
    for (const child of dependents.get(id)!) {
      const remaining = indegree.get(child)! - 1;
      indegree.set(child, remaining);
      depth.set(child, Math.max(depth.get(child) ?? 0, (depth.get(id) ?? 0) + 1));
      if (remaining === 0) queue.push(child);
    }
  }
  if (queue.length !== taskOrder.length) {
    throw new PlanValidationError([{ code: "cycle", path: "/tasks", message: "Dependency cycle detected." }]);
  }
  // 按文件顺序装桶；不同父节点释放子节点的顺序不能改变同层顺序。
  const layers: string[][] = [];
  for (const id of taskOrder) (layers[depth.get(id) ?? 0] ??= []).push(id);
  return layers.flat();
}

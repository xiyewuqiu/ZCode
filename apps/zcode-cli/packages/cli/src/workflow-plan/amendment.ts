import { isDeepStrictEqual } from "node:util";
import { PlanConflictError, type PlanAmendment, type PlanDocument, type PlanTask } from "./types.js";
import { invalid, isRecord, text, validatedPlan } from "./validation.js";

const DEFINITION_FIELDS = ["id", "title", "description", "dependsOn", "lane", "evidenceRequired"];
const PATCH_FIELDS = ["reason", "title", "objective", "addTasks", "updateTasks", "removeTaskIds"];

/** 创建与增补共用同一个入口，不能经 JSON 灌入认领、历史证据或运行回执。 */
export function pendingTask(input: unknown): PlanTask {
  if (!isRecord(input)) invalid("/tasks", "Expected a task definition.");
  const task = { dependsOn: [], status: "pending", evidence: [], ...input };
  if (!text(input.id) || !text(input.title) || task.status !== "pending" ||
      !Array.isArray(task.evidence) || task.evidence.length ||
      Object.keys(input).some((field) => ![...DEFINITION_FIELDS, "status", "evidence"].includes(field))) {
    invalid("/tasks", "New tasks must be pending definitions without a claim, results or evidence.");
  }
  // 依赖、可选字段与引用由合并后的 validatePlan 统一验证。
  return { ...task, id: input.id, title: input.title, status: "pending" };
}

export function parsePlanAmendment(value: unknown): PlanAmendment {
  if (!isRecord(value) || Object.keys(value).some((key) => !PATCH_FIELDS.includes(key)) || !text(value.reason)) {
    invalid("/patch", "Expected an amendment with a reason and only supported fields.");
  }
  for (const key of ["addTasks", "updateTasks", "removeTaskIds"]) {
    if (value[key] !== undefined && !Array.isArray(value[key])) invalid(`/${key}`, "Expected an array.");
  }
  if (Array.isArray(value.removeTaskIds) && !value.removeTaskIds.every(text)) invalid("/removeTaskIds", "Invalid task id.");
  if (Array.isArray(value.updateTasks)) {
    for (const update of value.updateTasks) {
      if (!isRecord(update) || !text(update.id) || Object.keys(update).some((key) => !DEFINITION_FIELDS.includes(key))) {
        invalid("/updateTasks", "Only task definition fields may be amended.");
      }
    }
  }
  return value as unknown as PlanAmendment;
}

/** Apply one atomic patch. The store already checked the caller's expected version under lock. */
export function applyPlanAmendment(plan: PlanDocument, input: PlanAmendment): PlanDocument {
  const patch = parsePlanAmendment(input);
  const { removeTaskIds = [], updateTasks = [], addTasks = [] } = patch;
  const existing = new Map(plan.tasks.map((task) => [task.id, task]));
  const operations = new Set<string>();
  const check = (id: string, adding: boolean) => {
    // Set.add 总返回 Set 自身，用其真假判断会放过重复操作和同一任务的删改冲突。
    if (operations.has(id) || (adding ? existing.has(id) : existing.get(id)?.status !== "pending")) {
      throw new PlanConflictError("task_conflict", {
        planId: plan.planId, operation: "amend", taskId: id,
        expectedVersion: plan.version, actualVersion: plan.version,
        message: `Duplicate operation, conflicting id or non-pending task: ${id}.`,
      });
    }
    operations.add(id);
  };
  for (const id of removeTaskIds) check(id, false);
  for (const { id } of updateTasks) check(id, false);
  const additions = addTasks.map(pendingTask);
  for (const { id } of additions) check(id, true);

  const removed = new Set(removeTaskIds);
  const updates = new Map(updateTasks.map((entry) => [entry.id, entry]));
  const tasks = plan.tasks.filter((task) => !removed.has(task.id)).map((task) => ({ ...task, ...updates.get(task.id) }));
  const next = validatedPlan({
    ...plan,
    ...(patch.title !== undefined ? { title: patch.title } : {}),
    ...(patch.objective !== undefined ? { objective: patch.objective } : {}),
    tasks: [...tasks, ...additions],
  });
  if (isDeepStrictEqual(next, plan)) invalid("/patch", "Amendment makes no changes.");
  return structuredClone(next);
}

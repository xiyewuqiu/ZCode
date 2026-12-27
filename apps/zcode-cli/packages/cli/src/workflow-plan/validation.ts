import { buildPlanGraph, completionVersion } from "./graph.js";
import {
  PLAN_EVIDENCE_KINDS,
  PLAN_SCHEMA,
  PLAN_SCHEMA_VERSION,
  PLAN_TASK_STATUSES,
  PlanValidationError,
  type PlanDocument,
  type PlanEvidence,
  type PlanTask,
  type PlanValidationIssue,
} from "./types.js";

export type PlanValidationResult =
  | { ok: true; plan: PlanDocument }
  | { ok: false; issues: PlanValidationIssue[] };

type Fields = Record<string, unknown>;
export const isRecord = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const text = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const timestamp = (value: unknown): boolean => text(value) && /^\d{4}-\d\d-\d\dT/.test(value) && Number.isFinite(Date.parse(value));
const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const only = (value: Fields, fields: string[]): boolean => Object.keys(value).every((key) => fields.includes(key));

export function validPlanId(id: unknown): id is string {
  // Windows 设备名、数据流和大小写不敏感的 .json 后缀不能作为计划身份。
  return text(id) && /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(id) && !id.endsWith(".") &&
    !/\.json$/i.test(id) && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(id);
}

export function invalid(path: string, message: string): never {
  throw new PlanValidationError([{ code: "invalid_field", path, message }]);
}

function checkEvidence(value: unknown, path: string, issues: PlanValidationIssue[]): value is PlanEvidence[] {
  if (!Array.isArray(value)) {
    issues.push({ code: "invalid_evidence", path, message: "Expected an evidence array." });
    return false;
  }
  const ids = new Set<string>();
  const before = issues.length;
  for (const [index, item] of value.entries()) {
    if (!isRecord(item) || !only(item, ["id", "kind", "value", "verified", "recordedAt", "summary"]) ||
        !text(item.id) || item.id !== item.id.trim() || ids.has(item.id) || !text(item.value) || !timestamp(item.recordedAt) ||
        !PLAN_EVIDENCE_KINDS.some((kind) => kind === item.kind) || typeof item.verified !== "boolean" ||
        (item.summary !== undefined && typeof item.summary !== "string") ||
        (item.verified && item.kind !== "file" && item.kind !== "workflow")) {
      issues.push({ code: "invalid_evidence", path: `${path}[${index}]`, message: "Malformed, duplicate or self-verified evidence." });
    } else ids.add(item.id);
  }
  return issues.length === before;
}

export function parsePlanEvidence(value: unknown): PlanEvidence[] {
  const issues: PlanValidationIssue[] = [];
  if (!checkEvidence(value, "/evidence", issues)) throw new PlanValidationError(issues);
  return value;
}

function validProgress(value: unknown, key: "summary" | "reason", version: number, claim?: unknown): boolean {
  if (!isRecord(value) || !text(value[key]) || !timestamp(value.recordedAt) ||
      !positive(value.version) || value.version > version) return false;
  if (key === "reason") return only(value, [key, "recordedAt", "version"]);
  const previous = value.fromActorId;
  return only(value, [key, "recordedAt", "version", "fromActorId"]) &&
    (previous === undefined || (text(previous) && previous === previous.trim() && isRecord(claim) &&
      previous !== claim.actorId && claim.claimedAt === value.recordedAt));
}

/**
 * 回执字段按状态收窄：否则伪造的 resumable、额外证据或倒序序号会看起来像合法完成。
 * 计划是唯一事实源，读取和写回必须使用同一组状态/证据不变量。
 */
function validDispatch(task: Fields, evidence: PlanEvidence[], version: number): boolean {
  const dispatch = task.dispatch;
  const workflow = evidence.filter((item) => item.kind === "workflow");
  if (dispatch === undefined) return task.status !== "unknown" && workflow.length === 0;
  if (!isRecord(dispatch) || !only(dispatch, ["id", "version", "runId", "sequence", "reportSequence", "resumable"]) ||
      !text(dispatch.id) || !positive(dispatch.version) || dispatch.version > version ||
      (dispatch.resumable !== undefined && typeof dispatch.resumable !== "boolean")) return false;
  if (task.status === "claimed") return only(dispatch, ["id", "version"]);
  if (dispatch.version >= version) return false;
  // 结算 CAS 只接受派发原版；失败/未知的版本不可能跳过任何一次并发改版。
  if ((task.status === "failed" || task.status === "unknown") &&
      (!isRecord(task.failure) || task.failure.version !== dispatch.version + 1)) return false;
  if (task.status === "unknown") return only(dispatch, ["id", "version", "runId"]) &&
    (dispatch.runId === undefined || text(dispatch.runId));
  if (!text(dispatch.runId) || !positive(dispatch.sequence)) return false;
  if (task.status === "failed") return only(dispatch, ["id", "version", "runId", "sequence", "resumable"]) &&
    dispatch.resumable !== undefined && dispatch.reportSequence === undefined;
  return task.status === "completed" && only(dispatch, ["id", "version", "runId", "sequence", "reportSequence"]) &&
    positive(dispatch.reportSequence) && dispatch.reportSequence < dispatch.sequence &&
    workflow.length === 1 && evidence.length === 1 && workflow[0]?.verified === true &&
    workflow[0].id === dispatch.id && workflow[0].value === dispatch.runId;
}

function validateTask(value: unknown, index: number, version: number, issues: PlanValidationIssue[]): value is PlanTask {
  const path = `/tasks[${index}]`;
  if (!isRecord(value) || !only(value, ["id", "title", "description", "dependsOn", "lane", "status", "evidenceRequired",
      "claim", "checkpoint", "failure", "dispatch", "evidence", "completedVersion"]) || !text(value.id) || !text(value.title) ||
      (value.description !== undefined && typeof value.description !== "string") ||
      (value.evidenceRequired !== undefined && typeof value.evidenceRequired !== "boolean") ||
      !Array.isArray(value.dependsOn) || !value.dependsOn.every(text) ||
      !PLAN_TASK_STATUSES.some((status) => status === value.status)) {
    issues.push({ code: "invalid_field", path, message: "Invalid task definition, dependencies or status." });
    return false;
  }
  const { status, claim, checkpoint, failure, evidence } = value;
  const started = status !== "pending" && status !== "skipped";
  const failed = status === "failed" || status === "unknown";
  if (started ? !isRecord(claim) || !only(claim, ["actorId", "claimedAt"]) || !text(claim.actorId) ||
      claim.actorId !== claim.actorId.trim() || !timestamp(claim.claimedAt) : claim !== undefined) {
    issues.push({ code: "invalid_claim", path: `${path}.claim`, message: "Claim does not match task status." });
  }
  if ((checkpoint !== undefined && (!started || !validProgress(checkpoint, "summary", version, claim))) ||
      (failed ? !validProgress(failure, "reason", version) : failure !== undefined)) {
    issues.push({ code: "invalid_field", path, message: "Invalid checkpoint or failure for this task version." });
  }
  const completed = value.completedVersion;
  if (completed !== undefined && (status !== "completed" || !positive(completed) || completed > version ||
      (isRecord(value.dispatch) && (!positive(value.dispatch.version) || completed !== value.dispatch.version + 1)))) {
    issues.push({ code: "invalid_version", path: `${path}.completedVersion`, message: "Invalid completion version." });
  }
  if (!checkEvidence(evidence, `${path}.evidence`, issues)) return false;
  if ((status === "completed" && (evidence.length === 0 || (value.evidenceRequired && !evidence.some((e) => e.verified)))) ||
      (status === "skipped" && value.evidenceRequired)) {
    issues.push({ code: "evidence_required", path: `${path}.evidence`, message: "Completion evidence is missing." });
  }
  if ((status !== "completed" && evidence.length > 0) || !validDispatch(value, evidence, version)) {
    issues.push({ code: "invalid_evidence", path, message: "Evidence or workflow receipt does not match task status." });
  }
  return true;
}

/** Pure snapshot validation; all writes and reads use the same graph and state invariants. */
export function validatePlan(input: unknown): PlanValidationResult {
  const issues: PlanValidationIssue[] = [];
  if (!isRecord(input)) {
    return { ok: false, issues: [{ code: "invalid_document", path: "/", message: "Expected a plan object." }] };
  }
  if (input.schema !== PLAN_SCHEMA || input.schemaVersion !== PLAN_SCHEMA_VERSION) {
    issues.push({ code: "invalid_schema", path: "/schema", message: "Unsupported plan schema or schemaVersion." });
  }
  if (!validPlanId(input.planId)) issues.push({ code: "invalid_field", path: "/planId", message: "Invalid plan id." });
  if (!positive(input.version)) issues.push({ code: "invalid_version", path: "/version", message: "Expected a positive safe integer." });
  if (!only(input, ["schema", "schemaVersion", "planId", "version", "title", "objective", "createdAt", "updatedAt", "tasks"]) ||
      !text(input.title) || !text(input.objective) || !timestamp(input.createdAt) || !timestamp(input.updatedAt)) {
    issues.push({ code: "invalid_field", path: "/", message: "Invalid plan metadata or timestamps." });
  }
  if (!Array.isArray(input.tasks) || !input.tasks.length) {
    issues.push({ code: "invalid_field", path: "/tasks", message: "Expected at least one task." });
    return { ok: false, issues };
  }
  const dispatchIds = new Set<string>();
  const version = positive(input.version) ? input.version : 0;
  for (const [index, task] of input.tasks.entries()) {
    const before = issues.length;
    // 字段诊断可能已累计错误但仍走到 validateTask 末尾；不要对非法版本执行隐式数值转换。
    if (!validateTask(task, index, version, issues) || issues.length !== before) continue;
    const path = `/tasks[${index}]`;
    if (task.dispatch) {
      if (dispatchIds.has(task.dispatch.id)) {
        issues.push({ code: "invalid_evidence", path: `${path}.dispatch.id`, message: "Duplicate workflow dispatch." });
      }
      dispatchIds.add(task.dispatch.id);
    }
    // 只有空闲认领能写检查点；派发、失败或完成之后的同版/高版检查点会污染恢复输入。
    const closedAt = task.dispatch?.version ?? task.failure?.version ?? (task.status === "completed" ? completionVersion(task) ?? version : undefined);
    if (task.checkpoint && closedAt !== undefined && task.checkpoint.version >= closedAt) {
      issues.push({ code: "invalid_field", path: `${path}.checkpoint`, message: "Checkpoint must precede dispatch or settlement." });
    }
  }
  if (issues.length) return { ok: false, issues };
  const plan = input as unknown as PlanDocument;
  try {
    buildPlanGraph(plan);
  } catch (error) {
    if (!(error instanceof PlanValidationError)) throw error;
    return { ok: false, issues: [...error.issues] };
  }
  return issues.length ? { ok: false, issues } : { ok: true, plan };
}

export function validatedPlan(value: unknown): PlanDocument {
  const result = validatePlan(value);
  if (!result.ok) throw new PlanValidationError(result.issues);
  return result.plan;
}

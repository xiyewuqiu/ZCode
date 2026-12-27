import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { applyPlanAmendment, pendingTask } from "./amendment.js";
import { buildPlanGraph, taskAvailable } from "./graph.js";
import {
  PLAN_SCHEMA, PLAN_SCHEMA_VERSION, PlanConflictError, PlanNotFoundError,
  type PlanAmendment, type PlanConflictReason, type PlanDocument, type PlanEvidence, type PlanTask,
} from "./types.js";
import { invalid, isRecord, parsePlanEvidence, text, validatedPlan, validPlanId } from "./validation.js";
import { preparePlanWorkflow, type PlanWorkflowRunner } from "./workflow.js";

interface Dispatch {
  id: string;
  taskId: string;
  runner: PlanWorkflowRunner;
  submitted?: ReturnType<ReturnType<typeof preparePlanWorkflow>>;
}

export interface PlanMutationResult {
  plan: PlanDocument;
  path: string;
}

export interface PlanReadResult extends PlanMutationResult {
  source: "workspace" | "path";
}

interface WriteInput {
  planId: string;
  actorId: string;
  expectedVersion: number;
}

export interface ClaimPlanInput extends WriteInput { taskId: string }
export interface CheckpointPlanInput extends ClaimPlanInput {
  summary: string;
  /** 非空时把当前 owner 的最新检查点与认领一次性交给另一 owner。 */
  nextActorId?: string;
}
export interface CompletePlanInput extends ClaimPlanInput { evidence: PlanEvidence[] }
export interface AmendPlanInput extends WriteInput { patch: PlanAmendment }
export interface PlanRunResult extends PlanMutationResult { exitCode: number; error?: string }

export interface FilePlanStore {
  readonly workspaceRoot: string;
  readonly plansRoot: string;
  planPath(planId: string): string;
  create(plan: unknown): Promise<PlanMutationResult>;
  read(planId: string): Promise<PlanDocument>;
  readReference(reference: string): Promise<PlanReadResult>;
  claim(input: ClaimPlanInput): Promise<PlanMutationResult>;
  checkpoint(input: CheckpointPlanInput): Promise<PlanMutationResult>;
  fail(input: ClaimPlanInput & { reason: string }): Promise<PlanMutationResult>;
  recover(input: ClaimPlanInput & { confirmation: string }): Promise<PlanMutationResult>;
  complete(input: CompletePlanInput): Promise<PlanMutationResult>;
  amend(input: AmendPlanInput): Promise<PlanMutationResult>;
  runWorkflow(input: ClaimPlanInput, runner: PlanWorkflowRunner): Promise<PlanRunResult>;
}

const now = () => new Date().toISOString();
const hasCode = (error: unknown, code: string) => error instanceof Error && "code" in error && error.code === code;

function initialPlan(input: unknown): PlanDocument {
  if (!isRecord(input) || !Array.isArray(input.tasks)) invalid("/tasks", "Expected an array of new tasks.");
  if (input.version !== undefined && input.version !== 0 && input.version !== 1) {
    invalid("/version", "New plans must start at version 1.");
  }
  const timestamp = now();
  // pendingTask 的依赖数组仍引用调用方；克隆完整定义，不能在校验后等锁时被改成另一张图。
  return validatedPlan(structuredClone({
    schema: PLAN_SCHEMA, schemaVersion: PLAN_SCHEMA_VERSION, createdAt: timestamp, updatedAt: timestamp,
    ...input, version: 1, tasks: input.tasks.map(pendingTask),
  }));
}

async function readSnapshot(path: string, reference: string): Promise<PlanDocument> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) throw new PlanNotFoundError(reference);
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid plan JSON: ${path}`, { cause: error });
  }
  return validatedPlan(value);
}

async function writeAtomic(path: string, plan: PlanDocument, dispatch?: Dispatch): Promise<void> {
  // 修复原因（2026-12-27）：解锁后才调用 runner 会让 recover 插队。先准备隔离副本，替换后立即交接。
  const submit = dispatch && preparePlanWorkflow(dispatch.runner, plan, path,
    plan.tasks.find((entry) => entry.id === dispatch.taskId)!, dispatch.id);
  const temp = join(dirname(path), `.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, `${JSON.stringify(plan, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
  if (dispatch && submit) dispatch.submitted = submit();
}

async function checkPath(path: string, directory: boolean): Promise<void> {
  try {
    const entry = await lstat(path);
    if (directory ? !entry.isDirectory() : !entry.isFile()) invalid("/planId", `Unexpected plan path or link: ${path}.`);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

function inside(root: string, path: string): boolean {
  const part = relative(root, path);
  return !isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`);
}

async function verifyFile(root: string, value: string): Promise<void> {
  // 修复原因（2026-12-27）：计划、锁和临时文件不能自证完成；检查字面与真实地址，防止别名绕过。
  const candidate = resolve(root, value);
  const [workspace, file] = await Promise.all([realpath(root), realpath(candidate)]);
  if (inside(join(root, ".zcode", "plans"), candidate) || inside(join(workspace, ".zcode", "plans"), file) ||
      !inside(workspace, file) || !(await stat(file)).isFile()) {
    invalid("/evidence", "Expected a regular workspace file outside the plan directory.");
  }
  const handle = await open(file, "r");
  try {
    if (!(await handle.stat()).isFile()) invalid("/evidence", "Evidence must be a regular file.");
  } finally {
    await handle.close();
  }
}

type Admission = Omit<PlanConflictError["details"], "actualVersion" | "message">;

async function withPlanLock<T>(path: string, admission: Admission, callback: () => Promise<T>): Promise<T> {
  const lockPath = `${path}.lock`;
  const lock = await open(lockPath, "wx").catch((error: unknown) => {
    if (hasCode(error, "ENOENT")) throw new PlanNotFoundError(admission.planId);
    if (!hasCode(error, "EEXIST")) throw error;
    throw new PlanConflictError("lock_unavailable", { ...admission, actualVersion: null });
  });
  try {
    // 独占来自 wx 创建的目录项；提前关句柄，runner 交接后仅剩异步删除锁文件。
    await lock.close();
    return await callback();
  } finally {
    await rm(lockPath, { force: true });
  }
}

type Reject = (reason: PlanConflictReason, message: string) => never;
type Transition<T extends WriteInput> = (
  plan: PlanDocument,
  actor: string,
  reject: Reject,
  request: T,
) => PlanDocument | undefined | Promise<PlanDocument | undefined>;

function ownedTask(plan: PlanDocument, taskId: string, actor: string, reject: Reject, completing = false): PlanTask {
  const task = plan.tasks.find((entry) => entry.id === taskId);
  if (!task || task.status !== "claimed" || task.claim?.actorId !== actor || task.dispatch) {
    return reject(completing ? "not_completable" : "task_conflict", `Expected an idle claim owned by ${actor} for ${taskId}.`);
  }
  return task;
}

export function createFilePlanStore(workspaceRoot: string): FilePlanStore {
  const root = resolve(workspaceRoot);
  const plansRoot = join(root, ".zcode", "plans");
  const planPath = (planId: string): string => {
    if (!validPlanId(planId)) invalid("/planId", "Invalid workspace plan id.");
    return join(plansRoot, `${planId}.json`);
  };
  const workspacePath = async (planId: string) => {
    const path = planPath(planId);
    await checkPath(dirname(plansRoot), true);
    await checkPath(plansRoot, true);
    await checkPath(path, false);
    return path;
  };
  const read = async (planId: string) => {
    const plan = await readSnapshot(await workspacePath(planId), planId);
    if (plan.planId !== planId) invalid("/planId", "Plan file identity does not match the requested id.");
    return plan;
  };

  const mutate = async <T extends WriteInput>(
    request: T,
    operation: string,
    transition: Transition<T>,
    receipt?: { dispatchId: string; runId?: string },
    dispatch?: Dispatch,
  ): Promise<PlanMutationResult> => {
    // 版本、任务、owner 和写入内容必须取自同一次调用。等锁后再读调用方对象，
    // 会让同一笔 CAS 通过 A 的准入，却实际改写 B 的检查点、补丁或证据。
    const input = structuredClone(request);
    const { planId, expectedVersion } = input;
    if (!text(input.actorId)) invalid("/actorId", "actorId must be non-empty.");
    const actorId = input.actorId.trim();
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) invalid("/expectedVersion", "Invalid version.");
    const admission: Admission = { planId, expectedVersion, operation, actorId, ...receipt };
    if ("taskId" in input && text(input.taskId)) admission.taskId = input.taskId;
    const path = await workspacePath(planId);
    return withPlanLock(path, admission, async () => {
      const current = await read(planId);
      const reject: Reject = (reason, message) => {
        throw new PlanConflictError(reason, { ...admission, actualVersion: current.version, message });
      };
      // 重复认领也是一次准入：必须先比较版本，否则旧 owner 能把旧请求伪装成幂等读。
      if (current.version !== expectedVersion) reject("version_conflict", `Expected version ${expectedVersion}, actual ${current.version}.`);
      const changed = await transition(current, actorId, reject, input);
      if (!changed) return { plan: current, path };
      const plan = validatedPlan({ ...changed, version: expectedVersion + 1, updatedAt: now() });
      await writeAtomic(path, plan, dispatch);
      return { plan, path };
    });
  };

  const claim = (request: ClaimPlanInput, dispatch?: Dispatch) =>
    mutate(request, dispatch ? "run" : "claim", (plan, actorId, reject, input) => {
      const dispatchId = dispatch?.id;
      const graph = buildPlanGraph(plan);
      const task = graph.nodes.get(input.taskId);
      // 修复原因（2026-12-27）：只检查依赖会先制造双占再报快照损坏，必须与 ready 共用准入判断。
      if (!task || !taskAvailable(graph, input.taskId)) {
        return reject("not_claimable", "Task is missing or blocked by dependencies or another lane owner.");
      }
      if (task.status === "claimed" && task.claim?.actorId === actorId) {
        if (!dispatchId) return undefined;
        if (task.dispatch) return reject("task_conflict", "Workflow already dispatched. Check the original run.");
      } else if (task.status === "pending") {
        task.status = "claimed";
        task.claim = { actorId, claimedAt: now() };
      } else return reject("task_conflict", `Cannot claim ${task.id}.`);
      if (dispatchId) {
        // 派发和结算各推进一版；不能先启动有副作用的执行，再发现回执已无合法版本可写。
        const dispatchVersion = plan.version + 1;
        if (!Number.isSafeInteger(dispatchVersion + 1)) invalid("/version", "No safe version left for workflow settlement.");
        task.dispatch = { id: dispatchId, version: dispatchVersion };
      }
      return plan;
    }, undefined, dispatch);

  return {
    workspaceRoot: root, plansRoot, planPath, read,
    async readReference(reference) {
      if (!text(reference)) invalid("/planId", "Plan reference must be non-empty.");
      if (!isAbsolute(reference) && !/[\\/]/.test(reference) && !/\.json$/i.test(reference)) {
        return { plan: await read(reference), path: planPath(reference), source: "workspace" };
      }
      const path = resolve(root, reference);
      await checkPath(path, false);
      return { plan: await readSnapshot(path, reference), path, source: "path" };
    },
    async create(input) {
      const plan = initialPlan(input);
      const { planId } = plan;
      const path = await workspacePath(planId);
      await mkdir(plansRoot, { recursive: true });
      const admission = { planId, operation: "create", expectedVersion: 0 };
      return withPlanLock(path, admission, async () => {
        try {
          const existing = await read(planId);
          throw new PlanConflictError("task_conflict", { ...admission, actualVersion: existing.version });
        } catch (error) {
          if (!(error instanceof PlanNotFoundError)) throw error;
        }
        await writeAtomic(path, plan);
        return { plan, path };
      });
    },
    claim: (input) => claim(input),
    checkpoint: (request) => mutate(request, "checkpoint", (plan, actor, reject, input) => {
      const task = ownedTask(plan, input.taskId, actor, reject);
      const summary = text(input.summary) ? input.summary.trim() : "";
      if (!summary) invalid("/summary", "Checkpoint summary must be non-empty.");
      const nextActorId = input.nextActorId === undefined ? undefined : input.nextActorId.trim();
      if (nextActorId !== undefined && (!nextActorId || nextActorId === actor)) {
        invalid("/nextActorId", "nextActorId must be another non-empty actor id.");
      }
      const recordedAt = now();
      task.checkpoint = {
        summary,
        version: plan.version + 1,
        recordedAt,
        ...(nextActorId === undefined ? {} : { fromActorId: actor }),
      };
      if (nextActorId !== undefined) task.claim = { actorId: nextActorId, claimedAt: recordedAt };
      return plan;
    }),
    fail: (request) => mutate(request, "fail", (plan, actor, reject, input) => {
      const task = ownedTask(plan, input.taskId, actor, reject);
      task.failure = { reason: input.reason, version: plan.version + 1, recordedAt: now() };
      task.status = "failed";
      return plan;
    }),
    recover: (request) => mutate(request, "recover", (plan, actor, reject, input) => {
      const task = plan.tasks.find((entry) => entry.id === input.taskId);
      if (!task || task.claim?.actorId !== actor || input.confirmation !== "confirmed-safe" ||
          !(task.status === "failed" || task.status === "unknown" || (task.status === "claimed" && task.dispatch))) {
        return reject("task_conflict", "Owner must reconcile the previous attempt and explicitly confirm safe recovery.");
      }
      task.status = "claimed";
      delete task.failure;
      delete task.dispatch;
      return plan;
    }),
    complete: (request) => mutate(request, "complete", async (plan, actor, reject, input) => {
      const task = ownedTask(plan, input.taskId, actor, reject, true);
      const evidence = parsePlanEvidence(input.evidence);
      if (!evidence.length || (task.evidenceRequired && !evidence.some((entry) => entry.verified))) {
        return reject("evidence_required", "Missing required completion evidence.");
      }
      for (const entry of evidence) {
        if (entry.kind === "workflow") invalid("/evidence", "Workflow receipts must come from the runtime.");
        if (entry.kind === "file") await verifyFile(root, entry.value);
      }
      task.evidence = evidence;
      task.status = "completed";
      task.completedVersion = plan.version + 1;
      return plan;
    }),
    amend: (request) => mutate(request, "amend", (plan, _actor, _reject, input) => applyPlanAmendment(plan, input.patch)),
    async runWorkflow(request, runner) {
      // 同一次派发的两次 CAS 必须绑定相同身份，不能在 await runner 后再从外部对象取 owner。
      const { planId, taskId, actorId, expectedVersion } = request;
      const input = { planId, taskId, actorId, expectedVersion };
      const dispatchId = randomUUID();
      const dispatch: Dispatch = { id: dispatchId, taskId, runner };
      let plan: PlanDocument;
      try {
        ({ plan } = await claim(input, dispatch));
      } catch (cause) {
        if (!dispatch.submitted) throw cause;
        // 已提交但解锁失败：只关联原运行，不能再提交一次或覆盖未知版本。
        const { receipt, exitCode } = await dispatch.submitted;
        throw new PlanConflictError("settlement_unconfirmed", {
          ...input, operation: "settle", expectedVersion: expectedVersion + 1, actualVersion: null,
          dispatchId, runId: receipt.runId, exitCode,
        }, { cause: cause instanceof Error ? cause : undefined });
      }
      // 此处已解锁，只等待唯一一次同步交接取得的 Promise。
      const { receipt, exitCode, error } = await dispatch.submitted!;
      const admittedSnapshot = JSON.stringify(plan);
      let result: PlanMutationResult;
      try {
        result = await mutate({ ...input, expectedVersion: plan.version }, "settle", (current, actor, reject) => {
          // 版本号是正常 CAS 的主门；同版文件被外部替换时再核对准入快照，不能让篡改后的
          // 同版任务借 dispatch 令牌伪装成原计划完成。
          if (JSON.stringify(current) !== admittedSnapshot) {
            return reject("task_conflict", "Plan changed without advancing its version during workflow execution.");
          }
          const task = current.tasks.find((entry) => entry.id === taskId);
          if (!task || task.status !== "claimed" || task.claim?.actorId !== actor ||
              task.dispatch?.id !== dispatchId || task.dispatch.version !== plan.version) {
            return reject("task_conflict", "Workflow no longer owns this dispatch.");
          }
          task.status = receipt.status;
          if (receipt.runId) task.dispatch.runId = receipt.runId;
          if (receipt.status !== "unknown") task.dispatch.sequence = receipt.sequence;
          if (receipt.status === "completed") {
            task.dispatch.reportSequence = receipt.reportSequence;
            task.completedVersion = current.version + 1;
            task.evidence = [{ id: dispatchId, kind: "workflow", value: receipt.runId, verified: true, recordedAt: now() }];
          } else {
            if (receipt.status === "failed") task.dispatch.resumable = receipt.resumable;
            task.failure = { reason: receipt.reason, version: current.version + 1, recordedAt: now() };
          }
          return current;
        }, { dispatchId, runId: receipt.runId });
      } catch (cause) {
        const details = cause instanceof PlanConflictError
          ? cause.details
          : {
              planId: input.planId, operation: "settle", expectedVersion: plan.version, actualVersion: null,
              dispatchId, runId: receipt.runId,
            };
        throw new PlanConflictError(
          cause instanceof PlanConflictError ? cause.reason : "settlement_unconfirmed",
          { ...details, dispatchId, runId: receipt.runId, exitCode },
          { cause: cause instanceof Error ? cause : undefined },
        );
      }
      return { ...result, exitCode, ...(error ? { error } : {}) };
    },
  };
}

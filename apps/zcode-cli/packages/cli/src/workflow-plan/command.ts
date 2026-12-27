import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { DynamicWorkflowMode } from "@zcode/shared";
import { isWorkflowModeEnabled, WORKFLOW_DISABLED_NOTICE } from "../workflow-mode.js";
import { parsePlanAmendment } from "./amendment.js";
import { buildPlanGraph, readyTaskIds, topologicalOrder } from "./graph.js";
import {
  createFilePlanStore,
  type ClaimPlanInput,
  type FilePlanStore,
  type PlanMutationResult,
} from "./store.js";
import { PlanConflictError, PlanValidationError } from "./types.js";
import { isRecord, parsePlanEvidence } from "./validation.js";
import type { PlanWorkflowRunner } from "./workflow.js";

export interface PlanCommandIO {
  cwd: string;
  json: boolean;
  stdout: { write(value: string): unknown };
  stderr: { write(value: string): unknown };
}

export interface PlanCommandDependencies {
  store?: FilePlanStore;
  workflowMode?: DynamicWorkflowMode;
  runWorkflow?: PlanWorkflowRunner;
}

const USAGE = `Usage:
  zcode plan create <plan.json>
  zcode plan validate <planId|path>
  zcode plan show <planId|path>
  zcode plan claim <planId> <taskId> <actorId> <expectedVersion>
  zcode plan checkpoint <planId> <taskId> <actorId> <expectedVersion> <summary> [<nextActorId>]
  zcode plan fail <planId> <taskId> <actorId> <expectedVersion> <reason>
  zcode plan recover <planId> <taskId> <actorId> <expectedVersion> confirmed-safe
  zcode plan complete <planId> <taskId> <actorId> <expectedVersion> <evidence.json>
  zcode plan amend <planId> <patch.json> <expectedVersion> <actorId>
  zcode plan run <planId> [<taskId> <actorId> <expectedVersion>] --workflow-mode onDemand`;

function writeResult(io: PlanCommandIO, value: unknown, text: string): void {
  io.stdout.write(`${io.json ? JSON.stringify(value, null, 2) : text}\n`);
}

function writeFailure(io: PlanCommandIO, error: unknown): number {
  const message = error instanceof Error ? error.message : String(error);
  const payload = error instanceof PlanValidationError
    ? { ok: false, issues: error.issues }
    : error instanceof PlanConflictError
      ? { ok: false, error: error.name, reason: error.reason, ...error.details }
      : { ok: false, error: message };
  if (io.json) writeResult(io, payload, message);
  else if (error instanceof PlanConflictError && error.details.dispatchId) {
    const { dispatchId, runId } = error.details;
    io.stderr.write(`${message} Reconcile dispatch ${dispatchId}${runId ? ` (run ${runId})` : ""} before retrying.\n`);
  } else io.stderr.write(`${message}\n`);
  return error instanceof PlanConflictError ? error.details.exitCode || 1 : 1;
}

async function readJsonInput(path: string, cwd: string): Promise<unknown> {
  const resolvedPath = resolve(cwd, path);
  const raw = await readFile(resolvedPath, "utf8");
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    throw new Error(`Invalid JSON input: ${resolvedPath}`, { cause: error });
  }
}

function parseExpectedVersion(value: string): number {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`expectedVersion must be a positive integer (received: ${value}).`);
  }
  return parsed;
}

function requireArgs(args: readonly string[], count: number): void {
  if (args.length !== count) throw new Error(USAGE);
}

function taskInput(args: string[]): ClaimPlanInput {
  return { planId: args[1]!, taskId: args[2]!, actorId: args[3]!, expectedVersion: parseExpectedVersion(args[4]!) };
}

async function runTarget(store: FilePlanStore, args: string[]): Promise<ClaimPlanInput> {
  if (args.length === 5) return taskInput(args);
  requireArgs(args, 2);
  const plan = await store.read(args[1]!);
  const ready = readyTaskIds(buildPlanGraph(plan));
  if (ready.length !== 1) {
    throw new PlanConflictError("not_claimable", {
      planId: plan.planId, operation: "run", expectedVersion: plan.version, actualVersion: plan.version,
      message: "Expected one ready task; specify taskId, actorId and expectedVersion or inspect the current claims.",
    });
  }
  return { planId: plan.planId, taskId: ready[0]!, actorId: "workflow", expectedVersion: plan.version };
}

export async function runPlanCommand(
  io: PlanCommandIO,
  args: string[],
  deps: PlanCommandDependencies = {},
): Promise<number> {
  // 读取补丁或证据会让出执行权，后续不能再拿调用者可改写的参数重组 CAS。
  args = [...args];
  const store = deps.store ?? createFilePlanStore(io.cwd);
  const saved = ({ plan, path }: PlanMutationResult) => {
    writeResult(io, { ok: true, plan, path }, `Plan ${plan.planId} version ${plan.version} saved at ${path}`);
    return 0;
  };
  try {
    switch (args[0]) {
      case "create":
        requireArgs(args, 2);
        return saved(await store.create(await readJsonInput(args[1]!, io.cwd)));
      case "validate": {
        requireArgs(args, 2);
        const { plan, path } = await store.readReference(args[1]!);
        const graph = buildPlanGraph(plan);
        const ready = readyTaskIds(graph);
        const order = topologicalOrder(graph);
        writeResult(io, {
          ok: true, planId: plan.planId, version: plan.version, path, topologicalOrder: order, readyTaskIds: ready,
        }, `Plan ${plan.planId} is valid at version ${plan.version}. Order: ${order.join(", ")}. Ready: ${ready.join(", ") || "none"}.`);
        return 0;
      }
      case "show": {
        requireArgs(args, 2);
        const { plan } = await store.readReference(args[1]!);
        writeResult(io, plan, JSON.stringify(plan, null, 2));
        return 0;
      }
      case "claim":
        requireArgs(args, 5);
        return saved(await store.claim(taskInput(args)));
      case "checkpoint":
        if (args.length !== 6 && args.length !== 7) throw new Error(USAGE);
        return saved(await store.checkpoint({ ...taskInput(args), summary: args[5]!, nextActorId: args[6] }));
      case "fail":
        requireArgs(args, 6);
        return saved(await store.fail({ ...taskInput(args), reason: args[5]! }));
      case "recover":
        requireArgs(args, 6);
        return saved(await store.recover({ ...taskInput(args), confirmation: args[5]! }));
      case "complete": {
        requireArgs(args, 6);
        const input = await readJsonInput(args[5]!, io.cwd);
        const evidence = parsePlanEvidence(isRecord(input) ? input.evidence : input);
        return saved(await store.complete({ ...taskInput(args), evidence }));
      }
      case "amend": {
        requireArgs(args, 5);
        const patch = parsePlanAmendment(await readJsonInput(args[2]!, io.cwd));
        return saved(await store.amend({
          planId: args[1]!, patch, expectedVersion: parseExpectedVersion(args[3]!), actorId: args[4]!,
        }));
      }
      case "run": {
        if (!isWorkflowModeEnabled(deps.workflowMode)) throw new Error(WORKFLOW_DISABLED_NOTICE);
        const runner = deps.runWorkflow;
        if (typeof runner !== "function") throw new Error("Plan workflow runner is unavailable.");
        const input = await runTarget(store, args);
        const { plan, exitCode, error } = await store.runWorkflow(input, runner);
        const task = plan.tasks.find((entry) => entry.id === input.taskId)!;
        const runId = task.dispatch?.runId;
        const reason = task.failure?.reason;
        const label = `Plan ${plan.planId} v${plan.version} task ${task.id}: ${task.status}`;
        writeResult(io, {
          ok: exitCode === 0 && task.status === "completed", planId: plan.planId, version: plan.version,
          taskId: task.id, status: task.status, runId, dispatch: task.dispatch, reason, error, exitCode,
        }, [label, runId, reason, error].filter(Boolean).join(" · "));
        return exitCode;
      }
      default:
        throw new Error(USAGE);
    }
  } catch (error) {
    return writeFailure(io, error);
  }
}

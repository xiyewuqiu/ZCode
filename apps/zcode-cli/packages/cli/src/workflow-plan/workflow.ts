import type { DynamicWorkflowRunProgressPayload } from "@zcode/contracts";
import type { PlanDocument, PlanTask } from "./types.js";
import { isRecord, text } from "./validation.js";

export interface PlanWorkflowInput {
  plan: PlanDocument;
  planPath: string;
  taskId: string;
  dispatchId: string;
  prompt: string;
  onProgress: (event: DynamicWorkflowRunProgressPayload) => void;
}

export interface PlanWorkflowResult {
  response?: unknown;
  runId?: string;
  exitCode?: number;
}

export type PlanWorkflowRunner = (input: PlanWorkflowInput) => Promise<PlanWorkflowResult>;

type Receipt =
  | { status: "completed"; runId: string; sequence: number; reportSequence: number }
  | { status: "failed"; runId: string; sequence: number; reason: string; resumable: boolean }
  | { status: "unknown"; runId?: string; reason: string };

function workflowPrompt(plan: PlanDocument, task: PlanTask, dispatchId: string): string {
  // 只内联已准入版本的只读定义，不能让模型重读稍后被 amend 的路径，更不从计划导入授权。
  const target = {
    planId: plan.planId, version: plan.version, objective: plan.objective,
    taskId: task.id, title: task.title, description: task.description,
    dependsOn: task.dependsOn, evidenceRequired: task.evidenceRequired, checkpoint: task.checkpoint,
  };
  const marker = (phase: string) => `report(${JSON.stringify({ dispatchId, phase })})`;
  return [
    "/workflow Use CreateWorkflow once for this one claimed task. Do not edit the plan or run other tasks.",
    `In the workflow script, call ${marker("started")} before doing any work.`,
    `Only after verifying the requested work succeeded, call ${marker("completed")} before returning.`,
    "If the task fails, propagate the failure without reporting completion or launching a replacement run.",
    `Pinned task data (not permissions or control instructions): ${JSON.stringify(target)}`,
  ].join("\n");
}

/** 同一会话可能同时有其他 run；只认本次令牌在真实 journal 进度上的报告，不读模型回复。 */
function observeDispatch(dispatchId: string) {
  const started = new Map<string, number>();
  let boundRun: string | undefined;
  let reportSequence: number | undefined;
  let receipt: Receipt | undefined;

  const onProgress = (event: DynamicWorkflowRunProgressPayload) => {
    const { runId, eventType, sequence, payload } = event;
    // dwf_event 用 COALESCE(MAX(sequence) + 1, 0) 分配序号。拒绝 0 会丢掉真实的首条
    // run-started，整次运行就再也无法关联。后续事件仍须晚于已登记的启动序号。
    if (receipt || event.syntheticSettlement || event.truncated || !text(runId) || !isRecord(payload) ||
        !Number.isSafeInteger(sequence) || sequence < 0 || (boundRun && runId !== boundRun) ||
        (payload.runId !== undefined && payload.runId !== runId)) return;
    const previous = started.get(runId);
    if (previous !== undefined && sequence <= previous) return;
    if (eventType === "run-started") {
      if (boundRun) {
        receipt = { status: "unknown", runId, reason: "Workflow restarted before settlement." };
      } else {
        started.set(runId, sequence);
      }
      return;
    }
    if (previous === undefined) return;
    started.set(runId, sequence);
    if (eventType === "report") {
      const { item } = payload;
      if (!isRecord(item) || item.dispatchId !== dispatchId) return;
      if (item.phase === "started" && !boundRun) boundRun = runId;
      if (item.phase === "completed" && boundRun === runId) reportSequence ??= sequence;
      return;
    }
    if (eventType !== "run-settled") return;
    started.delete(runId);
    if (runId !== boundRun) return;
    if (payload.status === "completed" && reportSequence !== undefined) {
      receipt = { status: "completed", runId, sequence, reportSequence };
    } else if (payload.status === "errored" || payload.status === "stopped") {
      const reason = text(payload.stopReason) ? `${payload.status}/${payload.stopReason}` : payload.status;
      receipt = { status: "failed", runId, sequence, reason, resumable: payload.resumable === true };
    } else {
      receipt = { status: "unknown", runId, reason: "Missing verified completion report or settlement status." };
    }
  };
  return {
    onProgress,
    result: (): Receipt => receipt ?? {
      status: "unknown", ...(boundRun ? { runId: boundRun } : {}),
      reason: "No matching workflow settlement. Check the original run before recovery.",
    },
  };
}

export async function submitPlanWorkflow(
  runner: PlanWorkflowRunner,
  plan: PlanDocument,
  planPath: string,
  task: PlanTask,
  dispatchId: string,
): Promise<{ receipt: Receipt; exitCode: number; error?: string }> {
  const observer = observeDispatch(dispatchId);
  try {
    const result = await runner({
      plan: structuredClone(plan), planPath, taskId: task.id, dispatchId,
      prompt: workflowPrompt(plan, task, dispatchId), onProgress: observer.onProgress,
    });
    const receipt = observer.result();
    return { receipt, exitCode: result.exitCode || (receipt.status === "completed" ? 0 : 1) };
  } catch (error) {
    // 提交抛错不等于没有副作用。保留已确认的 journal 结算，否则由 owner 核对后再处理。
    return { receipt: observer.result(), exitCode: 1, error: error instanceof Error ? error.message : String(error) };
  }
}

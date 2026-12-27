import type { DynamicWorkflowRunProgressPayload } from "@zcode/contracts";
import { completionVersion } from "./graph.js";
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
  // 修复原因（2026-12-27）：后继需要准入版的直接交付物，不能重读可变计划或把旁支上下文交给模型。
  const tasks = new Map(plan.tasks.map((entry) => [entry.id, entry]));
  const predecessors = task.dependsOn.map((id) => {
    const parent = tasks.get(id)!;
    return { id, status: parent.status, completedVersion: completionVersion(parent),
      checkpoint: parent.checkpoint, evidence: parent.evidence };
  });
  const target = {
    planId: plan.planId, version: plan.version, objective: plan.objective,
    taskId: task.id, title: task.title, description: task.description, lane: task.lane, predecessors,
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
  // 修复原因（2026-12-27）：同 run 恢复会再发 run-started；丢掉原水位会把两代进度拼成成功。
  const started = new Map<string, { sequence: number; toolCallId?: string; closed: boolean }>();
  let boundRun: string | undefined;
  let reportSequence: number | undefined;
  let receipt: Receipt | undefined;
  let sealed = false;

  const conflict = (runId: string) => {
    receipt = { status: "unknown", runId: boundRun ?? runId, reason: "Conflicting workflow dispatch or generation." };
  };
  const onProgress = (event: DynamicWorkflowRunProgressPayload) => {
    const { runId, eventType, sequence, payload, toolCallId } = event;
    // journal 从 0 起算；合成、截断事件没有资格推动水位或改变归属。
    if (sealed || event.syntheticSettlement || event.truncated || !text(runId) || !isRecord(payload) ||
        !Number.isSafeInteger(sequence) || sequence < 0) return;
    const cursor = started.get(runId);
    if (cursor && sequence <= cursor.sequence) return;
    const item = eventType === "report" && isRecord(payload.item) && payload.item.dispatchId === dispatchId
      ? payload.item : undefined;
    if (eventType === "run-started") {
      if (cursor) {
        cursor.closed = true;
        if (boundRun === runId) conflict(runId);
      } else if (payload.runId === undefined || payload.runId === runId) {
        started.set(runId, { sequence, toolCallId, closed: false });
      }
      return;
    }
    if (!cursor) return;
    if (item?.phase === "started" && (cursor.closed || (boundRun && boundRun !== runId))) return conflict(runId);
    if (receipt || cursor.closed) return;
    cursor.sequence = sequence;
    if ((toolCallId !== undefined && cursor.toolCallId !== undefined && cursor.toolCallId !== toolCallId) ||
        (payload.runId !== undefined && payload.runId !== runId) ||
        (item?.runId !== undefined && item.runId !== runId)) {
      cursor.closed = true;
      if (item || boundRun === runId) conflict(runId);
      return;
    }
    cursor.toolCallId ??= toolCallId;
    if (item) {
      if (item.phase === "started" && !boundRun) boundRun = runId;
      if (item.phase === "completed" && boundRun === runId) reportSequence ??= sequence;
      return;
    }
    if (eventType !== "run-settled") return;
    cursor.closed = true;
    if (runId !== boundRun) return;
    if (payload.status === "completed" && reportSequence !== undefined && payload.stopReason === undefined &&
        payload.supersededBy === undefined && payload.error === undefined && payload.resumable !== true) {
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
    result(): Receipt {
      sealed = true;
      started.clear();
      return receipt ?? { status: "unknown", ...(boundRun ? { runId: boundRun } : {}),
        reason: "No matching workflow settlement. Check the original run before recovery." };
    },
  };
}

export function preparePlanWorkflow(
  runner: PlanWorkflowRunner,
  plan: PlanDocument,
  planPath: string,
  task: PlanTask,
  dispatchId: string,
): () => Promise<{ receipt: Receipt; exitCode: number; error?: string }> {
  const observer = observeDispatch(dispatchId);
  const input = {
    plan: structuredClone(plan), planPath, taskId: task.id, dispatchId,
    prompt: workflowPrompt(plan, task, dispatchId), onProgress: observer.onProgress,
  };
  return async () => {
    try {
      const result = await runner(input);
      const receipt = observer.result();
      return { receipt, exitCode: result.exitCode || (receipt.status === "completed" ? 0 : 1) };
    } catch (error) {
      // 提交抛错不等于没有副作用。保留已确认的 journal 结算，否则由 owner 核对后再处理。
      return { receipt: observer.result(), exitCode: 1, error: error instanceof Error ? error.message : String(error) };
    }
  };
}

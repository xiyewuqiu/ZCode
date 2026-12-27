import type { EngineState, RunSettlement } from "./engine-state.js";
import type { RunSettlementRecord, RunStopReason } from "./types.js";
import { WorkflowError } from "./types.js";

/** 沙箱返回时仍可能有 Promise.race 输家；和停止一样取消，不让 actor 在后台继续消耗额度。 */
export function settleCompleted(state: EngineState, artifact: unknown): void {
  finishRun(state, { status: "completed", artifact }, { result: artifact },
    new WorkflowError("Cancelled", "Run completed; in-flight subagent tasks were abandoned."));
}

export function settleStopped(
  state: EngineState,
  reason: RunStopReason,
  error?: WorkflowError,
  supersededBy?: string,
): void {
  // 被取代的后继 id 必须与停止原因同一笔落库。
  const successor = supersededBy === undefined ? {} : { supersededBy };
  finishRun(state,
    { status: "stopped", reason, ...successor, ...(error === undefined ? {} : { error }) },
    { stopReason: reason, ...successor, ...(error === undefined ? {} : { failure: error.toJSON() }) },
    new WorkflowError("Cancelled", "Run stopped."));
}

/** 脚本失败仍补发所有已准入节点的取消事实，等待方保留原始 run error。 */
export function settleFailed(state: EngineState, error: WorkflowError): void {
  finishRun(state, { status: "errored", error }, { failure: error.toJSON() }, error);
}

function finishRun(
  state: EngineState,
  outcome: RunSettlement,
  settlement: RunSettlementRecord,
  cancellation: WorkflowError,
): void {
  if (state.isRunSettled()) return;
  // 修复原因（2026-12-27）：同步清理异常不能跳过 run 结算；先封住重入，再统一向调用方报告。
  const failures: unknown[] = [];
  const attempt = (action: () => void) => {
    try {
      action();
    } catch (error) {
      failures.push(error);
    }
  };
  attempt(() => state.markSettled(outcome.status === "errored" ? outcome.error : undefined));
  attempt(() => state.abortInFlight(cancellation, true));
  // 产物随终态一笔落库，不把 artifact 塞入高频事件。持久化失败也必须继续释放资源并兑现 settled，错误统一在收尾后报告。
  attempt(() => state.journal.updateRunStatus(state.runId, outcome.status, settlement));
  attempt(() => state.record({
    type: "run-settled",
    status: outcome.status,
    ...(settlement.stopReason === undefined ? {} : { stopReason: settlement.stopReason }),
    ...(settlement.supersededBy === undefined ? {} : { supersededBy: settlement.supersededBy }),
    ...(settlement.failure === undefined ? {} : { error: settlement.failure }),
  }));
  attempt(() => state.driver.dispose?.());
  state.resolveSettled(outcome);
  if (failures.length) throw new AggregateError(failures, "Workflow settlement cleanup failed");
}

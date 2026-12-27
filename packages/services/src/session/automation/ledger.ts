import type { DatabaseSync } from "node:sqlite";
import type { ModelSelection, ZCodeAutomationRun, ZCodeAutomationRunOutcome } from "@zcode/shared";
import type { AutomationRunRow, ManualDispatch, RunIdentity, SkippedRun } from "./contract.js";
import { getRunRow, readSerializedModelSelection, rowToRun, serializeAutomationModelSelection } from "./rows.js";

/** 结果未知时的稳定诊断；未知不是明确失败，也不能触发自动 replay。 */
export const UNKNOWN_DISPATCH_ERROR = "dispatch result unknown; automatic replay suppressed";

// manual 与 schedule 共享 running；只有已交给 Host 且尚未收口的 manual 能续租。
// 已 ACK 后失联保留 dispatched；非终态行写入 unknown 诊断后不再持有租约。
export const OPEN_MANUAL_RUN = `trigger = 'manual' AND attempts = 1 AND error IS NULL
  AND dispatch_status IN ('claimed', 'dispatched') AND (outcome IS NULL OR outcome = 'running')`;

// manual 的执行证据可能早于 ACK；仍持锁时保留回执路由，但只有 claimed 允许开始派发。
const ACTIVE_RUN_OWNER = `EXISTS (
  SELECT 1 FROM automations a WHERE a.automation_id = automation_runs.automation_id
    AND a.workspace_key = automation_runs.workspace_key AND a.running = 1
    AND ((automation_runs.trigger = 'schedule' AND a.dispatch_status = 'claimed'
            AND a.next_run_at = automation_runs.scheduled_at AND a.dispatch_attempts = automation_runs.attempts
            AND automation_runs.run_id = a.automation_id || ':' || a.next_run_at)
      OR (automation_runs.trigger = 'manual' AND automation_runs.attempts = 1 AND a.dispatch_status <> 'claimed'))
)`;
const DISPATCH_CLAIM = `dispatch_status = 'claimed' AND ${ACTIVE_RUN_OWNER}`;

// 历史删除不是取消命令；台账同时是认领、确认和退避的凭据，不能在这些窗口内移除。
const RETAIN_RUN = `EXISTS (
  SELECT 1 FROM automations a
  WHERE a.automation_id = automation_runs.automation_id AND a.workspace_key = automation_runs.workspace_key
    AND ((automation_runs.trigger = 'manual' AND a.running = 1 AND a.dispatch_status <> 'claimed'
            AND automation_runs.attempts > 0 AND automation_runs.dispatch_status IN ('claimed', 'dispatched')
            AND (automation_runs.outcome IS NULL OR automation_runs.outcome = 'running'))
      OR (automation_runs.trigger = 'schedule' AND automation_runs.scheduled_at IS a.next_run_at
            AND ((a.running = 1 AND a.dispatch_status = 'claimed') OR a.retry_at IS NOT NULL)))
)`;

function matchesRun(run: AutomationRunRow, identity: RunIdentity): boolean {
  return run.run_id === identity.runId && run.automation_id === identity.automationId &&
    run.workspace_key === identity.workspaceKey && run.trigger === identity.trigger &&
    run.scheduled_at === identity.scheduledAt && identity.expectedAttempt === run.attempts;
}

/** 只在同一写事务已命中本轮终态或明确未准入之后调用，避免清历史夹在写结果与解锁之间。 */
function releaseManualClaim(db: DatabaseSync, identity: RunIdentity, now: number): void {
  db
    .prepare(
      `UPDATE automations
        SET running = 0, claimed_at = NULL, updated_at = @now
        WHERE automation_id = @id AND workspace_key = @workspace_key
          AND running = 1 AND dispatch_status <> 'claimed'
          AND EXISTS (
            SELECT 1 FROM automation_runs r
            WHERE r.automation_id = @id AND r.workspace_key = @workspace_key
              AND r.run_id = @run_id AND r.trigger = 'manual' AND r.attempts = 1
              AND (r.dispatch_status = 'failed_to_dispatch' OR r.outcome IN ('succeeded', 'failed', 'stopped'))
          )
          AND NOT EXISTS (
            SELECT 1 FROM automation_runs r
            WHERE r.automation_id = @id AND r.workspace_key = @workspace_key AND ${OPEN_MANUAL_RUN}
          )`,
    )
    .run({ id: identity.automationId, workspace_key: identity.workspaceKey, run_id: identity.runId, now });
}

/** 续租必须命中仍在途的同一 manual run，否则迟到的心跳会替后继掩盖失联。 */
export function touchManualClaim(db: DatabaseSync, automationId: string, workspaceKey: string, runId: string): void {
  db
    .prepare(
      `UPDATE automations
        SET claimed_at = @now, updated_at = @now
        WHERE automation_id = @id AND workspace_key = @workspace_key
          AND running = 1 AND dispatch_status <> 'claimed'
          AND EXISTS (
            SELECT 1 FROM automation_runs r
            WHERE r.automation_id = @id AND r.workspace_key = @workspace_key
              AND r.run_id = @run_id AND ${OPEN_MANUAL_RUN}
          )`,
    )
    .run({ id: automationId, workspace_key: workspaceKey, run_id: runId ?? null, now: Date.now() });
}

export function getDispatchClaim(db: DatabaseSync, runId: string): ZCodeAutomationRun | null {
  const row = db
    .prepare(`SELECT * FROM automation_runs WHERE run_id = ? AND ${ACTIVE_RUN_OWNER}
        AND (dispatch_status = 'claimed' OR (${OPEN_MANUAL_RUN}))`)
    .get(runId) as AutomationRunRow | undefined;
  return row ? rowToRun(row) : null;
}

/** 首次形成 Submission 时原子固定模型；同号重试只能读取原值。 */
export function fixRunModelSelection(
  db: DatabaseSync,
  runId: string,
  selection: ModelSelection,
  expectedAttempt: number,
): ModelSelection {
  // Host 解析选型期间认领可能已过期，不能从已收口的历史行读回旧选择继续派发。
  const row = db
    .prepare(
      `UPDATE automation_runs
         SET model_selection = COALESCE(model_selection, @model_selection), updated_at = @now
         WHERE run_id = @run_id AND ${DISPATCH_CLAIM}
           AND attempts = @attempt AND outcome IS NULL AND session_id IS NULL
         RETURNING model_selection`,
    )
    .get({
      run_id: runId,
      attempt: expectedAttempt,
      model_selection: serializeAutomationModelSelection(selection),
      now: Date.now(),
    }) as Pick<AutomationRunRow, "model_selection"> | undefined;
  const fixed = row ? readSerializedModelSelection(row.model_selection) : undefined;
  if (!fixed) throw new Error(`Automation run 不存在或无法固定模型选择: ${runId}`);
  return fixed;
}

export function markManualDispatchFailed(db: DatabaseSync, params: RunIdentity & { error: string }): void {
  const now = Date.now();
  const failed = db.prepare(
    `UPDATE automation_runs SET dispatch_status = 'failed_to_dispatch', error = ?, updated_at = ?
         WHERE run_id = ? AND automation_id = ? AND workspace_key = ? AND scheduled_at IS ?
           AND trigger = 'manual' AND attempts = 1 AND ${DISPATCH_CLAIM}
           AND outcome IS NULL AND session_id IS NULL`,
  ).run(params.error, now, params.runId, params.automationId, params.workspaceKey, params.scheduledAt);
  if (failed.changes) releaseManualClaim(db, params, now);
}

export function markManualRunDispatched(db: DatabaseSync, params: ManualDispatch): boolean {
  const run = getRunRow(db, params.runId);
  if (!run || run.trigger !== "manual" || run.attempts !== 1 ||
      (params.workspaceKey !== undefined && params.workspaceKey !== run.workspace_key) ||
      (params.expectedAttempt !== undefined && params.expectedAttempt !== run.attempts)) return false;
  return confirmManualDispatch(db, run, params.dispatchedAt, params.sessionId);
}

function confirmManualDispatch(db: DatabaseSync, run: AutomationRunRow, now: number, sessionId?: string | null): boolean {
  if (run.dispatch_status === "dispatched") {
    // 短轮次可能先收到真实终态。迟到的 ACK 只能补原会话，不能重新计数或擦除停止原因。
    if (sessionId && run.session_id === null && run.error !== UNKNOWN_DISPATCH_ERROR) {
      db.prepare("UPDATE automation_runs SET session_id = ? WHERE run_id = ?").run(sessionId, run.run_id);
    }
    return false;
  }
  const accepted = db.prepare(
    `UPDATE automation_runs SET dispatch_status = 'dispatched', session_id = COALESCE(session_id, ?), updated_at = ?
       WHERE run_id = ? AND ${DISPATCH_CLAIM}`,
  ).run(sessionId ?? null, now, run.run_id);
  if (!accepted.changes) return false;
  db.prepare(
    `UPDATE automations SET run_count = run_count + 1, last_run_at = ?, updated_at = ?
       WHERE automation_id = ? AND workspace_key = ?`,
  ).run(now, now, run.automation_id, run.workspace_key);
  return true;
}

/** Host 只能结算已存在的原尝试。先读后写均在同一事务，不能另行补账、解锁或覆盖首个终态。 */
export function markRunOutcome(
  db: DatabaseSync,
  runId: string,
  outcome: ZCodeAutomationRunOutcome,
  error: string | undefined,
  identity: RunIdentity,
): void {
  // 计划 ACK 后定义已推进，原执行仍可回写终态；manual 和未 ACK 的计划须持有本轮认领。
  const run = db.prepare(
    `SELECT * FROM automation_runs WHERE run_id = ?
         AND ((trigger = 'schedule' AND dispatch_status = 'dispatched') OR ${ACTIVE_RUN_OWNER})`,
  ).get(runId) as AutomationRunRow | undefined;
  if (!run || !identity || !matchesRun(run, identity) ||
      (run.dispatch_status !== "claimed" && run.dispatch_status !== "dispatched") ||
      (run.outcome !== null && (run.outcome !== "running" || outcome === "running")) ||
      run.error === UNKNOWN_DISPATCH_ERROR) return;
  const now = Date.now();
  // 真实终态可能先于 ACK；即使先停止再断线，也在释放 manual 锁前只计一次。
  if (run.trigger === "manual" && run.dispatch_status === "claimed" &&
      !confirmManualDispatch(db, run, now)) return;
  db.prepare(
    `UPDATE automation_runs SET outcome = ?, error = ?, updated_at = ? WHERE run_id = ?`,
  ).run(outcome, outcome === "running" ? null : error ?? null, now, runId);
  if (run.trigger === "manual" && outcome !== "running") releaseManualClaim(db, identity, now);
}

export function recordSkippedRun(db: DatabaseSync, params: SkippedRun): void {
  const now = Date.now();
  db
    .prepare(
      `INSERT INTO automation_runs (
          run_id, automation_id, workspace_key, scheduled_at, trigger,
          dispatch_status, error, attempts, created_at, updated_at
        ) VALUES (@run_id, @automation_id, @workspace_key, @scheduled_at, @trigger, 'skipped', @reason, 0, @now, @now)
        ON CONFLICT(run_id) DO NOTHING`,
    )
    .run({
      run_id: params.runId,
      automation_id: params.automationId,
      workspace_key: params.workspaceKey,
      scheduled_at: params.scheduledAt,
      trigger: params.trigger,
      reason: params.reason,
      now,
    });
}

export function listRuns(db: DatabaseSync, automationId: string, workspaceKey?: string): ZCodeAutomationRun[] {
  const rows = db
    .prepare(
      `SELECT * FROM automation_runs
        WHERE automation_id = @id
          AND (@workspace_key IS NULL OR workspace_key = @workspace_key)
        ORDER BY created_at DESC`,
    )
    .all({
      id: automationId,
      workspace_key: workspaceKey ?? null,
    }) as unknown as AutomationRunRow[];
  return rows.map(rowToRun);
}

export function getRun(db: DatabaseSync, runId: string): ZCodeAutomationRun | null {
  const row = getRunRow(db, runId);
  return row ? rowToRun(row) : null;
}

export function deleteRun(db: DatabaseSync, runId: string, workspaceKey?: string): void {
  db
    .prepare(
      `DELETE FROM automation_runs
        WHERE run_id = @run_id AND NOT ${RETAIN_RUN}
          AND (@workspace_key IS NULL OR workspace_key = @workspace_key)`,
    )
    .run({ run_id: runId, workspace_key: workspaceKey ?? null });
}

export function pruneRuns(db: DatabaseSync, maxAgeMs: number): number {
  const res = db
    .prepare(`DELETE FROM automation_runs WHERE created_at < ? AND NOT ${RETAIN_RUN}`)
    .run(Date.now() - maxAgeMs);
  return Number(res.changes ?? 0);
}

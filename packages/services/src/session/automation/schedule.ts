import type { DatabaseSync } from "node:sqlite";
import type {
  AutomationRow,
  AutomationRunRow,
  DispatchFailure,
  DispatchReceipt,
  NextRunAt,
  RescheduleParams,
  ScheduleReceipt,
} from "./contract.js";
import { OPEN_MANUAL_RUN, UNKNOWN_DISPATCH_ERROR } from "./ledger.js";
import { getAutomationRow, getRunRow, rowToAutomation } from "./rows.js";

/** 派发失败退避常量。 */
export const DISPATCH_RETRY_BASE_MS = 30_000;
export const DISPATCH_RETRY_CAP_MS = 15 * 60_000;
export const DISPATCH_MAX_ATTEMPTS = 5;
/** 认领超时阈值：超过该时长无法证明副作用未发生，必须按 unknown 收口，禁止盲目重认领。 */
export const CLAIM_STALE_MS = 10 * 60_000;

/** 退避重试时间：now + min(BASE * 2^(attempts-1), CAP)。 */
export function computeRetryAt(now: number, attempts: number): number {
  const backoff = Math.min(
    DISPATCH_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1),
    DISPATCH_RETRY_CAP_MS,
  );
  return now + backoff;
}

export function settleUnknownClaims(
  db: DatabaseSync,
  computeAutomationNextRunAt: NextRunAt,
  now: number,
  scope?: { automationId: string; workspaceKey?: string; releaseRunId?: string },
): void {
  const rows = db.prepare(
    `SELECT * FROM automations WHERE running = 1
        AND (@id IS NULL OR automation_id = @id)
        AND (@workspace IS NULL OR workspace_key = @workspace)
        AND (claimed_at <= @stale OR @release IS NOT NULL)`,
  ).all({
    id: scope?.automationId ?? null,
    workspace: scope?.workspaceKey ?? null,
    stale: now - CLAIM_STALE_MS,
    release: scope?.releaseRunId ?? null,
  }) as unknown as AutomationRow[];

  for (const row of rows) {
    if (row.dispatch_status !== "claimed") {
      // scheduler 退出不代表原 Host 停止执行。仅过期扫描能回收失联的 manual，
      // 不按创建顺序猜锁主（较早入队的 manual 可以晚于直派轮次取得锁）。
      if (scope?.releaseRunId !== undefined) continue;
      db.prepare(
        `UPDATE automation_runs SET
             dispatch_status = CASE WHEN dispatch_status = 'claimed' THEN 'skipped' ELSE dispatch_status END,
             error = @error, updated_at = @now
           WHERE automation_id = @id AND workspace_key = @workspace AND ${OPEN_MANUAL_RUN}`,
      ).run({ id: row.automation_id, workspace: row.workspace_key, error: UNKNOWN_DISPATCH_ERROR, now });
      db.prepare(
        `UPDATE automations SET running = 0, claimed_at = NULL, updated_at = ?
           WHERE automation_id = ? AND workspace_key = ?`,
      ).run(now, row.automation_id, row.workspace_key);
      continue;
    }

    const scheduledAt = row.next_run_at ?? row.retry_at ?? row.claimed_at;
    const runId = `${row.automation_id}:${scheduledAt}`;
    if (scope?.releaseRunId !== undefined && scope.releaseRunId !== runId) continue;
    // 旧的两步认领在插入台账前也可能退出。缺行只补 skipped，绝不能生成可再次发送的 claimed。
    db.prepare(
      `INSERT INTO automation_runs (run_id, automation_id, workspace_key, scheduled_at, trigger,
           dispatch_status, error, attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'schedule', 'skipped', ?, ?, ?, ?) ON CONFLICT(run_id) DO NOTHING`,
    ).run(runId, row.automation_id, row.workspace_key, scheduledAt, UNKNOWN_DISPATCH_ERROR,
      row.dispatch_attempts, row.claimed_at ?? now, now);
    const run = currentScheduleRun(db, row, {
      runId, workspaceKey: row.workspace_key, expectedAttempt: row.dispatch_attempts,
    });
    if (run && wasDispatched(run)) {
      // 真实运行事实先于 ACK 落库；崩溃恢复也必须按成功派发计数，不把已执行的轮次写成跳过。
      completeSchedule(db, row, run, now, computeAutomationNextRunAt(rowToAutomation(row), now));
      continue;
    }
    if (run?.dispatch_status === "claimed") {
      db.prepare(
        `UPDATE automation_runs SET dispatch_status = 'skipped', error = ?, updated_at = ? WHERE run_id = ?`,
      ).run(UNKNOWN_DISPATCH_ERROR, now, runId);
    }
    db.prepare(
      `UPDATE automations
        SET dispatch_status = 'failed_to_dispatch', dispatch_attempts = 0,
            retry_at = NULL, last_error = @error,
            running = 0, claimed_at = NULL, next_run_at = NULL,
            lifecycle_status = CASE WHEN lifecycle_status = 'paused' THEN 'paused' ELSE 'failed' END,
            enabled = 0, updated_at = @now
        WHERE automation_id = @id AND workspace_key = @workspace`,
    ).run({ id: row.automation_id, workspace: row.workspace_key, error: UNKNOWN_DISPATCH_ERROR, now });
  }
}

/** 必须在写事务内复核；runId 在重试时保持不变，尝试号才区分迟到的旧回执。 */
function currentScheduleRun(db: DatabaseSync, row: AutomationRow, receipt: ScheduleReceipt): AutomationRunRow | undefined {
  if (!row.running || row.dispatch_status !== "claimed" || row.next_run_at === null ||
      receipt.workspaceKey !== row.workspace_key || receipt.expectedAttempt !== row.dispatch_attempts) return;
  const id = `${row.automation_id}:${row.next_run_at}`;
  if (receipt.runId !== id) return;
  const run = getRunRow(db, id);
  if (!run || run.automation_id !== row.automation_id || run.workspace_key !== row.workspace_key ||
      run.trigger !== "schedule" || run.scheduled_at !== row.next_run_at ||
      run.attempts !== row.dispatch_attempts || run.dispatch_status === "skipped") return;
  return run;
}

function wasDispatched(run: AutomationRunRow): boolean {
  return run.dispatch_status === "dispatched" || run.session_id !== null || run.outcome !== null;
}

export function markDispatched(db: DatabaseSync, automationId: string, options: DispatchReceipt): void {
  const row = getAutomationRow(db, automationId, options.workspaceKey);
  if (!row) return;
  const run = currentScheduleRun(db, row, options);
  if (!run || run.dispatch_status === "failed_to_dispatch") return;
  completeSchedule(db, row, run, options.dispatchedAt, options.nextRunAt, options.sessionId);
}

/** 同一事务写回准入与计划；不能在两次 await 之间留下已派发却还可回收、重试的定义。 */
function completeSchedule(
  db: DatabaseSync,
  row: AutomationRow,
  run: AutomationRunRow,
  dispatchedAt: number,
  nextRunAt: number | null,
  sessionId?: string | null,
): void {
  db.prepare(
    `UPDATE automation_runs SET dispatch_status = 'dispatched', session_id = COALESCE(session_id, ?),
         error = CASE WHEN outcome IS NULL THEN NULL ELSE error END, updated_at = ? WHERE run_id = ?`,
  ).run(sessionId ?? null, dispatchedAt, run.run_id);
  const runCount = row.run_count + 1;
  const scheduledRunCount = row.scheduled_run_count + 1;
  // 有限次任务（recurring=0）达上限即 completed。未显式设 max_runs 时按一次性任务处理（默认上限 1），
  // 否则一次性 cron 会一直停在 active 并被 cron 反复触发，永不结束。这里必须使用独立的
  // scheduled_run_count；run_count 还包含 manual run，只能用于 Card 累计展示。
  const reachedMax = row.recurring === 0 && scheduledRunCount >= (row.max_runs ?? 1);
  const reachedEnd = row.end_at !== null && (nextRunAt ?? Infinity) > row.end_at;
  const completed = reachedMax || reachedEnd ? 1 : 0;
  // 修复原因：scheduler 回写与 Host 侧暂停（CronPauseSelf / UI setEnabled(false)）跑在两个
  // 独立连接上，旧实现在这里无条件写 lifecycle_status='active'、enabled=1，会把派发窗口内
  // 刚落下的 paused 复活成 active。改为在同一条 UPDATE 里按行的当前值判定（SQLite SET 表达式
  // 读取的是更新前的旧值）：completed 优先收口；否则 enabled=0 的行保持原 lifecycle / enabled，
  // 只记录本次派发；其余仍回 active。不引入二次读取或重试，避免再开新的竞态窗口。
  db
    .prepare(
      `UPDATE automations
        SET run_count = @run_count,
            scheduled_run_count = @scheduled_run_count,
            last_run_at = @dispatched_at,
            dispatch_status = 'dispatched',
            dispatch_attempts = 0,
            retry_at = NULL,
            last_error = NULL,
            running = 0,
            claimed_at = NULL,
            lifecycle_status = CASE
              WHEN @completed = 1 THEN 'completed'
              WHEN enabled = 0 THEN lifecycle_status
              ELSE 'active'
            END,
            enabled = CASE WHEN @completed = 1 THEN 0 ELSE enabled END,
            next_run_at = CASE WHEN @completed = 1 THEN NULL ELSE @next_run_at END,
            updated_at = @now
        WHERE automation_id = @id AND workspace_key = @workspace`,
    )
    .run({
      id: row.automation_id,
      workspace: row.workspace_key,
      run_count: runCount,
      scheduled_run_count: scheduledRunCount,
      dispatched_at: dispatchedAt,
      completed,
      next_run_at: nextRunAt,
      now: dispatchedAt,
    });
}

export function markDispatchFailed(
  db: DatabaseSync,
  computeAutomationNextRunAt: NextRunAt,
  automationId: string,
  options: DispatchFailure,
): void {
  const row = getAutomationRow(db, automationId, options.workspaceKey);
  if (!row) return;
  const run = currentScheduleRun(db, row, options);
  if (!run) return;
  const now = options.failedAt;
  if (wasDispatched(run)) {
    completeSchedule(db, row, run, now, options.nextRunAt ?? computeAutomationNextRunAt(rowToAutomation(row), now));
    return;
  }
  const attempts = row.dispatch_attempts + 1;
  const retry = options.kind === "transient" && attempts < DISPATCH_MAX_ATTEMPTS;
  const advance = options.kind === "transient" && !retry && row.recurring === 1;
  const failed = !retry && !advance;
  db.prepare(
    `UPDATE automation_runs SET dispatch_status = 'failed_to_dispatch', error = ?, updated_at = ?
         WHERE run_id = ? AND dispatch_status = 'claimed'`,
  ).run(options.error, now, run.run_id);
  db.prepare(
    `UPDATE automations SET running = 0, claimed_at = NULL,
           dispatch_status = @status, dispatch_attempts = @attempts, retry_at = @retry_at,
           next_run_at = @next_run_at, last_error = @error, updated_at = @now,
           lifecycle_status = CASE WHEN @failed = 1 THEN 'failed' ELSE lifecycle_status END,
           enabled = CASE WHEN @failed = 1 THEN 0 ELSE enabled END
         WHERE automation_id = @id AND workspace_key = @workspace`,
  ).run({
    id: automationId,
    workspace: row.workspace_key,
    status: advance ? "idle" : "failed_to_dispatch",
    attempts: retry ? attempts : 0,
    retry_at: retry ? computeRetryAt(now, attempts) : null,
    next_run_at: advance ? options.nextRunAt ?? null : row.next_run_at,
    failed: failed ? 1 : 0,
    error: options.error,
    now,
  });
}

export function releaseClaim(
  db: DatabaseSync,
  computeAutomationNextRunAt: NextRunAt,
  automationId: string,
  runId: string,
  workspaceKey: string,
  expectedAttempt: number,
): void {
  const row = getAutomationRow(db, automationId, workspaceKey);
  if (!row || !currentScheduleRun(db, row, { runId, workspaceKey, expectedAttempt })) return;
  settleUnknownClaims(db, computeAutomationNextRunAt, Date.now(), { automationId, workspaceKey, releaseRunId: runId });
}

export function skipAndReschedule(db: DatabaseSync, params: RescheduleParams): void {
  const now = Date.now();
  const owner = getAutomationRow(db, params.automationId, params.workspaceKey);
  if (!owner || owner.next_run_at !== params.scheduledAt) return;
  const run = currentScheduleRun(db, owner, params);
  if (!run || run.dispatch_status === "failed_to_dispatch") return;
  // 失联与真实终态可交错；只要执行端先写入证据，就不能把已准入的一轮归为 skipped。
  if (wasDispatched(run)) {
    completeSchedule(db, owner, run, now, params.nextRunAt);
    return;
  }
  db.prepare(
    `UPDATE automation_runs SET dispatch_status = 'skipped', error = ?, updated_at = ?
         WHERE run_id = ? AND dispatch_status = 'claimed'`,
  ).run(params.reason, now, params.runId);
  if (params.finalize) {
    db.prepare(
      `UPDATE automations
          SET lifecycle_status = 'completed', enabled = 0, next_run_at = NULL,
              running = 0, claimed_at = NULL,
              dispatch_status = 'idle', dispatch_attempts = 0, retry_at = NULL,
              updated_at = @now
          WHERE automation_id = @id`,
    ).run({ id: params.automationId, now });
  } else {
    db.prepare(
      `UPDATE automations
          SET next_run_at = @next_run_at, running = 0, claimed_at = NULL,
              dispatch_status = 'idle', dispatch_attempts = 0, retry_at = NULL,
              updated_at = @now
          WHERE automation_id = @id`,
    ).run({ id: params.automationId, next_run_at: params.nextRunAt, now });
  }
}

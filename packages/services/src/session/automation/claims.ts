import type { DatabaseSync } from "node:sqlite";
import type { ModelSelection, ZCodeAutomation } from "@zcode/shared";
import type { AutomationRow, ClaimedManualAutomationRun, PendingManualRun, RunIdentity } from "./contract.js";
import { UNKNOWN_DISPATCH_ERROR } from "./ledger.js";
import { rowToAutomation, rowToRun, serializeAutomationModelSelection } from "./rows.js";

/** 调用方在同一写事务中先处理失联认领；计划锁和本轮台账必须一起提交。 */
export function claimDue(db: DatabaseSync, now: number): ZCodeAutomation[] {
  // 截止日期只阻止新认领；直接清在途锁会让后继绕过尚未结束的 manual/定时轮次。
  db.prepare(
    `UPDATE automations
        SET lifecycle_status = 'completed', enabled = 0, next_run_at = NULL,
            retry_at = NULL, updated_at = @now
        WHERE enabled = 1 AND running = 0 AND end_at IS NOT NULL AND end_at < @now`,
  ).run({ now });
  // 认领条件：enabled 且未在途。
  // - 有 retry_at（transient 退避中）：只按 retry_at 到期认领，忽略 next_run_at——
  //   否则 next_run_at 仍停在过去会让退避被绕过、每 tick 立即重试。next_run_at 保持不变，
  //   保证重试复用同一个 runId（scheduler 以 next_run_at 作 scheduledAt）。
  // - 无 retry_at：按 next_run_at 到期认领。
  const dueRows = db
    .prepare(
      `SELECT * FROM automations
          WHERE enabled = 1 AND lifecycle_status = 'active' AND running = 0
            AND next_run_at IS NOT NULL
            AND (
              (retry_at IS NOT NULL AND retry_at <= @now)
              OR (retry_at IS NULL AND next_run_at IS NOT NULL AND next_run_at <= @now)
            )`,
    )
    .all({ now }) as unknown as AutomationRow[];
  const claimed: ZCodeAutomation[] = [];
  const claim = db.prepare(
    `UPDATE automations
        SET running = 1, claimed_at = @now, dispatch_status = 'claimed', updated_at = @now
        WHERE automation_id = @id AND running = 0`,
  );
  for (const row of dueRows) {
    const res = claim.run({ id: row.automation_id, now });
    if (res.changes === 1) {
      // 若锁和台账分开提交，退出、取消和重试可在两步之间把旧轮重新开放。
      const acquired = writeRunClaimed(db, {
        runId: `${row.automation_id}:${row.next_run_at}`,
        automationId: row.automation_id,
        workspaceKey: row.workspace_key,
        scheduledAt: row.next_run_at,
        trigger: "schedule",
      }, now);
      if (!acquired) {
        // 同一触发点已有不可重放的历史，或退避凭据缺失。只封住本定义，不改既有台账。
        db.prepare(
          `UPDATE automations SET running = 0, claimed_at = NULL, enabled = 0,
                 dispatch_status = 'failed_to_dispatch', lifecycle_status = 'failed',
                 next_run_at = NULL, retry_at = NULL, last_error = ?
               WHERE automation_id = ? AND workspace_key = ?`,
        ).run(UNKNOWN_DISPATCH_ERROR, row.automation_id, row.workspace_key);
        continue;
      }
      claimed.push(
        rowToAutomation({
          ...row,
          running: 1,
          claimed_at: now,
          dispatch_status: "claimed",
        }),
      );
    }
  }
  return claimed;
}

export function claimManualRuns(db: DatabaseSync, now: number): ClaimedManualAutomationRun[] {
  const rows = db
    .prepare(
      `SELECT
            a.automation_id AS a_automation_id,
            a.title AS a_title,
            a.cron_expr AS a_cron_expr,
            a.prompt AS a_prompt,
            a.model AS a_model,
            a.provider AS a_provider,
            a.model_selection AS a_model_selection,
            a.mode AS a_mode,
            a.thought_level AS a_thought_level,
            a.workspace_key AS a_workspace_key,
            a.workspace_path AS a_workspace_path,
            a.workspace_identity AS a_workspace_identity,
            a.project_id AS a_project_id,
            a.host_id AS a_host_id,
            a.additional_directories AS a_additional_directories,
            a.target_task_id AS a_target_task_id,
            a.location_kind AS a_location_kind,
            a.recurring AS a_recurring,
            a.max_runs AS a_max_runs,
            a.end_at AS a_end_at,
            a.schedule_rule AS a_schedule_rule,
            a.schedule_edited_by_user AS a_schedule_edited_by_user,
            a.run_count AS a_run_count,
            a.scheduled_run_count AS a_scheduled_run_count,
            a.enabled AS a_enabled,
            a.lifecycle_status AS a_lifecycle_status,
            a.next_run_at AS a_next_run_at,
            a.last_run_at AS a_last_run_at,
            a.running AS a_running,
            a.claimed_at AS a_claimed_at,
            a.dispatch_status AS a_dispatch_status,
            a.dispatch_attempts AS a_dispatch_attempts,
            a.retry_at AS a_retry_at,
            a.last_error AS a_last_error,
            a.bot_delivery_target AS a_bot_delivery_target,
            a.created_at AS a_created_at,
            a.updated_at AS a_updated_at,
            r.run_id AS r_run_id,
            r.automation_id AS r_automation_id,
            r.workspace_key AS r_workspace_key,
            r.scheduled_at AS r_scheduled_at,
            r.trigger AS r_trigger,
            r.model_selection AS r_model_selection,
            r.dispatch_status AS r_dispatch_status,
            r.outcome AS r_outcome,
            r.session_id AS r_session_id,
            r.error AS r_error,
            r.attempts AS r_attempts,
            r.created_at AS r_created_at,
            r.updated_at AS r_updated_at
          FROM automation_runs r
          JOIN automations a ON a.automation_id = r.automation_id AND a.workspace_key = r.workspace_key
          WHERE r.trigger = 'manual'
            AND r.dispatch_status = 'claimed'
            AND r.outcome IS NULL AND r.session_id IS NULL
            AND a.running = 0
            AND r.attempts = 0
          ORDER BY r.created_at ASC`,
    )
    // attempts > 0 已交给过 Host；时间流逝和锁缺席都不构成可安全重派的证据。
    .all() as unknown as Array<Record<string, unknown>>;

  const claimed: ClaimedManualAutomationRun[] = [];
  const claimAutomation = db.prepare(
    `UPDATE automations
        SET running = 1, claimed_at = @now, updated_at = @now
        WHERE automation_id = @id AND running = 0`,
  );
  const claimRun = db.prepare(
    `UPDATE automation_runs
        SET attempts = attempts + 1, updated_at = @now
        WHERE run_id = @run_id AND trigger = 'manual' AND dispatch_status = 'claimed'`,
  );

  for (const row of rows) {
    const automationId = row["a_automation_id"] as string;
    const runId = row["r_run_id"] as string;
    const res = claimAutomation.run({ id: automationId, now });
    if (res.changes !== 1) continue;
    claimRun.run({ run_id: runId, now });
    claimed.push({
      automation: rowToAutomation({
        automation_id: automationId,
        title: row["a_title"] as string,
        cron_expr: row["a_cron_expr"] as string,
        prompt: row["a_prompt"] as string,
        model: (row["a_model"] as string | null) ?? null,
        provider: (row["a_provider"] as string | null) ?? null,
        model_selection: (row["a_model_selection"] as string | null) ?? null,
        mode: (row["a_mode"] as string | null) ?? null,
        thought_level: (row["a_thought_level"] as string | null) ?? null,
        workspace_key: row["a_workspace_key"] as string,
        workspace_path: row["a_workspace_path"] as string,
        workspace_identity: (row["a_workspace_identity"] as string | null) ?? null,
        project_id: row["a_project_id"] as string | null,
        host_id: row["a_host_id"] as string | null,
        additional_directories: row["a_additional_directories"] as string | null,
        target_task_id: (row["a_target_task_id"] as string | null) ?? null,
        location_kind: row["a_location_kind"] as string,
        recurring: row["a_recurring"] as number,
        max_runs: (row["a_max_runs"] as number | null) ?? null,
        end_at: (row["a_end_at"] as number | null) ?? null,
        schedule_rule: (row["a_schedule_rule"] as string | null) ?? null,
        schedule_edited_by_user: row["a_schedule_edited_by_user"] as number,
        run_count: row["a_run_count"] as number,
        scheduled_run_count: row["a_scheduled_run_count"] as number,
        enabled: row["a_enabled"] as number,
        lifecycle_status: row["a_lifecycle_status"] as string,
        next_run_at: (row["a_next_run_at"] as number | null) ?? null,
        last_run_at: (row["a_last_run_at"] as number | null) ?? null,
        running: 1,
        claimed_at: now,
        dispatch_status: row["a_dispatch_status"] as string,
        dispatch_attempts: row["a_dispatch_attempts"] as number,
        retry_at: (row["a_retry_at"] as number | null) ?? null,
        last_error: (row["a_last_error"] as string | null) ?? null,
        bot_delivery_target: (row["a_bot_delivery_target"] as string | null) ?? null,
        created_at: row["a_created_at"] as number,
        updated_at: now,
      }),
      run: rowToRun({
        run_id: runId,
        automation_id: row["r_automation_id"] as string,
        workspace_key: row["r_workspace_key"] as string,
        scheduled_at: (row["r_scheduled_at"] as number | null) ?? null,
        trigger: row["r_trigger"] as string,
        model_selection: (row["r_model_selection"] as string | null) ?? null,
        dispatch_status: row["r_dispatch_status"] as string,
        outcome: (row["r_outcome"] as string | null) ?? null,
        session_id: (row["r_session_id"] as string | null) ?? null,
        error: (row["r_error"] as string | null) ?? null,
        attempts: (row["r_attempts"] as number) + 1,
        created_at: row["r_created_at"] as number,
        updated_at: now,
      }),
    });
  }
  return claimed;
}

export function enqueueManualRun(db: DatabaseSync, params: PendingManualRun, now: number): void {
  writeRunClaimed(db, params, now);
}

function writeRunClaimed(
  db: DatabaseSync,
  params: Omit<RunIdentity, "expectedAttempt"> & { modelSelection?: ModelSelection },
  now: number,
): boolean {
  const inserted = db
    .prepare(
      `INSERT INTO automation_runs (
          run_id, automation_id, workspace_key, scheduled_at, trigger,
          model_selection, dispatch_status, attempts, created_at, updated_at
        ) SELECT @run_id, @automation_id, @workspace_key, @scheduled_at, @trigger, @model_selection, 'claimed', 0, @now, @now
        WHERE EXISTS (
          SELECT 1 FROM automations a
          WHERE a.automation_id = @automation_id AND a.workspace_key = @workspace_key
            AND (@trigger = 'manual' OR (
              a.running = 1 AND a.dispatch_status = 'claimed' AND a.next_run_at = @scheduled_at
              AND @run_id = a.automation_id || ':' || a.next_run_at
              AND ((a.dispatch_attempts = 0 AND a.retry_at IS NULL)
                OR (a.retry_at IS NOT NULL AND a.retry_at <= @now AND a.dispatch_attempts > 0
                  AND EXISTS (SELECT 1 FROM automation_runs previous WHERE previous.run_id = @run_id)))
            ))
        )
        ON CONFLICT(run_id) DO UPDATE SET
          dispatch_status = 'claimed',
          model_selection = COALESCE(automation_runs.model_selection, excluded.model_selection),
          error = NULL,
          attempts = attempts + 1,
          updated_at = excluded.updated_at
        WHERE automation_runs.dispatch_status = 'failed_to_dispatch'
          AND automation_runs.outcome IS NULL AND automation_runs.session_id IS NULL
          AND automation_runs.automation_id = excluded.automation_id
          AND automation_runs.workspace_key = excluded.workspace_key
          AND automation_runs.scheduled_at IS excluded.scheduled_at
          AND automation_runs.trigger = 'schedule' AND excluded.trigger = 'schedule'
          AND EXISTS (
            SELECT 1 FROM automations a
            WHERE a.automation_id = @automation_id AND a.workspace_key = @workspace_key
              AND a.running = 1 AND a.dispatch_status = 'claimed'
              AND a.next_run_at IS @scheduled_at AND a.retry_at IS NOT NULL
              AND a.dispatch_attempts = automation_runs.attempts + 1
          )`,
    )
    .run({
      run_id: params.runId,
      automation_id: params.automationId,
      workspace_key: params.workspaceKey,
      scheduled_at: params.scheduledAt,
      trigger: params.trigger,
      model_selection: serializeAutomationModelSelection(params.modelSelection),
      now,
    });
  return inserted.changes === 1;
}

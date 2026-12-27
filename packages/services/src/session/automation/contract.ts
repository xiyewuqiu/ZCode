import type { ModelSelection, ZCodeAutomation, ZCodeAutomationRun, ZCodeAutomationTrigger } from "@zcode/shared";

/** 调用者提供原有领域计算；持有 SQLite 写锁期间不跨异步边界。 */
export type NextRunAt = (automation: ZCodeAutomation, now: number) => number | null;

export type ScheduleReceipt = {
  runId: string;
  workspaceKey: string;
  expectedAttempt: number;
};

export type RunIdentity = ScheduleReceipt & Pick<ZCodeAutomationRun, "automationId" | "trigger"> & {
  scheduledAt: number | null;
};

export type DispatchReceipt = ScheduleReceipt & {
  dispatchedAt: number;
  nextRunAt: number | null;
  sessionId?: string | null;
};

export type DispatchFailure = ScheduleReceipt & {
  failedAt: number;
  error: string;
  kind: "transient" | "permanent";
  /** transient 达上限后，循环任务的下一个正常 next_run_at（调用方重算）。 */
  nextRunAt?: number | null;
};

export type RescheduleParams = ScheduleReceipt & {
  automationId: string;
  scheduledAt: number | null;
  reason: string;
  nextRunAt: number | null;
  finalize?: boolean;
};

export type ManualDispatch = {
  runId: string;
  workspaceKey?: string;
  expectedAttempt?: number;
  sessionId?: string | null;
  dispatchedAt: number;
};

export type PendingManualRun = Omit<RunIdentity, "expectedAttempt"> & {
  trigger: "manual";
  modelSelection?: ModelSelection;
};

export type SkippedRun = {
  runId: string;
  automationId: string;
  workspaceKey: string;
  scheduledAt: number | null;
  trigger: ZCodeAutomationTrigger;
  reason: string;
};

export interface ClaimedManualAutomationRun {
  automation: ZCodeAutomation;
  run: ZCodeAutomationRun;
}

export interface AutomationRow {
  automation_id: string;
  title: string;
  cron_expr: string;
  prompt: string;
  model: string | null;
  provider: string | null;
  mode: string | null;
  thought_level: string | null;
  model_selection: string | null;
  workspace_key: string;
  workspace_path: string;
  workspace_identity: string | null;
  project_id?: string | null;
  host_id?: string | null;
  additional_directories?: string | null;
  target_task_id: string | null;
  bot_delivery_target: string | null;
  location_kind: string;
  recurring: number;
  max_runs: number | null;
  end_at: number | null;
  schedule_rule: string | null;
  schedule_edited_by_user: number;
  run_count: number;
  scheduled_run_count: number;
  enabled: number;
  lifecycle_status: string;
  next_run_at: number | null;
  last_run_at: number | null;
  running: number;
  claimed_at: number | null;
  dispatch_status: string;
  dispatch_attempts: number;
  retry_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export interface AutomationRunRow {
  run_id: string;
  automation_id: string;
  workspace_key: string;
  scheduled_at: number | null;
  trigger: string;
  model_selection: string | null;
  dispatch_status: string;
  outcome: string | null;
  session_id: string | null;
  error: string | null;
  attempts: number;
  created_at: number;
  updated_at: number;
}

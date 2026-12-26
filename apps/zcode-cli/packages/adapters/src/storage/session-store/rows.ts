export interface SessionRow {
  owner_project_path: string | null;
  id: string;
  project_id: string;
  workspace_id: string | null;
  parent_id: string | null;
  trace_id: string | null;
  task_type: string;
  slug: string;
  directory: string;
  path: string | null;
  title: string;
  title_source: string | null;
  title_message_id: string | null;
  version: string;
  share_url: string | null;
  summary_additions: number | null;
  summary_deletions: number | null;
  summary_files: number | null;
  summary_diffs: string | null;
  revert: string | null;
  permission: string | null;
  time_created: number;
  time_updated: number;
  time_title_updated: number | null;
  time_compacting: number | null;
  time_deleted: number | null;
  last_outcome: "completed" | "error" | "interrupted" | null;
}

export interface MessageRow {
  id: string;
  session_id: string;
  sequence: number | null;
  time_created: number;
  time_updated: number;
  data: string;
}

export interface PartRow {
  id: string;
  message_id: string;
  session_id: string;
  sequence: number | null;
  time_created: number;
  time_updated: number;
  data: string;
}

export interface SessionEntryRow {
  id: string;
  session_id: string;
  type: string;
  time_created: number;
  time_updated: number;
  data: string;
}

export interface SessionInputRow {
  id: string;
  session_id: string;
  kind: string;
  delivery: string;
  payload: string;
  admitted_sequence: number;
  promoted_sequence: number | null;
  promoted_message_id: string | null;
  status: string;
  status_reason: string | null;
  time_created: number;
  time_updated: number;
}

export interface TodoRow {
  session_id: string;
  content: string;
  status: string;
  priority: string;
  position: number;
  time_created: number;
  time_updated: number;
}

export interface SessionTargetRow {
  session_id: string;
  target_id: string;
  objective: string;
  summary_title: string | null;
  status: string;
  token_budget: number | null;
  tokens_used: number;
  time_used_seconds: number;
  active_input_id: string | null;
  active_run_started_at: number | null;
  active_run_last_seen_at: number | null;
  time_created: number;
  time_updated: number;
}

export type JournalCell = string | number | null;

export const SESSION_ENTRY_COLUMNS = [
  "id",
  "session_id",
  "type",
  "time_created",
  "time_updated",
  "data",
] as const;

export const SESSION_INPUT_COLUMNS = [
  "id",
  "session_id",
  "kind",
  "delivery",
  "payload",
  "admitted_sequence",
  "promoted_sequence",
  "promoted_message_id",
  "status",
  "status_reason",
  "time_created",
  "time_updated",
] as const;

export const TODO_COLUMNS = [
  "session_id",
  "content",
  "status",
  "priority",
  "position",
  "time_created",
  "time_updated",
] as const;

export const SESSION_TARGET_COLUMNS = [
  "session_id",
  "target_id",
  "objective",
  "summary_title",
  "status",
  "token_budget",
  "tokens_used",
  "time_used_seconds",
  "active_input_id",
  "active_run_started_at",
  "active_run_last_seen_at",
  "time_created",
  "time_updated",
] as const;

export const MODEL_USAGE_COLUMNS = [
  "id",
  "logical_request_id",
  "attempt_index",
  "session_id",
  "turn_id",
  "trace_id",
  "span_id",
  "assistant_message_id",
  "parent_user_message_id",
  "query_source",
  "provider_id",
  "model_id",
  "variant",
  "agent",
  "mode",
  "task_type",
  "status",
  "started_at",
  "first_token_at",
  "completed_at",
  "duration_ms",
  "time_to_first_token_ms",
  "finish_reason",
  "tool_call_count",
  "input_tokens",
  "output_tokens",
  "reasoning_tokens",
  "cache_creation_input_tokens",
  "cache_read_input_tokens",
  "provider_total_tokens",
  "computed_total_tokens",
  "retry_count",
  "retryable",
  "cancelled_by_user",
  "context_exceeded",
  "error_type",
  "error_code",
  "error_message",
  "raw_usage_json",
  "provider_metadata_json",
] as const;

export const TOOL_USAGE_COLUMNS = [
  "id",
  "session_id",
  "turn_id",
  "trace_id",
  "tool_call_id",
  "tool_name",
  "side_effect_scope",
  "read_only",
  "destructive",
  "approval_status",
  "status",
  "started_at",
  "first_output_at",
  "completed_at",
  "duration_ms",
  "time_to_first_output_ms",
  "exit_code",
  "output_bytes",
  "stdout_bytes",
  "stderr_bytes",
  "truncated",
  "retry_count",
  "retryable",
  "cancelled_by_user",
  "error_type",
  "error_code",
  "error_message",
] as const;

export const TURN_USAGE_COLUMNS = [
  "session_id",
  "turn_id",
  "trace_id",
  "user_message_id",
  "status",
  "started_at",
  "first_model_start_at",
  "first_token_at",
  "completed_at",
  "duration_ms",
  "time_to_first_token_ms",
  "model_request_count",
  "model_retry_count",
  "tool_call_count",
  "tool_error_count",
  "input_tokens",
  "output_tokens",
  "reasoning_tokens",
  "cache_creation_input_tokens",
  "cache_read_input_tokens",
  "computed_total_tokens",
  "retryable",
  "cancelled_by_user",
  "context_exceeded",
  "error_type",
  "error_code",
] as const;

export type ModelUsageRow = {
  [K in (typeof MODEL_USAGE_COLUMNS)[number]]: JournalCell;
} & { id: string; session_id: string };

export type ToolUsageRow = {
  [K in (typeof TOOL_USAGE_COLUMNS)[number]]: JournalCell;
} & { id: string; session_id: string };

export type TurnUsageRow = {
  [K in (typeof TURN_USAGE_COLUMNS)[number]]: JournalCell;
} & { session_id: string; turn_id: string };

export interface LocalSettingRow {
  value: string;
}

export interface InputHistoryRow {
  id: string;
  project_id: string;
  session_id: string | null;
  text: string;
  attachments: string | null;
  kind: string;
  time_created: number;
}

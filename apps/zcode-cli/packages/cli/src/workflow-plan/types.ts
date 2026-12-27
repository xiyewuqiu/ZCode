export const PLAN_SCHEMA = "zcode.plan" as const;
export const PLAN_SCHEMA_VERSION = 1 as const;

export const PLAN_TASK_STATUSES = ["pending", "claimed", "failed", "unknown", "completed", "skipped"] as const;
export type PlanTaskStatus = (typeof PLAN_TASK_STATUSES)[number];

export const PLAN_EVIDENCE_KINDS = ["file", "command", "workflow", "note"] as const;
export type PlanEvidenceKind = (typeof PLAN_EVIDENCE_KINDS)[number];

export interface PlanEvidence {
  id: string;
  kind: PlanEvidenceKind;
  value: string;
  summary?: string;
  verified: boolean;
  recordedAt: string;
}

export interface PlanClaim {
  actorId: string;
  claimedAt: string;
}

export interface PlanDispatch {
  id: string;
  version: number;
  runId?: string;
  sequence?: number;
  reportSequence?: number;
  resumable?: boolean;
}

export interface PlanTask {
  id: string;
  title: string;
  description?: string;
  lane?: string;
  dependsOn: string[];
  status: PlanTaskStatus;
  claim?: PlanClaim;
  checkpoint?: { summary: string; version: number; recordedAt: string; fromActorId?: string };
  /** 旧快照可缺省；新完成和证据在同一版提交。 */
  completedVersion?: number;
  failure?: { reason: string; version: number; recordedAt: string };
  dispatch?: PlanDispatch;
  evidence: PlanEvidence[];
  evidenceRequired?: boolean;
}

export interface PlanDocument {
  schema: typeof PLAN_SCHEMA;
  schemaVersion: typeof PLAN_SCHEMA_VERSION;
  planId: string;
  version: number;
  title: string;
  objective: string;
  createdAt: string;
  updatedAt: string;
  tasks: PlanTask[];
}

export interface PlanTaskInput {
  id: string;
  title: string;
  description?: string;
  lane?: string;
  dependsOn?: string[];
  status?: "pending";
  evidence?: [];
  evidenceRequired?: boolean;
}

export interface CreatePlanInput {
  schema?: typeof PLAN_SCHEMA;
  schemaVersion?: typeof PLAN_SCHEMA_VERSION;
  version?: 0 | 1;
  planId: string;
  title: string;
  objective: string;
  tasks: PlanTaskInput[];
  createdAt?: string;
  updatedAt?: string;
}

export interface PlanTaskUpdate {
  id: string;
  title?: string;
  description?: string;
  lane?: string;
  dependsOn?: string[];
  evidenceRequired?: boolean;
}

export interface PlanAmendment {
  title?: string;
  objective?: string;
  addTasks?: PlanTaskInput[];
  updateTasks?: PlanTaskUpdate[];
  removeTaskIds?: string[];
  reason: string;
}

export type PlanConflictReason =
  | "lock_unavailable"
  | "settlement_unconfirmed"
  | "version_conflict"
  | "task_conflict"
  | "not_claimable"
  | "not_completable"
  | "evidence_required";

export class PlanConflictError extends Error {
  readonly name = "PlanConflictError";

  constructor(
    readonly reason: PlanConflictReason,
    readonly details: {
      planId: string;
      operation: string;
      expectedVersion: number;
      actualVersion: number | null;
      dispatchId?: string;
      runId?: string;
      taskId?: string;
      actorId?: string;
      exitCode?: number;
      message?: string;
    },
    options?: ErrorOptions,
  ) {
    super(
      details.message ??
        `Plan ${details.planId} ${operationLabel(details.operation)} conflicted: ${reason}`,
      options,
    );
  }
}

export class PlanNotFoundError extends Error {
  readonly name = "PlanNotFoundError";

  constructor(readonly planId: string) {
    super(`Plan not found: ${planId}`);
  }
}

export class PlanValidationError extends Error {
  readonly name = "PlanValidationError";

  constructor(readonly issues: readonly PlanValidationIssue[]) {
    super(issues.map((issue) => `${issue.path}: ${issue.message}`).join("\n"));
  }
}

export type PlanValidationIssueCode =
  | "invalid_document"
  | "invalid_schema"
  | "invalid_version"
  | "invalid_field"
  | "duplicate_task"
  | "duplicate_dependency"
  | "unresolved_dependency"
  | "lane_conflict"
  | "missing_dependency"
  | "self_dependency"
  | "cycle"
  | "invalid_claim"
  | "invalid_evidence"
  | "evidence_required";

export interface PlanValidationIssue {
  code: PlanValidationIssueCode;
  path: string;
  message: string;
}

function operationLabel(operation: string): string {
  return operation.length > 0 ? operation : "operation";
}

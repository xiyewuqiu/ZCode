// 计划命令与调用方共用这一个出口；模块内部只依赖定义文件，避免反向导入入口。
export { runPlanCommand, type PlanCommandDependencies, type PlanCommandIO } from "./command.js";
export {
  PLAN_EVIDENCE_KINDS,
  PLAN_SCHEMA,
  PLAN_SCHEMA_VERSION,
  PLAN_TASK_STATUSES,
  PlanConflictError,
  PlanNotFoundError,
  PlanValidationError,
} from "./types.js";
export type {
  CreatePlanInput,
  PlanAmendment,
  PlanClaim,
  PlanConflictReason,
  PlanDispatch,
  PlanDocument,
  PlanEvidence,
  PlanEvidenceKind,
  PlanTask,
  PlanTaskInput,
  PlanTaskStatus,
  PlanTaskUpdate,
  PlanValidationIssue,
  PlanValidationIssueCode,
} from "./types.js";
export {
  buildPlanGraph,
  completionVersion,
  dependenciesResolved,
  readyTaskIds,
  taskAvailable,
  topologicalOrder,
} from "./graph.js";
export type { PlanGraph } from "./graph.js";
export { isRecord, parsePlanEvidence, validatePlan, type PlanValidationResult } from "./validation.js";
export { applyPlanAmendment, parsePlanAmendment } from "./amendment.js";
export type { PlanWorkflowInput, PlanWorkflowResult, PlanWorkflowRunner } from "./workflow.js";
export { createFilePlanStore } from "./store.js";
export type {
  AmendPlanInput,
  CheckpointPlanInput,
  ClaimPlanInput,
  CompletePlanInput,
  FilePlanStore,
  PlanMutationResult,
  PlanReadResult,
  PlanRunResult,
} from "./store.js";

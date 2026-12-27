export { AgentRuntime } from "./runtime/agent-runtime.js";
export { createExternalTurnFaultError } from "./runtime/helpers/turn-errors.js";
export {
  repairPersistedRemoteSessionPaths,
  resolveRemoteWorkspaceExecutionPath,
} from "./runtime/helpers/persisted-remote-session-path-repair.js";
// 「按值把一段转录复制进另一个会话」的克隆器。fork 之外的第二个消费者是 dwf 的 amend-resume
// 转录截断（bootstrap 的 workflow-actor-transcript.ts）：同一个动作——新会话用本地 id 续写，
// parentID / part 内嵌锚点随之重映射。导出而不是让它再写一份，是因为漏掉任何一处重映射的症状
// （悬空 parentID、指向父会话的锚点）离成因都很远。
export { cloneMessageForFork, clonePartForFork } from "./runtime/helpers/turn/fork-messages.js";
// context 组成：bootstrap 的 v4 contextComposition 处理器消费查询结果类型。
export type {
  ContextCompositionChangeListener,
  ContextCompositionChangeReason,
  ContextCompositionMeasurement,
  ContextCompositionQuery,
} from "./runtime/context-composition/index.js";
// 手机远控输入预测：bootstrap 的 v4 inputPrediction 处理器直接消费这些纯函数。
export {
  decideInputPrediction,
  generateInputPredictionCandidates,
  normalizeInputPredictionDraft,
  inputPredictionMinTurns,
  INPUT_PREDICTION_QUERY_SOURCE,
} from "./runtime/methods/input-prediction-sidecar.js";
export type {
  InputPredictionCandidate,
  InputPredictionModelCall,
  InputPredictionOutcome,
  InputPredictionTurnContext,
} from "./runtime/methods/input-prediction-sidecar.js";
export type {
  ChildClientPortsContext,
  ClientFacingPorts,
} from "./runtime/helpers/child-client-ports.js";
export type {
  WorkspaceGenerateTextInput,
  WorkspaceGenerateTextResult,
} from "./runtime/methods/workspace-generate-text.js";
export type { StartSavedWorkflowRunResult } from "./runtime/methods/dynamic-workflow-run-start.js";
export type {
  AmendWorkflowRunSettingsInput,
  AmendWorkflowRunSettingsResult,
} from "./runtime/methods/dynamic-workflow-run-settings.js";
export type {
  ActiveTurnInfo,
  AgentRuntimeConfig,
  AgentRuntimeDeps,
  ConversationRewindResult,
  EditPendingInputOptions,
  EditPendingInputResult,
  ExecuteTurnOptions,
  LockPendingInputEditResult,
  McpStartupPolicy,
  ModelExecutionContext,
  PromptAdmissionOptions,
  PromptAdmissionReceipt,
  PermissionDecisionResult,
  ProviderRuntimeHeadersPort,
  ResumeSessionOptions,
  ResumeSessionResult,
  StopActiveForegroundExecutionOptions,
  StopActiveForegroundExecutionResult,
  StableConversationForkTargetCwd,
  TurnResult,
  WorkspaceCheckpointSummary,
  WorkspaceFileRewindApplyResult,
  WorkspaceFileRewindPreview,
  WorkspaceForkResult,
  WorkspaceRewindRestoredFile,
  WorkspaceRewindResult,
} from "./runtime/types.js";

import type { AgentRuntime } from "./runtime/agent-runtime.js";
import type { AgentRuntimeConfig } from "./runtime/types.js";

export interface RuntimeFactory {
  create(config: AgentRuntimeConfig): Promise<AgentRuntime>;
}

// 兼容直接使用本入口的 Runtime 和 CLI 测试；新增内部 helper 不随文件自动公开。
export {
  isResolvablePermissionBroker,
  isInspectablePermissionBroker,
} from "./permission-broker.js";
export {
  type ClientFacingPorts,
  type ChildClientPortsContext,
  deriveChildClientPorts,
} from "./child-client-ports.js";
export { parseCompactCommand, parseRewindCommand } from "./commands.js";
export {
  WORKSPACE_CHECKPOINT_CONTENT_TYPE,
  getFileMutationCheckpointCandidate,
  stringifyWorkspaceCheckpointArtifact,
  selectCheckpointForRewind,
  selectCheckpointForMessage,
  selectCheckpointsForMessages,
  selectCheckpointForMessages,
  activeSuffixMessageIdsForRewind,
  previewTextFromMessage,
  buildMessageRewindEvaluationItems,
  buildRewindEvaluationItems,
  formatConversationRewindNoticeBody,
  formatWorkspaceRewindNoticeBody,
  formatWorkspaceForkNoticeBody,
  formatWorkspaceForkAtMessageNoticeBody,
  formatConversationForkNoticeBody,
  formatUnavailableRewindResponse,
} from "./rewind.js";
export {
  findLatestUserMessageFromEnd,
  measureUtf8Bytes,
  MAX_TURN_STEER_INPUT_BYTES,
  previewInput,
} from "./steering.js";
export { cloneMessageForFork, clonePartForFork } from "./turn/fork-messages.js";
export { isRuntimeDiffHunk, isPlainRecord, objectKeys, stringProperty } from "./data.js";
export {
  isHiddenReminderMessage,
  getLatestActiveSessionMessageId,
  findLatestRealUserMessageIndex,
  isMetaUserContextMessage,
  buildUserContentFromTurn,
  buildRuntimeUserEntriesFromTurn,
  formatBrowserAmbientUserInput,
} from "./conversation.js";
export {
  RUNTIME_MODE_REMINDER_CONFIG,
  TODO_REMINDER_CONFIG,
  buildSilentTurnReminderBody,
  type TodoReminderTurnCounts,
  buildDateChangeReminderBody,
  runtimeMetadataForSyntheticUserMessageSource,
  getTodoReminderTurnCounts,
  shouldBuildTodoReminder,
  buildTodoReminderBody,
  buildRuntimeModeReminderBodyForTask,
  buildRuntimeModeReminderBody,
  buildPlanModeExitReminderBody,
  hasFullRuntimeModeReminder,
  OUTPUT_STYLE_RESET_REMINDER,
  buildOutputStyleInstructionsBody,
  buildRuntimeOutputStyleReminderBody,
  LANGUAGE_CLEARED_REMINDER,
  buildLanguageReminderBody,
  languageOfReminderBody,
} from "./runtime-reminders.js";
export {
  type RuntimeMicrocompactResult,
  defaultCompactPhaseForTrigger,
  defaultCompactReasonForTrigger,
  compactFailureReasonFromError,
  buildPostCompactRuntimeEntries,
  getTrailingRuntimeUserEntries,
  maybeLocalMicrocompactRuntimeEntries,
  replaceReadFileStateAfterCompact,
  restorePostCompactFiles,
  type CompactEntrySelection,
  countCompactPreservedRuntimeMessages,
  estimateRuntimeEntryTokens,
  getRuntimeEntriesToSummarize,
  hasEnoughRuntimeEntriesToCompact,
  selectCompactEntries,
  selectCompactEntriesAfterPromptTooLong,
  selectCompactEntriesForInitialPromptTooLong,
  truncateCompactSummaryRequestEntriesAfterPromptTooLong,
} from "./compact.js";
export {
  type CompactMediaPlaceholderProjection,
  projectCompactMediaForRetry,
  logCompactMediaRetryProjection,
} from "./compact-media.js";
export {
  emptyTokenUsageInfo,
  toTokenUsageInfo,
  toRecordInput,
  stringifyToolResultOutput,
  modelContentForToolResult,
  isErrorForToolResult,
  toolBatchModelEntries,
  stringifyForEstimation,
  messageEstimationText,
  toolEstimationText,
  parseMcpToolName,
  findParallelGroupIndex,
} from "./tool-result.js";
export {
  readRawFinishReason,
  isContextExceededFinishReason,
  isContentFilteredEmptyModelResult,
  createContentFilteredModelResultError,
  createModelContextExceededFinishError,
  createCompactRapidRefillError,
  isSuspiciousEmptyModelResult,
  createSuspiciousEmptyModelResultError,
  buildSuspiciousEmptyDiagnostics,
  finalizeSuspiciousEmptyModelResult,
  tryCreateProviderBusinessModelErrorFromMetadata,
  normalizeStreamError,
  isModelContextExceededError,
  isModelContextExceededMarker,
  isModelMediaTooLargeError,
} from "./model-errors.js";
export {
  type SettledToolCallForAnomaly,
  detectRepeatedToolCallWarnings,
  detectRepeatedToolResultWarnings,
  detectToolCallBudgetWarning,
  buildRepeatedToolCallReminderBody,
  buildRepeatedToolResultReminderBody,
  buildToolCallBudgetReminderBody,
  buildRepeatedToolCallSignature,
  stableJson,
} from "./model-anomaly.js";
export {
  MODEL_REPETITION_LOOP_ERROR_CODE,
  MODEL_REPETITION_LOOP_ERROR_NAME,
  type RepetitionLoopStreamKind,
  type RepetitionLoopDetection,
  type RepetitionLoopDetector,
  createRepetitionLoopDetector,
  type ModelRepetitionLoopError,
  createModelRepetitionLoopError,
  isModelRepetitionLoopError,
} from "./repetition-loop.js";
export {
  createExternalTurnFaultError,
  isExternalTurnFault,
  createTurnAbortScope,
  throwIfTurnAborted,
  createTurnFailureError,
  createTurnCancelledError,
  appendTurnOutcomeEvent,
  isTurnCancellationError,
  projectExecutionErrorPayload,
} from "./turn-errors.js";
export { titleFromInput, slugify, projectIdFromDirectory } from "./project.js";
export {
  summarizeTurnAttachmentsForEvent,
  resolveTurnAttachments,
  parseDataUrlHeader,
  inferImageMimeFromPath,
  prepareImageDataUrl,
} from "./attachments.js";
export {
  createStreamingToolAttemptId,
  createStreamRecoveryAnchorId,
  emitStreamingToolLedgerUpdate,
  emitStreamRecoveryAnchor,
} from "./streaming-tool-ledger.js";
export {
  DEFAULT_MODEL_REQUEST_MEDIA_BUDGET_BYTES,
  type MediaBudgetProjection,
  type ModelMediaPolicyProjection,
  projectMessagesForModelMediaPolicy,
  projectMessagesForMediaBudget,
  logMediaBudgetProjection,
} from "./media-budget.js";
export {
  type MediaCapabilityProjection,
  isPdfPageLimitReference,
  projectMessagesForInputFormat,
  logMediaCapabilityProjection,
} from "./media-capability.js";
export {
  type PathProjectableMediaBlock,
  projectMessagesWithMediaAttachmentPaths,
} from "./media-attachment-path.js";
export { logResolvedTurnAttachments, logModelRequestMediaSummary } from "./media-observability.js";
export {
  type ProviderRequestMessageProjectionResult,
  buildProviderRequestMessages,
} from "./provider-request-messages.js";
export {
  normalizeModelToolCallsForRuntime,
  requireRuntimeToolCallName,
} from "./model-tool-call-validation.js";
export {
  shouldUseMidConversationSystem,
  prepareRuntimeProviderRequest,
  buildRuntimeProviderRequestMessages,
} from "./runtime-provider-request-messages.js";
export {
  resolveApprovedPlanFilePath,
  writeApprovedPlanFile,
  readApprovedPlanFileReferenceEntry,
  formatPlanFileReference,
} from "./plan-file-continuity.js";
export { recordTurnFileChange, buildTurnFileChangeSummary } from "./turn-file-changes.js";

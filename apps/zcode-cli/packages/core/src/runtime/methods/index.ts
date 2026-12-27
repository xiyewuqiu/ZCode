import type { AgentRuntimeInternal } from "../internal.js";
import { sampleModel } from "./sample-model.js";
import { grantPermissionMode } from "../permission-full-access.js";
import * as config from "./config.js";
import {
  markContextCompositionChanged,
  subscribeContextCompositionChanged,
} from "../context-composition/state.js";
import { getContextComposition } from "../context-composition/query.js";
import { recordUserInputAutoResolutionUpdate } from "./interaction-auto-resolution.js";
import { recordDynamicWorkflowRunProgress } from "./dynamic-workflow-run-progress.js";
import { trackResumedDynamicWorkflowRun } from "./dynamic-workflow-run-track.js";
import { activateDynamicWorkflowTools } from "./dynamic-workflow-activation.js";
import { recordSessionFeature } from "../session-features/contract.js";
import { startSavedWorkflowRun } from "./dynamic-workflow-run-start.js";
import { amendWorkflowRunSettings } from "./dynamic-workflow-run-settings.js";
import * as steering from "./steering.js";
import {
  enqueueBackgroundTaskNotification,
  sealBackgroundTaskNotifications,
} from "./background-notifications.js";
import { drainPendingRuntimeCommandsForActiveLoop } from "./runtime-command-active-loop.js";
import { enqueueSubagentMessage } from "./subagent-messages.js";
import * as commands from "./runtime-command-queue.js";
import { hasResidencyBlockingWork, trackResidencyBlockingWork } from "./residency.js";
import { createDefaultSubagentPort } from "./subagent.js";
import * as context from "./context.js";
import { injectPluginReferenceReminderFromTurn } from "./plugin-reference.js";
import { initializeMcp, startMcpStartup } from "./mcp.js";
import { runModelTextRequest } from "./model.js";
import { emitModelStreamingEvent } from "./model/streaming-event.js";
import { createModelStatusSink, logModelNetworkStatus } from "./model-status.js";
import * as contextUsage from "./context-usage.js";
import { toScheduleState } from "../helpers/turn/schedule.js";
import { resumeFromStore } from "./recovery/resume.js";
import {
  injectTargetStateIntoMessageHistory,
  readSessionTargetForContext,
  readSessionTodosForContext,
} from "./recovery/context.js";
import * as target from "./target.js";
import { recordGoalStateChangeReminder } from "./goal-state-reminder.js";
import { continueActiveTargetLoop } from "./target-continuation-loop.js";
import {
  runSessionStartHooks,
  runStopHooks,
  runUserPromptSubmitHooks,
  shouldContinueAfterStopHooks,
} from "./hooks.js";
import { executeTurn } from "./queue/prompt.js";
import { executeTurnCommand } from "./turn/command.js";
import * as activeTurn from "./turn/active.js";
import { emitModelSelected } from "./model/selection-event.js";
import { discardPersistedPendingSteerInputs } from "./recovery/steer-inputs.js";
import { admitPrompt } from "./queue/admission.js";
import { installCompactExecution, installCompactPersistence } from "./compact/bindings.js";
import * as rewind from "./rewind.js";
import * as rewindMessage from "./rewind-message.js";
import * as checkpoints from "./workspace-checkpoints.js";
import {
  createSelectionSideConversation,
  forkConversationBeforeMessage,
  forkStableConversationAtMessage,
} from "./session-fork.js";
import { applyWorkspaceFileRewind, previewWorkspaceFileRewind } from "./file-rewind.js";
import * as tools from "./tools.js";
import * as background from "./background.js";
import { readBackgroundBashOutput } from "./background-bash-output.js";
import * as events from "./events.js";
import { recordExternalUserPrompt } from "./control-only-turn.js";
import * as messages from "./message-persistence.js";
import * as timeline from "./timeline-persistence.js";
import { generateWorkspaceText, testModelConnectivity } from "./workspace-generate-text.js";
import { maybeStartGoalSummaryTitleGeneration } from "./goal-summary-title.js";
import {
  maybeStartSessionTitleGenerationFromExternalInput,
  setCustomSessionTitle,
} from "./session-title.js";
import {
  drainMemoryExtractions,
  isProjectMemoryEnabled,
} from "../helpers/project-memory-extraction.js";

type AgentRuntimeConstructor = { prototype: object };

export function installAgentRuntimeMethods(ctor: AgentRuntimeConstructor): void {
  const proto = ctor.prototype as Record<string, unknown>;
  proto.updateConfig = config.updateConfig;
  proto.setExecutionState = config.setExecutionState;
  proto.grantPermissionMode = grantPermissionMode;
  proto.initializeSessionShellEnvironmentIfNeeded = config.initializeSessionShellEnvironmentIfNeeded;
  proto.getSessionShellSelection = config.getSessionShellSelection;
  proto.getMode = config.getMode;
  proto.getPlanEnabled = config.getPlanEnabled;
  proto.getSessionModelSelection = config.getSessionModelSelection;
  proto.setSessionModelSelection = config.setSessionModelSelection;
  proto.getProjectId = config.getProjectId;
  proto.setWorkingDirectory = config.setWorkingDirectory;
  proto.ensureSessionPersistedForExternalActivity = config.ensureSessionPersistedForExternalActivity;
  proto.maybeStartSessionTitleGenerationFromExternalInput =
    maybeStartSessionTitleGenerationFromExternalInput;
  proto.setCustomSessionTitle = setCustomSessionTitle;
  proto.maybeStartGoalSummaryTitleGeneration = maybeStartGoalSummaryTitleGeneration;
  proto.testModelConnectivity = testModelConnectivity;
  proto.recordExternalUserPrompt = recordExternalUserPrompt;
  proto.getActiveTurnInfo = config.getActiveTurnInfo;
  proto.getTools = config.getTools;
  proto.invalidateToolCache = config.invalidateToolCache;
  proto.getToolRegistry = config.getToolRegistry;
  proto.getToolExecutor = config.getToolExecutor;
  proto.subscribeEvents = config.subscribeEvents;
  proto.getContextComposition = getContextComposition;
  proto.subscribeContextCompositionChanged = subscribeContextCompositionChanged;
  proto.markContextCompositionChanged = markContextCompositionChanged;
  proto.getSessionEventStore = config.getSessionEventStore;
  proto.notifyExternalChildSessionEvent = config.notifyExternalChildSessionEvent;
  proto.createChildClientPorts = config.createChildClientPorts;
  proto.getContextBuilder = config.getContextBuilder;
  proto.getPendingPermissionRequests = config.getPendingPermissionRequests;
  proto.recordUserInputAutoResolutionUpdate = recordUserInputAutoResolutionUpdate;
  proto.recordDynamicWorkflowRunProgress = recordDynamicWorkflowRunProgress;
  proto.trackResumedDynamicWorkflowRun = trackResumedDynamicWorkflowRun;
  proto.activateDynamicWorkflowTools = activateDynamicWorkflowTools;
  proto.recordSessionFeature = recordSessionFeature;
  proto.startSavedWorkflowRun = startSavedWorkflowRun;
  proto.amendWorkflowRunSettings = amendWorkflowRunSettings;
  proto.getProjection = config.getProjection;
  proto.getSessionId = config.getSessionId;
  proto.enqueueDeferredInput = steering.enqueueDeferredInput;
  proto.steerTurn = steering.steerTurn;
  proto.beginActiveTurn = activeTurn.beginActiveTurn;
  proto.reserveTurnStart = activeTurn.reserveTurnStart;
  proto.releaseTurnStart = activeTurn.releaseTurnStart;
  proto.finishActiveTurn = activeTurn.finishActiveTurn;
  proto.createPendingInputId = steering.createPendingInputId;
  proto.rejectTurnSteer = steering.rejectTurnSteer;
  proto.hasPendingInput = steering.hasPendingInput;
  proto.hasInlineGuidePendingInput = steering.hasInlineGuidePendingInput;
  proto.fallbackPendingGuidesToQueue = steering.fallbackPendingGuidesToQueue;
  proto.drainPendingInput = steering.drainPendingInput;
  proto.enqueueRuntimeCommand = commands.enqueueRuntimeCommand;
  proto.drainRuntimeCommandQueue = commands.drainRuntimeCommandQueue;
  proto.hasActiveOrQueuedTurnWork = commands.hasActiveOrQueuedTurnWork;
  proto.hasResidencyBlockingWork = hasResidencyBlockingWork;
  proto.trackResidencyBlockingWork = trackResidencyBlockingWork;
  proto.acquireForegroundPromotionLease = commands.acquireForegroundPromotionLease;
  proto.getActiveForegroundExecutionId = commands.getActiveForegroundExecutionId;
  proto.releaseForegroundPromotionLease = commands.releaseForegroundPromotionLease;
  proto.stopActiveForegroundExecution = commands.stopActiveForegroundExecution;
  proto.enqueueBackgroundTaskNotification = enqueueBackgroundTaskNotification;
  proto.enqueueSubagentMessage = enqueueSubagentMessage;
  proto.drainPendingRuntimeCommandsForActiveLoop = drainPendingRuntimeCommandsForActiveLoop;
  proto.sealBackgroundTaskNotifications = sealBackgroundTaskNotifications;
  proto.discardPendingInput = steering.discardPendingInput;
  proto.removePendingInputById = steering.removePendingInputById;
  proto.reservePendingInputById = steering.reservePendingInputById;
  proto.markPendingInputPromoting = steering.markPendingInputPromoting;
  proto.releasePendingInputReservation = steering.releasePendingInputReservation;
  proto.editPendingInputById = steering.editPendingInputById;
  proto.lockPendingInputEdit = steering.lockPendingInputEdit;
  proto.releasePendingInputEdit = steering.releasePendingInputEdit;
  proto.getPendingInputEditLock = steering.getPendingInputEditLock;
  proto.reorderPendingInput = steering.reorderPendingInput;
  proto.setQueueAutoDrain = steering.setQueueAutoDrain;
  proto.completeExternalQueueDrain = steering.completeExternalQueueDrain;
  proto.setFollowupMode = steering.setFollowupMode;
  proto.emitModelSelected = emitModelSelected;
  proto.emitModeChanged = steering.emitModeChanged;
  proto.discardPersistedPendingSteerInputs = discardPersistedPendingSteerInputs;
  proto.discardHeldPendingInputById = steering.discardHeldPendingInputById;
  proto.clearAllPendingInputs = steering.clearAllPendingInputs;
  proto.createDefaultSubagentPort = createDefaultSubagentPort;
  proto.ensureContextInitialized = context.ensureContextInitialized;
  proto.getSkillCatalog = context.getSkillCatalog;
  proto.createContextBuilderFromSnapshot = context.createContextBuilderFromSnapshot;
  proto.loadProjectMemoryRoot = context.loadProjectMemoryRoot;
  proto.logMemorySkipped = context.logMemorySkipped;
  proto.injectPluginReferenceReminderFromTurn = injectPluginReferenceReminderFromTurn;
  proto.initializeMcp = initializeMcp;
  proto.startMcpStartup = startMcpStartup;
  proto.discoverSkillsForContext = context.discoverSkillsForContext;
  proto.createConfigOnlyContextSnapshot = context.createConfigOnlyContextSnapshot;
  proto.initializeMessageHistoryFromContext = context.initializeMessageHistoryFromContext;
  proto.extractToolCallsFromResult = context.extractToolCallsFromResult;
  proto.shouldStreamModelText = context.shouldStreamModelText;
  proto.runModelTextRequest = runModelTextRequest;
  proto.emitModelStreamingEvent = emitModelStreamingEvent;
  proto.createModelStatusSink = createModelStatusSink;
  proto.logModelNetworkStatus = logModelNetworkStatus;
  proto.logContextUsageSnapshot = contextUsage.logContextUsageSnapshot;
  proto.logModelRequestSteeringContext = contextUsage.logModelRequestSteeringContext;
  proto.buildModelMessageTailDiagnostics = contextUsage.buildModelMessageTailDiagnostics;
  proto.buildContextUsageSnapshot = contextUsage.buildContextUsageSnapshot;
  proto.buildContextUsageBreakdownFromSnapshot = contextUsage.buildContextUsageBreakdownFromSnapshot;
  proto.buildContextUsageCategory = contextUsage.buildContextUsageCategory;
  proto.buildToolUsageDetail = contextUsage.buildToolUsageDetail;
  proto.buildSkillUsageDetails = contextUsage.buildSkillUsageDetails;
  proto.buildMessageRoleBreakdown = contextUsage.buildMessageRoleBreakdown;
  proto.estimatedMetric = contextUsage.estimatedMetric;
  proto.estimatedMetricFromKnown = contextUsage.estimatedMetricFromKnown;
  proto.sumMetrics = contextUsage.sumMetrics;
  proto.toScheduleState = toScheduleState;
  proto.resumeFromStore = resumeFromStore;
  proto.readSessionTodosForContext = readSessionTodosForContext;
  proto.readSessionTargetForContext = readSessionTargetForContext;
  proto.injectTargetStateIntoMessageHistory = injectTargetStateIntoMessageHistory;
  proto.recordTargetChanged = target.recordTargetChanged;
  proto.recordGoalStateChangeReminder = recordGoalStateChangeReminder;
  proto.continueActiveTargetIfIdle = target.continueActiveTargetIfIdle;
  proto.continueActiveTargetLoop = continueActiveTargetLoop;
  proto.targetContinuationCandidate = target.targetContinuationCandidate;
  proto.accountTargetTurnCompletion = target.accountTargetTurnCompletion;
  proto.startTargetTurnAccounting = target.startTargetTurnAccounting;
  proto.heartbeatTargetTurnAccounting = target.heartbeatTargetTurnAccounting;
  proto.finishTargetTurnAccounting = target.finishTargetTurnAccounting;
  proto.pauseActiveTargetForCancellation = target.pauseActiveTargetForCancellation;
  proto.activatePausedTargetAfterResume = target.activatePausedTargetAfterResume;
  proto.runSessionStartHooks = runSessionStartHooks;
  proto.runUserPromptSubmitHooks = runUserPromptSubmitHooks;
  proto.runStopHooks = runStopHooks;
  proto.shouldContinueAfterStopHooks = shouldContinueAfterStopHooks;
  proto.executeTurn = executeTurn;
  proto.admitPrompt = admitPrompt;
  proto.executeTurnCommand = function (
    this: AgentRuntimeInternal,
    ...args: Parameters<typeof executeTurnCommand>
  ) {
    return this.trackResidencyBlockingWork(executeTurnCommand.apply(this, args));
  };
  installCompactExecution(proto);
  proto.executeRewindCommand = rewind.executeRewindCommand;
  proto.formatRewindStatus = rewind.formatRewindStatus;
  proto.rewindWorkspaceToCheckpoint = rewind.rewindWorkspaceToCheckpoint;
  proto.rewindToMessage = rewindMessage.rewindToMessage;
  proto.rewindCascadeToMessage = rewindMessage.rewindCascadeToMessage;
  proto.rewindConversationToMessage = rewindMessage.rewindConversationToMessage;
  proto.rewindWorkspaceToMessage = rewindMessage.rewindWorkspaceToMessage;
  proto.finishUnavailableRewind = rewind.finishUnavailableRewind;
  proto.restoreWorkspaceCheckpointArtifact = checkpoints.restoreWorkspaceCheckpointArtifact;
  proto.copySessionMessagesForFork = checkpoints.copySessionMessagesForFork;
  proto.listWorkspaceCheckpoints = checkpoints.listWorkspaceCheckpoints;
  proto.forkWorkspaceFromCheckpoint = checkpoints.forkWorkspaceFromCheckpoint;
  proto.forkStableConversationAtMessage = forkStableConversationAtMessage;
  proto.createSelectionSideConversation = createSelectionSideConversation;
  proto.forkConversationBeforeMessage = forkConversationBeforeMessage;
  proto.loadCheckpointMessagePreviews = checkpoints.loadCheckpointMessagePreviews;
  proto.previewWorkspaceFileRewind = previewWorkspaceFileRewind;
  proto.applyWorkspaceFileRewind = applyWorkspaceFileRewind;
  proto.scheduleTools = tools.scheduleTools;
  proto.executeTools = tools.executeTools;
  proto.emitToolScheduledEvents = tools.emitToolScheduledEvents;
  proto.emitFileMutationCheckpoint = tools.emitFileMutationCheckpoint;
  proto.emitPermissionRequest = tools.emitPermissionRequest;
  proto.resolvePermission = tools.resolvePermission;
  proto.readBackgroundBashOutput = readBackgroundBashOutput;
  proto.cancelBackgroundTask = background.cancelBackgroundTask;
  proto.stopBackgroundTask = background.stopBackgroundTask;
  proto.cancelRunningRuntimeBackgroundTasks = background.cancelRunningRuntimeBackgroundTasks;
  proto.hasRunningBackgroundTasks = background.hasRunningBackgroundTasks;
  proto.hasRuntimeTask = background.hasRuntimeTask;
  proto.buildBackgroundTaskPayload = background.buildBackgroundTaskPayload;
  proto.createEvent = events.createEvent;
  proto.appendEvent = events.appendEvent;
  proto.notifyEventSinks = events.notifyEventSinks;
  proto.ensureSessionPersisted = events.ensureSessionPersisted;
  proto.isSessionPersisted = events.isSessionPersisted;
  installCompactPersistence(proto);
  proto.persistUserPrompt = messages.persistUserPrompt;
  proto.recordPendingModelChange = timeline.recordPendingModelChange;
  proto.recordPendingWorktreeCreation = timeline.recordPendingWorktreeCreation;
  proto.persistPendingWorktreeCreationTimeline = timeline.persistPendingWorktreeCreationTimeline;
  proto.persistPendingModelChangeTimeline = timeline.persistPendingModelChangeTimeline;
  proto.persistSyntheticUserNotice = messages.persistSyntheticUserNotice;
  proto.persistSyntheticUserNoticeForSession = messages.persistSyntheticUserNoticeForSession;
  proto.persistAssistantTimelinePartForSession = timeline.persistAssistantTimelinePartForSession;
  proto.persistAssistantMessage = messages.persistAssistantMessage;
  proto.persistMessage = messages.persistMessage;
  proto.persistPart = messages.persistPart;
  proto.rebuildProjection = messages.rebuildProjection;
  proto.generateWorkspaceText = generateWorkspaceText;
  proto.sampleModel = sampleModel;
  proto.drainMemoryExtractions = drainMemoryExtractions;
  proto.isProjectMemoryEnabled = isProjectMemoryEnabled;
}

import {
  SessionEventType,
  type ModelRequestPayload,
  type PluginUiAppToolCallRequestedPayload,
  type PluginUiResourceListChangedPayload,
  type PluginUiResourceUpdatedPayload,
  type WorkspaceMcpAdmissionUpdatedPayload,
} from "@zcode/contracts";
import { isZCodeModelRetryRecoveryProgressPayload } from "@zcode/shared";
import type { ConversationDelta } from "@zcode/shared/zcode-protocol-v4";
import type { CanonicalConversationFact } from "../event-normalizer.js";
import { onDynamicWorkflowRunProgress } from "./activity.js";
import type { ProjectionContext } from "./context.js";
import { onTargetChanged, onTargetVerification } from "./goal.js";
import { onCompactLifecycle, onRewindTriggered } from "./history.js";
import {
  flushPendingSessionHookInvocations,
  onHookRunLifecycle,
  onSessionResumed,
} from "./hooks.js";
import {
  onPermissionDenied,
  onPermissionRequested,
  onPermissionResolved,
  onPluginInstallRequested,
  onUserInputAutoResolutionUpdated,
  onWorkspaceHookAdmissionUpdated,
  onWorkspaceHookReviewRequested,
  onWorkspaceHookReviewSettled,
  onWorkspaceHookReviewSuperseded,
  settlePermission,
} from "./interactions.js";
import { onModelComplete, onModelSelected } from "./model.js";
import {
  onFollowupModeChanged,
  onQueueAutoDrainChanged,
  onSessionInputPromoted,
  onSessionModeChanged,
  onTurnSteerDeliveryChanged,
  onTurnSteerDiscarded,
  onTurnSteerDispatchChanged,
  onTurnSteerDrained,
  onTurnSteerEditLockChanged,
  onTurnSteerQueued,
  onTurnSteerReordered,
} from "./queue.js";
import {
  onModelNetworkStatus,
  onModelStreaming,
  onStreamRecoveryRetryStarted,
  onStreamRecoveryStarted,
  onStreamRecoveryTailDiscarded,
} from "./streaming.js";
import {
  onBackgroundTaskLifecycle,
  onSubagentMessage,
  onSubagentSpawned,
  onSubagentStopped,
} from "./subagent-events.js";
import {
  onStreamingToolIdentity,
  onToolCallActivity,
  onToolCallError,
  onToolCallProgress,
  onToolCallResult,
  onToolCallScheduled,
} from "./tools.js";
import {
  onSessionCreated,
  onSessionForked,
  onSessionTitleUpdated,
  onTurnComplete,
  onTurnError,
  onTurnStarted,
  onWorktreeCreated,
} from "./turns.js";

export function reduce(ctx: ProjectionContext, fact: CanonicalConversationFact): ConversationDelta[] {
  const event = fact.event;
  switch (event.type) {
    case SessionEventType.SessionCreated:
      return onSessionCreated(ctx, event);
    case SessionEventType.SessionResumed:
      return onSessionResumed(ctx, event);
    case SessionEventType.SessionTitleUpdated:
      return onSessionTitleUpdated(ctx, event);
    case SessionEventType.TurnStarted:
      if (fact.semanticKind !== "userIntent") return [];
      return [
        ...onTurnStarted(ctx, fact),
        // model-only 维护 turn（manual /compact、goal continuation）没有资格
        // 承载 SessionStart 摘要；pending 保持到下一条 user-visible 真实 turn。
        ...(ctx.currentTurnStartedModelOnly
          ? []
          : flushPendingSessionHookInvocations(ctx, fact.productTurnId)),
      ];
    case SessionEventType.ModelStreaming: {
      if (fact.semanticKind !== "assistantSegment") return [];
      ctx.guideDrainOpen = false;
      const shouldClearApiRetry =
        ctx.acceptsActiveModelEvent(event) &&
        isZCodeModelRetryRecoveryProgressPayload(
          event.payload as unknown as Record<string, unknown>,
        );
      const streamingDeltas = onModelStreaming(ctx, fact);
      return shouldClearApiRetry
        ? [...streamingDeltas, ...ctx.setApiRetry(null)]
        : streamingDeltas;
    }
    case SessionEventType.ModelNetworkStatus:
      return onModelNetworkStatus(ctx, event);
    case SessionEventType.StreamRecoveryStarted:
      return onStreamRecoveryStarted(ctx, event);
    case SessionEventType.StreamRecoveryTailDiscarded:
      return onStreamRecoveryTailDiscarded(ctx, event);
    case SessionEventType.StreamRecoveryRetryStarted:
      return onStreamRecoveryRetryStarted(ctx, event);
    case SessionEventType.ModelSelected:
      return onModelSelected(ctx, event);
    case SessionEventType.ModelRequest: {
      const { querySource, providerId, modelId } = event.payload as ModelRequestPayload;
      if (querySource !== "main_turn" || !ctx.matchesCurrentModelTurn(event)) return [];
      const header = ctx.turnHeaderForEvent(event);
      if (header && header.state !== "running") return [];
      // 主请求串行，新的发起替换上次失败/重试的身份；旁路请求不能抢占这次核对。
      if (providerId && modelId) {
        ctx.contextWindowState.pendingRequest = { providerId, modelId, turnId: event.turnId ?? ctx.currentTurnId };
      } else {
        delete ctx.contextWindowState.pendingRequest;
      }
      return [];
    }
    case SessionEventType.ModelComplete:
      return onModelComplete(ctx, event);
    case SessionEventType.ToolCallScheduled:
      return onToolCallScheduled(ctx, event);
    case SessionEventType.StreamingToolLedgerUpdated:
      return onStreamingToolIdentity(ctx, event);
    case SessionEventType.ToolCallStarted:
      return onToolCallActivity(ctx, event);
    case SessionEventType.ToolCallProgress:
      return onToolCallProgress(ctx, event);
    case SessionEventType.ToolCallResult:
      return onToolCallResult(ctx, event);
    case SessionEventType.ToolCallError:
      return onToolCallError(ctx, event);
    case SessionEventType.PermissionRequested:
      return onPermissionRequested(ctx, event);
    case SessionEventType.PluginInstallRequested:
      return onPluginInstallRequested(ctx, event);
    case SessionEventType.PluginInstallResolved:
      return ctx.acceptsActiveModelEvent(event)
        ? settlePermission(
            ctx,
            String((event.payload as { toolCallId: string }).toolCallId),
            "running",
          )
        : [];
    case SessionEventType.PermissionResolved:
      return onPermissionResolved(ctx, event);
    case SessionEventType.PermissionDenied:
      return onPermissionDenied(ctx, event);
    case SessionEventType.PluginUiResourceUpdated: {
      // live-only，不改快照；renderer 按 subscribers 派发给沙箱实例。
      const payload = event.payload as PluginUiResourceUpdatedPayload;
      return [
        {
          op: "pluginUi.resourceUpdated",
          pluginId: payload.pluginId,
          serverName: payload.serverName,
          uri: payload.uri,
          subscribers: payload.subscribers,
        },
      ];
    }
    case SessionEventType.PluginUiResourceListChanged: {
      const payload = event.payload as PluginUiResourceListChangedPayload;
      return [
        {
          op: "pluginUi.resourceListChanged",
          pluginId: payload.pluginId,
          serverName: payload.serverName,
          subscribers: payload.subscribers,
        },
      ];
    }
    case SessionEventType.PluginUiInstanceClosed: {
      const payload = event.payload as PluginUiResourceListChangedPayload;
      return [{ op: "pluginUi.instanceClosed", ...payload }];
    }
    case SessionEventType.PluginUiAppToolCallRequested: {
      // App-Provided Tools 信箱：live-only，投递给 subscribers 里唯一的实例。
      const payload = event.payload as PluginUiAppToolCallRequestedPayload;
      return [
        {
          op: "pluginUi.appToolCall",
          activity: payload.activity,
          ...(payload.cancelled ? { cancelled: true } : {}),
          pluginId: payload.pluginId,
          serverName: payload.serverName,
          subscribers: payload.subscribers,
          callId: payload.callId,
          toolName: payload.toolName,
          arguments: payload.arguments,
        },
      ];
    }
    case SessionEventType.UserInputAutoResolutionUpdated:
      return onUserInputAutoResolutionUpdated(ctx, event);
    case SessionEventType.WorkspaceHookReviewRequested:
      return onWorkspaceHookReviewRequested(ctx, event);
    case SessionEventType.WorkspaceHookReviewSettled:
      return onWorkspaceHookReviewSettled(ctx, event);
    case SessionEventType.WorkspaceHookReviewSuperseded:
      return onWorkspaceHookReviewSuperseded(ctx, event);
    case SessionEventType.WorkspaceHookAdmissionUpdated:
      return onWorkspaceHookAdmissionUpdated(event);
    case SessionEventType.WorkspaceMcpAdmissionUpdated: {
      const payload = event.payload as WorkspaceMcpAdmissionUpdatedPayload;
      const workspaceMcpAdmission = payload.pendingCount > 0 ? payload : null;
      return [{ op: "state.updated", patch: { workspaceMcpAdmission } }];
    }
    case SessionEventType.HookRunStarted:
    case SessionEventType.HookRunProgress:
    case SessionEventType.HookRunCompleted:
    case SessionEventType.HookRunFailed:
    case SessionEventType.HookRunBlocked:
      return onHookRunLifecycle(ctx, event);
    case SessionEventType.TurnSteerQueued:
      return onTurnSteerQueued(ctx, event);
    case SessionEventType.TurnSteerDeliveryChanged:
      return onTurnSteerDeliveryChanged(ctx, event);
    case SessionEventType.TurnSteerDispatchChanged:
      return onTurnSteerDispatchChanged(ctx, event);
    case SessionEventType.TurnSteerEditLockChanged:
      return onTurnSteerEditLockChanged(ctx, event);
    case SessionEventType.TurnSteerDrained:
      return onTurnSteerDrained(ctx, event);
    case SessionEventType.TurnSteerDiscarded:
      return onTurnSteerDiscarded(ctx, event);
    case SessionEventType.SessionInputPromoted:
      return onSessionInputPromoted(ctx, event);
    case SessionEventType.TurnSteerReordered:
      return onTurnSteerReordered(ctx, event);
    case SessionEventType.QueueAutoDrainChanged:
      return onQueueAutoDrainChanged(ctx, event);
    case SessionEventType.FollowupModeChanged:
      return onFollowupModeChanged(ctx, event);
    case SessionEventType.SessionModeChanged:
      return onSessionModeChanged(ctx, event);
    case SessionEventType.TurnComplete:
      return onTurnComplete(ctx, event);
    case SessionEventType.TurnError:
      return onTurnError(ctx, event);
    case SessionEventType.CompactStarted:
    case SessionEventType.CompactCompleted:
    case SessionEventType.CompactFailed:
      return onCompactLifecycle(ctx, event);
    case SessionEventType.TargetChanged:
      return onTargetChanged(ctx, event);
    case SessionEventType.TargetCompletionVerification:
      return onTargetVerification(ctx, event);
    case SessionEventType.SessionForked:
      return onSessionForked(ctx, event);
    case SessionEventType.WorktreeCreated:
      return onWorktreeCreated(ctx, event);
    case SessionEventType.RewindTriggered:
      return onRewindTriggered(ctx, event);
    case SessionEventType.BackgroundTaskStarted:
    case SessionEventType.BackgroundTaskUpdated:
    case SessionEventType.BackgroundTaskCompleted:
      return onBackgroundTaskLifecycle(ctx, event);
    case SessionEventType.DynamicWorkflowRunProgress:
      return onDynamicWorkflowRunProgress(ctx, event);
    case SessionEventType.SubagentSpawned:
      return onSubagentSpawned(ctx, event);
    case SessionEventType.SubagentMessage:
      return onSubagentMessage(ctx, event);
    case SessionEventType.SubagentStopped:
      return onSubagentStopped(ctx, event);
    default:
      return [];
  }
}

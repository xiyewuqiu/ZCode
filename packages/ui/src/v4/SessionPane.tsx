import { completeNewModelSelection } from "@zcode/provider";
import { useSubagents } from "@/hooks/useSubagents.js";
import { ToolPresentationCapabilitiesProvider } from "@/ToolCallBlocks/presentationCapabilities.js";
import { V4_PRIMARY_PANE_ID } from "@/v4/paneLayoutStore.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useSessionRuntimeRestart } from "@/app-shell/useWorkspaceSessionReload.js";
import { useShallow } from "zustand/react/shallow";
import { SESSION_RESIDENT_OWNER_UNAVAILABLE_FAULT } from "@zcode/shared/session-resident";
import { remoteHostIdFromWorkspaceIdentity } from "@zcode/shared";
import { useRemoteConversationAvailable } from "@/v4/RemoteConversationAvailability.js";
import {
  createRemoteWorkspaceDisconnectedError,
  getRemoteConnectionFailureCode,
} from "@/lib/remoteWorkspaceServiceError.js";
import { BotGroupDeliveryProvider } from "@/v4/BotGroupDeliveryAction.js";
/* oxlint-disable eslint(max-lines) -- SessionPane 是单 pane 竖切的命令编排收口（订阅/发送/停止/fork/edit/retry/queue/slash 全集），与旧 ChatView 同粒度；HEAD 已超限（693 行计数），拆散命令组会打散 dispatchCommand/snapshotRef 的闭包纪律。 */
import { useOptionalProjectDirectoryActions } from "@/project-sidebar/index.js";
import { useIsOfficeMode } from "@/hooks/useInterfaceMode.js";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { Hand } from "lucide-react";
import {
  buildCustomSupplierKey,
  isRemoteWorkspaceIdentity,
  ZCODE_AGENT_PROVIDER,
} from "@zcode/shared";
import { TID_CHAT_EMPTY, TID_V4_SESSION_PANE, testId } from "@zcode/shared/test-ids";
import type {
  GitChangeSourceId,
  GitRepositorySummary,
  ModelSelection,
  ZCodeProvider,
  ZCodeTaskChangeSummary,
} from "@zcode/shared";
import type {
  AttachmentRef,
  CommandAck,
  CommandEnvelope,
  CommandType,
  ConversationSnapshot,
  ConversationRowTarget,
  SessionErrorInfo,
  SessionModelTransition,
  V4ConversationFileChangesResult,
} from "@zcode/shared/zcode-protocol-v4";
import { submissionModeSchema } from "@zcode/shared/zcode-protocol-v4";
import { logger } from "@/logger.js";
import {
  PluginUiSessionProvider,
  registerPluginUiPaneSession,
  useOpenPluginUi,
} from "@/plugin-ui/index.js";
import { useExtensionWorkbenchPane } from "@/extension-slots/index.js";
import { toast } from "@/components/ui/toast.js";
import { cn } from "@/components/lib/utils.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";
import type { OpenAutomationsMain } from "@/lib/taskNavigationHistory.js";
import { WORKSPACE_FILE_DRAG_MIME } from "@/lib/workspaceFileDrag.js";
import { buildChatSessionScrollMemoryKey } from "@/lib/chatSessionScrollMemory.js";
import type { MessageFileLinkTarget } from "@/components/ai-elements/message.js";
import { useDesktopSessionAccess } from "@/hooks/useZCodeAgentService.js";
import {
  resolveSessionResidentAccessView,
  SessionResidentAccessNotice,
  type SessionResidentAccessNoticeCopy,
} from "@/session-resident/index.js";
import { useServices } from "@/hooks/useServices.js";
import { useDynamicWorkflowAvailability } from "@/hooks/useDynamicWorkflowAvailability.js";
import { resolveWorkflowResumeHandler } from "@/v4/workflowResumeGate.js";
import {
  workflowSessionModelOf,
  type WorkflowRunSettingsChange,
} from "@/components/workflow-timeline/workflowRunSettings.js";
import { useWorkflowRunJournalSummaries } from "@/hooks/useWorkflowRunJournalSummaries.js";
import { useBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { selectGenUiModelContext } from "@zcode/shared/gen-ui";
import { useWorkspaceHomePath } from "@/hooks/useWorkspaceHomePath.js";
import { prepareWorkspaceWithZCodeSessionService } from "@/hooks/useWorkspacePrepare.js";
import { decodeCustomModelValue, encodeCustomModelValue } from "@/lib/zcodeCustomModelValue.js";
import { parseModelPickerValue } from "@/lib/zcodeSessionProjection.js";
import { prepareComposerRecentReceipt } from "@/lib/composerRecent.js";
import { resolveProviderLabel } from "@/lib/registryProviderView.js";
import { useComposerClientNamespace } from "@/hooks/useServices.js";
import {
  readPendingTaskDraft,
  rememberComposerWorkspaceScope,
  resolveComposerScope,
  composerScopeKey,
} from "@/v4/composer/composerDraftStore.js";
import {
  buildDraftCreateConfigPayload,
  useDraftConfigControl,
} from "@/v4/composer/useDraftConfigControl.js";
import type { ModelSelectionSource } from "@/v4/composer/V4ComposerToolbar.js";
import { formatModelChangeLabel } from "@/v4/composer/modelTriggerDisplay.js";
import { resolveAppFollowupMode } from "@/v4/composer/followupModeSettings.js";
import {
  createComposerSubmissionConfig,
  resolveSessionModelUnavailable,
  type ComposerSubmissionConfig,
} from "@/v4/composer/composerSubmissionConfig.js";
import { useDraftSessionPrewarm } from "@/v4/composer/useDraftSessionPrewarm.js";
import { projectSessionConfigToTaskConfigOptions } from "@/v4/composer/sessionConfigTaskCache.js";
import { useDraftRuntimeRebuildGate } from "@/v4/composer/useDraftRuntimeRebuildGate.js";
import { useDraftModelReadinessGate } from "@/v4/composer/useDraftModelReadinessGate.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useZCodeStoreWithDefault } from "@/store/StoreProvider.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import {
  ConversationComposer,
  type ConversationComposerSendOptions,
  type ConversationComposerSendResult,
} from "@/v4/ConversationComposer.js";
import {
  useConversationDropTarget,
  type RegisterConversationDropTarget,
  type ConversationDropTargetController,
} from "@/v4/composer/conversationDropTarget.js";
import { shouldIgnoreEscapeForStopGeneration } from "@/v4/composer/escapeStop.js";
import {
  ComposerEditBar,
  composerEditSessionKey,
  getComposerEditSession,
  useComposerEditMode,
  useComposerEditStore,
  type ComposerEditSession,
  useQueueConfigApplyPrompt,
} from "@/composer-edit-mode/index.js";
import { ConversationFileRewindDialog } from "@/v4/ConversationFileRewindDialog.js";
import { useConversationPanePresentation } from "@/side-pane-full-view/index.js";
import { ConversationDraftEmptyState } from "@/v4/ConversationDraftEmptyState.js";
import { ConversationDraftSuggestedPromptsContainer } from "@/v4/ConversationDraftSuggestedPromptsContainer.js";
import { ConversationHeader, type PaneWorkspaceBadge } from "@/v4/ConversationHeader.js";
import { ConversationQueuePanel } from "@/v4/ConversationQueuePanel.js";
import { projectPendingGuideQueue } from "@/v4/pendingGuideProjection.js";
import { PendingCommandRecoveryBanner } from "@/v4/PendingCommandRecoveryBanner.js";
import { AgentRuntimeExitBanner, useAgentRuntimeExitNotice } from "@/v4/AgentRuntimeExitBanner.js";
import { ComposerStatusRow, ConversationStatusPanel } from "@/v4/ConversationStatusPanel.js";
import { SessionSubscriptionErrorPanel } from "@/v4/SessionSubscriptionErrorPanel.js";
import { ConversationTimeline } from "@/v4/ConversationTimeline.js";
import type { ConversationLatestTurnSummary } from "@/v4/conversationTimelineLiveTail.js";
import { ConversationBottomDockTransition } from "@/v4/ConversationBottomDockTransition.js";
import { buildConversationTurnRenderUnits } from "@/v4/conversationTurnRenderUnits.js";
import { SessionPluginReferenceIconBoundary } from "@/v4/SessionPluginReferenceIconProvider.js";
import type { ConversationStatusPanelWorkflowRunTarget } from "@/v4/conversationStatusPanelModel.js";
import {
  buildWorkflowRunByRunId,
  buildWorkflowSaveCandidatesByRunId,
  buildWorkflowRunByToolCallId,
  buildWorkflowRunPendingQuestionsByRunId,
  buildWorkflowFillGraphByRunId,
  buildWorkflowGraphByToolCallId,
  selectWorkflowJoinRowsInPartition,
} from "@/v4/workflowRunCardJoin.js";
import { buildWorkflowDraftByToolCallId } from "@/v4/workflowDraftJoin.js";
import {
  WORKFLOW_RUN_DIRECTORY_LIMIT,
  countEndedWorkflowRuns,
  workflowRunDirectoryRefreshKey,
} from "@/v4/workflowRunDirectoryModel.js";
import {
  formatConversationSubscriptionError,
  getConversationRowsPartition,
  hasOlderRows,
  requiresAcceptedInputProjection,
  shouldAutoLoadIncompleteLeadingTurn,
} from "@/v4/conversationProjectionStore.js";
import type {
  ConversationFileChangesRequestOptions,
  ConversationRowRenderContext,
} from "@/v4/conversationRowContext.js";
import type { AssistantPreviewCardsAutoOpenRequest } from "@/lib/assistantPreviewCards.js";
import {
  advanceAssistantPreviewPptxAutoOpenGate,
  createAssistantPreviewPptxAutoOpenGateState,
  resolveLatestCompletedAssistantPreviewTurn,
  type AssistantPreviewPptxAutoOpenTarget,
} from "@/v4/assistantPreviewPptxAutoOpen.js";
import {
  hasPluginReferenceRowsInPartition,
  isSessionPluginCatalogReady,
} from "@/v4/pluginReferenceIconProjection.js";
import { shouldResyncForStaleAuthority } from "@/v4/staleAuthorityRecovery.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { ForkDestinationContext, useTaskWorktreePlacement } from "@/managed-worktrees/index.js";
import { useWorktreeSupport } from "@/managed-worktrees/index.js";
import { useSelectionCommentSupport } from "@/selection-comment/index.js";
import { formatManagedWorktreeError } from "@/managed-worktrees/index.js";
import { createConfigCommandBarrier } from "@/v4/configCommandBarrier.js";
import { recordV4CommandAck } from "@/v4/commandAckObservability.js";
import {
  PENDING_COMMAND_OUTCOME_UNKNOWN_REASON,
  isReplayableDiscard,
  pendingCommandRegistry,
} from "@/v4/pendingCommandRegistry.js";
import type {
  ChatSearchResultHighlightRequest,
  ConversationFindMatchState,
} from "@/v4/legacyChatViewTypes.js";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import { V4InteractionDialogs } from "@/v4/V4InteractionDialogs.js";
import {
  parseV4VisibleSlashCommand,
  resolveConversationSubmission,
  type V4VisibleSlashCommand,
} from "@/v4/slashCommands.js";
import { useSlashCommands } from "@/hooks/useSlashCommands.js";
import { useV4Conversation } from "@/v4/V4ConversationContext.js";
import { useConversationProjection } from "@/v4/useConversationProjection.js";
import { resolvePendingCommandWorkspaceKey } from "@/v4/pendingCommandWorkspace.js";
import { usePendingCommandRecovery } from "@/v4/usePendingCommandRecovery.js";
import { shouldFocusTimelineAfterComposerSend } from "@/v4/promptScrollFocusPolicy.js";
import {
  hasChatLoadingBlockingActiveWork,
  hasChatLoadingBlockingInteraction,
} from "@/v4/chatLoadingVisibility.js";
import type { ZCodeUiError } from "@/lib/zcodeUiError.js";
import {
  isModelNotInRegistryError,
  type ChatErrorBannerModelConfigTarget,
} from "@/ChatErrorBanner.js";
import { isProviderNotReadyError } from "@/lib/chatPrepareError.js";
import { setPendingSettingsSectionIntent } from "@/lib/settingsNavigation.js";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import { useIsMobileTextInputViewport } from "@/lib/mobileTextInput.js";
import type {
  OpenPlanDetailSideTabRequest,
  OpenScopedPlanDetailSideTabRequest,
  OpenWorkflowRunSideTabRequest,
  OpenWorkflowRunDirectorySideTabRequest,
  OpenScopedWorkflowActorSessionSideTabRequest,
  OpenScopedWorkflowArtifactSideTabRequest,
  OpenScopedAttachmentPreviewSideTabRequest,
  OpenScopedWorkflowRunSideTabRequest,
  OpenWorkflowActorSessionSideTabRequest,
  OpenWorkflowArtifactSideTabRequest,
  OpenAttachmentPreviewSideTabRequest,
  OpenScopedWorkflowRunDirectorySideTabRequest,
  OpenScopedWorkflowWorkspaceSideTabRequest,
  OpenWorkflowWorkspaceSideTabRequest,
  OpenScopedSubagentSideTabRequest,
  OpenBackgroundBashSideTabRequest,
  OpenScopedSubagentDirectorySideTabRequest,
  OpenSelectionSideChatRequest,
  SyncSubagentSessionTabsRequest,
  OpenSubagentSideTabRequest,
} from "@/lib/workspaceSidePane.js";
import {
  buildSelectionSideChatKey,
  clearSelectionSideChat,
  createSelectionSideChat,
  isSelectionSideChatBlocked,
  registerSelectionSideChatOpener,
  setSelectionSideChatBlocked,
  subscribeSelectionSideChatRuntime,
} from "@/lib/selectionSideChatRuntime.js";
import {
  normalizeSlashCommandValue,
  shouldOfferSideSlashCommand,
  type AppSlashCommand,
} from "@/slashCommandHelpers.js";
import {
  clearConversationSelectionReferenceScope,
  dispatchConversationSelectionAdd,
  type ConversationSelectionReference,
} from "@/lib/conversationSelectionReference.js";

export interface SessionPaneProps {
  paneId: string;
  isDesktop?: boolean;
  sessionId: string | null;
  rootSessionId?: string;
  /** subagent 右侧详情等观察视图：不显示 composer/input，也不发送行内编辑类命令。 */
  readOnly?: boolean;
  /** 工作区只读原因；普通 subagent 观察视图不传，避免误报目录失效。 */
  readOnlyReason?: string;
  /** 观察视图的显式例外：允许文件摘要恢复 workspace，但不开放会话编辑能力。 */
  allowWorkspaceFileRewind?: boolean;
  /** 框选副屏：保留普通 composer/tools，但隐藏并禁止 edit/retry/fork/goal。 */
  selectionSideChat?: boolean;
  /** 主会话划词动作只投递到 Side Pane 当前激活的辅助 child。 */
  activeSelectionSideChatSessionId?: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
  compactForRemoteControl?: boolean;
  provider?: ZCodeProvider;
  onSessionCreated?: (sessionId: string, origin?: "draft-promotion") => void;
  /** deleteSession：删除当前会话后回到 draft（shell 起新草稿）。 */
  onSessionDeleted?: () => void;
  /** 隐藏副屏的 child 已不存在时，由宿主移除对应 tab。 */
  onSelectionSideChatUnavailable?: () => void;
  /**
   * Focus 层：全局快捷键（Esc stop）与 add-to-chat 事件只路由到
   * focused pane。单 pane 消费者（V4ChatPane）缺省 true。
   */
  focused?: boolean;
  /** 右侧面板关闭时，主区 focused pane 可接收对话外的 Esc。 */
  allowEscapeStopOutsidePane?: boolean;
  /** 关闭本窗格（仅非 primary pane 下发；关 pane ≠ 停 session）。 */
  onClosePane?: () => void;
  /** 跨 workspace pane 的归属徽标（pane workspace ≠ shell 当前 workspace 时下发）。 */
  workspaceBadge?: PaneWorkspaceBadge;
  /**
   * 草稿态 composer 上方的 contextHeader（m5：workspace 切换菜单 + Git 分支）。
   * 由 app-shell 构造下发（依赖 workspaceTabs / 远程连接回调等壳层能力）；
   * 非 primary pane 不下发（workspace 切换是壳级动作）。
   */
  draftComposerHeader?: ReactNode;
  /** 主草稿把 drop controller 提给 app shell 的标题栏；其他 pane 只在自身 surface 消费。 */
  onDropTargetControllerChange?: RegisterConversationDropTarget;
  gitSummary?: GitRepositorySummary | null;
  gitDirtyFileCount?: number;
  gitWorktreeReviewSourceId?: GitChangeSourceId | null;
  gitWorktreeChangeSummary?: { added: number; removed: number } | null;
  activeTaskChangeSummary?: ZCodeTaskChangeSummary | null;
  onRefreshGit?: () => void;
  onOpenGitReview?: (sourceId?: GitChangeSourceId) => void;
  onOpenBrowserUrl?: (url: string) => void;
  onOpenAutomationsMain?: OpenAutomationsMain;
  onOpenCodeViewer?: (source: CodeViewerSource) => void;
  onAutoOpenAssistantPptx?: (request: AssistantPreviewCardsAutoOpenRequest) => void;
  onOpenFileLink?: (target: MessageFileLinkTarget) => void;
  onOpenBackgroundBash?: (request: OpenBackgroundBashSideTabRequest) => void;
  onOpenSubagentSession?: (request: OpenScopedSubagentSideTabRequest) => void;
  onOpenSubagentDirectory?: (request: OpenScopedSubagentDirectorySideTabRequest) => void;
  onSyncSubagentSessionTabs?: (request: SyncSubagentSessionTabsRequest) => void;
  onOpenSelectionSideChat?: (request: OpenSelectionSideChatRequest) => void;
  onOpenPlanDetail?: (request: OpenScopedPlanDetailSideTabRequest) => void;
  onOpenWorkflowRun?: (request: OpenScopedWorkflowRunSideTabRequest) => void;
  /** 通知行的产物 chip → 全尺寸查看 tab。 */
  onOpenWorkflowArtifact?: (request: OpenScopedWorkflowArtifactSideTabRequest) => void;
  /** 附件预览 tab；只在有右侧面板的布局下发（docs/ui/chat-file-attachments.md）。 */
  onOpenAttachmentPreview?: (request: OpenScopedAttachmentPreviewSideTabRequest) => void;
  onOpenWorkflowRunDirectory?: (request: OpenScopedWorkflowRunDirectorySideTabRequest) => void;
  /** 工具卡上的子代理药丸 → transcript tab；与详情页子代理行同一个宿主处理器。 */
  onOpenWorkflowActorSession?: (request: OpenScopedWorkflowActorSessionSideTabRequest) => void;
  /** 工具卡上的脚本药丸 → 脚本 transcript tab；与详情页脚本行同一个宿主处理器。 */
  onOpenWorkflowWorkspace?: (request: OpenScopedWorkflowWorkspaceSideTabRequest) => void;
  conversationFindQuery?: string;
  conversationFindActiveIndex?: number;
  conversationFindNavigationRequestId?: number;
  onConversationFindMatchStateChange?: (state: ConversationFindMatchState) => void;
  searchResultHighlightRequest?: ChatSearchResultHighlightRequest | null;
  onSearchResultHighlightDone?: (requestId: number) => void;
}

const MOBILE_PLAN_INTERACTION_RECONCILE_DELAY_MS = 500;
// 同一轮的 verifier / continuation 共用执行身份。没有明确唯一的目标就不能发送裸 stop。
function foregroundStopTarget(snapshot: ConversationSnapshot | null) {
  if (!snapshot?.control.canStop) return undefined;
  let target: string | undefined;
  for (const { foregroundExecutionId: id } of snapshot.control.activeWorks) {
    if (id === undefined) continue;
    if (!id || id.trim() !== id || (target !== undefined && target !== id)) return undefined;
    target = id;
  }
  return target;
}

function createSessionErrorKey(
  sessionId: string | null | undefined,
  error: SessionErrorInfo,
): string {
  return [
    sessionId?.trim() || "draft",
    error.code,
    error.at,
    error.message,
    error.traceId ?? "",
    error.detail ?? "",
  ].join(":");
}

const EMPTY_SUBAGENT_PROJECTION: NonNullable<ConversationSnapshot["subagents"]> = {
  revision: 0,
  childSessionIds: [],
  running: [],
  endedTotal: 0,
};

const MAX_CONVERSATION_FILE_CHANGES_CACHE_ENTRIES = 20;

function toComposerUiError(
  sessionId: string | null | undefined,
  error: SessionErrorInfo,
): ZCodeUiError {
  return {
    code: error.code,
    message: error.message,
    ...(error.traceId ? { traceId: error.traceId } : {}),
    ...(error.detail ? { detail: error.detail } : {}),
    ...(error.underlyingErrorMessage
      ? { underlyingErrorMessage: error.underlyingErrorMessage }
      : {}),
    ...(error.underlyingErrorDetail ? { underlyingErrorDetail: error.underlyingErrorDetail } : {}),
    // V4 snapshot 已携带安全归因；此处透传归因字段，保证错误按安全归因聚类。
    ...(error.attribution ? { attribution: error.attribution } : {}),
    ...(sessionId ? { taskId: sessionId } : {}),
  };
}

function submissionConfigFromCommand(
  type: CommandType,
  payload: Record<string, unknown>,
): ComposerSubmissionConfig | null {
  const candidate =
    type === "createSession"
      ? (payload.firstInput as Record<string, unknown> | undefined)
      : type === "sendText" || type === "sendGoalCommand"
        ? payload
        : undefined;
  if (!candidate?.modelSelection || !candidate.mode) return null;
  return {
    modelSelection: candidate.modelSelection as ComposerSubmissionConfig["modelSelection"],
    mode: candidate.mode as ComposerSubmissionConfig["mode"],
    planEnabled:
      typeof candidate.planEnabled === "boolean"
        ? candidate.planEnabled
        : candidate.mode === "plan",
  };
}

function isConversationFileDrag(dataTransfer: DataTransfer): boolean {
  const types = Array.from(dataTransfer.types);
  return (
    types.includes("Files") ||
    types.includes(WORKSPACE_FILE_DRAG_MIME) ||
    Array.from(dataTransfer.items ?? []).some((item) => item.kind === "file")
  );
}

/**
 * 编辑排队消息时 kind 不变（docs/ui/composer-edit-mode.md）：goal 项必须保留 /goal，
 * 普通项不能改成 /goal 命令，否则 CLI 原地替换后消费语义与用户看到的文字不一致。
 */
export function composerEditQueueKindMismatch(
  inputKind: ComposerEditSession["inputKind"],
  text: string,
): "goal" | "text" | null {
  const isGoal = parseV4VisibleSlashCommand(text.trim())?.kind === "sendGoalCommand";
  if (inputKind === "sendGoalCommand" && !isGoal) return "goal";
  if (inputKind === "sendText" && isGoal) return "text";
  return null;
}

interface SessionPaneLeaseBinding {
  sessionId: string | null;
  layer: object;
  lease: SessionLease | null;
}

// 原始 binding 留在独立 hook 作用域，不能让 SessionPane 的事件闭包捕获失效 owner。
export function useSessionPaneLease(sessionId: string | null, layer: object) {
  const [binding, setBinding] = useState<SessionPaneLeaseBinding>({
    sessionId,
    layer,
    lease: null,
  });
  if (binding.sessionId !== sessionId || binding.layer !== layer) {
    // Bug 根因：新 session 的首帧若读取旧 lease，稳定回调会捕获旧 snapshot/store，
    // 不同代的共享 render 闭包便会串成保留链。先收紧 owner，再让 acquire effect 接管。
    // 草稿晋升仍复用同一预热 lease；不重挂 Composer，也不提前释放原 effect 的资源。
    const promoted =
      binding.layer === layer &&
      binding.sessionId === null &&
      binding.lease?.sessionId === sessionId;
    const lease = promoted ? binding.lease : null;
    setBinding({ sessionId, layer, lease });
    return [lease, setBinding] as const;
  }
  return [binding.lease, setBinding] as const;
}

// 配置 reader 只捕获配置 ref/模型投影；不能因复用回调而带住 SessionPane 的旧 lease。
function createSubmissionConfigReader(
  draftConfigRef: ReturnType<typeof useDraftConfigControl>["draftConfigRef"],
  modelSelectionView: Parameters<typeof createComposerSubmissionConfig>[1],
) {
  return () => createComposerSubmissionConfig(draftConfigRef.current, modelSelectionView);
}

function createDraftConfigReader(
  draftConfigRef: ReturnType<typeof useDraftConfigControl>["draftConfigRef"],
) {
  return () => {
    const config = draftConfigRef.current;
    const mode = submissionModeSchema.safeParse(config.mode);
    return {
      ...(mode.success ? { mode: mode.data } : {}),
      planEnabled: config.planEnabled ?? false,
      ...(config.modelSelection ? { modelSelection: config.modelSelection } : {}),
    };
  };
}

// Bug 原因：缓存的 agentColor 曾连带持有 SessionPane 的旧 lease；工厂只捕获展示数据。
function createAgentPresentationCapabilities(agents: ReturnType<typeof useSubagents>["agents"]) {
  return {
    agentColor: (name: string) => {
      const key = name.trim().toLowerCase();
      return agents.find(
        (agent) => agent.name.trim().toLowerCase() === key || agent.id.trim().toLowerCase() === key,
      )?.color;
    },
  };
}

/**
 * 单 pane 竖切：订阅 → 渲染 rows → composer 发送 / stop（06-ui §SessionPane）。
 *
 * React 性能（vercel-react-best-practices）：
 * - 叶子组件（Header/Timeline/QueuePanel/InputControls/Composer/GoalBanner）均 memo；
 * - 长期回调通过独立工厂或 useCallback 复用，且不依赖高频 snapshot——snapshot/composer 文本经 ref 读取，
 *   使回调在流式增量期间保持稳定引用，避免把新函数灌进 memo 子组件触发无谓重渲染；
 * - 模型表单的本地输入 state 下沉到对应子组件，输入时不牵动整个 pane。
 */
export function SessionPane({
  paneId,
  isDesktop = false,
  sessionId,
  rootSessionId,
  readOnly: workspaceReadOnly = false,
  readOnlyReason: workspaceReadOnlyReason,
  allowWorkspaceFileRewind = false,
  selectionSideChat = false,
  activeSelectionSideChatSessionId = null,
  workspacePath,
  workspaceIdentity,
  remoteSessionId: requestedRemoteSessionId,
  compactForRemoteControl = false,
  provider,
  onSessionCreated,
  onSelectionSideChatUnavailable,
  focused = true,
  allowEscapeStopOutsidePane = false,
  onClosePane,
  workspaceBadge,
  draftComposerHeader,
  onDropTargetControllerChange,
  onRefreshGit,
  onOpenBrowserUrl,
  onOpenAutomationsMain,
  onOpenCodeViewer,
  onAutoOpenAssistantPptx,
  onOpenFileLink,
  onOpenSubagentSession,
  onOpenBackgroundBash,
  onOpenSubagentDirectory,
  onSyncSubagentSessionTabs,
  onOpenSelectionSideChat,
  onOpenPlanDetail,
  onOpenWorkflowRun,
  onOpenWorkflowArtifact,
  onOpenAttachmentPreview,
  onOpenWorkflowRunDirectory,
  onOpenWorkflowActorSession,
  onOpenWorkflowWorkspace,
  conversationFindQuery = "",
  conversationFindActiveIndex = -1,
  conversationFindNavigationRequestId = 0,
  onConversationFindMatchStateChange,
  searchResultHighlightRequest,
  onSearchResultHighlightDone,
}: SessionPaneProps) {
  const paneRef = useRef<HTMLDivElement>(null);
  const remoteAvailable = useRemoteConversationAvailable();
  const {
    remoteSessionId = requestedRemoteSessionId,
    isConnectionCurrent,
    layer,
    sendCommand,
    attachmentPut,
    attachmentRead,
    attachmentReadRange,
    onRuntimeRestart,
    onRuntimeLifecycle,
    fileChanges,
    fileRewindPreview,
  } = useV4Conversation();
  const {
    modelSelectionService,
    zcodeAgentService,
    zcodeSessionService,
    zcodeTaskService,
  } = useServices();
  const { intl } = useZCodeIntl();
  const slashCommands = useSlashCommands(workspacePath, workspaceIdentity);
  const baseWorkspaceServices = useBaseWorkspaceServices();
  const composerClientNamespace = useComposerClientNamespace();
  const composerProjectId = useZCodeSessionStore(
    (store) => store.getWorkspaceState(workspacePath, workspaceIdentity).draftProjectId,
  );
  const draftWorktreeEnabled = useZCodeSessionStore((store) =>
    Boolean(store.getWorkspaceState(workspacePath, workspaceIdentity).draftWorktree),
  );
  const viewWorktreeCreation = useZCodeSessionStore((state) => state.viewWorktreeCreation);
  // worktree 被删除后，任务按"工作区目录失效"规则只读（docs/git/worktree.md §3.12）。
  const {
    cwd: sessionCwd,
    worktreeRoot: sessionWorktreeRoot,
    worktreeAvailable,
  } = useTaskWorktreePlacement({
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    sessionId,
  });
  const readOnlyReason =
    workspaceReadOnlyReason ??
    (worktreeAvailable
      ? undefined
      : intl.formatMessage({ id: "workspaceSidebar.unavailableLocalDirectory" }));
  const newTaskComposerScope = useMemo(
    () => resolveComposerScope(composerProjectId, workspaceIdentity, composerClientNamespace),
    [composerProjectId, workspaceIdentity, composerClientNamespace],
  );
  const composerDraftGeneration = useZCodeSessionStore(
    (store) => store.getWorkspaceState(workspacePath, workspaceIdentity).draftFocusVersion,
  );
  const pendingAtEntry = useMemo(() => {
    if (sessionId !== null || newTaskComposerScope.projectId !== null) return null;
    const pending = readPendingTaskDraft(newTaskComposerScope);
    return pending?.workspacePath === workspacePath && pending.commandId ? pending : null;
  }, [sessionId, workspacePath, newTaskComposerScope, composerDraftGeneration]);
  const [resolvedDraftCommand, setResolvedDraftCommand] = useState<string | null>(null);
  const recoveringDraft =
    pendingAtEntry?.commandId !== resolvedDraftCommand ? pendingAtEntry : null;
  const workspaceHomePath = useWorkspaceHomePath({
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
  });
  // SessionPane 已位于目标 Workspace 的 ServiceProvider 内，直接订阅该 Host Service；
  // 不再从展示组件二次解析 workspace/remote 路由。
  const [lease, setLease] = useSessionPaneLease(sessionId, layer);
  const state = useConversationProjection(lease);
  const snapshot = state.snapshot;
  const subscriptionGeneration = lease?.store.subscriptionGeneration;
  const {
    notice: sessionAccessNotice,
    ownerBusy,
    canWrite: hasWriteAccess,
    refresh: refreshSessionAccess,
    takeover: takeoverSession,
  } = useDesktopSessionAccess({
    isDesktop: isDesktop && !compactForRemoteControl,
    isConnectionCurrent,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    sessionId,
    focused,
    lease,
    projection: state,
  });
  // owner attachment 失联后旧 access view 可能仍保留 owner 标签，但 canWrite 已按同一
  // subscription/lifecycle 代际失效。UI 必须跟写门禁一起收成只读并给出“断开”提示，不能
  // 让旧 Composer、Escape 或恢复入口继续看起来可写。
  const staleDesktopAccess =
    isDesktop &&
    !compactForRemoteControl &&
    sessionId !== null &&
    sessionAccessNotice === null &&
    !hasWriteAccess();
  const accessNotice = sessionAccessNotice ?? (staleDesktopAccess ? "disconnected" : null);
  const readOnly = workspaceReadOnly || !worktreeAvailable || accessNotice !== null;
  // 同路径换 Host、A → B → A 或旧 pane 留在 keep-warm 中，原订阅仍可能 live。
  // 只认本次已提交的绑定；不能在 render 阶段让尚未提交的页面接走旧弹层的写请求。
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  const draftGeneration = sessionId === null ? composerDraftGeneration : null;
  // 首发可先于预热订阅；正式会话则必须随重挂换代，即使 Host 复用了 subscriptionId。
  const boundStore = sessionId === null ? undefined : lease?.store;
  const boundGeneration = sessionId === null ? undefined : subscriptionGeneration;
  const paneBinding = useMemo(
    () => ({
      paneId, layer, zcodeAgentService, workspaceKey, workspacePath, remoteSessionId, remoteAvailable,
      isConnectionCurrent, boundStore, boundGeneration, accessNotice,
      sessionId, draftGeneration, selectionSideChat, workspaceReadOnly, worktreeAvailable, allowWorkspaceFileRewind, hasWriteAccess,
    }),
    [
      paneId, layer, zcodeAgentService, workspaceKey, workspacePath, remoteSessionId, remoteAvailable,
      isConnectionCurrent, boundStore, boundGeneration, accessNotice,
      sessionId, draftGeneration, selectionSideChat, workspaceReadOnly, worktreeAvailable, allowWorkspaceFileRewind, hasWriteAccess,
    ],
  );
  const paneBindingRef = useRef<typeof paneBinding | null>(null);
  useLayoutEffect(() => {
    paneBindingRef.current = paneBinding;
    return () => { paneBindingRef.current = null; };
  }, [paneBinding]);
  const isCurrentPane = useCallback(
    () => paneBindingRef.current === paneBinding && paneBinding.remoteAvailable &&
      paneBinding.isConnectionCurrent?.() !== false &&
      paneBinding.boundStore?.subscriptionGeneration === paneBinding.boundGeneration,
    [paneBinding],
  );
  const canWriteSession = useCallback(
    () => isCurrentPane() && !readOnly && hasWriteAccess(),
    [hasWriteAccess, isCurrentPane, readOnly],
  );
  useEffect(() => {
    if (!lease || lease.sessionId !== sessionId || readOnly || selectionSideChat || !onRefreshGit)
      return;
    let previous = lease.store.getState();
    // 文件监听有 60 秒防抖，整轮成功必须立即刷新；直接订阅权威投影，避免 React
    // 合批漏掉 running 边沿。挂载历史、断连及日志换代只重置基线，不冒充新完成。
    return lease.store.subscribe(() => {
      const next = lease.store.getState();
      const completed =
        previous.status === "live" &&
        next.status === "live" &&
        previous.snapshot?.sessionId === sessionId &&
        next.snapshot?.sessionId === sessionId &&
        previous.snapshot?.logEpoch === next.snapshot?.logEpoch &&
        previous.snapshot?.control.phase === "running" &&
        next.snapshot?.control.phase === "completedSuccess";
      previous = next;
      if (completed) {
        logger.debug("[v4-pane] 整轮成功完成，刷新 Git", { sessionId, workspacePath });
        onRefreshGit();
      }
    });
  }, [lease, onRefreshGit, readOnly, selectionSideChat, sessionId, workspacePath]);
  // 「冻结历史 + 尾轮」分区（spec：docs/ui/chat-virtual-scroll.md「每帧派生成本」）：
  // 下面随 snapshot 每帧执行的行扫描都按 history 引用缓存历史段，只扫尾轮。
  const rowsPartition = snapshot ? getConversationRowsPartition(snapshot.rows.window) : null;
  const confirmLifecycleRecovery = useConfirmDialog();
  const taskRestart = useSessionRuntimeRestart(
    workspacePath,
    sessionId,
    remoteSessionId,
    workspaceIdentity,
  );
  // 新订阅 ACK 先于首帧；旧快照只能展示，不能用来对账、同步配置或激活插件。
  const projectionReady = remoteAvailable && state.status === "live" &&
    state.projectionReady === true && !!state.subscriptionId && !!lease &&
    snapshot?.sessionId === lease.sessionId;
  const runtimeReady = remoteAvailable && (
    sessionId === null ||
    (projectionReady &&
      (!state.lifecycle || state.lifecycle.state === "ready") &&
      snapshot?.sessionId === sessionId &&
      (!snapshot.runtimeInitialization || snapshot.runtimeInitialization.status === "ready"))
  );
  const sessionLeaseReady = lease?.sessionId === sessionId;
  const mobilePlanInteractionReconcileTimersRef = useRef(
    new Map<string, ReturnType<typeof setTimeout>>(),
  );
  useEffect(() => {
    const timers = mobilePlanInteractionReconcileTimersRef.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, [lease, sessionId, subscriptionGeneration]);
  const handleMobilePlanInteractionAccepted = useCallback(
    (interactionId: string) => {
      if (!compactForRemoteControl || !lease || !canWriteSession()) return;
      const timers = mobilePlanInteractionReconcileTimersRef.current;
      if (timers.has(interactionId)) return;
      const timer = setTimeout(() => {
        timers.delete(interactionId);
        if (!canWriteSession() || lease.store.subscriptionGeneration !== subscriptionGeneration) return;
        const authoritativeSnapshot = lease.store.getState().snapshot;
        const stillPending = authoritativeSnapshot?.pendingInteractions.some(
          (interaction) => interaction.interactionId === interactionId,
        );
        if (!stillPending) return;
        // Bug 根因：手机 Plan 回执 ACK 与 replayable 清场分属两条异步路径；清场帧
        // 丢失时旧 interaction 会永久驻留。只在 grace 后仍读到权威 pending 时复用
        // 既有 same-sub recovery，不本地隐藏弹窗，也不影响 desktop continuous。
        logger.warn("[v4-pane] 手机 Plan ACK 后 pending 未收口，触发权威恢复", {
          interactionId,
          sessionId,
          workspaceKey: workspaceIdentity?.trim() || workspacePath,
        });
        lease.store.recoverFromStaleAuthority();
      }, MOBILE_PLAN_INTERACTION_RECONCILE_DELAY_MS);
      timers.set(interactionId, timer);
    },
    [canWriteSession, compactForRemoteControl, lease, sessionId, subscriptionGeneration, workspaceIdentity, workspacePath],
  );
  const pluginReferenceIconsEnabled =
    isSessionPluginCatalogReady(state.status, sessionId, snapshot?.sessionId) &&
    rowsPartition !== null &&
    hasPluginReferenceRowsInPartition(rowsPartition);
  const fileChangesRequestCache = useMemo(
    () => new Map<string, Promise<V4ConversationFileChangesResult>>(),
    [fileChanges, sessionId, snapshot?.logEpoch],
  );
  const [dismissedErrorKeys, setDismissedErrorKeys] = useState<readonly string[]>([]);
  const [sendSubmissionError, setSendSubmissionError] = useState<ZCodeUiError | null>(null);
  const [dropTargetController, handleDropTargetControllerChange] = useConversationDropTarget(
    onDropTargetControllerChange,
  );
  const readOnlyDropTargetController = useMemo<ConversationDropTargetController>(
    () => ({
      active: false,
      kind: null,
      onDragLeave: () => {},
      onDragOver: (event) => {
        if (!isConversationFileDrag(event.dataTransfer)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "none";
      },
      onDrop: (event) => {
        if (!isConversationFileDrag(event.dataTransfer)) return;
        event.preventDefault();
        event.stopPropagation();
      },
    }),
    [],
  );
  const effectiveDropTargetController = readOnly
    ? readOnlyDropTargetController
    : dropTargetController;
  const isMobileTextInputViewport = useIsMobileTextInputViewport();

  // 稳定回调读取的最新值经 ref 透传，避免回调依赖高频变化的 snapshot/文本。
  const snapshotRef = useRef<ConversationSnapshot | null>(snapshot);
  const autoOpenedAssistantPptxKeysRef = useRef<Set<string>>(new Set());
  const assistantPreviewPptxGateRef = useRef(createAssistantPreviewPptxAutoOpenGateState());
  const [assistantPreviewPptxAutoOpenTarget, setAssistantPreviewPptxAutoOpenTarget] =
    useState<AssistantPreviewPptxAutoOpenTarget | null>(null);
  const autoLoadIncompleteTurnCursorRef = useRef<string | null>(null);
  snapshotRef.current = snapshot;
  const handleAutoOpenAssistantPptx = useCallback(
    (request: AssistantPreviewCardsAutoOpenRequest) => {
      if (!onAutoOpenAssistantPptx || request.sources.length === 0) return;
      if (autoOpenedAssistantPptxKeysRef.current.has(request.key)) return;
      autoOpenedAssistantPptxKeysRef.current.add(request.key);
      onAutoOpenAssistantPptx(request);
    },
    [onAutoOpenAssistantPptx],
  );
  const composerDraftStateRef = useRef({ hasContent: false, busy: false });
  // composer 编辑态下用于判断「是否已改动」：只在切换编辑目标时读取。
  const composerTextRef = useRef("");
  const [composerEditSubmitRequest, setComposerEditSubmitRequest] = useState(0);
  const timelineScrollToBottomRef = useRef<(() => void) | null>(null);
  const timelineScrollToQueryRef = useRef<
    ((target: { unitIndex: number; rowId: number }) => void) | null
  >(null);
  const workspaceConfigOptions = useZCodeSessionStore(
    (store) => store.getWorkspaceState(workspacePath, workspaceIdentity).configOptions,
  );
  useEffect(() => {
    if (
      !sessionId ||
      snapshot?.sessionId !== sessionId ||
      !snapshot.config.provider.trim() ||
      !snapshot.config.model.trim() ||
      !workspaceConfigOptions?.length
    ) {
      return;
    }
    // Bug 原因：V4 session 配置只存在 ConversationSnapshot，legacy task 配置桶一直为空；
    // 用户从 custom model 会话新建任务时，startDraft 只能继承 workspace 默认模型。
    // 这里仅把权威配置叠到完整目录并按 task 缓存，不改变 session 或 workspace 事实源。
    useZCodeSessionStore
      .getState()
      .setTaskConfigOptions(
        workspacePath,
        sessionId,
        projectSessionConfigToTaskConfigOptions(workspaceConfigOptions, snapshot.config),
        workspaceIdentity,
      );
  }, [
    sessionId,
    snapshot?.config.mode,
    snapshot?.config.model,
    snapshot?.config.provider,
    snapshot?.config.thought,
    snapshot?.sessionId,
    workspaceConfigOptions,
    workspaceIdentity,
    workspacePath,
  ]);
  useEffect(() => {
    const scopeKey = `${workspaceKey}\u0000${sessionId ?? "draft"}`;
    const enabled = Boolean(onAutoOpenAssistantPptx && focused && sessionId);
    const result = advanceAssistantPreviewPptxAutoOpenGate(assistantPreviewPptxGateRef.current, {
      enabled,
      scopeKey,
      logEpoch: snapshot?.logEpoch,
      phase: snapshot?.control.phase,
      completedTurn: resolveLatestCompletedAssistantPreviewTurn(snapshot?.rows.window ?? []),
    });
    assistantPreviewPptxGateRef.current = result.state;
    if (result.target !== undefined) {
      setAssistantPreviewPptxAutoOpenTarget(result.target);
    }
  }, [
    focused,
    onAutoOpenAssistantPptx,
    sessionId,
    snapshot?.control.phase,
    snapshot?.logEpoch,
    snapshot?.rows.window,
    workspaceKey,
  ]);
  useEffect(() => {
    // 防止切换 workspace/session/logEpoch 后沿用旧 key；key 本身已隔离，清理仅是
    // 生命周期边界，避免长时间 workbench 中 Set 随会话数增长。
    autoOpenedAssistantPptxKeysRef.current.clear();
  }, [sessionId, snapshot?.logEpoch, workspaceKey]);
  const composerTextInsertRequest = useZCodeSessionStore(
    (store) => store.getWorkspaceState(workspacePath, workspaceIdentity).composerTextInsertRequest,
  );
  const draftRuntimeInvalidationVersion = useZCodeSessionStore(
    (store) =>
      store.getWorkspaceState(workspacePath, workspaceIdentity).draftRuntimeInvalidationVersion,
  );
  const handleExternalTextInsertApplied = useCallback(
    (requestId: number) => {
      useZCodeSessionStore
        .getState()
        .clearComposerTextInsertRequest(workspacePath, requestId, workspaceIdentity);
    },
    [workspaceIdentity, workspacePath],
  );
  // 配置/发送顺序只属于当前会话，不能让 A 的慢回执阻塞 B。
  const configCommandBarrier = useMemo(
    () => createConfigCommandBarrier(),
    [workspaceKey, sessionId],
  );
  // 软审核不是阻塞交互，不能隐藏 Composer 或禁用选区引用。
  const blockingInteractionId =
    snapshot?.pendingInteractions.find(
      (interaction) => interaction.payload.kind !== "workspaceHookReview",
    )?.interactionId ?? null;
  const panePresentation = useConversationPanePresentation();
  const isFloatingPresentation = panePresentation.presentation === "floating";
  const isRunning = Boolean(snapshot?.control.canStop);
  const { reportFloatingStatus } = panePresentation;
  const floatingOwnerKey = sessionId ?? "__draft__";
  // 浮窗形态下由时间线上报最后一个回合（同一个 render unit 的运行状态、时长与最终回答）；
  // 记录带上 owner，切换会话后旧会话的摘要不会混进新会话。
  const [floatingLatestTurn, setFloatingLatestTurn] = useState<{
    ownerKey: string;
    summary: ConversationLatestTurnSummary;
  } | null>(null);
  const handleFloatingLatestTurnSummaryChange = useCallback(
    (summary: ConversationLatestTurnSummary) =>
      setFloatingLatestTurn({ ownerKey: floatingOwnerKey, summary }),
    [floatingOwnerKey],
  );
  const floatingLatestTurnSummary =
    isFloatingPresentation && floatingLatestTurn?.ownerKey === floatingOwnerKey
      ? floatingLatestTurn.summary
      : null;
  const floatingTurnKey = floatingLatestTurnSummary?.turnKey ?? null;
  const floatingTurnRunning = floatingLatestTurnSummary?.running ?? false;
  const floatingTurnAnswer = floatingLatestTurnSummary?.answer ?? null;
  const hasFloatingLatestTurn = floatingLatestTurnSummary !== null;
  useEffect(() => {
    // 完整视图浮窗只展示焦点 pane 的状态；docked 时 reportFloatingStatus 为 noop。
    if (!focused) return;
    reportFloatingStatus({
      running: isRunning,
      blockingInteractionId,
      ownerKey: floatingOwnerKey,
      latestTurn: hasFloatingLatestTurn
        ? { turnKey: floatingTurnKey, running: floatingTurnRunning, answer: floatingTurnAnswer }
        : null,
    });
  }, [
    blockingInteractionId,
    floatingOwnerKey,
    floatingTurnAnswer,
    floatingTurnKey,
    floatingTurnRunning,
    focused,
    hasFloatingLatestTurn,
    isRunning,
    reportFloatingStatus,
  ]);
  const selectionSideChatKey = sessionId
    ? buildSelectionSideChatKey(workspaceKey, sessionId)
    : null;
  const selectionSideActionBlocked = useSyncExternalStore(
    subscribeSelectionSideChatRuntime,
    () =>
      activeSelectionSideChatSessionId
        ? isSelectionSideChatBlocked(activeSelectionSideChatSessionId)
        : false,
    () => false,
  );
  const timelineScrollMemoryKey = buildChatSessionScrollMemoryKey({
    workspacePath,
    workspaceIdentity,
    paneId,
    sessionId,
    taskId: null,
  });

  const {
    agentStartupAllowed: providerAgentStartupAllowed,
    error: draftModelReadinessError,
    dismissError: dismissDraftModelReadinessError,
    ensureReadyForSend: ensureDraftModelReadyForSend,
    markProviderNotReady: markDraftProviderNotReady,
  } = useDraftModelReadinessGate({
    workspacePath,
    workspaceIdentity,
    provider,
    sessionId,
    modelSelectionService,
  });

  // 冷恢复可能先连上远端、后恢复项目归属；此时预热会发出缺 projectId 的创建并反复失败。
  // 直接使用草稿 owner 的归属作为创建前置，选择项目后自然恢复；正式会话和本地未归类不受限。
  const draftProjectReady =
    sessionId !== null ||
    !isRemoteWorkspaceIdentity(workspaceIdentity ?? "") ||
    Boolean(composerProjectId);
  const draftAgentStartupAllowed =
    providerAgentStartupAllowed && remoteAvailable && draftProjectReady;

  // composer 编辑态：草稿切到 edit scope（docs/ui/composer-edit-mode.md），原草稿留在原 scope。
  const composerEditScopeId = useComposerEditStore((store) =>
    sessionId
      ? store.sessions[composerEditSessionKey(workspaceKey, sessionId)]?.scopeId
      : undefined,
  );
  // Composer 保存下一次 Submission 的 renderer intent；prewarm session 仅承载草稿预热。
  const {
    composerDraft,
    composerDraftScopeToken,
    modelSelectionRead,
    draftConfig,
    draftConfigRef,
    resolveInitialDraftConfig,
    handleDraftSelectModel,
    handleDraftSelectThought,
    handleDraftSwitchMode,
    observeDraftPermissionGrant,
    promoteComposerDraft,
    captureAcceptedModelSelection,
    replaceComposerDraft,
    stageComposerContent,
    captureComposerContentLifecycleCommit,
    captureComposerSubmissionDraftTransaction,
    updateComposerContent,
    persistComposerContent,
    keepEditConfigOnExit,
  } = useDraftConfigControl({
    workspacePath,
    workspaceIdentity,
    provider,
    sessionId,
    sessionConfig: runtimeReady && snapshot?.sessionId === sessionId ? snapshot.config : null,
    agentStartupAllowed: draftAgentStartupAllowed,
    modelSelectionService,
    editScopeId: composerEditScopeId ?? null,
  });
  // 重挂时只卸载编辑器，草稿 owner 仍留在当前 pane。仅落盘会让重挂后的编辑器
  // 重新拿到自动保存前的旧 state；同一作用域交还 owner，真正切页仍按原目标落盘。
  const retainedDraftScope = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    retainedDraftScope.current = readOnly ? composerDraftScopeToken : null;
    return () => { retainedDraftScope.current = null; };
  }, [composerDraftScopeToken, readOnly]);
  const captureEditorExit = useCallback(() => {
    const commit = captureComposerContentLifecycleCommit();
    return (content: Parameters<typeof updateComposerContent>[0]) => {
      if (retainedDraftScope.current === composerDraftScopeToken) updateComposerContent(content);
      else commit(content);
    };
  }, [captureComposerContentLifecycleCommit, composerDraftScopeToken, updateComposerContent]);
  const modelSelectionView =
    modelSelectionRead.state.status === "ready" ? modelSelectionRead.state.view : null;
  // selection 重读不代表 Provider 目录失效。历史名称沿用 hook 保留的同 Host 目录，
  // 避免先回退内部 ID 再跳回名称；提交配置仍只使用 ready 的完整 View。
  const modelSelectionDisplayView =
    modelSelectionView ??
    (modelSelectionRead.state.status === "loading" ? modelSelectionRead.state.catalog : null);
  const draftModelSelectionRevisionRef = useRef<number | null>(null);
  useEffect(() => {
    if (sessionId !== null) {
      draftModelSelectionRevisionRef.current = null;
      return;
    }
    const revision = modelSelectionView?.revision ?? null;
    const previousRevision = draftModelSelectionRevisionRef.current;
    draftModelSelectionRevisionRef.current = revision;
    if (
      revision === null ||
      previousRevision === null ||
      revision === previousRevision ||
      (draftConfigRef.current.provider && draftConfigRef.current.model)
    ) {
      return;
    }
    // Bug 原因：冷启动时普通 Provider 会先让草稿预热，Account Overlay 随后才进入
    // Selection View。旧预热会话冻结了早期 fallback，即使最新 View 已包含当前账号连接，
    // Renderer 也会永久停在旧模型。未发送且无显式选择的草稿不是执行事实；View 更新时
    // 回收并按最新选择事实重建，已显式选择和正式会话仍保持冻结。
    useZCodeSessionStore.getState().invalidateDraftRuntime(workspacePath, workspaceIdentity);
  }, [draftConfigRef, modelSelectionView?.revision, sessionId, workspaceIdentity, workspacePath]);
  const createSubmissionFromComposer = useMemo(
    () => createSubmissionConfigReader(draftConfigRef, modelSelectionView),
    [draftConfigRef, modelSelectionView],
  );
  const composerSubmissionReady = useMemo(
    () => createComposerSubmissionConfig(draftConfig, modelSelectionView) !== null,
    [draftConfig, modelSelectionView],
  );
  // 会话常驻模型已不在 Registry（套餐到期 / 切账号）时，View 只给出 selectionIssue、draftConfig 没有模型，
  // 提交门禁会静默禁用发送；这里把同一个 selectionIssue 派生成一条可关闭的横幅，告诉用户去重选模型。
  const [dismissedModelUnavailableKey, setDismissedModelUnavailableKey] = useState<string | null>(
    null,
  );
  const sessionModelUnavailable = useMemo(
    () =>
      resolveSessionModelUnavailable({
        sessionId,
        // composerDraft.modelSelection 是会话原选择，也是 modelSelectionRead 的解析输入；
        // draftConfig.modelSelection 是解析结果，失效时已经为空，不能用来标识是哪一个选择失效。
        modelSelection: composerDraft.modelSelection,
        modelSelectionState: modelSelectionRead.state,
      }),
    [composerDraft.modelSelection, modelSelectionRead.state, sessionId],
  );
  const openSettingsTab = useOptionalTabStore((state) => state.openSettingsTab);
  const projectDirectory = useOptionalProjectDirectoryActions();
  const commitCreatedTask = projectDirectory?.commitCreatedTask;
  const refreshTaskGroups = projectDirectory?.refreshTaskGroups;
  const revealTask = projectDirectory?.revealTask;
  const draftNavigation = useMemo(
    () => ({ controller: new AbortController() }),
    [workspaceKey, sessionId],
  );
  useEffect(() => {
    // StrictMode 会重放 effect；旧 scope 的请求仍使用各自的取消信号。
    draftNavigation.controller = new AbortController();
    return () => draftNavigation.controller.abort();
  }, [draftNavigation]);
  const handleDraftSessionCreated = useCallback(
    async (
      createdSessionId: string,
      messageId?: string,
      taskGroupId?: string | null,
    ) => {
      let cancelGroupReveal: (() => void) | undefined;
      let groupPlacementFailed = false;
      const commit = () => {
        // 旧首发接纳不能抢回已经切走的页面；导航与草稿交接共用 owner 的代际判断。
        if (!isCurrentPane()) return;
        if (sessionId === null) {
          if (!promoteComposerDraft(createdSessionId)) return;
          onSessionCreated?.(createdSessionId, "draft-promotion");
        } else {
          // 已归属的首发被丢弃后，用户在原会话确认的是新建，不能晋升或清空原会话草稿。
          onSessionCreated?.(createdSessionId);
        }
        cancelGroupReveal = revealTask?.(
          { taskId: createdSessionId, workspacePath, workspaceIdentity },
          taskGroupId,
        );
        // 没有目录提交屏障的入口也可能先同步组织失败，再提升草稿。
        if (groupPlacementFailed) cancelGroupReveal?.();
      };
      const organize =
        taskGroupId !== undefined
          ? async () => {
              const task = {
                taskId: createdSessionId,
                workspacePath,
                ...(workspaceIdentity ? { workspaceIdentity } : {}),
                hostId: remoteHostIdFromWorkspaceIdentity(workspaceIdentity ?? "") ?? "local",
              };
              const attempt = async () => {
                try {
                  if (!baseWorkspaceServices.taskGroupService)
                    throw new Error("task-group.service-unavailable");
                  await baseWorkspaceServices.taskGroupService.admit({
                    tasks: [task],
                    placement: {
                      task,
                      groupId: taskGroupId,
                      creationId: messageId ?? createdSessionId,
                    },
                  });
                  // 分组结构是独立投影；重读迟滞不能延长已接受首发或组织写入的完成时间。
                  void refreshTaskGroups?.();
                } catch (cause) {
                  groupPlacementFailed = true;
                  cancelGroupReveal?.();
                  // 会话已创建；组织失败不能向发送层抛错，否则会诱导用户再发一次。
                  // 重试闭包只持有这次创建的地址和 placement，绝不调用 createSession。
                  logger.error("[task-groups] 新任务归属提交失败", cause);
                  toast(intl.formatMessage({ id: "taskGroup.failed" }), {
                    durationMs: 0,
                    actionLabel: intl.formatMessage({ id: "taskGroup.retryPlacement" }),
                    onAction: () => void attempt(),
                    dedupeKey: `task-group:${createdSessionId}`,
                  });
                }
              };
              await attempt();
            }
          : undefined;
      if (commitCreatedTask) {
        await commitCreatedTask(
          { taskId: createdSessionId, workspacePath, workspaceIdentity },
          commit,
          draftNavigation.controller.signal,
          organize,
        );
      } else {
        void organize?.();
        commit();
      }
    },
    [
      commitCreatedTask,
      baseWorkspaceServices.taskGroupService,
      refreshTaskGroups,
      revealTask,
      intl,
      draftNavigation,
      isCurrentPane,
      onSessionCreated,
      promoteComposerDraft,
      sessionId,
      workspaceIdentity,
      workspacePath,
    ],
  );
  const { settings: sharedSettings } = useSettings();
  const appFollowupMode = resolveAppFollowupMode(sharedSettings);
  const messageStreamShowReasoning = sharedSettings?.messageStreamShowReasoning ?? true;
  const messageStreamShowTodos = sharedSettings?.messageStreamShowTodos ?? false;
  const snapshotSessionId = snapshot?.sessionId ?? null;
  const snapshotFollowupMode = snapshot?.config.followupMode ?? null;
  const snapshotRevision = snapshot?.revision ?? null;

  // 注入模式对齐 PermissionDialog：theme/codePreviewSettings 在宿主取 store，
  // 经稳定引用的 rowContext 下发给 memo 行组件（MessageResponse/ToolCallBlocks）。
  const theme = useZCodeStoreWithDefault((state) => state.theme, "system");
  const codePreviewSettings = useZCodeStoreWithDefault(
    (state) => state.codePreviewSettings,
    DEFAULT_CODE_PREVIEW_SETTINGS,
  );
  // Tier 1 fork 跳转：点 child 会话的 forkNotice → 把当前 pane 原地切到父会话，复用 fork
  // 落地同款 onSessionCreated（primary→setActiveTaskId、分屏→bindPaneSession）。rowId 预留
  // Tier 2 精确滚动——当前 forkNotice.parentRowId 恒为 0 占位，此处忽略。
  const handleNavigateToRow = useCallback(
    (targetSessionId: string, _rowId: number) => {
      if (!targetSessionId || targetSessionId === sessionId) {
        return;
      }
      onSessionCreated?.(targetSessionId);
    },
    [onSessionCreated, sessionId],
  );
  const resolveRecentScope = useCallback(
    async (targetSessionId: string) => {
      if (!sessionId) return newTaskComposerScope;
      const projectService = baseWorkspaceServices.projectService;
      if (!projectService) throw new Error("project.service-unavailable");
      // 辅助会话不在主任务索引内；普通会话和 fork 始终使用自身归属。
      const taskId =
        selectionSideChat && targetSessionId === sessionId && rootSessionId
          ? rootSessionId
          : targetSessionId;
      const { projectId } = await projectService.resolveSessionDirectories(
        { workspacePath, workspaceIdentity, taskId },
        newTaskComposerScope.hostId,
      );
      return { ...newTaskComposerScope, projectId };
    },
    [
      sessionId,
      newTaskComposerScope,
      baseWorkspaceServices.projectService,
      selectionSideChat,
      rootSessionId,
      workspacePath,
      workspaceIdentity,
    ],
  );

  const dispatchCommand = useCallback(
    async (
      type: CommandType,
      payload: Record<string, unknown>,
      targetSessionId: string | null,
      baseRevision?: number,
      baseLogEpoch?: string,
      lifecycle?: {
        onCreated?: (envelope: CommandEnvelope) => void;
        isCurrentSideAction?: () => boolean;
      },
      creationProjectId?: string | null,
      recentSubmissionOverride?: ComposerSubmissionConfig | null,
      creationTaskGroupId?: string | null,
      submittedDraftText?: string,
    ): Promise<CommandAck> => {
      // 离线点击/快捷键不得进入 accepted 命令恢复账本，更不能在重连后自动发送。
      if (!remoteAvailable) throw createRemoteWorkspaceDisconnectedError();
      const submission = submissionConfigFromCommand(type, payload);
      const recentSubmission = recentSubmissionOverride ?? submission;
      let effectiveCreationProjectId = creationProjectId;
      for (let attempt = 0; ; attempt += 1) {
        // 发送时固定组织归属；同 cwd 可属于多个项目，切页和迟到 ACK 不得改写目标。
        let recentScope =
          effectiveCreationProjectId === undefined
            ? newTaskComposerScope
            : { ...newTaskComposerScope, projectId: effectiveCreationProjectId };
        // 在异步查询归属前冻结选择与发起顺序，避免慢查询把早发命令排成最新。
        const recentReceipt = recentSubmission
          ? prepareComposerRecentReceipt(recentScope, recentSubmission)
          : undefined;
        if (recentSubmission && sessionId && targetSessionId) {
          recentScope = await resolveRecentScope(targetSessionId);
        }
        // 归属查询、附件与配置等待期间都可能换订阅。过期回调不能留下待恢复命令，
        // 更不能借新连接把原本只读的输入送到 Host。最终写权仍由 Host 校验。
        // 预热控制器会在 pane 卸载后回收未晋升的内存草稿；这不是旧 UI 发起的用户操作。
        const disposingDraft = sessionId === null && type === "deleteSession" && !!targetSessionId;
        const fileRewind = type === "applyFileRewind" && allowWorkspaceFileRewind &&
          worktreeAvailable && isCurrentPane() && hasWriteAccess();
        if (
          (sessionId !== null && type !== "createSession" && targetSessionId !== sessionId) ||
          (!disposingDraft && !fileRewind && !canWriteSession())
        ) throw new Error("session.access.unavailable");
        if (recentReceipt) recentReceipt.scope = recentScope;
        const pendingDraft =
          sessionId === null && recentScope.projectId === null
            ? readPendingTaskDraft(recentScope)
            : null;
        const acceptSelection =
          submission && (sessionId === null || targetSessionId === sessionId)
            ? captureAcceptedModelSelection(submission.modelSelection)
            : undefined;
        const envelope = createCommandEnvelope({
          type,
          sessionId: targetSessionId,
          payload: payload as never,
          ...(baseRevision !== undefined ? { baseRevision } : {}),
          ...(baseLogEpoch ? { baseLogEpoch } : {}),
        });
        // 编辑侧聊的归属查询期间可能切换编辑目标或活动 child，不能继续提交旧的分支裁剪。
        if (lifecycle?.isCurrentSideAction?.() === false) throw new Error("session.access.unavailable");
        lifecycle?.onCreated?.(envelope);
        const projectId =
          type === "createSession"
            ? effectiveCreationProjectId !== undefined
              ? effectiveCreationProjectId
              : useZCodeSessionStore.getState().getWorkspaceState(workspacePath, workspaceIdentity)
                  .draftProjectId
            : undefined;
      // 必须早于第一次上行：transport error/renderer refresh 后仍有可查询线索。
      pendingCommandRegistry.record(
        envelope,
        type === "createSession"
          ? {
              workspace: {
                workspacePath,
                ...(workspaceIdentity ? { workspaceIdentity } : {}),
              },
              ...(projectId !== undefined ? { projectId } : {}),
              ...(recentReceipt
                ? {
                    composer: {
                      ...recentReceipt,
                      submittedText: submittedDraftText,
                      ...(pendingDraft?.workspacePath === workspacePath
                        ? { draftId: pendingDraft.draftId }
                        : {}),
                    },
                  }
                : {}),
              taskGroupId:
                creationTaskGroupId !== undefined
                  ? creationTaskGroupId
                  : useZCodeSessionStore
                      .getState()
                      .getWorkspaceState(workspacePath, workspaceIdentity).draftTaskGroupId,
            }
          : recentReceipt
            ? {
                workspace: { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) },
                ...(sessionId === null
                  ? {
                      projectId: recentScope.projectId,
                      taskGroupId:
                        creationTaskGroupId ??
                        useZCodeSessionStore
                          .getState()
                          .getWorkspaceState(workspacePath, workspaceIdentity).draftTaskGroupId,
                    }
                  : {}),
                composer: {
                  ...recentReceipt,
                  submittedText: submittedDraftText,
                  ...(pendingDraft?.workspacePath === workspacePath
                    ? { draftId: pendingDraft.draftId }
                    : {}),
                },
              }
            : { workspace: { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) } },
      );
      // 首发等待预热时，闭包里的页面 lease 可能仍为空；按命令目标取得同一个投影 owner，
      // 避免漏记待投影输入造成 placeholder 闪回，也避免切页后把命令状态写进另一会话。
      const commandLease =
        targetSessionId && type !== "createSession" ? layer.acquire(targetSessionId) : null;
      // ACK 仍按原 commandId 结账，但不能让迟到结果触发后继订阅的恢复或轮询。
      const commandGeneration = commandLease?.store.subscriptionGeneration;
      const sameCommandSubscription = () =>
        isConnectionCurrent?.() !== false && commandLease?.store.subscriptionGeneration === commandGeneration;
      try {
        if (commandLease) {
          commandLease.store.markCommandPending({
            commandId: envelope.commandId,
            type: envelope.type,
            issuedAt: envelope.issuedAt,
          });
        }
        let ack: CommandAck;
        try {
          ack =
            projectId !== undefined
              ? await sendCommand(envelope, { projectId })
              : await sendCommand(envelope);
        } catch (error) {
          void refreshSessionAccess?.();
          const errorText =
            error && typeof error === "object" && "message" in error && typeof error.message === "string"
              ? error.message
              : String(error);
          if (
            attempt === 0 &&
            type === "createSession" &&
            !workspaceIdentity &&
            effectiveCreationProjectId === undefined &&
            typeof projectId === "string" &&
            errorText.includes("project.not-found") &&
            baseWorkspaceServices.projectService
          ) {
            const tree = await baseWorkspaceServices.projectService
              .readTree({ includeDeleted: true })
              .catch(() => null);
            const existsInDatabase = tree?.projects.some(
              (item) => item.id === projectId && item.hostId === "local",
            );
            if (tree && !existsInDatabase) {
              // 根因：切到独立 tasks.sqlite 或外部清库后，旧 localStorage 里的 draftProjectId 已不存在，
              // 继续携带会在 reserveCreatedTask 触发 project.not-found（提示“草稿会话创建失败，请重试”）。
              // 确认非软删除而是完全无此项目后，清理失效本地作用域并按未归类会话（projectId=null）重发一次。
              pendingCommandRegistry.rejectCommand(envelope.sessionId, envelope.commandId);
              rememberComposerWorkspaceScope(workspacePath, workspaceIdentity, {
                ...newTaskComposerScope,
                projectId: null,
              });
              useZCodeSessionStore
                .getState()
                .reconcileStaleDraftProjectId(workspacePath, projectId, workspaceIdentity);
              effectiveCreationProjectId = null;
              continue;
            }
          }
          if (commandLease) {
            commandLease.store.settleCommand(envelope.commandId);
          }
          if (isProviderNotReadyError(error)) {
            // provider_not_ready 在 Host getClient 前确定性拒绝，CLI 不可能已经
            // admission。unknown 查询只保留待确认状态，因此必须在此明确清除被拒绝的记录。
            pendingCommandRegistry.rejectCommand(envelope.sessionId, envelope.commandId);
          }
          recordV4CommandAck({
            type,
            status: "transport-error",
            reasonCode: String(error),
            at: Date.now(),
          });
          throw error;
        }
        if (ack.status === "rejected" || ack.status === "failed") void refreshSessionAccess?.();
        // applyAck 会消费已确证的副屏。旧页不再有导航资格时留下原号，供下次显式动作查询。
        const staleSideReceipt = ack.result?.type === "createSelectionSideSession" &&
          (ack.status === "accepted" || ack.status === "duplicate") &&
          lifecycle?.isCurrentSideAction?.() === false;
        if (!staleSideReceipt) pendingCommandRegistry.applyAck(envelope, ack);
        const editBlocked =
          ack.result?.type === "editUserQuery" && ack.result.disposition === "blocked";
        const editControlAccepted =
          type === "editUserQuery" &&
          (ack.result?.type === "createSelectionSideSession" ||
            (ack.result?.type === "editUserQuery" && ack.result.replacementKind === "resumeGoal"));
        if (ack.status === "accepted") {
          acceptSelection?.();
        }
        if (
          commandLease &&
          sameCommandSubscription() &&
          !editBlocked &&
          !editControlAccepted &&
          requiresAcceptedInputProjection(type) &&
          (ack.status === "accepted" || ack.status === "duplicate")
        ) {
          // Bug 根因：editUserQuery 会先发布 branch cut；若 replacement user row 的 topic
          // 投影静默，UI 只剩截断结果。ACK 后必须和 sendText 一样等待权威输入投影；
          // watchdog 只重订阅，不伪造消息、不恢复旧分支，也不重放命令。
          commandLease.store.expectAcceptedInputProjection(envelope.commandId);
        }
        // 生产构建 renderer 日志关闭，ack 摘要写入有界调试缓冲供 e2e/现场 probe。
        recordV4CommandAck({
          type,
          status: ack.status,
          ...(ack.reasonCode ? { reasonCode: ack.reasonCode } : {}),
          revisionAtDecision: ack.revisionAtDecision,
          at: Date.now(),
        });
        if (commandLease && sameCommandSubscription() && shouldResyncForStaleAuthority(ack)) {
          // epoch/entity authority 已变化时只清 optimistic overlay 仍会继续拿旧
          // target 发命令；统一 same-sub recovery 后才能基于同代 rowId/entityId 再裁决。
          commandLease.store.recoverFromStaleAuthority();
        }
        // rejected/stale/failed 时若不 settle，optimistic overlay 会永久残留。
        if (
          commandLease &&
          (editBlocked ||
            editControlAccepted ||
            (ack.status !== "accepted" && ack.status !== "duplicate"))
        ) {
          commandLease.store.settleCommand(envelope.commandId);
        }
        if (commandLease && sameCommandSubscription() && type === "editUserQuery") {
          // ACK 早于 replacement 时仍保留行内编辑器，避免其先收起导致额外高度变化。
          await commandLease.store.waitForEditPresentation(envelope.commandId);
        }
        return ack;
      } finally {
        commandLease?.release();
      }
      }
    },
    [
      allowWorkspaceFileRewind,
      canWriteSession,
      captureAcceptedModelSelection,
      hasWriteAccess,
      isConnectionCurrent,
      isCurrentPane,
      newTaskComposerScope,
      refreshSessionAccess,
      resolveRecentScope,
      layer,
      sendCommand,
      remoteAvailable,
      sessionId,
      workspaceIdentity,
      workspacePath,
      worktreeAvailable,
      baseWorkspaceServices.projectService,
    ],
  );

  const handleFetchFileChanges = useCallback(
    (target: ConversationRowTarget, options: ConversationFileChangesRequestOptions) => {
      const current = snapshotRef.current;
      if (!sessionId || !current) {
        return Promise.resolve({
          files: 0,
          additions: 0,
          deletions: 0,
          items: [],
        });
      }
      const cacheKey = JSON.stringify([
        options.cachePolicy,
        sessionId,
        subscriptionGeneration,
        current.logEpoch,
        // rewind 会在同一 logEpoch、row/entity 下把 active 切为 reverted；
        // 终态缓存必须带上这个语义版本，不能继续复用撤销前的完整 diff。
        options.cachePolicy === "in-flight"
          ? current.revision
          : (options.fileChangesState ?? "unknown"),
        options.fileChangesVersion,
        target.rowId,
        target.entityId,
      ]);
      const cachedRequest = fileChangesRequestCache.get(cacheKey);
      if (cachedRequest) {
        fileChangesRequestCache.delete(cacheKey);
        fileChangesRequestCache.set(cacheKey, cachedRequest);
        return cachedRequest;
      }

      // 虚拟行卸载会丢失行内 state，复挂载后预览卡片会重复拉取包含完整
      // patch 的 fileChanges；缓存必须放在 SessionPane，才能与文件变更面板共享同一请求。
      let request: Promise<V4ConversationFileChangesResult>;
      request = fileChanges({
        sessionId,
        target,
        baseRevision: current.revision,
        baseLogEpoch: current.logEpoch,
      }).then(
        (result) => {
          // 运行中成功结果仍可能只是当前 revision 的局部 diff；只共享
          // in-flight Promise，settled 后删除，避免最终卡片复用早期结果。
          if (
            options.cachePolicy === "in-flight" &&
            fileChangesRequestCache.get(cacheKey) === request
          ) {
            fileChangesRequestCache.delete(cacheKey);
          }
          return result;
        },
        (error: unknown) => {
          // 失败不能污染后续重试；仅删除当前 Promise，避免旧请求误删同 key 的新请求。
          if (fileChangesRequestCache.get(cacheKey) === request) {
            fileChangesRequestCache.delete(cacheKey);
          }
          if (isCurrentPane() && shouldResyncForStaleAuthority(error)) {
            lease?.store.recoverFromStaleAuthority();
          }
          throw error;
        },
      );
      fileChangesRequestCache.set(cacheKey, request);
      while (fileChangesRequestCache.size > MAX_CONVERSATION_FILE_CHANGES_CACHE_ENTRIES) {
        const oldestKey = fileChangesRequestCache.keys().next().value;
        if (oldestKey === undefined) break;
        fileChangesRequestCache.delete(oldestKey);
      }
      return request;
    },
    [fileChanges, fileChangesRequestCache, isCurrentPane, lease, sessionId, subscriptionGeneration],
  );

  const handlePreviewFileRewind = useCallback(
    (target: ConversationRowTarget) => {
      const current = snapshotRef.current;
      if (!sessionId || !current) {
        return Promise.resolve({
          canApply: false,
          safeFiles: [],
          unsafeFiles: [],
          ignoredFiles: [],
        });
      }
      return fileRewindPreview({
        sessionId,
        target,
        baseRevision: current.revision,
        baseLogEpoch: current.logEpoch,
      }).catch((error: unknown) => {
        if (isCurrentPane() && shouldResyncForStaleAuthority(error)) {
          lease?.store.recoverFromStaleAuthority();
        }
        throw error;
      });
    },
    [fileRewindPreview, isCurrentPane, lease, sessionId],
  );

  const handleApplyFileRewind = useCallback(
    async (target: ConversationRowTarget) => {
      const current = snapshotRef.current;
      if (!sessionId || !current) {
        throw new Error("Cannot apply file rewind without an active session revision");
      }
      return dispatchCommand(
        "applyFileRewind",
        { target },
        sessionId,
        current.revision,
        current.logEpoch,
      );
    },
    [dispatchCommand, sessionId],
  );

  const handleOpenSubagentSession = useCallback(
    (request: OpenSubagentSideTabRequest) => {
      onOpenSubagentSession?.({
        ...request,
        rootSessionId: request.rootSessionId ?? rootSessionId ?? request.parentSessionId,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenSubagentSession, remoteSessionId, rootSessionId, workspaceIdentity, workspacePath],
  );
  const handleOpenSubagentDirectory = useCallback(
    (request: import("@/lib/workspaceSidePane.js").OpenSubagentDirectorySideTabRequest) => {
      if (compactForRemoteControl) return;
      onOpenSubagentDirectory?.({
        ...request,
        rootSessionId: request.rootSessionId ?? rootSessionId ?? request.parentSessionId,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [
      compactForRemoteControl,
      onOpenSubagentDirectory,
      remoteSessionId,
      rootSessionId,
      workspaceIdentity,
      workspacePath,
    ],
  );
  const handleOpenPlanDetail = useCallback(
    (request: OpenPlanDetailSideTabRequest) => {
      onOpenPlanDetail?.({
        ...request,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenPlanDetail, remoteSessionId, workspaceIdentity, workspacePath],
  );
  // 与 plan-detail 完全同构：卡片只发意图（runId + toolCallId + 展示名），
  // 会话与 workspace 身份一律由宿主（这里）补齐，卡片不感知 scope。
  const handleOpenWorkflowRun = useCallback(
    (request: OpenWorkflowRunSideTabRequest) => {
      onOpenWorkflowRun?.({
        ...request,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenWorkflowRun, remoteSessionId, workspaceIdentity, workspacePath],
  );
  // 药丸 → 子代理 transcript：与 plan-detail / workflow-run 同构，卡片只交出实例身份，scope 在这里补。
  const handleOpenWorkflowActorSession = useCallback(
    (request: OpenWorkflowActorSessionSideTabRequest) => {
      onOpenWorkflowActorSession?.({
        ...request,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenWorkflowActorSession, remoteSessionId, workspaceIdentity, workspacePath],
  );
  // 脚本药丸同构：卡片交出 run + 发起行 + 阶段，scope 在这里补。
  const handleOpenWorkflowWorkspace = useCallback(
    (request: OpenWorkflowWorkspaceSideTabRequest) => {
      onOpenWorkflowWorkspace?.({
        ...request,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenWorkflowWorkspace, remoteSessionId, workspaceIdentity, workspacePath],
  );
  // 产物 chip 与 run 详情同构：卡片/通知行只发意图，scope 由这里补齐。
  const handleOpenWorkflowArtifact = useCallback(
    (request: OpenWorkflowArtifactSideTabRequest) => {
      onOpenWorkflowArtifact?.({
        ...request,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenWorkflowArtifact, remoteSessionId, workspaceIdentity, workspacePath],
  );
  // 附件预览同理：消息行与输入框只发打开意图，scope 由这里补齐（docs/ui/chat-file-attachments.md）。
  const handleOpenAttachmentPreview = useCallback(
    (request: OpenAttachmentPreviewSideTabRequest) => {
      onOpenAttachmentPreview?.({
        ...request,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenAttachmentPreview, remoteSessionId, workspaceIdentity, workspacePath],
  );
  // 工具卡 → workflow run 的关联表。权威来源是 workflowRuns 投影里每条 run 的 toolCallId
  // （schema 注释就写着它是「工具卡 → 详情页的关联键」）；工具行自己的 output 在 v4 下
  // 只剩 formatCreateWorkflowModelContent 挑出的那句散文，结构化字段拿不到。
  //
  // 值不只是 runId：run 态的卡片本身要渲染状态词与步数，所以联接一次就把摘要算完
  // （计数规则见 buildWorkflowRunByToolCallId，它的单测穷举 settled / observed 语义）。
  // 重启后投影不再为空：CLI 冷物化把 journal 回放进同一个 reducer，
  // 卡片 join 只读投影，不再合并发现查询。发现查询在这里只剩一个用途——
  //
  // `limit` 与 `refreshKey` 服务的是任务列表那条「已结束的工作流 · N」页脚行：
  // - 深度取 run 目录页的同一个常量，否则页脚行的计数与页面上的行会是两套口径；
  // - 触发器取**同一个派生函数**（run 数 + 已结算数），所以页脚行与它开出来的目录页新鲜度一致；
  //   接投影的 `revision` 则会把一次分页读变成一条跟着节点事件走的流。
  const workflowRunJournalSummaries = useWorkflowRunJournalSummaries({
    sessionId,
    // Bug 根因（2026-08-24 实测）：嵌套只读 transcript（dwf actor / subagent）也是 SessionPane，
    // 无差别发这条查询等于拿子会话 id 去问一条按**父会话**建键的 journal；CLI 的冷会话前置
    // 随即为正在运行的 detached actor 会话物化第二个 runtime（幽灵），双写事件日志，
    // 直播冻结在「已工作 xx 秒」。只读 pane 也不消费 join 回退与任务列表页脚，直接关掉。
    enabled: !readOnly && runtimeReady,
    live: state.status === "live" && runtimeReady,
    limit: WORKFLOW_RUN_DIRECTORY_LIMIT,
    refreshKey: workflowRunDirectoryRefreshKey(snapshot?.workflowRuns?.runs),
  });
  const endedWorkflowRunCount = useMemo(
    () => countEndedWorkflowRuns(workflowRunJournalSummaries ?? null),
    [workflowRunJournalSummaries],
  );
  const workflowRunByToolCallId = useMemo(
    () => buildWorkflowRunByToolCallId(snapshot?.workflowRuns?.runs),
    [snapshot?.workflowRuns],
  );
  // runId 键的同源表：ResumeWorkflowRun 工具行的联接入口（display 带 runId，投影的
  // toolCallId 跨 resume 沿用原始 CreateWorkflow 行，resume 行按 toolCallId 查不到）。
  const workflowRunByRunId = useMemo(
    () => buildWorkflowRunByRunId(snapshot?.workflowRuns?.runs),
    [snapshot?.workflowRuns],
  );
  // 发起 toolCallId → 静态图：图是 run 的属性，
  // 三种来源的轮尾 run 卡都到这一张表取图。行窗口一遍建成，随窗口重建。
  const selectWorkflowRows = useShallow(selectWorkflowJoinRowsInPartition);
  const workflowRows = selectWorkflowRows(rowsPartition);
  const workflowGraphByToolCallId = useMemo(
    () => buildWorkflowGraphByToolCallId(workflowRows),
    [workflowRows],
  );
  // runId → 最新补全的有效脚本图（docs/dynamic-workflow/presentation.md「Holes on the timeline」）：补全之后
  // run 卡与侧板取它。行窗口一遍建成，随窗口重建。
  const workflowFillGraphByRunId = useMemo(
    () => buildWorkflowFillGraphByRunId(workflowRows),
    [workflowRows],
  );
  // 工作流工具行 → 草稿位置：稿号与
  // 「后面还有更新的一稿」都只能从行序读出，行窗口一遍建成，随窗口重建。
  const workflowDraftByToolCallId = useMemo(
    () => buildWorkflowDraftByToolCallId(workflowRows),
    [workflowRows],
  );
  // runId → 转写里认领过它的 SaveWorkflow 候选（docs/dynamic-workflow/transcript-and-notifications.md
  // 「Which workflow a run is saved as」规则 1）。行窗口一遍建成，随窗口重建。
  const workflowSaveCandidatesByRunId = useMemo(
    () => buildWorkflowSaveCandidatesByRunId(workflowRows),
    [workflowRows],
  );
  // Workflow 通知 manifest 的升级条目 Waiting→Answered 联查表（runId → 停驻 qid 集合）。
  const workflowRunPendingQuestionsByRunId = useMemo(
    () => buildWorkflowRunPendingQuestionsByRunId(snapshot?.workflowRuns?.runs),
    [snapshot?.workflowRuns],
  );
  // 详情页入口（面板 Workflows 分区的行）。行只把「打开哪个 run」交出来（runId + toolCallId），
  // 会话与 workspace 身份照旧由这里补齐——与工具卡走的是同一个 handler，不存在第二条打开路径。
  const handleOpenWorkflowRunFromPanel = useCallback(
    (target: ConversationStatusPanelWorkflowRunTarget) => {
      if (!sessionId) return;
      handleOpenWorkflowRun({ ...target, parentSessionId: sessionId });
    },
    [handleOpenWorkflowRun, sessionId],
  );
  // run 目录页的入口（同一条页脚行）。同样只补 scope，不在这里多造一条打开路径。
  const handleOpenWorkflowRunDirectoryFromPanel = useCallback(
    (request: OpenWorkflowRunDirectorySideTabRequest) => {
      onOpenWorkflowRunDirectory?.({
        ...request,
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
      });
    },
    [onOpenWorkflowRunDirectory, remoteSessionId, workspaceIdentity, workspacePath],
  );
  const handleAddSelectionToCurrentTask = useCallback(
    (reference: ConversationSelectionReference) => {
      if (!sessionId) return undefined;
      // 返回追加结果：批注超限时浮层据此保留输入并提示，而不是静默丢掉用户写的批注。
      return dispatchConversationSelectionAdd({
        targetSessionId: sessionId,
        workspaceKey,
        reference,
      });
    },
    [sessionId, workspaceKey],
  );
  // A → B → A 也要撤销旧导航。焦点和当前 child 只约束副屏动作，不使父会话写租约换代。
  const sideRoute = useMemo(
    () => ({ focused, activeSelectionSideChatSessionId }),
    [activeSelectionSideChatSessionId, focused],
  );
  const sideRouteRef = useRef<typeof sideRoute | null>(null);
  useLayoutEffect(() => {
    sideRouteRef.current = sideRoute;
    return () => { sideRouteRef.current = null; };
  }, [sideRoute]);
  const canOpenSideChat = useCallback(
    () => sideRouteRef.current === sideRoute && canWriteSession(),
    [canWriteSession, sideRoute],
  );
  const createSideChat = useCallback(
    async (text?: string) => {
      if (!sessionId || !selectionSideChatKey || !canOpenSideChat()) {
        throw new Error("session.access.unavailable");
      }
      const key = text === undefined ? selectionSideChatKey : `${selectionSideChatKey}\u0000prompt\u0000${text}`;
      const payload = text === undefined ? {} : { firstInput: { text } };
      return createSelectionSideChat(key, async () => {
        // 断线后的同一动作先按原父会话和命令查账。只有无旧线索才允许新建，不能把查询失败当缺席。
        const recovered = await pendingCommandRegistry.recoverSelectionSideSession({
          workspaceKey,
          sessionId,
          payload,
          query: (params) => layer.queryCommands(params),
          isCurrent: canOpenSideChat,
        });
        if (!canOpenSideChat()) throw new Error("session.access.unavailable");
        if (recovered !== null) return recovered;
        const ack = await dispatchCommand(
          "createSelectionSideSession", payload, sessionId, undefined, undefined,
          { isCurrentSideAction: canOpenSideChat },
        );
        // 合并点击共享原动作的结果。新 pane 不能借旧回执跳转，需用原号另行查证。
        if (!canOpenSideChat()) throw new Error("session.access.unavailable");
        if (
          (ack.status !== "accepted" && ack.status !== "duplicate") ||
          ack.result?.type !== "createSelectionSideSession" || !ack.result.sessionId.trim() ||
          ack.result.sessionId === sessionId
        ) {
          throw new Error(ack.reasonCode ?? "createSelectionSideSession 被拒绝");
        }
        return {
          sessionId: ack.result.sessionId,
          inputAccepted: ack.result.input?.inputId === ack.commandId,
        };
      });
    },
    [canOpenSideChat, dispatchCommand, layer, selectionSideChatKey, sessionId, workspaceKey],
  );
  const handleOpenSelectionSideConversation = useCallback(
    async (reference?: ConversationSelectionReference, forceNew = false) => {
      if (!sessionId || !selectionSideChatKey || !onOpenSelectionSideChat || !canOpenSideChat()) return;
      try {
        let targetChildSessionId = reference && !forceNew ? activeSelectionSideChatSessionId : null;
        let replacesChildSessionId: string | undefined;
        if (targetChildSessionId) {
          try {
            await zcodeSessionService.readSession({
              workspacePath,
              ...(workspaceIdentity ? { workspaceIdentity } : {}),
              sessionId: targetChildSessionId,
              messageLimit: 1,
            });
          } catch (error) {
            if (!canOpenSideChat()) return;
            if (!String(error).includes("sessionNotFound")) throw error;
            // 多开后 tab id 包含 child，旧单例实现依靠新 child 覆盖同一个父 tab
            // 来移除失效项已不成立。这里显式携带 replacesChildSessionId，让宿主原子删旧开新。
            replacesChildSessionId = targetChildSessionId;
            clearSelectionSideChat(targetChildSessionId);
            clearConversationSelectionReferenceScope(targetChildSessionId, workspaceKey);
            targetChildSessionId = null;
          }
        }

        // 查证失效、创建或恢复期间用户可能已切换辅助对话，不能向后继页面注入引用。
        if (!canOpenSideChat()) return;
        const childSessionId = targetChildSessionId ?? (await createSideChat()).sessionId;
        if (!canOpenSideChat()) return;
        onOpenSelectionSideChat({
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...(remoteSessionId ? { remoteSessionId } : {}),
          parentSessionId: sessionId,
          childSessionId,
          ...(replacesChildSessionId ? { replacesChildSessionId } : {}),
        });
        if (reference) {
          dispatchConversationSelectionAdd({
            targetSessionId: childSessionId,
            workspaceKey,
            reference,
          });
        }
      } catch (error) {
        if (!canOpenSideChat()) return;
        logger.warn("[v4-pane] 创建框选副屏会话失败", {
          error: error instanceof Error ? error.message : String(error),
          parentSessionId: sessionId,
          workspaceKey,
        });
        toast(intl.formatMessage({ id: "chat.slash.app.side.creationUnconfirmed" }));
      }
    },
    [
      activeSelectionSideChatSessionId,
      canOpenSideChat,
      createSideChat,
      intl,
      onOpenSelectionSideChat,
      remoteSessionId,
      selectionSideChatKey,
      sessionId,
      workspaceIdentity,
      workspaceKey,
      workspacePath,
      zcodeSessionService,
    ],
  );

  // 已提交 child 不等于首条消息已接纳。原 child 可以查看，但只有同号输入才能结算正文。
  const finishSidePrompt = useCallback(
    (child: { sessionId: string; inputAccepted: boolean }) => {
      if (sessionId && canOpenSideChat()) {
        onOpenSelectionSideChat?.({
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          ...(remoteSessionId ? { remoteSessionId } : {}),
          parentSessionId: sessionId,
          childSessionId: child.sessionId,
        });
        if (!child.inputAccepted) toast(intl.formatMessage({ id: "chat.slash.app.side.inputUnconfirmed" }));
      }
      return child.inputAccepted ? "sent" as const : "blocked" as const;
    },
    [canOpenSideChat, intl, onOpenSelectionSideChat, remoteSessionId, sessionId, workspaceIdentity, workspacePath],
  );

  useEffect(() => {
    if (
      !selectionSideChatKey ||
      !sessionId ||
      readOnly ||
      selectionSideChat ||
      isMobileTextInputViewport ||
      !onOpenSelectionSideChat
    ) {
      return;
    }

    // Side Pane 固定入口没有会话 Provider；这里只注册主 pane 已有的命令编排能力。
    // 父会话即使处于 Permission/AskUser 等阻塞态也保持注册，直接入口仍可创建/激活副屏。
    return registerSelectionSideChatOpener(
      selectionSideChatKey,
      // 合并时曾丢弃 reference，导致 Markdown 入口只建空白副屏；复用现有引用路由。
      (reference) => handleOpenSelectionSideConversation(reference, !reference),
      focused,
      Boolean(blockingInteractionId) || selectionSideActionBlocked,
    );
  }, [
    blockingInteractionId,
    selectionSideActionBlocked,
    focused,
    handleOpenSelectionSideConversation,
    isMobileTextInputViewport,
    onOpenSelectionSideChat,
    readOnly,
    selectionSideChat,
    selectionSideChatKey,
    sessionId,
  ]);

  const cliSlashCommandNames = useMemo(
    () =>
      new Set(
        (slashCommands ?? []).map((command) =>
          normalizeSlashCommandValue(command.name).toLowerCase(),
        ),
      ),
    [slashCommands],
  );
  const availableSelectionSideSlashCommandNames = useMemo(
    () => ["side", "btw"].filter((name) => !cliSlashCommandNames.has(name)),
    [cliSlashCommandNames],
  );

  // Plan 选中即开启标准 Composer 开关，不能等发送时解析文本；与 /side 共用本地操作入口。
  const appSlashCommands = useMemo<AppSlashCommand[] | undefined>(() => {
    if (readOnly) return undefined;
    const reloadActions: AppSlashCommand[] = sessionId
      ? [
          {
            value: "reload",
            recovery: true,
            description: intl.formatMessage({ id: "chat.slash.app.reload.description" }),
            keywords: ["reload", "restart", "重启"],
            run: () => canWriteSession() ? taskRestart.restart() : Promise.resolve(false),
          },
        ]
      : [];
    const planAction: AppSlashCommand = {
      value: "plan",
      label: intl.formatMessage({ id: "chat.slash.app.plan.label" }),
      description: intl.formatMessage({ id: "chat.slash.app.plan.description" }),
      keywords: ["plan", "计划", "计划模式"],
      run: () => {
        if (canWriteSession()) handleDraftSwitchMode("plan");
      },
    };
    if (
      !sessionId ||
      !onOpenSelectionSideChat ||
      !shouldOfferSideSlashCommand({
        isDraft: sessionId === null,
        selectionSideChat,
        readOnly,
        isMobileViewport: isMobileTextInputViewport,
      })
    ) {
      return [...reloadActions, planAction];
    }
    const openNewSelectionSideChat = () => {
      if (canWriteSession()) void handleOpenSelectionSideConversation(undefined, true);
    };
    // 关键词固定同时包含中英文别名，任一 locale 下输入 side / btw / 辅助 都能搜到。
    // `/btw` 是 `/side` 的等价别名，适配不同用户输入习惯，面板中各自独立展示。
    const sharedKeywords = ["side", "btw", "side chat", "auxiliary", "辅助对话", "辅助", "侧边"];
    const description = intl.formatMessage({ id: "chat.slash.app.side.description" });
    return [
      ...reloadActions,
      planAction,
      ...[
        { value: "side", description, keywords: sharedKeywords, run: openNewSelectionSideChat },
        { value: "btw", description, keywords: sharedKeywords, run: openNewSelectionSideChat },
      ].filter((command) => !cliSlashCommandNames.has(command.value)),
    ];
  }, [
    taskRestart.restart,
    canWriteSession,
    cliSlashCommandNames,
    handleDraftSwitchMode,
    handleOpenSelectionSideConversation,
    intl,
    isMobileTextInputViewport,
    onOpenSelectionSideChat,
    readOnly,
    selectionSideChat,
    sessionId,
  ]);

  const chatLoadingBlockedByInteraction = hasChatLoadingBlockingInteraction(
    snapshot?.pendingInteractions ?? [],
  );
  const chatLoadingBlockedByActiveWork = hasChatLoadingBlockingActiveWork(
    snapshot?.control.activeWorks ?? [],
  );
  // 子智能体详情的会话内容仍只读；文件撤销恢复的是 workspace，必须作为独立能力判断。
  // session 锁（running、compact、pending interaction）只在 availability.rewindFiles，行上的
  // canRewindFiles 只表达该轮能否撤销（02-projection「会话锁与行级资格」）。旧 CLI 不下发该键、
  // 锁仍写在行上，所以缺失按允许处理。
  const fileRewindLocked = snapshot?.availability.rewindFiles?.allowed === false;
  // 子会话的文件回退例外不能越过 Host 的只读租约。
  const fileRewindAllowedByPane = !readOnly || (allowWorkspaceFileRewind && worktreeAvailable && !accessNotice);
  const workspaceFileRewindEnabled = fileRewindAllowedByPane && !fileRewindLocked;
  // 锁定提示只给“锁一解除就能撤销”的场景；只读 pane、运行时未就绪时不提示
  // （docs/ui/task-file-change-summary.md）。
  const fileRewindLockedHint = runtimeReady && fileRewindAllowedByPane && fileRewindLocked;
  // cancelBackgroundWork：启动卡 / 后台任务卡的「取消」入口。定义在 rowContext memo 之前，
  // 供其绑定（onOpenWorkflowRun 同样在 memo 前定义）；只读模式下不下发（与 4213 处一致）。
  const handleCancelBackgroundWork = useCallback(
    (workId: string) => {
      if (!sessionId) return;
      void dispatchCommand("cancelBackgroundWork", { workId }, sessionId).then((ack) => {
        if (ack.status !== "accepted" && ack.status !== "noop") {
          logger.warn(
            `[v4-pane] cancelBackgroundWork 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`,
          );
        }
      });
    },
    [dispatchCommand, sessionId],
  );

  const pendingSubagentStopsRef = useRef(
    new Map<
      string,
      { sessionId: string; childSessionId: string; executionId: string; revision: number }
    >(),
  );
  const [pendingSubagentStops, setPendingSubagentStops] = useState<
    ReadonlyMap<
      string,
      { sessionId: string; childSessionId: string; executionId: string; revision: number }
    >
  >(pendingSubagentStopsRef.current);
  const handleStopSubagent = useCallback(
    (control: { taskId: string; executionId: string }) => {
      const current = lease?.store.getState().snapshot;
      const row = current?.subagents?.running.find(
        (candidate) =>
          candidate.stopControl?.taskId === control.taskId &&
          candidate.stopControl.executionId === control.executionId,
      );
      if (!sessionId || !canWriteSession() || current?.sessionId !== sessionId || !row) return;
      const key = JSON.stringify([
        sessionId,
        row.childSessionId,
        control.taskId,
        control.executionId,
      ]);
      if (pendingSubagentStopsRef.current.has(key)) return;
      // ACK 接纳不等于执行已结束；直到权威投影移除该执行才解锁，防止连点重复停止。
      const next = new Map(pendingSubagentStopsRef.current);
      const pending = {
        sessionId,
        childSessionId: row.childSessionId,
        executionId: control.executionId,
        revision: current.subagents?.revision ?? 0,
      };
      next.set(key, pending);
      pendingSubagentStopsRef.current = next;
      setPendingSubagentStops(next);
      const reportFailure = (reason: unknown) => {
        // 同成员恢复后可能再次停止，上一轮的迟到失败不能解锁新请求。
        if (pendingSubagentStopsRef.current.get(key) !== pending) return;
        const remaining = new Map(pendingSubagentStopsRef.current);
        remaining.delete(key);
        pendingSubagentStopsRef.current = remaining;
        setPendingSubagentStops(remaining);
        logger.warn("[v4-pane] stopSubagent 失败", { ...control, sessionId, reason });
        if (canWriteSession()) {
          toast(intl.formatMessage({ id: "chat.summaryPanel.stopSubagentFailed" }));
        }
      };
      void dispatchCommand("stopSubagent", control, sessionId)
        .then((ack) => {
          if (ack.status !== "accepted") {
            reportFailure(`${ack.status} ${ack.reasonCode ?? ""}`);
          }
        })
        .catch(reportFailure);
    },
    [canWriteSession, dispatchCommand, intl, lease, sessionId],
  );

  // 动态工作流灰度快照：只读 store，
  // 取数在 Root 里做一次。未就绪时 enabled 为 false，按未命中处理。
  const { enabled: dynamicWorkflowEnabled } = useDynamicWorkflowAvailability();

  // resumeWorkflowRun：工具卡页脚的 Resume。与详情页
  // 同一条 v4 命令，不携 baseRevision；`name` 喂恢复后完成通知的主题。
  const handleResumeWorkflowRun = useCallback(
    (workId: string, name?: string) => {
      if (!sessionId) return;
      void dispatchCommand(
        "resumeWorkflowRun",
        { workId, ...(name ? { name } : {}) },
        sessionId,
      ).then((ack) => {
        if (ack.status !== "accepted" && ack.status !== "noop") {
          logger.warn(`[v4-pane] resumeWorkflowRun 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
        }
      });
    },
    [dispatchCommand, sessionId],
  );

  // amendWorkflowRunSettings：run 卡的「配置」。回 ACK 给弹层——拒绝理由画在弹层里，不是控制台的一行 warn。门与 Resume 相同。
  const handleAmendWorkflowRunSettings = useCallback(
    (workId: string, change: WorkflowRunSettingsChange): Promise<CommandAck> =>
      dispatchCommand("amendWorkflowRunSettings", { workId, ...change }, sessionId),
    [dispatchCommand, sessionId],
  );
  const workflowSessionModel = useMemo(
    () => workflowSessionModelOf(snapshot?.sessionId === sessionId ? snapshot?.config : undefined),
    [sessionId, snapshot?.config, snapshot?.sessionId],
  );

  /**
   * 「让 ZCode 帮我提炼保存」那条用户消息的发送口（docs/dynamic-workflow/transcript-and-notifications.md
   * 「The message the lead sends」）：与中枢的「提升为全局」同一条先例——GUI 写、自动发、用户不再确认。
   *
   * 经 ref 转一手而不是直接引 `handleSendText`：后者定义在本文件更下面，而 rowContext 的 memo
   * 工厂在**同一次渲染里**就会跑到，直接引会落进 TDZ。旧弹层必须先核对原订阅，不能借新会话的 ref 发送。
   */
  const sendTextRef = useRef<typeof handleSendText | null>(null);
  const handleSendWorkflowSaveRequest = useCallback(async (text: string) => {
    if (!canWriteSession()) throw new Error("session.access.unavailable");
    const send = sendTextRef.current;
    if (send === null) throw new Error("send path not mounted");
    const result = await send(text);
    // 被挡下（会话忙着确认别的、队列暂停待确认）就不是「已交给 ZCode」：抛回弹层，让它留在原处。
    if (result !== "sent") throw new Error(`workflow save request not sent: ${result}`);
  }, [canWriteSession]);

  const rowContext = useMemo<ConversationRowRenderContext>(
    () => ({
      workspacePath,
      workspaceHomePath,
      workspaceIdentity,
      workspaceRemoteSessionId: remoteSessionId ?? undefined,
      modelSelectionView: modelSelectionDisplayView,
      logEpoch: snapshot?.logEpoch,
      theme,
      codePreviewSettings,
      sessionId,
      rootSessionId: rootSessionId ?? sessionId,
      compactForRemoteControl,
      chatLoadingBlockedByActiveWork,
      chatLoadingBlockedByInteraction,
      messageStreamShowReasoning,
      messageStreamShowTodos,
      onNavigateToRow: handleNavigateToRow,
      onOpenBrowserUrl,
      onOpenAutomationsMain,
      onOpenCodeViewer,
      onAutoOpenAssistantPptx: runtimeReady ? handleAutoOpenAssistantPptx : undefined,
      assistantPreviewPptxAutoOpenTarget,
      onOpenFileLink,
      onOpenSubagentSession:
        runtimeReady && onOpenSubagentSession ? handleOpenSubagentSession : undefined,
      onOpenPlanDetail: runtimeReady && onOpenPlanDetail ? handleOpenPlanDetail : undefined,
      onOpenWorkflowRun: runtimeReady && onOpenWorkflowRun ? handleOpenWorkflowRun : undefined,
      onOpenWorkflowActor:
        runtimeReady && onOpenWorkflowActorSession ? handleOpenWorkflowActorSession : undefined,
      onOpenWorkflowWorkspace:
        runtimeReady && onOpenWorkflowWorkspace ? handleOpenWorkflowWorkspace : undefined,
      onOpenWorkflowArtifact:
        runtimeReady && onOpenWorkflowArtifact ? handleOpenWorkflowArtifact : undefined,
      onOpenAttachmentPreview:
        runtimeReady && onOpenAttachmentPreview ? handleOpenAttachmentPreview : undefined,
      onCancelBackgroundWork: readOnly || !runtimeReady ? undefined : handleCancelBackgroundWork,
      // Resume 进入会话上下文的唯一供给点；灰度与只读两道门都在 resolveWorkflowResumeHandler 里，
      // 断在这里等于工具卡页脚与摘要卡的按钮一起消失。
      onResumeWorkflowRun: resolveWorkflowResumeHandler({
        readOnly: readOnly || !runtimeReady,
        dynamicWorkflowEnabled,
        handler: handleResumeWorkflowRun,
      }),
      onAmendWorkflowRunSettings:
        runtimeReady && sessionId
          ? resolveWorkflowResumeHandler({
              readOnly,
              dynamicWorkflowEnabled,
              handler: handleAmendWorkflowRunSettings,
            })
          : undefined,
      // 保存与 Resume 同一道门、同一个供给点：写文件与起引擎都属于「Resume 被收走的地方一并收走」
      // （docs/dynamic-workflow/launch.md「Gray release」）。芯片不经这道门，它只是一条事实。
      onSendWorkflowSaveRequest:
        runtimeReady && sessionId
          ? resolveWorkflowResumeHandler({
              readOnly,
              dynamicWorkflowEnabled,
              handler: handleSendWorkflowSaveRequest,
            })
          : undefined,
      workflowSaveCandidatesByRunId,
      ...(workflowSessionModel === undefined ? {} : { workflowSessionModel }),
      workflowRunByToolCallId,
      workflowRunByRunId,
      workflowRunPendingQuestionsByRunId,
      workflowGraphByToolCallId,
      workflowFillGraphByRunId,
      workflowDraftByToolCallId,
      fetchFileChanges: runtimeReady ? handleFetchFileChanges : undefined,
      previewFileRewind:
        runtimeReady && workspaceFileRewindEnabled ? handlePreviewFileRewind : undefined,
      applyFileRewind:
        runtimeReady && workspaceFileRewindEnabled ? handleApplyFileRewind : undefined,
      fileRewindLocked: fileRewindLockedHint,
      readAttachment: runtimeReady ? attachmentRead : undefined,
      readAttachmentRange: runtimeReady ? attachmentReadRange : undefined,
    }),
    [
      workspacePath,
      workspaceHomePath,
      workspaceIdentity,
      remoteSessionId,
      modelSelectionDisplayView,
      snapshot?.logEpoch,
      theme,
      codePreviewSettings,
      sessionId,
      rootSessionId,
      compactForRemoteControl,
      chatLoadingBlockedByActiveWork,
      chatLoadingBlockedByInteraction,
      messageStreamShowReasoning,
      messageStreamShowTodos,
      handleNavigateToRow,
      onOpenBrowserUrl,
      onOpenAutomationsMain,
      onOpenCodeViewer,
      handleAutoOpenAssistantPptx,
      assistantPreviewPptxAutoOpenTarget,
      onOpenFileLink,
      onOpenSubagentSession,
      handleOpenSubagentSession,
      onOpenPlanDetail,
      handleOpenPlanDetail,
      onOpenWorkflowRun,
      handleOpenWorkflowRun,
      onOpenWorkflowActorSession,
      handleOpenWorkflowActorSession,
      onOpenWorkflowWorkspace,
      handleOpenWorkflowWorkspace,
      onOpenWorkflowArtifact,
      handleOpenWorkflowArtifact,
      onOpenAttachmentPreview,
      handleOpenAttachmentPreview,
      readOnly,
      runtimeReady,
      handleCancelBackgroundWork,
      dynamicWorkflowEnabled,
      handleResumeWorkflowRun,
      handleAmendWorkflowRunSettings,
      handleSendWorkflowSaveRequest,
      workflowSaveCandidatesByRunId,
      workflowSessionModel,
      workflowRunByToolCallId,
      workflowRunByRunId,
      workflowRunPendingQuestionsByRunId,
      workflowGraphByToolCallId,
      workflowFillGraphByRunId,
      workflowDraftByToolCallId,
      workspaceFileRewindEnabled,
      fileRewindLockedHint,
      handleFetchFileChanges,
      handlePreviewFileRewind,
      handleApplyFileRewind,
      attachmentRead,
      attachmentReadRange,
    ],
  );

  // ── 草稿态 v4 draft session 预热（m5）──
  // pane 未绑定会话时后台建 phase=draft 会话作预热载体：配置写 CAS 直达、首发复用。
  // 对外绑定语义不变（shell activeTaskId 仍 null），预热会话只是 pane 内部 effective 订阅目标。
  const { binding: prewarmBinding, waitForSession: waitForDraftSession } = useDraftSessionPrewarm({
    // worktree 草稿不预热：会话要等 worktree 建好后由 Host 创建，cwd 一次确定（§3.2）。
    enabled:
      sessionId === null && !readOnly && draftAgentStartupAllowed && !recoveringDraft && !draftWorktreeEnabled,
    workspaceKey,
    paneId,
    invalidationVersion: draftRuntimeInvalidationVersion,
    // SessionDataLayer 来自 workspace connection registry：同 transport generation 的 pane/remount
    // 共享 identity；provider wrapper 重建产生的新 sendCommand 函数不能误判为 transport 换代。
    transportIdentity: layer,
    dispatchCommand,
    // 预热会话只消费当前 Root Composer Draft 的一次性初始化结果。
    resolveInitialConfig: resolveInitialDraftConfig,
  });
  const prewarmBindingRef = useRef(prewarmBinding);
  prewarmBindingRef.current = prewarmBinding;
  const prewarmSessionId = prewarmBinding?.sessionId ?? null;
  // runtime 换代（CUA Helper 就绪、liveness 恢复等触发 workspace-dispose）会冲掉草稿态尚未
  // 持久化的预热会话。重建期间禁止发送，否则附件会挂在已消失的会话上（sessionNotFound）。
  const { rebuilding: draftRuntimeRebuilding } = useDraftRuntimeRebuildGate({
    enabled: sessionId === null,
    onRuntimeRestart,
    onRuntimeLifecycle,
    prewarmSessionId,
    workspaceIdentity,
    workspacePath,
  });
  const ensureDraftPrewarmConfigBeforeSendRef = useRef<(targetSessionId: string) => Promise<void>>(
    async () => undefined,
  );
  const effectiveSessionId = sessionId ?? recoveringDraft?.sessionId ?? prewarmSessionId;
  const currentProjection = projectionReady && lease?.sessionId === effectiveSessionId;
  const pluginUiRuntimeReady = Boolean(
    currentProjection &&
    effectiveSessionId &&
    snapshot?.sessionId === effectiveSessionId &&
    (!snapshot.runtimeInitialization || snapshot.runtimeInitialization.status === "ready"),
  );
  useEffect(() => {
    if (sessionId === null && effectiveSessionId && pluginUiRuntimeReady && snapshot) {
      observeDraftPermissionGrant(effectiveSessionId, snapshot.config);
    }
  }, [
    sessionId,
    effectiveSessionId,
    pluginUiRuntimeReady,
    snapshot?.config,
    observeDraftPermissionGrant,
  ]);
  useLayoutEffect(() => {
    if (!effectiveSessionId || !pluginUiRuntimeReady || readOnly) return;
    return registerPluginUiPaneSession(
      paneId,
      sessionId,
      {
        workspacePath,
        workspaceIdentity,
        remoteSessionId: remoteSessionId ?? undefined,
        sessionId: effectiveSessionId,
      },
      sessionId === null ? prewarmBinding?.retain : undefined,
    );
  }, [
    paneId,
    sessionId,
    effectiveSessionId,
    pluginUiRuntimeReady,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    readOnly,
    prewarmBinding,
  ]);
  // 扩展的屏幕会话报告（docs/plugins/extension-host.md §3.4、§9）：只报本机工作区的主对话窗格，
  // 观察视图与辅助对话不报。草稿多带所选模型：它只在 Renderer，Window Host 用它做 context 预演。
  useExtensionWorkbenchPane(
    effectiveSessionId &&
      !readOnly &&
      !selectionSideChat &&
      !rootSessionId &&
      !remoteSessionId &&
      !(workspaceIdentity && isRemoteWorkspaceIdentity(workspaceIdentity))
      ? {
          paneId,
          sessionId: effectiveSessionId,
          workspacePath,
          ...(workspaceIdentity ? { workspaceIdentity } : {}),
          isDraft: sessionId === null,
          focused,
          ...(sessionId === null && draftConfig.modelSelection
            ? { draftModel: draftConfig.modelSelection }
            : {}),
        }
      : null,
  );
  const openPluginUi = useOpenPluginUi();
  const pluginUiOpenRequest = useZCodeSessionStore(
    (store) => store.getWorkspaceState(workspacePath, workspaceIdentity).pluginUiOpenRequest,
  );
  useEffect(() => {
    if (
      !pluginUiOpenRequest ||
      paneId !== V4_PRIMARY_PANE_ID ||
      !focused ||
      sessionId !== null ||
      readOnly
    )
      return;
    const store = useZCodeSessionStore.getState();
    // 请求归属原草稿代际；StrictMode 重放与配置变化不能让旧请求打开新会话。
    if (
      store.getWorkspaceState(workspacePath, workspaceIdentity).pluginUiOpenRequest !==
      pluginUiOpenRequest
    )
      return;
    if (pluginUiOpenRequest.invalidationVersion !== draftRuntimeInvalidationVersion) {
      store.clearPluginUiOpenRequest(
        workspacePath,
        pluginUiOpenRequest.requestId,
        workspaceIdentity,
      );
      return;
    }
    if (!pluginUiRuntimeReady || !effectiveSessionId || !openPluginUi) return;
    store.clearPluginUiOpenRequest(workspacePath, pluginUiOpenRequest.requestId, workspaceIdentity);
    const {
      requestId: _requestId,
      invalidationVersion: _version,
      ...request
    } = pluginUiOpenRequest;
    openPluginUi({ ...request, parentSessionId: effectiveSessionId });
  }, [
    pluginUiOpenRequest,
    paneId,
    focused,
    sessionId,
    readOnly,
    workspacePath,
    workspaceIdentity,
    draftRuntimeInvalidationVersion,
    pluginUiRuntimeReady,
    effectiveSessionId,
    openPluginUi,
  ]);

  useEffect(() => {
    if (!recoveringDraft?.commandId || !isCurrentPane()) return;
    const controller = new AbortController();
    const commandId = recoveringDraft.commandId;
    const off = pendingCommandRegistry.subscribeResolution(commandId, (resolution) => {
      if (controller.signal.aborted || !isCurrentPane()) return;
      if (
        resolution === "accepted" ||
        resolution === "duplicate" ||
        resolution === "authoritative"
      ) {
        const entry = pendingCommandRegistry.findCommand(commandId);
        const recoveredSessionId = entry?.sessionId ?? recoveringDraft.sessionId;
        if (recoveredSessionId)
          void handleDraftSessionCreated(
            recoveredSessionId,
            commandId,
            entry?.clientContext?.taskGroupId,
          );
      } else if (
        resolution === "failed" || resolution === "discarded" || resolution === "outcomeUnknown"
      ) {
        // 未知结果结束等待但不做草稿晋升，用户通过账本提示确认是否已执行。
        setResolvedDraftCommand(commandId);
      }
    });
    void pendingCommandRegistry
      .reconcileSession(
        pendingCommandRegistry.findCommand(commandId)?.sessionId ??
          recoveringDraft.sessionId ??
          null,
        (params) => layer.queryCommands(params),
        workspaceKey,
        {
          owner: layer,
          signal: controller.signal,
          sourceSessionId: recoveringDraft.sessionId ?? undefined,
          draftCommandId: commandId,
          isCurrent: isCurrentPane,
        },
      )
      .catch((error) => {
        if (!controller.signal.aborted && isCurrentPane()) {
          logger.warn("[v4-composer] 首发结果恢复查询失败，保留草稿身份", error);
        }
      });
    return () => {
      controller.abort();
      off();
    };
  }, [handleDraftSessionCreated, isCurrentPane, layer, recoveringDraft, workspaceKey]);
  const showModelChangeNotice = useCallback(
    (sourceModel: ModelSelectionSource | null, targetModel: ModelSelectionSource) => {
      // Bug 原因：草稿尚未形成实际会话，模型选择本身已经在 composer 中可见；
      // 若此时重复弹出切换结果，会把初始化或 prewarm fallback 误报成一次会话内切换。
      if (sessionId === null) {
        return;
      }

      const fromProviderId = sourceModel?.provider ?? "";
      const fromModelId = sourceModel?.model ?? "";
      const providerChanged = Boolean(
        fromProviderId && targetModel.provider && fromProviderId !== targetModel.provider,
      );
      if (
        !fromModelId ||
        !targetModel.model ||
        (fromModelId === targetModel.model && !providerChanged)
      ) {
        return;
      }

      const fromProvider = resolveProviderLabel(fromProviderId, modelSelectionView);
      const toProvider = resolveProviderLabel(targetModel.provider, modelSelectionView);
      const fromModel = formatModelChangeLabel(fromProviderId, fromProvider, fromModelId, intl);
      const toModel = formatModelChangeLabel(
        targetModel.provider,
        toProvider,
        targetModel.model,
        intl,
      );
      toast(intl.formatMessage({ id: "chat.modelChangeNotice.changed" }, { fromModel, toModel }));
    },
    [intl, modelSelectionView, sessionId],
  );

  const handleOnlineModelTransition = useCallback(
    (
      subscribedSessionId: string,
      _store: SessionLease["store"],
      transition: SessionModelTransition,
    ) => {
      if (!focused || subscribedSessionId !== effectiveSessionId) return;
      // Bug 原因：自动 fallback 的提示与偏好晋升过去分别由 online 事件和任意
      // snapshot 差异驱动，recovery/历史投影可能静默改写下一草稿。现在两者都只
      // 消费 store 已按 deliveryKind 去重后的同一 realtime online 事件。
      showModelChangeNotice(transition.from, transition.to);
    },
    [
      effectiveSessionId,
      focused,
      provider,
      sessionId,
      showModelChangeNotice,
      workspaceIdentity,
      workspaceKey,
      workspacePath,
    ],
  );
  const onlineModelTransitionHandlerRef = useRef(handleOnlineModelTransition);
  useLayoutEffect(() => {
    onlineModelTransitionHandlerRef.current = handleOnlineModelTransition;
  }, [handleOnlineModelTransition]);

  const recoverableCommands = usePendingCommandRecovery({
    layer,
    sessionId: effectiveSessionId,
    snapshot: currentProjection ? snapshot : null,
    status: state.status,
    subscriptionId: currentProjection ? state.subscriptionId : null,
    workspacePath,
    workspaceIdentity,
  });

  useEffect(() => {
    if (!effectiveSessionId) {
      setLease({ sessionId, layer, lease: null });
      return;
    }
    const nextLease = layer.acquire(effectiveSessionId);
    // Bug 原因：acquire 会立即启动 connect，activation 可能在下一轮 effect 前释放
    // 一次性 online 帧；必须在 acquire 返回后同步监听，不能靠 snapshot 重放补偿。
    const offOnlineModelTransition = nextLease.store.onOnlineModelTransition((transition) => {
      onlineModelTransitionHandlerRef.current(effectiveSessionId, nextLease.store, transition);
    });
    setLease({ sessionId, layer, lease: nextLease });
    return () => {
      offOnlineModelTransition();
      nextLease.release();
    };
  }, [layer, effectiveSessionId]);

  useEffect(() => {
    if (!sessionId || !lease || snapshot?.sessionId !== sessionId) return;
    void lease.store.refreshPlans();
  }, [lease, sessionId, snapshot?.sessionId, state.planDirectoryRevision]);

  // 预热会话订阅失败（CLI 重启内存会话消失等）→ 丢弃旧 binding，下一次发送由 owner 重试。
  useEffect(() => {
    if (sessionId === null && prewarmBinding && state.status === "error") {
      logger.warn("[v4-draft-prewarm] 预热会话订阅失败，丢弃旧 binding", {
        prewarmSessionId: prewarmBinding.sessionId,
        lastError: state.lastError ?? null,
      });
      prewarmBinding.discard();
    }
  }, [prewarmBinding, sessionId, state.lastError, state.status]);

  useEffect(() => {
    if (
      !selectionSideChat ||
      state.status !== "error" ||
      !state.lastError?.includes("sessionNotFound")
    ) {
      return;
    }
    // 副屏是临时 UI 绑定；持久 child 丢失后清 tab，下一次框选按父会话重建。
    onSelectionSideChatUnavailable?.();
  }, [onSelectionSideChatUnavailable, selectionSideChat, state.lastError, state.status]);

  const settleCurrentQueueInputs = useCallback((targetSessionId: string) => {
    const current = snapshotRef.current;
    if (!current || current.sessionId !== targetSessionId) return;
    for (const item of current.queue.items) {
      pendingCommandRegistry.settle(targetSessionId, item.sourceCommandId);
    }
  }, []);

  const dispatchSlashCommand = useCallback(
    async (
      command: V4VisibleSlashCommand,
      targetSessionId: string,
      baseRevision: number | undefined,
      heldQueueDisposition: "clearQueueAndSend" | "keepQueueAndSend" | undefined,
      expectedHeldQueueItemIds?: readonly string[],
      submission?: ComposerSubmissionConfig,
    ): Promise<boolean | "confirmationRequired" | "blocked"> => {
      let type: CommandType | null = null;
      let payload: Record<string, unknown> = {};
      // compact 是可排队 input command，不走 CAS；resumeGoal 仍是 CAS。
      let withBaseRevision = false;
      const currentRoutingMode = snapshotRef.current?.inputRouting.mode;
      const compactExpectedToQueue =
        command.kind === "compact" &&
        currentRoutingMode !== undefined &&
        currentRoutingMode !== "startNow";
      switch (command.kind) {
        case "compact":
          type = "compact";
          // 旧命令丢掉 Composer 选择，摘要因此沿用旧会话模型；固定本次提交，后续改选不回写。
          if (!submission) return false;
          payload = { modelSelection: submission.modelSelection };
          break;
        case "sendGoalCommand":
          type = "sendGoalCommand";
          // 人工合并曾让 /goal 在准备完成后重新读取 Composer，覆盖点击时已冻结的档位。
          // 与 sendText 一样沿用本次 Submission；后续菜单修改只影响下一次发送。
          if (!submission) return false;
          payload = {
            text: command.objective,
            displayText: command.displayText,
            ...submission,
            ...(heldQueueDisposition ? { heldQueueDisposition } : {}),
            ...(expectedHeldQueueItemIds ? { expectedHeldQueueItemIds } : {}),
          };
          break;
        case "resumeGoal":
          type = "resumeGoal";
          withBaseRevision = true;
          break;
        case "emptyGoal":
          logger.warn("[v4-pane] /goal 需要目标文本");
          return true;
        case "unsupportedGoal":
          logger.warn(`[v4-pane] 暂不支持 /goal ${command.action}`);
          return true;
        default:
          return false;
      }
      if (withBaseRevision && baseRevision === undefined) {
        logger.warn(`[v4-pane] slash ${command.kind} 缺少 baseRevision`);
        return true;
      }
      const ack = await dispatchCommand(
        type,
        payload,
        targetSessionId,
        withBaseRevision ? baseRevision : undefined,
      );
      // 结果未知由恢复账本提示，不得把命令当作已执行，也不能按可重试失败清稿。
      if (ack.reasonCode === PENDING_COMMAND_OUTCOME_UNKNOWN_REASON) return "blocked" as const;
      if (ack.reasonCode === "guard.heldQueueConfirmationStale") {
        return "confirmationRequired";
      }
      // 拒绝不是消费成功：尤其草稿 /goal 不能据此晋升预热会话、清空尚未接纳的正文。
      if (ack.status !== "accepted" && ack.status !== "duplicate" && ack.status !== "noop") {
        logger.warn(
          `[v4-pane] slash ${command.kind} 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`,
        );
        if (!isCurrentPane()) return "blocked";
        if (command.kind === "compact" && ack.reasonCode === "compactOperationLock") {
          toast(intl.formatMessage({ id: "chat.compact.duplicateBlocked" }));
        } else if (command.kind === "compact" && ack.reasonCode === "activeTurn") {
          toast(intl.formatMessage({ id: "chat.compact.runningBlocked" }));
        } else {
          toast(intl.formatMessage({ id: "chat.error.sendFailed" }));
        }
        return "blocked";
      }
      if (!isCurrentPane()) return true;
      if (command.kind === "compact" && compactExpectedToQueue) {
        toast(intl.formatMessage({ id: "chat.compact.queued" }));
      } else if (heldQueueDisposition === "clearQueueAndSend") {
        settleCurrentQueueInputs(targetSessionId);
      }
      return true;
    },
    [dispatchCommand, intl, isCurrentPane, settleCurrentQueueInputs],
  );

  const dispatchSendTextAfterConfig = useCallback(
    async (
      text: string,
      options: ConversationComposerSendOptions | undefined,
      taskGroupIdAtSend?: string | null,
    ) => {
      const dispatchSubmissionCommand = async (...args: Parameters<typeof dispatchCommand>) => {
        args[8] = taskGroupIdAtSend;
        args[9] = options?.submittedDraftText ?? text;
        if (args[0] === "sendText") args[1] = { ...args[1], genUiContext: [] };
        if (
          args[0] === "sendText" &&
          args[2] &&
          baseWorkspaceServices.genUiService &&
          typeof args[1]?.text === "string"
        ) {
          try {
            const context = selectGenUiModelContext(
              await baseWorkspaceServices.genUiService.listState({
                workspacePath,
                workspaceIdentity,
                sessionId: args[2],
              }),
            );
            // 页面状态曾混入 text，队列等出口因此泄漏尾块；正文与快照随同一命令分开传递。
            args[1] = { ...args[1], genUiContext: context };
          } catch {
            // 状态是辅助上下文；读取失败不能阻断既有 CommandInbox 输入路径。
            logger.warn("[gen-ui] Widget context unavailable");
          }
        }
        return dispatchCommand(...args);
      };
      // 进入 barrier 前已经冻结；等待配置/附件期间不再回读 Composer 或 Session。
      const submission = options?.submission ?? null;
      const heldQueueDisposition = options?.heldQueueDisposition;
      const expectedHeldQueueItemIds = options?.expectedHeldQueueItemIds;
      const readyAttachments = options?.attachments ?? [];
      const contextAttachmentCount = options?.contextAttachmentCount ?? 0;
      const inputIntent = resolveConversationSubmission(text, readyAttachments, {
        contextAttachmentCount,
        enabledCommandNames:
          sessionId &&
          appSlashCommands?.some((command) => command.value === "side" || command.value === "btw")
            ? availableSelectionSideSlashCommandNames
            : [],
      });
      if (inputIntent.kind === "emptyGoal" || inputIntent.kind === "unsupportedGoal") {
        toast(
          intl.formatMessage({
            id:
              inputIntent.kind === "emptyGoal"
                ? "chat.goal.emptyObjective"
                : "chat.goal.unsupportedCommand",
          }),
        );
        return "blocked" as const;
      }
      const slashCommand =
        inputIntent.kind === "sendText" || inputIntent.kind === "createSelectionSideSession"
          ? null
          : inputIntent;

      if (!draftProjectReady || !canWriteSession()) return "blocked" as const;
      if (!(await ensureDraftModelReadyForSend()) || !canWriteSession()) return "blocked" as const;

      if (sessionId && inputIntent.kind === "createSelectionSideSession") {
        if (!canOpenSideChat() || !onOpenSelectionSideChat) return "blocked" as const;
        try {
          return finishSidePrompt(await createSideChat(inputIntent.text));
        } catch (error) {
          if (canOpenSideChat()) {
            logger.warn("[v4-pane] 无法确认辅助对话创建结果", error);
            toast(intl.formatMessage({ id: "chat.slash.app.side.creationUnconfirmed" }));
          }
          return "blocked" as const;
        }
      }
      if (
        submission?.planEnabled &&
        slashCommand !== null &&
        (slashCommand.kind === "sendGoalCommand" || slashCommand.kind === "resumeGoal")
      ) {
        // Plan 模式不能创建、更新或恢复 goal。必须在 draft promotion / command dispatch
        // 之前拒绝，否则即使 CLI 后续拒绝，composer 也会误以为发送成功并清空用户输入。
        toast(intl.formatMessage({ id: "chat.goal.planModeBlocked" }));
        return "blocked" as const;
      }
      if (!submission) {
        logger.warn("[v4-pane] Submission 缺少完整模型或模式配置");
        return "blocked" as const;
      }
      const currentRoutingMode = snapshotRef.current?.inputRouting.mode;
      if (
        currentRoutingMode === "choice" &&
        !heldQueueDisposition &&
        (slashCommand === null || slashCommand.kind === "sendGoalCommand")
      ) {
        // UI choice 只对普通输入和 /goal <新目标> 生效；/compact 直接追加暂停队列，
        // resumeGoal 等控制命令也不应被发送消息确认框截获。
        return "confirmationRequired" as const;
      }
      // worktree 草稿的首发由 Host 编排：先建 worktree，再在项目 workspace 下创建会话并发送首条消息
      // （docs/git/worktree.md §8.1）。这里只交出命令，进度与结果都来自 Host 的创建记录。
      const draftWorktree =
        sessionId === null
          ? useZCodeSessionStore.getState().getWorkspaceState(workspacePath, workspaceIdentity)
              .draftWorktree
          : null;
      if (draftWorktree) {
        const service = baseWorkspaceServices.managedWorktreeService;
        const projectId = useZCodeSessionStore
          .getState()
          .getWorkspaceState(workspacePath, workspaceIdentity).draftProjectId;
        if (!service || !projectId) return "blocked" as const;
        if (slashCommand !== null) {
          toast(intl.formatMessage({ id: "git.managedWorktree.error.slash-unsupported" }));
          return "blocked" as const;
        }
        const envelope = createCommandEnvelope({
          type: "createSession",
          sessionId: null,
          payload: {
            workspaceId: workspaceKey,
            firstInput: {
              text,
              ...(readyAttachments.length > 0 ? { attachments: readyAttachments } : {}),
              modelSelection: submission.modelSelection,
              mode: submission.mode,
              planEnabled: submission.planEnabled,
            },
          } as never,
        });
        const started = await service.startNewTask({
          workspacePath,
          // 远程项目由 router 按 identity 转发到项目所在设备（docs/git/worktree.md §8.4）。
          ...(workspaceIdentity?.trim() ? { workspaceIdentity } : {}),
          projectId,
          ref: draftWorktree.ref,
          envelope,
        });
        if (!started.ok) {
          toast(formatManagedWorktreeError(intl, started.error.code));
          return "blocked" as const;
        }
        viewWorktreeCreation(workspacePath, started.creationId, workspaceIdentity);
        return "sent" as const;
      }
      const prewarmTargetBeforeSend =
        sessionId === null ? prewarmBindingRef.current?.sessionId : null;
      if (prewarmTargetBeforeSend) {
        // 屏障只保证已经入队的命令完成；若点击配置时预热 session/snapshot 尚未
        // 就绪，命令可能当时没有目标。首发绑定确定的预热 session 前再同步一次
        // 草稿权威配置，禁止 UI 新值与 runtime 旧值分叉。
        await ensureDraftPrewarmConfigBeforeSendRef.current(prewarmTargetBeforeSend);
      }
      // slash 命令优先：已有 session 直接消费；draft 首发 /goal 先建空会话再发命令。
      // 携带附件或网页元素上下文时不消费为 v4 原生命令（compact/goal 等无附件语义），随 sendText 直发。
      if (sessionId && slashCommand) {
        const consumed = await dispatchSlashCommand(
          slashCommand,
          sessionId,
          snapshotRef.current?.revision,
          heldQueueDisposition,
          expectedHeldQueueItemIds,
          submission,
        );
        if (consumed === "confirmationRequired" || consumed === "blocked") return consumed;
        if (consumed) {
          return;
        }
      }
      const draftSlashCommand =
        slashCommand?.kind === "sendGoalCommand" || slashCommand?.kind === "resumeGoal"
          ? slashCommand
          : null;
      // Bug 根因：首发曾把 binding=null 当成无预热，绕过 owner 再建一个会话。
      // 文本、附件/context 和 goal 都等待同一创建任务，创建失败或换代直接保留草稿。
      const draftBinding = sessionId === null ? await waitForDraftSession() : null;
      if (draftBinding) {
        if (!canWriteSession()) return "blocked" as const;
        await ensureDraftPrewarmConfigBeforeSendRef.current(draftBinding.sessionId);
        if (!canWriteSession()) return "blocked" as const;
        if (!draftBinding.beginPromotion()) throw new Error("草稿会话已切换，请重新发送");
      }
      const targetSessionId = sessionId ?? draftBinding!.sessionId;
      if (draftBinding && draftSlashCommand) {
        const consumed = await dispatchSlashCommand(
          draftSlashCommand,
          targetSessionId,
          0,
          heldQueueDisposition,
          expectedHeldQueueItemIds,
          submission,
        );
        if (consumed === "confirmationRequired" || consumed === "blocked") return consumed;
        if (consumed) {
          draftBinding.promote();
          await handleDraftSessionCreated(targetSessionId, undefined, taskGroupIdAtSend);
          return;
        }
      }
      // admission 写出后的失败或 transport error 不能证明 CLI 没有执行；保留原 binding
      // 的 pending 生命周期，交给 Composer 保留输入，禁止自动换会话/command 重发。
      // 附件 ref 已在 composer 预传状态机中收口。
      const ack = await dispatchSubmissionCommand(
        "sendText",
        {
          text,
          ...submission,
          ...(options?.requestedDelivery ? { requestedDelivery: options.requestedDelivery } : {}),
          conversationQuotes: options?.conversationQuotes,
          ...(readyAttachments.length > 0 ? { attachments: readyAttachments } : {}),
          ...(sessionId && options?.requestedDelivery
            ? {
                // Bug 根因：立即发送曾先投影 QueueItem，再等待二次
                // sendQueuedNow，导致队列中间态外泄且输入框延迟清空。现在由
                // CLI 原子 stop + start，accepted ACK 即是 Composer 清空边界。
                requestedDelivery: options.requestedDelivery,
              }
            : {}),
          ...(heldQueueDisposition ? { heldQueueDisposition } : {}),
          ...(expectedHeldQueueItemIds ? { expectedHeldQueueItemIds } : {}),
          ...(options?.source ? { source: options.source } : {}),
        },
        targetSessionId,
        undefined,
        undefined,
        { onCreated: (envelope) => options?.onCommandCreated?.(envelope.commandId) },
        undefined,
        submission,
      );
      // 结果未知由恢复账本提示，不得把命令当作已执行，也不能按可重试失败清稿。
      if (ack.reasonCode === PENDING_COMMAND_OUTCOME_UNKNOWN_REASON) return "blocked" as const;
      if (ack.reasonCode === "guard.heldQueueConfirmationStale") {
        return "confirmationRequired" as const;
      }
      if (ack.status !== "accepted") {
        throw new Error(ack.reasonCode ?? "sendText 被拒绝");
      }
      if (draftBinding) {
        // 合并后普通首发漏传 commandId；只在 accepted 边界统计，避免预热空创建重复计数。
        draftBinding.promote();
        await handleDraftSessionCreated(targetSessionId, ack.commandId, taskGroupIdAtSend);
      } else if (heldQueueDisposition === "clearQueueAndSend") {
        settleCurrentQueueInputs(targetSessionId);
      }
    },
    [
      dispatchCommand,
      baseWorkspaceServices,
      canWriteSession,
      dispatchSlashCommand,
      draftProjectReady,
      ensureDraftModelReadyForSend,
      viewWorktreeCreation,
      availableSelectionSideSlashCommandNames,
      appSlashCommands,
      canOpenSideChat,
      createSideChat,
      finishSidePrompt,
      handleDraftSessionCreated,
      onOpenSelectionSideChat,
      intl,
      sessionId,
      settleCurrentQueueInputs,
      waitForDraftSession,
      workspaceIdentity,
      workspaceKey,
      workspacePath,
    ],
  );

  const dispatchSendText = useCallback(
    (text: string, options?: ConversationComposerSendOptions) => {
      const submissionOptions = {
        ...options,
        submission:
          options?.submission === undefined ? createSubmissionFromComposer() : options.submission,
      };
      const taskGroupId =
        sessionId === null
          ? useZCodeSessionStore.getState().getWorkspaceState(workspacePath, workspaceIdentity)
              .draftTaskGroupId
          : undefined;
      // followupMode 仍通过 Session CAS 同步；模型和模式已封装进 Submission，不再
      // 依赖“配置命令先到、sendText 后到”的跨命令时序。
      return configCommandBarrier.enqueue(async () => {
        try {
          return await dispatchSendTextAfterConfig(text, submissionOptions, taskGroupId);
        } catch (error) {
          if (sessionId === null && isProviderNotReadyError(error)) {
            // UI 预检查与 Host getClient 之间 registry 仍可能失效。竞态命中时收敛成
            // 同一个正常等待态，不走异常发送路径，也不清空 composer。
            markDraftProviderNotReady();
            return "blocked" as const;
          }
          throw error;
        }
      });
    },
    [
      configCommandBarrier,
      createSubmissionFromComposer,
      dispatchSendTextAfterConfig,
      markDraftProviderNotReady,
      sessionId,
      workspacePath,
      workspaceIdentity,
    ],
  );

  const focusTimelineToLatest = useCallback(() => {
    timelineScrollToBottomRef.current?.();
  }, []);

  const sendComposerText = useCallback(
    async (
      text: string,
      options?: ConversationComposerSendOptions,
    ): Promise<ConversationComposerSendResult> => {
      // 发送前冻结本次 admission 预期：command ACK 回来时 projection 可能已经切到 running，
      // 不能用更新后的 enqueue mode 反推刚提交的 prompt 是否原本立即发送。
      const shouldFocusLatest = shouldFocusTimelineAfterComposerSend({
        draftMode: sessionId === null,
        inputRoutingMode: snapshotRef.current?.inputRouting.mode ?? null,
        heldQueueDisposition: options?.heldQueueDisposition,
      });
      try {
        const sendResult = await dispatchSendText(text, options);
        if (sendResult === "blocked" || sendResult === "confirmationRequired") {
          return sendResult;
        }
        // ACK 仍由原账本结算；迟到结果不得滚动另一页、清除其错误或把成功当作失败。
        if (!isCurrentPane()) return "sent";
        setSendSubmissionError(null);
        if (shouldFocusLatest) {
          focusTimelineToLatest();
        }
        return "sent";
      } catch (error) {
        if (!isCurrentPane()) throw error;
        const detail = error instanceof Error ? error.message : String(error);
        const runtimeModelUnavailable = detail.includes("provider.notInRegistry");
        // 首发前 switchModelConfig 失败只会抛回 Composer；Composer 为了保留草稿
        // 仅写日志，不会生成 snapshot.control.lastError，用户看到的结果就是“点击没反应”。
        // 这里把 admission 前失败收口为 pane-local 错误横幅，不改变 desktop continuous 或
        // Web remote replayable 的发送/恢复语义，草稿仍由 Composer 原路径保留。
        setSendSubmissionError({
          code:
            getRemoteConnectionFailureCode(error) ??
            (runtimeModelUnavailable ? "ZCODE_RUNTIME_MODEL_UNAVAILABLE" : "SEND_FAILED"),
          message: runtimeModelUnavailable
            ? detail
            : intl.formatMessage({ id: "chat.error.sendFailed" }),
          detail,
          ...(sessionId ? { taskId: sessionId } : {}),
        });
        throw error;
      }
    },
    [dispatchSendText, focusTimelineToLatest, intl, isCurrentPane, sessionId],
  );

  const handleComposerDraftStateChange = useCallback(
    (state: { hasContent: boolean; busy: boolean }) => {
      composerDraftStateRef.current = state;
    },
    [],
  );
  const handleComposerTextChange = useCallback((text: string) => {
    composerTextRef.current = text;
  }, []);

  const handleFork = useCallback(
    (target: ConversationRowTarget) => {
      const current = snapshotRef.current;
      if (!sessionId || current?.sessionId !== sessionId || !canWriteSession()) return;
      // fork 的命令结果归原会话；分屏切换后不能再用旧 paneId 把后继视图绑定到 child。
      void dispatchCommand(
        "forkAssistant",
        { target },
        sessionId,
        current.revision,
        current.logEpoch,
      ).then(
        (ack) => {
          if (!canWriteSession()) return;
          if (ack.status !== "accepted" && ack.status !== "duplicate") {
            // 失败 ACK 也是正常 RPC 返回；只写开发日志会让生产端看起来点击无反应。
            logger.lifecycle.warn("[v4-pane] fork 被拒绝", {
              sessionId,
              status: ack.status,
              reasonCode: ack.reasonCode,
            });
            toast(intl.formatMessage({ id: "chat.message.fork.failed" }));
            return;
          }
          if (ack.result?.type === "forkAssistant") {
            // 原地切到 child session（与新建会话同一选择路径）。
            onSessionCreated?.(ack.result.sessionId);
          }
        },
        (error: unknown) => {
          logger.lifecycle.warn("[v4-pane] fork 请求失败", { sessionId, error });
          if (isCurrentPane()) toast(intl.formatMessage({ id: "chat.message.fork.failed" }));
        },
      );
    },
    [canWriteSession, dispatchCommand, intl, isCurrentPane, onSessionCreated, sessionId],
  );
  const handleForkToWorktree = useCallback(
    (target: ConversationRowTarget) => {
      const current = snapshotRef.current;
      const service = baseWorkspaceServices.managedWorktreeService;
      if (!sessionId || current?.sessionId !== sessionId || !service || !canWriteSession()) return;
      // 与原地分叉同一 CAS 语义；Host 建 worktree、预留子任务并注入 targetCwd 后转发给项目 CLI。
      const envelope = createCommandEnvelope({
        type: "forkAssistant",
        sessionId,
        payload: { target } as never,
        baseRevision: current.revision,
        ...(current.logEpoch ? { baseLogEpoch: current.logEpoch } : {}),
      });
      void service
        .forkToWorktree({
          workspacePath,
          // 远程项目由 router 按 identity 转发到项目所在设备（docs/git/worktree.md §8.4）。
          ...(workspaceIdentity?.trim() ? { workspaceIdentity } : {}),
          envelope,
        })
        .then(
          (result) => {
            if (!canWriteSession()) return;
            if (!result.ok) {
              toast(formatManagedWorktreeError(intl, result.error.code));
              return;
            }
            // 主区切到创建记录；子任务启动后由 Shell 的 settlement 处理打开（§3.6）。
            viewWorktreeCreation(workspacePath, result.creationId, workspaceIdentity);
          },
          (error: unknown) => {
            logger.warn("[v4-pane] fork 到 worktree 失败", { error });
            if (canWriteSession()) toast(formatManagedWorktreeError(intl, error));
          },
        );
    },
    [
      baseWorkspaceServices.managedWorktreeService,
      canWriteSession,
      intl,
      sessionId,
      viewWorktreeCreation,
      workspaceIdentity,
      workspacePath,
    ],
  );

  const handleEdit = useCallback(
    async (
      target: ConversationRowTarget,
      newText: string,
      attachments?: readonly AttachmentRef[],
      workspaceMode: "preserve" | "rewind" = "preserve",
      conversationQuotes?: import("@zcode/shared").ConversationSelectionText[],
      submission?: ComposerSubmissionConfig | null,
      options?: ConversationComposerSendOptions,
    ) => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return false;
      if (
        !newText.trim() &&
        (!attachments || attachments.length === 0) &&
        !conversationQuotes?.length
      ) {
        logger.warn("[v4-pane] edit 跳过：编辑内容为空且无附件");
        return false;
      }
      const intent = resolveConversationSubmission(newText, attachments, {
        contextAttachmentCount: options?.contextAttachmentCount ?? conversationQuotes?.length ?? 0,
        enabledCommandNames: appSlashCommands?.some(
          (command) => command.value === "side" || command.value === "btw",
        )
          ? availableSelectionSideSlashCommandNames
          : [],
      });
      if (intent.kind === "emptyGoal" || intent.kind === "unsupportedGoal") {
        toast(
          intl.formatMessage({
            id:
              intent.kind === "emptyGoal"
                ? "chat.goal.emptyObjective"
                : "chat.goal.unsupportedCommand",
          }),
        );
        return "blocked" as const;
      }
      if (
        submission?.planEnabled &&
        (intent.kind === "sendGoalCommand" || intent.kind === "resumeGoal")
      ) {
        toast(intl.formatMessage({ id: "chat.goal.planModeBlocked" }));
        return "blocked" as const;
      }
      const sidePrompt = intent.kind === "createSelectionSideSession";
      const isCurrentSideEdit = () => {
        if (!canOpenSideChat() || !composerEditScopeId) return false;
        const edit = getComposerEditSession(composerEditSessionKey(workspaceKey, sessionId));
        return edit?.scopeId === composerEditScopeId && edit.target.kind === "userQuery" &&
          edit.target.rowId === target.rowId && edit.target.entityId === target.entityId;
      };
      if (sidePrompt) {
        if (!selectionSideChatKey || !onOpenSelectionSideChat || !isCurrentSideEdit()) return "blocked" as const;
        try {
          // 编辑重试还必须匹配原 row/entity 和替换文本；历史确认只使用原 child，不再回退父分支。
          const recovered = await pendingCommandRegistry.recoverSelectionSideSession({
            workspaceKey,
            sessionId,
            payload: { target, newText, replacementKind: "createSelectionSideSession" },
            query: (params) => layer.queryCommands(params),
            isCurrent: isCurrentSideEdit,
          });
          if (!isCurrentSideEdit()) return "blocked" as const;
          if (recovered !== null) return finishSidePrompt(recovered);
        } catch (error) {
          if (isCurrentSideEdit()) {
            logger.warn("[v4-pane] 无法确认编辑创建的辅助对话", error);
            toast(intl.formatMessage({ id: "chat.slash.app.side.creationUnconfirmed" }));
          }
          return "blocked" as const;
        }
      }
      const genUiContext =
        intent.kind === "sendText" && baseWorkspaceServices.genUiService
          ? await baseWorkspaceServices.genUiService
              .listState({ workspacePath, workspaceIdentity, sessionId })
              .then(selectGenUiModelContext)
              .catch(() => [])
          : [];
      const latest = snapshotRef.current;
      if (!latest || latest.sessionId !== sessionId) {
        logger.warn("[v4-pane] edit 跳过：准备期间 session 已切换");
        return false;
      }
      const ack = await dispatchCommand(
        "editUserQuery",
        {
          target,
          newText,
          replacementKind: intent.kind,
          contextAttachmentCount:
            options?.contextAttachmentCount ?? conversationQuotes?.length ?? 0,
          genUiContext,
          ...(options?.source ? { source: options.source } : {}),
          workspaceMode,
          conversationQuotes,
          // editUserQuery 的 attachments 缺省表示保留 canonical 原附件；
          // 只有显式透传 []，CLI 才能区分“用户删除全部”与“调用方未修改附件”。
          ...(attachments ? { attachments: [...attachments] } : {}),
          // composer 编辑态复用普通发送的工具栏：本次重跑使用编辑时的模型/模式/Plan。
          ...(submission
            ? {
                modelSelection: submission.modelSelection,
                mode: submission.mode,
                planEnabled: submission.planEnabled,
              }
            : {}),
        },
        sessionId,
        latest.revision,
        latest.logEpoch,
        sidePrompt ? { isCurrentSideAction: isCurrentSideEdit } : undefined,
      );
      if (ack.status !== "accepted" && ack.status !== "duplicate") {
        logger.warn(`[v4-pane] edit 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
        return false;
      }
      // 编辑与普通首发使用相同的输入证据。文件冲突仍走原预览，不把任意 accepted 当成首发。
      if (sidePrompt && !(ack.result?.type === "editUserQuery" && ack.result.disposition === "blocked")) {
        if (!isCurrentSideEdit()) return "blocked" as const;
        if (ack.result?.type !== "createSelectionSideSession" || !ack.result.sessionId.trim() ||
            ack.result.sessionId === sessionId) return false;
        const inputAccepted = ack.result.input?.inputId === ack.commandId;
        return finishSidePrompt({ sessionId: ack.result.sessionId, inputAccepted });
      }
      return ack;
    },
    [
      appSlashCommands,
      availableSelectionSideSlashCommandNames,
      baseWorkspaceServices.genUiService,
      canOpenSideChat,
      composerEditScopeId,
      dispatchCommand,
      finishSidePrompt,
      intl,
      layer,
      onOpenSelectionSideChat,
      selectionSideChatKey,
      sessionId,
      workspaceIdentity,
      workspaceKey,
      workspacePath,
    ],
  );

  const readComposerDraftConfig = useMemo(
    () => createDraftConfigReader(draftConfigRef),
    [draftConfigRef],
  );
  const dispatchComposerEditCommand = useCallback(
    (
      type: "lockQueueItemEdit" | "releaseQueueItemEdit",
      payload: Record<string, unknown>,
      targetSessionId: string,
    ) => dispatchCommand(type, payload, targetSessionId),
    [dispatchCommand],
  );
  const composerEdit = useComposerEditMode({
    sessionId,
    workspacePath,
    workspaceIdentity,
    workspaceKey,
    remoteSessionId: remoteSessionId ?? undefined,
    snapshot,
    snapshotRef,
    composerDraftStateRef,
    composerTextRef,
    readCurrentDraftConfig: readComposerDraftConfig,
    readAttachment: runtimeReady ? attachmentRead : undefined,
    dispatchCommand: dispatchComposerEditCommand,
    intl,
  });
  const composerEditInvalidReasonRef = useRef(composerEdit.invalidReason);
  composerEditInvalidReasonRef.current = composerEdit.invalidReason;
  const { finishEdit: finishComposerEdit, editorId: composerEditorId } = composerEdit;
  const readQueueItems = useCallback(
    () => (snapshotRef.current?.sessionId === sessionId ? snapshotRef.current.queue.items : null),
    [sessionId],
  );
  const promptApplyEditConfigToQueue = useQueueConfigApplyPrompt({
    sessionId,
    readQueueItems,
    dispatchCommand,
  });

  /**
   * composer 编辑态的发送路由（docs/ui/composer-edit-mode.md）：发送按钮与 Enter 不变，
   * 只把提交改投 editUserQuery / editQueueItem。返回 blocked 让 composer 保留编辑内容。
   */
  const submitComposerEdit = useCallback(
    async (
      editSession: ComposerEditSession,
      text: string,
      options?: ConversationComposerSendOptions,
    ): Promise<ConversationComposerSendResult> => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return "blocked";
      const submission =
        options?.submission === undefined ? createSubmissionFromComposer() : options.submission;
      // composer 展示的就是完整附件列表：显式提交完整数组，[] 表示用户删除了全部附件。
      const attachments = options?.attachments ?? [];
      const editKey = composerEditSessionKey(workspaceKey, sessionId);
      const isCurrentEdit = () => canWriteSession() &&
        getComposerEditSession(editKey)?.scopeId === editSession.scopeId;
      if (!isCurrentEdit()) return "blocked";
      if (editSession.target.kind === "userQuery") {
        const result = await handleEdit(
          { rowId: editSession.target.rowId, entityId: editSession.target.entityId },
          text,
          attachments,
          editSession.rewindSelected && editSession.workspaceRewind?.enabled
            ? "rewind"
            : "preserve",
          // 引用缺省会让 CLI 回退到原消息的引用；编辑态展示的是完整列表，必须显式提交。
          options?.conversationQuotes ?? [],
          submission,
          options,
        ).catch((error) => {
          logger.warn("[v4-pane] 编辑提交未获确认", error);
          return false as const;
        });
        if (result === "blocked" || result === "sent") return result;
        if (result === false) {
          if (isCurrentEdit()) toast(intl.formatMessage({ id: "chat.composerEdit.saveFailed" }));
          return "blocked";
        }
        if (result.result?.type === "editUserQuery" && result.result.disposition === "blocked") {
          // 文件回退被阻止：只允许原编辑实例展示冲突，缺预览也不能清掉正文。
          if (result.result.preview && isCurrentEdit()) {
            useComposerEditStore
              .getState()
              .update(editKey, { conflictPreview: result.result.preview });
          }
          return "blocked";
        }
        if (!isCurrentEdit()) return "sent";
        // 编辑态在 composer 结算（附件 adopt）后由 onSubmissionSettled 退出。
        focusTimelineToLatest();
        if (
          submission &&
          (result.result?.type !== "editUserQuery" ||
            !result.result.replacementKind ||
            result.result.replacementKind === "sendText" ||
            result.result.replacementKind === "sendGoalCommand")
        ) {
          promptApplyEditConfigToQueue(submission);
        }
        return "sent";
      }
      const kindMismatch = composerEditQueueKindMismatch(editSession.inputKind, text);
      if (kindMismatch) {
        toast(intl.formatMessage({ id: `chat.composerEdit.kindMismatch.${kindMismatch}` }));
        return "blocked";
      }
      const ack = await dispatchCommand(
        "editQueueItem",
        {
          queueItemId: editSession.target.queueItemId,
          newText: text,
          editorId: composerEditorId,
          attachments: [...attachments],
          // composer 展示的是完整引用列表：显式提交，[] 表示用户移除了全部会话引用。
          conversationQuotes: options?.conversationQuotes ?? [],
          ...(submission
            ? {
                modelSelection: submission.modelSelection,
                mode: submission.mode,
                planEnabled: submission.planEnabled,
              }
            : {}),
        },
        // Bug 根因：曾按 CAS 携带 baseRevision；运行中 revision 持续递增，提交被 staleRevision
        // 拒绝后编辑态无法退出（goal 队列 E2E 并发跑时复现）。并发保护改由 CLI 编辑锁承担。
        sessionId,
      );
      if (ack.status === "accepted" || ack.status === "duplicate") {
        if (submission && isCurrentEdit()) promptApplyEditConfigToQueue(submission, editSession.target.queueItemId);
        return "sent";
      }
      logger.warn(`[v4-pane] editQueueItem 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
      // noop / lockLost 由投影驱动状态条进入失效态；其余失败提示重试，编辑内容都保留。
      if (isCurrentEdit() && ack.status !== "noop" && ack.reasonCode !== "guard.queueEditLockLost") {
        toast(intl.formatMessage({ id: "chat.composerEdit.saveFailed" }));
      }
      return "blocked";
    },
    [
      canWriteSession,
      composerEditorId,
      createSubmissionFromComposer,
      dispatchCommand,
      focusTimelineToLatest,
      handleEdit,
      intl,
      promptApplyEditConfigToQueue,
      sessionId,
      workspaceKey,
    ],
  );

  const handleSendText = useCallback(
    async (
      text: string,
      options?: ConversationComposerSendOptions,
    ): Promise<ConversationComposerSendResult> => {
      const editSession = sessionId
        ? getComposerEditSession(composerEditSessionKey(workspaceKey, sessionId))
        : undefined;
      if (editSession && composerEditInvalidReasonRef.current === null) {
        return submitComposerEdit(editSession, text, options);
      }
      // 失效态的发送是普通新消息；结算后同样由 onSubmissionSettled 退出编辑态并恢复原草稿。
      return sendComposerText(text, options);
    },
    [sendComposerText, sessionId, submitComposerEdit, workspaceKey],
  );
  const handleComposerSubmissionSettled = useCallback(
    (scopeId: string) => {
      if (!sessionId) return;
      const editSession = getComposerEditSession(composerEditSessionKey(workspaceKey, sessionId));
      // 只结束本次提交所属的编辑；提交期间已切换到另一编辑目标时保持新编辑态。
      if (editSession?.scopeId !== scopeId) return;
      // 提交成功：回到原草稿时保留编辑态的模型与 mode（docs/ui/composer-edit-mode.md）。
      keepEditConfigOnExit(scopeId);
      finishComposerEdit();
    },
    [finishComposerEdit, keepEditConfigOnExit, sessionId, workspaceKey],
  );
  useLayoutEffect(() => {
    sendTextRef.current = handleSendText;
    return () => { sendTextRef.current = null; };
  }, [handleSendText]);

  const handleComposerEditConflictConversationOnly = useCallback(() => {
    if (sessionId) {
      useComposerEditStore.getState().update(composerEditSessionKey(workspaceKey, sessionId), {
        conflictPreview: undefined,
        rewindSelected: false,
      });
    }
    setComposerEditSubmitRequest((request) => request + 1);
  }, [sessionId, workspaceKey]);
  const handleComposerEditConflictOpenChange = useCallback(
    (open: boolean) => {
      if (open || !sessionId) return;
      useComposerEditStore
        .getState()
        .update(composerEditSessionKey(workspaceKey, sessionId), { conflictPreview: undefined });
    },
    [sessionId, workspaceKey],
  );

  const dispatchRetryTurn = useCallback(
    async (target: ConversationRowTarget): Promise<CommandAck> => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) {
        throw new Error("retryTurn 缺少当前 session 投影");
      }
      // retryTurn 是 CAS 命令：baseRevision 取当前投影 revision。
      return dispatchCommand(
        "retryTurn",
        { target },
        sessionId,
        current.revision,
        current.logEpoch,
      );
    },
    [dispatchCommand, sessionId],
  );

  const handleRetry = useCallback(
    (target: ConversationRowTarget) => {
      void dispatchRetryTurn(target)
        .then((ack) => {
          if (ack.status !== "accepted") {
            logger.warn(`[v4-pane] retry 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
          }
        })
        .catch((error: unknown) => {
          logger.warn("[v4-pane] retry 提交失败", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
    },
    [dispatchRetryTurn],
  );

  const handleAssistantFeedback = useCallback(
    async (
      target: ConversationRowTarget,
      feedback: "like" | "dislike" | null,
    ): Promise<boolean> => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return false;
      const ack = await dispatchCommand(
        "setAssistantFeedback",
        { target, feedback },
        sessionId,
        current.revision,
        current.logEpoch,
      );
      const accepted = ack.status === "accepted" || ack.status === "duplicate";
      if (!accepted) {
        logger.warn(`[v4-pane] assistant 反馈被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
      }
      return accepted;
    },
    [dispatchCommand, sessionId],
  );

  const handleDeleteQueueItem = useCallback(
    (queueItemId: string) => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return;
      const sourceCommandId = current.queue.items.find(
        (item) => item.queueItemId === queueItemId,
      )?.sourceCommandId;
      void dispatchCommand("deleteQueueItem", { queueItemId }, sessionId, current.revision).then(
        (ack) => {
          if (ack.status !== "accepted" && ack.status !== "noop") {
            logger.warn(`[v4-pane] deleteQueueItem 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
            return;
          }
          if (sourceCommandId) pendingCommandRegistry.settle(sessionId, sourceCommandId);
        },
      );
    },
    [dispatchCommand, sessionId],
  );

  const handleSendQueuedNow = useCallback(
    (queueItemId: string) => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return;
      // 用户明确点击“立即发送”时，视觉意图等价于点击“滚动到底部”；command 的
      // reserve/stop/promote 生命周期仍由 CLI 裁决，不把滚动状态混入协议。
      focusTimelineToLatest();
      void dispatchCommand("sendQueuedNow", { queueItemId }, sessionId, current.revision).then(
        (ack) => {
          if (ack.status !== "accepted" && ack.status !== "noop") {
            logger.warn(`[v4-pane] sendQueuedNow 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
          }
        },
      );
    },
    [dispatchCommand, focusTimelineToLatest, sessionId],
  );

  const handleReorderQueueItem = useCallback(
    (queueItemId: string, beforeQueueItemId: string | null) => {
      const current = snapshotRef.current;
      if (!sessionId || current === null) return;
      void dispatchCommand(
        "reorderQueueItem",
        { queueItemId, beforeQueueItemId },
        sessionId,
        current.revision,
      ).then((ack) => {
        if (ack.status !== "accepted" && ack.status !== "noop") {
          logger.warn(`[v4-pane] reorderQueueItem 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
        }
      });
    },
    [dispatchCommand, sessionId],
  );

  const handleResumeQueue = useCallback(async () => {
    const current = snapshotRef.current;
    if (!sessionId || !current || current.queue.autoDrain || current.queue.items.length === 0) {
      return;
    }
    const ack = await dispatchCommand(
      "setAutoDrain",
      { autoDrain: true },
      sessionId,
      current.revision,
    );
    if (ack.status !== "accepted" && ack.status !== "noop") {
      logger.warn(`[v4-pane] 恢复暂停队列被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
    }
  }, [dispatchCommand, sessionId]);

  // 配置面 CAS 命令的 stale 重试。模型→思考深度→模式连续操作时，前一条命令的
  // revision bump 可能尚未回流到本地投影，直接用本地 revision 会被 CAS 判 stale。
  // stale ack 带 revisionAtDecision（CLI 当前 revision），用它重试即可收敛（有界 3 次）。
  // m5：目标 = effective session（已绑定会话或草稿预热会话）；投影必须与目标
  // 同源（snapshot.sessionId 校验），防止预热切换瞬间用错 revision。
  const dispatchConfigCas = useCallback(
    async (
      type: CommandType,
      payload: Record<string, unknown>,
      options?: { initialBaseRevision?: number; targetSessionId?: string },
    ): Promise<CommandAck | null> => {
      const targetSessionId =
        options?.targetSessionId ?? sessionId ?? prewarmBindingRef.current?.sessionId ?? null;
      const current = snapshotRef.current;
      if (!targetSessionId) {
        recordV4CommandAck({
          type: `ui:${type}`,
          status: "skipped",
          reasonCode: "no-session",
          at: Date.now(),
        });
        return null;
      }
      // draft 预热会话已经创建、snapshot 尚未投影时，旧逻辑直接跳过
      // 配置 CAS；首发随后沿用 runtime 的 build 缺省。CAS 本身支持 stale revision
      // 回包重试，因此无 snapshot 时从 0 起步也能确定收敛，不能把“未投影”当成功。
      let baseRevision =
        options?.initialBaseRevision ??
        (current?.sessionId === targetSessionId ? current.revision : 0);
      let lastAck: CommandAck | null = null;
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          const ack = await dispatchCommand(type, payload, targetSessionId, baseRevision);
          lastAck = ack;
          if (ack.status === "stale") {
            baseRevision = ack.revisionAtDecision;
            continue;
          }
          if (ack.status !== "accepted" && ack.status !== "noop") {
            logger.warn(`[v4-pane] ${type} 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
          }
          return ack;
        }
        logger.warn(`[v4-pane] ${type} 连续 stale，放弃重试`);
        return lastAck;
      } catch (error) {
        if (isProviderNotReadyError(error)) {
          // provider readiness 竞态被配置 CAS 吞成 null 后，首发会改写成
          // missing-ack，草稿页无法恢复成模型配置引导。确定性启动门禁必须原样上抛。
          throw error;
        }
        // 生产 renderer 日志关闭，异常也进 ack 调试缓冲，避免静默丢失。
        recordV4CommandAck({
          type: `ui:${type}`,
          status: "dispatch-error",
          reasonCode: String(error),
          at: Date.now(),
        });
        logger.warn(`[v4-pane] ${type} 失败: ${String(error)}`);
        return null;
      }
    },
    [dispatchCommand, sessionId],
  );
  const ensureDraftPrewarmConfigBeforeSend = useCallback(
    async (targetSessionId: string) => {
      // followupMode 仍是 Session 行为设置；模型与模式属于本次 Submission，随 sendText
      // 原子提交，不能在发送前通过 CAS 改写共享 Session。
      const desiredConfig = buildDraftCreateConfigPayload(
        draftConfigRef.current,
        appFollowupMode,
      ).config;
      if (!desiredConfig) return;
      const projectedConfig =
        snapshotRef.current?.sessionId === targetSessionId ? snapshotRef.current.config : null;

      const requireAcceptedConfigAck = (type: CommandType, ack: CommandAck | null) => {
        if (
          ack &&
          (ack.status === "accepted" || ack.status === "noop" || ack.status === "duplicate")
        ) {
          return;
        }
        throw new Error(
          `${type} 未在首发前收敛: ${ack?.status ?? "missing-ack"} ${ack?.reasonCode ?? ""}`,
        );
      };

      if (
        desiredConfig.followupMode &&
        desiredConfig.followupMode !== projectedConfig?.followupMode
      ) {
        const ack = await dispatchConfigCas(
          "setFollowupMode",
          { mode: desiredConfig.followupMode },
          { targetSessionId },
        );
        requireAcceptedConfigAck("setFollowupMode", ack);
      }
    },
    [appFollowupMode, dispatchConfigCas, draftConfigRef],
  );
  ensureDraftPrewarmConfigBeforeSendRef.current = ensureDraftPrewarmConfigBeforeSend;

  const followupModeSyncKeyRef = useRef<string | null>(null);
  useEffect(() => {
    // 只读和确认权限期间不发配置命令，也不占用同步 key，否则接管后会漏掉真实同步。
    if (readOnly) return;
    const targetSessionId = sessionId ?? prewarmSessionId;
    if (!targetSessionId || !appFollowupMode || snapshotRevision === null) return;
    if (snapshotSessionId !== targetSessionId) return;
    if (snapshotFollowupMode === appFollowupMode) {
      followupModeSyncKeyRef.current = `${targetSessionId}:${appFollowupMode}:synced`;
      return;
    }
    const syncKey = `${targetSessionId}:${appFollowupMode}:${snapshotRevision}`;
    if (followupModeSyncKeyRef.current === syncKey) return;
    followupModeSyncKeyRef.current = syncKey;
    // 交互行为的用户事实源是 app 设置页；v4 投影 followupMode 只是
    // CLI/runtime 同步结果。这里把设置变更补发成既有 setFollowupMode 命令，
    // 避免 composer 再暴露一个同义“追加模式”入口造成上下游分叉。
    void configCommandBarrier.enqueue(() =>
      dispatchConfigCas("setFollowupMode", { mode: appFollowupMode }),
    );
  }, [
    appFollowupMode,
    configCommandBarrier,
    dispatchConfigCas,
    prewarmSessionId,
    readOnly,
    sessionId,
    snapshotFollowupMode,
    snapshotRevision,
    snapshotSessionId,
  ]);

  const modelSelectionFlightsRef = useRef(new Map<string, symbol>());
  const [, refreshModelSelectionPending] = useState(0);
  const modelSelectionOwnerKey = JSON.stringify([workspaceKey, sessionId]);
  const modelSelectionPending = modelSelectionFlightsRef.current.has(modelSelectionOwnerKey);
  const modelSelectionOwnerRef = useRef({
    key: modelSelectionOwnerKey,
    confirm: handleDraftSelectModel,
  });
  modelSelectionOwnerRef.current = { key: modelSelectionOwnerKey, confirm: handleDraftSelectModel };
  const handleSelectModel = useCallback(
    async (
      modelProvider: string,
      model: string,
      sourceModel: ModelSelectionSource | null,
      reasoningLevel?: string,
    ) => {
      const resolvedProvider =
        modelProvider || draftConfigRef.current.provider || sourceModel?.provider || "";
      if (!sessionId) {
        handleDraftSelectModel(resolvedProvider, model, reasoningLevel);
        return;
      }
      if (modelSelectionFlightsRef.current.has(modelSelectionOwnerKey)) return;
      const targetSessionId = sessionId;
      const selection = reasoningLevel
        ? { providerId: resolvedProvider, modelId: model, options: { reasoningLevel } }
        : modelSelectionDisplayView
          ? completeNewModelSelection(modelSelectionDisplayView, {
              providerId: resolvedProvider,
              modelId: model,
            })
          : undefined;
      if (!selection?.options?.reasoningLevel) {
        toast(intl.formatMessage({ id: "chat.toolbar.connection.switchFailed" }));
        return;
      }
      // Bug 原因：面板共用 pending 会阻塞 B；按会话和请求归属，返回 A 仍保留门禁。
      const flight = Symbol();
      modelSelectionFlightsRef.current.set(modelSelectionOwnerKey, flight);
      refreshModelSelectionPending((value) => value + 1);
      try {
        // Bug 原因：只改 Composer 草稿，飞书仍读取旧 Session。配置命令与发送共用
        // 顺序屏障；成功才确认草稿，不能把 UI 展示变化当成会话已生效。
        const ack = await configCommandBarrier.enqueue(() =>
          dispatchConfigCas(
            "switchModelConfig",
            {
              provider: selection.providerId,
              model: selection.modelId,
              thought: selection.options!.reasoningLevel,
            },
            { targetSessionId },
          ),
        );
        if (ack?.status !== "accepted" && ack?.status !== "noop" && ack?.status !== "duplicate")
          throw new Error(`switchModelConfig: ${ack?.status ?? "missing-ack"}`);
        logger.debug("[v4-pane] 会话模型配置回执", {
          targetSessionId,
          status: ack.status,
          currentOwner: modelSelectionOwnerRef.current.key === modelSelectionOwnerKey,
          thought: selection.options.reasoningLevel,
        });
        if (modelSelectionOwnerRef.current.key !== modelSelectionOwnerKey) return;
        // 返回原会话后使用当前草稿入口；旧闭包绑定的页面 scope 已失效。
        modelSelectionOwnerRef.current.confirm(
          selection.providerId,
          selection.modelId,
          selection.options.reasoningLevel,
        );
        showModelChangeNotice(sourceModel, {
          provider: selection.providerId,
          model: selection.modelId,
        });
      } catch (error) {
        logger.warn("[v4-pane] 会话模型切换失败，保留旧选择", {
          targetSessionId,
          error: String(error),
        });
        if (modelSelectionOwnerRef.current.key === modelSelectionOwnerKey)
          toast(intl.formatMessage({ id: "chat.toolbar.connection.switchFailed" }));
      } finally {
        // 旧回执只能释放自己的请求，不能解除另一个会话的 pending。
        if (modelSelectionFlightsRef.current.get(modelSelectionOwnerKey) === flight) {
          modelSelectionFlightsRef.current.delete(modelSelectionOwnerKey);
          refreshModelSelectionPending((value) => value + 1);
        }
      }
    },
    [
      configCommandBarrier,
      dispatchConfigCas,
      draftConfigRef,
      handleDraftSelectModel,
      intl,
      modelSelectionDisplayView,
      modelSelectionOwnerKey,
      sessionId,
      showModelChangeNotice,
    ],
  );

  const handleSelectThought = useCallback(
    async (thought: string, modelContext: { provider: string; model: string }) => {
      if (!sessionId) {
        handleDraftSelectThought(thought);
        return;
      }
      // 原因：仅改草稿会让飞书继续读取旧 Session 档位。复用完整选模命令，
      // ACK 成功才确认草稿；命令不改写运行轮或已接纳队列的冻结选择。
      await handleSelectModel(modelContext.provider, modelContext.model, modelContext, thought);
    },
    [handleDraftSelectThought, handleSelectModel, sessionId],
  );

  const handleRecoverCustomModelSelection = useCallback(
    async (value: string, sourceModel: ModelSelectionSource | null) => {
      const decoded = decodeCustomModelValue(value);
      if (!decoded?.providerId) {
        return;
      }
      const displayProvider = provider ?? ZCODE_AGENT_PROVIDER;
      let modelValue = value;
      if (!decoded.modelName) {
        const fallbackModel =
          modelSelectionView?.providers.find(
            (candidate) => candidate.providerId === decoded.providerId,
          )?.models[0]?.modelId ?? (modelSelectionView ? null : undefined);
        if (!fallbackModel) {
          logger.warn("[v4-pane] custom provider 恢复跳过：provider 没有可用模型", {
            customProviderId: decoded.providerId,
            workspacePath,
          });
          return;
        }
        modelValue = encodeCustomModelValue(decoded.providerId, fallbackModel);
      }
      const modelSelection = parseModelPickerValue(modelValue);
      // Bug 原因：configOptions error 的 custom provider 选择绕过普通 onSelectModel；
      // 已绑定任务仍复用同一提示入口，草稿态由入口统一静默。
      showModelChangeNotice(sourceModel, {
        provider: modelSelection.providerId,
        model: modelSelection.modelId,
      });
      const store = useZCodeSessionStore.getState();
      store.setModelSelectionResolution(
        workspacePath,
        {
          selectedSupplierKey: buildCustomSupplierKey(decoded.providerId),
          isGhostSupplier: false,
          supplierMismatchReason: null,
        },
        workspaceIdentity,
      );
      store.setConfigOptionsStatus(workspacePath, "loading", workspaceIdentity);
      logger.info("[v4-pane] configOptions error custom provider recovery start", {
        modelId: modelSelection.modelId,
        providerId: modelSelection.providerId,
        workspaceIdentity: workspaceIdentity ?? null,
        workspacePath,
      });

      try {
        await zcodeTaskService.restartWorkspaceProcess({
          workspacePath,
          workspaceIdentity,
          provider: displayProvider,
          bumpRuntimeEpoch: true,
        });

        const prepareResult = await prepareWorkspaceWithZCodeSessionService({
          workspacePath,
          workspaceIdentity,
          provider: displayProvider,
          zcodeSessionService,
        });
        handleDraftSelectModel(modelSelection.providerId, modelSelection.modelId);
        store.setConfigOptions(workspacePath, prepareResult.configOptions ?? [], workspaceIdentity);
        store.setConfigOptionsStatus(workspacePath, "ready", workspaceIdentity);
        store.setSlashCommands(workspacePath, prepareResult.slashCommands ?? [], workspaceIdentity);
        logger.info("[v4-pane] configOptions error custom provider recovery done", {
          configOptionsCount: prepareResult.configOptions?.length ?? 0,
          modelId: modelSelection.modelId,
          providerId: modelSelection.providerId,
          workspacePath,
        });
      } catch (error) {
        store.setConfigOptionsStatus(workspacePath, "error", workspaceIdentity);
        logger.warn("[v4-pane] configOptions error custom provider recovery failed", {
          error: error instanceof Error ? error.message : String(error),
          modelId: modelSelection.modelId,
          providerId: modelSelection.providerId,
          workspacePath,
        });
        throw error;
      }
    },
    [
      provider,
      handleDraftSelectModel,
      sessionId,
      showModelChangeNotice,
      workspaceIdentity,
      workspacePath,
      zcodeSessionService,
      zcodeTaskService,
    ],
  );

  // 模式与模型一样属于下一次 Submission；选择时只更新 Composer。
  const handleSwitchMode = useCallback(
    (mode: string) => {
      handleDraftSwitchMode(mode);
    },
    [handleDraftSwitchMode],
  );

  // 按钮和 Esc 固定绑定这一帧看到的执行；点击时只做核对，绝不从新投影补一个停止目标。
  const stopRequestedByProjection = Boolean(sessionId && currentProjection && isRunning);
  const stopExecutionId = stopRequestedByProjection && sessionId?.trim() === sessionId
    ? foregroundStopTarget(snapshot)
    : undefined;
  const handleStop = useCallback(
    (source: "button" | "escape") => {
      if (!sessionId || !lease || !canWriteSession()) return;
      const current = lease.store.getState().snapshot;
      if (!stopExecutionId || current?.sessionId !== sessionId || foregroundStopTarget(current) !== stopExecutionId) {
        // 缺目标或点击前已换轮：提示用户核对新画面，不替用户自动重试。
        toast(intl.formatMessage({ id: "chat.stopTargetUnavailable" }));
        logger.lifecycle.info("[v4-pane] 无法确认原停止目标，忽略本次操作", { source, sessionId });
        return;
      }
      logger.lifecycle.info("[v4-pane] stop 命令发出", {
        source,
        sessionId,
        foregroundExecutionId: stopExecutionId,
      });
      void dispatchCommand(
        "stop",
        { expectedForegroundExecutionId: stopExecutionId },
        sessionId,
      ).then(
        (ack) => {
          if (ack.status === "accepted" || ack.status === "duplicate" || !isCurrentPane()) return;
          toast(intl.formatMessage({ id: "chat.stopNotConfirmed" }));
        },
        (error) => {
          logger.lifecycle.warn(`[v4-pane] stop 失败: ${String(error)}`);
          if (isCurrentPane()) toast(intl.formatMessage({ id: "chat.stopNotConfirmed" }));
        },
      );
    },
    [canWriteSession, dispatchCommand, intl, isCurrentPane, lease, sessionId, stopExecutionId],
  );

  const handlePauseGoal = useCallback(() => {
    const current = snapshotRef.current;
    if (!sessionId || !current?.availability.pauseGoal.allowed) return;
    void dispatchCommand("pauseGoal", {}, sessionId, current.revision).then((ack) => {
      if (ack.status !== "accepted" && ack.status !== "noop") {
        logger.warn(`[v4-pane] pauseGoal 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
      }
    });
  }, [dispatchCommand, sessionId]);

  const handleResumeGoal = useCallback(() => {
    const current = snapshotRef.current;
    if (!sessionId || !current?.availability.resumeGoal.allowed) return;
    void dispatchCommand("resumeGoal", {}, sessionId, current.revision).then((ack) => {
      if (ack.status !== "accepted" && ack.status !== "noop") {
        logger.warn(`[v4-pane] resumeGoal 被拒绝: ${ack.status} ${ack.reasonCode ?? ""}`);
      }
    });
  }, [dispatchCommand, sessionId]);

  // 主、辅对话可同时 focused（各自布局的可见态），不能据此争抢窗口 Esc。
  // 面板打开时按 DOM 归属隔离；关闭时由 Shell 授权主区接收对话外 Esc，避免焦点离开输入框后无法停止。
  // 保留窗口冒泡阶段，让 mention/slash 的 preventDefault 和 dialog 优先处理。
  useLayoutEffect(() => {
    if (!focused || readOnly || !stopRequestedByProjection || !canWriteSession()) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const pane = paneRef.current;
      if (!pane) return;
      // 分屏切焦时同步移除旧监听。Shell 允许的是对话外 Escape，不包括另一只读窗格内的按键。
      const sourcePane = event.composedPath().find(
        (node) => node instanceof Element && node.hasAttribute("data-session-pane-root"),
      );
      if (sourcePane ? sourcePane !== pane : !allowEscapeStopOutsidePane) return;
      if (shouldIgnoreEscapeForStopGeneration(event, canWriteSession())) return;
      // 旧 owner 的 pane 可能在 React 提交前仍收到窗口级事件；事件处理时再次裁决，
      // 消除只读快捷键旁路，不让 stale Escape 进入 dispatchCommand。
      event.preventDefault();
      handleStop("escape");
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    allowEscapeStopOutsidePane,
    canWriteSession,
    focused,
    handleStop,
    readOnly,
    stopRequestedByProjection,
  ]);

  // handleStop 带 source 参数（button / escape 两个调用点），但 ConversationComposer 是 memo：
  // 直接写 onStop={() => handleStop("button")} 每次 render 都换引用，memo 白做，而 composer
  // 恰好是每次输入都可能重渲染的组件。这里固定 button 版的引用，不动 handleStop 的双入口设计。
  const handleStopFromButton = useCallback(() => handleStop("button"), [handleStop]);

  // 只读 owner 失联也用 faulted 通知；它不是本工作区故障，不能扩大为重启整个工作区。
  const retryLifecycle = state.lifecycle;
  const retrySubscriptionId = state.subscriptionId;
  const ownerUnavailable = retryLifecycle?.lastError?.code === SESSION_RESIDENT_OWNER_UNAVAILABLE_FAULT;
  const recoverWorkspace = retryLifecycle?.state === "faulted" && !ownerUnavailable;
  const recoveringLeaseRef = useRef<SessionLease | null>(null);
  const handleRetrySubscribe = useCallback(() => {
    if (!lease || lease.sessionId !== effectiveSessionId || recoveringLeaseRef.current === lease) return;
    // 只读观察页也会收到 ownerUnavailable。旧按钮和确认框不得重置后继订阅或本轮新故障。
    const canRetry = () => {
      const live = lease.store.getState();
      return isCurrentPane() && lease.store.subscriptionGeneration === subscriptionGeneration &&
        live.status !== "connecting" && live.lifecycle?.state !== "stopping" &&
        live.subscriptionId === retrySubscriptionId && live.lifecycle === retryLifecycle;
    };
    if (!canRetry()) return;
    if (!recoverWorkspace) {
      if (ownerUnavailable || accessNotice === "disconnected" || accessNotice === "unavailable") {
        // 重连只重取订阅，不能捎带重试旧 runtime 的初始化或任何未确认输入。
        void lease.store.connect({ forceSnapshot: true, resetLifecycle: true });
      } else {
        void lease.store.retry();
      }
      return;
    }
    // faulted 不能通过重复单任务 close 恢复；扩大到工作区必须由用户明确选择。
    recoveringLeaseRef.current = lease;
    void (async () => {
      try {
        const confirmed = await confirmLifecycleRecovery({
          title: intl.formatMessage({ id: "taskList.recoverWorkspace" }),
          description: intl.formatMessage({ id: "taskList.recoverWorkspaceDescription" }),
          confirmLabel: intl.formatMessage({ id: "taskList.recoverWorkspace" }),
        });
        if (!confirmed || !canRetry()) return;
        await zcodeTaskService.restartWorkspaceProcess({
          workspacePath,
          workspaceIdentity,
          provider: provider ?? ZCODE_AGENT_PROVIDER,
          bumpRuntimeEpoch: true,
        });
        if (canRetry()) await lease.store.retry();
      } catch (error) {
        logger.warn("[session-lifecycle] 工作区恢复失败", { workspacePath, error });
        if (isCurrentPane()) toast(intl.formatMessage({ id: "taskList.restartFailed" }));
      } finally {
        if (recoveringLeaseRef.current === lease) recoveringLeaseRef.current = null;
      }
    })();
  }, [
    accessNotice,
    effectiveSessionId,
    isCurrentPane,
    lease,
    ownerUnavailable,
    recoverWorkspace,
    retryLifecycle,
    retrySubscriptionId,
    subscriptionGeneration,
    confirmLifecycleRecovery,
    intl,
    zcodeTaskService,
    workspacePath,
    workspaceIdentity,
    provider,
  ]);

  // loadOlder 触发（接近顶部自动预取）。store 内部单飞防重入。
  const handleLoadOlder = useCallback(() => {
    return lease?.store.loadOlder();
  }, [lease]);

  const handleLoadAllOlder = useCallback(() => {
    return lease
      ? lease.store.loadAllOlder()
      : Promise.resolve({
          status: "stale" as const,
          logEpoch: snapshot?.logEpoch ?? "unknown",
        });
  }, [lease, snapshot?.logEpoch]);

  useEffect(() => {
    if (
      !sessionId ||
      !lease?.store ||
      !shouldAutoLoadIncompleteLeadingTurn(snapshot, state.loadingOlder)
    ) {
      return;
    }
    const firstRowId = snapshot?.rows.window[0]?.rowId;
    if (firstRowId === undefined) return;
    const cursorKey = `${sessionId}:${state.subscriptionId ?? "connecting"}:${firstRowId}`;
    if (autoLoadIncompleteTurnCursorRef.current === cursorKey) return;
    autoLoadIncompleteTurnCursorRef.current = cursorKey;

    // snapshotTailWindowRows 按 row 截尾，可能把一个长 turn 的 header/user
    // 留在窗口外。旧 UI 只在 scroll 事件到达顶边时 loadOlder；内容不足一屏或 scrollTop
    // 已经为 0 时不会再产生事件，于是只渲染 assistant，必须先下滚再上滚。检测到首 turn
    // 缺 header 后立即逐窗补齐；cursor 去重避免空 range 或失败时 effect 自旋。
    logger.debug("[v4-pane] 冷快照首 turn 不完整，自动补拉更早行", {
      firstRowId,
      sessionId,
      turnId: snapshot?.rows.window[0]?.turnId,
    });
    void lease.store.loadOlder();
  }, [lease, sessionId, snapshot, state.loadingOlder, state.subscriptionId]);

  // subscribe ACK 会先把 store 置 live，initial snapshot 稍后才到；只看
  // status 会在无投影窗口提前启用编辑器。正式 session 必须等首个 snapshot 才可输入。
  const connecting =
    sessionId !== null &&
    (snapshot === null || (state.status === "connecting" && !snapshot.runtimeInitialization));
  const errored = sessionId !== null && state.status === "error";
  // 重新订阅失败时仍显示原会话投影，底座提供只读提示和手动重连；首次打开失败没有历史可留。
  const retainAccessHistory = Boolean(
    accessNotice &&
      worktreeAvailable &&
      snapshot?.sessionId === sessionId &&
      !recoverWorkspace,
  );
  // runtime 不在线（崩溃后重连中或重连失败）时，旧快照里的运行项已经没有执行者：胶囊计时停在
  // 断开前、停止入口隐藏；重连后的 CLI 投影给出真正的终态。
  const runtimeOffline = sessionId !== null && snapshot !== null && !currentProjection;
  const runtimeExitNotice = useAgentRuntimeExitNotice({ workspacePath, workspaceIdentity });
  const runtimeExitBanner = runtimeExitNotice.exit ? (
    <AgentRuntimeExitBanner exit={runtimeExitNotice.exit} onDismiss={runtimeExitNotice.dismiss} />
  ) : null;
  // retry 的产品裁决属于行级权威投影。这里仅提供命令能力，入口是否展示
  // 完全读取 row.actions.canRetry，禁止再用 pane phase 形成第二套 guard。
  const retryActionsEnabled = runtimeReady && !readOnly && !selectionSideChat && Boolean(sessionId);
  // fork 可用性由行级 row.actions.canFork（CLI stable resolver 投影）与 session 锁
  // availability.fork（compact）共同裁决；pane 只在锁关闭时提供命令回调。
  const forkActionsEnabled =
    runtimeReady &&
    !readOnly &&
    !selectionSideChat &&
    Boolean(sessionId) &&
    snapshot?.availability.fork.allowed !== false;
  const forkToWorktreeSupport = useWorktreeSupport(
    workspacePath,
    workspaceIdentity,
    forkActionsEnabled && !compactForRemoteControl,
  );
  // 辅助对话复用主对话的注释能力：注释写入本 pane（子会话）自己的 composer，不再排除辅助对话。
  const selectionCommentSupported = useSelectionCommentSupport(
    workspacePath,
    workspaceIdentity,
    Boolean(sessionId) && !readOnly && !isMobileTextInputViewport,
  );
  // value 保持稳定引用，避免每次渲染让所有行组件的 memo 失效。
  const forkDestinationValue = useMemo(
    () => ({
      forkToWorktree: forkToWorktreeSupport.visible ? handleForkToWorktree : null,
      available: forkToWorktreeSupport.available,
      inWorktree: Boolean(sessionWorktreeRoot),
    }),
    [
      forkToWorktreeSupport.available,
      forkToWorktreeSupport.visible,
      handleForkToWorktree,
      sessionWorktreeRoot,
    ],
  );
  // editUserQuery 已由 command 层防御 latest real user query，并在 running
  // 提交时先 stop barrier 再 rewind/rerun；UI 不应再用 completed gate 把入口整轮隐藏。
  const editActionsEnabled = runtimeReady && !readOnly && !selectionSideChat && Boolean(sessionId);
  const isDraft = sessionId === null;
  // 滚动恢复必须使用与 sessionId 匹配的 lease projection。切换 session 的 render 与
  // passive effect 不在同一时刻，旧 lease 的 rows 若提前交给 timeline，会让新记忆按旧
  // 内容高度 clamp，后续目标 rows 到达时也无法区分这次临时落点。
  const timelineSnapshot =
    !isDraft && (lease === null || sessionLeaseReady) && snapshot?.sessionId === sessionId
      ? snapshot
      : null;
  const timelineRows = timelineSnapshot
    ? (state.editPresentation?.rows ?? timelineSnapshot.rows)
    : null;
  // worktree 创建视图盖在本会话上，直到时间线出现内容或订阅出错（docs/git/worktree.md §3.3）。
  const finishWorktreeHandoff = useZCodeSessionStore((store) => store.finishWorktreeHandoff);
  const timelineHasRows = (timelineRows?.totalCount ?? 0) > 0;
  useEffect(() => {
    if (sessionId && (timelineHasRows || errored))
      finishWorktreeHandoff(workspacePath, sessionId, workspaceIdentity);
  }, [
    errored,
    finishWorktreeHandoff,
    sessionId,
    timelineHasRows,
    workspaceIdentity,
    workspacePath,
  ]);
  // CLI V4 projection 是 running/count/manifest 的唯一权威；renderer 不再在 spawn
  // 事件后另发查询拼接第二份状态，避免并发 child 的 in-flight refresh 丢更新。
  const subagents = snapshot?.subagents ?? EMPTY_SUBAGENT_PROJECTION;
  useEffect(() => {
    const next = new Map(
      [...pendingSubagentStopsRef.current].filter(([, pending]) => {
        if (pending.sessionId !== sessionId) return false;
        if (subagents.revision <= pending.revision) return true;
        const row = subagents.running.find(
          (candidate) => candidate.childSessionId === pending.childSessionId,
        );
        return row && (!row.stopControl || row.stopControl.executionId === pending.executionId);
      }),
    );
    if (next.size === pendingSubagentStopsRef.current.size) return;
    pendingSubagentStopsRef.current = next;
    setPendingSubagentStops(next);
  }, [sessionId, subagents.revision, subagents.running]);
  const panelPendingSubagentStops = useMemo(
    () =>
      new Set(
        subagents.running.flatMap((row) => {
          const control = row.stopControl;
          return control &&
            sessionId &&
            pendingSubagentStops.has(
              JSON.stringify([sessionId, row.childSessionId, control.taskId, control.executionId]),
            )
            ? [JSON.stringify([control.taskId, control.executionId])]
            : [];
        }),
      ),
    [pendingSubagentStops, sessionId, subagents.running],
  );
  useEffect(() => {
    if (!sessionId || subagents.revision === 0 || !onSyncSubagentSessionTabs) return;
    onSyncSubagentSessionTabs({
      rootSessionId: rootSessionId ?? sessionId,
      parentSessionId: sessionId,
      validChildSessionIds: subagents.childSessionIds,
    });
  }, [
    onSyncSubagentSessionTabs,
    rootSessionId,
    sessionId,
    subagents.childSessionIds,
    subagents.revision,
  ]);
  useEffect(() => {
    if (!selectionSideChat || !sessionId) return;
    setSelectionSideChatBlocked(sessionId, Boolean(blockingInteractionId));
    return () => setSelectionSideChatBlocked(sessionId, false);
  }, [blockingInteractionId, selectionSideChat, sessionId]);
  const isOfficeMode = useIsOfficeMode();
  const controlLastError = snapshot?.control.lastError ?? null;
  const controlLastErrorKey = controlLastError
    ? createSessionErrorKey(snapshot?.sessionId ?? sessionId, controlLastError)
    : null;
  const projectedComposerError =
    controlLastError && controlLastErrorKey && !dismissedErrorKeys.includes(controlLastErrorKey)
      ? toComposerUiError(snapshot?.sessionId ?? sessionId, controlLastError)
      : null;
  // Bug 根因：当前显示哪条错误与「关闭」归谁曾在两处分别判断——渲染按「未关闭」状态取横幅，关闭处理却按
  // 原始状态分支；用户关掉模型失效横幅后，后续投影错误横幅的关闭按钮会一直落到已关闭的那条上而失效。
  // 这里把显示与关闭动作在同一处派生，两者不可能再分叉。
  const composerBanner = useMemo<{ error: ZCodeUiError; dismiss: () => void } | null>(() => {
    if (draftModelReadinessError) {
      return { error: draftModelReadinessError, dismiss: dismissDraftModelReadinessError };
    }
    if (sendSubmissionError) {
      return { error: sendSubmissionError, dismiss: () => setSendSubmissionError(null) };
    }
    // 会话模型已失效是当前最可操作的事实（解释了发送为何被禁用），先于历史投影错误显示。
    if (sessionModelUnavailable && sessionModelUnavailable.key !== dismissedModelUnavailableKey) {
      const { error, key } = sessionModelUnavailable;
      return { error, dismiss: () => setDismissedModelUnavailableKey(key) };
    }
    // Core 残余路径（子代理、目标续跑）产生的 provider_not_found / model_not_found 与上面的横幅是同一
    // 事实、同一文案；模型仍失效时不再重复显示，避免关掉一条又弹出一条相同提示。
    const projected =
      sessionModelUnavailable &&
      projectedComposerError &&
      isModelNotInRegistryError(projectedComposerError)
        ? null
        : projectedComposerError;
    if (!projected || !controlLastErrorKey) return null;
    const key = controlLastErrorKey;
    return {
      error: projected,
      // v4 control.lastError 是投影事实，单纯关闭 banner 不会改投影。
      // 这里只记录当前错误指纹，避免下一次 render 把同一条错误立刻重新顶回来；新错误 at/message 变化仍会显示。
      dismiss: () =>
        setDismissedErrorKeys((keys) => (keys.includes(key) ? keys : [...keys.slice(-19), key])),
    };
  }, [
    controlLastErrorKey,
    dismissDraftModelReadinessError,
    dismissedModelUnavailableKey,
    draftModelReadinessError,
    projectedComposerError,
    sendSubmissionError,
    sessionModelUnavailable,
  ]);
  const composerError = composerBanner?.error ?? null;
  useEffect(() => {
    setSendSubmissionError(null);
    setDismissedModelUnavailableKey(null);
  }, [sessionId]);
  const handleDismissComposerError = useCallback(() => composerBanner?.dismiss(), [composerBanner]);
  // 远端 workspace 的模型目录来自远端 Registry；本机配置保存后由 Provisioning 自动下发，
  // 因此缺模型横幅只切换措辞，配置/升级动作仍统一指向本机。
  const modelConfigTarget: ChatErrorBannerModelConfigTarget = isRemoteWorkspaceIdentity(
    workspaceIdentity ?? "",
  )
    ? "remote"
    : "local";
  const handleOpenModelSettings = useCallback(() => {
    setPendingSettingsSectionIntent("modelProvider");
    openSettingsTab();
  }, [openSettingsTab]);

  // 首发对账结束后 effectiveSessionId 会切到下一份预热会话。未知结果仍属进入时的
  // 草稿，不随预热切换消失，也不把旧输入交给新预热会话重放。
  const resolvedDraftEntry =
    resolvedDraftCommand && pendingAtEntry?.commandId === resolvedDraftCommand
      ? pendingCommandRegistry.findCommand(resolvedDraftCommand)
      : undefined;
  // 恢复线索按原工作区和草稿归属展示。首发命令不能从同工作区另一任务或项目接管导航。
  const matchesRecoveryWorkspace = useCallback((entry: (typeof recoverableCommands)[number]) => {
    if (resolvePendingCommandWorkspaceKey(entry) !== workspaceKey) return false;
    // 已归入正式会话的首发也必须留在原会话；只有未归属的 null 桶才按新建草稿 scope 匹配。
    if (entry.sessionId !== null) return entry.sessionId === effectiveSessionId;
    if (entry.replay.type !== "createSession" || sessionId !== null || recoveringDraft) return false;
    const context = entry.clientContext;
    if (context?.composer && composerScopeKey(context.composer.scope) !== composerScopeKey(newTaskComposerScope)) {
      return false;
    }
    return (context?.projectId ?? null) === newTaskComposerScope.projectId;
  }, [effectiveSessionId, newTaskComposerScope, recoveringDraft, sessionId, workspaceKey]);
  const scopedRecovery = recoverableCommands.filter(matchesRecoveryWorkspace);
  const recoverableCommand =
    resolvedDraftEntry?.recovery === "outcomeUnknown" &&
    !resolvedDraftEntry.recoveryDismissed &&
    resolvePendingCommandWorkspaceKey(resolvedDraftEntry) === workspaceKey &&
    resolvedDraftEntry.clientContext?.composer?.draftId === pendingAtEntry?.draftId
      ? resolvedDraftEntry
      : scopedRecovery.find((entry) => entry.recovery === "outcomeUnknown") ??
        scopedRecovery[0] ??
        null;
  const handleDismissPendingRecovery = useCallback(() => {
    if (!isCurrentPane() || !recoverableCommand ||
        pendingCommandRegistry.findCommand(recoverableCommand.commandId) !== recoverableCommand) return;
    pendingCommandRegistry.dismissRecovery(
      recoverableCommand.sessionId,
      recoverableCommand.commandId,
    );
  }, [isCurrentPane, recoverableCommand]);
  const canResendPending = Boolean(
    runtimeReady && !readOnly && recoverableCommand && isReplayableDiscard(recoverableCommand) &&
      (recoverableCommand.sessionId === null || currentProjection),
  );
  const handleResendPendingCommand = useCallback(() => {
    // 点击时复核原条目与实时订阅，不能在另一个 pane 已消费或运行时换代后丢掉重发线索。
    if (
      !canResendPending || !recoverableCommand || !canWriteSession() ||
      !matchesRecoveryWorkspace(recoverableCommand) ||
      (recoverableCommand.sessionId !== null &&
        recoverableCommand.sessionId !== (sessionId ?? prewarmBindingRef.current?.sessionId)) ||
      !pendingCommandRegistry.listRecoverable(recoverableCommand.sessionId).includes(recoverableCommand)
    ) return;
    const replay = pendingCommandRegistry.consumeReplay({
      sessionId: recoverableCommand.sessionId,
      commandId: recoverableCommand.commandId,
    });
    if (!replay) return;
    void dispatchCommand(
      replay.type,
      replay.payload,
      replay.sessionId,
      replay.baseRevision,
      undefined,
      undefined,
      replay.clientContext?.projectId,
      undefined,
      replay.clientContext?.taskGroupId,
    )
      .then((ack) => {
        if (!isCurrentPane()) return;
        // 未知副作用由新命令的账本横幅说明，不能再诱导重发；拒绝也不能静默吞掉。
        if (ack.reasonCode === PENDING_COMMAND_OUTCOME_UNKNOWN_REASON) return;
        if (ack.status !== "accepted" && ack.status !== "duplicate" && ack.status !== "noop") {
          toast(intl.formatMessage({ id: "chat.pendingCommand.resendFailed" }));
          return;
        }
        if (replay.type === "createSession" && ack.result?.type === "createSession" && ack.status !== "noop") {
          return handleDraftSessionCreated(
            ack.result.sessionId,
            replay.payload.firstInput ? ack.commandId : undefined,
            replay.clientContext?.taskGroupId,
          );
        }
      })
      .catch((error) => {
        logger.warn("[v4-pending-command] 用户确认重发失败", error);
        if (isCurrentPane()) toast(intl.formatMessage({ id: "chat.pendingCommand.resendFailed" }));
      });
  }, [
    canResendPending, canWriteSession, dispatchCommand, handleDraftSessionCreated, intl,
    isCurrentPane, matchesRecoveryWorkspace, recoverableCommand, sessionId,
  ]);
  const recoveryBanner = recoverableCommand ? (
    <PendingCommandRecoveryBanner
      entry={recoverableCommand}
      onResend={canResendPending ? handleResendPendingCommand : undefined}
      onDismiss={handleDismissPendingRecovery}
    />
  ) : null;

  // subagent 右侧 child tab 是观察视图；复用普通 SessionPane 时
  // 若仍创建 composer，会让用户误以为可以直接向 child session 继续输入。
  const statusCapsules = !isDraft ? (
    <ConversationStatusPanel
      latestFileChanges={snapshot?.latestFileChanges}
      fileChangesContext={rowContext}
      worktreeRoot={sessionWorktreeRoot}
      workspacePath={workspacePath}
      workspaceIdentity={workspaceIdentity}
      goal={selectionSideChat ? null : (snapshot?.goal ?? null)}
      plan={snapshot?.plan ?? null}
      backgroundWorks={snapshot?.backgroundWorks ?? []}
      runningSubagents={subagents.running}
      endedSubagents={subagents.ended}
      completedActivityCount={snapshot?.completedActivityCount}
      activitySummaryDismissed={snapshot?.activitySummaryDismissed}
      activityAvatarDismissed={snapshot?.activityAvatarDismissed}
      workflowRuns={snapshot?.workflowRuns?.runs ?? []}
      endedSubagentCount={subagents.endedTotal}
      rootSessionId={rootSessionId ?? sessionId ?? undefined}
      parentSessionId={sessionId ?? undefined}
      onPauseGoal={
        !readOnly && !selectionSideChat && snapshot?.availability.pauseGoal.allowed
          ? handlePauseGoal
          : undefined
      }
      onResumeGoal={
        !readOnly && !selectionSideChat && snapshot?.availability.resumeGoal.allowed
          ? handleResumeGoal
          : undefined
      }
      onOpenBackgroundBash={
        onOpenBackgroundBash && sessionId
          ? (work) =>
              onOpenBackgroundBash({
                workspacePath,
                workspaceIdentity: workspaceIdentity ?? undefined,
                remoteSessionId: remoteSessionId ?? undefined,
                rootSessionId: rootSessionId ?? sessionId,
                sessionId,
                workId: work.workId,
                title: work.title,
              })
          : undefined
      }
      onCancelBackgroundWork={readOnly || runtimeOffline ? undefined : handleCancelBackgroundWork}
      onStopSubagent={readOnly || runtimeOffline ? undefined : handleStopSubagent}
      timersPaused={runtimeOffline}
      pendingSubagentStops={panelPendingSubagentStops}
      onOpenSubagentSession={onOpenSubagentSession ? handleOpenSubagentSession : undefined}
      onOpenSubagentDirectory={
        onOpenSubagentDirectory && !compactForRemoteControl
          ? handleOpenSubagentDirectory
          : undefined
      }
      onOpenWorkflowRun={
        onOpenWorkflowRun && sessionId ? handleOpenWorkflowRunFromPanel : undefined
      }
      endedWorkflowRunCount={endedWorkflowRunCount}
      onOpenWorkflowRunDirectory={
        onOpenWorkflowRunDirectory && !compactForRemoteControl
          ? handleOpenWorkflowRunDirectoryFromPanel
          : undefined
      }
    />
  ) : null;

  const pendingGuideProjection = snapshot ? projectPendingGuideQueue(snapshot.queue) : null;
  // 子组件返回 null 不会让 React 元素变成假值；用同一可见队列控制内容和阻塞态外层留白。
  const visibleQueue = pendingGuideProjection?.visibleQueue ?? snapshot?.queue;
  const queueNode =
    sessionId && visibleQueue && visibleQueue.items.length > 0 ? (
      <ConversationQueuePanel
        key="conversation-queue"
        queue={visibleQueue}
        onDeleteItem={handleDeleteQueueItem}
        onEditItem={composerEdit.beginQueueItemEdit}
        pendingEditQueueItemId={composerEdit.pendingLockQueueItemId}
        editorId={composerEdit.editorId}
        activeEditQueueItemId={
          composerEdit.editSession?.target.kind === "queueItem"
            ? composerEdit.editSession.target.queueItemId
            : null
        }
        activeEditLockConfirmed={composerEdit.editSession?.lockConfirmed ?? false}
        onReleaseEditLock={composerEdit.releaseQueueItemEditLock}
        onFocusEditInComposer={composerEdit.requestEditFocus}
        onSendNow={handleSendQueuedNow}
        onMoveItem={handleReorderQueueItem}
        onResume={handleResumeQueue}
      />
    ) : null;
  const putSessionAttachment = useCallback<typeof attachmentPut>(
    async (params, options) => {
      // 附件可在转换文件、等待预热后才上传，插件和输入框必须复核同一目标。
      if (!effectiveSessionId || params.sessionId !== effectiveSessionId || !canWriteSession() ||
          (!sessionId && prewarmBindingRef.current?.sessionId !== effectiveSessionId)) {
        throw new Error("session.access.unavailable");
      }
      return attachmentPut(params, options);
    },
    [attachmentPut, canWriteSession, effectiveSessionId, sessionId],
  );
  const composerNode = readOnly ? null : (
    <ConversationComposer
      // 浮窗复用同一会话，只隐藏状态栏投影，不清理快照。
      statusContent={isFloatingPresentation ? null : statusCapsules}
      queueContent={blockingInteractionId ? null : queueNode}
      key="conversation-composer"
      // Snapshot 仍服务用量、路由与运行态；工具栏的 mode/model 只读下方 Composer Draft。
      snapshot={snapshot}
      inputPending={state.optimisticCommands.some((command) =>
        requiresAcceptedInputProjection(command.type),
      )}
      lifecycle={state.lifecycle}
      sessionId={sessionId}
      selectionCommentEnabled={selectionCommentSupported}
      // 草稿 taskId 仍为 null，但 prewarm 已经拥有独立 AgentRuntime。
      // 只给 Skill catalog 下发 effective id，避免 UI 扫到 prewarm runtime 尚未加载的新 Skill。
      skillCatalogSessionId={effectiveSessionId}
      pluginUiSessionId={effectiveSessionId}
      draftMode={isDraft}
      draftConfig={draftConfig}
      composerDraft={composerDraft}
      composerDraftScopeToken={composerDraftScopeToken}
      rootDraftScopeKey={composerScopeKey(newTaskComposerScope)}
      replaceComposerDraft={replaceComposerDraft}
      modelSelectionPending={modelSelectionPending}
      submissionReady={
        draftProjectReady &&
        composerSubmissionReady &&
        runtimeReady &&
        !recoveringDraft &&
        !modelSelectionPending
      }
      stageComposerContent={stageComposerContent}
      captureComposerContentLifecycleCommit={captureEditorExit}
      captureComposerSubmissionDraftTransaction={captureComposerSubmissionDraftTransaction}
      updateComposerContent={updateComposerContent}
      persistComposerContent={persistComposerContent}
      createSubmissionFromComposer={createSubmissionFromComposer}
      // 完整视图浮窗默认是一条输入框：草稿项目栏不进入浮窗，切到对话 tab 再选择项目。
      contextHeader={isDraft && !isFloatingPresentation ? draftComposerHeader : undefined}
      centered={isDraft}
      layout={isFloatingPresentation ? "inline" : "stacked"}
      workingDurationMs={
        floatingTurnRunning ? floatingLatestTurnSummary?.workDurationMs : undefined
      }
      blockingRequestId={blockingInteractionId}
      listenAddToChatEvents={focused}
      externalTextInsertRequest={focused && sessionId === null ? composerTextInsertRequest : null}
      onExternalTextInsertApplied={handleExternalTextInsertApplied}
      autoFocusEnabled={focused}
      disabled={
        connecting ||
        draftRuntimeRebuilding ||
        composerEdit.pendingLockQueueItemId !== null
      }
      workspacePath={workspacePath}
      workspaceIdentity={workspaceIdentity}
      worktreeCwd={sessionWorktreeRoot ? sessionCwd : undefined}
      remoteSessionId={remoteSessionId ?? undefined}
      modelSelectionView={modelSelectionDisplayView}
      modelSelectionState={modelSelectionRead.state}
      modelSelectionReload={modelSelectionRead.reload}
      attachmentSessionId={effectiveSessionId}
      attachmentPut={putSessionAttachment}
      onRuntimeRestart={onRuntimeRestart}
      onRuntimeLifecycle={onRuntimeLifecycle}
      provider={provider}
      canWriteSession={canWriteSession}
      onSendText={handleSendText}
      onDraftStateChange={handleComposerDraftStateChange}
      onTextChange={handleComposerTextChange}
      onSubmissionSettled={handleComposerSubmissionSettled}
      draftScopeId={composerEditScopeId}
      editFocusRequest={composerEdit.editSession?.focusRequest ?? 0}
      editSubmitRequest={composerEditSubmitRequest}
      editBar={
        composerEdit.editSession ? (
          <ComposerEditBar
            target={composerEdit.editSession.target}
            invalidReason={composerEdit.invalidReason}
            workspaceRewind={composerEdit.editSession.workspaceRewind}
            submitting={state.optimisticCommands.some(
              (command) => command.type === "editUserQuery" || command.type === "editQueueItem",
            )}
            rewindSelected={composerEdit.editSession.rewindSelected === true}
            onRewindChange={(rewindSelected) => {
              if (sessionId) {
                useComposerEditStore
                  .getState()
                  .update(composerEditSessionKey(workspaceKey, sessionId), { rewindSelected });
              }
            }}
            onCancel={composerEdit.cancelEdit}
          />
        ) : undefined
      }
      stopExecutionId={stopExecutionId}
      onStop={handleStopFromButton}
      onSelectModel={handleSelectModel}
      onSelectThought={handleSelectThought}
      onSwitchMode={handleSwitchMode}
      onRecoverCustomModelSelection={handleRecoverCustomModelSelection}
      error={composerError}
      onDismissError={handleDismissComposerError}
      onRetryInitialization={handleRetrySubscribe}
      onOpenModelSettings={handleOpenModelSettings}
      modelConfigTarget={modelConfigTarget}
      onOpenCodeViewer={onOpenCodeViewer}
      onOpenAttachmentPreview={onOpenAttachmentPreview ? handleOpenAttachmentPreview : undefined}
      suppressGoalCommands={selectionSideChat}
      appSlashCommands={appSlashCommands}
      onDropTargetControllerChange={handleDropTargetControllerChange}
    />
  );
  const sessionResidentNoticeCopy = useMemo<SessionResidentAccessNoticeCopy>(() => ({
    checking: intl.formatMessage({ id: "chat.sessionAccess.checking" }),
    readonly: intl.formatMessage({ id: "chat.sessionAccess.readonly" }),
    takingOver: intl.formatMessage({ id: "chat.sessionAccess.takingOver" }),
    failed: intl.formatMessage({ id: "chat.sessionAccess.failed" }),
    reconnecting: intl.formatMessage({ id: "chat.sessionAccess.reconnecting" }),
    disconnected: intl.formatMessage({ id: "chat.sessionAccess.disconnected" }),
    unavailable: intl.formatMessage({ id: "chat.sessionAccess.unavailable" }),
    viewOnly: intl.formatMessage({ id: "chat.sessionAccess.viewOnly" }),
    ownerBusy: intl.formatMessage({ id: "chat.sessionAccess.ownerBusy" }),
    backgroundRunning: intl.formatMessage({ id: "chat.sessionAccess.backgroundRunning" }),
    takeover: intl.formatMessage({ id: "chat.sessionAccess.takeover" }),
    reconnect: intl.formatMessage({ id: "workspaceSidebar.reconnect" }),
  }), [intl]);
  const sessionResidentAccessView = accessNotice && worktreeAvailable && (
    !workspaceReadOnly || accessNotice === "disconnected" || accessNotice === "reconnecting"
  ) ? resolveSessionResidentAccessView({
    ...(accessNotice === "readonly" || accessNotice === "unavailable"
      ? { role: accessNotice }
      : { role: null, transition: accessNotice }),
    ownerBusy,
    isDesktop: isDesktop && !compactForRemoteControl,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    selectionSideChat,
    workspaceReadOnly,
    worktreeAvailable,
    sessionId,
    readonlyLeaseActive: Boolean(takeoverSession && sessionLeaseReady),
    // 修复原因（2026-12-27）：后台提示只读取当前 live projection，断线旧画面不能证明仍在运行。
    projection: currentProjection && snapshot ? {
      sessionId: snapshot.sessionId,
      status: state.status,
      projectionReady: currentProjection,
      lifecycleState: state.lifecycle?.state,
      backgroundWorks: snapshot.backgroundWorks,
    } : null,
  }) : null;
  // 目录失效仍禁止输入；将宿主已有原因放回原输入区，不在 pane 内探测或恢复目录。
  const conversationBottomDockContent = readOnly ? (
    <>
      {!isFloatingPresentation ? (
        <ComposerStatusRow key={sessionId}>{statusCapsules}</ComposerStatusRow>
      ) : null}
      {accessNotice ? runtimeExitBanner : null}
      {recoverableCommand?.recovery === "outcomeUnknown" ? recoveryBanner : null}
      {readOnlyReason ? (
        <div
          role="status"
          data-testid="v4-workspace-readonly-notice"
          className="w-full min-w-0 break-words rounded-xl border border-border bg-surface px-4 py-3 text-ui-base text-foreground-subtle"
        >
          {readOnlyReason}
        </div>
      ) : null}
      {sessionResidentAccessView ? (
        <SessionResidentAccessNotice
          view={sessionResidentAccessView}
          copy={sessionResidentNoticeCopy}
          onTakeover={
            takeoverSession && currentProjection && !selectionSideChat
              ? async () => {
                  // 同一订阅可以留在其他分屏或 keep-warm 中。旧按钮不能替已切走的 pane 申请写权。
                  if (!sessionResidentAccessView.canTakeover || !isCurrentPane() || !lease || !sessionId) return;
                  const live = lease.store.getState();
                  if (live.status !== "live" || !live.projectionReady ||
                      live.subscriptionId !== state.subscriptionId || live.snapshot?.sessionId !== sessionId ||
                      live.snapshot.logEpoch !== snapshot?.logEpoch) return;
                  // 接管被拒由访问 hook 保持 failed 和原流；成功也必须等新订阅，不能乐观解锁。
                  await takeoverSession();
                }
              : undefined
          }
          onReconnect={handleRetrySubscribe}
        />
      ) : null}
    </>
  ) : (
    <>
      {runtimeExitBanner}
      {recoveryBanner}
      {/* Bugfix: v4 权限/问答等待态只是 runtime 的阻塞交互，必须和 composer
          共享 timeline bottom dock；渲染在 SessionPane 外层会脱离主列宽度并挤占下半屏。 */}
      {effectiveSessionId &&
      !readOnly &&
      remoteAvailable &&
      state.status === "live" &&
      state.projectionReady === true &&
      state.subscriptionId &&
      lease?.sessionId === effectiveSessionId &&
      snapshot?.sessionId === effectiveSessionId ? (
        <V4InteractionDialogs
          key={JSON.stringify([workspaceKey, remoteSessionId, effectiveSessionId, state.subscriptionId, snapshot.logEpoch])}
          store={lease.store}
          subscriptionId={state.subscriptionId}
          canWriteSession={canWriteSession}
          refreshSessionAccess={refreshSessionAccess}
          resolveRecentScope={resolveRecentScope}
          sessionId={effectiveSessionId}
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
          remoteSessionId={remoteSessionId ?? undefined}
          provider={provider}
          snapshot={snapshot}
          onPlanInteractionAccepted={
            compactForRemoteControl ? handleMobilePlanInteractionAccepted : undefined
          }
        />
      ) : null}
      {/* 阻塞交互只隐藏编辑器；队列是已接纳输入，必须仍可管理。
          独立展示时抵消队列衔接输入框的负边距，不改变原命令或数据归属。 */}
      {blockingInteractionId && queueNode ? <div className="pb-7">{queueNode}</div> : null}
      {composerNode}
      {composerEdit.editSession?.conflictPreview ? (
        <ConversationFileRewindDialog
          variant="editConflict"
          open
          onOpenChange={handleComposerEditConflictOpenChange}
          preview={composerEdit.editSession.conflictPreview}
          previewLoading={false}
          applying={false}
          error={null}
          onApply={() => {}}
          onConversationOnly={handleComposerEditConflictConversationOnly}
        />
      ) : null}
      {/* 办公模式显示主动任务推荐；编程模式保留原有小型场景入口。 */}
      {/* 完整视图浮窗只露出输入框，草稿推荐提示不进入浮窗。 */}
      {isDraft &&
      !isFloatingPresentation &&
      (!isOfficeMode || sharedSettings?.proactiveSuggestionsEnabled === true) ? (
        <ConversationDraftSuggestedPromptsContainer
          className={isOfficeMode ? "mt-4" : "mt-6"}
          proactive={isOfficeMode}
          onOpenAutomations={
            onOpenAutomationsMain && !compactForRemoteControl
              ? (automationTab) => onOpenAutomationsMain(undefined, automationTab)
              : undefined
          }
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
          remoteSessionId={remoteSessionId ?? undefined}
        />
      ) : null}
    </>
  );
  // 插件图片与草稿附件共用有效 session，首发提升不迁移附件。
  const pluginUiUploadAttachment = useCallback(
    async (input: { fileName: string; mime: string; dataBase64: string }) => {
      if (!effectiveSessionId) throw new Error("Plugin UI attachments need a writable session");
      const { ref } = await putSessionAttachment({ sessionId: effectiveSessionId, ...input });
      const padding = input.dataBase64.endsWith("==") ? 2 : input.dataBase64.endsWith("=") ? 1 : 0;
      return {
        ref,
        fileName: input.fileName,
        mime: input.mime,
        bytes: Math.floor((input.dataBase64.length * 3) / 4) - padding,
      };
    },
    [putSessionAttachment, effectiveSessionId],
  );
  // 分享浮窗不再替换输入区，保持 Composer 与对话滚动位置稳定。
  const conversationBottomDock = conversationBottomDockContent ? (
    <ConversationBottomDockTransition mode="chat">
      {conversationBottomDockContent}
    </ConversationBottomDockTransition>
  ) : null;

  const { agents: presentationAgents } = useSubagents(
    workspacePath,
    ZCODE_AGENT_PROVIDER,
    workspaceIdentity,
  );
  const agentPresentationCapabilities = useMemo(
    () => createAgentPresentationCapabilities(presentationAgents),
    [presentationAgents],
  );

  const paneContent = (
    <PluginUiSessionProvider
      workspacePath={workspacePath}
      workspaceIdentity={workspaceIdentity}
      remoteSessionId={remoteSessionId}
      sessionId={pluginUiRuntimeReady ? effectiveSessionId : null}
      readOnly={readOnly || !pluginUiRuntimeReady || (sessionId === null && !focused)}
      sendText={dispatchSendText}
      uploadAttachment={pluginUiUploadAttachment}
      projectionStore={pluginUiRuntimeReady ? lease?.store : null}
    >
      <div
        ref={paneRef}
        // 窗口级快捷键按此标记路由到所在对话区域（isKeyboardEventForPane）
        data-session-pane-root=""
        data-testid={testId(TID_V4_SESSION_PANE, paneId)}
        data-session-id={sessionId ?? "draft"}
        data-session-lifecycle={state.lifecycle?.state}
        data-session-generation={state.lifecycle?.generation}
        data-projection-seq={snapshot?.seq ?? ""}
        // 旧面板移除后，诊断仍应读取当前会话投影，不能回退到可能滞后的侧栏摘要。
        data-goal-status={snapshot?.goal?.status}
        data-goal-objective={snapshot?.goal?.objective}
        data-running-subagent-ids={subagents.running.map((item) => item.childSessionId).join(",")}
        data-running-subagent-work-ids={(snapshot?.backgroundWorks ?? [])
          .filter((work) => work.kind === "subagent" && work.status === "running")
          .map((work) => work.childSessionId ?? work.workId)
          .join(",")}
        data-v4-conversation-drop-target="true"
        onDragOver={effectiveDropTargetController?.onDragOver}
        onDragLeave={effectiveDropTargetController?.onDragLeave}
        onDrop={effectiveDropTargetController?.onDrop}
        className={cn(
          "relative flex h-full min-h-0 flex-col",
          compactForRemoteControl && "min-w-0",
        )}
      >
        {effectiveDropTargetController?.active ? (
          <div className="pointer-events-none absolute inset-0 z-50 flex items-center justify-center bg-accent/55 backdrop-blur-sm">
            <div className="flex items-center gap-2 rounded-full border border-border bg-accent px-4 py-2 text-ui-base text-foreground shadow-sm">
              <Hand className="size-4 text-foreground" />
              <span>
                {intl.formatMessage({
                  id:
                    effectiveDropTargetController.kind === "workspace"
                      ? "chat.composer.workspaceFileDragHint"
                      : "chat.attachments.dragHint",
                })}
              </span>
            </div>
          </div>
        ) : null}
        <ConversationHeader
          title={snapshot?.meta.title ?? ""}
          onClosePane={onClosePane}
          workspaceBadge={workspaceBadge}
        />

        <div
          className={cn(
            "@container/conversation relative flex min-h-0 flex-1 flex-col",
            compactForRemoteControl && "min-w-0",
          )}
        >
          {readOnly && controlLastError ? (
            <div
              role="alert"
              data-testid="v4-subagent-readonly-error"
              className="mx-4 mt-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-hover)] px-3 py-2 text-ui-base text-[var(--color-danger)]"
            >
              {controlLastError.message}
            </div>
          ) : null}

          {errored && remoteAvailable && !retainAccessHistory ? (
            <>
              <SessionSubscriptionErrorPanel
                error={
                  ownerUnavailable
                    ? intl.formatMessage({ id: "chat.sessionAccess.disconnected" })
                    : state.lastError
                      ? formatConversationSubscriptionError(intl, state.lastError)
                      : intl.formatMessage({ id: "chat.error.connectionLost" })
                }
                sessionId={sessionId}
                workspacePath={workspacePath}
                onReconnect={handleRetrySubscribe}
                reconnectLabel={
                  recoverWorkspace ? intl.formatMessage({ id: "taskList.recoverWorkspace" }) : undefined
                }
              />
              {/* 错误面板替换了时间线和它的底部区域；原因横幅要跟过来，否则重连失败时说明就没了。
                  仍放在窗格底部：顶部右侧是浮动的状态胶囊，会盖住横幅的关闭按钮。 */}
              {runtimeExitBanner ? (
                <div className="mx-auto w-full max-w-2xl shrink-0 px-4">{runtimeExitBanner}</div>
              ) : null}
            </>
          ) : (
            <SessionPluginReferenceIconBoundary
              enabled={pluginReferenceIconsEnabled}
              remoteSessionId={remoteSessionId}
              sessionId={sessionId}
              workspaceIdentity={workspaceIdentity}
              workspacePath={workspacePath}
            >
              <BotGroupDeliveryProvider
                taskId={sessionId}
                workspacePath={workspacePath}
                workspaceIdentity={workspaceIdentity}
              >
                <ForkDestinationContext.Provider value={forkDestinationValue}>
                  <ConversationTimeline
                    compactForRemoteControl={compactForRemoteControl}
                    scrollToBottomActionRef={timelineScrollToBottomRef}
                    scrollToQueryActionRef={timelineScrollToQueryRef}
                    rows={timelineRows?.window ?? []}
                    pendingGuides={timelineSnapshot ? pendingGuideProjection?.pendingGuides : []}
                    apiRetry={timelineSnapshot?.control.apiRetry ?? null}
                    totalCount={timelineRows?.totalCount ?? 0}
                    sessionKey={sessionId ?? "draft"}
                    scrollMemoryKey={timelineScrollMemoryKey}
                    rowContext={rowContext}
                    onFork={forkActionsEnabled ? handleFork : undefined}
                    onRetry={retryActionsEnabled ? handleRetry : undefined}
                    onFeedbackChange={
                      !readOnly && !selectionSideChat && sessionId
                        ? handleAssistantFeedback
                        : undefined
                    }
                    onEdit={editActionsEnabled ? composerEdit.beginUserQueryEdit : undefined}
                    canLoadOlder={
                      !state.editPresentation && timelineSnapshot
                        ? hasOlderRows(timelineSnapshot)
                        : false
                    }
                    loadingOlder={timelineSnapshot ? state.loadingOlder : false}
                    onLoadOlder={handleLoadOlder}
                    onLoadAllOlder={state.editPresentation ? undefined : handleLoadAllOlder}
                    turnNavigatorDirectoryRevision={state.turnNavigatorDirectoryRevision}
                    bottomDock={conversationBottomDock}
                    emptyState={
                      !remoteAvailable ? (
                        <div className="p-6 text-center text-ui-base text-foreground-subtle">
                          {intl.formatMessage({ id: "remote.conversation.placeholder" })}
                        </div>
                      ) : isDraft ? (
                        <div data-testid={TID_CHAT_EMPTY} className="w-full">
                          <ConversationDraftEmptyState
                            compactForRemoteControl={compactForRemoteControl}
                          />
                        </div>
                      ) : null
                    }
                    // 浮窗形态只露出底部输入区，空会话也必须贴底，不能居中。
                    centerEmptyStateWithDock={isDraft && !isFloatingPresentation}
                    floatingComposerDock={isFloatingPresentation}
                    onComposerDockHeightChange={
                      isFloatingPresentation && focused
                        ? panePresentation.reportComposerDockHeight
                        : undefined
                    }
                    onLatestTurnSummaryChange={
                      isFloatingPresentation && focused
                        ? handleFloatingLatestTurnSummaryChange
                        : undefined
                    }
                    compactEmptyStateWithDock={compactForRemoteControl}
                    conversationFindQuery={!isDraft && focused ? conversationFindQuery : ""}
                    conversationFindActiveIndex={
                      !isDraft && focused ? conversationFindActiveIndex : -1
                    }
                    conversationFindNavigationRequestId={
                      !isDraft && focused ? conversationFindNavigationRequestId : 0
                    }
                    onConversationFindMatchStateChange={
                      !isDraft && focused ? onConversationFindMatchStateChange : undefined
                    }
                    searchResultHighlightRequest={isDraft ? null : searchResultHighlightRequest}
                    onSearchResultHighlightDone={onSearchResultHighlightDone}
                    sessionPhase={isDraft ? undefined : snapshot?.control.phase}
                    selectionActions={
                      // 辅助对话（selection side chat）复用主对话同一套选区注释：
                      // handleAddSelectionToCurrentTask 按本 pane 的 sessionId（即子会话）写入，
                      // 注释自然进辅助对话自己的 composer。辅助对话里不提供“再开辅助对话”。
                      // enabled 由 focused（侧栏可见且为激活 tab）与阻塞态决定，收起侧栏、切 tab、
                      // 出现阻塞都走同一条 enabled 变 false 路径，关闭浮层并丢弃未保存输入。
                      !isDraft && sessionId && !readOnly && !isMobileTextInputViewport
                        ? {
                            enabled: focused && !blockingInteractionId,
                            commentEnabled: selectionCommentSupported,
                            annotationWorkspaceKey: workspaceKey,
                            onAddToCurrentTask: handleAddSelectionToCurrentTask,
                            ...(selectionSideChat
                              ? {}
                              : {
                                  sideActionDisabled: selectionSideActionBlocked,
                                  onAskInSideChat: handleOpenSelectionSideConversation,
                                }),
                          }
                        : undefined
                    }
                  />
                </ForkDestinationContext.Provider>
              </BotGroupDeliveryProvider>
            </SessionPluginReferenceIconBoundary>
          )}
        </div>
      </div>
    </PluginUiSessionProvider>
  );
  return (
    <ToolPresentationCapabilitiesProvider value={agentPresentationCapabilities}>
      {paneContent}
    </ToolPresentationCapabilitiesProvider>
  );
}

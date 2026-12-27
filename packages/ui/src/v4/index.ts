// UI 侧 v4 数据层（M3 m3-ui-core，docs/v4-refactor/06-ui）。
// 纯新增：与旧 store/zcodeSessionStore* 并存，删除发生在竖切可用后（11-deletion-plan 波次 1）。
export {
  conversationTopic,
  type ConversationTransport,
} from "@/v4/transport.js";
export {
  ConversationProjectionStore,
  type ConversationStoreState,
  type ConversationStoreStatus,
  type OptimisticCommand,
} from "@/v4/conversationProjectionStore.js";
export {
  SessionDataLayer,
  type SessionDataLayerOptions,
  type SessionLease,
} from "@/v4/sessionDataLayer.js";
export {
  createAgentConversationTransport,
  type AgentConversationTransportTarget,
} from "@/v4/agentConversationTransport.js";
// ── sessions-index 读路径（列表活性/detail 数据源；持久行来自 tasks-index）──
export {
  applySessionsIndexFrame,
  SessionsIndexStore,
  EMPTY_SESSIONS_INDEX_STATE,
  type SessionsIndexState,
  type SessionsIndexStoreStatus,
} from "@/v4/sessionsIndexStore.js";
export {
  createAgentSessionsIndexTransport,
  type AgentSessionsIndexTransportTarget,
  type SessionsIndexTransport,
} from "@/v4/agentSessionsIndexTransport.js";
export {
  useSessionsIndex,
  type UseSessionsIndexResult,
} from "@/v4/useSessionsIndex.js";
export {
  LOCAL_SESSIONS_INDEX_ENDPOINT,
  acquireSessionsIndex,
  buildSessionsIndexEntryKey,
  releaseSessionsIndex,
  sessionsIndexRegistrySize,
  type SessionsIndexAgentService,
  type SessionsIndexScope,
} from "@/v4/sessionsIndexRegistry.js";
export {
  createCommandEnvelope,
  getV4ClientId,
  uuidv7,
} from "@/v4/commandFactory.js";
export {
  V4ConversationProvider,
  V4PaneConversationProvider,
  useV4Conversation,
  type V4ConversationContextValue,
  type V4PaneConversationProviderProps,
} from "@/v4/V4ConversationContext.js";
export { useConversationProjection } from "@/v4/useConversationProjection.js";
export { ConversationRowView } from "@/v4/ConversationRowView.js";
export { ConversationTimeline } from "@/v4/ConversationTimeline.js";
export { ConversationComposer } from "@/v4/ConversationComposer.js";
export { SessionPane, type SessionPaneProps } from "@/v4/SessionPane.js";
export { V4ChatPane, type V4ChatPaneProps } from "@/v4/V4ChatPane.js";
// ── 分屏二期：Layout/Focus 两层（二叉分割树）+ workspace 工作台宿主 ──
export {
  bindPaneSession,
  canAddPane,
  closePane,
  confirmRestoredPaneSession,
  countPanes,
  effectiveFocusedPaneId,
  focusPane,
  INITIAL_PANE_LAYOUT,
  leafPaneIds,
  MAX_WORKBENCH_PANES,
  openSessionInNewPane,
  paneWorkspaceKey,
  setSplitNodeRatio,
  splitPaneAt,
  usePaneLayoutStore,
  V4_LEGACY_SPLIT_PANE_ID,
  V4_PRIMARY_PANE_ID,
  type PaneBinding,
  type PaneLayoutNode,
  type PaneLayoutSnapshot,
  type PaneLayoutStore,
  type PaneWorkspaceScope,
  type SplitDirection,
} from "@/v4/paneLayoutStore.js";
export {
  acquireWorkspaceConnection,
  buildWorkspaceConnectionKey,
  LOCAL_WORKSPACE_CONNECTION_ENDPOINT,
  WORKSPACE_CONNECTION_KEEP_WARM_MS,
  workspaceConnectionRegistrySize,
  type WorkspaceConnectionAgentService,
  type WorkspaceConnectionLease,
  type WorkspaceConnectionScope,
} from "@/v4/workspaceConnectionRegistry.js";
export {
  V4WorkspaceChatArea,
  type V4WorkspaceChatAreaProps,
} from "@/v4/V4WorkspaceChatArea.js";
export { V4InteractionDialogs } from "@/v4/V4InteractionDialogs.js";
export {
  pendingPermissionToLegacyRequest,
  pendingUserInputToViewModel,
  type V4UserInputViewModel,
} from "@/v4/pendingInteractionAdapter.js";

// Composer 的公开入口只转出既有 owner 的命令与投影，不在 barrel 中创建第二份草稿状态。
export {
  V4_DRAFT_SCOPE_ROOT,
  bindPendingTaskDraft,
  clearV4ComposerDraft,
  clearV4ComposerDraftTaskGroup,
  completePendingTaskDraft,
  composerScopeKey,
  ensurePendingTaskDraft,
  getV4ComposerDraftStorageKey,
  markPendingTaskDraftCommand,
  persistV4ComposerDraft,
  readComposerWorkspaceScope,
  readPendingTaskDraft,
  readV4ComposerDraft,
  releasePendingTaskDraftCommand,
  rememberComposerWorkspaceScope,
  resolveComposerScope,
} from "./composer/composerDraftStore.js";
export type {
  ComposerScope,
  PendingTaskDraft,
  V4ComposerDraft,
} from "./composer/composerDraftStore.js";
export {
  SESSION_MODEL_UNAVAILABLE_ERROR_CODE,
  createComposerSubmissionConfig,
  resolveSessionModelUnavailable,
} from "./composer/composerSubmissionConfig.js";
export type {
  ComposerSubmissionConfig,
  SessionModelUnavailable,
} from "./composer/composerSubmissionConfig.js";
export {
  countComposerPromptContexts,
  parseComposerPromptContexts,
  serializeComposerPromptContexts,
} from "./composer/composerPromptContexts.js";
export type { ComposerPromptContexts } from "./composer/composerPromptContexts.js";

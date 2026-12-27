import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { SessionLease } from "@/v4/sessionDataLayer.js";
import {
  type ZCodeElicitationRequest,
  type ZCodePermissionOption,
  type ZCodeProvider,
} from "@zcode/shared";
import { captureRecentOrder } from "@/lib/composerRecent.js";
import type { ComposerScope } from "@/v4/composer/composerDraftStore.js";
import {
  commandPayloadSchemas,
  committedPermissionGrantMode,
  permissionGrantMode,
  type CommandEnvelope,
  type ConversationSnapshot,
  type PendingInteraction,
  type WorkspaceHookReviewCommandTarget,
} from "@zcode/shared/zcode-protocol-v4";
import { ElicitationDialog } from "@/ElicitationDialog.js";
import { PermissionDialog } from "@/PermissionDialog.js";
import { workflowSessionModelOf } from "@/components/workflow-timeline/workflowRunSettings.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { usePendingInteractionTaskNotifications } from "@/hooks/useTaskNotifications.js";
import { logger } from "@/logger.js";
import { useZCodeStoreWithDefault } from "@/store/StoreProvider.js";
import { useWorkspaceHookReviewStore } from "@/store/workspaceHookReviewStore.js";
import {
  getTaskUiState,
  getWorkspaceState,
  useZCodeSessionStore,
} from "@/store/zcodeSessionStore.js";
import type { ElicitationFormDraft } from "@/store/zcodeSessionStoreTypes.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { pendingCommandRegistry, PENDING_COMMAND_OUTCOME_UNKNOWN_REASON } from "@/v4/pendingCommandRegistry.js";
import {
  createInteractionAutoResolutionIntentTracker,
  sendInteractionAutoResolutionSnooze,
} from "@/v4/interactionAutoResolutionCommand.js";
export {
  createInteractionAutoResolutionIntentTracker,
  type InteractionAutoResolutionIntentTracker,
} from "@/v4/interactionAutoResolutionCommand.js";
import {
  pendingPermissionToLegacyRequest,
  pendingUserInputToElicitationRequest,
  pendingUserInputToViewModel,
} from "@/v4/pendingInteractionAdapter.js";
import { V4UserInputDialog } from "@/v4/V4UserInputDialog.js";
import { PluginInstallCard } from "@/v4/PluginInstallCard.js";
import { useV4Conversation } from "@/v4/V4ConversationContext.js";

export interface V4InteractionDialogsProps {
  sessionId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  provider?: ZCodeProvider;
  snapshot: ConversationSnapshot | null;
  store: SessionLease["store"];
  subscriptionId: string;
  canWriteSession: () => boolean;
  refreshSessionAccess?: () => Promise<void>;
  onCommandSettled?: (commandId: string) => void;
  resolveRecentScope: (sessionId: string) => Promise<ComposerScope>;
  onPlanInteractionAccepted?: (interactionId: string) => void;
}

// 同一订阅在分屏中共享；这里只去重正在提交的操作，不保留答案、命令或待执行任务。
const respondingByOwner = new WeakMap<object, Set<string>>();

// 修复原因（2026-12-27）：审核命令 payload 在 schema 解析后才能获得具体 target 字段；先按命令分支收窄，
// 禁止把 safeParse 的 unknown 结果直接当作带 interaction/task/review 字段的对象。
function matchesWorkspaceHookScope(
  target: { sessionId: string; workspaceIdentity: string; remoteSessionId?: string },
  live: ConversationSnapshot,
  workspaceKey: string,
  remoteSessionId?: string,
): boolean {
  return target.sessionId === live.sessionId && target.workspaceIdentity === workspaceKey &&
    target.remoteSessionId === remoteSessionId;
}

function matchesReviewFlowTarget(
  target: WorkspaceHookReviewCommandTarget,
  live: ConversationSnapshot,
  workspaceKey: string,
  remoteSessionId: string | undefined,
  reviewItemIds: readonly string[],
): boolean {
  if (!matchesWorkspaceHookScope(target, live, workspaceKey, remoteSessionId)) return false;
  const request = live.pendingInteractions.find((item) => item.kind === "workspaceHookReview" &&
    item.interactionId === target.interactionId)?.payload;
  if (request?.kind !== "workspaceHookReview" || request.interactionId !== target.interactionId ||
      request.sessionId !== target.sessionId || request.workspaceIdentity !== workspaceKey ||
      request.remoteSessionId !== remoteSessionId || request.taskId !== target.taskId ||
      request.runId !== target.runId || request.bundleDigest !== target.bundleDigest ||
      request.reviewFlowId !== target.reviewFlowId || request.generation !== target.generation) return false;
  return reviewItemIds.every((id) => request.items.some((item) => item.reviewItemId === id));
}

function matchesHookTarget(
  envelope: CommandEnvelope,
  live: ConversationSnapshot,
  workspaceKey: string,
  remoteSessionId?: string,
): boolean {
  const { type, payload } = envelope;
  switch (type) {
    case "requestWorkspaceHookReview": {
      const parsed = commandPayloadSchemas[type].safeParse(payload);
      return parsed.success && matchesWorkspaceHookScope(parsed.data, live, workspaceKey, remoteSessionId);
    }
    case "respondWorkspaceHookReview": {
      const parsed = commandPayloadSchemas[type].safeParse(payload);
      return parsed.success && matchesReviewFlowTarget(
        parsed.data,
        live,
        workspaceKey,
        remoteSessionId,
        parsed.data.decision.reviewItemIds,
      );
    }
    case "toggleWorkspaceHookReviewItem": {
      const parsed = commandPayloadSchemas[type].safeParse(payload);
      return parsed.success && matchesReviewFlowTarget(
        parsed.data,
        live,
        workspaceKey,
        remoteSessionId,
        [parsed.data.reviewItemId],
      );
    }
    case "revokeWorkspaceHookTrust": {
      const parsed = commandPayloadSchemas[type].safeParse(payload);
      if (!parsed.success) return false;
      if ("reviewFlowId" in parsed.data) {
        return matchesReviewFlowTarget(
          parsed.data,
          live,
          workspaceKey,
          remoteSessionId,
          parsed.data.reviewItemIds,
        );
      }
      return matchesWorkspaceHookScope(parsed.data, live, workspaceKey, remoteSessionId);
    }
    default:
      return false;
  }
}

function isDialogInteraction(interaction: PendingInteraction): boolean {
  return interaction.payload.kind === "permission" ||
    interaction.payload.kind === "userInput" || interaction.payload.kind === "pluginInstall";
}

export function getCurrentSessionInteractionSnapshot(
  sessionId: string,
  snapshot: ConversationSnapshot | null,
): ConversationSnapshot | null {
  return snapshot?.sessionId === sessionId ? snapshot : null;
}

export function resolveV4ElicitationRequest(
  projected: ZCodeElicitationRequest | null,
  botProgress: ZCodeElicitationRequest | null,
): ZCodeElicitationRequest | null {
  // Bugfix：V4 snapshot 只保留原始阻塞请求，Bot 代答后的逐题进度必须覆盖同一 request 的投影。
  if (projected && botProgress?.taskId === projected.taskId && botProgress?.requestId === projected.requestId) {
    return botProgress;
  }
  return projected;
}

export function buildV4ElicitationProgressKey(request: ZCodeElicitationRequest): string {
  return `${request.requestId}:${request.currentQuestionIndex ?? 0}:${JSON.stringify(request.answerDrafts ?? {})}`;
}

/**
 * 竖切：把 projection.pendingInteractions 接到 PermissionDialog / userInput 弹窗。
 * ChatView 删除后若无此组件，带 tool 权限的会话会永久阻塞。
 */
export function V4InteractionDialogs({
  sessionId,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  provider,
  snapshot,
  store,
  subscriptionId,
  canWriteSession,
  refreshSessionAccess,
  onCommandSettled: notifySettled,
  onPlanInteractionAccepted,
  resolveRecentScope,
}: V4InteractionDialogsProps) {
  const { sendCommand: send } = useV4Conversation();
  const logEpoch = snapshot?.logEpoch;
  const owner = store.projectionOwner;
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  // 重挂可能复用同一 store、subId 和 epoch，只有原订阅 ACK 身份能隔离旧回调。
  const binding = useMemo(
    () => ({ owner, store, subscriptionId, sessionId, logEpoch, send, canWriteSession, workspaceKey, remoteSessionId }),
    [owner, store, subscriptionId, sessionId, logEpoch, send, canWriteSession, workspaceKey, remoteSessionId],
  );
  const active = useRef<typeof binding | null>(null);
  useLayoutEffect(() => {
    active.current = binding;
    return () => { active.current = null; };
  }, [binding]);
  const readCurrent = useCallback(() => {
    if (active.current !== binding || !binding.owner || binding.store.projectionOwner !== binding.owner ||
        !binding.canWriteSession()) return null;
    const live = binding.store.getState();
    return live.status === "live" && live.projectionReady === true &&
      live.subscriptionId === binding.subscriptionId &&
      live.snapshot?.sessionId === binding.sessionId && live.snapshot.logEpoch === binding.logEpoch
      ? live.snapshot : null;
  }, [binding]);
  // Settings 与自动暂停也会在 finally 调用此回调。旧订阅不能替新视图结束等待。
  const onCommandSettled = useCallback((commandId: string) => {
    if (readCurrent()) notifySettled?.(commandId);
  }, [notifySettled, readCurrent]);
  const sendCommand = useCallback(async (envelope: CommandEnvelope) => {
    const live = readCurrent();
    const payload = envelope.payload;
    const id = payload && typeof payload === "object" && "interactionId" in payload
      ? payload.interactionId : undefined;
    const dialog = envelope.type === "resolveInteraction" || envelope.type === "snoozeInteractionAutoResolution";
    if (!live || envelope.sessionId !== live.sessionId || (dialog
        ? typeof id !== "string" || live.pendingInteractions.find(isDialogInteraction)?.interactionId !== id
        : !matchesHookTarget(envelope, live, binding.workspaceKey, binding.remoteSessionId))) {
      // Settings 的 Hook 审核也会保存此回调；未上行的命令不能进入断线对账。
      pendingCommandRegistry.rejectCommand(envelope.sessionId, envelope.commandId);
      throw new Error("session.interaction.stale");
    }
    // Settings 也可能并发提交同一目标。只记录在途目标，不在账本里保存审核内容。
    const hookKey = dialog ? null : JSON.stringify([envelope.type, envelope.payload]);
    const hookFlights = binding.owner && hookKey ? respondingByOwner.get(binding.owner) ?? new Set<string>() : null;
    if (hookFlights && hookKey && binding.owner) {
      if (hookFlights.has(hookKey)) {
        pendingCommandRegistry.rejectCommand(envelope.sessionId, envelope.commandId);
        throw new Error("session.interaction.pending");
      }
      hookFlights.add(hookKey);
      respondingByOwner.set(binding.owner, hookFlights);
    }
    try {
      if (!dialog) pendingCommandRegistry.bindInteractionWorkspace(envelope, { workspacePath, workspaceIdentity });
      const ack = await binding.send(envelope);
      if (!readCurrent()) throw new Error("session.interaction.stale");
      if (ack.status === "rejected" || ack.status === "failed") void refreshSessionAccess?.();
      return ack;
    } catch (error) {
      if (readCurrent()) void refreshSessionAccess?.();
      throw error;
    } finally {
      if (hookKey) hookFlights?.delete(hookKey);
    }
  }, [binding, readCurrent, refreshSessionAccess, workspaceIdentity, workspacePath]);
  const connectWorkspaceHookCommands = useWorkspaceHookReviewStore((state) => state.connect);
  const disconnectWorkspaceHookCommands = useWorkspaceHookReviewStore((state) => state.disconnect);
  const upsertWorkspaceHookReview = useWorkspaceHookReviewStore((state) => state.upsert);
  const clearWorkspaceHookReview = useWorkspaceHookReviewStore((state) => state.clear);
  const platform = useOptionalPlatform();
  const { intl } = useZCodeIntl();
  // task 切换时 sessionId 会先更新，旧 task snapshot 可能再保留一帧。
  // 若直接使用旧 snapshot，会把当前 task 的 renderer-local 问答草稿误判为过期并清理。
  const currentSnapshot = getCurrentSessionInteractionSnapshot(sessionId, snapshot);
  // 工作流确认窗里「会话模型」那一项的名字（与 run 卡「配置」弹层同一个来源）。
  const workflowSessionModel = useMemo(
    () => workflowSessionModelOf(currentSnapshot?.config),
    [currentSnapshot?.config],
  );
  // Bug 根因：workspaceHookReview 是 Settings/Hooks 处理的特殊交互，不能由通用 Dialog 渲染；
  // 但它可以和 permission/userInput 共存，固定读取 [0] 会遮挡后续真正需要弹窗的交互。
  // 这里只选择本组件可渲染的首个交互，同时保留 permission/userInput 的队列顺序。
  const pending = currentSnapshot?.pendingInteractions.find(isDialogInteraction) ?? null;
  const requestKey = JSON.stringify([
    store.subscriptionGeneration, pending?.interactionId, pending?.kind, pending?.createdAt, pending?.anchorRowId,
  ]);
  const [unknownRequest, setUnknownRequest] = useState<string | null>(null);
  const canRespond = useCallback((interactionId: string) => {
    if (!pending || pending.interactionId !== interactionId || unknownRequest === requestKey) return false;
    const current = readCurrent()?.pendingInteractions.find(isDialogInteraction);
    return current?.interactionId === interactionId && current.kind === pending.kind &&
      current.payload.kind === pending.payload.kind && current.createdAt === pending.createdAt &&
      current.anchorRowId === pending.anchorRowId;
  }, [pending, readCurrent, requestKey, unknownRequest]);
  const workspaceHookReview = currentSnapshot?.pendingInteractions.find(
    (interaction) => interaction.payload.kind === "workspaceHookReview",
  );
  const notificationEnabled = useZCodeStoreWithDefault((state) => state.notificationEnabled, true);
  const botElicitationProgress = useZCodeSessionStore(
    (state) =>
      getTaskUiState(getWorkspaceState(state, workspacePath, workspaceIdentity), sessionId)
        .elicitationRequest,
  );
  const localElicitationDraft = useZCodeSessionStore((state) => {
    if (!pending || pending.payload.kind !== "userInput") return undefined;
    return getTaskUiState(getWorkspaceState(state, workspacePath, workspaceIdentity), sessionId)
      .elicitationFormDraftsByRequestId[pending.interactionId];
  });
  usePendingInteractionTaskNotifications({
    snapshot: currentSnapshot,
    enabled: notificationEnabled,
    platform,
    formatMessage: intl.formatMessage,
  });
  useEffect(() => {
    if (!readCurrent()) return;
    connectWorkspaceHookCommands(sessionId, {
      sessionId,
      workspacePath,
      workspaceIdentity,
      remoteSessionId,
      sendCommand,
      onCommandSettled,
    });
    return () => disconnectWorkspaceHookCommands(sessionId, sendCommand);
  }, [
    connectWorkspaceHookCommands,
    disconnectWorkspaceHookCommands,
    onCommandSettled,
    readCurrent,
    sendCommand,
    sessionId,
    workspaceIdentity,
    remoteSessionId,
    workspacePath,
  ]);
  useEffect(() => {
    const live = readCurrent();
    const hooks = useWorkspaceHookReviewStore.getState();
    if (!live || live.pendingInteractions !== currentSnapshot?.pendingInteractions ||
        hooks.commandBindings[sessionId]?.sendCommand !== sendCommand) return;
    if (!workspaceHookReview || workspaceHookReview.payload.kind !== "workspaceHookReview") {
      if (hooks.bindings[sessionId]?.sendCommand === sendCommand) clearWorkspaceHookReview(sessionId);
      return;
    }
    const request = workspaceHookReview.payload;
    if (request.workspaceIdentity !== workspaceKey || request.sessionId !== sessionId ||
        request.remoteSessionId !== remoteSessionId || request.interactionId !== workspaceHookReview.interactionId) return;
    upsertWorkspaceHookReview(sessionId, {
      request,
      workspacePath,
      sendCommand,
      onCommandSettled,
    });
    // 软门禁：不再强制跳转 Settings/Hooks。
    // 用户通过 WorkspaceHookPendingIndicator 的 [去审核] 按钮主动打开 Hooks 设置。
  }, [
    clearWorkspaceHookReview,
    currentSnapshot?.pendingInteractions,
    onCommandSettled,
    readCurrent,
    remoteSessionId,
    sendCommand,
    sessionId,
    upsertWorkspaceHookReview,
    workspaceHookReview,
    workspaceKey,
    workspacePath,
  ]);
  // 连续两次请求即便同号也不能共用首次交互意图；迟到的失败只释放旧 tracker。
  const autoResolution = useMemo(() => ({
    requestKey,
    tracker: createInteractionAutoResolutionIntentTracker(),
    logged: false,
  }), [requestKey]);
  const [permissionResponse, setPermissionResponse] = useState<{
    requestKey: string;
    pending: boolean;
    failed: boolean;
    committedMode?: "guarded" | "yolo";
  } | null>(null);
  const permissionResponseFlight = useRef<string | null>(null);

  const resolveInteraction = useCallback(
    async (
      interactionId: string,
      answer: {
        optionId?: string;
        freeText?: string;
        action?: "accept" | "decline" | "cancel";
        content?: Record<string, unknown>;
      },
    ) => {
      if (!owner || !canRespond(interactionId)) {
        return { accepted: false, ackStatus: "stale", committedMode: undefined };
      }
      const responding = respondingByOwner.get(owner) ?? new Set<string>();
      if (responding.has(requestKey)) {
        return { accepted: false, ackStatus: "pending", committedMode: undefined };
      }
      const envelope = createCommandEnvelope({
        type: "resolveInteraction",
        sessionId,
        payload: { interactionId, answer },
      });
      responding.add(requestKey);
      respondingByOwner.set(owner, responding);
      // 权限/freeText/content 不落盘；registry 只持摘要，用于 ACK 丢失后的 query 对账。
      try {
        const mode = permissionGrantMode(answer.optionId);
        const order = mode ? captureRecentOrder() : undefined;
        // 普通回答也会丢 ACK；摘要缺工作区就不能在重挂后按原 Host 对账。
        pendingCommandRegistry.record(
          envelope,
          { workspace: { workspacePath, workspaceIdentity } },
          mode && order !== undefined
            ? async () => ({ order, mode, scope: await resolveRecentScope(sessionId) })
            : undefined,
        );
        const ack = await sendCommand(envelope);
        pendingCommandRegistry.applyAck(envelope, ack);
        // ACK 允许晚于本请求的清场帧；若同名请求已被替换，则不能清理后继表单。
        const live = readCurrent();
        const replacement = live?.pendingInteractions.find((item) => item.interactionId === interactionId);
        if (!live || (replacement && !canRespond(interactionId))) {
          return { accepted: false, ackStatus: "stale", committedMode: undefined };
        }
        if (ack.status === "failed" && ack.reasonCode === PENDING_COMMAND_OUTCOME_UNKNOWN_REASON) {
          // 权威端不能确认是否已经执行。仅显示核实横幅，不在弹窗上给出“失败，请重试”。
          setUnknownRequest(requestKey);
          return { accepted: false, ackStatus: "outcomeUnknown", committedMode: undefined };
        }
        const accepted =
          ack.status === "accepted" || ack.status === "duplicate" || ack.status === "noop";
        if (!accepted) {
          logger.warn("[v4-interaction] resolveInteraction 被拒绝", {
            interactionId,
            status: ack.status,
            reasonCode: ack.reasonCode,
          });
        }
        return {
          accepted,
          ackStatus: ack.status,
          committedMode:
            mode && ack.status === "failed"
              ? committedPermissionGrantMode(ack.reasonCode)
              : undefined,
        };
      } catch (error) {
        if (!canRespond(interactionId)) {
          return { accepted: false, ackStatus: "stale", committedMode: undefined };
        }
        logger.error("[v4-interaction] resolveInteraction 失败", { interactionId, error });
        return { accepted: false, ackStatus: "failed", committedMode: undefined };
      } finally {
        responding.delete(requestKey);
        onCommandSettled(envelope.commandId);
      }
    },
    [
      canRespond,
      onCommandSettled,
      owner,
      readCurrent,
      requestKey,
      sendCommand,
      sessionId,
      resolveRecentScope,
      workspaceIdentity,
      workspacePath,
    ],
  );

  const snoozeAutoResolution = useCallback(
    async (interactionId: string) => {
      if (!canRespond(interactionId)) return false;
      return sendInteractionAutoResolutionSnooze({
        sessionId,
        interactionId,
        sendCommand,
        source: "dialog",
        onCommandSettled,
      });
    },
    [canRespond, onCommandSettled, sendCommand, sessionId],
  );

  const persistElicitationDraft = useCallback(
    (requestId: string, draft: ElicitationFormDraft) => {
      if (!canRespond(requestId)) return;
      useZCodeSessionStore
        .getState()
        .setTaskElicitationFormDraft(workspacePath, sessionId, requestId, draft, workspaceIdentity);
    },
    [canRespond, sessionId, workspaceIdentity, workspacePath],
  );

  const removeElicitationDraft = useCallback(
    (requestId: string) => {
      useZCodeSessionStore
        .getState()
        .removeTaskElicitationFormDraft(workspacePath, sessionId, requestId, workspaceIdentity);
    },
    [sessionId, workspaceIdentity, workspacePath],
  );

  useEffect(() => {
    if (!currentSnapshot || readCurrent()?.pendingInteractions !== currentSnapshot.pendingInteractions) return;
    const activeRequestIds = new Set(
      currentSnapshot.pendingInteractions
        .filter((interaction) => interaction.payload.kind === "userInput")
        .map((interaction) => interaction.interactionId),
    );
    const taskUiState = getTaskUiState(
      getWorkspaceState(useZCodeSessionStore.getState(), workspacePath, workspaceIdentity),
      sessionId,
    );
    for (const requestId of Object.keys(taskUiState.elicitationFormDraftsByRequestId)) {
      if (!activeRequestIds.has(requestId)) {
        // 请求可能在 task 不可见期间被另一端回答或自动结束；回到该 task 后以
        // snapshot 的 pendingInteractions 为权威清理过期 renderer 草稿。
        removeElicitationDraft(requestId);
      }
    }
  }, [currentSnapshot, readCurrent, removeElicitationDraft, sessionId, workspaceIdentity, workspacePath]);

  const sendSnoozeOnce = useCallback(
    async (interactionId: string, autoResolutionReady: boolean) => {
      // 首个 userInput 与 autoResolution durable event 可能相邻两帧到达。只有原请求仍
      // 可写时才消费操作意图；换代或同号后继不能继承用户在旧请求上做过的操作。
      if (!autoResolutionReady || !canRespond(interactionId)) return false;
      if (!autoResolution.tracker.consumeSnooze(interactionId, autoResolutionReady)) return true;
      const accepted = await snoozeAutoResolution(interactionId);
      if (!accepted) autoResolution.tracker.releaseSnooze(interactionId);
      return accepted;
    },
    [autoResolution, canRespond, snoozeAutoResolution],
  );

  const pendingId = pending?.interactionId;
  const autoResolutionReady = Boolean(pending?.autoResolution);
  useEffect(() => {
    // PermissionRequested 可能先投出 userInput，紧接着 autoResolution durable event 才到。
    // 用户若在这两帧之间完成首个分题操作，先记本地意图，registry 就绪后立即补发一次。
    if (pendingId) void sendSnoozeOnce(pendingId, autoResolutionReady);
  }, [autoResolutionReady, pendingId, sendSnoozeOnce]);

  if (!pending || unknownRequest === requestKey) {
    return null;
  }

  // workspaceHookReview 只能由 Settings/Hooks 行内 Trust 处理；绝不降级成通用 Dialog。
  if (pending.payload.kind === "workspaceHookReview") {
    return null;
  }
  if (pending.payload.kind === "pluginInstall") {
    return (
      <PluginInstallCard
        key={requestKey}
        request={pending.payload}
        onRespond={(optionId) =>
          resolveInteraction(pending.interactionId, { optionId }).then(({ accepted }) => accepted)
        }
      />
    );
  }

  if (pending.payload.kind === "permission") {
    const response = permissionResponse?.requestKey === requestKey ? permissionResponse : null;
    const request = pendingPermissionToLegacyRequest(sessionId, {
      ...pending,
      payload: pending.payload,
    });
    return (
      // 连续 permission 会复用输入框焦点状态，按 interaction 重建。
      <PermissionDialog
        key={requestKey}
        request={request}
        permissionMode={currentSnapshot?.config?.mode}
        modeSwitch={pending.payload.modeSwitch}
        workspacePath={workspacePath}
        {...(workspaceIdentity === undefined ? {} : { workspaceIdentity })}
        {...(remoteSessionId === undefined ? {} : { remoteSessionId })}
        {...(workflowSessionModel === undefined ? {} : { workflowSessionModel })}
        provider={provider}
        responding={response?.pending}
        committedMode={response?.committedMode}
        responseError={
          response?.failed
            ? response.committedMode
              ? intl.formatMessage(
                  { id: "chat.permission.retryCommittedMode" },
                  { mode: intl.formatMessage({ id: `mode.label.glm.${response.committedMode}` }) },
                )
              : intl.formatMessage({ id: "chat.permission.responseFailed" })
            : undefined
        }
        onRespond={(requestId, option: ZCodePermissionOption, feedback, content) => {
          if (!canRespond(requestId) || permissionResponseFlight.current === requestKey) return;
          const interactionId = pending.interactionId;
          permissionResponseFlight.current = requestKey;
          setPermissionResponse({
            requestKey,
            pending: true,
            failed: false,
            committedMode: response?.committedMode,
          });
          // content：工作流确认窗里改过的设置，只在放行应答上（docs/dynamic-workflow/launch.md
          // 「Adjusting the settings in the window」）。
          void resolveInteraction(interactionId, {
            optionId: option.optionId,
            ...(feedback ? { freeText: feedback } : {}),
            ...(content === undefined ? {} : { content }),
          }).then(({ accepted, committedMode, ackStatus }) => {
            if (permissionResponseFlight.current !== requestKey) return;
            permissionResponseFlight.current = null;
            if (!canRespond(interactionId) || ackStatus === "stale" || ackStatus === "outcomeUnknown") return;
            setPermissionResponse({
              requestKey,
              pending: false,
              failed: !accepted && ackStatus !== "pending",
              committedMode: committedMode ?? response?.committedMode,
            });
          });
        }}
      />
    );
  }

  const projectedElicitationRequest = pendingUserInputToElicitationRequest(sessionId, {
    ...pending,
    payload: pending.payload,
  });
  const elicitationRequest = resolveV4ElicitationRequest(
    projectedElicitationRequest,
    botElicitationProgress,
  );
  if (elicitationRequest) {
    const isExitPlanMode = pending.payload.toolName?.trim().toLowerCase() === "exitplanmode";
    const isAskUserQuestion =
      pending.payload.toolName?.trim().toLowerCase() === "askuserquestion" ||
      pending.autoResolution !== undefined;
    return (
      <ElicitationDialog
        key={`${requestKey}:${buildV4ElicitationProgressKey(elicitationRequest)}`}
        request={elicitationRequest}
        initialFormDraft={
          botElicitationProgress?.requestId === elicitationRequest.requestId
            ? undefined
            : localElicitationDraft
        }
        onFormDraftChange={persistElicitationDraft}
        autoResolution={isAskUserQuestion ? pending.autoResolution : undefined}
        onFirstInteraction={
          isAskUserQuestion
            ? (source) => {
                if (!canRespond(pending.interactionId)) return false;
                if (!autoResolution.logged) {
                  autoResolution.logged = true;
                  logger.debug("[v4-interaction] AskUserQuestion 请求暂停自动结束", {
                    interactionId: pending.interactionId,
                    source,
                  });
                }
                autoResolution.tracker.markInteracted(pending.interactionId);
                return sendSnoozeOnce(pending.interactionId, Boolean(pending.autoResolution));
              }
            : undefined
        }
        onRespond={(requestId, action, content) => {
          if (!canRespond(requestId)) return;
          void resolveInteraction(pending.interactionId, {
            action,
            ...(content ? { content } : {}),
          }).then(({ accepted }) => {
            if (!accepted || !canRespond(pending.interactionId)) return;
            removeElicitationDraft(pending.interactionId);
            if (isExitPlanMode) {
              // Plan 回执 ACK 与 replayable pending 清场是两条异步路径。
              // 这里只上报已接受的 Plan interaction，由手机 pane 在仍读到旧权威状态时触发恢复。
              onPlanInteractionAccepted?.(pending.interactionId);
            }
          });
        }}
      />
    );
  }

  const model = pendingUserInputToViewModel({
    ...pending,
    payload: pending.payload,
  });
  return (
    <V4UserInputDialog
      key={requestKey}
      model={model}
      onSubmit={(answer) => {
        void resolveInteraction(pending.interactionId, answer);
      }}
    />
  );
}

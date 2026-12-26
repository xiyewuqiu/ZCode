// 本地桌面 attachment 的 agentService 包装：
// - 正常本地会话仍直连 Host 自己的真实 agentService；
// - 其他窗口拥有的会话通过 sessionResidentBridge 申请只读 lease，订阅帧/只读查询转发到 owner Host；
// - 只读租约会话的写命令/写方法一律拒绝（不发送输入、不审批、不写设置、不上传附件）；
// - UI 既有 ConversationTransport / SessionDataLayer 不需要第二套投影或事件类型。
import type { Event } from "@zcode/rpc";
import type { IZCodeAgentService } from "@zcode/services";
import { readTrustedZCodeAgentV4Connection } from "@zcode/services/node";
import type { SessionLifecycleSnapshot } from "@zcode/shared";
import type {
  SessionResidentSubscribeOptions,
  SessionResidentWorkspaceTarget,
} from "@zcode/shared/session-resident";
import type {
  SessionResidentBridge,
  SessionResidentBridgeReadMethod,
} from "./sessionResidentBridge.js";
import {
  createSessionResidentOwnerRevokedError,
  createSessionResidentReadonlyError,
  isSessionResidentOwnerUnavailableError,
  stripTrustedCarrier,
} from "./sessionResidentHostUtils.js";

function targetOf(params: unknown): SessionResidentWorkspaceTarget | null {
  if (typeof params !== "object" || params === null) return null;
  const record = params as { workspacePath?: unknown; workspaceIdentity?: unknown };
  if (typeof record.workspacePath !== "string" || record.workspacePath.length === 0) return null;
  return {
    workspacePath: record.workspacePath,
    ...(typeof record.workspaceIdentity === "string" && record.workspaceIdentity.length > 0
      ? { workspaceIdentity: record.workspaceIdentity }
      : {}),
  };
}

function sessionIdOf(params: unknown): string | null {
  if (typeof params !== "object" || params === null) return null;
  const value = (params as { sessionId?: unknown }).sessionId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function sanitizeParams(params: unknown): Record<string, unknown> {
  if (typeof params !== "object" || params === null) return {};
  return stripTrustedCarrier(params as Record<string, unknown>);
}

function subscribeOptionsOf(params: unknown): SessionResidentSubscribeOptions {
  const record =
    typeof params === "object" && params !== null
      ? (params as {
          base?: SessionResidentSubscribeOptions["base"];
          visibility?: SessionResidentSubscribeOptions["visibility"];
          retryInitialization?: string;
        })
      : {};
  const trusted = readTrustedZCodeAgentV4Connection(params);
  return {
    ...(record.base ? { base: record.base } : {}),
    ...(record.visibility ? { visibility: record.visibility } : {}),
    ...(record.retryInitialization
      ? { retryInitialization: record.retryInitialization }
      : {}),
    ...(trusted?.workflowRunDeltas === true ? { workflowRunDeltas: true } : {}),
    ...(trusted?.pluginDiscoveryUi === true ? { pluginDiscoveryUi: true } : {}),
    ...(trusted?.historyFirst === true ? { historyFirst: true } : {}),
  };
}

function mergeEvents<T>(left: Event<T>, right: Event<T>): Event<T> {
  return (listener) => {
    const leftDisposable = left(listener);
    const rightDisposable = right(listener);
    return {
      dispose() {
        leftDisposable.dispose();
        rightDisposable.dispose();
      },
    };
  };
}

export function createSessionResidentAgentService(
  base: IZCodeAgentService,
  bridge: SessionResidentBridge,
): IZCodeAgentService {
  const readonlySubscriptionIds = new Set<string>();
  const releasedReadonlySubscriptionIds = new Set<string>();
  const localSubscriptionIds = new Set<string>();

  const assertWritable = (params: unknown, sessionId: string | null | undefined): void => {
    const target = targetOf(params);
    if (!target || !sessionId) return;
    if (bridge.isReadonlySession(target, sessionId)) {
      throw createSessionResidentReadonlyError(sessionId);
    }
    // 写所有权被新 owner 接管后，旧 owner 必须失败关闭，避免双写/旧视图继续提交。
    if (bridge.isOwnerRevoked(target, sessionId)) {
      throw createSessionResidentOwnerRevokedError(sessionId);
    }
  };

  const forwardReadOrLocal = async <T>(
    method: SessionResidentBridgeReadMethod,
    params: unknown,
    sessionId: string | null,
    fallback: () => Promise<T>,
  ): Promise<T> => {
    const target = targetOf(params);
    if (target && sessionId && bridge.isReadonlySession(target, sessionId)) {
      const outcome = await bridge.read({
        ...target,
        sessionId,
        method,
        params: sanitizeParams(params),
      });
      if (outcome.route === "remote") {
        return outcome.result as T;
      }
    }
    return fallback();
  };

  const subscribeConversationV4: IZCodeAgentService["subscribeConversationV4"] = async (
    params,
  ) => {
    const target = targetOf(params);
    if (!target) {
      return base.subscribeConversationV4(params);
    }
    const outcome = await bridge.acquire({
      ...target,
      sessionId: params.sessionId,
      options: subscribeOptionsOf(params),
    });
    if (outcome.mode === "readonly") {
      readonlySubscriptionIds.add(outcome.result.ack.subscriptionId);
      return outcome.result;
    }
    try {
      const result = await base.subscribeConversationV4(params);
      localSubscriptionIds.add(result.ack.subscriptionId);
      bridge.noteLocalOwner(target, params.sessionId);
      return result;
    } catch (error) {
      bridge.releaseLocalOwnerIfNotAnnounced(target, params.sessionId);
      throw error;
    }
  };

  const unsubscribeConversationV4: IZCodeAgentService["unsubscribeConversationV4"] = async (
    params,
  ) => {
    if (readonlySubscriptionIds.delete(params.subscriptionId)) {
      releasedReadonlySubscriptionIds.add(params.subscriptionId);
      await bridge.release(params.subscriptionId);
      return;
    }
    // 已退订的只读订阅再次 unsubscribe 是 no-op；不能落到本地 base 误退同 id 订阅。
    if (releasedReadonlySubscriptionIds.has(params.subscriptionId)) return;
    await base.unsubscribeConversationV4(params);
    localSubscriptionIds.delete(params.subscriptionId);
  };

  const resyncConversationV4: IZCodeAgentService["resyncConversationV4"] = async (params) => {
    if (readonlySubscriptionIds.has(params.subscriptionId)) {
      return bridge.resync(params.subscriptionId, {
        base: params.base,
        ...(params.forceSnapshot !== undefined ? { forceSnapshot: params.forceSnapshot } : {}),
      });
    }
    return base.resyncConversationV4(params);
  };

  const getSessionLifecycle: IZCodeAgentService["getSessionLifecycle"] = async (params) => {
    const target = targetOf(params);
    if (!target) return base.getSessionLifecycle(params);
    const cachedUnavailable = bridge.isReadonlySession(target, params.sessionId)
      ? bridge.getUnavailableLifecycle(target, params.sessionId)
      : null;
    if (cachedUnavailable) return cachedUnavailable;
    try {
      const outcome = await bridge.read({
        ...target,
        sessionId: params.sessionId,
        method: "getSessionLifecycle",
        params: sanitizeParams(params),
      });
      if (outcome.route === "remote") {
        return outcome.result as SessionLifecycleSnapshot | null;
      }
    } catch (error) {
      if (isSessionResidentOwnerUnavailableError(error)) {
        return bridge.recordOwnerUnavailable(target, params.sessionId, "read-owner-unavailable");
      }
      throw error;
    }
    return base.getSessionLifecycle(params);
  };

  const onDynamicSessionLifecycle: IZCodeAgentService["onDynamicSessionLifecycle"] = (params) => {
    const baseEvent = base.onDynamicSessionLifecycle(params);
    const target = targetOf(params);
    return target
      ? mergeEvents(baseEvent, bridge.onReadonlyLifecycle(target))
      : baseEvent;
  };

  const onDynamicConversationFrame: IZCodeAgentService["onDynamicConversationFrame"] = (
    params,
  ) => {
    const baseEvent = base.onDynamicConversationFrame(params);
    const target = targetOf(params);
    return target ? mergeEvents(baseEvent, bridge.onReadonlyFrame(target)) : baseEvent;
  };

  const sendConversationCommandV4: IZCodeAgentService["sendConversationCommandV4"] = async (
    params,
  ) => {
    const envelope = params.envelope;
    const payloadSessionId =
      envelope.type === "createSession" &&
      typeof (envelope.payload as { sessionId?: unknown } | null)?.sessionId === "string"
        ? ((envelope.payload as { sessionId: string }).sessionId ?? null)
        : null;
    const sessionId = envelope.sessionId ?? payloadSessionId;
    assertWritable(params, sessionId);
    const ack = await base.sendConversationCommandV4(params);
    // 会话被显式删除后立即上报 main 清理常驻归属与持久化条目，避免已删除会话在重启后复活。
    if (
      envelope.type === "deleteSession" &&
      sessionId &&
      ack.status !== "rejected" &&
      ack.status !== "failed" &&
      ack.status !== "stale"
    ) {
      const target = targetOf(params) ?? targetOf(envelope.workspace);
      if (target) bridge.reportOwnerUnavailable(target, sessionId, "session-deleted");
    }
    return ack;
  };

  const closeSession: IZCodeAgentService["closeSession"] = async (params) => {
    assertWritable(params, params.sessionId);
    const closed = await base.closeSession(params);
    if (closed) {
      const target = targetOf(params);
      if (target) bridge.reportOwnerUnavailable(target, params.sessionId, "session-closed");
    }
    return closed;
  };

  const queryConversationCommandsV4: IZCodeAgentService["queryConversationCommandsV4"] = async (
    params,
  ) => {
    const target = targetOf(params);
    const readonlySessionId =
      target &&
      params.commands
        .map((command) => (command as { sessionId?: string | null }).sessionId ?? null)
        .find(
          (sessionId): sessionId is string =>
            typeof sessionId === "string" && bridge.isReadonlySession(target, sessionId),
        );
    return forwardReadOrLocal(
      "queryConversationCommandsV4",
      params,
      readonlySessionId ?? null,
      () => base.queryConversationCommandsV4(params),
    );
  };

  const setConnectionFlowStateV4: IZCodeAgentService["setConnectionFlowStateV4"] = async (
    params,
  ) => {
    const target = targetOf(params);
    // attachment 只有只读 lease 时不为背压状态启动 Host B 的本地 CLI；
    // 存在本地 owner 订阅时仍走本地原逻辑。
    if (
      target &&
      localSubscriptionIds.size === 0 &&
      bridge.hasReadonlyLeaseForWorkspace(target)
    ) {
      return;
    }
    await base.setConnectionFlowStateV4(params);
  };

  const guardSessionWrite = <P, R>(
    baseMethod: (params: P) => Promise<R>,
  ): ((params: P) => Promise<R>) => {
    return async (params: P) => {
      assertWritable(params, sessionIdOf(params));
      return baseMethod(params);
    };
  };

  const overrides: Partial<IZCodeAgentService> = {
    subscribeConversationV4,
    unsubscribeConversationV4,
    resyncConversationV4,
    getSessionLifecycle,
    onDynamicSessionLifecycle,
    onDynamicConversationFrame,
    sendConversationCommandV4,
    queryConversationCommandsV4,
    setConnectionFlowStateV4,

    // ── 写边界：只读 lease 上的会话禁止输入/审批/设置/关闭/运行时控制/附件上传 ──
    attachmentBeginV4: guardSessionWrite(base.attachmentBeginV4.bind(base)),
    attachmentChunkV4: guardSessionWrite(base.attachmentChunkV4.bind(base)),
    attachmentCommitV4: guardSessionWrite(base.attachmentCommitV4.bind(base)),
    attachmentAbortV4: guardSessionWrite(base.attachmentAbortV4.bind(base)),
    sendPrompt: guardSessionWrite(base.sendPrompt.bind(base)),
    compactSession: guardSessionWrite(base.compactSession.bind(base)),
    goalSession: guardSessionWrite(base.goalSession.bind(base)),
    closeSession,
    setModel: guardSessionWrite(base.setModel.bind(base)),
    setThoughtLevel: guardSessionWrite(base.setThoughtLevel.bind(base)),
    setMode: guardSessionWrite(base.setMode.bind(base)),
    ensureSessionReady: guardSessionWrite(base.ensureSessionReady.bind(base)),
    stopSessionRuntime: guardSessionWrite(base.stopSessionRuntime.bind(base)),
    restartSessionRuntime: guardSessionWrite(base.restartSessionRuntime.bind(base)),

    // ── 只读查询：只读会话转发到 owner Host，其余保持本地原路径 ──
    conversationRowsRangeV4: (params) =>
      forwardReadOrLocal("conversationRowsRangeV4", params, sessionIdOf(params), () =>
        base.conversationRowsRangeV4(params),
      ),
    conversationPlansV4: (params) =>
      forwardReadOrLocal("conversationPlansV4", params, sessionIdOf(params), () =>
        base.conversationPlansV4(params),
      ),
    conversationFileChangesV4: (params) =>
      forwardReadOrLocal("conversationFileChangesV4", params, sessionIdOf(params), () =>
        base.conversationFileChangesV4(params),
      ),
    conversationFileRewindPreviewV4: (params) =>
      forwardReadOrLocal(
        "conversationFileRewindPreviewV4",
        params,
        sessionIdOf(params),
        () => base.conversationFileRewindPreviewV4(params),
      ),
    conversationWorkflowRunEventsV4: (params) =>
      forwardReadOrLocal(
        "conversationWorkflowRunEventsV4",
        params,
        sessionIdOf(params),
        () => base.conversationWorkflowRunEventsV4(params),
      ),
    conversationWorkflowRunsV4: (params) =>
      forwardReadOrLocal("conversationWorkflowRunsV4", params, sessionIdOf(params), () =>
        base.conversationWorkflowRunsV4(params),
      ),
    conversationWorkflowRunArtifactsV4: (params) =>
      forwardReadOrLocal(
        "conversationWorkflowRunArtifactsV4",
        params,
        sessionIdOf(params),
        () => base.conversationWorkflowRunArtifactsV4(params),
      ),
    conversationWorkflowRunArtifactDataV4: (params) =>
      forwardReadOrLocal(
        "conversationWorkflowRunArtifactDataV4",
        params,
        sessionIdOf(params),
        () => base.conversationWorkflowRunArtifactDataV4(params),
      ),
    conversationWorkflowRunArtifactReadV4: (params) =>
      forwardReadOrLocal(
        "conversationWorkflowRunArtifactReadV4",
        params,
        sessionIdOf(params),
        () => base.conversationWorkflowRunArtifactReadV4(params),
      ),
    conversationWorkflowRunWorkspaceV4: (params) =>
      forwardReadOrLocal(
        "conversationWorkflowRunWorkspaceV4",
        params,
        sessionIdOf(params),
        () => base.conversationWorkflowRunWorkspaceV4(params),
      ),
    conversationWorkflowRunNodeResultV4: (params) =>
      forwardReadOrLocal(
        "conversationWorkflowRunNodeResultV4",
        params,
        sessionIdOf(params),
        () => base.conversationWorkflowRunNodeResultV4(params),
      ),
    conversationInputPredictionV4: (params) =>
      forwardReadOrLocal(
        "conversationInputPredictionV4",
        params,
        sessionIdOf(params),
        () => base.conversationInputPredictionV4(params),
      ),
    backgroundBashOutputV4: (params) =>
      forwardReadOrLocal("backgroundBashOutputV4", params, sessionIdOf(params), () =>
        base.backgroundBashOutputV4(params),
      ),
    attachmentReadV4: (params) =>
      forwardReadOrLocal("attachmentReadV4", params, sessionIdOf(params), () =>
        base.attachmentReadV4(params),
      ),
    attachmentPreviewSourceV4: (params) =>
      forwardReadOrLocal("attachmentPreviewSourceV4", params, sessionIdOf(params), () =>
        base.attachmentPreviewSourceV4(params),
      ),
    conversationAttachmentReadV4: (params) =>
      forwardReadOrLocal(
        "conversationAttachmentReadV4",
        params,
        sessionIdOf(params),
        () => base.conversationAttachmentReadV4(params),
      ),
    conversationAttachmentStatV4: (params) =>
      forwardReadOrLocal(
        "conversationAttachmentStatV4",
        params,
        sessionIdOf(params),
        () => base.conversationAttachmentStatV4(params),
      ),
    ...(typeof base.getContextComposition === "function"
      ? {
          getContextComposition: (params) =>
            forwardReadOrLocal(
              "getContextComposition",
              params,
              sessionIdOf(params),
              () => base.getContextComposition!(params),
            ),
        }
      : {}),
  };

  return new Proxy(base, {
    get(target, property, receiver) {
      if (typeof property === "string" && Object.hasOwn(overrides, property)) {
        return (overrides as Record<string, unknown>)[property];
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

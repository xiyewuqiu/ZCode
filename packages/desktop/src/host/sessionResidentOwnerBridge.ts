// Host 侧 owner 角色实现：
// - 用内部可信连接（connectionId = session-resident:<leaseId>）订阅本 Host 真实 agentService；
// - 只转发该 lease 的 subscriptionId 对应原始 v4 物理帧；
// - 响应 main 的 owner-unsubscribe/owner-resync/owner-read；
// - 本地 owner 会话 stopping/faulted 或 Host dispose 时上报 owner-unavailable。
import type { IDisposable } from "@zcode/rpc";
import type { IZCodeAgentService } from "@zcode/services";
import type { SessionLifecycleSnapshot } from "@zcode/shared";
import {
  SessionResidentMessageTypes,
  sessionResidentWorkspaceKey,
  type SessionResidentOwnerReadMessage,
  type SessionResidentOwnerReadResultMessage,
  type SessionResidentOwnerResyncMessage,
  type SessionResidentOwnerResyncResultMessage,
  type SessionResidentOwnerSubscribeMessage,
  type SessionResidentOwnerSubscribeResultMessage,
  type SessionResidentOwnerUnavailableMessage,
  type SessionResidentOwnerUnsubscribeMessage,
  type SessionResidentOwnerUnsubscribeResultMessage,
  type SessionResidentWorkspaceTarget,
} from "@zcode/shared/session-resident";
import {
  conversationTopic,
  type ConversationTopicWireCandidate,
} from "@zcode/shared/zcode-protocol-v4";
import {
  NOOP_SESSION_RESIDENT_HOST_LOGGER,
  sessionResidentErrorCode,
  sessionResidentErrorMessage,
  sessionResidentSessionKeyOf,
  withTrustedCarrier,
  workspaceFieldsOf,
  type SessionResidentHostLogger,
} from "./sessionResidentHostUtils.js";

export interface SessionResidentOwnerBridgeOptions {
  postMessage: (message: unknown) => void;
  getAgentService: () => IZCodeAgentService | null | undefined;
  logger?: SessionResidentHostLogger;
}

export interface SessionResidentOwnerBridge {
  handleOwnerSubscribe(message: SessionResidentOwnerSubscribeMessage): Promise<void>;
  handleOwnerUnsubscribe(message: SessionResidentOwnerUnsubscribeMessage): Promise<void>;
  handleOwnerResync(message: SessionResidentOwnerResyncMessage): Promise<void>;
  handleOwnerRead(message: SessionResidentOwnerReadMessage): Promise<void>;
  noteLocalOwner(target: SessionResidentWorkspaceTarget, sessionId: string): void;
  releaseLocalOwnerIfNotAnnounced(
    target: SessionResidentWorkspaceTarget,
    sessionId: string,
  ): void;
  /** 会话显式关闭/删除或本地不可用：上报 main 移除注册表条目并通知只读订阅者。 */
  reportOwnerUnavailable(
    target: SessionResidentWorkspaceTarget,
    sessionId: string,
    reason: string,
  ): void;
  dispose(): void;
}

interface OwnerLeaseRecord {
  leaseId: string;
  target: SessionResidentWorkspaceTarget;
  workspaceKey: string;
  sessionId: string;
  subscriptionId: string;
  connectionId: string;
  topic: string;
}

interface OwnerWorkspaceBinding {
  target: SessionResidentWorkspaceTarget;
  frameDisposable: IDisposable;
  lifecycleDisposable: IDisposable;
  ownerSessions: Set<string>;
}

export function createSessionResidentOwnerBridge(
  options: SessionResidentOwnerBridgeOptions,
): SessionResidentOwnerBridge {
  const logger = options.logger ?? NOOP_SESSION_RESIDENT_HOST_LOGGER;
  const ownerLeases = new Map<string, OwnerLeaseRecord>();
  const ownerWorkspaceBindings = new Map<string, OwnerWorkspaceBinding>();
  const localOwnerSessions = new Set<string>();

  function forwardOwnerFrame(workspaceKey: string, frame: ConversationTopicWireCandidate): void {
    for (const lease of ownerLeases.values()) {
      if (lease.workspaceKey !== workspaceKey || lease.subscriptionId !== frame.subscriptionId) {
        continue;
      }
      options.postMessage({
        type: SessionResidentMessageTypes.Frame,
        leaseId: lease.leaseId,
        frame,
      });
    }
  }

  function notifySessionUnavailable(
    workspaceKey: string,
    target: SessionResidentWorkspaceTarget,
    sessionId: string,
    reason: string,
  ): void {
    ownerWorkspaceBindings.get(workspaceKey)?.ownerSessions.delete(sessionId);
    localOwnerSessions.delete(`${workspaceKey}\0${sessionId}`);
    for (const [leaseId, lease] of ownerLeases) {
      if (lease.workspaceKey === workspaceKey && lease.sessionId === sessionId) {
        ownerLeases.delete(leaseId);
      }
    }
    options.postMessage({
      type: SessionResidentMessageTypes.OwnerUnavailable,
      sessionId,
      ...workspaceFieldsOf(target),
      reason,
    } satisfies SessionResidentOwnerUnavailableMessage);
  }

  function handleOwnerLifecycle(
    workspaceKey: string,
    target: SessionResidentWorkspaceTarget,
    snapshot: SessionLifecycleSnapshot,
  ): void {
    if (snapshot.state !== "stopping" && snapshot.state !== "faulted") return;
    const binding = ownerWorkspaceBindings.get(workspaceKey);
    if (!binding || !binding.ownerSessions.has(snapshot.sessionId)) return;
    notifySessionUnavailable(workspaceKey, target, snapshot.sessionId, snapshot.state);
  }

  function ensureOwnerWorkspaceBinding(
    base: IZCodeAgentService,
    target: SessionResidentWorkspaceTarget,
    sessionId: string,
  ): void {
    const workspaceKey = sessionResidentWorkspaceKey(target);
    let binding = ownerWorkspaceBindings.get(workspaceKey);
    if (!binding) {
      const frameDisposable = base.onDynamicConversationFrame(target)((frame) => {
        forwardOwnerFrame(workspaceKey, frame);
      });
      const lifecycleDisposable = base.onDynamicSessionLifecycle(target)((snapshot) => {
        handleOwnerLifecycle(workspaceKey, target, snapshot);
      });
      binding = {
        target,
        frameDisposable,
        lifecycleDisposable,
        ownerSessions: new Set(),
      };
      ownerWorkspaceBindings.set(workspaceKey, binding);
    }
    binding.ownerSessions.add(sessionId);
  }

  const dispatchOwnerRead = async (
    base: IZCodeAgentService,
    message: SessionResidentOwnerReadMessage,
  ): Promise<unknown> => {
    const params = withTrustedCarrier(message.params, message.connectionId);
    switch (message.method) {
      case "getSessionLifecycle":
        return base.getSessionLifecycle(
          params as unknown as Parameters<IZCodeAgentService["getSessionLifecycle"]>[0],
        );
      case "conversationRowsRangeV4":
        return base.conversationRowsRangeV4(
          params as unknown as Parameters<IZCodeAgentService["conversationRowsRangeV4"]>[0],
        );
      case "conversationPlansV4":
        return base.conversationPlansV4(
          params as unknown as Parameters<IZCodeAgentService["conversationPlansV4"]>[0],
        );
      case "queryConversationCommandsV4":
        return base.queryConversationCommandsV4(
          params as unknown as Parameters<IZCodeAgentService["queryConversationCommandsV4"]>[0],
        );
      case "conversationFileChangesV4":
        return base.conversationFileChangesV4(
          params as unknown as Parameters<IZCodeAgentService["conversationFileChangesV4"]>[0],
        );
      case "conversationFileRewindPreviewV4":
        return base.conversationFileRewindPreviewV4(
          params as unknown as Parameters<IZCodeAgentService["conversationFileRewindPreviewV4"]>[0],
        );
      case "conversationWorkflowRunEventsV4":
        return base.conversationWorkflowRunEventsV4(
          params as unknown as Parameters<IZCodeAgentService["conversationWorkflowRunEventsV4"]>[0],
        );
      case "conversationWorkflowRunsV4":
        return base.conversationWorkflowRunsV4(
          params as unknown as Parameters<IZCodeAgentService["conversationWorkflowRunsV4"]>[0],
        );
      case "conversationWorkflowRunArtifactsV4":
        return base.conversationWorkflowRunArtifactsV4(
          params as unknown as Parameters<IZCodeAgentService["conversationWorkflowRunArtifactsV4"]>[0],
        );
      case "conversationWorkflowRunArtifactDataV4":
        return base.conversationWorkflowRunArtifactDataV4(
          params as unknown as Parameters<IZCodeAgentService["conversationWorkflowRunArtifactDataV4"]>[0],
        );
      case "conversationWorkflowRunArtifactReadV4":
        return base.conversationWorkflowRunArtifactReadV4(
          params as unknown as Parameters<IZCodeAgentService["conversationWorkflowRunArtifactReadV4"]>[0],
        );
      case "conversationWorkflowRunWorkspaceV4":
        return base.conversationWorkflowRunWorkspaceV4(
          params as unknown as Parameters<IZCodeAgentService["conversationWorkflowRunWorkspaceV4"]>[0],
        );
      case "conversationWorkflowRunNodeResultV4":
        return base.conversationWorkflowRunNodeResultV4(
          params as unknown as Parameters<IZCodeAgentService["conversationWorkflowRunNodeResultV4"]>[0],
        );
      case "conversationInputPredictionV4":
        return base.conversationInputPredictionV4(
          params as unknown as Parameters<IZCodeAgentService["conversationInputPredictionV4"]>[0],
        );
      case "backgroundBashOutputV4":
        return base.backgroundBashOutputV4(
          params as unknown as Parameters<IZCodeAgentService["backgroundBashOutputV4"]>[0],
        );
      case "attachmentReadV4":
        return base.attachmentReadV4(
          params as unknown as Parameters<IZCodeAgentService["attachmentReadV4"]>[0],
        );
      case "attachmentPreviewSourceV4":
        return base.attachmentPreviewSourceV4(
          params as unknown as Parameters<IZCodeAgentService["attachmentPreviewSourceV4"]>[0],
        );
      case "conversationAttachmentReadV4":
        return base.conversationAttachmentReadV4(
          params as unknown as Parameters<IZCodeAgentService["conversationAttachmentReadV4"]>[0],
        );
      case "conversationAttachmentStatV4":
        return base.conversationAttachmentStatV4(
          params as unknown as Parameters<IZCodeAgentService["conversationAttachmentStatV4"]>[0],
        );
      case "getContextComposition":
        return base.getContextComposition
          ? base.getContextComposition(
              params as unknown as Parameters<NonNullable<IZCodeAgentService["getContextComposition"]>>[0],
            )
          : null;
      default: {
        const exhaustive: never = message.method;
        throw new Error(`Unsupported readonly method: ${String(exhaustive)}`);
      }
    }
  };

  const handleOwnerSubscribe = async (
    message: SessionResidentOwnerSubscribeMessage,
  ): Promise<void> => {
    const replyError = (error: unknown): void => {
      const code = sessionResidentErrorCode(error);
      options.postMessage({
        type: SessionResidentMessageTypes.OwnerSubscribeResult,
        requestId: message.requestId,
        ok: false,
        error: sessionResidentErrorMessage(error),
        ...(code ? { code } : {}),
      } satisfies SessionResidentOwnerSubscribeResultMessage);
    };
    const base = options.getAgentService();
    if (!base) {
      replyError(new Error("Window Host services are not initialized"));
      return;
    }
    const target = workspaceFieldsOf(message);
    const connectionId = `session-resident:${message.leaseId}`;
    const params = withTrustedCarrier(
      {
        ...target,
        sessionId: message.sessionId,
        ...(message.options.base ? { base: message.options.base } : {}),
        ...(message.options.visibility ? { visibility: message.options.visibility } : {}),
        ...(message.options.retryInitialization
          ? { retryInitialization: message.options.retryInitialization }
          : {}),
      },
      connectionId,
      {
        ...(message.options.workflowRunDeltas ? { workflowRunDeltas: true } : {}),
        ...(message.options.pluginDiscoveryUi ? { pluginDiscoveryUi: true } : {}),
        ...(message.options.historyFirst ? { historyFirst: true } : {}),
      },
    );
    try {
      const result = await base.subscribeConversationV4(
        params as unknown as Parameters<IZCodeAgentService["subscribeConversationV4"]>[0],
      );
      const ownerLease: OwnerLeaseRecord = {
        leaseId: message.leaseId,
        target,
        workspaceKey: sessionResidentWorkspaceKey(target),
        sessionId: message.sessionId,
        subscriptionId: result.ack.subscriptionId,
        connectionId,
        topic: conversationTopic(message.sessionId),
      };
      ownerLeases.set(message.leaseId, ownerLease);
      ensureOwnerWorkspaceBinding(base, target, message.sessionId);
      options.postMessage({
        type: SessionResidentMessageTypes.OwnerSubscribeResult,
        requestId: message.requestId,
        ok: true,
        result,
      } satisfies SessionResidentOwnerSubscribeResultMessage);
    } catch (error) {
      replyError(error);
    }
  };

  const handleOwnerUnsubscribe = async (
    message: SessionResidentOwnerUnsubscribeMessage,
  ): Promise<void> => {
    const replyOk = () =>
      options.postMessage({
        type: SessionResidentMessageTypes.OwnerUnsubscribeResult,
        requestId: message.requestId,
        ok: true,
      } satisfies SessionResidentOwnerUnsubscribeResultMessage);
    const replyError = (error: unknown) => {
      const code = sessionResidentErrorCode(error);
      options.postMessage({
        type: SessionResidentMessageTypes.OwnerUnsubscribeResult,
        requestId: message.requestId,
        ok: false,
        error: sessionResidentErrorMessage(error),
        ...(code ? { code } : {}),
      } satisfies SessionResidentOwnerUnsubscribeResultMessage);
    };
    const lease = ownerLeases.get(message.leaseId);
    if (!lease) {
      replyOk();
      return;
    }
    ownerLeases.delete(message.leaseId);
    const base = options.getAgentService();
    if (!base) {
      replyError(new Error("Window Host services are not initialized"));
      return;
    }
    try {
      await base.unsubscribeConversationV4({
        ...workspaceFieldsOf(lease.target),
        subscriptionId: lease.subscriptionId,
      });
      replyOk();
    } catch (error) {
      replyError(error);
    }
  };

  const handleOwnerResync = async (message: SessionResidentOwnerResyncMessage): Promise<void> => {
    const reply = (payload: SessionResidentOwnerResyncResultMessage) =>
      options.postMessage(payload);
    const lease = ownerLeases.get(message.leaseId);
    if (!lease) {
      reply({
        type: SessionResidentMessageTypes.OwnerResyncResult,
        requestId: message.requestId,
        ok: false,
        error: "Readonly subscription is not owned by this host",
        code: "sessionResidentLeaseNotOwned",
      });
      return;
    }
    const base = options.getAgentService();
    if (!base) {
      reply({
        type: SessionResidentMessageTypes.OwnerResyncResult,
        requestId: message.requestId,
        ok: false,
        error: "Window Host services are not initialized",
      });
      return;
    }
    try {
      const result = await base.resyncConversationV4({
        ...workspaceFieldsOf(lease.target),
        subscriptionId: lease.subscriptionId,
        base: message.base,
        ...(message.forceSnapshot !== undefined ? { forceSnapshot: message.forceSnapshot } : {}),
      });
      reply({
        type: SessionResidentMessageTypes.OwnerResyncResult,
        requestId: message.requestId,
        ok: true,
        result,
      });
    } catch (error) {
      const code = sessionResidentErrorCode(error);
      reply({
        type: SessionResidentMessageTypes.OwnerResyncResult,
        requestId: message.requestId,
        ok: false,
        error: sessionResidentErrorMessage(error),
        ...(code ? { code } : {}),
      });
    }
  };

  const handleOwnerRead = async (message: SessionResidentOwnerReadMessage): Promise<void> => {
    const reply = (payload: SessionResidentOwnerReadResultMessage) =>
      options.postMessage(payload);
    const base = options.getAgentService();
    if (!base) {
      reply({
        type: SessionResidentMessageTypes.OwnerReadResult,
        requestId: message.requestId,
        ok: false,
        error: "Window Host services are not initialized",
      });
      return;
    }
    try {
      const result = await dispatchOwnerRead(base, message);
      reply({
        type: SessionResidentMessageTypes.OwnerReadResult,
        requestId: message.requestId,
        ok: true,
        result: result ?? null,
      });
    } catch (error) {
      const code = sessionResidentErrorCode(error);
      reply({
        type: SessionResidentMessageTypes.OwnerReadResult,
        requestId: message.requestId,
        ok: false,
        error: sessionResidentErrorMessage(error),
        ...(code ? { code } : {}),
      });
    }
  };

  const noteLocalOwner = (target: SessionResidentWorkspaceTarget, sessionId: string): void => {
    const base = options.getAgentService();
    const workspaceKey = sessionResidentWorkspaceKey(target);
    localOwnerSessions.add(`${workspaceKey}\0${sessionId}`);
    if (base) ensureOwnerWorkspaceBinding(base, target, sessionId);
  };

  const releaseLocalOwnerIfNotAnnounced = (
    target: SessionResidentWorkspaceTarget,
    sessionId: string,
  ): void => {
    if (localOwnerSessions.has(sessionResidentSessionKeyOf(target, sessionId))) return;
    options.postMessage({
      type: SessionResidentMessageTypes.OwnerRelease,
      sessionId,
      ...workspaceFieldsOf(target),
    });
  };

  const reportOwnerUnavailable = (
    target: SessionResidentWorkspaceTarget,
    sessionId: string,
    reason: string,
  ): void => {
    notifySessionUnavailable(sessionResidentWorkspaceKey(target), target, sessionId, reason);
  };

  const dispose = (): void => {
    for (const [workspaceKey, binding] of ownerWorkspaceBindings) {
      const target = workspaceFieldsOf(binding.target);
      for (const sessionId of binding.ownerSessions) {
        options.postMessage({
          type: SessionResidentMessageTypes.OwnerUnavailable,
          sessionId,
          ...target,
          reason: "owner-host-disposed",
        } satisfies SessionResidentOwnerUnavailableMessage);
      }
      binding.frameDisposable.dispose();
      binding.lifecycleDisposable.dispose();
      ownerWorkspaceBindings.delete(workspaceKey);
    }
    ownerLeases.clear();
    localOwnerSessions.clear();
    logger.info("[session-resident] owner bridge disposed");
  };

  return {
    handleOwnerSubscribe,
    handleOwnerUnsubscribe,
    handleOwnerResync,
    handleOwnerRead,
    noteLocalOwner,
    releaseLocalOwnerIfNotAnnounced,
    reportOwnerUnavailable,
    dispose,
  };
}

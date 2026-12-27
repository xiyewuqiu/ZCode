import type { IZCodeAgentService } from "@zcode/services";
import {
  SESSION_RESIDENT_ERROR_CODES,
  SessionResidentMessageTypes,
  residentReadMatchesTarget,
  type SessionResidentOwnerReadMessage,
  type SessionResidentOwnerReadResultMessage,
  type SessionResidentOwnerResyncMessage,
  type SessionResidentOwnerResyncResultMessage,
} from "@zcode/shared/session-resident";
import type {
  LocalOwner,
  OwnerLeaseRecord,
  SessionResidentOwnerBridge,
  SessionResidentOwnerBridgeOptions,
} from "./owner-types.js";
import {
  createSessionResidentError,
  createSessionResidentOwnerRevokedError,
  sessionResidentErrorCode,
  sessionResidentErrorMessage,
  sessionResidentSessionKeyOf,
  withTrustedCarrier,
  workspaceFieldsOf,
} from "./utils.js";

/** resync 和退订只能回到创建订阅的连接，不为读取或清理唤醒新的 Runtime。 */
export function existingSubscriptionParams(lease: OwnerLeaseRecord) {
  return {
    ...workspaceFieldsOf(lease.target),
    subscriptionId: lease.subscriptionId,
    runtimePolicy: "existing-only" as const,
    __zcodeTrustedV4UnsubscribeRoute: { topic: lease.topic, connectionId: lease.connectionId },
  };
}

/** 只分派共享白名单中的查询，不能通过动态方法名调用写入口。 */
const dispatchOwnerRead = async (
  base: IZCodeAgentService,
  message: SessionResidentOwnerReadMessage,
  lease: OwnerLeaseRecord | undefined,
): Promise<unknown> => {
  const params = withTrustedCarrier(
    {
      ...message.params,
      ...workspaceFieldsOf(message),
      ...(message.method === "queryConversationCommandsV4" ? {} : { sessionId: message.sessionId }),
    },
    lease?.connectionId ?? message.connectionId,
    lease?.capabilities,
  );
  delete params.remoteSessionId;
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

/** 借用 owner bridge 的登记表。异步读只复核原代，不能增删或替换授权。 */
export function createOwnerQueries({
  options, ownerLeases, localOwnerSessions, localOwner, isDisposed,
}: {
  options: SessionResidentOwnerBridgeOptions;
  ownerLeases: ReadonlyMap<string, OwnerLeaseRecord>;
  localOwnerSessions: ReadonlyMap<string, LocalOwner>;
  localOwner: SessionResidentOwnerBridge["localOwner"];
  isDisposed: () => boolean;
}) {
  const handleOwnerResync = async (message: SessionResidentOwnerResyncMessage): Promise<void> => {
    const reply = (payload: SessionResidentOwnerResyncResultMessage) =>
      options.postMessage(payload);
    const lease = ownerLeases.get(message.leaseId);
    if (!lease || lease.base !== options.getAgentService() || isDisposed() || options.isDraining?.() ||
        localOwner(lease.target, lease.sessionId) !== lease.owner) {
      reply({
        type: SessionResidentMessageTypes.OwnerResyncResult,
        requestId: message.requestId,
        ok: false,
        error: "Readonly subscription is not owned by this host",
        code: "sessionResidentLeaseNotOwned",
      });
      return;
    }
    const base = lease.base;
    try {
      const result = await base.resyncConversationV4({
        ...existingSubscriptionParams(lease),
        base: message.base,
        ...(message.forceSnapshot !== undefined ? { forceSnapshot: message.forceSnapshot } : {}),
      });
      if (ownerLeases.get(message.leaseId) !== lease || options.getAgentService() !== base ||
          result.ack.subscriptionId !== lease.subscriptionId || localOwner(lease.target, lease.sessionId) !== lease.owner) {
        throw createSessionResidentOwnerRevokedError(lease.sessionId);
      }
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
      const key = sessionResidentSessionKeyOf(message, message.sessionId);
      const owner = localOwnerSessions.get(key);
      const lease = message.leaseId ? ownerLeases.get(message.leaseId) : undefined;
      if (!owner || !residentReadMatchesTarget(message) ||
          owner.target.workspacePath !== message.workspacePath ||
          owner.target.workspaceIdentity !== message.workspaceIdentity ||
          (message.leaseId && (lease?.owner !== owner || lease.base !== base || lease.connectionId !== message.connectionId))) {
        throw createSessionResidentOwnerRevokedError(message.sessionId);
      }
      // 实际占用由 Worker 判定，不能让已断开的观察者无限阻塞交接。旧读回包只认原对象。
      if (isDisposed() || options.isDraining?.() || owner.releasing || owner.closeReason) {
        throw createSessionResidentError(SESSION_RESIDENT_ERROR_CODES.ownerBusy, "Session is draining");
      }
      const revision = owner.runtimeRevision;
      const result = await dispatchOwnerRead(base, message, lease);
      if (options.getAgentService() !== base || localOwnerSessions.get(key) !== owner || owner.releasing || owner.closeReason ||
          owner.runtimeRevision !== revision || (lease && ownerLeases.get(lease.leaseId) !== lease)) {
        throw createSessionResidentOwnerRevokedError(message.sessionId);
      }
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

  return { handleOwnerRead, handleOwnerResync };
}

// Host 侧 Session Resident 桥：
// - 出站只读 lease/查询/帧订阅经 main SessionResidentHub 路由；
// - owner 角色委托 sessionResidentOwnerBridge（内部可信 base 订阅与帧转发）；
// - 本桥维护 subscriptionId/session 映射，把 readonly-frame 原样注入本地 workspace emitter；
// - owner 不可用时发出 faulted lifecycle 快照，不补造帧、不自动升级写所有权。
import { Emitter, type Event } from "@zcode/rpc";
import type { IZCodeAgentService } from "@zcode/services";
import type { SessionLifecycleSnapshot } from "@zcode/shared";
import {
  SESSION_RESIDENT_OWNER_UNAVAILABLE_FAULT,
  SessionResidentMessageTypes,
  isSessionResidentMessageType,
  sessionResidentMessageSchema,
  sessionResidentWorkspaceKey,
  type SessionResidentAcquireMessage,
  type SessionResidentAcquireResultMessage,
  type SessionResidentOwnerReadMessage,
  type SessionResidentOwnerResyncMessage,
  type SessionResidentOwnerSubscribeMessage,
  type SessionResidentOwnerTakeoverRequestMessage,
  type SessionResidentOwnerUnsubscribeMessage,
  type SessionResidentReadMessage,
  type SessionResidentReadResultMessage,
  type SessionResidentReadonlyFrameMessage,
  type SessionResidentReadonlyUnavailableMessage,
  type SessionResidentReleaseMessage,
  type SessionResidentReleaseResultMessage,
  type SessionResidentResyncMessage,
  type SessionResidentResyncResultMessage,
  type SessionResidentSubscribeOptions,
  type SessionResidentTakeoverMessage,
  type SessionResidentTakeoverResultMessage,
  type SessionResidentWorkspaceTarget,
} from "@zcode/shared/session-resident";
import type {
  ConversationTopicWireCandidate,
  V4ConversationResyncResult,
  V4ConversationSubscribeResult,
} from "@zcode/shared/zcode-protocol-v4";
import {
  createSessionResidentOwnerBridge,
  type SessionResidentOwnerBridge,
} from "./sessionResidentOwnerBridge.js";
import {
  NOOP_SESSION_RESIDENT_HOST_LOGGER,
  createSessionResidentError,
  sessionResidentErrorMessage,
  sessionResidentSessionKeyOf,
  workspaceFieldsOf,
  type SessionResidentHostLogger,
} from "./sessionResidentHostUtils.js";

export type SessionResidentBridgeLogger = SessionResidentHostLogger;

export interface SessionResidentBridgeOptions {
  postMessage: (message: unknown) => void;
  /** 返回本 Host 的真实本地 agentService（不是包装后的 proxy）。 */
  getAgentService: () => IZCodeAgentService | null | undefined;
  logger?: SessionResidentBridgeLogger;
  createRequestId?: (prefix: string) => string;
}

export interface SessionResidentBridgeAcquireInput extends SessionResidentWorkspaceTarget {
  sessionId: string;
  options: SessionResidentSubscribeOptions;
}

export type SessionResidentBridgeAcquireOutcome =
  | { mode: "owner" }
  | {
      mode: "readonly";
      leaseId: string;
      ownerHostId: string;
      result: V4ConversationSubscribeResult;
    };

export type SessionResidentBridgeReadOutcome =
  | { route: "local" }
  | { route: "remote"; result: unknown };

export type SessionResidentBridgeReadMethod =
  | "getSessionLifecycle"
  | "conversationRowsRangeV4"
  | "conversationPlansV4"
  | "queryConversationCommandsV4"
  | "conversationFileChangesV4"
  | "conversationFileRewindPreviewV4"
  | "conversationWorkflowRunEventsV4"
  | "conversationWorkflowRunsV4"
  | "conversationWorkflowRunArtifactsV4"
  | "conversationWorkflowRunArtifactDataV4"
  | "conversationWorkflowRunArtifactReadV4"
  | "conversationWorkflowRunWorkspaceV4"
  | "conversationWorkflowRunNodeResultV4"
  | "conversationInputPredictionV4"
  | "backgroundBashOutputV4"
  | "attachmentReadV4"
  | "attachmentPreviewSourceV4"
  | "conversationAttachmentReadV4"
  | "conversationAttachmentStatV4"
  | "getContextComposition";

export interface SessionResidentBridgeReadInput extends SessionResidentWorkspaceTarget {
  sessionId: string;
  method: SessionResidentBridgeReadMethod;
  params: Record<string, unknown>;
}

export interface SessionResidentBridgeTakeoverInput extends SessionResidentWorkspaceTarget {
  sessionId: string;
}

export type SessionResidentBridgeTakeoverOutcome = {
  mode: "owner";
  ownerHostId: string;
  previousOwnerHostId?: string;
};

export interface SessionResidentBridge {
  handleMessage(raw: unknown): boolean;
  acquire(input: SessionResidentBridgeAcquireInput): Promise<SessionResidentBridgeAcquireOutcome>;
  takeover(input: SessionResidentBridgeTakeoverInput): Promise<SessionResidentBridgeTakeoverOutcome>;
  release(subscriptionId: string): Promise<void>;
  resync(
    subscriptionId: string,
    params: { base: { logEpoch: string; seq: number } | null; forceSnapshot?: boolean },
  ): Promise<V4ConversationResyncResult>;
  read(input: SessionResidentBridgeReadInput): Promise<SessionResidentBridgeReadOutcome>;
  isReadonlySession(target: SessionResidentWorkspaceTarget, sessionId: string): boolean;
  isOwnerRevoked(target: SessionResidentWorkspaceTarget, sessionId: string): boolean;
  hasReadonlyLeaseForWorkspace(target: SessionResidentWorkspaceTarget): boolean;
  getUnavailableLifecycle(
    target: SessionResidentWorkspaceTarget,
    sessionId: string,
  ): SessionLifecycleSnapshot | null;
  recordOwnerUnavailable(
    target: SessionResidentWorkspaceTarget,
    sessionId: string,
    reason?: string,
  ): SessionLifecycleSnapshot;
  noteLocalOwner(target: SessionResidentWorkspaceTarget, sessionId: string): void;
  releaseLocalOwnerIfNotAnnounced(target: SessionResidentWorkspaceTarget, sessionId: string): void;
  reportOwnerUnavailable(
    target: SessionResidentWorkspaceTarget,
    sessionId: string,
    reason: string,
  ): void;
  onReadonlyFrame(target: SessionResidentWorkspaceTarget): Event<ConversationTopicWireCandidate>;
  onReadonlyLifecycle(target: SessionResidentWorkspaceTarget): Event<SessionLifecycleSnapshot>;
  dispose(): void;
}

interface SubscriberLeaseRecord {
  leaseId: string;
  ownerHostId: string;
  target: SessionResidentWorkspaceTarget;
  workspaceKey: string;
  sessionId: string;
  subscriptionId: string;
  unavailable: boolean;
}

interface PendingAcquire {
  resolve: (outcome: SessionResidentBridgeAcquireOutcome) => void;
  reject: (error: Error) => void;
  input: SessionResidentBridgeAcquireInput;
}

interface PendingRelease {
  resolve: () => void;
  reject: (error: Error) => void;
}

interface PendingResync {
  resolve: (result: V4ConversationResyncResult) => void;
  reject: (error: Error) => void;
}

interface PendingRead {
  resolve: (outcome: SessionResidentBridgeReadOutcome) => void;
  reject: (error: Error) => void;
}

interface PendingTakeover {
  resolve: (outcome: SessionResidentBridgeTakeoverOutcome) => void;
  reject: (error: Error) => void;
  input: SessionResidentBridgeTakeoverInput;
}

function unavailableSnapshot(sessionId: string, revision: number): SessionLifecycleSnapshot {
  return {
    sessionId,
    state: "faulted",
    generation: 1,
    revision,
    lastError: {
      operation: "ensureReady",
      code: SESSION_RESIDENT_OWNER_UNAVAILABLE_FAULT,
      message: "The window that owns this session is no longer available.",
    },
  };
}

/** 轮询本地 bridge 帧/生命周期 emitter 时按 workspace key 取同一实例。 */
function getScopedEmitter<T>(
  map: Map<string, Emitter<T>>,
  workspaceKey: string,
): Emitter<T> {
  let emitter = map.get(workspaceKey);
  if (!emitter) {
    emitter = new Emitter<T>();
    map.set(workspaceKey, emitter);
  }
  return emitter;
}

export function createSessionResidentBridge(
  options: SessionResidentBridgeOptions,
): SessionResidentBridge {
  const logger = options.logger ?? NOOP_SESSION_RESIDENT_HOST_LOGGER;
  let requestSequence = 0;
  let disposed = false;
  const pendingAcquire = new Map<string, PendingAcquire>();
  const pendingRelease = new Map<string, PendingRelease>();
  const pendingResync = new Map<string, PendingResync>();
  const pendingRead = new Map<string, PendingRead>();
  const pendingTakeover = new Map<string, PendingTakeover>();

  const readonlyLeases = new Map<string, SubscriberLeaseRecord>();
  const readonlyLeaseBySubscriptionId = new Map<string, string>();
  const readonlyLeaseBySessionKey = new Map<string, string>();
  const readonlySessionKeys = new Map<
    string,
    { target: SessionResidentWorkspaceTarget; sessionId: string }
  >();
  const lifecycleRevisionBySessionKey = new Map<string, number>();
  const unavailableLifecycleBySessionKey = new Map<string, SessionLifecycleSnapshot>();
  const readonlyFrameEmitters = new Map<string, Emitter<ConversationTopicWireCandidate>>();
  const readonlyLifecycleEmitters = new Map<string, Emitter<SessionLifecycleSnapshot>>();

  const postMessage = (message: unknown): void => {
    try {
      options.postMessage(message);
    } catch (error) {
      logger.warn("[session-resident] failed to post message to main", {
        error: sessionResidentErrorMessage(error),
      });
    }
  };

  const ownerBridge: SessionResidentOwnerBridge = createSessionResidentOwnerBridge({
    postMessage,
    getAgentService: options.getAgentService,
    logger,
  });

  const nextRequestId = (prefix: string): string => {
    if (options.createRequestId) return options.createRequestId(prefix);
    requestSequence += 1;
    return `${prefix}-${requestSequence}`;
  };

  const removeSubscriberLease = (leaseId: string): void => {
    const lease = readonlyLeases.get(leaseId);
    if (!lease) return;
    readonlyLeases.delete(leaseId);
    if (readonlyLeaseBySubscriptionId.get(lease.subscriptionId) === leaseId) {
      readonlyLeaseBySubscriptionId.delete(lease.subscriptionId);
    }
    const key = sessionResidentSessionKeyOf(lease.target, lease.sessionId);
    if (readonlyLeaseBySessionKey.get(key) === leaseId) readonlyLeaseBySessionKey.delete(key);
    if (readonlySessionKeys.get(key)?.sessionId === lease.sessionId) {
      readonlySessionKeys.delete(key);
    }
  };

  const rejectAllPending = (message: string): void => {
    const error = createSessionResidentError("sessionResidentBridgeDisposed", message);
    for (const pending of pendingAcquire.values()) pending.reject(error);
    for (const pending of pendingRelease.values()) pending.reject(error);
    for (const pending of pendingResync.values()) pending.reject(error);
    for (const pending of pendingRead.values()) pending.reject(error);
    for (const pending of pendingTakeover.values()) pending.reject(error);
    pendingAcquire.clear();
    pendingRelease.clear();
    pendingResync.clear();
    pendingRead.clear();
    pendingTakeover.clear();
  };

  /** 本地会话转为 owner（显式 re-acquire 或跨窗口接管成功）：清理只读映射与不可用缓存。 */
  const clearReadonlySessionState = (
    target: SessionResidentWorkspaceTarget,
    sessionId: string,
  ): void => {
    const key = sessionResidentSessionKeyOf(target, sessionId);
    const previousLeaseId = readonlyLeaseBySessionKey.get(key);
    if (previousLeaseId) removeSubscriberLease(previousLeaseId);
    readonlySessionKeys.delete(key);
    unavailableLifecycleBySessionKey.delete(key);
    lifecycleRevisionBySessionKey.delete(key);
    ownerBridge.clearOwnerRevocation(target, sessionId);
  };

  const recordOwnerUnavailable = (
    target: SessionResidentWorkspaceTarget,
    sessionId: string,
    reason?: string,
  ): SessionLifecycleSnapshot => {
    const key = sessionResidentSessionKeyOf(target, sessionId);
    const existing = unavailableLifecycleBySessionKey.get(key);
    if (existing) return existing;
    const revision = (lifecycleRevisionBySessionKey.get(key) ?? 0) + 1;
    lifecycleRevisionBySessionKey.set(key, revision);
    const snapshot = unavailableSnapshot(sessionId, revision);
    unavailableLifecycleBySessionKey.set(key, snapshot);
    for (const lease of readonlyLeases.values()) {
      if (sessionResidentSessionKeyOf(lease.target, lease.sessionId) === key) {
        lease.unavailable = true;
      }
    }
    getScopedEmitter(
      readonlyLifecycleEmitters,
      sessionResidentWorkspaceKey(target),
    ).fire(snapshot);
    logger.info("[session-resident] readonly session unavailable", { sessionId, reason });
    return snapshot;
  };

  const handleAcquireResult = (message: SessionResidentAcquireResultMessage): void => {
    const pending = pendingAcquire.get(message.requestId);
    if (!pending) return;
    pendingAcquire.delete(message.requestId);
    if (!message.ok) {
      pending.reject(
        createSessionResidentError(message.code ?? "sessionResidentUnavailable", message.error),
      );
      return;
    }
    if (message.mode === "owner") {
      // 显式重新 subscribe 拿到写 owner（旧 owner 已退出/释放）：清掉本 Host 残留的只读映射与
      // unavailable 缓存，否则之前只读 attach 的会话会继续被写边界拒绝、lifecycle 仍返回 faulted。
      const target: SessionResidentWorkspaceTarget = {
        workspacePath: pending.input.workspacePath,
        ...(pending.input.workspaceIdentity
          ? { workspaceIdentity: pending.input.workspaceIdentity }
          : {}),
      };
      clearReadonlySessionState(target, pending.input.sessionId);
      pending.resolve({ mode: "owner" });
      return;
    }
    const target: SessionResidentWorkspaceTarget = {
      workspacePath: pending.input.workspacePath,
      ...(pending.input.workspaceIdentity
        ? { workspaceIdentity: pending.input.workspaceIdentity }
        : {}),
    };
    const workspaceKey = sessionResidentWorkspaceKey(target);
    const key = sessionResidentSessionKeyOf(target, pending.input.sessionId);
    const previousLeaseId = readonlyLeaseBySessionKey.get(key);
    if (previousLeaseId && previousLeaseId !== message.leaseId) {
      removeSubscriberLease(previousLeaseId);
    }
    const lease: SubscriberLeaseRecord = {
      leaseId: message.leaseId,
      ownerHostId: message.ownerHostId,
      target,
      workspaceKey,
      sessionId: pending.input.sessionId,
      subscriptionId: message.result.ack.subscriptionId,
      unavailable: false,
    };
    readonlyLeases.set(lease.leaseId, lease);
    readonlyLeaseBySubscriptionId.set(lease.subscriptionId, lease.leaseId);
    readonlyLeaseBySessionKey.set(key, lease.leaseId);
    readonlySessionKeys.set(key, { target, sessionId: lease.sessionId });
    unavailableLifecycleBySessionKey.delete(key);
    pending.resolve({
      mode: "readonly",
      leaseId: lease.leaseId,
      ownerHostId: lease.ownerHostId,
      result: message.result,
    });
  };

  const handleTakeoverResult = (message: SessionResidentTakeoverResultMessage): void => {
    const pending = pendingTakeover.get(message.requestId);
    if (!pending) return;
    pendingTakeover.delete(message.requestId);
    if (!message.ok) {
      pending.reject(
        createSessionResidentError(message.code ?? "sessionResidentTakeoverRejected", message.error),
      );
      return;
    }
    const target: SessionResidentWorkspaceTarget = {
      workspacePath: pending.input.workspacePath,
      ...(pending.input.workspaceIdentity
        ? { workspaceIdentity: pending.input.workspaceIdentity }
        : {}),
    };
    // main 已原子转移 writeOwner；本 Host 包装器立即退出只读态并允许写命令走本地 base。
    clearReadonlySessionState(target, pending.input.sessionId);
    pending.resolve({
      mode: "owner",
      ownerHostId: message.ownerHostId,
      ...(message.previousOwnerHostId
        ? { previousOwnerHostId: message.previousOwnerHostId }
        : {}),
    });
  };

  const handleReleaseResult = (message: SessionResidentReleaseResultMessage): void => {
    const pending = pendingRelease.get(message.requestId);
    if (!pending) return;
    pendingRelease.delete(message.requestId);
    if (message.ok) {
      pending.resolve();
      return;
    }
    pending.reject(
      createSessionResidentError(message.code ?? "sessionResidentReleaseFailed", message.error),
    );
  };

  const handleResyncResult = (message: SessionResidentResyncResultMessage): void => {
    const pending = pendingResync.get(message.requestId);
    if (!pending) return;
    pendingResync.delete(message.requestId);
    if (message.ok) {
      pending.resolve(message.result);
      return;
    }
    pending.reject(
      createSessionResidentError(message.code ?? "sessionResidentResyncFailed", message.error),
    );
  };

  const handleReadResult = (message: SessionResidentReadResultMessage): void => {
    const pending = pendingRead.get(message.requestId);
    if (!pending) return;
    pendingRead.delete(message.requestId);
    if (!message.ok) {
      pending.reject(
        createSessionResidentError(message.code ?? "sessionResidentReadFailed", message.error),
      );
      return;
    }
    if (message.route === "local") {
      pending.resolve({ route: "local" });
      return;
    }
    pending.resolve({ route: "remote", result: message.result });
  };

  const handleReadonlyUnavailable = (
    message: SessionResidentReadonlyUnavailableMessage,
  ): void => {
    const lease = readonlyLeases.get(message.leaseId);
    if (!lease) return;
    recordOwnerUnavailable(lease.target, message.sessionId, message.reason);
  };

  const handleReadonlyFrame = (message: SessionResidentReadonlyFrameMessage): void => {
    const lease = readonlyLeases.get(message.leaseId);
    if (!lease || lease.unavailable) return;
    if (lease.subscriptionId !== message.frame.subscriptionId) return;
    getScopedEmitter(readonlyFrameEmitters, lease.workspaceKey).fire(message.frame);
  };

  const handleMessage = (raw: unknown): boolean => {
    if (!isSessionResidentMessageType(raw)) return false;
    const parsed = sessionResidentMessageSchema.safeParse(raw);
    if (!parsed.success) {
      logger.warn("[session-resident] invalid main message", {
        issues: parsed.error.issues.map((issue) => ({
          code: issue.code,
          message: issue.message,
          path: issue.path.join("."),
        })),
      });
      return true;
    }
    const message = parsed.data;
    switch (message.type) {
      case SessionResidentMessageTypes.OwnerSubscribe:
        void ownerBridge.handleOwnerSubscribe(message as SessionResidentOwnerSubscribeMessage);
        return true;
      case SessionResidentMessageTypes.OwnerUnsubscribe:
        void ownerBridge.handleOwnerUnsubscribe(message as SessionResidentOwnerUnsubscribeMessage);
        return true;
      case SessionResidentMessageTypes.OwnerResync:
        void ownerBridge.handleOwnerResync(message as SessionResidentOwnerResyncMessage);
        return true;
      case SessionResidentMessageTypes.OwnerRead:
        void ownerBridge.handleOwnerRead(message as SessionResidentOwnerReadMessage);
        return true;
      case SessionResidentMessageTypes.OwnerTakeoverRequest:
        void ownerBridge.handleOwnerTakeoverRequest(
          message as SessionResidentOwnerTakeoverRequestMessage,
        );
        return true;
      case SessionResidentMessageTypes.AcquireResult:
        handleAcquireResult(message);
        return true;
      case SessionResidentMessageTypes.TakeoverResult:
        handleTakeoverResult(message);
        return true;
      case SessionResidentMessageTypes.ReleaseResult:
        handleReleaseResult(message);
        return true;
      case SessionResidentMessageTypes.ResyncResult:
        handleResyncResult(message);
        return true;
      case SessionResidentMessageTypes.ReadResult:
        handleReadResult(message);
        return true;
      case SessionResidentMessageTypes.ReadonlyFrame:
        handleReadonlyFrame(message);
        return true;
      case SessionResidentMessageTypes.ReadonlyUnavailable:
        handleReadonlyUnavailable(message);
        return true;
      default:
        return true;
    }
  };

  const acquire = (
    input: SessionResidentBridgeAcquireInput,
  ): Promise<SessionResidentBridgeAcquireOutcome> => {
    if (disposed) {
      return Promise.reject(
        createSessionResidentError("sessionResidentBridgeDisposed", "Bridge is disposed"),
      );
    }
    const requestId = nextRequestId("acquire");
    return new Promise((resolve, reject) => {
      pendingAcquire.set(requestId, { resolve, reject, input });
      postMessage({
        type: SessionResidentMessageTypes.Acquire,
        requestId,
        sessionId: input.sessionId,
        ...workspaceFieldsOf(input),
        options: input.options,
      } satisfies SessionResidentAcquireMessage);
    });
  };

  const takeover = (
    input: SessionResidentBridgeTakeoverInput,
  ): Promise<SessionResidentBridgeTakeoverOutcome> => {
    if (disposed) {
      return Promise.reject(
        createSessionResidentError("sessionResidentBridgeDisposed", "Bridge is disposed"),
      );
    }
    const requestId = nextRequestId("takeover");
    return new Promise((resolve, reject) => {
      pendingTakeover.set(requestId, { resolve, reject, input });
      postMessage({
        type: SessionResidentMessageTypes.Takeover,
        requestId,
        sessionId: input.sessionId,
        ...workspaceFieldsOf(input),
      } satisfies SessionResidentTakeoverMessage);
    });
  };

  const releaseByLeaseId = (leaseId: string): Promise<void> => {    const lease = readonlyLeases.get(leaseId);
    if (!lease) return Promise.resolve();
    removeSubscriberLease(leaseId);
    const key = sessionResidentSessionKeyOf(lease.target, lease.sessionId);
    unavailableLifecycleBySessionKey.delete(key);
    lifecycleRevisionBySessionKey.delete(key);
    return new Promise((resolve, reject) => {
      const requestId = nextRequestId("release");
      pendingRelease.set(requestId, { resolve, reject });
      postMessage({
        type: SessionResidentMessageTypes.Release,
        requestId,
        leaseId,
      } satisfies SessionResidentReleaseMessage);
    });
  };

  const release = async (subscriptionId: string): Promise<void> => {
    const leaseId = readonlyLeaseBySubscriptionId.get(subscriptionId);
    if (!leaseId) return;
    await releaseByLeaseId(leaseId);
  };

  const resync = (
    subscriptionId: string,
    params: { base: { logEpoch: string; seq: number } | null; forceSnapshot?: boolean },
  ): Promise<V4ConversationResyncResult> => {
    const leaseId = readonlyLeaseBySubscriptionId.get(subscriptionId);
    if (!leaseId) {
      return Promise.reject(
        createSessionResidentError(
          "fault.subscription.notOwned",
          "Readonly subscription is not owned",
        ),
      );
    }
    return new Promise((resolve, reject) => {
      const requestId = nextRequestId("resync");
      pendingResync.set(requestId, { resolve, reject });
      postMessage({
        type: SessionResidentMessageTypes.Resync,
        requestId,
        leaseId,
        base: params.base,
        ...(params.forceSnapshot !== undefined ? { forceSnapshot: params.forceSnapshot } : {}),
      } satisfies SessionResidentResyncMessage);
    });
  };

  const read = (
    input: SessionResidentBridgeReadInput,
  ): Promise<SessionResidentBridgeReadOutcome> => {
    const key = sessionResidentSessionKeyOf(input, input.sessionId);
    const leaseId = readonlyLeaseBySessionKey.get(key);
    return new Promise((resolve, reject) => {
      const requestId = nextRequestId("read");
      pendingRead.set(requestId, { resolve, reject });
      postMessage({
        type: SessionResidentMessageTypes.Read,
        requestId,
        ...(leaseId ? { leaseId } : {}),
        sessionId: input.sessionId,
        ...workspaceFieldsOf(input),
        method: input.method,
        params: input.params,
      } satisfies SessionResidentReadMessage);
    });
  };

  const isReadonlySession = (
    target: SessionResidentWorkspaceTarget,
    sessionId: string,
  ): boolean => readonlySessionKeys.has(sessionResidentSessionKeyOf(target, sessionId));

  const hasReadonlyLeaseForWorkspace = (target: SessionResidentWorkspaceTarget): boolean => {
    const workspaceKey = sessionResidentWorkspaceKey(target);
    for (const entry of readonlySessionKeys.values()) {
      if (sessionResidentWorkspaceKey(entry.target) === workspaceKey) return true;
    }
    return false;
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    ownerBridge.dispose();
    readonlyLeases.clear();
    readonlyLeaseBySubscriptionId.clear();
    readonlyLeaseBySessionKey.clear();
    readonlySessionKeys.clear();
    unavailableLifecycleBySessionKey.clear();
    lifecycleRevisionBySessionKey.clear();
    for (const emitter of readonlyFrameEmitters.values()) emitter.dispose();
    readonlyFrameEmitters.clear();
    for (const emitter of readonlyLifecycleEmitters.values()) emitter.dispose();
    readonlyLifecycleEmitters.clear();
    rejectAllPending("Session resident bridge disposed");
  };

  return {
    handleMessage,
    acquire,
    takeover,
    release,
    resync,
    read,
    isReadonlySession,
    isOwnerRevoked: (target, sessionId) => ownerBridge.isOwnerRevoked(target, sessionId),
    hasReadonlyLeaseForWorkspace,
    getUnavailableLifecycle: (target, sessionId) =>
      unavailableLifecycleBySessionKey.get(sessionResidentSessionKeyOf(target, sessionId)) ?? null,
    recordOwnerUnavailable,
    noteLocalOwner: (target, sessionId) => ownerBridge.noteLocalOwner(target, sessionId),
    releaseLocalOwnerIfNotAnnounced: (target, sessionId) =>
      ownerBridge.releaseLocalOwnerIfNotAnnounced(target, sessionId),
    reportOwnerUnavailable: (target, sessionId, reason) =>
      ownerBridge.reportOwnerUnavailable(target, sessionId, reason),
    onReadonlyFrame: (target) =>
      getScopedEmitter(readonlyFrameEmitters, sessionResidentWorkspaceKey(target)).event,
    onReadonlyLifecycle: (target) =>
      getScopedEmitter(readonlyLifecycleEmitters, sessionResidentWorkspaceKey(target)).event,
    dispose,
  };
}

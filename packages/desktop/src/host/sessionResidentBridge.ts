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
import { sessionLifecycleSnapshotSchema } from "@zcode/shared/zcode-protocol";
import { conversationTopic } from "@zcode/shared/zcode-protocol-v4";
import type {
  ConversationTopicWireCandidate,
  V4ConversationResyncResult,
  V4ConversationSubscribeResult,
} from "@zcode/shared/zcode-protocol-v4";
import {
  createSessionResidentOwnerBridge,
  type SessionResidentLocalOwner,
  type SessionResidentOwnerBridge,
  type SessionResidentOwnerBridgeOptions,
} from "./sessionResidentOwnerBridge.js";
import {
  NOOP_SESSION_RESIDENT_HOST_LOGGER,
  createSessionResidentError,
  isSessionResidentOwnerUnavailableError,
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
  isDraining?: () => boolean;
  releaseIdleSessionForTakeover?: SessionResidentOwnerBridgeOptions["releaseIdleSessionForTakeover"];
}

export interface SessionResidentBridgeAcquireInput extends SessionResidentWorkspaceTarget {
  sessionId: string;
  options: SessionResidentSubscribeOptions;
  writeOnly?: true;
  childOf?: SessionResidentAcquireMessage["childOf"];
  /** 原端口关闭或该连接又发出新订阅时，旧 ACK 只能用于清理。 */
  isCurrent?: () => boolean;
  /** ACK 与首帧可能同栈到达，在 resolve 前交给原 attachment 识别，绝不随 wire 传输。 */
  onReadonlyLease?: (leaseId: string) => void;
}

export type SessionResidentBridgeAcquireOutcome =
  | { mode: "owner"; owner: SessionResidentLocalOwner }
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
  leaseId?: string;
}

export interface SessionResidentBridgeTakeoverInput extends SessionResidentWorkspaceTarget {
  sessionId: string;
  /** 本地 attachment 生命周期，不序列化到协议。 */
  isDetached?: () => boolean;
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
  cleanup(operation: Promise<void>): void;
  release(leaseId: string): Promise<void>;
  isActiveLease(leaseId: string): boolean;
  resync(
    leaseId: string,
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
  localOwner: SessionResidentOwnerBridge["localOwner"];
  runLocalOperation: SessionResidentOwnerBridge["runLocalOperation"];
  noteLocalOwner: SessionResidentOwnerBridge["noteLocalOwner"];
  runOwnerRelease: SessionResidentOwnerBridge["runOwnerRelease"];
  retireSubscription: SessionResidentOwnerBridge["retireSubscription"];
  hasPendingWork(): boolean;
  onReadonlyFrame(target: SessionResidentWorkspaceTarget, accepts?: (leaseId: string) => boolean): Event<ConversationTopicWireCandidate>;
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
  // 一个 Host 上多个端口可同时观察同一会话。订阅 id 只在各自的 CLI 路由内有效，跨端口按 lease 操作。
  const leasesBySessionKey = new Map<string, Set<string>>();
  const lifecycleBySessionKey = new Map<string, { revision: number }>();
  let activeBridgeWork = 0;
  const unavailableLifecycleBySessionKey = new Map<string, SessionLifecycleSnapshot>();
  const readonlyFrameEmitters = new Map<string, Emitter<SessionResidentReadonlyFrameMessage>>();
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
    ...(options.isDraining ? { isDraining: options.isDraining } : {}),
    logger,
    ...(options.releaseIdleSessionForTakeover
      ? { releaseIdleSessionForTakeover: options.releaseIdleSessionForTakeover }
      : {}),
  });

  type Request = SessionResidentAcquireMessage | SessionResidentReadMessage |
    SessionResidentResyncMessage | SessionResidentReleaseMessage | SessionResidentTakeoverMessage;

  function sendRequest<P extends { reject: (error: Error) => void }>(
    pending: Map<string, P>,
    entry: P,
    message: Request,
  ): void {
    if (disposed) {
      entry.reject(createSessionResidentError("sessionResidentBridgeDisposed", "Bridge is disposed"));
      return;
    }
    try {
      // schema 拒绝的消息在 main 不会得到应答，必须先校验再登记 pending。
      const validated = sessionResidentMessageSchema.parse(message);
      pending.set(message.requestId, entry);
      options.postMessage(validated);
    } catch (error) {
      pending.delete(message.requestId);
      entry.reject(createSessionResidentError("sessionResidentHostUnavailable", sessionResidentErrorMessage(error)));
    }
  }

  function trackBridgeWork(operation: Promise<void>): void {
    // parentPort 转发与端口断开后的退订不经过 RPC 计数，不能据此提前判定可回收。
    activeBridgeWork++;
    void operation.catch((error: unknown) => {
      logger.warn("[session-resident] bridge operation failed", { error: sessionResidentErrorMessage(error) });
    }).finally(() => { activeBridgeWork--; });
  }

  const nextRequestId = (prefix: string): string => {
    if (options.createRequestId) return options.createRequestId(prefix);
    requestSequence += 1;
    return `${prefix}-${requestSequence}`;
  };

  const removeSubscriberLease = (leaseId: string): void => {
    const lease = readonlyLeases.get(leaseId);
    if (!lease) return;
    readonlyLeases.delete(leaseId);
    const key = sessionResidentSessionKeyOf(lease.target, lease.sessionId);
    const ids = leasesBySessionKey.get(key);
    ids?.delete(leaseId);
    if (!ids?.size) {
      leasesBySessionKey.delete(key);
      // 失联后 UI 会清理订阅。退订不是显式重挂，不能靠它抹掉失联事实并恢复首写资格。
      lifecycleBySessionKey.delete(key);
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
    for (const leaseId of leasesBySessionKey.get(key) ?? []) removeSubscriberLease(leaseId);
    unavailableLifecycleBySessionKey.delete(key);
    lifecycleBySessionKey.delete(key);
  };

  const recordOwnerUnavailable = (
    target: SessionResidentWorkspaceTarget,
    sessionId: string,
    reason?: string,
  ): SessionLifecycleSnapshot => {
    const key = sessionResidentSessionKeyOf(target, sessionId);
    const existing = unavailableLifecycleBySessionKey.get(key);
    if (existing) return existing;
    // 首帧前的 lifecycle 预查可能已返回 revision > 1。失联必须严格越过观察者见过的水位。
    const revision = (lifecycleBySessionKey.get(key)?.revision ?? 0) + 1;
    lifecycleBySessionKey.delete(key);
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
    const target = workspaceFieldsOf(pending.input);
    if (message.mode === "owner") {
      try {
        const owner = ownerBridge.acceptOwnerGrant(
          target, pending.input.sessionId, message.writeLeaseId, pending.input.childOf,
        );
        // 本地 subscribe 仍可能失败或被取消，只有端口确认绑定后才清掉上代失联状态。
        pending.resolve({ mode: "owner", owner });
      } catch (error) {
        pending.reject(error as Error);
      }
      return;
    }
    const workspaceKey = sessionResidentWorkspaceKey(target);
    const key = sessionResidentSessionKeyOf(target, pending.input.sessionId);
    if (pending.input.isCurrent?.() === false || pending.input.writeOnly ||
        ownerBridge.localOwner(target, pending.input.sessionId)) {
      trackBridgeWork(sendRelease(message.leaseId));
      pending.reject(createSessionResidentError("sessionResidentLeaseNotOwned", "Subscription was superseded"));
      return;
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
    const ids = leasesBySessionKey.get(key) ?? new Set<string>();
    ids.add(lease.leaseId);
    leasesBySessionKey.set(key, ids);
    lifecycleBySessionKey.set(key, { revision: lifecycleBySessionKey.get(key)?.revision ?? 0 });
    unavailableLifecycleBySessionKey.delete(key);
    pending.input.onReadonlyLease?.(lease.leaseId);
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
    const { sessionId } = pending.input;
    try {
      const owner = ownerBridge.acceptOwnerGrant(pending.input, sessionId, message.writeLeaseId);
      clearReadonlySessionState(pending.input, sessionId);
      if (pending.input.isDetached?.()) throw new Error("fault.connection.closed");
      ownerBridge.noteLocalOwner(owner);
    } catch (error) {
      pending.reject(error as Error);
      return;
    }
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

  function invalidateReadonlyLease(lease: SubscriberLeaseRecord, reason: string) {
    // 旧连接的失败与同 Host 另一 attachment 的新 ACK 可以交错。只有最后一条有效 lease
    // 失效才发布会话级故障；同一 owner 退场时 Main 会逐条通知，不能替后继连接推断故障。
    if (!currentLease(lease)) return;
    lease.unavailable = true;
    const key = sessionResidentSessionKeyOf(lease.target, lease.sessionId);
    for (const id of leasesBySessionKey.get(key) ?? []) {
      if (isActiveLease(id)) return;
    }
    recordOwnerUnavailable(lease.target, lease.sessionId, reason);
  }

  const handleReadonlyUnavailable = (
    message: SessionResidentReadonlyUnavailableMessage,
  ): void => {
    const lease = readonlyLeases.get(message.leaseId);
    if (!lease || lease.unavailable || lease.sessionId !== message.sessionId ||
        lease.workspaceKey !== sessionResidentWorkspaceKey(message) ||
        lease.target.workspacePath !== message.workspacePath) return;
    invalidateReadonlyLease(lease, message.reason ?? "owner-unavailable");
  };

  const handleReadonlyFrame = (message: SessionResidentReadonlyFrameMessage): void => {
    const lease = readonlyLeases.get(message.leaseId);
    if (!lease || lease.unavailable) return;
    if (lease.subscriptionId !== message.frame.subscriptionId ||
        message.frame.topic !== conversationTopic(lease.sessionId)) return;
    getScopedEmitter(readonlyFrameEmitters, lease.workspaceKey).fire(message);
  };

  const handleMessage = (raw: unknown): boolean => {
    if (!isSessionResidentMessageType(raw)) return false;
    if (disposed) return true;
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
        trackBridgeWork(ownerBridge.handleOwnerSubscribe(message as SessionResidentOwnerSubscribeMessage));
        return true;
      case SessionResidentMessageTypes.OwnerUnsubscribe:
        trackBridgeWork(ownerBridge.handleOwnerUnsubscribe(message as SessionResidentOwnerUnsubscribeMessage));
        return true;
      case SessionResidentMessageTypes.OwnerResync:
        trackBridgeWork(ownerBridge.handleOwnerResync(message as SessionResidentOwnerResyncMessage));
        return true;
      case SessionResidentMessageTypes.OwnerRead:
        trackBridgeWork(ownerBridge.handleOwnerRead(message as SessionResidentOwnerReadMessage));
        return true;
      case SessionResidentMessageTypes.OwnerTakeoverRequest:
        trackBridgeWork(ownerBridge.handleOwnerTakeoverRequest(message as SessionResidentOwnerTakeoverRequestMessage));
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

  const requestGrant = (
    input: SessionResidentBridgeAcquireInput,
  ): Promise<SessionResidentBridgeAcquireOutcome> => {
    return new Promise((resolve, reject) => {
      sendRequest(pendingAcquire, { resolve, reject, input }, {
        type: SessionResidentMessageTypes.Acquire,
        requestId: nextRequestId("acquire"),
        sessionId: input.sessionId,
        ...workspaceFieldsOf(input),
        options: input.options,
        ...(input.writeOnly ? { writeOnly: true } : {}),
        ...(input.childOf ? { childOf: input.childOf } : {}),
      });
    });
  };

  const acquire = async (
    input: SessionResidentBridgeAcquireInput,
  ): Promise<SessionResidentBridgeAcquireOutcome> => {
    const child = input.childOf;
    if (!child) return requestGrant(input);
    const parent = ownerBridge.localOwner(input, child.parentSessionId);
    if (!parent || parent.writeLeaseId !== child.parentWriteLeaseId || !input.writeOnly) {
      throw createSessionResidentError("sessionResidentOwnerRevoked", "Child binding requires the current parent grant");
    }
    // 反向绑定可能晚于原 stdio 命令结算。直到 Main 回包前保持父代在途，禁止整树交接越过该请求。
    return ownerBridge.runLocalOperation(input, parent.sessionId, () => requestGrant(input));
  };

  const takeover = (
    input: SessionResidentBridgeTakeoverInput,
  ): Promise<SessionResidentBridgeTakeoverOutcome> => {
    return new Promise((resolve, reject) => {
      sendRequest(pendingTakeover, { resolve, reject, input }, {
        type: SessionResidentMessageTypes.Takeover,
        requestId: nextRequestId("takeover"),
        sessionId: input.sessionId,
        ...workspaceFieldsOf(input),
      });
    });
  };

  const release = (leaseId: string): Promise<void> => {
    if (!readonlyLeases.has(leaseId)) return Promise.resolve();
    removeSubscriberLease(leaseId);
    return sendRelease(leaseId);
  };

  function sendRelease(leaseId: string): Promise<void> {
    return new Promise((resolve, reject) => {
      sendRequest(pendingRelease, { resolve, reject }, {
        type: SessionResidentMessageTypes.Release,
        requestId: nextRequestId("release"),
        leaseId,
      });
    });
  }

  const isActiveLease = (leaseId: string) => readonlyLeases.get(leaseId)?.unavailable === false;

  function currentLease(lease: SubscriberLeaseRecord): boolean {
    return !lease.unavailable && readonlyLeases.get(lease.leaseId) === lease;
  }

  function rejectLeaseRequest(lease: SubscriberLeaseRecord | undefined, reject: (error: Error) => void) {
    return (error: Error) => {
      // Hub 可先结算 pending 再发 readonly-unavailable。只有原路由仍有效时才撤读，旧回包不能污染重挂。
      if (lease && currentLease(lease) && isSessionResidentOwnerUnavailableError(error)) {
        invalidateReadonlyLease(lease, "read-owner-unavailable");
      }
      reject(error);
    };
  }

  const resync = (
    leaseId: string,
    params: { base: { logEpoch: string; seq: number } | null; forceSnapshot?: boolean },
  ): Promise<V4ConversationResyncResult> => {
    const lease = readonlyLeases.get(leaseId);
    if (!lease || !currentLease(lease)) {
      return Promise.reject(createSessionResidentError(
        "fault.subscription.notOwned", "Readonly subscription is not owned",
      ));
    }
    return new Promise((resolve, reject) => {
      sendRequest(pendingResync, {
        resolve: (result) => currentLease(lease) ? resolve(result) : reject(new Error("fault.subscription.notOwned")),
        reject: rejectLeaseRequest(lease, reject),
      }, {
        type: SessionResidentMessageTypes.Resync,
        requestId: nextRequestId("resync"),
        leaseId,
        base: params.base,
        ...(params.forceSnapshot !== undefined ? { forceSnapshot: params.forceSnapshot } : {}),
      });
    });
  };

  const read = (
    input: SessionResidentBridgeReadInput,
  ): Promise<SessionResidentBridgeReadOutcome> => {
    const { leaseId } = input;
    const lease = leaseId ? readonlyLeases.get(leaseId) : undefined;
    const matches = lease && !lease.unavailable && lease.sessionId === input.sessionId &&
      lease.workspaceKey === sessionResidentWorkspaceKey(input);
    if (leaseId ? !matches : input.method !== "getSessionLifecycle") {
      return Promise.reject(createSessionResidentError(
        "sessionResidentOwnerUnavailable", "Readonly lease is unavailable",
      ));
    }
    const key = sessionResidentSessionKeyOf(input, input.sessionId);
    const lifecycle = input.method === "getSessionLifecycle";
    const observation = lifecycleBySessionKey.get(key) ?? { revision: 0 };
    if (lifecycle) lifecycleBySessionKey.set(key, observation);
    return new Promise((resolve, reject) => {
      const finish: PendingRead["resolve"] = (outcome) => {
        if ((lease && (!currentLease(lease) || outcome.route !== "remote")) ||
            (!lease && lifecycleBySessionKey.get(key) !== observation)) {
          reject(createSessionResidentError("sessionResidentOwnerUnavailable", "Readonly route changed"));
          return;
        }
        if (lifecycle && outcome.route === "remote" && outcome.result !== null) {
          const parsed = sessionLifecycleSnapshotSchema.safeParse(outcome.result);
          if (!parsed.success || parsed.data.sessionId !== input.sessionId) {
            reject(createSessionResidentError("sessionResidentInvalidMessage", "Invalid owner lifecycle"));
            return;
          }
          // 同步记水位，避免同一批消息中的失联先于 await 续体触发。
          const current = lifecycleBySessionKey.get(key);
          if (current) current.revision = Math.max(current.revision, parsed.data.revision);
        }
        resolve(outcome);
      };
      sendRequest(pendingRead, { resolve: finish, reject: rejectLeaseRequest(lease, reject) }, {
        type: SessionResidentMessageTypes.Read,
        requestId: nextRequestId("read"),
        ...(leaseId ? { leaseId } : {}),
        sessionId: input.sessionId,
        ...workspaceFieldsOf(input),
        method: input.method,
        params: input.params,
      });
    });
  };

  const isReadonlySession = (
    target: SessionResidentWorkspaceTarget,
    sessionId: string,
  ): boolean => {
    const key = sessionResidentSessionKeyOf(target, sessionId);
    return leasesBySessionKey.has(key) || unavailableLifecycleBySessionKey.has(key);
  };

  const hasReadonlyLeaseForWorkspace = (target: SessionResidentWorkspaceTarget): boolean => {
    const workspaceKey = sessionResidentWorkspaceKey(target);
    for (const lease of readonlyLeases.values()) {
      if (lease.workspaceKey === workspaceKey) return true;
    }
    return false;
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    ownerBridge.dispose();
    for (const leaseId of readonlyLeases.keys()) {
      postMessage({ type: SessionResidentMessageTypes.Release, leaseId, requestId: nextRequestId("release") });
    }
    readonlyLeases.clear();
    leasesBySessionKey.clear();
    unavailableLifecycleBySessionKey.clear();
    lifecycleBySessionKey.clear();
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
    cleanup: trackBridgeWork,
    hasPendingWork: () => activeBridgeWork > 0 || ownerBridge.hasPendingWork() ||
      pendingAcquire.size > 0 || pendingRead.size > 0 || pendingResync.size > 0 ||
      pendingRelease.size > 0 || pendingTakeover.size > 0,
    release,
    resync,
    read,
    isReadonlySession,
    isOwnerRevoked: (target, sessionId) => ownerBridge.isOwnerRevoked(target, sessionId),
    hasReadonlyLeaseForWorkspace,
    getUnavailableLifecycle: (target, sessionId) =>
      unavailableLifecycleBySessionKey.get(sessionResidentSessionKeyOf(target, sessionId)) ?? null,
    recordOwnerUnavailable,
    isActiveLease,
    localOwner: ownerBridge.localOwner,
    runLocalOperation: ownerBridge.runLocalOperation,
    noteLocalOwner(owner) {
      ownerBridge.noteLocalOwner(owner);
      clearReadonlySessionState(owner.target, owner.sessionId);
    },
    runOwnerRelease: ownerBridge.runOwnerRelease,
    retireSubscription: ownerBridge.retireSubscription,
    onReadonlyFrame: (target, accepts) => (listener) =>
      getScopedEmitter(readonlyFrameEmitters, sessionResidentWorkspaceKey(target)).event(({ leaseId, frame }) => {
        if (!accepts || accepts(leaseId)) listener(frame);
      }),
    onReadonlyLifecycle: (target) =>
      getScopedEmitter(readonlyLifecycleEmitters, sessionResidentWorkspaceKey(target)).event,
    dispose,
  };
}

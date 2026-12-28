// Host 与 Main 的唯一请求关联层：出站请求先校验、登记再投递；入站按方向交给 owner 或只读端。
import {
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
  type SessionResidentReleaseMessage,
  type SessionResidentReleaseResultMessage,
  type SessionResidentResyncMessage,
  type SessionResidentResyncResultMessage,
  type SessionResidentTakeoverMessage,
  type SessionResidentTakeoverResultMessage,
} from "@zcode/shared/session-resident";
import type {
  PendingAcquire,
  PendingRead,
  PendingRelease,
  PendingResync,
  PendingTakeover,
  SessionResidentBridge,
  SessionResidentBridgeAcquireInput,
  SessionResidentBridgeAcquireOutcome,
  SessionResidentBridgeOptions,
  SessionResidentBridgeTakeoverInput,
  SessionResidentBridgeTakeoverOutcome,
  SubscriberLeaseRecord,
} from "./bridge-types.js";
import { createSessionResidentOwnerBridge } from "./owner-bridge.js";
import type { SessionResidentOwnerBridge } from "./owner-types.js";
import { createReadonlySubscriber } from "./readonly-subscriber.js";
import {
  NOOP_SESSION_RESIDENT_HOST_LOGGER,
  createSessionResidentError,
  sessionResidentErrorMessage,
  sessionResidentSessionKeyOf,
  workspaceFieldsOf,
} from "./utils.js";

// 修复原因（2026-12-29）：五类回包都必须先摘除原请求再结算，避免同步回调重入时重复命中。
function takePending<T>(requests: Map<string, T>, requestId: string): T | undefined {
  const pending = requests.get(requestId);
  if (pending) requests.delete(requestId);
  return pending;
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

  let activeBridgeWork = 0;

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

  const subscriber = createReadonlySubscriber({
    logger,
    nextRequestId,
    sendRelease,
    sendResync: (entry, message) => sendRequest(pendingResync, entry, message),
    sendRead: (entry, message) => sendRequest(pendingRead, entry, message),
  });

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

  const handleAcquireResult = (message: SessionResidentAcquireResultMessage): void => {
    const pending = takePending(pendingAcquire, message.requestId);
    if (!pending) return;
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
    subscriber.attachLease(key, lease);
    pending.input.onReadonlyLease?.(lease.leaseId);
    pending.resolve({
      mode: "readonly",
      leaseId: lease.leaseId,
      ownerHostId: lease.ownerHostId,
      result: message.result,
    });
  };

  const handleTakeoverResult = (message: SessionResidentTakeoverResultMessage): void => {
    const pending = takePending(pendingTakeover, message.requestId);
    if (!pending) return;
    if (!message.ok) {
      pending.reject(
        createSessionResidentError(message.code ?? "sessionResidentTakeoverRejected", message.error),
      );
      return;
    }
    const { sessionId } = pending.input;
    try {
      const owner = ownerBridge.acceptOwnerGrant(pending.input, sessionId, message.writeLeaseId);
      subscriber.clearReadonlySessionState(pending.input, sessionId);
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
    const pending = takePending(pendingRelease, message.requestId);
    if (!pending) return;
    if (message.ok) {
      pending.resolve();
      return;
    }
    pending.reject(
      createSessionResidentError(message.code ?? "sessionResidentReleaseFailed", message.error),
    );
  };

  const handleResyncResult = (message: SessionResidentResyncResultMessage): void => {
    const pending = takePending(pendingResync, message.requestId);
    if (!pending) return;
    if (message.ok) {
      pending.resolve(message.result);
      return;
    }
    pending.reject(
      createSessionResidentError(message.code ?? "sessionResidentResyncFailed", message.error),
    );
  };

  const handleReadResult = (message: SessionResidentReadResultMessage): void => {
    const pending = takePending(pendingRead, message.requestId);
    if (!pending) return;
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
        subscriber.handleReadonlyFrame(message);
        return true;
      case SessionResidentMessageTypes.ReadonlyUnavailable:
        subscriber.handleReadonlyUnavailable(message);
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

  function sendRelease(leaseId: string): Promise<void> {
    return new Promise((resolve, reject) => {
      sendRequest(pendingRelease, { resolve, reject }, {
        type: SessionResidentMessageTypes.Release,
        requestId: nextRequestId("release"),
        leaseId,
      });
    });
  }

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    ownerBridge.dispose();
    subscriber.dispose((leaseId) => {
      postMessage({ type: SessionResidentMessageTypes.Release, leaseId, requestId: nextRequestId("release") });
    });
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
    release: subscriber.release,
    resync: subscriber.resync,
    read: subscriber.read,
    isReadonlySession: subscriber.isReadonlySession,
    isOwnerRevoked: (target, sessionId) => ownerBridge.isOwnerRevoked(target, sessionId),
    hasReadonlyLeaseForWorkspace: subscriber.hasReadonlyLeaseForWorkspace,
    getUnavailableLifecycle: subscriber.getUnavailableLifecycle,
    recordOwnerUnavailable: subscriber.recordOwnerUnavailable,
    isActiveLease: subscriber.isActiveLease,
    localOwner: ownerBridge.localOwner,
    runLocalOperation: ownerBridge.runLocalOperation,
    noteLocalOwner(owner) {
      ownerBridge.noteLocalOwner(owner);
      subscriber.clearReadonlySessionState(owner.target, owner.sessionId);
    },
    runOwnerRelease: ownerBridge.runOwnerRelease,
    retireSubscription: ownerBridge.retireSubscription,
    onReadonlyFrame: subscriber.onReadonlyFrame,
    onReadonlyLifecycle: subscriber.onReadonlyLifecycle,
    dispose,
  };
}

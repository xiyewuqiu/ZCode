// Host 侧 owner 角色实现：
// - 用内部可信连接（connectionId = session-resident:<leaseId>）订阅本 Host 真实 agentService；
// - 只转发该 lease 的 subscriptionId 对应原始 v4 物理帧；
// - 响应 main 的 owner-unsubscribe/owner-resync/owner-read；
// - 本地 owner 会话 stopping/faulted 或 Host dispose 时上报 owner-unavailable。
import type { IDisposable } from "@zcode/rpc";
import type { IZCodeAgentService, ZCodeAgentSessionTarget } from "@zcode/services";
import { releaseIdleSessionForTakeover } from "@zcode/services/node";
import type { SessionLifecycleSnapshot } from "@zcode/shared";
import {
  SESSION_RESIDENT_ERROR_CODES,
  SessionResidentMessageTypes,
  residentReadMatchesTarget,
  sessionResidentWorkspaceKey,
  type SessionResidentAcquireMessage,
  type SessionResidentOwnerReadMessage,
  type SessionResidentOwnerReadResultMessage,
  type SessionResidentOwnerResyncMessage,
  type SessionResidentOwnerResyncResultMessage,
  type SessionResidentOwnerSubscribeMessage,
  type SessionResidentOwnerSubscribeResultMessage,
  type SessionResidentOwnerTakeoverRequestMessage,
  type SessionResidentOwnerTakeoverResultMessage,
  type SessionResidentOwnerUnavailableMessage,
  type SessionResidentOwnerUnsubscribeMessage,
  type SessionResidentOwnerUnsubscribeResultMessage,
  type SessionResidentSubscribeOptions,
  type SessionResidentWorkspaceTarget,
} from "@zcode/shared/session-resident";
import {
  conversationTopic,
  type ConversationTopicWireCandidate,
} from "@zcode/shared/zcode-protocol-v4";
import {
  NOOP_SESSION_RESIDENT_HOST_LOGGER,
  createSessionResidentError,
  createSessionResidentOwnerRevokedError,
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
  isDraining?: () => boolean;
  releaseIdleSessionForTakeover?: (
    base: IZCodeAgentService,
    params: ZCodeAgentSessionTarget,
  ) => Promise<boolean>;
}

/** main 授予的本轮归属；异步回调只能操作捕获的实例，不能按 sessionId 重查并操作新一轮。 */
export interface SessionResidentLocalOwner {
  readonly target: SessionResidentWorkspaceTarget;
  readonly sessionId: string;
  readonly writeLeaseId: string;
}

type ChildOf = NonNullable<SessionResidentAcquireMessage["childOf"]>;

interface LocalOwner extends SessionResidentLocalOwner {
  // 关联到原对象而非 sessionId；child 的 writeLeaseId 仅是本次 binding generation。
  parent?: LocalOwner;
  kind?: ChildOf["kind"];
  takeoverRequestId?: string;
  announced: boolean;
  releasing: boolean;
  retiring: Set<Promise<void>>;
  interrupted?: string;
  runtimeReleased?: boolean;
  closeReason?: string;
}

export interface SessionResidentOwnerBridge {
  handleOwnerSubscribe(message: SessionResidentOwnerSubscribeMessage): Promise<void>;
  handleOwnerUnsubscribe(message: SessionResidentOwnerUnsubscribeMessage): Promise<void>;
  handleOwnerResync(message: SessionResidentOwnerResyncMessage): Promise<void>;
  handleOwnerRead(message: SessionResidentOwnerReadMessage): Promise<void>;
  handleOwnerTakeoverRequest(message: SessionResidentOwnerTakeoverRequestMessage): Promise<void>;
  acceptOwnerGrant(
    target: SessionResidentWorkspaceTarget,
    sessionId: string,
    writeLeaseId?: string,
    childOf?: ChildOf,
  ): SessionResidentLocalOwner;
  retireSubscription(grant: SessionResidentLocalOwner, operation: () => Promise<void>): Promise<void>;
  localOwner(target: SessionResidentWorkspaceTarget, sessionId: string): SessionResidentLocalOwner | undefined;
  runLocalOperation<T>(
    target: SessionResidentWorkspaceTarget,
    sessionId: string,
    operation: () => Promise<T>,
  ): Promise<T>;
  noteLocalOwner(owner: SessionResidentLocalOwner): void;
  runOwnerRelease<T>(
    grants: readonly SessionResidentLocalOwner[],
    operation: () => Promise<T>,
    closeReason: (result: T, sessionId: string) => string | undefined,
  ): Promise<T>;
  isOwnerRevoked(target: SessionResidentWorkspaceTarget, sessionId: string): boolean;
  hasPendingWork(): boolean;
  dispose(): void;
}

// 与 zcodeAgentConnectionScope 的首帧暂存限额相同，不按超时或丢半个逻辑帧兜底。
const MAX_PENDING_OWNERSHIP_FRAMES = 1_024;
const MAX_PENDING_OWNERSHIP_BYTES = 32 * 1024 * 1024;
const STAGING_OVERFLOW = "fault.subscription.initialFrameStagingOverflow";

interface PendingOwnerSubscription {
  owner: LocalOwner;
  topic: string;
  workspaceKey: string;
  frames: ConversationTopicWireCandidate[];
  stagedBytes: number;
  overflow: boolean;
  cancelled: boolean;
  settled: PromiseWithResolvers<void>;
  cleanupFailure?: Error;
}

interface OwnerLeaseRecord {
  base: IZCodeAgentService;
  owner: LocalOwner;
  capabilities: SessionResidentSubscribeOptions;
  leaseId: string;
  target: SessionResidentWorkspaceTarget;
  workspaceKey: string;
  sessionId: string;
  subscriptionId: string;
  connectionId: string;
  topic: string;
}

interface OwnerWorkspaceBinding {
  frameDisposable: IDisposable;
  ownerSessions: Map<string, IDisposable>;
  runtime?: { identity: string; generation: number; unavailable?: boolean };
}

export function createSessionResidentOwnerBridge(
  options: SessionResidentOwnerBridgeOptions,
): SessionResidentOwnerBridge {
  const logger = options.logger ?? NOOP_SESSION_RESIDENT_HOST_LOGGER;
  const ownerLeases = new Map<string, OwnerLeaseRecord>();
  const ownerWorkspaceBindings = new Map<string, OwnerWorkspaceBinding>();
  const localOwnerSessions = new Map<string, LocalOwner>();
  const revokedOwnerSessions = new Set<string>();
  const localOperations = new Map<string, number>();
  const pendingOwnerSubscriptions = new Map<string, PendingOwnerSubscription>();
  const retiringLeases = new Map<string, Promise<void>>();
  const releaseIdle = options.releaseIdleSessionForTakeover ?? releaseIdleSessionForTakeover;
  let disposed = false;
  let runtimeListener: IDisposable | undefined;

  const keyOf = (owner: SessionResidentLocalOwner) =>
    sessionResidentSessionKeyOf(owner.target, owner.sessionId);

  function sameWorkspace(owner: LocalOwner, target: SessionResidentWorkspaceTarget): boolean {
    return owner.target.workspacePath === target.workspacePath &&
      owner.target.workspaceIdentity === (target.workspaceIdentity?.trim() || undefined);
  }

  function localOwner(target: SessionResidentWorkspaceTarget, sessionId: string) {
    const current = localOwnerSessions.get(sessionResidentSessionKeyOf(target, sessionId));
    if (disposed || !current || !sameWorkspace(current, target)) return undefined;
    for (let node: LocalOwner | undefined = current; node; node = node.parent) {
      if (!node.announced || node.releasing || node.closeReason || localOwnerSessions.get(keyOf(node)) !== node) {
        return undefined;
      }
    }
    return current;
  }

  function subscriptionParams(lease: OwnerLeaseRecord) {
    return {
      ...workspaceFieldsOf(lease.target),
      subscriptionId: lease.subscriptionId,
      runtimePolicy: "existing-only" as const,
      __zcodeTrustedV4UnsubscribeRoute: { topic: lease.topic, connectionId: lease.connectionId },
    };
  }

  async function retireSubscription(grant: SessionResidentLocalOwner, operation: () => Promise<void>): Promise<void> {
    const owner = localOwnerSessions.get(keyOf(grant));
    if (!owner || owner !== grant) return;
    // attachment 退订也可能与 CLI 释放交错，先挂屏障再发请求，不能把移除本地路由当作完成。
    const retired = Promise.withResolvers<void>();
    owner.retiring.add(retired.promise);
    try {
      await operation();
    } catch (error) {
      if (owner.releasing) owner.interrupted = "unsubscribe-failed";
      throw error;
    } finally {
      owner.retiring.delete(retired.promise);
      retired.resolve();
      settleLocalOwner(owner);
    }
  }

  function unsubscribeLease(lease: OwnerLeaseRecord): Promise<void> {
    // 先摘帧、登记本次结算，再进入可能同步重入的 base。重复撤销只能等原请求，不能提前回成功。
    const existing = retiringLeases.get(lease.leaseId);
    if (existing) return existing;
    const retired = Promise.withResolvers<void>();
    retiringLeases.set(lease.leaseId, retired.promise);
    const cleanup = async () => lease.base.unsubscribeConversationV4(subscriptionParams(lease));
    // dispose 后 owner 已摘除，但迟到的订阅 ACK 仍属于捕获的 base 和独立的 lease 连接。
    const result = disposed ? cleanup() : retireSubscription(lease.owner, cleanup);
    void result.then(retired.resolve, retired.reject);
    return retired.promise.finally(() => { retiringLeases.delete(lease.leaseId); });
  }

  function retireLease(lease: OwnerLeaseRecord, pending?: PendingOwnerSubscription): Promise<void> {
    return unsubscribeLease(lease).catch((error: unknown) => {
      if (pending) pending.cleanupFailure = error instanceof Error ? error : new Error(String(error));
      logger.warn("[session-resident] failed to unsubscribe retired lease", {
        leaseId: lease.leaseId,
        error: sessionResidentErrorMessage(error),
      });
    });
  }

  function cancelSubscription(pending: PendingOwnerSubscription): void {
    pending.cancelled = true;
    pending.frames.length = 0;
  }

  function dropOwnerLeases(owner: LocalOwner): Promise<void[]> {
    const cleanups: Promise<void>[] = [];
    // 生命周期失联同样只能封帧，不能提前删除在途记录。迟到 ACK 的 finally 才能解除屏障。
    for (const pending of pendingOwnerSubscriptions.values()) {
      if (pending.owner === owner) cancelSubscription(pending);
    }
    for (const [leaseId, lease] of ownerLeases) {
      if (lease.owner !== owner) continue;
      ownerLeases.delete(leaseId);
      cleanups.push(retireLease(lease));
    }
    return Promise.all(cleanups);
  }

  function forgetOwner(owner: LocalOwner): Promise<void[]> {
    const key = keyOf(owner);
    if (localOwnerSessions.get(key) !== owner) return Promise.resolve([]);
    const retired = dropOwnerLeases(owner);
    localOwnerSessions.delete(key);
    const workspaceKey = sessionResidentWorkspaceKey(owner.target);
    const binding = ownerWorkspaceBindings.get(workspaceKey);
    binding?.ownerSessions.get(owner.sessionId)?.dispose();
    binding?.ownerSessions.delete(owner.sessionId);
    if (binding && binding.ownerSessions.size === 0) {
      ownerWorkspaceBindings.delete(workspaceKey);
      binding.frameDisposable.dispose();
    }
    return retired;
  }

  function ownerFields(owner: LocalOwner) {
    return {
      ...workspaceFieldsOf(owner.target),
      sessionId: owner.sessionId,
      writeLeaseId: owner.writeLeaseId,
    };
  }

  function forwardOwnerFrame(workspaceKey: string, frame: ConversationTopicWireCandidate): void {
    // ACK 与首帧可以在同一次 stdio 读取中同步分发。先按工作区和主题暂存，
    // 等 ACK 返回真实 subscriptionId 后再筛选，不能把并发订阅的帧转给另一端。
    let frameBytes: number | undefined;
    for (const pending of pendingOwnerSubscriptions.values()) {
      if (pending.cancelled || pending.overflow || pending.workspaceKey !== workspaceKey || pending.topic !== frame.topic)
        continue;
      frameBytes ??= Buffer.byteLength(JSON.stringify(frame), "utf8");
      if (pending.frames.length >= MAX_PENDING_OWNERSHIP_FRAMES ||
          pending.stagedBytes + frameBytes > MAX_PENDING_OWNERSHIP_BYTES) {
        pending.overflow = true;
        pending.frames.length = 0;
        continue;
      }
      pending.frames.push(frame);
      pending.stagedBytes += frameBytes;
    }
    for (const lease of ownerLeases.values()) {
      if (
        lease.workspaceKey !== workspaceKey || lease.subscriptionId !== frame.subscriptionId ||
        lease.topic !== frame.topic || lease.owner.closeReason
      ) {
        continue;
      }
      options.postMessage({
        type: SessionResidentMessageTypes.Frame,
        leaseId: lease.leaseId,
        frame,
      });
    }
  }

  function notifySessionUnavailable(owner: LocalOwner, reason: string): void {
    options.postMessage({
      type: SessionResidentMessageTypes.OwnerUnavailable,
      ...ownerFields(owner),
      reason,
    } satisfies SessionResidentOwnerUnavailableMessage);
  }

  function invalidateObservers(owner: LocalOwner, reason: string): void {
    if (disposed || owner.closeReason || localOwnerSessions.get(keyOf(owner)) !== owner) return;
    // releaseIdle 自身会发 stopping。先记住原代通知，不能以此撤销握手；若释放失败，
    // 真正发生的故障仍须送达观察者，不能把已失效的订阅当成正常连接继续使用。
    if (owner.releasing) {
      if (reason !== "stopping" || !owner.interrupted) owner.interrupted = reason;
      return;
    }
    void dropOwnerLeases(owner);
    notifySessionUnavailable(owner, reason);
  }

  function handleOwnerLifecycle(owner: LocalOwner, snapshot: SessionLifecycleSnapshot): void {
    if (snapshot.sessionId !== owner.sessionId) return;
    if (snapshot.state === "stopping" || snapshot.state === "faulted") {
      invalidateObservers(owner, snapshot.state);
    }
  }

  function ensureOwnerWorkspaceBinding(base: IZCodeAgentService, owner: LocalOwner): void {
    // 进程意外退出时不会保证逐个 session 发 faulted。与连接门面一样，在 unavailable
    // 而非下一次 available 失效原代；只撤观察者，不能根据 Worker 失联推断写权可交接。
    runtimeListener ??= base.onAgentRuntimeLifecycle?.((event) => {
      const { workspaceKey, runtimeIdentity: { identity, generation } } = event;
      const binding = ownerWorkspaceBindings.get(workspaceKey);
      if (!binding || event.runtimeIdentity.workspaceKey !== workspaceKey ||
          sessionResidentWorkspaceKey(event) !== workspaceKey) return;
      const previous = binding.runtime;
      if (previous && (previous.generation > generation ||
          (previous.generation === generation && (previous.identity !== identity ||
            previous.unavailable || event.state === "available")))) return;
      binding.runtime = { identity, generation, unavailable: event.state !== "available" };
      // 首次启动的 available 属于正在等待的订阅。已有活代直接被替换时，即使漏掉旧代
      // unavailable，也必须撤掉旧连接，并作废仍在等待释放证明的整树交接。
      if (event.state === "available" && (!previous || previous.unavailable)) return;
      const affected = Array.from(binding.ownerSessions.keys(), (id) =>
        localOwnerSessions.get(sessionResidentSessionKeyOf(event, id)));
      for (const owner of affected) {
        if (owner) invalidateObservers(owner, "worker-unavailable");
      }
    });
    const { target, sessionId } = owner;
    const workspaceKey = sessionResidentWorkspaceKey(target);
    let binding = ownerWorkspaceBindings.get(workspaceKey);
    if (!binding) {
      const frameDisposable = base.onDynamicConversationFrame(target)((frame) => {
        forwardOwnerFrame(workspaceKey, frame);
      });
      binding = { frameDisposable, ownerSessions: new Map() };
      ownerWorkspaceBindings.set(workspaceKey, binding);
    }
    if (binding.ownerSessions.has(sessionId)) return;
    const lifecycle = base.onDynamicSessionLifecycle(target)((snapshot) => {
      handleOwnerLifecycle(owner, snapshot);
    });
    binding.ownerSessions.set(sessionId, lifecycle);
  }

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
    const key = sessionResidentSessionKeyOf(target, message.sessionId);
    const owner = localOwnerSessions.get(key);
    if (options.isDraining?.() || owner?.releasing || owner?.closeReason) {
      replyError(createSessionResidentError(SESSION_RESIDENT_ERROR_CODES.ownerBusy, "Session is draining"));
      return;
    }
    if (!owner || disposed ||
        owner.target.workspacePath !== target.workspacePath ||
        owner.target.workspaceIdentity !== target.workspaceIdentity) {
      replyError(createSessionResidentOwnerRevokedError(message.sessionId));
      return;
    }
    if (ownerLeases.has(message.leaseId) || pendingOwnerSubscriptions.has(message.leaseId) ||
        retiringLeases.has(message.leaseId)) {
      replyError(new Error("Readonly lease is already in use"));
      return;
    }
    const pending: PendingOwnerSubscription = {
      owner,
      workspaceKey: sessionResidentWorkspaceKey(target),
      topic: conversationTopic(message.sessionId),
      frames: [], stagedBytes: 0, overflow: false, cancelled: false,
      settled: Promise.withResolvers<void>(),
    };
    pendingOwnerSubscriptions.set(message.leaseId, pending);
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
      message.options,
    );
    let attached: OwnerLeaseRecord | undefined;
    let acknowledged = false;
    try {
      ensureOwnerWorkspaceBinding(base, owner);
      const result = await base.subscribeConversationV4(
        params as unknown as Parameters<IZCodeAgentService["subscribeConversationV4"]>[0],
      );
      const ownerLease: OwnerLeaseRecord = {
        base,
        owner,
        capabilities: message.options,
        leaseId: message.leaseId,
        target,
        workspaceKey: pending.workspaceKey,
        sessionId: message.sessionId,
        subscriptionId: result.ack.subscriptionId,
        connectionId,
        topic: pending.topic,
      };
      attached = ownerLease;
      const binding = ownerWorkspaceBindings.get(pending.workspaceKey);
      if (!pending.cancelled && binding && !binding.runtime && typeof runtimeListener?.dispose === "function") {
        // Worker 可能早于本 Host 首条会话监听已启动；只读现存实例身份，不为登记唤醒进程。
        const runtime = await base.getWorkspaceRuntimeIdentity(target);
        const current = ownerWorkspaceBindings.get(pending.workspaceKey);
        const observed = current?.runtime;
        if (runtime.workspaceKey !== pending.workspaceKey || current !== binding ||
            (observed && (observed.identity !== runtime.identity || observed.generation !== runtime.generation))) {
          throw createSessionResidentOwnerRevokedError(message.sessionId);
        }
        binding.runtime ??= runtime;
      }
      // 订阅 ACK 可晚于对端 detach、取消或本轮 owner 释放，不能重新挂上转发。
      if (pending.cancelled || pendingOwnerSubscriptions.get(message.leaseId) !== pending ||
          !binding || binding.runtime?.unavailable || options.getAgentService() !== base ||
          localOwnerSessions.get(key) !== owner || owner.closeReason || owner.releasing || disposed)
        throw createSessionResidentOwnerRevokedError(message.sessionId);
      if (pending.overflow) throw createSessionResidentError(STAGING_OVERFLOW, STAGING_OVERFLOW);
      noteLocalOwner(owner);
      pendingOwnerSubscriptions.delete(message.leaseId);
      ownerLeases.set(message.leaseId, ownerLease);
      options.postMessage({
        type: SessionResidentMessageTypes.OwnerSubscribeResult,
        requestId: message.requestId,
        ok: true,
        result,
      } satisfies SessionResidentOwnerSubscribeResultMessage);
      acknowledged = true;
      for (const frame of pending.frames) {
        if (ownerLeases.get(message.leaseId) !== ownerLease) break;
        if (frame.subscriptionId !== ownerLease.subscriptionId) continue;
        options.postMessage({ type: SessionResidentMessageTypes.Frame, leaseId: message.leaseId, frame });
      }
    } catch (error) {
      if (attached && (pendingOwnerSubscriptions.get(message.leaseId) === pending ||
          ownerLeases.get(message.leaseId) === attached || disposed)) {
        if (ownerLeases.get(message.leaseId) === attached) ownerLeases.delete(message.leaseId);
        await retireLease(attached, pending);
      }
      if (!acknowledged) replyError(error);
      else if (localOwnerSessions.get(key) === owner) notifySessionUnavailable(owner, "frame-delivery-failed");
    } finally {
      if (pendingOwnerSubscriptions.get(message.leaseId) === pending) {
        pendingOwnerSubscriptions.delete(message.leaseId);
      }
      pending.settled.resolve();
      settleLocalOwner(owner);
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
    // 取消只封帧，原 subscribe 仍可能在 CLI 中物化。等迟到 ACK 退订完成再解除交接屏障。
    const pending = pendingOwnerSubscriptions.get(message.leaseId);
    if (pending) {
      cancelSubscription(pending);
      await pending.settled.promise;
      if (pending.cleanupFailure) replyError(pending.cleanupFailure);
      else replyOk();
      return;
    }
    const lease = ownerLeases.get(message.leaseId);
    if (lease) ownerLeases.delete(message.leaseId);
    try {
      // 失联或交接可能已经发起退订，不能以映射缺席代替原 CLI 请求的结果。
      if (lease) await unsubscribeLease(lease);
      else await retiringLeases.get(message.leaseId);
    } catch (error) {
      replyError(error);
      return;
    }
    replyOk();
  };

  const handleOwnerResync = async (message: SessionResidentOwnerResyncMessage): Promise<void> => {
    const reply = (payload: SessionResidentOwnerResyncResultMessage) =>
      options.postMessage(payload);
    const lease = ownerLeases.get(message.leaseId);
    if (!lease || disposed || options.isDraining?.() || localOwner(lease.target, lease.sessionId) !== lease.owner) {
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
        ...subscriptionParams(lease),
        base: message.base,
        ...(message.forceSnapshot !== undefined ? { forceSnapshot: message.forceSnapshot } : {}),
      });
      if (ownerLeases.get(message.leaseId) !== lease || options.getAgentService() !== base ||
          localOwner(lease.target, lease.sessionId) !== lease.owner) {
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
          (message.leaseId && (lease?.owner !== owner || lease.connectionId !== message.connectionId))) {
        throw createSessionResidentOwnerRevokedError(message.sessionId);
      }
      // 实际占用由 Worker 判定，不能让已断开的观察者无限阻塞交接。旧读回包只认原对象。
      if (disposed || options.isDraining?.() || owner.releasing || owner.closeReason) {
        throw createSessionResidentError(SESSION_RESIDENT_ERROR_CODES.ownerBusy, "Session is draining");
      }
      const result = await dispatchOwnerRead(base, message, lease);
      if (options.getAgentService() !== base || localOwnerSessions.get(key) !== owner || owner.releasing || owner.closeReason ||
          (lease && ownerLeases.get(lease.leaseId) !== lease)) {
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

  function acceptOwnerGrant(
    target: SessionResidentWorkspaceTarget,
    sessionId: string,
    writeLeaseId?: string,
    childOf?: ChildOf,
  ): LocalOwner {
    const key = sessionResidentSessionKeyOf(target, sessionId);
    const current = localOwnerSessions.get(key);
    const parent = childOf && localOwner(target, childOf.parentSessionId);
    // 重订普通 acquire 只复用已有对象，不擦掉继承链；显式绑定不能把独立 owner 改挂到另一父代。
    if (!writeLeaseId?.trim() || disposed || current?.releasing || current?.closeReason ||
        (current && (current.writeLeaseId !== writeLeaseId || !sameWorkspace(current, target))) ||
        (childOf && (!parent || parent === current || parent.writeLeaseId !== childOf.parentWriteLeaseId ||
          (current && (current.parent !== parent || current.kind !== childOf.kind))))) {
      throw createSessionResidentOwnerRevokedError(sessionId);
    }
    if (current) return current;
    const owner: LocalOwner = {
      target: workspaceFieldsOf(target), sessionId, writeLeaseId,
      ...(parent && childOf ? { parent, kind: childOf.kind } : {}),
      announced: false, releasing: false, retiring: new Set(),
    };
    localOwnerSessions.set(key, owner);
    return owner;
  }

  function noteLocalOwner(grant: SessionResidentLocalOwner): void {
    const owner = localOwnerSessions.get(keyOf(grant));
    if (disposed || !owner || owner !== grant || owner.releasing || owner.closeReason ||
        (owner.parent && localOwner(owner.target, owner.parent.sessionId) !== owner.parent)) {
      throw createSessionResidentOwnerRevokedError(grant.sessionId);
    }
    if (owner.announced) return;
    const base = options.getAgentService();
    if (!base) throw createSessionResidentOwnerRevokedError(grant.sessionId);
    ensureOwnerWorkspaceBinding(base, owner);
    owner.announced = true;
    revokedOwnerSessions.delete(keyOf(owner));
  }

  function hasPendingSubscribe(owner: LocalOwner): boolean {
    for (const pending of pendingOwnerSubscriptions.values()) {
      if (pending.owner === owner) return true;
    }
    return false;
  }

  function settleLocalOwner(owner: LocalOwner): void {
    const key = keyOf(owner);
    if (localOwnerSessions.get(key) !== owner || owner.releasing || localOperations.has(key) ||
        owner.retiring.size > 0 || hasPendingSubscribe(owner)) return;
    if (owner.closeReason) {
      void forgetOwner(owner);
      notifySessionUnavailable(owner, owner.closeReason);
    } else if (!owner.announced) {
      // 并发首次订阅中，一个失败不能撤掉另一个仍在使用的 grant。
      void forgetOwner(owner);
      options.postMessage({
        type: SessionResidentMessageTypes.OwnerRelease,
        ...ownerFields(owner),
      });
    }
  }

  async function runLocalOperation<T>(
    target: SessionResidentWorkspaceTarget,
    sessionId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const key = sessionResidentSessionKeyOf(target, sessionId);
    const current = localOwnerSessions.get(key);
    if (disposed || current?.closeReason) throw createSessionResidentOwnerRevokedError(sessionId);
    if (options.isDraining?.()) throw createSessionResidentError(SESSION_RESIDENT_ERROR_CODES.ownerBusy, "Host is draining");
    if (current?.releasing) {
      throw createSessionResidentError(
        SESSION_RESIDENT_ERROR_CODES.takeoverInProgress, "Session takeover is in progress",
      );
    }
    // 首次 acquire 和 base 写入之间不能留出未计入的空隙；所有 attachment 共用此计数。
    localOperations.set(key, (localOperations.get(key) ?? 0) + 1);
    try {
      return await operation();
    } finally {
      const count = (localOperations.get(key) ?? 1) - 1;
      if (count > 0) localOperations.set(key, count);
      else localOperations.delete(key);
      const owner = localOwnerSessions.get(key);
      if (owner) settleLocalOwner(owner);
    }
  }

  function canRelease(owner: LocalOwner, ownOperations: number): boolean {
    return !owner.releasing && !owner.closeReason && owner.retiring.size === 0 &&
      (localOperations.get(keyOf(owner)) ?? 0) === ownOperations && !hasPendingSubscribe(owner);
  }

  function busy() {
    return createSessionResidentError(SESSION_RESIDENT_ERROR_CODES.ownerBusy, "Session tree has not drained");
  }

  function fenceTrees(grants: readonly SessionResidentLocalOwner[], ownOperations: number) {
    // 反向遍历父对象得到叶优先顺序。预检整批后同步封写，任何分支不满足都不能先卸载别的分支。
    const children = new Map<LocalOwner, LocalOwner[]>();
    for (const owner of localOwnerSessions.values()) {
      if (!owner.parent) continue;
      const siblings = children.get(owner.parent) ?? [];
      siblings.push(owner);
      children.set(owner.parent, siblings);
    }
    const seen = new Set<LocalOwner>();
    const trees = grants.map((grant) => {
      const root = localOwner(grant.target, grant.sessionId);
      if (!root || root !== grant) throw createSessionResidentOwnerRevokedError(grant.sessionId);
      const nodes = [root];
      for (const node of nodes) {
        if (seen.has(node) || !node.announced || !canRelease(node, node === root ? ownOperations : 0)) throw busy();
        seen.add(node);
        for (const child of children.get(node) ?? []) nodes.push(child);
      }
      return { root, nodes: nodes.reverse() };
    });
    for (const node of seen) node.releasing = true;
    return trees;
  }

  function assertFenced(nodes: readonly LocalOwner[], base: IZCodeAgentService) {
    if (disposed || options.getAgentService() !== base || nodes.some((node) =>
      localOwnerSessions.get(keyOf(node)) !== node || !node.releasing ||
      (node.interrupted && node.interrupted !== "stopping"))) throw busy();
  }

  async function releaseRuntimes(nodes: readonly LocalOwner[], base: IZCodeAgentService, closing?: LocalOwner) {
    for (const node of nodes) {
      // close/delete 自身是根的真实结算，不能先把根卸载再请求关闭。
      if (node === closing) continue;
      let released: boolean;
      try {
        released = await releaseIdle(base, { ...node.target, sessionId: node.sessionId });
      } catch (error) {
        // 旧协议、通道断开和明确 busy 都没有排空证明。关闭/删除与接管向上返回相同的拒绝语义。
        logger.warn("[session-resident] failed to confirm idle release", {
          sessionId: node.sessionId, error: sessionResidentErrorMessage(error),
        });
        throw busy();
      }
      if (released !== true) throw busy();
      assertFenced(nodes, base);
    }
  }

  async function drainSubscriptions(nodes: readonly LocalOwner[]) {
    await Promise.all(nodes.map((node) => dropOwnerLeases(node)));
    // 封写后原 attachment 仍可摘除。等已发出的退订实际结算，并在提交处再次复核。
    await Promise.all(nodes.flatMap((node) => [...node.retiring]));
  }

  function cancelRelease(owner: LocalOwner): void {
    owner.releasing = false;
    delete owner.takeoverRequestId;
    const interrupted = owner.interrupted;
    delete owner.interrupted;
    if (interrupted && interrupted !== "stopping") invalidateObservers(owner, interrupted);
  }

  async function runOwnerRelease<T>(
    grants: readonly SessionResidentLocalOwner[],
    operation: () => Promise<T>,
    closeReason: (result: T, sessionId: string) => string | undefined,
  ): Promise<T> {
    const base = options.getAgentService();
    if (!base || options.isDraining?.()) throw busy();
    const trees = fenceTrees(grants, 1);
    try {
      for (const { root, nodes } of trees) {
        if (nodes.length > 1) await releaseRuntimes(nodes, base, root);
      }
      for (const { nodes } of trees) assertFenced(nodes, base);
      const result = await operation();
      for (const { root, nodes } of trees) {
        const reason = closeReason(result, root.sessionId);
        if (!reason) continue;
        // 根操作已成功，不能因退订异常重新开放旧代。只由根通知 Main 级联，避免中间出现冷写窗口。
        for (const node of nodes) node.closeReason = reason;
        await drainSubscriptions(nodes);
        for (const node of nodes) {
          if (node !== root) void forgetOwner(node);
        }
      }
      return result;
    } finally {
      for (const { nodes } of trees) {
        for (const node of nodes) cancelRelease(node);
      }
    }
  }

  const handleOwnerTakeoverRequest = async (
    message: SessionResidentOwnerTakeoverRequestMessage,
  ): Promise<void> => {
    const replyError = (error: unknown, code?: string): void => {
      const resolvedCode = code ?? sessionResidentErrorCode(error);
      options.postMessage({
        type: SessionResidentMessageTypes.OwnerTakeoverResult,
        requestId: message.requestId,
        ok: false,
        error: sessionResidentErrorMessage(error),
        ...(resolvedCode ? { code: resolvedCode } : {}),
      } satisfies SessionResidentOwnerTakeoverResultMessage);
    };
    const base = options.getAgentService();
    if (!base) {
      replyError(
        "Window Host services are not initialized",
        SESSION_RESIDENT_ERROR_CODES.ownerUnavailable,
      );
      return;
    }
    const key = sessionResidentSessionKeyOf(message, message.sessionId);
    const owner = localOwnerSessions.get(key);
    if (!owner || disposed || owner.writeLeaseId !== message.writeLeaseId || owner.closeReason ||
        message.workspacePath !== owner.target.workspacePath || message.workspaceIdentity !== owner.target.workspaceIdentity) {
      replyError("Session owner lease changed", SESSION_RESIDENT_ERROR_CODES.ownerRevoked);
      return;
    }
    if (owner.parent) {
      replyError("Inherited sessions cannot be taken over independently", SESSION_RESIDENT_ERROR_CODES.takeoverRejected);
      return;
    }
    // 同一请求重投不能让 busy 先于原请求的成功回执结算 Main 握手。
    if (owner.takeoverRequestId === message.requestId) return;
    let nodes: LocalOwner[] = [];
    try {
      if (options.isDraining?.() || !owner.announced || owner.releasing) throw busy();
      nodes = fenceTrees([owner], 0).flatMap((tree) => tree.nodes);
      owner.takeoverRequestId = message.requestId;
      await releaseRuntimes(nodes, base);
      assertFenced(nodes, base);
      await drainSubscriptions(nodes);
      assertFenced(nodes, base);
      if (nodes.some((node) => node.retiring.size > 0)) throw busy();
    } catch (error) {
      // 已卸载的后代仍归原代，允许按原路重新物化；不能先给 Main 发 child unbind 再尝试回滚。
      for (const node of nodes) cancelRelease(node);
      replyError(
        `Session idle release failed: ${sessionResidentErrorMessage(error)}`,
        SESSION_RESIDENT_ERROR_CODES.ownerBusy,
      );
      return;
    }
    for (const node of nodes) {
      revokedOwnerSessions.add(keyOf(node));
      void forgetOwner(node);
    }
    options.postMessage({
      type: SessionResidentMessageTypes.OwnerTakeoverResult,
      requestId: message.requestId,
      ok: true,
    } satisfies SessionResidentOwnerTakeoverResultMessage);
    logger.info("[session-resident] owner released write ownership for takeover", {
      sessionId: message.sessionId,
      reason: message.reason,
    });
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    runtimeListener?.dispose?.();
    for (const owner of localOwnerSessions.values()) {
      void forgetOwner(owner);
      if (!owner.parent) notifySessionUnavailable(owner, "owner-host-disposed");
    }
    pendingOwnerSubscriptions.clear();
    localOperations.clear();
    revokedOwnerSessions.clear();
    logger.info("[session-resident] owner bridge disposed");
  };

  return {
    handleOwnerSubscribe,
    handleOwnerUnsubscribe,
    handleOwnerResync,
    handleOwnerRead,
    handleOwnerTakeoverRequest,
    acceptOwnerGrant,
    retireSubscription,
    localOwner,
    runLocalOperation,
    noteLocalOwner,
    runOwnerRelease,
    hasPendingWork() {
      if (localOperations.size || pendingOwnerSubscriptions.size) return true;
      for (const owner of localOwnerSessions.values()) {
        if (owner.releasing || owner.retiring.size) return true;
      }
      return false;
    },
    isOwnerRevoked: (target, sessionId) =>
      revokedOwnerSessions.has(sessionResidentSessionKeyOf(target, sessionId)),
    dispose,
  };
}

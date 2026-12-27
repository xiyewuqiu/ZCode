import { Emitter } from "@zcode/rpc";
// 修复原因（2026-12-27）：共享包未开放旧协议子路径，生命周期校验器和类型统一走公开根入口。
import { sessionLifecycleSnapshotSchema, type SessionLifecycleSnapshot } from "@zcode/shared";
import {
  SESSION_RESIDENT_OWNER_UNAVAILABLE_FAULT,
  SessionResidentMessageTypes,
  sessionResidentWorkspaceKey,
  type SessionResidentReadMessage,
  type SessionResidentReadonlyFrameMessage,
  type SessionResidentReadonlyUnavailableMessage,
  type SessionResidentResyncMessage,
  type SessionResidentWorkspaceTarget,
} from "@zcode/shared/session-resident";
import { conversationTopic, type V4ConversationResyncResult } from "@zcode/shared/zcode-protocol-v4";
import type {
  PendingRead,
  PendingResync,
  SessionResidentBridge,
  SessionResidentBridgeReadInput,
  SessionResidentBridgeReadOutcome,
  SubscriberLeaseRecord,
} from "./bridge-types.js";
import {
  createSessionResidentError,
  isSessionResidentOwnerUnavailableError,
  sessionResidentSessionKeyOf,
  workspaceFieldsOf,
  type SessionResidentHostLogger,
} from "./utils.js";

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

/** 只读端持有订阅和观察水位；请求号、在途关联与实际投递统一由 bridge 管理。 */
export function createReadonlySubscriber({
  logger, nextRequestId, sendRelease, sendResync, sendRead,
}: {
  logger: SessionResidentHostLogger;
  nextRequestId: (prefix: string) => string;
  sendRelease: (leaseId: string) => Promise<void>;
  sendResync: (entry: PendingResync, message: SessionResidentResyncMessage) => void;
  sendRead: (entry: PendingRead, message: SessionResidentReadMessage) => void;
}) {
  const readonlyLeases = new Map<string, SubscriberLeaseRecord>();
  // 一个 Host 上多个端口可同时观察同一会话。订阅 id 只在各自的 CLI 路由内有效，跨端口按 lease 操作。
  const leasesBySessionKey = new Map<string, Set<string>>();
  const lifecycleBySessionKey = new Map<string, { revision: number }>();
  const unavailableLifecycleBySessionKey = new Map<string, SessionLifecycleSnapshot>();
  const readonlyFrameEmitters = new Map<string, Emitter<SessionResidentReadonlyFrameMessage>>();
  const readonlyLifecycleEmitters = new Map<string, Emitter<SessionLifecycleSnapshot>>();

  function attachLease(key: string, lease: SubscriberLeaseRecord): void {
    readonlyLeases.set(lease.leaseId, lease);
    const ids = leasesBySessionKey.get(key) ?? new Set<string>();
    ids.add(lease.leaseId);
    leasesBySessionKey.set(key, ids);
    lifecycleBySessionKey.set(key, { revision: lifecycleBySessionKey.get(key)?.revision ?? 0 });
    unavailableLifecycleBySessionKey.delete(key);
  }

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

  const release = (leaseId: string): Promise<void> => {
    if (!readonlyLeases.has(leaseId)) return Promise.resolve();
    removeSubscriberLease(leaseId);
    return sendRelease(leaseId);
  };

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
      sendResync({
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
      sendRead({ resolve: finish, reject: rejectLeaseRequest(lease, reject) }, {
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

  function dispose(releaseForShutdown: (leaseId: string) => void): void {
    for (const leaseId of readonlyLeases.keys()) releaseForShutdown(leaseId);
    readonlyLeases.clear();
    leasesBySessionKey.clear();
    unavailableLifecycleBySessionKey.clear();
    lifecycleBySessionKey.clear();
    for (const emitter of readonlyFrameEmitters.values()) emitter.dispose();
    readonlyFrameEmitters.clear();
    for (const emitter of readonlyLifecycleEmitters.values()) emitter.dispose();
    readonlyLifecycleEmitters.clear();
  }

  const onReadonlyFrame: SessionResidentBridge["onReadonlyFrame"] = (target, accepts) => (listener) =>
    getScopedEmitter(readonlyFrameEmitters, sessionResidentWorkspaceKey(target)).event(({ leaseId, frame }) => {
      if (!accepts || accepts(leaseId)) listener(frame);
    });
  const onReadonlyLifecycle: SessionResidentBridge["onReadonlyLifecycle"] = (target) =>
    getScopedEmitter(readonlyLifecycleEmitters, sessionResidentWorkspaceKey(target)).event;
  const getUnavailableLifecycle: SessionResidentBridge["getUnavailableLifecycle"] = (target, sessionId) =>
    unavailableLifecycleBySessionKey.get(sessionResidentSessionKeyOf(target, sessionId)) ?? null;

  return {
    attachLease,
    clearReadonlySessionState,
    handleReadonlyFrame,
    handleReadonlyUnavailable,
    isActiveLease,
    isReadonlySession,
    hasReadonlyLeaseForWorkspace,
    recordOwnerUnavailable,
    getUnavailableLifecycle,
    onReadonlyFrame,
    onReadonlyLifecycle,
    read,
    resync,
    release,
    dispose,
  };
}

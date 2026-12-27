// 每个本地 attachment 持有自己的订阅；main 是写租约权威，Host 共用 bridge 的在途操作/撤销栅栏。
import type { Event } from "@zcode/rpc";
import type { IZCodeAgentService, ZCodeAgentSessionTarget } from "@zcode/services";
import {
  readTrustedZCodeAgentV4Connection,
  withSessionChildBinding,
  withSessionCreationAdmission,
} from "@zcode/services/node";
import type { SessionLifecycleSnapshot } from "@zcode/shared";
import {
  SESSION_RESIDENT_ERROR_CODES,
  SESSION_RESIDENT_READONLY_METHODS,
  sessionResidentWorkspaceKey,
  type SessionResidentSubscribeOptions,
  type SessionResidentWorkspaceTarget,
} from "@zcode/shared/session-resident";
import { conversationTopic } from "@zcode/shared/zcode-protocol-v4";
import type { SessionResidentBridge, SessionResidentBridgeReadMethod } from "./sessionResidentBridge.js";
import type { SessionResidentLocalOwner } from "./sessionResidentOwnerBridge.js";
import {
  createSessionResidentError,
  createSessionResidentOwnerRevokedError,
  createSessionResidentReadonlyError,
  isSessionResidentOwnerUnavailableError,
  sessionResidentSessionKeyOf,
  stripTrustedCarrier,
  workspaceFieldsOf,
} from "./sessionResidentHostUtils.js";

type ClientMode = NonNullable<SessionResidentSubscribeOptions["clientMode"]>;
type Subscription = {
  target: ZCodeAgentSessionTarget;
  subscriptionId: string;
  connectionId?: string;
} & ({ leaseId: string } | { owner: SessionResidentLocalOwner });

// 不在 RPC 可枚举/调用的服务对象上挂 detach、raw 或内部空闲卸载能力。
const detachByService = new WeakMap<IZCodeAgentService, () => void>();

export function detachSessionResidentAgentService(service: IZCodeAgentService): void {
  detachByService.get(service)?.();
  detachByService.delete(service);
}

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value === value.trim() && !value.includes("\0");
}

function localTarget(
  params: SessionResidentWorkspaceTarget & { remoteSessionId?: string },
  sessionId: unknown,
): ZCodeAgentSessionTarget {
  if (!validId(params?.workspacePath) || params.remoteSessionId != null || !validId(sessionId) ||
      (params.workspaceIdentity != null && (typeof params.workspaceIdentity !== "string" ||
        params.workspaceIdentity.includes("\0")))) {
    throw createSessionResidentError(SESSION_RESIDENT_ERROR_CODES.invalidMessage, "Invalid local session target");
  }
  const workspaceIdentity = params.workspaceIdentity?.trim();
  return { workspacePath: params.workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), sessionId };
}

function sanitizeParams(params: unknown): Record<string, unknown> {
  return stripTrustedCarrier(params as Record<string, unknown>);
}

function subscribeOptionsOf(
  params: Parameters<IZCodeAgentService["subscribeConversationV4"]>[0],
  mode: ClientMode,
): SessionResidentSubscribeOptions {
  const trusted = readTrustedZCodeAgentV4Connection(params);
  return {
    ...(params.base !== undefined ? { base: params.base } : {}),
    ...(params.visibility !== undefined ? { visibility: params.visibility } : {}),
    ...(params.retryInitialization !== undefined ? { retryInitialization: params.retryInitialization } : {}),
    clientMode: trusted?.clientMode ?? mode,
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
  clientMode: ClientMode = "desktop-continuous",
  origin: "attachment" | "host-internal" = "attachment",
): IZCodeAgentService {
  let detached = false;
  const subscriptions = new Map<string, Subscription>();
  // 这里只保存端口绑定过的原 grant，不复制 Hub 的归属。旧只读端口即便已退订，也不能
  // 因同 Host 另一端口接管而自动升级；必须由本端口重新订阅成功。
  const access = new Map<string, SessionResidentLocalOwner | "readonly">();
  const pending = new Map<string, { leaseId?: string }>();
  const ownsReadonlyLease = (leaseId: string) => {
    if (detached) return false;
    for (const entry of pending.values()) if (entry.leaseId === leaseId) return true;
    for (const item of subscriptions.values()) if ("leaseId" in item && item.leaseId === leaseId) return true;
    return false;
  };
  const assertOpen = () => {
    if (detached) throw createSessionResidentError("fault.connection.closed", "fault.connection.closed");
  };
  const sessionKey = (target: ZCodeAgentSessionTarget) => sessionResidentSessionKeyOf(target, target.sessionId);
  const routeKey = (target: ZCodeAgentSessionTarget, connectionId?: string) =>
    `${sessionKey(target)}\0${connectionId ?? ""}`;

  function readonlyLease(target: ZCodeAgentSessionTarget, params: unknown): string | undefined {
    const trusted = readTrustedZCodeAgentV4Connection(params);
    const route = subscriptions.get(routeKey(target, trusted?.connectionId));
    if (route && "leaseId" in route && bridge.isActiveLease(route.leaseId)) return route.leaseId;
    if (trusted) return undefined;
    // 无 carrier 的 lifecycle/上下文也只允许本 attachment 唯一有效的连接，不能猜第一条。
    let match: string | undefined;
    for (const item of subscriptions.values()) {
      if ("leaseId" in item && sessionKey(item.target) === sessionKey(target) && bridge.isActiveLease(item.leaseId)) {
        if (match) return undefined;
        match = item.leaseId;
      }
    }
    return match;
  }

  async function withOwner<T>(
    target: ZCodeAgentSessionTarget,
    operation: (owner: SessionResidentLocalOwner) => Promise<T>,
  ): Promise<T> {
    assertOpen();
    const { sessionId } = target;
    return bridge.runLocalOperation(target, sessionId, async () => {
      const key = sessionKey(target);
      const bound = access.get(key);
      const currentOwner = bridge.localOwner(target, sessionId);
      // 先判定旧写租约是否已撤销。旧 owner 可能还残留只读 attachment 的本地映射，
      // 不能让该映射把撤销后的写请求伪装成普通 readonly，从而掩盖旧主旁路。
      if (bridge.isOwnerRevoked(target, sessionId) ||
          (bound !== undefined && bound !== "readonly" && bound !== currentOwner)) {
        throw createSessionResidentOwnerRevokedError(sessionId);
      }
      if (bound === "readonly" || bridge.isReadonlySession(target, sessionId)) {
        throw createSessionResidentReadonlyError(sessionId);
      }
      let owner = currentOwner;
      // 摘窗后 Main 会拒绝普通 acquire。只有进程内后台入口可复用已发布的当代 grant；
      // 端口仍须独立取得授权，且缺少 grant 时内部调用也不能绕开 Hub 冷启动。
      if (!owner || (!bound && origin === "attachment")) {
        const grant = await bridge.acquire({ ...target, options: {}, writeOnly: true });
        if (grant.mode !== "owner") throw createSessionResidentReadonlyError(sessionId);
        assertOpen();
        if (access.get(key) === "readonly" || bridge.isReadonlySession(target, sessionId)) {
          throw createSessionResidentReadonlyError(sessionId);
        }
        owner = grant.owner;
        bridge.noteLocalOwner(owner);
        access.set(key, owner);
      }
      return operation(owner);
    });
  }

  function admitPreparedCreation<T>(target: ZCodeAgentSessionTarget, send: () => Promise<T>): Promise<T> {
    // 旧客户端的真实 ID 要等持库 Host 按原 clientId + commandId 预留。准入包住首次投递，
    // 不能先发首条输入、等 ACK 才补租约，也不能重造命令重试。
    return withOwner(localTarget(target, target.sessionId), send);
  }

  const guardSessionWrite = <P extends ZCodeAgentSessionTarget, R>(
    method: (params: P) => Promise<R>,
  ) => async (params: P): Promise<R> =>
    withOwner(localTarget(params, params.sessionId), () => method.call(base, params));

  const getSessionAccess: NonNullable<IZCodeAgentService["getSessionAccess"]> = async (params) => {
    if (detached || params.remoteSessionId != null) return "unavailable";
    const target = localTarget(params, params.sessionId);
    const owner = bridge.localOwner(target, target.sessionId);
    if (owner && access.get(sessionKey(target)) === owner) return "owner";
    const lease = readonlyLease(target, params);
    return lease && bridge.isActiveLease(lease) ? "readonly" : "unavailable";
  };

  const takeoverSessionOwnership: NonNullable<IZCodeAgentService["takeoverSessionOwnership"]> = async (params) => {
    assertOpen();
    if (clientMode !== "desktop-continuous") {
      throw createSessionResidentError(SESSION_RESIDENT_ERROR_CODES.takeoverRejected, "Only a local desktop can take over a session");
    }
    const target = localTarget(params, params.sessionId);
    const key = sessionKey(target);
    // 接管只换 Host 归属，不把别的 attachment 的观察连接变为本端口的可写连接。
    if (origin !== "attachment" || access.get(key) !== "readonly") {
      throw createSessionResidentError(SESSION_RESIDENT_ERROR_CODES.takeoverRejected, "No readonly attachment for this session");
    }
    await bridge.runLocalOperation(target, target.sessionId, async () => {
      await bridge.takeover({ ...target, isDetached: () => detached });
      assertOpen();
      for (const [route, item] of subscriptions) {
        if (sessionKey(item.target) === key && "leaseId" in item && !bridge.isActiveLease(item.leaseId)) {
          subscriptions.delete(route);
        }
      }
    });
  };

  async function unsubscribe(item: Subscription, runtimePolicy?: "existing-only" | "start-if-needed") {
    if ("leaseId" in item) return bridge.release(item.leaseId);
    const params = {
      ...workspaceFieldsOf(item.target),
      subscriptionId: item.subscriptionId,
      ...(runtimePolicy ? { runtimePolicy } : {}),
      ...(item.connectionId ? { __zcodeTrustedV4UnsubscribeRoute: {
        topic: conversationTopic(item.target.sessionId), connectionId: item.connectionId,
      } } : {}),
    };
    await bridge.retireSubscription(item.owner, () => base.unsubscribeConversationV4(params));
  }

  const subscribeConversationV4: IZCodeAgentService["subscribeConversationV4"] = async (params) => {
    assertOpen();
    const target = localTarget(params, params.sessionId);
    const connectionId = readTrustedZCodeAgentV4Connection(params)?.connectionId;
    const key = routeKey(target, connectionId);
    const token: { leaseId?: string } = {};
    const isCurrent = () => !detached && pending.get(key) === token;
    pending.set(key, token);
    try {
      return await bridge.runLocalOperation(target, target.sessionId, async () => {
        const grant = await bridge.acquire({
          ...target, options: subscribeOptionsOf(params, clientMode), isCurrent,
          onReadonlyLease: (leaseId) => { token.leaseId = leaseId; },
        });
        if (grant.mode === "owner" && !isCurrent()) throw new Error("fault.subscription.notOwned");
        const result = grant.mode === "readonly" ? grant.result : await base.subscribeConversationV4(params);
        const item: Subscription = {
          target,
          subscriptionId: result.ack.subscriptionId,
          ...(connectionId ? { connectionId } : {}),
          ...(grant.mode === "readonly" ? { leaseId: grant.leaseId } : { owner: grant.owner }),
        };
        try {
          // base 已经物化 Runtime，端口失效也只能撤订，不能据此告诉 Main 该会话可被冷抢占。
          if (grant.mode === "owner") bridge.noteLocalOwner(grant.owner);
          if (!isCurrent() || ("leaseId" in item && !bridge.isActiveLease(item.leaseId))) {
            throw new Error(detached ? "fault.connection.closed" : "fault.subscription.notOwned");
          }
        } catch (error) {
          const replacement = subscriptions.get(key);
          if ("leaseId" in item || !replacement || !("owner" in replacement) ||
              replacement.owner !== item.owner || replacement.subscriptionId !== item.subscriptionId) {
            await unsubscribe(item, "existing-only");
          }
          throw error;
        }
        const previous = subscriptions.get(key);
        subscriptions.set(key, item);
        access.set(sessionKey(target), grant.mode === "owner" ? grant.owner : "readonly");
        if (previous && "leaseId" in previous) bridge.cleanup(unsubscribe(previous));
        return result;
      });
    } finally {
      if (pending.get(key) === token) pending.delete(key);
    }
  };

  function findSubscription(params: Parameters<IZCodeAgentService["unsubscribeConversationV4"]>[0]) {
    const route = (params as { __zcodeTrustedV4UnsubscribeRoute?: { topic: string; connectionId: string } })
      .__zcodeTrustedV4UnsubscribeRoute;
    let match: [string, Subscription] | undefined;
    for (const [key, item] of subscriptions) {
      if (item.subscriptionId !== params.subscriptionId || params.remoteSessionId != null ||
          item.target.workspacePath !== params.workspacePath ||
          sessionResidentWorkspaceKey(item.target) !== sessionResidentWorkspaceKey(params)) continue;
      if (route && (item.connectionId !== route.connectionId || conversationTopic(item.target.sessionId) !== route.topic)) continue;
      if (match) throw new Error("fault.subscription.notOwned");
      match = [key, item];
    }
    return match;
  }

  const unsubscribeConversationV4: IZCodeAgentService["unsubscribeConversationV4"] = async (params) => {
    const found = findSubscription(params);
    if (!found) return;
    subscriptions.delete(found[0]);
    await unsubscribe(found[1], params.runtimePolicy);
  };

  const resyncConversationV4: IZCodeAgentService["resyncConversationV4"] = async (params) => {
    assertOpen();
    const found = findSubscription(params);
    if (!found) throw new Error("fault.subscription.notOwned");
    const [key, item] = found;
    if ("owner" in item && item.owner !== bridge.localOwner(item.target, item.target.sessionId)) {
      throw createSessionResidentOwnerRevokedError(item.target.sessionId);
    }
    const result = "leaseId" in item
      ? await bridge.resync(item.leaseId, {
          base: params.base,
          ...(params.forceSnapshot !== undefined ? { forceSnapshot: params.forceSnapshot } : {}),
        })
      : await base.resyncConversationV4(params);
    if (subscriptions.get(key) !== item || ("leaseId" in item
      ? !bridge.isActiveLease(item.leaseId)
      : item.owner !== bridge.localOwner(item.target, item.target.sessionId))) {
      throw new Error("fault.subscription.notOwned");
    }
    return result;
  };

  const getSessionLifecycle: IZCodeAgentService["getSessionLifecycle"] = async (params) => {
    assertOpen();
    const target = localTarget(params, params.sessionId);
    const cached = bridge.getUnavailableLifecycle(target, target.sessionId);
    if (cached && bridge.isReadonlySession(target, target.sessionId)) return cached;
    const leaseId = readonlyLease(target, params);
    try {
      const outcome = await bridge.read({
        ...target,
        ...(leaseId ? { leaseId } : {}),
        method: "getSessionLifecycle",
        params: sanitizeParams(params),
      });
      assertOpen();
      if (outcome.route === "remote") return outcome.result as SessionLifecycleSnapshot | null;
      if (!leaseId) return base.getSessionLifecycle(params);
    } catch (error) {
      if (!isSessionResidentOwnerUnavailableError(error) || !leaseId) throw error;
      const unavailable = bridge.getUnavailableLifecycle(target, target.sessionId);
      if (unavailable) return unavailable;
      if (!bridge.isActiveLease(leaseId)) throw error;
      return bridge.recordOwnerUnavailable(target, target.sessionId, "read-owner-unavailable");
    }
    throw createSessionResidentReadonlyError(target.sessionId);
  };

  async function forwardReadOrLocal<T>(
    method: SessionResidentBridgeReadMethod,
    params: unknown,
    target: ZCodeAgentSessionTarget,
    fallback: () => Promise<T>,
  ): Promise<T> {
    assertOpen();
    const leaseId = readonlyLease(target, params);
    if (leaseId) {
      const outcome = await bridge.read({ ...target, leaseId, method, params: sanitizeParams(params) });
      assertOpen();
      if (outcome.route !== "remote" || !bridge.isActiveLease(leaseId) || readonlyLease(target, params) !== leaseId) {
        throw createSessionResidentError(SESSION_RESIDENT_ERROR_CODES.ownerUnavailable, "Readonly lease is unavailable");
      }
      return outcome.result as T;
    }
    // rowsRange、plans、附件等查询也可冷恢复 runtime，不能在未持有 owner 时直接回退本地。
    return withOwner(target, fallback);
  }

  const queryConversationCommandsV4: IZCodeAgentService["queryConversationCommandsV4"] = async (params) => {
    assertOpen();
    const keys = new Set(params.commands.map((command) => command.sessionId));
    // 只读租约失效后仍以端口自己的绑定为准，不能因为同 Host 已接管就改查本地 CLI。
    let readonlyId: string | undefined;
    for (const id of keys) {
      if (!id) continue;
      const target = localTarget(params, id);
      const bound = access.get(sessionKey(target));
      if (bound === "readonly" || bridge.isReadonlySession(target, id)) readonlyId = id;
      else if (bridge.isOwnerRevoked(target, id) || (bound && bridge.localOwner(target, id) !== bound)) {
        throw createSessionResidentOwnerRevokedError(id);
      }
    }
    if (!readonlyId) return base.queryConversationCommandsV4(params);
    if (keys.size !== 1 || params.clock) throw createSessionResidentReadonlyError(readonlyId);
    return forwardReadOrLocal("queryConversationCommandsV4", params, localTarget(params, readonlyId), () =>
      base.queryConversationCommandsV4(params));
  };

  const sendConversationCommandV4: IZCodeAgentService["sendConversationCommandV4"] = async (params) => {
    assertOpen();
    const { envelope } = params;
    const workspace = envelope.workspace;
    if (workspace && (workspace.remoteSessionId != null ||
        sessionResidentWorkspaceKey(workspace) !== sessionResidentWorkspaceKey(params) ||
        (workspace.workspaceKey !== undefined && workspace.workspaceKey !== sessionResidentWorkspaceKey(params)))) {
      throw createSessionResidentError(SESSION_RESIDENT_ERROR_CODES.workspaceMismatch, "Session workspace mismatch");
    }
    if (envelope.type === "createSession") {
      const payloadId = (envelope.payload as { sessionId?: unknown } | null)?.sessionId;
      if (envelope.sessionId !== null && envelope.sessionId !== payloadId) {
        throw createSessionResidentError(SESSION_RESIDENT_ERROR_CODES.invalidMessage, "Conflicting createSession targets");
      }
      if (payloadId === undefined) {
        // 无 ID 创建必须把 Host 的 owner 准入注入 services 的原子预留回调；不能先让只读
        // attachment 把创建命令投进 base，再等 ACK 后补写租约，否则首条输入已经旁路写入。
        return withSessionCreationAdmission(admitPreparedCreation, () => base.sendConversationCommandV4(params));
      }
      return withOwner(localTarget(params, payloadId), () => base.sendConversationCommandV4(params));
    }
    return withOwner(localTarget(params, envelope.sessionId), async (owner) => {
      if (envelope.type === "forkAssistant" || envelope.type === "createSelectionSideSession") {
        const kind = envelope.type === "forkAssistant" ? "fork" : "selection_side_chat";
        const forwarded = { ...params, envelope: { ...envelope } };
        Reflect.deleteProperty(forwarded.envelope, "residentChildBindingId");
        let active = true;
        let binding: { id: string; done: Promise<void> } | undefined;
        // 唯一绑定入口是 CLI 已提交并物化后的反向请求。历史 duplicate ACK 不得复活已关闭的 child。
        // 已投递的父命令不随摘窗取消；这里只认原 owner，不向已关闭的 attachment 授权。
        const bind = async (id: string) => {
          if (!active || bridge.localOwner(owner.target, owner.sessionId) !== owner || id === owner.sessionId) {
            throw createSessionResidentOwnerRevokedError(owner.sessionId);
          }
          if (binding) {
            if (binding.id !== id) throw createSessionResidentOwnerRevokedError(id);
            return binding.done;
          }
          const target = localTarget(owner.target, id);
          const done = bridge.runLocalOperation(target, id, async () => {
            const grant = await bridge.acquire({
              ...target, options: {}, writeOnly: true,
              childOf: { parentSessionId: owner.sessionId, parentWriteLeaseId: owner.writeLeaseId, kind },
            });
            if (!active || grant.mode !== "owner" || bridge.localOwner(owner.target, owner.sessionId) !== owner) {
              throw createSessionResidentOwnerRevokedError(id);
            }
            bridge.noteLocalOwner(grant.owner);
          });
          binding = { id, done };
          return done;
        };
        try {
          return await withSessionChildBinding(bind, () => base.sendConversationCommandV4(forwarded));
        } finally {
          active = false;
        }
      }
      if (envelope.type !== "deleteSession") return base.sendConversationCommandV4(params);
      // 删除是写操作的终点：先封住同一 owner 的并发写，成功后才撤销 owner，不能只清本地映射。
      return bridge.runOwnerRelease(
        [owner],
        () => base.sendConversationCommandV4(params),
        (ack) => ack.status === "accepted" || ack.status === "duplicate" ? "session-deleted" : undefined,
      );
    });
  };

  const overrides: Partial<IZCodeAgentService> = {
    getSessionAccess,
    takeoverSessionOwnership,
    subscribeConversationV4,
    unsubscribeConversationV4,
    resyncConversationV4,
    getSessionLifecycle,
    onDynamicSessionLifecycle: (params) =>
      mergeEvents(base.onDynamicSessionLifecycle(params), (listener) =>
        bridge.onReadonlyLifecycle(params)((snapshot) => {
          if (!detached && access.get(sessionResidentSessionKeyOf(params, snapshot.sessionId)) === "readonly") {
            listener(snapshot);
          }
        })),
    onDynamicConversationFrame: (params) =>
      mergeEvents(base.onDynamicConversationFrame(params), bridge.onReadonlyFrame(params, ownsReadonlyLease)),
    sendConversationCommandV4,
    queryConversationCommandsV4,
    async setConnectionFlowStateV4(params) {
      const connectionId = readTrustedZCodeAgentV4Connection(params)?.connectionId;
      if (bridge.hasReadonlyLeaseForWorkspace(params) && ![...subscriptions.values()].some((item) =>
        "owner" in item && item.connectionId === connectionId &&
        sessionResidentWorkspaceKey(item.target) === sessionResidentWorkspaceKey(params) &&
        bridge.localOwner(item.target, item.target.sessionId) === item.owner)) return;
      await base.setConnectionFlowStateV4(params);
    },
    async createSession(params) {
      assertOpen();
      if (params.sessionId !== undefined) {
        return withOwner(localTarget(params, params.sessionId), () => base.createSession(params));
      }
      // services 在拿到持久层预留的 sessionId 后才执行此回调；把 owner 准入挂到该回调，
      // 防止无 ID 创建先走 base、只读 attachment 再补租约的双写窗口。
      return withSessionCreationAdmission(admitPreparedCreation, () => base.createSession(params));
    },
    resumeSession: guardSessionWrite(base.resumeSession),
    async closeSession(params) {
      return withOwner(localTarget(params, params.sessionId), (owner) =>
        bridge.runOwnerRelease(
          [owner],
          () => base.closeSession(params),
          (closed) => closed ? "session-closed" : undefined,
        ));
    },
    ...(base.executeSessionDeletion ? {
      executeSessionDeletion: (params) => withOwner(localTarget(params.workspace, params.sessionId), (owner) =>
        bridge.runOwnerRelease(
          [owner],
          () => base.executeSessionDeletion!(params),
          (result) => result.status === "deleted" ? "session-deleted" : undefined,
        )),
    } : {}),
    attachmentBeginV4: guardSessionWrite(base.attachmentBeginV4),
    attachmentChunkV4: guardSessionWrite(base.attachmentChunkV4),
    attachmentCommitV4: guardSessionWrite(base.attachmentCommitV4),
    attachmentAbortV4: guardSessionWrite(base.attachmentAbortV4),
    sendPrompt: guardSessionWrite(base.sendPrompt),
    compactSession: guardSessionWrite(base.compactSession),
    goalSession: guardSessionWrite(base.goalSession),
    setModel: guardSessionWrite(base.setModel),
    setThoughtLevel: guardSessionWrite(base.setThoughtLevel),
    setMode: guardSessionWrite(base.setMode),
    ensureSessionReady: guardSessionWrite(base.ensureSessionReady),
    stopSessionRuntime: guardSessionWrite(base.stopSessionRuntime),
    restartSessionRuntime: guardSessionWrite(base.restartSessionRuntime),
  };

  // 白名单中的其余查询均带直接的 workspace/session 目标。共享同一白名单，避免新增方法时漏掉冷恢复门禁。
  for (const method of SESSION_RESIDENT_READONLY_METHODS) {
    if (method === "getSessionLifecycle" || method === "queryConversationCommandsV4") continue;
    const read = base[method];
    if (typeof read !== "function") continue;
    Reflect.set(overrides, method, (params: ZCodeAgentSessionTarget) =>
      forwardReadOrLocal(method, params, localTarget(params, params.sessionId), () =>
        Reflect.apply(read, base, [params])));
  }

  const service = new Proxy(base, {
    get(target, property, receiver) {
      if (property === "releaseIdleSessionForTakeover") return undefined;
      if (typeof property === "string" && Object.hasOwn(overrides, property)) {
        return Reflect.get(overrides, property);
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  detachByService.set(service, () => {
    detached = true;
    pending.clear();
    for (const item of subscriptions.values()) bridge.cleanup(unsubscribe(item, "existing-only"));
    subscriptions.clear();
  });
  return service;
}

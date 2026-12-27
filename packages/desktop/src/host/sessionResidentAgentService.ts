// 每个本地 attachment 持有自己的订阅；main 是写租约权威，Host 共用 bridge 的在途操作/撤销栅栏。
import { randomUUID } from "node:crypto";
import { CancellationTokenSource, type CancellationToken, type Event, type IChannel, type IDisposable, type IServerChannel } from "@zcode/rpc";
import { isRemoteWorkspaceIdentity } from "@zcode/shared";
import type { IZCodeAgentService, ZCodeAgentSessionTarget } from "@zcode/services";
import {
  createZCodeAgentConnectionScope,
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
import {
  type SessionResidentBridge,
  type SessionResidentBridgeReadMethod,
  type SessionResidentLocalOwner,
  createSessionResidentError,
  createSessionResidentOwnerRevokedError,
  createSessionResidentReadonlyError,
  isSessionResidentOwnerUnavailableError,
  sessionResidentSessionKeyOf,
  stripTrustedCarrier,
  workspaceFieldsOf,
} from "./sessionResidentBridge.js";

type ClientMode = NonNullable<SessionResidentSubscribeOptions["clientMode"]>;
type Subscription = {
  target: ZCodeAgentSessionTarget;
  subscriptionId: string;
  connectionId?: string;
} & ({ leaseId: string } | { owner: SessionResidentLocalOwner; runtimeRevision: number });

type PendingSubscription = {
  target: ZCodeAgentSessionTarget;
  leaseId?: string;
  owner?: SessionResidentLocalOwner;
  runtimeRevision?: number;
};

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
  onExecutionOwner?: (grant: SessionResidentLocalOwner) => void,
): IZCodeAgentService {
  let detached = false;
  const subscriptions = new Map<string, Subscription>();
  // 这里只保存端口绑定过的原 grant，不复制 Hub 的归属。旧只读端口即便已退订，也不能
  // 因同 Host 另一端口接管而自动升级；必须由本端口重新订阅成功。
  const access = new Map<string, SessionResidentLocalOwner | "readonly">();
  const pending = new Map<string, PendingSubscription>();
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
      // 修复原因（2026-12-27）：只有真实准入连接可接 Worker 副作用，不能用订阅或页面重挂抢走来源。
      onExecutionOwner?.(owner);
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
    if (origin !== "attachment" || access.get(key) !== "readonly" || !readonlyLease(target, params)) {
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
    // Worker 换代后 subscriptionId 可以复用；旧连接的清理不得触碰新投影。
    if (item.runtimeRevision !== item.owner.runtimeRevision) return;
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
    const token: PendingSubscription = { target };
    const isCurrent = () => !detached && pending.get(key) === token &&
      (!token.owner || token.owner.runtimeRevision === token.runtimeRevision);
    pending.set(key, token);
    try {
      return await bridge.runLocalOperation(target, target.sessionId, async () => {
        // 后台续订复用已发布的原 grant；摘窗后 Main 不应再收到普通 acquire，端口绝不走捷径。
        const published = origin === "host-internal" ? bridge.localOwner(target, target.sessionId) : undefined;
        const grant = published ? { mode: "owner" as const, owner: published } : await bridge.acquire({
          ...target, options: subscribeOptionsOf(params, clientMode), isCurrent,
          onReadonlyLease: (leaseId) => { token.leaseId = leaseId; },
        });
        if (grant.mode === "owner") {
          if (!isCurrent()) throw new Error("fault.subscription.notOwned");
          token.owner = grant.owner;
          token.runtimeRevision = grant.owner.runtimeRevision;
        }
        const result = grant.mode === "readonly" ? grant.result : await base.subscribeConversationV4(params);
        const item: Subscription = {
          target,
          subscriptionId: result.ack.subscriptionId,
          ...(connectionId ? { connectionId } : {}),
          ...(grant.mode === "readonly" ? { leaseId: grant.leaseId }
            : { owner: grant.owner, runtimeRevision: token.runtimeRevision! }),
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
    const stillOwned = () => "leaseId" in item ? bridge.isActiveLease(item.leaseId) :
      item.runtimeRevision === item.owner.runtimeRevision &&
      item.owner === bridge.localOwner(item.target, item.target.sessionId);
    if (!stillOwned()) throw createSessionResidentOwnerRevokedError(item.target.sessionId);
    const result = "leaseId" in item
      ? await bridge.resync(item.leaseId, {
          base: params.base,
          ...(params.forceSnapshot !== undefined ? { forceSnapshot: params.forceSnapshot } : {}),
        })
      : await base.resyncConversationV4(params);
    if (subscriptions.get(key) !== item || result.ack.subscriptionId !== item.subscriptionId || !stillOwned()) {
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
      // 修复原因（2026-12-27）：编辑后改发侧聊仍是原编辑命令，不能漏掉父代绑定或从正文猜测派生。
      const { payload } = envelope;
      const editsIntoSideSession = envelope.type === "editUserQuery" &&
        typeof payload === "object" && payload !== null && !Array.isArray(payload) &&
        "replacementKind" in payload && Object.hasOwn(payload, "replacementKind") &&
        payload.replacementKind === "createSelectionSideSession";
      if (envelope.type === "forkAssistant" || envelope.type === "createSelectionSideSession" || editsIntoSideSession) {
        const kind = envelope.type === "forkAssistant" ? "fork" : "selection_side_chat";
        const forwarded = { ...params, envelope: { ...envelope } };
        Reflect.deleteProperty(forwarded.envelope, "residentChildBindingId");
        const revision = owner.runtimeRevision;
        let active = true;
        const parentIsCurrent = () => active && owner.runtimeRevision === revision &&
          bridge.localOwner(owner.target, owner.sessionId) === owner;
        let binding: { id: string; done: Promise<void> } | undefined;
        // 已投递的父命令不随摘窗取消；但 Worker 换代后即使仍是原写租约，也不能接纳旧代反向登记。
        const bind = async (id: string) => {
          if (!parentIsCurrent() || id === owner.sessionId) {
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
            if (grant.mode !== "owner" || !parentIsCurrent()) {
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

  // 修复原因（2026-12-27）：项目清理也会删除会话。整批持有各根原有的写操作准入，
  // 不能逐项发给 CLI（跨会话附件引用需要一起判断），也不能把 kept / failed 当作已删除。
  const purgeSessionData: NonNullable<IZCodeAgentService["purgeSessionData"]> = async (params) => {
    assertOpen();
    if (clientMode !== "desktop-continuous" || !base.purgeSessionData) throw new Error("fault.connection.hostOnly");
    const targets = [...new Set(params.sessionIds)].map((id) => localTarget(params.workspace, id));
    if (targets.length === 0) return base.purgeSessionData(params);
    const owners: SessionResidentLocalOwner[] = [];
    const admitNext = (): ReturnType<typeof purgeSessionData> => {
      const target = targets[owners.length];
      if (!target) {
        assertOpen();
        return bridge.runOwnerRelease(
          owners,
          () => base.purgeSessionData!(params),
          (result, id) => result.deleted.some((item) => item.sessionId === id) ? "session-deleted" : undefined,
        );
      }
      return withOwner(target, (owner) => {
        owners.push(owner);
        // 即使每个根已绑定，长批次也不能同步递归耗尽调用栈。外层准入持续到整批结算。
        return Promise.resolve().then(admitNext);
      });
    };
    return admitNext();
  };

  const overrides: Partial<IZCodeAgentService> = {
    getSessionAccess,
    ...(base.purgeSessionData ? { purgeSessionData } : {}),
    // 插件候选工具可能触发会话审批，不是只读转发方法。
    ...(base.getPluginMentionItems ? { getPluginMentionItems: guardSessionWrite(base.getPluginMentionItems) } : {}),
    takeoverSessionOwnership,
    subscribeConversationV4,
    unsubscribeConversationV4,
    resyncConversationV4,
    getSessionLifecycle,
    onDynamicSessionLifecycle: (params) =>
      mergeEvents((listener) => base.onDynamicSessionLifecycle(params)((snapshot) => {
        // 修复原因（2026-12-27）：共用执行根会广播旧实例的 stopping。只读端若先消费它，
        // 接管回执到达前原订阅就已作废；只允许本端口的写端或已获 grant 的在途订阅接收。
        if (detached) return;
        const key = sessionResidentSessionKeyOf(params, snapshot.sessionId);
        const owner = bridge.localOwner(params, snapshot.sessionId);
        if (owner && access.get(key) === owner) return listener(snapshot);
        // 首次订阅的 owner 在 ACK 后才发布，接管端此时还保留旧的 readonly 标记。
        for (const item of pending.values()) {
          if (item.owner && item.runtimeRevision === item.owner.runtimeRevision &&
              item.target.workspacePath === params.workspacePath && sessionKey(item.target) === key) {
            return listener(snapshot);
          }
        }
      }), (listener) =>
        bridge.onReadonlyLifecycle(params)((snapshot) => {
          if (!detached && access.get(sessionResidentSessionKeyOf(params, snapshot.sessionId)) === "readonly") {
            listener(snapshot);
          }
        })),
    onDynamicConversationFrame: (params) =>
      mergeEvents((listener) => base.onDynamicConversationFrame(params)((frame) => {
        // 共用 Worker 时原始 emitter 也包含其他窗口的只读 base 帧。只读一律只收 Hub 路径，
        // owner 在 ACK 前只放行本端口正在建立的 topic，随后由连接 scope 精确核对 subscriptionId。
        if (detached) return;
        const matches = (item: Extract<Subscription, { owner: SessionResidentLocalOwner }>) =>
          item.target.workspacePath === params.workspacePath &&
          sessionResidentWorkspaceKey(item.target) === sessionResidentWorkspaceKey(params) &&
          frame.topic === conversationTopic(item.target.sessionId) &&
          item.owner === bridge.localOwner(item.target, item.target.sessionId) &&
          item.runtimeRevision === item.owner.runtimeRevision;
        for (const item of subscriptions.values()) {
          if ("owner" in item && item.subscriptionId === frame.subscriptionId && matches(item)) return listener(frame);
        }
        for (const item of pending.values()) {
          if (item.owner && item.runtimeRevision === item.owner.runtimeRevision &&
              item.target.workspacePath === params.workspacePath &&
              sessionResidentWorkspaceKey(item.target) === sessionResidentWorkspaceKey(params) &&
              frame.topic === conversationTopic(item.target.sessionId)) return listener(frame);
        }
      }), bridge.onReadonlyFrame(params, ownsReadonlyLease)),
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

// 修复原因（2026-12-27）：即便是“只读”模型辅助和 MCP UI 也会冷建工作区 Worker。
// 仅窗口独立管理进程留在本窗；授信等操作必须继续经过原 desktop/internal 身份检查。
const modelCalls = new Set<string>([
  "generateWorkspaceText", "testModelConnectivity", "listRemoteModels",
] satisfies Array<keyof IZCodeAgentService>);
const workspaceManagement = new Set<string>([
  "grantWorkspaceHookTrust", "setWorkspaceMcpTrust", "openMcpUiInstance", "validateMcpUiInstance",
  "recycleMcpUiInstance", "closeMcpUiInstance", "readMcpResource", "sampleMcpApp", "cancelMcpAppSampling",
  "callMcpToolForUi", "cancelMcpToolCallForUi", "readMcpResourceForUi", "listMcpResourcesForUi",
  "listMcpResourceTemplatesForUi", "subscribeMcpResourceForUi", "unsubscribeMcpResourceForUi",
  "registerAppToolsForUi", "unregisterAppToolsForUi", "claimAppToolCallForUi", "resolveAppToolCallForUi",
  "updateSavedWorkflowMeta", "deleteSavedWorkflow", "moveSavedWorkflow", "saveSavedWorkflowFromRun",
] satisfies Array<keyof IZCodeAgentService>);
const nativeEvents = new Set<string>([
  "onDynamicPluginUiToolResult", "onDynamicCuaPermissionObservation",
] satisfies Array<keyof IZCodeAgentService>);
const executionMethods = new Set<string>([
  "prepareStorage", "getStorageStartupState", "initialize", "getWorkspaceRuntimeIdentity", "disposeWorkspace",
  "createSession", "resumeSession", "closeSession", "ensureSessionReady", "stopSessionRuntime",
  "restartSessionRuntime", "getSessionAccess", "takeoverSessionOwnership", "listSessions",
  "listSessionSubagents", "readSession", "readSessionMessages", "readSessionDebug", "readSessionEvents",
  "getTaskTokenUsage", "getAppUsageStats", "readWorkspacePresentation", "getPluginReferenceCatalog",
  "getSkillReferenceCatalog", "listPluginUiSurfaces", "listSavedWorkflows", "getSavedWorkflow",
  "listSavedWorkflowRuns", "findSavedWorkflowForRun", "supportsConversationQuoteComment",
  "supportsWorktreeCwd", "supportsExtensionInputSource",
  // attachmentPreviewSourceV4 已由下方只读白名单覆盖，沿用原只读转发和连接校验。
  "previewSessionDeletion", "previewSessionDeletions", "executeSessionDeletion", "measureSessionData",
  "purgeSessionData", "releaseSessionsUnderDirectory", "getPluginMentionItems",
  "sendPrompt", "compactSession", "goalSession",
  "setModel", "setThoughtLevel", "setMode", "sendConversationCommandV4", "queryCommandResult",
  "attachmentBeginV4", "attachmentChunkV4", "attachmentCommitV4", "attachmentAbortV4",
  "setConnectionFlowStateV4", "subscribeConversationV4", "unsubscribeConversationV4", "resyncConversationV4",
  "subscribeSessionsIndexV4", "unsubscribeSessionsIndexV4", "resyncSessionsIndexV4", "reconcileSessionsIndexV4",
  "subscribeWorkspaceConfigV4", "unsubscribeWorkspaceConfigV4", "resyncWorkspaceConfigV4",
  "syncAppRuntimePreferences", "syncDynamicWorkflowUserMode", "syncContextRetrievalConfig",
  ...SESSION_RESIDENT_READONLY_METHODS,
] satisfies Array<keyof IZCodeAgentService>);
const executionEvents = new Set<string>([
  "onDynamicStorageStartupState", "onDynamicSessionEvent", "onDynamicSessionLifecycle",
  "onDynamicConversationFrame", "onDynamicSessionsIndexFrame", "onDynamicWorkspaceConfigFrame",
  "onDynamicContextCompositionChanged", "onDynamicConversationTelemetryFact", "onDynamicModelRequestMetrics",
  "onDynamicPluginStartupDegraded", "onAgentRuntimeRestarted", "onAgentRuntimeLifecycle", "onAgentRuntimeExited",
] satisfies Array<keyof IZCodeAgentService>);

type ExecutionOrigin = "desktop" | "observer" | "internal";
type ExecutionBinding = {
  agent: IZCodeAgentService;
  scope: ReturnType<typeof createZCodeAgentConnectionScope>;
  clientMode: ClientMode;
  origin: ExecutionOrigin;
  listeners: Set<IDisposable>;
  streams: Map<string, (text: string) => void>;
  models: Set<AbortController>;
};

// 修复原因（2026-12-27）：执行通道的白名单不等于每种来源都能调用。只认 open 时核准的
// 身份，既不能从普通挂接释放整目录，也不能用观察端绕过删除或插件工具的入口限制。
function allowsExecution(command: string, origin: ExecutionOrigin, params: unknown): boolean {
  if (workspaceManagement.has(command) || modelCalls.has(command)) return origin !== "observer";
  if (!executionMethods.has(command)) return false;
  switch (command) {
    case "disposeWorkspace":
      return origin === "internal";
    case "takeoverSessionOwnership":
      return origin === "desktop";
    case "releaseSessionsUnderDirectory":
      return origin === "internal";
    case "previewSessionDeletion":
    case "previewSessionDeletions":
    case "executeSessionDeletion":
    case "measureSessionData":
    case "purgeSessionData":
    case "getPluginMentionItems":
      return origin !== "observer";
    case "sendConversationCommandV4":
      return origin !== "observer" || (params as { envelope?: { type?: unknown } } | null)?.envelope?.type !== "deleteSession";
    default:
      return true;
  }
}

function assertLocalExecution(params: unknown, clientMode: ClientMode, command?: string): void {
  const target = params as {
    remoteSessionId?: string;
    workspaceIdentity?: string;
    workspace?: unknown;
    items?: unknown;
    directories?: unknown;
  } | undefined;
  // 批量预检的 workspace 在每一项内；项目测量和清理的目录也各有自己的身份。
  if (command === "previewSessionDeletions" || command === "measureSessionData" || command === "purgeSessionData") {
    const batch = command === "previewSessionDeletions" ? target?.items : target?.directories;
    if (!Array.isArray(batch)) throw new Error("Invalid execution batch");
    for (const item of batch) assertLocalExecution(item, clientMode);
  }
  for (const item of [target, target?.workspace as typeof target]) {
    const identity = item?.workspaceIdentity?.trim();
    if (item?.remoteSessionId != null || (identity && isRemoteWorkspaceIdentity(identity))) {
      throw createSessionResidentError(SESSION_RESIDENT_ERROR_CODES.workspaceMismatch, "Local execution required");
    }
  }
  const trusted = readTrustedZCodeAgentV4Connection(params);
  if (trusted && trusted.clientMode !== clientMode) throw new Error("fault.connection.clientChanged");
}

/** 只安装到 Main 配对的私有 channel。每个来源 Host 一个 bridge，每次物理挂接再独立划分连接。 */
export function createResidentExecutionServer(options: {
  agent: IZCodeAgentService;
  bridge: SessionResidentBridge;
  run: <T>(
    agent: IZCodeAgentService,
    request: () => Promise<T>,
    isCurrent: () => boolean,
    origin: ExecutionOrigin,
    id: number,
  ) => Promise<T>;
  probe: () => Promise<boolean>;
  resources?: IServerChannel;
  bindOwner?: (grant: object, id: number, isCurrent: () => boolean) => void;
  ownsEvent?: (grant: object, id: number) => boolean;
}) {
  const connections = new Map<number, ExecutionBinding>();
  let disposed = false;
  let lastId = 0;
  let revision = 0;
  let operations = 0;
  const get = (id: number) => {
    const entry = connections.get(id);
    if (disposed || !entry) throw new Error("fault.connection.closed");
    return entry;
  };
  const busy = () => operations !== 0 || options.bridge.hasPendingWork() ||
    [...connections.values()].some((entry) => entry.origin !== "internal");
  const remove = async (id: number) => {
    const entry = connections.get(id);
    if (!entry) return;
    connections.delete(id);
    detachSessionResidentAgentService(entry.agent);
    for (const controller of entry.models) controller.abort();
    entry.streams.clear();
    const cleanup = [...entry.listeners].map(async (listener) => listener.dispose());
    const results = await Promise.allSettled([...cleanup, entry.scope.dispose()]);
    const failed = results.filter((item) => item.status === "rejected");
    if (failed.length) throw new AggregateError(failed.map((item) => item.reason), "Execution connection cleanup failed");
  };
  const channel: IServerChannel = {
    async call<T>(_ctx: string, command: string, input: { id: number; args: unknown[]; streamId?: string }, token?: CancellationToken): Promise<T> {
      if (disposed) throw new Error("fault.connection.closed");
      if (command === "$idle") {
        const generation = revision;
        return (!busy() && await options.probe() && !disposed && generation === revision && !busy()) as T;
      }
      const { id, args } = input;
      if (!Number.isSafeInteger(id) || !Array.isArray(args)) throw new Error("Invalid execution request");
      revision++;
      operations++;
      try {
        if (command === "$open") {
          const [clientMode, origin] = args;
          if (id !== lastId + 1 || (origin !== "internal" && origin !== "desktop" && origin !== "observer") ||
              (clientMode !== "desktop-continuous" && clientMode !== "web-remote-replayable") ||
              (origin !== "observer" && clientMode !== "desktop-continuous") || (origin === "internal" && id !== 1)) {
            throw new Error("Invalid execution connection");
          }
          lastId = id;
          const current = () => !disposed && connections.has(id);
          const agent = createSessionResidentAgentService(options.agent, options.bridge, clientMode,
            origin === "internal" ? "host-internal" : "attachment", (grant) => {
              const revision = grant.runtimeRevision;
              if (current()) options.bindOwner?.(grant, origin === "desktop" ? id : 0,
                () => current() && grant.runtimeRevision === revision &&
                  options.bridge.localOwner(grant.target, grant.sessionId) === grant);
            });
          // 只信任下游 Host 的 terminal scope：再加执行端命名空间，防止跨窗替换同名订阅或伪造撤订。
          const scope = createZCodeAgentConnectionScope(agent, {
            clientMode, role: "trusted-host-relay", connectionId: `execution-${randomUUID()}`,
          });
          connections.set(id, { agent, scope, origin, clientMode, listeners: new Set(), streams: new Map(), models: new Set() });
          return undefined as T;
        }
        if (command === "$close") {
          await remove(id);
          return undefined as T;
        }
        const entry = get(id);
        const resources = command.startsWith("$resource.") ? options.resources : undefined;
        if (!resources && !allowsExecution(command, entry.origin, args[0])) throw new Error("fault.connection.hostOnly");
        if (!resources || command.startsWith("$resource.worktrees.")) assertLocalExecution(args[0], entry.clientMode, command);
        return await options.run(entry.agent, async () => {
          if (get(id) !== entry) throw new Error("fault.connection.closed");
          if (resources) return resources.call<T>(entry.origin, command, args, token);
          if (modelCalls.has(command)) {
            const { streamId } = input;
            const emit = streamId ? entry.streams.get(streamId) : undefined;
            if (streamId && (!emit || command !== "generateWorkspaceText")) throw new Error("Unknown execution stream");
            const controller = new AbortController();
            entry.models.add(controller);
            const cancel = token?.onCancellationRequested(() => controller.abort());
            try {
              if (token?.isCancellationRequested) controller.abort();
              controller.signal.throwIfAborted();
              // 修复原因（2026-12-27）：回调和 AbortSignal 只能在本进程重建，取消不得命中另一条连接。
              const params = { ...(args[0] as object), signal: controller.signal, onTextDelta: emit };
              return await Reflect.apply(Reflect.get(entry.scope.service, command), entry.scope.service, [params]) as T;
            } finally {
              cancel?.dispose();
              entry.models.delete(controller);
            }
          }
          // 扩展的合法来源只来自进程内网关。它仍须过 resident owner 门禁，不经过终端握手。
          const service = entry.origin === "internal" && command === "sendConversationCommandV4"
            ? entry.agent : entry.scope.service;
          return Reflect.apply(Reflect.get(service, command), service, args) as Promise<T>;
        }, () => !disposed && connections.get(id) === entry, entry.origin, id);
      } finally {
        operations--;
      }
    },
    listen<T>(_ctx: string, event: string, input: { id: number; args: unknown[] }): Event<T> {
      if (!Array.isArray(input.args)) throw new Error("Invalid execution subscription");
      const { id, args } = input;
      const entry = get(id);
      if (event === "$textDelta" && entry.origin !== "observer" && typeof args[0] === "string") {
        const streamId = args[0];
        return (listener) => {
          if (get(id) !== entry || entry.streams.has(streamId)) throw new Error("Invalid execution stream");
          const emit = (text: string) => {
            if (entry.streams.get(streamId) === emit && !disposed) listener(text as T);
          };
          entry.streams.set(streamId, emit);
          return { dispose() { if (entry.streams.get(streamId) === emit) entry.streams.delete(streamId); } };
        };
      }
      const resources = event.startsWith("$resource.") ? options.resources : undefined;
      const native = nativeEvents.has(event) && entry.origin === "desktop";
      if (!resources && !native && !executionEvents.has(event)) throw new Error("fault.connection.hostOnly");
      assertLocalExecution(args[0], entry.clientMode);
      return (listener) => {
        if (get(id) !== entry) throw new Error("fault.connection.closed");
        // trusted-host-relay 故意不广播原生事件。只在此处对桌面连接重验原始 grant 和页面代。
        const service = native ? entry.agent : entry.scope.service;
        const member = Reflect.get(service, event);
        const subscribe: Event<T> = resources ? resources.listen<T>(entry.origin, event, args)
          : event.startsWith("onDynamic") ? Reflect.apply(member, service, args) : member.bind(service);
        const subscription = subscribe((value) => {
          if (disposed || connections.get(id) !== entry) return;
          if (native) {
            const target = value as ZCodeAgentSessionTarget;
            const grant = options.bridge.localOwner(target, target.sessionId);
            if (!grant || !options.ownsEvent?.(grant, id)) return;
          }
          listener(value);
        });
        const handle = { dispose() { if (entry.listeners.delete(handle)) subscription.dispose(); } };
        entry.listeners.add(handle);
        return handle;
      };
    },
  };
  return {
    channel,
    // 显式退出只等待已进入服务的工作，不能反向等待另一个窗口也先退出。
    hasPendingWork: () => operations !== 0 || options.bridge.hasPendingWork(),
    async dispose() {
      disposed = true;
      const settled = await Promise.allSettled([...connections.keys()].map(remove));
      const failed = settled.filter((result) => result.status === "rejected");
      if (failed.length) throw new AggregateError(failed.map((result) => result.reason), "Execution route cleanup failed");
    },
  };
}

async function callExecutionModel(channel: IChannel, id: number, key: string, input: unknown) {
  const { signal, onTextDelta, ...params } = input as Parameters<IZCodeAgentService["generateWorkspaceText"]>[0];
  signal?.throwIfAborted();
  const cancellation = new CancellationTokenSource();
  const abort = () => cancellation.cancel();
  const streamId = key === "generateWorkspaceText" && onTextDelta ? randomUUID() : undefined;
  let listener: IDisposable | undefined;
  try {
    signal?.addEventListener("abort", abort, { once: true });
    if (streamId && onTextDelta) {
      listener = channel.listen<string>("$textDelta", { id, args: [streamId] })(onTextDelta);
    }
    return await channel.call(key, { id, args: [params], streamId }, cancellation.token);
  } finally {
    listener?.dispose();
    signal?.removeEventListener("abort", abort);
    cancellation.dispose();
  }
}

/** 接入端只选择方法，不判定会话归属。断链永不重放或回退到窗口自己的 Worker。 */
export function createResidentExecutionClient(channel: IChannel, warn: (error: unknown) => void) {
  let nextId = 0;
  return {
    probe: () => channel.call<boolean>("$idle"),
    open(local: IZCodeAgentService, clientMode: ClientMode, origin: ExecutionOrigin) {
      const id = ++nextId;
      let closed = false;
      // ChannelClient 的 Initialize 屏障按登记顺序发送；open 同步发布，不等待首条命令或复制请求队列。
      void channel.call("$open", { id, args: [clientMode, origin] }).catch((error: unknown) => {
        closed = true;
        warn(error);
      });
      const service = new Proxy(local, {
        get(target, key) {
          if (typeof key !== "string") return Reflect.get(target, key);
          if (executionEvents.has(key) || nativeEvents.has(key)) {
            if (nativeEvents.has(key) && origin !== "desktop") return () => () => ({ dispose() {} });
            const event = (args: unknown[]): Event<unknown> => (listener) => {
              if (closed) throw new Error("fault.connection.closed");
              return channel.listen(key, { id, args })((value) => { if (!closed) listener(value); });
            };
            return key.startsWith("onDynamic") ? (...args: unknown[]) => event(args) : event([]);
          }
          if (!executionMethods.has(key) && !workspaceManagement.has(key) && !modelCalls.has(key)) return Reflect.get(target, key);
          return (...args: unknown[]) => {
            if (closed) {
              // 执行侧 scope.dispose 已独立完成同一连接的流控、退订与上传回收。
              if (key.startsWith("unsubscribe") || key === "setConnectionFlowStateV4") return Promise.resolve();
              return Promise.reject(new Error("fault.connection.closed"));
            }
            // 预热没有独占的 Worker；Task adapter 已撤本窗准备，不能清掉其他页面尚未落盘的草稿。
            if (key === "disposeWorkspace" && (args[0] as { releasePreparation?: boolean })?.releasePreparation) {
              return Promise.resolve();
            }
            if (modelCalls.has(key)) return callExecutionModel(channel, id, key, args[0]);
            return channel.call(key, { id, args });
          };
        },
      });
      return {
        id,
        service,
        async dispose() {
          if (closed) return;
          closed = true;
          await channel.call("$close", { id, args: [] });
        },
      };
    },
  };
}

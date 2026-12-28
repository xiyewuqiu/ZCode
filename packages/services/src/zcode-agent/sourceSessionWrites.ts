// 只由独立 HTTP 服务的 connection scope 装配；本地 Desktop 仍由 resident Host 裁决。
import { AsyncLocalStorage } from "node:async_hooks";
import type { CancellationToken, IChannelServer } from "@zcode/rpc";
import { ServiceChannels } from "@zcode/shared";
import type { CommandAck } from "@zcode/shared/zcode-protocol-v4";
import {
  assertSessionWriteAck,
  assertSessionWriteTarget,
  guardSessionWrites,
  isSessionWriteWorkspace,
  prepareSessionWrite,
  sameSessionWriteRoute as sameRoute,
  sessionDerivation,
  type SessionDerivation,
} from "./sessionWriteAdmission.js";
import type {
  IZCodeAgentService,
  ZCodeAgentConversationCommandParams,
  ZCodeAgentSessionTarget,
  ZCodeAgentWorkspaceTarget,
} from "./zcodeAgent.js";
import { HOST_WORKTREE_COMMAND } from "./zcodeAgent.js";
import { withSessionChildBinding, withSessionCreationAdmission } from "./sessionCreationAdmission.js";

// 修复原因（2026-12-28）：进程内的 Source 已取写权，但投递前还可能等待 worktree 或模型。
// 仅携带本次原 scope 的失效检查，不把连接对象、权限或检查函数写入 wire 信封。
const sourceDispatchGuard = Symbol("sourceDispatchGuard");

export function assertSourceCommandCurrent(
  params: ZCodeAgentConversationCommandParams & { [sourceDispatchGuard]?: () => void },
): void {
  params[sourceDispatchGuard]?.();
}

interface SourceCall {
  current?: { authority: IZCodeAgentService; agent: IZCodeAgentService };
  worktree?: { authority: IZCodeAgentService; send: IZCodeAgentService["sendConversationCommandV4"] };
}

// 服务实例比一次请求长寿。不能把首次 RPC 的 scope 缓存在 Task、Session 或 Bot 上。
const sourceCall = new AsyncLocalStorage<SourceCall>();

export function getSourceConnectionAgent(authority: IZCodeAgentService): IZCodeAgentService | undefined {
  const call = sourceCall.getStore();
  if (!call) return undefined;
  // 迟到 continuation 不等于后台任务，不能在调用结束后回退为无写门的原 Agent。
  if (!call.current) throw new Error("fault.connection.closed");
  if (call.current.authority !== authority) throw new Error("fault.sessionResident.readonly");
  return call.current.agent;
}

/** 仅供组合根的受管 worktree 发送口使用；过期调用只可消费该次首写，不能重新拿到通用 Agent。 */
export async function sendSourceWorktreeCommand(
  authority: IZCodeAgentService,
  params: ZCodeAgentConversationCommandParams,
): Promise<CommandAck> {
  const call = sourceCall.getStore();
  if (!call) return authority.sendConversationCommandV4(params);
  if (!params[HOST_WORKTREE_COMMAND]) throw new Error("fault.sessionResident.readonly");
  if (!call.worktree) {
    // retryCreation 等显式命令仍在自己的调用域内；过期的普通 continuation 在这里拒绝。
    const agent = getSourceConnectionAgent(authority);
    if (!agent) throw new Error("fault.connection.closed");
    return agent.sendConversationCommandV4(params);
  }
  const { authority: expected, send } = call.worktree;
  if (authority !== expected) throw new Error("fault.sessionResident.readonly");
  return sourceCall.exit(() => send(params));
}

function workspaceKey(target: ZCodeAgentWorkspaceTarget): string {
  return target.workspaceIdentity?.trim() || target.workspacePath;
}

interface WriteLease {
  owner: AbortSignal;
  target: ZCodeAgentSessionTarget;
  inherited?: { parent: WriteLease; kind: SessionDerivation };
  active: number;
  committed: boolean;
  closing: boolean;
}

interface SourceWrites {
  sessions: Map<string, WriteLease>;
  byOwner: WeakMap<AbortSignal, Set<string>>;
}

// peer.wrapAgent 为每个 relay 生成不同对象。按代理或按 scope 建表都会漏掉跨入口竞争。
const writesByAgent = new WeakMap<IZCodeAgentService, SourceWrites>();

function forget(writes: SourceWrites, key: string, lease: WriteLease): void {
  if (writes.sessions.get(key) !== lease) return;
  writes.sessions.delete(key);
  writes.byOwner.get(lease.owner)?.delete(key);
}

function reserve(
  writes: SourceWrites,
  key: string,
  owner: AbortSignal,
  target: ZCodeAgentSessionTarget,
  inherited?: WriteLease["inherited"],
): WriteLease {
  let keys = writes.byOwner.get(owner);
  if (!keys) {
    keys = new Set<string>();
    writes.byOwner.set(owner, keys);
    // 多个 External 请求共用一个握手，只安装一次解除回调，不捕获短 scope 或订阅对象。
    owner.addEventListener("abort", () => {
      for (const ownedKey of writes.byOwner.get(owner) ?? []) {
        const lease = writes.sessions.get(ownedKey);
        if (lease?.owner === owner && lease.active === 0) forget(writes, ownedKey, lease);
      }
    }, { once: true });
  }
  keys.add(key);
  // 不能长期保留 params：它还可能含整条输入、附件或 carrier。只保存关闭时所需的原路由。
  const { workspacePath, workspaceIdentity, remoteSessionId, sessionId } = target;
  const lease: WriteLease = {
    owner, inherited, active: 0, committed: false, closing: false,
    target: { workspacePath, workspaceIdentity, remoteSessionId, sessionId },
  };
  writes.sessions.set(key, lease);
  return lease;
}

export function createSourceSessionWrites(
  base: IZCodeAgentService,
  authority: IZCodeAgentService,
  ownerLifetime: AbortSignal | undefined,
  assertReady: () => void,
  facade: Partial<IZCodeAgentService>,
  forwardInternalCommand: (params: ZCodeAgentConversationCommandParams) => ZCodeAgentConversationCommandParams,
  runtimeEpoch: (workspace: string) => number,
  assertExternalCommand: (envelope: ZCodeAgentConversationCommandParams["envelope"]) => void,
) {
  const writes: SourceWrites = writesByAgent.get(authority) ?? { sessions: new Map(), byOwner: new WeakMap() };
  writesByAgent.set(authority, writes);
  const attachment = new AbortController();
  const owner = ownerLifetime ?? attachment.signal;

  function assertWritable() {
    assertReady();
    if (attachment.signal.aborted || owner.aborted) throw new Error("fault.connection.closed");
  }

  function beginWrite(target: ZCodeAgentSessionTarget, closing = false, inherited?: WriteLease["inherited"]) {
    assertWritable();
    assertSessionWriteTarget(target);
    const workspace = workspaceKey(target);
    // remoteSessionId 只用于转发，重连更换句柄、worktree 切换 cwd 不能另开一份写权。
    const key = JSON.stringify([workspace, target.sessionId]);
    const lease = writes.sessions.get(key) ?? reserve(writes, key, owner, target, inherited);
    if (lease.owner !== owner || !sameRoute(lease.target, target) || lease.closing || (closing && lease.active !== 0) ||
        (inherited && (lease.inherited?.parent !== inherited.parent || lease.inherited.kind !== inherited.kind))) {
      throw new Error("fault.sessionResident.readonly");
    }
    // 子代只能在父登记之后插入且不可改挂。按插入顺序、父对象收集本代子树，先整批预检再封写。
    const affected = new Map([[lease, key]]);
    if (closing) {
      for (const childKey of writes.byOwner.get(owner) ?? []) {
        const child = writes.sessions.get(childKey);
        if (!child?.inherited || !affected.has(child.inherited.parent)) continue;
        if (child.active || child.closing) throw new Error("fault.sessionResident.readonly");
        affected.set(child, childKey);
      }
    }
    const epoch = runtimeEpoch(workspace);
    for (const member of affected.keys()) {
      member.active++;
      member.closing = closing;
    }
    const settle = (success: boolean) => {
      const current = success && !owner.aborted && runtimeEpoch(workspace) === epoch;
      for (const [member, memberKey] of affected) {
        if (writes.sessions.get(memberKey) !== member) continue;
        if (current) member.committed = !closing;
        member.active--;
        member.closing = false;
        if (member.active === 0 && (!member.committed || owner.aborted)) forget(writes, memberKey, member);
      }
    };
    return { lease, settle };
  }

  async function write<T>(
    target: ZCodeAgentSessionTarget,
    execute: (lease: WriteLease) => Promise<T>,
    succeeded: (result: T) => boolean = () => true,
    closing = false,
  ): Promise<T> {
    const key = workspaceKey(target);
    const epoch = runtimeEpoch(key);
    const { lease, settle } = beginWrite(target, closing);
    let success = false;
    try {
      const result = await execute(lease);
      // 旧代的结果只能排空在途调用，不能作为当前代成功回包交给业务适配器。
      if (runtimeEpoch(key) !== epoch) throw new Error("fault.subscription.runtimeRestarted");
      success = succeeded(result);
      assertWritable();
      return result;
    } catch (error) {
      // 传输断开也可能同时宣告 Worker 失效。不能把旧代错误交给 Task 在新代上对账成成功。
      assertWritable();
      if (runtimeEpoch(key) !== epoch) throw new Error("fault.subscription.runtimeRestarted", { cause: error });
      throw error;
    } finally {
      settle(success);
    }
  }

  async function create<T>(
    workspace: ZCodeAgentWorkspaceTarget,
    sessionId: string | undefined,
    execute: () => Promise<T>,
    succeeded: (result: T, id: string) => boolean,
  ): Promise<T> {
    if (!isSessionWriteWorkspace(workspace)) throw new Error("fault.command.workspaceMismatch");
    if (sessionId !== undefined) {
      return write({ ...workspace, sessionId }, execute, (result) => succeeded(result, sessionId));
    }
    assertWritable();
    const key = workspaceKey(workspace);
    const epoch = runtimeEpoch(key);
    let pending = true;
    let success = false;
    let reservation: { id: string; settle: (success: boolean) => void } | undefined;
    try {
      // 无 ID 时只有持库 Agent 知道幂等预留结果。不能让另一次创建或迟到的异步栈借用此回调。
      const result = await withSessionCreationAdmission(async (target, run) => {
        if (!pending || reservation || runtimeEpoch(key) !== epoch || !sameRoute(target, workspace)) {
          throw new Error("fault.command.sessionMismatch");
        }
        reservation = { id: target.sessionId, settle: beginWrite(target).settle };
        return run();
      }, execute);
      if (!reservation) throw new Error("project.creation-unavailable");
      if (runtimeEpoch(key) !== epoch) throw new Error("fault.subscription.runtimeRestarted");
      success = succeeded(result, reservation.id);
      assertWritable();
      return result;
    } finally {
      pending = false;
      reservation?.settle(success);
    }
  }

  async function deriveChild(
    target: ZCodeAgentSessionTarget & ZCodeAgentConversationCommandParams,
    parent: WriteLease,
    kind: SessionDerivation,
    send: () => Promise<CommandAck>,
  ) {
    const key = workspaceKey(target);
    const epoch = runtimeEpoch(key);
    let pending = true;
    let child: { id: string; settle: (success: boolean) => void } | undefined;
    try {
      const ack = await withSessionChildBinding(async (id) => {
        if (!pending || epoch !== runtimeEpoch(key)) throw new Error("fault.connection.closed");
        if (id === target.sessionId || (child && child.id !== id)) {
          throw new Error("fault.command.sessionMismatch");
        }
        assertWritable();
        // 绑定到本次在途的父对象而非同名 ID，独立取得写权的会话不能被改挂成子代。
        child ??= { id, settle: beginWrite({ ...target, sessionId: id }, false, { parent, kind }).settle };
      }, send);
      // 修复原因（2026-12-27）：改发侧聊仍按父 edit 对账。只有真实绑定才能证明本次物化，blocked 不得有子代。
      return assertSessionWriteAck(target.envelope, ack, { childSessionId: child?.id, confirmed: !!child });
    } finally {
      pending = false;
      // 若派生就是父的首次写，ACK 丢失仍须保留已物化的父子关系，否则后续关闭将找不到子树。
      if (child && !owner.aborted && runtimeEpoch(key) === epoch) parent.committed = true;
      child?.settle(true);
    }
  }

  const sendConversationCommandV4: IZCodeAgentService["sendConversationCommandV4"] = async (input) => {
    assertWritable();
    const params = prepareSessionWrite(input);
    const { envelope } = params;
    const { type } = envelope;
    const key = workspaceKey(params);
    const epoch = runtimeEpoch(key);
    const guarded = {
      ...params,
      [sourceDispatchGuard]() {
        assertWritable();
        if (runtimeEpoch(key) !== epoch) throw new Error("fault.subscription.runtimeRestarted");
      },
    };
    const send = () => base.sendConversationCommandV4(guarded);
    const sendChecked = async () => assertSessionWriteAck(envelope, await send());
    if (type === "createSession") {
      const sessionId = (envelope.payload as { sessionId?: string }).sessionId;
      return create(params, sessionId, sendChecked, (ack, id) => {
        if ((ack.status === "accepted" || ack.result) && (ack.result?.type !== type || ack.result.sessionId !== id)) {
          throw new Error("fault.command.sessionMismatch");
        }
        return ack.status === "accepted";
      });
    }
    if (!envelope.sessionId) throw new Error("fault.command.sessionMismatch");
    const target = { ...params, sessionId: envelope.sessionId };
    const derivation = sessionDerivation(envelope);
    const execute = derivation
      ? (parent: WriteLease) => deriveChild(target, parent, derivation, send) : sendChecked;
    // duplicate 只回放历史裁决，不能拿旧删除 ACK 释放重建后的会话。
    return write(target, execute, (ack) => ack.status === "accepted", type === "deleteSession");
  };

  const guard = <P extends ZCodeAgentSessionTarget, R>(method: (params: P) => Promise<R>) =>
    (input: P) => {
      const params = { ...input };
      return write(params, () => method(params));
    };

  // 先捕获原来的上传 facade，保留 carrier 注入、背压和断线补偿；补偿不再申请写权。
  const overrides: Partial<IZCodeAgentService> = {
    createSession: (input) => {
      const params = { ...input };
      return create(params, params.sessionId, () => base.createSession(params), (snapshot, id) => {
        if (snapshot.session.sessionId !== id) throw new Error("fault.command.sessionMismatch");
        return true;
      });
    },
    closeSession: (input) => {
      const params = { ...input };
      return write(params, () => base.closeSession(params), (closed) => closed === true, true);
    },
    ...(base.executeSessionDeletion ? {
      executeSessionDeletion: (input) => {
        const params = { ...input, workspace: { ...input.workspace } };
        return write(
          { ...params.workspace, sessionId: params.sessionId },
          () => base.executeSessionDeletion!(params),
          (result) => {
            if (result.sessionId !== params.sessionId) throw new Error("fault.command.sessionMismatch");
            return result.status === "deleted";
          },
          true,
        );
      },
    } : {}),
    ...guardSessionWrites(base, guard, facade),
  };
  // 修复原因（2026-12-27）：connection scope 的维护入口必须 fail-closed；缺少拒绝实现会让
  // overrides 既无法通过类型检查，也可能让调用落回共享 Agent 的整库维护方法。
  const rejectMaintenance = (..._args: unknown[]): Promise<never> =>
    Promise.reject(new Error("fault.sessionResident.readonly"));
  const maintenanceOverrides = {
    disposeAll: rejectMaintenance,
    disposeAllAndWait: rejectMaintenance,
    purgeSessionData: rejectMaintenance,
    disposeWorkspace: rejectMaintenance,
    releaseSessionsUnderDirectory: rejectMaintenance,
    takeoverSessionOwnership: rejectMaintenance,
  };
  // 修复原因（2026-12-27）：connection scope 安装的是本返回值的 overrides；此前维护拒绝表只
  // 构造后返回但没有参与 scope 装配，RPC 可通过 Proxy 回落到 authority 的整库/进程方法。
  const publicOverrides = {
    ...overrides,
    // 目录卸载、整库清理和桌面接管都不是单会话 RPC 权限，禁止 Proxy 回落到共享实例。
    // 单键查询只供内部命令对账，直接 RPC 必须走带订阅校验的 queryConversationCommandsV4。
    queryCommandResult: rejectMaintenance,
    ...maintenanceOverrides,
  };
  // 适配器自建的命令有自己的幂等 clientId，但传输身份仍取当前 attachment。
  // 到达真实 Agent 后清掉调用域，避免 Worker 的长寿命监听器继承某次 Task RPC。
  const internal: Partial<IZCodeAgentService> = {
    ...overrides,
    sendConversationCommandV4: (params) => sendConversationCommandV4(forwardInternalCommand(params)),
    ...(base.queryCommandResult ? {
      queryCommandResult: async (input) => {
        assertWritable();
        const params = { ...input, key: { ...input.key } };
        if (!isSessionWriteWorkspace(params)) throw new Error("fault.command.workspaceMismatch");
        const epoch = runtimeEpoch(workspaceKey(params));
        const result = await base.queryCommandResult!(params);
        assertWritable();
        if (epoch !== runtimeEpoch(workspaceKey(params))) throw new Error("fault.subscription.runtimeRestarted");
        if (result !== "unknown" && result.commandId !== params.key.commandId) throw new Error("fault.command.commandMismatch");
        return result;
      },
    } : {}),
    // Task/Session 的内部 dispose 仍只能释放本连接已持有的 deferred 会话；整库和进程
    // 维护方法必须继续 fail-closed，不能因嵌套频道绕过公开 Agent facade。
    ...maintenanceOverrides,
    async disposeWorkspace(params) {
      assertWritable();
      if (params.releasePreparation !== true) throw new Error("fault.sessionResident.readonly");
      // Task 释放准备态不能触发整台 Worker 重启，也不能在 await 之后捡到新代或他人的草稿。
      const epoch = runtimeEpoch(workspaceKey(params));
      const leases = Array.from(writes.byOwner.get(owner) ?? [], (key) => [key, writes.sessions.get(key)] as const);
      for (const [key, lease] of leases) {
        if (!lease?.committed || lease.owner !== owner || !sameRoute(lease.target, params) ||
            writes.sessions.get(key) !== lease) continue;
        if (runtimeEpoch(workspaceKey(params)) !== epoch) throw new Error("fault.subscription.runtimeRestarted");
        await overrides.closeSession!({ ...lease.target, expectedPersistence: "deferred" });
      }
    },
  };

  function requestAgent(call: SourceCall): IZCodeAgentService {
    // 每次 call 都生成自己的门面。只比对 connection 会让缓存的旧方法在同连接的新请求中复活。
    const assertCurrent = () => {
      if (!call.current || sourceCall.getStore() !== call || attachment.signal.aborted || owner.aborted) {
        throw new Error("fault.connection.closed");
      }
    };
    return new Proxy(authority, {
      get(target, property) {
        const method = Object.hasOwn(internal, property)
          ? Reflect.get(internal, property) : Reflect.get(target, property, target);
        if (typeof method !== "function") return method;
        return (...args: unknown[]) => {
          assertCurrent();
          const result = sourceCall.exit(() => Reflect.apply(method, target, args));
          // 已交给 Agent 的工作自行结算，但调用结束后不能再交付旧回执。事件订阅必须保持同步。
          if (!(result instanceof Promise)) return result;
          return result.then((value) => {
            assertCurrent();
            return value;
          });
        };
      },
    });
  }

  function worktreeGrant(command: string, args: unknown): NonNullable<SourceCall["worktree"]> {
    assertWritable();
    const input: ZCodeAgentConversationCommandParams | undefined = Array.isArray(args) ? args[0] : undefined;
    const type = command === "startNewTask" ? "createSession" : "forkAssistant";
    if (!input?.workspacePath?.trim() || input.envelope?.type !== type) throw new Error("worktree.invalid-command");
    assertExternalCommand(input.envelope);
    const { envelope: originalEnvelope } = prepareSessionWrite(input);
    // 只捕获首写的不可变标识，不保留外部传入的可变信封、正文或该次通用调用权。
    const { workspacePath, workspaceIdentity, remoteSessionId } = input;
    const route = { workspacePath, workspaceIdentity, remoteSessionId };
    const epoch = runtimeEpoch(workspaceKey(route));
    const { commandId, clientId, sessionId } = originalEnvelope;
    const explicitId = type === "createSession" ? (originalEnvelope.payload as { sessionId?: string }).sessionId : undefined;
    const targetId = type === "forkAssistant" ? sessionId : explicitId;
    const targetKey = targetId && JSON.stringify([workspaceKey(route), targetId]);
    const original = targetKey ? writes.sessions.get(targetKey) : undefined;
    // 在检出期间即便同一连接关闭后又取得同名父会话，也不是原先准许派生的那一代。
    if (original && (original.owner !== owner || original.closing)) throw new Error("fault.sessionResident.readonly");
    let used = false;
    return {
      authority,
      send: async (params) => {
        if (used) throw new Error("fault.connection.closed");
        used = true;
        assertWritable();
        const { envelope } = params;
        assertExternalCommand(envelope);
        if (targetKey && writes.sessions.get(targetKey) !== original) throw new Error("fault.sessionResident.readonly");
        if (!sameRoute(route, params) || epoch !== runtimeEpoch(workspaceKey(route)) ||
            envelope.type !== type || envelope.commandId !== commandId || envelope.clientId !== clientId ||
            envelope.sessionId !== sessionId || (explicitId !== undefined &&
              (envelope.payload as { sessionId?: string } | null)?.sessionId !== explicitId)) {
          throw new Error("fault.command.sessionMismatch");
        }
        return sendConversationCommandV4(forwardInternalCommand(params));
      },
    };
  }

  const bindSourceChannels = (server: IChannelServer): IChannelServer => ({
    registerChannel(name, channel) {
      // Agent 已经有直连门面；其余服务可能经 Task/Session 嵌套写入同一个 Agent。
      if (name === ServiceChannels.ZCodeAgent) return server.registerChannel(name, channel);
      server.registerChannel(name, {
        call<T>(ctx: string, command: string, args?: unknown, token?: CancellationToken) {
          // 修复原因（2026-12-27）：Task 适配器也有进程内销毁方法，不能绕过 Agent 门面关闭整台 Worker。
          if ((name === ServiceChannels.ZCodeTask || name === ServiceChannels.ZCodeSession) &&
              (command === "disposeAll" || command === "disposeAllAndWait")) {
            return Promise.reject<T>(new Error("fault.sessionResident.readonly"));
          }
          const call: SourceCall = {};
          call.current = { authority, agent: requestAgent(call) };
          return sourceCall.run(call, async () => {
            let started = false;
            try {
              if (attachment.signal.aborted || owner.aborted) throw new Error("fault.connection.closed");
              if (name === ServiceChannels.ManagedWorktrees && (command === "startNewTask" || command === "forkToWorktree")) {
                call.worktree = worktreeGrant(command, args);
              }
              const result = await channel.call<T>(ctx, command, args, token);
              if (call.worktree && result && typeof result === "object" && "ok" in result && result.ok === true &&
                  "creationId" in result && typeof result.creationId === "string" && result.creationId.length > 0) {
                started = true;
              }
              return result;
            } finally {
              delete call.current;
              if (!started) delete call.worktree;
            }
          });
        },
        listen: channel.listen.bind(channel),
      });
    },
    ready: () => server.ready?.(),
  });

  return {
    overrides: publicOverrides,
    sendConversationCommandV4,
    bindSourceChannels,
    close: () => attachment.abort(),
  };
}

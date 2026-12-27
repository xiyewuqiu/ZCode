// 只由独立 HTTP 服务的 connection scope 装配；本地 Desktop 仍由 resident Host 裁决。
import { AsyncLocalStorage } from "node:async_hooks";
import type { CancellationToken, IChannelServer } from "@zcode/rpc";
import { ServiceChannels, workspaceRoutePathKey } from "@zcode/shared";
import { opaqueProtocolIdSchema, type CommandAck } from "@zcode/shared/zcode-protocol-v4";
import type {
  IZCodeAgentService,
  ZCodeAgentConversationCommandParams,
  ZCodeAgentSessionTarget,
  ZCodeAgentWorkspaceTarget,
} from "./zcodeAgent.js";
import { withSessionChildBinding, withSessionCreationAdmission } from "./sessionCreationAdmission.js";

interface SourceCall {
  current?: { authority: IZCodeAgentService; agent: IZCodeAgentService };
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

function workspaceKey(target: ZCodeAgentWorkspaceTarget): string {
  return target.workspaceIdentity?.trim() || target.workspacePath;
}

interface WriteLease {
  owner: AbortSignal;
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

function reserve(writes: SourceWrites, key: string, owner: AbortSignal): WriteLease {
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
  const lease = { owner, active: 0, committed: false, closing: false };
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
) {
  const writes: SourceWrites = writesByAgent.get(authority) ?? { sessions: new Map(), byOwner: new WeakMap() };
  writesByAgent.set(authority, writes);
  const attachment = new AbortController();
  const owner = ownerLifetime ?? attachment.signal;

  function assertWritable() {
    assertReady();
    if (attachment.signal.aborted || owner.aborted) throw new Error("fault.connection.closed");
  }

  function beginWrite(target: ZCodeAgentSessionTarget, closing = false) {
    assertWritable();
    const workspace = workspaceKey(target);
    if (!workspace?.trim() || !opaqueProtocolIdSchema.safeParse(target.sessionId).success) {
      throw new Error("fault.command.sessionMismatch");
    }
    // remoteSessionId 只用于转发，重连更换句柄、worktree 切换 cwd 不能另开一份写权。
    const key = JSON.stringify([workspace, target.sessionId]);
    const lease = writes.sessions.get(key) ?? reserve(writes, key, owner);
    if (lease.owner !== owner || lease.closing || (closing && lease.active !== 0)) {
      throw new Error("fault.sessionResident.readonly");
    }
    // 第一次 await 前占位；不串行化同一授权下的输入，仍由原 CommandInbox 决定准入顺序。
    const epoch = runtimeEpoch(workspace);
    lease.active++;
    lease.closing = closing;
    return (success: boolean) => {
      if (writes.sessions.get(key) !== lease) return;
      // 关闭成功也必须是当前代的裁决；旧回包只能结算自己的计数，不能摘除或复活新权属。
      if (success && !owner.aborted && runtimeEpoch(workspace) === epoch) lease.committed = !closing;
      lease.active--;
      lease.closing = false;
      if (lease.active === 0 && (!lease.committed || owner.aborted)) forget(writes, key, lease);
    };
  }

  async function write<T>(
    target: ZCodeAgentSessionTarget,
    execute: () => Promise<T>,
    succeeded: (result: T) => boolean = () => true,
    closing = false,
  ): Promise<T> {
    const key = workspaceKey(target);
    const epoch = runtimeEpoch(key);
    const settle = beginWrite(target, closing);
    let success = false;
    try {
      const result = await execute();
      // 旧代的结果只能排空在途调用，不能作为当前代成功回包交给业务适配器。
      if (runtimeEpoch(key) !== epoch) throw new Error("fault.subscription.runtimeRestarted");
      success = succeeded(result);
      return result;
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
        if (!pending || reservation || runtimeEpoch(key) !== epoch || workspaceKey(target) !== key ||
            workspaceRoutePathKey(target.workspacePath) !== workspaceRoutePathKey(workspace.workspacePath) ||
            (target.remoteSessionId?.trim() || null) !== (workspace.remoteSessionId?.trim() || null)) {
          throw new Error("fault.command.sessionMismatch");
        }
        reservation = { id: target.sessionId, settle: beginWrite(target) };
        return run();
      }, execute);
      if (!reservation) throw new Error("project.creation-unavailable");
      success = succeeded(result, reservation.id);
      return result;
    } finally {
      pending = false;
      reservation?.settle(success);
    }
  }

  async function deriveChild(target: ZCodeAgentSessionTarget, send: () => Promise<CommandAck>) {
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
        // bindChild 时 CLI 已物化 child，但侧聊首输入还未投递；父请求结算前不能交接 child。
        child ??= { id, settle: beginWrite({ ...target, sessionId: id }) };
      }, send);
      if (ack.status === "accepted" && (!child || !ack.result || !("sessionId" in ack.result) ||
          ack.result.sessionId !== child.id)) throw new Error("fault.sessionChildBinding.ackMismatch");
      return ack;
    } finally {
      pending = false;
      // 只认本次真实反向绑定。父 ACK 丢失不能撤销已物化的 child，历史 ACK 也不会补建写权。
      child?.settle(true);
    }
  }

  const sendConversationCommandV4: IZCodeAgentService["sendConversationCommandV4"] = async (params) => {
    assertWritable();
    const { envelope } = params;
    const { commandId, type } = envelope;
    const send = async () => {
      const ack = await base.sendConversationCommandV4(params);
      if (ack.commandId !== commandId) throw new Error("fault.command.commandMismatch");
      return ack;
    };
    if (type === "createSession") {
      const sessionId = (envelope.payload as { sessionId?: string } | null)?.sessionId;
      if (envelope.sessionId !== null && envelope.sessionId !== sessionId) {
        throw new Error("fault.command.sessionMismatch");
      }
      return create(params, sessionId, send, (ack, id) => {
        if (ack.result && (ack.result.type !== type || ack.result.sessionId !== id)) {
          throw new Error("fault.command.sessionMismatch");
        }
        return ack.status === "accepted";
      });
    }
    if (!envelope.sessionId) throw new Error("fault.command.sessionMismatch");
    const target = { ...params, sessionId: envelope.sessionId };
    const execute = type === "forkAssistant" || type === "createSelectionSideSession"
      ? () => deriveChild(target, send) : send;
    // duplicate 只回放历史裁决，不能拿旧删除 ACK 释放重建后的会话。
    return write(target, execute, (ack) => ack.status === "accepted", type === "deleteSession");
  };

  const guard = <P extends ZCodeAgentSessionTarget, R>(method: (params: P) => Promise<R>) =>
    (params: P) => write(params, () => method.call(base, params));

  // 先捕获原来的上传 facade，保留 carrier 注入、背压和断线补偿；补偿不再申请写权。
  const overrides: Partial<IZCodeAgentService> = {
    createSession: (params) => create(params, params.sessionId, () => base.createSession(params), (snapshot, id) => {
      if (snapshot.session.sessionId !== id) throw new Error("fault.command.sessionMismatch");
      return true;
    }),
    resumeSession: guard(base.resumeSession),
    closeSession: (params) => write(params, () => base.closeSession(params), (closed) => closed === true, true),
    ...(base.executeSessionDeletion ? {
      executeSessionDeletion: (params) => write(
        { ...params.workspace, sessionId: params.sessionId },
        () => base.executeSessionDeletion!(params),
        (result) => {
          if (result.sessionId !== params.sessionId) throw new Error("fault.command.sessionMismatch");
          return result.status === "deleted";
        },
        true,
      ),
    } : {}),
    attachmentBeginV4: guard(facade.attachmentBeginV4!),
    attachmentChunkV4: guard(facade.attachmentChunkV4!),
    attachmentCommitV4: guard(facade.attachmentCommitV4!),
    attachmentAbortV4: guard(facade.attachmentAbortV4!),
    sendPrompt: guard(base.sendPrompt),
    compactSession: guard(base.compactSession),
    goalSession: guard(base.goalSession),
    setModel: guard(base.setModel),
    setThoughtLevel: guard(base.setThoughtLevel),
    setMode: guard(base.setMode),
    ensureSessionReady: guard(base.ensureSessionReady),
    stopSessionRuntime: guard(base.stopSessionRuntime),
    restartSessionRuntime: guard(base.restartSessionRuntime),
  };
  // 适配器自建的命令有自己的幂等 clientId，但传输身份仍取当前 attachment。
  // 到达真实 Agent 后清掉调用域，避免 Worker 的长寿命监听器继承某次 Task RPC。
  const internal: Partial<IZCodeAgentService> = {
    ...overrides,
    sendConversationCommandV4: (params) => sendConversationCommandV4(forwardInternalCommand(params)),
  };
  const agent: IZCodeAgentService = new Proxy(authority, {
    get(target, property) {
      const method = Object.hasOwn(internal, property)
        ? Reflect.get(internal, property) : Reflect.get(target, property, target);
      if (typeof method !== "function") return method;
      return (...args: unknown[]) => {
        if (sourceCall.getStore()?.current?.agent !== agent) throw new Error("fault.connection.closed");
        return sourceCall.exit(() => Reflect.apply(method, target, args));
      };
    },
  });

  const bindSourceChannels = (server: IChannelServer): IChannelServer => ({
    registerChannel(name, channel) {
      // Agent 已经有直连门面；其余服务可能经 Task/Session 嵌套写入同一个 Agent。
      if (name === ServiceChannels.ZCodeAgent) return server.registerChannel(name, channel);
      server.registerChannel(name, {
        call<T>(ctx: string, command: string, args?: unknown, token?: CancellationToken) {
          const call: SourceCall = { current: { authority, agent } };
          return sourceCall.run(call, async () => {
            try {
              if (attachment.signal.aborted || owner.aborted) throw new Error("fault.connection.closed");
              return await channel.call<T>(ctx, command, args, token);
            } finally {
              delete call.current;
            }
          });
        },
        listen: channel.listen.bind(channel),
      });
    },
    ready: () => server.ready?.(),
  });

  const rejectMaintenance = async () => { throw new Error("fault.sessionResident.readonly"); };
  return {
    overrides: {
      ...overrides,
      // 目录卸载、整库清理和桌面接管都不是单会话 RPC 权限，禁止 Proxy 回落到共享实例。
      purgeSessionData: rejectMaintenance,
      releaseSessionsUnderDirectory: rejectMaintenance,
      takeoverSessionOwnership: rejectMaintenance,
    },
    sendConversationCommandV4,
    bindSourceChannels,
    close: () => attachment.abort(),
  };
}

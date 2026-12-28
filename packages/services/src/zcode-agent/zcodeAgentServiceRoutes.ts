import {
  sameSessionWriteRoute as sameWorkerRoute,
} from "./sessionWriteAdmission.js";
import {
  type PendingSessionChildBinding,
  type SessionChildBindingKind,
} from "./sessionChildBinding.js";
import { randomUUID } from "node:crypto";
import {
  resolveWorkspaceKey,
  sessionBindChildParamsSchema,
  sessionBindChildResultSchema,
  type ProcessResourceCliLane,
} from "@zcode/shared";
import {
  buildWorkspaceRef,
} from "./zcodeAgentServiceCompatibility.js";
import type {
  ZCodeProtocolRequest,
} from "@zcode/shared";
import type {
  ZCodeAgentSessionTarget,
  ZCodeAgentWorkspaceTarget,
} from "./zcodeAgent.js";
import {
  commandPayloadSchemas,
  parseConversationTopic,
  parseSessionsIndexTopic,
  parseWorkspaceConfigTopic,
  type CommandEnvelope,
} from "@zcode/shared/zcode-protocol-v4";
import type { ZCodeProtocolClient } from "./zcodeProtocolClient.js";
import { createRuntimeUnavailableError, sessionTargetOf } from "./zcodeAgentServiceInternals.js";
import type { AgentServiceState } from "./zcodeAgentServiceState.js";

/** 物理连接和父子路由始终复核同一 state 中的 Worker、绑定及临时地址。 */
export function createAgentServiceRoutes(state: AgentServiceState) {
  const {
    processManager, activeClientsByWorkspaceKey, clientWorkspaces, clientSessions, provisionalRoutes,
    childBindingRegistry, assertCurrentWorker, releaseSessionMirrorState,
  } = state;

  function isLiveControl(type: CommandEnvelope["type"]): boolean {
    return type === "resolveInteraction" || type === "snoozeInteractionAutoResolution" ||
      type === "cancelBackgroundWork" || type === "stopSubagent" || type === "stop";
  }

  function currentSessionRoute(target: ZCodeAgentSessionTarget) {
    const client = processManager.getExistingClient(target);
    const bound = client && clientSessions.get(client)?.get(target.sessionId);
    if (!client || !bound || provisionalRoutes.has(bound)) return undefined;
    if (!sameWorkerRoute(bound, target)) throw createRuntimeUnavailableError(target);
    assertCurrentWorker(client, target);
    return {
      client,
      bound,
      assertCurrent() {
        assertCurrentWorker(client, target);
        if (clientSessions.get(client)?.get(target.sessionId) !== bound) throw createRuntimeUnavailableError(target);
      },
    };
  }

  function boundSessionClient(target: ZCodeAgentSessionTarget): ZCodeProtocolClient {
    const route = currentSessionRoute(target);
    if (!route) throw createRuntimeUnavailableError(target);
    return route.client;
  }

  function forgetClosedSession(client: ZCodeProtocolClient, target: ZCodeAgentSessionTarget): void {
    // 新一轮即使同 ID、同物理 Worker 也会登记新对象；旧关闭回执只能清理原会话的镜像。
    if (clientSessions.get(client)?.get(target.sessionId) !== target) return;
    assertCurrentWorker(client, target);
    clientSessions.get(client)?.delete(target.sessionId);
    releaseSessionMirrorState(resolveWorkspaceKey(target), target.sessionId);
  }

  function rememberClientTarget(
    client: ZCodeProtocolClient,
    target: ZCodeAgentWorkspaceTarget,
    sessionId?: string,
    provisional = false,
  ): ZCodeAgentSessionTarget | undefined {
    if (client.isDisposed) throw createRuntimeUnavailableError(target);
    let workspaces = clientWorkspaces.get(client);
    if (!workspaces) clientWorkspaces.set(client, (workspaces = new Map()));
    const key = resolveWorkspaceKey(target);
    const previousWorkspace = workspaces.get(key);
    // 项目可复用物理 CLI，但远程连接不能靠同路径续上前一代权限。工作树地址单独跟随 session。
    if (previousWorkspace && previousWorkspace.remoteSessionId !== target.remoteSessionId) {
      throw createRuntimeUnavailableError(target);
    }
    if (!previousWorkspace) workspaces.set(key, buildWorkspaceRef(target));
    // 只由明确的会话入口传入。任意查询顶层夹带 sessionId/envelope 不能建立会话归属。
    const id = sessionId;
    if (!id) return;
    let sessions = clientSessions.get(client);
    if (!sessions) clientSessions.set(client, (sessions = new Map()));
    const previous = sessions.get(id);
    if (previous && !sameWorkerRoute(previous, target))
      throw new Error("Session workspace does not match its runtime owner");
    const route = previous ?? sessionTargetOf(target, id);
    if (!previous) sessions.set(id, route);
    if (!provisional) provisionalRoutes.delete(route);
    else if (!previous || provisionalRoutes.has(route)) {
      provisionalRoutes.set(route, (provisionalRoutes.get(route) ?? 0) + 1);
    }
    return route;
  }

  function settleCommandRoute(client: ZCodeProtocolClient, route: ZCodeAgentSessionTarget, accepted: boolean) {
    const count = provisionalRoutes.get(route);
    // 并发订阅、子绑定或另一条命令已确认这个对象时，失败的首写不得再回滚它。
    if (!count) return;
    if (!accepted && count > 1) {
      provisionalRoutes.set(route, count - 1);
      return;
    }
    provisionalRoutes.delete(route);
    const sessions = clientSessions.get(client);
    if (!accepted && sessions?.get(route.sessionId) === route) sessions.delete(route.sessionId);
  }

  function routeClientMessage(
    client: ZCodeProtocolClient,
    value: unknown,
  ): ZCodeAgentWorkspaceTarget | undefined {
    const workspaces = clientWorkspaces.get(client);
    if (!workspaces) return undefined;
    const data = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
    let key: string | undefined;
    if (data.workspace && typeof data.workspace === "object") {
      const ref = data.workspace as {
        workspaceKey?: unknown;
        workspacePath?: unknown;
        workspaceIdentity?: unknown;
      };
      // Bug 根因：worktree 任务的 ref 中 workspacePath 是会话 cwd（worktree），workspaceKey 才是
      // 所属 workspace（项目，docs/git/worktree.md §1.1）。按 identity || path 重新计算会得到
      // worktree 路径，把项目 CLI 的反向请求误拒为"不属于本 CLI"。ref 自带的 workspaceKey 是唯一身份。
      if (typeof ref.workspaceKey === "string" && ref.workspaceKey.trim()) key = ref.workspaceKey;
      else if (typeof ref.workspacePath === "string")
        key =
          (typeof ref.workspaceIdentity === "string" && ref.workspaceIdentity.trim()) ||
          ref.workspacePath;
    }
    // 同上的 Bug：interaction/browserList、browserExecute 等请求的参数是顶层
    // workspaceKey/workspacePath/workspaceIdentity（无 workspace 对象），worktree 任务下 workspacePath
    // 是 worktree 目录，按 identity || path 算出的 key 与 clientSessions 登记的项目 key 不一致，被误拒为
    // "Request workspace is not owned by this CLI"。顶层 workspaceKey 同样作为唯一身份优先；
    // 仍须与 session 登记 key 一致且存在于 workspaces，不会放行他人工作区。
    if (!key && typeof data.workspaceKey === "string" && data.workspaceKey.trim())
      key = data.workspaceKey;
    if (!key && typeof data.workspacePath === "string") {
      key =
        (typeof data.workspaceIdentity === "string" && data.workspaceIdentity.trim()) ||
        data.workspacePath;
    }
    if (typeof data.topic === "string")
      key ??=
        parseSessionsIndexTopic(data.topic) ?? parseWorkspaceConfigTopic(data.topic) ?? undefined;
    const sessionId =
      typeof data.sessionId === "string"
        ? data.sessionId
        : typeof data.taskId === "string"
          ? data.taskId
          : typeof data.targetTaskId === "string"
            ? data.targetTaskId
            : typeof data.boundSessionId === "string"
              ? data.boundSessionId
              : typeof data.topic === "string"
                ? (parseConversationTopic(data.topic) ?? undefined)
                : undefined;
    const sessions = clientSessions.get(client);
    const session = sessionId ? sessions?.get(sessionId) : undefined;
    const directory = typeof data.directorySessionId === "string" ? sessions?.get(data.directorySessionId) : undefined;
    const bound = session ?? directory;
    if (bound) {
      const ownerKey = resolveWorkspaceKey(bound);
      if ((key && key !== ownerKey) || (directory && resolveWorkspaceKey(directory) !== ownerKey)) return undefined;
      key = ownerKey;
    }
    // 单工作区兼容旧 CLI；不能让单纯的观察帧为未知会话建立可写归属。
    if (!key && workspaces.size === 1) key = workspaces.keys().next().value;
    if (!key || client.isDisposed) return undefined;
    const target = bound ?? workspaces.get(key);
    if (!target) return undefined;
    const current = activeClientsByWorkspaceKey.get(key);
    if (current && current.client !== client) return undefined;
    if (typeof data.remoteSessionId === "string" && data.remoteSessionId !== target.remoteSessionId) return undefined;
    return bound ? buildWorkspaceRef(bound) : target;
  }

  async function handleSessionBindChildRequest(
    client: ZCodeProtocolClient,
    request: ZCodeProtocolRequest,
    lane: ProcessResourceCliLane,
  ): Promise<void> {
    const parsed = sessionBindChildParamsSchema.safeParse(request.params);
    const reject = (message: string): Promise<void> =>
      client.respondError(request.id, { code: -32602, message });
    if (!parsed.success) {
      await reject("Invalid session/bindChild params");
      return;
    }

    const params = parsed.data;
    const pending = childBindingRegistry.get(client, params.bindingId);
    const parent = clientSessions.get(client)?.get(params.sessionId);
    const routed = parent ? routeClientMessage(client, params) : undefined;
    const active = parent && activeClientsByWorkspaceKey.get(resolveWorkspaceKey(parent));
    // 反向请求没有 Renderer 可注入的 trusted carrier；nonce、父 session、commandId 和 kind
    // 必须全部命中本次原 Worker 的在途记录，不能按路径猜测或接受 CLI 自报的另一条命令。
    if (
      !pending ||
      lane !== "chat" ||
      pending.client !== client ||
      pending.parentSessionId !== params.sessionId ||
      pending.commandId !== params.commandId ||
      pending.kind !== params.kind ||
      !parent ||
      !routed ||
      // 修复原因（2026-12-28）：重复 child 请求会复用已完成的绑定，不再进入 bind 内的父代检查。
      // 必须先匹配登记 nonce 时的父对象；同路径、同 ID 的新父路由不能复用旧成功结果。
      parent !== pending.target ||
      !sameWorkerRoute(routed, pending.target) ||
      active?.client !== client ||
      processManager.getExistingClient(pending.target) !== client
    ) {
      await reject("Session child binding is not an in-flight command on this Worker");
      return;
    }

    try {
      await pending.bindChild(params.childSessionId);
      // Worker 没换也可能已超时、父路由已被撤销。不能给旧 nonce 补发成功。
      if (childBindingRegistry.get(client, params.bindingId) !== pending ||
          clientSessions.get(client)?.get(params.sessionId) !== parent ||
          pending.childSessionId !== params.childSessionId || !pending.confirmed) {
        throw new Error("fault.sessionChildBinding.childMismatch");
      }
      assertCurrentWorker(client, pending.target);
    } catch (error) {
      await client.respondError(request.id, {
        code: -32004,
        message: error instanceof Error ? error.message : "Session child binding rejected",
      });
      return;
    }
    // 响应写入失败由 transport 收口，不能再对同一个反向请求写第二份回包。
    await client.respond(request.id, sessionBindChildResultSchema.parse({ bound: true }));
  }

  function registerSessionChildBinding(
    client: ZCodeProtocolClient,
    target: ZCodeAgentWorkspaceTarget,
    envelope: CommandEnvelope,
    kind: SessionChildBindingKind,
    admit: (childSessionId: string) => Promise<void>,
  ): PendingSessionChildBinding {
    const parent = envelope.sessionId && clientSessions.get(client)?.get(envelope.sessionId);
    if (!parent || !sameWorkerRoute(parent, target)) throw new Error("fault.command.sessionMismatch");
    const expectedChild = envelope.type === "forkAssistant"
      ? commandPayloadSchemas.forkAssistant.parse(envelope.payload).targetCwd?.childSessionId
      : undefined;
    const bindingId = randomUUID();
    const assertPending = (childId: string) => {
      assertCurrentWorker(client, parent);
      const sessions = clientSessions.get(client);
      const previous = sessions?.get(childId);
      if (childBindingRegistry.get(client, bindingId) !== record ||
          sessions?.get(parent.sessionId) !== parent || childId === parent.sessionId ||
          (expectedChild !== undefined && expectedChild !== childId) ||
          (previous && !sameWorkerRoute(previous, parent))) {
        throw new Error("fault.sessionChildBinding.childMismatch");
      }
    };
    let boundChild: ZCodeAgentSessionTarget | undefined;
    const record: PendingSessionChildBinding = childBindingRegistry.register({
      client,
      target: parent,
      bindingId,
      parentSessionId: parent.sessionId,
      commandId: envelope.commandId,
      kind,
      isCurrent: () => !!boundChild && clientSessions.get(client)?.get(boundChild.sessionId) === boundChild,
      bind: async (childSessionId) => {
        // Host 等待期间父或子都可能关闭再打开，不能只核对相同 ID 与路径。
        assertPending(childSessionId);
        const previous = clientSessions.get(client)?.get(childSessionId);
        await admit(childSessionId);
        assertPending(childSessionId);
        if (clientSessions.get(client)?.get(childSessionId) !== previous) {
          throw new Error("fault.sessionChildBinding.childMismatch");
        }
        rememberClientTarget(client, parent, childSessionId);
        // 反向绑定已证明本代父子实际存在，父 ACK 丢失也不能回滚父地址。
        provisionalRoutes.delete(parent);
        boundChild = clientSessions.get(client)?.get(childSessionId);
      },
    });
    return record;
  }

  function injectSessionChildBinding(
    envelope: CommandEnvelope,
    pending: PendingSessionChildBinding,
  ): CommandEnvelope {
    // residentChildBindingId 只能由本函数生成；调用方信封里的同名字段已在 dispatch 前清掉。
    return { ...envelope, residentChildBindingId: pending.bindingId };
  }

  return {
    isLiveControl, currentSessionRoute, boundSessionClient, forgetClosedSession, rememberClientTarget,
    settleCommandRoute, routeClientMessage, handleSessionBindChildRequest, registerSessionChildBinding,
    injectSessionChildBinding,
  };
}

export type AgentServiceRoutes = ReturnType<typeof createAgentServiceRoutes>;

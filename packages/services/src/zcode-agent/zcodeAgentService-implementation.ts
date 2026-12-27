import {
  sessionReleaseIdleResultSchema,
} from "@zcode/shared";
import type { SessionCreationAdmission } from "./sessionCreationAdmission.js";
import {
  admitSessionCommand,
  admitSessionCreation,
  assertSessionWriteTarget,
  guardSessionWrites,
  isSessionWriteWorkspace,
  sameSessionWriteRoute as sameWorkerRoute,
} from "./sessionWriteAdmission.js";
import {
  type PendingSessionChildBinding,
} from "./sessionChildBinding.js";
import {
  resolveWorkspaceKey,
  ZCODE_AGENT_PROVIDER_NOT_READY_REASON,
  ZCODE_PROTOCOL_NAME,
  ZCODE_PROTOCOL_VERSION,
  zcodeProtocolMethods,
} from "@zcode/shared";
import {
  buildWorkspaceRef,
} from "./zcodeAgentServiceCompatibility.js";
import type {
  IZCodeAgentService,
  ZCodeAgentCreateSessionParams,
  ZCodeAgentInitializeResult,
  ZCodeAgentSessionTarget,
  ZCodeAgentWorkspaceTarget,
  ZCodeAgentConversationCommandParams,
} from "./zcodeAgent.js";
import {
  commandPayloadSchemas,
  opaqueProtocolIdSchema,
  type CommandAck,
} from "@zcode/shared/zcode-protocol-v4";
import { requireStopExecutionId } from "./zcodeV4HostCommand.js";
import type { PluginUserOptionsReader } from "#src/zcode-agent/pluginHostQueriesClient.js";
import { checkWorkerIdle } from "./zcodeAgentProcessManager.js";
import type { ZCodeProtocolClient } from "./zcodeProtocolClient.js";
import {
  assertNoHostOnlyWorktreeFields, createRuntimeUnavailableError, isHostWorktreeCommand, logger,
  sessionTargetOf, type CreateZCodeAgentServiceOptions,
} from "./zcodeAgentServiceInternals.js";
import { createAgentServiceState } from "./zcodeAgentServiceState.js";
import { createAgentServiceRoutes } from "./zcodeAgentServiceRoutes.js";
import { createAgentServicePolicy } from "./zcodeAgentServicePolicy.js";
import { createAgentServiceClients, type AgentServiceRuntime } from "./zcodeAgentServiceClients.js";
import { createSessionMethods } from "./zcodeAgentServiceSessions.js";
import { createMcpMethods } from "./zcodeAgentServiceMcp.js";
import { createExtensionMethods } from "./zcodeAgentServiceExtensions.js";
import { createInteractionMethods } from "./zcodeAgentServiceInteraction.js";
import { createConversationMethods } from "./zcodeAgentServiceConversation.js";
import { createResourceMethods } from "./zcodeAgentServiceResources.js";
import { createLifecycleMethods } from "./zcodeAgentServiceLifecycle.js";

export { supportsLegacyRemoteTaskAllowlist } from "./zcodeAgentServiceCompatibility.js";
export { withSessionCreationAdmission } from "./sessionCreationAdmission.js";

export function createZCodeAgentService(
  options?: CreateZCodeAgentServiceOptions,
): IZCodeAgentService & { disposeAllAndWait(): Promise<void> } {
  // 先装配同一份 Worker / 订阅状态，再注入查询回调。查询只在服务接收调用时才借用 client。
  const state = createAgentServiceState(
    options,
    (target, mode): Promise<ZCodeProtocolClient> => clients.getReadOnlyClient(target, mode),
    (): Promise<ZCodeProtocolClient> => clients.getPluginManagementClient(),
  );
  const routes = createAgentServiceRoutes(state);
  const policy = createAgentServicePolicy(state);
  const clients = createAgentServiceClients(state, routes, policy);
  const runtime: AgentServiceRuntime = { state, routes, policy, clients };
  const {
    processManager, pluginProcessManager, mcpStatusProcessManager, cuaOperationTurnTracker, pluginHostQueries,
    activeClientsByWorkspaceKey, waitingWorkspaceStartups, clientSessions, provisionalRoutes,
    pendingPermissions, pendingUserInputs, pendingSessionRuntimePreferences,
  } = state;
  const { isLiveControl, boundSessionClient, currentSessionRoute } = routes;
  const { wireClient, getClient, getReadOnlyClient, isProviderNotReadyError } = clients;

  function disposeLocalState(): void {
    inProcessResidency.delete(service);
    clients.disposeReadiness();
    state.disposeLocalState();
  }

  // 只组合原有 RPC 方法；下方一次性安装写权和 worktree 闸门，私有句柄不混入服务对象。
  const service: IZCodeAgentService & { disposeAllAndWait(): Promise<void> } = {
    async prepareStorage(params) {
      const client = await processManager.getClient(params);
      wireClient(client, params, "chat");
      await client.storageStartup.wait();
    },
    async getStorageStartupState(params) {
      return processManager.getStorageStartupState(params);
    },
    onDynamicStorageStartupState(params) {
      const workspaceKey = resolveWorkspaceKey(params);
      return (listener) =>
        processManager.onStorageStartupChanged((event) => {
          if (event.workspaceKey === workspaceKey) listener(event.snapshot);
        });
    },
    hasActiveCuaOperationTurn(): boolean {
      return cuaOperationTurnTracker?.hasActiveTurn() ?? false;
    },
    async initialize(params: ZCodeAgentWorkspaceTarget): Promise<ZCodeAgentInitializeResult> {
      const workspaceKey = resolveWorkspaceKey(params);
      const startedAt = Date.now();
      logger.info(undefined, "开始初始化 ZCode agent", {
        workspaceKey,
        workspacePath: params.workspacePath,
      });
      try {
        const client = await getClient(params);
        logger.info(undefined, "ZCode agent 初始化完成", {
          durationMs: Date.now() - startedAt,
          transportKind: client.transportKind === "websocket" ? "websocket" : "stdio",
          workspaceKey,
          workspacePath: params.workspacePath,
        });
        return {
          available: true,
          workspaceKey,
          protocolName: ZCODE_PROTOCOL_NAME,
          protocolVersion: ZCODE_PROTOCOL_VERSION,
          transportKind: client.transportKind === "websocket" ? "websocket" : "stdio",
        };
      } catch (error) {
        const providerNotReady = isProviderNotReadyError(error);
        logger[providerNotReady ? "info" : "warn"](
          undefined,
          providerNotReady ? "ZCode agent 等待 provider/model 就绪" : "ZCode agent 初始化失败",
          {
            durationMs: Date.now() - startedAt,
            message: error instanceof Error ? error.message : String(error),
            workspaceKey,
            workspacePath: params.workspacePath,
          },
        );
        // initialize 现在承担 host 启动预热职责，但首屏不能因为 agent 缺失直接崩溃。
        // 保留 available=false 结果，让 UI/调用方沿用既有的可恢复错误路径。
        return {
          available: false,
          workspaceKey,
          protocolName: ZCODE_PROTOCOL_NAME,
          protocolVersion: ZCODE_PROTOCOL_VERSION,
          reason: error instanceof Error ? error.message : String(error),
          ...(providerNotReady ? { reasonCode: ZCODE_AGENT_PROVIDER_NOT_READY_REASON } : {}),
        };
      }
    },

    syncDynamicWorkflowUserMode: policy.syncDynamicWorkflowUserMode,
    syncContextRetrievalConfig: policy.syncContextRetrievalConfig,
    syncAppRuntimePreferences: policy.syncAppRuntimePreferences,

    async getWorkspaceRuntimeIdentity(params: ZCodeAgentWorkspaceTarget) {
      // 查询 runtime identity 只能观察现有进程，不能把 dormant workspace 变成活动进程。
      await getReadOnlyClient(params, "existing-only");
      return await processManager.getRuntimeIdentity(params);
    },

    ...createSessionMethods(runtime),
    ...createMcpMethods(runtime),
    ...createExtensionMethods(runtime),
    ...createInteractionMethods(runtime),
    ...createConversationMethods(runtime),
    ...createResourceMethods(runtime),
    ...createLifecycleMethods(runtime, disposeLocalState),
  };

  // 删除 worktree 期间拒绝其中会话的新命令与冷订阅，避免在正被删除的目录里启动 turn 或恢复会话（§8.3）。
  const runSessionOperation = options?.runSessionOperation;
  let hostOperationRevision = 0;
  let hostOperations = 0;
  async function trackHostOperation<T>(run: () => Promise<T>): Promise<T> {
    // 预留、等待写租约、读取工作树和 ACK 后的归属交接都没有 stdio pending，仍然是工作。
    hostOperationRevision++;
    hostOperations++;
    try {
      return await run();
    } finally {
      hostOperations--;
    }
  }

  function runCreation<T>(
    params: ZCodeAgentCreateSessionParams,
    creationCommand: { clientId: string; commandId: string } | undefined,
    admit: SessionCreationAdmission | undefined,
    send: (sessionId: string | undefined, directories: string[] | undefined) => Promise<T>,
  ): Promise<T> {
    return trackHostOperation(async () => {
      if (!options?.prepareSessionCreation && (admit || params.projectId !== undefined)) {
        throw new Error("project.creation-unavailable");
      }
      const validId = (id: string) => opaqueProtocolIdSchema.safeParse(id).success;
      if (!isSessionWriteWorkspace(params) ||
          (params.sessionId !== undefined && !validId(params.sessionId)) ||
          (creationCommand && (!validId(creationCommand.clientId) || !validId(creationCommand.commandId)))) {
        throw new Error("fault.command.sessionMismatch");
      }
      // 首次 await 前只取调用方允许决定的字段。创建回执、连接和 Worker 均使用同一个目标。
      const workspace = buildWorkspaceRef(params);
      const original = processManager.getExistingClient(workspace);
      const prepared = await options?.prepareSessionCreation?.({
        workspacePath: workspace.workspacePath,
        workspaceIdentity: workspace.workspaceIdentity,
        remoteSessionId: workspace.remoteSessionId,
        projectId: params.projectId ?? null,
        sessionId: params.sessionId,
        additionalDirectories: params.additionalDirectories,
        creationCommand,
      });
      const id = prepared?.sessionId ?? params.sessionId;
      if (options?.prepareSessionCreation && (!prepared || !validId(prepared.sessionId) ||
          (params.sessionId !== undefined && params.sessionId !== id))) {
        throw new Error("project.creation-unavailable");
      }
      const operation = () => {
        if (!sameWorkerRoute(workspace, params) || (original && processManager.getExistingClient(workspace) !== original)) {
          throw createRuntimeUnavailableError(workspace);
        }
        return send(id, prepared?.additionalDirectories);
      };
      if (!id) return operation();
      const target = sessionTargetOf(workspace, id);
      const execute = () => runSessionOperation ? runSessionOperation(target, operation) : operation();
      return admit ? admit(target, execute) : execute();
    });
  }

  const create = service.createSession.bind(service);
  service.createSession = async (input) => admitSessionCreation(input, (params, admit) =>
    runCreation(params, undefined, admit, (sessionId, directories) =>
      create({ ...params, sessionId, additionalDirectories: directories ?? params.additionalDirectories }),
    ),
  );
  const send: (
    params: ZCodeAgentConversationCommandParams,
    bind?: PendingSessionChildBinding["bind"],
  ) => Promise<CommandAck> = service.sendConversationCommandV4.bind(service);
  // 在校验、预留和 worktree 的异步边界之前消费一次，直接把可信回调交给本次投递。
  service.sendConversationCommandV4 = async (input) => admitSessionCommand(input, (params, admit, child) => {
    const { envelope } = params;
    if (envelope.type === "stop") {
      // 在 worktree/Worker 准备前固定目标。旧入口缺号不能降级为停止之后才出现的新一轮。
      const payload = commandPayloadSchemas.stop.parse(envelope.payload);
      envelope.payload = { expectedForegroundExecutionId: requireStopExecutionId(payload.expectedForegroundExecutionId) };
    }
    if (envelope.type === "createSession") {
      if (!isHostWorktreeCommand(params)) assertNoHostOnlyWorktreeFields(envelope);
      const payload = commandPayloadSchemas.createSession.parse(envelope.payload);
      // 无 ID 走服务端回执，不接受 params 顶层夹带的 sessionId；不能挪动原命令幂等桶。
      return runCreation(
        { ...params, sessionId: payload.sessionId, additionalDirectories: payload.additionalDirectories },
        { clientId: envelope.clientId, commandId: envelope.commandId },
        admit,
        (sessionId, directories) => send({
          ...params,
          envelope: {
            ...envelope,
            payload: {
              ...payload,
              ...(sessionId ? { sessionId } : {}),
              ...(directories !== undefined ? { additionalDirectories: directories } : {}),
            },
          },
        }),
      );
    }
    const { sessionId, type } = envelope;
    if (!sessionId) throw new Error("fault.command.sessionMismatch");
    const target = sessionTargetOf(params, sessionId);
    const original = isLiveControl(type) ? boundSessionClient(target) : processManager.getExistingClient(target);
    const route = original && clientSessions.get(original)?.get(sessionId);
    const dispatch = () => {
      // worktree 检查可能跨 await，不能把旧按钮或旧派生命令投给同名新 Worker。
      if ((original && processManager.getExistingClient(target) !== original) ||
          (route && original && clientSessions.get(original)?.get(sessionId) !== route)) {
        throw createRuntimeUnavailableError(target);
      }
      return send(params, child);
    };
    return trackHostOperation(() => runSessionOperation ? runSessionOperation(target, dispatch) : dispatch());
  });
  const subscribe = service.subscribeConversationV4.bind(service);
  service.subscribeConversationV4 = (params) => trackHostOperation(() => runSessionOperation
    ? runSessionOperation(sessionTargetOf(params, params.sessionId), () => subscribe(params))
    : subscribe(params));

  // 旧 facade 仍被桌面 session service / task adapter 消费；必须复用同一条
  // worktree owner gate 和 host operation 计数，不能只保护 v4 command 而留下旁路写入口。
  const wrapSessionOperation = <P extends ZCodeAgentSessionTarget, R>(
    method: (params: P) => Promise<R>,
    existingOnly = false,
  ) => (input: P): Promise<R> =>
    trackHostOperation(() => {
      const params = { ...input };
      assertSessionWriteTarget(params);
      // 尤其 stop / close：不能等工作树查询返回才按 ID 寻找执行者，期间可能已经换代。
      const original = processManager.getExistingClient(params);
      const route = currentSessionRoute(params);
      if (existingOnly && !route) return method(params);
      const operation = () => {
        if (original && processManager.getExistingClient(params) !== original) {
          throw createRuntimeUnavailableError(params);
        }
        route?.assertCurrent();
        return method(params);
      };
      return runSessionOperation ? runSessionOperation(params, operation) : operation();
    });

  Object.assign(service, guardSessionWrites(service, wrapSessionOperation));
  service.closeSession = wrapSessionOperation(service.closeSession.bind(service), true);

  const executeSessionDeletion = service.executeSessionDeletion?.bind(service);
  if (executeSessionDeletion) {
    service.executeSessionDeletion = (input) =>
      trackHostOperation(() => {
        const params = { ...input, workspace: { ...input.workspace } };
        const target = sessionTargetOf(params.workspace, params.sessionId);
        assertSessionWriteTarget(target);
        const original = processManager.getExistingClient(target);
        const route = currentSessionRoute(target);
        const operation = () => {
          // 等待工作树闸门期间不能从原 Worker 改走新 Worker 或管理进程执行删除。
          if (processManager.getExistingClient(target) !== original) throw createRuntimeUnavailableError(target);
          route?.assertCurrent();
          return executeSessionDeletion(params);
        };
        return runSessionOperation ? runSessionOperation(target, operation) : operation();
      });
  }
  const releaseSessionsUnderDirectory = service.releaseSessionsUnderDirectory?.bind(service);
  if (releaseSessionsUnderDirectory) {
    service.releaseSessionsUnderDirectory = (params) =>
      trackHostOperation(() => releaseSessionsUnderDirectory(params));
  }
  const disposeWorkspace = service.disposeWorkspace.bind(service);
  service.disposeWorkspace = (params) => trackHostOperation(() => disposeWorkspace(params));
  const hasHostWork = () =>
    hostOperations > 0 ||
    waitingWorkspaceStartups.size > 0 ||
    [...activeClientsByWorkspaceKey.values()].some((entry) => entry.interactionPreferencesReady !== undefined) ||
    pendingPermissions.size > 0 ||
    pendingUserInputs.size > 0 ||
    pendingSessionRuntimePreferences.size > 0;

  // 和插件私有读取相同，只给进程内握手使用。不能把卸载/回收能力挂到 RPC 服务上。
  inProcessResidency.set(service, {
    async probeIdle() {
      // operation 在 probe 期间即使开始并完成，也必须让本轮结果失效；仅看结束时
      // hostOperations 会漏掉这种短操作，所以同时消费单调递增 revision。
      const operationRevision = hostOperationRevision;
      const serviceRevision = options?.serviceIdleRevision?.();
      if (hasHostWork() || (options?.serviceIdleRevision && serviceRevision === undefined)) return false;
      const probes = [];
      const clients = new Set<ZCodeProtocolClient>();
      for (const manager of [processManager, pluginProcessManager, mcpStatusProcessManager]) {
        const probe = manager.captureIdleProbe();
        if (!probe) return false;
        probes.push(probe);
        for (const client of probe.clients) clients.add(client);
      }
      const idle = await Promise.all(Array.from(clients, checkWorkerIdle));
      // 空闲只证明被问到的这一代。中途新增、替换、接受新工作或 Host 操作都要作废本次回执。
      return (
        idle.every(Boolean) &&
        !hasHostWork() &&
        hostOperationRevision === operationRevision &&
        options?.serviceIdleRevision?.() === serviceRevision &&
        probes.every((probe) => probe.isCurrent())
      );
    },
    async releaseIdle(target) {
      if (target.remoteSessionId !== undefined) return false;
      const key = resolveWorkspaceKey(target);
      const client = processManager.getExistingClient(target);
      // 同 Worker 可重新登记同名会话。交接必须证明开始时那条路由仍然有效。
      const bound = client && clientSessions.get(client)?.get(target.sessionId);
      const isCurrent = () => {
        return (
          client !== undefined &&
          !client.isDisposed &&
          !waitingWorkspaceStartups.has(key) &&
          activeClientsByWorkspaceKey.get(key)?.client === client &&
          processManager.getExistingClient(target) === client &&
          bound !== undefined && !provisionalRoutes.has(bound) &&
          clientSessions.get(client)?.get(target.sessionId) === bound &&
          sameWorkerRoute(bound, target)
        );
      };
      if (!client || !isCurrent()) return false;
      const result = await client.request(
        zcodeProtocolMethods.sessionReleaseIdle,
        { sessionId: target.sessionId },
        sessionReleaseIdleResultSchema,
        { invalidateConnectionOnTimeout: false },
      );
      if (!result.released || !bound || !isCurrent()) return false;
      // 子已卸载而祖先可能仍 busy，Host 重试还需要同一受信地址向 CLI 取证。换掉对象，
      // 让旧 nonce、旧控制和旧 ACK 失效，但不把局部卸载误当作整棵树的授权已移交。
      clientSessions.get(client)!.set(bound.sessionId, { ...bound });
      return true;
    },
  });
  // 敏感设置读取不挂在 service 对象上：service 会整体登记进 ServiceCollection 并经 RPC 暴露，
  // ProxyChannel 按属性名分派，所以只放进侧表，由 Window Host 进程内取用。
  inProcessPluginUserOptionsReaders.set(service, {
    readPluginUserOptions: (params) => pluginHostQueries.readPluginUserOptions(params),
  });
  return service;
}

const inProcessResidency = new WeakMap<IZCodeAgentService, {
  probeIdle(): Promise<boolean>;
  releaseIdle(target: ZCodeAgentSessionTarget): Promise<boolean>;
}>();

/** 不接受跨进程 proxy：只有实际创建这些 Worker 的本地服务能证明其空闲。 */
export async function probeAgentHostIdle(service: IZCodeAgentService): Promise<boolean> {
  return inProcessResidency.get(service)?.probeIdle() ?? false;
}

export async function releaseIdleSessionForTakeover(
  service: IZCodeAgentService,
  target: ZCodeAgentSessionTarget,
): Promise<boolean> {
  return inProcessResidency.get(service)?.releaseIdle(target) ?? false;
}

/**
 * Window Host 进程内的插件 user 层设置读取（含敏感值），键是 createZCodeAgentService 返回的对象。
 * WeakMap 条目不是任何对象的属性，RPC 的 ProxyChannel 无法按名字触达。
 */
const inProcessPluginUserOptionsReaders = new WeakMap<
  IZCodeAgentService,
  PluginUserOptionsReader
>();

/** 只由 node.ts 的 Local Host 装配调用；远端或测试替身的 agent 服务没有条目，返回 undefined。 */
export function getInProcessPluginUserOptionsReader(
  service: IZCodeAgentService,
): PluginUserOptionsReader | undefined {
  return inProcessPluginUserOptionsReaders.get(service);
}

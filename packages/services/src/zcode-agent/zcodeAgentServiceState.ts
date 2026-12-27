import {
  type SessionLifecycleSnapshot,
} from "@zcode/shared";
import {
  type PluginUiToolResultNotification,
} from "@zcode/shared/mcp-apps";
import {
  sameSessionWriteRoute as sameWorkerRoute,
} from "./sessionWriteAdmission.js";
import {
  SessionChildBindingRegistry,
} from "./sessionChildBinding.js";
import { randomUUID } from "node:crypto";
import { Emitter } from "@zcode/rpc";
import type { IDisposable } from "@zcode/rpc";
import {
  ZCODE_SESSION_RUNTIME_PREFERENCES_REQUEST_TIMEOUT_MS,
  resolveWorkspaceKey,
  type TraceId,
  zcodeProtocolEmptyResultSchema,
  type ZCodeSessionStateSnapshot,
  type ZCodePluginOperationProgressNotification,
} from "@zcode/shared";
import {
  buildWorkspaceRef,
  MAX_TRACKED_SESSION_EVENT_IDS,
  type SessionEventSequenceState,
} from "./zcodeAgentServiceCompatibility.js";
import { ZCODE_AGENT_RUNTIME_UNAVAILABLE_CODE } from "./zcodeAgent.js";
import { createContextCompositionClient } from "#src/zcode-agent/contextCompositionClient.js";
import {
  createPluginHostQueriesClient,
} from "#src/zcode-agent/pluginHostQueriesClient.js";
import type {
  ZCodeSessionEvent,
  ZCodeStateUpdatedNotification,
} from "@zcode/shared";
import type {
  IZCodeAgentService,
  ZCodeAgentServiceEvent,
  ZCodeAgentSessionTarget,
  ZCodeAgentSessionRuntimePreferencesRequest,
  ZCodeAgentWorkspaceTarget,
  ZCodeAgentCuaPermissionObservation,
  ZCodeAgentConversationResyncParams,
  ZCodeAgentConversationUnsubscribeParams,
} from "./zcodeAgent.js";
import {
  V4_METHODS,
  v4ConversationResyncResultSchema,
  type ConversationTopicWireCandidate,
  type ConversationTelemetryInput,
  type SessionsIndexTopicWireCandidate,
  type WorkspaceConfigTopicWireCandidate,
} from "@zcode/shared/zcode-protocol-v4";
import {
  readTrustedZCodeAgentV4Connection,
  readTrustedZCodeAgentV4UnsubscribeRoute,
  type ZCodeAgentV4ConnectionContext,
} from "./zcodeAgentConnectionScope.js";
import { AutomationService } from "#src/session/automationService.js";
import { AutomationRepo } from "#src/session/automationRepo.js";
import { TaskIndexRepo } from "#src/session/taskIndexRepo.js";
import {
  createCuaOperationTurnTracker,
} from "./cuaOperationTurnTracker.js";
import { registerMemoryDiagnosticsProvider } from "#src/memoryDiagnostics.js";
import { ZCodeAgentProcessManager } from "./zcodeAgentProcessManager.js";
import type { ZCodeProtocolClient } from "./zcodeProtocolClient.js";
import {
  MCP_STATUS_LANE_IDLE_TIMEOUT_MS, PLUGIN_CONTROL_LANE_IDLE_TIMEOUT_MS,
  createRuntimeUnavailableError, cuaOperationLogger, logger, rememberBoundedEventId, sessionEventKey,
  type ActiveWorkspaceClient, type CreateZCodeAgentServiceOptions, type PendingPermissionRequest,
  type PendingSessionRuntimePreferencesRequest, type WaitingWorkspaceStartup,
} from "./zcodeAgentServiceInternals.js";

/** 每个服务只装配一次：物理 Worker、路由代、订阅与镜像都保留原对象身份。 */
export function createAgentServiceState(
  options: CreateZCodeAgentServiceOptions | undefined,
  getReadOnlyClient: (target: ZCodeAgentWorkspaceTarget, mode: "existing-only") => Promise<ZCodeProtocolClient>,
  getPluginManagementClient: () => Promise<ZCodeProtocolClient>,
) {
  const processManager = new ZCodeAgentProcessManager(options);
  // Windows indicator 与 macOS producer lifecycle client 共用已校验、去重的 sideband facts。
  const cuaOperationTurnTracker =
    options?.cuaOperationStateReporter || options?.onCuaPipSessionLifecycle
      ? createCuaOperationTurnTracker({
          ...(options?.cuaOperationStateReporter
            ? { reporter: options.cuaOperationStateReporter }
            : {}),
          ...(options?.onCuaPipSessionLifecycle
            ? { onPipSessionLifecycle: options.onCuaPipSessionLifecycle }
            : {}),
          logger: {
            debug: (message) => cuaOperationLogger.debug(undefined, message),
            info: (message) => cuaOperationLogger.info(undefined, message),
            warn: (message) => cuaOperationLogger.warn(undefined, message),
          },
        })
      : undefined;
  // AutomationRepo 也持有 tasks.sqlite 连接，disposeAll 需一并收口（见下方 disposeAll 注释）
  const automationRepo = new AutomationRepo();
  const automationService = new AutomationService(automationRepo, options?.prepareProjectExecution);
  const automationTaskIndexRepo = new TaskIndexRepo();
  const pluginProcessManager = new ZCodeAgentProcessManager({
    commandResolver: options?.commandResolver,
    presentationSurface: options?.presentationSurface,
    processLifecycleReporter: options?.processLifecycleReporter,
    requestTimeoutMs: options?.requestTimeoutMs,
    resolveSpawnEnv: options?.resolveSpawnEnv,
    waitForSpawnAdmission: options?.waitForSpawnAdmission,
    // 插件管理是低频控制面能力（打开插件页、全局工作流载体），却会拉起一个完整的
    // Agent 进程（实测约 216MB）。没有空闲回收时，只要启动期来过一次请求
    // （`resolveGlobalSavedWorkflowCarrier` 在活跃 workspace 尚未就绪时会回落到它），
    // 这个进程就活到应用退出——用户什么都不做也一直占着。
    //
    // 与 mcpStatusProcessManager 对齐：两者都是由低频控制面请求驱动的辅助进程，
    // 区别只在这一条过去漏配了 idleTimeoutMs。
    // 取 30 分钟：全局工作流载体是它的主用途，使用中会被频繁触达；
    // 真正闲置才回收，下次请求重新拉起（约 1s）。
    lane: "plugin",
    idleTimeoutMs: options?.pluginControlIdleTimeoutMs ?? PLUGIN_CONTROL_LANE_IDLE_TIMEOUT_MS,
  });
  // 合并时误删了独立进程：mcp/list 的慢握手会堵住串行 stdio 队列，连带卡住插件卸载。
  // 恢复专用控制面进程及空闲回收；共享 workspace 路径，不共享请求队列或 watchdog。
  const mcpStatusProcessManager = new ZCodeAgentProcessManager({
    commandResolver: options?.commandResolver,
    presentationSurface: options?.presentationSurface,
    processLifecycleReporter: options?.processLifecycleReporter,
    requestTimeoutMs: options?.requestTimeoutMs,
    resolveSpawnEnv: options?.resolveSpawnEnv,
    waitForSpawnAdmission: options?.waitForSpawnAdmission,
    lane: "mcp-status",
    idleTimeoutMs: options?.mcpStatusIdleTimeoutMs ?? MCP_STATUS_LANE_IDLE_TIMEOUT_MS,
  });
  const sessionEmitters = new Map<string, Emitter<ZCodeAgentServiceEvent>>();
  const sessionRuntimePreferencesRequestEmitter =
    new Emitter<ZCodeAgentSessionRuntimePreferencesRequest>();
  const pluginStartupDegradedEmitter = new Emitter<{
    workspaceKey: string;
    client: ZCodeProtocolClient;
  }>();
  const pluginOperationProgressEmitters = new Map<
    string,
    Emitter<ZCodePluginOperationProgressNotification>
  >();
  const workspaceTextDeltaHandlers = new Map<
    string,
    (source: ZCodeProtocolClient, text: string) => void
  >();
  // v4 conversation 帧 fan-out：workspace 级 emitter，renderer 侧按 topic 自行路由。
  const sessionLifecycleEmitter = new Emitter<{
    workspaceKey: string;
    snapshot: SessionLifecycleSnapshot;
  }>();
  const conversationFrameEmitters = new Map<string, Emitter<ConversationTopicWireCandidate>>();
  const conversationTelemetryFactEmitters = new Map<string, Emitter<ConversationTelemetryInput>>();
  const contextComposition = createContextCompositionClient({
    onModelRequestMetrics: (workspace, fact) => {
      getConversationTelemetryFactEmitter(workspace).fire(fact);
    },
    getExistingClient: (target) => getReadOnlyClient(target, "existing-only"),
    isRuntimeUnavailableError: (error) =>
      error instanceof Error &&
      "code" in error &&
      error.code === ZCODE_AGENT_RUNTIME_UNAVAILABLE_CODE,
    resolveWorkspaceKey,
    logger,
  });
  // 插件宿主查询：user 层设置走插件管理面进程；`@` 候选项走持有会话的工作区 CLI（existing-only）。
  const pluginHostQueries = createPluginHostQueriesClient({
    getPluginManagementClient: () => getPluginManagementClient(),
    getExistingClient: (target) => getReadOnlyClient(target, "existing-only"),
  });

  const pluginUiToolResultEmitter = new Emitter<
    PluginUiToolResultNotification & ZCodeAgentWorkspaceTarget
  >();
  const cuaPermissionObservationEmitter = new Emitter<ZCodeAgentCuaPermissionObservation>();
  // sessions-index 帧 fan-out：与 conversation 同一 conversationFrame 通知，按 topic 前缀分流到此 emitter。
  const sessionsIndexFrameEmitters = new Map<string, Emitter<SessionsIndexTopicWireCandidate>>();
  // workspace-config 帧 fan-out：配置目录活性（task-index syncer 消费），同一通知按前缀分流。
  const workspaceConfigFrameEmitters = new Map<
    string,
    Emitter<WorkspaceConfigTopicWireCandidate>
  >();
  // v4 订阅替换按 (connectionId, topic) 判定；每个 host process 服务一个
  // renderer 窗口，一个稳定 connectionId 即可让重订阅天然替换旧订阅。
  const v4ConnectionId = `host-${randomUUID()}`;
  interface V4SubscriptionRoute {
    client: ZCodeProtocolClient;
    target: ZCodeAgentWorkspaceTarget;
    workspaceKey: string;
    topic: string;
    subscriptionId: string;
    connectionId: string;
  }
  const v4SubscriptionRoutes = new Map<string, V4SubscriptionRoute>();
  const v4RouteKeyByOwnership = new Map<string, string>();
  const v4RouteRuntimeRestartDisposable = processManager.onRuntimeRestarted(({ workspaceKey }) => {
    clearV4SubscriptionRoutes(workspaceKey);
    cuaOperationTurnTracker?.clearWorkspaceKey(workspaceKey);
  });
  const sessionEventSequenceStates = new Map<string, SessionEventSequenceState>();
  const wiredClients = new WeakSet<ZCodeProtocolClient>();
  const clientWorkspaces = new WeakMap<
    ZCodeProtocolClient,
    Map<string, ZCodeAgentWorkspaceTarget>
  >();
  const clientSessions = new WeakMap<ZCodeProtocolClient, Map<string, ZCodeAgentSessionTarget>>();
  // CLI 在 ACK 前会反向问路。临时地址只能供在途命令使用，不因历史 duplicate 变成新执行的控制路由。
  const provisionalRoutes = new WeakMap<ZCodeAgentSessionTarget, number>();
  const childBindingRegistry = new SessionChildBindingRegistry();

  function assertCurrentWorker(client: ZCodeProtocolClient, target: ZCodeAgentWorkspaceTarget): void {
    const active = activeClientsByWorkspaceKey.get(resolveWorkspaceKey(target));
    if (client.isDisposed || active?.client !== client || processManager.getExistingClient(target) !== client ||
        active.workspace.remoteSessionId !== target.remoteSessionId) {
      throw createRuntimeUnavailableError(target);
    }
  }

  const clientDisposables = new WeakMap<ZCodeProtocolClient, IDisposable[]>();
  const pendingPermissions = new Map<string, PendingPermissionRequest>();
  const pendingUserInputs = new Map<string, PendingPermissionRequest>();
  // 内存诊断计数器：只读各 per-session 镜像表的 size。
  const memoryDiagnostics = registerMemoryDiagnosticsProvider("agent", () => ({
    sessionEmitters: sessionEmitters.size,
    seqStates: sessionEventSequenceStates.size,
    pendingPermissions: pendingPermissions.size,
    pendingUserInputs: pendingUserInputs.size,
  }));
  const pendingSessionRuntimePreferences = new Map<
    string,
    PendingSessionRuntimePreferencesRequest
  >();
  const activeClientsByWorkspaceKey = new Map<string, ActiveWorkspaceClient>();
  const waitingWorkspaceStartups = new Map<string, WaitingWorkspaceStartup>();
  /** 在 runtime/capabilities 中声明 worktreeCwd 的 CLI 连接（docs/git/worktree.md §9.3）。 */
  const worktreeCwdClients = new WeakSet<ZCodeProtocolClient>();
  /** 在 runtime/capabilities 中声明可在首输入前确认 child 归属的 CLI 连接。 */
  const sessionChildBindingClients = new WeakSet<ZCodeProtocolClient>();
  /**
   * 在 runtime/capabilities 中声明 extensionInputSource 的 CLI 连接
   * （apps/zcode-cli/docs/design/v2/conversation-input-source.md §7）。
   */
  const extensionInputSourceClients = new WeakSet<ZCodeProtocolClient>();
  /** 在 runtime/capabilities 中声明 conversationQuoteComment 的 CLI 连接（选区批注）。 */
  const conversationQuoteCommentClients = new WeakSet<ZCodeProtocolClient>();
  function cancelWaitingWorkspaceStartup(workspaceKey: string): void {
    const waiting = waitingWorkspaceStartups.get(workspaceKey);
    if (waiting) {
      waiting.cancelled = true;
      waitingWorkspaceStartups.delete(workspaceKey);
    }
  }
  function cancelAllWaitingWorkspaceStartups(): void {
    for (const waiting of waitingWorkspaceStartups.values()) {
      waiting.cancelled = true;
    }
    waitingWorkspaceStartups.clear();
  }
  const sessionTraceIdBySessionKey = new Map<string, TraceId>();
  const modelSelectionReadinessSource = options?.modelSelectionReadinessSource;
  const sessionRuntimePreferencesAuthority = options?.sessionRuntimePreferencesAuthority ?? "local";
  const resolveSessionRuntimePreferences = options?.resolveSessionRuntimePreferences;

  /**
   * 会话关闭后回收该会话的本地镜像状态。
   *
   * 修复原因：这三张表都按 `workspaceKey\0sessionId` 索引，此前只有整服务 dispose 才 clear()，
   * closeSession / releaseSessionsUnderDirectory 都不碰。于是每关闭一个会话就留下
   * 一条 seq 状态（单 entry 上限 1 万个事件 id）、一个 emitter、一个 traceId；
   * 长跑的多会话客户端会持续增长，且 sessionEmitters 上的 emitWorkspaceEvent 是全表线性扫描，
   * 残留越多每次广播越慢。
   *
   * 只清这三项：它们都是从协议事件派生的纯缓存，重开会话时会被重新填充；
   * 权限与用户输入的 pending 表另有 client 维度的清理，不在会话关闭语义内。
   */
  function releaseSessionMirrorState(workspaceKey: string, sessionId: string): void {
    const key = `${workspaceKey}\u0000${sessionId}`;
    const emitter = sessionEmitters.get(key);
    if (emitter) {
      emitter.dispose();
      sessionEmitters.delete(key);
    }
    sessionEventSequenceStates.delete(key);
    sessionTraceIdBySessionKey.delete(key);
  }

  function invalidateWorkspaceClient(workspaceKey: string, client: ZCodeProtocolClient): void {
    childBindingRegistry.clearClient(client);
    for (const [key, pending] of pendingPermissions) {
      if (pending.client === client) {
        pendingPermissions.delete(key);
      }
    }
    for (const [key, pending] of pendingUserInputs) {
      if (pending.client === client) {
        pendingUserInputs.delete(key);
      }
    }
    for (const [key, pending] of pendingSessionRuntimePreferences) {
      if (pending.client === client) {
        clearTimeout(pending.timeout);
        pendingSessionRuntimePreferences.delete(key);
      }
    }
    for (const disposable of clientDisposables.get(client) ?? []) {
      disposable.dispose();
    }
    clientDisposables.delete(client);

    const active = activeClientsByWorkspaceKey.get(workspaceKey);
    if (active?.client !== client) {
      // Runtime lifecycle 事件可能与下一代启动交错；旧 client 的迟到清理只能释放
      // 自身绑定，绝不能删除同 workspace 已登记的新 client 与新 runtime 状态。
      return;
    }
    activeClientsByWorkspaceKey.delete(workspaceKey);
    // Interaction preference 是 CLI 进程内存态；runtime 换代后即使 app revision
    // 未变化也必须重新同步，不能沿用旧 client 的完成 Promise。
  }

  const runtimeLifecycleDisposable = processManager.onRuntimeLifecycle((event) => {
    if (event.state !== "unavailable") return;
    // 协议关闭、进程崩溃或请求超时时，runtime 可能不会再发送 turn-failed/
    // session-closed，也不一定能成功启动下一代 runtime。必须在 unavailable 这个权威
    // 生命周期边界清掉 CUA tracker，否则 Windows 顶部提示和 Helper 恢复门控会永久残留。
    const active = activeClientsByWorkspaceKey.get(event.workspaceKey);
    // unavailable 发出前 manager 已摘除原 client。若此时又有可用 client，说明是上一代的
    // 迟到通知，不得按同名 workspace 清除后继路由、pending、CUA 或子会话关联。
    // 旧 unavailable 可能来自不同远端句柄，按事件路由查询会得到空，不能据此撤销当前路由。
    if (processManager.getExistingClient(active?.workspace ?? event)) return;
    const waiting = waitingWorkspaceStartups.get(event.workspaceKey);
    if (waiting && sameWorkerRoute(waiting.workspace, event)) cancelWaitingWorkspaceStartup(event.workspaceKey);
    cuaOperationTurnTracker?.clearWorkspaceKey(event.workspaceKey);
    clearV4SubscriptionRoutes(event.workspaceKey);
    if (active) invalidateWorkspaceClient(event.workspaceKey, active.client);
  });

  function takePendingSessionRuntimePreferences(
    requestId: string,
  ): PendingSessionRuntimePreferencesRequest | undefined {
    const pending = pendingSessionRuntimePreferences.get(requestId);
    if (!pending) {
      return undefined;
    }
    pendingSessionRuntimePreferences.delete(requestId);
    clearTimeout(pending.timeout);
    return pending;
  }

  function expireSessionRuntimePreferencesRequest(requestId: string): void {
    const pending = takePendingSessionRuntimePreferences(requestId);
    if (!pending) {
      return;
    }
    // 远端 Host transport 仍存活但设置 responder 不返回时，旧 pending
    // 没有终止条件，会阻塞 Session 生命周期。超时只结束本次请求，不重试或降级。
    logger.warn(undefined, "运行时偏好请求等待 Host 响应超时", {
      event: "zcode_agent.runtime_preferences.host_response_timeout",
      module: "services.zcode_agent",
      requestId,
      scope: pending.request.scope,
      sessionId: pending.request.sessionId,
      timeoutMs: ZCODE_SESSION_RUNTIME_PREFERENCES_REQUEST_TIMEOUT_MS,
      workspaceKey: pending.workspaceKey,
    });
    void pending.client
      .respondError(pending.protocolRequestId, {
        code: -32022,
        message: "Session runtime preferences request timed out",
        data: {
          timeoutMs: ZCODE_SESSION_RUNTIME_PREFERENCES_REQUEST_TIMEOUT_MS,
        },
      })
      .catch((error: unknown) => {
        logger.debug(undefined, "运行时偏好超时响应发送失败", {
          error: error instanceof Error ? error.message : String(error),
          requestId,
          scope: pending.request.scope,
          sessionId: pending.request.sessionId,
        });
      });
  }

  function getSessionEmitter(params: ZCodeAgentSessionTarget) {
    const key = sessionEventKey(params);
    const existing = sessionEmitters.get(key);
    if (existing) {
      return existing;
    }
    const created = new Emitter<ZCodeAgentServiceEvent>();
    sessionEmitters.set(key, created);
    return created;
  }

  function getPluginOperationProgressEmitter(operationId: string) {
    const existing = pluginOperationProgressEmitters.get(operationId);
    if (existing) return existing;
    let created: Emitter<ZCodePluginOperationProgressNotification>;
    created = new Emitter({
      onDidRemoveLastListener: () => {
        if (pluginOperationProgressEmitters.get(operationId) !== created) return;
        pluginOperationProgressEmitters.delete(operationId);
        created.dispose();
      },
    });
    pluginOperationProgressEmitters.set(operationId, created);
    return created;
  }

  function getConversationFrameEmitter(workspace: ZCodeAgentWorkspaceTarget) {
    const key = resolveWorkspaceKey(workspace);
    const existing = conversationFrameEmitters.get(key);
    if (existing) {
      return existing;
    }
    const created = new Emitter<ConversationTopicWireCandidate>();
    conversationFrameEmitters.set(key, created);
    return created;
  }

  function getConversationTelemetryFactEmitter(workspace: ZCodeAgentWorkspaceTarget) {
    const key = resolveWorkspaceKey(workspace);
    const existing = conversationTelemetryFactEmitters.get(key);
    if (existing) return existing;
    const created = new Emitter<ConversationTelemetryInput>();
    conversationTelemetryFactEmitters.set(key, created);
    return created;
  }

  function getSessionsIndexFrameEmitter(workspace: ZCodeAgentWorkspaceTarget) {
    const key = resolveWorkspaceKey(workspace);
    const existing = sessionsIndexFrameEmitters.get(key);
    if (existing) {
      return existing;
    }
    const created = new Emitter<SessionsIndexTopicWireCandidate>();
    sessionsIndexFrameEmitters.set(key, created);
    return created;
  }

  function getWorkspaceConfigFrameEmitter(workspace: ZCodeAgentWorkspaceTarget) {
    const key = resolveWorkspaceKey(workspace);
    const existing = workspaceConfigFrameEmitters.get(key);
    if (existing) {
      return existing;
    }
    const created = new Emitter<WorkspaceConfigTopicWireCandidate>();
    workspaceConfigFrameEmitters.set(key, created);
    return created;
  }

  /** v4 订阅 connectionId：同 host 进程内多个独立消费者（renderer/syncer）用 scope 后缀区分。 */
  function v4ConnectionIdFor(subscriberScope?: string): string {
    return subscriberScope ? `${v4ConnectionId}#${subscriberScope}` : v4ConnectionId;
  }

  function resolveV4Connection(
    params: unknown,
    fallbackConnectionId: string = v4ConnectionId,
  ): ZCodeAgentV4ConnectionContext {
    return (
      readTrustedZCodeAgentV4Connection(params) ?? {
        // 没有可信 carrier 就是宿主内部直调：按旧消费者订阅（整键 patch），不猜能力。
        connectionId: fallbackConnectionId,
        clientMode: "desktop-continuous" as const,
      }
    );
  }

  function v4SubscriptionRouteKey(route: Pick<V4SubscriptionRoute, "workspaceKey" | "topic" | "subscriptionId" | "connectionId">): string {
    return `${route.workspaceKey}\0${route.topic}\0${route.subscriptionId}\0${route.connectionId}`;
  }

  function v4SubscriptionOwnershipKey(route: V4SubscriptionRoute): string {
    return `${route.workspaceKey}\0${route.topic}\0${route.connectionId}`;
  }

  function rememberV4SubscriptionRoute(
    client: ZCodeProtocolClient,
    workspace: ZCodeAgentWorkspaceTarget,
    topic: string,
    subscriptionId: string,
    connectionId: string,
  ): void {
    assertCurrentWorker(client, workspace);
    const route: V4SubscriptionRoute = {
      client,
      target: buildWorkspaceRef(workspace),
      workspaceKey: resolveWorkspaceKey(workspace),
      topic,
      subscriptionId,
      connectionId,
    };
    const ownershipKey = v4SubscriptionOwnershipKey(route);
    const previous = v4RouteKeyByOwnership.get(ownershipKey);
    if (previous) v4SubscriptionRoutes.delete(previous);
    const routeKey = v4SubscriptionRouteKey(route);
    v4RouteKeyByOwnership.set(ownershipKey, routeKey);
    v4SubscriptionRoutes.set(routeKey, route);
  }

  function forgetV4SubscriptionRoute(route: V4SubscriptionRoute): void {
    const routeKey = v4SubscriptionRouteKey(route);
    v4SubscriptionRoutes.delete(routeKey);
    const ownershipKey = v4SubscriptionOwnershipKey(route);
    if (v4RouteKeyByOwnership.get(ownershipKey) === routeKey) {
      v4RouteKeyByOwnership.delete(ownershipKey);
    }
  }

  function isCurrentV4SubscriptionRoute(route: V4SubscriptionRoute): boolean {
    return v4SubscriptionRoutes.get(v4SubscriptionRouteKey(route)) === route &&
      !route.client.isDisposed && processManager.getExistingClient(route.target) === route.client &&
      activeClientsByWorkspaceKey.get(route.workspaceKey)?.client === route.client;
  }

  function clearV4SubscriptionRoutes(workspaceKey?: string): void {
    for (const route of v4SubscriptionRoutes.values()) {
      if (workspaceKey !== undefined && route.workspaceKey !== workspaceKey) {
        continue;
      }
      forgetV4SubscriptionRoute(route);
    }
  }

  function resolveV4UnsubscribeRoute(
    params: ZCodeAgentConversationUnsubscribeParams | ZCodeAgentConversationResyncParams,
    topicPrefix: string,
  ): V4SubscriptionRoute | null {
    const expectedWorkspaceKey = resolveWorkspaceKey(params);
    const trusted = readTrustedZCodeAgentV4UnsubscribeRoute(params);
    if (trusted) {
      if (!trusted.topic.startsWith(topicPrefix)) return null;
      const route = v4SubscriptionRoutes.get(v4SubscriptionRouteKey({
        workspaceKey: expectedWorkspaceKey,
        topic: trusted.topic,
        subscriptionId: params.subscriptionId,
        connectionId: trusted.connectionId,
      }));
      return route && sameWorkerRoute(route.target, params) ? route : null;
    }
    // base service 的内部直连消费者没有 facade carrier；只在 method topic 域内唯一
    // 命中时兼容，碰撞则拒绝猜测，更不能多 publisher 广播删除。
    const matches = [...v4SubscriptionRoutes.values()].filter(
      (route) =>
        route.workspaceKey === expectedWorkspaceKey &&
        sameWorkerRoute(route.target, params) &&
        route.subscriptionId === params.subscriptionId &&
        route.topic.startsWith(topicPrefix),
    );
    return matches.length === 1 ? matches[0]! : null;
  }

  async function unsubscribeV4Route(
    params: ZCodeAgentConversationUnsubscribeParams,
    topicPrefix: string,
  ): Promise<void> {
    const route = resolveV4UnsubscribeRoute(params, topicPrefix);
    if (!route) return;
    // 订阅只存在于原 Worker；不能为清理或恢复启动新进程，再按同名 ID 误操作新订阅。
    if (!isCurrentV4SubscriptionRoute(route)) return;
    await route.client.request(
      V4_METHODS.conversationUnsubscribe,
      {
        topic: route.topic,
        subscriptionId: route.subscriptionId,
        connectionId: route.connectionId,
      },
      zcodeProtocolEmptyResultSchema,
    );
    // request 在途时 runtime restart/重订阅可用相同 route key 建立新对象；
    // 迟到旧 response 只能清理它自己的 generation，不能按复合 key 删除新 route。
    if (isCurrentV4SubscriptionRoute(route)) forgetV4SubscriptionRoute(route);
  }

  async function resyncV4Route(params: ZCodeAgentConversationResyncParams, topicPrefix: string): ReturnType<IZCodeAgentService["resyncConversationV4"]> {
    const route = resolveV4UnsubscribeRoute(params, topicPrefix);
    if (!route || !isCurrentV4SubscriptionRoute(route)) throw new Error("fault.subscription.notOwned");
    const result = await route.client.request(
      V4_METHODS.conversationResync,
      {
        topic: route.topic,
        connectionId: route.connectionId,
        subscriptionId: route.subscriptionId,
        base: params.base,
        ...(params.forceSnapshot !== undefined ? { forceSnapshot: params.forceSnapshot } : {}),
      },
      v4ConversationResyncResultSchema,
    );
    // resync ACK 只对发起时的 route generation 有效。若 await 期间已 restart/重订阅，
    // 返回 stale success 会让 consumer 把旧 recovery 当作新 subscription 的恢复结果。
    if (!isCurrentV4SubscriptionRoute(route)) {
      throw new Error("fault.subscription.notOwned");
    }
    return result;
  }

  function emitSessionEvent(
    workspace: ZCodeAgentWorkspaceTarget,
    sessionId: string,
    event: ZCodeAgentServiceEvent,
  ): void {
    sessionEmitters.get(sessionEventKey({ ...workspace, sessionId }))?.fire(event);
  }

  function emitWorkspaceEvent(
    workspace: ZCodeAgentWorkspaceTarget,
    event: ZCodeAgentServiceEvent,
  ): void {
    const workspaceKey = resolveWorkspaceKey(workspace);
    for (const [key, emitter] of sessionEmitters) {
      if (key.startsWith(`${workspaceKey}\u0000`)) {
        emitter.fire(event);
      }
    }
  }

  function getSessionEventSequenceState(
    workspace: ZCodeAgentWorkspaceTarget,
    sessionId: string,
  ): SessionEventSequenceState {
    const key = sessionEventKey({ ...workspace, sessionId });
    const existing = sessionEventSequenceStates.get(key);
    if (existing) {
      return existing;
    }
    const created: SessionEventSequenceState = {
      assignedSeqByEventId: new Map<string, number>(),
      assignedSeqEventIds: [],
      liveEventIds: new Set<string>(),
      liveEventIdOrder: [],
      lastAssignedSeq: 0,
    };
    sessionEventSequenceStates.set(key, created);
    return created;
  }

  function normalizeSessionEventSeq(
    workspace: ZCodeAgentWorkspaceTarget,
    event: ZCodeSessionEvent,
  ): ZCodeSessionEvent {
    const state = getSessionEventSequenceState(workspace, event.sessionId);
    if (event.seq > 0) {
      state.lastAssignedSeq = Math.max(state.lastAssignedSeq, event.seq);
      return event;
    }

    const assignedSeq = state.assignedSeqByEventId.get(event.eventId);
    if (assignedSeq !== undefined) {
      return { ...event, seq: assignedSeq };
    }

    const nextSeq = state.lastAssignedSeq + 1;
    state.lastAssignedSeq = nextSeq;
    state.assignedSeqByEventId.set(event.eventId, nextSeq);
    state.assignedSeqEventIds.push(event.eventId);
    while (state.assignedSeqEventIds.length > MAX_TRACKED_SESSION_EVENT_IDS) {
      const removed = state.assignedSeqEventIds.shift();
      if (removed) {
        state.assignedSeqByEventId.delete(removed);
      }
    }
    // 旧 agent live sink 会把 createSessionEvent 默认 seq=0 直接发给 app，
    // 而 replay/read 走 event store 后才补号。这里只做旧版本兼容；新 runtime 的顺序事实源仍是 event store。
    return { ...event, seq: nextSeq };
  }

  function shouldDeliverLiveSessionEvent(
    workspace: ZCodeAgentWorkspaceTarget,
    event: ZCodeSessionEvent,
  ): boolean {
    const state = getSessionEventSequenceState(workspace, event.sessionId);
    return rememberBoundedEventId(state.liveEventIds, state.liveEventIdOrder, event.eventId);
  }

  function handleSessionEvent(
    workspace: ZCodeAgentWorkspaceTarget,
    event: ZCodeSessionEvent,
  ): void {
    const normalizedEvent = normalizeSessionEventSeq(workspace, event);
    if (!shouldDeliverLiveSessionEvent(workspace, normalizedEvent)) {
      return;
    }
    emitSessionEvent(workspace, normalizedEvent.sessionId, {
      type: "session.event",
      event: normalizedEvent,
    });
  }

  function handleStateUpdated(
    workspace: ZCodeAgentWorkspaceTarget,
    notification: ZCodeStateUpdatedNotification,
  ): void {
    if (notification.sessionId) {
      emitSessionEvent(workspace, notification.sessionId, {
        type: "state.updated",
        notification,
      });
      return;
    }
    emitWorkspaceEvent(workspace, { type: "state.updated", notification });
  }

  function rememberSessionTrace(
    target: ZCodeAgentSessionTarget,
    snapshot: ZCodeSessionStateSnapshot,
  ): TraceId | undefined {
    const traceId = snapshot.session.traceId as TraceId | undefined;
    if (traceId) {
      sessionTraceIdBySessionKey.set(sessionEventKey(target), traceId);
    }
    return traceId;
  }

  function getSessionTraceId(target: ZCodeAgentSessionTarget): TraceId | undefined {
    return sessionTraceIdBySessionKey.get(sessionEventKey(target));
  }

  async function resolveSessionDirectories(
    target: ZCodeAgentSessionTarget,
    directorySessionId = target.sessionId,
  ): Promise<string[] | undefined> {
    return options?.resolveSessionDirectories?.({ ...target, sessionId: directorySessionId });
  }

  function disposeLocalState(): void {
    memoryDiagnostics.dispose();
    for (const emitter of sessionEmitters.values()) {
      emitter.dispose();
    }
    sessionEmitters.clear();
    sessionRuntimePreferencesRequestEmitter.dispose();
    pluginStartupDegradedEmitter.dispose();
    for (const emitter of pluginOperationProgressEmitters.values()) {
      emitter.dispose();
    }
    pluginOperationProgressEmitters.clear();
    workspaceTextDeltaHandlers.clear();
    for (const emitter of conversationFrameEmitters.values()) {
      emitter.dispose();
    }
    conversationFrameEmitters.clear();
    sessionLifecycleEmitter.dispose();
    for (const emitter of conversationTelemetryFactEmitters.values()) {
      emitter.dispose();
    }
    conversationTelemetryFactEmitters.clear();
    contextComposition.dispose();
    cuaPermissionObservationEmitter.dispose();
    pluginUiToolResultEmitter.dispose();
    for (const emitter of workspaceConfigFrameEmitters.values()) {
      emitter.dispose();
    }
    workspaceConfigFrameEmitters.clear();
    for (const emitter of sessionsIndexFrameEmitters.values()) {
      emitter.dispose();
    }
    sessionsIndexFrameEmitters.clear();
    sessionEventSequenceStates.clear();
    pendingPermissions.clear();
    pendingUserInputs.clear();
    for (const pending of pendingSessionRuntimePreferences.values()) {
      clearTimeout(pending.timeout);
    }
    pendingSessionRuntimePreferences.clear();
    activeClientsByWorkspaceKey.clear();
    cancelAllWaitingWorkspaceStartups();
    cuaOperationTurnTracker?.clearAll();
    clearV4SubscriptionRoutes();
    v4RouteRuntimeRestartDisposable.dispose();
    runtimeLifecycleDisposable.dispose();
  }

  return {
    options, processManager, pluginProcessManager, mcpStatusProcessManager, cuaOperationTurnTracker,
    automationRepo, automationService, automationTaskIndexRepo, contextComposition, pluginHostQueries,
    sessionRuntimePreferencesRequestEmitter, pluginStartupDegradedEmitter, pluginOperationProgressEmitters,
    workspaceTextDeltaHandlers, sessionLifecycleEmitter, pluginUiToolResultEmitter, cuaPermissionObservationEmitter,
    v4ConnectionId, wiredClients, clientWorkspaces, clientSessions, provisionalRoutes, childBindingRegistry,
    assertCurrentWorker, clientDisposables, pendingPermissions, pendingUserInputs, pendingSessionRuntimePreferences,
    activeClientsByWorkspaceKey, waitingWorkspaceStartups, worktreeCwdClients, sessionChildBindingClients,
    extensionInputSourceClients, conversationQuoteCommentClients, cancelWaitingWorkspaceStartup,
    cancelAllWaitingWorkspaceStartups, sessionTraceIdBySessionKey, modelSelectionReadinessSource,
    sessionRuntimePreferencesAuthority, resolveSessionRuntimePreferences, releaseSessionMirrorState,
    invalidateWorkspaceClient, takePendingSessionRuntimePreferences, expireSessionRuntimePreferencesRequest,
    getSessionEmitter, getPluginOperationProgressEmitter, getConversationFrameEmitter,
    getConversationTelemetryFactEmitter, getSessionsIndexFrameEmitter, getWorkspaceConfigFrameEmitter,
    v4ConnectionIdFor, resolveV4Connection, rememberV4SubscriptionRoute, clearV4SubscriptionRoutes,
    unsubscribeV4Route, resyncV4Route, emitSessionEvent, normalizeSessionEventSeq, handleSessionEvent,
    handleStateUpdated, rememberSessionTrace, getSessionTraceId, resolveSessionDirectories, disposeLocalState,
  };
}

export type AgentServiceState = ReturnType<typeof createAgentServiceState>;

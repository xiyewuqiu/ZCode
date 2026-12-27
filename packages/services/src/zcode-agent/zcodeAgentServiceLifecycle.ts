import {
  type SessionLifecycleSnapshot,
} from "@zcode/shared";
import {
  sameSessionWriteRoute as sameWorkerRoute,
} from "./sessionWriteAdmission.js";
import {
  resolveWorkspaceKey,
  zcodeProtocolMethods,
  zcodeSessionCloseResultSchema,
} from "@zcode/shared";
import {
  buildWorkspaceRef,
  supportsLegacyRemoteTaskAllowlist,
} from "./zcodeAgentServiceCompatibility.js";
import type {
  IZCodeAgentService,
  ZCodeAgentRuntimeExitedEvent,
  ZCodeAgentRuntimeLifecycleEvent,
  ZCodeAgentWorkspaceTarget,
  ZCodeAgentConversationResyncParams,
  ZCodeAgentConversationUnsubscribeParams,
  ZCodeAgentSessionsIndexSubscribeParams,
  ZCodeAgentWorkspaceConfigSubscribeParams,
} from "./zcodeAgent.js";
import {
  sessionsIndexTopic,
  sessionsIndexReconcileResultSchema,
  MAX_LEGACY_TASK_IDS_PER_SUBSCRIBE,
  V4_METHODS,
  v4SessionsIndexSubscribeResultSchema,
  v4WorkspaceConfigSubscribeResultSchema,
  workspaceConfigTopic,
} from "@zcode/shared/zcode-protocol-v4";
import type { ZCodeProtocolClient } from "./zcodeProtocolClient.js";
import type { AgentServiceRuntime } from "./zcodeAgentServiceClients.js";
import { createRuntimeUnavailableError, logger } from "./zcodeAgentServiceInternals.js";

type LifecycleMethods = Pick<IZCodeAgentService,
  | "getSessionLifecycle"
  | "ensureSessionReady"
  | "stopSessionRuntime"
  | "restartSessionRuntime"
  | "onDynamicSessionLifecycle"
  | "onDynamicConversationFrame"
  | "onDynamicConversationTelemetryFact"
  | "getContextComposition"
  | "getPluginMentionItems"
  | "onDynamicContextCompositionChanged"
  | "onDynamicModelRequestMetrics"
  | "onDynamicPluginUiToolResult"
  | "onDynamicCuaPermissionObservation"
  | "reconcileSessionsIndexV4"
  | "subscribeSessionsIndexV4"
  | "unsubscribeSessionsIndexV4"
  | "resyncSessionsIndexV4"
  | "onDynamicSessionsIndexFrame"
  | "subscribeWorkspaceConfigV4"
  | "unsubscribeWorkspaceConfigV4"
  | "resyncWorkspaceConfigV4"
  | "onDynamicWorkspaceConfigFrame"
  | "onDynamicPluginStartupDegraded"
  | "onAgentRuntimeRestarted"
  | "onAgentRuntimeLifecycle"
  | "onAgentRuntimeExited"
  | "disposeWorkspace"
  | "supportsWorktreeCwd"
  | "supportsExtensionInputSource"
  | "supportsConversationQuoteComment"
  | "disposeAll"
> & { disposeAllAndWait(): Promise<void> };

export function createLifecycleMethods(
  runtime: AgentServiceRuntime, disposeLocalState: () => void,
): LifecycleMethods {
  const {
    activeClientsByWorkspaceKey, assertCurrentWorker, automationRepo, automationTaskIndexRepo,
    cancelAllWaitingWorkspaceStartups, cancelWaitingWorkspaceStartup, clearV4SubscriptionRoutes,
    clientSessions, contextComposition, conversationQuoteCommentClients, cuaOperationTurnTracker,
    cuaPermissionObservationEmitter, extensionInputSourceClients, getConversationFrameEmitter,
    getConversationTelemetryFactEmitter, getSessionsIndexFrameEmitter, getWorkspaceConfigFrameEmitter,
    invalidateWorkspaceClient, mcpStatusProcessManager, pluginHostQueries, pluginProcessManager,
    pluginStartupDegradedEmitter, pluginUiToolResultEmitter, processManager, provisionalRoutes,
    rememberV4SubscriptionRoute, resolveV4Connection, resyncV4Route, sessionLifecycleEmitter,
    unsubscribeV4Route, v4ConnectionIdFor, waitingWorkspaceStartups, worktreeCwdClients,
  } = runtime.state;
  const { currentSessionRoute, forgetClosedSession } = runtime.routes;
  const { getClient, getReadOnlyClient, getSessionClient } = runtime.clients;

  return {
    async getSessionLifecycle(params) {
      // 无租约预查不是冷启动授权；共享 Worker 也不能用另一工作区的 sessionId 做探测。
      const route = currentSessionRoute(params);
      if (!route) return null;
      try {
        const snapshot = await route.client.sessionLifecycle.getState(params.sessionId);
        route.assertCurrent();
        if (snapshot.sessionId !== params.sessionId) throw new Error("fault.command.sessionMismatch");
        return snapshot;
      } catch (error) {
        route.assertCurrent();
        if (error instanceof Error && "code" in error && error.code === -32601) return null;
        throw error;
      }
    },
    async ensureSessionReady(params) {
      const client = await getSessionClient(params);
      assertCurrentWorker(client, params);
      await client.sessionLifecycle.ensureReady(params.sessionId, buildWorkspaceRef(params));
      assertCurrentWorker(client, params);
    },
    async stopSessionRuntime(params) {
      const route = currentSessionRoute(params);
      if (!route) throw createRuntimeUnavailableError(params);
      await route.client.sessionLifecycle.stop(params.sessionId);
      route.assertCurrent();
    },
    async restartSessionRuntime(params) {
      const client = await getSessionClient(params);
      assertCurrentWorker(client, params);
      try {
        await client.sessionLifecycle.restart(params.sessionId, buildWorkspaceRef(params));
        assertCurrentWorker(client, params);
      } catch (error) {
        assertCurrentWorker(client, params);
        if (error instanceof Error && "code" in error && error.code === -32601)
          throw new Error("fault.sessionLifecycle.unsupported", { cause: error });
        throw error;
      }
    },
    onDynamicSessionLifecycle(params) {
      return (listener: (snapshot: SessionLifecycleSnapshot) => void) =>
        sessionLifecycleEmitter.event((event) => {
          if (event.workspaceKey === resolveWorkspaceKey(params)) listener(event.snapshot);
        });
    },
    onDynamicConversationFrame(params: ZCodeAgentWorkspaceTarget) {
      return getConversationFrameEmitter(params).event;
    },

    onDynamicConversationTelemetryFact(params: ZCodeAgentWorkspaceTarget) {
      return getConversationTelemetryFactEmitter(params).event;
    },
    getContextComposition: (params) => contextComposition.getContextComposition(params),
    getPluginMentionItems: (params) => pluginHostQueries.getPluginMentionItems(params),
    onDynamicContextCompositionChanged: (target) => contextComposition.onDidChange(target),
    onDynamicModelRequestMetrics: (target) => contextComposition.onModelRequestMetrics(target),

    onDynamicPluginUiToolResult() {
      return pluginUiToolResultEmitter.event;
    },
    onDynamicCuaPermissionObservation() {
      return cuaPermissionObservationEmitter.event;
    },

    // ── sessions-index 通道（列表活性）：复用 conversationSubscribe RPC，
    // 按 topic 前缀由 CLI server 分派 ──

    async reconcileSessionsIndexV4(params) {
      const client = await getReadOnlyClient(params, "existing-only");
      return client.request(
        V4_METHODS.sessionsIndexReconcile,
        { workspaceId: resolveWorkspaceKey(params), sessionIds: params.sessionIds },
        sessionsIndexReconcileResultSchema,
      );
    },

    async subscribeSessionsIndexV4(params: ZCodeAgentSessionsIndexSubscribeParams) {
      // 侧栏会同时登记所有 restored workspace。被动订阅若使用启动型 client，
      // workspace 数量会直接放大成 CLI 数量；existing-only 缺 runtime 时只进入 dormant。
      const client = await getReadOnlyClient(params, params.runtimePolicy);
      const connection = resolveV4Connection(params, v4ConnectionIdFor(params.subscriberScope));
      const topic = sessionsIndexTopic(resolveWorkspaceKey(params));
      // 3.3.6 的 CLI session 未写 remote workspace_id，但同版本 host task index
      // 已按完整 identity 隔离。升级时必须用当前 workspaceKey 下的 taskId 作归属证明；
      // 禁止只把 workspacePath 传给 CLI，否则同路径不同 SSH/WSL authority 会互相认领历史。
      let legacyTaskIds: string[] = [];
      if (supportsLegacyRemoteTaskAllowlist(params.workspaceIdentity)) {
        try {
          legacyTaskIds = (
            await automationTaskIndexRepo.listTaskMetas({
              workspacePath: params.workspacePath,
              workspaceIdentity: params.workspaceIdentity,
              provider: "glm",
            })
          )
            .slice(0, MAX_LEGACY_TASK_IDS_PER_SUBSCRIBE)
            .map((task) => task.taskId);
        } catch (error) {
          // 归属证明只用于升级迁移；task index 不可用时仍要让已有完整
          // identity 的 3.4 会话走严格查询，不能让兼容读取故障变成整个列表不可用。
          logger.warn(undefined, "读取远端历史任务归属证明失败，继续按严格 identity 订阅", {
            error: error instanceof Error ? error.message : String(error),
            event: "sessions_index.legacy_remote_allowlist_read_failed",
            workspaceIdentity: params.workspaceIdentity,
            workspacePath: params.workspacePath,
          });
        }
      }
      // worktree 任务的 cwd 不是 workspace 目录，CLI 按 directory 冷扫描看不到它们；从 tasks-index
      // 精确提供 id（docs/git/worktree.md §6.6.2）。本地与远程相同（§3.13）。读取失败只影响这些任务的摘要。
      let worktreeSessionIds: string[] = [];
      if (!params.remoteSessionId) {
        try {
          worktreeSessionIds = (
            await automationTaskIndexRepo.listTaskMetas({
              workspacePath: params.workspacePath,
              ...(params.workspaceIdentity?.trim()
                ? { workspaceIdentity: params.workspaceIdentity.trim() }
                : {}),
              provider: "glm",
            })
          )
            .filter((task) => Boolean(task.worktreeRoot))
            .slice(0, MAX_LEGACY_TASK_IDS_PER_SUBSCRIBE)
            .map((task) => task.taskId);
        } catch (error) {
          logger.warn(
            undefined,
            "读取 worktree 任务列表失败，sessions-index 不含这些任务的冷摘要",
            {
              error: error instanceof Error ? error.message : String(error),
              event: "sessions_index.worktree_task_ids_read_failed",
              workspacePath: params.workspacePath,
            },
          );
        }
      }
      const result = await client.request(
        V4_METHODS.conversationSubscribe,
        {
          topic,
          connectionId: connection.connectionId,
          clientMode: connection.clientMode,
          ...(legacyTaskIds.length > 0 ? { legacyTaskIds } : {}),
          ...(worktreeSessionIds.length > 0 ? { worktreeSessionIds } : {}),
          ...(params.base ? { base: params.base } : {}),
          ...(params.visibility ? { visibility: params.visibility } : {}),
        },
        v4SessionsIndexSubscribeResultSchema,
      );
      rememberV4SubscriptionRoute(
        client,
        params,
        topic,
        result.ack.subscriptionId,
        connection.connectionId,
      );
      return result;
    },

    async unsubscribeSessionsIndexV4(params: ZCodeAgentConversationUnsubscribeParams) {
      await unsubscribeV4Route(params, "sessions-index/");
    },

    async resyncSessionsIndexV4(params: ZCodeAgentConversationResyncParams) {
      return resyncV4Route(params, "sessions-index/");
    },

    onDynamicSessionsIndexFrame(params: ZCodeAgentWorkspaceTarget) {
      return getSessionsIndexFrameEmitter(params).event;
    },

    // ── workspace-config 通道（配置目录活性）：复用 conversationSubscribe RPC，
    // 按 topic 前缀由 CLI server 分派 ──

    async subscribeWorkspaceConfigV4(params: ZCodeAgentWorkspaceConfigSubscribeParams) {
      const client = await getReadOnlyClient(params, params.runtimePolicy);
      const connection = resolveV4Connection(params, v4ConnectionIdFor(params.subscriberScope));
      const topic = workspaceConfigTopic(resolveWorkspaceKey(params));
      const result = await client.request(
        V4_METHODS.conversationSubscribe,
        {
          topic,
          connectionId: connection.connectionId,
          clientMode: connection.clientMode,
          ...(params.base ? { base: params.base } : {}),
          ...(params.visibility ? { visibility: params.visibility } : {}),
        },
        v4WorkspaceConfigSubscribeResultSchema,
      );
      rememberV4SubscriptionRoute(
        client,
        params,
        topic,
        result.ack.subscriptionId,
        connection.connectionId,
      );
      return result;
    },

    async unsubscribeWorkspaceConfigV4(params: ZCodeAgentConversationUnsubscribeParams) {
      await unsubscribeV4Route(params, "workspace-config/");
    },

    async resyncWorkspaceConfigV4(params: ZCodeAgentConversationResyncParams) {
      return resyncV4Route(params, "workspace-config/");
    },

    onDynamicWorkspaceConfigFrame(params: ZCodeAgentWorkspaceTarget) {
      return getWorkspaceConfigFrameEmitter(params).event;
    },

    onDynamicPluginStartupDegraded(params: ZCodeAgentWorkspaceTarget) {
      return (listener) => {
        const key = resolveWorkspaceKey(params);
        let seen: ZCodeProtocolClient | undefined;
        const accept = (client: ZCodeProtocolClient) => {
          if (client.isDisposed || !client.pluginStartupDegraded || seen === client) return;
          seen = client;
          listener();
        };
        const disposable = pluginStartupDegradedEmitter.event((event) => {
          if (event.workspaceKey === key) accept(event.client);
        });
        // 先订阅再回放，覆盖预热早于 UI 挂载和手机晚接入；只读取当前工作区进程。
        for (const runtime of processManager.listManagedProcesses()) {
          if (resolveWorkspaceKey(runtime) === key) accept(runtime.client);
        }
        return disposable;
      };
    },

    // （CLI 重连重订）：进程换代直通 process manager；v4 订阅方（task-index
    // syncer 等）据此重发 subscribe——订阅活在 CLI 进程内存，换代即静默失活。
    onAgentRuntimeRestarted(listener) {
      return processManager.onRuntimeRestarted(listener);
    },

    onAgentRuntimeLifecycle(listener: (event: ZCodeAgentRuntimeLifecycleEvent) => void) {
      return processManager.onRuntimeLifecycle(listener);
    },

    onAgentRuntimeExited(listener: (event: ZCodeAgentRuntimeExitedEvent) => void) {
      return processManager.onRuntimeExited(listener);
    },

    async disposeWorkspace(params): Promise<void> {
      const key = resolveWorkspaceKey(params);
      const activeRoute = activeClientsByWorkspaceKey.get(key)?.workspace;
      const waitingRoute = waitingWorkspaceStartups.get(key)?.workspace;
      for (const route of [activeRoute, waitingRoute]) {
        if (route && !sameWorkerRoute(route, params)) throw createRuntimeUnavailableError(params);
      }
      const workspaces = processManager.getRuntimeWorkspaces(params);
      // 只关闭原连接、原目标在释放开始时已有的草稿。遍历 live Map 会误收期间新加入的会话。
      if (params.releasePreparation) {
        // 预热和首发复用启动，摘除预热不能取消已经在途的实际发送。
        if (!waitingWorkspaceStartups.get(key)?.starting) cancelWaitingWorkspaceStartup(key);
        const client = processManager.getExistingClient(params);
        if (!client) return;
        const routes = clientSessions.get(client);
        for (const target of Array.from(routes?.values() ?? [])) {
          if (provisionalRoutes.has(target) || !sameWorkerRoute(target, params) || routes?.get(target.sessionId) !== target) continue;
          assertCurrentWorker(client, target);
          const result = await client.request(
            zcodeProtocolMethods.sessionClose,
            { sessionId: target.sessionId, expectedPersistence: "deferred" },
            zcodeSessionCloseResultSchema,
            { invalidateConnectionOnTimeout: false },
          );
          assertCurrentWorker(client, target);
          if (result.closed) forgetClosedSession(client, target);
        }
        return;
      }
      for (const target of workspaces.length ? workspaces : [params]) {
        const workspaceKey = resolveWorkspaceKey(target);
        // 释放不仅要终止当前进程，还要让已排队的 provider-ready continuation 失效；
        // 否则它会在 dispose 完成后把同一个 workspace 的 Agent 再次启动。
        cancelWaitingWorkspaceStartup(workspaceKey);
        clearV4SubscriptionRoutes(workspaceKey);
        cuaOperationTurnTracker?.clearWorkspaceKey(workspaceKey);
        const active = activeClientsByWorkspaceKey.get(workspaceKey);
        if (active) {
          invalidateWorkspaceClient(workspaceKey, active.client);
        }
      }
      await processManager.disposeWorkspace(params);
    },

    async supportsWorktreeCwd(target) {
      // 能力集合在 getClient 的启动屏障内写入，这里读到的是本次连接协商后的结果。
      const client = await getClient(target);
      return worktreeCwdClients.has(client);
    },

    async supportsExtensionInputSource(target) {
      // 与 supportsWorktreeCwd 同一启动屏障；CLI 换代后 getClient 返回新连接，结果随之重算。
      const client = await getClient(target);
      return extensionInputSourceClients.has(client);
    },

    async supportsConversationQuoteComment(target) {
      // 与 worktreeCwd 相同：能力集合在 getClient 的启动屏障内写入。
      const client = await getClient(target);
      return conversationQuoteCommentClients.has(client);
    },

    disposeAll(): void {
      processManager.disposeAll();
      pluginProcessManager.disposeAll();
      mcpStatusProcessManager.disposeAll();
      // automation 专用的 AutomationRepo / TaskIndexRepo 各持 tasks.sqlite
      // 连接句柄，dispose 后必须收口，否则 Windows 上句柄悬着（临时目录清理撞 EBUSY）
      automationRepo.close();
      automationTaskIndexRepo.close();
      disposeLocalState();
    },

    async disposeAllAndWait(): Promise<void> {
      // 任一泳道回收失败也要等其余 Worker 停完；不能提前交还 Host、关掉仍在使用的依赖。
      cancelAllWaitingWorkspaceStartups();
      const results = await Promise.allSettled([
        processManager.disposeAllAndWait(),
        pluginProcessManager.disposeAllAndWait(),
        mcpStatusProcessManager.disposeAllAndWait(),
      ]);
      const errors: unknown[] = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
      for (const close of [() => automationRepo.close(), () => automationTaskIndexRepo.close(), disposeLocalState]) {
        try {
          close();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) throw new AggregateError(errors, "ZCode agent shutdown failed");
    },
  };
}

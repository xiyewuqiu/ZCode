import { projectRemoteModelEntries } from "@zcode/shared";
import {
  isSessionWriteWorkspace,
  sameSessionWriteRoute as sameWorkerRoute,
} from "./sessionWriteAdmission.js";
import { randomUUID } from "node:crypto";
import {
  formatLogPrefix,
  resolveWorkspaceKey,
  zcodeProviderListRemoteModelsResultSchema,
  zcodeProviderTestModelConnectivityResultSchema,
  zcodeProtocolMethods,
  zcodeSessionCloseResultSchema,
  zcodeSessionReleaseUnderDirectoryResultSchema,
  zcodeSessionCompactResultSchema,
  zcodeSessionGoalResultSchema,
  zcodeSessionSendResultSchema,
  zcodeSessionRuntimePreferencesResultSchema,
  zcodeSessionStateSnapshotSchema,
  zcodeSessionSubscribeResultSchema,
  zcodeWorkspaceCancelGenerateTextResultSchema,
  zcodeWorkspaceGenerateTextResultSchema,
} from "@zcode/shared";
import {
  SESSION_SUBSCRIBE_MAX_ATTEMPTS,
  SESSION_SUBSCRIBE_RETRY_BASE_DELAY_MS,
  SESSION_SUBSCRIBE_RETRY_MAX_DELAY_MS,
  buildSessionCompactParams,
  buildSessionSendParams,
  buildWorkspaceRef,
  getSessionSendCompatFields,
  getUnrecognizedTopLevelKeys,
} from "./zcodeAgentServiceCompatibility.js";
import type {
  ZCodeSessionRuntimePreferencesResult,
} from "@zcode/shared";
import type {
  IZCodeAgentService,
  ZCodeAgentCompactParams,
  ZCodeAgentGenerateWorkspaceTextParams,
  ZCodeAgentTestModelConnectivityParams,
  ZCodeAgentListRemoteModelsParams,
  ZCodeAgentGoalParams,
  ZCodeAgentRespondSessionRuntimePreferencesParams,
  ZCodeAgentSendPromptParams,
  ZCodeAgentServiceEvent,
  ZCodeAgentSessionSubscribeParams,
  ZCodeAgentSessionTarget,
  ZCodeAgentSetModeParams,
  ZCodeAgentSetModelParams,
  ZCodeAgentSetThoughtLevelParams,
} from "./zcodeAgent.js";
import {
  commandsQueryParamsSchema,
  commandsQueryResultSchema,
  V4_METHODS,
} from "@zcode/shared/zcode-protocol-v4";
import { createBackgroundSessionEventCoalescer } from "#src/zcode-agent/zcodeSessionEventCoalescer.js";
import {
  ZCodeAgentModelSelectionBasisUnsupportedError,
} from "#src/zcode-agent/zcodeAgentErrors.js";
import {
  collectBrowserAmbientContext,
} from "./zcodeAgentBrowserAmbientContext.js";
import type { ZCodeProtocolClient } from "./zcodeProtocolClient.js";
import type { AgentServiceRuntime } from "./zcodeAgentServiceClients.js";
import {
  SESSION_COMPACT_REQUEST_TIMEOUT_MS, createRuntimeUnavailableError, formatModelSelectionForLog,
  logger, rememberBoundedEventId,
} from "./zcodeAgentServiceInternals.js";

type InteractionMethods = Pick<IZCodeAgentService,
  | "generateWorkspaceText"
  | "testModelConnectivity"
  | "listRemoteModels"
  | "sendPrompt"
  | "compactSession"
  | "goalSession"
  | "closeSession"
  | "releaseSessionsUnderDirectory"
  | "queryCommandResult"
  | "setModel"
  | "setThoughtLevel"
  | "setMode"
  | "respondSessionRuntimePreferences"
  | "onDynamicSessionRuntimePreferencesRequest"
  | "onDynamicSessionEvent"
>;

export function createInteractionMethods(runtime: AgentServiceRuntime): InteractionMethods {
  const {
    activeClientsByWorkspaceKey, assertCurrentWorker, clientSessions, getSessionEmitter, getSessionTraceId,
    normalizeSessionEventSeq, options, pendingSessionRuntimePreferences, processManager, resolveSessionDirectories,
    sessionRuntimePreferencesRequestEmitter, takePendingSessionRuntimePreferences, workspaceTextDeltaHandlers,
  } = runtime.state;
  const { currentSessionRoute, forgetClosedSession } = runtime.routes;
  const { refreshAgentProviderRegistry } = runtime.policy;
  const { getClient, getReadOnlyClient, getSessionClient } = runtime.clients;

  return {
    async generateWorkspaceText(params: ZCodeAgentGenerateWorkspaceTextParams) {
      // 同一 CLI 可并发服务多个工作树，active.workspace 是最后一次调用的目标，不是本次请求的地址。
      const workspace = buildWorkspaceRef(params);
      const { signal, onTextDelta } = params;
      signal?.throwIfAborted();
      const client = await getClient(workspace);
      const owner = activeClientsByWorkspaceKey.get(workspace.workspaceKey);
      const ownsClient = () =>
        !client.isDisposed && owner?.client === client &&
        activeClientsByWorkspaceKey.get(workspace.workspaceKey) === owner;
      const assertOwner = () => {
        signal?.throwIfAborted();
        if (!ownsClient()) throw createRuntimeUnavailableError(workspace);
      };
      assertOwner();
      await refreshAgentProviderRegistry({
        client,
        reason: "workspace_generate_text",
      });
      assertOwner();
      const shouldStream = Boolean(onTextDelta) && params.stream !== false;
      const operationId = signal || shouldStream ? randomUUID() : undefined;
      // operationId 只标识一次模型调用，换代后的客户端或被撤销的旧调用都无权投递增量。
      const deliver = (source: ZCodeProtocolClient, text: string) => {
        if (source === client && !signal?.aborted && ownsClient()) onTextDelta?.(text);
      };
      if (operationId && shouldStream) workspaceTextDeltaHandlers.set(operationId, deliver);
      const cancel = () => {
        if (!operationId) return;
        void client
          .request(
            zcodeProtocolMethods.workspaceCancelGenerateText,
            { operationId },
            zcodeWorkspaceCancelGenerateTextResultSchema,
            { timeoutMs: 5_000 },
          )
          .catch((error: unknown) => {
            // 取消是 best-effort 控制面操作，失败不能覆盖调用方原本的 AbortError；
            // 保留 debug 轨迹用于区分“本地停止等待”和“CLI 已收到取消”。
            logger.debug(undefined, "workspace 模型请求取消通知失败", {
              operationId,
              workspaceKey: workspace.workspaceKey,
              error: error instanceof Error ? error.message : String(error),
            });
          });
      };
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        const result = await client.request(
          zcodeProtocolMethods.workspaceGenerateText,
          {
            workspace,
            selection: params.selection,
            ...(params.prompt ? { prompt: params.prompt } : {}),
            ...(params.messages ? { messages: params.messages } : {}),
            ...(params.tools ? { tools: params.tools } : {}),
            querySource: params.querySource,
            ...(params.maxOutputTokens ? { maxOutputTokens: params.maxOutputTokens } : {}),
            ...(params.maxRetries !== undefined ? { maxRetries: params.maxRetries } : {}),
            ...(shouldStream ? { stream: true } : {}),
            ...(operationId ? { operationId } : {}),
          },
          zcodeWorkspaceGenerateTextResultSchema,
          // 不传 timeoutMs 时协议 client 默认 3 分钟超时会对 thinking 模型的长请求
          // 先于调用方自身 deadline 触发，并被 onRequestTimeout 误判 stale 杀进程。
          // 调用方显式传入 requestTimeoutMs（自身 deadline + 取消缓冲）时以其为准。
          {
            signal,
            ...(params.requestTimeoutMs ? { timeoutMs: params.requestTimeoutMs } : {}),
            // 可降级请求（后台摘要、血缘增强）超时只放弃本次结果；
            // 否则用户正在使用的会话会被连带杀进程重建。
            ...(params.degradableOnTimeout ? { invalidateConnectionOnTimeout: false } : {}),
          },
        );
        assertOwner();
        return result;
      } finally {
        signal?.removeEventListener("abort", cancel);
        if (operationId && workspaceTextDeltaHandlers.get(operationId) === deliver) {
          workspaceTextDeltaHandlers.delete(operationId);
        }
      }
    },

    async testModelConnectivity(params: ZCodeAgentTestModelConnectivityParams) {
      const client = await getClient(params);
      await refreshAgentProviderRegistry({
        client,
        reason: "provider_test_model_connectivity",
      });
      return client.request(
        zcodeProtocolMethods.providerTestModelConnectivity,
        {
          workspace: buildWorkspaceRef(params),
          selection: params.selection,
        },
        zcodeProviderTestModelConnectivityResultSchema,
        { signal: params.signal },
      );
    },

    async listRemoteModels(params: ZCodeAgentListRemoteModelsParams) {
      const client = await getClient(params);
      // 与连接测试同理：先刷新 Registry，避免刚改完配置就拉到旧凭据对应的模型列表。
      await refreshAgentProviderRegistry({
        client,
        reason: "provider_list_remote_models",
      });
      const result = await client.request(
        zcodeProtocolMethods.providerListRemoteModels,
        {
          workspace: buildWorkspaceRef(params),
          providerId: params.providerId,
        },
        zcodeProviderListRemoteModelsResultSchema,
        { signal: params.signal },
      );
      return {
        endpoint: result.endpoint,
        // 单一投影函数：能力字段漏传过一次（协议里可选，类型检查抓不到），
        // 现在形状由 projectRemoteModelEntries 独占，两处协议边界共用。
        models: projectRemoteModelEntries(result.models),
      };
    },

    async sendPrompt(params: ZCodeAgentSendPromptParams) {
      const startedAt = Date.now();
      const client = await getSessionClient(params);
      await refreshAgentProviderRegistry({
        client,
        reason: "session_send",
      });
      const sessionTraceId = params.sessionTraceId?.trim() || getSessionTraceId(params);
      const logTraceId = sessionTraceId ?? params.inputId;
      const browserAmbientContext =
        params.browserAmbientContext ??
        (await collectBrowserAmbientContext(options?.browserControlExecutor, {
          sessionId: params.sessionId,
          workspacePath: params.workspacePath,
          ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
          ...(params.remoteSessionId ? { remoteSessionId: params.remoteSessionId } : {}),
          ...(params.clientMode ? { clientMode: params.clientMode } : {}),
        }));
      const protocolParams: ZCodeAgentSendPromptParams = {
        ...params,
        ...(browserAmbientContext ? { browserAmbientContext } : {}),
      };
      logger.info(logTraceId, "ZCode Agent session/send 开始", {
        attachmentCount: params.attachments?.length ?? 0,
        hasBrowserAmbientContext: browserAmbientContext !== undefined,
        inputId: params.inputId,
        queryId: params.queryId ?? null,
        sessionId: params.sessionId,
        sessionTraceId: sessionTraceId ?? null,
        textLength: params.content.length,
        workspaceKey: resolveWorkspaceKey(params),
        workspacePath: params.workspacePath,
      });
      try {
        const result = await client.request(
          zcodeProtocolMethods.sessionSend,
          buildSessionSendParams(protocolParams),
          zcodeSessionSendResultSchema,
        );
        logger.info(logTraceId, "ZCode Agent session/send ACK", {
          durationMs: Date.now() - startedAt,
          inputId: params.inputId,
          queryId: params.queryId ?? null,
          sessionId: params.sessionId,
          sessionTraceId: sessionTraceId ?? null,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        return result;
      } catch (error) {
        // 旧 CLI 拒绝 basis 时，剥离重试会重新接纳异步解析前的旧模型。
        // 必须先于可选字段兼容处理明确失败；首次 schema 拒绝尚未接纳输入。
        if (
          protocolParams.modelSelectionBasis &&
          getUnrecognizedTopLevelKeys(error).includes("modelSelectionBasis")
        ) {
          throw new ZCodeAgentModelSelectionBasisUnsupportedError(error);
        }
        const compatFields = getSessionSendCompatFields(error);
        if (compatFields.length > 0) {
          logger.warn(logTraceId, "ZCode Agent session/send 命中新旧协议兼容重试", {
            compatFields,
            durationMs: Date.now() - startedAt,
            sessionId: params.sessionId,
            workspaceKey: resolveWorkspaceKey(params),
            workspacePath: params.workspacePath,
          });
          const result = await client.request(
            zcodeProtocolMethods.sessionSend,
            buildSessionSendParams(protocolParams, new Set(compatFields)),
            zcodeSessionSendResultSchema,
          );
          return result;
        }
        logger.warn(logTraceId, "ZCode Agent session/send 失败", {
          durationMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
          inputId: params.inputId,
          queryId: params.queryId ?? null,
          sessionId: params.sessionId,
          sessionTraceId: sessionTraceId ?? null,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        throw error;
      }
    },

    async compactSession(params: ZCodeAgentCompactParams) {
      const startedAt = Date.now();
      const client = await getSessionClient(params);
      const sessionTraceId = getSessionTraceId(params);
      logger.info(sessionTraceId ?? params.inputId, "ZCode Protocol session/compact 开始", {
        inputId: params.inputId,
        sessionId: params.sessionId,
        workspaceKey: resolveWorkspaceKey(params),
        workspacePath: params.workspacePath,
      });
      try {
        const result = await client.request(
          zcodeProtocolMethods.sessionCompact,
          buildSessionCompactParams(params),
          zcodeSessionCompactResultSchema,
          {
            // compact 的模型维护态可能进入分钟级窗口；这里放宽的是 ACK 边界，
            // 终态仍由 session timeline / snapshot 推送，不能把它当作同步 compact 结果。
            timeoutMs: SESSION_COMPACT_REQUEST_TIMEOUT_MS,
          },
        );
        logger.info(sessionTraceId ?? params.inputId, "ZCode Protocol session/compact ACK", {
          durationMs: Date.now() - startedAt,
          inputId: params.inputId,
          sessionId: params.sessionId,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        return result;
      } catch (error) {
        logger.warn(sessionTraceId ?? params.inputId, "ZCode Protocol session/compact 失败", {
          durationMs: Date.now() - startedAt,
          error: error instanceof Error ? error.message : String(error),
          inputId: params.inputId,
          sessionId: params.sessionId,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        throw error;
      }
    },

    async goalSession(params: ZCodeAgentGoalParams) {
      const startedAt = Date.now();
      const client = await getSessionClient(params);
      logger.info(params.inputId, "开始请求 ZCode Protocol session/goal", {
        action: params.action,
        hasObjective: Boolean(params.objective?.trim()),
        sessionId: params.sessionId,
        workspaceKey: resolveWorkspaceKey(params),
        workspacePath: params.workspacePath,
      });
      try {
        const result = await client.request(
          zcodeProtocolMethods.sessionGoal,
          {
            sessionId: params.sessionId,
            inputId: params.inputId,
            action: params.action,
            objective: params.objective,
            expectedRevision: params.expectedRevision,
          },
          zcodeSessionGoalResultSchema,
        );
        logger.info(params.inputId, "ZCode Protocol session/goal 完成", {
          action: params.action,
          durationMs: Date.now() - startedAt,
          messageCount: result.snapshot.messages.length,
          responseLength: result.response?.length ?? 0,
          sessionId: params.sessionId,
          startedTurn: result.startedTurn,
          status: result.snapshot.session.status,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        return result;
      } catch (error) {
        logger.warn(params.inputId, "ZCode Protocol session/goal 失败", {
          action: params.action,
          durationMs: Date.now() - startedAt,
          message: error instanceof Error ? error.message : String(error),
          sessionId: params.sessionId,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        throw error;
      }
    },

    async closeSession(
      params: ZCodeAgentSessionTarget & {
        expectedPersistence?: "deferred" | "immediate";
      },
    ): Promise<boolean> {
      const route = currentSessionRoute(params);
      if (!route) return false;
      const result = await route.client.request(
        zcodeProtocolMethods.sessionClose,
        {
          sessionId: params.sessionId,
          ...(params.expectedPersistence
            ? { expectedPersistence: params.expectedPersistence }
            : {}),
        },
        zcodeSessionCloseResultSchema,
      );
      route.assertCurrent();
      // 旧 CLI 未说明 closed 时只能确认普通 close；不能把持久会话当作已释放的预热草稿。
      const closed = result.closed ?? !params.expectedPersistence;
      if (closed) forgetClosedSession(route.client, route.bound);
      return closed;
    },

    async releaseSessionsUnderDirectory(params) {
      // 物理进程可承载多个 workspace，清理时必须按原 session 的逻辑归属而非进程 cwd。
      const released: string[] = [];
      for (const runtime of processManager.listManagedProcesses()) {
        if (runtime.client.isDisposed) continue;
        const routes = new Map(clientSessions.get(runtime.client));
        const result = await runtime.client.request(
          zcodeProtocolMethods.sessionReleaseUnderDirectory,
          { directory: params.directory },
          zcodeSessionReleaseUnderDirectoryResultSchema,
        );
        for (const sessionId of result.released) {
          const route = routes.get(sessionId);
          if (route) forgetClosedSession(runtime.client, route);
        }
        released.push(...result.released);
        if (result.busy.length > 0) return { released, busy: result.busy };
      }
      return { released, busy: [] };
    },

    async queryCommandResult(input) {
      // 修复原因（2026-12-27）：对账必须在等待 Worker 前固定原路由与双键，旧调用不得读取另一代命令。
      const params = { ...input, key: { ...input.key } };
      if (!isSessionWriteWorkspace(params)) throw new Error("fault.command.workspaceMismatch");
      const query = commandsQueryParamsSchema.parse({ commands: [params.key] });
      const client = await getReadOnlyClient(params);
      const route = params.key.sessionId && clientSessions.get(client)?.get(params.key.sessionId);
      if (route && !sameWorkerRoute(route, params)) throw new Error("fault.command.workspaceMismatch");
      const result = await client.request(V4_METHODS.commandsQuery, query, commandsQueryResultSchema);
      assertCurrentWorker(client, params);
      if (route && clientSessions.get(client)?.get(route.sessionId) !== route) throw createRuntimeUnavailableError(params);
      const item = result.results[0];
      if (!item || result.results.length !== 1 || item.key.commandId !== params.key.commandId || item.key.sessionId !== params.key.sessionId ||
          (item.result !== "unknown" && item.result.commandId !== params.key.commandId)) {
        throw new Error("fault.command.commandMismatch");
      }
      return item.result;
    },

    async setModel(params: ZCodeAgentSetModelParams) {
      const startedAt = Date.now();
      const client = await getSessionClient(params);
      logger.info(undefined, "开始请求 ZCode Protocol session/setModel", {
        expectedRevision: params.expectedRevision ?? null,
        persistAsWorkspaceLastUsed: params.persistAsWorkspaceLastUsed ?? null,
        requestedModel: formatModelSelectionForLog(params.model),
        sessionId: params.sessionId,
        workspaceKey: resolveWorkspaceKey(params),
        workspacePath: params.workspacePath,
      });
      try {
        const snapshot = await client.request(
          zcodeProtocolMethods.sessionSetModel,
          {
            sessionId: params.sessionId,
            model: params.model,
            expectedRevision: params.expectedRevision,
            persistAsWorkspaceLastUsed: params.persistAsWorkspaceLastUsed,
          },
          zcodeSessionStateSnapshotSchema,
        );
        logger.info(undefined, "ZCode Protocol session/setModel 完成", {
          durationMs: Date.now() - startedAt,
          requestedModel: formatModelSelectionForLog(params.model),
          sessionId: params.sessionId,
          snapshotModel: formatModelSelectionForLog(snapshot.settings.model.current),
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        return snapshot;
      } catch (error) {
        logger.warn(undefined, "ZCode Protocol session/setModel 失败", {
          durationMs: Date.now() - startedAt,
          message: error instanceof Error ? error.message : String(error),
          requestedModel: formatModelSelectionForLog(params.model),
          sessionId: params.sessionId,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        throw error;
      }
    },

    async setThoughtLevel(params: ZCodeAgentSetThoughtLevelParams) {
      const client = await getSessionClient(params);
      const snapshot = await client.request(
        zcodeProtocolMethods.sessionSetThoughtLevel,
        {
          sessionId: params.sessionId,
          thoughtLevel: params.thoughtLevel,
          expectedRevision: params.expectedRevision,
          persistAsWorkspaceLastUsed: params.persistAsWorkspaceLastUsed,
        },
        zcodeSessionStateSnapshotSchema,
      );
      return snapshot;
    },

    async setMode(params: ZCodeAgentSetModeParams) {
      const client = await getSessionClient(params);
      return client.request(
        zcodeProtocolMethods.sessionSetMode,
        {
          sessionId: params.sessionId,
          mode: params.mode,
          expectedRevision: params.expectedRevision,
        },
        zcodeSessionStateSnapshotSchema,
      );
    },

    async respondSessionRuntimePreferences(
      params: ZCodeAgentRespondSessionRuntimePreferencesParams,
    ): Promise<void> {
      const pending = takePendingSessionRuntimePreferences(params.requestId);
      if (!pending) {
        logger.warn(undefined, "运行时偏好响应找不到 pending 请求", {
          event: "zcode_agent.runtime_preferences.response_without_pending",
          module: "services.zcode_agent",
          requestId: params.requestId,
        });
        throw new Error(`ZCode session runtime preferences request not found: ${params.requestId}`);
      }
      const responseContext = {
        event: "zcode_agent.runtime_preferences.host_response_received",
        module: "services.zcode_agent",
        requestId: params.requestId,
        scope: pending.request.scope,
        sessionId: pending.request.sessionId,
        workspaceKey: pending.workspaceKey,
      };
      if (params.resolution.status === "failed") {
        logger.warn(undefined, "Host 返回运行时偏好失败", {
          ...responseContext,
          error: params.resolution.message,
        });
        await pending.client.respondError(pending.protocolRequestId, {
          code: -32603,
          message: params.resolution.message,
        });
        return;
      }
      let preferences: ZCodeSessionRuntimePreferencesResult;
      try {
        preferences = zcodeSessionRuntimePreferencesResultSchema.parse(
          params.resolution.preferences,
        );
        // App 控制能力属于当前 Host 装配，不能由外部设置应答方声明。
        preferences.appControlEnabled = Boolean(options?.resolveAppControlService?.());
        // 远端组织态由远端 Host 读取；客户端设置回包不能覆盖本机目录事实。
        if (
          pending.request.scope === "runtime-materialization" &&
          options?.resolveSessionDirectories
        ) {
          preferences.additionalDirectories = await resolveSessionDirectories(
            { ...pending.workspace, sessionId: pending.request.sessionId },
            pending.request.directorySessionId,
          );
        }
      } catch (error) {
        logger.warn(undefined, "Host 返回运行时偏好格式非法", {
          ...responseContext,
          error: error instanceof Error ? error.message : String(error),
        });
        await pending.client.respondError(pending.protocolRequestId, {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      // 发送失败表示 transport 已关闭，不能误判为偏好校验失败并发送第二个响应。
      await pending.client.respond(pending.protocolRequestId, preferences);
      logger.info(undefined, "运行时偏好响应已回传 Agent", responseContext);
    },

    onDynamicSessionRuntimePreferencesRequest() {
      return (listener) => {
        const disposable = sessionRuntimePreferencesRequestEmitter.event(listener);
        for (const pending of pendingSessionRuntimePreferences.values()) {
          listener(pending.request);
        }
        return disposable;
      };
    },

    onDynamicSessionEvent(params: ZCodeAgentSessionSubscribeParams) {
      const emitter = getSessionEmitter(params);
      return (listener) => {
        // cancelled / retryTimer 的作用域是单个订阅者：调用方 dispose 时取消自己的重试，
        // 不影响共享 emitter 上的其他订阅者。
        let cancelled = false;
        let retryTimer: ReturnType<typeof setTimeout> | undefined;
        let subscriptionReady = false;
        const pendingLiveEvents: ZCodeAgentServiceEvent[] = [];
        const deliveredEventIds = new Set<string>();
        const deliveredEventIdOrder: string[] = [];
        const eventCoalescer =
          params.eventCoalescing?.mode === "background-summary"
            ? createBackgroundSessionEventCoalescer({
                emit: listener,
                flushDelayMs: params.eventCoalescing.intervalMs,
              })
            : null;

        const deliverToListener = (event: ZCodeAgentServiceEvent): void => {
          if (cancelled) {
            return;
          }
          if (event.type === "session.event") {
            const firstDelivery = rememberBoundedEventId(
              deliveredEventIds,
              deliveredEventIdOrder,
              event.event.eventId,
            );
            if (!firstDelivery) {
              return;
            }
          }
          // 性能优化：后台 task 只需要低频摘要，不能让不可见任务的 token/progress
          // 同频唤醒 renderer；active 订阅没有 eventCoalescing，仍保持实时 continuous。
          if (eventCoalescer) {
            eventCoalescer.accept(event);
            return;
          }
          listener(event);
        };

        const releaseBufferedLiveEvents = (): void => {
          if (subscriptionReady) {
            return;
          }
          subscriptionReady = true;
          const bufferedEvents = pendingLiveEvents.splice(0);
          for (const event of bufferedEvents) {
            deliverToListener(event);
          }
        };

        const subscription = emitter.event((event) => {
          if (cancelled) {
            return;
          }
          if (!subscriptionReady) {
            pendingLiveEvents.push(event);
            return;
          }
          deliverToListener(event);
        });

        const establishSubscription = async (attempt: number): Promise<void> => {
          if (cancelled) {
            return;
          }
          try {
            const client = await getReadOnlyClient(params);
            if (cancelled) {
              return;
            }
            const result = await client.request(
              zcodeProtocolMethods.sessionSubscribe,
              {
                sessionId: params.sessionId,
                deliveryKind: params.deliveryKind,
                afterSeq: params.afterSeq,
                includeSnapshot: params.includeSnapshot ?? false,
              },
              zcodeSessionSubscribeResultSchema,
            );
            if (cancelled) {
              return;
            }
            const replayEvents = result.events
              .map((event) => normalizeSessionEventSeq(params, event))
              .sort((left, right) => left.seq - right.seq || left.timestamp - right.timestamp);
            // session/subscribe 返回的是当前订阅者自己的 replay 缺口。
            // replay 不能 fire 到共享 emitter：会把历史事件重新广播给其他 live 订阅者，
            // 造成 UI 时间线里已完成工具被插回到当前模型输出之后。
            for (const event of replayEvents) {
              deliverToListener({ type: "session.event", event });
            }
            if (result.snapshot) {
              deliverToListener({
                type: "snapshot",
                snapshot: result.snapshot,
              });
            }
            releaseBufferedLiveEvents();
          } catch (error) {
            if (cancelled) {
              return;
            }
            if (attempt >= SESSION_SUBSCRIBE_MAX_ATTEMPTS - 1) {
              // 彻底失败时打 warn 让问题可观测，而不是无声失效。
              console.warn(
                formatLogPrefix("zcode-agent", process.pid),
                "session 订阅建立失败，已达最大重试次数，放弃",
                {
                  sessionId: params.sessionId,
                  workspaceKey: resolveWorkspaceKey(params),
                  attempts: attempt + 1,
                  message: error instanceof Error ? error.message : String(error),
                },
              );
              // 订阅失败后不再无限压住 live 事件；此时没有 replay 权威补洞，只能恢复 continuous 流。
              releaseBufferedLiveEvents();
              return;
            }
            const delay = Math.min(
              SESSION_SUBSCRIBE_RETRY_BASE_DELAY_MS * 2 ** attempt,
              SESSION_SUBSCRIBE_RETRY_MAX_DELAY_MS,
            );
            retryTimer = setTimeout(() => {
              retryTimer = undefined;
              void establishSubscription(attempt + 1);
            }, delay);
          }
        };

        void establishSubscription(0);

        return {
          dispose() {
            cancelled = true;
            if (retryTimer) {
              clearTimeout(retryTimer);
              retryTimer = undefined;
            }
            pendingLiveEvents.length = 0;
            eventCoalescer?.dispose();
            subscription.dispose();
          },
        };
      };
    },
  };
}

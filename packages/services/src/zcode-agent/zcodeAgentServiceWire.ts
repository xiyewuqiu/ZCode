import {
  sessionLifecycleSnapshotSchema,
} from "@zcode/shared";
import { isAuxiliarySessionKind } from "@zcode/shared";
import { createAppControlReverseRpc } from "#src/app-control/index.js";
import { SessionControlError } from "@zcode/session-control/contracts";
import {
  pluginUiToolResultNotificationSchema,
} from "@zcode/shared/mcp-apps";
import { randomUUID } from "node:crypto";
import { createTopicResourceBridge } from "./topicResourceBridge.js";
import { uploadTopicResourceToClient } from "./topicResourceUpload.js";
import {
  resolveWorkspaceKey,
  isRemoteWorkspaceIdentity,
  zcodePluginOperationProgressNotificationSchema,
  zcodeWorkspaceGenerateTextDeltaNotificationSchema,
  zcodeComputerUseOperationEventSchema,
  zcodeProtocolMethods,
  zcodeProtocolNotifications,
  zcodeSessionListResultSchema,
  zcodeSessionEventSchema,
  zcodeStateUpdatedNotificationSchema,
  type ProcessResourceCliLane,
} from "@zcode/shared";
import {
  buildWorkspaceRef,
} from "./zcodeAgentServiceCompatibility.js";
import type {
  ZCodeAgentWorkspaceTarget,
} from "./zcodeAgent.js";
import {
  conversationTopicWireCandidateSchema,
  conversationTelemetryFactSchema,
  turnAdmissionTelemetrySchema,
  turnFailureTelemetrySchema,
  cuaPermissionObservationSchema,
  sessionsIndexTopicWireCandidateSchema,
  V4_NOTIFICATIONS,
  workspaceConfigTopicWireCandidateSchema,
} from "@zcode/shared/zcode-protocol-v4";
import type { ZCodeProtocolClient } from "./zcodeProtocolClient.js";
import type { AgentServiceState } from "./zcodeAgentServiceState.js";
import type { AgentServiceRoutes } from "./zcodeAgentServiceRoutes.js";
import { logger } from "./zcodeAgentServiceInternals.js";
import { registerAgentRequests } from "./zcodeAgentServiceRequests.js";

/** 每条物理连接只装配一次，路由、通知、请求、关闭共用同一组 disposable。 */
export function createAgentClientWiring(state: AgentServiceState, routes: AgentServiceRoutes) {
  const {
    activeClientsByWorkspaceKey, assertCurrentWorker, childBindingRegistry, clientDisposables,
    clientSessions, clientWorkspaces, contextComposition, cuaOperationTurnTracker, cuaPermissionObservationEmitter,
    getConversationFrameEmitter, getConversationTelemetryFactEmitter, getSessionsIndexFrameEmitter,
    getWorkspaceConfigFrameEmitter, handleSessionEvent, handleStateUpdated, invalidateWorkspaceClient,
    options, pluginOperationProgressEmitters, pluginStartupDegradedEmitter, pluginUiToolResultEmitter,
    processManager, sessionLifecycleEmitter, v4ConnectionId, wiredClients, workspaceTextDeltaHandlers,
  } = state;
  const { rememberClientTarget, routeClientMessage } = routes;

  function wireClient(
    client: ZCodeProtocolClient,
    initialWorkspace: ZCodeAgentWorkspaceTarget,
    /**
     * 该 client 所属的进程泳道。CLI 进程不知道自己被哪个进程管理器拉起，
     * 因此资源样本的 lane 只能在这里按调用方补齐。
     */
    lane: ProcessResourceCliLane,
  ): void {
    rememberClientTarget(client, initialWorkspace);
    if (wiredClients.has(client)) {
      return;
    }
    wiredClients.add(client);
    const topicResources = new Map<string, ReturnType<typeof createTopicResourceBridge>>();
    const topicResourceRoute = (workspace: ZCodeAgentWorkspaceTarget) =>
      JSON.stringify([resolveWorkspaceKey(workspace), workspace.workspacePath, workspace.remoteSessionId]);
    const getTopicResources = (workspace: ZCodeAgentWorkspaceTarget) => {
      const key = topicResourceRoute(workspace);
      const existing = topicResources.get(key);
      if (existing) return existing;
      // 工作树和远端连接各用自己的取消域，不借用 active.workspace 指向的最后一次请求。
      const bridge = createTopicResourceBridge(() => {
        assertCurrentWorker(client, workspace);
        const resourceWorkspace = workspace;
        return {
          validate: (request, signal, trace) => {
            if (!options?.topicResourceValidator)
              throw new Error("Topic resource authorization is unavailable");
            return options.topicResourceValidator(
              { ...request, ...resourceWorkspace, trace },
              signal,
            );
          },
          read: (request, signal, trace) => {
            if (!options?.topicResourceExecutor)
              throw new Error("Topic attachment retrieval is unavailable on this host");
            return options.topicResourceExecutor(
              { ...request, ...resourceWorkspace, trace },
              signal,
            );
          },
          upload: (request, attachment, signal, trace) =>
            uploadTopicResourceToClient(
              client,
              v4ConnectionId,
              { ...resourceWorkspace, sessionId: request.taskId },
              attachment,
              signal,
              trace,
            ),
        };
      });
      topicResources.set(key, bridge);
      return bridge;
    };
    const appControlConnectionId = `app-control:${randomUUID()}`;
    const appControl = createAppControlReverseRpc({
      client,
      service: () => options?.resolveAppControlService?.(),
      onResponseError: (error) =>
        // 这条是唯一记录包装前原因的地方；debug 在生产构建里是 no-op，排查冷会话读取失败时
        // 完全看不到原因（2026-11-03 现场）。失败是可恢复的单次调用，用 warn 保留原因。
        logger.warn(undefined, "App control response failed", { error: String(error) }),
      bind: async ({ callerSessionId, callId, turnId, trace, signal }) => {
        // 共享 CLI 会承载多个 workspace，首次连接目录不再代表调用者。
        // 只按 Host 已登记的 session→workspace 归属路由，随后仍用持久会话事实复核。
        const callerWorkspace = clientSessions.get(client)?.get(callerSessionId);
        if (!callerWorkspace || lane !== "chat")
          throw new SessionControlError(
            "forbidden",
            "App caller workspace is not owned by this CLI",
          );
        const callerWorkspaceKey = resolveWorkspaceKey(callerWorkspace);
        const assertCurrent = () => {
          const active = activeClientsByWorkspaceKey.get(callerWorkspaceKey);
          if (active?.client !== client || client.isDisposed || signal.aborted ||
              clientSessions.get(client)?.get(callerSessionId) !== callerWorkspace ||
              processManager.getExistingClient(callerWorkspace) !== client)
            throw new SessionControlError("forbidden", "App caller connection is no longer active");
        };
        assertCurrent();
        const currentWorkspace = callerWorkspace;
        // callerSessionId 来自 CLI 工具运行上下文，但仍须由同一个实际连接的持久事实核对。
        // 不能信任模型参数或把未知 root 降级为当前路径中的任意会话。
        const { sessions } = await client.request(
          zcodeProtocolMethods.sessionList,
          { workspace: buildWorkspaceRef(currentWorkspace), sessionIds: [callerSessionId] },
          zcodeSessionListResultSchema,
        );
        const session = sessions.find((item) => item.sessionId === callerSessionId);
        if (
          !session ||
          isAuxiliarySessionKind(session.sessionKind) ||
          session.workspace.workspacePath !== currentWorkspace.workspacePath ||
          resolveWorkspaceKey(session.workspace) !== resolveWorkspaceKey(currentWorkspace)
        )
          throw new SessionControlError(
            "forbidden",
            "App caller is not a bound product root session",
          );
        assertCurrent();
        return {
          workspacePath: currentWorkspace.workspacePath,
          workspaceIdentity: currentWorkspace.workspaceIdentity,
          remoteSessionId: currentWorkspace.remoteSessionId,
          callerSessionId,
          callId,
          turnId,
          trace,
          signal,
          assertCurrent,
          sourceServerId: options?.appControlSourceServerId ?? "local",
          connectionId: appControlConnectionId,
        };
      },
    });
    const disposables = [
      {
        dispose() {
          for (const bridge of topicResources.values()) bridge.dispose();
          topicResources.clear();
        },
      },
      appControl,
      client.onNotification((message) => {
        const routed = routeClientMessage(client, message.params);
        const data = message.params as {
          sessionId?: unknown;
          taskId?: unknown;
          topic?: unknown;
          workspace?: unknown;
        } | null;
        if (!routed && (data?.sessionId || data?.taskId || data?.topic || data?.workspace)) return;
        const workspace = routed ?? initialWorkspace;
        // 管理泳道只发布自己的启动/插件进度，不得借用 chat 的 session 或本地权限副作用。
        if (message.method !== zcodeProtocolNotifications.pluginStartupDegraded &&
            message.method !== zcodeProtocolNotifications.pluginOperationProgress &&
            message.method !== zcodeProtocolNotifications.workspaceGenerateTextDelta &&
            (lane !== "chat" || !routed || activeClientsByWorkspaceKey.get(resolveWorkspaceKey(routed))?.client !== client)) return;
        if (message.method === zcodeProtocolMethods.sessionLifecycleChanged) {
          const parsed = sessionLifecycleSnapshotSchema.safeParse(message.params);
          if (parsed.success)
            sessionLifecycleEmitter.fire({
              workspaceKey: resolveWorkspaceKey(workspace),
              snapshot: parsed.data,
            });
          return;
        }
        if (message.method === zcodeProtocolNotifications.pluginStartupDegraded) {
          if (client.pluginStartupDegraded && !client.isDisposed)
            pluginStartupDegradedEmitter.fire({
              workspaceKey: resolveWorkspaceKey(workspace),
              client,
            });
          return;
        }
        if (message.method === zcodeProtocolNotifications.pluginOperationProgress) {
          const parsed = zcodePluginOperationProgressNotificationSchema.safeParse(message.params);
          if (parsed.success) {
            pluginOperationProgressEmitters.get(parsed.data.operationId)?.fire(parsed.data);
          } else {
            logger.warn(undefined, "丢弃无效 ZCode Protocol 插件操作进度", {
              issues: parsed.error.issues.map((issue) => ({
                code: issue.code,
                message: issue.message,
                path: issue.path.join("."),
              })),
            });
          }
          return;
        }
        if (message.method === zcodeProtocolNotifications.workspaceGenerateTextDelta) {
          const parsed = zcodeWorkspaceGenerateTextDeltaNotificationSchema.safeParse(
            message.params,
          );
          if (parsed.success && parsed.data.text.length > 0) {
            workspaceTextDeltaHandlers.get(parsed.data.operationId)?.(client, parsed.data.text);
          }
          return;
        }

        if (message.method === zcodeProtocolMethods.computerUseOperationEvent) {
          const parsed = zcodeComputerUseOperationEventSchema.safeParse(message.params);
          if (parsed.success) {
            // v4 会话不会投影 legacy session/event，CUA 提示必须直接消费 runtime sideband，
            // 避免把两条独立事件流的 sequenceNumber/seq 混为同一顺序域。
            cuaOperationTurnTracker?.accept(workspace, parsed.data);
          } else {
            logger.warn(undefined, "丢弃无效 ZCode Protocol Computer Use operation event", {
              issues: parsed.error.issues.map((issue) => ({
                code: issue.code,
                message: issue.message,
                path: issue.path.join("."),
              })),
              workspaceKey: resolveWorkspaceKey(workspace),
            });
          }
          return;
        }

        if (message.method === "session/event") {
          const parsed = zcodeSessionEventSchema.safeParse(message.params);
          if (parsed.success) {
            handleSessionEvent(workspace, parsed.data);
          } else {
            const rawParams =
              typeof message.params === "object" && message.params !== null
                ? (message.params as Record<string, unknown>)
                : {};
            logger.warn(
              typeof rawParams.traceId === "string" ? rawParams.traceId : undefined,
              "丢弃无效 ZCode Protocol session event",
              {
                eventId: rawParams.eventId,
                issues: parsed.error.issues.map((issue) => ({
                  code: issue.code,
                  message: issue.message,
                  path: issue.path.join("."),
                })),
                sessionId: rawParams.sessionId,
                type: rawParams.type,
              },
            );
          }
          return;
        }

        if (message.method === "state.updated") {
          const parsed = zcodeStateUpdatedNotificationSchema.safeParse(message.params);
          if (parsed.success) {
            handleStateUpdated(workspace, parsed.data);
          }
          return;
        }

        if (message.method === V4_NOTIFICATIONS.turnAdmissionTelemetry) {
          const parsed = turnAdmissionTelemetrySchema.safeParse(message.params);
          if (parsed.success) {
            getConversationTelemetryFactEmitter(workspace).fire(parsed.data);
          } else logger.debug(undefined, "丢弃无效会话接纳遥测通知");
          return;
        }
        if (message.method === V4_NOTIFICATIONS.turnFailureTelemetry) {
          const parsed = turnFailureTelemetrySchema.safeParse(message.params);
          if (parsed.success) {
            getConversationTelemetryFactEmitter(workspace).fire(parsed.data);
          } else logger.debug(undefined, "丢弃无效失败轮归因遥测通知");
          return;
        }
        if (contextComposition.handleNotification(workspace, message)) return;
        if (message.method === V4_NOTIFICATIONS.conversationTelemetryFact) {
          const parsed = conversationTelemetryFactSchema.safeParse(message.params);
          if (parsed.success && parsed.data.kind !== "plugin.discovery") {
            getConversationTelemetryFactEmitter(workspace).fire(parsed.data);
          } else if (!parsed.success) {
            logger.warn(undefined, "丢弃无效 v4 conversation telemetry fact", {
              issues: parsed.error.issues.map((issue) => ({
                code: issue.code,
                message: issue.message,
                path: issue.path.join("."),
              })),
              workspaceKey: resolveWorkspaceKey(workspace),
            });
          }
          return;
        }

        if (message.method === V4_NOTIFICATIONS.pluginUiToolResult) {
          const parsed = pluginUiToolResultNotificationSchema.safeParse(message.params);
          // 只接受当前本地 runtime；旧进程迟到结果和远程客户端不能在本窗口创建 UI。
          if (
            parsed.success &&
            !workspace.remoteSessionId &&
            !isRemoteWorkspaceIdentity(workspace.workspaceIdentity ?? "") &&
            activeClientsByWorkspaceKey.get(resolveWorkspaceKey(workspace))?.client === client
          ) {
            pluginUiToolResultEmitter.fire({
              ...parsed.data,
              workspacePath: workspace.workspacePath,
              ...(workspace.workspaceIdentity
                ? { workspaceIdentity: workspace.workspaceIdentity }
                : {}),
            });
          }
          return;
        }
        if (message.method === V4_NOTIFICATIONS.cuaPermissionObservation) {
          const parsed = cuaPermissionObservationSchema.safeParse(message.params);
          if (
            parsed.success &&
            !workspace.remoteSessionId &&
            !(workspace.workspaceIdentity && isRemoteWorkspaceIdentity(workspace.workspaceIdentity))
          ) {
            cuaPermissionObservationEmitter.fire({
              ...parsed.data,
              workspacePath: workspace.workspacePath,
              ...(workspace.workspaceIdentity
                ? { workspaceIdentity: workspace.workspaceIdentity }
                : {}),
            });
          } else if (!parsed.success) {
            // 原因：权限观察会触发 renderer 副作用，未知字段必须 fail closed，不能宽松透传。
            logger.warn(undefined, "丢弃无效 v4 CUA 权限观察", {
              issues: parsed.error.issues.map((issue) => ({
                code: issue.code,
                message: issue.message,
                path: issue.path.join("."),
              })),
              workspaceKey: resolveWorkspaceKey(workspace),
            });
          }
          return;
        }

        if (message.method === V4_NOTIFICATIONS.conversationFrame) {
          // 同一通知也载 sessions-index 帧，按 topic 前缀分流到列表 emitter
          // （否则会被 conversation schema 校验丢弃）。
          const topic = (message.params as { topic?: unknown } | null)?.topic;
          if (typeof topic === "string" && topic.startsWith("sessions-index/")) {
            const indexParsed = sessionsIndexTopicWireCandidateSchema.safeParse(message.params);
            if (indexParsed.success) {
              getSessionsIndexFrameEmitter(workspace).fire(indexParsed.data);
            } else {
              logger.warn(undefined, "丢弃无效 v4 sessions-index frame", {
                issues: indexParsed.error.issues.map((issue) => ({
                  code: issue.code,
                  message: issue.message,
                  path: issue.path.join("."),
                })),
                workspaceKey: resolveWorkspaceKey(workspace),
              });
            }
            return;
          }
          if (typeof topic === "string" && topic.startsWith("workspace-config/")) {
            const configParsed = workspaceConfigTopicWireCandidateSchema.safeParse(message.params);
            if (configParsed.success) {
              getWorkspaceConfigFrameEmitter(workspace).fire(configParsed.data);
            } else {
              logger.warn(undefined, "丢弃无效 v4 workspace-config frame", {
                issues: configParsed.error.issues.map((issue) => ({
                  code: issue.code,
                  message: issue.message,
                  path: issue.path.join("."),
                })),
                workspaceKey: resolveWorkspaceKey(workspace),
              });
            }
            return;
          }
          const parsed = conversationTopicWireCandidateSchema.safeParse(message.params);
          if (parsed.success) {
            getConversationFrameEmitter(workspace).fire(parsed.data);
          } else {
            logger.warn(undefined, "丢弃无效 v4 conversation frame", {
              issues: parsed.error.issues.map((issue) => ({
                code: issue.code,
                message: issue.message,
                path: issue.path.join("."),
              })),
              workspaceKey: resolveWorkspaceKey(workspace),
            });
          }
          return;
        }
      }),
      registerAgentRequests(state, routes, client, lane, {
        appControl, getTopicResources, topicResourceRoute, topicResources,
      }),
      client.onClose(() => {
        childBindingRegistry.clearClient(client);
        for (const key of clientWorkspaces.get(client)?.keys() ?? [])
          invalidateWorkspaceClient(key, client);
        clientWorkspaces.delete(client);
        clientSessions.delete(client);
      }),
    ];
    clientDisposables.set(client, disposables);
  }

  return wireClient;
}

import {
  V4_SESSION_DELETION_PREVIEW_BATCH_MAX,
  v4SessionDeletionPreviewSchema,
  v4SessionDeletionPreviewBatchResultSchema,
  v4SessionDeletionResultSchema,
  type V4SessionDeletionPreviewBatchItem,
} from "@zcode/shared/zcode-protocol-v4";
import { sessionDebugSnapshotSchema } from "@zcode/shared";
import {
  sameSessionWriteRoute as sameWorkerRoute,
} from "./sessionWriteAdmission.js";
import {
  resolveWorkspaceKey,
  type TraceId,
  zcodeWorkspaceMcpTrustResultSchema,
  zcodeProtocolMethods,
  zcodeSessionEventsResultSchema,
  zcodeSessionListResultSchema,
  zcodeSessionSubagentsResultSchema,
  zcodeSessionMessagesResultSchema,
  zcodeSessionStateSnapshotSchema,
  zcodeWorkspacePresentationSchema,
  zcodeWorkspaceHookTrustGrantResultSchema,
} from "@zcode/shared";
import {
  buildSessionCreateParams,
  buildSessionResumeParams,
  buildWorkspaceRef,
  getMcpServerCount,
  getMcpServerNames,
  getSessionCreateCompatFields,
  getSessionResumeCompatFields,
  isClosedStdioTransportError,
  isProtocolMethodNotFoundError,
} from "./zcodeAgentServiceCompatibility.js";
import type {
  ZCodeWorkspacePresentation,
} from "@zcode/shared";
import type {
  IZCodeAgentService,
  ZCodeAgentAppUsageParams,
  ZCodeAgentCreateSessionParams,
  ZCodeAgentGrantWorkspaceHookTrustParams,
  ZCodeAgentListSessionsParams,
  ZCodeAgentListSessionSubagentsParams,
  ZCodeAgentReadWorkspacePresentationParams,
  ZCodeAgentReadSessionEventsParams,
  ZCodeAgentReadSessionMessagesParams,
  ZCodeAgentReadSessionParams,
  ZCodeAgentResumeSessionParams,
  ZCodeAgentTaskTokenUsageParams,
  ZCodeAgentWorkspaceTarget,
} from "./zcodeAgent.js";
import {
  V4_METHODS,
  v4ConversationUsageResultSchema,
  v4UsageStatsResultSchema,
  v4SessionDataMeasureResultSchema,
  v4SessionDataPurgeResultSchema,
} from "@zcode/shared/zcode-protocol-v4";
import type { ZCodeProtocolClient } from "./zcodeProtocolClient.js";
import type { AgentServiceRuntime } from "./zcodeAgentServiceClients.js";
import {
  createRuntimeUnavailableError, formatModelSelectionForLog, logger, sessionDeletionErrorCode, sessionEventKey,
} from "./zcodeAgentServiceInternals.js";

type SessionMethods = Pick<IZCodeAgentService,
  | "createSession"
  | "resumeSession"
  | "listSessions"
  | "listSessionSubagents"
  | "getAppUsageStats"
  | "previewSessionDeletion"
  | "previewSessionDeletions"
  | "executeSessionDeletion"
  | "measureSessionData"
  | "purgeSessionData"
  | "getTaskTokenUsage"
  | "readSession"
  | "readSessionMessages"
  | "readSessionDebug"
  | "readSessionEvents"
  | "readWorkspacePresentation"
  | "grantWorkspaceHookTrust"
  | "setWorkspaceMcpTrust"
>;

export function createSessionMethods(runtime: AgentServiceRuntime): SessionMethods {
  const {
    activeClientsByWorkspaceKey, assertCurrentWorker, clientSessions, getSessionTraceId,
    invalidateWorkspaceClient, rememberSessionTrace, sessionTraceIdBySessionKey,
  } = runtime.state;
  const { forgetClosedSession, rememberClientTarget } = runtime.routes;
  const {
    awaitQueuedDynamicWorkflowPolicy, refreshAgentProviderRegistry, resolveDynamicWorkflowSessionFlags,
  } = runtime.policy;
  const {
    deletionWireParams, getReadOnlyClient, getSessionClient, isLocalActiveWorkspaceClient,
    readSessionDirectories, resolveGlobalSavedWorkflowCarrier, sessionDeletionClient,
  } = runtime.clients;

  return {
    async createSession(params: ZCodeAgentCreateSessionParams) {
      const startedAt = Date.now();
      const client = await getSessionClient(params);
      await refreshAgentProviderRegistry({
        client,
        reason: "session_create",
      });
      const sessionTraceId = params.sessionTraceId;
      logger.info(sessionTraceId, "开始请求 ZCode Protocol session/create", {
        hasInitialModel: params.model !== undefined,
        hasInitialThoughtLevel: params.thoughtLevel !== undefined,
        initialModel: formatModelSelectionForLog(params.model),
        mcpServerCount: getMcpServerCount(params),
        mcpServerNames: getMcpServerNames(params),
        persistence: params.persistence,
        workspaceKey: resolveWorkspaceKey(params),
        workspacePath: params.workspacePath,
      });
      // 灰度在 client 就绪时已判定，这里是进程内已解析 promise 的再次 await（不打远端）。
      const dynamicWorkflowFlags = await resolveDynamicWorkflowSessionFlags(client);
      try {
        const snapshot = await client.request(
          zcodeProtocolMethods.sessionCreate,
          buildSessionCreateParams({ ...params, ...dynamicWorkflowFlags }),
          zcodeSessionStateSnapshotSchema,
          sessionTraceId ? { trace: { traceId: sessionTraceId } } : undefined,
        );
        assertCurrentWorker(client, params);
        if (params.sessionId && snapshot.session.sessionId !== params.sessionId) {
          throw new Error("fault.command.sessionMismatch");
        }
        rememberClientTarget(client, params, snapshot.session.sessionId);
        rememberSessionTrace({ ...params, sessionId: snapshot.session.sessionId }, snapshot);
        logger.info(sessionTraceId, "ZCode Protocol session/create 完成", {
          durationMs: Date.now() - startedAt,
          messageCount: snapshot.messages.length,
          modelCurrent: formatModelSelectionForLog(snapshot.settings.model.current),
          mcpServerCount: getMcpServerCount(params),
          persistence: params.persistence,
          sessionId: snapshot.session.sessionId,
          snapshotTraceId: snapshot.session.traceId ?? null,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        return snapshot;
      } catch (error) {
        const compatFields = getSessionCreateCompatFields(error);
        if (compatFields.length === 0) {
          logger.warn(sessionTraceId, "ZCode Protocol session/create 失败", {
            durationMs: Date.now() - startedAt,
            message: error instanceof Error ? error.message : String(error),
            persistence: params.persistence,
            workspaceKey: resolveWorkspaceKey(params),
            workspacePath: params.workspacePath,
          });
          throw error;
        }
        logger.warn(sessionTraceId, "ZCode Protocol session/create 命中新旧协议兼容重试", {
          compatFields,
          durationMs: Date.now() - startedAt,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        // host/UI 可能已经发送新版 session/create 可选字段，但本地打包、
        // 远端部署或仍存活的旧 app-server 还在使用旧 strict schema。只对已知
        // 可选字段降级重试，避免 thoughtLevel/persistence 版本差阻塞首发创建。
        const snapshot = await client.request(
          zcodeProtocolMethods.sessionCreate,
          buildSessionCreateParams({ ...params, ...dynamicWorkflowFlags }, new Set(compatFields)),
          zcodeSessionStateSnapshotSchema,
          sessionTraceId ? { trace: { traceId: sessionTraceId } } : undefined,
        );
        assertCurrentWorker(client, params);
        if (params.sessionId && snapshot.session.sessionId !== params.sessionId) {
          throw new Error("fault.command.sessionMismatch");
        }
        rememberClientTarget(client, params, snapshot.session.sessionId);
        rememberSessionTrace({ ...params, sessionId: snapshot.session.sessionId }, snapshot);
        if (!compatFields.includes("thoughtLevel") || !params.thoughtLevel) {
          logger.info(sessionTraceId, "ZCode Protocol session/create 兼容重试完成", {
            durationMs: Date.now() - startedAt,
            sessionId: snapshot.session.sessionId,
            snapshotTraceId: snapshot.session.traceId ?? null,
            workspaceKey: resolveWorkspaceKey(params),
            workspacePath: params.workspacePath,
          });
          return snapshot;
        }
        // 旧 create schema 不认识 thoughtLevel 时，创建后再走旧协议已有的
        // session/setThoughtLevel，保证首轮 prompt 仍使用用户在工具栏选择的推理强度。
        const snapshotWithThoughtLevel = await client.request(
          zcodeProtocolMethods.sessionSetThoughtLevel,
          {
            sessionId: snapshot.session.sessionId,
            thoughtLevel: params.thoughtLevel,
            persistAsWorkspaceLastUsed: true,
          },
          zcodeSessionStateSnapshotSchema,
          sessionTraceId ? { trace: { traceId: sessionTraceId } } : undefined,
        );
        assertCurrentWorker(client, params);
        if (snapshotWithThoughtLevel.session.sessionId !== snapshot.session.sessionId) {
          throw new Error("fault.command.sessionMismatch");
        }
        rememberSessionTrace(
          { ...params, sessionId: snapshotWithThoughtLevel.session.sessionId },
          snapshotWithThoughtLevel,
        );
        logger.info(
          sessionTraceId,
          "ZCode Protocol session/create 兼容重试后设置 thoughtLevel 完成",
          {
            durationMs: Date.now() - startedAt,
            sessionId: snapshot.session.sessionId,
            snapshotTraceId: snapshotWithThoughtLevel.session.traceId ?? null,
            workspaceKey: resolveWorkspaceKey(params),
            workspacePath: params.workspacePath,
          },
        );
        return snapshotWithThoughtLevel;
      }
    },

    async resumeSession(params: ZCodeAgentResumeSessionParams) {
      const client = await getSessionClient(params);
      params = {
        ...params,
        additionalDirectories:
          params.additionalDirectories ?? (await readSessionDirectories(client, params)),
      };
      const startedAt = Date.now();
      await refreshAgentProviderRegistry({
        client,
        reason: "session_resume",
      });
      const cachedTraceId = getSessionTraceId(params);
      // 冷恢复同样按 Host 的灰度判定下发，否则恢复出来的会话会丢掉工作流工具簇。
      const dynamicWorkflowFlags = await resolveDynamicWorkflowSessionFlags(client);
      logger.info(cachedTraceId, "开始请求 ZCode Protocol session/resume", {
        mcpServerCount: getMcpServerCount(params),
        mcpServerNames: getMcpServerNames(params),
        modelHint: params.model ?? null,
        sessionId: params.sessionId,
        workspaceKey: resolveWorkspaceKey(params),
        workspacePath: params.workspacePath,
      });
      try {
        const snapshot = await client.request(
          zcodeProtocolMethods.sessionResume,
          buildSessionResumeParams({ ...params, ...dynamicWorkflowFlags }),
          zcodeSessionStateSnapshotSchema,
        );
        assertCurrentWorker(client, params);
        if (snapshot.session.sessionId !== params.sessionId) throw new Error("fault.command.sessionMismatch");
        const sessionTraceId = rememberSessionTrace(params, snapshot) ?? cachedTraceId;
        logger.info(sessionTraceId, "ZCode Protocol session/resume 完成", {
          durationMs: Date.now() - startedAt,
          messageCount: snapshot.messages.length,
          modelCurrent: formatModelSelectionForLog(snapshot.settings.model.current),
          mcpServerCount: getMcpServerCount(params),
          sessionId: params.sessionId,
          snapshotTraceId: snapshot.session.traceId ?? null,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        return snapshot;
      } catch (error) {
        const compatFields = getSessionResumeCompatFields(error);
        if (compatFields.length === 0) {
          logger.warn(cachedTraceId, "ZCode Protocol session/resume 失败", {
            durationMs: Date.now() - startedAt,
            message: error instanceof Error ? error.message : String(error),
            sessionId: params.sessionId,
            workspaceKey: resolveWorkspaceKey(params),
            workspacePath: params.workspacePath,
          });
          throw error;
        }
        logger.warn(cachedTraceId, "ZCode Protocol session/resume 命中新旧协议兼容重试", {
          compatFields,
          durationMs: Date.now() - startedAt,
          sessionId: params.sessionId,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        const snapshot = await client.request(
          zcodeProtocolMethods.sessionResume,
          buildSessionResumeParams({ ...params, ...dynamicWorkflowFlags }, new Set(compatFields)),
          zcodeSessionStateSnapshotSchema,
        );
        assertCurrentWorker(client, params);
        if (snapshot.session.sessionId !== params.sessionId) throw new Error("fault.command.sessionMismatch");
        const sessionTraceId = rememberSessionTrace(params, snapshot) ?? cachedTraceId;
        logger.info(sessionTraceId, "ZCode Protocol session/resume 兼容重试完成", {
          durationMs: Date.now() - startedAt,
          sessionId: params.sessionId,
          snapshotTraceId: snapshot.session.traceId ?? null,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        return snapshot;
      }
    },

    async listSessions(params: ZCodeAgentListSessionsParams) {
      const client = await getReadOnlyClient(params, params.runtimePolicy);
      const result = await client.request(
        zcodeProtocolMethods.sessionList,
        {
          workspace: buildWorkspaceRef(params),
          limit: params.limit,
          ...(params.sessionIds ? { sessionIds: params.sessionIds } : {}),
        },
        zcodeSessionListResultSchema,
      );
      for (const session of result.sessions) {
        if (session.traceId) {
          sessionTraceIdBySessionKey.set(
            sessionEventKey({ ...params, sessionId: session.sessionId }),
            session.traceId as TraceId,
          );
        }
      }
      return result.sessions;
    },

    async listSessionSubagents(params: ZCodeAgentListSessionSubagentsParams) {
      const client = await getReadOnlyClient(params);
      return client.request(
        zcodeProtocolMethods.sessionSubagents,
        {
          sessionId: params.sessionId,
          endedCursor: params.endedCursor,
          endedLimit: params.endedLimit ?? 20,
        },
        zcodeSessionSubagentsResultSchema,
      );
    },

    async getAppUsageStats(params: ZCodeAgentAppUsageParams) {
      // usage 表位于全局 session 库；复用任意已连接的 workspace client 即可拿到全应用范围数据。
      const active = activeClientsByWorkspaceKey.values().next().value;
      if (!active) {
        throw new Error("no_active_workspace");
      }
      // usage/stats → v4/usage/stats（additive query，事实源在 CLI usage store，
      // 载荷同形；旧词消费清零，CLI 旧 case 留到旧词删除之时）。
      await active.interactionPreferencesReady;
      assertCurrentWorker(active.client, active.workspace);
      return active.client.request(
        V4_METHODS.usageStats,
        { range: params.range, timeZone: params.timeZone },
        v4UsageStatsResultSchema,
      );
    },

    async previewSessionDeletion(params) {
      const client = await sessionDeletionClient(params.workspace);
      return client.request(
        V4_METHODS.sessionDeletionPreview,
        deletionWireParams(params),
        v4SessionDeletionPreviewSchema,
      );
    },
    async previewSessionDeletions(params) {
      // 修复原因：逐项预检让 CLI 每项各扫一遍全表（N×13 次同步扫描）。按实际 CLI client 分组，
      // 同一 client 整批一次扫描；某组失败只把该组各项记为错误，不影响其他组。
      const results: V4SessionDeletionPreviewBatchItem[] = [];
      const clients = new Map<string, Promise<ZCodeProtocolClient>>();
      const groups = new Map<ZCodeProtocolClient, number[]>();
      for (const [index, item] of params.items.entries()) {
        const workspace: ZCodeAgentWorkspaceTarget = item.workspace;
        const key = JSON.stringify([
          resolveWorkspaceKey(workspace),
          workspace.workspacePath,
          workspace.remoteSessionId?.trim() || null,
        ]);
        let client = clients.get(key);
        if (!client) {
          client = sessionDeletionClient(item.workspace);
          clients.set(key, client);
        }
        try {
          const resolved = await client;
          groups.set(resolved, [...(groups.get(resolved) ?? []), index]);
        } catch (error) {
          results[index] = { error: { code: sessionDeletionErrorCode(error) } };
        }
      }
      for (const [client, group] of groups)
        for (let start = 0; start < group.length; start += V4_SESSION_DELETION_PREVIEW_BATCH_MAX) {
          const indexes = group.slice(start, start + V4_SESSION_DELETION_PREVIEW_BATCH_MAX);
          const items = indexes.map((index) => deletionWireParams(params.items[index]!));
          let batch: V4SessionDeletionPreviewBatchItem[];
          try {
            batch = await client
              .request(
                V4_METHODS.sessionDeletionPreviewBatch,
                { items },
                v4SessionDeletionPreviewBatchResultSchema,
              )
              .then((result) => result.results)
              .catch(async (error: unknown) => {
                // 旧 CLI 不认识批量方法时逐项回退，结果语义不变。
                if (!isProtocolMethodNotFoundError(error)) throw error;
                const fallback: V4SessionDeletionPreviewBatchItem[] = [];
                for (const item of items)
                  fallback.push(
                    await client
                      .request(
                        V4_METHODS.sessionDeletionPreview,
                        item,
                        v4SessionDeletionPreviewSchema,
                      )
                      .then(
                        (preview) => ({ preview }),
                        (itemError: unknown) => ({
                          error: { code: sessionDeletionErrorCode(itemError) },
                        }),
                      ),
                  );
                return fallback;
              });
            if (batch.length !== items.length) throw new Error("session-data.unavailable");
          } catch (error) {
            const code = sessionDeletionErrorCode(error);
            batch = items.map(() => ({ error: { code } }));
          }
          indexes.forEach((index, position) => {
            results[index] = batch[position]!;
          });
        }
      return { results };
    },
    async executeSessionDeletion(params) {
      const client = await sessionDeletionClient(params.workspace);
      const bound = clientSessions.get(client)?.get(params.sessionId);
      if (bound && !sameWorkerRoute(bound, params.workspace)) throw createRuntimeUnavailableError(params.workspace);
      const result = await client.request(
        V4_METHODS.sessionDeletionExecute,
        deletionWireParams(params),
        v4SessionDeletionResultSchema,
      );
      if (result.sessionId !== params.sessionId) throw new Error("fault.command.sessionMismatch");
      // 管理进程可以代为清理未加载的历史。只有本次原 Worker 的原会话才能撤销其物理路由。
      if (bound && result.status === "deleted") {
        if (clientSessions.get(client)?.get(params.sessionId) !== bound) throw createRuntimeUnavailableError(bound);
        forgetClosedSession(client, bound);
      }
      return result;
    },

    async measureSessionData(params) {
      // 只读测量：和全局工作流同一载体选择（本机已活跃 runtime，否则管理面进程）。
      const { client } = await resolveGlobalSavedWorkflowCarrier();
      return client.request(
        V4_METHODS.sessionDataMeasure,
        { sessionIds: params.sessionIds, directories: params.directories },
        v4SessionDataMeasureResultSchema,
      );
    },

    async purgeSessionData({ workspace, ...params }) {
      if (!isLocalActiveWorkspaceClient(workspace)) throw new Error("project.data-local-only");
      // 会话可能已加载在该 cwd 的 Agent 进程里：必须由那个进程删除，它才能判断运行中并释放会话；
      // 绝不为删除拉起该项目的 Agent（文件夹可能已不存在），没有进程时交给管理面进程。
      const client = await sessionDeletionClient(workspace);
      return client.request(V4_METHODS.sessionDataPurge, params, v4SessionDataPurgeResultSchema);
    },

    async getTaskTokenUsage(params: ZCodeAgentTaskTokenUsageParams) {
      const client = await getReadOnlyClient(params);
      // session/usage → v4/conversation/usage（同上；task 是 UI 投影概念，
      // v4 名字空间落位 conversation）。
      return client.request(
        V4_METHODS.conversationUsage,
        { sessionId: params.sessionId },
        v4ConversationUsageResultSchema,
      );
    },

    async readSession(params: ZCodeAgentReadSessionParams) {
      const client = await getReadOnlyClient(params, params.runtimePolicy);
      const snapshot = await client.request(
        zcodeProtocolMethods.sessionRead,
        {
          sessionId: params.sessionId,
          deliveryKind: params.deliveryKind,
          messageLimit: params.messageLimit,
          afterSeq: params.afterSeq,
          contentProfile: params.contentProfile,
        },
        zcodeSessionStateSnapshotSchema,
      );
      rememberSessionTrace(params, snapshot);
      return snapshot;
    },

    async readSessionMessages(params: ZCodeAgentReadSessionMessagesParams) {
      const client = await getReadOnlyClient(params);
      const result = await client.request(
        zcodeProtocolMethods.sessionMessages,
        {
          sessionId: params.sessionId,
          afterMessageId: params.afterMessageId,
          limit: params.limit,
          direction: params.direction,
        },
        zcodeSessionMessagesResultSchema,
      );
      return result.messages;
    },

    async readSessionDebug(params) {
      const client = await getReadOnlyClient(params, "existing-only");
      return client.request(
        zcodeProtocolMethods.sessionDebug,
        { sessionId: params.sessionId },
        sessionDebugSnapshotSchema,
      );
    },

    async readSessionEvents(params: ZCodeAgentReadSessionEventsParams) {
      const client = await getReadOnlyClient(params, params.runtimePolicy);
      const result = await client.request(
        zcodeProtocolMethods.sessionEvents,
        {
          sessionId: params.sessionId,
          afterSeq: params.afterSeq,
          limit: params.limit,
        },
        zcodeSessionEventsResultSchema,
      );
      return result.events;
    },

    async readWorkspacePresentation(params: ZCodeAgentReadWorkspacePresentationParams) {
      const startedAt = Date.now();
      logger.info(undefined, "开始请求 ZCode Protocol workspace/readPresentation", {
        workspaceKey: resolveWorkspaceKey(params),
        workspacePath: params.workspacePath,
      });
      try {
        let presentation: ZCodeWorkspacePresentation | undefined;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const client = await getReadOnlyClient(params);
          try {
            // slash 目录里的 `workflow` 由 CLI 缓存的策略决定；先等已排队的重发，
            // 见 awaitQueuedDynamicWorkflowPolicy。
            await awaitQueuedDynamicWorkflowPolicy(client);
            presentation = await client.request(
              zcodeProtocolMethods.workspaceReadPresentation,
              { workspace: buildWorkspaceRef(params) },
              zcodeWorkspacePresentationSchema,
            );
            break;
          } catch (error) {
            if (attempt > 0 || !isClosedStdioTransportError(error)) {
              throw error;
            }
            // 读取 workspace 状态时，配置更新可能正好重启该 workspace Agent。
            // 旧 client 已取得但尚未发送请求，stdio transport 就被关闭；只读请求重新获取
            // 当前 client 并重试一次，避免把生命周期竞态直接暴露给用户。
            logger.warn(
              undefined,
              "workspace/readPresentation 命中已关闭 transport，重新获取 Agent",
              {
                workspaceKey: resolveWorkspaceKey(params),
                workspacePath: params.workspacePath,
              },
            );
            const workspaceKey = resolveWorkspaceKey(params);
            if (activeClientsByWorkspaceKey.get(workspaceKey)?.client === client) {
              // transport.send 可能先观察到关闭，而 onClose 清理尚未执行；统一走 identity-
              // guarded invalidation，避免只删 active entry 却遗留 preference/model sync 状态。
              invalidateWorkspaceClient(workspaceKey, client);
            }
          }
        }
        if (!presentation) {
          throw new Error("ZCode Protocol workspace/readPresentation did not return a result");
        }
        logger.info(undefined, "ZCode Protocol workspace/readPresentation 完成", {
          durationMs: Date.now() - startedAt,
          slashCommandCount: presentation.slashCommands.length,
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        return presentation;
      } catch (error) {
        logger.warn(undefined, "ZCode Protocol workspace/readPresentation 失败", {
          durationMs: Date.now() - startedAt,
          message: error instanceof Error ? error.message : String(error),
          workspaceKey: resolveWorkspaceKey(params),
          workspacePath: params.workspacePath,
        });
        throw error;
      }
    },

    async grantWorkspaceHookTrust(params: ZCodeAgentGrantWorkspaceHookTrustParams) {
      // 没有 task 时仍允许显式预信任，但只启动 read-only Agent 控制面；不能为了
      // Settings 操作伪造 session，也不能要求 provider/model 已就绪。
      const client = await getReadOnlyClient(params);
      return client.request(
        zcodeProtocolMethods.workspaceHookTrustGrant,
        {
          workspace: buildWorkspaceRef(params),
          bundleDigest: params.bundleDigest,
          hookDeclarationDigest: params.hookDeclarationDigest,
        },
        zcodeWorkspaceHookTrustGrantResultSchema,
      );
    },

    async setWorkspaceMcpTrust(params) {
      const client = await getReadOnlyClient(params);
      return client.request(
        zcodeProtocolMethods.workspaceMcpTrust,
        {
          workspace: buildWorkspaceRef(params),
          serverName: params.serverName,
          declarationDigest: params.declarationDigest,
          trusted: params.trusted,
        },
        zcodeWorkspaceMcpTrustResultSchema,
      );
    },
  };
}

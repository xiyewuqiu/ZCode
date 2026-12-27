import { credentialCipherRequestSchema } from "@zcode/shared";
import {
  executeCredentialCipherRequest,
} from "@zcode/shared/credential-security";
import {
  channelReplyRequestSchema,
} from "@zcode/shared";
import { randomUUID } from "node:crypto";
import {
  zcodeTopicResourceCancelParamsSchema,
} from "@zcode/shared";
import type { IDisposable } from "@zcode/rpc";
import {
  subagentRuntimeConfigSchema,
  zcodeSubagentsReadRuntimeConfigParamsSchema,
  zcodeSessionReadReplyLanguageParamsSchema,
  type SubagentRuntimeConfig,
  ZCODE_SESSION_RUNTIME_PREFERENCES_REQUEST_TIMEOUT_MS,
  resolveWorkspaceKey,
  zcodePermissionRequestParamsSchema,
  zcodeBrowserListParamsSchema,
  zcodeBrowserExecuteParamsSchema,
  zcodeAutomationCheckTaskBindingParamsSchema,
  zcodeAutomationCreateParamsSchema,
  zcodeAutomationDeleteParamsSchema,
  zcodeAutomationPauseParamsSchema,
  zcodeAutomationListParamsSchema,
  zcodeAutomationUpdateParamsSchema,
  zcodeProtocolMethods,
  zcodeSessionRequestRuntimePreferencesParamsSchema,
  zcodeSessionRuntimePreferencesResultSchema,
  zcodeUserInputRequestParamsSchema,
  type ZCodeAutomation,
  type ProcessResourceCliLane,
} from "@zcode/shared";
import type {
  ZCodeSessionRuntimePreferencesResult,
} from "@zcode/shared";
import type {
  ZCodeAgentSessionRuntimePreferencesRequest,
  ZCodeAgentWorkspaceTarget,
} from "./zcodeAgent.js";
import type { createAppControlReverseRpc } from "#src/app-control/index.js";
import type { createTopicResourceBridge } from "./topicResourceBridge.js";
import type { ZCodeProtocolClient } from "./zcodeProtocolClient.js";
import type { AgentServiceState } from "./zcodeAgentServiceState.js";
import type { AgentServiceRoutes } from "./zcodeAgentServiceRoutes.js";
import { logger, permissionRequestKey, userInputRequestKey } from "./zcodeAgentServiceInternals.js";

function toProtocolAutomation(automation: ZCodeAutomation) {
  return {
    automationId: automation.automationId,
    title: automation.title,
    cronExpr: automation.cronExpr,
    prompt: automation.prompt,
    modelSelection: automation.modelSelection,
    mode: automation.mode,
    targetTaskId: automation.targetTaskId,
    enabled: automation.enabled,
    lifecycleStatus: automation.lifecycleStatus,
    nextRunAt: automation.nextRunAt,
    lastRunAt: automation.lastRunAt,
    runCount: automation.runCount,
    recurring: automation.recurring,
    maxRuns: automation.maxRuns,
    // 透传权威 scheduleRule；会话卡片必须读到本字段才能展示 cron 无法表达的真实间隔
    // （如每50小时、每40天），否则只能从兼容 cronExpr 推断出「每小时的第00分」等错误展示。
    scheduleRule: automation.scheduleRule,
  };
}

type TopicBridge = ReturnType<typeof createTopicResourceBridge>;

/** 仅安装原连接的反向请求处理器；订阅和 bridge 仍由 wireClient 一起释放。 */
export function registerAgentRequests(
  state: AgentServiceState,
  routes: AgentServiceRoutes,
  client: ZCodeProtocolClient,
  lane: ProcessResourceCliLane,
  bridges: {
    appControl: ReturnType<typeof createAppControlReverseRpc>;
    getTopicResources: (workspace: ZCodeAgentWorkspaceTarget) => TopicBridge;
    topicResourceRoute: (workspace: ZCodeAgentWorkspaceTarget) => string;
    topicResources: ReadonlyMap<string, TopicBridge>;
  },
): IDisposable {
  const { appControl, getTopicResources, topicResourceRoute, topicResources } = bridges;
  const { handleSessionBindChildRequest, routeClientMessage } = routes;
  const {
    activeClientsByWorkspaceKey, automationService, automationTaskIndexRepo, emitSessionEvent,
    expireSessionRuntimePreferencesRequest, options, pendingPermissions, pendingSessionRuntimePreferences,
    pendingUserInputs, processManager, resolveSessionDirectories, resolveSessionRuntimePreferences,
    sessionRuntimePreferencesAuthority, sessionRuntimePreferencesRequestEmitter,
  } = state;
  return client.onRequest((request) => {
    if (request.method === zcodeProtocolMethods.interactionRequestCredentialCipher) {
      const parsed = credentialCipherRequestSchema.safeParse(request.params);
      if (!parsed.success || !options?.credentialCipherProvider) {
        void client
          .respondError(request.id, {
            code: -32602,
            message: "Credential cipher is unavailable",
          })
          .catch(() => {});
        return;
      }
      // 该私有能力属于已建立的 stdio 进程连接，不转发至 UI，也不记录载荷。
      void executeCredentialCipherRequest(options.credentialCipherProvider, parsed.data)
        .then((reply) => client.respond(request.id, reply))
        .catch(() => {});
      return;
    }
    // 回复语言是 Host 级的值，不按 workspace 路由；放在守卫之后，服务多个 workspace 的
    // CLI 会被误拒。从内存同步应答，不做 IO（docs/i18n/agent-reply-language.md）。
    if (request.method === zcodeProtocolMethods.sessionReadReplyLanguage) {
      if (!zcodeSessionReadReplyLanguageParamsSchema.safeParse(request.params).success) {
        void client
          .respondError(request.id, {
            code: -32602,
            message: "Invalid reply language request",
          })
          .catch(() => {});
        return;
      }
      // 注入的值已在 Host 收消息时按 replyLanguageSchema 校验，这里不再重复。
      void client
        .respond(request.id, { language: options?.resolveReplyLanguage?.() ?? null })
        .catch(() => {});
      return;
    }
    // App 控制反向请求不带 sessionId/workspace 顶层字段；共享 CLI 的路由守卫会误拒它。
    // 它在 bind 中按调用者 session 单独路由，因此必须先于守卫处理。
    if (appControl.handle(request)) return;
    if (request.method === zcodeProtocolMethods.sessionBindChild) {
      void handleSessionBindChildRequest(client, request, lane).catch((error: unknown) => {
        // handler 已负责一次性回复；这里只记录 transport/内部异常，不能在响应失败后再发第二个 error。
        logger.debug(undefined, "Session child binding response failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
      return;
    }
    if (request.method === zcodeProtocolMethods.interactionRequestOfficialMcpAuthHeaders) {
      void client.respond(request.id, {
        ok: false,
        reason: "official_auth_unavailable",
      });
      return;
    }
    const routed = routeClientMessage(client, request.params);
    if (!routed || lane !== "chat" || activeClientsByWorkspaceKey.get(resolveWorkspaceKey(routed))?.client !== client ||
        processManager.getExistingClient(routed) !== client) {
      void client.respondError(request.id, {
        code: -32602,
        message: "Request workspace is not owned by this CLI",
      });
      return;
    }
    const workspace = routed;
    if (request.method === zcodeProtocolMethods.subagentsReadRuntimeConfig) {
      void (async () => {
        const parsed = zcodeSubagentsReadRuntimeConfigParamsSchema.safeParse(request.params);
        if (!parsed.success) {
          await client.respondError(request.id, {
            code: -32602,
            message: "Invalid subagent runtime config request",
          });
          return;
        }
        let configuration: SubagentRuntimeConfig;
        try {
          if (!options?.readSubagentRuntimeConfig)
            throw new Error("Subagent runtime config is unavailable on this Host");
          configuration = subagentRuntimeConfigSchema.parse(
            await options.readSubagentRuntimeConfig(workspace),
          );
        } catch (error) {
          await client.respondError(request.id, {
            code: -32603,
            message: error instanceof Error ? error.message : String(error),
          });
          return;
        }
        await client.respond(request.id, configuration);
      })().catch((error) =>
        logger.debug(undefined, "Subagent 配置响应发送失败", { error: String(error) }),
      );
      return;
    }
    if (request.method === zcodeProtocolMethods.channelReply) {
      void (async () => {
        const params = channelReplyRequestSchema.parse(request.params);
        if (!options?.channelReplyExecutor) throw new Error("Channel reply unavailable");
        const active = activeClientsByWorkspaceKey.get(resolveWorkspaceKey(workspace));
        if (active?.client !== client)
          throw new Error("Channel reply client is no longer active");
        const currentWorkspace = workspace;
        const result = await options.channelReplyExecutor({
          ...params,
          // 活跃连接还携带 V4 envelope 等内部字段；跨回复契约只能投影工作区身份，不能展开整个对象。
          workspacePath: currentWorkspace.workspacePath,
          workspaceIdentity: currentWorkspace.workspaceIdentity,
          remoteSessionId: currentWorkspace.remoteSessionId,
          trace: request.trace,
        });
        await client.respond(request.id, result);
      })().catch((error: unknown) =>
        client.respondError(request.id, {
          code: -32603,
          message: error instanceof Error ? error.message : "Channel reply failed",
        }),
      );
      return;
    }
    if (request.method === zcodeProtocolMethods.topicResourceRead) {
      void getTopicResources(workspace)
        .read(request.params, request.trace)
        .then((result) => client.respond(request.id, result))
        .catch((error: unknown) =>
          client.respondError(request.id, {
            code: -32603,
            message: error instanceof Error ? error.message : "Topic resource read failed",
          }),
        );
      return;
    }
    if (request.method === zcodeProtocolMethods.topicResourceCancel) {
      const parsed = zcodeTopicResourceCancelParamsSchema.safeParse(request.params);
      void client.respond(request.id, {
        cancelled:
          parsed.success &&
          (topicResources.get(topicResourceRoute(workspace))?.cancel(parsed.data) ?? false),
      });
      return;
    }
    if (request.method === zcodeProtocolMethods.sessionRequestRuntimePreferences) {
      const reportResponseFailure = (error: unknown): void => {
        logger.debug(undefined, "运行时偏好响应发送失败", {
          error: error instanceof Error ? error.message : String(error),
          workspaceKey: resolveWorkspaceKey(workspace),
        });
      };
      const parsed = zcodeSessionRequestRuntimePreferencesParamsSchema.safeParse(
        request.params,
      );
      if (!parsed.success) {
        void client
          .respondError(request.id, {
            code: -32602,
            message: "Invalid session runtime preferences request params",
            data: parsed.error.flatten(),
          })
          .catch(reportResponseFailure);
        return;
      }
      if (sessionRuntimePreferencesAuthority === "local") {
        void (async () => {
          let preferences: ZCodeSessionRuntimePreferencesResult;
          try {
            preferences = zcodeSessionRuntimePreferencesResultSchema.parse(
              // 同一 RPC 承载 runtime 创建与首次执行两个时机；必须继续传递
              // 已校验的 scope，避免首次执行为了 Shell 再次等待远端 client config。
              (await resolveSessionRuntimePreferences?.(parsed.data.scope)) ?? {
                askUserQuestionAutoResolutionEnabled: true,
                nativeSearchEnhancementsEnabled: true,
                memoryEnabled: false,
              },
            );
            if (
              parsed.data.scope === "runtime-materialization" &&
              options?.resolveSessionDirectories
            ) {
              preferences.additionalDirectories = await resolveSessionDirectories(
                { ...workspace, sessionId: parsed.data.sessionId },
                parsed.data.directorySessionId,
              );
            }
            // 修复：这里曾按 workspace 身份排除远程。R3 远端 Core 也走本分支，它的 workspace 都是远端身份，
            // 子智能体快照因此从不交给 CLI，推送或远端设置页新建的子智能体要新建 task 才能用。
            // CLI 由本 Host 在本机启动、读本机文件，是否提供只看本 Host 是否持有快照。
            preferences.subagentRuntimeConfigEnabled = Boolean(
              options?.readSubagentRuntimeConfig,
            );
            preferences.appControlEnabled = Boolean(options?.resolveAppControlService?.());
          } catch (error) {
            await client.respondError(request.id, {
              code: -32603,
              message: error instanceof Error ? error.message : String(error),
            });
            return;
          }
          // 响应发送失败表示 transport 已关闭，不能再把它当成设置读取失败
          // 并尝试发送第二个 error response。
          await client.respond(request.id, preferences);
        })().catch(reportResponseFailure);
        return;
      }

      const requestId = randomUUID();
      const dynamicRequest: ZCodeAgentSessionRuntimePreferencesRequest = {
        ...parsed.data,
        requestId,
      };
      pendingSessionRuntimePreferences.set(requestId, {
        client,
        protocolRequestId: request.id,
        request: dynamicRequest,
        workspace,
        timeout: setTimeout(
          () => expireSessionRuntimePreferencesRequest(requestId),
          ZCODE_SESSION_RUNTIME_PREFERENCES_REQUEST_TIMEOUT_MS,
        ),
        workspaceKey: resolveWorkspaceKey(workspace),
      });
      logger.info(undefined, "运行时偏好请求已转发给 Host", {
        event: "zcode_agent.runtime_preferences.host_request_dispatched",
        module: "services.zcode_agent",
        requestId,
        scope: dynamicRequest.scope,
        sessionId: dynamicRequest.sessionId,
        workspaceKey: resolveWorkspaceKey(workspace),
      });
      sessionRuntimePreferencesRequestEmitter.fire(dynamicRequest);
      return;
    }

    if (request.method === zcodeProtocolMethods.interactionRequestPermission) {
      const parsed = zcodePermissionRequestParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        void client.respondError(request.id, {
          code: -32602,
          message: "Invalid permission request params",
          data: parsed.error.flatten(),
        });
        return;
      }
      const key = permissionRequestKey({
        ...workspace,
        sessionId: parsed.data.sessionId,
        requestId: parsed.data.requestId,
      });
      const wasPending = pendingPermissions.has(key);
      pendingPermissions.set(key, {
        client,
        protocolRequestId: request.id,
      });
      if (!wasPending) {
        emitSessionEvent(workspace, parsed.data.sessionId, {
          type: "permission.request",
          request: parsed.data,
        });
      }
      return;
    }

    if (request.method === zcodeProtocolMethods.interactionRequestUserInput) {
      const parsed = zcodeUserInputRequestParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        void client.respondError(request.id, {
          code: -32602,
          message: "Invalid user input request params",
          data: parsed.error.flatten(),
        });
        return;
      }
      const key = userInputRequestKey({
        ...workspace,
        sessionId: parsed.data.sessionId,
        requestId: parsed.data.requestId,
      });
      const wasPending = pendingUserInputs.has(key);
      pendingUserInputs.set(key, { client, protocolRequestId: request.id });
      if (!wasPending) {
        // agent 为恢复丢失的 protocol id 会重发同一业务 requestId。
        // host 需要刷新可响应的 protocolRequestId，但不能重复广播给 UI，
        // 否则多问题 AskUserQuestion 会在用户翻到后续问题时被重置回第一页。
        emitSessionEvent(workspace, parsed.data.sessionId, {
          type: "userInput.request",
          request: parsed.data,
        });
      }
      return;
    }

    if (request.method === zcodeProtocolMethods.interactionRequestProviderRuntimeHeaders) {
      void client.respond(request.id, {
        headersApplied: false,
        errorMessage: "Account request auth is disabled",
      });
      return;
    }

    // browser-use discovery：backend 在线状态与 plugin/skill 是否暴露是两层状态。
    // executor 缺省时返回空列表，禁止 facade 伪造 IAB available。
    if (request.method === zcodeProtocolMethods.interactionBrowserList) {
      const parsed = zcodeBrowserListParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        void client.respondError(request.id, {
          code: -32602,
          message: "Invalid interaction/browserList params",
          data: parsed.error.flatten(),
        });
        return;
      }
      const executor = options?.browserControlExecutor;
      if (!executor) {
        void client.respond(request.id, { browsers: [] });
        return;
      }
      void executor
        .list(parsed.data)
        .then((browsers) => client.respond(request.id, { browsers }))
        .catch((error: unknown) => {
          void client.respondError(request.id, {
            code: -32603,
            message: error instanceof Error ? error.message : String(error),
          });
        });
      return;
    }

    // browser-use：agent 的 agent.browsers.* 经 interaction/browserExecute 到达这里。
    // 纯 RPC 中继——转发给 main（WebContentsView+CDP）执行后 respondResult，不 emitSessionEvent、
    // 不进 pending map（区别于 permission 的 UI 阻塞语义）。executor 缺省则 backend_unavailable。
    if (request.method === zcodeProtocolMethods.interactionBrowserExecute) {
      const parsed = zcodeBrowserExecuteParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        void client.respondError(request.id, {
          code: -32602,
          message: "Invalid interaction/browserExecute params",
          data: parsed.error.flatten(),
        });
        return;
      }
      const executor = options?.browserControlExecutor;
      if (!executor) {
        void client.respond(request.id, {
          ...(parsed.data.command.method === "openScope" && parsed.data.controlScopeId
            ? { scope: { id: parsed.data.controlScopeId, state: "rejected" } }
            : {}),
          ok: false,
          error: {
            code: "backend_unavailable",
            message: "browser control not available",
          },
          elapsedMs: 0,
        });
        return;
      }
      void executor
        .execute({
          requestId: parsed.data.requestId,
          controlScopeId: parsed.data.controlScopeId,
          ...(parsed.data.browserId ? { browserId: parsed.data.browserId } : {}),
          ...(parsed.data.browserGeneration !== undefined
            ? { browserGeneration: parsed.data.browserGeneration }
            : {}),
          sessionId: parsed.data.sessionId,
          ...(parsed.data.turnId ? { turnId: parsed.data.turnId } : {}),
          workspaceKey: parsed.data.workspaceKey ?? resolveWorkspaceKey(workspace),
          workspacePath: parsed.data.workspacePath ?? workspace.workspacePath,
          ...((parsed.data.workspaceIdentity ?? workspace.workspaceIdentity)
            ? {
                workspaceIdentity: parsed.data.workspaceIdentity ?? workspace.workspaceIdentity,
              }
            : {}),
          ...(parsed.data.remoteSessionId
            ? { remoteSessionId: parsed.data.remoteSessionId }
            : {}),
          clientMode: parsed.data.clientMode ?? "desktop-continuous",
          sessionContext: parsed.data.sessionContext ?? "live",
          command: parsed.data.command,
        })
        .then((result) => client.respond(request.id, result))
        .catch((error: unknown) => {
          void client.respond(request.id, {
            ok: false,
            error: {
              code: "execution_error",
              message: error instanceof Error ? error.message : String(error),
            },
            elapsedMs: 0,
          });
        });
      return;
    }

    if (request.method === zcodeProtocolMethods.automationCreate) {
      const parsed = zcodeAutomationCreateParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        void client.respondError(request.id, {
          code: -32602,
          message: "Invalid automation create params",
          data: parsed.error.flatten(),
        });
        return;
      }
      void (async () => {
        try {
          const automation = await automationService.create({
            title: parsed.data.title ?? "",
            cronExpr: parsed.data.cronExpr,
            relativeDelayMinutes: parsed.data.relativeDelayMinutes,
            // 会话侧长间隔 carrier（intervalUnit+interval）透传给 service 归一化为权威 scheduleRule。
            intervalUnit: parsed.data.intervalUnit,
            interval: parsed.data.interval,
            prompt: parsed.data.prompt,
            modelSelection: parsed.data.modelSelection,
            mode: parsed.data.mode,
            targetTaskId: parsed.data.targetTaskId,
            botDeliveryTarget: parsed.data.botDeliveryTarget,
            workspacePath: workspace.workspacePath,
            workspaceIdentity: workspace.workspaceIdentity,
            recurring: parsed.data.recurring ?? true,
            maxRuns: parsed.data.maxRuns,
          });
          if (automation.targetTaskId) {
            const taskMeta = await automationTaskIndexRepo
              .getTaskMeta({
                workspacePath: automation.workspacePath,
                workspaceIdentity: automation.workspaceIdentity,
                taskId: automation.targetTaskId,
              })
              .catch(() => null);
            if (taskMeta) {
              await automationTaskIndexRepo.updateTaskPresentation({
                ...taskMeta,
                presentation: {
                  // 会话内创建的 automation 复用当前 session；显式写入标记供 V4 侧栏展示。
                  cronAutomationId: automation.automationId,
                },
              });
            }
          }
          await client.respond(request.id, {
            automation: toProtocolAutomation(automation),
          });
        } catch (error) {
          await client.respondError(request.id, {
            code: -32603,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      })();
      return;
    }

    if (request.method === zcodeProtocolMethods.automationList) {
      const parsed = zcodeAutomationListParamsSchema.safeParse(request.params ?? {});
      if (!parsed.success) {
        void client.respondError(request.id, {
          code: -32602,
          message: "Invalid automation list params",
          data: parsed.error.flatten(),
        });
        return;
      }
      void (async () => {
        try {
          const automations = await automationService.list(workspace);
          await client.respond(request.id, {
            automations: automations.map(toProtocolAutomation),
          });
        } catch (error) {
          await client.respondError(request.id, {
            code: -32603,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      })();
      return;
    }

    if (request.method === zcodeProtocolMethods.automationCheckTaskBinding) {
      const parsed = zcodeAutomationCheckTaskBindingParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        void client.respondError(request.id, {
          code: -32602,
          message: "Invalid automation task binding params",
          data: parsed.error.flatten(),
        });
        return;
      }
      void (async () => {
        try {
          const bound = await automationService.hasTaskBinding({
            workspacePath: workspace.workspacePath,
            workspaceIdentity: workspace.workspaceIdentity,
            targetTaskId: parsed.data.targetTaskId,
          });
          await client.respond(request.id, { bound });
        } catch (error) {
          await client.respondError(request.id, {
            code: -32603,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      })();
      return;
    }

    if (request.method === zcodeProtocolMethods.automationUpdate) {
      const parsed = zcodeAutomationUpdateParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        void client.respondError(request.id, {
          code: -32602,
          message: "Invalid automation update params",
          data: parsed.error.flatten(),
        });
        return;
      }
      void (async () => {
        try {
          const automation = await automationService.update(
            parsed.data.automationId,
            {
              title: parsed.data.title,
              cronExpr: parsed.data.cronExpr,
              prompt: parsed.data.prompt,
              recurring: parsed.data.recurring,
              maxRuns: parsed.data.maxRuns,
              // 会话侧长间隔 carrier（intervalUnit+interval）透传给 service 归一化为权威 scheduleRule。
              intervalUnit: parsed.data.intervalUnit,
              interval: parsed.data.interval,
            },
            workspace,
          );
          if (!automation) {
            throw new Error("Scheduled task not found in the current workspace.");
          }
          await client.respond(request.id, {
            automation: toProtocolAutomation(automation),
          });
        } catch (error) {
          await client.respondError(request.id, {
            code: -32603,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      })();
      return;
    }

    if (request.method === zcodeProtocolMethods.automationDelete) {
      const parsed = zcodeAutomationDeleteParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        void client.respondError(request.id, {
          code: -32602,
          message: "Invalid automation delete params",
          data: parsed.error.flatten(),
        });
        return;
      }
      void (async () => {
        try {
          const deleted = await automationService.delete(parsed.data.automationId, workspace);
          await client.respond(request.id, { deleted });
        } catch (error) {
          await client.respondError(request.id, {
            code: -32603,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      })();
      return;
    }

    if (request.method === zcodeProtocolMethods.automationPause) {
      const parsed = zcodeAutomationPauseParamsSchema.safeParse(request.params);
      if (!parsed.success) {
        void client.respondError(request.id, {
          code: -32602,
          message: "Invalid automation pause params",
          data: parsed.error.flatten(),
        });
        return;
      }
      void (async () => {
        try {
          // CronPauseSelf 的目标来自 CLI loop 的本轮 automationId；Host 只做当前 workspace
          // 内的条件暂停，不存在的 / 非 active 的任务返回 paused=false 而不是错误。
          const paused = await automationService.pause(parsed.data.automationId, workspace);
          await client.respond(request.id, { paused });
        } catch (error) {
          await client.respondError(request.id, {
            code: -32603,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      })();
      return;
    }

    void client.respondError(request.id, {
      code: -32601,
      message: `Unsupported ZCode Protocol request: ${request.method}`,
    });
  });
}

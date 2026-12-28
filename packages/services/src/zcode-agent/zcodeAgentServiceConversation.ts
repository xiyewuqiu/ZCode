import {
  supportsHistoryFirst,
  supportsPluginDiscoveryUi,
  ensureGenUiContextSupport,
} from "./independentPlanSupport.js";
import { ensureIndependentPlanSupport } from "./independentPlanSupport.js";
import {
  assertSessionWriteAck,
  sessionDerivation,
} from "./sessionWriteAdmission.js";
import {
  type PendingSessionChildBinding,
} from "./sessionChildBinding.js";
import {
  requiresProviderRegistryRefresh,
} from "./zcodeAgentServiceProviderReadiness.js";
import {
  resolveWorkspaceKey,
} from "@zcode/shared";
import {
  buildWorkspaceRef,
  coldResumeWorkspace,
} from "./zcodeAgentServiceCompatibility.js";
import type {
  IZCodeAgentService,
  ZCodeAgentConversationCommandParams,
  ZCodeAgentCommandsQueryParams,
  ZCodeAgentConversationResyncParams,
  ZCodeAgentConversationSubscribeParams,
  ZCodeAgentConversationUnsubscribeParams,
  ZCodeAgentConnectionFlowParams,
} from "./zcodeAgent.js";
import {
  V4_WIRE_PROTOCOL_VERSION,
  clientHelloSchema,
  commandAckSchema,
  commandPayloadSchemas,
  opaqueProtocolIdSchema,
  commandsQueryParamsSchema,
  commandsQueryResultSchema,
  conversationTopic,
  V4_METHODS,
  v4ConnectionFlowResultSchema,
  v4ConversationSubscribeResultSchema,
  type CommandAck,
  type CommandEnvelope,
} from "@zcode/shared/zcode-protocol-v4";
import {
  readTrustedZCodeAgentV4Connection,
} from "./zcodeAgentConnectionScope.js";
import {
  collectBrowserAmbientContext,
} from "./zcodeAgentBrowserAmbientContext.js";
import { assertSourceCommandCurrent } from "./sourceSessionWrites.js";
import type { AgentServiceRuntime } from "./zcodeAgentServiceClients.js";
import { createRuntimeUnavailableError, logger, permissionRequestKey, sessionTargetOf } from "./zcodeAgentServiceInternals.js";

type ConversationMethods = Pick<IZCodeAgentService,
  | "helloConversationV4"
  | "initializeConversationV4"
  | "setConnectionFlowStateV4"
  | "subscribeConversationV4"
  | "unsubscribeConversationV4"
  | "resyncConversationV4"
  | "sendConversationCommandV4"
  | "queryConversationCommandsV4"
>;

/** 仅提供传输层方法。对外发布前仍由组合根在同一 service 上安装唯一写权包装。 */
export function createConversationMethods(runtime: AgentServiceRuntime): ConversationMethods {
  const {
    assertCurrentWorker, automationTaskIndexRepo, childBindingRegistry, clientSessions, options,
    pendingPermissions, pendingUserInputs, processManager, rememberV4SubscriptionRoute, resolveV4Connection,
    resyncV4Route, sessionChildBindingClients, unsubscribeV4Route, v4ConnectionId,
  } = runtime.state;
  const {
    boundSessionClient, forgetClosedSession, injectSessionChildBinding, isLiveControl,
    registerSessionChildBinding, rememberClientTarget, settleCommandRoute,
  } = runtime.routes;
  const { buildConversationCommandEnvelope, refreshAgentProviderRegistry } = runtime.policy;
  const { getClient, getReadOnlyClient, readSessionDirectories } = runtime.clients;

  return {
    // ── v4 conversation 通道（竖切）：host 只做透传，不落任何业务状态 ──

    async helloConversationV4() {
      return {
        kind: "hello" as const,
        protocolVersion: V4_WIRE_PROTOCOL_VERSION,
        connectionId: v4ConnectionId,
        clientMode: "desktop-continuous" as const,
        deliveryProfile: "continuous" as const,
        serverTime: Date.now(),
        capabilities: {
          nativeDialogs: true,
          localTerminal: true,
          binaryFrames: false,
          compression: "none" as const,
          workspaceHookReview: true,
          independentPlanState: true,
          genUiContext: true,
          // 与 connection scope 的 hello 同一份能力集：直连 base service 的宿主内部消费者
          // 也能收到 `workflowRun.*` 增量（是否真收由它自己的 clientHello 决定）。
          workflowRunDeltas: true,
          historyFirst: true,
          residentRowsRange: true,
        },
        auth: {},
      };
    },

    async initializeConversationV4(rawClientHello) {
      clientHelloSchema.parse(rawClientHello);
    },

    async setConnectionFlowStateV4(params: ZCodeAgentConnectionFlowParams) {
      const trusted = readTrustedZCodeAgentV4Connection(params);
      if (!trusted) throw new Error("fault.connection.flowControlUntrusted");
      const client = processManager.getExistingClient(params);
      if (!client) {
        if (params.state === "closed") return;
        throw createRuntimeUnavailableError(params);
      }
      assertCurrentWorker(client, params);
      await client.request(
        V4_METHODS.connectionFlow,
        { connectionId: trusted.connectionId, state: params.state },
        v4ConnectionFlowResultSchema,
      );
    },

    async subscribeConversationV4(params: ZCodeAgentConversationSubscribeParams) {
      const subscribeStartedAt = performance.now();
      const existingClient = processManager.getExistingClient(params);
      const cliProcessState: "reused" | "spawned" =
        existingClient && !existingClient.isDisposed ? "reused" : "spawned";
      const cliBootstrapStartedAt = performance.now();
      // 历史 topic 是任务列表点击后的只读事实源。provider/model 未配置时若复用
      // 模型执行门禁，列表虽然能出现但点击后仍无法打开；订阅只启动 CLI，不提升写能力。
      const client = await getReadOnlyClient(params);
      rememberClientTarget(client, params, params.sessionId);
      const cliBootstrapMs =
        cliProcessState === "spawned"
          ? Math.max(0, Math.round(performance.now() - cliBootstrapStartedAt))
          : undefined;
      const connection = resolveV4Connection(params);
      const topic = conversationTopic(params.sessionId);
      const taskMetaStartedAt = performance.now();
      let providerRegistrySyncMs = 0;
      const [
        ,
        historyFirst,
        pluginDiscoveryUiSupported,
        resumeThoughtLevel,
        additionalDirectories,
      ] = await Promise.all([
        (async () => {
          const startedAt = performance.now();
          await refreshAgentProviderRegistry({
            client,
            reason: "conversation_subscribe",
          });
          providerRegistrySyncMs = Math.max(0, Math.round(performance.now() - startedAt));
        })(),
        connection.historyFirst === true ? supportsHistoryFirst(client) : Promise.resolve(false),
        connection.pluginDiscoveryUi ? supportsPluginDiscoveryUi(client) : Promise.resolve(false),
        automationTaskIndexRepo
          .getTaskMeta({
            workspacePath: params.workspacePath,
            workspaceIdentity: params.workspaceIdentity,
            taskId: params.sessionId,
          })
          .then((meta) => meta?.thoughtLevel?.trim() || undefined)
          .catch((error) => {
            // desktop-continuous 的 V4 冷订阅绕过 task adapter，旧 session 没有
            // Agent durable selection 时也就丢了 task-local thought。索引读取失败仍允许只读恢复。
            logger.warn(undefined, "读取 V4 cold resume thought hint 失败，继续无 hint 订阅", {
              error: error instanceof Error ? error.message : String(error),
              event: "v4.conversation.subscribe.resume_thought_hint_failed",
              sessionId: params.sessionId,
              workspaceIdentity: params.workspaceIdentity ?? null,
              workspaceKey: resolveWorkspaceKey(params),
              workspacePath: params.workspacePath,
            });
            return undefined;
          }),
        readSessionDirectories(client, params),
      ]);
      const taskMetaReadMs = Math.max(0, Math.round(performance.now() - taskMetaStartedAt));
      const cliRequestStartedAt = performance.now();
      const result = await client.request(
        V4_METHODS.conversationSubscribe,
        {
          topic,
          connectionId: connection.connectionId,
          clientMode: connection.clientMode,
          // 与 clientMode 同族的可信位（10 §3.1）：只由这里从连接的 clientHello 注入。
          // 缺席即 CLI 按旧消费者发整键 patch，并先裁到旧界——重订阅、recovery、手机
          // relay attachment 都走这一条 subscribe，所以这一处写全即可。
          ...(connection.workflowRunDeltas === true ? { workflowRunDeltas: true } : {}),
          ...(pluginDiscoveryUiSupported ? { pluginDiscoveryUi: true } : {}),
          ...(historyFirst
            ? {
                historyFirst: true,
                ...(params.retryInitialization
                  ? { retryInitialization: params.retryInitialization }
                  : {}),
              }
            : {}),
          // Bug 根因：冷订阅过去只传 sessionId，CLI 只能从历史 session.path 反推
          // workspace 身份；该路径已可能被 path.resolve 改写。当前 attachment 才是权威来源。
          workspace: buildWorkspaceRef(params),
          ...(resumeThoughtLevel ? { resumeThoughtLevel } : {}),
          ...(additionalDirectories !== undefined ? { additionalDirectories } : {}),
          ...(params.base ? { base: params.base } : {}),
          ...(params.visibility ? { visibility: params.visibility } : {}),
        },
        v4ConversationSubscribeResultSchema,
      );
      const cliRequestMs = Math.max(0, Math.round(performance.now() - cliRequestStartedAt));
      const hostPrepareMs = Math.max(0, Math.round(cliRequestStartedAt - subscribeStartedAt));
      const openTiming = {
        ...(result.ack.openTiming ? result.ack.openTiming : {}),
        version: 1 as const,
        hostPrepareMs,
        ...(cliBootstrapMs !== undefined ? { cliBootstrapMs } : {}),
        cliProcessState,
        providerRegistrySyncMs,
        taskMetaReadMs,
        cliRequestMs,
      };
      rememberV4SubscriptionRoute(
        client,
        params,
        topic,
        result.ack.subscriptionId,
        connection.connectionId,
      );
      return {
        ...result,
        ack: {
          ...result.ack,
          openTiming,
        },
      };
    },

    async unsubscribeConversationV4(params: ZCodeAgentConversationUnsubscribeParams) {
      await unsubscribeV4Route(params, "conversation/");
    },

    async resyncConversationV4(params: ZCodeAgentConversationResyncParams) {
      return resyncV4Route(params, "conversation/");
    },

    // 仅下方捕获的私有 send 接收第二参；对外入口只读 params，不能把 RPC 的额外位置参数当作授权。
    async sendConversationCommandV4(
      params: ZCodeAgentConversationCommandParams,
      childBindingAdmissionCallback?: PendingSessionChildBinding["bind"],
    ) {
      const { type, sessionId } = params.envelope;
      // createSession 的幂等桶可以是 null，真正的首写目标是预留后的 payload.sessionId。
      const routeId = type === "createSession"
        ? commandPayloadSchemas.createSession.parse(params.envelope.payload).sessionId
        : sessionId ?? undefined;
      // 修复原因（2026-12-28）：worktree 放行后，getClient 仍会等待模型就绪；等待期间
      // 同 ID 父会话可能已重开。先固定已有 Worker 和路由，不能把后继当作本次原件。
      assertSourceCommandCurrent(params);
      const previousClient = processManager.getExistingClient(params);
      const previousRoute = previousClient && routeId && clientSessions.get(previousClient)?.get(routeId);
      const client = isLiveControl(type) && sessionId
        ? boundSessionClient(sessionTargetOf(params, sessionId))
        : await getClient(params);
      const initialRoute = routeId && clientSessions.get(client)?.get(routeId);
      if ((previousClient && client !== previousClient) || (previousRoute && initialRoute !== previousRoute)) {
        throw createRuntimeUnavailableError(params);
      }
      if (childBindingAdmissionCallback && !sessionChildBindingClients.has(client)) {
        // 旧 CLI 会丢弃关联号并直接启动侧聊首输入。需要绑定时不能降级为无主执行。
        throw new Error("fault.sessionChildBinding.unsupported");
      }
      // 新 Host 可能连接旧 CLI；先检查执行端，避免 z.object 静默丢弃状态后仍执行用户输入。
      const genUiContext = (params.envelope.payload as { genUiContext?: unknown } | null)
        ?.genUiContext;
      if (
        params.envelope.type === "sendText" &&
        Array.isArray(genUiContext) &&
        genUiContext.length > 0
      ) {
        await ensureGenUiContextSupport(client);
      }
      const planPayload = params.envelope.payload as {
        planEnabled?: boolean;
        config?: { planEnabled?: boolean };
        firstInput?: { planEnabled?: boolean };
      };
      if (
        planPayload.planEnabled ||
        planPayload.config?.planEnabled ||
        planPayload.firstInput?.planEnabled
      ) {
        await ensureIndependentPlanSupport(client);
      }
      // RPC facade 会清掉调用方可伪造的顶层 clientMode，再用 trusted carrier 注入 host
      // 真值；host 内部 adapter 直调仍兼容显式 clientMode。
      const commandClientMode =
        readTrustedZCodeAgentV4Connection(params)?.clientMode ??
        params.clientMode ??
        "desktop-continuous";
      let envelope: CommandEnvelope = {
        ...(await buildConversationCommandEnvelope(params, client)),
        inputOrigin:
          commandClientMode === "web-remote-replayable"
            ? ("mobile" as const)
            : ("desktop" as const),
      };
      // residentChildBindingId 是 Host→CLI 的内部关联，调用方/Renderer 自报的值一律丢弃；
      // 只有下面同一次 client.request 的可信 ALS admission 才能重新注入新 nonce。
      delete envelope.residentChildBindingId;
      // 来自 UI 的同名字段永远不是授权；relay 透传的是下游握手。旧 CLI 严格校验，缺席比发送 false 安全。
      delete envelope.pluginDiscoveryUi;
      if (
        envelope.type === "createSession" &&
        envelope.payload &&
        typeof envelope.payload === "object"
      ) {
        const { pluginDiscoveryToolEnabled: _untrusted, ...payload } = envelope.payload as Record<
          string,
          unknown
        >;
        envelope.payload = payload;
      }
      if (
        readTrustedZCodeAgentV4Connection(params)?.pluginDiscoveryUi &&
        (await supportsPluginDiscoveryUi(client))
      ) {
        // 偏好控制下一次输入的工具面；已展示的确认卡片仍可完成或跳过，避免关开关后卡住旧轮。
        if (
          runtime.policy.latestAppRuntimePreferences?.pluginAutoRecommendationEnabled === true ||
          envelope.type === "resolveInteraction"
        ) {
          envelope.pluginDiscoveryUi = true;
        }
      }
      if (requiresProviderRegistryRefresh(envelope.type)) {
        await refreshAgentProviderRegistry({
          client,
          reason: "v4_command",
        });
      }
      if ("ttft" in envelope) {
        const { ttft: _ttft, ...withoutTtft } = envelope;
        envelope = withoutTtft;
      }
      if (envelope.type === "sendText" && envelope.sessionId) {
        const sessionId = envelope.sessionId;
        const payload = {
          ...commandPayloadSchemas.sendText.parse(envelope.payload),
          inputOrigin:
            commandClientMode === "web-remote-replayable"
              ? ("mobile" as const)
              : ("desktop" as const),
        };
        envelope = { ...envelope, payload };
        const browserAmbientContext = await collectBrowserAmbientContext(
          options?.browserControlExecutor,
          {
            sessionId,
            workspacePath: params.workspacePath,
            ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
            ...(params.remoteSessionId ? { remoteSessionId: params.remoteSessionId } : {}),
            clientMode: commandClientMode,
          },
        );
        if (browserAmbientContext) {
          envelope = {
            ...envelope,
            payload: { ...payload, browserAmbientContext },
          };
        }
      }
      if (envelope.type === "createSession" && commandPayloadSchemas.createSession.parse(envelope.payload).sessionId !== routeId) {
        throw new Error("fault.command.sessionMismatch");
      }
      // 老链路不支持 workspace 时也不能把 UI 自报的 workspace 原样送进 CLI。
      delete envelope.workspace;
      envelope = { ...envelope, ...coldResumeWorkspace(params) };
      assertCurrentWorker(client, params);
      const interaction = sessionId && (type === "resolveInteraction" || type === "snoozeInteractionAutoResolution")
        ? commandPayloadSchemas[type].parse(envelope.payload) : undefined;
      const interactionKey = interaction && sessionId
        ? permissionRequestKey({ ...params, sessionId, requestId: interaction.interactionId }) : undefined;
      const permission = interactionKey && pendingPermissions.get(interactionKey);
      const userInput = interactionKey && pendingUserInputs.get(interactionKey);
      // snooze 的旧 CLI 只按全局 interactionId 寻址。只允许当前 session 的已登记问题，
      // 不能从旁路镜像推导同意、权限升级或后台取消凭据，最终应答仍由 CLI 裁决。
      if (type === "snoozeInteractionAutoResolution" && (!userInput || userInput.client !== client)) {
        throw new Error("fault.command.sessionMismatch");
      }
      if (initialRoute && clientSessions.get(client)?.get(initialRoute.sessionId) !== initialRoute) {
        throw createRuntimeUnavailableError(params);
      }
      // 修复原因（2026-12-28）：异步准备结束后再验原 Source，断线或 epoch 失效不得登记临时路由并投递。
      assertSourceCommandCurrent(params);
      const derivation = sessionDerivation(envelope);
      const originalRoute = rememberClientTarget(client, params, routeId, true);
      let pendingChildBinding: PendingSessionChildBinding | undefined;
      let ack: CommandAck;
      let accepted = false;
      try {
        if (childBindingAdmissionCallback) {
          // 修复原因（2026-12-27）：改发侧聊不改写 edit 信封，只有原父路由上的反向绑定能放行首输入。
          if (!derivation || !originalRoute) throw new Error("fault.command.sessionMismatch");
          pendingChildBinding = registerSessionChildBinding(
            client, originalRoute, envelope, derivation === "forkAssistant" ? "fork" : "selection_side_chat",
            childBindingAdmissionCallback,
          );
          envelope = injectSessionChildBinding(envelope, pendingChildBinding);
        }
        ack = await client.request(V4_METHODS.command, envelope, commandAckSchema);
        assertCurrentWorker(client, params);
        // 同一进程也会 close 再打开同 ID。不能用旧 ACK 清掉新交互或补写后继会话的映射。
        if (originalRoute && clientSessions.get(client)?.get(originalRoute.sessionId) !== originalRoute) {
          throw createRuntimeUnavailableError(params);
        }
        if (pendingChildBinding && (childBindingRegistry.get(client, pendingChildBinding.bindingId) !== pendingChildBinding ||
            clientSessions.get(client)?.get(pendingChildBinding.parentSessionId) !== pendingChildBinding.target)) {
          throw new Error("fault.sessionChildBinding.ackMismatch");
        }
        assertSessionWriteAck(envelope, ack, pendingChildBinding);
        if (type === "createSession" && (ack.status === "accepted" || ack.result)) {
          if (ack.result?.type !== "createSession" || !opaqueProtocolIdSchema.safeParse(ack.result.sessionId).success ||
              (routeId && ack.result.sessionId !== routeId)) {
            throw new Error("fault.command.sessionMismatch");
          }
          // 没有预留器的进程内旧调用只能用本次 accepted 建立地址，不能靠历史 ACK 恢复。
          if (!routeId && ack.status === "accepted") rememberClientTarget(client, params, ack.result.sessionId);
        }
        accepted = ack.status === "accepted";
      } finally {
        if (originalRoute) settleCommandRoute(client, originalRoute, accepted);
        if (pendingChildBinding) {
          childBindingRegistry.remove(
            client,
            pendingChildBinding.bindingId,
            pendingChildBinding,
          );
        }
      }
      if (type === "deleteSession" && ack.status === "accepted" && originalRoute) {
        // 删除也是原路由的终点；否则同 ID 重开仍会复用父对象，使旧 nonce 通过代际校验。
        forgetClosedSession(client, originalRoute);
      }
      if (type === "resolveInteraction" && interactionKey && ack.status === "accepted") {
        // ACK 只清本次看到的旧版通知，不清同 ID 的重发或后继实例。
        if (permission && permission.client === client && pendingPermissions.get(interactionKey) === permission)
          pendingPermissions.delete(interactionKey);
        if (userInput && userInput.client === client && pendingUserInputs.get(interactionKey) === userInput)
          pendingUserInputs.delete(interactionKey);
      }
      if (
        envelope.type === "forkAssistant" &&
        envelope.sessionId &&
        // fork 到新 worktree 已由 Host 在发送前预留目标 cwd；ACK 不能再按父目录继承并覆盖它。
        !commandPayloadSchemas.forkAssistant.parse(envelope.payload).targetCwd &&
        // duplicate 可能来自已释放的历史 child，不能借旧 ACK 重新建立父归属。
        ack.status === "accepted" &&
        ack.result?.type === "forkAssistant"
      ) {
        // 正文提交不代表 Host 组织态已写入；新 fork 等待交接后才允许界面立即打开。
        const childId = ack.result.sessionId;
        const child = clientSessions.get(client)?.get(childId);
        const assertCurrent = () => {
          assertCurrentWorker(client, params);
          const sessions = clientSessions.get(client);
          if (!originalRoute || !sessions || sessions.get(originalRoute.sessionId) !== originalRoute ||
              sessions.get(childId) !== child) throw createRuntimeUnavailableError(params);
        };
        await options?.prepareForkCreation?.({
          ...params,
          sessionId: childId,
          parentSessionId: envelope.sessionId,
        }, assertCurrent);
        assertCurrent();
      }
      // Prompt command 在 committed TurnStarted 或 committed WorkspaceHookReviewRequested
      // 任一 authority 到达后即返回；人工审核不能占用 Host RPC，因此继续使用统一默认
      // timeout/watchdog。放宽到审核领域 deadline 只会掩盖串行协议队列死锁。
      // duplicate 只证明 commandId 曾处理过，不证明其目标仍是当前 session 配置。
      // 旧 B 命令在用户已切 C 后重放时，不能借 duplicate 把派生缓存再改回 B。
      return ack;
    },

    async queryConversationCommandsV4(params: ZCodeAgentCommandsQueryParams) {
      if (!readTrustedZCodeAgentV4Connection(params)) {
        throw new Error("fault.command.queryConnectionUntrusted");
      }
      const query = commandsQueryParamsSchema.parse({
        commands: params.commands,
        ...(params.clock ? { clock: true } : {}),
      });
      const client = await getReadOnlyClient(params);
      return client.request(V4_METHODS.commandsQuery, query, commandsQueryResultSchema);
    },
  };
}

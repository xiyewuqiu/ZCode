import { isAuxiliarySessionKind } from "@zcode/shared";
import {
  seedDiscoveredCapabilities,
} from "./independentPlanSupport.js";
import { supportsResidentRowsRange } from "./resident-rows-range/contract.js";
import {
  sameSessionWriteRoute as sameWorkerRoute,
} from "./sessionWriteAdmission.js";
import {
  createProviderReadinessSnapshotFromSelectionView,
  type ZCodeAgentProviderReadinessSnapshot,
} from "./zcodeAgentServiceProviderReadiness.js";
import {
  resolveWorkspaceKey,
  ZCODE_AGENT_PROVIDER_NOT_READY_CODE,
  ZCODE_AGENT_PROVIDER_NOT_READY_REASON,
  isRemoteWorkspaceIdentity,
  zcodeProtocolMethods,
  zcodeSessionListResultSchema,
  zcodeRuntimeCapabilitiesSchema,
} from "@zcode/shared";
import {
  buildWorkspaceRef,
  ensurePluginManagementWorkspacePath,
  isProtocolMethodNotFoundError,
  savedWorkflowTargetHasWorkspace,
} from "./zcodeAgentServiceCompatibility.js";
import type {
  ZCodeWorkspaceRef,
} from "@zcode/shared";
import type {
  ZCodeAgentAppRuntimePreferences,
  ZCodeAgentCreateSessionParams,
  ZCodeAgentSessionTarget,
  ZCodeAgentSavedWorkflowTarget,
  ZCodeAgentWorkspaceTarget,
  ZCodeAgentConversationRowsRangeParams,
} from "./zcodeAgent.js";
import type { ZCodeProtocolClient } from "./zcodeProtocolClient.js";
import type { AgentServiceState } from "./zcodeAgentServiceState.js";
import type { AgentServiceRoutes } from "./zcodeAgentServiceRoutes.js";
import type { AgentServicePolicy } from "./zcodeAgentServicePolicy.js";
import { createAgentClientWiring } from "./zcodeAgentServiceWire.js";
import {
  createRuntimeUnavailableError, logger, sessionNotResidentError,
  type ActiveWorkspaceClient, type WaitingWorkspaceStartup,
} from "./zcodeAgentServiceInternals.js";

/** 只读启动、模型能力提升和控制面复用共用原 worker 分配与在途屏障。 */
export function createAgentServiceClients(
  state: AgentServiceState, routes: AgentServiceRoutes, policy: AgentServicePolicy,
) {
  const {
    options, activeClientsByWorkspaceKey, assertCurrentWorker, cancelWaitingWorkspaceStartup,
    conversationQuoteCommentClients, extensionInputSourceClients, invalidateWorkspaceClient,
    mcpStatusProcessManager, modelSelectionReadinessSource, pluginProcessManager, processManager,
    resolveSessionDirectories, sessionChildBindingClients, waitingWorkspaceStartups, worktreeCwdClients,
  } = state;
  const { rememberClientTarget } = routes;
  const {
    enqueueContextRetrievalConfigSync, enqueueDynamicWorkflowPolicySync, enqueueInteractionPreferenceSync,
    refreshAgentProviderRegistry,
  } = policy;
  const wireClient = createAgentClientWiring(state, routes);

  let modelSelectionSubscription = modelSelectionReadinessSource?.onDidChange?.((view) => {
    void handleProviderReadinessChanged({
      reason: "model_selection_changed",
      snapshot: createProviderReadinessSnapshotFromSelectionView(view),
    }).catch((error) => {
      logger.warn(undefined, "model selection readiness 热同步失败", {
        message: error instanceof Error ? error.message : String(error),
      });
    });
  });

  async function handleProviderReadinessChanged(event: {
    reason: string;
    snapshot: ZCodeAgentProviderReadinessSnapshot;
  }): Promise<void> {
    if (event.snapshot.readiness.ready) {
      await Promise.allSettled(
        Array.from(waitingWorkspaceStartups.entries()).map(async ([workspaceKey, waiting]) => {
          // ready 事件可能赶在旧 readiness 读取返回前到达。先收口旧尝试，再读取新状态，
          // 避免事件复用一个即将以 provider-not-ready 失败的 Promise 而丢失唯一的 ready 通知。
          try {
            await waiting.starting;
          } catch (error) {
            if (!isProviderNotReadyError(error)) throw error;
          }
          // Bug 根因：provider-ready 事件会先快照 waiting 列表再异步启动；workspace 在
          // await 期间被移除后，旧快照仍会把已释放的 Agent 重新拉起。只允许当前
          // waiting identity 对应的 generation 继续，删除或换代后的回调必须失效。
          if (waiting.cancelled || waitingWorkspaceStartups.get(workspaceKey) !== waiting) {
            return;
          }
          const { workspace } = waiting;
          const client = await getClient(workspace);
          await refreshAgentProviderRegistry({
            client,
            reason: `startup_ready:${event.reason}`,
          });
          logger.info(undefined, "provider/model 就绪后已启动等待中的 ZCode agent", {
            providerCount: event.snapshot.providerCount,
            reason: event.reason,
            revision: event.snapshot.revision,
            workspaceKey: resolveWorkspaceKey(workspace),
            workspacePath: workspace.workspacePath,
          });
        }),
      );
    }
  }

  function createProviderNotReadyError(params: {
    snapshot?: ZCodeAgentProviderReadinessSnapshot;
    workspace: ZCodeAgentWorkspaceTarget;
  }): Error & {
    code: typeof ZCODE_AGENT_PROVIDER_NOT_READY_CODE;
    data: {
      providerCount: number;
      reason: typeof ZCODE_AGENT_PROVIDER_NOT_READY_REASON;
      revision: string | null;
      workspaceKey: string;
      workspacePath: string;
    };
  } {
    const workspaceKey = resolveWorkspaceKey(params.workspace);
    const error = new Error("当前没有可用的模型供应商和模型，请先登录或配置 API Key。") as Error & {
      code: typeof ZCODE_AGENT_PROVIDER_NOT_READY_CODE;
      data: {
        providerCount: number;
        reason: typeof ZCODE_AGENT_PROVIDER_NOT_READY_REASON;
        revision: string | null;
        workspaceKey: string;
        workspacePath: string;
      };
    };
    error.code = ZCODE_AGENT_PROVIDER_NOT_READY_CODE;
    error.data = {
      providerCount: params.snapshot?.providerCount ?? 0,
      reason: ZCODE_AGENT_PROVIDER_NOT_READY_REASON,
      revision: params.snapshot?.revision ?? null,
      workspaceKey,
      workspacePath: params.workspace.workspacePath,
    };
    return error;
  }

  function isProviderNotReadyError(
    error: unknown,
  ): error is Error & { code: typeof ZCODE_AGENT_PROVIDER_NOT_READY_CODE } {
    return (
      error instanceof Error &&
      (error as { code?: unknown }).code === ZCODE_AGENT_PROVIDER_NOT_READY_CODE
    );
  }

  async function resolveStartupReadiness(): Promise<
    ZCodeAgentProviderReadinessSnapshot | undefined
  > {
    if (modelSelectionReadinessSource) {
      return createProviderReadinessSnapshotFromSelectionView(
        await modelSelectionReadinessSource.getView(),
      );
    }
    return undefined;
  }

  /**
   * stop/取消 RPC 超时或 watchdog 会回收 client/进程，但进程异步退出，
   * client.onClose 尚未触发时 activeClientsByWorkspaceKey 仍指向已 disposed 的 client。
   * 所有复用 active entry 的路径必须先经过本检查；disposed 时清理 stale entry 并返回 false，
   * 让调用方重新拉起进程（start-if-needed）或按“无运行时”处理（existing-only）。
   */
  function isReusableActiveClientEntry(
    params: ZCodeAgentWorkspaceTarget,
    active: ActiveWorkspaceClient | undefined,
  ): boolean {
    if (!active) {
      return false;
    }
    // 不能拿请求者的路由判断原 client 是否已死。旧端口带着不同的远端句柄或目录到达时，
    // 原 client 仍可能服务于新端口，误清它会一并撤销共享进程的反向绑定和监听器。
    if (!active.client.isDisposed && processManager.getExistingClient(active.workspace) === active.client) {
      if (!sameWorkerRoute(active.workspace, params)) throw createRuntimeUnavailableError(params);
      return true;
    }
    const workspaceKey = resolveWorkspaceKey(params);
    invalidateWorkspaceClient(workspaceKey, active.client);
    logger.warn(undefined, "复用的 ZCode Protocol client 已 disposed，清理 stale entry", {
      workspaceKey,
      workspacePath: params.workspacePath,
    });
    return false;
  }

  async function readSessionDirectories(
    client: ZCodeProtocolClient,
    params: ZCodeAgentSessionTarget,
  ): Promise<string[] | undefined> {
    let directorySessionId = params.sessionId;
    if (options?.resolveSessionDirectories) {
      // 子会话按设计不进主任务索引；直接查 child 的项目会被远端必选项目校验拒绝。
      // 旧 child 索引也不能证明主任务身份；只信 Agent 持久化父链，再执行原项目校验。
      const visited = new Set<string>();
      while (true) {
        if (visited.has(directorySessionId)) throw new Error("project.session-lineage-invalid");
        visited.add(directorySessionId);
        const { sessions } = await client.request(
          zcodeProtocolMethods.sessionList,
          { workspace: buildWorkspaceRef(params), sessionIds: [directorySessionId] },
          zcodeSessionListResultSchema,
        );
        const session = sessions.find((entry) => entry.sessionId === directorySessionId);
        if (!session) {
          if (directorySessionId !== params.sessionId)
            throw new Error("project.session-lineage-invalid");
          break;
        }
        if (
          resolveWorkspaceKey(session.workspace) !== resolveWorkspaceKey(params) ||
          session.workspace.workspacePath !== params.workspacePath
        )
          throw new Error("project.session-lineage-invalid");
        if (session.directorySessionId) {
          directorySessionId = session.directorySessionId;
          break;
        }
        // 旧 CLI 未协商目录来源时保留原查询合同；新版只信 CLI 的持久化父链结果。
        if (!isAuxiliarySessionKind(session.sessionKind)) break;
        if (!session.parentSessionId) throw new Error("project.session-lineage-invalid");
        directorySessionId = session.parentSessionId;
      }
    }
    return resolveSessionDirectories(params, directorySessionId);
  }

  async function getOrStartReadOnlyClient(
    params: ZCodeAgentWorkspaceTarget,
    existingClient?: ZCodeProtocolClient,
  ): Promise<ActiveWorkspaceClient> {
    const workspaceKey = resolveWorkspaceKey(params);
    const active = activeClientsByWorkspaceKey.get(workspaceKey);
    if (active && isReusableActiveClientEntry(params, active)) {
      await active.interactionPreferencesReady;
      return active;
    }

    const client = existingClient ?? (await processManager.getClient(params));
    if (client.isDisposed || processManager.getExistingClient(params) !== client) {
      throw createRuntimeUnavailableError(params);
    }
    wireClient(client, params, "chat");

    // processManager 会按 workspaceKey 对并发启动 single-flight。await 期间若另一条
    // read/write 路径已登记同一 client，必须复用现有 entry，不能把已提升的写能力降回 false。
    const concurrent = activeClientsByWorkspaceKey.get(workspaceKey);
    if (concurrent && isReusableActiveClientEntry(params, concurrent)) {
      await concurrent.interactionPreferencesReady;
      return concurrent;
    }

    const entry: ActiveWorkspaceClient = {
      client,
      modelExecutionEnabled: false,
      workspace: buildWorkspaceRef(params),
      dynamicWorkflowPolicyMode: "disabled",
    };
    // 必须先发布完整屏障再调外部准备口，避免同步重入看见未初始化的 client，或同步异常留下半成品。
    entry.interactionPreferencesReady = Promise.resolve().then(() => prepareWorkspaceClient(entry));
    activeClientsByWorkspaceKey.set(workspaceKey, entry);
    try {
      await entry.interactionPreferencesReady;
      assertCurrentWorker(client, params);
      return entry;
    } catch (error) {
      if (activeClientsByWorkspaceKey.get(workspaceKey) === entry) activeClientsByWorkspaceKey.delete(workspaceKey);
      throw error;
    } finally {
      delete entry.interactionPreferencesReady;
    }
  }

  async function prepareWorkspaceClient(entry: ActiveWorkspaceClient): Promise<void> {
    const { client, workspace: params } = entry;
    const workspaceKey = resolveWorkspaceKey(params);
    assertCurrentWorker(client, params);
    const interactionPreferencesReady = (async () => {
      let appliedSnapshot: ZCodeAgentAppRuntimePreferences | undefined;
      while (policy.latestAppRuntimePreferences && policy.latestAppRuntimePreferences !== appliedSnapshot) {
        const snapshot = policy.latestAppRuntimePreferences;
        await enqueueInteractionPreferenceSync({
          client,
          preferences: { ...snapshot },
          workspace: params,
        });
        appliedSnapshot = snapshot;
      }
    })();
    // 动态工作流灰度门禁：workspace 级事实，在允许任何 session 工作前同步给 CLI，v4 冷恢复也才拿得到工具面。
    // 生效模式为关闭时不发请求（CLI 缺省即关闭，对旧 CLI/测试假客户端零打扰）；之后用户改选择时
    // 经同一条 workspace 串行链重发（launch.md「The user's choice」）。
    const dynamicWorkflowPolicyReady = enqueueDynamicWorkflowPolicySync(entry);
    const contextRetrievalReady = enqueueContextRetrievalConfigSync(entry);
    // 复用启动屏障：回调与元数据只在双方确认能力后携带目录来源，旧 Host 不收新字段。
    const directorySourceReady = (async () => {
      try {
        const capabilities = await client.request(
          zcodeProtocolMethods.runtimeCapabilities,
          {
            hostCapabilities: {
              sessionDirectorySource: Boolean(options?.resolveSessionDirectories),
            },
          },
          zcodeRuntimeCapabilitiesSchema,
        );
        // 复用启动阶段已完成的能力协商结果，避免 subscribe/send 热点路径重复发起 runtime/capabilities。
        seedDiscoveredCapabilities(client, capabilities);
        // worktree 任务只在 CLI 声明该能力时启用：旧 CLI 会静默丢弃 cwd / targetCwd，
        // 把会话建在 workspace 目录（docs/git/worktree.md §9.3），所以 Host 不能盲发。
        if (capabilities.worktreeCwd === true) worktreeCwdClients.add(client);
        if (capabilities.sessionChildBinding === true) sessionChildBindingClients.add(client);
        // 扩展来源只发给声明该能力的 CLI：旧 CLI 对 sendText 整条拒绝，对 createSession.firstInput
        // 静默剥掉来源，消息会被当成用户亲自输入。
        if (capabilities.extensionInputSource === true) extensionInputSourceClients.add(client);
        // 旧 CLI 会静默剥掉引用上的 comment / agent：用户看到批注而模型收不到，入口只对声明者开放。
        if (capabilities.conversationQuoteComment === true) {
          conversationQuoteCommentClients.add(client);
        }
        if (capabilities.sessionWorkspaceRouting) {
          await client.request(
            zcodeProtocolMethods.runtimeCapabilities,
            { hostCapabilities: { sessionWorkspaceRouting: true } },
            zcodeRuntimeCapabilitiesSchema,
          );
        } else if (processManager.isSharedRuntime(params)) {
          throw new Error("This Agent version does not support shared task workspace routing");
        }
      } catch (error) {
        if (processManager.isSharedRuntime(params) || !isProtocolMethodNotFoundError(error))
          throw error;
      }
    })();
    // 一个子步骤失败也应等同代其余写入结算后才允许重试，不能让失败代的配置晚于后继落地。
    const results = await Promise.allSettled([
      Promise.resolve().then(() => options?.prepareRuntimeWorkspace?.(params)),
      directorySourceReady,
      interactionPreferencesReady,
      dynamicWorkflowPolicyReady,
      contextRetrievalReady,
    ]);
    for (const result of results) if (result.status === "rejected") throw result.reason;
    assertCurrentWorker(client, params);
    logger.info(undefined, "为只读会话控制面启动 ZCode agent", {
      workspaceKey,
      workspacePath: params.workspacePath,
    });
  }

  async function getClient(params: ZCodeAgentWorkspaceTarget) {
    const client = await getExecutionClient(params);
    assertCurrentWorker(client, params);
    rememberClientTarget(client, params);
    return client;
  }

  async function getSessionClient(params: ZCodeAgentSessionTarget | ZCodeAgentCreateSessionParams) {
    const client = await getClient(params);
    assertCurrentWorker(client, params);
    rememberClientTarget(client, params, params.sessionId);
    return client;
  }

  async function getExecutionClient(params: ZCodeAgentWorkspaceTarget) {
    const workspaceKey = resolveWorkspaceKey(params);
    const active = activeClientsByWorkspaceKey.get(workspaceKey);
    if (active && isReusableActiveClientEntry(params, active) && active.modelExecutionEnabled) {
      return active.client;
    }

    const waiting: WaitingWorkspaceStartup = waitingWorkspaceStartups.get(workspaceKey) ?? {
      cancelled: false,
      workspace: buildWorkspaceRef(params),
    };
    if (!sameWorkerRoute(waiting.workspace, params)) throw createRuntimeUnavailableError(params);
    waitingWorkspaceStartups.set(workspaceKey, waiting);

    // 先登记 flight 再进入外部 readiness。异步失败只撤自己的等待；仅未就绪保留给 ready 事件续接。
    const starting = (waiting.starting ??= Promise.resolve().then(() =>
      startModelExecutionClient(waiting.workspace, waiting),
    ));
    try {
      return await starting;
    } catch (error) {
      if (!isProviderNotReadyError(error) && waitingWorkspaceStartups.get(workspaceKey) === waiting) {
        cancelWaitingWorkspaceStartup(workspaceKey);
      }
      throw error;
    } finally {
      if (waiting.starting === starting) delete waiting.starting;
    }
  }

  async function startModelExecutionClient(
    params: ZCodeAgentWorkspaceTarget,
    waiting: WaitingWorkspaceStartup,
  ): Promise<ZCodeProtocolClient> {
    const workspaceKey = resolveWorkspaceKey(params);
    const active = activeClientsByWorkspaceKey.get(workspaceKey);

    const readinessSnapshot = await resolveStartupReadiness();
    // readiness 读取可能与 workspace release 交错；release 删除 waiting identity 后，
    // 旧 continuation 不能创建新进程。未来重新打开同一路径会获得新的 identity，互不误伤。
    if (waiting.cancelled || waitingWorkspaceStartups.get(workspaceKey) !== waiting) {
      throw createRuntimeUnavailableError(params);
    }
    const readiness = readinessSnapshot?.readiness;
    if (!readinessSnapshot || !readiness?.ready) {
      const revision = readinessSnapshot?.revision ?? "missing";
      if (waiting.lastLoggedRevision !== revision) {
        waiting.lastLoggedRevision = revision;
        logger.info(
          undefined,
          active
            ? "provider/model 尚未就绪，ZCode agent 保持只读"
            : "provider/model 尚未就绪，ZCode agent 保持未启动",
          {
            providerCount: readinessSnapshot?.providerCount ?? 0,
            revision: readinessSnapshot?.revision ?? null,
            workspaceKey,
            workspacePath: params.workspacePath,
          },
        );
      }
      throw createProviderNotReadyError({ snapshot: readinessSnapshot, workspace: params });
    }

    const entry = await getOrStartReadOnlyClient(params);
    if (waiting.cancelled || waitingWorkspaceStartups.get(workspaceKey) !== waiting) {
      throw createRuntimeUnavailableError(params);
    }
    assertCurrentWorker(entry.client, params);
    entry.modelExecutionEnabled = true;
    processManager.markReady(params, entry.client);
    if (waiting.cancelled || waitingWorkspaceStartups.get(workspaceKey) !== waiting) {
      throw createRuntimeUnavailableError(params);
    }
    waitingWorkspaceStartups.delete(workspaceKey);
    logger.info(undefined, "provider/model 就绪，允许 ZCode agent 模型执行", {
      modelId: readiness.modelId,
      providerId: readiness.providerId,
      revision: readinessSnapshot.revision,
      workspaceKey,
      workspacePath: params.workspacePath,
    });
    return entry.client;
  }

  /**
   * 只读热会话的 rowsRange：只复用已运行的工作区 CLI（existing-only），执行端还要认识 residency；
   * 任一不满足都报 proto.sessionNotResident，调用方（手机预加载）跳过，绝不为预加载拉起进程。
   */
  async function getResidentRowsClient(params: ZCodeAgentConversationRowsRangeParams) {
    let client: ZCodeProtocolClient;
    try {
      client = await getReadOnlyClient(params, "existing-only");
    } catch {
      throw sessionNotResidentError(params.sessionId);
    }
    if (!(await supportsResidentRowsRange(client))) throw sessionNotResidentError(params.sessionId);
    return client;
  }

  async function getReadOnlyClient(
    params: ZCodeAgentWorkspaceTarget,
    runtimePolicy: "start-if-needed" | "existing-only" = "start-if-needed",
  ) {
    const client = await getReadOnlyRuntimeClient(params, runtimePolicy);
    assertCurrentWorker(client, params);
    rememberClientTarget(client, params);
    return client;
  }

  async function getReadOnlyRuntimeClient(
    params: ZCodeAgentWorkspaceTarget,
    runtimePolicy: "start-if-needed" | "existing-only" = "start-if-needed",
  ) {
    if (runtimePolicy === "existing-only") {
      const workspaceKey = resolveWorkspaceKey(params);
      const active = activeClientsByWorkspaceKey.get(workspaceKey);
      // existing-only 不允许冷启，但与主动订阅一样必须等待本代工作区准备完成。
      if (active && isReusableActiveClientEntry(params, active)) {
        await active.interactionPreferencesReady;
        return active.client;
      }
      // runtime available 可能先于原启动调用的 await continuation 到达。这里允许把
      // process manager 已登记的 client 提升为 service active entry，但绝不创建新进程。
      const existingClient = processManager.getExistingClient(params);
      if (!existingClient) {
        throw createRuntimeUnavailableError(params);
      }
      // 共享进程 available 事件可能抢先触发订阅；复用同一准备屏障，不能登记一个未初始化的工作区。
      return (await getOrStartReadOnlyClient(params, existingClient)).client;
    }
    return (await getOrStartReadOnlyClient(params)).client;
  }

  async function getPluginManagementClient(): Promise<ZCodeProtocolClient> {
    const workspace = { workspacePath: ensurePluginManagementWorkspacePath() };
    const client = await pluginProcessManager.getClient(workspace);
    wireClient(client, workspace, "plugin");
    return client;
  }

  // 全局工作流的载体运行时选择：
  // 调用方只给 `{ scope: "global" }` 不带 workspace 时，先复用任一已活跃的**本地** runtime
  // （existing-only 语义：只看 activeClientsByWorkspaceKey，绝不为此拉起新进程），否则回落到
  // 管理面 workspace——照 getPluginManagementClient 先例用专用 pluginProcessManager 拉一个控制面
  // runtime。选它而非 getOrStartReadOnlyClient 的理由：workflows/* 是无会话、不依赖 provider/model
  // 就绪的 workspace 级方法，管理面进程正是为这种「不寄居真实项目」的控制面能力准备的，且不会因
  // 真实 workspace 生命周期被 watchdog 回收；getOrStartReadOnlyClient 反而会把这个合成 workspace
  // 塞进 activeClientsByWorkspaceKey 并跑一遍交互偏好同步，污染会话 client map。两条路径都在本机，
  // homedir() 即用户家目录，全局根 `~/.zcode/workflows/` 因此解析到真实目录。
  // 远程 runtime（SSH/WSL identity 或带 remoteSessionId）的 home 不是本机，绝不选它当载体。
  function isLocalActiveWorkspaceClient(workspace: ZCodeAgentWorkspaceTarget): boolean {
    return (
      !workspace.remoteSessionId &&
      !(workspace.workspaceIdentity && isRemoteWorkspaceIdentity(workspace.workspaceIdentity))
    );
  }

  /** 归档永久删除的 CLI 载体：本机优先已有 runtime，没有就用管理面进程；远端只用已有连接。 */
  async function sessionDeletionClient(
    workspace: ZCodeAgentWorkspaceTarget,
  ): Promise<ZCodeProtocolClient> {
    // 路由不符、启动中或配置失败都不是“本机没有 Worker”。不能把旧连接的失败降级成管理进程删除。
    const allocated = () => processManager.hasWorkspaceAllocation(workspace) ||
      waitingWorkspaceStartups.has(resolveWorkspaceKey(workspace));
    if (!isLocalActiveWorkspaceClient(workspace) || allocated()) {
      return getReadOnlyClient(workspace, "existing-only");
    }
    const client = await getPluginManagementClient();
    if (allocated()) throw createRuntimeUnavailableError(workspace);
    return client;
  }

  // remoteSessionId 只用于 Host 选中原执行端；CLI 的严格 directory schema 不接受传输句柄。
  function deletionWireParams<T extends { workspace: ZCodeAgentWorkspaceTarget }>(params: T) {
    const { workspacePath, workspaceIdentity } = params.workspace;
    return { ...params, workspace: { workspacePath, workspaceIdentity } };
  }

  async function resolveGlobalSavedWorkflowCarrier(): Promise<{
    client: ZCodeProtocolClient;
    workspace: ZCodeWorkspaceRef;
  }> {
    for (const active of activeClientsByWorkspaceKey.values()) {
      if (!isLocalActiveWorkspaceClient(active.workspace)) {
        continue;
      }
      // disposed / stale entry 的清理语义与 getReadOnlyClient(existing-only) 一致：
      // isReusableActiveClientEntry 会顺手清掉已回收的 entry，然后我们跳过它继续找。
      if (!isReusableActiveClientEntry(active.workspace, active)) {
        continue;
      }
      await active.interactionPreferencesReady;
      assertCurrentWorker(active.client, active.workspace);
      return { client: active.client, workspace: buildWorkspaceRef(active.workspace) };
    }
    const managementWorkspace = { workspacePath: ensurePluginManagementWorkspacePath() };
    const client = await getPluginManagementClient();
    return { client, workspace: buildWorkspaceRef(managementWorkspace) };
  }

  // 五个 workflows/* 方法的载体：带 workspace 就直通（项目档，或 GUI 项目组里明说 scope 的动作），
  // 只给 `scope:"global"` 时交给 services 自选本机载体。
  async function resolveSavedWorkflowCarrier(
    params: ZCodeAgentSavedWorkflowTarget,
  ): Promise<{ client: ZCodeProtocolClient; workspace: ZCodeWorkspaceRef }> {
    if (savedWorkflowTargetHasWorkspace(params)) {
      return { client: await getReadOnlyClient(params), workspace: buildWorkspaceRef(params) };
    }
    return resolveGlobalSavedWorkflowCarrier();
  }

  // mcp/list 专用：与插件管理命令隔离进程，见 mcpStatusProcessManager 处的说明。
  async function getMcpStatusClient(): Promise<ZCodeProtocolClient> {
    const workspace = { workspacePath: ensurePluginManagementWorkspacePath() };
    const client = await mcpStatusProcessManager.getClient(workspace);
    wireClient(client, workspace, "mcp-status");
    return client;
  }

  return {
    wireClient, getClient, getSessionClient, getReadOnlyClient, getPluginManagementClient, getMcpStatusClient,
    getResidentRowsClient, isProviderNotReadyError, isLocalActiveWorkspaceClient, readSessionDirectories,
    sessionDeletionClient, deletionWireParams, resolveGlobalSavedWorkflowCarrier, resolveSavedWorkflowCarrier,
    disposeReadiness() {
      modelSelectionSubscription?.dispose();
      modelSelectionSubscription = undefined;
    },
  };
}

/** 内部装配引用，不把状态或未包装入口暴露到 RPC。 */
export interface AgentServiceRuntime {
  readonly state: AgentServiceState;
  readonly routes: AgentServiceRoutes;
  readonly policy: AgentServicePolicy;
  readonly clients: ReturnType<typeof createAgentServiceClients>;
}

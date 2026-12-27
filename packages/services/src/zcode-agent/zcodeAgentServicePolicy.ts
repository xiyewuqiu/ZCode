import {
  resolveWorkspaceKey,
  zcodeProviderRefreshRegistryResultSchema,
  zcodeProtocolMethods,
  zcodeWorkspaceUpdateInteractionPreferencesResultSchema,
  zcodeWorkspaceUpdateModelIoPreferencesResultSchema,
  zcodeWorkspaceUpdateDynamicWorkflowPolicyResultSchema,
  zcodeWorkspaceUpdateContextRetrievalConfigResultSchema,
  type DynamicWorkflowClientConfig,
  type DynamicWorkflowMode,
  applyDynamicWorkflowUserMode,
  createDynamicWorkflowClientConfig,
  DEFAULT_DYNAMIC_WORKFLOW_MODE,
  DYNAMIC_WORKFLOW_MODE_ON_FETCH_FAILURE,
  isDynamicWorkflowModeEnabled,
  normalizeDynamicWorkflowMode,
} from "@zcode/shared";
import {
  buildWorkspaceRef,
  isProtocolMethodNotFoundError,
} from "./zcodeAgentServiceCompatibility.js";
import { mergeAutomationMutationToolDenylist } from "#src/zcode-agent/automationToolPolicy.js";
import type {
  ZCodeAgentAppRuntimePreferences,
  ZCodeAgentWorkspaceTarget,
  ZCodeAgentConversationCommandParams,
} from "./zcodeAgent.js";
import {
  commandPayloadSchemas,
  type CommandEnvelope,
} from "@zcode/shared/zcode-protocol-v4";
import type { ZCodeProtocolClient } from "./zcodeProtocolClient.js";
import {
  assertNoHostOnlyWorktreeFields, isHostWorktreeCommand, logger, type ActiveWorkspaceClient,
} from "./zcodeAgentServiceInternals.js";
import type { AgentServiceState } from "./zcodeAgentServiceState.js";

/** 同一物理连接上的策略推送共用原串行链；读取偏好时不捕获旧快照。 */
export function createAgentServicePolicy(state: AgentServiceState) {
  const { activeClientsByWorkspaceKey, options } = state;
  const interactionPreferenceSyncByClient = new WeakMap<ZCodeProtocolClient, Promise<void>>();
  let latestAppRuntimePreferences: ZCodeAgentAppRuntimePreferences | undefined;
  /** 服务端「提供」的进程内单次读取；见 resolveDynamicWorkflowGate 的注释。 */
  let dynamicWorkflowOffer: Promise<DynamicWorkflowClientConfig | undefined> | undefined;
  /** desktop 推来的用户选择；只在没有本机设置权威（未注入 resolveDynamicWorkflowUserMode）时使用。 */
  let pushedDynamicWorkflowUserMode: DynamicWorkflowMode | undefined;
  /** 每个物理 CLI 的策略同步链：后入队的步骤在前一步落地后才读取生效模式并发送。 */
  const dynamicWorkflowPolicySyncByClient = new WeakMap<ZCodeProtocolClient, Promise<void>>();
  const contextRetrievalConfigSyncByClient = new WeakMap<ZCodeProtocolClient, Promise<void>>();
  async function refreshAgentProviderRegistry(params: {
    client: ZCodeProtocolClient;
    reason: string;
  }): Promise<void> {
    // 修复原因：这条请求原先走协议默认 3 分钟超时，且超时会触发
    // 「disposing stale protocol client」——整个 CLI 进程被回收。
    // 实测日志里能看到完整连锁：provider/refreshRegistry 超时(180006ms)
    // → 同连接的 subscribeConversationV4 被连带超时(180006.5ms)
    // → renderer「v4 conversation subscription failed」(180028ms)，
    // 用户体感是「打开会话卡三分钟然后失败」。
    //
    // 两处收紧：
    // 1. 超时上限从默认 3 分钟收到 30 秒——配置刷新本就该是快操作，
    //    让它长期占着会话首帧之前的关键路径是错的。
    // 2. 关闭超时连接失效判定：刷新失败最多让本次仍用旧配置，
    //    绝不该连带杀掉正在服务的进程。
    //
    // 失败在这里就地收敛而不是抛给调用方：9 处调用点全部没有 catch，
    // 且多处位于「provider-ready 后启动等待会话」这类关键路径上，
    // 抛错会直接中断启动流程、连带后续订阅一起失败。刷新 Registry 只是
    // 「让新配置尽快生效」的优化动作，不是会话可用性的前提。
    try {
      await params.client.request(
        zcodeProtocolMethods.providerRefreshRegistry,
        { reason: params.reason },
        zcodeProviderRefreshRegistryResultSchema,
        {
          timeoutMs: 30_000,
          invalidateConnectionOnTimeout: false,
        },
      );
    } catch (error) {
      logger.warn(undefined, "provider registry 刷新失败，继续使用现有配置", {
        reason: params.reason,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function enqueueInteractionPreferenceSync(params: {
    client: ZCodeProtocolClient;
    preferences: ZCodeAgentAppRuntimePreferences;
    workspace: ZCodeAgentWorkspaceTarget;
  }): Promise<void> {
    // 同一物理连接上的全局偏好必须串行，防止旧工作区快照覆盖新设置。
    const previous = interactionPreferenceSyncByClient.get(params.client) ?? Promise.resolve();
    const current = previous
      .catch(() => {
        // 前一次失败不能打乱之后开关提交的顺序；当前快照仍需继续尝试。
      })
      .then(async () => {
        await params.client.request(
          zcodeProtocolMethods.workspaceUpdateInteractionPreferences,
          {
            workspace: buildWorkspaceRef(params.workspace),
            preferences: {
              askUserQuestionAutoResolutionEnabled:
                params.preferences.askUserQuestionAutoResolutionEnabled,
            },
          },
          zcodeWorkspaceUpdateInteractionPreferencesResultSchema,
        );
        try {
          await params.client.request(
            zcodeProtocolMethods.workspaceUpdateModelIoPreferences,
            {
              workspace: buildWorkspaceRef(params.workspace),
              preferences: {
                fullRetentionEnabled: params.preferences.modelIoFullRetentionEnabled === true,
              },
            },
            zcodeWorkspaceUpdateModelIoPreferencesResultSchema,
          );
        } catch (error) {
          // 新 Host 兼容尚未升级的 CLI：只有 method-not-found 可降级，其他同步失败仍需上抛。
          if (!isProtocolMethodNotFoundError(error)) throw error;
        }
      });
    interactionPreferenceSyncByClient.set(params.client, current);
    void current.then(
      () => {
        if (interactionPreferenceSyncByClient.get(params.client) === current) {
          interactionPreferenceSyncByClient.delete(params.client);
        }
      },
      () => {
        if (interactionPreferenceSyncByClient.get(params.client) === current) {
          interactionPreferenceSyncByClient.delete(params.client);
        }
      },
    );
    return current;
  }

  /**
   * 服务端「提供」（docs/dynamic-workflow/launch.md「Gray release」）：Host 读取一次并在本进程内固定。
   * 三点理由：
   *   1. 判定落在 client 就绪路径上，不能每次建会话都等远端——3.12.2 已因此回归过一次；
   *   2. 读取失败按需加载（DYNAMIC_WORKFLOW_MODE_ON_FETCH_FAILURE = onDemand）闩住且不再重试，
   *      避免离线时每条 create 都赔上一次请求超时；代价是离线启动的 Host 到重启前都是 onDemand；
   *   3. 服务端翻转灰度按设计在下一个 Host 进程生效（provider 侧另有 1h 快照与 forceRefresh）。
   * 与 Off-Peak 不同：远程 workspace 同样可用，所以这里不看 workspaceIdentity / remoteSessionId。
   */
  function resolveDynamicWorkflowOffer(): Promise<DynamicWorkflowClientConfig | undefined> {
    const resolve = options?.resolveDynamicWorkflowClientConfig;
    if (!resolve) return Promise.resolve(undefined);
    dynamicWorkflowOffer ??= (async () => {
      try {
        return await resolve();
      } catch (error) {
        // 读取抛错说明不了服务端意图，与 provider 的请求失败同一裁决：按需加载提供。
        // 过去返回 undefined 再在 gate 回落 disabled，离线启动的 Host 会关掉工作流入口和工具；
        // 不用 alwaysOn 是因为它让每个新会话首轮就注册十个工作流工具，太占上下文。
        logger.warn(undefined, "动态工作流灰度读取失败，按需加载处理", {
          errorMessage: error instanceof Error ? error.message : String(error),
        });
        return createDynamicWorkflowClientConfig(DYNAMIC_WORKFLOW_MODE_ON_FETCH_FAILURE, "default");
      }
    })();
    return dynamicWorkflowOffer;
  }

  /** 用户选择（launch.md「The user's choice」）：本机设置权威每次现读；否则用 desktop 推来的值。 */
  async function resolveDynamicWorkflowUserMode(): Promise<DynamicWorkflowMode | undefined> {
    const read = options?.resolveDynamicWorkflowUserMode;
    if (!read) return pushedDynamicWorkflowUserMode;
    try {
      return normalizeDynamicWorkflowMode(await read());
    } catch (error) {
      // 设置读失败不能把功能关掉，也不能阻断建会话：按「跟随服务端」处理。
      logger.warn(undefined, "动态工作流用户选择读取失败，按跟随服务端处理", {
        errorMessage: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  /**
   * 生效模式 = 闩住的「提供」+ 此刻的用户选择。策略同步与三条创建路径同源调用，所以不会出现
   * "策略说开、create 说关"的裂口；选择不闩，改设置后下一次建会话立刻拿到新值。
   * `onDemand` 原样送到 CLI：它决定十个工具是首请求就注册还是等首次 `/workflow`。
   *
   * 用户选择永远生效（launch.md「The user's choice」）：提供读取失败时按 onDemand（见
   * resolveDynamicWorkflowOffer），resolver 没给值时按缺省 disabled，再套用户选择。
   * 没装配 resolver 的 Host 不接这个功能，选择不生效。
   */
  async function resolveDynamicWorkflowGate(): Promise<DynamicWorkflowMode> {
    if (!options?.resolveDynamicWorkflowClientConfig) return "disabled";
    const offer =
      (await resolveDynamicWorkflowOffer()) ??
      createDynamicWorkflowClientConfig(DEFAULT_DYNAMIC_WORKFLOW_MODE, "default");
    return applyDynamicWorkflowUserMode(offer, await resolveDynamicWorkflowUserMode()).mode;
  }

  /**
   * 把生效模式同步给一个 workspace 的 CLI（launch.md「The user's choice」）。同一 CLI 串行：
   * 每一步在执行时才读生效模式，后入队的步骤必然读到更新的选择，慢请求不会在新结论之后落地。
   * 与 CLI 已持有的策略相同就不发；关闭时发 enabled:false，让在线 CLI 的斜杠目录去掉 workflow。
   */
  function enqueueDynamicWorkflowPolicySync(entry: ActiveWorkspaceClient): Promise<void> {
    const workspaceKey = resolveWorkspaceKey(entry.workspace);
    const previous = dynamicWorkflowPolicySyncByClient.get(entry.client) ?? Promise.resolve();
    const current = previous.then(async () => {
      const mode = await resolveDynamicWorkflowGate();
      if (mode === entry.dynamicWorkflowPolicyMode) return;
      const enabled = isDynamicWorkflowModeEnabled(mode);
      try {
        await entry.client.request(
          zcodeProtocolMethods.workspaceUpdateDynamicWorkflowPolicy,
          // mode 与布尔同行（launch.md「On demand: activation」）；只认布尔的旧 CLI 的 strict
          // schema 会拒绝 mode，走下面的 warn 分支保持缺省关闭——与其它非 -32601 错误同判。
          { workspace: buildWorkspaceRef(entry.workspace), enabled, ...(enabled ? { mode } : {}) },
          zcodeWorkspaceUpdateDynamicWorkflowPolicyResultSchema,
        );
        entry.dynamicWorkflowPolicyMode = mode;
      } catch (error) {
        // 与 Off-Peak 同判据：-32601 是旧 CLI 的正常降级（其 z.object 也会丢掉 session flag，
        // 整体退回 disabled）；其它错误只记 warn，不阻断客户端就绪。
        if (!isProtocolMethodNotFoundError(error)) {
          logger.warn(undefined, "动态工作流策略同步失败，CLI 维持原策略", {
            workspaceKey,
            errorMessage: error instanceof Error ? error.message : String(error),
          });
        }
      }
    });
    dynamicWorkflowPolicySyncByClient.set(entry.client, current);
    return current;
  }

  /**
   * 等这个 CLI 已排队的动态工作流策略重发落地（launch.md「When it takes effect」）。
   * 修复原因：用户改选择后，策略重发只入队、不等应答（DWG-23），renderer 随即作废草稿并重读
   * slash 目录。关闭时 create 不带工作流字段、readPresentation 也没有参数，两者都读 CLI 缓存的
   * 策略；若先于重发到达 CLI，重建的预热会话和重读的目录仍是旧模式。重发在
   * syncDynamicWorkflowUserMode 返回前就已入队，所以在这里等队列即可保证先后，不靠时序。
   * 失败已在队列内记 warn，这里只要先后，不要结果。
   */
  async function awaitQueuedDynamicWorkflowPolicy(client: ZCodeProtocolClient): Promise<void> {
    await dynamicWorkflowPolicySyncByClient.get(client)?.catch(() => undefined);
  }

  function enqueueContextRetrievalConfigSync(entry: ActiveWorkspaceClient): Promise<void> {
    if (!options?.resolveContextRetrievalConfig) return Promise.resolve();
    const resolveConfig = options.resolveContextRetrievalConfig;
    const workspaceKey = resolveWorkspaceKey(entry.workspace);
    const previous = contextRetrievalConfigSyncByClient.get(entry.client) ?? Promise.resolve();
    const current = previous.then(async () => {
      try {
        const config = await resolveConfig();
        const synced = await entry.client.request(
          zcodeProtocolMethods.workspaceUpdateContextRetrievalConfig,
          { workspace: buildWorkspaceRef(entry.workspace), ...config },
          zcodeWorkspaceUpdateContextRetrievalConfigResultSchema,
        );
        logger.info(undefined, "上下文检索引擎配置已同步到 ZCode Agent CLI", {
          workspaceKey,
          vectorEnabled: synced.vectorEnabled,
          rerankEnabled: synced.rerankEnabled,
        });
      } catch (error) {
        if (!isProtocolMethodNotFoundError(error)) {
          logger.warn(undefined, "上下文检索引擎配置同步 CLI 失败，维持原配置", {
            workspaceKey,
            errorMessage: error instanceof Error ? error.message : String(error),
          });
        }
      }
    });
    contextRetrievalConfigSyncByClient.set(entry.client, current);
    return current;
  }

  /** 三条创建路径共用：布尔 + mode 的下发对（关闭时两者都缺席）。先等该 CLI 的策略追平。 */
  async function resolveDynamicWorkflowSessionFlags(client: ZCodeProtocolClient): Promise<{
    dynamicWorkflowEnabled: boolean;
    dynamicWorkflowMode?: DynamicWorkflowMode;
  }> {
    await awaitQueuedDynamicWorkflowPolicy(client);
    const mode = await resolveDynamicWorkflowGate();
    return isDynamicWorkflowModeEnabled(mode)
      ? { dynamicWorkflowEnabled: true, dynamicWorkflowMode: mode }
      : { dynamicWorkflowEnabled: false };
  }

  async function buildConversationCommandEnvelope(
    params: ZCodeAgentConversationCommandParams,
    client: ZCodeProtocolClient,
  ): Promise<CommandEnvelope> {
    const envelope = params.envelope;
    // cwd / worktreeCreation / targetCwd 只允许 Host 的 worktree 服务设置（docs/git/worktree.md §5.1）：
    // 渲染进程与手机经 RPC 传来的 JSON 无法携带 Symbol 键，因此不能伪造。
    if (!isHostWorktreeCommand(params)) assertNoHostOnlyWorktreeFields(envelope);
    if (envelope.type === "createSession") {
      const { dynamicWorkflowEnabled, dynamicWorkflowMode } =
        await resolveDynamicWorkflowSessionFlags(client);
      const payload = commandPayloadSchemas.createSession.parse(envelope.payload);
      return {
        ...envelope,
        payload: {
          ...payload,
          ...(dynamicWorkflowEnabled ? { dynamicWorkflowEnabled: true, dynamicWorkflowMode } : {}),
        },
      };
    }
    if (envelope.type !== "sendText") return envelope;

    const payload = commandPayloadSchemas.sendText.parse(envelope.payload);
    // 读取持久化 cronAutomationId 后不能把整个绑定会话永久视为 automation
    // 执行上下文。用户后续主动输入也因此丢失 CronUpdate/CronDelete。这里只认 Host 调度器在
    // 本轮 payload 显式注入的身份；runId/inputId 是追踪字段，CLI 不得用它恢复授权身份。
    if (payload.automationId) {
      // desktop continuous 的 automation 派发不一定经过 task adapter；在协议信封处合并本轮
      // denylist，且不覆盖调用方已有策略。
      return {
        ...envelope,
        payload: {
          ...payload,
          toolDisallowlist: mergeAutomationMutationToolDenylist(payload.toolDisallowlist ?? []),
        },
      };
    }
    return envelope;
  }

  return {
    get latestAppRuntimePreferences() { return latestAppRuntimePreferences; },
    refreshAgentProviderRegistry, enqueueInteractionPreferenceSync, enqueueDynamicWorkflowPolicySync,
    enqueueContextRetrievalConfigSync, awaitQueuedDynamicWorkflowPolicy, resolveDynamicWorkflowSessionFlags,
    buildConversationCommandEnvelope,

    async syncDynamicWorkflowUserMode(params: { mode?: DynamicWorkflowMode }): Promise<void> {
      // launch.md「The user's choice」：本机有设置权威时传入值只是变更信号，以设置文件为准；
      // desktop-attached remote Host 没有本机设置，推来的值就是选择。
      pushedDynamicWorkflowUserMode = normalizeDynamicWorkflowMode(params.mode);
      options?.forwardDynamicWorkflowUserMode?.(await resolveDynamicWorkflowUserMode());
      // 修复原因：这里原先 await 每个在线 CLI 的策略应答。CLI 正忙（如在途的 readPresentation）
      // 或还在启动时，调用迟迟不返回，renderer 的可用性快照就一直停在旧模式——用户选「关闭」后
      // 自动化页仍显示「工作流」标签（DWG-23）。快照只由 Host 的服务端提供与用户选择算出，与 CLI
      // 无关，所以选择记下即返回；CLI 重发仍走各自的串行链，不等它。
      for (const entry of activeClientsByWorkspaceKey.values()) {
        enqueueDynamicWorkflowPolicySync(entry).catch((error: unknown) => {
          logger.warn(undefined, "动态工作流策略重发失败", {
            workspaceKey: resolveWorkspaceKey(entry.workspace),
            errorMessage: error instanceof Error ? error.message : String(error),
          });
        });
      }
    },

    async syncContextRetrievalConfig(): Promise<void> {
      for (const entry of activeClientsByWorkspaceKey.values()) {
        enqueueContextRetrievalConfigSync(entry).catch(() => undefined);
      }
    },

    async syncAppRuntimePreferences(preferences: ZCodeAgentAppRuntimePreferences): Promise<void> {
      const normalizedPreferences: ZCodeAgentAppRuntimePreferences = {
        ...preferences,
        modelIoFullRetentionEnabled: preferences.modelIoFullRetentionEnabled === true,
        pluginAutoRecommendationEnabled: preferences.pluginAutoRecommendationEnabled === true,
      };
      latestAppRuntimePreferences = normalizedPreferences;
      const activeClients = [...activeClientsByWorkspaceKey.values()];
      await Promise.all(
        activeClients.map((entry) =>
          enqueueInteractionPreferenceSync({
            client: entry.client,
            preferences: { ...normalizedPreferences },
            workspace: entry.workspace,
          }),
        ),
      );
    },
  };
}

export type AgentServicePolicy = ReturnType<typeof createAgentServicePolicy>;

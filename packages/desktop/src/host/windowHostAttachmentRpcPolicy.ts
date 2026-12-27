import { AsyncLocalStorage } from "node:async_hooks";
import {
  ProxyChannel,
  type CancellationToken,
  type Event,
  type IDisposable,
  type IChannelServer,
  type IServerChannel,
} from "@zcode/rpc";
import {
  ServiceCollection,
  type ITerminalService,
  IProjectService,
  IRemoteProjectService,
  ITaskGroupService,
  IWindowControllerService,
  IBroadcastService,
  IWindowProjectService,
  IWindowRemoteProjectService,
  IWindowProjectChangesService,
  IMcpSyncService,
  IGenUiService,
  type ServiceExposurePolicy,
  type ZCodeAgentV4ClientMode,
  type ZCodeAgentWorkspaceTarget,
} from "@zcode/services";
import { createServiceLogger, createWindowProjectChangesService } from "@zcode/services/node";
import { ServiceChannels } from "@zcode/shared";

const logger = createServiceLogger("window-host-attachment-rpc");

const WEB_REMOTE_REPLAYABLE_ALLOWED_CHANNELS = new Set<string>([
  ServiceChannels.File,
  ServiceChannels.MediaPreview,
  ServiceChannels.System,
  // 手机终端此前被白名单挡在服务调用前并超时；已配对 attachment 复用原终端服务。
  ServiceChannels.Terminal,
  ServiceChannels.Git,
  ServiceChannels.GitCheckpoint,
  ServiceChannels.Setting,
  // 引导记录与 settings 同属该 attachment 的 owner；漏放行时手机调用超时，回退 settings 判定误弹引导。
  ServiceChannels.OnboardingRecord,
  ServiceChannels.Credential,
  ServiceChannels.CuaPermission,
  ServiceChannels.CuaPipSession,
  ServiceChannels.Broadcast,
  ServiceChannels.ZCodeTask,
  ServiceChannels.WindowController,
  ServiceChannels.ZCodeAgent,
  ServiceChannels.ZCodeSession,
  ServiceChannels.Project,
  ServiceChannels.TaskGroups,
  ServiceChannels.RemoteProjects,
  ServiceChannels.WindowProject,
  ServiceChannels.WindowRemoteProjects,
  ServiceChannels.WindowProjectChanges,
  ServiceChannels.FileWatcher,
  ServiceChannels.ProviderSettings,
  ServiceChannels.ModelSelection,
  // ProviderProvisioningTarget 携带跨 Environment 凭据写入，只允许受信 Desktop Host 调用，绝不进手机 allowlist。
  ServiceChannels.SourceServerWorkspace,
  ServiceChannels.UsageStats,
  ServiceChannels.Skills,
  // 手机端没有同步 UI，只在 UI 层隐藏不足以阻止写入：导入方法在 RPC 层仍可调用。
  // 因此 SkillSync、PluginSync 及后续新增的同步通道一律不进手机 allowlist。
  // McpSync 例外：通道里混有手机 MCP 设置页在用的配置方法，按方法放行，见 scopeMcpSyncServiceForMobile。
  ServiceChannels.McpSync,
  ServiceChannels.Plugins,
  ServiceChannels.PluginManagement,
  ServiceChannels.Subagents,
  ServiceChannels.Commands,
  ServiceChannels.Hooks,
  ServiceChannels.Memory,
  ServiceChannels.OutputStyle,
  ServiceChannels.SettingsSync,
  ServiceChannels.Bots,
  ServiceChannels.PromptAttachmentTransfer,
  // 手机 web 远控复用同一 ConversationComposer：漏放行时索引胶囊和提示词增强按钮
  // 会走 Unknown channel 并固定等待 1s 超时。两者都只作用于当前 workspace 的输入区，
  // 不扩大文件/终端之外的 Host 权限面。
  ServiceChannels.Context,
  ServiceChannels.PromptEnhancer,
]);

const WEB_REMOTE_REPLAYABLE_EXPOSURE_POLICY: ServiceExposurePolicy = {
  allowedChannels: WEB_REMOTE_REPLAYABLE_ALLOWED_CHANNELS,
};

export function resolveWindowHostServiceExposurePolicy(
  clientMode: ZCodeAgentV4ClientMode,
): ServiceExposurePolicy | undefined {
  // Host 只向手机暴露明确允许的频道，避免新注册的高权限服务自动开放。
  // mobile 必须使用显式 allowlist，让未审阅 channel 默认 fail-closed；桌面继续保持完整服务面。
  return clientMode === "web-remote-replayable" ? WEB_REMOTE_REPLAYABLE_EXPOSURE_POLICY : undefined;
}

// 手机 MCP 设置页（状态列表、远端 workspace MCP 目录读写）在用的配置方法；其余都是同步方法。
const MOBILE_MCP_SYNC_ALLOWED_METHODS = new Set<string>([
  "loadMcpFromUserDirectory",
  "saveMcpToUserDirectory",
  "listWorkspaceMcpServerStatuses",
  // 信任是同一目标 Host 的设置命令；不放开桌面专属的批量同步方法。
  "setWorkspaceMcpTrust",
] satisfies ReadonlyArray<keyof IMcpSyncService>);

function scopeMcpSyncServiceForMobile(service: IMcpSyncService): IMcpSyncService {
  const rejectMobileSync = async (): Promise<never> => {
    throw Object.assign(new Error("Remote sync is only available from Desktop"), {
      kind: "feature_disabled" as const,
    });
  };
  // 用 allowlist 而不是逐个列出同步方法：McpSync 以后新增的方法默认在手机上拒绝。
  return new Proxy({} as IMcpSyncService, {
    get: (_target, key) => {
      // 非字符串键、thenable 探测和 on* 事件键不伪装成方法，避免被当作 Promise 或事件订阅。
      if (typeof key !== "string" || key === "then" || /^on[A-Z]/.test(key)) return undefined;
      if (!MOBILE_MCP_SYNC_ALLOWED_METHODS.has(key)) return rejectMobileSync;
      const method = service[key as keyof IMcpSyncService] as (...args: unknown[]) => unknown;
      return (...args: unknown[]) => method.apply(service, args);
    },
  });
}

function resolveAttachmentOverrides(
  services: ServiceCollection,
  clientMode: ZCodeAgentV4ClientMode,
  overrides: ReadonlyMap<string, unknown> | undefined,
): ReadonlyMap<string, unknown> | undefined {
  if (clientMode !== "web-remote-replayable") return overrides;
  const mcpSync =
    (overrides?.get(IMcpSyncService.channelName) as IMcpSyncService | undefined) ??
    services.getOptional(IMcpSyncService);
  if (!mcpSync) return overrides;
  const scoped = new Map(overrides);
  if (mcpSync) scoped.set(IMcpSyncService.channelName, scopeMcpSyncServiceForMobile(mcpSync));
  return scoped;
}

type RunAttachmentRequest = <T>(request: () => Promise<T>) => Promise<T>;

// ProxyChannel 按运行时属性名派发，类型里隐藏方法并不能阻止端口释放整个执行宿主。
// 只允许 Host 自己释放 Worker；显式停止/重启单个会话仍经受保护的业务方法。
const HOST_ONLY_AGENT_METHODS = new Set([
  "disposeWorkspace",
  "releaseSessionsUnderDirectory",
  "releaseIdleSessionForTakeover",
  "probeAgentHostIdle",
  "probeIdle",
  "releaseIdle",
  "checkIdle",
  "bindChild",
  "session/bindChild",
  "session/releaseIdle",
  "workspace/checkIdle",
  "setConnectionFlowStateV4",
  "setTransportFlowState",
  "detachSessionResidentAgentService",
  "collectLocalRuntimeChildProcesses",
  "hasActiveCuaOperationTurn",
  "supportsWorktreeCwd",
  "supportsExtensionInputSource",
]);

function attachmentEvent<T>(runRequest: RunAttachmentRequest, getEvent: () => Event<T>, isCurrent: () => boolean): Event<T> {
  return (listener) => {
    let active = true;
    let unsubscribe: (() => void) | undefined;
    let failure: unknown;
    const dispose = () => {
      if (!active) return;
      active = false;
      try {
        unsubscribe?.();
      } catch (error) {
        // ChannelServer 逐个同步退订。一个上游失败不能阻断本端口其余订阅的回收。
        logger.warn(undefined, "Failed to unsubscribe attachment event", error);
      }
    };

    // 事件工厂和首次监听都会访问服务。两者都必须在原连接的同步准入段内运行；
    // ChannelServer 要同步拿到 disposable 或异常，不能用 Promise 代替或事后补挂。
    void runRequest(async () => {
      if (!active) return;
      try {
        const forward = AsyncLocalStorage.bind((value: T) => {
          // 共享 emitter 可能从另一端口触发，且 fire 已拷贝退订前的监听器列表。
          if (active && isCurrent()) listener(value);
        });
        const subscription = getEvent()(forward);
        // 断连先封新请求再清理；退订沿用原身份，但不能再过一次新请求准入。
        unsubscribe = AsyncLocalStorage.bind(() => subscription.dispose());
      } catch (error) {
        failure = error;
      }
    }).catch((error: unknown) => {
      if (!active) return; // 未同步准入已在下方以 EventError 收口。
      dispose();
      logger.warn(undefined, "Attachment event admission failed", error);
    });
    if (!unsubscribe) {
      active = false;
      throw failure ?? new Error("fault.connection.closed");
    }
    return { dispose };
  };
}

function subscriptionRelease(channel: string, command: string): string | undefined {
  if (channel === ServiceChannels.WindowController && command === "subscribeControllerV4") {
    return "unsubscribeControllerV4";
  }
  if (channel !== ServiceChannels.ZCodeAgent) return;
  switch (command) {
    case "subscribeConversationV4":
      return "unsubscribeConversationV4";
    case "subscribeSessionsIndexV4":
      return "unsubscribeSessionsIndexV4";
    case "subscribeWorkspaceConfigV4":
      return "unsubscribeWorkspaceConfigV4";
    default:
      return undefined;
  }
}

async function subscribeOnAttachment<T>(
  channel: IServerChannel,
  ctx: string,
  command: string,
  arg: unknown,
  token: CancellationToken,
  release: string,
): Promise<T> {
  // PromiseCancel 不一定伴随端口关闭。不能提前结束 Host 在途计数，必须等 ACK 并在
  // 原连接门面上用服务授予的 subscriptionId 退订，不能用调用方自报的 lease 或路由。
  if (token.isCancellationRequested) throw new Error("Cancelled");
  const target = (Array.isArray(arg) ? arg[0] : undefined) as ZCodeAgentWorkspaceTarget | undefined;
  const workspacePath = target?.workspacePath;
  const workspaceIdentity = target?.workspaceIdentity;
  const remoteSessionId = target?.remoteSessionId;
  if (release !== "unsubscribeControllerV4" && typeof workspacePath !== "string") {
    throw new Error("Missing subscription workspace");
  }
  let cancelled = false;
  const cancellation = token.onCancellationRequested(() => {
    cancelled = true;
  });
  try {
    // 取消只撤掉回包，不能让底层提前抛错而丢失真实 ACK；退订也不能复用已取消的 token。
    const result = await channel.call<T>(ctx, command, arg);
    if (!cancelled && !token.isCancellationRequested) return result;
    const subscriptionId = (result as { ack?: { subscriptionId?: unknown } })?.ack?.subscriptionId;
    if (typeof subscriptionId !== "string" || !subscriptionId) {
      throw new Error("Invalid subscription ACK");
    }
    if (release === "unsubscribeControllerV4") {
      await channel.call(ctx, release, [{ subscriptionId }]);
    } else {
      await channel.call(ctx, release, [{
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(remoteSessionId ? { remoteSessionId } : {}),
        subscriptionId,
        runtimePolicy: "existing-only",
      }]);
    }
    throw new Error("Cancelled");
  } finally {
    // ChannelServer 正常回包后也会清理 token；不得把正常完成误判成客户端取消。
    cancellation.dispose();
  }
}

function createAttachmentRpcServer(
  server: IChannelServer,
  allowTakeover: boolean,
  runRequest: RunAttachmentRequest = (request) => request(),
  isCurrent: () => boolean = () => true,
): IChannelServer {
  return {
    registerChannel(name, channel) {
      const executionChannel =
        name === ServiceChannels.ZCodeAgent ||
        name === ServiceChannels.ZCodeTask ||
        name === ServiceChannels.ZCodeSession ||
        name === ServiceChannels.Bots ||
        name === ServiceChannels.WindowController;
      server.registerChannel(name, {
        // 修复原因（2026-12-27）：拒绝、订阅与普通调用都绑定本次调用的 T，避免上下文推断出不同的泛型。
        call<T>(ctx: string, command: string, arg?: unknown, token?: CancellationToken): Promise<T> {
          // ProxyChannel 按属性取函数；原型、内部属性和事件都不是可调用的业务命令。
          if (
            typeof command !== "string" ||
            !/^[a-zA-Z]/.test(command) ||
            Object.hasOwn(Object.prototype, command) ||
            /^on[A-Z]/.test(command) ||
            command === "disposeAll" ||
            command === "disposeAllAndWait" ||
            // 只有按 id 关闭 PTY 是公开方法；其余 dispose 销毁的是整个服务或端口门面。
            (command === "dispose" && name !== ServiceChannels.Terminal) ||
            (executionChannel && HOST_ONLY_AGENT_METHODS.has(command)) ||
            (command === "takeoverSessionOwnership" &&
              (name !== ServiceChannels.ZCodeAgent || !allowTakeover))
          ) {
            return Promise.reject(new Error("fault.connection.hostOnly"));
          }
          // 在 RPC 调用入口绑定权限，Task / Session / Controller 异步转调不再落回内部身份。
          const release = token && subscriptionRelease(name, command);
          if (token && release) {
            return runRequest(() => subscribeOnAttachment<T>(channel, ctx, command, arg, token, release));
          }
          return runRequest(() => channel.call<T>(ctx, command, arg, token));
        },
        listen<T>(ctx: string, event: string, arg?: unknown): Event<T> {
          if (typeof event !== "string" || !/^on[A-Z]/.test(event)) {
            throw new Error("fault.connection.hostOnly");
          }
          return attachmentEvent(runRequest, () => channel.listen<T>(ctx, event, arg), isCurrent);
        },
      });
    },
  };
}

export function exposeWindowHostAttachmentServices(params: {
  server: IChannelServer;
  runRequest?: RunAttachmentRequest;
  isCurrent?: () => boolean;
  services: ServiceCollection;
  clientMode: ZCodeAgentV4ClientMode;
  overrides?: ReadonlyMap<string, unknown>;
  attachmentScope?: ServiceExposurePolicy["promptEnhancerAttachment"];
  windowServices?: ServiceCollection;
  /** 手机窗口目录与 project 频道同样叠加实时交互，避免远端 scope 下列表缺「待处理」。 */
  decorateWindowProjectService?: (service: IProjectService) => IProjectService;
}): void {
  const isLocalDesktop =
    params.clientMode === "desktop-continuous" && params.attachmentScope?.kind === "local";
  const server = createAttachmentRpcServer(params.server, isLocalDesktop, params.runRequest, params.isCurrent);
  // overrides 只替换已有频道。补充缺失的窗口频道时不能把连接门面写回复用的服务集合。
  const controller = params.overrides?.get(IWindowControllerService.channelName);
  const sharedController = params.services.getOptional(IWindowControllerService);
  // Controller 与 Agent 一样持有订阅。漏装独立门面时不能让另一个端口接管共享订阅。
  if (sharedController && (!controller || controller === sharedController)) {
    throw new Error("Controller RPC requires a connection-scoped service");
  }
  if (controller && !sharedController) {
    server.registerChannel(IWindowControllerService.channelName, ProxyChannel.fromService(controller));
  }
  if (params.clientMode === "web-remote-replayable" && params.attachmentScope?.kind === "remote") {
    if (!params.windowServices) throw new Error("window-project-directory.unavailable");
    // 原 project 属于 Source，替换会破坏工作区内的 mentions 等调用；窗口目录另用完整频道组。
    // 先取得所有必需服务，缺失时不发布部分频道，也不修改共享远端 ServiceCollection。
    const directory = new ServiceCollection()
      .register(
        IWindowProjectService,
        (params.decorateWindowProjectService ?? ((service: IProjectService) => service))(
          params.windowServices.get(IProjectService),
        ),
      )
      .register(IWindowRemoteProjectService, params.windowServices.get(IRemoteProjectService))
      .register(
        IWindowProjectChangesService,
        createWindowProjectChangesService(params.windowServices.get(IBroadcastService)),
      );
    if (!params.services.getOptional(ITaskGroupService)) {
      const groups = params.windowServices.getOptional(ITaskGroupService);
      if (groups) directory.register(ITaskGroupService, groups);
    }
    directory.exposeOnChannelServer(
      server,
      undefined,
      resolveWindowHostServiceExposurePolicy(params.clientMode),
    );
  }
  params.services.exposeOnChannelServer(
    server,
    resolveAttachmentOverrides(params.services, params.clientMode, params.overrides),
    {
      ...resolveWindowHostServiceExposurePolicy(params.clientMode),
      // 只传递 registry 批准的连接，不把工作树的实际执行目录固定为 attachment 根目录。
      promptEnhancerAttachment: params.attachmentScope ?? { kind: "local" },
      // 只有本机桌面 MessagePort 具备恢复权限；远端、手机和未知 scope 均默认拒绝。
      ...(isLocalDesktop ? { credentialStoreRecovery: "local-desktop" as const } : {}),
    },
  );
  if (params.clientMode === "web-remote-replayable") {
    const controllerServices =
      params.attachmentScope?.kind === "remote" ? params.windowServices! : params.services;
    const genUi = controllerServices.getOptional(IGenUiService);
    if (genUi) {
      // 发送前 listState 曾因整频道被拒而固定等待超时。只发布控制端的只读上下文接口，
      // 不把 sandbox、文件读取或状态写入连同完整 Gen UI 服务开放给手机。
      server.registerChannel(
        IGenUiService.channelName,
        ProxyChannel.fromService({ listState: genUi.listState.bind(genUi) }),
      );
    }
  }
}

/** 手机终端属于页面 owner，不属于可随导航换代的 RPC attachment。 */
export function createWindowHostTerminalOwners(onCleanupError: (error: unknown) => void) {
  type TerminalBinding = { base: ITerminalService; scope: ReturnType<typeof createTerminalScope> };
  let current: { id: string; scopes: Map<string, TerminalBinding> } | undefined;
  return {
    setOwner(id: string | null): void {
      if (current?.id === id) return;
      const previous = current;
      current = id === null ? undefined : { id, scopes: new Map() };
      // 先撤销旧 owner，再异步回收；旧 attachment 和晚到 create 均不能复活它。
      for (const { scope } of previous?.scopes.values() ?? []) scope.dispose();
    },
    bind(ownerId: string, scopeKey: string, base: ITerminalService): ITerminalService {
      if (current?.id !== ownerId) throw new Error("Terminal owner has ended");
      const previous = current.scopes.get(scopeKey);
      if (previous?.base === base) return previous.scope.service;
      // 页面重挂可复用同一连接；远端服务实例换代后不能把新端口重新绑定到旧连接的 PTY。
      const scope = createTerminalScope(base, onCleanupError);
      current.scopes.set(scopeKey, { base, scope });
      previous?.scope.dispose();
      return scope.service;
    },
  };
}

/** 旧客户端没有页面 owner 时按 attachment 回收，避免继续产生无主 PTY。 */
export function createTerminalScope(
  base: ITerminalService,
  onCleanupError: (error: unknown) => void,
) {
  let active = true;
  type TerminalEntry = { exit?: IDisposable };
  const terminals = new Map<string, TerminalEntry>();
  function assertActive(id?: string): void {
    if (!active || (id !== undefined && !terminals.has(id))) {
      throw new Error("Terminal owner has ended or does not own this terminal");
    }
  }
  const release = async (id: string) => {
    const entry = terminals.get(id);
    if (!entry) return;
    // 主动关闭和 owner 结束会并发；先摘下本实例，迟到的退出或释放回包不能删除同名新实例。
    terminals.delete(id);
    try {
      entry.exit?.dispose();
    } catch (error) {
      onCleanupError(error);
    }
    await base.dispose({ id });
  };
  const service: ITerminalService = {
    async create(params) {
      assertActive();
      const result = await base.create(params);
      // create 跨 RPC/加载 await；owner 已结束时必须回收返回的真实 PTY，不能只丢响应。
      if (!active) {
        await base.dispose({ id: result.id });
        throw new Error("Terminal owner has ended");
      }
      const entry: TerminalEntry = {};
      terminals.set(result.id, entry);
      try {
        entry.exit = base.onDynamicExit(result.id)(() => {
          if (terminals.get(result.id) !== entry) return;
          terminals.delete(result.id);
          entry.exit?.dispose();
        });
      } catch (error) {
        // 建立退出监听失败时，不能留下调用方根本没有拿到 id 的 PTY。
        if (terminals.get(result.id) === entry) await release(result.id).catch(onCleanupError);
        throw error;
      }
      if (terminals.get(result.id) !== entry) {
        entry.exit.dispose();
        throw new Error("Terminal exited while subscribing");
      }
      return result;
    },
    async write(params) {
      assertActive(params.id);
      await base.write(params);
    },
    async resize(params) {
      assertActive(params.id);
      await base.resize(params);
    },
    async dispose({ id }) {
      if (!active || !terminals.has(id)) return;
      await release(id);
    },
    async listTerminalIdsUnderPath(params) {
      assertActive();
      // attachment 只能看到自己创建的终端，不能借查询枚举 Host 上其他 owner 的终端。
      const ids = await base.listTerminalIdsUnderPath(params);
      assertActive();
      return ids.filter((id) => terminals.has(id));
    },
    onDynamicData(id) {
      assertActive(id);
      const entry = terminals.get(id);
      return (listener) => base.onDynamicData(id)((data) => {
        if (active && terminals.get(id) === entry) listener(data);
      });
    },
    onDynamicExit(id) {
      assertActive(id);
      return (listener) => base.onDynamicExit(id)((code) => {
        if (active) listener(code);
      });
    },
  };
  return {
    service,
    dispose(): void {
      if (!active) return;
      active = false;
      for (const id of terminals.keys()) void release(id).catch(onCleanupError);
    },
  };
}

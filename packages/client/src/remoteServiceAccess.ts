import { IGenUiService, type ZCodeAgentWorkspaceTarget } from "@zcode/services";
import { workspaceRoutePathKey } from "@zcode/shared";
import {
  SESSION_RESIDENT_ERROR_CODES,
  SESSION_RESIDENT_OWNER_UNAVAILABLE_FAULT,
  SESSION_RESIDENT_READONLY_FAULT,
} from "@zcode/shared/session-resident";
import {
  commandAckSchema,
  helloMessageSchema,
  opaqueProtocolIdSchema,
  v4ConversationSubscribeResultSchema,
  type CommandEnvelope,
  type HelloMessage,
  type HostCapabilities,
} from "@zcode/shared/zcode-protocol-v4";
import { ProxyChannel, type IChannelClient } from "@zcode/rpc";
import {
  IFileService,
  IMediaPreviewService,
  IGitService,
  IGitCheckpointService,
  ISystemService,
  ITerminalService,
  ISettingService,
  IOnboardingRecordService,
  ICredentialService,
  IBroadcastService,
  IZCodeTaskService,
  IZCodeAgentService,
  IZCodeSessionService,
  IProjectService,
  IManagedWorktreeInventoryService,
  IManagedWorktreeService,
  ITaskGroupService,
  IRemoteProjectService,
  ICuaPermissionService,
  IBotsService,
  IFileWatcherService,
  IModelSelectionService,
  IProviderSettingsService,
  IProviderProvisioningTargetService,
  ISourceServerWorkspaceService,
  ISourceServerManagementService,
  IDeviceSyncStateService,
  IProviderProvisioningStatusService,
  IExtensionsService,
  IExtensionViewsService,
  IExtensionGrantsService,
  IUsageStatsService,
  ISkillsService,
  ISkillSyncService,
  IUserConfigSyncService,
  IMcpSyncService,
  IPluginUiAppToolsService,
  IPluginUiSamplingService,
  IPluginUiBridgeService,
  IPluginSyncService,
  IPluginsService,
  IPluginManagementService,
  ISubagentsService,
  ICommandsService,
  IHooksService,
  IMemoryService,
  IOutputStyleService,
  ISettingsSyncService,
  IPromptAttachmentTransferService,
  IContextService,
  IPromptEnhancerService,
  IWindowControllerService,
  IWindowProjectService,
  IWindowRemoteProjectService,
  IWindowProjectChangesService,
  type WindowProjectDirectoryServices,
  type IServiceAccessor,
} from "@zcode/services";

export interface ServiceAccessOptions {
  sourceServerManagementService?: boolean;
  deviceSyncStateService?: boolean;
  extensionsService?: boolean;
  managedWorktreeService?: boolean;
  managedWorktreeInventoryService?: boolean;
  windowProjectDirectory?: boolean;
}

export type SessionOperationIdentity = Readonly<
  ZCodeAgentWorkspaceTarget &
    Pick<CommandEnvelope, "clientId" | "sessionId" | "commandId"> & { workspaceKey: string }
>;

type CommandRequest = Parameters<IZCodeAgentService["sendConversationCommandV4"]>[0];

function isProtocolId(value: unknown): boolean {
  // 标识不是展示文本：trim 会混淆不同回执，NUL 会与组合键分隔符冲突。只校验，不改写。
  return opaqueProtocolIdSchema.safeParse(value).success;
}

/** 只提取已有请求的身份，不重新分配命令、不把载荷或凭据放进错误。 */
export function getSessionOperationIdentity(request: CommandRequest): SessionOperationIdentity {
  const { workspacePath, remoteSessionId, envelope } = request;
  const { clientId, sessionId, commandId, payload } = envelope;
  const workspaceIdentity = request.workspaceIdentity?.trim();
  const creating = envelope.type === "createSession";
  // 创建桶的信封 ID 必须为 null；载荷里的预留 ID 是独立标识，不替代幂等桶。
  const reservedId = creating && payload !== null && typeof payload === "object" && "sessionId" in payload
    ? payload.sessionId
    : undefined;
  if (
    !workspacePath?.trim() ||
    !isProtocolId(clientId) ||
    !isProtocolId(commandId) ||
    (creating ? sessionId !== null : !isProtocolId(sessionId)) ||
    (reservedId !== undefined && !isProtocolId(reservedId)) ||
    (remoteSessionId !== undefined && !isProtocolId(remoteSessionId))
  ) {
    throw new TypeError("Invalid session operation identity");
  }
  return Object.freeze({
    workspacePath,
    workspaceKey: workspaceIdentity || workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
    clientId,
    sessionId,
    commandId,
  });
}

type WriteBlock =
  | typeof SESSION_RESIDENT_ERROR_CODES.readonlyWriteBlocked
  | typeof SESSION_RESIDENT_ERROR_CODES.ownerUnavailable;

export type ServiceConnectionErrorCode =
  | WriteBlock
  | "connection_closed"
  | "connection_aborted"
  | "stale_connection"
  | "invalid_hello"
  | "invalid_operation_identity"
  | "invalid_command_ack"
  | "capability_unavailable";

export class ServiceConnectionError extends Error {
  // 未发出也不代表可换目标自动重试；是否重新绑定并重试由原意图持有方决定。
  readonly retryable = false;
  readonly operation?: SessionOperationIdentity;
  readonly capability?: keyof HostCapabilities;

  constructor(
    readonly code: ServiceConnectionErrorCode,
    readonly generation: number,
    readonly outcome: "unknown" | "not-started",
    details: { operation?: SessionOperationIdentity; cause?: unknown; capability?: keyof HostCapabilities } = {},
  ) {
    super(code, { cause: details.cause });
    this.name = "ServiceConnectionError";
    this.operation = details.operation;
    this.capability = details.capability;
  }
}

export type ServiceConnectionCapabilities = Readonly<
  Pick<HelloMessage, "connectionId" | "clientMode" | "deliveryProfile"> & HostCapabilities
>;

interface AgentConnection {
  generation: number;
  assertCurrent(beforeSend?: boolean): void;
  assertCommandCurrent(beforeSend: boolean): void;
  acceptHello(hello: HelloMessage): void;
  onClosed(cleanup: () => void): void;
  dispose(reason?: Error): void;
}

type SessionAccess = Awaited<ReturnType<NonNullable<IZCodeAgentService["getSessionAccess"]>>>;
interface WriteFence {
  code?: WriteBlock;
  // 修复原因（2026-12-27）：同一项目的 worktree 共用逻辑拒写键，不能换目录绕过；
  // 权限查询与重绑凭据还须匹配原目录，端点仍由 routeKey 隔离，不改写实际 RPC 的 cwd。
  rebound?: { path: string; subscriptionKey: string };
  checking?: { path: string; promise: Promise<SessionAccess> };
}

function routeKey(target: ZCodeAgentWorkspaceTarget, id: string): string {
  return JSON.stringify([target.workspaceIdentity?.trim() || target.workspacePath, target.remoteSessionId, id]);
}

/**
 * 仅记本端口已知的拒写，不缓存 owner 或主动查询、申请租约。冷写仍由 Host 准入。
 * readonly → 显式重订阅 ACK → 本代 Host 再确认 owner，缺一不可；接管成功本身不是授权。
 */
function sessionWriteFence(agent: IZCodeAgentService, connection: AgentConnection) {
  const fences = new Map<string, WriteFence>();
  connection.onClosed(() => fences.clear());
  const { readonlyWriteBlocked, ownerUnavailable } = SESSION_RESIDENT_ERROR_CODES;

  function assertWritable(target: ZCodeAgentWorkspaceTarget, sessionId?: string | null, operation?: SessionOperationIdentity) {
    connection.assertCurrent(true);
    if (!sessionId) return;
    const code = fences.get(routeKey(target, sessionId))?.code;
    if (!code) return;
    const error = new ServiceConnectionError(code, connection.generation, "not-started", { operation });
    error.message = code === readonlyWriteBlocked ? SESSION_RESIDENT_READONLY_FAULT : SESSION_RESIDENT_OWNER_UNAVAILABLE_FAULT;
    throw error;
  }

  function guard<P extends ZCodeAgentWorkspaceTarget & { sessionId?: string }, R>(
    write: (params: P) => Promise<R>,
  ) {
    return async (request: P): Promise<R> => {
      const params = { ...request };
      assertWritable(params, params.sessionId);
      const result = await write(params);
      connection.assertCurrent();
      return result;
    };
  }

  const methods = {
    async getSessionAccess(request) {
      connection.assertCurrent(true);
      // RPC 可能等 Initialize 才序列化；用同份目标生成 key 并发给 Host，避免回包解除别的会话的拒写。
      const params = { ...request };
      const key = routeKey(params, params.sessionId);
      const path = workspaceRoutePathKey(params.workspacePath);
      const previous = fences.get(key);
      if (previous?.checking?.path === path) return previous.checking.promise;
      // 异目录并发查询必须换对象，旧查询的回包和 finally 都只能触碰旧屏障。
      const fence: WriteFence = previous?.checking
        ? { code: previous.code, rebound: previous.rebound }
        : previous ?? {};
      fences.set(key, fence);
      const promise = (async (): Promise<SessionAccess> => {
        try {
          const role = await agent.getSessionAccess?.(params);
          connection.assertCurrent();
          if (fences.get(key) !== fence) return "unavailable";
          if (role === "owner") {
            if (fence.code && fence.rebound?.path !== path) return "unavailable";
            fences.delete(key);
            return role;
          }
          fences.set(key, { code: role === "readonly" ? readonlyWriteBlocked : ownerUnavailable });
          return role === "readonly" ? role : "unavailable";
        } catch (error) {
          if (fences.get(key) === fence) fences.set(key, { code: ownerUnavailable });
          throw error;
        } finally {
          delete fence.checking;
        }
      })();
      fence.checking = { path, promise };
      return promise;
    },
    async takeoverSessionOwnership(request) {
      connection.assertCurrent(true);
      const params = { ...request };
      const key = routeKey(params, params.sessionId);
      if (!agent.takeoverSessionOwnership) {
        throw new ServiceConnectionError(ownerUnavailable, connection.generation, "not-started");
      }
      // 修复原因（2026-12-27）：只允许接管回包替换原屏障。冷调用也要按对象复核，
      // 不能把重订阅后已确认 owner 的空槽误认成旧空槽；接管失败不改变原拒写状态。
      const fence: WriteFence = fences.get(key) ?? {};
      fences.set(key, fence);
      try {
        await agent.takeoverSessionOwnership(params);
        connection.assertCurrent();
        if (fences.get(key) === fence) fences.set(key, { code: readonlyWriteBlocked });
      } finally {
        if (!fence.code && !fence.checking && fences.get(key) === fence) fences.delete(key);
      }
    },
    async subscribeConversationV4(request) {
      connection.assertCurrent(true);
      const params = { ...request };
      const key = routeKey(params, params.sessionId);
      const previous = fences.get(key);
      const binding = previous?.code ? { code: previous.code } : undefined;
      if (binding) fences.set(key, binding);
      else fences.delete(key);
      const result = await agent.subscribeConversationV4(params);
      connection.assertCurrent();
      // 只用合法 ACK 标记原目录重绑，不代替共享 transport 激活订阅或补发请求。
      if (binding && fences.get(key) === binding && v4ConversationSubscribeResultSchema.safeParse(result).success) {
        fences.set(key, {
          code: binding.code,
          rebound: {
            path: workspaceRoutePathKey(params.workspacePath),
            subscriptionKey: routeKey(params, result.ack.subscriptionId),
          },
        });
      }
      return result;
    },
    async unsubscribeConversationV4(request) {
      connection.assertCurrent(true);
      const params = { ...request };
      const released = routeKey(params, params.subscriptionId);
      const path = workspaceRoutePathKey(params.workspacePath);
      for (const [key, fence] of fences) {
        if (fence.rebound?.subscriptionKey === released && fence.rebound.path === path) {
          fences.set(key, { code: fence.code });
        }
      }
      return agent.unsubscribeConversationV4(params);
    },
    createSession: guard(agent.createSession),
    resumeSession: guard(agent.resumeSession),
    closeSession: guard(agent.closeSession),
    sendPrompt: guard(agent.sendPrompt),
    compactSession: guard(agent.compactSession),
    goalSession: guard(agent.goalSession),
    setModel: guard(agent.setModel),
    setThoughtLevel: guard(agent.setThoughtLevel),
    setMode: guard(agent.setMode),
    ensureSessionReady: guard(agent.ensureSessionReady),
    stopSessionRuntime: guard(agent.stopSessionRuntime),
    restartSessionRuntime: guard(agent.restartSessionRuntime),
    attachmentBeginV4: guard(agent.attachmentBeginV4),
    attachmentChunkV4: guard(agent.attachmentChunkV4),
    attachmentCommitV4: guard(agent.attachmentCommitV4),
    attachmentAbortV4: guard(agent.attachmentAbortV4),
    async executeSessionDeletion(params) {
      assertWritable(params.workspace, params.sessionId);
      if (!agent.executeSessionDeletion) {
        throw new ServiceConnectionError(ownerUnavailable, connection.generation, "not-started");
      }
      return agent.executeSessionDeletion(params);
    },
  } satisfies Partial<IZCodeAgentService>;
  return { methods, assertWritable };
}

/** 只适配既有握手与命令；事件、权限、接管、恢复等保持原服务的 RPC 分类与错误。 */
function bindAgentConnection(agent: IZCodeAgentService, connection: AgentConnection): IZCodeAgentService {
  const { generation } = connection;
  const writes = sessionWriteFence(agent, connection);
  let pendingHello: Promise<HelloMessage> | undefined;

  async function readHello(): Promise<HelloMessage> {
    const rawHello = await agent.helloConversationV4();
    connection.assertCurrent();
    try {
      // 不向 Surface 透传包含对端原始字段的校验异常，也不以无效握手覆盖已确认的连接身份。
      const parsed = helloMessageSchema.safeParse(rawHello);
      if (!parsed.success || !isProtocolId(parsed.data.connectionId)) {
        throw new ServiceConnectionError("invalid_hello", generation, "not-started");
      }
      connection.acceptHello(parsed.data);
      return parsed.data;
    } catch (error) {
      connection.dispose(error instanceof Error ? error : new Error("Invalid hello"));
      throw error;
    }
  }

  const methods: Partial<IZCodeAgentService> = {
    ...writes.methods,
    helloConversationV4() {
      // 关闭和旧 hello 的 finally 之间仍可能重入；新调用未发出，不能借用旧回执或 unknown。
      try {
        connection.assertCurrent(true);
      } catch (error) {
        return Promise.reject(error);
      }
      // 只合并并发握手；后续调用仍须获取新 serverTime，不能把握手当永久缓存。
      return pendingHello ??= readHello().finally(() => {
        pendingHello = undefined;
      });
    },
    async sendConversationCommandV4(request) {
      let operation: SessionOperationIdentity;
      let snapshot: CommandRequest;
      let targetSessionId: string | null;
      try {
        // 创建桶的 sessionId 必须保持 null，但拒写校验还要覆盖载荷中的实际预留 ID。
        // Initialize 前 RPC 尚未序列化；必须用同一份快照做校验和投递，不能再读调用方的对象。
        const envelope = { ...request.envelope };
        if (envelope.workspace) envelope.workspace = { ...envelope.workspace };
        targetSessionId = envelope.sessionId;
        const { payload } = envelope;
        if (envelope.type === "createSession" && payload && typeof payload === "object" && "sessionId" in payload) {
          const sessionId = payload.sessionId;
          envelope.payload = { ...payload, sessionId };
          if (typeof sessionId === "string") targetSessionId = sessionId;
        }
        snapshot = { ...request, envelope };
        operation = getSessionOperationIdentity(snapshot);
      } catch (cause) {
        throw new ServiceConnectionError("invalid_operation_identity", generation, "not-started", { cause });
      }
      try {
        connection.assertCommandCurrent(true);
        writes.assertWritable(snapshot, targetSessionId, operation);
        const ack = await agent.sendConversationCommandV4(snapshot);
        connection.assertCommandCurrent(false);
        // 仅匹配 ID 会把缺 status / revision 的残缺响应当作回执。合法业务拒绝仍原样交付。
        if (ack?.commandId !== operation.commandId || !commandAckSchema.safeParse(ack).success) {
          throw new ServiceConnectionError("invalid_command_ack", generation, "unknown", { operation });
        }
        return ack;
      } catch (error) {
        // 同一代的 pending RPC 共用关闭原因，必须逐条附加身份，不能改写共享 Error。
        if (error instanceof ServiceConnectionError && !error.operation) {
          throw new ServiceConnectionError(error.code, generation, error.outcome, {
            operation, capability: error.capability, cause: error.cause ?? error,
          });
        }
        throw error;
      }
    },
  };
  return new Proxy(agent, {
    get(target, key) {
      return Reflect.get(Object.hasOwn(methods, key) ? methods : target, key);
    },
  });
}

/**
 * RemoteServiceAccess — 通过 ChannelClient 自动创建类型安全的服务代理
 *
 * 新增服务只需在此添加一个 getter。
 */
export class RemoteServiceAccess implements IServiceAccessor {
  readonly windowProjectDirectory?: WindowProjectDirectoryServices;
  readonly fileService: IFileService;
  readonly mediaPreviewService: IMediaPreviewService;
  readonly gitService: IGitService;
  readonly gitCheckpointService: IGitCheckpointService;
  readonly systemService: ISystemService;
  readonly terminalService: ITerminalService;
  readonly settingService: ISettingService;
  readonly onboardingRecordService: IOnboardingRecordService;
  readonly credentialService: ICredentialService;
  readonly broadcastService: IBroadcastService;
  readonly zcodeTaskService: IZCodeTaskService;
  readonly windowControllerService: IWindowControllerService;
  readonly zcodeAgentService: IZCodeAgentService;
  readonly zcodeSessionService: IZCodeSessionService;
  readonly taskGroupService: ITaskGroupService;
  readonly projectService: IProjectService;
  readonly managedWorktreeService?: IManagedWorktreeService;
  readonly managedWorktreeInventoryService?: IManagedWorktreeInventoryService;
  readonly remoteProjectService: IRemoteProjectService;
  // cuaPermissionService 在 IServiceAccessor 上是可选（远端/bots host 不提供），但桌面 renderer
  // 经 RPC 一定能拿到（main host 始终注册此 descriptor；非 macOS / 未启用时方法返回 available:false）。
  readonly cuaPermissionService: ICuaPermissionService;
  readonly botsService: IBotsService;
  readonly fileWatcherService: IFileWatcherService;
  readonly providerSettingsService: IProviderSettingsService;
  readonly modelSelectionService: IModelSelectionService;
  /** Host-only target proxy；不属于 IServiceAccessor，避免向 Renderer 暴露 Secret 写入接口。 */
  readonly providerProvisioningTargetService!: IProviderProvisioningTargetService;
  readonly sourceServerWorkspaceService: ISourceServerWorkspaceService;
  /** 仅 desktop base attachment 注册；其他 scope 必须按可选能力消费。 */
  readonly sourceServerManagementService?: ISourceServerManagementService;
  /** 仅 desktop base attachment 注册：数据同步页的设备同步状态。 */
  readonly deviceSyncStateService?: IDeviceSyncStateService;
  readonly providerProvisioningStatusService?: IProviderProvisioningStatusService;
  /** 仅 desktop base attachment 注册：扩展（docs/plugins/extension-host.md）。 */
  readonly extensionsService?: IExtensionsService;
  readonly extensionViewsService?: IExtensionViewsService;
  readonly extensionGrantsService?: IExtensionGrantsService;
  readonly usageStatsService: IUsageStatsService;
  readonly skillsService: ISkillsService;
  readonly skillSyncService: ISkillSyncService;
  readonly mcpSyncService: IMcpSyncService;
  readonly genUiService: IGenUiService;
  readonly pluginUiBridgeService: IPluginUiBridgeService;
  readonly pluginUiSamplingService: IPluginUiSamplingService;
  readonly pluginUiAppToolsService: IPluginUiAppToolsService;
  readonly pluginSyncService: IPluginSyncService;
  readonly userConfigSyncService: IUserConfigSyncService;
  readonly pluginsService: IPluginsService;
  readonly pluginManagementService: IPluginManagementService;
  readonly subagentsService: ISubagentsService;
  readonly commandsService: ICommandsService;
  readonly hooksService: IHooksService;
  readonly memoryService: IMemoryService;
  readonly outputStyleService: IOutputStyleService;
  readonly settingsSyncService: ISettingsSyncService;
  readonly promptAttachmentTransferService: IPromptAttachmentTransferService;
  readonly contextService: IContextService;
  readonly promptEnhancerService: IPromptEnhancerService;

  constructor(
    channelClient: IChannelClient,
    options: ServiceAccessOptions = {},
    connection?: AgentConnection,
  ) {
    // 修复原因（2026-12-27）：惰性代理不验证频道是否已注册，D19 规定仅布尔 true 可开启可选频道，不能把字符串 "false" 等当成授权。
    // 远端工作区的 project 必须保留 Source 语义；只有显式能力才创建完整窗口目录组。
    if (options.windowProjectDirectory === true) {
      this.windowProjectDirectory = {
        projectService: ProxyChannel.toService(
          channelClient.getChannel(IWindowProjectService.channelName),
        ),
        remoteProjectService: ProxyChannel.toService(
          channelClient.getChannel(IWindowRemoteProjectService.channelName),
        ),
        changesService: ProxyChannel.toService(
          channelClient.getChannel(IWindowProjectChangesService.channelName),
        ),
      };
    }
    this.fileService = ProxyChannel.toService<IFileService>(
      channelClient.getChannel(IFileService.channelName),
    );
    // Host 已注册 media-preview channel，但遗漏 renderer proxy 时，PreviewPane
    // 会静默回退到 8 MiB 的 file.readMediaPreview，导致大 MP4 无法打开。
    this.mediaPreviewService = ProxyChannel.toService<IMediaPreviewService>(
      channelClient.getChannel(IMediaPreviewService.channelName),
    );
    this.gitService = ProxyChannel.toService<IGitService>(
      channelClient.getChannel(IGitService.channelName),
    );
    this.gitCheckpointService = ProxyChannel.toService<IGitCheckpointService>(
      channelClient.getChannel(IGitCheckpointService.channelName),
    );
    this.systemService = ProxyChannel.toService<ISystemService>(
      channelClient.getChannel(ISystemService.channelName),
    );
    this.terminalService = ProxyChannel.toService<ITerminalService>(
      channelClient.getChannel(ITerminalService.channelName),
    );
    this.settingService = ProxyChannel.toService<ISettingService>(
      channelClient.getChannel(ISettingService.channelName),
    );
    this.onboardingRecordService = ProxyChannel.toService<IOnboardingRecordService>(
      channelClient.getChannel(IOnboardingRecordService.channelName),
    );
    this.credentialService = ProxyChannel.toService<ICredentialService>(
      channelClient.getChannel(ICredentialService.channelName),
    );
    this.broadcastService = ProxyChannel.toService<IBroadcastService>(
      channelClient.getChannel(IBroadcastService.channelName),
    );
    this.zcodeTaskService = ProxyChannel.toService<IZCodeTaskService>(
      channelClient.getChannel(IZCodeTaskService.channelName),
    );
    this.windowControllerService = ProxyChannel.toService<IWindowControllerService>(
      channelClient.getChannel(IWindowControllerService.channelName),
    );
    const agent = ProxyChannel.toService<IZCodeAgentService>(
      channelClient.getChannel(IZCodeAgentService.channelName),
    );
    // Host 内部的透明 relay 不属于 Surface，不能替下游另做一次握手或改写其身份。
    this.zcodeAgentService = connection ? bindAgentConnection(agent, connection) : agent;
    this.remoteProjectService = ProxyChannel.toService<IRemoteProjectService>(
      channelClient.getChannel(IRemoteProjectService.channelName),
    );
    this.taskGroupService = ProxyChannel.toService<ITaskGroupService>(
      channelClient.getChannel(ITaskGroupService.channelName),
    );
    this.projectService = ProxyChannel.toService<IProjectService>(
      channelClient.getChannel(IProjectService.channelName),
    );
    // 代理对象不能证明远端注册了频道；只在桌面 base 明确提供能力时创建，避免远程/手机误订阅。
    this.managedWorktreeService = options.managedWorktreeService === true
      ? ProxyChannel.toService<IManagedWorktreeService>(
          channelClient.getChannel(IManagedWorktreeService.channelName),
        )
      : undefined;
    // 设备级管理（设置页 Worktrees）：本机 base 与声明了能力的远端 source-settings 才创建。
    this.managedWorktreeInventoryService = options.managedWorktreeInventoryService === true
      ? ProxyChannel.toService<IManagedWorktreeInventoryService>(
          channelClient.getChannel(IManagedWorktreeInventoryService.channelName),
        )
      : undefined;
    this.zcodeSessionService = ProxyChannel.toService<IZCodeSessionService>(
      channelClient.getChannel(IZCodeSessionService.channelName),
    );
    this.cuaPermissionService = ProxyChannel.toService<ICuaPermissionService>(
      channelClient.getChannel(ICuaPermissionService.channelName),
    );
    this.botsService = ProxyChannel.toService<IBotsService>(
      channelClient.getChannel(IBotsService.channelName),
    );
    this.fileWatcherService = ProxyChannel.toService<IFileWatcherService>(
      channelClient.getChannel(IFileWatcherService.channelName),
    );
    this.providerSettingsService = ProxyChannel.toService<IProviderSettingsService>(
      channelClient.getChannel(IProviderSettingsService.channelName),
    );
    this.modelSelectionService = ProxyChannel.toService<IModelSelectionService>(
      channelClient.getChannel(IModelSelectionService.channelName),
    );
    Object.defineProperty(this, "providerProvisioningTargetService", {
      value: ProxyChannel.toService<IProviderProvisioningTargetService>(
        channelClient.getChannel(IProviderProvisioningTargetService.channelName),
      ),
      enumerable: false,
    });
    this.sourceServerWorkspaceService = ProxyChannel.toService<ISourceServerWorkspaceService>(
      channelClient.getChannel(ISourceServerWorkspaceService.channelName),
    );
    // Bug 原因：ProxyChannel 是惰性的，无论服务端是否注册 channel 都能构造出“看似存在”
    // 的对象，optional 合同因此在首次调用时才失败。scope 创建时必须显式声明能力。
    this.sourceServerManagementService = options.sourceServerManagementService === true
      ? ProxyChannel.toService<ISourceServerManagementService>(
          channelClient.getChannel(ISourceServerManagementService.channelName),
        )
      : undefined;
    this.deviceSyncStateService = options.deviceSyncStateService === true
      ? ProxyChannel.toService<IDeviceSyncStateService>(
          channelClient.getChannel(IDeviceSyncStateService.channelName),
        )
      : undefined;
    // 与设备同步状态同属数据同步页的本机 Host 服务：同一开关（只在桌面 base 连接打开）。
    this.extensionsService = options.extensionsService === true
      ? ProxyChannel.toService<IExtensionsService>(
          channelClient.getChannel(IExtensionsService.channelName),
        )
      : undefined;
    // 扩展视图门面与扩展门面同一开关：同一个 Window Host 服务，只是另一个频道（§8）。
    this.extensionViewsService = options.extensionsService === true
      ? ProxyChannel.toService<IExtensionViewsService>(
          channelClient.getChannel(IExtensionViewsService.channelName),
        )
      : undefined;
    // 扩展授权门面与扩展门面同一开关（§17.7）：只在桌面 base 连接打开，不进手机白名单。
    this.extensionGrantsService = options.extensionsService === true
      ? ProxyChannel.toService<IExtensionGrantsService>(
          channelClient.getChannel(IExtensionGrantsService.channelName),
        )
      : undefined;
    this.providerProvisioningStatusService = options.deviceSyncStateService === true
      ? ProxyChannel.toService<IProviderProvisioningStatusService>(
          channelClient.getChannel(IProviderProvisioningStatusService.channelName),
        )
      : undefined;
    this.usageStatsService = ProxyChannel.toService<IUsageStatsService>(
      channelClient.getChannel(IUsageStatsService.channelName),
    );
    this.skillsService = ProxyChannel.toService<ISkillsService>(
      channelClient.getChannel(ISkillsService.channelName),
    );
    this.skillSyncService = ProxyChannel.toService<ISkillSyncService>(
      channelClient.getChannel(ISkillSyncService.channelName),
    );
    this.mcpSyncService = ProxyChannel.toService<IMcpSyncService>(
      channelClient.getChannel(IMcpSyncService.channelName),
    );
    this.genUiService = ProxyChannel.toService<IGenUiService>(
      channelClient.getChannel(IGenUiService.channelName),
    );
    this.pluginUiBridgeService = ProxyChannel.toService<IPluginUiBridgeService>(
      channelClient.getChannel(IPluginUiBridgeService.channelName),
    );
    this.pluginUiSamplingService = ProxyChannel.toService<IPluginUiSamplingService>(
      channelClient.getChannel(IPluginUiSamplingService.channelName),
    );
    this.pluginUiAppToolsService = ProxyChannel.toService<IPluginUiAppToolsService>(
      channelClient.getChannel(IPluginUiAppToolsService.channelName),
    );
    this.pluginSyncService = ProxyChannel.toService<IPluginSyncService>(
      channelClient.getChannel(IPluginSyncService.channelName),
    );
    this.userConfigSyncService = ProxyChannel.toService<IUserConfigSyncService>(
      channelClient.getChannel(IUserConfigSyncService.channelName),
    );
    this.pluginsService = ProxyChannel.toService<IPluginsService>(
      channelClient.getChannel(IPluginsService.channelName),
    );
    this.pluginManagementService = ProxyChannel.toService<IPluginManagementService>(
      channelClient.getChannel(IPluginManagementService.channelName),
    );
    this.subagentsService = ProxyChannel.toService<ISubagentsService>(
      channelClient.getChannel(ISubagentsService.channelName),
    );
    this.commandsService = ProxyChannel.toService<ICommandsService>(
      channelClient.getChannel(ICommandsService.channelName),
    );
    this.hooksService = ProxyChannel.toService<IHooksService>(
      channelClient.getChannel(IHooksService.channelName),
    );
    this.memoryService = ProxyChannel.toService<IMemoryService>(
      channelClient.getChannel(IMemoryService.channelName),
    );
    this.outputStyleService = ProxyChannel.toService<IOutputStyleService>(
      channelClient.getChannel(IOutputStyleService.channelName),
    );
    this.settingsSyncService = ProxyChannel.toService<ISettingsSyncService>(
      channelClient.getChannel(ISettingsSyncService.channelName),
    );
    this.promptAttachmentTransferService = ProxyChannel.toService<IPromptAttachmentTransferService>(
      channelClient.getChannel(IPromptAttachmentTransferService.channelName),
    );
    this.contextService = ProxyChannel.toService<IContextService>(
      channelClient.getChannel(IContextService.channelName),
    );
    this.promptEnhancerService = ProxyChannel.toService<IPromptEnhancerService>(
      channelClient.getChannel(IPromptEnhancerService.channelName),
    );
  }
}

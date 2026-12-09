import { Cron } from "croner";
import { ServiceChannels } from "@zcode/shared";

/**
 * Renderer 运行时对 `@zcode/services` 的受控替身。
 *
 * 顶层 services 入口带 Node 实现（SQLite、凭据加解密、child_process、AsyncLocalStorage），
 * 被浏览器加载时会在模块初始化阶段抛错，整棵 React 树挂载前崩掉（白屏）。这里只提供
 * renderer 真正需要的两类符号：
 *   1. 服务 descriptor —— 只是 channel 值，用于 RPC 寻址；
 *   2. 纯函数 —— 无 IO、无 Node 内建模块依赖。
 * 类型仍由 tsconfig 指向真实 services，运行时值只服务浏览器。
 */
// 真实 descriptor 形状是 { channelName }（见 services/src/descriptors.ts）；
// 字段名写错会让所有 RPC 服务解析成 undefined（UI 表现为模型配置加载失败）。
const descriptor = (channel: string): { channelName: string } => ({ channelName: channel });

export const IBotsService = descriptor(ServiceChannels.Bots);
export const IBroadcastService = descriptor(ServiceChannels.Broadcast);
export const IClientConfigService = descriptor(ServiceChannels.ClientConfig);
export const IClientScenesService = descriptor(ServiceChannels.ClientScenes);
export const ICloudContentService = descriptor(ServiceChannels.CloudContent);
export const ICodingPlanSubscriptionService = descriptor(ServiceChannels.CodingPlanSubscription);
export const ICommandsService = descriptor(ServiceChannels.Commands);
export const IContextService = descriptor(ServiceChannels.Context);
export const IConversationShareService = descriptor(ServiceChannels.ConversationShare);
export const ICredentialService = descriptor(ServiceChannels.Credential);
export const ICuaPermissionService = descriptor(ServiceChannels.CuaPermission);
export const IDataSyncService = descriptor(ServiceChannels.DataSync);
export const IDeviceSyncStateService = descriptor(ServiceChannels.DeviceSyncState);
export const IExtensionGrantsService = descriptor(ServiceChannels.ExtensionGrants);
export const IExtensionViewsService = descriptor(ServiceChannels.ExtensionViews);
export const IExtensionsService = descriptor(ServiceChannels.Extensions);
export const IFeedbackService = descriptor(ServiceChannels.Feedback);
export const IFileService = descriptor(ServiceChannels.File);
export const IFileWatcherService = descriptor(ServiceChannels.FileWatcher);
export const IGenUiService = descriptor(ServiceChannels.GenUi);
export const IGitCheckpointService = descriptor(ServiceChannels.GitCheckpoint);
export const IGitService = descriptor(ServiceChannels.Git);
export const IHighspeedCardService = descriptor(ServiceChannels.HighspeedCard);
export const IHooksService = descriptor(ServiceChannels.Hooks);
export const IManagedWorktreeInventoryService = descriptor(ServiceChannels.ManagedWorktreeInventory);
export const IManagedWorktreeService = descriptor(ServiceChannels.ManagedWorktree);
export const IMarketingTouchService = descriptor(ServiceChannels.MarketingTouch);
export const IMcpSyncService = descriptor(ServiceChannels.McpSync);
export const IMediaPreviewService = descriptor(ServiceChannels.MediaPreview);
export const IMemoryService = descriptor(ServiceChannels.Memory);
export const IModelSelectionService = descriptor(ServiceChannels.ModelSelection);
export const IOAuthService = descriptor(ServiceChannels.OAuth);
export const IOffPeakTaskService = descriptor(ServiceChannels.OffPeakTask);
export const IOnboardingRecordService = descriptor(ServiceChannels.OnboardingRecord);
export const IOutputStyleService = descriptor(ServiceChannels.OutputStyle);
export const IPluginManagementService = descriptor(ServiceChannels.PluginManagement);
export const IPluginSyncService = descriptor(ServiceChannels.PluginSync);
export const IPluginUiAppToolsService = descriptor(ServiceChannels.PluginUiAppTools);
export const IPluginUiBridgeService = descriptor(ServiceChannels.PluginUiBridge);
export const IPluginUiSamplingService = descriptor(ServiceChannels.PluginUiSampling);
export const IPluginsService = descriptor(ServiceChannels.Plugins);
export const IPromptAttachmentTransferService = descriptor(ServiceChannels.PromptAttachmentTransfer);
export const IPromptEnhancerService = descriptor(ServiceChannels.PromptEnhancer);
export const IProjectService = descriptor(ServiceChannels.Project);
export const IProviderProvisioningStatusService = descriptor(ServiceChannels.ProviderProvisioningStatus);
export const IProviderProvisioningTargetService = descriptor(ServiceChannels.ProviderProvisioningTarget);
export const IProviderSettingsService = descriptor(ServiceChannels.ProviderSettings);
export const IRemoteProjectService = descriptor(ServiceChannels.RemoteProject);
export const ISettingService = descriptor(ServiceChannels.Setting);
export const ISettingsSyncService = descriptor(ServiceChannels.SettingsSync);
export const ISkillSyncService = descriptor(ServiceChannels.SkillSync);
export const ISkillsService = descriptor(ServiceChannels.Skills);
export const ISourceServerManagementService = descriptor(ServiceChannels.SourceServerManagement);
export const ISourceServerWorkspaceService = descriptor(ServiceChannels.SourceServerWorkspace);
export const ISubagentsService = descriptor(ServiceChannels.Subagents);
export const ISystemService = descriptor(ServiceChannels.System);
export const ITaskGroupService = descriptor(ServiceChannels.TaskGroup);
export const ITerminalService = descriptor(ServiceChannels.Terminal);
export const IUsageStatsService = descriptor(ServiceChannels.UsageStats);
export const IUserConfigSyncService = descriptor(ServiceChannels.UserConfigSync);
export const IVoiceInputService = descriptor(ServiceChannels.VoiceInput);
export const IWindowControllerService = descriptor(ServiceChannels.WindowController);
export const IWindowProjectService = descriptor(ServiceChannels.WindowProject);
export const IWindowProjectChangesService = descriptor(ServiceChannels.WindowProjectChanges);
export const IWindowRemoteProjectService = descriptor(ServiceChannels.WindowRemoteProject);
export const IZCodeAgentService = descriptor(ServiceChannels.ZCodeAgent);
export const IZCodeSessionService = descriptor(ServiceChannels.ZCodeSession);
export const IZCodeTaskService = descriptor(ServiceChannels.ZCodeTask);

/** CUA 状态可用性：与 `@zcode/zcode-cua/broker-ports` 保持同一判定。 */
export const isCuaPermissionStatusAvailable = (
  result: { available?: boolean } | null | undefined,
): boolean => Boolean(result) && typeof result === "object" && result.available === true;

/** MCP status-only 能力缺失用稳定错误码识别，不能靠易变文案。 */
export const ZCODE_AGENT_MCP_STATUS_MODE_UNSUPPORTED_ERROR_CODE =
  "ZCODE_AGENT_MCP_STATUS_MODE_UNSUPPORTED";
export const isZCodeAgentMcpStatusModeUnsupportedError = (error: unknown): boolean =>
  Boolean(error) &&
  typeof error === "object" &&
  (error as { code?: unknown }).code === ZCODE_AGENT_MCP_STATUS_MODE_UNSUPPORTED_ERROR_CODE;

/** 5 段 cron 表达式校验（与 services 使用同一 croner 解析器）。 */
export const isValidCronExpr = (cronExpr: string): boolean => {
  try {
    new Cron(cronExpr);
    return true;
  } catch {
    return false;
  }
};

const PLUGIN_TELEMETRY_MUTATIONS = new Set<PropertyKey>([
  "addPluginMarketplace",
  "removePluginMarketplace",
  "updatePluginMarketplace",
  "installPlugin",
  "uninstallPlugin",
  "updatePlugin",
  "restoreBuiltinPlugin",
  "configurePlugin",
  "resetPluginConfig",
  "setPluginEnabled",
]);

/** 入口只附加观测上下文；RPC 方法由 Proxy 动态提供，不能通过对象展开复制。 */
export function withPluginTelemetry<T extends object>(service: T, telemetry: unknown): T {
  return new Proxy(service, {
    get(target, property) {
      const method = Reflect.get(target, property, target);
      if (typeof method !== "function") return method;
      if (!PLUGIN_TELEMETRY_MUTATIONS.has(property)) return method.bind(target);
      return (params: Record<string, unknown>) => method.call(target, { ...params, telemetry });
    },
  });
}

/** 对话埋点的 workspace 级只读服务面；只包装已完成鉴权的 connection-scoped service。 */
export function createConversationTelemetryService(
  zcodeAgentService: { onDynamicConversationTelemetryFact: (target: unknown) => unknown },
) {
  return {
    onFact: (target: unknown) => zcodeAgentService.onDynamicConversationTelemetryFact(target),
  };
}

export const LEGACY_SINGLE_ROOT_PROJECT_PREFIX = "legacy-single-root:";

export const isArchivedTaskDeletionBatchUnsupported = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return message.includes("previewArchivedTaskDeletions") && message.toLowerCase().includes("not found");
};

/** Renderer 侧的项目目录读取由 RPC 完成；该入口只保证符号存在。 */
export const readProjectCatalog = async (): Promise<{ projects: never[] }> => ({ projects: [] });

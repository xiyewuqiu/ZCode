import {
  createRemoteProjectService,
  IRemoteProjectService,
  projectWorkspaceSettings,
  readRemoteProjectDirectory,
} from "#src/remote-projects/index.js";
export {
  createRemoteProjectConnectionAdmission,
  releaseRemoteProjectProfileHost,
  findRemoteProjectHostIdForProfile,
  updateRemoteProjectHostServer,
  remoteProjectHostIdForProfile,
  remoteProjectHostIdForTarget,
  prepareRemoteServerConnection,
} from "#src/remote-projects/index.js";
import {
  createProjectDataPort,
  createProjectService,
  createTaskAutoArchiveScheduler,
  IProjectService,
  shouldRescanTaskAutoArchive,
} from "#src/project/index.js";
import {
  createManagedWorktreeServices,
  createWorktreeRemovalGate,
  IManagedWorktreeInventoryService,
  IManagedWorktreeService,
} from "#src/managed-worktree-tasks/index.js";
export {
  createManagedWorktreeRouter,
  type ManagedWorktreeRouter,
} from "#src/managed-worktree-tasks/index.js";
import { walkStorageRoot } from "./storage/adapters/fsWalker.js";
export { createLegacySingleRootProjectService } from "#src/project/index.js";
import { createAppControlService } from "#src/app-control/index.js";
import {
  createAppControlDiscoveryDirectory,
  type AppControlDiscoveryConnection,
} from "#src/app-control/discovery-directory.js";
import type {
  AppControlNavigationPort,
  AppControlService,
  AppControlServiceHandle,
} from "#src/app-control/contract.js";
export type {
  AppControlNavigationPort,
  AppControlBinding,
  AppControlServiceHandle,
} from "#src/app-control/contract.js";
export { createRemoteProjectService } from "#src/remote-projects/index.js";
import { getZCodeDataRootDir as projectDataRoot } from "#src/paths.js";
import { getDataBaseDir } from "#src/paths.js";
import { createGitWorktreeRepo } from "#src/git/managed-worktree/index.js";
import { createGitCommandProvider } from "#src/git/providers/gitCommandProvider.js";
import { HOST_WORKTREE_COMMAND } from "#src/zcode-agent/zcodeAgent.js";
import { createTaskGroupService, ITaskGroupService, groupTaskKey } from "#src/task-groups/index.js";
import { IGenUiService } from "./gen-ui/contract.js";
import { createGenUiService } from "./gen-ui/node.js";
// import { channelReplyHostRequestSchema, channelReplyResultSchema } from "@zcode/shared";
/* eslint-disable max-lines -- host process 服务注册和启动装配需要集中维护，拆散后会更难追踪依赖注入顺序 */
// Node.js service implementations — NOT safe to import in browser code
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  createNodeProviderRuntimePathEnv,
  materializeZCodeBuiltinProviderConfig,
  ExternalModelCatalogLoader,
  NodeModelSelectionConfigRepository,
  PERSONAL_PROVIDER_CONFIG_FILE_NAME,
} from "@zcode/provider-node";
export { materializeZCodeBuiltinProviderConfig } from "@zcode/provider-node";
import {
  getAppConfigDir as resolveAppConfigDir,
  getCredentialsFilePath,
  getTasksDatabasePath,
} from "./paths.js";
import {
  createSystemCredentialCipher,
  createServerCredentialCipher,
  type CredentialCipher,
} from "@zcode/shared/credential-security";
import {
  createHasExistingLocalTask,
  hasAnyAgentSessionRow,
  resolveAgentSessionDbPath,
} from "./onboarding/localUsageEvidence.js";
import {
  buildLocalMediaPreviewUrl,
  buildServerRemoteWorkspaceIdentity,
  CONTEXT_EMBEDDING_API_KEY_CREDENTIAL_KEY,
  CONTEXT_RERANK_API_KEY_CREDENTIAL_KEY,
  createDynamicWorkflowClientConfig,
  DEFAULT_APP_TOOL_SEARCH_MODE,
  DEFAULT_ZCODE_MODEL_CONTEXT_BUDGET_STRATEGY,
  DYNAMIC_WORKFLOW_MODE_ON_FETCH_FAILURE,
  isServiceAuthorityMode,
  isZCodeCuaInternalFeatureEnabled,
  isZCodeCuaMcpCommand,
  isZCodeCuaMcpPackageArg,
  remoteHostIdFromWorkspaceIdentity,
  ZCODE_CLIENT_LANGUAGE_ENV,
  ZCODE_CUA_PLUGIN_AUTHORITY_ENV_KEY,
  type BrowserBackendDescriptor,
  type BrowserClientMode,
  type BrowserCommand,
  type DynamicWorkflowMode,
  type ProviderProvisioningSourceTrigger,
  type ServiceAuthorityMode,
  type ZCodeAutomation,
  type ZCodeAutomationRun,
} from "@zcode/shared";

export { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE_ENV } from "@zcode/provider-node";
import type { Event, IChannel } from "@zcode/rpc";
import { HostMessageTypes } from "@zcode/shared";
import type { ProjectTaskRef } from "#src/project/index.js";
import {
  readTopicResourceFromRelay,
  validateTopicResourceFromRelay,
} from "./zcode-agent/topicResourceRelayClient.js";
export {
  createTopicResourcePeers,
  type TopicResourcePeers,
} from "./zcode-agent/topicResourcePeers.js";
export { createTopicResourceRelayChannel } from "./zcode-agent/topicResourceRelayChannel.js";

export { createFileService } from "./file/fileService.js";
export {
  attributeHostProcessTree,
  createProcessResourceSampler,
  createProcessResourceTableReader,
  type HostResourceUsageAgent,
  type ProcessResourceSample,
  type ProcessResourceSampler,
} from "./process/processResourceSampler.js";
export { createMediaPreviewService } from "./media-preview/mediaPreview.js";
export type { CreateFileServiceOptions } from "./file/fileService.js";
export {
  defaultWorkspaceFileSearchFilter,
  type WorkspaceFileSearchDecision,
  type WorkspaceFileSearchEntry,
  type WorkspaceFileSearchFilter,
} from "./file/workspaceFileMentionFilter.js";
export {
  createFsFaultInjector,
  getProcessFsFaultInjector,
  maybeThrowInjectedFsFault,
  parseFsFaultRulesFromEnvValue,
  resetProcessFsFaultInjectorForTests,
  setFsFaultInjectorForTests,
  ZCODE_E2E_FS_FAULTS_ALLOW_ENV,
  ZCODE_E2E_FS_FAULTS_ENV,
} from "./fs/fsFaultInjection.js";
export type {
  FsFaultCheckInput,
  FsFaultHit,
  FsFaultInjector,
  FsFaultOperation,
  FsFaultRuleConfig,
  InjectedFsFaultError,
} from "./fs/fsFaultInjection.js";
// config.json 多写入方共用的「严格读取 + 写前重读 + 原子替换（0600）」（主进程 MCP 设置页也用）。
export {
  JsonObjectFileUnreadableError,
  readJsonObjectFileForUpdate,
  updateJsonObjectFile,
} from "./fs/atomicFileUtils.js";
export {
  setDataBaseDir,
  getDataBaseDir,
  getZCodeDataRootDir,
  getConversationWorkspaceDir,
  getAppConfigDir,
  getCredentialsFilePath,
  getTasksDatabasePath,
  getExportLogStageDir,
  getExportLogDir,
  getGitCheckpointIndexRootDir,
  copyDataDirectory,
  validateDataBaseDirTarget,
  ZCODE_WINDOWS_APP_INSTALL_DIR_ENV,
} from "./paths.js";
export { createGitService } from "./git/gitService.js";
export { GitCommitMessageGenerator } from "./git/gitCommitMessageGenerator.js";
export { createGitCheckpointService } from "./git/gitCheckpointService.js";
export { createSystemService } from "./system/systemService.js";
export { listSSHConfigAliasesFromLocalConfig } from "./system/sshConfigAlias.js";
export { createTerminalService } from "./terminal/terminalService.js";
export {
  createSettingService,
  createSettingServiceWithMigrations,
} from "./setting/settingService.js";
export { createCredentialService } from "./credential/credentialService.js";
export { createBroadcastService } from "./broadcast/broadcastService.js";
export {
  createZCodeAgentService,
  probeAgentHostIdle,
  releaseIdleSessionForTakeover,
  withSessionCreationAdmission,
} from "./zcode-agent/zcodeAgentService.js";
export { withSessionChildBinding } from "./zcode-agent/sessionCreationAdmission.js";
export type {
  PluginUserOptionsReader,
  ZCodeAgentPluginUserOptionsResult,
  ZCodeAgentReadPluginUserOptionsParams,
} from "./zcode-agent/pluginHostQueriesClient.js";
export { createZCodeTaskServiceAdapter } from "./zcode-agent/zcodeTaskServiceAdapter.js";
export { createZCodeSessionService } from "./zcode-session/zcodeSessionService.js";
export {
  resolveDefaultZCodeAgentCommand,
  ZCodeAgentProcessManager,
} from "./zcode-agent/zcodeAgentProcessManager.js";
export type {
  ZCodeAgentCommand,
  ZCodeAgentCommandResolver,
  ZCodeAgentCommandResolverContext,
  ZCodeAgentProcessManagerOptions,
} from "./zcode-agent/zcodeAgentProcessManager.js";
export { ZCodeProtocolClient } from "./zcode-agent/zcodeProtocolClient.js";
export type { ZCodeProtocolTransport } from "./zcode-agent/zcodeProtocolTransport.js";
export { ZCodeStdioTransport } from "./zcode-agent/zcodeStdioTransport.js";
export {
  getZCodeStdioTapDevLogDir,
  readZCodeStdioTapDevState,
  setZCodeStdioTapDevEnabled,
} from "./zcode-agent/zcodeStdioTapDevConfig.js";
export type { ZCodeStdioTapDevState } from "@zcode/shared";
export {
  createCuaHelperInstaller,
  requestHelperAccessibilityPermissionViaLaunchServices,
  requestHelperScreenRecordingPermissionViaLaunchServices,
} from "./cua-permission-broker/index.js";
export type {
  CuaHelperInstaller,
  CuaHelperInstallerOptions,
} from "./cua-permission-broker/index.js";
export { createProjectWorkspaceNavigation } from "#src/project-workspace-navigation/index.js";
export { createBotsService } from "./bots/botsService.js";
export { createFileWatcherService } from "./fileWatcher/fileWatcherService.js";
export { ensureTelemetryDeviceMid } from "./telemetry/telemetryCore.js";
export type { EnsureTelemetryDeviceMidOptions } from "./telemetry/telemetryCore.js";
export {
  createProviderConfigRuntime,
  ProviderConfigRuntime,
} from "./model-provider/providerConfigRuntime.js";
export type { ProviderConfigRuntimeOptions } from "./model-provider/providerConfigRuntime.js";
export {
  createProviderRuntime,
  createProviderRuntimeFromConfigRuntime,
  EmptyAccountProviderConfigSource,
  ProviderRuntime,
} from "./model-provider/providerRuntime.js";
export type {
  ProviderRuntimeDependencies,
  ProviderRuntimeOptions,
} from "./model-provider/providerRuntime.js";
export {
  createProviderProvisioningSource,
  type ProviderProvisioningSource,
  type ProviderProvisioningSourceOptions,
} from "./model-provider/providerProvisioningSource.js";
export {
  createProviderProvisioningTarget,
  type ProviderProvisioningTargetOptions,
} from "./model-provider/providerProvisioningTarget.js";
export {
  createModelSelectionService,
  createProviderSettingsService,
  IModelSelectionService,
  IProviderSettingsService,
} from "./model-provider/providerFacadeServices.js";
export { createSourceServerWorkspaceService } from "./source-server-workspace/sourceServerWorkspaceService.js";
export {
  SourceServerWorkspaceIdentityChannelServer,
  SourceServerWorkspaceIdentityMapper,
} from "./source-server-workspace/sourceServerWorkspaceIdentityChannelServer.js";

export { createUsageStatsService } from "./usage-stats/usageStatsService.js";
export {
  collectServiceMemoryDiagnostics,
  memoryDiagnosticsRegistry,
  registerMemoryDiagnosticsProvider,
} from "./memoryDiagnostics.js";
export {
  createWebRemoteProjectTreeActivityBridge,
  createWindowProjectChangesService,
  type WebRemoteProjectTask,
} from "#src/window-project-directory/index.js";
export {
  createZCodeAgentConnectionScope,
  readTrustedZCodeAgentV4Connection,
} from "./zcode-agent/zcodeAgentConnectionScope.js";
export {
  PluginUiBridgeError,
  createPluginUiBridgeService,
  createPluginUiAppToolsService,
  createPluginUiSamplingService,
} from "./plugin-ui-bridge/index.js";
// Storage：service 与 adapters 工厂；desktop host 负责组装（Worker runner 在 desktop 包内）
export { createStorageService } from "./storage/app/storageService.js";
export type {
  LocalRuntimeComposition,
  LocalRuntimeCompositionState,
} from "./localRuntimeComposition.js";
// 组装方与工厂在同一入口取类型，避免 desktop main 为服务接口再引 browser 入口。
export type { IStorageService } from "./storage/contract.js";
export type {
  FsCleanerPort as StorageFsCleanerPort,
  RootsResolverPort as StorageRootsResolverPort,
  ScanRunnerPort as StorageScanRunnerPort,
  StorageScanProgress,
  StorageScanRunRequest,
} from "./storage/app/ports.js";
export { createFsStorageCleaner } from "./storage/adapters/fsCleaner.js";
export {
  createStorageRootsResolver,
  resolveStorageRoots,
} from "./storage/adapters/rootsResolver.js";
export { createFsVolumeProbe } from "./storage/adapters/volumeProbe.js";
export { runStorageScan } from "./storage/adapters/inProcessScanRunner.js";
export { createSkillsService } from "./skills/skillsService.js";
export { createSkillSyncService } from "./skill-sync/skillSyncService.js";
export { createDeviceSyncStateService, createUserConfigSyncService } from "./data-sync/node.js";
export { createHostProviderProvisioningStatus } from "./provider-provisioning-status/node.js";
export { createWindowHostExtensions, type WindowHostExtensions } from "./extensions/node.js";
export { createMcpSyncService } from "./mcp-sync/mcpSyncService.js";
export { createPluginSyncService } from "./plugin-sync/pluginSyncService.js";
export { createPluginsService } from "./plugins/pluginsService.js";
export { createPluginManagementService } from "./plugins/pluginManagementService.js";
export { createSubagentsService } from "./subagents/subagentsService.js";
export { createCommandsService } from "./commands/commandsService.js";
export { createHooksService } from "./hooks/hooksService.js";
export { createMemoryService } from "./memory/memoryService.js";
export { createOutputStyleService } from "./output-style/outputStyleService.js";
export { createSettingsSyncService } from "./settings-sync/settingsSyncService.js";
export { createFeedbackDiagnosticArchive } from "./feedback/feedbackLogArchive.js";
export { createLocalPromptAttachmentTransferService } from "./prompt-attachment-transfer/promptAttachmentTransferService.js";
export {
  createHostApiNetworkTransport,
  type HostApiNetworkTransport,
} from "./providers/api/nodeApiNetwork.js";
export {
  buildRuntimeProcessEnvPatch,
  captureLoginShellEnvSnapshot,
  normalizeRuntimeProcessEnv,
  prepareRuntimeProcessEnvPatch,
} from "./runtime-tools/runtimeCommandEnv.js";

// 定时任务管理与 scheduler 共用同一套 node-only 存储和 cron 语义。
export {
  AutomationRepo,
  DISPATCH_RETRY_BASE_MS,
  DISPATCH_RETRY_CAP_MS,
  DISPATCH_MAX_ATTEMPTS,
  CLAIM_STALE_MS,
  computeRetryAt,
} from "./session/automationRepo.js";
export { AutomationService, InvalidCronExprError } from "./session/automationService.js";
// host 域终态回填 files_changed 复用现有 task diff 汇总。
export { buildTaskChangeSummary } from "./session/taskChangeSummary.js";
export { createServiceLogger } from "./logger/serviceLogger.js";
export {
  computeAutomationNextRunAt,
  computeNextRunAt,
  computeScheduleRuleNextRunAt,
  isOneShotAutomation,
  isValidCronExpr,
} from "./session/automationCron.js";

import { SourceServerWorkspaceIdentityMapper } from "./source-server-workspace/sourceServerWorkspaceIdentityChannelServer.js";
import { ServiceCollection } from "./collection.js";
import {
  createLocalRuntimeComposition as createComposition,
  LocalServiceAssemblyError,
  type LocalRuntimeComposition,
  type LocalRuntimeCompositionOptions,
} from "./localRuntimeComposition.js";
import {
  assertLocalWorkerSpawn,
  bindLocalExecutionProcess,
  prepareLocalCentralService,
  releaseLocalExecutionProcess,
  runLocalCentralOperation,
} from "./localRuntimeComposition/centralService.js";
import { assertWindowManagementSurface, connectLocalCentralService } from "./localRuntimeComposition/windowSurface.js";
export { connectLocalCentralService };
export { discoverLocalCentralService, type LocalCentralService } from "./localRuntimeComposition/centralService.js";
import { getSourceConnectionAgent, sendSourceWorktreeCommand } from "./zcode-agent/sourceSessionWrites.js";
import { IFileService } from "./file/file.js";
import { IMediaPreviewService } from "./media-preview/mediaPreview.js";
import { IGitService } from "./git/git.js";
import { IGitCheckpointService } from "./git/gitCheckpoint.js";
import { ISystemService } from "./system/system.js";
import { ITerminalService } from "./terminal/terminal.js";
import { ISettingService } from "./setting/setting.js";
import { IOnboardingRecordService } from "./onboarding/onboardingRecord.js";
import { ICredentialService } from "./credential/credential.js";
import { IBroadcastService } from "./broadcast/broadcast.js";
import { IZCodeTaskService } from "./session/zcodeTaskService.js";
import { IZCodeAgentService } from "./zcode-agent/zcodeAgent.js";
import type { CuaOperationStateReporter } from "./zcode-agent/cuaOperationTurnTracker.js";
import { IZCodeSessionService } from "./zcode-session/zcodeSession.js";
import { IBotsService } from "./bots/bots.js";
import { IFileWatcherService } from "./fileWatcher/fileWatcher.js";
import { ISourceServerWorkspaceService } from "./source-server-workspace/sourceServerWorkspace.js";
import { IUsageStatsService } from "./usage-stats/usageStats.js";
import { ISkillsService } from "./skills/skills.js";
import { ISkillSyncService } from "./skill-sync/skillSync.js";
import { IMcpSyncService } from "./mcp-sync/mcpSync.js";
import { IPluginSyncService } from "./plugin-sync/pluginSync.js";
import { IUserConfigSyncService } from "./data-sync/contract.js";
import { createUserConfigSyncService } from "./data-sync/userConfigSyncService.js";
import { IPluginsService } from "./plugins/plugins.js";
import { IPluginManagementService } from "./plugins/pluginManagement.js";
import { ISubagentsService } from "./subagents/subagents.js";
import { ICommandsService } from "./commands/commands.js";
import { IHooksService } from "./hooks/hooks.js";
import { IMemoryService } from "./memory/memory.js";
import { IOutputStyleService } from "./output-style/outputStyle.js";
import { createHttpEmbeddingProvider, createHttpRerankProvider } from "@zcode/context-engine";
import { IContextService, createContextService } from "./context/index.js";
export { createContextService };
export type { ContextService, CreateContextServiceOptions } from "./context/index.js";
import {
  createFileSummaryEnricher,
  createLineageModelEnricher,
} from "./context/lineageEnricher.js";
import { IPromptEnhancerService, createPromptEnhancerService } from "./prompt-enhancer/index.js";
export { createPromptEnhancerService };
export type {
  CreatePromptEnhancerServiceOptions,
  PromptEnhancerService,
  PromptEnhancerTextGenerator,
} from "./prompt-enhancer/index.js";
import { ISettingsSyncService } from "./settings-sync/settingsSync.js";
import { IPromptAttachmentTransferService } from "./prompt-attachment-transfer/promptAttachmentTransfer.js";
import { createFileService } from "./file/fileService.js";
import { createMediaPreviewService } from "./media-preview/mediaPreview.js";
import type { WorkspaceFileSearchFilter } from "./file/workspaceFileMentionFilter.js";
import { createGitService } from "./git/gitService.js";
import { GitCommitMessageGenerator } from "./git/gitCommitMessageGenerator.js";
import { createGitCheckpointService } from "./git/gitCheckpointService.js";
import { getWorkspaceCheckpointDirectory } from "./git/repo/gitCheckpointStore.js";
import { createSystemService } from "./system/systemService.js";
import { createTerminalService, resolveTerminalCwd } from "./terminal/terminalService.js";
import {
  createSettingService,
  createSettingServiceWithMigrations,
} from "./setting/settingService.js";
import { createOnboardingRecordService } from "./onboarding/onboardingRecordService.js";
import { createObservableSettingService } from "./setting/observableSettingService.js";
import { createCredentialService } from "./credential/credentialService.js";
import { createBroadcastService } from "./broadcast/broadcastService.js";
import {
  createZCodeAgentService,
  getInProcessPluginUserOptionsReader,
  probeAgentHostIdle,
} from "./zcode-agent/zcodeAgentService.js";
import type { PluginUserOptionsReader } from "./zcode-agent/pluginHostQueriesClient.js";
import type { ZCodeAgentCommandResolver } from "./zcode-agent/zcodeAgentProcessManager.js";
import { resolveZCodeAgentPresentationSurface } from "./zcode-agent/zcodeAgentPresentationSurface.js";
import { createZCodeTaskServiceAdapter } from "./zcode-agent/zcodeTaskServiceAdapter.js";
import { createZCodeSessionService } from "./zcode-session/zcodeSessionService.js";
import { createZCodeTaskIndexSyncer } from "./zcode-agent/zcodeTaskIndexSyncer.js";
import { TaskIndexRepo } from "./session/taskIndexRepo.js";
import { createBotsService } from "./bots/botsService.js";
import { BotsRepo } from "#src/bots/repo.js";
import {
  createBotProjectRuntime,
  type BotProjectConnection,
} from "#src/bot-project-runtime/index.js";
export type { BotProjectConnection } from "#src/bot-project-runtime/contract.js";
export type DesktopBotRemoteRuntime = import("#src/bot-project-runtime/contract.js").BotRemoteRuntimeService & {
  resolveWorkspace?: (target: { workspacePath: string; workspaceIdentity: string }) => Promise<{
    workspacePath: string; workspaceIdentity: string;
  } | null>;
};
import type { SessionMessageSendRequested } from "#src/session/sessionMailbox.js";
import { createFileWatcherService } from "./fileWatcher/fileWatcherService.js";
import { createProviderConfigRuntime } from "./model-provider/providerConfigRuntime.js";
import {
  createProviderRuntimeFromConfigRuntime,
} from "./model-provider/providerRuntime.js";
import {
  IModelSelectionService,
  IProviderSettingsService,
} from "./model-provider/providerFacadeServices.js";
import { createProviderSettingsConnectivityTester } from "./model-provider/providerSettingsConnectivity.js";
import { createProviderSettingsRemoteModelDiscovery } from "./model-provider/providerSettingsRemoteModels.js";
import {
  createProviderProvisioningSource,
  type ProviderProvisioningSource,
} from "./model-provider/providerProvisioningSource.js";
import { createProviderProvisioningTarget } from "./model-provider/providerProvisioningTarget.js";
import { IProviderProvisioningTargetService } from "./model-provider/providerProvisioning.js";
import { createSourceServerWorkspaceService } from "./source-server-workspace/sourceServerWorkspaceService.js";
import { createUsageStatsService } from "./usage-stats/usageStatsService.js";
import { createSkillsService } from "./skills/skillsService.js";
import { createSkillSyncService } from "./skill-sync/skillSyncService.js";
import { createMcpSyncService } from "./mcp-sync/mcpSyncService.js";
import {
  IPluginUiAppToolsService,
  IPluginUiSamplingService,
  createPluginUiSamplingService,
  IPluginUiBridgeService,
  createPluginUiAppToolsService,
  createPluginUiBridgeService,
} from "./plugin-ui-bridge/index.js";
import type { PluginSandboxHandle, PluginSandboxRegisterInput } from "@zcode/shared/mcp-apps";
import { createPluginSyncService } from "./plugin-sync/pluginSyncService.js";
import { createPluginsService } from "./plugins/pluginsService.js";
import { createPluginManagementService } from "./plugins/pluginManagementService.js";
import { createSubagentsService } from "./subagents/subagentsService.js";
import { createCommandsService } from "./commands/commandsService.js";
import { createHooksService } from "./hooks/hooksService.js";
import { createMemoryService } from "./memory/memoryService.js";
import { createOutputStyleService } from "./output-style/outputStyleService.js";
import { createSettingsSyncService } from "./settings-sync/settingsSyncService.js";
import { createLocalPromptAttachmentTransferService } from "./prompt-attachment-transfer/promptAttachmentTransferService.js";
import {
  createHostApiNetworkTransport,
  type HostApiNetworkTransport,
} from "./providers/api/nodeApiNetwork.js";
import type {
  RuntimeProcessLifecycleReporter,
  RuntimeTaskReporter,
} from "#src/process/runtimeProcessLifecycle.js";
import { initializeRuntimeProcessEnv } from "./runtime-tools/runtimeCommandEnv.js";
import { buildAgentRuntimeEnv } from "./runtime-tools/agentProxyEnv.js";
import { createCuaLocalRuntime } from "./node-bootstrap/index.js";
import { ensureAppCaCert } from "./runtime-tools/appCaCert.js";
import { createCuaHelperInstaller } from "@zcode/zcode-cua/broker/server";
import { createServiceLogger, getLogErrorName, type ServiceLogger } from "#src/logger/serviceLogger.js";
import { ensureTelemetryDeviceMid } from "#src/telemetry/telemetryCore.js";
import {
  BROKER_SOCKET_ENV,
  BROKER_UNAVAILABLE_ENV,
  createCuaProductMcpServerResolver,
  createProductCuaHelperHost,
  ICuaPermissionService,
  ICuaPipSessionService,
  isOfficialCuaPluginEnabledForWorkspace,
  isPotentialZCodeCuaAgentMcpServer,
  isScreenCaptureProbeSuccess,
  reapOrphanedHelpers,
  shouldRunCuaScreenCaptureProbe,
  type CuaHelperHost,
  type CuaHelperTransportRestartOptions,
  type CuaHelperTransportRestartResult,
  type ManagedCuaProductHelperHost,
  type CuaProductMcpServerResolver,
  type CuaProductMcpServerResolverContext,
  type CuaPermissionState,
  type CuaPermissionStatusQueryOptions,
} from "#src/cua-permission-broker/index.js";
import {
  resolveWindowsCuaRuntime,
  WindowsCuaDevRuntimeResolutionError,
  type WindowsCuaRuntime,
} from "#src/cua-permission-broker/windowsCuaDevRuntime.js";
import { WindowsCuaHelperHost } from "#src/cua-permission-broker/windowsCuaDevHelperHost.js";
import {
  getStableCuaPipeName,
  resolveStableCuaWinRecipe,
} from "#src/cua-permission-broker/stableCuaTransport.js";
import { HELPER_APP_NAME } from "@zcode/zcode-cua/broker/helperConstants";
import { resolveBrokerSocketPath } from "@zcode/zcode-cua/broker/socketPath";

import { createPluginUiAccountBindings } from "./plugin-ui-bridge/instanceAccounts.js";
interface ServiceWithDisposeAll {
  disposeAll: () => void;
}

interface ServiceWithDisposeAllAndWait {
  disposeAllAndWait: () => Promise<void>;
}

// Bug A: the Helper's first cold launch (large Node SEA + first-time Gatekeeper/notarization
// assessment) routinely exceeds the old 5s health budget; warm it is <1s. Give the cold path
// plenty of headroom.
const CUA_HELPER_HEALTH_TIMEOUT_MS = 30_000;

type DefaultCuaProductHelper = {
  host: ManagedCuaProductHelperHost;
  macPermissionHost?: CuaHelperHost;
  resolver: CuaProductMcpServerResolver;
};

function hasDisposeAll(instance: unknown): instance is ServiceWithDisposeAll {
  return (
    typeof instance === "object" &&
    instance !== null &&
    "disposeAll" in instance &&
    typeof (instance as { disposeAll?: unknown }).disposeAll === "function"
  );
}

function hasDisposeAllAndWait(instance: unknown): instance is ServiceWithDisposeAllAndWait {
  return (
    typeof instance === "object" &&
    instance !== null &&
    typeof (instance as { disposeAllAndWait?: unknown }).disposeAllAndWait === "function"
  );
}

interface ManagedCuaHelperHostDispose {
  stop(): Promise<void>;
}

// 默认 Computer Use Helper 是长生命周期的独立 TCC 授权进程（持 broker socket + Accessibility/Screen Recording）。
// 它不是 IPC 服务，不进 ServiceCollection 的 disposeAll 列表，但 host 释放时必须显式终止它，否则会以
// 已授权主体常驻、甚至在 services 重建时再起一个 → 多实例/孤儿/权限主体泄漏。用与 ServiceCollection 绑定
// 的 WeakMap 侧表登记，dispose 时统一终止（best-effort，不阻断其它资源回收）。
const managedCuaHelperHosts = new WeakMap<ServiceCollection, ManagedCuaHelperHostDispose>();
const providerProvisioningSources = new WeakMap<ServiceCollection, ProviderProvisioningSource>();
// RPC 发布时 Host 还会给 Task 套统计代理。清理必须绑定真实构造的对象，不能从发布的频道反查 owner。
interface HostExecution {
  taskIndexRepo: TaskIndexRepo;
  /** 仅引用接收原集合的 Desktop 组合，不复制启动或关闭状态。 */
  owner?: Pick<LocalRuntimeComposition<ServiceCollection>, "services">;
  /** 仅无窗执行根延迟开放后台输入；不以是否存在窗口、路由或会话推断角色。 */
  activateRoot?: () => void;
  connectSurface?: () => Promise<() => void>;
  openingRootDatabase?: ReturnType<TaskIndexRepo["getOrganizationDatabase"]>;
  // 构造成功就登记，不能等所有服务装配完成才登记一个打包的 disposer。
  stopInputs: (() => void | Promise<void>)[];
  releaseProviders: (() => void)[];
  providerStartup?: Promise<void>;
  releaseServerStart?: () => void;
  agent?: IZCodeAgentService;
  syncer?: ReturnType<typeof createZCodeTaskIndexSyncer>;
  tasks?: IZCodeTaskService;
  appControl?: AppControlService;
  dispatchManualRun?: ExecutionAuthority["onAutomationManualRunRequested"];
}
const hostExecutions = new WeakMap<ServiceCollection, HostExecution>();
const serviceClosings = new WeakMap<ServiceCollection, Promise<void>>();

/** 根等持库和后台提交，窗口等原内部连接的回包；独立 Server 仍使用自己的启动条件。 */
export function createLocalRuntimeComposition<TServices extends ServiceCollection>(
  options: LocalRuntimeCompositionOptions<TServices>,
): LocalRuntimeComposition<TServices> {
  const runtime: LocalRuntimeComposition<TServices> = createComposition<TServices>(options, (services) => {
    const execution = hostExecutions.get(services);
    if (!execution) return;
    if (execution.connectSurface) return execution.connectSurface();
    const activate = execution.activateRoot;
    if (!activate) return;

    return prepareLocalCentralService(services, runtime, {
      // 修复原因（2026-12-27）：启动迁移使用短连接，不能证明实际持库的 Task 可读。
      // 复用 Task 的索引和集合排空屏障；空库也是成功，不启动 Worker 或等待外部模型目录。
      async readTaskIndex() {
        execution.openingRootDatabase = execution.taskIndexRepo.getOrganizationDatabase();
        try {
          await execution.openingRootDatabase;
        } finally {
          execution.openingRootDatabase = undefined;
        }
        if (services.lifecycle !== "open") throw new Error("fault.host.draining");
        await execution.taskIndexRepo.hasAnyTask({ includeDeleted: true });
      },
      isCurrent: () => hostExecutions.get(services) === execution && execution.activateRoot === activate &&
        !!execution.syncer && !!execution.appControl && services.get(IZCodeAgentService) === execution.agent &&
        services.get(IZCodeTaskService) === execution.tasks,
      activate,
      probeIdle: probeAgentHostIdle,
    });
  }, (services) => {
    // 修复原因（2026-12-28）：进程占位只能挡住第二次构造，挡不住两个组合接收同一集合。
    // 首次移交就固定原组合，不能等读库或首个内部回包之后才裁决。
    const execution = hostExecutions.get(services);
    if (!execution?.activateRoot && !execution?.connectSurface) return;
    if (execution.owner && execution.owner !== runtime) {
      throw new Error("Desktop service collection already belongs to another composition");
    }
    execution.owner = runtime;
  });
  return runtime;
}

/** Local Host 进程内的 Provisioning Source；不会把凭据通过通用 RPC 暴露给 Renderer。 */
export function getProviderProvisioningSource(
  services: ServiceCollection,
): ProviderProvisioningSource | undefined {
  return providerProvisioningSources.get(services);
}

const pluginUserOptionsReaders = new WeakMap<ServiceCollection, PluginUserOptionsReader>();

/**
 * Local Host 进程内：扩展 settings 能力读本插件 user 层有效值（含敏感值，docs/plugins/extension-host.md
 * §16.7）。不登记为服务、不挂在任何服务对象上，所以不会随 ServiceCollection 暴露到任何 RPC 频道
 * （桌面 Renderer、手机远控、远程 workspace）。Window Host 把它作为依赖交给扩展网关，网关只给调用方
 * 自己的插件。只有 createLocalServices 的集合有值；其他集合返回 undefined（调用方按「不支持」处理）。
 */
export function getPluginUserOptionsReader(
  services: ServiceCollection,
): PluginUserOptionsReader | undefined {
  return pluginUserOptionsReaders.get(services);
}
const managedHostApiNetworkTransports = new WeakMap<ServiceCollection, HostApiNetworkTransport>();

// 侧表也属于集合，拒绝覆盖或关停后补挂；移交失败时资源仍由调用方持有。
function registerOwnedResource<T extends object>(
  services: ServiceCollection,
  registry: WeakMap<ServiceCollection, T>,
  resource: T,
): void {
  const current = registry.get(services);
  if (services.lifecycle !== "open" || (current && current !== resource)) {
    throw new Error("Cannot attach or replace an execution Host resource");
  }
  registry.set(services, resource);
}

export function registerManagedCuaHelperHostForDispose(
  services: ServiceCollection,
  host: ManagedCuaHelperHostDispose,
): void {
  registerOwnedResource(services, managedCuaHelperHosts, host);
}

export function registerHostApiNetworkTransportForDispose(
  services: ServiceCollection,
  transport: HostApiNetworkTransport,
): void {
  registerOwnedResource(services, managedHostApiNetworkTransports, transport);
}

export function shouldEnableDefaultCuaProductHelper(
  options: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
  } = {},
): boolean {
  // CUA 已随正式版默认开启（isZCodeCuaInternalFeatureEnabled 默认 ON，仅显式 0/false/off 关闭；2026-08 注释更正——旧注释称默认关闭已过期）。显式开启后 macOS 使用既有产品 Helper，Windows 使用安装包内 runtime；
  // 两端都保持按需启动。关闭时不创建 host、不探测资源、不产生子进程或权限提示。
  const env = options.env ?? process.env;
  if (!isZCodeCuaInternalFeatureEnabled(env)) return false;
  const platform = options.platform ?? process.platform;
  return platform === "darwin" || platform === "win32";
}

/**
 * 是否在当前 host 创建默认 CUA product Helper。Computer Use Helper 只能由**桌面本地** authority 创建：
 * - desktop-attached-remote 与 standalone-server 都绝不自动创建，避免远端 workspace 在错误的
 *   host 上启动 Helper，破坏 shared-host attachment 与权限边界；
 * - 已显式注入 resolver 时不重复创建。
 * 平台/环境层面的启用与否另由 shouldEnableDefaultCuaProductHelper 决定。
 */
export function shouldCreateDefaultCuaProductHelper(opts: {
  serviceAuthorityMode?: ServiceAuthorityMode;
  hasRemoteWorkspaceIdentity?: boolean;
  hasInjectedResolver: boolean;
  hasBuiltInCuaPlugin: boolean;
}): boolean {
  return (
    opts.hasBuiltInCuaPlugin &&
    opts.serviceAuthorityMode === "desktop-local" &&
    !opts.hasRemoteWorkspaceIdentity &&
    !opts.hasInjectedResolver
  );
}

export function shouldUseCuaPermissionService(opts: {
  platform?: NodeJS.Platform;
  cuaEnabled: boolean;
}): boolean {
  const platform = opts.platform ?? process.platform;
  return (platform === "darwin" || platform === "win32") && opts.cuaEnabled;
}

export function shouldRetainDefaultCuaProductHelper(): boolean {
  // CUA 开关只门控后续 Agent admission；已创建的 Helper 只在 Host/App dispose 时停止。
  return true;
}

export function shouldEnableCuaOperationStateReporter(opts: {
  serviceAuthorityMode?: ServiceAuthorityMode;
  hasReporter: boolean;
}): boolean {
  // CUA 操作状态属于物理桌面投影；远端 workspace/server 不得把自己的 turn 投影到本机屏幕。
  return opts.hasReporter && opts.serviceAuthorityMode === "desktop-local";
}

export async function runCuaScreenCaptureReadinessProbe(
  host: Pick<CuaHelperHost, "queryScreenCaptureProbe">,
  screenRecording: CuaPermissionState,
  queryOptions?: CuaPermissionStatusQueryOptions,
): Promise<boolean> {
  if (!shouldRunCuaScreenCaptureProbe(screenRecording, queryOptions)) {
    return false;
  }
  try {
    return isScreenCaptureProbeSuccess(await host.queryScreenCaptureProbe());
  } catch {
    return false;
  }
}

/**
 * Screen Recording 的展示态取值：优先短命 Helper 读到的 TCC 真值，拿不到才沿用常驻 Helper 的报告。
 *
 * 为什么不能直接信常驻 Helper：macOS 撤销 Screen Recording 对**已运行进程**不生效 ——
 * 进程在退出前保留已获得的录屏能力，`CGPreflightScreenCaptureAccess()` 也继续返回撤销前的值。
 * 于是用户在系统设置里关掉授权后，常驻 broker Helper 会一直报 granted 直到它自己重启，
 * 设置页跟着显示「已授权」；而下一次 Helper 重启 CUA 就真的不可用了。
 * 授予方向同样陈旧：刚授权完常驻 Helper 仍可能报 denied。
 *
 * fail-open 是刻意的：预检失败（open 失败 / 超时 / 结果不合法）时沿用报告值，
 * 不比不做预检更糟。硬报 denied 会把已授权用户推进一次无意义的授权引导。
 */
export async function resolveCuaScreenRecordingState(
  host: Pick<CuaHelperHost, "queryScreenRecordingPreflight">,
  reported: CuaPermissionState,
): Promise<CuaPermissionState> {
  // unknown 表示连 CGPreflight 符号都没拿到（macOS 10.15 前）。预检跑的是同一个 native 调用，
  // 换个进程也只会得到 unknown，不值得花一次 LaunchServices 冷启。
  if (reported === "unknown") return reported;
  try {
    return (await host.queryScreenRecordingPreflight()) ?? reported;
  } catch {
    return reported;
  }
}

export function createDynamicCuaProductMcpServerResolver(options: {
  isPluginEnabled: (context?: CuaProductMcpServerResolverContext) => boolean;
  getResolver: (
    context?: CuaProductMcpServerResolverContext,
  ) => CuaProductMcpServerResolver | undefined | Promise<CuaProductMcpServerResolver | undefined>;
  isResolverCurrent?: (
    resolver: CuaProductMcpServerResolver,
    context?: CuaProductMcpServerResolverContext,
  ) => boolean;
}): CuaProductMcpServerResolver {
  return {
    async resolveMcpServers(servers, context) {
      if (!options.isPluginEnabled(context)) return servers;
      const resolver = await options.getResolver(context);
      if (!resolver) return servers;
      const resolved = await resolver.resolveMcpServers(servers, context);
      // delegate 可能跨过 Helper start/health await；dispose 在等待中置 terminal 时，不能把旧代际
      // 刚注入的 socket/token 交给晚到 Agent。移除 CUA candidate，保持其它 MCP 原样。
      return options.isResolverCurrent?.(resolver, context) === false
        ? servers?.filter((server) => !isPotentialZCodeCuaAgentMcpServer(server))
        : resolved;
    },
    async restart() {
      // 委托到底层真实 resolver（由 ICuaPermissionService.restartHelper 经此调用）。
      const resolver = await options.getResolver();
      if (!resolver) {
        throw new Error("ZCode Computer Use is not enabled (plugin off or not product mode).");
      }
      await resolver.restart();
    },
    async restartAfterPermissionGrant(onboardingSessionId) {
      // 授权完成后的 restart 必须保留 session id，才能复用底层的幂等与时序保障。
      const resolver = await options.getResolver();
      if (!resolver) {
        throw new Error("ZCode Computer Use is not enabled (plugin off or not product mode).");
      }
      await resolver.restartAfterPermissionGrant(onboardingSessionId);
    },
  };
}

let orphanHelperReaperHasRun = false;

type CreateDefaultCuaProductHelperOptions = {
  // 转发给 resolver，restart 前用来判断是否有活跃 turn（见 cuaProductMcpResolver.ts）。
  // desktop-local agent service 会提供真实的 CUA turn 状态；其他调用方没有该状态时才回退为 false。
  hasActiveTurn?: () => boolean;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  resourcesPath?: string;
  arch?: NodeJS.Architecture;
  electronVersion?: string;
  resolveWindowsRuntime?: () => Promise<WindowsCuaRuntime>;
  createMacHost?: () => CuaHelperHost;
  createWindowsHost?: (runtime: WindowsCuaRuntime) => ManagedCuaProductHelperHost;
};

/**
 * Windows 侧 Helper 宿主的懒解析包装：把「解析安装包运行时」推迟到首次 start()/checkHealth()，
 * 并把解析结果缓存（含 rejection）。
 *
 * resolveWindowsCuaRuntime 可能因 missing-native-addon、artifact-integrity-mismatch、
 * incompatible-runtime-manifest 等原因失败。若只向调用方抛错而没有诊断记录，设置页的
 * 「未加载」状态无法说明具体原因。因此在这里记录一条带 reason 的
 * error 日志，且因为 rejection 被缓存、日志挂在同一条 promise 链上，重复 start() 不会刷屏。
 * 载荷只有 reason/artifact/errorName/message：解析发生在 mint token 与命名管道之前，天然不含密钥。
 */
export function createWindowsCuaHelperHost(options: {
  resolveRuntime: () => Promise<WindowsCuaRuntime>;
  createHost: (runtime: WindowsCuaRuntime) => ManagedCuaProductHelperHost;
  logger?: ServiceLogger;
}): ManagedCuaProductHelperHost {
  let host: ManagedCuaProductHelperHost | undefined;
  let resolving: Promise<ManagedCuaProductHelperHost> | undefined;
  let stopped = false;
  let lifecycleEpoch = 0;
  let stopDrain: Promise<void> | undefined;
  const logResolutionFailure = (error: unknown): void => {
    if (!options.logger) return;
    const resolutionError =
      error instanceof WindowsCuaDevRuntimeResolutionError ? error : undefined;
    const artifact = resolutionError?.artifact;
    options.logger.error(undefined, "Windows CUA Helper runtime resolution failed", {
      reason: resolutionError?.reason ?? "unknown",
      ...(artifact ? { artifact } : {}),
      errorName: error instanceof Error ? error.name : typeof error,
      message: error instanceof Error ? error.message : String(error),
    });
  };
  const assertActive = (epoch: number): void => {
    if (stopped || epoch !== lifecycleEpoch) {
      throw new Error("Windows Computer Use Helper startup stopped");
    }
  };
  const getHost = async (epoch: number): Promise<ManagedCuaProductHelperHost> => {
    assertActive(epoch);
    if (host) return host;
    resolving ??= options
      .resolveRuntime()
      // catch 只包住 resolveRuntime 本身：下面 then 里的 assertActive 抛出是 stop() 竞态，不是解析失败，
      // 不能混进同一条诊断日志。
      .catch((error: unknown) => {
        logResolutionFailure(error);
        throw error;
      })
      .then((runtime) => {
        // stop() 会同步推进 epoch。运行时解析完成后必须再次检查，防止 dispose 返回后才构造并启动孤儿 Helper。
        assertActive(epoch);
        const nextHost = options.createHost(runtime);
        assertActive(epoch);
        host = nextHost;
        return nextHost;
      });
    const resolvedHost = await resolving;
    assertActive(epoch);
    return resolvedHost;
  };
  const withActiveHost = async <T>(
    operation: (activeHost: ManagedCuaProductHelperHost) => Promise<T>,
  ): Promise<T> => {
    const epoch = lifecycleEpoch;
    const activeHost = await getHost(epoch);
    assertActive(epoch);
    return operation(activeHost);
  };
  return {
    get running() {
      return host?.running ?? false;
    },
    get socketPath() {
      return host?.socketPath ?? null;
    },
    get pluginAuthority() {
      return host?.pluginAuthority ?? null;
    },
    async start() {
      return withActiveHost((activeHost) => activeHost.start());
    },
    async checkHealth(timeoutMs?: number) {
      return withActiveHost((activeHost) => activeHost.checkHealth(timeoutMs));
    },
    async waitForTransport(timeoutMs?: number) {
      return withActiveHost((activeHost) => {
        if (!activeHost.waitForTransport) {
          // 兼容旧注入 Host：没有两阶段接口时，完整 start handle 就是唯一可用 tuple。
          return activeHost.start().then((handle) => ({
            socketPath: handle.socketPath,
            pluginAuthority: handle.pluginAuthority,
          }));
        }
        return activeHost.waitForTransport(timeoutMs);
      });
    },
    async restart() {
      return withActiveHost((activeHost) => activeHost.restart());
    },
    async restartAfterCurrentStart() {
      return withActiveHost((activeHost) => activeHost.restartAfterCurrentStart());
    },
    async restartAfterCurrentStartPreservingTransport(
      restartOptions?: CuaHelperTransportRestartOptions,
    ): Promise<CuaHelperTransportRestartResult> {
      return withActiveHost((activeHost) => {
        if (activeHost.restartAfterCurrentStartPreservingTransport) {
          return activeHost.restartAfterCurrentStartPreservingTransport(restartOptions);
        }
        // 兼容旧注入 Host：wrapper 一旦暴露 preserving 接口，就必须代为提交 fresh-start
        // marker；否则 producer 会在新 tuple 已启动后判定 fail-closed 契约被破坏。
        restartOptions?.beforeFreshStart?.();
        return activeHost.restartAfterCurrentStart().then((handle) => ({ handle, reused: false }));
      });
    },
    async stop() {
      if (stopDrain) return stopDrain;
      stopped = true;
      lifecycleEpoch += 1;
      const pendingResolution = resolving;
      stopDrain = (async () => {
        // 等待已开始的解析落定，确保它观察到 terminal epoch；否则 dispose 之后仍可能晚到地启动 Helper。
        await pendingResolution?.catch(() => undefined);
        await host?.stop();
      })();
      return stopDrain;
    },
  };
}

export function createDefaultCuaProductHelper(
  options: CreateDefaultCuaProductHelperOptions,
): DefaultCuaProductHelper | undefined {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (!shouldEnableDefaultCuaProductHelper({ platform, env })) {
    return undefined;
  }
  const logger = createServiceLogger("cua-product-helper");
  // Best-effort, once per process: reap Helpers orphaned by prior sessions before minting a
  // fresh one. Complements the per-Helper launcher-pid watchdog (helperMain); the reaper never
  // throws, so it cannot block startup.
  if (platform === "darwin" && !orphanHelperReaperHasRun) {
    orphanHelperReaperHasRun = true;
    reapOrphanedHelpers({ logger, env });
  }
  let macPermissionHost: CuaHelperHost | undefined;
  let host: ManagedCuaProductHelperHost;
  if (platform === "darwin") {
    const bundledHelperAppPath = resolveBundledCuaHelperAppPath();
    if (!bundledHelperAppPath) {
      logger.error(
        undefined,
        "CUA product Helper is unavailable: packaged Resources path was not resolved",
      );
      return undefined;
    }
    macPermissionHost =
      options.createMacHost?.() ??
      createProductCuaHelperHost({
        logger,
        env: process.env,
        helperInstaller: createCuaHelperInstaller({
          logger,
          env: process.env,
          bundledAppPath: bundledHelperAppPath,
        }),
        // 冲突解决原则：macOS 继续严格消费应用内置 Helper，不能退回下载源；
        // Windows 才走下方独立的安装包 runtime 解析链路。
        bundledHelperAppPath,
        // tolerate the Helper's cold first-launch instead of the 5s default.
        healthTimeoutMs: CUA_HELPER_HEALTH_TIMEOUT_MS,
        // producer product factory 统一固定 ghost cursor/PiP=true、background=false。
        // consumer 不再传伪动态 getter，避免两个仓库各保存一份产品策略。
      });
    host = macPermissionHost;
  } else {
    host = createWindowsCuaHelperHost({
      resolveRuntime:
        options.resolveWindowsRuntime ??
        (() =>
          resolveWindowsCuaRuntime({
            platform,
            env,
            resourcesPath: options.resourcesPath,
            arch: options.arch,
            electronVersion: options.electronVersion,
          })),
      createHost:
        options.createWindowsHost ??
        ((runtime) =>
          new WindowsCuaHelperHost({
            runtime,
            logger,
            mintSocketPath: () => getStableCuaPipeName(),
          })),
      logger,
    });
  }
  const resolver = createCuaProductMcpServerResolver(host, {
    hasActiveTurn: options.hasActiveTurn,
  });
  return {
    host,
    ...(macPermissionHost ? { macPermissionHost } : {}),
    resolver,
  };
}

export const ZCODE_CUA_BUNDLED_HELPER_APP_PATH_ENV = "ZCODE_CUA_BUNDLED_HELPER_APP_PATH";

export function resolveBundledCuaHelperAppPath(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const injectedPath = env[ZCODE_CUA_BUNDLED_HELPER_APP_PATH_ENV]?.trim();
  if (injectedPath) {
    return injectedPath;
  }
  const resourcesPath = (
    process as NodeJS.Process & { resourcesPath?: string }
  ).resourcesPath?.trim();
  return resourcesPath ? join(resourcesPath, "cua-helper", HELPER_APP_NAME) : undefined;
}

export { isOfficialCuaPluginEnabledForWorkspace };

export function hasGlobalCliZCodeCuaServer(env: NodeJS.ProcessEnv = process.env): boolean {
  const home = env.HOME?.trim() || homedir();
  const configPath = join(home, ".zcode", "cli", "config.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    return false;
  }
  if (!isRecord(parsed)) return false;
  if (isRecord(parsed.features) && parsed.features.mcp === false) return false;
  if (!isRecord(parsed.mcp) || !isRecord(parsed.mcp.servers)) return false;
  return Object.entries(parsed.mcp.servers).some(([name, config]) =>
    isGlobalCliZCodeCuaServer(name, config),
  );
}

function isGlobalCliZCodeCuaServer(name: string, config: unknown): boolean {
  if (!isRecord(config)) return false;
  if (config.enabled === false) return false;
  if (typeof config.type === "string" && config.type !== "stdio") return false;
  if (name === "computer-use") return true;
  // 与 desktop/services resolver 和 CLI bootstrap 共用 @zcode/shared 的单一事实源，避免第三处
  // 判定漂移：git/.git/本地路径形态的 zcode-cua 若这里漏判，全局 CLI env 注入不会带 broker
  // socket/token，agent 会回退成 Python/uvx 自己持有 macOS TCC（违反 product broker 边界）。
  if (typeof config.command === "string" && isZCodeCuaMcpCommand(config.command)) {
    return true;
  }
  return (
    Array.isArray(config.args) &&
    config.args.some((arg) => typeof arg === "string" && isZCodeCuaMcpPackageArg(arg))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// 桌面执行权只能由 Host 显式注入。Source / stdio 使用自己的 Worker，不接收桌面写权或派发回调。
type ExecutionAuthority =
  | {
      serviceAuthorityMode: "desktop-local";
      executionOnly: true;
      windowResources?: never;
      windowAgentSurface?: never;
      executionRootPorts: {
        protect: (raw: IZCodeAgentService) => IZCodeAgentService;
        appControl: AppControlService;
        remoteBots: DesktopBotRemoteRuntime;
        onArchived: (task: ProjectTaskRef) => void;
        activeWindowTasks: () => Promise<ProjectTaskRef[]>;
        exposeArchiveScan: (scan: () => Promise<void>) => void;
        hasTerminalsUnder: (path: string) => Promise<boolean>;
        exposeTerminalCheck: (blocked: (cwd: string) => boolean) => void;
      };
      decorateLocalAgentService?: never;
      onAutomationManualRunRequested?: never;
      onAppControlServiceCreated?: never;
    }
  | {
      serviceAuthorityMode: "desktop-local";
      executionOnly?: false;
      executionRootPorts?: never;
      windowResources?: {
        worktrees: IManagedWorktreeService;
        inventory: IManagedWorktreeInventoryService;
        bots: IBotsService;
        bindRemoteBots(runtime: DesktopBotRemoteRuntime): void;
        onArchived: Event<ProjectTaskRef>;
        exposeActiveTasks(read: () => ProjectTaskRef[]): void;
        onBroadcast: IBroadcastService["onMessage"];
        scanArchive(): Promise<void>;
        createTerminal<T>(cwd: string, create: () => Promise<T>): Promise<T>;
        terminalApproved(cwd: string): boolean;
      };
      /** 生产窗口只接管惰性私有管理面；不把管理实例交给 Task、syncer 或后台。 */
      windowAgentSurface?: (
        open: () => ReturnType<typeof createZCodeAgentService>,
        current: () => ReturnType<typeof createZCodeAgentService> | undefined,
      ) => IZCodeAgentService;
      decorateLocalAgentService: (agent: IZCodeAgentService) => IZCodeAgentService;
      onAutomationManualRunRequested: (params: {
        automation: ZCodeAutomation;
        run: ZCodeAutomationRun;
      }) => Promise<void>;
      /** 仅交给进程内扩展网关，不能注册为公开频道。 */
      onAppControlServiceCreated: (handle: AppControlServiceHandle) => void;
    }
  | {
      serviceAuthorityMode: Exclude<ServiceAuthorityMode, "desktop-local">;
      executionOnly?: never;
      executionRootPorts?: never;
      windowResources?: never;
      windowAgentSurface?: never;
      decorateLocalAgentService?: never;
      onAutomationManualRunRequested?: never;
      onAppControlServiceCreated?: never;
    };

type LocalServicesOptions = ExecutionAuthority & {
  /** Desktop 注入 Main 的私有加解密桥；系统主密钥不进入 Host/CLI。 */
  credentialCipherProvider?: CredentialCipher;
  /** 已鉴权 Desktop stdio 连接提供的私有回查频道；不作为公共 service 暴露。 */
  topicResourceRelayChannel?: (request: unknown) => IChannel;
  parentPort?: Parameters<typeof createBroadcastService>[0];
  /** Desktop Window Host 提供当前 Source 身份和线路，其他宿主不推断 Desktop 状态。 */
  resolveBotRemoteWorkspace?: (target: {
    workspacePath: string;
    workspaceIdentity: string;
  }) => Promise<{ workspacePath: string; workspaceIdentity: string } | null>;
  /** Host 装配层注入的设置权威；与网络 transport 必须来自同一 Window Host 生命周期。 */
  settingService?: ISettingService;
  setWorkspaceProjection?: ReturnType<
    typeof createSettingServiceWithMigrations
  >["setWorkspaceProjection"];
  /** 注入后由 ServiceCollection 接管释放，并供 Host 其它 app-managed 下载复用。 */
  hostApiNetworkTransport?: HostApiNetworkTransport;
  /** Desktop Host 注入 Main 推送的实时界面语言，供 ZCode endpoint 的 X-Client-Language；远端 server 不注入。 */
  resolveClientLanguage?: () => string | undefined;
  /** Desktop Host 注入 Main 推送的 Agent 回复语言（null 为未设置）；远端与 Web 不注入，CLI 读到 null。 */
  resolveReplyLanguage?: () => string | null;
  /** Desktop Host 请求 Main 登记 Agent 已授权的精确本地视频路径。 */
  authorizeLocalMediaPreviewPath?: (path: string) => Promise<string>;
  /**
   * 动态工作流用户选择变化后的转发口（docs/dynamic-workflow/launch.md「The user's choice」）：
   * Desktop Host 把本机设置里的选择推给本窗口所有在线的 desktop-attached remote Host。
   */
  forwardDynamicWorkflowUserMode?: (mode: DynamicWorkflowMode | undefined) => void;
  /** Desktop Host 请求 Main 登记已校验的插件 UI HTML，换取沙箱句柄。 */
  registerPluginSandbox?: (input: PluginSandboxRegisterInput) => Promise<PluginSandboxHandle>;
  /**
   * 插件管理变更成功返回（Window Host 侧信号），桌面 Host 用它重推扩展进程的插件清单，
   * 配置与重置还通知该插件的扩展设置订阅者（docs/plugins/extension-host.md §16.7）。
   */
  onPluginManagementMutated?: (
    event: import("./plugins/pluginManagementService.js").PluginMutationSucceededEvent,
  ) => void;
  processLifecycleReporter?: RuntimeProcessLifecycleReporter;
  taskRuntimeReporter?: RuntimeTaskReporter;
  /**
   * 正在进行的受管 worktree 操作清单变化（docs/git/worktree.md §6.4）：桌面 Host 按类型计数为阻止退出事项，
   * 转发给 main 汇总确认；Source Server Core 列入上报给 Supervisor 的运行中任务清单。
   */
  worktreeActivityReporter?: {
    onDidChangeWorktreeActivities(
      activities: readonly import("@zcode/shared").ManagedWorktreeActivity[],
    ): void;
  };
  /** workspace 文件搜索默认使用内置过滤器；后续规则来源只需在 Host 装配时注入最终实现。 */
  workspaceFileSearchFilter?: WorkspaceFileSearchFilter;
  forwardSessionMessageSendRequested?: (
    request: SessionMessageSendRequested,
  ) => Promise<void> | void;
  // 注入点：默认 resolver 已能覆盖 dev/桌面/SSH 远端三类形态；
  // 测试或特殊宿主想强制走自定义 binary/参数时从这里注入。
  zcodeAgentCommandResolver?: ZCodeAgentCommandResolver;
  /** Desktop Main 提前异步采集的本机 runtime 环境；Local Host 注入后不再同步启动 login shell。 */
  runtimeProcessEnvPatch?: Record<string, string>;
  /** 本地桌面上次 workspace 缺失时，仅用于 Agent 子进程 spawn.cwd 兜底。 */
  zcodeAgentSpawnFallbackCwd?: string;
  /** desktop-attached remote server 从 Desktop Host 收到的一次性 Agent 网络配置。 */
  remoteAgentNetwork?: {
    httpProxy?: string;
    noProxy?: string;
  };
  /** 所属 Environment 的 ZCode Built-in Provider Config 物理路径。 */
  zcodeBuiltinProviderConfigFilePath: string;
  /** HTTP Server 只有在调用方明确配置认证时才暴露跨 Environment Provisioning target。 */
  providerProvisioningTargetEnabled?: boolean;
  /** Desktop Host 私有通知；只在 Source 成功持久化后请求 Main 调度远端镜像。 */
  onProviderProvisioningSourceChanged?: (trigger: ProviderProvisioningSourceTrigger) => void;
  /** 可信 Server Core 注入，区分物理持库 Host 与历史 workspace canonical route。 */
  projectStorageHostId?: string;
  sourceServerWorkspaceService?: ISourceServerWorkspaceService;
  resolveProjectHostService?: (hostId: string) => Promise<IProjectService>;
  /** 只取已在线来源的原始项目快照，不触发 identity 迁移、连接或 Agent 启动。 */
  resolveAppControlDiscoverySource?: (hostId: string) => Promise<AppControlDiscoveryConnection>;
  /** Bot 复用窗口已有 Source 连接；不经 main 创建 workspace attachment。 */
  resolveBotProjectConnection?: (hostId: string) => BotProjectConnection | undefined;
  remoteProjectConnection?: Pick<
    Parameters<typeof createRemoteProjectService>[0],
    "connectHost" | "updateHost" | "readConnectionStates"
  >;
  cuaProductMcpServerResolver?: CuaProductMcpServerResolver;
  /** 窄 App 导航端口，由实际窗口/手机导航 owner 注入；缺席返回 unavailable。 */
  appControlNavigation?: AppControlNavigationPort;
  /** browser-use 执行桥（host→main WebContentsView+CDP）；desktop host 注入，缺省则 browser 不可用。 */
  browserControlExecutor?: {
    list(input: {
      requestId: string;
      sessionId: string;
      turnId?: string;
      workspaceKey: string;
      workspacePath: string;
      workspaceIdentity?: string;
      remoteSessionId?: string;
      clientMode: BrowserClientMode;
      sessionContext: "live" | "cached";
    }): Promise<BrowserBackendDescriptor[]>;
    execute(input: {
      requestId: string;
      browserId?: string;
      browserGeneration?: number;
      sessionId: string;
      turnId?: string;
      workspaceKey: string;
      workspacePath: string;
      workspaceIdentity?: string;
      remoteSessionId?: string;
      clientMode: BrowserClientMode;
      sessionContext: "live" | "cached";
      command: BrowserCommand;
    }): Promise<{ ok: boolean; [k: string]: unknown }>;
  };
  /** Windows desktop-local Host 的 CUA turn 状态投影；其它 authority 会在装配层拒绝。 */
  cuaOperationStateReporter?: CuaOperationStateReporter;
};

/**
 * 修复原因（2026-12-29）：桌面无窗执行根和窗口 Host 各自调用此工厂装配服务集合；
 * 窗口通过私有连接接入原根，renderer 重挂不重新装配。Server 和 stdio 也复用此工厂。
 */
export function createLocalServices(options: LocalServicesOptions): ServiceCollection {
  const services = new ServiceCollection();
  try {
    // 外部注入的传输已存在，不能等设置/凭据等前置装配成功后才登记。
    if (options?.hostApiNetworkTransport) {
      registerHostApiNetworkTransportForDispose(services, options.hostApiNetworkTransport);
    }
    assembleLocalServices(services, options);
    return services;
  } catch (error) {
    // 同步工厂不能 await；把同一释放承诺交给异步启动者，同时覆盖只有同步调用者的入口。
    const cleanup = disposeServiceResourcesAndWait(services);
    void cleanup.catch(logServiceDisposalError);
    throw new LocalServiceAssemblyError(error, cleanup);
  }
}

function assertExecutionBindings(options: LocalServicesOptions): void {
  // 修复原因（2026-12-27）：JS 调用不受判别联合保护。错误角色或缺失的端口会触发本机
  // AppControl/Bot 默认工厂，不能到首个任务或首个窗口接入后才发现执行权已经旁路。
  const { executionOnly, executionRootPorts: root, windowResources: surface, windowAgentSurface } = options;
  if (options.serviceAuthorityMode !== "desktop-local") {
    if (executionOnly !== undefined || root || surface || windowAgentSurface) {
      throw new Error("Only desktop-local can bind a local execution root or window surface");
    }
    return;
  }
  if (executionOnly === true) {
    if (surface || windowAgentSurface || options.parentPort || options.decorateLocalAgentService ||
        options.onAppControlServiceCreated || options.onAutomationManualRunRequested || options.registerPluginSandbox ||
        options.remoteProjectConnection || options.resolveBotProjectConnection || options.resolveBotRemoteWorkspace ||
        options.resolveProjectHostService || options.resolveAppControlDiscoverySource || options.appControlNavigation) {
      throw new Error("Execution root must not own a window surface");
    }
    if (!root || !root.appControl?.control || [
      root.protect, root.appControl.bind, root.appControl.bindClient,
      root.remoteBots?.isConnected, root.remoteBots?.ensureConnected, root.remoteBots?.getZCodeTaskService,
      root.remoteBots?.getModelSelectionService, root.remoteBots?.syncAppRuntimePreferences,
      root.onArchived, root.activeWindowTasks, root.exposeArchiveScan, root.hasTerminalsUnder, root.exposeTerminalCheck,
    ].some((port) => typeof port !== "function")) {
      throw new Error("Execution root requires resident, AppControl, Bot, archive and terminal bindings");
    }
    return;
  }
  if (root !== undefined || (executionOnly !== undefined && executionOnly !== false)) {
    throw new Error("Invalid desktop execution role");
  }
  // 修复原因（2026-12-27）：两个注入点都缺失时旧分支会直接 buildAgent，在窗口复制
  // Worker、Bot 和归档器。即使启动时断链，也只能拒绝本次窗口装配。
  if (!surface?.worktrees || !surface.inventory || !surface.bots || [
    windowAgentSurface, surface.bindRemoteBots, surface.exposeActiveTasks, surface.onArchived,
    surface.onBroadcast, surface.scanArchive, surface.createTerminal, surface.terminalApproved,
  ].some((port) => typeof port !== "function")) {
    throw new Error("Window execution requires an isolated management and resource surface");
  }
  if (typeof options.decorateLocalAgentService !== "function" ||
      typeof options.onAutomationManualRunRequested !== "function" ||
      typeof options.onAppControlServiceCreated !== "function") {
    throw new Error("Desktop execution requires owner, automation and AppControl bindings");
  }
}

function assembleLocalServices(services: ServiceCollection, options: LocalServicesOptions): void {
  if (!isServiceAuthorityMode(options.serviceAuthorityMode)) {
    throw new Error("Execution Host requires an explicit service authority mode");
  }
  assertExecutionBindings(options);
  const desktop = options.serviceAuthorityMode === "desktop-local" && !options.executionOnly ? options : undefined;
  const root = options.executionRootPorts;
  const surface = desktop?.windowResources;
  const localRole = root ? "central" : surface ? "surface" : undefined;
  if (localRole) bindLocalExecutionProcess(services, localRole);
  const isDesktopAttachedRemote = options.serviceAuthorityMode === "desktop-attached-remote";
  // host / remote server 以前直接沿用当前进程环境启动后续服务。
  // GUI 启动的 desktop、SSH/WSL/Docker 拉起的 remote server 往往拿不到用户 login shell 里的 PATH，
  // 导致 bun 这类只在 shell profile 里追加的命令在 ZCode Agent/终端里不可见。
  // 这里在所有本地服务启动前统一修正运行时环境，并顺带把内置 rg 注入 PATH，
  // 让 ZCode Agent、终端、认证 runtime 共用同一套命令解析结果。
  initializeRuntimeProcessEnv(options?.runtimeProcessEnvPatch);

  // app 自签 CA：首次启动生成一份根 CA（幂等），供 agent 子进程经 NODE_EXTRA_CA_CERTS 信任、
  // 出口代理用其私钥重签。生成失败不应阻断启动（例如只读文件系统），仅记录日志后继续。
  try {
    ensureAppCaCert();
  } catch (error) {
    // 修复原因（2026-12-27）：证书初始化失败不阻断启动，沿用原日志来源并按可恢复异常记录。
    createServiceLogger("appCaCert").warn(
      undefined,
      "ensure app CA cert failed:",
      getLogErrorName(error),
    );
  }

  const localSettings = options?.settingService ? null : createSettingServiceWithMigrations();
  const settingService = createObservableSettingService(
    options?.settingService ?? localSettings!.service,
  );
  const credentialCipherProvider =
    options.credentialCipherProvider ??
    createSystemCredentialCipher({ filePath: getCredentialsFilePath() });
  let syncContextRetrievalProvidersFn: (() => void) | undefined;
  const credentialService = createCredentialService({
    cipherProvider: credentialCipherProvider,
    onDidMutate: ({ operation, keys }) => {
      if (operation === "recover") {
        options.onProviderProvisioningSourceChanged?.("credential");
        syncContextRetrievalProvidersFn?.();
      } else if (
        keys.includes(CONTEXT_EMBEDDING_API_KEY_CREDENTIAL_KEY) ||
        keys.includes(CONTEXT_RERANK_API_KEY_CREDENTIAL_KEY)
      ) {
        syncContextRetrievalProvidersFn?.();
      }
    },
  });
  const gitCheckpointService = createGitCheckpointService();
  const hostApiNetworkTransport =
    options?.hostApiNetworkTransport ??
    createHostApiNetworkTransport(async () => {
      const settings = await settingService.get();
      return {
        httpProxy: settings.httpProxy,
        noProxy: settings.httpProxyNoProxy,
        caCertPath: settings.httpProxyCaCertPath,
      };
    });
  if (!options.hostApiNetworkTransport) {
    registerHostApiNetworkTransportForDispose(services, hostApiNetworkTransport);
  }
  const systemService = createSystemService();
  const resolveContextRetrievalSyncPayload = async () => {
    const currentSettings = await settingService.get();
    const embeddingSettings = currentSettings.contextEmbedding;
    const rerankSettings = currentSettings.contextRerank;
    const storedEmbeddingKey =
      (await credentialService.load(CONTEXT_EMBEDDING_API_KEY_CREDENTIAL_KEY)) ?? undefined;
    const embeddingKey = embeddingSettings?.enabled ? storedEmbeddingKey : undefined;
    const rerankStoredKey =
      (await credentialService.load(CONTEXT_RERANK_API_KEY_CREDENTIAL_KEY)) ?? undefined;
    const rerankKey = rerankSettings?.enabled
      ? rerankSettings.useEmbeddingApiKey !== false
        ? (storedEmbeddingKey ?? rerankStoredKey)
        : rerankStoredKey
      : undefined;
    return {
      embeddingSettings,
      rerankSettings,
      embeddingKey,
      rerankKey,
      cliPayload: {
        embedding: embeddingSettings
          ? {
              enabled: embeddingSettings.enabled,
              provider: embeddingSettings.provider,
              baseUrl: embeddingSettings.baseUrl,
              model: embeddingSettings.model,
              ...(embeddingSettings.dimensions !== undefined
                ? { dimensions: embeddingSettings.dimensions }
                : {}),
              ...(embeddingSettings.contextualSummaries !== undefined
                ? { contextualSummaries: embeddingSettings.contextualSummaries }
                : {}),
              ...(embeddingKey ? { apiKey: embeddingKey } : {}),
            }
          : null,
        rerank: rerankSettings
          ? {
              enabled: rerankSettings.enabled,
              baseUrl: rerankSettings.baseUrl,
              model: rerankSettings.model,
              ...(rerankSettings.topN !== undefined ? { topN: rerankSettings.topN } : {}),
              ...(rerankSettings.useEmbeddingApiKey !== undefined
                ? { useEmbeddingApiKey: rerankSettings.useEmbeddingApiKey }
                : {}),
              ...(rerankKey ? { apiKey: rerankKey } : {}),
            }
          : null,
        ...(currentSettings.httpProxy ? { httpProxy: currentSettings.httpProxy } : {}),
        ...(currentSettings.httpProxyNoProxy ? { noProxy: currentSettings.httpProxyNoProxy } : {}),
        ...(currentSettings.httpProxyCaCertPath
          ? { caCertPath: currentSettings.httpProxyCaCertPath }
          : {}),
      },
    };
  };
  // onboarding 资格与任务列表共用同一份全局 tasks-index；repo 懒加载数据库，提前构造不会
  // 增加启动 I/O，后续 session syncer 也继续复用这一实例。
  const taskIndexRepo = new TaskIndexRepo({ hostId: options?.projectStorageHostId });
  const execution: HostExecution = { taskIndexRepo, stopInputs: [], releaseProviders: [] };
  hostExecutions.set(services, execution);
  // 广播工厂不返回退订句柄。只撤销本次装配挂到父端口的监听，不能摘掉同进程的其它桥。
  const parentPort = desktop?.parentPort;
  let receiveRootBroadcast: ((event: { data: unknown }) => void) | undefined;
  const broadcastService = createBroadcastService(parentPort ? {
    postMessage: (message) => parentPort.postMessage(message),
    on(event, listener) {
      execution.stopInputs.push(() => {
        if ("removeListener" in parentPort && typeof parentPort.removeListener === "function") {
          parentPort.removeListener(event, listener);
        }
      });
      parentPort.on(event, listener);
      if (surface) receiveRootBroadcast = listener;
    },
  } : null);
  const onboardingEvidenceLogger = createServiceLogger("onboardingRecordService");
  const onboardingRecordService = createOnboardingRecordService({
    loadUserId: async () => null,
    // 老用户使用证据不能只查 tasks-index：索引是 session 同步器的衍生投影，同步器在
    // agent/provider 就绪后才回填，而判定在登录完成、主界面挂载时执行，早于回填——
    // 2026-10 线上误弹：索引重建后登录瞬间判定看到空索引，老用户被当成新用户弹出引导
    // （取证：判定时刻全部历史任务行还在 WAL 未落库）。会话库与旧版快照目录是磁盘级
    // 持久事实，与同步时序无关；includeDeleted 让清空过任务列表的存量用户也不失去
    // 资格。会话证据必须查 cli/db/sessions.sqlite 的 session 表（评审 CR-01：cli/sessions
    // 是工作流输出目录，且文件存在性不代表有会话）。
    hasExistingLocalTask: createHasExistingLocalTask({
      hasIndexTask: () => taskIndexRepo.hasAnyTask({ includeDeleted: true }),
      // 解析结果 null（相对路径/project 覆盖等无法镜像的配置）→ 跳过会话证据源，
      // 继续旧版快照检查；不得猜默认路径，否则自定义会话库的存量用户被漏判。
      // 跳过/命中各留一条 debug（评审 SG-02）：判定每登录一次至多一条，线上复核
      // "走了哪个证据源"有据可依；不记录完整路径，避免 home 路径进日志。
      hasAgentSessionRow: async () => {
        const sessionDbPath = await resolveAgentSessionDbPath();
        if (sessionDbPath === null) {
          onboardingEvidenceLogger.debug(
            "onboarding 会话证据源跳过：会话库路径不可镜像（相对路径或 project 级覆盖）",
          );
          return false;
        }
        const hasRow = await hasAnyAgentSessionRow(sessionDbPath);
        onboardingEvidenceLogger.debug("onboarding 会话证据源已查询", { hasRow });
        return hasRow;
      },
      resolveLegacyTaskSessionsDir: () => join(resolveAppConfigDir(), "sessions"),
    }),
  });
  const providerConfigLog = createServiceLogger("provider-config");
  const providerConfigRuntime = createProviderConfigRuntime({
    zcodeBuiltinFilePath: options.zcodeBuiltinProviderConfigFilePath,
    onPersonalConfigRecovery: (event) => {
      providerConfigLog.warn(
        undefined,
        "Personal Provider Config 加载失败，已保留磁盘状态并以内存空配置降级",
        {
          error: event.error,
        },
      );
    },
    onPersonalConfigPollingError: (error) => {
      // 轮询错误只在进入失败状态时回调一次；下一轮仍会自行重试，避免持续故障刷盘。
      providerConfigLog.warn(undefined, "Personal Provider Config 轮询暂时失败，将继续重试", {
        error,
      });
    },
  });
  execution.releaseProviders.push(() => providerConfigRuntime.dispose());
  const modelSelectionConfiguredDefaultSource = new NodeModelSelectionConfigRepository({
    personalRepository: providerConfigRuntime.personalRepository,
  });
  execution.releaseProviders.push(() => modelSelectionConfiguredDefaultSource.dispose());
  const providerProvisioningSource = createProviderProvisioningSource({
    cipherProvider: credentialCipherProvider,
    personalRepository: providerConfigRuntime.personalRepository,
    settingService,
    credentialFilePath: getCredentialsFilePath(),
    personalConfigFilePath: join(resolveAppConfigDir(), PERSONAL_PROVIDER_CONFIG_FILE_NAME),
  });
  execution.stopInputs.push(
    providerConfigRuntime.configService.onDidChange((reason) => {
      // 每个 Window Host 都会轮询同一文件；只把本进程成功提交的 updated
      // 作为同步触发，避免其它 Host 的 poll-changed 把一次保存重复计入多个代际。
      if (reason === "personal:updated" && services.lifecycle === "open") {
        options.onProviderProvisioningSourceChanged?.("personal-config");
      }
    }),
  );
  // 测试与发现和 Task 一样在调用时取当前连接；直接读注册表在 Source 会绕过连接门面。
  // 能力事实来自 models.dev。这里与 CLI 侧共用同一个抓取器：7MB 目录只抓一次，
  // TTL 缓存，失败保留旧值。Registry 与设置页预览读的是同一份目录，
  // 避免「设置里说支持图片、实际请求被本地校验拒绝」。
  const externalModelCatalog = new ExternalModelCatalogLoader();
  const providerRuntime = createProviderRuntimeFromConfigRuntime({
    configRuntime: providerConfigRuntime,
    externalModelCapabilities: () => externalModelCatalog.peek(),
    modelSelectionConfiguredDefaultSource,
    disposeModelSelectionConfiguredDefaultSource: () =>
      modelSelectionConfiguredDefaultSource.dispose(),
    testConnectivity: createProviderSettingsConnectivityTester({
      testModelConnectivity: (input) => zcodeAgentService.testModelConnectivity(input),
    }),
    discoverRemoteModels: createProviderSettingsRemoteModelDiscovery({
      listRemoteModels: (input) => zcodeAgentService.listRemoteModels(input),
    }),
  });
  // Runtime 已接管配置与模型仓库；构造失败才由上面的临时释放链逆序回收。
  execution.releaseProviders = [() => providerRuntime.dispose()];
  providerProvisioningSources.set(services, providerProvisioningSource);
  const sourceServerWorkspaceService =
    options.sourceServerWorkspaceService ?? createSourceServerWorkspaceService();
  // mcpSync/hooks 里引用 zcodeAgentService 的闭包是惰性调用，声明顺序不影响初始化。
  const skillsService = createSkillsService({ isDesktopRuntime: true });
  const mcpSyncService = createMcpSyncService({
    // mcp/list 的 host 消费点收拢到 mcpSync 服务；真实状态检查仍在 agent 进程。
    listMcpServerStatuses: (params) => zcodeAgentService.listMcpServerStatuses(params),
    setWorkspaceMcpTrust: (params) => zcodeAgentService.setWorkspaceMcpTrust(params),
  });
  const pluginSyncService = createPluginSyncService();
  const pluginUiAccounts = createPluginUiAccountBindings({
    readAccount: async () => ["local", null],
    open: (params) => zcodeAgentService.openMcpUiInstance(params),
    close: (params) => zcodeAgentService.closeMcpUiInstance(params),
  });
  const pluginUiBridgeService = createPluginUiBridgeService({
    openInstance: (params) => pluginUiAccounts.open(params),
    closeInstance: (params) => pluginUiAccounts.close(params),
    validateInstance: (params) => zcodeAgentService.validateMcpUiInstance(params),
    recycleInstance: (params) => zcodeAgentService.recycleMcpUiInstance(params),
    // 插件 UI：资源读取与 UI 工具调用都发生在 session 所在的 agent 进程；host 只做校验与登记。
    readMcpResource: (params) => zcodeAgentService.readMcpResource(params),
    callMcpToolForUi: (params) => zcodeAgentService.callMcpToolForUi(params),
    cancelMcpToolCallForUi: (params) => zcodeAgentService.cancelMcpToolCallForUi(params),
    readMcpResourceForUi: (params) => zcodeAgentService.readMcpResourceForUi(params),
    listMcpResourcesForUi: (params) => zcodeAgentService.listMcpResourcesForUi(params),
    listMcpResourceTemplatesForUi: (params) =>
      zcodeAgentService.listMcpResourceTemplatesForUi(params),
    subscribeMcpResourceForUi: (params) => zcodeAgentService.subscribeMcpResourceForUi(params),
    unsubscribeMcpResourceForUi: (params) => zcodeAgentService.unsubscribeMcpResourceForUi(params),
    listPluginUiSurfaces: (params) => zcodeAgentService.listPluginUiSurfaces(params),
    registerSandbox: options?.registerPluginSandbox,
  });
  // App-Provided Tools：页面工具登记与模型调用的认领 / 回传都发生在 session 所在的 agent 进程。
  const pluginUiSamplingService = createPluginUiSamplingService({
    sample: (params) => zcodeAgentService.sampleMcpApp(params),
    cancelSampling: (params) => zcodeAgentService.cancelMcpAppSampling(params),
  });
  const pluginUiAppToolsService = createPluginUiAppToolsService({
    registerAppToolsForUi: (params) => zcodeAgentService.registerAppToolsForUi(params),
    unregisterAppToolsForUi: (params) => zcodeAgentService.unregisterAppToolsForUi(params),
    claimAppToolCallForUi: (params) => zcodeAgentService.claimAppToolCallForUi(params),
    resolveAppToolCallForUi: (params) => zcodeAgentService.resolveAppToolCallForUi(params),
  });
  const subagentsService = createSubagentsService({
    isDesktopRuntime: true,
  });
  services.register(ISubagentsService, subagentsService);
  const memoryService = createMemoryService();
  // 只要当前进程已经装配 Provider Runtime，就由该 Environment 自己的 Selection View 决定执行就绪状态。
  const modelSelectionReadinessSource = providerRuntime.modelSelection;
  // Computer Use Helper lifecycle coordinator and Windows CUA permission service.
  // Forward reference resolved below after zcodeAgentService is created.
  let hasActiveTurnRef: (() => boolean) | undefined;
  const {
    isCuaEnabledForContext,
    defaultCuaProductHelperLifecycle,
    cuaPipSessionService,
    cuaPermissionService,
    defaultCuaProductMcpServerResolver,
  } = createCuaLocalRuntime<DefaultCuaProductHelper, CuaHelperHost>({
    serviceAuthorityMode: options?.serviceAuthorityMode,
    hasInjectedResolver: Boolean(options?.cuaProductMcpServerResolver),
    resolveHasActiveTurn: () => hasActiveTurnRef?.() ?? false,
    helpers: {
      shouldCreateDefaultCuaProductHelper,
      shouldUseCuaPermissionService,
      shouldRetainDefaultCuaProductHelper,
      runCuaScreenCaptureReadinessProbe,
      resolveCuaScreenRecordingState,
      createDefaultCuaProductHelper,
      createDynamicCuaProductMcpServerResolver,
    },
  });
  registerManagedCuaHelperHostForDispose(services, {
    stop: async () => {
      await defaultCuaProductHelperLifecycle.dispose();
    },
  });
  const resolveDynamicWorkflowUserMode = isDesktopAttachedRemote
    ? undefined
    : async () => (await settingService.get()).dynamicWorkflowMode;
  const setWorkspaceProjection =
    options?.setWorkspaceProjection ?? localSettings?.setWorkspaceProjection;
  // 注入的设置服务可能比组合活得更久；迟到的读取不能在 Task 关库后重新打开旧索引。
  setWorkspaceProjection?.((settings) => services.runWhileOpen(async () => {
    const db = await taskIndexRepo.getOrganizationDatabase();
    const repository = await taskIndexRepo.getProjectRepository();
    db.exec("BEGIN");
    try {
      const directory =
        !options?.projectStorageHostId || options.projectStorageHostId === "local"
          ? readRemoteProjectDirectory(db)
          : { hosts: [], entries: [] };
      const projection = projectWorkspaceSettings(
        repository.readTree({ includeTasks: false }).projects,
        directory,
        settings,
      );
      db.exec("COMMIT");
      return projection;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }));
  const publishProjectChange = async () => {
    // SQLite 已提交；旧字段只能在设置 owner 的锁内从最新目录派生。
    if (setWorkspaceProjection) await settingService.update({});
    await broadcastService.send({ channel: "state:projects", payload: {} });
  };
  const remoteProjectService = createRemoteProjectService({
    ...options?.remoteProjectConnection,
    controller: !options?.projectStorageHostId || options.projectStorageHostId === "local",
    database: () => taskIndexRepo.getOrganizationDatabase(),
    afterChange: publishProjectChange,
  });
  // prepareSession 也在无窗根内读取目录；不能让闭包依赖窗口分支才初始化的变量。
  const fileService = createFileService({ workspaceFileSearchFilter: options?.workspaceFileSearchFilter });
  const projectService = createProjectService({
    directories: {
      home: async () => (await systemService.info()).homedir,
      read: (params) => fileService.readdir(params),
    },
    ownerHostId: options?.projectStorageHostId,
    resolveHost: options?.resolveProjectHostService,
    repository: () => taskIndexRepo.getProjectRepository(),
    workspaceDirectory: join(projectDataRoot(), "workspace"),
    afterChange: publishProjectChange,
    // zcodeAgentService 在下方创建；端口只在命令执行时取用它。
    data: {
      repository: () => taskIndexRepo.getProjectDataRepository(),
      port: createProjectDataPort({
        agent: {
          measure: (params) => {
            if (!zcodeAgentService.measureSessionData) throw new Error("project.data-unavailable");
            return zcodeAgentService.measureSessionData(params);
          },
          purge: (params) => {
            if (!zcodeAgentService.purgeSessionData) throw new Error("project.data-unavailable");
            return zcodeAgentService.purgeSessionData(params);
          },
        },
        checkpointDirectory: (workspacePath) => getWorkspaceCheckpointDirectory(workspacePath),
      }),
    },
  });
  const taskGroupService = createTaskGroupService({
    database: () => taskIndexRepo.getOrganizationDatabase(),
    resolveTasks: async (refs) => {
      // 只读所属 Host 的权威目录；项目路由不会为分组建立连接或启动 Agent。
      const hostIds = [...new Set(refs.map((task) => task.hostId))];
      const results = await Promise.all(
        hostIds.map(async (hostId) => {
          const tree = await projectService.readTree({ hostId, includeDeletedTasks: true });
          const facts = new Map(
            [
              ...tree.tasks,
              ...(tree.deletedTasks ?? []).map((task) => ({ ...task, deleted: true })),
            ].map((task) => [groupTaskKey(task), task]),
          );
          return refs
            .filter((ref) => ref.hostId === hostId)
            .flatMap((ref) => {
              const fact = facts.get(groupTaskKey(ref));
              return fact && fact.hostId === ref.hostId && fact.workspacePath === ref.workspacePath
                ? [{ ...fact, ...ref }]
                : [];
            });
        }),
      );
      return results.flat();
    },
    afterChange: () => broadcastService.send({ channel: "state:task-groups", payload: {} }),
  });
  const sourceServerId = options.projectStorageHostId ?? "local";
  // Automation 的执行快照和 AppControl 创建必须绑定同一个 Source；远端不能退成同路径的本机项目。
  const resolveWorkspaceIdentity = sourceServerId === "local"
    ? undefined
    : async (workspacePath: string) =>
        (await sourceServerWorkspaceService.resolveWorkspace({ workspacePath })).canonicalWorkspaceKey;
  const prepareProjectExecution = async (projectId: string) => {
    const directories = await projectService.prepareSession({ projectId });
    return {
      ...directories,
      hostId: sourceServerId,
      workspaceIdentity: await resolveWorkspaceIdentity?.(directories.workspacePath),
    };
  };
  // 修复原因（2026-12-27）：租约、创建记录、会话/冷恢复准入只能在执行端有一份。
  // 窗口的管理实例即使被误调用也不能绕过闸门，终端则在登记在途后向同一闸门申请。
  const removalGate = surface ? undefined : createWorktreeRemovalGate();
  const gate = () => {
    if (!removalGate) throw new Error("Session execution unavailable on window surface");
    return removalGate;
  };
  if (root) {
    // 装配期间只登记动作。持库检查成功才交出门禁和启动后台，旧回调不能在关停后放行终端。
    execution.activateRoot = () => {
      root.exposeTerminalCheck((cwd) => {
        if (services.lifecycle !== "open") throw new Error("fault.host.draining");
        return gate().isRemoving(cwd);
      });
      if (services.lifecycle !== "open") throw new Error("fault.host.draining");
      registerBots();
      startAutoArchive();
    };
  }
  const buildAgent = () => createZCodeAgentService({
    credentialCipherProvider,
    serviceIdleRevision: () => services.idleRevision,
    waitForSpawnAdmission: localRole ? (target) => assertLocalWorkerSpawn(services, localRole, target) : undefined,
    runSessionOperation: (target, operation) => {
      const resolveCwd = async () => {
        // cwd 只经 tasks-index 同一行得到（§2.1）；本地与远程任务都可能运行在受管 worktree 中（§3.13）。
        // 没有任务行时返回 null（未知），由闸门在删除检查期间拒绝，不回退为 workspace 目录。
        return (await taskIndexRepo.getProjectRepository()).readTaskCwd({
          workspacePath: target.workspacePath,
          ...(target.workspaceIdentity?.trim() ? { workspaceIdentity: target.workspaceIdentity.trim() } : {}),
          taskId: target.sessionId,
        });
      };
      if (!root) return gate().runSessionOperation(target.sessionId, resolveCwd, operation);
      return runLocalCentralOperation(services, target, (assertCurrent) =>
        gate().runSessionOperation(target.sessionId, resolveCwd, () => {
          assertCurrent();
          return operation();
        }));
    },
    resolveAppControlService: () => execution.appControl,
    appControlSourceServerId: sourceServerId,
    useSharedTaskRuntime: async (target) => {
      // 修复原因（2026-12-27）：只有 chat manager 参与无身份工作区的项目分配，返回 false
      // 仍会创建专用 Worker。窗口必须拒绝；跳过本判定的显式身份由 spawn admission 拦截。
      if (surface) throw new Error("Window surface cannot allocate a workspace Worker");
      if (sourceServerId !== "local") return false;
      return !(await taskIndexRepo.getProjectRepository()).hasProjectWorkspace(target);
    },
    prepareProjectExecution,
    prepareForkCreation: async (target, assertCurrent) => {
      if (surface) throw new Error("Window surface cannot reserve a session");
      const repository = await taskIndexRepo.getProjectRepository();
      // 等待仓库期间同 ID 的父子可能已重开，旧回执不能给新会话重写归属。
      assertCurrent();
      repository.reserveCreatedTask({
        task: { ...target, taskId: target.sessionId },
        parentTaskId: target.parentSessionId,
      });
    },
    prepareSessionCreation: async (target) => {
      if (surface) throw new Error("Window surface cannot reserve a session");
      const reserve = async (assertCurrent?: () => void) => {
        const repository = await taskIndexRepo.getProjectRepository();
        assertCurrent?.();
        const prepared = repository.reserveCreatedTask({
          task: { ...target, taskId: target.sessionId },
          projectId: target.projectId,
          creationCommand: target.creationCommand,
          additionalDirectories: target.additionalDirectories,
        });
        return { sessionId: prepared.taskId, additionalDirectories: prepared.additionalDirectories };
      };
      return root ? runLocalCentralOperation(services, target, reserve) : reserve();
    },
    resolveSessionDirectories: async (target) =>
      (await projectService.resolveSessionDirectories({ ...target, taskId: target.sessionId }))
        .additionalDirectories,
    ...(modelSelectionReadinessSource ? { modelSelectionReadinessSource } : {}),
    authorizeLocalMediaPreviewPath: options?.authorizeLocalMediaPreviewPath,
    resolveDynamicWorkflowClientConfig: () =>
      Promise.resolve(
        createDynamicWorkflowClientConfig(DYNAMIC_WORKFLOW_MODE_ON_FETCH_FAILURE, "default"),
      ),
    ...(resolveDynamicWorkflowUserMode ? { resolveDynamicWorkflowUserMode } : {}),
    forwardDynamicWorkflowUserMode: options?.forwardDynamicWorkflowUserMode,
    commandResolver: options?.zcodeAgentCommandResolver,
    presentationSurface: resolveZCodeAgentPresentationSurface({
      serviceAuthorityMode: options?.serviceAuthorityMode,
    }),
    // runAutomationNow 在认领前读取派发口；未装好、正在退出及独立 Server 均不得领取桌面任务。
    get onAutomationManualRunRequested() {
      return execution.dispatchManualRun;
    },
    // createLocalServices 虽然暴露了 reporter 注入点，旧装配却没有继续传给
    // ZCodeAgentProcessManager，导致 host 永远不向 main 上报 Agent spawn/exit，进程监控器
    // 因而看不到实际运行的 Agent，也无法验证只读到可写升级是否复用同一进程。
    processLifecycleReporter: options?.processLifecycleReporter,
    spawnFallbackCwd: options?.zcodeAgentSpawnFallbackCwd,
    // browser-use：host→main 执行桥透传给 agent service 的 onRequest browserExecute 路由。
    browserControlExecutor: options?.browserControlExecutor,
    // 机器人凭据只归属于授权 Host；远端独立服务不能借用本机配置扩大读取范围。
    // 渠道工具等待插件入口接入，仅停用默认发送接线，保留完整实现。
    // channelReplyExecutor: async (value) => {
    //   const request = channelReplyHostRequestSchema.parse(value);
    //   if (
    //     options?.topicResourceRelayChannel &&
    //     (isDesktopAttachedRemote || request.remoteSessionId)
    //   )
    //     return channelReplyResultSchema.parse(
    //       await options.topicResourceRelayChannel(request).call("reply", request),
    //     );
    //   if (isDesktopAttachedRemote) throw new Error("Desktop channel reply peer unavailable");
    //   const bots = services.getOptional(IBotsService);
    //   if (!bots?.replyToChannel) throw new Error("Bot channel reply unavailable");
    //   return bots.replyToChannel(request);
    // },
    topicResourceExecutor: async (request, signal) => {
      if (
        options?.topicResourceRelayChannel &&
        (isDesktopAttachedRemote || request.remoteSessionId)
      )
        return readTopicResourceFromRelay(
          options.topicResourceRelayChannel(request),
          request,
          signal,
        );
      if (isDesktopAttachedRemote) throw new Error("Desktop topic resource peer unavailable");
      const bots = services.getOptional(IBotsService);
      if (!bots?.readTopicResource) throw new Error("Topic resource service is unavailable");
      return bots.readTopicResource({ ...request, signal });
    },
    topicResourceValidator: async (request, signal) => {
      if (
        options?.topicResourceRelayChannel &&
        (isDesktopAttachedRemote || request.remoteSessionId)
      )
        return validateTopicResourceFromRelay(
          options.topicResourceRelayChannel(request),
          request,
          signal,
        );
      if (isDesktopAttachedRemote) throw new Error("Desktop topic resource peer unavailable");
      const bots = services.getOptional(IBotsService);
      if (!bots?.validateTopicResource)
        throw new Error("Topic resource authorization is unavailable");
      return bots.validateTopicResource({ ...request, signal });
    },
    cuaOperationStateReporter: shouldEnableCuaOperationStateReporter({
      serviceAuthorityMode: options?.serviceAuthorityMode,
      hasReporter: Boolean(options?.cuaOperationStateReporter),
    })
      ? options?.cuaOperationStateReporter
      : undefined,
    // ZCode 只发布 turn/session 事实；面板 terminal policy 由 producer coordinator 决定。
    ...(options?.serviceAuthorityMode === "desktop-local"
      ? {
          onCuaPipSessionLifecycle: (_workspace, event) => {
            void cuaPipSessionService.publishLifecycle(event);
          },
        }
      : {}),
    // 设置页的 HTTP 代理、No Proxy + 自定义 CA 按 spawn 时读取注入 agent 子进程 env，
    // 覆盖模型 API / MCP / Bash 出口流量并信任用户显式配置的证书；改动后下次启动 agent 生效。
    resolveSpawnEnv: async (context) => {
      const [settings] = await Promise.all([settingService.get(), providerRuntime.start()]);
      const agentNetwork =
        isDesktopAttachedRemote && options?.remoteAgentNetwork
          ? options.remoteAgentNetwork
          : {
              httpProxy: settings.httpProxy,
              noProxy: settings.httpProxyNoProxy,
            };
      const cuaPluginEnabled = isCuaEnabledForContext(context);
      let cuaProductHelperEnv: Record<string, string> = {};
      if (cuaPluginEnabled && (process.platform === "darwin" || process.platform === "win32")) {
        const brokerSocket =
          process.platform === "win32" ? getStableCuaPipeName() : resolveBrokerSocketPath();
        cuaProductHelperEnv = {
          [BROKER_SOCKET_ENV]: brokerSocket,
          [ZCODE_CUA_PLUGIN_AUTHORITY_ENV_KEY]: randomBytes(16).toString("hex"),
        };
        if (process.platform === "win32") {
          const recipe = await resolveStableCuaWinRecipe();
          if (recipe) {
            cuaProductHelperEnv["ZCODE_CUA_WIN_HELPER_RECIPE"] = JSON.stringify({
              ...recipe,
              hostPid: process.pid,
            });
          } else {
            cuaProductHelperEnv = {
              [BROKER_UNAVAILABLE_ENV]:
                "broker_unavailable: windows helper recipe could not be resolved",
            };
          }
        }
      }
      // Host 是旧配置迁移的唯一写入者。Agent spawn 前等待初始化完成，避免 Worker
      // 先拿到尚不存在的 provider_config.json 并发布短暂空 Registry。
      await providerConfigRuntime.start();
      return {
        ...buildAgentRuntimeEnv({
          httpProxy: agentNetwork.httpProxy,
          noProxy: agentNetwork.noProxy,
          caCertPath: settings.httpProxyCaCertPath,
        }),
        // Agent 模型请求的 X-Client-Language 默认取 Agent 进程 Intl（Dock 启动无 LANG 时回退 en-US），
        // 跟界面语言无关；这里把 Host 的实时界面语言按 spawn 时下发，切换语言后下一次启动 Agent 生效。
        // 远端 Host 不注入 resolveClientLanguage，保持远端 Intl 行为。
        ...buildAgentClientLanguageEnv(options?.resolveClientLanguage?.()),
        // broker 凭据（socket/token）注入 agent spawn env，让内置 zcode-cua plugin 的
        // computer-use MCP server 经 __zcode-plugin-host 恢复 token 后连上 broker。
        ...cuaProductHelperEnv,
        ...createNodeProviderRuntimePathEnv({
          // Built-in Active 路径按当前 Endpoint 隔离，不能通过同步的固定路径
          // getter 读取；Agent spawn 必须等待本轮 Endpoint Source 完成解析和物化。
          zcodeBuiltinFilePath: await providerConfigRuntime.resolveZCodeBuiltinActiveFilePath(),
          personalFilePath: join(resolveAppConfigDir(), PERSONAL_PROVIDER_CONFIG_FILE_NAME),
        }),
      };
    },
    ...(!isDesktopAttachedRemote
      ? {
          prepareRuntimeWorkspace: subagentsService.prepareRuntimeState,
          readSubagentRuntimeConfig: subagentsService.readRuntimeConfig,
        }
      : {}),
    // 只有 Desktop Host 注入回复语言；远端与 Web 不注入，CLI 读到 null 后按对话语言回复。
    resolveReplyLanguage: options?.resolveReplyLanguage,
    resolveContextRetrievalConfig: async () =>
      (await resolveContextRetrievalSyncPayload()).cliPayload,
    ...(isDesktopAttachedRemote
      ? { sessionRuntimePreferencesAuthority: "external" as const }
      : {
          sessionRuntimePreferencesAuthority: "local" as const,
          resolveSessionRuntimePreferences: async (scope) => {
            // 预算已统一，不能把可选远端配置作为本地/手机 shared-host 建会话的前置条件。
            const settings = await settingService.get();
            const modelContextBudgetStrategy = DEFAULT_ZCODE_MODEL_CONTEXT_BUDGET_STRATEGY;
            return {
              askUserQuestionAutoResolutionEnabled:
                settings.askUserQuestionAutoResolutionEnabled !== false,
              nativeSearchEnhancementsEnabled: settings.nativeSearchEnhancementsEnabled !== false,
              toolSearchMode: settings.toolSearchMode ?? DEFAULT_APP_TOOL_SEARCH_MODE,
              totalTokensReminderEnabled: settings.totalTokensReminderEnabled === true,
              agentAlwaysBackgroundEnabled: settings.agentAlwaysBackgroundEnabled !== false,
              memoryEnabled: settings.memoryEnabled === true,
              modelContextBudgetStrategy,
              // user-execution 只消费 Shell；共享默认策略是统一 result schema 的兼容占位，
              // 不会覆盖 runtime-materialization 阶段已经固定的 strategy。
              ...(scope === "user-execution" && settings.integratedTerminalShell
                ? { integratedTerminalShell: settings.integratedTerminalShell }
                : {}),
            };
          },
        }),
  });
  let privateAgent: ReturnType<typeof buildAgent> | undefined;
  const openPrivateAgent = () => {
    if (services.lifecycle !== "open") throw new Error("Window management is closing");
    return privateAgent ??= buildAgent();
  };
  const rawAgentService = desktop?.windowAgentSurface
    ? desktop.windowAgentSurface(openPrivateAgent, () => privateAgent)
    : buildAgent();
  execution.agent = rawAgentService;
  if (surface) assertWindowManagementSurface(rawAgentService);
  // 只覆盖 RPC 频道会漏掉 Task、Session、worktree、Bot 和扩展已捕获的原始引用。
  // 只装饰一次；同一 Host 的事件订阅、后台任务和端口转调都复用这个入口。
  const registeredAgent = desktop
    ? desktop.decorateLocalAgentService(rawAgentService)
    : rawAgentService;
  if (desktop && (!registeredAgent || registeredAgent === rawAgentService)) {
    throw new Error("Desktop owner binding must return a protected Agent service");
  }
  if (surface) {
    // 修复原因（2026-12-28）：中央只读往返能成功，不代表管理面方法仍可达。只取方法，
    // 不能用真实插件或 MCP 请求探活，否则空库冷开也会拉起控制进程。
    for (const agent of [rawAgentService, registeredAgent]) {
      if (typeof agent.listPlugins !== "function" || typeof agent.listMcpServerStatuses !== "function") {
        throw new Error("Window surface requires plugin and MCP status management");
      }
    }
  }
  services.register(IZCodeAgentService, registeredAgent);
  if (surface) {
    const startupDirectory = options.zcodeAgentSpawnFallbackCwd;
    execution.connectSurface = () => connectLocalCentralService(services, registeredAgent, startupDirectory);
  }
  // Source 的连接 scope 以注册的原对象判定 authority。Task、syncer、Session 和 AppControl
  // 在连接建立前就会捕获 Agent，必须到实际调用时才取当前连接；不能污染桌面 owner 或后台任务。
  // 原 Agent 只供私有执行连接建立独立 scope；后台和受管首写不能直达原对象。
  const businessAgent = root ? root.protect(registeredAgent) : registeredAgent;
  // 修复原因（2026-12-27）：原始 Agent 仅给私有连接建立作用域。若保护器原样返回，
  // Task、Bot 与受管首写都会绕开 resident 准入；必须在它们捕获引用之前中止装配。
  if (root && (!businessAgent || businessAgent === rawAgentService ||
      typeof businessAgent.sendConversationCommandV4 !== "function" || typeof businessAgent.disposeAll !== "function")) {
    throw new Error("Execution root requires a protected business Agent");
  }
  const zcodeAgentService: IZCodeAgentService = new Proxy(businessAgent, {
    get(authority, key) {
      const original = Reflect.get(authority, key, authority);
      if (typeof original !== "function") return original;
      if (key === "disposeAll" || key === "disposeAllAndWait") {
        return () => {
          // Task 先退订再关 Agent。只有真正进入释放调用才移交，不能因读过方法就丢掉清理责任。
          execution.agent = undefined;
          return Reflect.apply(original, authority, []);
        };
      }
      if (desktop) return original.bind(authority);
      // 不能用 async 包装，否则事件订阅的同步 IDisposable 会变成 Promise。
      return (...args: unknown[]) => {
        const current = getSourceConnectionAgent(authority) ?? authority;
        return Reflect.apply(Reflect.get(current, key, current), current, args);
      };
    },
  });
  // Helper health probe 短暂超时不应在 Computer Use turn 中途回收 Agent。resolver 会把 restart
  // 推迟到下一个 request/turn 边界；若 broker 确实已失效，当前 turn 会自然失败并由下一次请求恢复。
  hasActiveTurnRef = () => zcodeAgentService.hasActiveCuaOperationTurn();
  // 修复原因（2026-12-27）：这里提前返回会切断 Worker AppControl、唯一 Bot 和归档扫描。
  // 无窗根继续装配本机执行依赖，但绝不向窗口发布整个集合。
  // desktop-continuous UI 直接订阅 zcodeSessionService，绕开 ZCode task adapter 的
  // mapServiceEvent 路径，导致 task_complete 永远不会写回 sqlite，侧边栏 spinner 不停。
  // 在 services 层装配一个共享的 taskIndexRepo + syncer，session 任意入口都会唤醒
  // shadow 订阅，把 runtime 终态收敛进 sqlite。
  const zcodeTaskIndexSyncer = createZCodeTaskIndexSyncer({
    agentService: zcodeAgentService,
    taskIndexRepo,
    // v4 命令只返回准入回执，退出保护必须消费权威会话状态而不是 RPC 在途数。
    reportActiveSessionCount: options?.taskRuntimeReporter?.onActiveSessionCountChanged
      ? (runningTaskCount) =>
          options.taskRuntimeReporter?.onActiveSessionCountChanged?.({ runningTaskCount })
      : undefined,
  });
  execution.syncer = zcodeTaskIndexSyncer;
  surface?.exposeActiveTasks(() => zcodeTaskIndexSyncer.activeTaskRefs());
  // 自动归档只由这里的定时扫描触发（启动首轮 + 每小时 + 设置变更补扫）；readTree 与任务点击
  // 都不再执行 archiveInactive。判据仍排除 syncer 观察到的非终态会话，不为扫描启动 CLI。
  const taskAutoArchiveScheduler = createTaskAutoArchiveScheduler({
    readPolicy: async () => {
      const settings = await settingService.get();
      if (!settings.taskAutoArchiveEnabled) return null;
      const days = Math.max(1, Math.floor(settings.taskAutoArchiveOlderThanDays ?? 30));
      return {
        cutoff: Date.now() - days * 86_400_000,
        // 只在扫描时读取现有 syncer 的活跃引用。任一原窗未完成取证，本轮不写库。
        activeTasks: [...(root ? await root.activeWindowTasks() : []), ...zcodeTaskIndexSyncer.activeTaskRefs()],
      };
    },
    repository: () => taskIndexRepo.getProjectRepository(),
    afterChange: async (archived) => {
      // Bug 根因：自动归档直接改 sqlite，只广播项目变更，不发 task_archived；
      // Controller 依赖任务事实流关闭已归档任务的 tab，缺事件会让出声的 Browser guest 留在后台。
      for (const task of archived) {
        zcodeTaskIndexSyncer.emitWorkspaceTaskListChanged(task, undefined, "task_archived");
        root?.onArchived(task);
      }
      await publishProjectChange();
    },
  });
  const cuaProductMcpServerResolver =
    options?.cuaProductMcpServerResolver ?? defaultCuaProductMcpServerResolver;
  const zcodeSessionService = createZCodeSessionService({
    agentService: zcodeAgentService,
    taskIndexSyncer: zcodeTaskIndexSyncer,
    cuaProductMcpServerResolver,
  });
  const gitCommitMessageGenerator = new GitCommitMessageGenerator({
    currentModelProvider: {
      async readCurrentModel() {
        // Git sidecar 属于目标 Environment；初始模型直接读取同一 Host View，
        // 不再通过临时 Agent workspace state 反推模型与 reasoning。
        return (await providerRuntime.modelSelection.getView()).preferredSelection ?? null;
      },
    },
    textGenerator: {
      async generateText(params) {
        return await zcodeAgentService.generateWorkspaceText({
          workspacePath: params.workspacePath,
          ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
          selection: params.selection,
          prompt: params.prompt,
          querySource: params.querySource,
        });
      },
    },
    logger: createServiceLogger("git-commit-message"),
  });
  const gitService = createGitService({
    commitMessageGenerator: gitCommitMessageGenerator,
  });
  // 终端实例需要同时注册给 renderer 与供 worktree 删除前的占用检查使用，必须是同一个实例。
  const terminalService = root ? undefined : createTerminalService({
    settingService,
    isCwdBlocked: (cwd) => surface ? !surface.terminalApproved(cwd) : gate().isRemoving(cwd),
  });
  if (terminalService) {
    if (surface) {
      const create = terminalService.create.bind(terminalService);
      terminalService.create = (params) => {
        const cwd = resolveTerminalCwd(params.cwd);
        return surface.createTerminal(cwd, () => create({ ...params, cwd }));
      };
    }
    services.register(ITerminalService, terminalService);
  }
  const managedWorktrees = surface ?? createManagedWorktreeServices({
    repository: () => taskIndexRepo.getProjectRepository(),
    git: createGitWorktreeRepo({
      commandProvider: createGitCommandProvider(),
      dataBaseDir: getDataBaseDir,
    }),
    removalGate: gate(),
    runtime: {
      hasTerminalsUnder: async (path) => {
        if (root) return root.hasTerminalsUnder(path);
        if (!terminalService) throw new Error("Terminal inventory unavailable");
        return (await terminalService.listTerminalIdsUnderPath({ path })).length > 0;
      },
      releaseSessionsUnder: async (directory) => {
        if (!zcodeAgentService.releaseSessionsUnderDirectory)
          throw new Error("worktree.release-unsupported");
        return await zcodeAgentService.releaseSessionsUnderDirectory({ directory });
      },
      // 占用空间与存储页同一口径：lstat 求和，不跟随符号链接；低并发，避免大目录占满 IO（§3.10）。
      measureDirectory: async (path) => {
        let bytes = 0;
        let lastModifiedAt: number | null = null;
        await walkStorageRoot({
          rootPath: path,
          concurrency: 2,
          onEntry: (entry) => {
            bytes += entry.bytes;
            if (lastModifiedAt === null || entry.mtimeMs > lastModifiedAt)
              lastModifiedAt = entry.mtimeMs;
          },
        });
        return { bytes, lastModifiedAt };
      },
    },
    agent: {
      supportsWorktreeCwd: async (target) =>
        (await zcodeAgentService.supportsWorktreeCwd?.(target)) ?? false,
      // HOST_WORKTREE_COMMAND 只有本服务能设置，渲染进程经 RPC 无法携带（§5.1）。
      // 检出可能晚于启动 RPC 返回。只在该受管入口消费原连接的一次性首写，关闭前计入排空。
      sendCommand: (command) => services.runWhileOpen(() =>
        sendSourceWorktreeCommand(businessAgent, { ...command, [HOST_WORKTREE_COMMAND]: true }),
      ),
      queryCommandResult: async (target) => {
        if (!zcodeAgentService.queryCommandResult) throw new Error("worktree.query-unsupported");
        return await zcodeAgentService.queryCommandResult(target);
      },
    },
    reportActivity: (activities) =>
      options?.worktreeActivityReporter?.onDidChangeWorktreeActivities(activities),
    afterChange: publishProjectChange,
  });
  // task wrapper 由 ZCode task service adapter 提供；核心 session 状态由 ZCode agent server 维护。
  const zcodeTaskService = createZCodeTaskServiceAdapter({
    zcodeAgentService,
    taskIndexRepo,
    taskIndexSyncer: zcodeTaskIndexSyncer,
    settingService,
    cuaProductMcpServerResolver,
  });
  execution.tasks = zcodeTaskService;
  services.register(IZCodeTaskService, zcodeTaskService);
  const appControlService = root?.appControl ?? createAppControlService({
    sourceServerId,
    projects: projectService,
    discovery: createAppControlDiscoveryDirectory({
      sourceServerId,
      projects: projectService,
      ...(sourceServerId === "local" ? { remoteProjects: remoteProjectService } : {}),
      resolveSource: options.resolveAppControlDiscoverySource,
    }),
    resolveWorkspaceIdentity,
    tasks: zcodeTaskService,
    agent: zcodeAgentService,
    models: providerRuntime.modelSelection,
    navigation: options?.appControlNavigation,
    prepareCreation: ({ projectId }) => projectService.prepareSession({ projectId }),
    findCreationReceipts: async (creationCommand) =>
      (await taskIndexRepo.getProjectRepository()).findCreationReceipts({ creationCommand }),
    reserveFork: async (target) => {
      // 分叉正文由 CLI 创建；产品归属仍经 Host 的既有原子预留 owner。
      (await taskIndexRepo.getProjectRepository()).reserveCreatedTask({
        task: target,
        projectId: target.projectId,
        forkedFromTaskId: target.forkedFromTaskId,
      });
    },
  });
  execution.appControl = appControlService;
  const botsRepo = new BotsRepo();
  const botLog = createServiceLogger("bots");
  const botRemoteWorkspaceService = options.resolveBotProjectConnection
    ? createBotProjectRuntime({
        remoteProjectService,
        resolveOnline: options.resolveBotProjectConnection,
        onConnectionsChanged: (listener) =>
          broadcastService.onMessage((event) => {
            if (event.channel === "state:projects") listener();
          }),
        readBoundTargets: async () =>
          Object.values((await botsRepo.readState()).bots).flatMap((context) =>
            context.workspaceIdentity
              ? [
                  {
                    workspacePath: context.workspacePath,
                    workspaceIdentity: context.workspaceIdentity,
                    hostId: context.hostId,
                  },
                ]
              : [],
          ),
        readRuntimePreferences: async () => {
          const settings = await settingService.get();
          return {
            askUserQuestionAutoResolutionEnabled:
              settings.askUserQuestionAutoResolutionEnabled !== false,
            modelIoFullRetentionEnabled: settings.modelIoFullRetentionEnabled === true,
            pluginAutoRecommendationEnabled: settings.pluginAutoRecommendationEnabled === true,
          };
        },
        warn: (message) => botLog.warn(message),
      })
    : undefined;
  const remoteBots = root?.remoteBots ?? (botRemoteWorkspaceService
    ? { ...botRemoteWorkspaceService, resolveWorkspace: options.resolveBotRemoteWorkspace }
    : undefined);
  if (surface && remoteBots) surface.bindRemoteBots(remoteBots);
  const mediaPreviewService = createMediaPreviewService({
    fileService,
    authorizeLocalMediaPreviewPath: options?.authorizeLocalMediaPreviewPath,
    createLocalMediaPreviewUrl: buildLocalMediaPreviewUrl,
  });
  const fileWatcherService = createFileWatcherService();
  services.register(IFileWatcherService, fileWatcherService);
  const createContextModelCaller = (querySource: string) => ({
    modelSelection: providerRuntime.modelSelection,
    getPreferredSelection: async () =>
      (await settingService.get()).promptEnhancerModelSelection ?? undefined,
    async generateText(input: {
      workspacePath: string;
      selection: import("@zcode/shared").ModelSelection;
      messages: readonly { role: "system" | "user"; content: string }[];
      signal: AbortSignal;
    }) {
      const result = await zcodeAgentService.generateWorkspaceText({
        workspacePath: input.workspacePath,
        selection: input.selection,
        messages: input.messages.map((message) =>
          message.role === "system"
            ? { role: "system" as const, content: message.content }
            : { role: "user" as const, content: message.content },
        ),
        // 统一开启流式接收（不向外转发空 delta），避免推理模型在部分网关的非流式长耗时超时。
        stream: true,
        onTextDelta: () => undefined,
        maxOutputTokens: 2048,
        // 后台上下文摘要/血缘请求绝不在 429 时睡满 10 次退避，首次受挫即交给熔断器降级。
        maxRetries: 0,
        querySource,
        signal: input.signal,
        requestTimeoutMs: 30_000,
        // 后台摘要/血缘是可降级请求：超时只放弃本次结果，不能因此回收
        // 用户正在使用的 Agent 进程。实测日志里 generateText 超时多次来自
        // 这条链路，代价是用户当前会话被连带重建。
        degradableOnTimeout: true,
      });
      return result.text;
    },
  });
  // Context Engine 与 Prompt Enhancer 共享同一份索引：增强器通过 contextService 取锚点与图谱，
  // 并联动 FileWatcher 做防抖增量重索，避免 UI、增强器与 CLI 各自重复建库。
  const contextService = createContextService({
    fileWatcherService,
    fetch: hostApiNetworkTransport.fetch,
    loadEmbeddingApiKey: async () =>
      (await credentialService.load(CONTEXT_EMBEDDING_API_KEY_CREDENTIAL_KEY)) ?? undefined,
    loadRerankApiKey: async () =>
      (await credentialService.load(CONTEXT_RERANK_API_KEY_CREDENTIAL_KEY)) ?? undefined,
    lineageEnricher: createLineageModelEnricher(createContextModelCaller("context_lineage")),
    fileSummaryEnricher: createFileSummaryEnricher(
      createContextModelCaller("context_file_summary"),
    ),
  });
  execution.stopInputs.push(() => contextService.dispose());
  const promptEnhancerService = createPromptEnhancerService({
    contextService,
    modelSelection: providerRuntime.modelSelection,
    fileService,
    gitService,
    textGenerator: {
      async generateText(input) {
        // attachment 已绑定项目和逻辑连接；工作树只改变执行目录，不能再按 cwd 推断项目。
        input.signal.throwIfAborted();
        const result = await zcodeAgentService.generateWorkspaceText({
          workspacePath: input.workspacePath,
          workspaceIdentity: input.workspaceIdentity,
          remoteSessionId: input.remoteSessionId,
          selection: input.selection,
          messages: [...input.messages],
          ...(input.tools && input.tools.length > 0 ? { tools: [...input.tools] } : {}),
          ...(input.stream ? { stream: true } : {}),
          ...(input.onDelta ? { onTextDelta: input.onDelta } : {}),
          querySource: "prompt_enhancer",
          // 为提示词增强提供显式输出上限（CLI 侧会按目标模型 optionSpecs.maxOutputTokens.max 自动截断），
          // 既避免大上限模型按全量 262K 预算请求，又防止省略 maxOutputTokens 触发校验失败。
          maxOutputTokens: 16_384,
          maxRetries: 1,
          signal: input.signal,
        });
        input.signal.throwIfAborted();
        return {
          text: result.text,
          finishReason: result.finishReason,
          ...(result.toolCalls && result.toolCalls.length > 0
            ? { toolCalls: result.toolCalls }
            : {}),
        };
      },
    },
  });
  execution.stopInputs.push(() => promptEnhancerService.dispose());
  services
    .register(IFileService, fileService)
    .register(IMediaPreviewService, mediaPreviewService)
    .register(IGitService, gitService)
    .register(IManagedWorktreeService, managedWorktrees.worktrees)
    .register(IManagedWorktreeInventoryService, managedWorktrees.inventory)
    .register(IGitCheckpointService, gitCheckpointService)
    .register(ISystemService, systemService)
    .register(ISettingService, settingService)
    .register(IOnboardingRecordService, onboardingRecordService)
    .register(ICredentialService, {
      inspectStore: () => credentialService.inspectStore(),
      recoverStore: (fingerprint) => credentialService.recoverStore(fingerprint),
      load: (key) => credentialService.load(key),
      save: (key, value) => credentialService.save(key, value),
      delete: (key) => credentialService.delete(key),
    })
    .register(IBroadcastService, broadcastService)
    .register(IZCodeSessionService, zcodeSessionService)
    .register(IProjectService, projectService)
    .register(ITaskGroupService, taskGroupService)
    .register(IRemoteProjectService, remoteProjectService)
    .register(ICuaPermissionService, cuaPermissionService)
    .register(ICuaPipSessionService, cuaPipSessionService);
  function registerBots(): void {
    services.register(
      IBotsService,
      surface ? surface.bots : createBotsService({
        repo: botsRepo,
        projectService,
        remoteProjectService,
        ownerHostId: options?.projectStorageHostId ?? "local",
        credentialService,
        zcodeTaskService,
        broadcastService,
        settingService,
        modelSelectionService: providerRuntime.modelSelection,
        remoteWorkspaceService: remoteBots,
        runStartupBackgroundTasks: !isDesktopAttachedRemote,
      }),
    );
  }
  if (!root) registerBots();
  services
    .register(ISourceServerWorkspaceService, sourceServerWorkspaceService)
    .register(IUsageStatsService, createUsageStatsService({ zcodeAgentService }))
    .register(ISkillsService, skillsService)
    .register(ISkillSyncService, createSkillSyncService())
    .register(IMcpSyncService, mcpSyncService)
    .register(
      IGenUiService,
      createGenUiService({ registerSandbox: options?.registerPluginSandbox }),
    )
    .register(IPluginUiBridgeService, pluginUiBridgeService)
    .register(IPluginUiSamplingService, pluginUiSamplingService)
    .register(IPluginUiAppToolsService, pluginUiAppToolsService)
    .register(IPluginSyncService, pluginSyncService)
    .register(IUserConfigSyncService, createUserConfigSyncService())
    .register(IPluginsService, createPluginsService({ isDesktopRuntime: true }))
    .register(
      IPluginManagementService,
      createPluginManagementService({
        zcodeAgentService,
        onMutationSucceeded: options?.onPluginManagementMutated,
      }),
    )
    .register(ICommandsService, createCommandsService({ isDesktopRuntime: true }))
    .register(
      IHooksService,
      createHooksService({
        grantWorkspaceHookTrust: (params) => zcodeAgentService.grantWorkspaceHookTrust(params),
      }),
    )
    .register(IMemoryService, memoryService)
    .register(IOutputStyleService, createOutputStyleService())
    .register(ISettingsSyncService, createSettingsSyncService({ settingService }))
    .register(IPromptAttachmentTransferService, createLocalPromptAttachmentTransferService())
    .register(IContextService, contextService)
    .register(IPromptEnhancerService, promptEnhancerService);

  const contextRetrievalLog = createServiceLogger("context-retrieval");
  let retrievalRevision = 0;
  let retrievalRetry: ReturnType<typeof setTimeout> | undefined;
  const syncContextRetrievalProviders = (retryOnFailure = false): void => {
    if (!syncContextRetrievalProvidersFn) return;
    clearTimeout(retrievalRetry);
    // 启动、配置和凭据变更各自异步读配置。旧请求迟到不能把已换掉的模型再装回引擎，
    // 也不能在 Host 关闭后重启定时器或通知已退出的 Agent。
    const revision = ++retrievalRevision;
    const isCurrent = () => revision === retrievalRevision && !!syncContextRetrievalProvidersFn;
    void resolveContextRetrievalSyncPayload().then(async (resolved) => {
      if (!isCurrent()) return;
      const netOpts = { fetch: hostApiNetworkTransport.fetch };
      contextService.updateRetrievalConfig({
        contextualSummariesEnabled: resolved.embeddingSettings?.contextualSummaries !== false,
        embeddingProvider: createHttpEmbeddingProvider(
          resolved.embeddingSettings,
          resolved.embeddingKey,
          netOpts,
        ),
        rerankProvider: createHttpRerankProvider(
          resolved.rerankSettings,
          resolved.rerankKey,
          netOpts,
        ),
      });
      if (isCurrent()) await zcodeAgentService.syncContextRetrievalConfig?.();
    }).catch((error: unknown) => {
      if (!isCurrent()) return;
      contextRetrievalLog.warn(undefined, "同步上下文检索配置失败", {
        error: error instanceof Error ? error.message : String(error),
      });
      if (retryOnFailure) {
        retrievalRetry = setTimeout(() => {
          if (isCurrent()) syncContextRetrievalProviders();
        }, 3_000);
      }
    });
  };
  syncContextRetrievalProvidersFn = syncContextRetrievalProviders;
  const stopContextEmbeddingSync = settingService.onDidUpdate((event) => {
    if (
      event.keys.includes("contextEmbedding") ||
      event.keys.includes("contextRerank") ||
      event.keys.includes("httpProxy") ||
      event.keys.includes("httpProxyNoProxy") ||
      event.keys.includes("httpProxyCaCertPath")
    ) {
      syncContextRetrievalProviders();
    }
  });
  // 反向执行，先封配置回调，再逐项退订、取消增强、释放索引；异常交给统一关闭屏障。
  execution.stopInputs.push(stopContextEmbeddingSync, () => {
    syncContextRetrievalProvidersFn = undefined;
    clearTimeout(retrievalRetry);
  });
  syncContextRetrievalProviders(true);

  // 进程内私有读取器以工厂返回的原对象作 WeakMap 键，不能用权限代理查找。
  const pluginUserOptionsReader: PluginUserOptionsReader | undefined = desktop?.windowAgentSurface
    ? {
        async readPluginUserOptions(params) {
          const reader = getInProcessPluginUserOptionsReader(openPrivateAgent());
          if (!reader) throw new Error("Plugin user options reader unavailable");
          return reader.readPluginUserOptions(params);
        },
      }
    : getInProcessPluginUserOptionsReader(rawAgentService);
  if (pluginUserOptionsReader) pluginUserOptionsReaders.set(services, pluginUserOptionsReader);

  // desktop-attached-remote 的组织态在远端 Host 库里，由远端自己的扫描器归档；本机不扫。
  if (surface) {
    // 修复原因（2026-12-27）：迁移扫描器时不能丢掉窗口的归档事实、设置变更补扫和 Bot 通知。
    // 只投到本窗 emitter；再次调用 send 会让 Main 重复扇出。
    const broadcast = surface.onBroadcast((message) =>
      receiveRootBroadcast?.({ data: { type: HostMessageTypes.Broadcast, message } }));
    execution.stopInputs.push(() => broadcast.dispose());
    const archived = surface.onArchived((task) =>
      zcodeTaskIndexSyncer.emitWorkspaceTaskListChanged(task, undefined, "task_archived"));
    execution.stopInputs.push(() => archived.dispose());
    execution.stopInputs.push(settingService.onDidUpdate(({ keys }) => {
      if (shouldRescanTaskAutoArchive(keys)) {
        void surface.scanArchive().catch((error) => createServiceLogger("task-auto-archive").warn(
          undefined, "自动归档补扫请求失败", { error: String(error) },
        ));
      }
    }));
  }
  function startAutoArchive(): void {
    execution.stopInputs.push(() => taskAutoArchiveScheduler.dispose());
    const stopSettingsRescan = settingService.onDidUpdate((event) => {
      if (shouldRescanTaskAutoArchive(event.keys)) {
        void taskAutoArchiveScheduler.scan().catch((error: unknown) => {
          createServiceLogger("task-auto-archive").warn(undefined, "自动归档补扫失败", error);
        });
      }
    });
    execution.stopInputs.push(stopSettingsRescan);
    // 先登记清理再交出回调；宿主同步关闭时，不得再启动定时器或接受迟到的补扫。
    root?.exposeArchiveScan(() => services.runWhileOpen(async () => { await taskAutoArchiveScheduler.scan(); }));
    if (services.lifecycle !== "open") throw new Error("fault.host.draining");
    taskAutoArchiveScheduler.start();
  }
  if (!root && !isDesktopAttachedRemote && !surface) startAutoArchive();
  services
    .register(IProviderSettingsService, providerRuntime.providerSettings)
    .register(IModelSelectionService, providerRuntime.modelSelection);
  if (isDesktopAttachedRemote || options.providerProvisioningTargetEnabled === true) {
    services.register(
      IProviderProvisioningTargetService,
      createProviderProvisioningTarget({
        providerRuntime,
        personalRepository: providerConfigRuntime.personalRepository,
        settingService,
        personalConfigFilePath: join(resolveAppConfigDir(), PERSONAL_PROVIDER_CONFIG_FILE_NAME),
        stateFilePath: join(resolveAppConfigDir(), "runtime", "provider", "provisioning.json"),
      }),
    );
  }
  if (desktop) {
    // 扩展网关和 Worker 反向请求共享同一控制面。已认领的 run 跨过关停也不能改投后继 Host。
    desktop.onAppControlServiceCreated({ service: appControlService, sourceServerId });
    execution.dispatchManualRun = (params) =>
      services.runWhileOpen(() => desktop.onAutomationManualRunRequested(params));
  }
  const log = createServiceLogger("provider-runtime");
  execution.providerStartup = providerRuntime.start().then(
    () => {
      // 服务退出可能与初始化交错；已释放的 Registry 不能再启动目录预热或刷新。
      if (serviceClosings.has(services)) return;
      const snapshot = providerRuntime.registryService.getSnapshot()!;
      log.info("Provider Registry 已就绪", {
        configRevision: snapshot.sourceRevisions.config,
        providerCount: snapshot.registry.providers.length,
      });
      // 目录预热：后台抓取，不阻塞启动。到达后补一次 Registry 刷新，
      // 把能力事实从「本地兜底」切到「外部权威」。失败时本地规则继续兜底。
      void externalModelCatalog
        .get()
        .then((catalog) =>
          catalog && !serviceClosings.has(services)
            ? providerRuntime.registryService.refresh("external-model-catalog")
            : undefined,
        )
        .catch((error: unknown) => {
          log.debug(undefined, "外部模型能力目录预热失败，继续使用本地规则", { error });
        });
    },
    (error: unknown) => {
      log.error("Provider 配置事实初始化失败", error);
    },
  );
}

function logServiceDisposalError(error: unknown): void {
  createServiceLogger("service-disposal").warn(undefined, "执行 Host 资源未完全释放", error);
}

export function disposeServiceResources(services: ServiceCollection): Promise<void> {
  const closing = beginServiceClosing(services, false);
  // exit 调用方可以不等待，但不能让随后加入的等待者拿到提前完成的空 Promise。
  void closing.catch(logServiceDisposalError);
  return closing;
}

export function disposeServiceResourcesAndWait(services: ServiceCollection): Promise<void> {
  return beginServiceClosing(services, true);
}

function beginServiceClosing(services: ServiceCollection, wait: boolean): Promise<void> {
  const existing = serviceClosings.get(services);
  if (existing) return existing;
  // 退订会同步回调，先登记本集合的关闭屏障，再撤销后台入口和关闭 Worker。
  const closing = Promise.withResolvers<void>();
  serviceClosings.set(services, closing.promise);
  const forget = hostExecutions.get(services)?.releaseServerStart;
  void closeServices(services, wait).finally(() => {
    services.markClosed();
    forget?.();
  }).then(() => {
    // 修复原因（2026-12-27）：集合封闭不代表旧 Worker 已释放。回收失败要保留
    // 本进程占位，不能让另一个组合在残留资源上重新装配。
    releaseLocalExecutionProcess(services);
    closing.resolve();
  }, closing.reject);
  return closing.promise;
}

async function closeServices(services: ServiceCollection, wait: boolean): Promise<void> {
  const pending = [services.beginClosing()];
  const execution = hostExecutions.get(services);
  if (execution) {
    execution.appControl = undefined;
    execution.dispatchManualRun = undefined;
    hostExecutions.delete(services);
  }
  pluginUserOptionsReaders.delete(services);
  providerProvisioningSources.delete(services);
  const errors: unknown[] = [];
  // 一项失败不能使其它 Worker、数据库和网络资源失去回收机会，最终仍向 Host 报告失败。
  function close(action: () => void | Promise<void>, onFailure?: () => void): void {
    const failed = (error: unknown) => {
      errors.push(error);
      onFailure?.();
    };
    try {
      const result = action();
      if (result) pending.push(result.catch(failed));
    } catch (error) {
      failed(error);
    }
  }
  for (const stop of execution?.stopInputs.reverse() ?? []) close(stop);
  const genUi = services.getOptional(IGenUiService) as (IGenUiService & { dispose?(): void }) | undefined;
  close(() => genUi?.dispose?.());
  const closeService = (service: unknown, onFailure?: () => void) => close(() => {
    if (wait && hasDisposeAllAndWait(service)) return service.disposeAllAndWait();
    if (hasDisposeAll(service)) return service.disposeAll();
    if (hasDisposeAllAndWait(service)) return service.disposeAllAndWait();
  }, onFailure);
  closeService(services.getOptional(IBotsService));
  // Bot 取消上传会异步回调 Task；频道调用也可能刚进服务尚未登记资源。先封入口并等它们收尾。
  if (wait) await Promise.all(pending.splice(0));
  let taskFailed = false;
  if (execution?.tasks) {
    // Task adapter 已按 syncer → Bot scope → Agent → TaskIndexRepo 的顺序释放。
    // 不能再从 RPC 集合先关一次 Agent，否则会抢在订阅释放前杀掉 Worker。
    closeService(execution.tasks, () => { taskFailed = true; });
    if (wait) await Promise.all(pending.splice(0));
    // syncer 或 Bot scope 退订抛错会中断 Task 的释放链；已经交到 Agent 的失败则不可重试。
    if (taskFailed && execution.agent) closeService(execution.agent);
  } else {
    // 装配失败尚未移交给 Task，或调用方只注册了独立服务。
    close(() => execution?.syncer?.disposeAll());
    closeService(services.getOptional(IZCodeTaskService));
    closeService(execution?.agent ?? services.getOptional(IZCodeAgentService));
  }
  // 索引退出仍会撤销文件监听，不能在它或 Worker 排空前拆掉依赖。exit 则须同步发起全部操作。
  if (wait) await Promise.all(pending.splice(0));
  closeService(services.getOptional(ITerminalService));
  closeService(services.getOptional(IZCodeSessionService));
  closeService(services.getOptional(IFileWatcherService));
  closeService(services.getOptional(ISubagentsService));
  // 其它服务失败不表示 Task 未归还共享句柄，不能据此重复关库。
  if (execution && (!execution.tasks || taskFailed)) close(() => execution.taskIndexRepo.close());
  const opening = execution?.openingRootDatabase;
  if (!wait && execution && opening) {
    // 修复原因（2026-12-27）：exit 不能等 mkdir，Task 同步关库时句柄可能尚未创建。
    // 只接回原请求晚开的句柄；开库错误由 start 报告，不能为清理再调用一次开库入口。
    close(() => opening.then((database) => {
      if (database.isOpen) execution.taskIndexRepo.close({ throwOnError: true });
    }, () => undefined));
  }
  close(() => managedCuaHelperHosts.get(services)?.stop());
  managedCuaHelperHosts.delete(services);
  close(() => execution?.providerStartup);
  if (wait) await Promise.all(pending.splice(0));
  for (const dispose of execution?.releaseProviders.reverse() ?? []) close(dispose);
  const transport = managedHostApiNetworkTransports.get(services);
  close(() => wait ? transport?.disposeAndWait() : transport?.dispose());
  managedHostApiNetworkTransports.delete(services);
  await Promise.all(pending);
  if (errors.length) throw new AggregateError(errors, "Execution Host resource cleanup failed");
}

/** 所有应用入口在开放 RPC / 调度器前等待；失败不启动业务写者。 */
export async function initializeApplicationStorage(): Promise<void> {
  const { prepareTasksIndexStorage } = await import("#src/project-storage/startup.js");
  await prepareTasksIndexStorage(getTasksDatabasePath(), () => {});
}

export {
  bindRemoteProjectIdentities,
  createRemoteIdentityRegistrationCache,
} from "#src/project/index.js";

interface ServerHostServicesOptions {
  topicResourceRelayChannel?: NonNullable<
    Parameters<typeof createLocalServices>[0]
  >["topicResourceRelayChannel"];
  sourceServerId: string;
  zcodeBuiltinProviderConfigFilePath: string;
  providerProvisioningTargetEnabled?: boolean;
  credentialCipherProvider?: CredentialCipher;
  /** 正在进行的受管 worktree 操作（docs/git/worktree.md §6.4）：Core 列入运行中任务清单。 */
  worktreeActivityReporter?: NonNullable<
    Parameters<typeof createLocalServices>[0]
  >["worktreeActivityReporter"];
}

interface ServerHostServices {
  services: ServiceCollection;
  workspaceIdentityMapper: SourceServerWorkspaceIdentityMapper;
}

interface ServerHostStart {
  options: ServerHostServicesOptions;
  credentialsPath: string;
  promise: Promise<ServerHostServices>;
  services?: ServiceCollection;
}

// 仅合并同一独立 Server 进程内的重复装配，不接收 Desktop 窗口，也不裁决跨进程执行权。
const serverStarts = new Map<string, ServerHostStart>();

export function createServerHostServices(options: ServerHostServicesOptions): Promise<ServerHostServices> {
  let projectStorageHostId: string | null;
  try {
    projectStorageHostId = remoteHostIdFromWorkspaceIdentity(
      buildServerRemoteWorkspaceIdentity({ serverId: options.sourceServerId, workspacePath: "/" }),
    );
  } catch (error) {
    return Promise.reject(error);
  }
  if (!projectStorageHostId) return Promise.reject(new Error("Invalid Source Server storage identity"));
  const databasePath = getTasksDatabasePath();
  const credentialsPath = getCredentialsFilePath();
  const key = JSON.stringify([databasePath, projectStorageHostId]);
  const current = serverStarts.get(key);
  if (current) {
    if (current.services && current.services.lifecycle !== "open") {
      return Promise.reject(new Error("fault.host.draining"));
    }
    // 同一持库端不能因配置冲突另起 Worker，也不能把既有回查线路借给不同的入口。
    const previous = current.options;
    if (
      current.credentialsPath !== credentialsPath ||
      previous.zcodeBuiltinProviderConfigFilePath !== options.zcodeBuiltinProviderConfigFilePath ||
      (previous.providerProvisioningTargetEnabled ?? false) !== (options.providerProvisioningTargetEnabled ?? false) ||
      previous.credentialCipherProvider !== options.credentialCipherProvider ||
      previous.topicResourceRelayChannel !== options.topicResourceRelayChannel ||
      previous.worktreeActivityReporter !== options.worktreeActivityReporter
    ) {
      return Promise.reject(new Error("Conflicting Source Server execution bindings"));
    }
    return current.promise;
  }

  // 在凭据、设备标识和迁移的第一个 await 前占位，重入也只能拿到同一个 Promise。
  const flight = Promise.withResolvers<ServerHostServices>();
  const start: ServerHostStart = {
    // 仅保留 Server 合同内的字段，不能把调用方对象附带的可变窗口能力一起缓存。
    options: {
      sourceServerId: options.sourceServerId,
      zcodeBuiltinProviderConfigFilePath: options.zcodeBuiltinProviderConfigFilePath,
      providerProvisioningTargetEnabled: options.providerProvisioningTargetEnabled,
      credentialCipherProvider: options.credentialCipherProvider,
      topicResourceRelayChannel: options.topicResourceRelayChannel,
      worktreeActivityReporter: options.worktreeActivityReporter,
    },
    credentialsPath,
    promise: flight.promise,
  };
  serverStarts.set(key, start);
  const forget = () => {
    if (serverStarts.get(key) === start) serverStarts.delete(key);
  };
  void assembleServerHostServices(start, projectStorageHostId, databasePath, forget).then(
    flight.resolve,
    (error: unknown) => {
      forget();
      flight.reject(error);
    },
  );
  return flight.promise;
}

async function assembleServerHostServices(
  start: ServerHostStart,
  projectStorageHostId: string,
  databasePath: string,
  forget: () => void,
): Promise<ServerHostServices> {
  const { options, credentialsPath } = start;
  // 无桌面环境不能等到首次登录或 Provisioning 才发现系统库缺失。
  const credentialCipherProvider =
    options.credentialCipherProvider ?? (await createServerCredentialCipher({ filePath: credentialsPath }));
  // Bug 原因：billing/balance 把 X-Device-Mid 当必填，而独立 Server 主机没有 Desktop main 写设备身份，
  // buildZCodeSourceHeaders() 又只读不生成。原修复只放在旧 stdio entry，SSH/WSL/Docker 的 Core 与
  // Ensure local deviceMid is persisted before registering services.
  // 收口到本装配，所有独立 Server 入口在创建 services 前得到本机自己的 deviceMid；失败只告警、不阻断启动、不伪造 ID。
  await ensureTelemetryDeviceMid().catch((error: unknown) => {
    createServiceLogger("server-host").warn(
      undefined,
      "deviceMid 初始化失败，ZCode endpoint 请求将不带 X-Device-Mid:",
      error instanceof Error ? error.message : String(error),
    );
  });
  // 异步准备期间数据根若已换代，不允许旧启动把服务挂到新的持库端。
  const assertCurrentEnvironment = () => {
    if (databasePath !== getTasksDatabasePath() || credentialsPath !== getCredentialsFilePath()) {
      throw new Error("Source Server environment changed during initialization");
    }
  };
  assertCurrentEnvironment();
  await initializeApplicationStorage();
  assertCurrentEnvironment();
  const workspaceIdentityMapper = new SourceServerWorkspaceIdentityMapper();
  const sourceServerWorkspaceService = createSourceServerWorkspaceService({
    defaultWorkspaceIdentity: (workspacePath) =>
      buildServerRemoteWorkspaceIdentity({ serverId: options.sourceServerId, workspacePath }),
    onResolved: ({ workspacePath, canonicalWorkspaceKey }) => {
      workspaceIdentityMapper.register({
        stableIdentity: buildServerRemoteWorkspaceIdentity({
          serverId: options.sourceServerId,
          workspacePath,
        }),
        canonicalIdentity: canonicalWorkspaceKey,
      });
    },
  });
  try {
    const services = createLocalServices({
      credentialCipherProvider,
      zcodeBuiltinProviderConfigFilePath: options.zcodeBuiltinProviderConfigFilePath,
      providerProvisioningTargetEnabled: options.providerProvisioningTargetEnabled,
      serviceAuthorityMode: "standalone-server",
      topicResourceRelayChannel: options.topicResourceRelayChannel,
      projectStorageHostId,
      sourceServerWorkspaceService,
      ...(options.worktreeActivityReporter
        ? { worktreeActivityReporter: options.worktreeActivityReporter }
        : {}),
    });
    start.services = services;
    hostExecutions.get(services)!.releaseServerStart = forget;
    return { services, workspaceIdentityMapper };
  } catch (error) {
    // 独立 Server 没有窗口组合根；同样等工厂排空后再把初始化失败交给入口。
    if (!(error instanceof LocalServiceAssemblyError)) throw error;
    try {
      await error.cleanup;
    } catch (cleanupError) {
      throw new AggregateError([error.cause, cleanupError], "Server initialization and cleanup failed");
    }
    throw error.cause;
  }
}

export { localRuntimeNetworkCapture } from "./zcode-agent/localRuntimeNetworkCapture.js";

/** 只下发可打印 ASCII 的界面语言；缺失时不写该键，Agent 回落自身 Intl。 */
function buildAgentClientLanguageEnv(locale: string | undefined): Record<string, string> {
  const value = locale?.trim();
  return value && /^[\x20-\x7e]+$/.test(value) ? { [ZCODE_CLIENT_LANGUAGE_ENV]: value } : {};
}

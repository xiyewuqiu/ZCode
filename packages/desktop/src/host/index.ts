import { normalizeRemoteConnectionError, sanitizeRemoteConnectionLog } from "@zcode/shared";
import { createCredentialCipherBridge } from "@zcode/shared/credential-security";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
/* eslint-disable max-lines -- Host 入口集中编排 local/remote service wiring，本次退出保护需要在同一处桥接 host 上报。 */
/* eslint-disable max-lines -- host process 入口集中维护 local/remote 初始化和资源回收，realtime bridge 接入后先保持同文件收口。 */
/**
 * 本机执行 Host 持有 Server Core 的服务集合、Worker 与远端连接注册表。
 * Main 仅初始化一次；首个窗口、重挂窗口和手机都是可独立丢弃的 MessagePort。
 * 端口消失只撤销该连接，不能代替 Host 空闲确认或显式退出。
 */
import { executionBackgroundRoute, executionRootArg, executionSurfaceArg, localExecutionInit, type LocalExecutionInit } from "#src/local-execution/contract.js";
import {
  createExecutionNativeBridge, createExecutionWindowChannel, createLocalExecutionSurface,
  createExecutionResourceChannel, createWindowExecutionResources, createExecutionBotRuntime, executionBotChannel,
  executionNativeChannel, type ExecutionPage,
} from "./localExecutionSurface.js";
import { createHostDatabaseStartup } from "./database-startup/hostDatabaseStartup.js";
import { createHostNetworkCapture } from "./hostNetworkCapture.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { createPluginSandboxRegistrationBridge } from "./pluginSandbox/index.js";
import { createWindowTopicResourceRelay } from "./windowTopicResourceRelay.js";
import {
  MessagePortProtocol,
  ChannelClient,
  ChannelServer,
  Emitter,
  type IDisposable,
  LoggingChannelServer,
} from "@zcode/rpc";
import { createBrowserControlMainBridge } from "./browserControlMainBridge.js";
import {
  createAppControlNavigationBridge,
  createAppControlDiscoverySourceResolver,
  appNavigationResultMessageSchema,
} from "#src/app-control-navigation/host.js";
import { materializeBrowserRecordingArtifact } from "./browserRecordingArtifactMaterializer.js";
import { mainToExtensionWindowMessageSchema } from "@zcode/shared/extension-host";
import {
  ServiceCollection,
  IBotsService,
  ICredentialService,
  IFileService,
  IMediaPreviewService,
  IRemoteProjectService,
  type ProjectTaskRef,
  type RemoteProjectHost,
  IProjectService,
  ITaskGroupService,
  IBroadcastService,
  IModelSelectionService,
  ISettingService,
  ISourceServerManagementService,
  ITerminalService,
  IDeviceSyncStateService,
  IProviderProvisioningStatusService,
  IExtensionsService,
  IExtensionViewsService,
  IExtensionGrantsService,
  IPluginManagementService,
  IWindowControllerService,
  IManagedWorktreeService,
  IPromptAttachmentTransferService,
  IZCodeAgentService,
  IZCodeTaskService,
  IZCodeSessionService,
  ICuaPipSessionService,
  type IServiceAccessor,
  type ZCodeAgentV4ClientMode,
} from "@zcode/services";
import {
  createZCodeAgentConnectionScope,
  collectServiceMemoryDiagnostics,
  createWebRemoteProjectTreeActivityBridge,
  createLocalServices,
  createLocalRuntimeComposition,
  initializeApplicationStorage,
  type LocalRuntimeComposition,
  probeAgentHostIdle,
  createProjectWorkspaceNavigation,
  createRemoteProjectConnectionAdmission,
  releaseRemoteProjectProfileHost,
  findRemoteProjectHostIdForProfile,
  updateRemoteProjectHostServer,
  remoteProjectHostIdForProfile,
  remoteProjectHostIdForTarget,
  prepareRemoteServerConnection,
  bindRemoteProjectIdentities,
  createRemoteIdentityRegistrationCache,
  disposeServiceResources,
  disposeServiceResourcesAndWait,
  AutomationRepo,
  createServiceLogger,
  createHostApiNetworkTransport,
  createSettingServiceWithMigrations,
  createDeviceSyncStateService,
  createHostProviderProvisioningStatus,
  createManagedWorktreeRouter,
  createWindowHostExtensions,
  getPluginUserOptionsReader,
  type AppControlServiceHandle,
  type ManagedWorktreeRouter,
  type WindowHostExtensions,
  getAppConfigDir,
  getZCodeDataRootDir,
  type BotProjectConnection,
  type HostApiNetworkTransport,
} from "@zcode/services/node";
import { createHostResourceUsageResponder } from "./hostResourceUsage.js";
import {
  CREDENTIAL_KEY_SHARE_UNAVAILABLE_ERROR_CODE,
  DATA_BASE_DIR_FORBIDDEN_WINDOWS_INSTALL_DIR_ERROR_CODE,
  getDataBaseDirMigrationErrorCode,
  dataBaseDirRecoveryReplySchema,
  isDataBaseDirForbiddenWindowsInstallDirError,
  HostMessageTypes,
  HostResponseTypes,
  formatLogPrefix,
  formatZCodeHostProcessName,
  formatZodError,
  buildRemoteWorkspaceIdentity,
  buildServerRemoteWorkspaceIdentity,
  remoteHostIdFromWorkspaceIdentity,
  buildRemoteEnvironmentKey,
  isRemoteWorkspaceIdentity,
  parseRemoteWorkspaceIdentity,
  buildRemoteHostWorkspaceIdentity,
  resolveWorkspaceKey,
  REMOTE_BIND_CANCELED_ERROR_CODE,
  REMOTE_WORKSPACE_BIND_SESSION_MISSING_ERROR_CODE,
  formatModelPickerValue,
  type ZCodePromptAttachment,
  type ZCodeStreamEvent,
  type ZCodeTaskMeta,
  type TaskStreamMirrorableEvent,
  type TraceId,
  type ZCodeTaskMode,
  type WindowHostAttachmentScope,
  parseAutomationRunId,
  type ZCodeAutomation,
  type ZCodeAutomationRun,
  type ZCodeAutomationRunOutcome,
  type ModelSelection,
} from "@zcode/shared";
import {
  closeUnclaimedPorts,
  parseHostIncomingMessageEvent,
  rejectUnavailableAttachedServicePort,
} from "./hostMessagePortGuard.js";
// remote backend 相关模块延迟加载：ssh2 的 CJS 依赖链（asn1 等）在 asar 打包后路径断裂，
// 静态 import 会导致 local 模式的 host process 也崩溃。
// 改为动态 import，仅 remote 模式时才加载。
import type { IRemoteBackend } from "@zcode/server/remote";
import type { BrowserBackendDescriptor, Locale, RemoteTarget } from "@zcode/shared";
import { wrapElectronPort } from "./electronPort.js";
import { createTaskRealtimeBridgeForHostInit } from "./taskRealtimeBridge.js";
import { residentExecutionControlSchema, type ResidentExecutionControl } from "@zcode/shared/session-resident";
import { createSessionResidentBridge } from "./sessionResidentBridge.js";
import {
  createResidentExecutionClient,
  createResidentExecutionServer,
  createSessionResidentAgentService,
  detachSessionResidentAgentService,
} from "./sessionResidentAgentService.js";
import { resolveRpcLogLevel } from "./rpcLogLevel.js";
import { createHostWorkspaceTaskTracker } from "./hostWorkspaceTaskTracker.js";
import {
  createRemoteMediaPreviewProxy,
  type RemoteMediaPreviewProxy,
} from "./remoteMediaPreviewProxy.js";
import { watchCronRunBotDelivery } from "./cronBotDelivery.js";
import { createHostRemoteWorkspaceProxyState } from "./hostRemoteWorkspaceProxyState.js";
import {
  createServerRemoteWorkspaceServiceCollection,
  resolveServerProjectService,
} from "./remoteWorkspaceServiceCollection.js";
import { getRemoteProviderProvisioningExecutor } from "./remoteProviderProvisioningService.js";
import {
  createSourceSettingsServiceCollection,
  shouldDetachSourceSettingsAttachment,
} from "./sourceSettingsServiceCollection.js";
import { shouldReportHostConsoleError, stringifyHostLogArg } from "./hostLog.js";
import { flushHostE2ECoverage } from "./e2eCoverage.js";
import { runHostShutdownPhases, type HostShutdownResult } from "./hostShutdownPhases.js";
import { initializeHostApiNetworkTransportOwner } from "./hostInitialization.js";
import { createHostUncaughtExceptionHandler } from "./hostUncaughtExceptionGuard.js";
import {
  recordCronRunOutcomeBestEffort,
  startManualClaimHeartbeat,
  settleCronRunTerminalOutcome,
  settleManualDispatchFailureBestEffort,
} from "./cronRunLifecycle.js";
import { connectServerRemote, type ServerRemoteConnection } from "./serverRemoteConnection.js";
import { bindBotGroupTaskScope } from "./botGroupTaskScope.js";
import { createWindowHostAttachmentRegistry } from "./windowHostAttachmentRegistry.js";
import {
  exposeWindowHostAttachmentServices,
  createWindowHostTerminalOwners,
  createTerminalScope,
} from "./windowHostAttachmentRpcPolicy.js";
import {
  createWindowRemoteConnectionRegistry,
  type WindowRemoteConnectionCloseEvent,
  type WindowRemoteConnectionHandle,
} from "./windowRemoteConnectionRegistry.js";
import { pushDynamicWorkflowUserModeToRemoteHosts } from "./remoteDynamicWorkflowUserMode.js";
import { connectDesktopSourceServer } from "./connectDesktopSourceServer.js";
import { prepareRemoteWorkspaceIdentity } from "./remoteWorkspacePreparation.js";
import { createWindowHostControllerRuntime } from "./windowHostControllerService.js";
import { resolveBotRemoteWorkspace } from "./botRemoteWorkspaceResolver.js";
import { SourceServerDirectory } from "./sourceServerDirectory.js";
import { connectSourceServerTarget } from "./connectSourceServerTarget.js";
import {
  SourceServerConnectionManager,
  SourceServerInstallRequiredError,
  SourceServerUpgradeRequiredError,
} from "./sourceServerConnectionManager.js";
import { createSourceServerRecoveryCloseEvent } from "./sourceServerRecoveryPolicy.js";
import { runStartupReconnectBatch } from "./sourceServerStartupReconnect.js";
import {
  createSourceServerManagementService,
  type SourceServerManagementService,
} from "./sourceServerManagementService.js";
import { resolveSourceServerReleaseAsset } from "./sourceServerReleaseResolver.js";
import { resolveAutomationSubmissionModelSelection } from "./automationModelSelection.js";
import { createRemoteConnectionProgressContext } from "@zcode/server/remote/remoteConnectionProgressContext.js";
import {
  createRemotePromptAttachmentTransferService,
  type RemotePromptAttachmentTransferService,
} from "./promptAttachmentTransferService.js";
import { startHostMemoryDiagnosticsLog } from "./hostMemoryDiagnosticsLog.js";
type HostRemoteConnection = ServerRemoteConnection;
interface HostRemoteConnectionCapabilities {
  promptAttachmentTransferFactory?: (
    scope: Extract<WindowHostAttachmentScope, { kind: "remote" }>,
  ) => RemotePromptAttachmentTransferService;
  browserRecordingUploader?: Pick<IRemoteBackend, "upload">;
  remoteMediaPreviewFactory?: (
    scope: Extract<WindowHostAttachmentScope, { kind: "remote" }>,
  ) => RemoteMediaPreviewProxy;
  sourceServerId?: string;
  persistentSourceConnection?: boolean;
  /** underlying 服务实例标识，创建 logical wrapper 不代表物理连接换代。 */
  physicalOwner?: () => object;
  /** 当前物理连接的项目能力；只读发现不接受旧 Server 的兼容项目代理。 */
  readonly virtualProjects?: boolean;
  profileId?: string;
  recordWorkspaceOpen?: (input: {
    workspacePath: string;
    workspaceIdentity: string;
    workspacePurpose?: import("@zcode/shared").WorkspacePurpose;
    routeWorkspaceIdentity?: string;
    signal?: AbortSignal;
  }) => Promise<void>;
  bindWorkspaceIdentity?: (input: {
    workspacePath: string;
    stableWorkspaceIdentity: string;
    routeWorkspaceIdentity?: string;
    signal?: AbortSignal;
  }) => Promise<void>;
}

let activeRemoteMediaRequests = 0;
const hostRemoteMediaRequestLimiter = {
  tryAcquire: () => {
    if (activeRemoteMediaRequests >= 4) return false;
    activeRemoteMediaRequests += 1;
    return true;
  },
  release: () => {
    activeRemoteMediaRequests = Math.max(0, activeRemoteMediaRequests - 1);
  },
  getState: () => ({ active: activeRemoteMediaRequests, limit: 4 }),
};
const remoteMediaRangePreviewEnabled =
  process.env["ZCODE_REMOTE_MEDIA_RANGE_PREVIEW_ENABLED"] !== "0";

type RemoteAssetDirs = import("./windowRemoteConnectionRegistry.js").WindowRemoteAssetDirs;

const { parentPort } = process;
// fork 角色由 Main 确定，不能从用户环境或窗口发来的消息推断。
const executionRoot = process.argv.includes(executionRootArg);
const executionSurface = process.argv.includes(executionSurfaceArg);
if (executionRoot && executionSurface) throw new Error("Invalid local execution role");
const rootMessages = new Set<string>([
  HostMessageTypes.InitLocal, HostMessageTypes.Dispose, HostMessageTypes.ApplicationLocaleChanged,
  HostMessageTypes.ReplyLanguageChanged, HostMessageTypes.ResourceUsageSnapshotRequest,
  HostMessageTypes.ResourceUsageSnapshotCancel, HostMessageTypes.NetworkCapture,
]);
const credentialCipherBridge = createCredentialCipherBridge((request) => {
  if (!parentPort) throw new Error("parentPort unavailable");
  parentPort.postMessage({ type: HostResponseTypes.CredentialCipherRequest, ...request });
});
const hostNetworkCapture = createHostNetworkCapture(parentPort);

// 进程检索体验优化：host 由 utilityProcess 拉起时外壳仍是 Electron Helper，
// 这里根据 main 传入的窗口 label 补一层稳定的 zcode-* title，方便系统进程列表过滤。
process.title = formatZCodeHostProcessName(process.env["ZCODE_PROCESS_LABEL"]);

type HostLogLevel = "info" | "warn" | "error";

interface PendingLocalMediaPreviewPathAuthorization {
  renderer: () => boolean;
  resolve: (path: string) => void;
  reject: (error: Error) => void;
}

const pendingLocalMediaPreviewPathAuthorizations = new Map<
  string,
  PendingLocalMediaPreviewPathAuthorization
>();

function authorizeLocalMediaPreviewPath(path: string): Promise<string> {
  if (!parentPort) {
    return Promise.reject(new Error("parentPort unavailable"));
  }
  const renderer = currentNativeRenderer();
  if (!renderer) return Promise.reject(new Error("Local media renderer is unavailable"));
  const requestId = randomUUID();
  return new Promise<string>((resolve, reject) => {
    pendingLocalMediaPreviewPathAuthorizations.set(requestId, { renderer, resolve, reject });
    try {
      parentPort.postMessage({
        type: HostResponseTypes.LocalMediaPreviewPathAuthorizeRequest,
        requestId,
        path,
      });
    } catch (error) {
      pendingLocalMediaPreviewPathAuthorizations.delete(requestId);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

interface PendingCredentialKeyShare {
  resolve: () => void;
  reject: (error: Error) => void;
}

const pendingCredentialKeyShares = new Map<string, PendingCredentialKeyShare>();

/**
 * 数据存储路径切换复制完成后，请求 Main 把当前系统密钥登记到目标数据根。
 * 只有 Main 访问系统库；失败时 reject，由设置服务中止切换（见系统安全存储规格）。
 */
function shareCredentialKeyWithDataRoot(targetBaseDir: string): Promise<void> {
  if (!parentPort) {
    return Promise.reject(new Error("parentPort unavailable"));
  }
  const requestId = randomUUID();
  return new Promise<void>((resolve, reject) => {
    pendingCredentialKeyShares.set(requestId, { resolve, reject });
    try {
      parentPort.postMessage({
        type: HostResponseTypes.CredentialKeyShareRequest,
        requestId,
        targetBaseDir,
      });
    } catch (error) {
      pendingCredentialKeyShares.delete(requestId);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

// 数据同步页「模型提供商」分类读取 / 重试 Main 协调器的 Provisioning lane（只在本机 Host）。
const hostProviderProvisioningStatus = createHostProviderProvisioningStatus((message) => {
  if (!parentPort) throw new Error("parentPort unavailable");
  parentPort.postMessage(message);
});

// Main 的原生请求没有 attachment 路由字段。只认唯一已发布的桌面 base；异步转调
// 有端口身份时必须还是同一物理端口，不能在旧页关闭后改借后继窗口。
function currentNativeRenderer(): (() => boolean) | undefined {
  if (hasDisposedHostResources || hostIdleProbe) return;
  const renderer = windowHostAttachmentRegistry.currentRenderer();
  const caller = attachmentContext.getStore();
  if (caller && (!caller.localDesktop || caller.isCurrent !== renderer)) return;
  return renderer?.() ? renderer : undefined;
}

let browserBackendIdentity: { id: string; generation: number } | undefined;
let browserExtensionBackends: BrowserBackendDescriptor[] = [];
const createRendererBrowser = (renderer: () => boolean) => createBrowserControlMainBridge({
  getBackendIdentity: () => browserBackendIdentity,
  getExtensionBackends: () => browserExtensionBackends,
  getDefaultBrowser: async () =>
    (await activeServices?.get(ISettingService).get())?.browserUseDefaultBrowser,
  postToMain: (message) => {
    if (!parentPort || currentNativeRenderer() !== renderer) throw new Error("Browser renderer unavailable");
    parentPort.postMessage(message);
  },
  materializeRecording: (input) => {
    if (currentNativeRenderer() !== renderer) throw new Error("Browser renderer changed");
    let remoteBackend: Pick<IRemoteBackend, "upload"> | undefined;
    if (input.remoteSessionId) {
      const workspaceIdentity = input.workspaceIdentity;
      if (!workspaceIdentity?.trim()) {
        throw new Error("remote Browser recording materialization requires workspaceIdentity");
      }
      // Window Host 重构后同一进程可同时持有多个远端连接，旧的进程级
      // remoteConnection 会串 session。必须用完整 scope 从 registry 的权威 entry 取 uploader。
      remoteBackend = windowRemoteConnectionRegistry.resolveScopedCapabilities({
        kind: "remote",
        remoteSessionId: input.remoteSessionId,
        workspacePath: input.workspacePath,
        workspaceIdentity,
      })?.browserRecordingUploader;
      if (!remoteBackend) {
        throw new Error(
          "Source Server browser recording transfer requires the remote resource transaction path",
        );
      }
    }
    return materializeBrowserRecordingArtifact({
      ...input,
      ...(remoteBackend ? { remoteBackend } : {}),
    });
  },
});

function createRendererBindings(renderer: () => boolean, agent: IZCodeAgentService, executionId?: number) {
  const prefix = `${randomUUID()}:`;
  const browser = createRendererBrowser(renderer);
  const sandbox = createPluginSandboxRegistrationBridge({
    send: (message) => parentPort.postMessage(message),
  });
  const navigation = createAppControlNavigationBridge({
    post: (message) => parentPort.postMessage(message),
  });
  return { renderer, agent, executionId, prefix, browser, sandbox, navigation };
}

const rendererBindings = new Map<() => boolean, ReturnType<typeof createRendererBindings>>();

function releaseRendererBindings(renderer: () => boolean): void {
  const bindings = rendererBindings.get(renderer);
  if (!bindings) return;
  rendererBindings.delete(renderer);
  for (const [id, entry] of pendingLocalMediaPreviewPathAuthorizations) {
    if (entry.renderer !== renderer) continue;
    pendingLocalMediaPreviewPathAuthorizations.delete(id);
    entry.reject(new Error("Local media renderer closed"));
  }
  for (const pending of pendingServicePorts.values()) {
    if (pending.renderer === renderer) cancelStagedPort(pending.attachmentId);
  }
  bindings.navigation.dispose();
  bindings.sandbox.dispose();
  bindings.browser.dispose();
}

function nativeBindings() {
  const renderer = currentNativeRenderer();
  return renderer && rendererBindings.get(renderer);
}

const registerPluginSandbox: ReturnType<typeof createPluginSandboxRegistrationBridge>["register"] =
  (input) => runHostRequest(async () => {
    const page = nativeBindings();
    if (!page) throw new Error("Plugin sandbox renderer unavailable");
    const handle = await page.sandbox.register(input);
    if (nativeBindings() !== page) throw new Error("Plugin sandbox renderer changed");
    return handle;
  });

// Worker 反向请求不保证继承原 RPC 的异步上下文。只有本窗口自己的会话 grant 才可
// 使用本页浏览器；其他窗口的执行不能因共用 Worker 就借用此处唯一的原生端口。
function ownsBrowserSession(input: {
  sessionId: string; workspacePath?: string; workspaceIdentity?: string; remoteSessionId?: string;
}): boolean {
  if (input.remoteSessionId) return false; // 本机 Worker 的反向请求不能自报远端身份借用本窗。
  return !!input.workspacePath && !!sessionResidentBridge.localOwner({
    workspacePath: input.workspacePath, workspaceIdentity: input.workspaceIdentity,
  }, input.sessionId);
}

const browserControlExecutor = {
  async list(input: Parameters<typeof ownsBrowserSession>[0] & { clientMode: ZCodeAgentV4ClientMode }, fromRoot = false) {
    const page = nativeBindings();
    const allowed = () => fromRoot || ownsBrowserSession(input);
    if (!page || input.clientMode !== "desktop-continuous" || !allowed()) return [];
    const result = await runHostRequest(() => page.browser.list());
    return nativeBindings() === page && allowed() ? result : [];
  },
  async execute(
    input: Parameters<ReturnType<typeof createRendererBrowser>["execute"]>[0],
    origin: "worker" | "controller-cleanup" | "execution-root" = "worker",
  ) {
    // Controller 根据归档事实清页面时，原会话可能已经删除；它不是 Worker 反向调用。
    const allowed = () => origin === "controller-cleanup" ? input.command.method === "closeSession" :
      origin === "execution-root" || ownsBrowserSession(input);
    const page = nativeBindings();
    const unavailable = {
      ok: false as const, elapsedMs: 0,
      error: { code: "backend_unavailable" as const, message: "Browser renderer unavailable" },
    };
    if (!page || (input.clientMode && input.clientMode !== "desktop-continuous") || !allowed()) {
      return unavailable;
    }
    // 调用方的 requestId 允许跨页复用。按原页面划分回执和取消号，旧回包不能命中新请求。
    const result = await runHostRequest(() => page.browser.execute({
      ...input,
      requestId: page.prefix + (input.requestId ?? randomUUID()),
      command: input.command.method === "cancelRequest"
        ? { ...input.command, requestId: page.prefix + input.command.requestId }
        : input.command,
    }));
    return nativeBindings() === page && allowed() ? result : unavailable;
  },
};

// 服务持有稳定的转调入口，但请求表、回包与取消归原物理端口。导航及沙盒由各自 UUID 关联。
const appControlNavigation: ReturnType<typeof createAppControlNavigationBridge> = {
  async openSession(input) {
    const page = nativeBindings();
    if (!page) return { status: "unavailable", reason: "stale-connection" };
    const result = await runHostRequest(() => page.navigation.openSession(input));
    return nativeBindings() === page ? result : { status: "unavailable", reason: "stale-connection" };
  },
  receive: (message) => nativeBindings()?.navigation.receive(message),
  dispose() {
    for (const page of rendererBindings.values()) page.navigation.dispose();
  },
};

const pluginSandboxRegistrationBridge: ReturnType<typeof createPluginSandboxRegistrationBridge> = {
  register: registerPluginSandbox,
  accept: (result) => nativeBindings()?.sandbox.accept(result),
  dispose() {
    for (const renderer of rendererBindings.keys()) releaseRendererBindings(renderer);
  },
};

const browserControlMainBridge = {
  ...browserControlExecutor,
  async handleResult(message: Parameters<ReturnType<typeof createRendererBrowser>["handleResult"]>[0]) {
    const page = nativeBindings();
    if (page && message.requestId.startsWith(page.prefix)) await page.browser.handleResult(message);
  },
};

function reportHostLog(level: HostLogLevel, args: unknown[]): void {
  if (!parentPort) {
    return;
  }

  try {
    parentPort.postMessage({
      type: HostResponseTypes.Log,
      level,
      source: "host",
      message: args.map((arg) => stringifyHostLogArg(arg)).join(" "),
    });
  } catch {
    // 日志上报失败不应影响 host 主流程。
  }
}

const rawConsole = {
  log: console.log.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
};

const remoteConnectionProgressContext = createRemoteConnectionProgressContext({
  emit: ({ requestId, level, args }) => {
    if (!parentPort) {
      return;
    }
    try {
      parentPort.postMessage({
        type: HostResponseTypes.RemoteWorkspaceConnectionLog,
        requestId,
        level,
        message: args.map((arg) => stringifyHostLogArg(arg)).join(" "),
      });
    } catch {
      // 连接进度上报失败不应中断 SSH/WSL/Docker 的真实连接流程。
    }
  },
});

function writeHostLog(level: HostLogLevel, ...args: unknown[]): void {
  const prefix = formatLogPrefix("zcode-host", process.pid);
  const consoleFn =
    level === "error" ? rawConsole.error : level === "warn" ? rawConsole.warn : rawConsole.log;
  consoleFn(prefix, ...args);
  reportHostLog(level, [prefix, ...args]);
}

const logger = {
  info: (...args: unknown[]) => writeHostLog("info", ...args),
  warn: (...args: unknown[]) => writeHostLog("warn", ...args),
  error: (...args: unknown[]) => writeHostLog("error", ...args),
};

const cronAutomationRepo = new AutomationRepo();
type CronDispatchTarget = { taskId: string; sessionId: string };

/** 不能证明未发送时，既不能指示 scheduler 重试，也不能替原请求写派发失败、释放手动锁。 */
class CronDispatchUnconfirmed extends Error {}

interface CronRunSubscription {
  dispose(): void;
  terminal: boolean;
  intent: ReturnType<typeof cronDispatchIntent>;
  dispatch: Promise<CronDispatchTarget>;
  remoteSessionId?: string;
}

// 只存领取到终态之间的本进程资源；跨进程准入仍取决于原始 run 台账和会话写权。
const cronRunSubscriptions = new Map<string, CronRunSubscription>();

function trackCronWrite(write: () => Promise<void>): void {
  void trackHostWork(write).catch((error) => {
    logger.warn("automation outcome write failed", error);
  });
}

interface CronRunDispatchRequest {
  automationId: string;
  runId: string;
  prompt: string;
  targetTaskId?: string;
  modelSelection?: ModelSelection;
  mode?: ZCodeTaskMode;
  workspacePath: string;
  workspaceIdentity?: string;
  projectId?: string | null;
  hostId?: string;
  additionalDirectories?: string[];
  /** 在配置/账本读取完成、首次可能产生执行副作用前通知调用方。 */
  onExecutionStarted?: () => void;
}

function cronDispatchIntent(request: CronRunDispatchRequest) {
  // 投递号和回包函数不是业务意图；同 runId 也不能借不同端口修改目标、模型或输入。
  return {
    automationId: request.automationId,
    workspaceKey: resolveWorkspaceKey(request),
    workspacePath: request.workspacePath,
    targetTaskId: request.targetTaskId,
    hostId: request.hostId,
    projectId: request.projectId ?? null,
    additionalDirectories: request.additionalDirectories ?? [],
    mode: request.mode,
    modelSelection: request.modelSelection,
    prompt: request.prompt,
  };
}

function resolveAutomationTargetServices(request: {
  workspacePath: string;
  workspaceIdentity?: string;
}) {
  const identity = request.workspaceIdentity?.trim();
  if (identity && isRemoteWorkspaceIdentity(identity)) {
    const session = windowRemoteConnectionRegistry.findSessionForWorkspace(request);
    if (!session?.workspaceIdentity) throw new Error("Automation 目标 Remote Host 当前不可用");
    const services = windowRemoteConnectionRegistry.resolveScopedServices({
      kind: "remote",
      sourceServerId: session.sourceServerId,
      remoteSessionId: session.remoteSessionId,
      workspacePath: request.workspacePath,
      workspaceIdentity: session.workspaceIdentity,
    });
    return { services, remoteSessionId: session.remoteSessionId, generation: session.generation };
  }
  if (!activeServices) throw new Error("Local Host services are not initialized.");
  return { services: activeServices, remoteSessionId: undefined, generation: undefined };
}

function disposeCronRunSubscription(runId: string, expected?: CronRunSubscription): void {
  const current = cronRunSubscriptions.get(runId);
  if (!current || (expected && current !== expected)) return;
  cronRunSubscriptions.delete(runId);
  try {
    current.dispose();
  } catch (error) {
    logger.warn(`automation subscription cleanup failed runId=${runId}`, error);
  }
}

function detachRemoteCronSubscriptions(remoteSessionId: string): void {
  // 连接失效不是任务失败。只收本地监听与心跳，结果不明的认领交给原台账处理，不能无限续租。
  for (const [runId, subscription] of cronRunSubscriptions) {
    if (subscription.remoteSessionId === remoteSessionId) {
      disposeCronRunSubscription(runId, subscription);
    }
  }
}

function trackCronRunOutcome(params: {
  zcodeTaskService: IZCodeTaskService;
  taskId: string;
  traceId: TraceId;
  workspacePath: string;
  workspaceIdentity?: string;
  runId: string;
  automationId: string;
  workspaceKey: string;
  scheduledAt: number | null;
  trigger: "schedule" | "manual";
  expectedAttempt: number;
  subscription: CronRunSubscription;
}): void {
  const { runId, subscription, zcodeTaskService, taskId, traceId, ...identity } = params;
  const lifecycle = {
    ...identity,
    runId,
    repo: cronAutomationRepo,
    logWarn: (message: string, error: unknown) => logger.warn(message, error),
  };
  if (cronRunSubscriptions.get(runId) !== subscription || hasDisposedHostResources) {
    throw new Error("Automation dispatch is no longer active");
  }
  const disposable = zcodeTaskService.onDynamicTaskTerminalOutcome(taskId)((result) => {
    if (result.inputId !== traceId || subscription.terminal || cronRunSubscriptions.get(runId) !== subscription) return;
    // 先认领原订阅的终态、登记两条收尾，再撤监听。最后一个窗口关掉也不能截断写回。
    subscription.terminal = true;
    trackCronWrite(() => settleCronRunTerminalOutcome({
      ...lifecycle,
      outcome: result.outcome,
      error: result.error,
    }));
    trackCronWrite(async () => {
      await zcodeTaskService.setTaskUnread({
        taskId,
        workspacePath: params.workspacePath,
        ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
        unread: true,
      });
    });
    disposeCronRunSubscription(runId, subscription);
  });
  // 注册 Event 时允许同步回放；已经结算的订阅不能再启动心跳或重新放回 Map。
  if (cronRunSubscriptions.get(runId) !== subscription) {
    disposable.dispose();
    return;
  }
  subscription.dispose = () => disposable.dispose();
  const heartbeat = params.trigger === "manual" ? startManualClaimHeartbeat({
    ...lifecycle,
    // clearInterval 不会撤回已提交的续租；关库要等原调用真正返回。
    repo: { touchManualClaim: (...args) => trackHostWork(() => cronAutomationRepo.touchManualClaim(...args)) },
  }) : undefined;
  subscription.dispose = () => {
    heartbeat?.dispose();
    disposable.dispose();
  };
}

async function dispatchCronRun(request: CronRunDispatchRequest): Promise<CronDispatchTarget> {
  const { runId, automationId } = request;
  const parsed = parseAutomationRunId(runId);
  if (!parsed || parsed.automationId !== automationId) {
    throw new CronDispatchUnconfirmed("Automation run identity is invalid");
  }
  const intent = cronDispatchIntent(request);
  const existing = cronRunSubscriptions.get(runId);
  if (existing) {
    if (!isDeepStrictEqual(existing.intent, intent)) {
      throw new CronDispatchUnconfirmed("Automation run is bound to another intent");
    }
    // 观察者不能替首次投递判定是否产生副作用。共享原结果，不再读模型或注册终态监听。
    try {
      return await existing.dispatch;
    } catch (cause) {
      throw new CronDispatchUnconfirmed("Original automation dispatch did not return a target", { cause });
    }
  }
  const subscription: CronRunSubscription = {
    intent,
    terminal: false,
    dispose() {},
    // 先发布同一个在途结果，再开始异步查账；避免同步重入再次领取。
    dispatch: Promise.resolve().then(async () => {
      const run = await cronAutomationRepo.getRun(runId);
      if (!run || run.automationId !== automationId || run.workspaceKey !== intent.workspaceKey ||
          run.trigger !== parsed.trigger || (parsed.trigger === "schedule" && run.scheduledAt !== parsed.scheduledAt)) {
        throw new CronDispatchUnconfirmed("Automation dispatch does not match the claimed run");
      }
      if (run.dispatchStatus === "dispatched" && run.sessionId &&
          (!request.targetTaskId || request.targetTaskId === run.sessionId)) {
        disposeCronRunSubscription(runId, subscription);
        return { taskId: run.sessionId, sessionId: run.sessionId };
      }
      if (run.dispatchStatus !== "claimed" || run.outcome || run.sessionId ||
          cronRunSubscriptions.get(runId) !== subscription || hasDisposedHostResources) {
        throw new CronDispatchUnconfirmed("Automation run is not eligible for replay");
      }
      return submitCronRun(request, run, subscription);
    }),
  };
  cronRunSubscriptions.set(runId, subscription);
  try {
    return await subscription.dispatch;
  } catch (error) {
    disposeCronRunSubscription(runId, subscription);
    throw error;
  }
}

/** 会话内 automation 可能绑定到未激活 session，必须先恢复再应用保存的运行参数。 */
async function submitCronRun(
  request: CronRunDispatchRequest,
  existingRun: ZCodeAutomationRun,
  subscription: CronRunSubscription,
): Promise<CronDispatchTarget> {
  const route = resolveAutomationTargetServices(request);
  const targetServices = route.services;
  subscription.remoteSessionId = route.remoteSessionId;
  const zcodeTaskService = targetServices.getOptional(IZCodeTaskService);
  if (!zcodeTaskService) {
    throw new Error("ZCode task service is not initialized.");
  }
  const modelSelectionService = targetServices.getOptional(IModelSelectionService);
  if (!modelSelectionService) {
    throw new Error("目标 Host Model Selection service is not initialized.");
  }
  // 长期配置是原意图；首次派发在目标 Host 解析后固定。已有 run 必须直接复用，
  // 不能因账号变化或本次 Registry 读取失败重新解释历史执行选择。
  // runId 在重试中可复用，所有异步回写都只能结算首次查账捕获的那一代。
  const { workspaceKey, trigger, attempts: expectedAttempt } = existingRun;
  const scheduledAt = existingRun.scheduledAt ?? null;
  const resolvedSubmissionModelSelection = await resolveAutomationSubmissionModelSelection({
    selection: request.modelSelection,
    fixedSelection: existingRun.modelSelection,
    modelSelectionService,
    readSelection: () => cronAutomationRepo.getModelSelectionForDispatch(request.automationId, workspaceKey),
  });
  const submissionModelSelection = await cronAutomationRepo.fixRunModelSelection(
    request.runId,
    resolvedSubmissionModelSelection,
    expectedAttempt,
  );
  // 读取配置期间可能已经退出或重连。不能把旧请求转交给同路径的后继服务。
  const assertCurrentTarget = () => {
    if (cronRunSubscriptions.get(request.runId) !== subscription || hasDisposedHostResources) {
      throw new Error("Automation dispatch is no longer active");
    }
    const current = resolveAutomationTargetServices(request);
    if (current.services !== targetServices || current.remoteSessionId !== route.remoteSessionId ||
        current.generation !== route.generation) {
      throw new Error("Automation target changed during dispatch");
    }
  };
  assertCurrentTarget();
  request.onExecutionStarted?.();
  const task = request.targetTaskId
    ? { taskId: request.targetTaskId }
    : await zcodeTaskService.createTask({
        projectId: request.projectId,
        workspacePath: request.workspacePath,
        workspaceIdentity: request.workspaceIdentity,
        additionalDirectories: request.additionalDirectories,
        model: formatModelPickerValue(submissionModelSelection),
        mode: request.mode,
        thoughtLevel: submissionModelSelection.options?.reasoningLevel,
        automationId: request.automationId,
      });
  // 两条路径都以 runId 作为 prompt 身份，不能使用 createTask 的 session trace。
  const promptTraceId = request.runId as TraceId;
  if (request.targetTaskId) {
    await zcodeTaskService.resumeTask({
      taskId: task.taskId,
      workspacePath: request.workspacePath,
      workspaceIdentity: request.workspaceIdentity,
      additionalDirectories: request.additionalDirectories,
      model: formatModelPickerValue(submissionModelSelection),
      thoughtLevel: submissionModelSelection.options?.reasoningLevel,
      automationId: request.automationId,
    });
    assertCurrentTarget();
    await zcodeTaskService.setAutomationSessionConfig({
      taskId: task.taskId,
      traceId: promptTraceId,
      modelSelection: submissionModelSelection,
      thoughtLevel: submissionModelSelection.options?.reasoningLevel,
      mode: request.mode?.trim() as ZCodeTaskMode | undefined,
    });
  }
  assertCurrentTarget();
  const botsService = targetServices.getOptional(IBotsService);
  if (botsService) {
    try {
      await watchCronRunBotDelivery({
        automationId: request.automationId,
        runId: promptTraceId,
        workspaceKey,
        workspacePath: request.workspacePath,
        ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
        taskId: task.taskId,
        repo: cronAutomationRepo,
        botsService,
      });
    } catch (error) {
      // Bot 回推失败不能阻断派发；但等待期间的连接换代必须阻断旧请求。
      logger.warn(`automation Bot delivery subscription failed automation=${request.automationId}`, error);
    }
    assertCurrentTarget();
  }
  const { taskId } = task;
  const target = { taskId, sessionId: taskId };
  const runIdentity = {
    runId: request.runId, automationId: request.automationId, workspaceKey, scheduledAt, trigger, expectedAttempt,
  };
  trackCronRunOutcome({
    ...runIdentity,
    subscription,
    zcodeTaskService,
    taskId,
    traceId: promptTraceId,
    workspacePath: request.workspacePath,
    workspaceIdentity: request.workspaceIdentity,
  });
  if (subscription.terminal) return target;
  assertCurrentTarget();
  try {
    const ack = await zcodeTaskService.sendPrompt({
      taskId,
      traceId: promptTraceId,
      content: request.prompt,
      clientMode: "desktop-continuous",
      automationId: request.automationId,
    });
    // 旧远端没有 ACK；有 ACK 时必须属于这次输入，不能仅凭 RPC 成功判定准入。
    if (ack && (ack.commandId !== request.runId ||
        (ack.status !== "accepted" && ack.status !== "duplicate"))) {
      throw new Error("Automation input acknowledgment did not confirm this run");
    }
  } catch (error) {
    // 真实终态可能早于传输失败。只有明确的拒绝才可解除手动锁，查账失败不是未执行证明。
    if (subscription.terminal) return target;
    if (error instanceof Error && "code" in error && error.code === "ZCODE_V4_COMMAND_REJECTED" &&
        "ack" in error && error.ack && typeof error.ack === "object" &&
        "commandId" in error.ack && error.ack.commandId === request.runId && "status" in error.ack &&
        (error.ack.status === "rejected" || error.ack.status === "stale")) throw error;
    throw new CronDispatchUnconfirmed("Automation input outcome is unknown", { cause: error });
  }
  if (!subscription.terminal && cronRunSubscriptions.get(request.runId) === subscription) {
    trackCronWrite(() => recordCronRunOutcomeBestEffort({
      ...runIdentity,
      outcome: "running",
      repo: cronAutomationRepo,
      logWarn: (message, error) => logger.warn(message, error),
    }));
  }
  return target;
}

async function dispatchManualAutomationRun(params: {
  automation: ZCodeAutomation;
  run: ZCodeAutomationRun;
}): Promise<void> {
  logger.info(
    `direct manual automation dispatch started automation=${params.automation.automationId} runId=${params.run.runId}`,
  );
  let result: CronDispatchTarget;
  try {
    if (hostIdleProbe || hasDisposedHostResources) throw new Error("fault.host.draining");
    const identity = params.automation.workspaceIdentity?.trim();
    // 直接运行不经 scheduler，不能略过 scheduler 对远端身份的校验。
    if ((params.automation.locationKind === "remote") !== Boolean(identity && isRemoteWorkspaceIdentity(identity))) {
      throw new Error("Automation workspace does not match its execution environment");
    }
    result = await dispatchCronRun({
      automationId: params.automation.automationId,
      runId: params.run.runId,
      prompt: params.automation.prompt,
      targetTaskId: params.automation.targetTaskId,
      modelSelection: params.run.modelSelection ?? params.automation.modelSelection,
      mode: params.automation.mode,
      workspacePath: params.automation.workspacePath,
      workspaceIdentity: params.automation.workspaceIdentity,
      projectId: params.automation.projectId,
      hostId: params.automation.hostId,
      additionalDirectories: params.automation.additionalDirectories,
    });
  } catch (error) {
    logger.warn(
      `direct manual automation dispatch failed automation=${params.automation.automationId} runId=${params.run.runId}:`,
      error,
    );
    if (error instanceof CronDispatchUnconfirmed) throw error;
    await settleManualDispatchFailureBestEffort({
      repo: cronAutomationRepo,
      automationId: params.automation.automationId,
      runId: params.run.runId,
      workspaceKey: params.automation.workspaceKey,
      expectedAttempt: params.run.attempts,
      scheduledAt: params.run.scheduledAt ?? null,
      trigger: "manual",
      dispatchError: error,
      logWarn: (message, releaseError) => logger.warn(message, releaseError),
    });
    throw error;
  }

  try {
    await cronAutomationRepo.markManualRunDispatched({
      runId: params.run.runId,
      workspaceKey: params.automation.workspaceKey,
      expectedAttempt: params.run.attempts,
      sessionId: result.sessionId,
      dispatchedAt: Date.now(),
    });
  } catch (error) {
    // prompt 已经 accepted/queued，台账和累计次数回写失败不能伪装成派发失败并提前释放锁；
    // 真实终态仍由 trackCronRunOutcome 收口，避免同一 automation 重复排队。
    logger.warn(
      `回写 manual automation dispatched 状态与运行次数失败 automation=${params.automation.automationId} runId=${params.run.runId}`,
      error,
    );
  }
  // sendPrompt ACK 可能只表示进入 busy queue；manual claim 必须保留到对应 turn 终态。
  logger.info(
    `direct manual automation dispatch accepted automation=${params.automation.automationId} runId=${params.run.runId} taskId=${result.taskId}`,
  );
}

// Node warning 不是远端连接失败，改成结构化 warn，避免默认 stderr 被误染成 error。
process.on("warning", (warning) => logger.warn(`${warning.name}: ${warning.message}`));

const hostMemoryDiagnostics = startHostMemoryDiagnosticsLog({
  logger,
  collectCounters: collectServiceMemoryDiagnostics,
});

const runtimeProcessLifecycleReporter = {
  onSpawn(event) {
    if (!parentPort) {
      return;
    }

    parentPort.postMessage({
      type: HostResponseTypes.AgentProcessSpawned,
      ...event,
    });
  },
  onReady(event) {
    if (!parentPort) {
      return;
    }

    parentPort.postMessage({
      type: HostResponseTypes.AgentProcessReady,
      ...event,
    });
  },
  onExit(event) {
    if (!parentPort) {
      return;
    }

    parentPort.postMessage({
      type: HostResponseTypes.AgentProcessExited,
      ...event,
      signal: event.signal ?? null,
    });
  },
  onError(event) {
    if (!parentPort) {
      return;
    }

    parentPort.postMessage({
      type: HostResponseTypes.AgentProcessError,
      ...event,
    });
  },
  onException(event) {
    parentPort?.postMessage({ type: HostResponseTypes.AgentProcessException, ...event });
  },
} satisfies NonNullable<Parameters<typeof createLocalServices>[0]>["processLifecycleReporter"];

let activeV4SessionCount = 0;
let legacyRuntimeTaskCount = 0;
const runtimeTaskReporter = {
  onActiveSessionCountChanged(event: { runningTaskCount: number }) {
    activeV4SessionCount = event.runningTaskCount;
    reportHostRunningTaskCount();
  },
  onRunningTaskCountChanged(event) {
    legacyRuntimeTaskCount = event.runningTaskCount;
    reportHostRunningTaskCount();
  },
} satisfies NonNullable<Parameters<typeof createLocalServices>[0]>["taskRuntimeReporter"];

/** 本机正在进行的 worktree 操作按类型计数为阻止退出事项（docs/git/worktree.md §6.4）。 */
let worktreeActivityCount = 0;
const worktreeActivityReporter = {
  onDidChangeWorktreeActivities(activities) {
    worktreeActivityCount = activities.length;
    const blockers = (["worktree-creating", "worktree-removing"] as const)
      .map((kind) => ({ kind, count: activities.filter((item) => item.kind === kind).length }))
      .filter((blocker) => blocker.count > 0);
    parentPort?.postMessage({ type: HostResponseTypes.QuitBlockersChanged, blockers });
  },
} satisfies NonNullable<Parameters<typeof createLocalServices>[0]>["worktreeActivityReporter"];

const cuaOperationStateReporter = {
  onStateChanged(event) {
    if (!parentPort) {
      return;
    }
    parentPort.postMessage({
      type: HostResponseTypes.CuaOperationState,
      ...event,
    });
  },
} satisfies NonNullable<Parameters<typeof createLocalServices>[0]>["cuaOperationStateReporter"];

let untrackedPromptRpcCount = 0;
function reportHostRunningTaskCount(): void {
  // v4 会话与旧代理分别报告，统一出口避免旧 ready 归零覆盖仍在执行的后台工作。
  parentPort?.postMessage({
    type: HostResponseTypes.AgentRunningTaskCountChanged,
    runningTaskCount:
      activeV4SessionCount +
      legacyRuntimeTaskCount +
      workspaceTaskTracker.getTotalRunningTaskCount() +
      untrackedPromptRpcCount,
  });
}

const workspaceTaskTracker = createHostWorkspaceTaskTracker((event) => {
  parentPort?.postMessage({
    type: HostResponseTypes.WorkspaceRunningTaskCountChanged,
    ...event,
  });
  windowRemoteConnectionRegistry.setWorkspaceRunningTaskCount(event);
  reportHostRunningTaskCount();
});

function isZCodeTaskMeta(value: unknown): value is ZCodeTaskMeta {
  return (
    typeof value === "object" &&
    value !== null &&
    "taskId" in value &&
    "workspacePath" in value &&
    "traceId" in value &&
    typeof (value as { taskId?: unknown }).taskId === "string" &&
    typeof (value as { workspacePath?: unknown }).workspacePath === "string" &&
    typeof (value as { traceId?: unknown }).traceId === "string"
  );
}

function isRemoteMirrorableStreamEvent(
  event: ZCodeStreamEvent,
): event is TaskStreamMirrorableEvent {
  return event.type !== "task_stream_mirror_batch" && event.type !== "task_snapshot_updated";
}

function createReportingRemoteZCodeTaskService<T extends object>(
  service: T,
  options?: {
    reportRunningPromptCount?: boolean;
    taskRealtimePort?: ReturnType<typeof createTaskRealtimeBridgeForHostInit>;
    materializePromptAttachments?: (params: {
      taskId: string;
      traceId: TraceId;
      content: string;
      attachments?: ZCodePromptAttachment[];
    }) => Promise<{ content: string; attachments?: ZCodePromptAttachment[] }>;
  },
): T {
  const workspaceProxyState = createHostRemoteWorkspaceProxyState();

  function forwardSessionMessageRequest(request: unknown): void {
    parentPort?.postMessage({
      type: HostResponseTypes.SessionMessageSendRequested,
      request,
    });
  }

  function subscribeSessionMessageRequests(target: T, meta: ZCodeTaskMeta): void {
    const onDynamicWorkspaceEvent = Reflect.get(target, "onDynamicWorkspaceEvent");
    if (typeof onDynamicWorkspaceEvent !== "function") {
      return;
    }
    const subscribe = onDynamicWorkspaceEvent.call(target, {
      workspacePath: meta.workspacePath,
      ...(meta.workspaceIdentity ? { workspaceIdentity: meta.workspaceIdentity } : {}),
    });
    if (typeof subscribe !== "function") {
      return;
    }
    workspaceProxyState.ensureWorkspaceSubscription(meta, () =>
      subscribe((event: unknown) => {
        if (
          typeof event === "object" &&
          event !== null &&
          (event as { type?: unknown }).type === "workspace_session_message_send_requested"
        ) {
          forwardSessionMessageRequest((event as { request?: unknown }).request);
        }
      }),
    );
  }

  function rememberTaskMeta(result: unknown): void {
    if (isZCodeTaskMeta(result)) {
      workspaceProxyState.rememberTaskMeta(result);
      subscribeSessionMessageRequests(service, result);
      parentPort?.postMessage({
        type: HostResponseTypes.SessionRouteAnnounce,
        route: {
          sessionId: result.taskId,
        },
      });
    }
  }

  function rememberTaskMetasFromResult(result: unknown): void {
    if (Array.isArray(result)) {
      for (const item of result) {
        rememberTaskMetasFromResult(item);
      }
      return;
    }
    rememberTaskMeta(result);
    if (typeof result !== "object" || result === null) {
      return;
    }
    const items = (result as { items?: unknown }).items;
    if (Array.isArray(items)) {
      for (const item of items) {
        rememberTaskMeta(item);
      }
    }
    const snapshot = (result as { snapshot?: unknown }).snapshot;
    if (typeof snapshot === "object" && snapshot !== null) {
      rememberTaskMeta((snapshot as { meta?: unknown }).meta);
    }
    rememberTaskMeta((result as { meta?: unknown }).meta);
  }

  async function prepareRemotePromptParams(params: {
    taskId: string;
    traceId: TraceId;
    content: string;
    attachments?: ZCodePromptAttachment[];
  }): Promise<{
    taskId: string;
    traceId: TraceId;
    content: string;
    attachments?: ZCodePromptAttachment[];
  }> {
    if (!options?.materializePromptAttachments) {
      return params;
    }
    return {
      ...params,
      ...(await options.materializePromptAttachments(params)),
    };
  }

  async function mirrorRemotePrompt(
    target: T,
    sendPrompt: (...args: unknown[]) => Promise<unknown>,
    params: {
      taskId: string;
      traceId: TraceId;
      content: string;
      attachments?: ZCodePromptAttachment[];
    },
  ): Promise<unknown> {
    const taskRealtimePort = options?.taskRealtimePort;
    const meta = workspaceProxyState.getTaskMeta(params.taskId);
    if (!taskRealtimePort || !meta) {
      return sendPrompt.call(target, params);
    }

    const mirrorTarget = {
      workspacePath: meta.workspacePath,
      workspaceIdentity: meta.workspaceIdentity,
      workspaceKey: resolveWorkspaceKey(meta),
      taskId: params.taskId,
      runId: params.traceId,
      traceId: params.traceId,
    };
    const leaseResult = await taskRealtimePort
      .acquireTaskRunLease(mirrorTarget)
      .catch((error: unknown) => {
        logger.warn("Bot remote runtime realtime lease failed:", error);
        return null;
      });
    if (!leaseResult?.acquired) {
      return sendPrompt.call(target, params);
    }

    // 首帧发布和事件注册也会同步抛错；获得租约后所有路径都要释放，绝不在清理中重发输入。
    let streamDisposable: IDisposable | undefined;
    try {
      taskRealtimePort.publishStreamOp(mirrorTarget, {
        kind: "user_message",
        messageId: `user-${params.traceId}`,
        content: params.content,
        attachments: params.attachments,
        timestamp: Date.now(),
      });
      // 手机只读镜像仍消费 legacy ZCodeStreamEvent；不另造 v4 帧映射或写入通道。
      const dynamicStreamEvent = Reflect.get(target, "onDynamicStreamEvent");
      if (typeof dynamicStreamEvent === "function") {
        streamDisposable = dynamicStreamEvent.call(target, params.taskId)((event: ZCodeStreamEvent) => {
          if (isRemoteMirrorableStreamEvent(event)) {
            taskRealtimePort.publishStreamOp(mirrorTarget, { kind: "stream_event", event });
          }
        });
      }
      return await sendPrompt.call(target, params);
    } finally {
      try {
        streamDisposable?.dispose();
      } finally {
        taskRealtimePort.releaseTaskRunLease(mirrorTarget);
      }
    }
  }

  function finishWorkspaceTask(taskId: string, meta: ZCodeTaskMeta): void {
    workspaceProxyState.disposeTaskReadySubscription(taskId);
    workspaceTaskTracker.finish(taskId, meta);
  }

  function beginWorkspaceTask(target: T, taskId: string, meta: ZCodeTaskMeta): boolean {
    const started = workspaceTaskTracker.begin(taskId, meta);
    if (!started) {
      return false;
    }
    const onDynamicTaskReady = Reflect.get(target, "onDynamicTaskReady");
    if (typeof onDynamicTaskReady !== "function") {
      workspaceTaskTracker.finish(taskId, meta);
      throw new Error("remote ZCode task service does not expose onDynamicTaskReady");
    }
    const subscribe = onDynamicTaskReady.call(target, taskId);
    if (typeof subscribe !== "function") {
      workspaceTaskTracker.finish(taskId, meta);
      throw new Error("remote ZCode task ready event is not subscribable");
    }
    workspaceProxyState.trackTaskReady(
      taskId,
      meta,
      (listener) => subscribe(listener),
      () => finishWorkspaceTask(taskId, meta),
    );
    return true;
  }

  // remote workspace 的 ZCode Agent manager 跑在远端 server，desktop main 不能直接看到
  // `handles` 状态。sendPrompt Promise 只是远端 ACK，必须等待 task ready 才能允许回收 workspace。
  return new Proxy(service, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if ((property === "createTask" || property === "resumeTask") && typeof value === "function") {
        return async (...args: unknown[]) => {
          const result = await value.apply(target, args);
          rememberTaskMeta(result);
          return result;
        };
      }
      if (
        (property === "listTasks" ||
          property === "listPinnedTasks" ||
          property === "listTaskList" ||
          property === "listArchivedTasks" ||
          property === "getTaskMeta" ||
          property === "getTaskSnapshot" ||
          property === "getTaskSnapshotWithEtag") &&
        typeof value === "function"
      ) {
        return async (...args: unknown[]) => {
          const result = await value.apply(target, args);
          rememberTaskMetasFromResult(result);
          return result;
        };
      }
      if (property === "releaseWorkspacePreparation" && typeof value === "function") {
        return async (...args: unknown[]) => {
          const result = await value.apply(target, args);
          const context = args[0];
          if (
            typeof context === "object" &&
            context !== null &&
            typeof (context as { workspacePath?: unknown }).workspacePath === "string"
          ) {
            const workspaceContext = context as {
              workspacePath: string;
              workspaceIdentity?: string;
            };
            // pooled Host 不随 tab 退出；runtime 成功释放后必须同步解除 Host 代理层引用，
            // 否则 task meta 和动态事件 listener 会在整个应用生命周期内单调增长。
            workspaceProxyState.clearWorkspace(workspaceContext);
            workspaceTaskTracker.clearWorkspace(workspaceContext);
          }
          return result;
        };
      }
      const shouldWrapSendPrompt =
        options?.reportRunningPromptCount !== false ||
        Boolean(options?.taskRealtimePort) ||
        Boolean(options?.materializePromptAttachments);
      if (property !== "sendPrompt" || typeof value !== "function" || !shouldWrapSendPrompt) {
        return value;
      }

      return async (...args: unknown[]) => {
        let trackedTask: { taskId: string; meta: ZCodeTaskMeta; started: boolean } | undefined;
        let tracksOnlyRpcLifetime = false;
        try {
          const params = args[0];
          if (
            typeof params === "object" &&
            params !== null &&
            typeof (params as { taskId?: unknown }).taskId === "string" &&
            typeof (params as { traceId?: unknown }).traceId === "string" &&
            typeof (params as { content?: unknown }).content === "string"
          ) {
            const promptParams = params as {
              taskId: string;
              traceId: TraceId;
              content: string;
              attachments?: ZCodePromptAttachment[];
            };
            const taskMeta = workspaceProxyState.getTaskMeta(promptParams.taskId) as
              | ZCodeTaskMeta
              | undefined;
            if (taskMeta) {
              trackedTask = {
                taskId: promptParams.taskId,
                meta: taskMeta,
                started: beginWorkspaceTask(target, promptParams.taskId, taskMeta),
              };
            } else if (options?.reportRunningPromptCount !== false) {
              // task meta 缺失时无法安全伪造 workspace identity；仅保留 ACK 期间的 Host 退出诊断，
              // 不让该 fallback 参与 workspace runtime 的释放裁决。
              tracksOnlyRpcLifetime = true;
              untrackedPromptRpcCount += 1;
              reportHostRunningTaskCount();
            }
            const preparedParams = await prepareRemotePromptParams(promptParams);
            return await mirrorRemotePrompt(
              target,
              value.bind(target) as (...promptArgs: unknown[]) => Promise<unknown>,
              preparedParams,
            );
          }
          if (options?.reportRunningPromptCount !== false) {
            tracksOnlyRpcLifetime = true;
            untrackedPromptRpcCount += 1;
            reportHostRunningTaskCount();
          }
          return await value.apply(target, args);
        } catch (error) {
          if (trackedTask?.started) {
            finishWorkspaceTask(trackedTask.taskId, trackedTask.meta);
          }
          throw error;
        } finally {
          if (tracksOnlyRpcLifetime) {
            untrackedPromptRpcCount = Math.max(0, untrackedPromptRpcCount - 1);
            reportHostRunningTaskCount();
          }
        }
      };
    },
  });
}

function warmUpZCodeAgent(
  services: ServiceCollection,
  context: { workspacePath?: string; workspaceIdentity?: string },
  reason: string,
): void {
  if (!context.workspacePath) {
    return;
  }
  const workspacePath = context.workspacePath;
  const workspaceIdentity = context.workspaceIdentity;
  const zcodeSessionService = services.getOptional(IZCodeSessionService);
  if (!zcodeSessionService) {
    return;
  }
  void zcodeSessionService
    .initializeWorkspace({
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
    })
    .then((result) => {
      if (!result.available) {
        if (result.reasonCode === "provider_not_ready") {
          logger.info(
            `ZCode agent warmup waiting for provider/model (${reason}) workspace=${workspacePath}`,
          );
          return;
        }
        logger.warn(
          `ZCode agent warmup unavailable (${reason}) workspace=${workspacePath} reason=${result.reason ?? "unknown"}`,
        );
        return;
      }
      // 模型候选和首选项已经由目标 Host ModelSelectionView 提供；workspace
      // presentation 只剩 mode 与 slash commands。预热不能为读取 presentation 额外创建
      // Agent App，否则其 MCP close 会占住协议通道并阻塞真正的 Session 初始化。
      logger.info(
        `ZCode agent warmup ready (${reason}) workspace=${workspacePath} transport=${result.transportKind ?? "unknown"}`,
      );
    })
    .catch((error) => {
      logger.warn(`ZCode agent warmup failed (${reason}) workspace=${workspacePath}:`, error);
    });
}

// 后台输出轮询仍需独立的 debug logger，不能随其他日志调用方移除而丢失工厂导入。
const rpcDebugLogger = createServiceLogger("rpc");

function logRpc(message: string, ...args: unknown[]): void {
  const level = resolveRpcLogLevel(message, ...args);
  if (level === "debug") {
    rpcDebugLogger.debug(undefined, message, ...args);
    return;
  }
  logger[level](message, ...args);
}

function formatRemoteTargetForLog(target: RemoteTarget): string {
  switch (target.kind) {
    case "ssh":
      return `ssh:${target.username}@${target.host}:${target.port ?? 22}`;
    case "wsl": {
      const user = target.user?.trim();
      const distro = target.distro ?? "default";
      return user ? `wsl:${distro}:${user}` : `wsl:${distro}`;
    }
    case "docker":
      return `docker:${target.container}`;
    case "server":
      return `server:${target.name?.trim() || target.url}`;
  }
}

console.log = (...args: unknown[]) => {
  rawConsole.log(...args);
  reportHostLog("info", args);
};

console.warn = (...args: unknown[]) => {
  rawConsole.warn(...args);
  reportHostLog("warn", args);
};

console.error = (...args: unknown[]) => {
  rawConsole.error(...args);
  // Electron 会把 Node warning 先走 console.error，而 process warning listener 随后还会
  // 结构化记录 warn；若这里继续上报，就会为同一个 warning 留下一条 error 和一条 warn。
  if (!shouldReportHostConsoleError(args)) {
    return;
  }
  reportHostLog("error", args);
};

/** 当前 host 已注册的服务集合，进程退出时用于统一回收本地资源 */
let databaseStartup: ReturnType<typeof createHostDatabaseStartup> | undefined;
type PendingServicePort = Parameters<typeof windowHostAttachmentRegistry.attach>[0] & {
  renderer?: () => boolean;
};
const pendingServicePorts = new Map<string, PendingServicePort>();
let activeServices: ServiceCollection | null = null;
let localRuntimeComposition: LocalRuntimeComposition<ServiceCollection> | null = null;
let rawLocalAgent: IZCodeAgentService | undefined;
let internalResidentAgent: IZCodeAgentService | undefined;
let internalExecution: ReturnType<ReturnType<typeof createResidentExecutionClient>["open"]> | undefined;
let windowAppControl: AppControlServiceHandle | undefined;
let terminalBlocked: ((cwd: string) => boolean) | undefined;
const rootArchived = new Emitter<ProjectTaskRef>();
let rootArchiveScan: (() => Promise<void>) | undefined;
let managementSurface: ReturnType<typeof createLocalExecutionSurface> | undefined;
const attachmentContext = new AsyncLocalStorage<{
  agent: IZCodeAgentService;
  isCurrent: () => boolean;
  localDesktop: boolean;
  executionPage?: ExecutionPage;
  executionId?: number;
}>();
let hostIdleProbe: { requestId: string; generation: number } | undefined;
let workGeneration = 0;
let activeHostRequests = 0;
let workDrained: ReturnType<typeof Promise.withResolvers<void>> | undefined;

// 封写和登记之间不能有 await。RPC 断开只撤权限，已经开始的调用仍计入探测，直到自己收尾。
function runHostRequest<T>(request: () => Promise<T>): Promise<T> {
  if (hostIdleProbe || hasDisposedHostResources) return Promise.reject(new Error("fault.host.draining"));
  return trackHostWork(request);
}

// 已接纳命令的终态回写、退订和流控收尾不是新请求，退出期间也必须执行。
async function trackHostWork<T>(work: () => Promise<T>): Promise<T> {
  workGeneration++;
  activeHostRequests++;
  try {
    return await work();
  } finally {
    if (--activeHostRequests === 0) {
      workDrained?.resolve();
      workDrained = undefined;
    }
  }
}

// 入站已封，退订和终态仍可能在等待中派生工作。计数归零后重读，不能只等一次 Promise 快照。
async function drainHostWork(signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    if (activeHostRequests) {
      await (workDrained ??= Promise.withResolvers<void>()).promise;
      continue;
    }
    // Bridge 只公开事实查询，没有可等待的 drain。让出 I/O 给原 ACK；等待时长不作为成功证据。
    if (!sessionResidentBridge.hasPendingWork() && !activeSessionRealtimePort?.hasPendingWork() &&
        ![...executionPeers.values()].some(({ server }) => server.hasPendingWork()) && !activeRemoteMediaRequests) return;
    await delay(10, undefined, { signal });
  }
}

// 会话常驻注册表的 Host 侧适配器：owner 转发 / 第二窗口只读 attach；不保存第二份会话状态。
const sessionResidentBridge = createSessionResidentBridge({
  postMessage: (message) => {
    if (!parentPort) throw new Error("parentPort unavailable");
    parentPort.postMessage(executionRoot ? { type: "execution/route", routeId: executionBackgroundRoute, message } : message);
  },
  // owner 已由 Hub 校验；若取 ServiceCollection 中的代理，只读转发会再次 acquire 自己。
  getAgentService: () => rawLocalAgent,
  // 跨窗口转发不经过 Renderer RPC。空闲取证期间也要封住这条物化/交接入口。
  isDraining: () => hostIdleProbe !== undefined || hasDisposedHostResources,
  logger,
});

const executionChannel = "resident-execution";
const pendingExecutionPorts = new Map<string, Electron.MessagePortMain>();
const executionPeers = new Map<string, {
  bridge: ReturnType<typeof createSessionResidentBridge>;
  server: ReturnType<typeof createResidentExecutionServer>;
  port: Electron.MessagePortMain;
  native: ExecutionPage["channel"];
  bots: ExecutionPage["channel"];
  close: () => void;
}>();
const executionNative = createExecutionNativeBridge(
  () => {
    const context = attachmentContext.getStore();
    return context ? context.executionPage ?? null : undefined;
  },
  (input) => {
    let owner: { grant: object; route: ExecutionPage["channel"] } | undefined;
    for (const peer of executionPeers.values()) {
      const grant = peer.bridge.localOwner(input, input.sessionId);
      if (!grant) continue;
      if (owner) return undefined;
      owner = { grant, route: peer.native };
    }
    return owner;
  },
);

async function startExecutionRoot(init: LocalExecutionInit): Promise<void> {
  const runtime = createLocalRuntimeComposition<ServiceCollection>({
    dispose: disposeServiceResources,
    disposeAndWait: disposeServiceResourcesAndWait,
  });
  localRuntimeComposition = runtime;
  const services = await runtime.start(async (adopt) => {
    if (hasDisposedHostResources) throw new Error("Local execution root closing");
    // 修复原因（2026-12-27）：根上的后台调度不能跑在任务库迁移之前。窗口仍负责本窗 session 存储准备。
    await initializeApplicationStorage();
    if (hasDisposedHostResources) throw new Error("Local execution root closing");
    const { service: settingService } = createSettingServiceWithMigrations({ desktopDataDirectoryManaged: true });
    const transport = createHostApiNetworkTransport(async () => {
      const settings = await settingService.get();
      return { httpProxy: settings.httpProxy, noProxy: settings.httpProxyNoProxy, caCertPath: settings.httpProxyCaCertPath };
    });
    return initializeHostApiNetworkTransportOwner({
      transport,
      log: (message, details) => logger.warn(message, details),
      establishOwner: () => {
        const collection = createLocalServices({
          serviceAuthorityMode: "desktop-local", executionOnly: true,
          executionRootPorts: {
            protect: decorateLocalAgentService,
            appControl: executionNative.appControl,
            remoteBots: createExecutionBotRuntime(() => {
              const page = attachmentContext.getStore()?.executionPage;
              return [...executionPeers.values()]
                .filter((peer) => !page || (page.current() && peer.native === page.channel))
                .map((peer) => peer.bots);
            }),
            exposeTerminalCheck: (blocked) => { terminalBlocked = blocked; },
            exposeArchiveScan: (scan) => { rootArchiveScan = scan; },
            onArchived: (task) => rootArchived.fire(task),
            async activeWindowTasks() {
              const tasks = await Promise.all([...executionPeers.values()].map(({ native }) =>
                native.call<ProjectTaskRef[]>("archive-active")));
              return tasks.flat();
            },
            async hasTerminalsUnder(path) {
              const peers = [...executionPeers.entries()];
              const occupied = await Promise.all(peers.map(([, peer]) => peer.native.call<boolean>("terminal-occupancy", path)));
              // 先于租约准入的创建均已在原窗登记。断开的原窗不能用后继的空清单证明无占用。
              if (peers.some(([id, peer]) => executionPeers.get(id) !== peer)) throw new Error("Terminal route changed");
              return occupied.some((value) => value !== false);
            },
          },
          worktreeActivityReporter,
          taskRuntimeReporter: runtimeTaskReporter,
          cuaOperationStateReporter: process.platform === "win32" ? cuaOperationStateReporter : undefined,
          settingService, hostApiNetworkTransport: transport, credentialCipherProvider: credentialCipherBridge.cipher,
          resolveClientLanguage: resolveHostClientLanguage, resolveReplyLanguage: () => replyLanguage,
          runtimeProcessEnvPatch: init.runtimeProcessEnvPatch,
          zcodeAgentSpawnFallbackCwd: init.agentSpawnFallbackCwd,
          zcodeBuiltinProviderConfigFilePath: init.zcodeBuiltinProviderConfigFilePath,
          processLifecycleReporter: runtimeProcessLifecycleReporter,
          browserControlExecutor: executionNative.browser,
          authorizeLocalMediaPreviewPath: executionNative.authorize,
        });
        adopt(collection);
        return collection;
      },
    });
  });
  if (hasDisposedHostResources || localRuntimeComposition !== runtime) return;
  rawLocalAgent = services.get(IZCodeAgentService);
  activeServices = services;
  for (const [id, port] of pendingExecutionPorts) publishExecutionPort(id, port);
}

function failExecution(reason: string, error?: unknown): void {
  if (hasDisposedHostResources) return;
  logger.error(reason, error);
  // 修复原因（2026-12-27）：坏连接不能换绑或重放；退出旧 Host 后，显式重载才重新发现根。
  void disposeHostResources(reason).catch((failure) => logger.error("Execution cleanup failed", failure))
    .finally(() => process.exit(1));
}

let executionLink: {
  routeId: string;
  client: ReturnType<typeof createResidentExecutionClient>;
  resources: ReturnType<typeof createWindowExecutionResources>;
  rootExited: boolean;
  readonly closed: boolean;
  ready: () => boolean;
  close: () => void;
} | undefined;

function retireExecutionPort(routeId: string): void {
  const port = pendingExecutionPorts.get(routeId);
  pendingExecutionPorts.delete(routeId);
  port?.close();
  executionPeers.get(routeId)?.close();
  executionPeers.delete(routeId);
}

function publishExecutionPort(routeId: string, port: Electron.MessagePortMain): void {
  const agent = rawLocalAgent;
  if (pendingExecutionPorts.get(routeId) !== port || !agent || !activeServices || !terminalBlocked) return;
  pendingExecutionPorts.delete(routeId);
  const protocol = new MessagePortProtocol(wrapElectronPort(port));
  const rpc = new ChannelServer(protocol, executionChannel, 1000, true);
  let closed = false;
  const current = (): boolean => !closed && executionPeers.get(routeId)?.server === server && rawLocalAgent === agent;
  const bridge = createSessionResidentBridge({
    getAgentService: () => agent,
    postMessage: (message) => {
      // 退场时 Hub 已按原进程清除租约，bridge.dispose 内的退订通知不能再投给后继者。
      if (!current()) return;
      parentPort.postMessage({ type: "execution/route", routeId, message });
    },
    isDraining: () => !current() || !!hostIdleProbe || hasDisposedHostResources,
    logger,
  });
  const nativeClient = new ChannelClient(protocol);
  const native = nativeClient.getChannel(executionNativeChannel);
  const server = createResidentExecutionServer({
    agent, bridge,
    resources: createExecutionResourceChannel(activeServices, terminalBlocked, rootArchived.event, async () => {
      if (!rootArchiveScan) throw new Error("Archive scheduler unavailable");
      await rootArchiveScan();
    }),
    bindOwner: (grant, id, isCurrent) => executionNative.bindOwner(grant, {
      id, channel: native, current: () => current() && isCurrent() && !hasDisposedHostResources,
    }),
    ownsEvent: (grant, id) => executionNative.ownsEvent(grant, native, id),
    probe: async () => current() && await probeAgentHostIdle(agent) && current(),
    run: (scoped, request, isCurrent, origin, id) => runHostRequest(() => {
      const connected = () => current() && isCurrent() && !hasDisposedHostResources;
      if (!connected()) throw new Error("Execution route closed");
      const executionPage = origin === "desktop" ? { id, channel: native, current: connected } : undefined;
      return attachmentContext.run({ agent: scoped, isCurrent: connected, localDesktop: false, executionPage }, request);
    }),
  });
  const close = () => {
    if (closed || executionPeers.get(routeId)?.server !== server) return;
    // 修复原因（2026-12-27）：端口失联不是窗口进程已经退出。先封原路由，等 Main 的 retire
    // 才移出终端占用检查；这期间查不到原窗口的 PTY 必须拒绝删除。
    closed = true;
    nativeClient.dispose();
    rpc.dispose();
    protocol.disconnect();
    // 修复原因（2026-12-27）：摘表并不代表注销完成。关闭协议已阻止新请求，仍需等原 scope、
    // 已进入的 $close 与 bridge.dispose 派生的异步退订，不能提前释放共用 Agent。
    void trackHostWork(async () => {
      const cleanup = server.dispose();
      // 先封 scope，再同步拒绝已失联 bridge 的等待；先 await scope 会与退订 ACK 形成互等。
      bridge.dispose();
      try {
        await cleanup;
      } finally {
        while (server.hasPendingWork()) await delay(10);
      }
    }).catch((error) => logger.warn("execution scope cleanup failed", error));
  };
  executionPeers.set(routeId, { bridge, server, port, native, bots: nativeClient.getChannel(executionBotChannel), close });
  try {
    rpc.registerChannel(executionChannel, server.channel);
    rpc.ready();
  } catch (error) {
    close();
    logger.warn("failed to publish execution port", error);
  }
}

function receiveExecutionControl(message: ResidentExecutionControl, event: Electron.MessageEvent): void {
  const { routeId } = message;
  const forWindow = message.type === "execution/connect" || message.type === "execution/lost";
  if (routeId === executionBackgroundRoute || (forWindow ? !executionSurface : !executionRoot)) {
    closeUnclaimedPorts(event);
    if (executionRoot && routeId === executionBackgroundRoute && message.type === "execution/route") {
      sessionResidentBridge.handleMessage(message.message);
    }
    return;
  }
  if (message.type === "execution/route" || message.type === "execution/retire" || message.type === "execution/lost") {
    closeUnclaimedPorts(event);
    if (message.type === "execution/route") executionPeers.get(routeId)?.bridge.handleMessage(message.message);
    if (message.type === "execution/retire") retireExecutionPort(routeId);
    if (message.type === "execution/lost" && executionLink?.routeId === routeId) {
      executionLink.rootExited = true;
      executionLink.close();
    }
    return;
  }
  const port = event.ports[0];
  if (!port || event.ports.length !== 1 || hasDisposedHostResources || hostIdleProbe || executionLink ||
      (executionRoot && message.type !== "execution/serve") || (executionSurface && message.type !== "execution/connect") ||
      pendingExecutionPorts.has(routeId) || executionPeers.has(routeId)) {
    closeUnclaimedPorts(event);
    return;
  }
  if (message.type === "execution/connect") {
    // 仅 Main 在 InitLocal 前可选择接入端。一旦已装配，不可把现有 Worker 改绑到另一执行者。
    if (databaseStartup || pendingExecutionPorts.size || executionPeers.size) return port.close();
    const protocol = new MessagePortProtocol(wrapElectronPort(port));
    const rpc = new ChannelClient(protocol);
    const reverse = new ChannelServer(protocol, executionNativeChannel, 1000, true);
    let closed = false;
    const channel = rpc.getChannel(executionChannel);
    const resources = createWindowExecutionResources(channel, (internal) => {
      const caller = internal ? undefined : attachmentContext.getStore();
      const id = caller ? caller.executionId : internalExecution?.id;
      if (!id || closed || hasDisposedHostResources || (caller && !caller.isCurrent())) {
        throw new Error("Execution resource connection closed");
      }
      return id;
    }, () => activeServices?.getOptional(ITerminalService), (hostId) => resolveBotProjectConnection(hostId)?.owner);
    reverse.registerChannel(executionBotChannel, {
      call<T>(ctx: string, command: string, args: unknown) {
        return runHostRequest(() => resources.botChannel.call<T>(ctx, command, args));
      },
      listen<T>(ctx: string, event: string, args: unknown) {
        if (closed || hasDisposedHostResources || hostIdleProbe) throw new Error("Bot route closed");
        return resources.botChannel.listen<T>(ctx, event, args);
      },
    });
    reverse.registerChannel(executionNativeChannel, createExecutionWindowChannel({
      hasTerminalsUnder: (path) => runHostRequest(() => resources.hasTerminalsUnder(path)),
      activeTasks: () => runHostRequest(async () => resources.activeTasks()),
      withAppControl: (id, request) => runHostRequest(() => {
        const page = nativeBindings();
        const handle = windowAppControl;
        if (!handle || !page || page.executionId !== id) throw new Error("AppControl renderer unavailable");
        return attachmentContext.run({
          agent: page.agent, isCurrent: page.renderer, localDesktop: true, executionId: id,
        }, () => request(handle));
      }),
      current: (id) => !closed && executionLink?.routeId === routeId && nativeBindings()?.executionId === id,
      authorize: authorizeLocalMediaPreviewPath,
      browser: {
        list: (input) => browserControlExecutor.list(input, true),
        execute: (input) => browserControlExecutor.execute(input, "execution-root"),
      },
    }));
    reverse.ready();
    const close = () => {
      if (closed) return;
      closed = true;
      reverse.dispose();
      rpc.dispose();
      protocol.disconnect();
      if (executionLink?.routeId !== routeId) return;
      for (const pending of pendingServicePorts.values()) {
        if (pending.scope.kind === "local") cancelStagedPort(pending.attachmentId);
      }
      if (executionSurface) failExecution("Local execution connection lost");
    };
    port.once("close", close);
    rpc.onDidInitialize(() => {
      // 两个冷启动允许任意顺序。上游就绪前仅暂存端口，不能让已换代页面留下待发送的 RPC。
      if (!closed && executionLink?.routeId === routeId) publishPendingLocalPorts();
    });
    executionLink = {
      routeId, close, resources, rootExited: false,
      get closed() { return closed; },
      ready: () => !closed && rpc.isInitialized,
      client: createResidentExecutionClient(channel,
        (error) => failExecution("failed to bind local execution connection", error)),
    };
    return;
  }
  pendingExecutionPorts.set(routeId, port);
  port.once("close", () => {
    if (pendingExecutionPorts.get(routeId) === port) retireExecutionPort(routeId);
    const peer = executionPeers.get(routeId);
    if (peer?.port === port) peer.close();
  });
  // 修复原因（2026-12-27）：无窗根没有窗口数据库 coordinator。后开的窗口以组合发布为屏障。
  if (activeServices && rawLocalAgent) publishExecutionPort(routeId, port);
}

// 仅适用于装配时的内部依赖。Renderer 的频道已由独立 connectionScope 替换，不能走此表。
// 索引监听虽可由某次 initializeWorkspace 触发，却属于 Host syncer；用触发页面的连接会在
// 关页时一并撤掉终态监听，留下永远不归零的 running 计数。绝不在这里放入业务写方法。
const hostIndexSubscriptions = new Set<keyof IZCodeAgentService>([
  "onDynamicSessionsIndexFrame", "onDynamicWorkspaceConfigFrame", "subscribeSessionsIndexV4",
  "subscribeWorkspaceConfigV4", "unsubscribeSessionsIndexV4", "unsubscribeWorkspaceConfigV4",
  "resyncSessionsIndexV4", "resyncWorkspaceConfigV4",
]);

function decorateLocalAgentService(raw: IZCodeAgentService): IZCodeAgentService {
  // 修复原因（2026-12-27）：窗口只开源连接，不在管理代理之上再造一个 resident owner。
  rawLocalAgent = raw;
  if (executionLink) {
    internalExecution = executionLink.client.open(raw, "desktop-continuous", "internal");
  } else {
    internalResidentAgent = createSessionResidentAgentService(raw, sessionResidentBridge, "desktop-continuous", "host-internal");
  }
  const internal = internalExecution?.service ?? internalResidentAgent;
  if (!internal) throw new Error("Internal execution unavailable");
  // 下游服务长期持有同一个依赖。必须在调用时（而非装配或取方法时）选身份；
  // 端口关闭后在途 continuation 仍拿原来的已撤销代理，不能继承另一窗口或内部调用的权限。
  return new Proxy(internal, {
    get(target, key) {
      const member = Reflect.get(target, key);
      if (typeof key !== "string" || typeof member !== "function") return member;
      if (key === "disposeAll" || key === "disposeAllAndWait" || key === "hasActiveCuaOperationTurn") {
        return member.bind(target);
      }
      return (...args: unknown[]) => {
        // 目录释放仅由受管删除服务在租约检查后调用；绝不把发起页面的 desktop 凭据当作内部授权。
        const caller = key === "releaseSessionsUnderDirectory" || hostIndexSubscriptions.has(key as keyof IZCodeAgentService)
          ? undefined : attachmentContext.getStore();
        const agent = caller?.agent ?? target;
        const invoke = () => {
          // 批量撤销先摘注册表再逐个 dispose；此时被撤销的异步转调也不能触碰共享 Agent。
          if (caller && !caller.isCurrent()) throw new Error("fault.connection.closed");
          return Reflect.apply(Reflect.get(agent, key), agent, args);
        };
        // 修复原因（2026-12-27）：反射调用的返回值未知，仅普通请求在准入后转为 Promise，事件仍同步注册。
        return /^on[A-Z]/.test(key) ? invoke() : runHostRequest(() => Promise.resolve(invoke()));
      };
    },
  });
}

// 只供 Main 的私有 parentPort 调用，不注册到 renderer/远控可访问的服务集合。
let desktopDataBaseDirMigration:
  | ReturnType<typeof createSettingServiceWithMigrations>["migrateDesktopDataBaseDir"]
  | undefined;
// 扩展门面（docs/plugins/extension-host.md）：InitLocal 建立服务后创建，Host 退出时断开扩展进程端口。
let windowHostExtensions: WindowHostExtensions | null = null;
/**
 * Main 推送的实时界面语言，供 ZCode endpoint 请求的 X-Client-Language。
 * 过去 Host 用进程 Intl locale（Dock 启动无 LANG 会回退 en-US）；setting.json 写入可能滞后或失败，
 * 也不能代表当前界面，所以只认 Main 的 InitLocal 初值与 application-locale-changed 变更。
 */
let applicationLocale: Locale | undefined;
/**
 * InitLocal 没带 locale（或尚未到达）时的兜底：setting.json 里持久化的界面语言。
 * 以前这种情况下 NodeApiClient 回落到进程 Intl 系统语言，会和 UI 选的语言不一致。
 * 只作兜底，Main 推送的 applicationLocale 永远优先。
 */
let persistedApplicationLocale: Locale | undefined;
function resolveHostClientLanguage(): Locale | undefined {
  return applicationLocale ?? persistedApplicationLocale;
}
/**
 * Agent 回复语言（null 为未设置），应答 CLI 的 session/readReplyLanguage。
 * 值由 Main 持有；这里只认 InitLocal 初值与 reply-language-changed，不读 setting.json。
 */
let replyLanguage: string | null = null;
let activeHostApiNetworkTransport: HostApiNetworkTransport | null = null;
let sourceServerDirectory: SourceServerDirectory | null = null;
let sourceServerConnectionManager: SourceServerConnectionManager | null = null;
let sourceServerManagementService: SourceServerManagementService | null = null;
const sourceServerDisplayNameById = new Map<string, string>();
let sourceSettingsStateSubscription: IDisposable | null = null;
/** base attachment 上的 worktree router（docs/git/worktree.md §6.1）：本机服务 + 各在线远端设备。 */
let managedWorktreeRouter: ManagedWorktreeRouter | null = null;
const workspaceBindAbortControllers = new Map<string, AbortController>();
const projectNavigationAbortControllers = new Map<string, AbortController>();

function notifyProjectChange(): void {
  void activeServices
    ?.get(IBroadcastService)
    .send({ channel: "state:projects", payload: {} })
    .catch((error) => logger.warn("failed to notify project change", error));
}

/**
 * 在线、且握手声明 managedWorktrees 能力的远端设备的 worktree 服务（docs/git/worktree.md §8.4）。
 * SSH/WSL/Docker 的连接由 Manager 持有，Server 直连由窗口连接表持有；两者都是同一个 Core 的连接。
 */
function listManagedWorktreeSources(): Map<string, IManagedWorktreeService> {
  const sources = new Map<string, IManagedWorktreeService>();
  const add = (sourceServerId: string | undefined, owner: object | undefined) => {
    const service = (owner as IServiceAccessor | undefined)?.managedWorktreeService;
    if (sourceServerId && service && !sources.has(sourceServerId))
      sources.set(sourceServerId, service);
  };
  for (const state of sourceServerConnectionManager?.listStates() ?? []) {
    if (state.state !== "online" || !state.sourceServerId) continue;
    add(
      state.sourceServerId,
      sourceServerConnectionManager?.getOnlineConnection(state.sourceServerId)?.services,
    );
  }
  for (const connection of windowRemoteConnectionRegistry.listConnections()) {
    if (connection.state !== "online" || !connection.sourceServerId) continue;
    add(
      connection.sourceServerId,
      windowRemoteConnectionRegistry
        .getOnlineSource(connection.sourceServerId)
        ?.capabilities?.physicalOwner?.(),
    );
  }
  return sources;
}

/** Bot 只取得当前 Source 代际，不拥有连接，也不创建 logical tab。 */
function resolveBotProjectConnection(hostId: string): BotProjectConnection | undefined {
  const serverId = parseRemoteWorkspaceIdentity(
    buildRemoteHostWorkspaceIdentity(hostId, "/"),
  )?.sourceServerId;
  if (!serverId) return undefined;
  const registered = windowRemoteConnectionRegistry.getOnlineSource(serverId);
  if (registered) {
    const services = registered.services;
    return {
      owner: registered.capabilities?.physicalOwner?.() ?? services,
      taskService: createControllerRoutedTaskService(services.get(IZCodeTaskService), {
        kind: "local",
      }),
      modelSelectionService: services.get(IModelSelectionService),
      agentService: services.get(IZCodeAgentService),
      bindWorkspace: async (target) => {
        await registered.capabilities?.bindWorkspaceIdentity?.({
          workspacePath: target.workspacePath,
          stableWorkspaceIdentity: target.workspaceIdentity,
          routeWorkspaceIdentity: target.workspaceIdentity,
        });
      },
    };
  }
  const connection = sourceServerConnectionManager?.getOnlineConnection(serverId);
  if (!connection) return undefined;
  return {
    owner: connection.services,
    taskService: createControllerRoutedTaskService(connection.services.zcodeTaskService, {
      kind: "local",
    }),
    modelSelectionService: connection.services.modelSelectionService,
    agentService: connection.services.zcodeAgentService,
    bindWorkspace: async (target) => {
      await connection.services.sourceServerWorkspaceService.resolveWorkspace({
        workspacePath: target.workspacePath,
      });
    },
  };
}

function requireActiveHostApiNetworkTransport(): HostApiNetworkTransport {
  if (!activeHostApiNetworkTransport) {
    // Bug 原因：Source Server release 下载若在 Host 网络策略之外回退 global fetch，会绕过设置页代理。
    throw new Error("Window Host network transport is not initialized");
  }
  return activeHostApiNetworkTransport;
}

/** 本地 host services 的资源遥测订阅；远端连接的订阅由各自的 connection handle 持有。 */
// 资源管理器采样只在 main 请求时执行一次，Host 不维护任何周期定时器。
const hostResourceUsageResponder = createHostResourceUsageResponder({
  getAgentService: () => activeServices?.getOptional(IZCodeAgentService),
  postMessage: (message) => parentPort?.postMessage(message),
});
let activeSessionRealtimePort: ReturnType<typeof createTaskRealtimeBridgeForHostInit> = null;
let hasDisposedHostResources = false;
let disposeHostResourcesInFlight: Promise<HostShutdownResult> | null = null;

async function disposeHostRemoteConnection(connection: HostRemoteConnection): Promise<void> {
  connection.dispose();
}

async function createWindowRemoteConnectionHandle(params: {
  target: RemoteTarget;
  membershipIntent?: "add" | "retain";
  existingSourceServerId?: string;
  remoteAssets: RemoteAssetDirs;
  signal: AbortSignal;
  confirmSourceServerInstall?: boolean;
}): Promise<WindowRemoteConnectionHandle<ServiceCollection, HostRemoteConnectionCapabilities>> {
  const hostServices = activeServices;
  const directory = sourceServerDirectory;
  const manager = sourceServerConnectionManager;
  if (!hostServices || hasDisposedHostResources) throw new Error("Local Host services are not initialized.");
  const assertConnecting = () => {
    params.signal.throwIfAborted();
    if (hasDisposedHostResources || activeServices !== hostServices ||
        sourceServerDirectory !== directory || sourceServerConnectionManager !== manager) {
      throw new Error("Remote connection Host changed during startup");
    }
  };
  assertConnecting();
  const closeListeners = new Set<(event: WindowRemoteConnectionCloseEvent) => void>();
  const reconnectListeners = new Set<() => void>();
  let topicResourceRelay: ReturnType<typeof createWindowTopicResourceRelay> | undefined;
  const notifyClose = (event: WindowRemoteConnectionCloseEvent) => {
    topicResourceRelay?.dispose();
    for (const listener of closeListeners) {
      listener(event);
    }
  };
  let connection: HostRemoteConnection;
  let managedProfile: import("@zcode/shared").ConnectionProfile | undefined;
  let reusedConnectionTarget: RemoteTarget | undefined;
  let managerStateSubscription: { dispose(): void } | undefined;
  let managerConnectionInvalidatedSubscription: { dispose(): void } | undefined;
  let managerReconnectSubscription: { dispose(): void } | undefined;
  let services: ServiceCollection;
  let lastNotifiedRecoveryAttempt = 0;
  let disposed = false;
  let sourceClosed = false;
  let projectSubscription: { dispose(): void } | undefined;
  const detachOwnSourceSettings = () => {
    const sourceId = connection?.serverInfo.serverId;
    if (!sourceId || params.target.kind !== "server") return;
    const current = windowRemoteConnectionRegistry.getOnlineSource(sourceId);
    if (!current || current.services === services)
      windowHostAttachmentRegistry.detachSourceSettingsAttachments(sourceId);
  };
  if (params.target.kind === "server") {
    if (params.existingSourceServerId) throw new Error("project.host-offline");
    const admission = await prepareRemoteServerConnection({
      service: hostServices.get(IRemoteProjectService),
      credentials: hostServices.get(ICredentialService),
      target: params.target,
      intent: params.membershipIntent ?? "add",
    });
    assertConnecting();
    topicResourceRelay = createWindowTopicResourceRelay({
      getPeerAgentService: () => connection?.services.zcodeAgentService,
      resolveServices: (scope) => windowRemoteConnectionRegistry.resolveScopedServices(scope),
      getBots: () => activeServices?.getOptional(IBotsService),
    });
    try {
      connection = await connectServerRemote(admission.target, {
        signal: params.signal,
        fetchImpl: requireActiveHostApiNetworkTransport().fetch,
        commitMembership: admission.commit,
        topicResourceChannel: topicResourceRelay.channel,
        onClose: ({ code, reason }) => {
          sourceClosed = true;
          detachOwnSourceSettings();
          notifyClose({ exitCode: code, signal: null, ...(reason ? { error: reason } : {}) });
        },
      });
    } catch (error) {
      topicResourceRelay.dispose();
      throw error;
    }
  } else {
    if (!directory || !manager) throw new Error("Source Server manager 尚未初始化");
    const existingProfile = params.existingSourceServerId
      ? (await directory.snapshot()).profiles.find(
          (item) => item.sourceServerId === params.existingSourceServerId,
        )
      : undefined;
    assertConnecting();
    const existingConnection = params.existingSourceServerId
      ? manager.getOnlineConnection(params.existingSourceServerId)
      : undefined;
    if (params.existingSourceServerId && (!existingProfile || !existingConnection))
      throw new Error("project.host-offline");
    const { profile, connection: managed } =
      existingProfile && existingConnection
        ? { profile: existingProfile, connection: existingConnection }
        : await connectSourceServerTarget(directory, manager, {
            membershipIntent: params.membershipIntent,
            target: params.target,
            allowInstall: params.confirmSourceServerInstall === true,
            resolveRelease: async (probe, target, options) =>
              await resolveSourceServerReleaseAsset(
                probe,
                params.remoteAssets,
                target,
                {
                  fetch: requireActiveHostApiNetworkTransport().fetch,
                },
                options,
              ),
            context: {
              signal: params.signal,
              onLog: (event) => {
                const progress =
                  event.progress == null
                    ? ""
                    : ` ${(Math.max(0, Math.min(1, event.progress)) * 100).toFixed(1)}%`;
                // 上传与本机下载的进度消息自带百分比和速度，原样输出。
                const message =
                  event.progress == null || /^(?:upload|download) progress:/u.test(event.message)
                    ? `[source-server:${event.phase}] ${event.message}`
                    : `[source-server:${event.phase}] upload progress (${event.message}):${progress}`;
                remoteConnectionProgressContext.report(event.level ?? "info", [message]);
              },
            },
          });
    assertConnecting();
    const sourceDirectorySnapshot = await directory.snapshot();
    assertConnecting();
    // 目录 IO 期间发生物理重连，旧 services 还没有装上换代监听，不能再作为当前入口发布。
    if (manager.getOnlineConnection(managed.sourceServerId)?.services !== managed.services) {
      throw new Error("project.host-offline");
    }
    managedProfile = profile;
    reusedConnectionTarget = managed.reusedConnectionTarget;
    for (const server of sourceDirectorySnapshot.servers) {
      sourceServerDisplayNameById.set(server.sourceServerId, server.displayName);
    }
    managerStateSubscription = manager.onDidChangeState((state) => {
      if (state.profileId !== profile.profileId) return;
      if (state.state === "online") {
        lastNotifiedRecoveryAttempt = 0;
        return;
      }
      const closeEvent = createSourceServerRecoveryCloseEvent(state);
      if (!closeEvent) return;
      if (state.state === "retrying" && state.recoveryAttempt === lastNotifiedRecoveryAttempt) {
        return;
      }
      if (state.state === "retrying") {
        lastNotifiedRecoveryAttempt = state.recoveryAttempt ?? lastNotifiedRecoveryAttempt;
      }
      notifyClose(closeEvent);
    });
    connection = {
      serverInfo: managed.serverInfo,
      services: managed.services,
      dispose() {
        // Bug 原因：Window registry handle 是 logical/attachment lease，不是 Source connection owner。
        // 旧 entry 取消或迟到恢复时若调用 manager.disconnect，会拆掉新 entry 正在共享的
        // Source。真实物理连接由 SourceServerConnectionManager 在显式断开或 Host shutdown 回收。
      },
    };
    managerConnectionInvalidatedSubscription = manager.onDidInvalidateConnection((event) => {
      if (event.sourceServerId !== managed.sourceServerId || disposed) return;
      // Bug 原因：物理 Source connection 被更新或其当前 Profile 被删除时，若不先按
      // Source 通知 Registry，已有 logical workspace 会继续以 online 状态持有失效 services。
      // 只有显式列出的原因可恢复：更新与重启远端服务完成后由 reconnect 换代。删除当前 Profile
      // 属于用户显式断开，必须发布 terminal close；未来新增的原因默认不可恢复，需在此显式声明。
      notifyClose({
        exitCode: null,
        signal: null,
        recoverable: event.reason === "update" || event.reason === "restart",
      });
    });
    managerReconnectSubscription = manager.onDidReconnect((reconnected) => {
      if (reconnected.sourceServerId !== managed.sourceServerId || disposed) return;
      connection = {
        serverInfo: reconnected.serverInfo,
        services: reconnected.services,
        dispose() {
          // 同上：只释放当前 wrapper 的订阅，不跨 lease 关闭共享 Source。
        },
      };
      services = createServerRemoteWorkspaceServiceCollection({
        connectionServices: reconnected.services,
        virtualProjects: reconnected.serverInfo.capabilities.virtualProjects,
        serverId: reconnected.serverInfo.serverId,
        sourceServices: activeServices ?? undefined,
        targetKind: params.target.kind,
      });
      lastNotifiedRecoveryAttempt = 0;
      for (const listener of reconnectListeners) listener();
    });
  }

  try {
    assertConnecting();
    if (sourceClosed) throw new Error("project.host-offline");
  } catch (error) {
    // 握手完成与发布之间也能撤销；这里只撤本次逻辑订阅，不断开 manager 的共享连接。
    topicResourceRelay?.dispose();
    managerStateSubscription?.dispose();
    managerConnectionInvalidatedSubscription?.dispose();
    managerReconnectSubscription?.dispose();
    await disposeHostRemoteConnection(connection);
    throw error;
  }

  services = createServerRemoteWorkspaceServiceCollection({
    connectionServices: connection.services,
    virtualProjects: connection.serverInfo.capabilities.virtualProjects,
    serverId: connection.serverInfo.serverId,
    targetKind: params.target.kind,
    sourceServices: activeServices ?? undefined,
  });
  if (params.target.kind === "server") {
    projectSubscription = connection.services.broadcastService.onMessage((event) => {
      if (!disposed && !sourceClosed && event.channel === "state:projects") notifyProjectChange();
    });
  }
  // 桌面 attachment 对远端媒体走 Host loopback Range 数据面；services 会随 Source 重连换代，
  // 工厂在调用时再取当前 file service。server 直连保持 renderer inline 读取。
  const remoteMediaPreviewFactory =
    params.target.kind === "server" || !remoteMediaRangePreviewEnabled
      ? undefined
      : (scope: Extract<WindowHostAttachmentScope, { kind: "remote" }>) =>
          createRemoteMediaPreviewProxy({
            fileService: services.get(IFileService),
            logger: {
              debug: (message, metadata) => {
                if (process.env.NODE_ENV !== "production") logger.info(message, metadata);
              },
              warn: (message, metadata) => logger.warn(message, metadata),
            },
            scope,
            requestLimiter: hostRemoteMediaRequestLimiter,
          });

  return {
    ...(reusedConnectionTarget ? { reusedConnectionTarget } : {}),
    get services() {
      return services;
    },
    capabilities: {
      sourceServerId: connection.serverInfo.serverId,
      physicalOwner: () => connection.services,
      get virtualProjects() {
        return connection.serverInfo.capabilities.virtualProjects;
      },
      ...(remoteMediaPreviewFactory ? { remoteMediaPreviewFactory } : {}),
      persistentSourceConnection: true,
      ...(managedProfile ? { profileId: managedProfile.profileId } : {}),
      ...(managedProfile
        ? {
            promptAttachmentTransferFactory: (
              scope: Extract<WindowHostAttachmentScope, { kind: "remote" }>,
            ) => {
              if (!sourceServerConnectionManager) throw new Error("Source Server is unavailable");
              return createRemotePromptAttachmentTransferService(
                sourceServerConnectionManager.getFileTransfer(connection.serverInfo.serverId),
                {
                  scope,
                  onJanitorError: (error) => logger.warn("remote attachment janitor failed", error),
                },
              );
            },
          }
        : {}),
      bindWorkspaceIdentity: async (input) => {
        // 两条 transport 共用同一取消边界。等待期间连接可被重建，不能拿旧目录确认新代。
        input.signal?.throwIfAborted();
        const current = connection;
        await current.services.sourceServerWorkspaceService.resolveWorkspace({
          workspacePath: input.workspacePath,
        });
        input.signal?.throwIfAborted();
        if (disposed || sourceClosed || hasDisposedHostResources || connection !== current) {
          throw new Error("project.host-offline");
        }
      },
      ...(managedProfile && directory
        ? {
            recordWorkspaceOpen: async (input) => {
              await directory.recordWorkspaceOpen({
                profileId: managedProfile!.profileId,
                sourceServerId: connection.serverInfo.serverId,
                ...input,
              });
            },
          }
        : {}),
    },
    onDidClose(listener) {
      closeListeners.add(listener);
      return { dispose: () => closeListeners.delete(listener) };
    },
    onDidReconnect(listener) {
      reconnectListeners.add(listener);
      return { dispose: () => reconnectListeners.delete(listener) };
    },
    async dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      detachOwnSourceSettings();
      topicResourceRelay?.dispose();
      closeListeners.clear();
      reconnectListeners.clear();
      managerStateSubscription?.dispose();
      managerConnectionInvalidatedSubscription?.dispose();
      managerReconnectSubscription?.dispose();
      projectSubscription?.dispose();
      await disposeHostRemoteConnection(connection);
    },
  };
}

// 项目树/发送前目录解析的远端身份登记，按物理连接去重（见 createRemoteIdentityRegistrationCache）。
// Registry 路径带 Host 目录的 legacy hint，Manager 路径不带；两者分开缓存，各自的首次登记请求保持不变。
// 工作区打开（prepareWorkspaceIdentity）不走这里，打开时仍按 R3 §9.2 惰性合并旧变体。
const registryProjectIdentityRegistrations = createRemoteIdentityRegistrationCache();
const managerProjectIdentityRegistrations = createRemoteIdentityRegistrationCache();

const windowRemoteConnectionRegistry = createWindowRemoteConnectionRegistry<
  ServiceCollection,
  HostRemoteConnectionCapabilities
>({
  connect: (request) => createWindowRemoteConnectionHandle(request),
  createId: randomUUID,
  onConnectionChanged: () => {
    notifyProjectChange();
    // Server 直连的上线、换代与断开只经这里通知；worktree router 按当前连接重新订阅（§8.4）。
    managedWorktreeRouter?.syncSources();
  },
  resolveSourceServerId: (handle) => handle.capabilities?.sourceServerId,
  shouldKeepConnectionAlive: (handle) => handle.capabilities?.persistentSourceConnection === true,
  prepareWorkspaceIdentity: async (handle, input) => {
    // 连接向导据此显示“打开项目目录”这一步；失败（含超时）时同一步标红。只在连接请求的上下文内上报。
    remoteConnectionProgressContext.report("info", [
      `[source-server:workspace] Preparing ${input.workspacePath}`,
    ]);
    try {
      await prepareRemoteWorkspaceIdentity(
        handle.services.get(IFileService),
        input,
        handle.capabilities?.bindWorkspaceIdentity,
      );
    } catch (error) {
      if (!input.signal?.aborted) {
        remoteConnectionProgressContext.report("error", [
          `[source-server:workspace] ${error instanceof Error ? error.message : String(error)}`,
        ]);
      }
      throw error;
    }
  },
  releaseWorkspace: async (services, context) => {
    await services.get(IZCodeTaskService).releaseWorkspacePreparation({
      workspacePath: context.workspacePath,
      ...(context.workspaceIdentity ? { workspaceIdentity: context.workspaceIdentity } : {}),
      provider: "glm",
    });
    logger.info(
      `released WSL workspace runtime, workspaceKey=${context.workspaceIdentity?.trim() || context.workspacePath}`,
    );
  },
  onWorkspaceReleaseError: (context, error) => {
    logger.warn(
      `failed to release WSL workspace runtime, workspaceKey=${context.workspaceIdentity?.trim() || context.workspacePath}`,
      error,
    );
  },
  onSessionClosed: (event) => {
    // logical session 已离线时 attachment 仍持有旧 services/订阅；后续 sessionId
    // 换代只释放 transport，无法按旧 ID 找回这些端口。Host 在失效源头统一关闭所有 clientMode。
    detachRemoteCronSubscriptions(event.remoteSessionId);
    windowHostAttachmentRegistry.detachRemoteSessionAttachments(event.remoteSessionId);
    const session = windowRemoteConnectionRegistry.getSession(event.remoteSessionId);
    if (session?.workspacePath && session.workspaceIdentity) {
      windowHostControllerRuntime.disconnectSource({
        kind: "remote",
        ...(session.sourceServerId ? { sourceServerId: session.sourceServerId } : {}),
        remoteSessionId: event.remoteSessionId,
        workspacePath: session.workspacePath,
        workspaceIdentity: session.workspaceIdentity,
      });
    }
    parentPort?.postMessage({
      type: HostResponseTypes.RemoteWorkspaceClosed,
      remoteSessionId: event.remoteSessionId,
      reason: "connection-closed",
      exitCode: event.exitCode,
      signal: event.signal,
      ...(event.recoverable !== undefined ? { recoverable: event.recoverable } : {}),
      ...(event.error ? { error: event.error } : {}),
      ...(event.recoveryAttempt ? { recoveryAttempt: event.recoveryAttempt } : {}),
      ...(event.recoveryLimit ? { recoveryLimit: event.recoveryLimit } : {}),
      ...(event.recoveryBudgetExhausted !== undefined
        ? { recoveryBudgetExhausted: event.recoveryBudgetExhausted }
        : {}),
      ...(event.reasonCode ? { reasonCode: event.reasonCode } : {}),
      ...(event.retryable !== undefined ? { retryable: event.retryable } : {}),
    });
    logWindowHostTopology("remote-connection-closed");
  },
  onSessionReconnected: async ({
    previous,
    current,
    services: currentServices,
    isCurrent,
    commit,
  }) => {
    if (
      !previous.workspacePath ||
      !previous.workspaceIdentity ||
      !current.workspacePath ||
      !current.workspaceIdentity
    ) {
      throw new Error("Source 重连换代缺少 workspace scope");
    }
    const previousScope = {
      kind: "remote" as const,
      ...(previous.sourceServerId ? { sourceServerId: previous.sourceServerId } : {}),
      remoteSessionId: previous.remoteSessionId,
      workspacePath: previous.workspacePath,
      workspaceIdentity: previous.workspaceIdentity,
    };
    const currentScope = {
      kind: "remote" as const,
      ...(current.sourceServerId ? { sourceServerId: current.sourceServerId } : {}),
      ...(current.sourceServerId && sourceServerDisplayNameById.get(current.sourceServerId)
        ? {
            serverDisplayName: sourceServerDisplayNameById.get(current.sourceServerId),
          }
        : {}),
      remoteSessionId: current.remoteSessionId,
      workspacePath: current.workspacePath,
      workspaceIdentity: current.workspaceIdentity,
    };
    await windowHostControllerRuntime.replaceDisconnectedSource(
      previousScope,
      {
        scope: currentScope,
        taskService: currentServices.get(IZCodeTaskService),
        agentService: currentServices.getOptional(IZCodeAgentService),
        sourceAvailability: "online",
      },
      {
        canCommit: isCurrent,
        rollbackOnFailure: true,
      },
    );
    if (!commit()) {
      throw new Error("Source 重连换代在 Controller 提交后失去 Registry owner");
    }
    try {
      parentPort?.postMessage({
        type: HostResponseTypes.RemoteWorkspaceReconnected,
        previousRemoteSessionId: previous.remoteSessionId,
        descriptor: {
          ...(current.sourceServerId ? { sourceServerId: current.sourceServerId } : {}),
          remoteSessionId: current.remoteSessionId,
          target: current.target,
          workspacePath: current.workspacePath,
          workspaceIdentity: current.workspaceIdentity,
          generation: current.generation,
        },
      });
    } catch (error) {
      // Controller 已提交新 generation 后不能再让 Registry 回滚；parentPort 失效意味着
      // Window Host 与 Main 的进程通道正在终止，交给既有 Host shutdown 回收全部 owner。
      logger.error("failed to publish committed remote workspace replacement", error);
    }
    logWindowHostTopology("remote-connection-reconnected");
  },
  onSessionReconnectError: (error) => {
    logger.warn("failed to replace Source Server logical sessions after reconnect", error);
  },
});

const windowHostControllerRuntime = createWindowHostControllerRuntime({
  createId: randomUUID,
  readHostTaskList: (query) => {
    if (!activeServices) throw new Error("Window Host services unavailable");
    return activeServices.get(IZCodeTaskService).listTaskList(query);
  },
  onSourceError: (scope, operation, error) => {
    logger.warn(
      `window Controller source ${operation} failed, scope=${scope.kind}, workspaceKey=${scope.workspaceIdentity?.trim() || scope.workspacePath}`,
      error,
    );
  },
  // 归档 / 删除任务只改 task index，tab 仍挂在原任务名下：任务离开列表后没有 scope 能显示它，
  // 出声的 tab 又受 residency 保护不被逐出，页面会一直在后台播放。Controller 收到任务归档/删除事实后由这里关闭属主 tab。
  onTasksArchivedOrDeleted: (scope, taskIds) => {
    const workspaceKey = scope.workspaceIdentity?.trim() || scope.workspacePath;
    for (const taskId of taskIds) {
      void browserControlMainBridge
        .execute({
          sessionId: taskId,
          workspaceKey,
          workspacePath: scope.workspacePath,
          ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
          ...(scope.kind === "remote" && scope.remoteSessionId
            ? { remoteSessionId: scope.remoteSessionId }
            : {}),
          command: { method: "closeSession", closeTabs: true },
        }, "controller-cleanup")
        .then((result) => {
          if (!result.ok) {
            logger.warn(
              `archived/deleted task browser tabs cleanup failed, taskId=${taskId}, code=${result.error?.code ?? "unknown"}`,
            );
          }
        })
        .catch((error) =>
          logger.warn(`archived/deleted task browser tabs cleanup failed, taskId=${taskId}`, error),
        );
    }
  },
  resolveSource: (scope) => {
    const remoteSession = windowRemoteConnectionRegistry.findSessionForWorkspace(scope);
    if (remoteSession?.workspacePath && remoteSession.workspaceIdentity) {
      const controllerScope = {
        kind: "remote" as const,
        ...(remoteSession.sourceServerId ? { sourceServerId: remoteSession.sourceServerId } : {}),
        ...(remoteSession.sourceServerId &&
        sourceServerDisplayNameById.get(remoteSession.sourceServerId)
          ? {
              serverDisplayName: sourceServerDisplayNameById.get(remoteSession.sourceServerId),
            }
          : {}),
        remoteSessionId: remoteSession.remoteSessionId,
        workspacePath: remoteSession.workspacePath,
        workspaceIdentity: remoteSession.workspaceIdentity,
      };
      if (remoteSession.sourceAvailability !== "online") {
        return {
          scope: controllerScope,
          sourceAvailability: "offline" as const,
        };
      }
      const services = windowRemoteConnectionRegistry.resolveScopedServices(controllerScope);
      return {
        scope: controllerScope,
        taskService: services.get(IZCodeTaskService),
        agentService: services.getOptional(IZCodeAgentService),
        sourceAvailability: "online" as const,
      };
    }
    // 远程 history scope 未连接或已被移除时，绝不能落回本地 tasks-index。
    if (scope.workspaceIdentity && isRemoteWorkspaceIdentity(scope.workspaceIdentity)) {
      // 项目树不要求打开 workspace tab；列表命令可复用稳定 Source 的现有物理连接，不能伪造 logical session。
      const identity = parseRemoteWorkspaceIdentity(scope.workspaceIdentity);
      const connection =
        identity?.kind === "server" &&
        identity.sourceServerId &&
        identity.workspacePath === scope.workspacePath
          ? sourceServerConnectionManager?.getOnlineConnection(identity.sourceServerId)
          : undefined;
      const registered =
        identity?.kind === "server" &&
        identity.sourceServerId &&
        identity.workspacePath === scope.workspacePath
          ? windowRemoteConnectionRegistry.getOnlineSource(identity.sourceServerId)
          : undefined;
      if (identity?.kind === "server" && identity.sourceServerId && (connection || registered))
        return {
          scope: {
            kind: "remote" as const,
            sourceServerId: identity.sourceServerId,
            workspacePath: scope.workspacePath,
            workspaceIdentity: scope.workspaceIdentity,
          },
          taskService:
            connection?.services.zcodeTaskService ?? registered!.services.get(IZCodeTaskService),
          agentService:
            connection?.services.zcodeAgentService ??
            registered!.services.getOptional(IZCodeAgentService),
          sourceAvailability: "online" as const,
        };
      return null;
    }
    const taskService = activeServices?.getOptional(IZCodeTaskService);
    if (!taskService) {
      return null;
    }
    return {
      scope: {
        kind: "local" as const,
        workspacePath: scope.workspacePath,
        ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
      },
      taskService,
      agentService: activeServices?.getOptional(IZCodeAgentService),
      sourceAvailability: "online" as const,
    };
  },
});

// 手机 project.readTree 叠加实时待处理交互；只有手机 attachment 存在时才监听投影并广播。
const webRemoteProjectTreeActivity = createWebRemoteProjectTreeActivityBridge({
  readRows: () => windowHostControllerRuntime.readTaskRows(),
  subscribeRows: (onChange) => windowHostControllerRuntime.subscribeTaskRows(onChange),
  notifyProjectChange,
});

function createControllerRoutedTaskService(
  base: IZCodeTaskService,
  attachmentScope: WindowHostAttachmentScope,
  // 内部任务用进程门面；端口任务跨越地址解析后仍要经过原 attachment 的撤销检查。
  controller: IWindowControllerService = windowHostControllerRuntime.service,
): IZCodeTaskService {
  const route = async (
    params: {
      taskId: string;
      workspacePath: string;
      workspaceIdentity?: string;
    },
    mutation:
      | { kind: "pin"; pinned: boolean }
      | { kind: "archive"; archived: boolean }
      | { kind: "delete" }
      | { kind: "mark-read"; expectedUnreadAt?: number }
      | { kind: "mark-unread" },
  ) =>
    controller.mutateTask({
      address: await windowHostControllerRuntime.resolveTaskAddress({
        taskId: params.taskId,
        workspacePath: params.workspacePath,
        ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
        attachmentScope,
      }),
      mutation,
    });

  return new Proxy(base, {
    get(target, property, receiver) {
      if (property === "setTaskPinned") {
        return async (params: Parameters<IZCodeTaskService["setTaskPinned"]>[0]) => {
          const meta = await route(params, {
            kind: "pin",
            pinned: params.pinned,
          });
          if (!meta) throw new Error("pin mutation 后 task 投影缺失");
          return meta;
        };
      }
      if (property === "archiveTask" || property === "unarchiveTask") {
        return async (
          params:
            | Parameters<IZCodeTaskService["archiveTask"]>[0]
            | Parameters<IZCodeTaskService["unarchiveTask"]>[0],
        ) => {
          const meta = await route(params, {
            kind: "archive",
            archived: property === "archiveTask",
          });
          if (!meta) throw new Error("archive mutation 后 task 投影缺失");
          return meta;
        };
      }
      if (property === "deleteTask") {
        return async (params: Parameters<IZCodeTaskService["deleteTask"]>[0]) => {
          await route(params, { kind: "delete" });
        };
      }
      if (property === "deleteArchivedTasks") {
        return async (params: Parameters<IZCodeTaskService["deleteArchivedTasks"]>[0]) => {
          if (params.taskIds.length === 0) {
            return { deletedTaskIds: [], skippedTaskIds: [], failedTaskIds: [] };
          }
          return controller.deleteArchivedTasks({
            address: await windowHostControllerRuntime.resolveTaskAddress({
              workspacePath: params.workspacePath,
              workspaceIdentity: params.workspaceIdentity,
              taskId: params.taskIds[0]!,
              attachmentScope,
              allowMissingTask: true,
            }),
            taskIds: params.taskIds,
          });
        };
      }
      if (property === "deleteArchivedTask") {
        return async (params: Parameters<IZCodeTaskService["deleteArchivedTask"]>[0]) =>
          controller.deleteArchivedTask({
            address: await windowHostControllerRuntime.resolveTaskAddress({
              ...params,
              attachmentScope,
              allowMissingTask: true,
            }),
          });
      }
      if (property === "setTaskUnread") {
        return async (params: Parameters<IZCodeTaskService["setTaskUnread"]>[0]) => {
          const meta = await route(
            params,
            params.unread
              ? { kind: "mark-unread" }
              : {
                  kind: "mark-read",
                  ...(params.expectedUnreadAt != null
                    ? { expectedUnreadAt: params.expectedUnreadAt }
                    : {}),
                },
          );
          if (!meta) throw new Error("unread mutation 后 task 投影缺失");
          return meta;
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      if (
        typeof value === "function" &&
        [
          "getBotGroupTaskBlockReason",
          "cancelBotGroupInput",
          "submitBotGroupInput",
          "readBotTopicSummaries",
        ].includes(String(property))
      ) {
        return (params: Record<string, unknown>) =>
          value.call(target, bindBotGroupTaskScope(params, attachmentScope));
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const terminalOwners = createWindowHostTerminalOwners((error) => {
  logger.warn("failed to dispose mobile terminal owner", error);
});

function exposeServicesOnMessagePort(
  port: Electron.MessagePortMain,
  services: ServiceCollection,
  clientMode: ZCodeAgentV4ClientMode,
  attachmentScope: WindowHostAttachmentScope,
  isCurrent: () => boolean,
  capabilities?: HostRemoteConnectionCapabilities,
  terminalOwnerId?: string,
): IDisposable {
  // 远端命令仍直达 Source；其 Controller 可能间接访问本地任务，也必须有自己的本地调用身份。
  const owner = rawLocalAgent;
  if (!owner || hasDisposedHostResources) throw new Error("Local execution Host unavailable");
  const localDesktop = clientMode === "desktop-continuous" && attachmentScope.kind === "local";
  const terminal = services.getOptional(ITerminalService);
  // 只允许手机的可信页面 owner 跨端口续用 PTY。桌面不能通过重绑继承前窗终端或读取手机 PTY。
  const mobileOwner = clientMode === "web-remote-replayable" ? terminalOwnerId : undefined;
  const terminalScope = terminal && !mobileOwner
    ? createTerminalScope(terminal, (error) => logger.warn("failed to dispose attachment terminal", error))
    : undefined;
  const scopedTerminal = terminal && mobileOwner
    ? terminalOwners.bind(mobileOwner,
        attachmentScope.kind === "remote" ? `remote:${attachmentScope.remoteSessionId}` : "local", terminal)
    : terminalScope?.service;
  const wrappedPort = wrapElectronPort(port);
  const protocol = new MessagePortProtocol(wrappedPort);
  // 频道及连接权限全部就位后才发送 Initialize；失败的端口不能影响已运行的宿主。
  const rawServer = new ChannelServer(protocol, "host", 1000, true);
  const server = new LoggingChannelServer(rawServer, logRpc);
  const attachmentAgent = executionLink ? owner : createSessionResidentAgentService(owner, sessionResidentBridge, clientMode);
  const peer = executionLink?.client.open(attachmentAgent, clientMode, localDesktop ? "desktop" : "observer");
  // 本地频道和 Task/Session 异步转调必须使用同一连接代；远端 agentService 本身仍直达 Source。
  const localAgent = peer?.service ?? attachmentAgent;
  const agentService =
    attachmentScope.kind === "local" ? localAgent : services.getOptional(IZCodeAgentService);
  const connectionContext = { connectionId: `host-rpc-${randomUUID()}`, clientMode };
  const connectionScope = agentService
    ? createZCodeAgentConnectionScope(agentService, connectionContext)
    : undefined;
  // 未读自动写入只归窗口 base renderer；手机和 remote facade 不能重复消费同一完成信号。
  const controllerAttachment = windowHostControllerRuntime.createAttachmentService(
    clientMode === "desktop-continuous" && attachmentScope.kind === "local",
    // 侧栏手动顺序只在桌面 renderer 偏好里；桌面上报后叠加到手机 readTree，手机 attachment 不能写。
    clientMode === "desktop-continuous"
      ? { onProjectDisplayOrder: (order) => webRemoteProjectTreeActivity.setProjectOrder(order) }
      : {},
  );
  const overrides = new Map<string, unknown>([
    [IWindowControllerService.channelName, controllerAttachment],
  ]);
  // 手机可从任意远端 workspace 重建 Root；侧栏组织服务仍归控制端，不能随当前执行 attachment 换库。
  if (
    clientMode === "web-remote-replayable" &&
    attachmentScope.kind === "remote" &&
    activeServices
  ) {
    overrides.set(IProjectService.channelName, activeServices.get(IProjectService));
    overrides.set(IRemoteProjectService.channelName, activeServices.get(IRemoteProjectService));
    overrides.set(ITaskGroupService.channelName, activeServices.get(ITaskGroupService));
  }
  // 远端媒体必须按 attachment 的 clientMode 选择数据面：桌面使用 Host loopback Range，手机保持 inline。
  const remoteMediaPreviewProxy =
    attachmentScope.kind === "remote" && clientMode === "desktop-continuous"
      ? capabilities?.remoteMediaPreviewFactory?.(attachmentScope)
      : undefined;
  if (remoteMediaPreviewProxy) {
    overrides.set(IMediaPreviewService.channelName, remoteMediaPreviewProxy.service);
  }
  // R3 的 Source 本地 transfer 无法读取 Desktop localPath；跨机 staging 必须在 owning
  // Window Host attachment 注入，复用当前 transport。桌面/手机不另建 runtime 或业务队列。
  const remotePromptAttachmentTransfer =
    attachmentScope.kind === "remote"
      ? capabilities?.promptAttachmentTransferFactory?.(attachmentScope)
      : undefined;
  const { dispose: disposePromptAttachmentTransfer, ...promptAttachmentService } =
    remotePromptAttachmentTransfer ?? {};
  if (remotePromptAttachmentTransfer) {
    // dispose 只属于 Host attachment 生命周期，不暴露为 Renderer RPC。
    overrides.set(IPromptAttachmentTransferService.channelName, promptAttachmentService);
  }
  const taskService = services.getOptional(IZCodeTaskService);
  if (taskService) {
    overrides.set(
      IZCodeTaskService.channelName,
      createControllerRoutedTaskService(taskService, attachmentScope, controllerAttachment),
    );
  }
  if (connectionScope) {
    overrides.set(IZCodeAgentService.channelName, connectionScope.service);
  }
  if (scopedTerminal) overrides.set(ITerminalService.channelName, scopedTerminal);
  const isWebRemoteAttachment = clientMode === "web-remote-replayable";
  const baseProjectService = isWebRemoteAttachment
    ? ((overrides.get(IProjectService.channelName) as IProjectService | undefined) ??
      services.getOptional(IProjectService))
    : undefined;
  if (baseProjectService) {
    overrides.set(
      IProjectService.channelName,
      webRemoteProjectTreeActivity.decorate(baseProjectService),
    );
  }
  const webRemoteProjectTreeRetention = isWebRemoteAttachment
    ? webRemoteProjectTreeActivity.retain()
    : undefined;
  let disposed = false;
  let flowUpdateChain = Promise.resolve();
  const forwardFlowState = (state: "saturated" | "drained" | "closed") => {
    if (!connectionScope) return Promise.resolve();
    const update = flowUpdateChain.then(() => connectionScope.setTransportFlowState(state));
    flowUpdateChain = update.catch((error) => {
      logger.warn("failed to forward attachment connection flow state", {
        state,
        message: error instanceof Error ? error.message : String(error),
      });
    });
    return update;
  };
  const flowStateDisposable = protocol.onFlowState((state) => {
    if (disposed) return;
    // MessagePort sideband 已在 protocol 层与 Uint8Array 分流；这里只把 owning scope
    // 的 edge 串行送往 CLI，不能由 control object 指定 connectionId。
    void forwardFlowState(state).catch(() => {});
  });
  const handle: IDisposable = {
    dispose() {
      if (disposed) return;
      disposed = true;
      // 先同步撤销这条连接，不能等背压链排空才让已经关闭的窗口失去写权。
      if (!peer) detachSessionResidentAgentService(attachmentAgent);
      if (peer) {
        void trackHostWork(() => peer.dispose()).catch((error) => logger.warn("execution detach failed", error));
      }
      flowStateDisposable.dispose();
      controllerAttachment.dispose();
      if (localDesktop) releaseRendererBindings(isCurrent);
      terminalScope?.dispose();
      webRemoteProjectTreeRetention?.dispose();
      if (disposePromptAttachmentTransfer) {
        void trackHostWork(disposePromptAttachmentTransfer).catch((error) => {
          logger.warn("failed to dispose remote attachment transfer", error);
        });
      }
      if (remoteMediaPreviewProxy) {
        void trackHostWork(() => remoteMediaPreviewProxy.dispose()).catch((error) => {
          logger.warn("failed to dispose remote media preview proxy", error);
        });
      }
      // close 排在所有已接收 SAT/DRN 之后；scope.dispose 自身会再次幂等确保 closed，
      // 但绝不让迟到 saturated 在 close 后复活 CLI pause state。
      void trackHostWork(async () => {
        await forwardFlowState("closed").catch(() => {}); // forwardFlowState 已记录失败。
        await connectionScope?.dispose();
      }).catch((error) => logger.warn("failed to dispose attachment connection", error));
      rawServer.dispose();
      protocol.disconnect();
    },
  };
  try {
    if (localDesktop) rendererBindings.set(isCurrent, createRendererBindings(isCurrent, localAgent, peer?.id));
    exposeWindowHostAttachmentServices({
      server,
      isCurrent,
      runRequest: (request) =>
        runHostRequest(() => {
          // 批量摘除会先移出注册表，再逐个 dispose，重入调用不能借这个间隙写入。
          if (disposed || !isCurrent()) throw new Error("fault.connection.closed");
          return attachmentContext.run({ agent: localAgent, isCurrent, localDesktop, executionId: peer?.id }, request);
        }),
      services,
      overrides,
      clientMode,
      attachmentScope,
      windowServices: activeServices ?? undefined,
      ...(isWebRemoteAttachment
        ? { decorateWindowProjectService: webRemoteProjectTreeActivity.decorate }
        : {}),
    });
    server.ready();
  } catch (error) {
    handle.dispose();
    throw error;
  }
  // 端口 close 已由 registry 按实例处理；避免同 id 换代时重复释放。
  logger.info(`service connection ready mode=${clientMode}`);
  return handle;
}

const windowHostAttachmentRegistry = createWindowHostAttachmentRegistry<
  ServiceCollection,
  Electron.MessagePortMain,
  HostRemoteConnectionCapabilities
>({
  resolveScope: (scope: WindowHostAttachmentScope) => {
    if (scope.kind === "local") {
      if (!activeServices) {
        throw new Error("local services 尚未初始化");
      }
      return { services: activeServices, generation: 1 };
    }
    if (scope.kind === "source-settings") {
      const connection = sourceServerConnectionManager?.getOnlineConnection(scope.sourceServerId);
      const registered = windowRemoteConnectionRegistry.getOnlineSource(scope.sourceServerId);
      const configServices = connection?.services ?? registered?.services;
      if (!configServices) {
        throw new Error(`Source Server is offline: ${scope.sourceServerId}`);
      }
      // inventory 代理在物理连接上，只在握手声明 managedWorktrees 时存在（serverRemoteConnection.ts）。
      const physicalServices =
        connection?.services ??
        (registered?.capabilities?.physicalOwner?.() as IServiceAccessor | undefined);
      return {
        services: createSourceSettingsServiceCollection(
          configServices,
          physicalServices?.managedWorktreeInventoryService,
        ),
        generation:
          sourceServerConnectionManager
            ?.listStates()
            .find((state) => state.sourceServerId === scope.sourceServerId)?.updatedAt ?? 1,
      };
    }
    const session = windowRemoteConnectionRegistry.getSession(scope.remoteSessionId);
    if (!session) {
      throw new Error(`未找到远程 logical session，remoteSessionId=${scope.remoteSessionId}`);
    }
    return {
      services: windowRemoteConnectionRegistry.resolveScopedServices(scope),
      generation: session.generation,
      capabilities: windowRemoteConnectionRegistry.resolveScopedCapabilities(scope),
    };
  },
  expose: ({ port, services, clientMode, scope, isCurrent, capabilities, terminalOwnerId }) =>
    exposeServicesOnMessagePort(port, services, clientMode, scope, isCurrent, capabilities, terminalOwnerId),
});

function logWindowHostTopology(reason: string): void {
  const stats = windowRemoteConnectionRegistry.getStats();
  logger.info(
    `window Host topology, reason=${reason}, pid=${process.pid}, connections=${stats.connectionCount}, logicalSessions=${stats.logicalSessionCount}, attachments=${windowHostAttachmentRegistry.size()}`,
  );
}

// 等待本机启动或远端换代的端口还未进入 registry。关窗、重挂、晚到 close 都只处理原实例。
function stageServicePort(input: PendingServicePort): void {
  const { attachmentId, port } = input;
  const previous = pendingServicePorts.get(attachmentId);
  pendingServicePorts.set(attachmentId, input);
  port.once("close", () => {
    if (pendingServicePorts.get(attachmentId) === input) pendingServicePorts.delete(attachmentId);
  });
  if (previous) rejectUnavailableAttachedServicePort(previous.port, false);
}

function cancelStagedPort(attachmentId: string): void {
  const pending = pendingServicePorts.get(attachmentId);
  if (!pending) return;
  pendingServicePorts.delete(attachmentId);
  rejectUnavailableAttachedServicePort(pending.port, false);
}

function publishPendingLocalPorts(): void {
  if (hasDisposedHostResources) return;
  for (const pending of pendingServicePorts.values()) {
    if (pending.scope.kind === "local") publishServicePort(pending);
  }
}

function publishServicePort(input: PendingServicePort): void {
  if (pendingServicePorts.get(input.attachmentId) !== input) return;
  if (input.scope.kind === "local") {
    if (executionLink?.closed) return cancelStagedPort(input.attachmentId);
    if (databaseStartup?.coordinator.snapshot.phase !== "ready" ||
        (executionLink && !executionLink.ready())) return;
  }
  pendingServicePorts.delete(input.attachmentId);
  try {
    windowHostAttachmentRegistry.attach(input);
    logWindowHostTopology("attachment-added");
  } catch (error) {
    // 端口先于服务就绪就可能被销毁。不能让一条坏连接把已启动的服务打回初始化重试。
    rejectUnavailableAttachedServicePort(input.port, false);
    logger.warn(`failed to attach scoped service port, attachmentId=${input.attachmentId}`, error);
  }
}

function hostHasPendingWork(): boolean {
  return (
    hasDisposedHostResources ||
    windowHostAttachmentRegistry.size() !== 0 ||
    pendingServicePorts.size !== 0 ||
    pendingExecutionPorts.size !== 0 ||
    executionPeers.size !== 0 ||
    // 只读桥的请求来自 parentPort，最后一个窗口关闭也不代表原订阅已完成退订。
    sessionResidentBridge.hasPendingWork() ||
    activeSessionRealtimePort?.hasPendingWork() === true ||
    activeHostRequests !== 0 ||
    cronRunSubscriptions.size !== 0 ||
    worktreeActivityCount !== 0 ||
    activeV4SessionCount !== 0 ||
    legacyRuntimeTaskCount !== 0 ||
    untrackedPromptRpcCount !== 0 ||
    workspaceTaskTracker.getTotalRunningTaskCount() !== 0 ||
    workspaceBindAbortControllers.size !== 0 ||
    projectNavigationAbortControllers.size !== 0 ||
    activeRemoteMediaRequests !== 0 ||
    pendingLocalMediaPreviewPathAuthorizations.size !== 0 ||
    pendingCredentialKeyShares.size !== 0
  );
}

async function probeHostIdle(requestId: string): Promise<boolean> {
  const owner = rawLocalAgent;
  const probe = { requestId, generation: workGeneration };
  let idle = false;
  try {
    if (hostIdleProbe || hostHasPendingWork()) return false;
    const startup = databaseStartup?.coordinator.snapshot;
    // 存储准备已明确失败、尚未调用服务工厂，且所有等候端口都已关闭：没有可询问的 Worker。
    // 未启动、准备中、服务装配中途失败都不能据此推断空闲。
    if (
      startup?.phase === "failed" &&
      (startup.failedPhase === "preparing_host_storage" ||
        startup.failedPhase === "preparing_session_storage") &&
      !owner && !activeServices && !activeSessionRealtimePort
    ) {
      hostIdleProbe = probe;
      idle = true;
      return true;
    }
    if (!owner || !activeServices || startup?.phase !== "ready") return false;
    // 必须先封住新请求，再向实际持有 Worker 的服务取证；ready / 零计数都不能证明空闲。
    hostIdleProbe = probe;
    idle =
      (await (managementSurface ? managementSurface.probe() : probeAgentHostIdle(owner))) === true &&
      // 本窗插件泳道空闲不能代替真实执行端的证明；仅 Main 观察到根 exit 才可跳过已消失的端点。
      (!executionLink || executionLink.rootExited || (await executionLink.client.probe()) === true) &&
      hostIdleProbe === probe &&
      rawLocalAgent === owner &&
      databaseStartup?.coordinator.snapshot.phase === "ready" &&
      !hostHasPendingWork();
    return idle;
  } catch (error) {
    logger.warn("[session-resident] idle proof unavailable, retaining host", error);
    return false;
  } finally {
    // 成功后保持封写，直至 Main 同步核对 lease 后 Dispose 或撤销。旧探测不可解封新一代。
    if (!idle && hostIdleProbe === probe) hostIdleProbe = undefined;
  }
}

function disposeAttachedServicePorts(): void {
  hostIdleProbe = undefined;
  for (const id of pendingServicePorts.keys()) cancelStagedPort(id);
  terminalOwners.setOwner(null);
  windowHostAttachmentRegistry.dispose();
}

function disposeResidentOwner(): void {
  for (const id of pendingExecutionPorts.keys()) retireExecutionPort(id);
  for (const peer of executionPeers.values()) peer.close();
  executionPeers.clear();
  executionLink?.close();
  if (internalResidentAgent) detachSessionResidentAgentService(internalResidentAgent);
  sessionResidentBridge.dispose();
  internalResidentAgent = undefined;
  internalExecution = undefined;
  windowAppControl = undefined;
  terminalBlocked = undefined;
  rootArchiveScan = undefined;
  rootArchived.dispose();
  rawLocalAgent = undefined;
}

function disposeHostResources(reason: string): Promise<HostShutdownResult> {
  if (disposeHostResourcesInFlight) return disposeHostResourcesInFlight;
  if (hasDisposedHostResources) {
    return Promise.reject(new Error("Host exit cleanup already started without a shutdown drain"));
  }
  // 修复原因（2026-12-28）：撤销启动和 abort 会同步重入。先发布同一屏障，不能让重入者把空引用当成排空成功。
  const shutdown = Promise.withResolvers<HostShutdownResult>();
  hasDisposedHostResources = true;
  disposeHostResourcesInFlight = shutdown.promise;
  shutdown.resolve(drainAndDisposeHostResources(reason));
  return shutdown.promise;
}

async function drainAndDisposeHostResources(reason: string): Promise<HostShutdownResult> {
  databaseStartup?.dispose();
  for (const controller of workspaceBindAbortControllers.values()) controller.abort();
  for (const controller of projectNavigationAbortControllers.values()) controller.abort();
  projectNavigationAbortControllers.clear();

  const shutdownResult = await (async () => {
    logger.info(`disposing host resources, reason=${reason}`);

    appControlNavigation.dispose();
    pluginSandboxRegistrationBridge.dispose();
    windowHostExtensions?.dispose();
    windowHostExtensions = null;
    hostNetworkCapture.setCaptureId(null);
    hostMemoryDiagnostics.stop();
    disposeAttachedServicePorts();
    windowHostControllerRuntime.dispose();
    for (const key of Array.from(cronRunSubscriptions.keys())) {
      disposeCronRunSubscription(key);
    }
    // 端口先封写，原调用和终态写入仍可结算；沿用既有显式退出预算，超时只记录失败，不作空闲证明。
    const drain = new AbortController();
    const cronDisposal = await runHostShutdownPhases(
      [{ name: "automation-outcome-drain", run: async () => {
        // 修复原因（2026-12-27）：Cron 回写已在 trackHostWork 登记，不能再等一个不存在的快照。
        await drainHostWork(drain.signal);
        const internal = internalExecution;
        internalExecution = undefined;
        try {
          if (internal && !executionLink?.closed) await internal.dispose();
        } finally {
          disposeResidentOwner();
          await drainHostWork(drain.signal);
        }
      } }],
      { phaseTimeoutMs: 1_500, log: (message, details) => logger.warn(message, details) },
    );
    drain.abort();
    cronAutomationRepo.close();

    if (activeSessionRealtimePort) {
      activeSessionRealtimePort.dispose();
      activeSessionRealtimePort = null;
    }
    disposeResidentOwner();
    // worktree router 先于远端连接释放：之后的连接变化不再订阅设备。
    managedWorktreeRouter?.dispose();
    managedWorktreeRouter = null;

    const runtimeCompositionToDispose = localRuntimeComposition;
    localRuntimeComposition = null;
    const servicesToDispose = activeServices;
    activeServices = null;
    // Registry 是全部远端 connection 的唯一 owner；释放失败不能阻塞本地服务继续收口。
    const remoteDisposal = runHostShutdownPhases(
      [
        {
          name: "remote-registry-dispose",
          run: () => windowRemoteConnectionRegistry.dispose(),
          timeoutMs: 6_000,
        },
        {
          name: "source-server-manager-dispose",
          run: async () => {
            sourceServerConnectionManager?.dispose();
            sourceServerManagementService?.dispose();
            sourceSettingsStateSubscription?.dispose();
            sourceServerConnectionManager = null;
            sourceServerManagementService = null;
            sourceSettingsStateSubscription = null;
            sourceServerDirectory = null;
          },
          timeoutMs: 2_000,
        },
      ],
      {
        phaseTimeoutMs: 5_000,
        log: (message, details) => logger.warn(message, details),
      },
    );
    // 根因：先等远端连接会耗尽本地 CLI 的正常退出窗口；两个 owner 同时开始收口。
    // InitLocal 可能仍在创建集合，组合根已接管启动 flight；不能因尚无 activeServices 就跳过关闭。
    const serviceDisposal = runHostShutdownPhases(
      runtimeCompositionToDispose || servicesToDispose
        ? [
            {
              name: "service-dispose",
              run: () =>
                runtimeCompositionToDispose
                  ? runtimeCompositionToDispose.disposeAndWait()
                  : servicesToDispose
                    ? disposeServiceResourcesAndWait(servicesToDispose)
                    : Promise.resolve(),
              timeoutMs: 3_500,
            },
          ]
        : [],
      { phaseTimeoutMs: 3_500, log: (message, details) => logger.warn(message, details) },
    );
    const results = [cronDisposal, ...await Promise.all([remoteDisposal, serviceDisposal])];
    const shutdownResult: HostShutdownResult = {
      exitCode: results.some((result) => result.exitCode !== 0) ? 1 : 0,
      failedPhases: results.flatMap((result) => result.failedPhases),
      timedOutPhases: results.flatMap((result) => result.timedOutPhases),
    };
    if (shutdownResult.exitCode !== 0) {
      logger.warn("host resource cleanup completed with errors", {
        failedPhases: shutdownResult.failedPhases,
        reason,
        timedOutPhases: shutdownResult.timedOutPhases,
      });
    }
    activeHostApiNetworkTransport = null;
    return shutdownResult;
  })();

  flushHostE2ECoverage((error) => {
    logger.warn("[e2e-coverage] host coverage flush failed", error);
  });
  return shutdownResult;
}

function disposeHostResourcesBestEffort(reason: string): void {
  if (hasDisposedHostResources) {
    return;
  }
  hasDisposedHostResources = true;

  logger.info(`disposing host resources, reason=${reason}`);
  pluginSandboxRegistrationBridge.dispose();
  windowHostExtensions?.dispose();
  windowHostExtensions = null;
  hostNetworkCapture.setCaptureId(null);
  hostMemoryDiagnostics.stop();
  disposeAttachedServicePorts();
  windowHostControllerRuntime.dispose();
  for (const key of Array.from(cronRunSubscriptions.keys())) {
    disposeCronRunSubscription(key);
  }
  cronAutomationRepo.close();
  void windowRemoteConnectionRegistry.dispose();
  disposeResidentOwner();

  const servicesAtExit = activeServices;
  const runtimeCompositionToDispose = localRuntimeComposition;
  localRuntimeComposition = null;
  // exit 不会等待 microtask。组合根同步启动释放；没有本地组合时才直接释放独立服务。
  if (runtimeCompositionToDispose) {
    void runtimeCompositionToDispose.dispose().catch((error) => {
      logger.error("failed to dispose local execution composition:", error);
    });
  } else if (servicesAtExit) {
    try {
      disposeServiceResources(servicesAtExit);
    } catch (error) {
      logger.error("failed to dispose local services:", error);
    }
  }
  activeServices = null;
  activeHostApiNetworkTransport = null;

  if (activeSessionRealtimePort) {
    activeSessionRealtimePort.dispose();
    activeSessionRealtimePort = null;
  }
}

process.once("SIGTERM", () => {
  credentialCipherBridge.dispose();
  void disposeHostResources("SIGTERM").then(
    (result) => process.exit(result.exitCode),
    () => process.exit(1),
  );
});

process.once("SIGINT", () => {
  credentialCipherBridge.dispose();
  void disposeHostResources("SIGINT").then(
    (result) => process.exit(result.exitCode),
    () => process.exit(1),
  );
});

process.once("disconnect", () => {
  credentialCipherBridge.dispose();
  // parent IPC 消失后不会再有人发送 Dispose；有界清理结束后必须明确退出，避免 Host 常驻。
  void disposeHostResources("disconnect").finally(() => process.exit(1));
});

process.once("exit", () => {
  credentialCipherBridge.dispose();
  disposeHostResourcesBestEffort("exit");
});

let handlingFatalUncaughtException = false;
process.on(
  "uncaughtException",
  createHostUncaughtExceptionHandler({
    onRecovered: (error, origin) => {
      const memoryUsage = process.memoryUsage();
      logger.warn("contained host allocation failure from native TLS callback", {
        arrayBuffers: memoryUsage.arrayBuffers,
        external: memoryUsage.external,
        heapUsed: memoryUsage.heapUsed,
        message: error.message,
        origin,
        rss: memoryUsage.rss,
      });
    },
    onFatal: (error, origin) => {
      if (handlingFatalUncaughtException) {
        process.exit(1);
      }
      handlingFatalUncaughtException = true;
      logger.error(`uncaughtException origin=${origin}:`, error);
      void disposeHostResources(`uncaughtException:${origin}`).finally(() => process.exit(1));
    },
  }),
);

parentPort.on("message", async (e: Electron.MessageEvent) => {
  // 私有凭据回复先交给 bridge 校验并结束等待；通用校验丢弃非法回复会遗留文件锁。
  if (e.data?.type === HostMessageTypes.CredentialCipherResult) {
    closeUnclaimedPorts(e);
    const { type: _type, ...reply } = e.data;
    credentialCipherBridge.receive(reply);
    return;
  }
  // 独立于普通服务消息；只有这两种已配对的控制信封允许取走一个私有执行端口。
  if (typeof e.data?.type === "string" && e.data.type.startsWith("execution/")) {
    const control = residentExecutionControlSchema.safeParse(e.data);
    if (control.success) receiveExecutionControl(control.data, e);
    else closeUnclaimedPorts(e);
    return;
  }
  // 无窗角色没有窗口控制面，连预暂存 renderer、迁移、扩展和远端端口都不允许。
  if (executionRoot && !rootMessages.has(e.data?.type)) {
    closeUnclaimedPorts(e);
    return;
  }
  // 私有信封在通用守卫之前返回，不能让多余端点逃过统一回收。
  if (!executionSurface && sessionResidentBridge.handleMessage(e.data)) {
    closeUnclaimedPorts(e);
    return;
  }
  const navigation = appNavigationResultMessageSchema.safeParse(e.data);
  if (navigation.success) {
    closeUnclaimedPorts(e);
    appControlNavigation.receive(navigation.data);
    return;
  }
  // 扩展进程的 L0 控制消息（牵线、状态）走独立 schema，不进入 Host 消息联合类型。
  const extensionControl = mainToExtensionWindowMessageSchema.safeParse(e.data);
  if (extensionControl.success) {
    const extensionPort = e.ports[0];
    windowHostExtensions?.receiveControl(
      extensionControl.data,
      extensionPort
        ? {
            port: wrapElectronPort(extensionPort),
            onClose: (listener) => extensionPort.once("close", listener),
          }
        : undefined,
    );
    return;
  }
  const result = parseHostIncomingMessageEvent(e);
  if (!result.success) {
    logger.error("invalid parentPort message:", formatZodError(result.error));
    return;
  }

  const msg = result.data;
  if (msg.type === HostMessageTypes.ProbeHostIdle) {
    const proved = await probeHostIdle(msg.requestId);
    // 检查期间有收尾工作开始又结束，即使活动数恢复为零，也不能再消费先前的 CLI 证明。
    const probe = hostIdleProbe;
    const idle = proved && probe?.requestId === msg.requestId &&
      probe.generation === workGeneration && !hostHasPendingWork();
    if (proved && !idle && probe?.requestId === msg.requestId) hostIdleProbe = undefined;
    parentPort.postMessage({ type: HostResponseTypes.HostIdleResult, requestId: msg.requestId, idle });
    return;
  }
  if (msg.type === HostMessageTypes.CancelHostIdleProbe) {
    if (hostIdleProbe?.requestId === msg.requestId) hostIdleProbe = undefined;
    return;
  }
  if (msg.type === HostMessageTypes.ReplyLanguageChanged) {
    replyLanguage = msg.replyLanguage;
    return;
  }
  if (msg.type === HostMessageTypes.ApplicationLocaleChanged) {
    applicationLocale = msg.locale;
    return;
  }
  if (msg.type === HostMessageTypes.NetworkCapture) {
    hostNetworkCapture.setCaptureId(msg.control.captureId);
    return;
  }
  if (msg.type === HostMessageTypes.UpdateDataBaseDir) {
    const response = {
      type: HostResponseTypes.DataBaseDirUpdateResult,
      requestId: msg.requestId,
    } as const;
    const confirmationPort = e.ports[0];
    const services = activeServices;
    const migrate = desktopDataBaseDirMigration;
    if (!services || !migrate || hasDisposedHostResources || hostIdleProbe) {
      confirmationPort?.close();
      parentPort.postMessage({ ...response, ok: false });
      return;
    }
    let confirmationClosed = false;
    confirmationPort?.once("close", () => {
      confirmationClosed = true;
    });
    try {
      await runHostRequest(() => migrate(
        msg.dataBaseDir,
        confirmationPort &&
          (() => {
            const isCurrent = () =>
              !confirmationClosed && activeServices === services && !disposeHostResourcesInFlight;
            if (!isCurrent()) return Promise.resolve(false);
            return new Promise<boolean>((resolve) => {
              confirmationPort.once("close", () => resolve(false));
              confirmationPort.once("message", ({ data }) => {
                const reply = dataBaseDirRecoveryReplySchema.safeParse(data);
                resolve(
                  isCurrent() &&
                    reply.success &&
                    reply.data.confirmed &&
                    reply.data.requestId === msg.requestId &&
                    reply.data.dataBaseDir === msg.dataBaseDir,
                );
              });
              confirmationPort.start();
              try {
                confirmationPort.postMessage({
                  requestId: msg.requestId,
                  dataBaseDir: msg.dataBaseDir,
                });
              } catch {
                resolve(false);
              }
            });
          }),
      ));
    } catch (error) {
      logger.warn(`[data-directory-migration] failed (${msg.requestId})`, error);
      parentPort.postMessage({
        ...response,
        ok: false,
        errorCode: isDataBaseDirForbiddenWindowsInstallDirError(error)
          ? DATA_BASE_DIR_FORBIDDEN_WINDOWS_INSTALL_DIR_ERROR_CODE
          : getDataBaseDirMigrationErrorCode(error),
      });
      return;
    } finally {
      confirmationPort?.close();
    }
    parentPort.postMessage({ ...response, ok: true });
    return;
  }
  const port = e.ports[0];
  if (msg.type === HostMessageTypes.DatabaseStartupControl) {
    if (msg.control.action === "snapshot") databaseStartup?.coordinator.publish();
    else if (msg.control.action === "retry" && !hostIdleProbe && !hasDisposedHostResources)
      void databaseStartup?.coordinator.retry(msg.control.attemptId);
    return;
  }

  if (msg.type === HostMessageTypes.PrepareProjectWorkspace) {
    const controller = new AbortController();
    if (projectNavigationAbortControllers.has(msg.requestId)) {
      parentPort.postMessage({
        type: HostResponseTypes.ProjectWorkspacePrepared,
        requestId: msg.requestId,
        result: { ok: false, error: "项目导航 requestId 重复" },
      });
      return;
    }
    projectNavigationAbortControllers.set(msg.requestId, controller);
    try {
      const services = activeServices;
      if (!services || hostIdleProbe || hasDisposedHostResources) throw new Error("Window Host is unavailable");
      const assertHost = () => {
        controller.signal.throwIfAborted();
        if (activeServices !== services || hasDisposedHostResources)
          throw new Error("Window Host changed during project navigation");
      };
      const navigation = createProjectWorkspaceNavigation({
        projectService: services.get(IProjectService),
        remoteProjectService: services.get(IRemoteProjectService),
        readConnectionOwner: (hostId) => resolveBotProjectConnection(hostId)?.owner,
        openRemoteWorkspace: async ({ host, directories, owner, assertCurrent }) => {
          assertHost();
          const serverId = parseRemoteWorkspaceIdentity(
            buildRemoteHostWorkspaceIdentity(host.id, directories.workspacePath),
          )?.sourceServerId;
          if (!serverId || !host.target) throw new Error("project.host-offline");
          // 对 Manager-only Source 仅登记现有连接的 wrapper；URL Source 必须已经在 Registry 在线。
          const registered = await windowRemoteConnectionRegistry.connectSource({
            target: host.target,
            remoteAssets: {},
            membershipIntent: "retain",
            existingSourceServerId: serverId,
          });
          assertHost();
          if (
            (registered.handle.capabilities?.physicalOwner?.() ?? registered.handle.services) !==
            owner
          )
            throw new Error("project.navigation-stale");
          return windowRemoteConnectionRegistry.openWorkspaceOnSource({
            requestId: msg.requestId,
            sourceServerId: serverId,
            workspacePath: directories.workspacePath,
            workspaceIdentity: directories.workspaceIdentity,
            workspacePurpose: directories.projectId ? "project" : "conversation",
            assertCurrent: async () => {
              assertHost();
              await assertCurrent();
              assertHost();
            },
          });
        },
      });
      const value = await navigation.prepare({
        projectId: msg.projectId,
        hostId: msg.hostId,
        draftId: msg.draftId,
        reuseDraft: msg.reuseDraft,
        ...(msg.task ? { task: msg.task } : {}),
      });
      assertHost();
      parentPort.postMessage({
        type: HostResponseTypes.ProjectWorkspacePrepared,
        requestId: msg.requestId,
        result: { ok: true, value },
      });
    } catch (error) {
      parentPort.postMessage({
        type: HostResponseTypes.ProjectWorkspacePrepared,
        requestId: msg.requestId,
        result: { ok: false, error: error instanceof Error ? error.message : String(error) },
      });
    } finally {
      if (projectNavigationAbortControllers.get(msg.requestId) === controller)
        projectNavigationAbortControllers.delete(msg.requestId);
    }
    return;
  }

  if (msg.type === HostMessageTypes.CuaPipFocusChanged) {
    const service = activeServices?.getOptional(ICuaPipSessionService);
    if (!service) {
      // 取不到服务时过去静默丢弃，focus-changed 于是从链路上凭空消失
      // （dev 实测 0 条，正式包同期 92 条）。补这条才能把「main 没发」与
      // 「host 收到了但服务没注册」分开。
      logger.warn("[cua-pip-session] focus event dropped: service unavailable");
      return;
    }
    // 服务已装配但当前版本 CUA 是占位能力（enabled: false）。此时每次焦点变化都
    // 走一遍 publish → 判空 → 丢弃，实测单日 260 次、同一秒最多 4 次。
    // 先问开关即可整条短路，同时避免污染日志。
    if (!service.isEnabled()) return;
    void service.publishFocus(msg.event);
    return;
  }

  if (msg.type === HostMessageTypes.ResourceUsageSnapshotRequest) {
    void hostResourceUsageResponder.handleRequest(msg);
    return;
  }
  if (msg.type === HostMessageTypes.ResourceUsageSnapshotCancel) {
    hostResourceUsageResponder.cancelRequest(msg.requestId);
    return;
  }

  if (msg.type === HostMessageTypes.ProviderProvisioningLaneResult) {
    hostProviderProvisioningStatus.handleResult(msg);
    return;
  }

  if (msg.type === HostMessageTypes.CredentialKeyShareResult) {
    const pending = pendingCredentialKeyShares.get(msg.requestId);
    if (!pending) {
      return;
    }
    pendingCredentialKeyShares.delete(msg.requestId);
    if (msg.ok) {
      pending.resolve();
      return;
    }
    pending.reject(
      Object.assign(new Error("System credential storage is unavailable"), {
        code: msg.errorCode ?? CREDENTIAL_KEY_SHARE_UNAVAILABLE_ERROR_CODE,
      }),
    );
    return;
  }

  if (msg.type === HostMessageTypes.LocalMediaPreviewPathAuthorizeResult) {
    const pending = pendingLocalMediaPreviewPathAuthorizations.get(msg.requestId);
    if (!pending) return;
    pendingLocalMediaPreviewPathAuthorizations.delete(msg.requestId);
    if (pending.renderer !== currentNativeRenderer()) {
      pending.reject(new Error("Local media renderer changed"));
    } else if (msg.ok && msg.path) {
      logger.info("local media preview path authorization OK");
      pending.resolve(msg.path);
    } else {
      pending.reject(new Error(msg.error ?? "本地视频预览路径授权失败"));
    }
    return;
  }

  if (msg.type === HostMessageTypes.PluginSandboxRegisterResult) {
    pluginSandboxRegistrationBridge.accept(msg);
    return;
  }

  if (msg.type === HostMessageTypes.CronRun) {
    if (databaseStartup?.coordinator.snapshot.phase !== "ready") {
      parentPort.postMessage({
        type: HostResponseTypes.CronRunResult,
        dispatchId: msg.dispatchId,
        runId: msg.runId,
        ok: false,
        error: "Local database startup is not ready",
        failureKind: "transient",
      });
      return;
    }
    // Cron 派发属于 Host 后台执行，不经 renderer attachment。Idle probe 封写期间不能
    // 开始副作用，否则 Main 可能收到 transient 后重发同一 run；此处未派发才明确可重试。
    if (hostIdleProbe || hasDisposedHostResources) {
      parentPort.postMessage({
        type: HostResponseTypes.CronRunResult,
        dispatchId: msg.dispatchId,
        runId: msg.runId,
        ok: false,
        error: "Local execution Host is draining",
        failureKind: "transient",
      });
      return;
    }
    let dispatchStarted = false;
    void trackHostWork(() =>
      dispatchCronRun({
        ...msg,
        mode: msg.mode as ZCodeTaskMode | undefined,
        onExecutionStarted: () => {
          dispatchStarted = true;
        },
      }),
    )
      .then((dispatchResult) => {
        parentPort.postMessage({
          type: HostResponseTypes.CronRunResult,
          dispatchId: msg.dispatchId,
          runId: msg.runId,
          ok: true,
          ...dispatchResult,
        });
      })
      .catch((error) => {
        // 进入 dispatchCronRun 后可能已经创建 task 或接受 prompt；未知副作用不能
        // 伪装成 transient 让 scheduler 安全重发，只把尚未开始的 Host 拒绝标为 transient。
        parentPort.postMessage({
          type: HostResponseTypes.CronRunResult,
          dispatchId: msg.dispatchId,
          runId: msg.runId,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          // 未知副作用只结算本轮；permanent 会错误地停掉后续正常排期。
          ...(dispatchStarted || error instanceof CronDispatchUnconfirmed ? {} : { failureKind: "transient" }),
        });
      });
    return;
  }

  if (msg.type === HostMessageTypes.BrowserExtensionBackendsChanged) {
    browserExtensionBackends = msg.browsers;
    return;
  }

  if (msg.type === HostMessageTypes.BrowserExecuteResult) {
    // main 的 WebContentsView+CDP 执行完 browser 命令，按 requestId 关联回 bridge 的 pending。
    void browserControlMainBridge.handleResult({
      requestId: msg.requestId,
      result: msg.result,
    });
    return;
  }

  if (msg.type === HostMessageTypes.Dispose) {
    credentialCipherBridge.dispose();
    // main 进程通知清理（窗口关闭 / app 退出时）
    // 这里必须等待统一资源清理完成（含异步收尾写回），再让进程退出；main 侧仍有强杀 timer 兜底。
    const result = await disposeHostResources("parent dispose");
    process.exit(result.exitCode);
    return;
  }

  if (msg.type === HostMessageTypes.Broadcast) {
    return;
  }

  if (msg.type === HostMessageTypes.SessionMessageDeliver) {
    const zcodeTaskService = activeServices?.getOptional(IZCodeTaskService);
    if (!zcodeTaskService) {
      parentPort.postMessage({
        type: HostResponseTypes.SessionMessageDeliverResult,
        result: {
          error: "ZCode task service is not initialized.",
          messageId: msg.request.messageId,
          requestId: msg.request.requestId,
          sessionId: msg.request.fromSessionId,
          status: "failed",
        },
      });
      return;
    }

    // 点对点投递不经过 Renderer RPC，仍须在第一次异步查询前取得 Host 活动占用。
    void runHostRequest(() => zcodeTaskService.deliverSessionMessage(msg.request))
      .then((deliveryResult) => {
        parentPort.postMessage({
          type: HostResponseTypes.SessionMessageDeliverResult,
          result: deliveryResult,
        });
      })
      .catch((error) => {
        parentPort.postMessage({
          type: HostResponseTypes.SessionMessageDeliverResult,
          result: {
            error: error instanceof Error ? error.message : String(error),
            messageId: msg.request.messageId,
            requestId: msg.request.requestId,
            sessionId: msg.request.fromSessionId,
            status: "failed",
          },
        });
      });
    return;
  }

  if (msg.type === HostMessageTypes.SessionMessageDeliveryResult) {
    const zcodeTaskService = activeServices?.getOptional(IZCodeTaskService);
    if (!zcodeTaskService) {
      logger.warn("session message delivery result received before ZCode task service initialized");
      return;
    }
    void trackHostWork(() => zcodeTaskService.sendSessionMessageDeliveryResult(msg.result)).catch((error) => {
      logger.warn("failed to forward session message delivery result:", error);
    });
    return;
  }

  if (msg.type === HostMessageTypes.ProviderProvisioningExecute) {
    const session = windowRemoteConnectionRegistry.getSession(msg.remoteSessionId);
    if (
      !session ||
      !session.workspaceIdentity ||
      buildRemoteEnvironmentKey(session.target) !== msg.environmentKey
    ) {
      parentPort.postMessage({
        type: HostResponseTypes.ProviderProvisioningExecutionResult,
        requestId: msg.requestId,
        environmentKey: msg.environmentKey,
        status: "failed",
        error: "Remote Environment registration 已失效",
        errorCode: "session-unavailable",
      });
      return;
    }
    const scope = {
      kind: "remote",
      remoteSessionId: session.remoteSessionId,
      workspacePath: session.workspacePath ?? "/",
      workspaceIdentity: session.workspaceIdentity,
    } as const;
    void runHostRequest(async () => {
      const provisioningService = getRemoteProviderProvisioningExecutor(
        windowRemoteConnectionRegistry.resolveScopedServices(scope),
      );
      if (!provisioningService) {
        throw new Error("Remote Environment 不支持 Provider Provisioning");
      }
      return provisioningService.syncLocalToRemote();
    })
      .then((result) => {
        parentPort.postMessage({
          type: HostResponseTypes.ProviderProvisioningExecutionResult,
          requestId: msg.requestId,
          environmentKey: msg.environmentKey,
          status: result.status,
          ...(result.errorMessage ? { error: result.errorMessage } : {}),
          ...(result.errorCode ? { errorCode: result.errorCode } : {}),
        });
      })
      .catch((error: unknown) => {
        parentPort.postMessage({
          type: HostResponseTypes.ProviderProvisioningExecutionResult,
          requestId: msg.requestId,
          environmentKey: msg.environmentKey,
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
          errorCode: "host-execution-failed",
        });
      });
    return;
  }

  if (msg.type === HostMessageTypes.ConnectRemoteWorkspace) {
    const workspacePath =
      msg.workspacePath ??
      (msg.target.kind === "server" ? msg.target.workspacePath?.trim() || "/" : "/");
    const workspaceIdentity =
      msg.workspaceIdentity ?? buildRemoteWorkspaceIdentity(workspacePath, msg.target);
    logger.info(
      `connecting window-scoped remote source, requestId=${msg.requestId}, target=${formatRemoteTargetForLog(msg.target)}`,
    );
    void runHostRequest(async () => {
        const descriptor = await remoteConnectionProgressContext.run(msg.requestId, () =>
          windowRemoteConnectionRegistry.connect({
            requestId: msg.requestId,
            target: msg.target,
            remoteAssets: msg.remoteAssets,
            workspacePath,
            workspaceIdentity,
            ...(msg.confirmSourceServerInstall ? { confirmSourceServerInstall: true } : {}),
          }),
        );
        // 首连也可能被重连/二次 bind 抢先换代，旧结果不能接管离线投影，更不能拆掉恢复中的连接。
        const isCurrent = () => {
          const session = windowRemoteConnectionRegistry.getSession(descriptor.remoteSessionId);
          return !hasDisposedHostResources && session?.state === "online" &&
            session.generation === descriptor.generation && session.sourceServerId === descriptor.sourceServerId &&
            session.workspacePath === descriptor.workspacePath && session.workspaceIdentity === descriptor.workspaceIdentity;
        };
        if (!isCurrent()) throw new Error("Remote workspace connection superseded");
        const replacedOfflineSessions = windowRemoteConnectionRegistry
          .listSessions()
          .filter(
            (session) =>
              session.remoteSessionId !== descriptor.remoteSessionId &&
              session.state === "disconnected" &&
              session.sourceServerId === descriptor.sourceServerId &&
              !!session.workspaceIdentity &&
              session.workspacePath === descriptor.workspacePath &&
              session.workspaceIdentity === descriptor.workspaceIdentity,
          );
        for (const replaced of replacedOfflineSessions) {
          const canReplace = () => {
            const previous = windowRemoteConnectionRegistry.getSession(replaced.remoteSessionId);
            return isCurrent() && previous?.state === "disconnected" && previous.generation === replaced.generation;
          };
          if (!canReplace()) continue;
          if (replaced.workspacePath && replaced.workspaceIdentity) {
            const previousScope = {
              kind: "remote",
              ...(replaced.sourceServerId ? { sourceServerId: replaced.sourceServerId } : {}),
              remoteSessionId: replaced.remoteSessionId,
              workspacePath: replaced.workspacePath,
              workspaceIdentity: replaced.workspaceIdentity,
            } as const;
            const nextScope = {
              kind: "remote",
              ...(descriptor.sourceServerId ? { sourceServerId: descriptor.sourceServerId } : {}),
              remoteSessionId: descriptor.remoteSessionId,
              workspacePath: replaced.workspacePath,
              workspaceIdentity: replaced.workspaceIdentity,
            } as const;
            try {
              const services = windowRemoteConnectionRegistry.resolveScopedServices(nextScope);
              await windowHostControllerRuntime.replaceDisconnectedSource(previousScope, {
                scope: nextScope,
                taskService: services.get(IZCodeTaskService),
                agentService: services.getOptional(IZCodeAgentService),
                sourceAvailability: "online",
              }, { canCommit: canReplace });
            } catch (error) {
              // source 已连接但 task-index 暂时不可读时不能回滚 transport，也不能删除上一代
              // 离线可信投影。Controller 会保留 pending replacement，后续 query 成功后原子替换。
              logger.warn("failed to atomically replace disconnected Controller source", error);
            }
          }
          if (!canReplace()) continue;
          windowHostAttachmentRegistry.detachRemoteSessionAttachments(replaced.remoteSessionId);
          if (!canReplace()) continue;
          await windowRemoteConnectionRegistry.disposeSession(replaced.remoteSessionId);
          // 重连替换后旧 remoteSessionId 已不再可 attachment；同步清理 Main 的端口请求关联，
          // 但不向 Renderer 伪报一次新的 transport failure。
          parentPort.postMessage({
            type: HostResponseTypes.RemoteWorkspaceClosed,
            remoteSessionId: replaced.remoteSessionId,
            reason: "disposed",
          });
        }
        if (!isCurrent()) throw new Error("Remote workspace connection superseded");
        parentPort.postMessage({
          type: HostResponseTypes.RemoteWorkspaceConnected,
          requestId: msg.requestId,
          descriptor,
        });
        logWindowHostTopology("remote-connected");
      })
      .catch((error) => {
        const failure = normalizeRemoteConnectionError(error);
        parentPort.postMessage({
          type: HostResponseTypes.RemoteWorkspaceConnectFailed,
          requestId: msg.requestId,
          error: sanitizeRemoteConnectionLog(failure.message) || "Remote connection failed",
          reasonCode: failure.code,
          ...(error instanceof SourceServerUpgradeRequiredError ||
          error instanceof SourceServerInstallRequiredError
            ? { profileId: error.profileId }
            : {}),
          // 安装和升级等待固定 Main 解析后的 WSL 身份，不能从可编辑 Profile 重建。
          // 身份来自同一请求，独立于附加安装预览；只回传 WSL 的非敏感连接参数。
          ...((error instanceof SourceServerInstallRequiredError ||
            error instanceof SourceServerUpgradeRequiredError) &&
          msg.target.kind === "wsl"
            ? { resolvedWslTarget: msg.target }
            : {}),
          ...(failure.retryable === undefined ? {} : { retryable: failure.retryable }),
        });
      });
    return;
  }

  if (msg.type === HostMessageTypes.CancelRemoteWorkspaceConnect) {
    projectNavigationAbortControllers.get(msg.requestId)?.abort();
    windowRemoteConnectionRegistry.cancelConnect(msg.requestId);
    return;
  }

  if (msg.type === HostMessageTypes.CancelRemoteWorkspaceBind) {
    // bind 可复用其他 attachment 的 logical session。只中断原请求，结算仍由原处理器负责；
    // 已经发过 ACK 的迟到取消不能再生成一次失败回执。
    workspaceBindAbortControllers.get(msg.requestId)?.abort();
    return;
  }

  if (msg.type === HostMessageTypes.BindRemoteWorkspaceContext) {
    if (workspaceBindAbortControllers.has(msg.requestId)) return;
    const bindAbortController = new AbortController();
    workspaceBindAbortControllers.set(msg.requestId, bindAbortController);
    const { signal } = bindAbortController;
    try {
      if (hostIdleProbe || hasDisposedHostResources) throw new Error("fault.host.draining");
      const previous = windowRemoteConnectionRegistry.getSession(msg.remoteSessionId);
      const ready = windowRemoteConnectionRegistry.bindWorkspaceContext({
        remoteSessionId: msg.remoteSessionId,
        workspacePath: msg.workspacePath,
        workspaceIdentity: msg.workspaceIdentity,
        ...(msg.workspacePurpose ? { workspacePurpose: msg.workspacePurpose } : {}),
        ...(msg.routeWorkspaceIdentity ? { routeWorkspaceIdentity: msg.routeWorkspaceIdentity } : {}),
        signal,
      });
      // Registry 同步预留 generation。等待目录 IO 期间同一 logical session 仍可被下一次 bind 替换。
      const reserved = windowRemoteConnectionRegistry.getSession(msg.remoteSessionId);
      if (reserved) {
        windowHostAttachmentRegistry.detachStaleRemoteSessionAttachments(msg.remoteSessionId, reserved.generation);
      }
      const requireCurrent = () => {
        signal.throwIfAborted();
        const current = windowRemoteConnectionRegistry.getSession(msg.remoteSessionId);
        if (!reserved || !current?.workspaceIdentity || current.state !== "online" ||
            current.generation !== reserved.generation || current.sourceServerId !== reserved.sourceServerId ||
            current.workspacePath !== msg.workspacePath || current.workspaceIdentity !== reserved.workspaceIdentity) {
          throw Object.assign(new Error("Remote workspace session expired during bind"), {
            code: REMOTE_WORKSPACE_BIND_SESSION_MISSING_ERROR_CODE,
            retryable: true,
          });
        }
        return current.workspaceIdentity;
      };
      await ready;
      const workspaceIdentity = requireCurrent();
      const scope = {
        kind: "remote" as const,
        ...(reserved?.sourceServerId ? { sourceServerId: reserved.sourceServerId } : {}),
        remoteSessionId: msg.remoteSessionId,
        workspacePath: msg.workspacePath,
        workspaceIdentity,
      };
      await windowRemoteConnectionRegistry.resolveScopedCapabilities(scope)?.recordWorkspaceOpen?.({
        workspacePath: msg.workspacePath,
        workspaceIdentity,
        ...(msg.workspacePurpose ? { workspacePurpose: msg.workspacePurpose } : {}),
        ...(msg.routeWorkspaceIdentity ? { routeWorkspaceIdentity: msg.routeWorkspaceIdentity } : {}),
        signal,
      });
      requireCurrent();
      if (previous?.workspacePath && previous.workspaceIdentity &&
          (previous.workspaceIdentity !== workspaceIdentity || previous.workspacePath !== msg.workspacePath)) {
        windowHostControllerRuntime.removeSource({
          kind: "remote",
          ...(previous.sourceServerId ? { sourceServerId: previous.sourceServerId } : {}),
          remoteSessionId: msg.remoteSessionId,
          workspacePath: previous.workspacePath,
          workspaceIdentity: previous.workspaceIdentity,
        });
      }
      parentPort.postMessage({
        type: HostResponseTypes.RemoteWorkspaceContextBound,
        requestId: msg.requestId,
        // 旧 route 仅作一次性 tab rekey 提示，不参与会话身份匹配。
        ...(msg.routeWorkspaceIdentity && msg.routeWorkspaceIdentity !== workspaceIdentity
          ? { previousWorkspaceIdentity: msg.routeWorkspaceIdentity }
          : {}),
      });
    } catch (error) {
      const failure = signal.aborted
        ? Object.assign(new Error("Remote workspace bind was canceled"), {
            code: REMOTE_BIND_CANCELED_ERROR_CODE,
            retryable: false,
          })
        : error;
      if (!signal.aborted) logger.warn("failed to bind remote workspace context", error);
      parentPort.postMessage({
        type: HostResponseTypes.RemoteWorkspaceContextBindFailed,
        requestId: msg.requestId,
        error: failure instanceof Error ? failure.message : String(failure),
        ...(failure && typeof failure === "object" && "code" in failure && typeof failure.code === "string"
          ? { reasonCode: failure.code } : {}),
        ...(failure && typeof failure === "object" && "retryable" in failure && typeof failure.retryable === "boolean"
          ? { retryable: failure.retryable } : {}),
      });
    } finally {
      if (workspaceBindAbortControllers.get(msg.requestId) === bindAbortController) {
        workspaceBindAbortControllers.delete(msg.requestId);
      }
    }
    return;
  }

  if (msg.type === HostMessageTypes.DisposeRemoteWorkspaceSession) {
    const disposedSession = windowRemoteConnectionRegistry.getSession(msg.remoteSessionId);
    detachRemoteCronSubscriptions(msg.remoteSessionId);
    windowHostAttachmentRegistry.detachRemoteSessionAttachments(msg.remoteSessionId);
    void trackHostWork(() => windowRemoteConnectionRegistry.disposeSession(msg.remoteSessionId))
      .then(() => {
        if (disposedSession?.workspacePath && disposedSession.workspaceIdentity) {
          windowHostControllerRuntime.removeSource({
            kind: "remote",
            ...(disposedSession.sourceServerId
              ? { sourceServerId: disposedSession.sourceServerId }
              : {}),
            remoteSessionId: msg.remoteSessionId,
            workspacePath: disposedSession.workspacePath,
            workspaceIdentity: disposedSession.workspaceIdentity,
          });
        }
        parentPort.postMessage({
          type: HostResponseTypes.RemoteWorkspaceClosed,
          remoteSessionId: msg.remoteSessionId,
          reason: "disposed",
        });
        logWindowHostTopology("remote-session-disposed");
      })
      .catch((error) => {
        logger.warn(
          `failed to dispose remote logical session, remoteSessionId=${msg.remoteSessionId}`,
          error,
        );
      });
    return;
  }

  if (msg.type === HostMessageTypes.SetTerminalOwner) {
    terminalOwners.setOwner(msg.ownerId);
    return;
  }

  if (msg.type === HostMessageTypes.AttachServicePort) {
    if (!port) {
      logger.error("attach-service-port message missing MessagePort");
      return;
    }
    // 重绑由 Main 在同一通道先 Cancel 再 Attach；新端口本身不是解封凭证。
    const requiresRenderer = msg.clientMode === "desktop-continuous" && msg.scope.kind !== "local";
    const renderer = requiresRenderer ? currentNativeRenderer() : undefined;
    if (hasDisposedHostResources || hostIdleProbe || (requiresRenderer && !renderer)) {
      rejectUnavailableAttachedServicePort(port, false);
      return;
    }
    const pending: PendingServicePort = { ...msg, port, renderer };
    stageServicePort(pending);
    if (msg.scope.kind === "remote") {
      try {
        // 等待连接期间原页可能已关，不能借用后继唯一页面挂接旧远端。
        await windowRemoteConnectionRegistry.waitForScopedServices(msg.scope);
        if (renderer && currentNativeRenderer() !== renderer) throw new Error("Remote attachment renderer changed");
      } catch (error) {
        if (pendingServicePorts.get(msg.attachmentId) === pending) cancelStagedPort(msg.attachmentId);
        logger.warn(`failed to prepare remote service port, attachmentId=${msg.attachmentId}`, error);
        return;
      }
    }
    publishServicePort(pending);
    return;
  }

  if (msg.type === HostMessageTypes.DetachServicePort) {
    cancelStagedPort(msg.attachmentId);
    windowHostAttachmentRegistry.detach(msg.attachmentId);
    logger.info(`detached service port, attachmentId=${msg.attachmentId}`);
    logWindowHostTopology("attachment-removed");
    return;
  }

  if (msg.type === HostMessageTypes.InitLocal) {
    // InitLocal 不含可撤销的 attachmentId，首屏也必须经 AttachServicePort，守卫已关闭夹带端口。
    if (databaseStartup || localRuntimeComposition || hasDisposedHostResources) {
      databaseStartup?.coordinator.publish();
      return;
    }
    if (msg.locale) applicationLocale = msg.locale;
    replyLanguage = msg.replyLanguage ?? null;
    if (executionRoot) {
      await startExecutionRoot(localExecutionInit(msg)).catch((error) => failExecution("Execution root startup failed", error));
      return;
    }
    if (executionSurface && (!executionLink || executionLink.closed)) {
      failExecution("Execution surface requires a live connection");
      return;
    }
    browserBackendIdentity = msg.browserBackendIdentity;
    browserExtensionBackends = msg.browserExtensionBackends ?? [];
    // 显式 [] 只关闭重复启动预热。共享库与工作目录准备不能因另一个进程已预热而跳过。
    const startupTargets = msg.workspacePath
      ? [{ workspacePath: msg.workspacePath, workspaceIdentity: msg.workspaceIdentity }]
      : [];
    const agentWarmupTargets = msg.agentWarmupTargets ?? startupTargets;
    const runtimeComposition = createLocalRuntimeComposition<ServiceCollection>({
      dispose: (services) => disposeServiceResources(services),
      disposeAndWait: (services) => disposeServiceResourcesAndWait(services),
    });
    localRuntimeComposition = runtimeComposition;
    databaseStartup = createHostDatabaseStartup({
      startupId: msg.databaseStartupId,
      cwd: msg.agentSpawnFallbackCwd ?? process.cwd(),
      workingDirectories: (agentWarmupTargets.length ? agentWarmupTargets : startupTargets)
        .map((target) => target.workspacePath),
      env: msg.runtimeProcessEnvPatch,
      publish: (state) => {
        parentPort?.postMessage({ type: HostResponseTypes.DatabaseStartupState, state });
        if (state.phase === "ready" && !hasDisposedHostResources) publishPendingLocalPorts();
      },
      onFailure: (error) =>
        logger.error(
          `local database startup failed attempt=${databaseStartup?.coordinator.snapshot.attemptId}`,
          error,
        ),
      initializeServices: async () => {
        try {
          await runtimeComposition.start(async (adopt) => {
          if (hasDisposedHostResources) throw new Error("Local execution Host is shutting down");
        logger.info("initializing local services");
        activeSessionRealtimePort = createTaskRealtimeBridgeForHostInit(msg, parentPort);
        const {
          service: settingService,
          setWorkspaceProjection,
          migrateDesktopDataBaseDir,
        } = createSettingServiceWithMigrations({
          desktopDataDirectoryManaged: true,
          shareCredentialKeyWithDataRoot,
        });
        // 不阻塞启动：读到持久化语言后作为 X-Client-Language 的兜底。
        void settingService.get().then(
          (settings) => {
            persistedApplicationLocale = settings.locale;
          },
          () => {},
        );
        const hostApiNetworkTransport = createHostApiNetworkTransport(async () => {
          const settings = await settingService.get();
          return {
            httpProxy: settings.httpProxy,
            noProxy: settings.httpProxyNoProxy,
            caCertPath: settings.httpProxyCaCertPath,
          };
        });
        // createLocalServices 交出的会话控制 facade：只交给扩展网关（docs/plugins/extension-host.md §17.2），
        // 不注册进 ServiceCollection，不在任何 RPC 频道上。
        let appControlForExtensions: AppControlServiceHandle | undefined;
        const services = await initializeHostApiNetworkTransportOwner({
          transport: hostApiNetworkTransport,
          log: (message, details) => logger.warn(message, details),
          establishOwner: () => {
            const initializedServices = createLocalServices({
              decorateLocalAgentService,
              windowResources: executionLink?.resources,
              windowAgentSurface: executionLink ? (open, current) => {
                managementSurface = createLocalExecutionSurface(open, current);
                return managementSurface.service;
              } : undefined,
              onAppControlServiceCreated: (handle) => {
                appControlForExtensions = handle;
                windowAppControl = handle;
              },
              // 插件管理变更在 Window Host 成功返回后重推扩展进程的插件清单（§3.4），
              // 配置与重置另通知该插件的扩展设置订阅者（§16.7）。
              onPluginManagementMutated: (change) => windowHostExtensions?.refreshInventory(change),
              resolveBotProjectConnection,
              resolveBotRemoteWorkspace: (workspace) =>
                sourceServerDirectory
                  ? resolveBotRemoteWorkspace(workspace, "lookup", {
                      directory: sourceServerDirectory,
                      listSessions: () => windowRemoteConnectionRegistry.listSessions(),
                    })
                  : Promise.resolve(null),
              setWorkspaceProjection,
              remoteProjectConnection: {
                connectHost: async (host) => {
                  if (host.target?.kind === "server") {
                    const connected = await windowRemoteConnectionRegistry.connectSource({
                      target: host.target,
                      remoteAssets: msg.remoteAssets ?? {},
                      membershipIntent: "retain",
                    });
                    return remoteProjectHostIdForTarget(host.target, connected.sourceServerId);
                  }
                  if (!sourceServerManagementService)
                    throw new Error("remote-project.connector-unavailable");
                  const management = sourceServerManagementService;
                  const snapshot = await management.getSnapshot();
                  // Bug 原因：IPv6 等地址不能构成成员身份，逐条计算 ID 时会抛错，任意一条这样的线路
                  // 都会让所有设备的侧栏重连失败。它不拥有成员行，按“不匹配”处理。
                  const profiles = snapshot.profiles.filter(
                    (profile) =>
                      profile.lifecycleState !== "retired" &&
                      findRemoteProjectHostIdForProfile(profile) === host.id,
                  );
                  const preferred = new Set(
                    snapshot.servers.map((server) => server.preferredProfileId),
                  );
                  const profile =
                    profiles.find((item) => preferred.has(item.profileId)) ?? profiles[0];
                  if (!profile) throw new Error("remote-project.profile-not-found");
                  const connected = await management.connectProfile(profile.profileId, {
                    retainedOnly: true,
                  });
                  const resolved = connected.profiles.find(
                    (item) => item.profileId === profile.profileId,
                  );
                  if (
                    !resolved ||
                    !connected.states.some(
                      (state) => state.profileId === resolved.profileId && state.state === "online",
                    )
                  )
                    throw new Error("project.host-offline");
                  return remoteProjectHostIdForProfile(resolved);
                },
                // 手机一键更新远端：与设置页「更新远端」同一条 updateSource 链，守卫与状态 owner 不变。
                updateHost: async (host, input) => {
                  if (!sourceServerManagementService)
                    throw Object.assign(new Error("remote-project.update-unavailable"), {
                      code: "remote-project.update-unavailable",
                    });
                  logger.info("remote project host update requested", {
                    hostId: host.id,
                    force: input.force,
                  });
                  const outcome = await updateRemoteProjectHostServer(
                    sourceServerManagementService,
                    host,
                    input,
                  );
                  logger.info("remote project host update settled", {
                    hostId: host.id,
                    status: outcome.status,
                    ...(outcome.status === "updated" ? { resolvedHostId: outcome.hostId } : {}),
                  });
                  return outcome;
                },
                readConnectionStates: async () => {
                  const result = new Map<
                    string,
                    Pick<
                      RemoteProjectHost,
                      | "connectionStatus"
                      | "lastConnectionError"
                      | "lastConnectionStatus"
                      | "upgradeTarget"
                      | "errorCode"
                      | "canUpdateServer"
                    >
                  >();
                  for (const state of windowRemoteConnectionRegistry.listConnections()) {
                    if (state.target.kind !== "server") continue;
                    result.set(remoteProjectHostIdForTarget(state.target, state.sourceServerId), {
                      connectionStatus:
                        state.state === "online"
                          ? "online"
                          : state.state === "connecting"
                            ? "connecting"
                            : "offline",
                    });
                  }
                  if (!sourceServerDirectory || !sourceServerConnectionManager) return result;
                  const snapshot = await sourceServerDirectory.snapshot();
                  for (const state of sourceServerConnectionManager.listStates()) {
                    const profile = snapshot.profiles.find(
                      (item) => item.profileId === state.profileId,
                    );
                    if (!profile) continue;
                    // Bug 原因：IPv6 等地址的失败线路会留下连接状态，这里曾计算 ID 抛错，整个
                    // readDirectory 随之失败。它不拥有成员行，没有可投影的目标。
                    const id = findRemoteProjectHostIdForProfile(profile);
                    if (!id) continue;
                    const value =
                      state.state === "online"
                        ? "online"
                        : ["bootstrapping", "retrying", "updating"].includes(state.state)
                          ? "connecting"
                          : "offline";
                    if (
                      result.get(id)?.connectionStatus !== "online" &&
                      (result.get(id)?.connectionStatus !== "connecting" || value === "online")
                    )
                      result.set(id, {
                        connectionStatus: value,
                        lastConnectionError: state.error,
                        lastConnectionStatus: state.state,
                        // 修复原因：投影曾丢掉 upgradeTarget，桌面端过旧时详情入口误显示“更新远端”。
                        upgradeTarget: state.upgradeTarget,
                        errorCode: state.errorCode,
                        // 能力声明：只有 SSH/WSL/Docker 线路的远端过旧可由手机经 updateHost 更新。
                        ...(state.upgradeTarget === "server"
                          ? { canUpdateServer: true as const }
                          : {}),
                      });
                  }
                  return result;
                },
              },
              resolveAppControlDiscoverySource: createAppControlDiscoverySourceResolver({
                registry: windowRemoteConnectionRegistry,
                getSourceServerConnectionManager: () => sourceServerConnectionManager ?? undefined,
              }),
              resolveProjectHostService: async (hostId) => {
                const serverId = parseRemoteWorkspaceIdentity(
                  buildRemoteHostWorkspaceIdentity(hostId, "/"),
                )?.sourceServerId;
                const registered = serverId
                  ? windowRemoteConnectionRegistry.getOnlineSource(serverId)
                  : undefined;
                if (registered && serverId) {
                  // Registry handle 跨 Source 重连不换代；必须按物理连接去重，Core 重启后才会重新登记。
                  const physicalConnection =
                    registered.capabilities?.physicalOwner?.() ?? registered.services;
                  return bindRemoteProjectIdentities(
                    registered.services.get(IProjectService),
                    (workspacePath) =>
                      registryProjectIdentityRegistrations(
                        physicalConnection,
                        workspacePath,
                        async () => {
                          const workspaceIdentity = buildServerRemoteWorkspaceIdentity({
                            serverId,
                            workspacePath,
                          });
                          await registered.capabilities?.bindWorkspaceIdentity?.({
                            workspacePath,
                            stableWorkspaceIdentity: workspaceIdentity,
                          });
                          return workspaceIdentity;
                        },
                      ),
                  );
                }
                const source = sourceServerConnectionManager?.listStates().find(
                  (state) =>
                    state.sourceServerId &&
                    remoteHostIdFromWorkspaceIdentity(
                      buildServerRemoteWorkspaceIdentity({
                        serverId: state.sourceServerId,
                        workspacePath: "/",
                      }),
                    ) === hostId,
                );
                const connection = source?.sourceServerId
                  ? sourceServerConnectionManager?.getOnlineConnection(source.sourceServerId)
                  : undefined;
                if (!connection || !source?.sourceServerId) throw new Error("project.host-offline");
                const sourceServerId = source.sourceServerId;
                return bindRemoteProjectIdentities(
                  resolveServerProjectService({
                    connectionServices: connection.services,
                    serverId: sourceServerId,
                    virtualProjects: connection.serverInfo.capabilities.virtualProjects,
                    sourceServices: activeServices ?? undefined,
                  }),
                  (workspacePath) =>
                    managerProjectIdentityRegistrations(
                      connection.services,
                      workspacePath,
                      async () => {
                        await connection.services.sourceServerWorkspaceService.resolveWorkspace({
                          workspacePath,
                        });
                        return buildServerRemoteWorkspaceIdentity({
                          serverId: sourceServerId,
                          workspacePath,
                        });
                      },
                    ),
                );
              },
              parentPort,
              credentialCipherProvider: credentialCipherBridge.cipher,
              settingService,
              hostApiNetworkTransport,
              resolveClientLanguage: resolveHostClientLanguage,
              resolveReplyLanguage: () => replyLanguage,
              authorizeLocalMediaPreviewPath,
              // launch.md「The user's choice」：本机用户选择变化后，推给本窗口所有在线的远程 Host。
              forwardDynamicWorkflowUserMode: (mode) => {
                void pushDynamicWorkflowUserModeToRemoteHosts(
                  windowRemoteConnectionRegistry
                    .listReadyConnections()
                    .map(({ target, services: remoteServices }) => ({
                      target,
                      zcodeAgentService: remoteServices.get(IZCodeAgentService),
                    })),
                  mode,
                  (error) => logger.warn("remote dynamic workflow user mode forward failed", error),
                );
              },
              registerPluginSandbox: pluginSandboxRegistrationBridge.register,
              runtimeProcessEnvPatch: msg.runtimeProcessEnvPatch,
              serviceAuthorityMode: "desktop-local",
              zcodeAgentSpawnFallbackCwd: msg.agentSpawnFallbackCwd,
              zcodeBuiltinProviderConfigFilePath: msg.zcodeBuiltinProviderConfigFilePath,
              processLifecycleReporter: runtimeProcessLifecycleReporter,
              taskRuntimeReporter: runtimeTaskReporter,
              worktreeActivityReporter,
              forwardSessionMessageSendRequested: (request) => {
                parentPort?.postMessage({
                  type: HostResponseTypes.SessionMessageSendRequested,
                  request,
                });
              },
              // runNow 已经落下认领，连同 ACK 记账或失败解锁一起跟踪，不能在两次 Repo 调用之间回收。
              onAutomationManualRunRequested: (params) => trackHostWork(() => dispatchManualAutomationRun(params)),
              onProviderProvisioningSourceChanged: (trigger) => {
                parentPort?.postMessage({
                  type: HostResponseTypes.ProviderProvisioningSourceChanged,
                  trigger,
                });
              },
              // browser-use：agent 的 interaction/browserExecute 经 zcodeAgentService 转到这个 executor，
              // 再经 parentPort 到 main 的 WebContentsView+CDP 执行。
              browserControlExecutor: browserControlMainBridge,
              appControlNavigation,
              // CUA 顶部提示属于物理 Windows 桌面投影；非 Windows 和远端 authority 都不得上报。
              cuaOperationStateReporter:
                process.platform === "win32" ? cuaOperationStateReporter : undefined,
            });
            adopt(initializedServices);
            activeServices = initializedServices;
            desktopDataBaseDirMigration = migrateDesktopDataBaseDir;
            activeHostApiNetworkTransport = hostApiNetworkTransport;
            return initializedServices;
          },
        });
        if (hasDisposedHostResources || activeServices !== services) {
          throw new Error("Local execution Host changed during initialization");
        }
        const zcodeTaskService = services.getOptional(IZCodeTaskService);
        if (zcodeTaskService) {
          const reportingZCodeTaskService = createReportingRemoteZCodeTaskService(
            zcodeTaskService,
            {
              reportRunningPromptCount: false,
            },
          );
          services.register(IZCodeTaskService, reportingZCodeTaskService);
        }
        // base attachment 的 managed-worktrees 换成 router（docs/git/worktree.md §6.1）：本地与远程项目
        // 走同一个频道，router 按 workspaceIdentity 选设备。必须在 base attachment 暴露服务之前注册。
        const localManagedWorktrees = services.getOptional(IManagedWorktreeService);
        if (localManagedWorktrees) {
          managedWorktreeRouter?.dispose();
          managedWorktreeRouter = createManagedWorktreeRouter({
            local: localManagedWorktrees,
            sources: listManagedWorktreeSources,
          });
          services.register(IManagedWorktreeService, managedWorktreeRouter);
        }
        sourceServerDirectory = new SourceServerDirectory({
          settingService: services.get(ISettingService),
          credentialService: services.get(ICredentialService),
          // host 域无 debug 日志通道；按 debug 语义仅在非生产输出，生产 no-op 防止刷盘。
          logDebug: (message) => {
            if (process.env.NODE_ENV !== "production") logger.info(message);
          },
          logWarn: (message) => logger.warn(message),
        });
        const directory = sourceServerDirectory;
        const isCurrentHost = () => !hasDisposedHostResources && activeServices === services &&
          sourceServerDirectory === directory;
        // Bug 原因：release resolver 过去只传给 updateSource；启动恢复和 connectProfile 直接调用
        // Manager，在 development-content-addressed 同版本校验处拿不到本地 archive，必然误报 unavailable。
        const resolveSourceServerRelease = async (
          probe: Parameters<typeof resolveSourceServerReleaseAsset>[0],
          target: Parameters<typeof resolveSourceServerReleaseAsset>[2],
          options?: Parameters<typeof resolveSourceServerReleaseAsset>[4],
        ) =>
          await resolveSourceServerReleaseAsset(
            probe,
            msg.remoteAssets ?? {},
            target,
            {
              fetch: hostApiNetworkTransport.fetch,
            },
            options,
          );
        // 旧代码仅在备用 manager 注入桌面桥，正常首连和自动重连都绕过了资源回查与模式同步。
        const manager = new SourceServerConnectionManager({
          directory,
          admitConnection: createRemoteProjectConnectionAdmission(
            services.get(IRemoteProjectService),
          ),
          onProjectChange: notifyProjectChange,
          logWarn: (message, error) => logger.warn(message, error),
          sourceServerArtifactPolicy: msg.remoteAssets?.sourceServerArtifactPolicy ?? "release-versioned",
          resolveRelease: resolveSourceServerRelease,
          connectServer: (options) => {
            if (!isCurrentHost()) throw new Error("Local execution Host is shutting down");
            return connectDesktopSourceServer(options, {
              resolveServices: (scope) => {
                if (!isCurrentHost()) throw new Error("Local execution Host is shutting down");
                return windowRemoteConnectionRegistry.resolveScopedServices(scope);
              },
              getBots: () => isCurrentHost() ? services.getOptional(IBotsService) : undefined,
              readDynamicWorkflowMode: async () => (await services.get(ISettingService).get()).dynamicWorkflowMode,
              onModeSyncError: (error) => logger.warn("remote dynamic workflow user mode push failed", error),
            });
          },
        });
        sourceServerConnectionManager = manager;
        sourceServerManagementService = createSourceServerManagementService({
          directory: sourceServerDirectory,
          manager: sourceServerConnectionManager,
          resolveRelease: resolveSourceServerRelease,
          onDirectorySnapshot: (snapshot) => {
            sourceServerDisplayNameById.clear();
            for (const server of snapshot.servers) {
              sourceServerDisplayNameById.set(server.sourceServerId, server.displayName);
            }
          },
          onBeforeSourceServerRemoved: async (sourceServerId) => {
            const hostId = remoteHostIdFromWorkspaceIdentity(
              buildServerRemoteWorkspaceIdentity({ serverId: sourceServerId, workspacePath: "/" }),
            );
            if (!hostId) throw new Error("remote-project.invalid-host-identity");
            await services.get(IRemoteProjectService).removeHost(hostId);
            windowHostAttachmentRegistry.detachSourceSettingsAttachments(sourceServerId);
            managedWorktreeRouter?.forgetSource(sourceServerId);
            sourceServerDisplayNameById.delete(sourceServerId);
          },
          releaseUnboundProfileHost: async (profile, profiles) =>
            await releaseRemoteProjectProfileHost(
              services.get(IRemoteProjectService),
              profile,
              profiles,
            ),
        });
        sourceSettingsStateSubscription = sourceServerConnectionManager.onDidChangeState(
          (state) => {
            notifyProjectChange();
            if (state.sourceServerId && shouldDetachSourceSettingsAttachment(state.state)) {
              windowHostAttachmentRegistry.detachSourceSettingsAttachments(state.sourceServerId);
            }
            // 设备上线、换代、离线都会经过这里（Manager 先更新在线表再发布状态）：worktree router
            // 按当前连接重新订阅或冻结记录（docs/git/worktree.md §8.4）。
            managedWorktreeRouter?.syncSources();
          },
        );
        services.register(ISourceServerManagementService, sourceServerManagementService);
        // 数据同步页的设备同步状态只属于本机 Host：不进入远程 workspace RPC 合同、
        // source-settings 服务集合，也不在手机 attachment 白名单中。
        services.register(
          IDeviceSyncStateService,
          createDeviceSyncStateService({
            filePath: join(getAppConfigDir(), "data-sync-state.json"),
          }),
        );
        services.register(
          IProviderProvisioningStatusService,
          hostProviderProvisioningStatus.service,
        );
        // 扩展门面只在桌面本机 Host 注册：不进远程 workspace 合同、source-settings 与手机白名单。
        // 必须在 base attachment 之前注册，否则这条端口上看不到该频道。
        windowHostExtensions?.dispose();
        windowHostExtensions = createWindowHostExtensions({
          pluginManagement: services.get(IPluginManagementService),
          // context 组成与生成速率的数据泵（docs/plugins/extension-host.md §9、§10），也是会话读连接的底座（§17.5）。
          agent: services.get(IZCodeAgentService),
          // 会话列表泵（§17.5）：与侧栏、手机同一份控制器投影，只在本进程内交给扩展门面。
          taskRows: {
            read: () => windowHostControllerRuntime.readTaskRows(),
            subscribe: (onChange) => windowHostControllerRuntime.subscribeTaskRows(onChange),
          },
          // 扩展视图与 MCP App 共用同一条 Host → Main 沙箱登记桥（contentKind "extension"）。
          registerSandbox: pluginSandboxRegistrationBridge.register,
          inventoryWorkspacePath: msg.agentSpawnFallbackCwd ?? process.cwd(),
          // 扩展 settings 能力的读取器（含敏感值，§16.7）：只在本进程内交给网关，不登记为服务。
          userOptionsReader: getPluginUserOptionsReader(services),
          appControl: appControlForExtensions,
          // 插件项目（§17.4）：本机项目服务，与侧栏「新建项目」同一条 saveProject 路径。
          projects: services.get(IProjectService),
          // 能力 models.list（§18.1 H9）：与输入框模型选择器同一份视图。
          modelSelection: services.get(IModelSelectionService),
          // 授权记录与审计（§17.7、§17.8）：~/.zcode/v2/extensions，只由扩展门面读写。
          dataDir: join(getAppConfigDir(), "extensions"),
          postToMain: (message) => parentPort.postMessage(message),
        });
        services.register(IExtensionsService, windowHostExtensions.service);
        services.register(IExtensionViewsService, windowHostExtensions.viewsService);
        services.register(IExtensionGrantsService, windowHostExtensions.grantsService);
        // 只消费 Main 认领的名单。显式空数组不能再回退 workspacePath 否则第二窗仍会启动 Worker。
        agentWarmupTargets.forEach((target, index) => {
          warmUpZCodeAgent(
            services,
            target,
            `local host init (${index + 1}/${agentWarmupTargets.length})`,
          );
        });
        logger.info("local execution services ready; publishing waiting ports at startup barrier");
        // 服务就绪后请 Main 牵线扩展进程（首个就绪的 Window Host 会拉起它）。
        windowHostExtensions.announceReady();
        // 后台发现不阻塞首帧。最后一个端口退出不能当作发现结束；显式退出则禁止迟到批次发起连接。
        const remoteProjects = services.get(IRemoteProjectService);
        const getReconnectSettings = () => services.get(ISettingService).get();
        void runHostRequest(() => runStartupReconnectBatch({
          getSettings: getReconnectSettings,
          listCandidates: async () => isCurrentHost()
            ? (await remoteProjects.readDirectory()).hosts.filter((host) => host.kind === "server")
            : [],
          reconnect: (hosts) => Promise.all(hosts.map(async (host) => {
            if (!isCurrentHost()) return;
            try {
              await remoteProjects.connectHost(host.id);
            } catch (error) {
              logger.warn("URL Server startup reconnect failed", { hostId: host.id, error });
            }
          })),
        })).catch((error) => logger.warn("URL Server startup directory unavailable", error));

        void runHostRequest(async () => {
          await directory.initialize();
          if (!isCurrentHost()) return [];
          return runStartupReconnectBatch({
            getSettings: getReconnectSettings,
            listCandidates: async () => {
              if (!isCurrentHost()) return [];
              const retained = new Set((await remoteProjects.readDirectory()).hosts.map((host) => host.id));
              if (!isCurrentHost()) return [];
              return (await directory.listStartupReconnectCandidates()).filter(
                (candidate) => retained.has(remoteProjectHostIdForProfile(candidate.profile)),
              );
            },
            reconnect: async (candidates) => isCurrentHost() && sourceServerConnectionManager === manager
              ? manager.reconnectOnStartup(candidates)
              : [],
          });
        })
          .then((results) => {
            if (!isCurrentHost()) return;
            const online = results.filter((result) => result.status === "online").length;
            // Bug 原因：过去只记录失败计数，真实 Profile/reason 被吞掉，导致冷启动失败只能靠
            // 手动重连再次触发。启动批次最多 3 个，逐项 warn 不会形成高频日志。
            for (const result of results) {
              if (result.status === "failed") {
                logger.warn("Source Server startup reconnect failed", {
                  profileId: result.profileId,
                  error: result.error,
                });
              }
            }
            logger.info(
              `Source Server startup reconnect finished, online=${online}, failed=${results.length - online}`,
            );
          })
          .catch((error) =>
            logger.warn(
              "Source Server directory initialization failed; local services remain available",
              error,
            ),
          );
          return services;
          });
        } catch (error) {
          if (localRuntimeComposition === runtimeComposition) localRuntimeComposition = null;
          activeServices = null;
          activeHostApiNetworkTransport = null;
          windowHostExtensions?.dispose();
          windowHostExtensions = null;
          disposeResidentOwner();
          throw error;
        }
      },
    });
    await databaseStartup.coordinator.start();
  }
});

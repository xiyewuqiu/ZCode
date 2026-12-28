/**
 * Main-only process and IPC adapter.
 *
 * The module owns Electron child lifecycle, process-level facts and window
 * binding handles. Session/task state stays in Host services, SessionResidentHub
 * and TaskRealtimeBus; no renderer or CLI business projection belongs here.
 */
import type {
  BrowserBackendDescriptor,
  HostQuitBlocker,
} from "@zcode/shared";
import {
  createSystemCredentialCipher,
  executeCredentialCipherRequest,
} from "@zcode/shared/credential-security";
import { getCredentialsFilePath } from "@zcode/services/node";
import { bindAppControlNavigationHost } from "#src/app-control-navigation/main.js";
/* eslint-disable max-lines -- host process 统一处理 main↔host 生命周期、日志、ZCode Agent，拆分前先保持跨进程消息收口。 */
import {
  type HostCuaOperationStateResponse,
  type HostDataBaseDirUpdateResult,
  type ProviderProvisioningLaneStatus,
  type RemoteTarget,
  type TaskRealtimeHostDeliveryKind,
  type WorkspacePurpose,
  CREDENTIAL_KEY_SHARE_UNAVAILABLE_ERROR_CODE,
  formatZCodeHostProcessName,
  HostMessageTypes,
  hostResponseMessageSchema,
  HostResponseTypes,
  InternalChannels,
  LAUNCH_MARKS_QUERY_KEY,
  RUNTIME_ZCODE_DEBUG,
  serializeLaunchMarks,
} from "@zcode/shared";
import type {
  PluginSandboxHandle,
  PluginSandboxRegisterRequestPayload,
  PluginSandboxRegisterResultPayload,
} from "@zcode/shared/mcp-apps";
import type { UtilityProcess as ElectronUtilityProcess, MessagePortMain } from "electron";
import {
  app,
  BrowserWindow,
  utilityProcess as electronUtilityProcess,
  MessageChannelMain,
} from "electron";
import { randomUUID } from "node:crypto";
import { executionSurfaceArg, type LocalExecutionInit } from "#src/local-execution/contract.js";
import { ensureLocalExecutionProcess, connectLocalExecutionProcess } from "./localExecutionProcess.js";
import { isAbsolute, join } from "node:path";
import { BroadcastHub } from "./broadcastHub.js";
import { bindDatabaseStartupRelay } from "./databaseStartupRelay.js";
import { getMainLaunchPartialMarks } from "./desktopLaunchMarks.js";
import { markStartupStage } from "./startupStageMetrics.js";
import { resolveChildProcessCompileCacheDir } from "./mainCompileCache.js";
import {
  buildHostProcessEnv,
  hostModulePath,
  resolveBundledGlmBinaryPath,
} from "./desktopRuntimeEnv.js";
import { ingestHostNetworkCapture } from "./resourceManagerNetwork.js";
import { buildHostE2ECoverageEnv } from "./e2eCoverage.js";
import { createHostLogRelay } from "./hostLogRelay.js";
import { resolveHostResourceUsageResult } from "./resourceManagerHostSampling.js";
import {
  isMainApplicationWindowWebContents,
  registerHostAgentProcess,
  registerHostProcess,
  unregisterHostAgentProcess,
  unregisterHostProcess,
} from "./resourceManagerWindow.js";
import type { RemoteAssetDirs } from "./desktopRuntimeEnv.js";
import type { TaskRealtimeBus } from "./taskRealtimeBus.js";
import type { SessionResidentHub } from "./sessionResidentHub.js";

export interface WindowBootstrapOptions {
  restoreSession?: boolean;
  supportsSettings?: boolean;
  initialWorkspacePath?: string;
  initialWorkspacePurpose?: WorkspacePurpose;
  unavailableWorkspacePath?: string;
  windowKind?: "main" | "update-status";
  locale?: string;
}

export interface HostInitMessage {
  locale?: LocalExecutionInit["locale"];
  browserBackendIdentity?: { id: string; generation: number };
  browserExtensionBackends?: BrowserBackendDescriptor[];
  type: typeof HostMessageTypes.InitLocal;
  hostId?: string;
  databaseStartupId?: string;
  deliveryKind?: TaskRealtimeHostDeliveryKind;
  deviceMid?: string;
  workspacePath?: string;
  workspaceIdentity?: string;
  agentWarmupTargets?: Array<{
    workspacePath: string;
    workspaceIdentity?: string;
  }>;
  agentSpawnFallbackCwd?: string;
  remoteAssets?: RemoteAssetDirs;
  /** Main 持有的 Agent 回复语言（null 为未设置）；后续变化由 reply-language-changed 推送。 */
  replyLanguage: string | null;
  /** Main 解析后的 ZCode Built-in Provider Config 路径；Host/Services 不感知 Electron 安装布局。 */
  zcodeBuiltinProviderConfigFilePath: string;
  /** 构建固定目标，不包含安装状态；本机 Host 用共享纯函数解析记录地址。 */
  /** Main 提前异步采集并过滤的本机 runtime 环境；只允许传给 InitLocal。 */
  runtimeProcessEnvPatch?: Record<string, string>;
}

export interface SpawnHostProcessOptions {
  internalChannel?: typeof InternalChannels.ServicePort | typeof InternalChannels.ScopedServicePort;
  internalPayload?: unknown;
  registerBroadcast?: boolean;
  taskRealtime?: {
    workspaceKeys: Iterable<string>;
    deliveryKind?: TaskRealtimeHostDeliveryKind;
    onHostId?: (hostId: string) => void;
  };
  onPortReady?: (port: MessagePortMain) => void;
  /** 传 false 只初始化执行者，首个页面和重挂页面都在进程登记后独立 AttachServicePort。 */
  attachInitialServicePort?: boolean;
}

const exitedHostProcesses = new WeakSet<ElectronUtilityProcess>();
const disposingHostProcesses = new Set<ElectronUtilityProcess>();
/** 进程登记从 fork 持有到真实 exit；窗口映射消失或暂时无路由均不能让退出屏障漏掉 child。 */
const hostWindowBindings = new Map<
  ElectronUtilityProcess,
  {
    rebind: (win: BrowserWindow) => (() => void) | undefined;
    bindRenderer: (win: BrowserWindow) => (() => void) | undefined;
    activeWindow: () => { win: BrowserWindow } | undefined;
  }
>();

/** 返回不可跨 reload 复用的页面身份；无窗口、端口未交付或正在退出均无原生能力。 */
export function getHostProcessRenderer(child: ElectronUtilityProcess) {
  return hostWindowBindings.get(child)?.activeWindow();
}

/** 原生能力只随已交付的观察端口开放；同一窗口 reload 也会换一份撤销句柄。 */
export function bindHostProcessRenderer(child: ElectronUtilityProcess, win: BrowserWindow) {
  return hostWindowBindings.get(child)?.bindRenderer(win);
}

export function listLiveHostProcesses(): ElectronUtilityProcess[] {
  return Array.from(hostWindowBindings.keys());
}

/** 临时安装原生绑定，交给 Hub 同步提交；提交失败时只撤销这一代。 */
export function adoptHostProcessWindow(
  child: ElectronUtilityProcess,
  win: BrowserWindow,
): (() => void) | undefined {
  if (exitedHostProcesses.has(child) || disposingHostProcesses.has(child)) return;
  return hostWindowBindings.get(child)?.rebind(win);
}

export function listDisposingHostProcesses(): ElectronUtilityProcess[] {
  return Array.from(disposingHostProcesses);
}

export function loadWindow(
  win: BrowserWindow,
  page: "index" | "login" = "index",
  bootstrap?: WindowBootstrapOptions,
): Promise<void> {
  const query = Object.fromEntries(
    Object.entries({
      restoreSession:
        bootstrap?.restoreSession == null ? undefined : String(bootstrap.restoreSession),
      supportsSettings:
        bootstrap?.supportsSettings == null ? undefined : String(bootstrap.supportsSettings),
      initialWorkspacePath: bootstrap?.initialWorkspacePath,
      initialWorkspacePurpose: bootstrap?.initialWorkspacePurpose,
      unavailableWorkspacePath: bootstrap?.unavailableWorkspacePath,
      windowKind: bootstrap?.windowKind,
      locale: bootstrap?.locale,
    }).filter((entry): entry is [string, string] => entry[1] != null),
  );

  if (page === "index") {
    const partial = getMainLaunchPartialMarks();
    query[LAUNCH_MARKS_QUERY_KEY] = serializeLaunchMarks({
      ...partial,
      loadUrl: Date.now(), // T3
    });
  }

  // 生产包不能信任继承环境中的开发服务器地址，否则会被本机开发会话劫持为空白页。
  if (!app.isPackaged && process.env["ELECTRON_RENDERER_URL"]) {
    const base = process.env["ELECTRON_RENDERER_URL"];
    const url = new URL(page === "login" ? `${base}/login.html` : base);
    for (const [key, value] of Object.entries(query)) {
      url.searchParams.set(key, value);
    }
    return win.loadURL(url.toString());
  } else {
    return win.loadFile(join(import.meta.dirname, `../renderer/${page}.html`), {
      query,
    });
  }
}

type HostLogger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

function answerCredentialRequest(
  child: ElectronUtilityProcess,
  cipher: ReturnType<typeof createSystemCredentialCipher>,
  request: Parameters<typeof executeCredentialCipherRequest>[1],
  logger: HostLogger,
): void {
  void executeCredentialCipherRequest(cipher, request).then((reply) => {
    if (!exitedHostProcesses.has(child)) child.postMessage({ type: HostMessageTypes.CredentialCipherResult, ...reply });
  }).catch(() => {
    // 凭据输入和输出绝不进入日志。
    if (!exitedHostProcesses.has(child)) logger.warn("Host credential reply unavailable");
  });
}

/** 不持有首窗闭包，不注册窗口、重挂、广播、目录迁移或原生请求处理器。 */
function bindExecutionProcess(child: ElectronUtilityProcess, label: string, logger: HostLogger,
  facts: Pick<Parameters<typeof spawnHostProcess>[3], "hostQuitBlockersMap" | "hostRunningTaskCountMap" |
    "onCuaOperationStateChanged" | "onCuaOperationStateSourceExited">,
): void {
  const cipher = createSystemCredentialCipher({ filePath: getCredentialsFilePath() });
  const logs = createHostLogRelay(label, logger as Parameters<typeof createHostLogRelay>[1]);
  function receive(message: unknown): void {
    if (exitedHostProcesses.has(child)) return;
    const result = hostResponseMessageSchema.safeParse(message);
    if (!result.success) return;
    const data = result.data;
    switch (data.type) {
      case HostResponseTypes.CredentialCipherRequest: {
        const { type: _type, ...request } = data;
        answerCredentialRequest(child, cipher, request, logger);
        break;
      }
      // 修复原因（2026-12-27）：受管操作和后台执行已移到根，不能因末窗关闭丢失退出阻塞事实。
      case HostResponseTypes.QuitBlockersChanged:
        if (data.blockers.length) facts.hostQuitBlockersMap.set(child, data.blockers);
        else facts.hostQuitBlockersMap.delete(child);
        break;
      case HostResponseTypes.AgentRunningTaskCountChanged:
        if (data.runningTaskCount > 0) facts.hostRunningTaskCountMap.set(child, data.runningTaskCount);
        else facts.hostRunningTaskCountMap.delete(child);
        break;
      case HostResponseTypes.CuaOperationState: facts.onCuaOperationStateChanged?.(child, data); break;
      case HostResponseTypes.Log: logs.onStructuredLog(data); break;
      case HostResponseTypes.AgentProcessSpawned: registerHostAgentProcess(label, data); break;
      case HostResponseTypes.AgentProcessExited: unregisterHostAgentProcess(label, data.pid); break;
      case HostResponseTypes.AgentProcessReady: markStartupStage("agentReady", { workspacePath: data.workspacePath }); break;
      case HostResponseTypes.NetworkCaptureBatch: ingestHostNetworkCapture(data.batch, child.pid ?? 0); break;
      case HostResponseTypes.ResourceUsageSnapshotResult: resolveHostResourceUsageResult(label, data); break;
    }
  }
  child.once("exit", (code) => {
    exitedHostProcesses.add(child);
    disposingHostProcesses.delete(child);
    // 修复原因（2026-12-28）：根与窗口共享真实 exit 屏障；观察者抛错不能截断后续监听和强杀计时器清理。
    const cleanup = (release: () => void) => {
      try {
        release();
      } catch (error) {
        logger.warn(`[execution] root exit cleanup failed (${label})`, error);
      }
    };
    cleanup(() => child.removeListener("message", receive));
    facts.hostQuitBlockersMap.delete(child);
    facts.hostRunningTaskCountMap.delete(child);
    cleanup(() => facts.onCuaOperationStateSourceExited?.(child));
    cleanup(() => unregisterHostProcess(label));
    cleanup(() => logs.flushRawLogs());
    cleanup(() => logger.info(`[execution] root exited code=${code}`));
  });
  child.on("message", receive);
  registerHostProcess(label, child);
  logger.info(`[execution] forked root pid=${child.pid ?? "pending"}`);
}

export function spawnHostProcess(
  win: BrowserWindow,
  label: string,
  initMessage: HostInitMessage,
  dependencies: {
    hostProcessLocalEnv: Record<string, string>;
    logger: {
      info: (...args: unknown[]) => void;
      warn: (...args: unknown[]) => void;
    };
    broadcastHub: BroadcastHub;
    /** main 唯一的会话常驻注册表；提供后该 window Host 参与跨窗口只读 attach。 */
    sessionResidentHub?: SessionResidentHub;
    taskRealtimeBus?: TaskRealtimeBus;
    windowHostProcessMap: Map<number, ElectronUtilityProcess>;
    hostRunningTaskCountMap: Map<ElectronUtilityProcess, number>;
    /** 区分零计数和未收到首个回执；两者都不能替代 Host 的空闲证明。 */
    hostRunningTaskCountKnownSet?: Set<ElectronUtilityProcess>;
    /** 每个 Host 当前阻止退出的事项（docs/git/worktree.md §6.4）；空集合时删除条目。 */
    hostQuitBlockersMap: Map<ElectronUtilityProcess, HostQuitBlocker[]>;
    onDataBaseDirUpdateResult?: (
      child: ElectronUtilityProcess,
      result: HostDataBaseDirUpdateResult,
    ) => void;
    onWorkspaceRunningTaskCountChanged?: (
      child: ElectronUtilityProcess,
      event: {
        workspacePath: string;
        workspaceIdentity?: string;
        runningTaskCount: number;
      },
    ) => void;
    onCuaOperationStateChanged?: (
      source: ElectronUtilityProcess,
      event: HostCuaOperationStateResponse,
    ) => void;
    onCuaOperationStateSourceExited?: (source: ElectronUtilityProcess) => void;
    /** host → main：定时任务派发结果，转交给 cron scheduler 结算调度状态机。 */
    onCronRunResult?: (source: ElectronUtilityProcess, result: {
      dispatchId: string;
      runId: string;
      ok: boolean;
      taskId?: string;
      sessionId?: string;
      error?: string;
      failureKind?: "transient" | "permanent";
    }) => void;
    /** host 中 manual run 落库后请求 main 立即唤醒 scheduler。 */
    onCronSchedulerWakeRequested?: (automationId: string) => void;
    /** 只转发经 schema 校验的进程级事实；hostId 和 child 取自本次 fork，不信任消息自报身份。 */
    onHostActivityChanged?: (hostId: string, child: ElectronUtilityProcess) => void;
    onHostIdleResult?: (
      hostId: string,
      child: ElectronUtilityProcess,
      requestId: string,
      idle: boolean,
    ) => void;
    /** Host 进程退出后清理 main 侧的保留 Host 登记（窗口已关闭时不再可 attach）。 */
    onHostProcessExited?: (child: ElectronUtilityProcess, hostId: string) => void;
    isShuttingDown?: () => boolean;
    // browser-use：main 用 WebContentsView+CDP 执行一条命令。实现由宿主注入；缺省则 backend_unavailable。
    handleBrowserExecuteRequest?: (params: {
      win: BrowserWindow;
      isCurrent: () => boolean;
      requestId: string;
      browserId?: string;
      browserGeneration?: number;
      controlScopeId?: string;
      sessionId: string;
      turnId?: string;
      workspaceKey?: string;
      workspacePath?: string;
      workspaceIdentity?: string;
      remoteSessionId?: string;
      clientMode?: "desktop-continuous" | "web-remote-replayable";
      sessionContext?: "live" | "cached";
      command: unknown;
    }) => Promise<{ ok: boolean; [k: string]: unknown }>;
    /** Host 已完成附件授权后，由 Main 将本地视频 realpath 加入精确协议授权集合。 */
    authorizeLocalMediaPreviewPath?: (path: string) => Promise<string>;
    /** Host 校验完插件 UI HTML 后交给 Main 沙箱注册表登记，返回句柄。 */
    registerPluginSandbox?: (
      input: PluginSandboxRegisterRequestPayload,
    ) => PluginSandboxHandle | Promise<PluginSandboxHandle>;
    /** 数据同步页经本机 Host 读取 / 重试 Main 协调器的 Provisioning lane（按 sourceServerId）。 */
    providerProvisioningLanes?: {
      getStatus(
        sourceServerId: string,
        options: { waitForIdle: boolean },
      ): Promise<ProviderProvisioningLaneStatus>;
      retry(sourceServerId: string): Promise<ProviderProvisioningLaneStatus>;
    };
  },
  options?: SpawnHostProcessOptions,
): ElectronUtilityProcess {
  const windowId = win.webContents.id;
  if (dependencies.isShuttingDown?.() || dependencies.windowHostProcessMap.has(windowId) ||
      dependencies.sessionResidentHub?.getHostIdByWindowId(windowId)) {
    // 窗口表是派生投递地址。Hub 已认领而窗口表尚未发布时也绝不启动第二个 UtilityProcess。
    throw new Error("Cannot start a second or retiring local host binding");
  }
  const hostId = randomUUID();
  const hostLogRelay = createHostLogRelay(
    label,
    dependencies.logger as Parameters<typeof createHostLogRelay>[1],
  );
  let broadcastRegistered = false;
  let resourceRegistered = false;
  let binding: {
    win: BrowserWindow;
    relay: ReturnType<typeof bindDatabaseStartupRelay>;
    release: () => void;
  } | undefined;
  // 系统库只由 Main 访问；路径在 fork 时绑定，Host 不能指定其他凭据目录。
  // 与 Host 凭据服务共用同一路径解析入口，保证 Main 绑定的 cipher 与 Host 读写的文件一致。
  const credentialCipher = createSystemCredentialCipher({ filePath: getCredentialsFilePath() });
  const glmBinaryPath = resolveBundledGlmBinaryPath();
  // Host 没有自己的 bootstrap，用 env 继承 Main 的 V8 编译缓存目录，冷启动少编译整棵 services 依赖图。
  const compileCacheDir = resolveChildProcessCompileCacheDir();
  const compileCacheEnv: Record<string, string> = compileCacheDir
    ? { NODE_COMPILE_CACHE: compileCacheDir }
    : {};
  const execArgv = [
    ...(RUNTIME_ZCODE_DEBUG ? [`--inspect-brk=${RUNTIME_ZCODE_DEBUG}`] : []),
    "--no-warnings",
  ];
  const env = {
    ...buildHostProcessEnv(dependencies.hostProcessLocalEnv),
    ...buildHostE2ECoverageEnv(),
    ...compileCacheEnv,
    ...(process.platform === "darwin" ? { ZCODE_CUA_LAUNCHER_PID: String(process.pid) } : {}),
  };
  const hub = dependencies.sessionResidentHub;
  const execution = hub && ensureLocalExecutionProcess({
    hub, init: initMessage, env,
    unavailable: (root) => exitedHostProcesses.has(root) || disposingHostProcesses.has(root) || !!dependencies.isShuttingDown?.(),
    bindProcess: (root, name) => bindExecutionProcess(root, name, dependencies.logger, {
      hostQuitBlockersMap: dependencies.hostQuitBlockersMap,
      hostRunningTaskCountMap: dependencies.hostRunningTaskCountMap,
      onCuaOperationStateChanged: dependencies.onCuaOperationStateChanged,
      onCuaOperationStateSourceExited: dependencies.onCuaOperationStateSourceExited,
    }),
    dispose: (root, name) => disposeHostProcess(root, name, new WeakMap(), dependencies.logger),
  });
  const child = electronUtilityProcess.fork(hostModulePath, execution ? [executionSurfaceArg] : [], {
    serviceName: formatZCodeHostProcessName(label),
    execArgv,
    env: { ...env, ZCODE_PROCESS_LABEL: label },
  });

  // fork 后先登记真实 exit，再安装窗口资源、发送 Init 或把端口交给外部回调。
  // PID 尚未发布、端口投递失败及摘窗期间都仍是退出屏障中的同一进程。
  const browserOwner = new WeakRef(win);
  let renderer: { win: BrowserWindow; release: () => void } | undefined;
  child.once("exit", onExit);
  hostWindowBindings.set(child, { rebind: bindWindow, bindRenderer, activeWindow });

  dependencies.logger.info(
    `[spawnHostProcess] forked host process for (${label}), pid=${child.pid}`,
  );
  dependencies.logger.info(`[spawnHostProcess] host module path: ${hostModulePath}`);
  dependencies.logger.info(`[spawnHostProcess] glm binary path: ${glmBinaryPath ?? "<not found>"}`);
  dependencies.logger.info(
    `[spawnHostProcess] BIGMODEL_OAUTH_APP_SECRET source: ${process.env.BIGMODEL_OAUTH_APP_SECRET ? "process" : dependencies.hostProcessLocalEnv.BIGMODEL_OAUTH_APP_SECRET ? "dotenv" : "fallback"}`,
  );

  function bindWindow(next: BrowserWindow): (() => void) | undefined {
    if (binding || next.isDestroyed() || next.webContents.isDestroyed()) return;
    const mapped = dependencies.windowHostProcessMap.get(next.webContents.id);
    if (mapped && mapped !== child) return;
    const relay = bindDatabaseStartupRelay(next, child, hostId);
    const release = () => {
      if (binding?.release !== release) return;
      binding = undefined;
      next.removeListener("closed", release);
      renderer?.release();
      if (!exitedHostProcesses.has(child)) relay.dispose();
    };
    // 正常 exit 留给 relay 发布失败状态；未提交的绑定则必须连 IPC 监听一起撤销。
    const rollback = () => {
      relay.dispose();
      release();
    };
    try {
      binding = { win: next, relay, release };
      // 保留裁决可能同步重入重挂，必须先卸下旧窗的监听，不能等到后继已开始安装。
      next.prependOnceListener("closed", release);
      if (next.isDestroyed() || next.webContents.isDestroyed() ||
          dependencies.windowHostProcessMap.get(next.webContents.id) !== mapped ||
          exitedHostProcesses.has(child) || disposingHostProcesses.has(child)) {
        rollback();
        return;
      }
      return rollback;
    } catch (error) {
      rollback();
      throw error;
    }
  }

  function bindRenderer(next: BrowserWindow): (() => void) | undefined {
    if (binding?.win !== next || renderer || disposingHostProcesses.has(child) ||
        dependencies.isShuttingDown?.() || next.isDestroyed() || next.webContents.isDestroyed() ||
        next.webContents.isCrashed() || dependencies.windowHostProcessMap.get(next.webContents.id) !== child) return;
    // 默认导航直接使用构造时的 win，不经过显式目标解析器。监听也必须随页面撤销，
    // 否则旧页面的在途导航会在同窗 reload 或换窗后继续持有原生权限。
    const page = { win: next, release };
    const unbind = bindAppControlNavigationHost(next, child, (id) => {
      if (activeWindow() !== page) return null;
      const target = BrowserWindow.fromId(id);
      if (!target || target.isDestroyed() || target.webContents.isDestroyed() ||
          !isMainApplicationWindowWebContents(target.webContents.id)) return null;
      const owner = dependencies.windowHostProcessMap.get(target.webContents.id);
      return owner && getHostProcessRenderer(owner)?.win === target ? target : null;
    });
    function release() {
      if (renderer !== page) return;
      renderer = undefined;
      try {
        unbind();
      } catch (error) {
        dependencies.logger.warn(`[spawnHostProcess] navigation detach failed (${label})`, error);
      }
    }
    renderer = page;
    try {
      binding.relay.replay();
      if (activeWindow() === page) return release;
      release();
    } catch (error) {
      release();
      throw error;
    }
  }

  function activeWindow() {
    if (!binding || !renderer || binding.win !== renderer.win || disposingHostProcesses.has(child) ||
        dependencies.isShuttingDown?.()) return;
    const current = renderer.win;
    if (current.isDestroyed() || current.webContents.isDestroyed() || current.webContents.isCrashed()) return;
    if (dependencies.windowHostProcessMap.get(current.webContents.id) !== child) return;
    return renderer;
  }

  function postReply(message: unknown): void {
    // 主进程异步服务可能晚于 child 退出。发送失败不是业务失败，不得再发一次失败回包。
    if (exitedHostProcesses.has(child)) return;
    try {
      child.postMessage(message);
    } catch {
      dependencies.logger.warn(`[spawnHostProcess] host reply unavailable (${label})`);
    }
  }

  function onHostMessage(message: unknown): void {
    if (exitedHostProcesses.has(child)) return;
    const result = hostResponseMessageSchema.safeParse(message);
    if (!result.success) {
      return;
    }

    if (result.data.type === HostResponseTypes.DataBaseDirUpdateResult) {
      dependencies.onDataBaseDirUpdateResult?.(child, result.data);
      return;
    }

    if (result.data.type === HostResponseTypes.CredentialCipherRequest) {
      const { type: _type, ...request } = result.data;
      answerCredentialRequest(child, credentialCipher, request, dependencies.logger);
      return;
    }

    if (result.data.type === HostResponseTypes.CredentialKeyShareRequest) {
      const { requestId, targetBaseDir } = result.data;
      // 修复原因（ZCT-2120723935487688704）：切换数据存储路径只复制凭据文件，新根缺少系统条目，
      // 重启后掉登录且无法重新登录。Host 只提供数据根；凭据路径由 Main 按 copyDataDirectory 的
      // 目标布局推导，密钥不离开 Main，也不开放对目标目录的加解密。
      const share = isAbsolute(targetBaseDir)
        ? credentialCipher.shareKeyWithCopiedCredentials(
            join(targetBaseDir, ".zcode", "v2", "credentials.json"),
          )
        : Promise.reject(new Error("Data root must be absolute"));
      void share
        .then(
          () => ({ ok: true }),
          () => ({ ok: false, errorCode: CREDENTIAL_KEY_SHARE_UNAVAILABLE_ERROR_CODE }),
        )
        .then((reply) => {
          dependencies.logger.info(`[credential-key-share] ${reply.ok ? "completed" : "failed"}`);
          if (!exitedHostProcesses.has(child)) {
            child.postMessage({
              type: HostMessageTypes.CredentialKeyShareResult,
              requestId,
              ...reply,
            });
          }
        })
        .catch(() => {
          // Host 已退出时只能放弃回包；原生异常不进入日志，避免泄露系统细节。
        });
      return;
    }

    if (result.data.type === HostResponseTypes.DatabaseStartupState) {
      binding?.relay.receive(result.data.state);
      // 启动阶段埋点第 1 段：Host 完成本地数据库/服务初始化（此后才可能接受 attachment）。
      if (result.data.state.phase === "ready") {
        markStartupStage("hostReady", {
          workspacePath: initMessage.workspacePath ?? null,
          workspaceIdentity: initMessage.workspaceIdentity ?? null,
        });
      }
      return;
    }

    if (result.data.type === HostResponseTypes.Log) {
      hostLogRelay.onStructuredLog(result.data);
      return;
    }

    if (result.data.type === HostResponseTypes.NetworkCaptureBatch) {
      ingestHostNetworkCapture(result.data.batch, child.pid ?? 0);
      return;
    }

    if (result.data.type === HostResponseTypes.ResourceUsageSnapshotResult) {
      resolveHostResourceUsageResult(label, result.data);
      return;
    }

    if (result.data.type === HostResponseTypes.LocalMediaPreviewPathAuthorizeRequest) {
      const request = result.data;
      const authorize = dependencies.authorizeLocalMediaPreviewPath;
      const origin = activeWindow();
      const unavailable = () => postReply({
        type: HostMessageTypes.LocalMediaPreviewPathAuthorizeResult,
        requestId: request.requestId,
        ok: false,
        error: "Local media preview path authorization is unavailable.",
      });
      if (!authorize || !origin) {
        unavailable();
        return;
      }
      // realpath 解析期间可能已换页，旧请求的授权路径不能交给后继页面。
      void authorize(request.path)
        .then((path) => {
          if (activeWindow() !== origin) return unavailable();
          postReply({
            type: HostMessageTypes.LocalMediaPreviewPathAuthorizeResult,
            requestId: request.requestId,
            ok: true,
            path,
          });
        })
        .catch((error) => {
          if (activeWindow() !== origin) return unavailable();
          postReply({
            type: HostMessageTypes.LocalMediaPreviewPathAuthorizeResult,
            requestId: request.requestId,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      return;
    }

    if (result.data.type === HostResponseTypes.PluginSandboxRegisterRequest) {
      const request = result.data;
      const register = dependencies.registerPluginSandbox;
      const origin = activeWindow();
      const reply = (payload: PluginSandboxRegisterResultPayload) =>
        postReply({ type: HostMessageTypes.PluginSandboxRegisterResult, ...payload });
      const unavailable = () => reply({
        requestId: request.requestId,
        ok: false,
        error: "Plugin UI sandbox is unavailable.",
      });
      if (!register || !origin || request.ownerWebContentsId !== origin.win.webContents.id) {
        unavailable();
        return;
      }
      void Promise.resolve()
        .then(() => {
          // 同一个 child 可能已绑定另一扇窗口。登记前、异步返回后都只认原绑定实例。
          if (activeWindow() !== origin) throw new Error("Plugin UI sandbox is unavailable.");
          // schema 的 refine 已按 contentKind 校验归属，zod 的推导类型表达不出这层判别。
          return register(request as PluginSandboxRegisterRequestPayload);
        })
        .then((handle) => activeWindow() === origin
          ? reply({ requestId: request.requestId, ok: true, ...handle })
          : unavailable())
        .catch((error: unknown) => {
          if (activeWindow() !== origin) return unavailable();
          reply({
            requestId: request.requestId,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      return;
    }

    if (result.data.type === HostResponseTypes.CuaOperationState) {
      // Main 只投影 Host 已经判定的 turn 状态，不在这里重复解析 session/tool 业务事件。
      dependencies.onCuaOperationStateChanged?.(child, result.data);
      return;
    }

    if (result.data.type === HostResponseTypes.ProviderProvisioningLaneRequest) {
      const request = result.data;
      const lanes = dependencies.providerProvisioningLanes;
      const reply = (status: ProviderProvisioningLaneStatus) =>
        postReply({
          type: HostMessageTypes.ProviderProvisioningLaneResult,
          requestId: request.requestId,
          status,
        });
      // 没有协调器（例如未接线的测试宿主）时回「无 lane」：Host 请求总有应答，不靠超时收尾。
      if (!lanes) {
        reply({ lane: "none" });
        return;
      }
      void (
        request.action === "retry"
          ? lanes.retry(request.sourceServerId)
          : lanes.getStatus(request.sourceServerId, { waitForIdle: request.action === "wait" })
      ).then(reply, (error: unknown) => {
        // 协调器的查询与重试不会抛出；万一抛出也要应答，避免 Renderer 一直停在「同步中」。
        dependencies.logger.warn("[provider-provisioning] lane request failed", {
          action: request.action,
          error: error instanceof Error ? error.message : String(error),
        });
        reply({ lane: "none" });
      });
      return;
    }

    if (result.data.type === HostResponseTypes.BrowserExecuteRequest) {
      // browser-use：main 用 WebContentsView+CDP 执行命令（handleBrowserExecuteRequest）。
      // 缺省实现时返回 backend_unavailable，保证通道打通但不阻塞。
      const requestId = result.data.requestId;
      const handler = dependencies.handleBrowserExecuteRequest;
      const origin = activeWindow();
      const fallback = {
        ok: false as const,
        error: {
          code: "backend_unavailable",
          message: "browser executor not ready",
        },
        elapsedMs: 0,
      };
      // 内置浏览器的 backend 身份随 InitLocal 固定。重挂只恢复会话，不能把旧窗命令
      //（尤其未携带 browserId 的兼容请求）改投后继窗口的原生浏览器。
      void (
        handler && origin && origin.win === browserOwner.deref()
          ? handler({
              win: origin.win,
              isCurrent: () => activeWindow() === origin,
              requestId,
              controlScopeId: result.data.controlScopeId,
              browserId: result.data.browserId,
              browserGeneration: result.data.browserGeneration,
              sessionId: result.data.sessionId,
              turnId: result.data.turnId,
              workspaceKey: result.data.workspaceKey,
              workspacePath: result.data.workspacePath,
              workspaceIdentity: result.data.workspaceIdentity,
              remoteSessionId: result.data.remoteSessionId,
              clientMode: result.data.clientMode,
              sessionContext: result.data.sessionContext,
              command: result.data.command,
            }).catch((error: unknown) => ({
              ok: false as const,
              error: {
                code: "execution_error",
                message: error instanceof Error ? error.message : String(error),
              },
              elapsedMs: 0,
            }))
          : Promise.resolve(fallback)
      ).then((commandResult) => {
        postReply({
          type: HostMessageTypes.BrowserExecuteResult,
          requestId,
          result: activeWindow() === origin ? commandResult : fallback,
        });
      });
      return;
    }

    if (result.data.type === HostResponseTypes.AgentProcessSpawned) {
      registerHostAgentProcess(label, {
        pid: result.data.pid,
        provider: result.data.provider,
        workspacePath: result.data.workspacePath,
        command: result.data.command,
        args: result.data.args,
        startedAt: result.data.startedAt,
      });
      return;
    }

    if (result.data.type === HostResponseTypes.AgentProcessReady) {
      // 启动阶段埋点第 2 段：Agent 首次通过模型执行门禁（此前 CLI 进程已在跑，但还不能发 prompt）。
      markStartupStage("agentReady", { workspacePath: result.data.workspacePath });
      return;
    }

    if (result.data.type === HostResponseTypes.AgentProcessExited) {
      unregisterHostAgentProcess(label, result.data.pid);
      return;
    }

    if (result.data.type === HostResponseTypes.AgentProcessError) {
      return;
    }

    if (result.data.type === HostResponseTypes.AgentProcessException) {
      return;
    }

    if (result.data.type === HostResponseTypes.CronRunResult) {
      dependencies.onCronRunResult?.(child, {
        dispatchId: result.data.dispatchId,
        runId: result.data.runId,
        ok: result.data.ok,
        taskId: result.data.taskId,
        sessionId: result.data.sessionId,
        error: result.data.error,
        failureKind: result.data.failureKind,
      });
      return;
    }

    if (result.data.type === HostResponseTypes.CronSchedulerWakeRequest) {
      dependencies.onCronSchedulerWakeRequested?.(result.data.automationId);
      return;
    }

    if (result.data.type === HostResponseTypes.QuitBlockersChanged) {
      if (result.data.blockers.length > 0) {
        dependencies.hostQuitBlockersMap.set(child, result.data.blockers);
      } else {
        dependencies.hostQuitBlockersMap.delete(child);
      }
      return;
    }

    if (result.data.type === HostResponseTypes.HostIdleResult) {
      dependencies.onHostIdleResult?.(hostId, child, result.data.requestId, result.data.idle);
      return;
    }

    if (result.data.type === HostResponseTypes.AgentRunningTaskCountChanged) {
      dependencies.hostRunningTaskCountKnownSet?.add(child);
      if (result.data.runningTaskCount > 0) {
        dependencies.hostRunningTaskCountMap.set(child, result.data.runningTaskCount);
      } else {
        dependencies.hostRunningTaskCountMap.delete(child);
      }
      // 计数不是完整工作集合；变化只唤醒摘窗后的空闲复核，不能以 0 直接结束 Host。
      dependencies.onHostActivityChanged?.(hostId, child);
      dependencies.logger.info(
        `[app-quit] host running agent sessions updated (${label}) count=${result.data.runningTaskCount}`,
      );
      return;
    }

    if (result.data.type === HostResponseTypes.WorkspaceRunningTaskCountChanged) {
      dependencies.onWorkspaceRunningTaskCountChanged?.(child, {
        workspacePath: result.data.workspacePath,
        workspaceIdentity: result.data.workspaceIdentity,
        runningTaskCount: result.data.runningTaskCount,
      });
      return;
    }
  }

  function onStderr(data: Buffer): void {
    hostLogRelay.onStderr(data.toString());
  }
  function onStdout(data: Buffer): void {
    hostLogRelay.onStdout(data.toString());
  }

  function onExit(code: number): void {
    exitedHostProcesses.add(child);
    hostWindowBindings.delete(child);
    disposingHostProcesses.delete(child);
    dependencies.hostRunningTaskCountMap.delete(child);
    dependencies.hostRunningTaskCountKnownSet?.delete(child);
    dependencies.hostQuitBlockersMap.delete(child);
    const replacement = dependencies.windowHostProcessMap.get(windowId);
    for (const [wcId, process] of dependencies.windowHostProcessMap) {
      if (process === child) dependencies.windowHostProcessMap.delete(wcId);
    }

    // 整个进程只登记一次广播和资源采样；重绑不可再次 register，旧 exit 也不能摘掉同窗后继。
    // 各清理独立收口，避免一个窗口回调异常中断后面的 Hub、总线和退出屏障监听。
    const cleanup = (release: () => void) => {
      try {
        release();
      } catch (error) {
        dependencies.logger.warn(`[spawnHostProcess] host exit cleanup failed (${label})`, error);
      }
    };
    cleanup(() => child.removeListener("message", onHostMessage));
    cleanup(() => child.stderr?.removeListener("data", onStderr));
    cleanup(() => child.stdout?.removeListener("data", onStdout));
    cleanup(() => binding?.release());
    if (!replacement || replacement === child) {
      if (broadcastRegistered) cleanup(() => dependencies.broadcastHub.unregister(windowId));
      if (resourceRegistered) cleanup(() => unregisterHostProcess(label));
    }
    // Host exit 是 fail-hidden 权威边界；不能依赖即将退出的 Host 再补发 inactive。
    cleanup(() => dependencies.onCuaOperationStateSourceExited?.(child));
    cleanup(() => hostLogRelay.flushRawLogs());
    dependencies.logger.info(`[spawnHostProcess] host process (${label}) exited with code ${code}`);
    // 本监听早于 Hub 和总线安装。等同一轮 exit 的注销完成，再让最后关窗裁决触发退出快照。
    queueMicrotask(() => cleanup(() => dependencies.onHostProcessExited?.(child, hostId)));
  }

  function assertStarting(): void {
    if (exitedHostProcesses.has(child) || disposingHostProcesses.has(child) || dependencies.isShuttingDown?.()) {
      throw new Error("Host stopped during initialization");
    }
    // 修复原因（2026-12-28）：窗口接线可能同步重入退出；不能向已经排空或换代的根继续交付端口和 InitLocal。
    if (execution && (exitedHostProcesses.has(execution.root) || disposingHostProcesses.has(execution.root) ||
        hub?.findLocalExecutionRoot(execution.environment) !== execution.root)) {
      throw new Error("Local execution root stopped during window initialization");
    }
  }

  const hostInitMessage: HostInitMessage = {
    ...initMessage,
    databaseStartupId: hostId,
    ...(options?.taskRealtime ? { hostId, deliveryKind: options.taskRealtime.deliveryKind } : {}),
  };
  let initialPort: MessagePortMain | undefined;
  try {
    assertStarting();
    child.stderr?.on("data", onStderr);
    child.stdout?.on("data", onStdout);
    child.on("message", onHostMessage);
    if (!bindWindow(win)) throw new Error("Host window is unavailable");
    // 先完成进程级路由登记再启动服务。不能让已开始预热或接收工作的执行者
    // 因稍后某个登记失败而落进“初始化失败”的强制清理路径。
    if (options?.registerBroadcast !== false) {
      dependencies.broadcastHub.register(windowId, child);
      broadcastRegistered = true;
    }
    hub?.registerHost({ hostId, windowId, child });
    if (hub && execution) {
      assertStarting();
      connectLocalExecutionProcess(hub, execution, hostId, child, assertStarting);
    }
    // InitLocal 的启动名单最多一项。先登记再同步占位，不能等另一窗的 Worker ready 才去重。
    // 显式空名单只关闭推测性预热；存储准备仍从真实工作目录启动，不借用其它窗口的连接。
    const target = initMessage.agentWarmupTargets?.[0] ??
      (initMessage.agentWarmupTargets === undefined && initMessage.workspacePath ? initMessage : undefined);
    if (target?.workspacePath && dependencies.sessionResidentHub &&
        !dependencies.sessionResidentHub.reserveStartupWarmup(hostId, child, {
          workspacePath: target.workspacePath, workspaceIdentity: target.workspaceIdentity,
        })) {
      hostInitMessage.workspacePath = target.workspacePath;
      hostInitMessage.workspaceIdentity = target.workspaceIdentity;
      hostInitMessage.agentWarmupTargets = [];
    }
    if (dependencies.taskRealtimeBus && options?.taskRealtime) {
      dependencies.taskRealtimeBus.registerHost({
        hostId,
        windowId: win.id,
        child,
        workspaceKeys: options.taskRealtime.workspaceKeys,
        deliveryKind: options.taskRealtime.deliveryKind,
      });
      options.taskRealtime.onHostId?.(hostId);
    }
    assertStarting();
    resourceRegistered = true;
    registerHostProcess(label, child);
    assertStarting();
    // InitLocal 的接收守卫会拒绝任何夹带端口。兼容首屏直送也必须以独立、可撤销的 attachment 交付。
    child.postMessage(hostInitMessage);
  } catch (error) {
    // Init 尚未成功提交，未交付任何外部端口。与显式退出共用幂等的 Dispose 路径。
    disposeHostProcess(child, label, new WeakMap(), dependencies.logger);
    throw error;
  }

  if (options?.attachInitialServicePort !== false) {
    const attachmentId = randomUUID();
    try {
      const { port1, port2 } = new MessageChannelMain();
      initialPort = port1;
      try {
        child.postMessage({
          type: HostMessageTypes.AttachServicePort, requestId: randomUUID(), attachmentId,
          clientMode: "desktop-continuous", scope: { kind: "local" },
        }, [port2]);
      } catch (error) {
        port2.close();
        throw error;
      }
      if (options?.onPortReady) {
        options.onPortReady(initialPort);
      } else {
        win.webContents.postMessage(
          options?.internalChannel ?? InternalChannels.ServicePort,
          options?.internalChannel === InternalChannels.ScopedServicePort
            ? (options.internalPayload ?? null)
            : { databaseStartupId: hostId },
          [initialPort],
        );
      }
      bindRenderer(win);
    } catch (error) {
      // 已初始化的执行者不属于端口交付失败的清理范围。
      initialPort?.close();
      dependencies.logger.warn(`[spawnHostProcess] initial service port delivery failed (${label})`, error);
    }
    assertStarting();
  }
  return child;
}

export function disposeHostProcess(
  child: ElectronUtilityProcess,
  label: string,
  disposingHostProcessTimers: WeakMap<ElectronUtilityProcess, ReturnType<typeof setTimeout>>,
  logger: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
  },
  forceKillDelayMs = 300,
) {
  // 退出屏障、关窗和空闲回收可以同时到达。即使强杀计时器已经触发，也只能发一次 Dispose。
  if (
    exitedHostProcesses.has(child) ||
    disposingHostProcesses.has(child) ||
    disposingHostProcessTimers.has(child)
  ) return;
  disposingHostProcesses.add(child);

  // host 收到 Dispose 后需要等待 agent 进程树的 SIGTERM/SIGKILL 兜底完成。
  // 如果 main 仍按 150/300ms 强杀 host，host 会先退出，zcode-cli/app-server 子进程就可能被 init 接管成孤儿。
  const effectiveForceKillDelayMs = Math.max(forceKillDelayMs, 3_500);
  const killTimer = setTimeout(() => {
    if (exitedHostProcesses.has(child) || disposingHostProcessTimers.get(child) !== killTimer) return;
    disposingHostProcessTimers.delete(child);
    try {
      child.kill();
    } catch (error) {
      logger.warn(`[disposeHostProcess] failed to kill host process (${label}):`, error);
    }
  }, effectiveForceKillDelayMs);

  // postMessage 可能与 exit 同步交错，必须先安装真实退出的清理路径，不能在退出后再挂死计时器。
  disposingHostProcessTimers.set(child, killTimer);
  child.once("exit", () => {
    exitedHostProcesses.add(child);
    disposingHostProcesses.delete(child);
    clearTimeout(killTimer);
    disposingHostProcessTimers.delete(child);
  });
  logger.info(
    `[disposeHostProcess] disposing host process (${label}), pid=${child.pid ?? "unknown"}`,
  );
  try {
    child.postMessage({ type: HostMessageTypes.Dispose });
  } catch (error) {
    logger.warn(`[disposeHostProcess] failed to post dispose to (${label}):`, error);
  }
}
export function disposeHostProcessAndWait(
  child: ElectronUtilityProcess,
  label: string,
  disposingHostProcessTimers: WeakMap<ElectronUtilityProcess, ReturnType<typeof setTimeout>>,
  logger: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
  },
  options: {
    forceKillDelayMs?: number;
    waitTimeoutMs?: number;
  } = {},
): Promise<void> {
  // Electron UtilityProcess 不是 Node ChildProcess，没有 exitCode 字段。
  // 右键 Dock 退出会走 before-quit -> disposeHostProcessAndWait；旧判断把运行中的 host
  // 的 undefined exitCode 当成“已退出”。这里改为记录 exit 事件，避免第一次退出漏发 Dispose。
  if (exitedHostProcesses.has(child)) {
    return Promise.resolve();
  }

  const waitTimeoutMs = Math.max(options.waitTimeoutMs ?? 0, 0);

  return new Promise((resolve) => {
    let settled = false;
    let waitTimeout: ReturnType<typeof setTimeout> | null = null;

    const settle = () => {
      if (settled) {
        return;
      }
      settled = true;
      if (waitTimeout) {
        clearTimeout(waitTimeout);
        waitTimeout = null;
      }
      resolve();
    };

    const onExit = () => {
      exitedHostProcesses.add(child);
      settle();
    };
    child.once("exit", onExit);

    if (waitTimeoutMs > 0) {
      waitTimeout = setTimeout(() => {
        // 等待预算只结束本次等待。进程和强杀兜底仍由真实 exit 清账。
        child.removeListener("exit", onExit);
        logger.warn(
          `[disposeHostProcessAndWait] host process exit wait timed out (${label}), pid=${child.pid ?? "unknown"}`,
        );
        settle();
      }, waitTimeoutMs);
      waitTimeout.unref?.();
    }

    disposeHostProcess(child, label, disposingHostProcessTimers, logger, options.forceKillDelayMs);
  });
}

import {
  BROWSER_LOCAL_PREVIEW_PRIVILEGES,
  installBrowserLocalPreview,
} from "@desktop/main/browser-local-preview/index.js";
/* eslint-disable max-lines */
import "./desktopEarlyDataBaseDirBootstrap.js";
import "./desktopEarlyChromiumHardwareAccelerationBootstrap.js";
import { powerSaveBlocker } from "electron";
import {
  onLocalDatabaseStartupReady,
  configureDatabaseStartupQuit,
  getDatabaseStartupPortPayload,
} from "./databaseStartupRelay.js";
import { ensureDesktopDeviceMidSync } from "./desktopDeviceMid.js";
import { buildBrowserViewCloseTabNotification } from "./browserView/browserCloseTabNotification.js";
import { BrowserGuestManager } from "./browserView/browserGuestManager.js";
import {
  createChromeExtensionBrowserBridge,
  registerChromeExtensionIpcHandlers,
  syncChromeExtensionDirectory,
} from "./browserView/chromeExtension/index.js";
import { createElectronBrowserWebmRecorder } from "./browserView/electronBrowserWebmRecorder.js";
import { installBrowserRestoreBootstrapProtocol } from "./browserView/browserRestoreBootstrapProtocol.js";
import {
  createLocalMediaPreviewPathRegistry,
  installLocalMediaPreviewProtocol,
  registerLocalMediaPreviewScheme,
} from "./localMediaPreviewProtocol.js";
import { createDesktopBrowserScreenshotSurfaceCoordinator } from "./browserView/browserScreenshotSurfaceCoordinatorWiring.js";
import { EMBEDDED_BROWSER_PARTITION } from "./browserDataManager.js";
import { EmbeddedBrowserJavaScriptDialogController } from "./embeddedBrowserJavaScriptDialog.js";
import {
  browserOperationResetsResizeBaseline,
  resolveBrowserOperationTabId,
} from "./browserView/browserOperationIndicator.js";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  MessageChannelMain,
  nativeImage,
  protocol,
  session,
  webContents,
} from "electron";
import { randomUUID } from "node:crypto";
import type { UtilityProcess as ElectronUtilityProcess } from "electron";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  createSettingService,
  buildRuntimeProcessEnvPatch,
  captureLoginShellEnvSnapshot,
  getConversationWorkspaceDir,
  normalizeRuntimeProcessEnv,
  setDataBaseDir,
} from "@zcode/services/node";
import {
  dataBaseDirRecoveryRequestSchema,
  isRemoteWorkspaceIdentity,
  resolveWorkspaceKey,
  type HostQuitBlocker,
  type HostDataBaseDirUpdateResult,
  type Locale,
  type AppSettings,
  type appSettingsPatchSchema,
  PlatformChannels,
  ZCODE_AGENT_RUNTIME,
  ZCODE_ENV,
  ZCODE_PRODUCT_FLAVOR,
  DEFAULT_LOCALE,
  ZCODE_VERSION,
  HostMessageTypes,
  InternalChannels,
} from "@zcode/shared";
import { logger, flushMainLogs } from "./logger.js";
import { flushMainCompileCache } from "./mainCompileCache.js";
import { flushMainShutdownStateSync } from "./mainShutdownFlush.js";
import { markMainLaunchAppReady } from "./desktopLaunchMarks.js";
import { markStartupStage } from "./startupStageMetrics.js";
import { createCuaPipFocusRouter, resolveCuaPipWindowKey } from "./cuaPipFocusRouter.js";
import { BroadcastHub } from "./broadcastHub.js";
import { TaskRealtimeBus } from "./taskRealtimeBus.js";
import { SessionResidentHub } from "./sessionResidentHub.js";
import {
  resolveAppShutdownPolicy,
  selectAppShutdownPolicy,
  type AppShutdownKind,
} from "./appShutdownPolicy.js";
import { createPrimaryWindowCoordinator } from "./primaryWindowCoordinator.js";
import { flushMainE2ECoverage } from "./e2eCoverage.js";
import { resolveStartupWindowBootstrap, type StartupWindowBootstrap } from "./startupWorkspace.js";
import {
  createStartupDeepLinkConsumptionGate,
  type ExplicitStartupWorkspaceRequest,
  resolveExplicitStartupWorkspaceBootstrap,
} from "./startupWorkspaceDeepLinkGate.js";
import { readBootstrapApplicationLocale } from "./desktopApplicationLocaleBootstrap.js";
import {
  executeDesktopCommand,
  showRendererCrashDialog,
} from "@desktop/main/desktopCommandHandlers.js";
import { clampDesktopZoomLevel, resolveDesktopZoomLevelFromFactor } from "./desktopZoom.js";
import {
  rebuildApplicationMenu,
  resolveSystemApplicationLocale,
  updateZCodeStdioTapDevMenuState,
} from "./desktopApplicationMenu.js";
import { resolveWindowsAppUserModelIdForFlavor } from "../../scripts/desktop-product-identity.mjs";
import type { DesktopWindowSize } from "./desktopWindowSize.js";
import { maybeWarnArchitectureMismatch } from "./desktopArchitectureGuard.js";
import { createDesktopTray, updateWindowsDesktopTrayMenu } from "./desktopTray.js";
import { createWindowsCuaOperationIndicator } from "./windowsCuaOperationIndicator.js";
import {
  createWindow,
  focusWorkspaceInExistingWindow,
  syncApplicationUnreadBadge,
  handleDesktopWindowCloseRequest,
} from "./desktopWindowLifecycle.js";
import { resolveZCodeBuiltinProviderConfigFilePath } from "./desktopProviderConfig.js";
import {
  getCredentialsDir,
  isDockerDaemonAvailable,
  listSSHConfigAliases,
  listAvailableDockerContainers,
  listAvailableWSLDistros,
  loadHostProcessEnvFromLocalFiles,
  resolveBundledGlmBinaryPath,
  resolveRemoteAssetDirs,
  runtimeApplicationName,
  runtimeHomePath,
  runtimeSessionDataPath,
  runtimeUserDataPath,
  shouldUseElectronDefaultUserDataPath,
} from "./desktopRuntimeEnv.js";
import {
  adoptHostProcessWindow,
  disposeHostProcess,
  disposeHostProcessAndWait,
  getHostProcessRenderer,
  listDisposingHostProcesses,
  listLiveHostProcesses,
  spawnHostProcess,
} from "./desktopHostProcess.js";
import { spawnCronScheduler, type CronSchedulerHandle } from "./desktopCronScheduler.js";
import { createExtensionHostSupervisor } from "#src/main/extensionHostSupervisor.js";
import {
  clearDeepLinkRoutesForWindow,
  handleDeepLink,
  handleOpenAttachmentPaths,
  handleOpenWorkspacePath,
  registerDeepLinkProtocol,
  resolveExternalWorkspaceOpenDialogCopy,
} from "./desktopOAuthDeepLink.js";
import { handleSecondInstanceWorkspaceRequest } from "./desktopSecondInstanceDeepLink.js";
import { installWindowsOpenFolderContextMenu } from "./desktopWindowsOpenFolderContextMenu.js";
import {
  createDeepLinkSingleInstanceData,
  extractWorkspaceOpenPath,
  extractDeepLinkUrlFromArgs,
  extractOpenAttachmentPathsFromArgs,
  extractOpenAttachmentPathsFromSingleInstanceData,
  extractOpenWorkspacePathFromArgs,
  isWorkspaceOpenUrl,
} from "./desktopDeepLinkUrl.js";
import { createRemoteWorkspaceSessionManager } from "./desktopRemoteSessions.js";
import { resolveCanonicalWslTarget } from "./desktopWslTargetResolver.js";
import {
  isMainApplicationWindowWebContents,
  setBrowserUseGuestWebContentsIdsProvider,
} from "./resourceManagerWindow.js";
import { registerPlatformIpcHandlers } from "./desktopMainIpcPlatform.js";
import { createExecutableFileOpenConfirmer } from "@desktop/main/file-open-apps/index.js";
import { registerAppControlNavigationIpc } from "#src/app-control-navigation/main.js";
import { registerRemoteIpcHandlers } from "./desktopMainIpcRemote.js";
import { applyDesktopChromiumNetworkPolicies } from "./desktopNetworkPolicy.js";
import { applyEmbeddedBrowserPermissionPolicy } from "./embeddedBrowserPermissionPolicy.js";
import { createEmbeddedBrowserSitePermissionStore } from "./embeddedBrowserSitePermissionStore.js";
import {
  createEmbeddedBrowserPermissionUiBridge,
  setActiveEmbeddedBrowserPermissionUiBridge,
} from "./embeddedBrowserPermissionUiBridge.js";
import type { BrowserCommand } from "@zcode/shared";
import {
  PLUGIN_SANDBOX_PRIVILEGED_SCHEME,
  getPluginSandboxHost,
  installPluginSandboxHost,
} from "./pluginSandbox/index.js";
import {
  enablePrivateFileKeyFallback,
  observeCredentialKeyFailures,
} from "@zcode/shared/credential-security";

// 修复原因：3.18.2 Windows 用户 Credential Manager 已满时 CredWrite 失败，日志只有统一的
// “System credential storage is unavailable”，分不清模块加载、系统库读写还是文件层，
// 排查需要多轮用户侧探针。Main 是系统库唯一 owner，在首次访问凭据前注册观察者：
// 每次密钥加载失败记录一条受控诊断（阶段 + 错误码），不含密钥、路径或原生错误正文。
observeCredentialKeyFailures((diagnostic) =>
  logger.warn("[credential] 系统凭据库密钥加载失败", diagnostic),
);

// Bug 原因：系统凭据库可能不可用——Linux 没有 Secret Service 或 keyring 未解锁、Windows
// Credential Manager 已满、macOS 授权框被拒绝或登录钥匙串被锁。Main 取不到系统密钥时失败缓存到
// 进程退出，登录永远保存失败；已绑定系统库的目录丢失密钥后，用户手动删除凭据前一直无法登录。
// 修复：Main 在首次访问凭据前开启（全平台）：未绑定来源的目录回退到私有文件密钥；已绑定来源且
// 密钥确定拿不到时，后台备份并清空凭据库、解除绑定，用户重新登录即可。界面不提示，只记日志。
// Host/内置 CLI 经凭据桥跟随 Main；独立 CLI、Server 不开启。
const fallbackEnabled = enablePrivateFileKeyFallback({
  onFallback: (diagnostic) =>
    logger.warn("[credential] 系统凭据库不可用，已改用私有文件密钥", {
      ...diagnostic,
      platform: process.platform,
    }),
  onReset: ({ status, ...event }) => {
    const detail = { ...event, platform: process.platform };
    if (status === "reset")
      logger.info("[credential] 凭据密钥不可用，已备份并重置凭据存储", detail);
    else if (status === "failed") logger.warn("[credential] 凭据存储自动重置失败", detail);
    else logger.info("[credential] 凭据存储自动重置已放弃（锁内复核不再满足）", detail);
  },
});
if (!fallbackEnabled) {
  logger.warn("[credential] 凭据已在回退开启前被访问，本次进程保持系统凭据库规则");
}

registerLocalMediaPreviewScheme(protocol, [
  PLUGIN_SANDBOX_PRIVILEGED_SCHEME,
  BROWSER_LOCAL_PREVIEW_PRIVILEGES,
]);
const localMediaPreviewPathRegistry = createLocalMediaPreviewPathRegistry();

// e2e 由 Chromedriver 管理远程调试端口；如果这里继续固定到 9229，
// 会和开发态已打开的 ZCode Dev 抢端口，导致 WebDriver session 创建前白屏超时。
// 仅本地开发运行默认开启远程调试端口，并允许 e2e 通过环境变量交给 Chromedriver 接管。
if (!app.isPackaged && process.env.ZCODE_DISABLE_FIXED_REMOTE_DEBUGGING_PORT !== "1") {
  app.commandLine.appendSwitch("remote-debugging-port", "9229");
}

app.setName(runtimeApplicationName);
Menu.setApplicationMenu(null);
if (runtimeHomePath) {
  app.setPath("home", runtimeHomePath);
}
if (!shouldUseElectronDefaultUserDataPath) {
  if (!runtimeUserDataPath || !runtimeSessionDataPath) {
    throw new Error(
      "Desktop runtime data paths are required when Electron default userData is disabled",
    );
  }
  app.setPath("userData", runtimeUserDataPath);
  app.setPath("sessionData", runtimeSessionDataPath);
}
process.title = runtimeApplicationName;

process.on("unhandledRejection", (reason) => {
  logger.error("unhandledRejection:", reason);
});

const iconPath = app.isPackaged
  ? join(process.resourcesPath, "icon_windows.png")
  : join(import.meta.dirname, "../../build/icon_windows.png");
// 冷启动竞态修复：初值取 setting.json 里持久化的界面语言（同步读取），而不是 DEFAULT_LOCALE。
// 以前要等 whenReady 异步读完设置才赋值，这之前发出的请求（远控 notification/status、遥测等）
// 都带 X-Client-Language=zh-CN。首次启动没有设置文件时，在 app ready 后按系统语言确定。
const bootstrapApplicationLocale = readBootstrapApplicationLocale();
let currentApplicationLocale: Locale = bootstrapApplicationLocale ?? DEFAULT_LOCALE;
/**
 * Agent 回复语言的实时值（docs/i18n/agent-reply-language.md）。每个窗口有自己的 Local Host，
 * 所以由 Main 持有、写盘后推送给所有 Host；Host 只认 InitLocal 初值与 reply-language-changed。
 * 启动时在 spawn 任何 Host 之前从 setting.json 读初值。
 */
let currentReplyLanguage: string | null = null;
let closeToTrayOnWindows = true;
let desktopTrayReady = false;
// keep-awake：全局开关 keepAwakeWhileRunning。打开后主进程持有
// powerSaveBlocker("prevent-app-suspension")，阻止系统闲置休眠（防不了合盖/手动睡眠）。
// 不再绑定闲时任务活跃计数——设置页「常规」与 Automations 入口镜像同一配置。
let keepAwakeWhileRunning = false;
let powerSaveBlockerId: number | null = null;
function reconcileKeepAwakeBlocker(): void {
  const shouldBlock = keepAwakeWhileRunning;
  if (shouldBlock && powerSaveBlockerId === null) {
    powerSaveBlockerId = powerSaveBlocker.start("prevent-app-suspension");
    logger.info(`[keep-awake] powerSaveBlocker started id=${powerSaveBlockerId}`);
  } else if (!shouldBlock && powerSaveBlockerId !== null) {
    try {
      powerSaveBlocker.stop(powerSaveBlockerId);
    } catch {
      // 忽略：id 可能已失效。
    }
    logger.info(`[keep-awake] powerSaveBlocker stopped id=${powerSaveBlockerId}`);
    powerSaveBlockerId = null;
  }
}

const embeddedBrowserDialogController = new EmbeddedBrowserJavaScriptDialogController({
  iconPath,
  getLocale: () => currentApplicationLocale,
  logger,
});
ipcMain.on(PlatformChannels.EmbeddedBrowserJavaScriptDialog, (event, payload: unknown) => {
  event.returnValue = embeddedBrowserDialogController.handleDialogRequest(
    event.sender.id,
    event.senderFrame?.url ?? "",
    payload,
  );
});
// browser-use CDP-on-guest pivot：main 进程按 key 管理 `<webview>` guest 的
// webContents + CDP，为 executor 提供 ControlledView。所有 execute/attach 出口都走这里。
// BrowserGuestManager 虽是 main singleton，但 tab owner 带 window/workspace/session/generation；
// create/close 只投递到 owner window，禁止旧的全窗口广播造成跨窗口 attach。
const browserScreenshotSurfaceCoordinator = createDesktopBrowserScreenshotSurfaceCoordinator({
  fromId: (windowId) => BrowserWindow.fromId(windowId),
  fromWebContentsId: (webContentsId) => webContents.fromId(webContentsId) ?? null,
  log: (message) => logger.debug(message),
  warn: (message) => logger.warn(message),
});
/** 高分辨率截图降采样到 CSS 像素；内置浏览器与 Chrome 扩展 backend 共用同一个宿主图像引擎实现。 */
function resizeBrowserScreenshotToCssPixels(
  base64Png: string,
  target: { width: number; height: number },
): string | undefined {
  const source = nativeImage.createFromBuffer(Buffer.from(base64Png, "base64"));
  if (source.isEmpty()) return undefined;
  const resized = source.resize({
    width: target.width,
    height: target.height,
    quality: "best",
  });
  if (resized.isEmpty()) return undefined;
  return resized.toPNG().toString("base64");
}

const browserGuestManager = new BrowserGuestManager(
  (msg) => logger.debug(msg),
  undefined,
  (tabId, owner) => {
    const win = owner ? BrowserWindow.fromId(owner.windowId) : null;
    if (win && !win.isDestroyed()) {
      win.webContents.send(
        PlatformChannels.BrowserViewCloseTab,
        buildBrowserViewCloseTabNotification(tabId, owner),
      );
    }
  },
  (tabId, owner) => {
    const win = BrowserWindow.fromId(owner.windowId);
    if (win && !win.isDestroyed()) {
      win.webContents.send(PlatformChannels.BrowserViewReady, {
        workspaceKey: owner.workspaceKey,
        ...(owner.remoteSessionId ? { remoteSessionId: owner.remoteSessionId } : {}),
        sessionId: owner.sessionId,
        tabId,
        browserId: owner.browserId,
        browserGeneration: owner.browserGeneration,
      });
    }
  },
  (visible, owner, tabId) => {
    const win = BrowserWindow.fromId(owner.windowId);
    if (win && !win.isDestroyed()) {
      win.webContents.send(PlatformChannels.BrowserViewVisibility, {
        visible,
        workspaceKey: owner.workspaceKey,
        remoteSessionId: owner.remoteSessionId,
        sessionId: owner.sessionId,
        ...(tabId ? { tabId } : {}),
        browserId: owner.browserId,
        browserGeneration: owner.browserGeneration,
      });
    }
  },
  (viewport, owner, tabId) => {
    const win = BrowserWindow.fromId(owner.windowId);
    if (win && !win.isDestroyed()) {
      win.webContents.send(PlatformChannels.BrowserViewViewportChanged, {
        workspaceKey: owner.workspaceKey,
        ...(owner.remoteSessionId ? { remoteSessionId: owner.remoteSessionId } : {}),
        sessionId: owner.sessionId,
        tabId,
        browserId: owner.browserId,
        browserGeneration: owner.browserGeneration,
        viewport,
      });
    }
  },
  resizeBrowserScreenshotToCssPixels,
  browserScreenshotSurfaceCoordinator,
  {
    // Browser shell/pageState 不跨进程恢复，以保持“完整退出即清空”的语义，
    // 并避免恢复的 shell 与新 webview 重复 attach。因此不注入 recoveryStore；
    // 进程内 residency 事件仍保留给现有 IPC 兼容层。
    onSuspendTabRequested: (payload) => {
      const tabOwner = browserGuestManager.getTabOwner(payload.tabId);
      const win = tabOwner ? BrowserWindow.fromId(tabOwner.windowId) : null;
      if (win && !win.isDestroyed()) {
        win.webContents.send(PlatformChannels.BrowserViewSuspend, payload);
      }
    },
    onRestoreTabRequested: (payload) => {
      const tabOwner = browserGuestManager.getTabOwner(payload.tabId);
      const win = tabOwner ? BrowserWindow.fromId(tabOwner.windowId) : null;
      if (win && !win.isDestroyed()) {
        win.webContents.send(PlatformChannels.BrowserViewRestore, payload);
      }
    },
    onResidencyChanged: (payload) => {
      const tabOwner = browserGuestManager.getTabOwner(payload.tabId);
      const win = tabOwner ? BrowserWindow.fromId(tabOwner.windowId) : null;
      if (win && !win.isDestroyed()) {
        win.webContents.send(PlatformChannels.BrowserViewRestore, payload);
      }
    },
    onRecoveryOrphanCloseRequested: ({ tabId, reason }) => {
      const tabOwner = browserGuestManager.getTabOwner(tabId);
      const win = tabOwner ? BrowserWindow.fromId(tabOwner.windowId) : null;
      if (win && !win.isDestroyed()) {
        win.webContents.send(PlatformChannels.BrowserViewCloseTab, {
          tabId,
          reason,
        });
      }
    },
    warn: (message) => logger.warn(message),
    recording: {
      createRecorder: (input) =>
        createElectronBrowserWebmRecorder(input, (message) => logger.debug(message)),
    },
  },
  // 隐藏窗口截图的透明 presentation：capture 期间 showInactive + opacity 0 主动要帧。
  (windowId) => BrowserWindow.fromId(windowId),
);
setBrowserUseGuestWebContentsIdsProvider(() => browserGuestManager.listGuestWebContentsIds());

// Chrome 扩展 backend：用户 Chrome 里的「ZCode 浏览器连接器」经 127.0.0.1 WebSocket 连进来，
// 与内置浏览器并列出现在 browser discovery 中。会话与 tab 归属只在 bridge 内维护（唯一事实源）。
const chromeExtensionBrowserBridge = createChromeExtensionBrowserBridge({
  appName: app.getName(),
  logger: {
    info: (message) => logger.info(message),
    warn: (message) => logger.warn(message),
    debug: (message) => logger.debug(message),
  },
  resizeScreenshotToCssPixels: resizeBrowserScreenshotToCssPixels,
});
chromeExtensionBrowserBridge.onDescriptorsChanged(() => {
  const browsers = chromeExtensionBrowserBridge.descriptors();
  for (const child of windowHostProcessMap.values()) {
    child.postMessage({ type: HostMessageTypes.BrowserExtensionBackendsChanged, browsers });
  }
});

// browser-use：带诊断日志地执行 browser 命令（两处 spawnHostProcess wiring 共用）。
// 打入口/出口便于定位卡点（如 navigate loadURL 挂起、CDP 报错等）。
// CDP-on-guest pivot：execute 走 browserGuestManager（不再传 win —— guest 已由 attachGuest 关联）。
async function runBrowserCommandOnView(params: {
  win: BrowserWindow;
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
}): Promise<{ ok: boolean; [k: string]: unknown }> {
  if (chromeExtensionBrowserBridge.ownsBrowserId(params.browserId)) {
    // Chrome 扩展 tab 不属于任何 ZCode 窗口：不点亮内置浏览器操作图标，也不接管内置浏览器弹窗。
    // command 已由 hostBrowserExecuteRequestResponseSchema 在 IPC 边界校验。
    return await chromeExtensionBrowserBridge.execute(
      {
        requestId: params.requestId,
        browserId: params.browserId ?? "",
        browserGeneration: params.browserGeneration ?? 0,
        sessionId: params.sessionId,
        ...(params.turnId ? { turnId: params.turnId } : {}),
        workspaceKey:
          params.workspaceIdentity?.trim() ||
          params.workspaceKey ||
          params.workspacePath ||
          params.sessionId,
        ...(params.remoteSessionId ? { remoteSessionId: params.remoteSessionId } : {}),
      },
      params.command as BrowserCommand,
    );
  }
  const endDialogAutomation = embeddedBrowserDialogController.beginAutomation(params.win.id);
  const command = params.command as { method?: string; tabId?: unknown } | null;
  const method = command?.method ?? "?";
  const workspaceKey =
    params.workspaceIdentity?.trim() ||
    params.workspaceKey ||
    params.workspacePath ||
    params.sessionId;
  const requestedTabId = resolveBrowserOperationTabId(command);
  const resetsResizeBaseline = browserOperationResetsResizeBaseline(command);
  const sendOperation = (tabId: string) => {
    if (params.win.isDestroyed()) return;
    params.win.webContents.send(PlatformChannels.BrowserViewOperation, {
      workspaceKey,
      ...(params.remoteSessionId ? { remoteSessionId: params.remoteSessionId } : {}),
      sessionId: params.sessionId,
      tabId,
      browserId: params.browserId ?? "legacy-iab",
      browserGeneration: params.browserGeneration ?? 0,
      resetsResizeBaseline,
    });
  };
  // 交互说明：绝大多数 Tab API 都显式携带 tabId，可在命令真正执行前亮起操作图标；
  // newTab / default-tab 兼容调用要等 manager 返回真实 meta.tabId 后再补发，避免猜 tab identity。
  if (requestedTabId) sendOperation(requestedTabId);
  logger.debug(
    `[browser-use] execute start browserId=${params.browserId ?? "legacy-iab"} sessionId=${params.sessionId} method=${method}`,
  );
  try {
    const result = await browserGuestManager.execute(
      {
        requestId: params.requestId,
        controlScopeId: params.controlScopeId,
        browserId: params.browserId ?? "legacy-iab",
        browserGeneration: params.browserGeneration ?? 0,
        windowId: params.win.id,
        workspaceKey,
        sessionId: params.sessionId,
        ...(params.turnId ? { turnId: params.turnId } : {}),
        ...(params.remoteSessionId ? { remoteSessionId: params.remoteSessionId } : {}),
        clientMode: params.clientMode ?? "desktop-continuous",
      },
      params.command as Parameters<typeof browserGuestManager.execute>[1],
    );
    logger.debug(
      `[browser-use] execute done sessionId=${params.sessionId} method=${method} ok=${result.ok} elapsedMs=${(result as { elapsedMs?: number }).elapsedMs ?? "?"}`,
    );
    if (!requestedTabId) {
      const resolvedTabId = resolveBrowserOperationTabId(command, result);
      if (resolvedTabId) sendOperation(resolvedTabId);
    }
    return result;
  } catch (error) {
    logger.error(
      `[browser-use] execute threw sessionId=${params.sessionId} method=${method}:`,
      error,
    );
    throw error;
  } finally {
    endDialogAutomation();
  }
}
let currentDesktopZoomLevel = 0;
let currentDesktopWindowSize: DesktopWindowSize | undefined;
const preloadPath = join(import.meta.dirname, "../preload/index.cjs");
const settingsFile = join(homedir(), ".zcode", "v2", "setting.json");
let activeAppShutdownPolicy = resolveAppShutdownPolicy("normal", process.platform);
let activeAppShutdownKind: AppShutdownKind | null = null;

const broadcastHub = new BroadcastHub();
const sessionResidentHub: SessionResidentHub = new SessionResidentHub({
  logger,
  getRunOwnerHostId: (key, id) => taskRealtimeBus.getRunOwnerHostId(key, id),
  // 常驻注册表元数据存放在应用 userData 状态目录；只保存归属信息，不保存会话投影。
  registryRootDir: app.getPath("userData"),
  onRetainedHostIdle,
  onRetainedHostRouted(hostId) {
    const entry = retainedOwnerHosts.get(hostId);
    if (!entry || forceQuitRef.current) return;
    // 与后续 owner 消息共用 child 通道，撤销一定先到；新探测由最后一条路由结算触发。
    if (!cancelHostIdleProbe(hostId, entry)) throw new Error("Cannot resume a draining host");
  },
});
const taskRealtimeBus: TaskRealtimeBus = new TaskRealtimeBus({
  logger,
  getResidentSession: (id) => sessionResidentHub.describeSession(id),
  beforeHostWork,
  conflictingRunOwner: (hostId, key, id) => sessionResidentHub.conflictingRunOwner(hostId, key, id),
});
const hostProcessLocalEnv = loadHostProcessEnvFromLocalFiles();
interface RuntimeProcessEnvPreparation {
  patchPromise: Promise<Record<string, string>>;
  fallbackPatch: Record<string, string>;
}

let runtimeProcessEnvPrewarmSequence = 0;
function createRuntimeProcessEnvPreparation(): RuntimeProcessEnvPreparation {
  const prewarmId = ++runtimeProcessEnvPrewarmSequence;
  const startedAt = Date.now();
  // Windows process.env 保留 Path 的原始大小写，展开到普通对象后不再大小写不敏感。
  // dotenv 先合并、真实进程环境后合并，再统一成唯一 PATH，保持旧 Host 继承的优先级语义。
  const baseEnv = normalizeRuntimeProcessEnv(
    {
      ...hostProcessLocalEnv,
      ...process.env,
    },
    process.platform,
  );
  const fallbackPatch = buildRuntimeProcessEnvPatch(baseEnv, null, {
    platform: process.platform,
  });
  const patchPromise = captureLoginShellEnvSnapshot({
    baseEnv,
    platform: process.platform,
  }).then(
    (snapshot) => {
      const patch = buildRuntimeProcessEnvPatch(baseEnv, snapshot, {
        platform: process.platform,
      });
      if (process.platform !== "win32" && !snapshot) {
        logger.warn(
          `[startup] login shell env unavailable id=${prewarmId}; using shell-free fallback after ${Date.now() - startedAt}ms`,
        );
        return patch;
      }
      logger.info(
        `[startup] runtime process env prepared asynchronously id=${prewarmId} in ${Date.now() - startedAt}ms`,
      );
      return patch;
    },
    (error) => {
      logger.warn(
        `[startup] runtime process env prewarm failed id=${prewarmId}; using shell-free fallback`,
        error,
      );
      return fallbackPatch;
    },
  );
  return { patchPromise, fallbackPatch };
}

// 首窗在 Main import 时就开始采集；后续窗口各自刷新，避免永久复用进程启动时的 shell snapshot。
let initialRuntimeProcessEnvPreparation: RuntimeProcessEnvPreparation | null =
  createRuntimeProcessEnvPreparation();
function takeRuntimeProcessEnvPreparation(): RuntimeProcessEnvPreparation {
  const initialPreparation = initialRuntimeProcessEnvPreparation;
  if (initialPreparation) {
    initialRuntimeProcessEnvPreparation = null;
    return initialPreparation;
  }
  return createRuntimeProcessEnvPreparation();
}
const forceQuitRef = { current: false };
const explicitQuitRef = { current: false };
let appQuitPreparationInFlight: Promise<void> | null = null;
let hasPreparedAppQuit = false;
const windowWorkspaceMap = new Map<number, Set<string>>();
const windowUnreadCountMap = new Map<number, number>();
const windowHostProcessMap = new Map<number, ElectronUtilityProcess>();
/** 每次摘窗新建一代；只记录进程和单飞握手，不从展示计数重建会话或队列。 */
interface RetainedOwnerHost {
  child: ElectronUtilityProcess;
  label: string;
  probeId?: string;
  cancelPending?: "sending" | "retry";
  timer?: ReturnType<typeof setTimeout>;
  confirmingIdle?: string;
}
const retainedOwnerHosts = new Map<string, RetainedOwnerHost>();
const HOST_IDLE_RETRY_MS = 5_000;
const HOST_IDLE_PROBE_TIMEOUT_MS = 30_000;

// 语言属于执行环境，不属于当前窗口。重挂不会重发 InitLocal，漏掉摘窗期间的更新会一直沿用旧值。
// 原生窗口能力、浏览器和远程连接不能通过这个通道共享。
function publishExecutionLanguage(message:
  | { type: typeof HostMessageTypes.ApplicationLocaleChanged; locale: typeof currentApplicationLocale }
  | { type: typeof HostMessageTypes.ReplyLanguageChanged; replyLanguage: string | null },
): void {
  const retiring = new Set(listDisposingHostProcesses());
  for (const child of [...listLiveHostProcesses(), ...localExecutionProcesses()]) {
    if (retiring.has(child)) continue;
    try {
      child.postMessage(message);
    } catch (error) {
      logger.warn(`[execution] language update failed for pid=${child.pid}`, error);
    }
  }
}
const closingWindows = new WeakSet<BrowserWindow>();
let quitConfirmationOpen = false;
let activeDataBaseDirMigration: {
  host: ElectronUtilityProcess;
  requestId: string;
  settle: (error?: Error) => void;
} | null = null;

function updateDataBaseDirForWindow(win: BrowserWindow, dataBaseDir: string | undefined) {
  if (forceQuitRef.current || quitConfirmationOpen || activeDataBaseDirMigration) {
    throw new Error("Data directory migration or shutdown is already in progress");
  }
  const host = windowHostProcessMap.get(win.webContents.id);
  if (!host?.pid || closingWindows.has(win) || listDisposingHostProcesses().includes(host)) {
    throw new Error("Data directory migration requires a live window Host");
  }

  return new Promise<void>((resolve, reject) => {
    const requestId = randomUUID();
    const windowId = win.webContents.id;
    const { port1, port2 } = new MessageChannelMain();
    const promptAbort = new AbortController();
    const closeConfirmation = () => {
      promptAbort.abort();
      port1.close();
    };
    const canConfirm = () =>
      activeDataBaseDirMigration?.requestId === requestId &&
      activeDataBaseDirMigration.host === host &&
      windowHostProcessMap.get(windowId) === host &&
      !win.isDestroyed() &&
      !closingWindows.has(win) &&
      !promptAbort.signal.aborted &&
      !forceQuitRef.current &&
      !quitConfirmationOpen;
    const onExit = () => settle(new Error("Window Host exited during data directory migration"));
    const settle = (error?: Error) => {
      if (activeDataBaseDirMigration?.requestId !== requestId) return;
      activeDataBaseDirMigration = null;
      host.off("exit", onExit);
      win.off("closed", closeConfirmation);
      closeConfirmation();
      logger.info(`[data-directory-migration] ${error ? "failed" : "completed"} (${requestId})`);
      if (error) reject(error);
      else resolve();
    };
    // Renderer 的保存状态不随窗口/Host 生命周期延续。先在 Main 同步登记，再向唯一 Host 发令；
    // 不因 Renderer 重载、隐藏或超时释放，只接受同一 Host 的对应结果或真实退出。
    activeDataBaseDirMigration = { host, requestId, settle };
    host.once("exit", onExit);
    win.once("closed", closeConfirmation);
    port1.once("message", ({ data }) => {
      const request = dataBaseDirRecoveryRequestSchema.safeParse(data);
      if (
        !canConfirm() ||
        !request.success ||
        request.data.requestId !== requestId ||
        request.data.dataBaseDir !== dataBaseDir
      ) {
        closeConfirmation();
        return;
      }
      const isZh = currentApplicationLocale === "zh-CN";
      void dialog
        .showMessageBox(win, {
          type: "warning",
          title: isZh ? "恢复数据存储路径" : "Recover data directory",
          message: isZh
            ? "目标任务库已损坏。要移开它并继续吗？"
            : "The target task database is corrupt. Move it aside and continue?",
          detail: isZh
            ? "原有任务库及其配套文件将保留在同一磁盘的恢复目录。迁移不会合并坏库中的数据。"
            : "The original database and its companion files will stay in a recovery folder on the same drive. Migration does not merge data from the corrupt database.",
          buttons: isZh
            ? ["移开坏库并继续", "取消"]
            : ["Move corrupt database and continue", "Cancel"],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
          signal: promptAbort.signal,
        })
        .then(({ response }) => {
          // 弹窗等待不改变迁移归属。旧窗口/Host 退出后，即便原生弹窗晚返回也不能授权。
          if (canConfirm())
            port1.postMessage({ requestId, dataBaseDir, confirmed: response === 0 });
          else closeConfirmation();
        })
        .catch((error) => {
          logger.warn(`[data-directory-migration] confirmation unavailable (${requestId})`, error);
          closeConfirmation();
        });
    });
    port1.start();
    logger.info(`[data-directory-migration] admitted (${requestId}), webContents=${windowId}`);
    try {
      host.postMessage({ type: HostMessageTypes.UpdateDataBaseDir, requestId, dataBaseDir }, [
        port2,
      ]);
    } catch {
      port2.close();
      settle(new Error("Could not request data directory migration from window Host"));
    }
  });
}

function onDataBaseDirUpdateResult(
  host: ElectronUtilityProcess,
  result: HostDataBaseDirUpdateResult,
) {
  const migration = activeDataBaseDirMigration;
  if (!migration || migration.host !== host || migration.requestId !== result.requestId) return;
  migration.settle(
    result.ok ? undefined : new Error(result.errorCode ?? "Data directory migration failed"),
  );
}

const cuaPipFocusRouter = createCuaPipFocusRouter({
  send: (windowId, event) => {
    windowHostProcessMap.get(windowId)?.postMessage({
      type: HostMessageTypes.CuaPipFocusChanged,
      event,
    });
  },
});
const hostRunningTaskCountMap = new Map<ElectronUtilityProcess, number>();
const hostRunningTaskCountKnownSet = new Set<ElectronUtilityProcess>();
const hostQuitBlockersMap = new Map<ElectronUtilityProcess, HostQuitBlocker[]>();
const windowsCuaOperationIndicator = createWindowsCuaOperationIndicator({
  platform: process.platform,
  getLocale: () => currentApplicationLocale,
  logger,
});

// 常驻 cron scheduler 进程句柄；app ready 后拉起，退出前销毁。
let cronScheduler: CronSchedulerHandle | null = null;
// 全 App 唯一的扩展进程监管器（docs/plugins/extension-host.md §12.1）。
// 先于任何窗口创建，以便登记每个 Window Host；扩展进程在首个 Window Host 就绪时才拉起。
// 每次启动扩展进程前读一次设置页的网络出口（§18.1 H3）；读取发生在拉起时，晚于 mainSettingService 初始化。
let extensionHostSupervisor: ReturnType<typeof createExtensionHostSupervisor> | null =
  createExtensionHostSupervisor({
    logger,
    readNetworkSettings: async () => {
      const settings = await mainSettingService.get();
      return {
        httpProxy: settings.httpProxy,
        noProxy: settings.httpProxyNoProxy,
        caCertPath: settings.httpProxyCaCertPath,
      };
    },
  });
// host → main 的定时任务派发结果，转交给 scheduler 结算。经模块变量转发以避免 spawn 顺序耦合。
function forwardCronRunResult(
  ...args: Parameters<CronSchedulerHandle["handleCronRunResult"]>
): void {
  cronScheduler?.handleCronRunResult(...args);
}
function wakeCronScheduler(automationId: string): void {
  cronScheduler?.wake(automationId);
}
function resolveCronDispatchHost(
  target: { workspacePath: string; workspaceIdentity?: string; targetTaskId?: string },
): ElectronUtilityProcess | null {
  if (forceQuitRef.current) return null;
  const identity = target.workspaceIdentity?.trim();
  const disposing = listDisposingHostProcesses();
  if (identity && isRemoteWorkspaceIdentity(identity)) {
    const remote = remoteSessionManager.resolveAutomationHost(identity);
    return remote && !disposing.includes(remote) ? remote : null;
  }
  const runOwner = target.targetTaskId
    ? taskRealtimeBus.getRunOwnerHostId(resolveWorkspaceKey(target), target.targetTaskId)
    : undefined;
  const hostId = sessionResidentHub.resolveExecutionHost(target, runOwner);
  if (!hostId) return null;
  const child = listLiveHostProcesses().find((candidate) => candidate === sessionResidentHub.getHostProcess(hostId));
  return child && beforeHostWork(hostId, child) ? child : null;
}

function beforeHostWork(hostId: string, child: ElectronUtilityProcess): boolean {
  const current = () => !forceQuitRef.current && sessionResidentHub.getHostProcess(hostId) === child &&
    sessionResidentHub.hasLiveExecution(hostId) && listLiveHostProcesses().includes(child) &&
    !listDisposingHostProcesses().includes(child);
  if (!current()) return false;
  const retained = retainedOwnerHosts.get(hostId);
  // 选址以 Hub 指定的存活进程为准。窗口投递表为空不表示执行者消失；摘窗登记未完成则暂不派发。
  if (!retained) return !sessionResidentHub.isHostDetached(hostId);
  if (retained.child !== child || !cancelHostIdleProbe(hostId, retained) || !current()) return false;
  sessionResidentHub.setHostWorkPending(hostId, true);
  // 同一 child 通道先解封再投递。即便投递失败也必须重新向 Host 取证，不能沿用旧空闲回包。
  scheduleHostIdleRetry(hostId, retained);
  return true;
}
const disposingHostProcessTimers = new WeakMap<
  ElectronUtilityProcess,
  ReturnType<typeof setTimeout>
>();
const mainSettingService = createSettingService();

app.on("browser-window-focus", (_event, win) => {
  rebuildMenu();
  // 设置/更新等无 Host 的 ZCode 窗口也算前台：router 会先把旧 workspace Host 清成 null，
  // 再把无 Host 的新窗口事实静默丢弃，避免旧会话 PiP 继续显示。
  cuaPipFocusRouter.focusWindow(resolveCuaPipWindowKey(win));
});
app.on("browser-window-blur", (_event, win) => {
  cuaPipFocusRouter.blurWindow(resolveCuaPipWindowKey(win));
});
app.on("browser-window-created", (_event, win) => {
  const windowKey = resolveCuaPipWindowKey(win);
  win.once("closed", () => cuaPipFocusRouter.removeWindow(windowKey));
});

const remoteSessionManager = createRemoteWorkspaceSessionManager({
  logger,
  windowHostProcessMap,
  resolveRemoteAssetDirs: () =>
    resolveRemoteAssetDirs({ locale: currentApplicationLocale }, hostProcessLocalEnv),
  resolveWslTarget: resolveCanonicalWslTarget,
});

const deviceMid = ensureDesktopDeviceMidSync();

function extractOpenWorkspacePathFromDeepLinkUrl(url: string): string | null {
  try {
    const parsedUrl = new URL(url);
    return isWorkspaceOpenUrl(parsedUrl) ? extractWorkspaceOpenPath(parsedUrl) : null;
  } catch {
    return null;
  }
}

const startupOpenWorkspaceArgPath = extractOpenWorkspacePathFromArgs(process.argv);
const startupProtocolUrl = extractDeepLinkUrlFromArgs(process.argv);
const startupDeepLinkWorkspacePath = startupOpenWorkspaceArgPath
  ? null
  : extractOpenWorkspacePathFromDeepLinkUrl(startupProtocolUrl ?? "");
const startupDeepLinkConsumptionGate = createStartupDeepLinkConsumptionGate(startupProtocolUrl);
const startupOpenWorkspaceRequestInitial =
  startupOpenWorkspaceArgPath
    ? { path: startupOpenWorkspaceArgPath, source: "open-workspace-arg" as const }
    : startupDeepLinkWorkspacePath
      ? { path: startupDeepLinkWorkspacePath, source: "deep-link" as const }
      : null;
let startupOpenWorkspaceRequest: ExplicitStartupWorkspaceRequest | null =
  startupOpenWorkspaceRequestInitial;
registerChromeExtensionIpcHandlers({ bridge: chromeExtensionBrowserBridge, logger });
// E2E 运行不监听扩展端口：开发者本机 Chrome 若装了扩展，会连进测试实例并改变 browser discovery 结果。
if (!process.env.ZCODE_E2E_RUN_ID?.trim()) {
  void app.whenReady().then(async () => {
    await chromeExtensionBrowserBridge.start();
    // 用户已加载过扩展时，把稳定目录同步到当前 App 版本；Chrome 下次重启扩展即生效。
    await syncChromeExtensionDirectory({ onlyIfInstalled: true }).catch((error: unknown) =>
      logger.warn("[chrome-extension] sync extension directory failed", error),
    );
  });
}
app.on("will-quit", () => void chromeExtensionBrowserBridge.close());

function resolveExternalWorkspaceConfirmationCopy() {
  const effectiveLocale =
    currentApplicationLocale === DEFAULT_LOCALE && app.isReady()
      ? resolveSystemApplicationLocale()
      : currentApplicationLocale;
  return resolveExternalWorkspaceOpenDialogCopy(effectiveLocale);
}

const primaryWindowCoordinator = createPrimaryWindowCoordinator({
  listWindows: getMainApplicationWindows,
  onCreateSettled: maybeQuitAfterLastWindowClosed,
  canCreateWindow: () => !forceQuitRef.current,
  resolveStartupWindowBootstrap: () => {
    if (startupOpenWorkspaceRequest) {
      const request = startupOpenWorkspaceRequest;
      startupOpenWorkspaceRequest = null;
      startupDeepLinkConsumptionGate.markStartupRequestConsumed(request);
      const explicitBootstrap = resolveExplicitStartupWorkspaceBootstrap(request, {
        confirmationCopy: resolveExternalWorkspaceConfirmationCopy(),
        logger,
      });
      if (explicitBootstrap) {
        return Promise.resolve(explicitBootstrap);
      }
    }

    return resolveStartupWindowBootstrap({
      settingsFile,
      // dataBaseDir 可能在 bootstrap 设置阶段被覆盖，必须在真正解析启动工作区时再取值。
      conversationWorkspaceDir: getConversationWorkspaceDir(),
      logger,
    });
  },
  createWindow: (startupBootstrap) => {
    createWindowInstance(startupBootstrap);
  },
  logger,
});

function markForceQuit(reason: string) {
  if (forceQuitRef.current) {
    return;
  }

  forceQuitRef.current = true;
  logger.info(`[app-quit] forceQuit enabled (${reason})`);
}

function markExplicitQuit(reason: string) {
  explicitQuitRef.current = true;
  logger.info(`[app-quit] explicit quit requested (${reason})`);
}

function syncCloseToTrayOnWindows(value: unknown) {
  if (typeof value !== "boolean") {
    return;
  }

  closeToTrayOnWindows = value;
  logger.info(`[settings] closeToTrayOnWindows=${value}`);
}

function syncImmediateAppSettings(patch: ReturnType<typeof appSettingsPatchSchema.parse>) {
  syncCloseToTrayOnWindows(patch.closeToTrayOnWindows);

  if (typeof patch.keepAwakeWhileRunning === "boolean") {
    keepAwakeWhileRunning = patch.keepAwakeWhileRunning;
    reconcileKeepAwakeBlocker();
  }

  if (patch.shortcutBindings !== undefined) {
    // 快捷键改绑：
    // 落盘已完成（useSettings.update 先 await settingService.update 再走本通道），
    // 这里重建应用菜单 accelerator，并通知所有窗口刷新设置快照 —— 其他窗口的
    // useAppKeyboard 生效表与设置页跟随更新。
    rebuildMenu();
    for (const win of getApplicationWindowsExcludingCuaIndicator()) {
      if (!win.isDestroyed()) {
        win.webContents.send(PlatformChannels.SettingsChanged);
      }
    }
  }
}

/**
 * 保存 Agent 回复语言（空串清除）。先写盘：值不合法（设置 schema 校验，≤256）或写盘失败时抛给设置页，
 * 内存与各 Host 保持旧值；成功后再更新内存并推送。连续保存时写队列按序完成，内存最后等于后一次的值。
 */
async function applyReplyLanguage(raw: string) {
  const language = raw.trim() || null;
  // 进程内调用不经 RPC，undefined 不会被吞掉：合并后该字段为空，setting.json 里删除。
  await mainSettingService.update({ replyLanguage: language ?? undefined });
  currentReplyLanguage = language;
  publishExecutionLanguage({ type: HostMessageTypes.ReplyLanguageChanged, replyLanguage: language });
  for (const win of getApplicationWindowsExcludingCuaIndicator()) {
    if (!win.isDestroyed()) {
      win.webContents.send(PlatformChannels.SettingsChanged);
    }
  }
}

async function prepareAppQuit(reason: string, kind: AppShutdownKind = "normal"): Promise<void> {
  const selection = selectAppShutdownPolicy(activeAppShutdownKind, kind, process.platform);
  activeAppShutdownKind = selection.kind;
  activeAppShutdownPolicy = selection.policy;
  if (selection.upgraded && (hasPreparedAppQuit || appQuitPreparationInFlight)) {
    // 更新请求可能晚于普通退出屏障。已创建的 4s timer 无法靠修改全局策略延长；
    // 明确保留既有预算，并允许更新继续进入 fail-open 资源扫描和安装器。
    logger.warn(
      `[app-quit] update install joined an existing normal shutdown barrier (${reason}); existing timers keep their original budget`,
    );
  }
  if (hasPreparedAppQuit) {
    return;
  }
  if (appQuitPreparationInFlight) {
    await appQuitPreparationInFlight;
    return;
  }

  markForceQuit(reason);
  // 显式退出走统一屏障，不再安排后台探测；Host 已封写的请求由下方 Dispose 收口。
  for (const entry of retainedOwnerHosts.values()) clearTimeout(entry.timer);
  // 正常退出前冻结常驻注册表快照；后续 Host 退出清理只清内存，不删除盘上可恢复条目。
  sessionResidentHub.freezeRegistryForShutdown();
  windowsCuaOperationIndicator.dispose();
  browserScreenshotSurfaceCoordinator.dispose();
  // 编译缓存是同步小文件写入；放在屏障最前，后面即便超时被带走也已经落盘。
  flushMainCompileCache();

  const cronSchedulerToDispose = cronScheduler;
  cronScheduler = null;
  const extensionHostToDispose = extensionHostSupervisor;
  extensionHostSupervisor = null;

  const hostProcesses = [
    ...new Set([
      ...windowHostProcessMap.values(),
      ...listLiveHostProcesses(),
      ...localExecutionProcesses(),
      ...listDisposingHostProcesses(),
      ...[...retainedOwnerHosts.values()].map((entry) => entry.child),
    ]),
  ];
  logger.info(
    `[app-quit] waiting for host process cleanup (${reason}), kind=${activeAppShutdownKind}, hosts=${hostProcesses.length}, forceKillDelayMs=${activeAppShutdownPolicy.forceKillDelayMs}, waitTimeoutMs=${activeAppShutdownPolicy.waitTimeoutMs}`,
  );

  appQuitPreparationInFlight = Promise.all([
    // 主日志队列是唯一的异步落盘出口；给它 250ms 上限，超时后由 exitPreparedApp 同步兜底，
    // 不能因为磁盘慢把退出预算吃掉。
    flushMainLogs({ timeoutMs: 250 }),
    // 旧流程先等待 Cron 的 1.5s deadline，再启动 Host timer，导致声明的
    // 4.5s/9s 退出总预算被串行放大。两类 owner 无关闭依赖，统一并行进入同一屏障。
    (async () => {
      try {
        await cronSchedulerToDispose?.dispose();
      } catch (error) {
        logger.warn(`[app-quit] cron scheduler dispose failed (${reason}):`, error);
      }
    })(),
    // 扩展进程与 Host、Cron 无关闭依赖，并行进入同一屏障；自身 1.5 秒内强杀，不放大退出预算。
    (async () => {
      try {
        await extensionHostToDispose?.dispose();
      } catch (error) {
        logger.warn(`[app-quit] extension host dispose failed (${reason}):`, error);
      }
    })(),
    // remote session、attachment 和 transport 都由窗口 Host 持有；这里先清理
    // Main 的请求关联，再由下方每窗口唯一 Host 的 shutdown barrier 释放真实连接与 Agent。
    remoteSessionManager.disposeAllAndWaitForAppShutdown(reason),
    ...hostProcesses.map((child, index) =>
      disposeHostProcessAndWait(
        child,
        `${reason}-${index + 1}`,
        disposingHostProcessTimers,
        logger,
        {
          forceKillDelayMs: activeAppShutdownPolicy.forceKillDelayMs,
          waitTimeoutMs: activeAppShutdownPolicy.waitTimeoutMs,
        },
      ),
    ),
  ])
    .then(() => {
      logger.info(`[app-quit] host process cleanup completed (${reason})`);
    })
    .catch((error) => {
      logger.error(`[app-quit] host process cleanup failed (${reason}):`, error);
    })
    .finally(() => {
      // before-quit 是同步事件。只发 Dispose 就继续退出 main 的话，
      // host 还没等到 agent 进程树的 SIGTERM/SIGKILL 兜底完成就被带走，zcode-cli 会被 init 接管成残留进程。
      // 这里先拦截第一次退出，等待 host 清理完成后再放行第二次 app.quit。
      hasPreparedAppQuit = true;
      appQuitPreparationInFlight = null;
    });

  await appQuitPreparationInFlight;
}

function exitPreparedApp(reason: string): never | void {
  logger.info(`[app-quit] exiting prepared app (${reason})`);
  if (process.env.ZCODE_E2E_RUN_ID?.trim()) {
    flushMainE2ECoverage((error) => {
      logger.warn("[e2e-coverage] main coverage flush failed", error);
    });
    // app.exit / 外部 taskkill 都不派发退出事件，也不保证 Node 退出钩子执行：
    // 真正结束进程前同步收尾日志队列与编译缓存，最后几行日志不能丢。
    flushMainShutdownStateSync();
    // ChromeDriver 正在执行 deleteSession 时，Electron app.exit(0)
    // 和进程内的 process.kill 都可能被 Electron 生命周期吞掉。这里只在 E2E
    // run 身份明确、且 prepareAppQuit 已完成 host/agent 回收之后，启动独立系统
    // 命令终止当前 PID；不按名称扫描，也不会影响产品退出或下一轮 session。
    const killer =
      process.platform === "win32"
        ? spawn("taskkill", ["/PID", String(process.pid), "/F"], {
            detached: true,
            stdio: "ignore",
            windowsHide: true,
          })
        : spawn("kill", ["-9", String(process.pid)], {
            detached: true,
            stdio: "ignore",
          });
    killer.unref();
    return;
  }
  flushMainShutdownStateSync();
  app.exit(0);
}

function getRunningAgentSessionCount() {
  return [...hostRunningTaskCountMap.values()].reduce((total, count) => total + count, 0);
}

function logWindowsBundledRuntimeIntegrityDiagnostic() {
  if (process.platform !== "win32" || !app.isPackaged) {
    return;
  }

  const bundledNodeEntry = join(
    process.resourcesPath,
    ZCODE_AGENT_RUNTIME.bundledResourceDir,
    ZCODE_AGENT_RUNTIME.nodeBundleEntryFile,
  );
  if (!existsSync(bundledNodeEntry) && !resolveBundledGlmBinaryPath()) {
    logger.warn("[startup] Windows bundled runtime missing bundled agent runtime");
  }
}

type WorktreeQuitBlockerCounts = Record<HostQuitBlocker["kind"], number>;

/** 正在新 worktree 中启动的任务数与正在删除的 worktree 数；hosts 缺省为全部 Host（docs/git/worktree.md §6.4）。 */
function getWorktreeQuitBlockerCounts(
  hosts: Iterable<ElectronUtilityProcess> = hostQuitBlockersMap.keys(),
): WorktreeQuitBlockerCounts {
  const counts: WorktreeQuitBlockerCounts = { "worktree-creating": 0, "worktree-removing": 0 };
  for (const host of hosts)
    for (const blocker of hostQuitBlockersMap.get(host) ?? [])
      counts[blocker.kind] += blocker.count;
  return counts;
}

function hasWorktreeQuitBlockers(counts: WorktreeQuitBlockerCounts): boolean {
  return counts["worktree-creating"] > 0 || counts["worktree-removing"] > 0;
}

function shouldConfirmAppQuit() {
  // 开发环境里的普通会话经常需要重启 Electron，只在 production 下拦截，避免打断调试。
  // 正在创建或删除的 worktree 关闭后无法恢复，任何环境都要确认。
  return (
    activeDataBaseDirMigration !== null ||
    (ZCODE_ENV === "production" && (getRunningAgentSessionCount() > 0 || retainedOwnerHosts.size > 0)) ||
    hasWorktreeQuitBlockers(getWorktreeQuitBlockerCounts())
  );
}

function worktreeQuitBlockerDetailLines(
  counts: WorktreeQuitBlockerCounts,
  isZh: boolean,
): string[] {
  const creating = counts["worktree-creating"];
  const removing = counts["worktree-removing"];
  return [
    creating > 0
      ? isZh
        ? `正在新 worktree 中启动的任务：${creating} 个，关闭后会丢失。`
        : `Tasks starting in new worktrees: ${creating}. They will be lost after closing.`
      : null,
    removing > 0
      ? isZh
        ? `正在删除的 worktree：${removing} 个，关闭后删除会中断。`
        : `Worktrees being deleted: ${removing}. Deletion will be interrupted after closing.`
      : null,
  ].filter((line): line is string => line !== null);
}

function dataBaseDirMigrationQuitDetail(isZh: boolean): string {
  return isZh
    ? "正在迁移数据目录。继续关闭会中断迁移。"
    : "Data directory migration is in progress. Closing will interrupt it.";
}

function showQuitConfirmation(
  targetWindow: BrowserWindow | null,
  options: Pick<Electron.MessageBoxSyncOptions, "buttons" | "title" | "message" | "detail">,
): boolean {
  if (quitConfirmationOpen) return false;
  quitConfirmationOpen = true;
  try {
    const dialogOptions = {
      type: "question" as const,
      defaultId: 1,
      cancelId: 1,
      icon: nativeImage.createFromPath(iconPath),
      ...options,
    };
    // 托盘退出时主窗口可能都已隐藏，不能把确认框绑在不可见窗口上。
    const result =
      targetWindow && !targetWindow.isDestroyed() && targetWindow.isVisible()
        ? dialog.showMessageBoxSync(targetWindow, dialogOptions)
        : dialog.showMessageBoxSync(dialogOptions);
    return result === 0;
  } finally {
    quitConfirmationOpen = false;
  }
}

/** 只关闭一个窗口时，只确认会在该窗口的 Host 中断的事项。 */
function confirmWindowCloseWithQuitBlockers(win: BrowserWindow): boolean {
  if (quitConfirmationOpen) return false;
  // Host map 以 webContents.id 为键，不是 BrowserWindow.id；混用会漏掉本窗口的退出保护。
  const host = windowHostProcessMap.get(win.webContents.id);
  const isZh = currentApplicationLocale === "zh-CN";
  const details = host
    ? worktreeQuitBlockerDetailLines(getWorktreeQuitBlockerCounts([host]), isZh)
    : [];
  if (host && activeDataBaseDirMigration?.host === host) {
    details.push(dataBaseDirMigrationQuitDetail(isZh));
  }
  if (
    details.length > 0 &&
    !showQuitConfirmation(win, {
      buttons: isZh ? ["关闭", "取消"] : ["Close", "Cancel"],
      title: isZh ? "关闭确认" : "Confirm Close",
      message: isZh ? "确认关闭这个窗口？" : "Close this window?",
      detail: details.join("\n"),
    })
  ) {
    return false;
  }
  // close 已获准，但 closed 尚未清理 Host：不能让此间隙内的旧 renderer 再发起迁移。
  if (!closingWindows.has(win) && !win.isDestroyed()) {
    closingWindows.add(win);
    win.webContents.once("will-prevent-unload", () => closingWindows.delete(win));
  }
  return true;
}

function confirmAppQuit(originWindow?: BrowserWindow | null) {
  if (quitConfirmationOpen) return false;
  if (!shouldConfirmAppQuit()) {
    logger.info(`[app-quit] quit confirmation skipped in ${ZCODE_ENV}`);
    return true;
  }

  const isZh = currentApplicationLocale === "zh-CN";
  const runningAgentSessionCount = getRunningAgentSessionCount();
  const detailLines = [
    runningAgentSessionCount > 0
      ? isZh
        ? `正在进行的会话：${runningAgentSessionCount} 个，退出后会被中断。`
        : `In-progress sessions: ${runningAgentSessionCount}. They will be interrupted after quitting.`
      : null,
    retainedOwnerHosts.size > 0 && runningAgentSessionCount === 0
      ? isZh
        ? "尚未确认所有后台工作已结束。退出将停止本机服务。"
        : "Background work may still be in progress. Quitting will stop the local service."
      : null,
    ...worktreeQuitBlockerDetailLines(getWorktreeQuitBlockerCounts(), isZh),
    activeDataBaseDirMigration ? dataBaseDirMigrationQuitDetail(isZh) : null,
  ].filter((line): line is string => line !== null);
  const targetWindow =
    originWindow && !originWindow.isDestroyed()
      ? originWindow
      : (BrowserWindow.getFocusedWindow() ??
        getApplicationWindowsExcludingCuaIndicator()[0] ??
        null);
  return showQuitConfirmation(targetWindow, {
    buttons: isZh ? ["退出", "取消"] : ["Quit", "Cancel"],
    title: isZh ? "退出确认" : "Confirm Quit",
    message: isZh ? "确认退出 Z Code?" : "Quit Z Code?",
    detail: detailLines.join("\n"),
  });
}

async function executeDesktopCommandForApp(
  command: Parameters<typeof executeDesktopCommand>[0]["command"],
  senderWindow?: BrowserWindow | null,
) {
  return executeDesktopCommand({
    command,
    senderWindow,
    logger,
    updateZCodeStdioTapDevMenuState,
    onDesktopZoomChanged: (zoomLevel) => {
      currentDesktopZoomLevel = clampDesktopZoomLevel(zoomLevel);
      rebuildMenu();
    },
    settingService: mainSettingService,
    onRelaunchApp: async () => {
      if (quitConfirmationOpen || (activeDataBaseDirMigration && !confirmAppQuit(senderWindow))) {
        return;
      }
      await prepareAppQuit("desktop-command-relaunch");
      app.relaunch();
      app.quit();
    },
    beforeClearAllData: () => {
      if (activeDataBaseDirMigration || quitConfirmationOpen || forceQuitRef.current) {
        throw new Error("Cannot clear data during data directory migration or shutdown");
      }
      // 清空全部数据时必须同时清掉常驻注册表，避免被清除的会话在重启后以 recoverable 复活。
      sessionResidentHub.clearPersistedRegistryForDataClear();
      return prepareAppQuit("desktop-command-clear-all-data");
    },
    credentialsDir: getCredentialsDir(),
    currentApplicationLocale,
  });
}

/** 快捷键设置页录制态（renderer 经 SetShortcutRecordingActive 同步）；true 时菜单摘除可配置 accelerator。 */
let shortcutRecordingActive = false;
/** 发起录制的 webContents id；窗口关闭/崩溃时 renderer 不会发复位 IPC，main 侧据此收口。 */
let shortcutRecordingOwnerWebContentsId: number | null = null;

function setShortcutRecordingActive(active: boolean, ownerWebContentsId: number | null = null) {
  if (active) {
    shortcutRecordingOwnerWebContentsId = ownerWebContentsId;
  }
  if (shortcutRecordingActive === active) {
    return;
  }
  shortcutRecordingActive = active;
  if (!active) {
    shortcutRecordingOwnerWebContentsId = null;
  }
  rebuildMenu();
}

/**
 * 录制态是跨进程的临时全局状态，收口不能依赖 renderer 合作——录制中关窗
 * 或渲染进程崩溃时 React cleanup 与复位 IPC 都不会执行，标志会永久为 true，之后所有
 * rebuildMenu（切语言/zoom/设置同步）都建出无 accelerator 的菜单且波及全部窗口。
 * 在既有窗口销毁清理里按发起 webContents 复位。
 */
function resetShortcutRecordingForWebContents(webContentsId: number) {
  if (!shortcutRecordingActive || shortcutRecordingOwnerWebContentsId !== webContentsId) {
    return;
  }
  shortcutRecordingOwnerWebContentsId = null;
  shortcutRecordingActive = false;
  rebuildMenu();
}

function rebuildMenu() {
  void mainSettingService.get().then((settings) => {
    rebuildApplicationMenu({
      currentApplicationLocale,
      executeDesktopCommand: executeDesktopCommandForApp,
      currentZoomLevel: resolveFocusedDesktopZoomLevel(),
      shortcutBindings: settings.shortcutBindings,
      disableShortcutAccelerators: shortcutRecordingActive,
    });
  });
  updateWindowsDesktopTrayMenu();
}

function resolveFocusedDesktopZoomLevel(): number {
  const focusedWindow = BrowserWindow.getFocusedWindow();
  if (!focusedWindow || focusedWindow.isDestroyed()) {
    return 0;
  }
  return resolveDesktopZoomLevelFromFactor(focusedWindow.webContents.getZoomFactor());
}

function getApplicationWindowsExcludingCuaIndicator(): BrowserWindow[] {
  return BrowserWindow.getAllWindows().filter(
    (win) => !win.isDestroyed() && !windowsCuaOperationIndicator.ownsWindow(win),
  );
}

function getMainApplicationWindows(): BrowserWindow[] {
  return getApplicationWindowsExcludingCuaIndicator().filter(
    (win) => !win.webContents.isDestroyed() && isMainApplicationWindowWebContents(win.webContents.id),
  );
}

function localExecutionProcesses(): ElectronUtilityProcess[] {
  // 生产 Hub 的专用根只来自 Main 的 utilityProcess.fork；不把它放进窗口绑定表。
  return sessionResidentHub.listLocalExecutionRoots() as ElectronUtilityProcess[];
}

function maybeQuitAfterLastWindowClosed(): void {
  // 修复原因（2026-12-27）：window-all-closed 不是显式退出；即使全部窗口已回收，执行根仍须可重连。
  if (
    forceQuitRef.current ||
    localExecutionProcesses().length > 0 ||
    quitConfirmationOpen ||
    retainedOwnerHosts.size > 0 ||
    windowHostProcessMap.size > 0 ||
    primaryWindowCoordinator.isCreatingWindow() ||
    getApplicationWindowsExcludingCuaIndicator().length > 0
  ) return;
  app.quit();
}

function isCurrentRetention(hostId: string, entry: RetainedOwnerHost): boolean {
  return !forceQuitRef.current && retainedOwnerHosts.get(hostId) === entry &&
    sessionResidentHub.getHostProcess(hostId) === entry.child && sessionResidentHub.isHostDetached(hostId);
}

function cancelHostIdleProbe(hostId: string, entry: RetainedOwnerHost): boolean {
  if (!isCurrentRetention(hostId, entry) || entry.cancelPending === "sending") return false;
  clearTimeout(entry.timer);
  delete entry.timer;
  const requestId = entry.probeId;
  if (!requestId) return true;
  // 发送本身也可能重入路由或返回旧证明。先封住本次回执，发送结束后再核对摘窗代。
  entry.cancelPending = "sending";
  try {
    entry.child.postMessage({ type: HostMessageTypes.CancelHostIdleProbe, requestId });
  } catch (error) {
    // 撤销未送达时对端可能仍然封写；保留 ID，后续重试不能只换个 ID 重新发问。
    entry.cancelPending = "retry";
    scheduleHostIdleRetry(hostId, entry);
    logger.warn(`[session-resident] failed to cancel idle probe (${entry.label})`, error);
    return false;
  }
  if (!isCurrentRetention(hostId, entry) || entry.probeId !== requestId) return false;
  delete entry.probeId;
  delete entry.cancelPending;
  return true;
}

function scheduleHostIdleRetry(hostId: string, entry: RetainedOwnerHost): void {
  if (entry.timer || !isCurrentRetention(hostId, entry)) return;
  const timer = setTimeout(() => {
    // 旧回调已排入事件循环时 clearTimeout 不足以证明身份，不能撤销同一摘窗代的后继探测。
    if (entry.timer !== timer || !cancelHostIdleProbe(hostId, entry)) return;
    probeRetainedHostIdle(hostId, entry);
  }, HOST_IDLE_RETRY_MS);
  entry.timer = timer;
}

function probeRetainedHostIdle(hostId: string, entry: RetainedOwnerHost): void {
  if (!isCurrentRetention(hostId, entry) || entry.probeId) return;
  // 重开正在选择原执行者；迁移也不是会话，CLI 无法替它证明安全。
  if (taskRealtimeBus.hasPendingWork(hostId, entry.child) || primaryWindowCoordinator.isCreatingWindow() ||
      activeDataBaseDirMigration?.host === entry.child) {
    scheduleHostIdleRetry(hostId, entry);
    return;
  }
  clearTimeout(entry.timer);
  delete entry.timer;
  if (!sessionResidentHub.beginHostIdleProbe(hostId, entry.child)) return;
  const requestId = randomUUID();
  entry.probeId = requestId;
  try {
    entry.child.postMessage({ type: HostMessageTypes.ProbeHostIdle, requestId });
  } catch (error) {
    logger.warn(`[session-resident] failed to request idle proof (${entry.label})`, error);
    // postMessage 抛错不能证明对端没收到，清掉 ID 会把仍封写的 Host 交给新窗口。
    if (entry.probeId === requestId && cancelHostIdleProbe(hostId, entry)) {
      scheduleHostIdleRetry(hostId, entry);
    }
    return;
  }
  // 同步回执或重入的路由可以在 postMessage 内完成撤销，不能覆盖其新一轮重试计时器。
  if (!isCurrentRetention(hostId, entry) || entry.probeId !== requestId || entry.timer) return;
  // 丢失回执只能撤销本次封写并限频再问。计时器不签发空闲证明，也不触发 Dispose。
  const timer = setTimeout(() => {
    if (entry.timer !== timer || entry.probeId !== requestId || !isCurrentRetention(hostId, entry)) return;
    logger.warn(`[session-resident] idle proof unavailable (${entry.label}), retaining host`);
    if (cancelHostIdleProbe(hostId, entry)) scheduleHostIdleRetry(hostId, entry);
  }, HOST_IDLE_PROBE_TIMEOUT_MS);
  entry.timer = timer;
}

function onHostIdleResult(
  hostId: string,
  child: ElectronUtilityProcess,
  requestId: string,
  idle: boolean,
): void {
  const entry = retainedOwnerHosts.get(hostId);
  if (!entry || entry.child !== child || entry.cancelPending || entry.confirmingIdle ||
      entry.probeId !== requestId || !isCurrentRetention(hostId, entry)) return;
  clearTimeout(entry.timer);
  delete entry.timer;
  if (!idle) {
    // Host 在拒绝时自行解封；没有状态变更通知的排空阶段也要继续询问。
    delete entry.probeId;
    scheduleHostIdleRetry(hostId, entry);
    return;
  }

  // 证明只在 Host 仍封写且 Hub 同步判定没有 lease/接管阻塞的这一刻有效。
  entry.confirmingIdle = requestId;
  try {
    // 最后一次证明可在启动目录解析或原窗关闭期间返回，不能据此抢先淘汰待重绑的进程。
    if (taskRealtimeBus.hasPendingWork(hostId, child) || primaryWindowCoordinator.isCreatingWindow() ||
        activeDataBaseDirMigration?.host === child) return;
    sessionResidentHub.setHostWorkPending(hostId, false);
  } finally {
    delete entry.confirmingIdle;
    if (retainedOwnerHosts.get(hostId) === entry && entry.probeId === requestId) {
      // 未同步进入 Dispose 就没有提交回收。解除本次封写后，即便没有新的活动通知，
      // 也必须重新取证；若仍有路由，beginHostIdleProbe 会交回最后一条路由的清理回调。
      if (cancelHostIdleProbe(hostId, entry)) scheduleHostIdleRetry(hostId, entry);
    }
  }
}

function onRetainedHostIdle(hostId: string): void {
  const entry = retainedOwnerHosts.get(hostId);
  if (!entry || !isCurrentRetention(hostId, entry)) return;
  if (!entry.confirmingIdle || entry.confirmingIdle !== entry.probeId || entry.cancelPending) {
    // 最后一个只读 lease 释放时，先前的空闲证明早已解封，必须重新询问执行者。
    probeRetainedHostIdle(hostId, entry);
    return;
  }
  retainedOwnerHosts.delete(hostId);
  clearTimeout(entry.timer);
  // Hub 已将该进程标记为不再接受新路由。保留归属屏障直到真实 exit，避免 Dispose
  // 与 Worker 释放预留之间的空档被另一个窗口当成无主会话，提前发布下一代。
  disposeHostProcess(
    entry.child,
    `${entry.label}:retained-idle`,
    disposingHostProcessTimers,
    logger,
    activeAppShutdownPolicy.forceKillDelayMs,
  );
}

function retainOwnerHostForWindowClose(
  child: ElectronUtilityProcess,
  windowId: number,
  label: string,
): void {
  // 显式退出的清理屏障已纳入全部 Host；普通关窗的本代工作状态尚未确认，先按 pending 保留。
  if (forceQuitRef.current) {
    disposeHostProcess(
      child,
      `${label}:window-closed`,
      disposingHostProcessTimers,
      logger,
      activeAppShutdownPolicy.forceKillDelayMs,
    );
    return;
  }
  const retained = sessionResidentHub.detachHostWindowIfRetained(windowId, true, child);
  if (!retained) {
    // 同一个进程可能已被后继窗口接回；旧 closed 回调既不能摘新窗，也不能结束执行者。
    // 未找到 Hub 记录不是空闲证明。进程登记继续阻止无窗自动退出，真实 exit 或显式退出才清理。
    if (!sessionResidentHub.hasHostProcess(child) && listLiveHostProcesses().includes(child)) {
      logger.warn(`[session-resident] missing routing for live host on window close (${label})`);
    }
    return;
  }
  const entry: RetainedOwnerHost = { child, label };
  retainedOwnerHosts.set(retained.hostId, entry);
  // 摘除窗口的实时订阅范围，不注销 Host 或释放仍在途的 run 租约。
  taskRealtimeBus.updateHostWorkspaceKeys(retained.hostId, [], 0);
  logger.info(`[session-resident] retained host pending idle proof (${label}), pid=${child.pid}`);
  probeRetainedHostIdle(retained.hostId, entry);
}

function tryAdoptRetainedHostForWindow(
  win: BrowserWindow,
  windowId: number,
  label: string,
  bootstrap: StartupWindowBootstrap,
): ElectronUtilityProcess | undefined {
  if (forceQuitRef.current || win.isDestroyed() || win.webContents.isDestroyed()) return;
  // 已提交的 Hub 绑定优先于临时窗口表；用实际窗口对象再核对一次，不能把同号后继当作原页。
  const registeredId = sessionResidentHub.getHostIdByWindowId(windowId);
  if (registeredId) {
    const registered = sessionResidentHub.getHostProcess(registeredId);
    const child = listLiveHostProcesses().find((candidate) => candidate === registered);
    if (child && !listDisposingHostProcesses().includes(child) && getDatabaseStartupPortPayload(child, win)) {
      return child;
    }
    throw new Error("Existing local service binding is not available");
  }
  if (!retainedOwnerHosts.size) return undefined;
  const target = bootstrap.agentWarmupTargets?.[0] ??
    (bootstrap.initialWorkspacePath ? { workspacePath: bootstrap.initialWorkspacePath } : undefined);
  const preferred = target && sessionResidentHub.preferredDetachedHost(target);
  // 只按当前真实归属排列候选；旧记录、握手中或已经退出的进程不能抢走新连接。
  const candidates = new Set(retainedOwnerHosts.keys());
  if (preferred) candidates.delete(preferred);
  for (const hostId of preferred ? [preferred, ...candidates] : candidates) {
    if (forceQuitRef.current || win.isDestroyed() || win.webContents.isDestroyed()) return;
    const entry = retainedOwnerHosts.get(hostId);
    if (!entry || !isCurrentRetention(hostId, entry) || !sessionResidentHub.hasLiveExecution(hostId)) continue;
    // Hub 拒绝接管中的候选时没有动过原生绑定，可继续挑选；已开始安装但未能安全解封
    // 是同一进程的连接失败，不能把它解释为没有执行者，转头再 fork 一套服务。
    let installing = false;
    const rebound = sessionResidentHub.rebindHostWindow(hostId, windowId, (child) => {
      if (entry.child !== child || !isCurrentRetention(hostId, entry)) return;
      installing = true;
      const rollback = adoptHostProcessWindow(entry.child, win);
      if (!rollback) return;
      const undo = () => {
        rollback();
        scheduleHostIdleRetry(hostId, entry);
      };
      if (!cancelHostIdleProbe(hostId, entry) || win.isDestroyed() || win.webContents.isDestroyed() ||
          !getDatabaseStartupPortPayload(entry.child, win)) {
        undo();
        return;
      }
      return undo;
    });
    if (!rebound) {
      if (installing && isCurrentRetention(hostId, entry)) {
        throw new Error("Could not safely resume the retained local service");
      }
      continue;
    }
    if (retainedOwnerHosts.get(hostId) !== entry) throw new Error("Local service binding changed");
    retainedOwnerHosts.delete(hostId);
    clearTimeout(entry.timer);
    logger.info(
      `[session-resident] adopted retained owner host (${entry.label}) into window (${label}), hostId=${hostId}`,
    );
    return entry.child;
  }
  return undefined;
}

function createWindowInstance(startupBootstrap: StartupWindowBootstrap = {}) {
  const win = createWindow({
    iconPath,
    preloadPath,
    logger,
    forceQuitRef,
    handleBeforeClose: (win, label) =>
      handleDesktopWindowCloseRequest({
        platform: process.platform,
        forceQuit: forceQuitRef.current,
        explicitQuitRequested: explicitQuitRef.current,
        closeToTray: closeToTrayOnWindows,
        closeToTraySupported: desktopTrayReady,
        label,
        logger,
        confirmWindowClose: () => confirmWindowCloseWithQuitBlockers(win),
        hideWindow: () => win.hide(),
      }),
    windowHostProcessMap,
    onHostWindowClosed: retainOwnerHostForWindowClose,
    tryAdoptRetainedHostForWindow: (window, windowId, label) =>
      tryAdoptRetainedHostForWindow(window, windowId, label, startupBootstrap),
    onHostProcessReady: (windowKey) => {
      const host = windowHostProcessMap.get(windowKey);
      const hostId = sessionResidentHub.getHostIdByWindowId(windowKey);
      if (!host || !hostId || sessionResidentHub.getHostProcess(hostId) !== host) return;
      // 首次投递与重挂共用恢复入口。只有 Init 成功且窗口绑定已发布，才向当前地址回放可见范围。
      extensionHostSupervisor?.trackWindowHost(host);
      taskRealtimeBus.updateHostWorkspaceKeys(hostId, windowWorkspaceMap.get(win.id) ?? [], win.id);
    },
    onRendererReady: (windowKey) => cuaPipFocusRouter.refreshWindow(windowKey),
    onRendererDetached: (windowKey) => cuaPipFocusRouter.updateActiveSession(windowKey, null),
    spawnHostProcess: (win, label, initMessage) =>
      spawnHostProcess(
        win,
        label,
        {
          ...initMessage,
          browserBackendIdentity: browserGuestManager.getBackendIdentity(win.id),
          browserExtensionBackends: chromeExtensionBrowserBridge.descriptors(),
          zcodeBuiltinProviderConfigFilePath: resolveZCodeBuiltinProviderConfigFilePath(),
        },
        {
          hostProcessLocalEnv,
          logger,
          broadcastHub,
          sessionResidentHub,
          taskRealtimeBus,
          windowHostProcessMap,
          hostRunningTaskCountMap,
          hostRunningTaskCountKnownSet,
          hostQuitBlockersMap,
          onDataBaseDirUpdateResult,
          onCuaOperationStateChanged: (source, event) =>
            windowsCuaOperationIndicator.handleState(source, event),
          onCuaOperationStateSourceExited: (source) =>
            windowsCuaOperationIndicator.clearSource(source),
          onCronRunResult: forwardCronRunResult,
          onCronSchedulerWakeRequested: wakeCronScheduler,
          onHostIdleResult,
          isShuttingDown: () => forceQuitRef.current,
          onHostActivityChanged: (hostId, child) => {
            const entry = retainedOwnerHosts.get(hostId);
            if (!entry || entry.child !== child || !isCurrentRetention(hostId, entry)) return;
            if (hostRunningTaskCountMap.has(child)) {
              // 有新活动时，之前发送的空闲回执不能授权回收本次工作。
              sessionResidentHub.setHostWorkPending(hostId, true);
              if (cancelHostIdleProbe(hostId, entry)) scheduleHostIdleRetry(hostId, entry);
            } else {
              probeRetainedHostIdle(hostId, entry);
            }
          },
          onHostProcessExited: (child, hostId) => {
            const entry = retainedOwnerHosts.get(hostId);
            if (entry?.child === child) {
              clearTimeout(entry.timer);
              retainedOwnerHosts.delete(hostId);
            }
            try {
              cronScheduler?.handleHostExit(child);
            } finally {
              maybeQuitAfterLastWindowClosed();
            }
          },
          authorizeLocalMediaPreviewPath: localMediaPreviewPathRegistry.authorize,
          registerPluginSandbox: (input) => {
            const host = getPluginSandboxHost();
            if (!host) throw new Error("Plugin UI sandbox host is not installed.");
            const { requestId: _requestId, ...registerInput } = input;
            return host.registerFromHost(registerInput);
          },
          // browser-use：main 用 WebContentsView+CDP 执行命令（替换 T4 占位）。
          handleBrowserExecuteRequest: ({ win: browserWin, ...request }) =>
            runBrowserCommandOnView({ win: browserWin, ...request }),
          // 数据同步页「模型提供商」分类：最近结果与重试都以 Main 协调器的 lane 为唯一数据源。
          providerProvisioningLanes: {
            getStatus: (sourceServerId, laneOptions) =>
              remoteSessionManager.getProviderProvisioningLaneStatus(sourceServerId, laneOptions),
            retry: (sourceServerId) =>
              remoteSessionManager.retryProviderProvisioning(sourceServerId),
          },
        },
        {
          // 进程初始化不能与首个 Renderer 的端口投递共用失败边界。先完成进程登记，
          // 所有窗口（含首个窗口）再按 attachmentId 挂接，窗口重载不重复初始化服务。
          attachInitialServicePort: false,
          taskRealtime: { workspaceKeys: [] },
        },
      ),
    disposeRemoteWorkspaceSessionsForWindow:
      remoteSessionManager.disposeRemoteWorkspaceSessionsForWindow,
    reattachRemoteWorkspaceSessionsForWindow:
      remoteSessionManager.reattachRemoteWorkspaceSessionsForWindow,
    bootstrap: {
      restoreSession: startupBootstrap.restoreSession,
      initialWorkspacePath: startupBootstrap.initialWorkspacePath,
      initialWorkspacePurpose: startupBootstrap.initialWorkspacePurpose,
      unavailableWorkspacePath: startupBootstrap.unavailableWorkspacePath,
    },
    agentWarmupTargets: startupBootstrap.agentWarmupTargets,
    // startupBootstrap 只标记 active workspace 是否不可用，但 local Host 会为所有
    // 已恢复 workspace 建立后台索引。始终注入 canonical fallback，才能覆盖非 active 历史目录已删除的情况。
    agentSpawnFallbackCwd: getConversationWorkspaceDir(),
    deviceMid,
    remoteAssets: resolveRemoteAssetDirs({ locale: currentApplicationLocale }, hostProcessLocalEnv),
    prepareRuntimeProcessEnv: takeRuntimeProcessEnvPreparation,
    initialDesktopZoomLevel: currentDesktopZoomLevel,
    initialWindowSize: currentDesktopWindowSize,
    currentApplicationLocale: () => currentApplicationLocale,
    currentReplyLanguage: () => currentReplyLanguage,
    resolveBrowserViewOwner: (webContentsId) =>
      browserGuestManager.getTabOwnerByWebContentsId(webContentsId) ?? undefined,
    persistWindowSize: async (state) => {
      currentDesktopWindowSize = state;
      await mainSettingService.update({ desktopWindowSize: state });
    },
  });
  // 只为主业务窗口提供应用级恢复；旧崩溃对话框不能重启已经恢复或再次崩溃的页面。
  let rendererGeneration = 0;
  win.webContents.on("did-navigate", () => {
    rendererGeneration += 1;
  });
  win.webContents.on("render-process-gone", (_event, details) => {
    const crashedGeneration = ++rendererGeneration;
    if (details.reason === "clean-exit" || (details.reason === "killed" && details.exitCode === 0))
      return;
    void showRendererCrashDialog({
      window: win,
      locale: currentApplicationLocale,
      isQuitting: () =>
        crashedGeneration !== rendererGeneration || win.isDestroyed() || win.webContents.isDestroyed() ||
        forceQuitRef.current || hasPreparedAppQuit || appQuitPreparationInFlight !== null,
      logger,
    });
  });
  return win;
}

registerDeepLinkProtocol(logger);

// 系统「用 ZCode 打开」文件（docs/desktop/open-file-with-zcode.md）：文件放进当前会话输入框作为附件。
// 从微信等外部应用打开时 ZCode 不在前台，getFocusedWindow() 为空；记下最近一次聚焦的主窗口，
// 多窗口时附件进用户最后在用的那个窗口，而不是窗口列表里的第一个（评审 CR-01）。
let lastFocusedMainWindow: BrowserWindow | null = null;
app.on("browser-window-focus", (_event, win) => {
  if (getMainApplicationWindows().includes(win)) lastFocusedMainWindow = win;
});
function resolveOpenAttachmentTargetWindow(): BrowserWindow | null {
  const windows = getMainApplicationWindows();
  const focused = BrowserWindow.getFocusedWindow();
  if (focused && windows.includes(focused)) return focused;
  if (lastFocusedMainWindow && windows.includes(lastFocusedMainWindow)) {
    return lastFocusedMainWindow;
  }
  return windows[0] ?? null;
}
function routeOpenAttachmentPaths(paths: readonly string[], _source: string): void {
  if (paths.length === 0) return;
  if (app.isReady() && getMainApplicationWindows().length === 0) {
    void primaryWindowCoordinator.ensurePrimaryWindow("open-file");
  }
  void handleOpenAttachmentPaths(paths, logger, {
    resolveApplicationWindow: resolveOpenAttachmentTargetWindow,
    authorizePreviewPath: localMediaPreviewPathRegistry.authorize,
  });
}
// Windows 冷启动：文件关联把路径作为启动参数传进来。
routeOpenAttachmentPaths(extractOpenAttachmentPathsFromArgs(process.argv), "startup-argv");
const gotTheLock = app.requestSingleInstanceLock(createDeepLinkSingleInstanceData(process.argv));
if (!gotTheLock) {
  app.quit();
}
app.on("second-instance", (_event, argv, _workingDirectory, additionalData) => {
  if (forceQuitRef.current) return;
  const openAttachmentPaths =
    extractOpenAttachmentPathsFromSingleInstanceData(additionalData) ??
    extractOpenAttachmentPathsFromArgs(argv);
  const handledWorkspaceRequest = handleSecondInstanceWorkspaceRequest({
    additionalData,
    argv,
    handleDeepLink: (url, options) => handleDeepLink(url, logger, options),
    handleOpenWorkspacePath: (path, options) =>
      handleOpenWorkspacePath(path, logger, {
        allowWithoutReadyWindow: true,
        ...options,
        resolveApplicationWindow:
          options?.resolveApplicationWindow ??
          (() => getMainApplicationWindows()[0] ?? null),
      }),
    resolveApplicationWindow: () => getMainApplicationWindows()[0] ?? null,
    workspaceConfirmationCopy: resolveExternalWorkspaceConfirmationCopy(),
  });
  if (openAttachmentPaths.length > 0) {
    // 附件路由自己负责把目标窗口切到前台。
    routeOpenAttachmentPaths(openAttachmentPaths, "second-instance");
    return;
  }
  // 后台保活时单实例锁仍在，但没有窗口可 focus。目录请求已缓存，等新 Renderer ready 再投递。
  if (!handledWorkspaceRequest || getMainApplicationWindows().length === 0) {
    void primaryWindowCoordinator.ensurePrimaryWindow("second-instance");
  }
});

app.whenReady().then(async () => {
  markMainLaunchAppReady();
  // 启动阶段埋点第 0 段（docs/performance/startup-stages.md）；后续四段由窗口/Host 侧触发。
  markStartupStage("appReady");
  installLocalMediaPreviewProtocol(session.defaultSession.protocol, {
    isPathAuthorized: localMediaPreviewPathRegistry.isAuthorized,
  });
  // 插件 UI 沙箱：注册表 + renderer 可调 IPC；scheme 的 privileged 注册已随 zcode-media 在 ready 前完成。
  installPluginSandboxHost({
    preloadPath: join(import.meta.dirname, "../preload/pluginSandbox.cjs"),
    rendererDir: join(import.meta.dirname, "../renderer"),
    aliasDir: join(import.meta.dirname, "../plugin-sandbox"),
    // Gen UI / MCP App 的摄像头/麦克风等权限确认框跟随界面语言（以前按系统语言）。
    getApplicationLocale: () => currentApplicationLocale,
    // 开发模式 out/renderer 没有 shell 产物，从 renderer dev server 代理（同 cua-permission-panel 的做法）。
    ...(!app.isPackaged && process.env["ELECTRON_RENDERER_URL"]
      ? { devServerUrl: process.env["ELECTRON_RENDERER_URL"] }
      : {}),
    logger: console,
    // e2e L05（配额）：只在 e2e run 里允许缩小注册表容量。
    ...(process.env.ZCODE_E2E_RUN_ID?.trim() &&
    Number.isInteger(Number(process.env.ZCODE_E2E_PLUGIN_SANDBOX_MAX_ENTRIES)) &&
    Number(process.env.ZCODE_E2E_PLUGIN_SANDBOX_MAX_ENTRIES) > 0
      ? { registryMaxEntries: Number(process.env.ZCODE_E2E_PLUGIN_SANDBOX_MAX_ENTRIES) }
      : {}),
  });
  installBrowserLocalPreview(session.fromPartition(EMBEDDED_BROWSER_PARTITION), (message) =>
    logger.warn(message),
  );
  installBrowserRestoreBootstrapProtocol(
    session.fromPartition(EMBEDDED_BROWSER_PARTITION).protocol,
  );
  // Bootstrap: 从设置文件读取自定义数据目录，在所有 host 进程启动前生效
  let loadedBootstrapLocale = false;
  let bootstrapSettings: AppSettings | undefined;
  try {
    bootstrapSettings = await mainSettingService.get();
    if (bootstrapSettings.dataBaseDir) {
      setDataBaseDir(bootstrapSettings.dataBaseDir);
    }
    if (bootstrapSettings.locale) {
      loadedBootstrapLocale = true;
      currentApplicationLocale = bootstrapSettings.locale;
    }
    currentReplyLanguage = bootstrapSettings.replyLanguage ?? null;
    closeToTrayOnWindows = bootstrapSettings.closeToTrayOnWindows ?? true;
    keepAwakeWhileRunning = bootstrapSettings.keepAwakeWhileRunning ?? false;
    currentDesktopZoomLevel = clampDesktopZoomLevel(bootstrapSettings.desktopZoomLevel ?? 0);
    currentDesktopWindowSize = bootstrapSettings.desktopWindowSize;
    // 全局 keep-awake：启动时若设置已开，立刻持有 powerSaveBlocker，不必等设置变更事件。
    reconcileKeepAwakeBlocker();
  } catch {
    // 读取失败不影响启动，使用默认 homedir
  }

  // 首次启动尚无持久化语言时，先完成同一份系统回退，避免 CDN 误用默认中文。
  if (!loadedBootstrapLocale) {
    currentApplicationLocale = resolveSystemApplicationLocale();
  }

  // scheduler 也会打开 tasks-index；等 Host 完成统一准备，避免在启动页出现前抢先迁移。
  configureDatabaseStartupQuit(() => {
    markExplicitQuit("database-startup-exit");
    app.quit();
  });
  onLocalDatabaseStartupReady(() => {
    try {
      cronScheduler = spawnCronScheduler({
        hostProcessLocalEnv,
        logger,
        resolveDispatchHost: resolveCronDispatchHost,
      });
    } catch (error) {
      logger.error("[cron-scheduler] failed to spawn scheduler process:", error);
    }
  });

  if (process.platform === "win32") {
    // 打包态必须与 Inno Setup 快捷方式使用同一 AUMID，否则 Shell 把它们当成不同应用。
    // 使用构建期产品身份，不依赖用户机器环境；开发态继续保持独立身份。
    app.setAppUserModelId(
      resolveWindowsAppUserModelIdForFlavor(ZCODE_PRODUCT_FLAVOR, { isPackaged: app.isPackaged }),
    );
  }

  // 首窗前的两项初始化互不依赖，旧流程串行 await 会把三份延迟叠加进 T3-T6。
  // 这里并行启动、在创建首窗前统一收口：renderer 不能早于这些策略/IPC 就绪发起请求或 attach guest。
  const desktopChromiumNetworkPolicyPromise = applyDesktopChromiumNetworkPolicies(
    session,
    bootstrapSettings ?? {},
    logger,
  ).catch((error: unknown) => {
    logger.warn("[desktop-network] Chromium network policy bootstrap failed:", error);
  });

  // 内置浏览器权限闸门（CNVD 未授权访问修复）：必须在任何 guest attach 前完成注册。
  // 弹窗桥把策略决策点接到主窗口 UI；store 落盘「访问此网站时允许/阻止」的站点同意记录。
  const embeddedBrowserPermissionUiBridge = createEmbeddedBrowserPermissionUiBridge({ logger });
  embeddedBrowserPermissionUiBridge.registerResolveListener();
  setActiveEmbeddedBrowserPermissionUiBridge(embeddedBrowserPermissionUiBridge);
  const embeddedBrowserPermissionPolicyPromise = applyEmbeddedBrowserPermissionPolicy(
    session.fromPartition(EMBEDDED_BROWSER_PARTITION),
    {
      logger,
      prompt: embeddedBrowserPermissionUiBridge.promptPermission,
      devicePicker: embeddedBrowserPermissionUiBridge.devicePicker,
      onDisplayMediaRequest: embeddedBrowserPermissionUiBridge.onDisplayMediaRequest,
      store: createEmbeddedBrowserSitePermissionStore(
        join(app.getPath("userData"), "embedded-browser-site-permissions.json"),
      ),
    },
  ).catch((error: unknown) => {
    logger.warn("[embedded-browser-permission] policy bootstrap failed:", error);
  });

  if (process.platform === "win32") {
    app.clearRecentDocuments();
  }

  rebuildMenu();
  const desktopTrayOptions = {
    getLocale: () => currentApplicationLocale,
    showCurrentWindow: () =>
      primaryWindowCoordinator.ensurePrimaryWindow("tray-show-current-window"),
    executeDesktopCommand: executeDesktopCommandForApp,
    quitApp: () => {
      markExplicitQuit("tray-quit");
      app.quit();
    },
    logger,
  };
  if (process.platform === "win32") {
    desktopTrayReady = createDesktopTray(desktopTrayOptions) !== null;
  }

  registerAppControlNavigationIpc(ipcMain, (contents) => BrowserWindow.fromWebContents(contents));
  // 平台与远控两组 IPC 共用同一确认器，打开可执行类文件时语言跟随当前应用设置。
  const confirmExecutableFileOpen = createExecutableFileOpenConfirmer(
    () => currentApplicationLocale,
  );
  registerPlatformIpcHandlers({
    updateDataBaseDir: updateDataBaseDirForWindow,
    logger,
    confirmExecutableFileOpen,
    // CDP-on-guest pivot：renderer `<webview>` dom-ready 上报 guest webContentsId → attach。
    attachBrowserGuest: (key, webContentsId, options) => {
      const result = browserGuestManager.attachGuest(key, webContentsId, options);
      if (result.ok && options?.windowId !== undefined) {
        embeddedBrowserDialogController.bindGuest(key, webContentsId, options.windowId);
      }
      return result;
    },
    updateBrowserGuestViewport: (tabId, viewport, windowId) =>
      browserGuestManager.updateViewportFromRenderer(tabId, viewport, windowId),
    reportBrowserScreenshotSurfaceReady: (windowId, senderWebContentsId, payload) => {
      logger.debug("[browser-screenshot-surface] renderer ready", {
        windowId,
        senderWebContentsId,
        requestId: payload.requestId,
        tabId: payload.tabId,
        webContentsId: payload.webContentsId,
        viewport: payload.viewport,
        surfaceScale: payload.surfaceScale,
      });
      browserScreenshotSurfaceCoordinator.handleReady({
        windowId,
        senderWebContentsId,
        payload,
      });
    },
    browserViewResidencyHandlers: {
      detachBrowserGuest: (key, webContentsId, windowId) =>
        browserGuestManager.detachGuestBeforeReplacement(key, webContentsId, windowId),
      closeBrowserTab: (payload) => browserGuestManager.closeTabFromRenderer(payload),
      reportBrowserTabResidency: (payload) => browserGuestManager.reportResidency(payload),
      promoteDraftBrowserTabs: (payload) => browserGuestManager.promoteDraftTabs(payload),
      acknowledgeBrowserTabSuspend: (payload) => browserGuestManager.acknowledgeSuspend(payload),
      ensureBrowserTabResident: (payload) =>
        browserGuestManager.ensureResidentFromRenderer(payload),
      restoreBrowserTabs: (payload) => browserGuestManager.restoreTabs(payload),
    },
    applyReplyLanguage,
    applyApplicationLocale: async (locale) => {
      currentApplicationLocale = locale;
      // Host 的 ZCode endpoint 请求以此为实时语言；setting.json 写入可能滞后或失败，不能作为来源。
      publishExecutionLanguage({ type: HostMessageTypes.ApplicationLocaleChanged, locale });
      windowsCuaOperationIndicator.refreshContent();
      rebuildMenu();
      for (const win of getApplicationWindowsExcludingCuaIndicator()) {
        if (!win.isDestroyed()) {
          win.webContents.send(PlatformChannels.ApplicationLocaleChanged, currentApplicationLocale);
        }
      }
      // Windows Explorer 右键菜单是注册表持久项，renderer 切换语言不会自动刷新。
      // 在 locale 变化时重写菜单文案，避免继续显示旧语言。
      await installWindowsOpenFolderContextMenu({
        platform: process.platform,
        executablePath: process.execPath,
        argv: process.argv,
        isDefaultApp: Boolean(process.defaultApp),
        locale: currentApplicationLocale,
        logger,
        stateFilePath: join(app.getPath("userData"), "windows-open-folder-menu.json"),
        appVersion: ZCODE_VERSION,
      });
    },
    focusWorkspaceInExistingWindow: (path, extra) =>
      focusWorkspaceInExistingWindow(path, windowWorkspaceMap, extra),
    windowWorkspaceMap,
    windowUnreadCountMap,
    resolveSystemLocale: resolveSystemApplicationLocale,
    currentApplicationLocale: () => currentApplicationLocale,
    executeDesktopCommand: executeDesktopCommandForApp,
    syncActiveTaskSession: (windowId, sessionId) =>
      cuaPipFocusRouter.updateActiveSession(windowId, sessionId),
    syncTaskRealtimeWorkspaceKeys: (windowId, workspaceKeys) => {
      const current = BrowserWindow.fromId(windowId);
      if (!current || current.isDestroyed() || current.webContents.isDestroyed()) return;
      const windowKey = current.webContents.id;
      const hostId = sessionResidentHub.getHostIdByWindowId(windowKey);
      const child = windowHostProcessMap.get(windowKey);
      if (hostId && child && sessionResidentHub.getHostProcess(hostId) === child &&
          getHostProcessRenderer(child)?.win === current) {
        taskRealtimeBus.updateHostWorkspaceKeys(hostId, workspaceKeys);
      }
    },
    getDesktopSessionActivity: () => ({
      runningAgentSessionCount: getRunningAgentSessionCount(),
    }),
    syncAppSettings: syncImmediateAppSettings,
    refreshCloseToTrayCapability: async () => ({
      supported: desktopTrayReady,
      gnomeLikeWithoutTray: false,
    }),
    setShortcutRecordingActive,
    deviceMid,
  });

  registerRemoteIpcHandlers({
    logger,
    confirmExecutableFileOpen,
    createRemoteWorkspaceSession: remoteSessionManager.createRemoteWorkspaceSession,
    disposeRemoteWorkspaceSession: remoteSessionManager.disposeRemoteWorkspaceSession,
    cancelPendingRemoteWorkspaceSessionsForWindow:
      remoteSessionManager.cancelPendingRemoteWorkspaceSessionsForWindow,
    bindRemoteWorkspaceSessionContext: remoteSessionManager.bindRemoteWorkspaceSessionContext,
    confirmRendererAttachmentReady: remoteSessionManager.confirmRendererAttachmentReady,
    attachSourceSettings: (sender, sourceServerId) => {
      const child = windowHostProcessMap.get(sender.id);
      if (!child) throw new Error("Desktop Window Host is unavailable");
      const { port1, port2 } = new MessageChannelMain();
      const attachmentId = `source-settings-${randomUUID()}`;
      child.postMessage(
        {
          type: HostMessageTypes.AttachServicePort,
          requestId: randomUUID(),
          attachmentId,
          clientMode: "desktop-continuous",
          scope: { kind: "source-settings", sourceServerId },
        },
        [port2],
      );
      sender.postMessage(
        InternalChannels.SourceSettingsServicePort,
        { attachmentId, sourceServerId },
        [port1],
      );
      return { attachmentId };
    },
    isDockerDaemonAvailable,
    listAvailableWSLDistros,
    listAvailableDockerContainers,
    listSSHConfigAliases,
  });

  await Promise.all([
    desktopChromiumNetworkPolicyPromise,
    embeddedBrowserPermissionPolicyPromise,
  ]);

  logger.info("[startup] 创建主窗口");
  await primaryWindowCoordinator.ensurePrimaryWindow("app-ready");

  // Windows Explorer 右键菜单安装要跑 ~8 次 reg.exe（每次都是一次进程创建 + 注册表事务），
  // 旧流程在首窗前串行 await，直接把这段耗时搬进 T3-T6。改为首窗已创建后后台执行；
  // 指纹未变化（同一版本/语言/路径/参数）时整段跳过。
  if (process.platform === "win32") {
    void installWindowsOpenFolderContextMenu({
      platform: process.platform,
      executablePath: process.execPath,
      argv: process.argv,
      isDefaultApp: Boolean(process.defaultApp),
      locale: currentApplicationLocale,
      logger,
      stateFilePath: join(app.getPath("userData"), "windows-open-folder-menu.json"),
      appVersion: ZCODE_VERSION,
    });
  }

  // bundled runtime 完整性诊断只写日志，放在首窗之后，避免启动阶段 sync 扫描 resources。
  logWindowsBundledRuntimeIntegrityDiagnostic();

  // 启动后检测 CPU 架构是否匹配（如 Apple 芯片误装 x64 版本经 Rosetta 转译运行），
  // 命中后异步弹框提示安装原生架构版本，不阻塞主界面。
  void maybeWarnArchitectureMismatch({
    locale: currentApplicationLocale,
    logger,
    parentWindow: getApplicationWindowsExcludingCuaIndicator()[0] ?? null,
    icon: nativeImage.createFromPath(iconPath),
  }).catch((error) => {
    logger.warn("[architecture] 架构检测弹框失败:", error);
  });

  const protocolUrl = extractDeepLinkUrlFromArgs(process.argv);
  if (protocolUrl && startupDeepLinkConsumptionGate.shouldHandleReadyProtocolUrl(protocolUrl)) {
    handleDeepLink(protocolUrl, logger, {
      confirmationCopy: resolveExternalWorkspaceConfirmationCopy(),
      resolveApplicationWindow: () => getMainApplicationWindows()[0] ?? null,
    });
  }
});

app.on("browser-window-created", (_, win) => {
  const windowWebContentsId = win.webContents.id;
  win.on("closed", () => {
    browserScreenshotSurfaceCoordinator.handleWindowDestroyed(win.id);
    browserGuestManager.closeWindow(win.id);
    windowWorkspaceMap.delete(win.id);
    if (windowUnreadCountMap.delete(win.id)) {
      syncApplicationUnreadBadge(windowUnreadCountMap);
    }
    // Electron 进入 closed 回调时，win.webContents 可能已经被销毁。
    // 之前这里现取 win.webContents.id，会在关窗收尾阶段抛出 "Object has been destroyed"。
    clearDeepLinkRoutesForWindow(windowWebContentsId);
    // 录制中关窗/崩溃时 renderer 不会发复位 IPC，这里按发起 webContents 复位录制态，
    // 防止菜单 accelerator 被永久摘除。
    resetShortcutRecordingForWebContents(windowWebContentsId);
  });
  // 渲染进程崩溃但窗口存活时 closed 不会触发，崩溃路径同样按 owner 复位
  // （owner 不匹配时天然幂等）。
  win.webContents.on("render-process-gone", () => {
    resetShortcutRecordingForWebContents(windowWebContentsId);
  });
});
app.on("window-all-closed", () => {
  // 等同步 closed 监听完成摘窗，以及崩溃恢复登记重开意图，不用超时猜窗口状态。
  queueMicrotask(maybeQuitAfterLastWindowClosed);
});
app.on("before-quit", (event) => {
  // 托盘退出或系统菜单显式退出仍走应用级确认。普通关窗本身不触发此路径。
  if (appQuitPreparationInFlight) {
    event.preventDefault();
    return;
  }
  if (
    !forceQuitRef.current &&
    (quitConfirmationOpen || shouldConfirmAppQuit()) &&
    !confirmAppQuit()
  ) {
    event.preventDefault();
    // 托盘退出等显式退出如果被确认框取消，不能继续保留 explicitQuit。
    // 否则用户下一次点 Windows 关闭按钮会绕过“隐藏到托盘”设置，误触发完整退出路径。
    explicitQuitRef.current = false;
    return;
  }

  if (!hasPreparedAppQuit) {
    localMediaPreviewPathRegistry.clear();
    event.preventDefault();
    void prepareAppQuit("app-before-quit").finally(() => {
      const remainingWindows = getApplicationWindowsExcludingCuaIndicator();
      logger.info(
        `[app-quit] preparation finished, resuming quit with windows=${remainingWindows.length}`,
      );
      // ChromeDriver 关闭最后一个 renderer 后才触发 app.quit 时，
      // 第一次 before-quit 会被异步 host 清理拦截；清理完成时窗口可能仍处于
      // closing 状态，此时重入 app.quit 会被 Electron 忽略，ChromeDriver 会等待
      // 约 70 秒。这里把最后一次退出绑定到真实 closed 事件，不依赖超时猜测。
      if (remainingWindows.length === 0) {
        exitPreparedApp("no-windows-after-preparation");
        return;
      }

      let exitRequested = false;
      const exitAfterLastWindowClosed = () => {
        if (exitRequested || getApplicationWindowsExcludingCuaIndicator().length > 0) {
          return;
        }
        exitRequested = true;
        logger.info("[app-quit] all windows closed after preparation, exiting app");
        exitPreparedApp("all-windows-closed-after-preparation");
      };
      for (const win of remainingWindows) {
        win.once("closed", exitAfterLastWindowClosed);
      }
      app.quit();
    });
  }
});
app.on("activate", () => {
  void primaryWindowCoordinator.ensurePrimaryWindow("app-activate");
});

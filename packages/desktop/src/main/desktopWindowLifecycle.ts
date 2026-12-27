import { getDatabaseStartupPortPayload } from "./databaseStartupRelay.js";
import { randomUUID } from "node:crypto";
import { release as readPlatformRelease } from "node:os";
import { app, BrowserWindow, dialog, MessageChannelMain, nativeImage } from "electron";
import type { UtilityProcess as ElectronUtilityProcess } from "electron";
import { HostMessageTypes, InternalChannels, PlatformChannels, type Locale } from "@zcode/shared";
import { TID_V4_COMPOSER_INPUT } from "@zcode/shared/test-ids";
import { createBrowserWindow } from "./desktopWindowChrome.js";
import { bindHostProcessRenderer, type HostInitMessage, type WindowBootstrapOptions } from "./desktopHostProcess.js";
import type { StartupWorkspaceWarmupTarget } from "./startupWorkspace.js";
import type { RemoteAssetDirs } from "./desktopRuntimeEnv.js";
import { markStartupStage } from "./startupStageMetrics.js";

import { supportsNativeWindowsRoundedCorners } from "./desktopWindowChromeState.js";
import {
  createWindowsTaskbarOverlayApplier,
  maxWindowUnreadCounts,
  parseWindowUnreadCount,
  renderTaskbarStatusDotPixels,
  syncUnreadBadgeForPlatform,
} from "./unreadBadge.js";
import { attachDesktopWindowSizePersistence, type DesktopWindowSize } from "./desktopWindowSize.js";
import {
  registerMainApplicationWindow,
  unregisterMainApplicationWindow,
} from "./resourceManagerWindow.js";

const DEFAULT_RUNTIME_PROCESS_ENV_WAIT_TIMEOUT_MS = 4_500;

/** 一次性 DOM 探针的最长等待；超时只丢一段指标，不影响窗口。 */
const INPUT_READY_PROBE_TIMEOUT_MS = 15_000;

/**
 * 启动阶段埋点第 4 段（can-input）：主窗口 composer 输入框真正挂载。
 *
 * 为什么不从 renderer 上报：这个事实只有 DOM 知道，而 desktop renderer 归另一条改动线。
 * 这里用一次性 MutationObserver 探针，命中即断开；探针失败/超时静默放弃，
 * 不重试、不轮询、不产生常驻监听。
 */
async function probeComposerInputReady(win: BrowserWindow): Promise<void> {
  if (win.isDestroyed() || win.webContents.isDestroyed()) {
    return;
  }
  // 选择器直接用 shared test-ids，避免主进程和 UI 各写一份字符串后漂移。
  const selector = JSON.stringify(`[data-testid="${TID_V4_COMPOSER_INPUT}"]`);
  try {
    const hit = await win.webContents.executeJavaScript(
      `new Promise((resolve) => {
        const selector = ${selector};
        if (document.querySelector(selector)) { resolve(true); return; }
        const timer = setTimeout(() => {
          observer.disconnect();
          resolve(false);
        }, ${INPUT_READY_PROBE_TIMEOUT_MS});
        const observer = new MutationObserver(() => {
          if (!document.querySelector(selector)) return;
          clearTimeout(timer);
          observer.disconnect();
          resolve(true);
        });
        observer.observe(document.documentElement, { childList: true, subtree: true });
      })`,
    );
    if (hit === true) {
      markStartupStage("inputReady");
    }
  } catch {
    // 窗口在探针执行期间被销毁、或 renderer 处于不可执行状态：忽略，不做第二套兜底。
  }
}

/** 首次连接、reload 与重挂共用一个入口。撤销句柄只指向本次物理端口，不能按窗口释放后继。 */
function attachLocalServicePort(
  win: BrowserWindow,
  child: ElectronUtilityProcess,
  isCurrent: () => boolean,
  logger: { warn: (...args: unknown[]) => void },
): (() => void) | undefined {
  const startupPayload = getDatabaseStartupPortPayload(child, win);
  if (!startupPayload) throw new Error("Host startup binding is unavailable");
  const attachmentId = randomUUID();
  const { port1, port2 } = new MessageChannelMain();
  let transferred = false;
  let delivered = false;
  let revoked = false;
  let unbindRenderer: (() => void) | undefined;
  const close = (port: typeof port1) => {
    try {
      port.close();
    } catch (error) {
      logger.warn("[desktop-window] failed to close undelivered service port", error);
    }
  };
  const detach = () => {
    if (revoked) return;
    revoked = true;
    unbindRenderer?.();
    try {
      child.postMessage({ type: HostMessageTypes.DetachServicePort, attachmentId });
    } catch (error) {
      // Host 可能先退出；旧端口的收尾不能阻塞下一代连接或者关窗回收。
      logger.warn("[desktop-window] failed to detach local service port", error);
    }
  };
  try {
    child.postMessage(
      {
        type: HostMessageTypes.AttachServicePort,
        requestId: randomUUID(),
        attachmentId,
        clientMode: "desktop-continuous",
        scope: { kind: "local" },
      },
      [port2],
    );
    transferred = true;
    // 两次 postMessage 均可同步重入。只给实际收到端口的那一代页面开放原生能力。
    if (!isCurrent()) return;
    win.webContents.postMessage(InternalChannels.ServicePort, startupPayload, [port1]);
    delivered = true;
    if (!isCurrent()) return;
    unbindRenderer = bindHostProcessRenderer(child, win);
    if (!unbindRenderer) throw new Error("Host renderer binding is unavailable");
    return detach;
  } finally {
    // 即使发送时抛错也不推断对端一定未收到；按本次唯一 ID 幂等撤销，绝不结束 Host。
    if (!unbindRenderer) detach();
    if (!transferred) close(port2);
    if (!delivered) close(port1);
  }
}

// Electron 事件持有窗口实例；按数字 ID 清理共享资源前必须确认该实例仍是登记者。
const windowInstances = new Map<number, BrowserWindow>();

export function createWindow(options: {
  iconPath: string;
  preloadPath: string;
  logger: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
  forceQuitRef: { current: boolean };
  handleBeforeClose?: (win: BrowserWindow, label: string) => boolean;
  windowHostProcessMap: Map<number, ElectronUtilityProcess>;
  spawnHostProcess: (
    win: BrowserWindow,
    label: string,
    // Main 在包装层统一注入 zcodeBuiltinProviderConfigFilePath（Electron 安装布局只有 Main 知道），
    // 窗口生命周期只负责组装其余 InitLocal 字段。
    initMessage: Omit<HostInitMessage, "zcodeBuiltinProviderConfigFilePath">,
  ) => ElectronUtilityProcess;
  /** 窗口只释放观察者；Host 保活、握手与回收均由 Main 的进程监管路径裁决。 */
  onHostWindowClosed: (child: ElectronUtilityProcess, windowId: number, label: string) => void;
  disposeRemoteWorkspaceSessionsForWindow: (windowId: number, reason: string) => void;
  reattachRemoteWorkspaceSessionsForWindow: (win: BrowserWindow, reason: string) => void;
  bootstrap?: WindowBootstrapOptions;
  agentWarmupTargets?: readonly StartupWorkspaceWarmupTarget[];
  agentSpawnFallbackCwd: string;
  deviceMid: string;
  remoteAssets?: RemoteAssetDirs;
  initialDesktopZoomLevel?: number;
  initialWindowSize?: DesktopWindowSize;
  currentApplicationLocale?: () => Locale;
  /** Main 持有的 Agent 回复语言（null 为未设置）；spawn 时随 InitLocal 下发。必填：漏接会让冷恢复误发清除公告。 */
  currentReplyLanguage: () => string | null;
  persistWindowSize?: (state: DesktopWindowSize) => Promise<void>;
  /** 只有冷建才需要环境采集。重绑不启动第二份登录 shell，也不重新预热原 Agent。 */
  prepareRuntimeProcessEnv: () => {
    patchPromise: Promise<Record<string, string>>;
    fallbackPatch: Record<string, string>;
  };
  /** 仅供启动门禁和测试注入；超过该时间必须 fail-open 创建 Local Host。 */
  runtimeProcessEnvWaitTimeoutMs?: number;
  /** Local Host map insertion completed; presentation facts can now be replayed safely. */
  onHostProcessReady?: (windowKey: number) => void;
  onRendererReady?: (windowKey: number) => void;
  onRendererDetached?: (windowKey: number) => void;
  /** Main 同步提交物理窗口绑定与 owner/lease 路由；成功返回后这里只发布窗口映射、补挂端口。 */
  tryAdoptRetainedHostForWindow: (
    win: BrowserWindow,
    windowId: number,
    label: string,
  ) => ElectronUtilityProcess | undefined;
  resolveBrowserViewOwner?: Parameters<typeof createBrowserWindow>[0]["resolveBrowserViewOwner"];
}) {
  const win = createBrowserWindow({
    iconPath: options.iconPath,
    preloadPath: options.preloadPath,
    bootstrap: {
      restoreSession: options.bootstrap?.restoreSession ?? true,
      supportsSettings: options.bootstrap?.supportsSettings ?? true,
      initialWorkspacePath: options.bootstrap?.initialWorkspacePath,
      initialWorkspacePurpose: options.bootstrap?.initialWorkspacePurpose,
      unavailableWorkspacePath: options.bootstrap?.unavailableWorkspacePath,
    },
    logger: options.logger,
    deviceMid: options.deviceMid,
    initialDesktopZoomLevel: options.initialDesktopZoomLevel,
    initialWindowSize: options.initialWindowSize,
    currentApplicationLocale: options.currentApplicationLocale,
    resolveBrowserViewOwner: options.resolveBrowserViewOwner,
  });
  const label = `local-${win.webContents.id}`;

  if (options.persistWindowSize) {
    attachDesktopWindowSizePersistence(win, options.persistWindowSize, (error) => {
      options.logger.warn("[desktop-window] failed to persist main window size", error);
    });
  }

  if (options.handleBeforeClose) {
    win.on("close", (event) => {
      if (options.handleBeforeClose?.(win, label)) {
        event.preventDefault();
      }
    });
  }

  const wcId = win.webContents.id;
  // 启动阶段埋点第 3 段（first frame）：首帧可显示，与“页面加载完”是两个不同的事实，
  // 谁先到算谁；记录器只认首次，多窗口/reload 不会重复计数。
  win.once("ready-to-show", () => {
    markStartupStage("firstFrame");
  });
  win.webContents.once("did-finish-load", () => {
    // ready-to-show 在个别平台/远程会话下可能不触发，加载完成时补一次；已被第 3 段占用时自动忽略。
    markStartupStage("firstFrame");
    void probeComposerInputReady(win);
  });
  // 资源遥测据此把主窗口 renderer 归 renderer_main；辅助窗口与 DevTools 归 chromium_other。
  windowInstances.set(wcId, win);
  registerMainApplicationWindow(wcId);
  // 宿主启动与页面加载并行。只有进程退出才需要重新解析宿主；刷新只替换观察端口。
  let closed = false;
  let preparing = false;
  let watchedHost: { child: ElectronUtilityProcess; onExit: () => void } | undefined;
  // webContents.id 跨 reload 不变。用文档实例隔离端口与异步回调，不把它当作 Host 的代际。
  let renderer: { detachPort?: () => void; attempted?: boolean } | undefined;
  let cancelRuntimeProcessEnvWait: (() => void) | undefined;
  const unavailable = () =>
    closed || windowInstances.get(wcId) !== win || options.forceQuitRef.current ||
    win.isDestroyed() || win.webContents.isDestroyed();

  function unwatchHost(): void {
    if (!watchedHost) return;
    watchedHost.child.removeListener("exit", watchedHost.onExit);
    watchedHost = undefined;
  }

  function watchHost(child: ElectronUtilityProcess): void {
    if (watchedHost?.child === child) return;
    unwatchHost();
    const onExit = () => {
      if (watchedHost?.onExit !== onExit) return;
      watchedHost = undefined;
      const mapped = options.windowHostProcessMap.get(wcId);
      if (unavailable() || (mapped && mapped !== child)) return;
      if (mapped === child) options.windowHostProcessMap.delete(wcId);
      const page = renderer;
      if (!page) return;
      // 已挂载业务根不接收第二个本地端口。等本轮 exit 的 Hub 清账完成，由用户重载
      // 原页面再解析宿主；不向已退出的 child 发 Detach，也不自动重放业务命令。
      delete page.detachPort;
      queueMicrotask(() => {
        if (renderer !== page || unavailable() || options.windowHostProcessMap.has(wcId)) return;
        void reportConnectionFailure(new Error("Local service process exited"));
      });
    };
    watchedHost = { child, onExit };
    child.once("exit", onExit);
  }

  function detachRenderer(): void {
    const previous = renderer;
    renderer = undefined;
    previous?.detachPort?.();
    if (!previous || closed || renderer || windowInstances.get(wcId) !== win) return;
    try {
      options.onRendererDetached?.(wcId);
    } catch (error) {
      options.logger.warn(`[createWindow] renderer focus release failed (${label})`, error);
    }
  }

  async function reportConnectionFailure(error: unknown): Promise<void> {
    options.logger.warn(`[createWindow] local service connection failed (${label})`, error);
    const page = renderer;
    const child = options.windowHostProcessMap.get(wcId);
    if (!page || unavailable() || win.webContents.isCrashed()) return;
    // 投递失败不是进程退出。等待用户选择期间页面可能已自行恢复，旧响应不得再刷新后继。
    const isZh = options.currentApplicationLocale?.() === "zh-CN";
    try {
      const choice = await dialog.showMessageBox(win, {
        type: "warning",
        message: isZh ? "无法重新连接本机服务" : "Could not reconnect to the local service",
        detail: isZh
          ? "请重新加载窗口。此操作不会停止后台任务。"
          : "Reload the window to retry without stopping background work.",
        buttons: isZh ? ["重新加载", "稍后"] : ["Reload", "Later"],
        cancelId: 1,
      });
      if (
        choice.response === 0 && !unavailable() && renderer === page && !page.detachPort &&
        options.windowHostProcessMap.get(wcId) === child && !win.webContents.isCrashed() &&
        !win.webContents.isLoadingMainFrame()
      ) win.reload();
    } catch (dialogError) {
      options.logger.warn(`[createWindow] local service recovery failed (${label})`, dialogError);
    }
  }

  function connectRenderer(child: ElectronUtilityProcess): void {
    const page = renderer;
    if (!page || page.attempted) return;
    const isCurrent = () =>
      renderer === page && !unavailable() && !win.webContents.isCrashed() &&
      watchedHost?.child === child && options.windowHostProcessMap.get(wcId) === child;
    if (!isCurrent()) return;
    page.attempted = true;
    try {
      const detach = attachLocalServicePort(win, child, isCurrent, options.logger);
      if (!detach) return;
      if (!isCurrent()) {
        detach();
        return;
      }
      page.detachPort = detach;
    } catch (error) {
      if (isCurrent()) void reportConnectionFailure(error);
      else options.logger.warn(`[createWindow] discarded stale service port (${label})`, error);
      return;
    }
    options.logger.info(`[createWindow] attached to local service (${label}), pid=${child.pid}`);
    try {
      options.onRendererReady?.(wcId);
    } catch (error) {
      options.logger.warn(`[createWindow] renderer focus refresh failed (${label})`, error);
    }
    if (!isCurrent()) return;
    try {
      options.reattachRemoteWorkspaceSessionsForWindow(win, `${label}:renderer-ready`);
    } catch (error) {
      // 远端观察者有自己的重挂路径，不能因此回滚已连通的本地端口或重建执行者。
      options.logger.warn(`[createWindow] remote renderer reattach failed (${label})`, error);
    }
  }

  function prepareLocalService(runtimeProcessEnvPatch?: Record<string, string>): void {
    if (unavailable() || renderer?.attempted) return;
    // 原生操作同步重入 dom-ready 时，先让本轮完成发布或撤销，不能并发占用同一个窗口号。
    if (preparing) {
      queueMicrotask(() => prepareLocalService(runtimeProcessEnvPatch));
      return;
    }
    preparing = true;
    try {
      resolveLocalService(runtimeProcessEnvPatch);
    } finally {
      preparing = false;
    }
  }

  function resolveLocalService(runtimeProcessEnvPatch?: Record<string, string>): void {
    // 等待环境期间其他窗口可能关掉了。每次分配前重新裁决，不能用等待开始时的旧快照 fork。
    const existing = options.windowHostProcessMap.get(wcId);
    if (existing) {
      cancelRuntimeProcessEnvWait?.();
      if (!getDatabaseStartupPortPayload(existing, win)) {
        void reportConnectionFailure(new Error("Local service belongs to another window"));
        return;
      }
      watchHost(existing);
      connectRenderer(existing);
      return;
    }
    let child: ElectronUtilityProcess;
    try {
      const retained = options.tryAdoptRetainedHostForWindow(win, wcId, label);
      if (retained) {
        // 重挂已撤销空闲探测；旧预热回调不能再重试投递，或在该 child 退出后意外冷建。
        cancelRuntimeProcessEnvWait?.();
        child = retained;
      } else {
        // 撤销保留探测、重挂失败等同步回调也可能触发关窗或发布其它绑定。
        if (unavailable()) return;
        if (options.windowHostProcessMap.has(wcId)) {
          queueMicrotask(prepareLocalService);
          return;
        }
        if (!runtimeProcessEnvPatch) {
          waitForRuntimeProcessEnv();
          return;
        }
        const target = options.agentWarmupTargets?.[0];
        child = options.spawnHostProcess(win, label, {
          type: HostMessageTypes.InitLocal,
          deviceMid: options.deviceMid,
          workspacePath: target?.workspacePath,
          workspaceIdentity: target?.workspaceIdentity,
          ...(options.agentWarmupTargets?.length
            ? { agentWarmupTargets: [...options.agentWarmupTargets] }
            : {}),
          runtimeProcessEnvPatch,
          agentSpawnFallbackCwd: options.agentSpawnFallbackCwd,
          remoteAssets: options.remoteAssets,
          ...(options.currentApplicationLocale ? { locale: options.currentApplicationLocale() } : {}),
          replyLanguage: options.currentReplyLanguage(),
        });
      }
    } catch (error) {
      void reportConnectionFailure(error);
      return;
    }
    const mapped = options.windowHostProcessMap.get(wcId);
    if (unavailable() || (mapped && mapped !== child)) {
      // 原生调用同步重入 closed 时，刚完成绑定的 child 还未发布，也必须交回同一保留裁决。
      options.onHostWindowClosed(child, wcId, label);
      return;
    }
    if (!getDatabaseStartupPortPayload(child, win)) {
      // 重挂提交后的通知也可能与真实 exit 交错，不能将退场的 child 写回窗口映射。
      void reportConnectionFailure(new Error("Local service exited during window registration"));
      return;
    }
    options.windowHostProcessMap.set(wcId, child);
    watchHost(child);
    try {
      options.onHostProcessReady?.(wcId);
    } catch (error) {
      options.logger.warn(`[createWindow] host ready notification failed (${label})`, error);
    }
    connectRenderer(child);
  }

  function waitForRuntimeProcessEnv(): void {
    // 同一窗口连续 reload 共享同一次准备；完成时只连接届时已经 ready 的页面。
    if (cancelRuntimeProcessEnvWait) return;
    const { patchPromise, fallbackPatch } = options.prepareRuntimeProcessEnv();
    const waitTimeoutMs =
      options.runtimeProcessEnvWaitTimeoutMs ?? DEFAULT_RUNTIME_PROCESS_ENV_WAIT_TIMEOUT_MS;
    const cancel = () => {
      clearTimeout(timeout);
      if (cancelRuntimeProcessEnvWait === cancel) cancelRuntimeProcessEnvWait = undefined;
    };
    const finish = (patch: Record<string, string>) => {
      if (cancelRuntimeProcessEnvWait !== cancel) return;
      cancel();
      prepareLocalService(patch);
    };
    const timeout = setTimeout(() => {
      options.logger.warn(`[createWindow] runtime env prewarm exceeded ${waitTimeoutMs}ms (${label})`);
      finish(fallbackPatch);
    }, waitTimeoutMs);
    cancelRuntimeProcessEnvWait = cancel;
    void patchPromise.then(finish, (error) => {
      if (cancelRuntimeProcessEnvWait !== cancel) return;
      options.logger.warn(`[createWindow] runtime env prewarm failed (${label})`, error);
      finish(fallbackPatch);
    });
  }

  // 等待同步窗口注册结束即可启动服务，不把 Renderer 的 DOM 事件当作执行进程的启动信号。
  queueMicrotask(prepareLocalService);
  // did-start-navigation 也包含被导航守卫拦截的外链；只有主文档提交才真正换页。
  // 此时先失效旧页，防止环境准备恰好在提交与 dom-ready 之间完成并提前投递端口。
  win.webContents.on("did-navigate", detachRenderer);
  win.webContents.on("render-process-gone", detachRenderer);
  win.webContents.once("destroyed", detachRenderer);
  if (process.platform === "win32") {
    // 隐藏到托盘后页面可能自行刷新。只在初次加载且用户未隐藏/最小化时聚焦。
    win.webContents.once("dom-ready", () => {
      if (!unavailable() && win.isVisible() && !win.isMinimized()) win.focus();
    });
  }
  win.webContents.on("dom-ready", () => {
    if (unavailable() || win.webContents.isCrashed() || renderer) return;
    renderer = {};
    prepareLocalService();
  });

  win.once("closed", () => {
    closed = true;
    const child = watchedHost?.child;
    unwatchHost();
    cancelRuntimeProcessEnvWait?.();
    detachRenderer();
    if (windowInstances.get(wcId) !== win) return;
    windowInstances.delete(wcId);
    unregisterMainApplicationWindow(wcId);
    // 同号后继可能已换了 child；旧窗连远端会话也不能按 ID 一并清除。
    const mapped = options.windowHostProcessMap.get(wcId);
    if (mapped && mapped !== child) return;
    try {
      options.disposeRemoteWorkspaceSessionsForWindow(wcId, `${label}:window-closed`);
    } catch (error) {
      options.logger.warn(`[createWindow] remote renderer cleanup failed (${label})`, error);
    }
    // 即使投递表已被先行摘掉，已登记的进程仍须结算。Main/Hub 用 child 比对实际归属。
    if (!child || windowInstances.has(wcId)) return;
    try {
      options.onHostWindowClosed(child, wcId, label);
    } finally {
      if (!windowInstances.has(wcId) && options.windowHostProcessMap.get(wcId) === child) {
        options.windowHostProcessMap.delete(wcId);
      }
    }
  });

  return win;
}

export function focusWorkspaceInExistingWindow(
  path: string,
  windowWorkspaceMap: Map<number, Set<string>>,
  options?: { skipWindowId?: number },
): { activated: boolean; winId?: number } {
  for (const [winId, pathSet] of windowWorkspaceMap) {
    if (options?.skipWindowId === winId) {
      continue;
    }
    if (!pathSet.has(path)) {
      continue;
    }

    const existingWin = BrowserWindow.fromId(winId);
    if (existingWin && !existingWin.isDestroyed() && !existingWin.webContents.isDestroyed() &&
        windowInstances.get(existingWin.webContents.id) === existingWin) {
      // Workspace 表比原生窗口更晚清理，不能凭复用的窗口号把路径发给辅助页或崩溃页。
      if (existingWin.webContents.isCrashed()) continue;
      if (existingWin.isMinimized()) {
        existingWin.restore();
      }
      existingWin.focus();
      existingWin.webContents.send(PlatformChannels.FocusTab, path);
      return { activated: true, winId };
    }

    windowWorkspaceMap.delete(winId);
  }

  return { activated: false };
}

// Windows 任务栏 overlay 的 electron 侧装配：像素渲染在 unreadBadge.ts（纯逻辑，可单测），
// 这里只负责 BrowserWindow 枚举与 nativeImage 构造。spec 见 docs/desktop/windows-taskbar-unread-badge.md
const windowsTaskbarOverlayLayout = supportsNativeWindowsRoundedCorners(
  process.platform,
  readPlatformRelease(),
)
  ? "windows-11"
  : "windows-10";

const applyWindowsTaskbarOverlay = createWindowsTaskbarOverlayApplier({
  getAllWindows: () => BrowserWindow.getAllWindows(),
  // Windows 固定把 overlay 显示为 16×16。直接传硬边 32px 圆再让 Shell 缩放会发糊、
  // 边缘像缺口；这里提供原生 1x(16px) + 2x(32px) 纯红抗锯齿表示。
  // label 只用于无障碍 description，屏幕阅读器仍播报具体数量。
  createBadgeImage: () => {
    const image = nativeImage.createEmpty();
    image.addRepresentation({
      scaleFactor: 1,
      width: 16,
      height: 16,
      buffer: Buffer.from(renderTaskbarStatusDotPixels(1, windowsTaskbarOverlayLayout)),
    });
    image.addRepresentation({
      scaleFactor: 2,
      width: 32,
      height: 32,
      buffer: Buffer.from(renderTaskbarStatusDotPixels(2, windowsTaskbarOverlayLayout)),
    });
    return image;
  },
});

export function syncApplicationUnreadBadge(windowUnreadCountMap: Map<number, number>) {
  const totalUnreadCount = maxWindowUnreadCounts(windowUnreadCountMap);
  syncUnreadBadgeForPlatform({
    platform: process.platform,
    totalUnreadCount,
    setBadgeCount: (count) => {
      app.setBadgeCount(count);
    },
    applyOverlay: applyWindowsTaskbarOverlay,
  });
}

export function handleWindowUnreadCountSync(
  win: BrowserWindow | null,
  payload: unknown,
  windowUnreadCountMap: Map<number, number>,
  logger: { warn: (...args: unknown[]) => void },
) {
  const unreadCount = parseWindowUnreadCount(payload);
  if (unreadCount == null) {
    logger.warn("[sync-window-unread-count] invalid payload:", payload);
    return false;
  }

  if (!win) {
    return false;
  }

  if (unreadCount === 0) {
    windowUnreadCountMap.delete(win.id);
  } else {
    windowUnreadCountMap.set(win.id, unreadCount);
  }
  syncApplicationUnreadBadge(windowUnreadCountMap);
  return true;
}

export function handleDesktopWindowCloseRequest(options: {
  platform: NodeJS.Platform;
  forceQuit: boolean;
  explicitQuitRequested?: boolean;
  closeToTray?: boolean;
  /** 托盘实际创建成功才允许隐藏；没有可用托盘时真正关窗。 */
  closeToTraySupported?: boolean;
  label: string;
  logger: { info: (...args: unknown[]) => void };
  /**
   * 只关窗口（不退出应用）时的确认：该窗口的 Host 有关闭后无法恢复的事项时返回用户的选择，
   * 没有这类事项时直接返回 true（docs/git/worktree.md §3.9）。缺省视为无需确认。
   */
  confirmWindowClose?: () => boolean;
  hideWindow: () => void;
}) {
  if (options.forceQuit || options.explicitQuitRequested) return false;
  if (options.platform === "win32" && options.closeToTraySupported && options.closeToTray) {
    options.logger.info(`[createWindow] window close hidden to tray (${options.label})`);
    options.hideWindow();
    return true;
  }

  // 最后一个窗口也只是观察者。提前 app.quit 会跳过 closed 的空闲握手并强杀仍工作的 Host。
  if (options.confirmWindowClose && !options.confirmWindowClose()) {
    options.logger.info(`[createWindow] window close canceled by user (${options.label})`);
    return true;
  }
  return false;
}

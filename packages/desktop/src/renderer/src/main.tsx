/* eslint-disable max-lines -- Desktop renderer bridge 聚合平台、远端 attachment 与启动编排契约。 */
import { DatabaseStartupAdmission } from "./databaseStartupAdmission.js";
import { createRoot } from "react-dom/client";
import { useEffect } from "react";
import {
  AppErrorBoundary,
  Root,
  GlobalDatabaseStartupLoading,
  ZCodeIntlProvider,
  getRemoteWorkspaceSession,
  registerBaseWorkspaceServices,
  useRemoteWorkspaceSessionStore,
  registerRemoteWorkspaceSession,
  unregisterRemoteWorkspaceSession,
  createRemoteWorkspaceDisconnectedError,
  playTaskNotificationSound,
  setStreamClientId,
} from "@zcode/ui";
import "@zcode/ui/styles.css";
import { createMessagePortServiceConnection } from "@zcode/client";
import {
  InternalChannels,
  DesktopCommandIds,
  databaseStartupPortPayloadSchema,
  databaseStartupStateSchema,
  type DatabaseStartupControl,
  parseLaunchMarks,
  LAUNCH_MARKS_QUERY_KEY,
  type LaunchMarks,
  DEFAULT_LOCALE,
  isLocale,
} from "@zcode/shared";
import type { Locale } from "@zcode/shared";
import type { IServiceAccessor } from "@zcode/services";
import { createDesktopPlatform } from "./desktopPlatform.js";
import {
  startPerformanceTimelineCleanup,
  startRendererPerformance,
} from "./performanceTimelineCleanup.js";
import { buildRemoteWorkspaceSessionServicesForRegistration } from "./remoteWorkspaceSessionServices.js";
import { handleSourceSettingsServicePortMessage } from "./sourceSettingsServicePortBridge.js";
import {
  notifyRemoteWorkspaceServicePortReady,
  parseRemoteWorkspaceServicePortMessage,
  parseRemoteWorkspaceServicePortReleasedMessage,
  type RemoteWorkspaceServicePortRegistration,
} from "./remoteWorkspaceServicePortBridge.js";

type DesktopRendererImportMetaEnv = {
  VITE_ZCODE_E2E_STORE_BRIDGE?: string;
};

// T4 先于观测器安装。热更新仍属于同一文档，不能改写首次执行和首次 commit 的时间。
const rendererStart = performance.now();
const rendererInstalled = Symbol.for("zcode.desktop.renderer.installed");
const startupWindow = window as Window & {
  [rendererInstalled]?: { performance: ReturnType<typeof startRendererPerformance> };
  __ZCODE_RENDERER_START__?: number;
  __ZCODE_LAUNCH_MARKS__?: (LaunchMarks & { initialWindow: boolean }) | null;
  __ZCODE_REACT_COMMIT_AT__?: number;
};
const rendererStartedAt = (startupWindow.__ZCODE_RENDERER_START__ ??= Date.now());
const launchQuery = new URLSearchParams(window.location.search);
// reload 沿用旧 loadURL query；旧文档的 T0–T3 不能用来计算本次启动。
if (startupWindow.__ZCODE_LAUNCH_MARKS__ === undefined) {
  const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  const raw = navigation?.type === "navigate" ? launchQuery.get(LAUNCH_MARKS_QUERY_KEY) : null;
  const marks = parseLaunchMarks(raw);
  // 共享解析器只返回校验过的四个时刻；额外只取 Main 明示的首载布尔值，不展开 URL 内容。
  startupWindow.__ZCODE_LAUNCH_MARKS__ = marks && raw
    ? Object.freeze({ ...marks, initialWindow: JSON.parse(raw).initialWindow === true })
    : null;
}
// 热替换后的通知组件也要指向原观测器，但不得重建根或再次消费同一 MessagePort。
const installed = startupWindow[rendererInstalled];
const appRoot = installed ? undefined : createRoot(document.getElementById("root")!);
const rendererPerformance = installed
  ? installed.performance
  : startRendererPerformance(startupWindow.__ZCODE_LAUNCH_MARKS__, rendererStartedAt, rendererStart, launchQuery);

function registerE2EStoreBridgesIfEnabled() {
  const env = ((import.meta as ImportMeta & { env?: DesktopRendererImportMetaEnv }).env ??
    {}) as DesktopRendererImportMetaEnv;
  if (env.VITE_ZCODE_E2E_STORE_BRIDGE !== "1") {
    return;
  }

  void import("@zcode/ui/e2e-store-bridge").then(({ registerE2EStoreBridges }) => {
    registerE2EStoreBridges();
  });
}

// 初始化主题：默认 Zai dark，后续由 useTheme hook 接管；热替换不能覆盖运行中的主题。
if (appRoot) {
  const saved = localStorage.getItem("zcode-theme") || "zai-dark";
  const resolved =
    saved === "system"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light"
      : saved === "dark" || saved === "zai-dark"
        ? "dark"
        : "light";
  const appliedTheme =
    saved === "system"
      ? resolved === "dark"
        ? "zai-dark"
        : "zai-light"
      : saved === "dark"
        ? "zai-dark"
        : saved === "light"
          ? "zai-light"
          : saved;
  if (resolved === "dark") document.documentElement.classList.add("dark");
  document.documentElement.classList.toggle("theme-zai-light", appliedTheme === "zai-light");
  document.documentElement.classList.toggle("theme-zai-dark", appliedTheme === "zai-dark");
}

const isWindowsDesktop = navigator.userAgent.includes("Windows");
const isMacDesktop = navigator.userAgent.includes("Macintosh");
// Windows 的原生 titleBarOverlay 与 renderer 共用右上角，深层浮层拿不到
// Root 的 isWindowsDesktop prop 时会把关闭按钮放进原生窗控命中区。
document.documentElement.classList.toggle("platform-windows-desktop", isWindowsDesktop);
const isLocalDevelopmentRuntime =
  (
    globalThis as typeof globalThis & {
      __ZCODE_LOCAL_DEVELOPMENT_RUNTIME__?: boolean;
    }
  ).__ZCODE_LOCAL_DEVELOPMENT_RUNTIME__ === true;

function readBooleanFlag(name: string, defaultValue: boolean): boolean {
  const value = launchQuery.get(name);
  if (value == null) return defaultValue;
  return value !== "false" && value !== "0";
}

function readStringFlag(name: string): string | undefined {
  const value = launchQuery.get(name);
  return value == null || value.trim() === "" ? undefined : value;
}

const restoreSession = readBooleanFlag("restoreSession", true);
const supportsSettings = readBooleanFlag("supportsSettings", true);
const initialWorkspaceAbsPath = readStringFlag("initialWorkspacePath");
const initialWorkspacePurpose = readStringFlag("initialWorkspacePurpose");
const unavailableWorkspacePath = readStringFlag("unavailableWorkspacePath");
const initialLocaleFlag = readStringFlag("locale");
const initialLocale: Locale = isLocale(initialLocaleFlag) ? initialLocaleFlag : DEFAULT_LOCALE;
let baseServicesForRemoteSessions: IServiceAccessor | null = null;
// Main 同一 session 只有最后一代候选可被确认；本地准入前不为已替换的端口创建 SDK 和代理。
const pendingRemoteWorkspaceServicePorts = new Map<string, RemoteWorkspaceServicePortRegistration>();
function forgetPendingRemote(entry: RemoteWorkspaceServicePortRegistration): void {
  if (pendingRemoteWorkspaceServicePorts.get(entry.sessionId) !== entry) return;
  pendingRemoteWorkspaceServicePorts.delete(entry.sessionId);
  entry.port.removeEventListener("close", onPendingRemoteClosed);
}

function onPendingRemoteClosed(event: Event): void {
  // 候选尚未交给 SDK，Main 换绑或关闭时没有 connection 替它回收。只摘实际关闭的端口。
  for (const entry of pendingRemoteWorkspaceServicePorts.values()) {
    if (entry.port === event.currentTarget) {
      forgetPendingRemote(entry);
      return;
    }
  }
}

const remoteSessionAttachments = new WeakMap<object, { attachmentId: string; port: MessagePort }>();

const desktopPlatform = createDesktopPlatform({ isLocalDevelopmentRuntime });
const restartAfterCrash = () =>
  desktopPlatform.executeDesktopCommand(DesktopCommandIds.RestartAfterCrash);

/** preload 通过 window.postMessage 转移原生 MessagePort；本地服务必须先通过同代准入。 */
// SDK 构造与 store 通知都可同步重入。占槽不是成功；只有已提交的 base 才放行远端。
let initializingBusinessRoot = false;
let pageHidden = false;
const receivedLocalPorts = new WeakSet<MessagePort>();
let pendingLocalServicePort: MessagePort | undefined;
let firstStartupStateTimer: number | undefined;
const databaseStartupAdmission = new DatabaseStartupAdmission();
const sendStartupControl = (control: DatabaseStartupControl) =>
  window.postMessage({ type: InternalChannels.DatabaseStartupControl, control }, "*");
function renderDatabaseStartup(): void {
  appRoot?.render(
    <AppErrorBoundary
      isDesktop
      isMacDesktop={isMacDesktop}
      isWindowsDesktop={isWindowsDesktop}
      onRestart={restartAfterCrash}
    >
      <ZCodeIntlProvider
        initialLocale={initialLocaleFlag ? initialLocale : undefined}
        resolveSystemLocale={desktopPlatform.getSystemLocale}
      >
        <StartupReadyNotifier />
        <GlobalDatabaseStartupLoading
          state={databaseStartupAdmission.state}
          onRetry={() => {
            if (databaseStartupAdmission.state)
              sendStartupControl({
                action: "retry",
                attemptId: databaseStartupAdmission.state.attemptId,
              });
          }}
          onCopy={(details) => navigator.clipboard.writeText(details)}
          onExportLogs={() => desktopPlatform.exportLogs()}
          onExit={() => sendStartupControl({ action: "exit" })}
        />
      </ZCodeIntlProvider>
    </AppErrorBoundary>,
  );
}

function closePendingLocalPort(): void {
  const port = pendingLocalServicePort;
  pendingLocalServicePort = undefined;
  port?.close();
}

function enterAppIfPrepared(renderStartup = false): void {
  if (initializingBusinessRoot) return;
  while (!pageHidden && !baseServicesForRemoteSessions) {
    const port = databaseStartupAdmission.takeReadyPort();
    if (!port) {
      if (renderStartup) renderDatabaseStartup();
      return;
    }
    pendingLocalServicePort = undefined;
    initializingBusinessRoot = true;
    try {
      initializeBusinessRoot(port);
    } catch (error) {
      // 失败端口已经消费；下一轮只可能取到重入期间另行投递的同代新端口。
      renderStartup = true;
      window.reportError(error);
    } finally {
      initializingBusinessRoot = false;
    }
  }
  if (pageHidden) return;
  closePendingLocalPort();
  // 远端挂接独立于本地提交，不能因其失败再初始化一次业务根。
  flushPendingRemoteWorkspaceServicePorts();
}
function handleStartupStateTimeout(): void {
  if (databaseStartupAdmission.state) return;
  const now = Date.now();
  databaseStartupAdmission.state = {
    schemaVersion: 1,
    startupId: "unavailable",
    attemptId: "startup-channel-unavailable",
    sequence: 0,
    startedAt: rendererStartedAt,
    updatedAt: now,
    phase: "failed",
    errorCode: "startup_status_timeout",
    disk: [],
  };
  renderDatabaseStartup();
}

function registerRemoteWorkspaceServicePort(params: RemoteWorkspaceServicePortRegistration) {
  const current = getRemoteWorkspaceSession(params.sessionId);
  const attached = current && remoteSessionAttachments.get(current);
  if (attached?.attachmentId === params.attachmentId) {
    if (attached.port !== params.port) params.port.close();
    return;
  }
  if (!baseServicesForRemoteSessions) {
    // reload 时远端可先到。Main 已淘汰的候选不能在本地准入后短暂注册、触发订阅再被关闭。
    const previous = pendingRemoteWorkspaceServicePorts.get(params.sessionId);
    if (previous?.port === params.port) return;
    if (previous?.attachmentId === params.attachmentId) {
      params.port.close();
      return;
    }
    if (previous) {
      forgetPendingRemote(previous);
      previous.port.close();
    }
    pendingRemoteWorkspaceServicePorts.set(params.sessionId, params);
    params.port.addEventListener("close", onPendingRemoteClosed, { once: true });
    return;
  }

  const remoteConnection = createMessagePortServiceConnection(params.port);
  const observation = rendererPerformance?.observeConnection(remoteConnection, params.sessionId);
  const remoteServices = observation?.services ?? remoteConnection.services;
  const services = buildRemoteWorkspaceSessionServicesForRegistration({
    baseServices: baseServicesForRemoteSessions,
    remoteServices,
    targetKind: params.target.kind,
    sourceServerId: params.sourceServerId,
  });
  const session = {
    sessionId: params.sessionId,
    ...(params.sourceServerId ? { sourceServerId: params.sourceServerId } : {}),
    ...(params.workspacePath ? { workspacePath: params.workspacePath } : {}),
    ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
    ...(params.workspacePurpose ? { workspacePurpose: params.workspacePurpose } : {}),
    target: params.target,
    services,
    dispose: (reason?: Error) => {
      // 先作废观测代，再让旧端口的在途 RPC 拒绝；换绑不是新会话的失败样本。
      observation?.dispose();
      remoteConnection.dispose(reason ?? createRemoteWorkspaceDisconnectedError());
    },
  };
  remoteSessionAttachments.set(session, { attachmentId: params.attachmentId, port: params.port });
  registerRemoteWorkspaceSession(session);
  // 修复原因（2026-12-27）：登记与 ready ACK 之间可能发生页面隐藏、换绑或 SDK 关闭；未复核就 ACK 会把失效 services 交给调用方。
  const registered = getRemoteWorkspaceSession(params.sessionId);
  if (
    pageHidden ||
    registered !== session ||
    remoteConnection.state === "closing" ||
    remoteConnection.state === "closed"
  ) {
    // 修复原因（2026-12-27）：注销和替换都会由 store 释放原登记，不能再次 dispose 或摘掉后继。
    if (registered === session) unregisterRemoteWorkspaceSession(params.sessionId);
    return;
  }
  // canonical workspace bind 会换代 remote-scoped port。
  // 只有 store 已注册新 services 后才能确认 ready，bind IPC 返回后的调用方才可重新读取并使用新代 services。
  notifyRemoteWorkspaceServicePortReady(params);
}

function releaseRemoteWorkspaceServicePort(params: { attachmentId: string; sessionId: string }) {
  const pending = pendingRemoteWorkspaceServicePorts.get(params.sessionId);
  if (pending?.attachmentId === params.attachmentId) {
    forgetPendingRemote(pending);
    pending.port.close();
    return;
  }
  const session = getRemoteWorkspaceSession(params.sessionId);
  // 只释放通知所指的那次登记；同一 session 已被后续 attachment 覆盖时不受影响。
  if (session && remoteSessionAttachments.get(session)?.attachmentId === params.attachmentId) {
    unregisterRemoteWorkspaceSession(params.sessionId);
  }
}

function flushPendingRemoteWorkspaceServicePorts(): void {
  for (const entry of pendingRemoteWorkspaceServicePorts.values()) {
    forgetPendingRemote(entry);
    registerRemoteWorkspaceServicePort(entry);
  }
}

function StartupReadyNotifier({ business = false }: { business?: boolean }) {
  useEffect(() => {
    // 直接记录 effect 入口：壳的全局事件可被重复派发，且其同步监听耗时不属于 React 提交。
    rendererPerformance?.reactCommitted(business);
    if (startupWindow.__ZCODE_REACT_COMMIT_AT__ === undefined) {
      startupWindow.__ZCODE_REACT_COMMIT_AT__ = Date.now();
      window.dispatchEvent(new Event("zcode-react-startup-ready"));
    }
  }, [business]);

  return null;
}

function handleServicePortMessage(event: MessageEvent): void {
  if (event.source !== window) return;
  const data = event.data;
  if (data === InternalChannels.TaskNotificationSound) {
    void playTaskNotificationSound();
    return;
  }

  // 窗口还接收大量无关消息。先按通道分派，不让每条消息都走一遍所有端口解析器。
  switch (data?.type) {
    case InternalChannels.SourceSettingsServicePort:
      handleSourceSettingsServicePortMessage(event);
      return;
    case InternalChannels.ScopedServicePort: {
      const port = parseRemoteWorkspaceServicePortMessage(event);
      if (port) registerRemoteWorkspaceServicePort(port);
      else event.ports[0]?.close();
      return;
    }
    case InternalChannels.ScopedServicePortReleased: {
      const released = parseRemoteWorkspaceServicePortReleasedMessage(event);
      if (released) releaseRemoteWorkspaceServicePort(released);
      return;
    }
    case InternalChannels.DatabaseStartupState: {
      if (baseServicesForRemoteSessions || pageHidden) return;
      const result = databaseStartupStateSchema.safeParse(data.state);
      if (!result.success || !databaseStartupAdmission.acceptState(result.data)) return;
      if (firstStartupStateTimer !== undefined) {
        window.clearTimeout(firstStartupStateTimer);
        firstStartupStateTimer = undefined;
      }
      // 端口先到时这一轮就能挂业务根，不再为即将被覆盖的数据库页排一次 render。
      enterAppIfPrepared(true);
      return;
    }
    case InternalChannels.ServicePort: {
      const port = event.ports[0];
      if (!port || receivedLocalPorts.has(port)) return;
      receivedLocalPorts.add(port);
      const payload = { databaseStartupId: data.databaseStartupId };
      if (baseServicesForRemoteSessions || pageHidden || !databaseStartupPortPayloadSchema.safeParse(payload).success) {
        port.close();
        return;
      }
      pendingLocalServicePort = port;
      databaseStartupAdmission.acceptPort(payload, port);
      enterAppIfPrepared();
      return;
    }
  }
}

function initializeBusinessRoot(port: MessagePort): void {
  const startupId = databaseStartupAdmission.state?.startupId;
  let localConnection: ReturnType<typeof createMessagePortServiceConnection> | undefined;
  let observation: { services: IServiceAccessor; dispose(): void } | undefined;
  const assertCurrent = () => {
    const state = databaseStartupAdmission.state;
    if (pageHidden || state?.phase !== "ready" || state.startupId !== startupId) {
      throw new Error("Local service startup was superseded");
    }
    // port.start() 可同步触发 messageerror，SDK 此时返回的是已终结的连接。
    if (localConnection?.state === "closing" || localConnection?.state === "closed") {
      throw new Error("Local service connection closed during renderer startup");
    }
  };

  try {
    localConnection = createMessagePortServiceConnection(port, {
      sourceServerManagementService: true,
      deviceSyncStateService: true,
      managedWorktreeService: true,
      managedWorktreeInventoryService: true,
      // 扩展门面只在桌面本机 Host 注册（docs/plugins/extension-host.md）。
      extensionsService: true,
    });
    assertCurrent();
    observation = rendererPerformance?.observeConnection(localConnection);
    const services = observation?.services ?? localConnection.services;
    // 初始化稳定的设备 ID，确保所有 hook 在首次渲染前就使用正确的值。
    setStreamClientId(desktopPlatform.getDeviceId());
    assertCurrent();
    const previousBase = useRemoteWorkspaceSessionStore.getState().baseServices;
    try {
      registerBaseWorkspaceServices(services);
      assertCurrent();
      renderBusinessRoot(services);
      assertCurrent();
      // 失败连接关闭会终止整个文档的启动观测。只在 render 同步返回后、首次 effect 前绑定。
      rendererPerformance?.hostAttached(localConnection);
      baseServicesForRemoteSessions = services;
    } catch (error) {
      // Zustand 先写入再同步通知；即使登记调用抛错也要按代理身份撤回，不能清空后继。
      if (useRemoteWorkspaceSessionStore.getState().baseServices === services) {
        useRemoteWorkspaceSessionStore.setState({ baseServices: previousBase });
      }
      throw error;
    }
  } catch (error) {
    try {
      observation?.dispose();
    } finally {
      if (localConnection) localConnection.dispose();
      else port.close();
    }
    throw error;
  }
}

function renderBusinessRoot(services: IServiceAccessor): void {
  const settingService = supportsSettings ? services.settingService : undefined;

  appRoot?.render(
    <AppErrorBoundary
      isDesktop
      isMacDesktop={isMacDesktop}
      isWindowsDesktop={isWindowsDesktop}
      onRestart={restartAfterCrash}
    >
      <ZCodeIntlProvider
        settingService={settingService}
        broadcastService={services.broadcastService}
        resolveSystemLocale={desktopPlatform.getSystemLocale}
      >
        <StartupReadyNotifier business />
        <Root
          services={services}
          platform={desktopPlatform}
          isDesktop
          assistantCodeCommentCardsEnabled
          isMacDesktop={isMacDesktop}
          isWindowsDesktop={isWindowsDesktop}
          restoreSession={restoreSession}
          supportsSettings={supportsSettings}
          initialWorkspaceAbsPath={initialWorkspaceAbsPath}
          initialWorkspacePurpose={
            initialWorkspacePurpose === "conversation" ? "conversation" : "project"
          }
          unavailableWorkspacePath={unavailableWorkspacePath}
        />
      </ZCodeIntlProvider>
    </AppErrorBoundary>,
  );
}

if (appRoot) {
  startupWindow[rendererInstalled] = { performance: rendererPerformance };
  if (rendererPerformance) startPerformanceTimelineCleanup();
  registerE2EStoreBridgesIfEnabled();
  firstStartupStateTimer = window.setTimeout(handleStartupStateTimeout, 30_000);
  window.addEventListener("message", handleServicePortMessage);
  window.addEventListener("pagehide", () => {
    pageHidden = true;
    window.removeEventListener("message", handleServicePortMessage);
    window.clearTimeout(firstStartupStateTimer);
    closePendingLocalPort();
    for (const entry of pendingRemoteWorkspaceServicePorts.values()) {
      forgetPendingRemote(entry);
      entry.port.close();
    }
  }, { once: true });
  renderDatabaseStartup();
  sendStartupControl({ action: "snapshot" });
}

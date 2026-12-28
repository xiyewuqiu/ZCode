/**
 * Main-only remote workspace IPC adapter.
 *
 * This module keeps transport facts (request correlation, attachment routes and
 * release flights) at the Electron boundary. Remote session/task authority
 * remains in the Host and Source services; these maps are not a business-state
 * cache and must not be consumed as one.
 */
/* eslint-disable max-lines -- Main 的完整薄转发契约集中维护请求与端口关联。 */
import { randomUUID } from "node:crypto";
import { BrowserWindow, MessageChannelMain } from "electron";
import type { MessagePortMain, UtilityProcess as ElectronUtilityProcess } from "electron";
import {
  buildRemoteWorkspaceIdentity,
  buildRemoteEnvironmentKey,
  buildSshRemoteHostKey,
  buildServerRemoteWorkspaceIdentity,
  HostMessageTypes,
  HostResponseTypes,
  hostResponseMessageSchema,
  InternalChannels,
  PlatformChannels,
  REMOTE_BIND_CANCELED_ERROR_CODE,
  REMOTE_WORKSPACE_PREPARATION_TIMEOUT_MS,
  parseRemoteWorkspaceIdentity,
  remoteConnectionFailureLogLevel,
  remoteHostIdFromWorkspaceIdentity,
  sameWorkspaceRoutePath,
  sanitizeRemoteConnectionLog,
  resolveWorkspaceKey,
  type RemoteSessionClosedEvent,
  scopedServicePortPayloadSchema,
  type BindRemoteWorkspaceSessionContextResult,
  type RemoteTarget,
  type ProviderProvisioningTrigger,
  type WindowHostRemoteWorkspaceDescriptor,
  type WorkspacePurpose,
  type HostPreparedProjectWorkspace,
  type HostProjectWorkspaceClientMode,
  type HostProjectWorkspaceNavigationInput,
} from "@zcode/shared";
import { registerDesktopProjectWorkspaceNavigationIpc } from "./desktopProjectWorkspaceNavigationIpc.js";
import type { RemoteAssetDirs } from "./desktopRuntimeEnv.js";
import {
  ProviderProvisioningEnvironmentCoordinator,
  ProviderProvisioningExecutionError,
} from "./providerProvisioningEnvironmentCoordinator.js";

interface RemoteWorkspaceSessionContext {
  workspacePath: string;
  workspaceIdentity?: string;
  workspacePurpose?: WorkspacePurpose;
}

interface RemoteWorkspaceConnectContext {
  workspacePath?: string;
  workspaceIdentity?: string;
  confirmSourceServerInstall?: boolean;
}

interface PendingConnect {
  child: ElectronUtilityProcess;
  phase: "resolving" | "connecting" | "attaching";
  hostRequestId: string;
  route?: RemoteAttachmentRoute;
  requestId: string;
  webContentsId: number;
  win: BrowserWindow;
  resolve: (sessionId: string) => void;
  onConnected?: (descriptor: WindowHostRemoteWorkspaceDescriptor) => void;
  reject: (error: Error) => void;
}

interface PendingWorkspaceBind {
  route: RemoteAttachmentRoute;
  resolve: (previousWorkspaceIdentity?: string) => void;
  reject: (error: Error & { code?: string; retryable?: boolean }) => void;
  timeout: ReturnType<typeof setTimeout>;
}

interface WorkspaceContextBindFlight {
  route: RemoteAttachmentRoute;
  contextKey: string;
  promise: Promise<BindRemoteWorkspaceSessionContextResult>;
}

interface RemoteAttachmentRoute {
  readonly child: ElectronUtilityProcess;
  /** 仅供端口交接：若 B 尚未向桌面发布就换成 C，桌面仍然只认识 A。 */
  previousRendererSessionId?: string;
  /** undefined 仅桌面，true 仅手机，false 两端共用；桌面端口失败不能销毁手机路由。 */
  mobileOnly?: boolean;
  providerProvisioningReady?: Promise<void>;
  webContentsId: number;
  // Main 只保留端口转发所需的 request/session 关联和脱敏 descriptor；连接/任务事实归 Host。
  descriptor: WindowHostRemoteWorkspaceDescriptor;
  rendererAttachmentId?: string;
  /** 首个 desktop attachment（含首次 Provisioning）的唯一结果；首连阶段的 join 等待它。 */
  initialAttachmentReady?: Promise<void>;
  pendingRendererAttachment?: {
    attachmentId: string;
    previousAttachmentId?: string;
    reason: string;
    descriptor: WindowHostRemoteWorkspaceDescriptor;
    ready: () => Promise<void>;
    timeout: NodeJS.Timeout;
    resolve: (result?: void | PromiseLike<void>) => void;
    reject: (error: Error) => void;
  };
  attachmentState: "attachable" | "recovering" | "closed";
  connectedAtMonotonicMs: number;
  connectFinalized: boolean;
  providerProvisioningDispose?: () => void;
}

interface PendingProviderProvisioningExecution {
  readonly child: ElectronUtilityProcess;
  readonly descriptor: WindowHostRemoteWorkspaceDescriptor;
  readonly remoteSessionId: string;
  readonly trigger: ProviderProvisioningTrigger;
  readonly startedAtMonotonicMs: number;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

function normalizeServerRemoteUrlForComparison(url: string): string {
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol === "ws:") parsed.protocol = "http:";
    if (parsed.protocol === "wss:") parsed.protocol = "https:";
    parsed.hash = "";
    parsed.search = "";
    const normalizedPath = parsed.pathname.replace(/\/+$/g, "");
    parsed.pathname = normalizedPath.endsWith("/ws")
      ? normalizedPath.slice(0, -"/ws".length) || "/"
      : normalizedPath || "/";
    return parsed.toString().replace(/\/$/g, "");
  } catch {
    return url.trim().replace(/\/+$/g, "");
  }
}

function isSameRemoteTarget(left: RemoteTarget, right: RemoteTarget): boolean {
  if (left.kind !== right.kind) return false;
  switch (left.kind) {
    case "ssh":
      return right.kind === "ssh" && buildSshRemoteHostKey(left) === buildSshRemoteHostKey(right);
    case "wsl":
      return (
        right.kind === "wsl" &&
        (left.distro?.trim() || "default") === (right.distro?.trim() || "default") &&
        (left.user?.trim() ?? "") === (right.user?.trim() ?? "")
      );
    case "docker":
      return right.kind === "docker" && left.container === right.container;
    case "server":
      return (
        right.kind === "server" &&
        normalizeServerRemoteUrlForComparison(left.url) ===
          normalizeServerRemoteUrlForComparison(right.url)
      );
  }
}

function closeMessagePort(port: MessagePortMain | undefined): void {
  if (!port) return;
  try {
    port.close();
  } catch {
    // MessagePort 关闭失败不影响 Host 内 attachment 的 close/dispose 幂等收口。
  }
}

export function createRemoteWorkspaceSessionManager(options: {
  logger: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
    error: (...args: unknown[]) => void;
  };
  windowHostProcessMap: Map<number, ElectronUtilityProcess>;
  resolveRemoteAssetDirs: () => RemoteAssetDirs;
  resolveWslTarget?: (
    target: Extract<RemoteTarget, { kind: "wsl" }>,
  ) => Promise<Extract<RemoteTarget, { kind: "wsl" }>>;
  createMessageChannel?: () => {
    port1: MessagePortMain;
    port2: MessagePortMain;
  };
  rendererAttachmentReadyTimeoutMs?: number;
  workspaceBindReadyTimeoutMs?: number;
  monotonicNowMs?: () => number;
  providerProvisioningCoordinator?: ProviderProvisioningEnvironmentCoordinator;
}) {
  const pendingByRequestKey = new Map<string, PendingConnect>();
  const pendingProjectNavigations = new Map<
    string,
    {
      child: ElectronUtilityProcess;
      win: BrowserWindow;
      requestId: string;
      hostRequestId: string;
      clientMode: HostProjectWorkspaceClientMode;
      route?: RemoteAttachmentRoute;
      hostId: string;
      resolve(value: HostPreparedProjectWorkspace): void;
      reject(error: Error): void;
    }
  >();
  const pendingWorkspaceBindsByRequestKey = new Map<string, PendingWorkspaceBind>();
  const workspaceContextBindFlightsBySessionId = new Map<string, WorkspaceContextBindFlight>();
  const routesBySessionId = new Map<string, RemoteAttachmentRoute>();
  // 只跟踪已发给 Host 尚未回执的显式释放；摘窗、失联、迟到 join 都不产生释放意图。
  const releasingRoutes = new Map<string, RemoteAttachmentRoute>();
  const listenedHosts = new WeakMap<ElectronUtilityProcess, { webContentsId: number }>();
  // Bug 原因（R8）：Host 打开项目目录有自己的 30 秒截止并报出具体原因；bind 兜底同为 30 秒时
  // 总是 Main 先到，用户只看到“附着已取消”。兜底只处理 Host 完全不应答，必须晚于 Host 的截止时间。
  const workspaceBindReadyTimeoutMs =
    options.workspaceBindReadyTimeoutMs ?? REMOTE_WORKSPACE_PREPARATION_TIMEOUT_MS + 10_000;
  const pendingProviderProvisioningExecutions = new Map<
    string,
    PendingProviderProvisioningExecution
  >();
  const providerProvisioningCoordinator =
    options.providerProvisioningCoordinator ?? new ProviderProvisioningEnvironmentCoordinator();
  let appShutdownStarted = false;
  const monotonicNowMs = options.monotonicNowMs ?? (() => performance.now());

  function requestKey(webContentsId: number, requestId: string): string {
    return `${webContentsId}\0${requestId}`;
  }

  function getWindowHost(win: BrowserWindow): ElectronUtilityProcess {
    const child = options.windowHostProcessMap.get(win.webContents.id);
    if (!child || child.pid == null) {
      throw new Error(`未找到窗口 Local Host，windowId=${win.webContents.id}`);
    }
    ensureHostListener(child, win.webContents.id);
    return child;
  }

  function createMessageChannel() {
    return options.createMessageChannel?.() ?? new MessageChannelMain();
  }

  function emitConnectionLog(
    win: BrowserWindow,
    payload: {
      requestId?: string;
      sessionId?: string;
      level: "info" | "warn" | "error";
      message: string;
    },
  ): void {
    if (win.isDestroyed() || win.webContents.isDestroyed()) return;
    win.webContents.send(PlatformChannels.RemoteConnectionLog, {
      label: `window-host-${win.webContents.id}`,
      requestId: payload.requestId,
      sessionId: payload.sessionId,
      level: payload.level,
      source: "window-host-controller",
      message: sanitizeRemoteConnectionLog(payload.message),
      // Bugfix: R1 改造曾把完整 ISO 时间直接交给连接日志 UI，长时间戳会挤压 flex 日志列并换行。
      // 这里恢复既有的紧凑时钟展示契约，Host 的 requestId 路由和原始日志内容保持不变。
      timestamp: new Date().toLocaleTimeString(undefined, {
        hour12: false,
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      }),
    });
  }

  function detachServicePort(
    child: ElectronUtilityProcess,
    attachmentId: string,
    reason: string,
  ): void {
    try {
      child.postMessage({
        type: HostMessageTypes.DetachServicePort,
        attachmentId,
      });
    } catch (error) {
      // 候选 port 的回收属于幂等清理，不能因 Host 已退出导致 ready promise 再次悬空。
      options.logger.warn("[window-host-remote] detach renderer attachment failed", {
        attachmentId,
        reason,
        error,
      });
    }
  }

  // 修复原因（2026-12-28）：Renderer 在 ACK 前就登记了 services。只拆 Host 端会让未发布的
  // 中间代继续可查；按原端口撤销，不按目录或 sessionId 整批注销同代 reload 的后继。
  function releaseRendererPort(webContentsId: number, sessionId: string, attachmentId: string): void {
    if (appShutdownStarted) return;
    const win = BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.id === webContentsId);
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
    try {
      win.webContents.send(InternalChannels.ScopedServicePortReleased, { sessionId, attachmentId });
    } catch (error) {
      options.logger.warn("[window-host-remote] renderer port release failed", { attachmentId, error });
    }
  }

  function isCurrentRoute(route: RemoteAttachmentRoute): boolean {
    return !appShutdownStarted && route.child.pid != null && route.attachmentState === "attachable" &&
      options.windowHostProcessMap.get(route.webContentsId) === route.child &&
      routesBySessionId.get(route.descriptor.remoteSessionId) === route;
  }

  function sameWorkspace(
    previous: WindowHostRemoteWorkspaceDescriptor,
    current: WindowHostRemoteWorkspaceDescriptor,
  ): boolean {
    return previous.sourceServerId === current.sourceServerId &&
      previous.workspacePath === current.workspacePath &&
      previous.workspaceIdentity?.trim() === current.workspaceIdentity?.trim() &&
      (previous.sourceServerId !== undefined || isSameRemoteTarget(previous.target, current.target));
  }

  function assertRouteReady(
    route: RemoteAttachmentRoute,
    descriptor: WindowHostRemoteWorkspaceDescriptor,
  ): void {
    if (!isCurrentRoute(route) || route.mobileOnly || route.pendingRendererAttachment || !route.rendererAttachmentId ||
        descriptor.remoteSessionId !== route.descriptor.remoteSessionId ||
        descriptor.generation !== route.descriptor.generation || !sameWorkspace(route.descriptor, descriptor)) {
      throw new Error(`远程 workspace attachment 已换代，sessionId=${descriptor.remoteSessionId}`);
    }
  }

  async function attachRendererPort(
    win: BrowserWindow,
    route: RemoteAttachmentRoute,
    reason: string,
  ): Promise<void> {
    if (win.isDestroyed() || win.webContents.isDestroyed()) {
      throw new Error("窗口已关闭，无法 attachment 远程 workspace");
    }
    if (!isCurrentRoute(route) || route.webContentsId !== win.webContents.id)
      throw new Error("远程 workspace scope 已失效，不能创建 attachment");
    const child = route.child;
    const descriptor = route.descriptor;
    if (!descriptor.workspacePath || !descriptor.workspaceIdentity) {
      throw new Error(
        `远程 descriptor 缺少 workspace scope，sessionId=${descriptor.remoteSessionId}`,
      );
    }
    const attachmentId = randomUUID();
    const rendererPayload = scopedServicePortPayloadSchema.parse({
      attachmentId,
      sessionId: descriptor.remoteSessionId,
      target: descriptor.target,
      ...(descriptor.sourceServerId ? { sourceServerId: descriptor.sourceServerId } : {}),
      workspacePath: descriptor.workspacePath,
      workspaceIdentity: descriptor.workspaceIdentity,
      ...(descriptor.workspacePurpose ? { workspacePurpose: descriptor.workspacePurpose } : {}),
    });
    const { port1, port2 } = createMessageChannel();
    const previousAttachmentId = route.rendererAttachmentId;
    const superseded = route.pendingRendererAttachment;
    if (superseded) {
      clearTimeout(superseded.timeout);
      route.pendingRendererAttachment = undefined;
      detachServicePort(child, superseded.attachmentId, "superseded");
      releaseRendererPort(route.webContentsId, superseded.descriptor.remoteSessionId, superseded.attachmentId);
      if (superseded.descriptor !== descriptor) {
        superseded.reject(
          new Error(`renderer attachment 已被后续换代替代，sessionId=${descriptor.remoteSessionId}`),
        );
      }
    }

    const ready = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        const pending = route.pendingRendererAttachment;
        if (!pending || pending.attachmentId !== attachmentId) return;
        route.pendingRendererAttachment = undefined;
        detachServicePort(child, attachmentId, "ready-timeout");
        releaseRendererPort(route.webContentsId, descriptor.remoteSessionId, attachmentId);
        const error = new Error(
          `renderer attachment ready 超时，sessionId=${descriptor.remoteSessionId}`,
        );
        options.logger.warn("[window-host-remote] renderer attachment ready timeout", {
          sessionId: descriptor.remoteSessionId,
          attachmentId,
          reason,
        });
        reject(error);
      }, options.rendererAttachmentReadyTimeoutMs ?? 15_000);
      timeout.unref?.();
      route.pendingRendererAttachment = {
        descriptor,
        attachmentId,
        previousAttachmentId,
        reason,
        ready: () => ready,
        timeout,
        resolve,
        reject,
      };

      try {
        child.postMessage(
          {
            type: HostMessageTypes.AttachServicePort,
            requestId: randomUUID(),
            attachmentId,
            clientMode: "desktop-continuous",
            scope: {
              kind: "remote",
              ...(descriptor.sourceServerId ? { sourceServerId: descriptor.sourceServerId } : {}),
              remoteSessionId: descriptor.remoteSessionId,
              workspacePath: descriptor.workspacePath,
              workspaceIdentity: descriptor.workspaceIdentity,
            },
          },
          [port2],
        );
        // 修复原因（2026-12-28）：Host 投递可同步触发换代；旧栈不得再登记旧端口或清掉后继的 ACK。
        if (route.pendingRendererAttachment?.attachmentId !== attachmentId) {
          closeMessagePort(port1);
          return;
        }
        win.webContents.postMessage(InternalChannels.ScopedServicePort, rendererPayload, [port1]);
      } catch (error) {
        if (route.pendingRendererAttachment?.attachmentId !== attachmentId) return;
        clearTimeout(timeout);
        route.pendingRendererAttachment = undefined;
        detachServicePort(child, attachmentId, "delivery-failed");
        releaseRendererPort(route.webContentsId, descriptor.remoteSessionId, attachmentId);
        closeMessagePort(port1);
        closeMessagePort(port2);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    // reload 替换的是同代端口，不是逻辑会话。让首连/恢复 waiter 跟随最新 ACK，
    // 不能让被替换端口的 reject 触发整条健康 route 的失败清理。
    if (superseded?.descriptor === descriptor) superseded.resolve(ready);
    return ready;
  }

  function waitForRendererAttachmentReady(route: RemoteAttachmentRoute): Promise<void> {
    if (!isCurrentRoute(route)) return Promise.reject(new Error("远程 workspace 路由已失效"));
    if (route.pendingRendererAttachment) {
      return route.pendingRendererAttachment.ready();
    }
    if (route.rendererAttachmentId) {
      return Promise.resolve();
    }
    // Bug 原因：route 在首次 Provisioning 完成前就已登记，此时既没有 pending 也没有已就绪 attachment。
    // Source 已在线时同窗口重复 connect 会被 Host join 到这个 session，旧逻辑在这里直接拒绝，
    // 用户看到“尚无可用 renderer attachment”。首连阶段改为等待同一个首连结果，与发起者同成同败。
    if (route.initialAttachmentReady) {
      return route.initialAttachmentReady;
    }
    return Promise.reject(
      new Error(
        `远程 workspace route 尚无可用 renderer attachment，sessionId=${route.descriptor.remoteSessionId}`,
      ),
    );
  }

  function buildWorkspaceContextBindKey(params: {
    workspaceIdentity: string;
    workspacePurpose?: WorkspacePurpose;
  }): string {
    return `${params.workspaceIdentity}\0${params.workspacePurpose ?? ""}`;
  }

  // 修复原因（2026-12-27）：项目导航和普通连接曾各自登记 route，前者只等同步就返回了空 services。
  function registerInitialRoute(
    child: ElectronUtilityProcess,
    webContentsId: number,
    descriptor: WindowHostRemoteWorkspaceDescriptor,
    mobileOnly?: true,
  ): RemoteAttachmentRoute {
    const route: RemoteAttachmentRoute = {
      child,
      webContentsId,
      descriptor,
      mobileOnly,
      attachmentState: "attachable",
      connectedAtMonotonicMs: monotonicNowMs(),
      connectFinalized: Boolean(mobileOnly),
    };
    routesBySessionId.set(descriptor.remoteSessionId, route);
    const environmentKey = buildRemoteEnvironmentKey(descriptor.target);
    const registration = providerProvisioningCoordinator.register(
      environmentKey,
      descriptor.remoteSessionId,
      (trigger) => executeProviderProvisioning(child, descriptor.remoteSessionId, environmentKey, trigger),
      descriptor.sourceServerId,
    );
    route.providerProvisioningDispose = registration.dispose;
    route.providerProvisioningReady = registration.initialSync;
    // 首次同步失败属于整个 scope，不同于单个桌面端口投递失败；所有 join 保留同一失败原因。
    void registration.initialSync.catch((error: unknown) => {
      if (!isCurrentRoute(route) || route.descriptor !== descriptor) return;
      const failure = error instanceof Error ? error : new Error(String(error));
      retireActiveRoute(route, "initial-sync-failed", () => routesBySessionId.delete(descriptor.remoteSessionId), failure);
      detachRouteAttachments(route, "initial-sync-failed", failure);
      releaseHostSession(route);
    });
    return route;
  }

  function waitForJoinedRouteReady(
    win: BrowserWindow,
    route: RemoteAttachmentRoute,
    descriptor: WindowHostRemoteWorkspaceDescriptor,
  ): Promise<void> {
    if (route.mobileOnly || (!route.connectFinalized && !route.initialAttachmentReady)) {
      const current = route.descriptor;
      if (!sameWorkspace(current, descriptor) || current.generation !== descriptor.generation)
        return Promise.reject(new Error("桌面 join 的远程目录已换代"));
      const reason = route.mobileOnly ? "desktop-join" : "connect";
      if (route.mobileOnly) route.mobileOnly = false;
      route.connectFinalized = false;
      const ready: Promise<void> = (route.providerProvisioningReady ?? Promise.resolve()).then(() => {
        if (route.initialAttachmentReady !== ready || route.descriptor !== current)
          throw new Error("桌面 attachment 已撤销");
        return attachRendererPort(win, route, reason);
      });
      route.initialAttachmentReady = ready;
      void ready.catch((error: unknown) => {
        if (isCurrentRoute(route) && route.descriptor === current && route.initialAttachmentReady === ready)
          releaseDesktopRoute(route, error instanceof Error ? error : new Error(String(error)));
      });
      return ready;
    }
    const bindFlight = workspaceContextBindFlightsBySessionId.get(descriptor.remoteSessionId);
    if (
      bindFlight &&
      descriptor.workspaceIdentity &&
      bindFlight.contextKey ===
        buildWorkspaceContextBindKey({
          workspaceIdentity: descriptor.workspaceIdentity,
          workspacePurpose: descriptor.workspacePurpose,
        })
    ) {
      return bindFlight.promise.then(() => undefined);
    }
    return waitForRendererAttachmentReady(route);
  }

  function confirmRendererAttachmentReady(
    webContentsId: number,
    payload: { sessionId: string; attachmentId: string },
  ): void {
    const route = routesBySessionId.get(payload.sessionId);
    const pending = route?.pendingRendererAttachment;
    if (
      !route || !isCurrentRoute(route) ||
      route.webContentsId !== webContentsId ||
      !pending || pending.descriptor !== route.descriptor ||
      pending.attachmentId !== payload.attachmentId
    ) {
      options.logger.warn("[window-host-remote] ignore stale renderer attachment ready", {
        webContentsId,
        sessionId: payload.sessionId,
        attachmentId: payload.attachmentId,
      });
      // 修复原因（2026-12-28）：迟到登记可能在撤销消息之后。重复 ACK 不能拆掉已提升的当前端口。
      if (!route || (route.webContentsId === webContentsId &&
          (route.attachmentState !== "attachable" || route.mobileOnly || route.rendererAttachmentId !== payload.attachmentId))) {
        releaseRendererPort(webContentsId, payload.sessionId, payload.attachmentId);
      }
      return;
    }

    clearTimeout(pending.timeout);
    route.pendingRendererAttachment = undefined;
    const child = options.windowHostProcessMap.get(route.webContentsId);
    if (!child || child.pid == null) {
      pending.reject(new Error(`窗口 Local Host 已退出，sessionId=${payload.sessionId}`));
      return;
    }
    route.rendererAttachmentId = pending.attachmentId;
    if (pending.previousAttachmentId) {
      // Host generation bind 会 fail-closed 立即失效 A；Main 仍需等 renderer 注册 B
      // 后再提升 route 并做幂等清理。reload 复挂没有 generation 换代，也因此不会提前拆掉可用旧 port。
      detachServicePort(child, pending.previousAttachmentId, "candidate-promoted");
    }
    options.logger.info(
      `[window-host-remote] renderer attachment ready, sessionId=${payload.sessionId}, reason=${pending.reason}`,
    );
    if (!route.connectFinalized) {
      route.connectFinalized = true;
    }
    pending.resolve();
  }

  function handleConnected(
    child: ElectronUtilityProcess,
    webContentsId: number,
    requestId: string,
    descriptor: WindowHostRemoteWorkspaceDescriptor,
  ): void {
    const key = requestKey(webContentsId, requestId);
    const pending = pendingByRequestKey.get(key);
    // 成功回执可能只是 join，失去请求归属不等于有权 dispose 共享 logical session。
    if (!pending || pending.phase !== "connecting" || pending.child !== child ||
        options.windowHostProcessMap.get(webContentsId) !== child) return;
    pending.phase = "attaching";
    const finish = () => {
      if (pendingByRequestKey.get(key) !== pending) return;
      pending.onConnected?.(descriptor);
      pending.resolve(descriptor.remoteSessionId);
    };
    if (releasingRoutes.has(descriptor.remoteSessionId)) {
      pending.reject(new Error("远程 workspace 已释放"));
      return;
    }
    const existingRoute = routesBySessionId.get(descriptor.remoteSessionId);
    if (existingRoute && (
      existingRoute.webContentsId !== webContentsId || existingRoute.child !== child ||
      !isCurrentRoute(existingRoute) ||
      existingRoute.descriptor.sourceServerId !== descriptor.sourceServerId ||
      !isSameRemoteTarget(existingRoute.descriptor.target, descriptor.target)
    )) {
      // 冲突的 join 无权清理现任路由。
      pending.reject(new Error(`远程 workspace join 与已有 route 不匹配，sessionId=${descriptor.remoteSessionId}`));
      return;
    }
    const route = existingRoute ?? registerInitialRoute(child, webContentsId, descriptor);
    pending.route = route;
    void waitForJoinedRouteReady(pending.win, route, descriptor)
      .then(() => {
        assertRouteReady(route, descriptor);
        if (pendingByRequestKey.get(key) !== pending) return;
        emitConnectionLog(pending.win, {
          requestId: pending.requestId,
          sessionId: descriptor.remoteSessionId,
          level: "info",
          message: `远程 ${descriptor.target.kind} workspace 已连接`,
        });
        finish();
      })
      .catch((error: unknown) => {
        const stillPending = pendingByRequestKey.get(key) === pending;
        pending.reject(error instanceof Error ? error : new Error(String(error)));
        if (!stillPending) return;
        emitConnectionLog(pending.win, {
          requestId: pending.requestId,
          sessionId: descriptor.remoteSessionId,
          level: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      });
  }

  function handleReconnected(
    child: ElectronUtilityProcess,
    webContentsId: number,
    previousRemoteSessionId: string,
    descriptor: WindowHostRemoteWorkspaceDescriptor,
  ): void {
    const releasing = releasingRoutes.get(previousRemoteSessionId);
    const previous = routesBySessionId.get(previousRemoteSessionId) ?? releasing;
    // 零窗或旧 Host 没有投递权，也没有释放权。只沿已确认的同一代交接继续显式关闭。
    if (!previous || previous.child !== child || previous.webContentsId !== webContentsId ||
        options.windowHostProcessMap.get(webContentsId) !== child ||
        routesBySessionId.has(descriptor.remoteSessionId) || releasingRoutes.has(descriptor.remoteSessionId) ||
        !sameWorkspace(previous.descriptor, descriptor) ||
        descriptor.generation !== previous.descriptor.generation + 1) return;
    const win = BrowserWindow.getAllWindows().find(
      (candidate) => candidate.webContents.id === webContentsId,
    );
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
    if (previous === releasing) {
      releaseHostSession({ ...previous, descriptor });
      return;
    }
    // 不原地修改旧 route；旧 bind、ready、失败清理均只拥有原对象。跨过没有 ACK 的中间代，
    // Renderer 的上一代必须是最后实际发布的 id，而不是 Host 刚退休的候选 id。
    const rendererSessionId = previous.previousRendererSessionId ?? previousRemoteSessionId;
    const route: RemoteAttachmentRoute = {
      child,
      webContentsId,
      descriptor,
      mobileOnly: previous.mobileOnly,
      previousRendererSessionId: previous.mobileOnly ? undefined : rendererSessionId,
      attachmentState: "attachable",
      connectedAtMonotonicMs: previous.connectedAtMonotonicMs,
      connectFinalized: Boolean(previous.mobileOnly),
    };
    retireActiveRoute(previous, "reconnected", () => {
      routesBySessionId.delete(previousRemoteSessionId);
      routesBySessionId.set(descriptor.remoteSessionId, route);
    });
    detachRouteAttachments(previous, "reconnected", new Error("远程 workspace 已换代"));
    // Bug 原因：Provisioning lane 以 remoteSessionId 登记，execute 闭包也绑定旧 sessionId；
    // Source 重连换代后若不重新登记，后续下发都会命中 Host 已失效的旧 session，远端再也收不到配置。
    // 先摘掉旧登记再登记新 session，让 lane 按 Environment 重新上线整份重下发（离线期间的本机
    // 配置变更由此补齐）；重连不是首连发布屏障，失败只记录 warning，不拆除已恢复的 Workspace。
    const environmentKey = buildRemoteEnvironmentKey(descriptor.target);
    const registration = providerProvisioningCoordinator.register(
      environmentKey,
      descriptor.remoteSessionId,
      (trigger) =>
        executeProviderProvisioning(child, descriptor.remoteSessionId, environmentKey, trigger),
      descriptor.sourceServerId,
    );
    route.providerProvisioningDispose = registration.dispose;
    route.providerProvisioningReady = registration.initialSync.catch((error: unknown) => {
      options.logger.warn(
        "[provider-provisioning] Environment resync after reconnect did not apply",
        {
          environmentKey,
          previousRemoteSessionId,
          remoteSessionId: descriptor.remoteSessionId,
          error: error instanceof Error ? error.message : String(error),
        },
      );
    });
    if (route.mobileOnly) return;
    route.initialAttachmentReady = attachRendererPort(win, route, "source-server-reconnected");
    void route.initialAttachmentReady
      .then(() => {
        if (!isCurrentRoute(route) || route.descriptor !== descriptor ||
            !descriptor.workspacePath || !descriptor.workspaceIdentity) return;
        win.webContents.send(PlatformChannels.RemoteSessionReconnected, {
          previousSessionId: rendererSessionId,
          sessionId: descriptor.remoteSessionId,
          workspacePath: descriptor.workspacePath,
          workspaceIdentity: descriptor.workspaceIdentity,
        });
        route.previousRendererSessionId = undefined;
        emitConnectionLog(win, {
          sessionId: descriptor.remoteSessionId,
          level: "info",
          message: `远程 ${descriptor.target.kind} workspace 已自动重连`,
        });
      })
      .catch((error: unknown) => {
        // B 等 ACK 时再次失联也会 reject；只有仍在投递的本代失败才是终局。
        if (!isCurrentRoute(route) || route.descriptor !== descriptor || !route.previousRendererSessionId) return;
        disposeRemoteWorkspaceSession(descriptor.remoteSessionId);
        options.logger.warn("[window-host-remote] Source reconnect attachment failed", {
          previousRemoteSessionId,
          remoteSessionId: descriptor.remoteSessionId,
          error,
        });
        // Bug 原因：窗口只收到过旧 session 的可恢复断连。这里回收换代 session 后不再通知，窗口的 tab
        // 一直留着旧 id、“连接中”不结束，导航一直等待，重连入口也因 tab 仍有 id 而跳过。
        // 换代无法交付就是这次恢复的终点：按终止断连通知窗口与手机，由各自 owner 收尾。
        // 修复原因（2026-12-27）：重连换代已经摘掉旧 route，失败不能把内部异常或旧 sessionId 继续冒充用户结论；窗口只需要可执行的重连提示。
        publishRemoteSessionClosed(win, {
          remoteSessionId: rendererSessionId,
          exitCode: null,
          signal: null,
          error: "远程连接暂时不可用，请重新连接",
          recoverable: false,
        });
      });
  }

  function executeProviderProvisioning(
    child: ElectronUtilityProcess,
    remoteSessionId: string,
    environmentKey: string,
    trigger: ProviderProvisioningTrigger,
  ): Promise<void> {
    const route = routesBySessionId.get(remoteSessionId);
    if (!route || route.child !== child || !isCurrentRoute(route))
      return Promise.reject(new Error("远程同步路由已失效"));
    const requestId = randomUUID();
    return new Promise<void>((resolve, reject) => {
      pendingProviderProvisioningExecutions.set(requestId, {
        child,
        descriptor: route.descriptor,
        remoteSessionId,
        trigger,
        startedAtMonotonicMs: monotonicNowMs(),
        resolve,
        reject,
      });
      try {
        child.postMessage({
          type: HostMessageTypes.ProviderProvisioningExecute,
          requestId,
          environmentKey,
          remoteSessionId,
          trigger,
        });
      } catch (error) {
        pendingProviderProvisioningExecutions.delete(requestId);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  function detachRouteAttachments(
    route: RemoteAttachmentRoute,
    reason: string,
    error: Error,
  ): void {
    // 同一窗口可能已绑定新的 Host，旧端口永远只向创建者释放。
    const pending = route.pendingRendererAttachment;
    const active = route.rendererAttachmentId;
    route.pendingRendererAttachment = undefined;
    route.rendererAttachmentId = undefined;
    // 修复原因（2026-12-28）：先摘两端原件再对外投递，退出时不向已消失的进程发送 detach。
    const detach = (attachmentId: string) => {
      if (reason !== "host-exit") detachServicePort(route.child, attachmentId, reason);
      releaseRendererPort(route.webContentsId, route.descriptor.remoteSessionId, attachmentId);
    };
    if (pending) {
      clearTimeout(pending.timeout);
      pending.reject(error);
      detach(pending.attachmentId);
    }
    if (active) detach(active);
  }

  function rejectRouteWaiters(route: RemoteAttachmentRoute, error: Error, desktopOnly = false): void {
    for (const pending of pendingByRequestKey.values()) {
      if (pending.route === route) pending.reject(error);
    }
    for (const [key, pending] of pendingProjectNavigations) {
      if (pending.route !== route || (desktopOnly && pending.clientMode !== "desktop-continuous")) continue;
      pendingProjectNavigations.delete(key);
      pending.reject(error);
    }
  }

  function retireActiveRoute(
    route: RemoteAttachmentRoute,
    reason: string,
    mutate: () => void,
    error = new Error(`远程 workspace 路由已失效 (${reason})`),
  ): void {
    const { remoteSessionId } = route.descriptor;
    if (routesBySessionId.get(remoteSessionId) !== route) return;
    mutate();
    if (workspaceContextBindFlightsBySessionId.get(remoteSessionId)?.route === route) {
      workspaceContextBindFlightsBySessionId.delete(remoteSessionId);
    }
    route.providerProvisioningDispose?.();
    route.providerProvisioningDispose = undefined;
    // 旧 RPC 未必再有回执。先撤销登记，再精确拒绝本代等待，不能阻塞新代的 Environment lane。
    rejectRouteWaiters(route, error);
    for (const [id, pending] of pendingProviderProvisioningExecutions) {
      if (pending.child !== route.child || pending.remoteSessionId !== remoteSessionId) continue;
      pendingProviderProvisioningExecutions.delete(id);
      pending.reject(error);
    }
    for (const [key, pending] of pendingWorkspaceBindsByRequestKey) {
      if (pending.route !== route) continue;
      pendingWorkspaceBindsByRequestKey.delete(key);
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
  }

  type RemoteSessionClosedNotice = Omit<RemoteSessionClosedEvent, "sessionId" | "reason" | "exitCode" | "signal"> & {
    remoteSessionId: string;
    exitCode?: number | null;
    signal?: string | null;
  };
  const reconnectFailure = "远程连接暂时不可用，请重新连接";

  /** 把 session 断连通知给窗口。 */
  function publishRemoteSessionClosed(
    win: BrowserWindow | undefined,
    event: RemoteSessionClosedNotice,
  ): void {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(PlatformChannels.RemoteSessionClosed, {
        sessionId: event.remoteSessionId,
        reason: "host-exit" as const,
        exitCode: event.exitCode ?? null,
        signal: event.signal ?? null,
        ...(event.error ? { error: event.error } : {}),
        ...(event.recoverable !== undefined ? { recoverable: event.recoverable } : {}),
        ...(event.recoveryAttempt ? { recoveryAttempt: event.recoveryAttempt } : {}),
        ...(event.recoveryLimit ? { recoveryLimit: event.recoveryLimit } : {}),
        ...(event.recoveryBudgetExhausted !== undefined
          ? { recoveryBudgetExhausted: event.recoveryBudgetExhausted }
          : {}),
        ...(event.reasonCode ? { reasonCode: event.reasonCode } : {}),
        ...(event.retryable !== undefined ? { retryable: event.retryable } : {}),
      });
      emitConnectionLog(win, {
        sessionId: event.remoteSessionId,
        level: "warn",
        message: event.error || "远程 workspace 连接已断开",
      });
    }
  }

  function handleClosed(
    child: ElectronUtilityProcess,
    webContentsId: number,
    event: RemoteSessionClosedNotice & {
      reason: "connection-closed" | "disposed" | "connect-cancelled";
    },
  ): void {
    if (event.reason === "disposed" && releasingRoutes.get(event.remoteSessionId)?.child === child) {
      releasingRoutes.delete(event.remoteSessionId);
      return;
    }
    const route = routesBySessionId.get(event.remoteSessionId);
    // 同一窗口换代后旧 Host 的 close 不能退休新 route；窗口 ID 不足以完成代际确认。
    if (
      !route ||
      route.child !== child ||
      route.webContentsId !== webContentsId ||
      options.windowHostProcessMap.get(webContentsId) !== child
    ) {
      return;
    }
    if (event.reason !== "connection-closed") {
      retireActiveRoute(route, "disposed", () => {
        routesBySessionId.delete(event.remoteSessionId);
      });
      detachRouteAttachments(
        route,
        "session-released",
        new Error(`远程 workspace 已释放，sessionId=${event.remoteSessionId}`),
      );
      return;
    }
    const failure = Object.assign(
      new Error(event.error || `远程 workspace 已关闭，sessionId=${event.remoteSessionId}`),
      { code: event.reasonCode, retryable: event.retryable },
    );
    // 修复原因（2026-12-28）：逻辑换代重试耗尽仍以旧 id 关闭，候选再断线则带未发布的 id。
    // 两路只更新最后已发布的连接，不透传内部失败文本，不将无错的主动关闭改判为故障。
    const replacing = route.attachmentState === "recovering" || !!route.previousRendererSessionId;
    const notice = {
      ...event,
      remoteSessionId: route.previousRendererSessionId ?? event.remoteSessionId,
      ...(replacing && event.recoverable !== true && (event.error || event.reasonCode || event.recoveryBudgetExhausted)
        ? { error: reconnectFailure } : {}),
    };
    retireActiveRoute(route, "connection-closed", () => {
      route.attachmentState = event.recoverable === true ? "recovering" : "closed";
    }, failure);
    detachRouteAttachments(route, "session-connection-closed", failure);
    if (route.mobileOnly || routesBySessionId.get(event.remoteSessionId) !== route) return;
    publishRemoteSessionClosed(
      BrowserWindow.getAllWindows().find((candidate) => candidate.webContents.id === webContentsId),
      notice,
    );
  }

  function acceptPreparedProjectWorkspace(
    child: ElectronUtilityProcess,
    webContentsId: number,
    requestId: string,
    result: { ok: true; value: HostPreparedProjectWorkspace } | { ok: false; error: string },
  ): void {
    const key = requestKey(webContentsId, requestId);
    const pending = pendingProjectNavigations.get(key);
    if (!pending || pending.child !== child || pending.route) return;
    const fail = (error: unknown) => {
      if (pendingProjectNavigations.get(key) !== pending) return;
      pendingProjectNavigations.delete(key);
      pending.reject(error instanceof Error ? error : new Error(String(error)));
    };
    if (!result.ok) return fail(new Error(result.error));
    const { remote: descriptor, hostId, workspaceIdentity, workspacePath } = result.value;
    if (hostId !== pending.hostId) return fail(new Error("project.navigation-stale"));
    if (!descriptor) {
      if (hostId !== "local" || workspaceIdentity?.trim()) return fail(new Error("project.workspace-identity-mismatch"));
      pendingProjectNavigations.delete(key);
      pending.resolve(result.value);
      return;
    }
    const identity = workspaceIdentity?.trim();
    if (!identity || remoteHostIdFromWorkspaceIdentity(identity) !== hostId ||
        !descriptor.sourceServerId || parseRemoteWorkspaceIdentity(identity)?.sourceServerId !== descriptor.sourceServerId ||
        descriptor.workspaceIdentity?.trim() !== identity || !descriptor.workspacePath ||
        !sameWorkspaceRoutePath(descriptor.workspacePath, workspacePath)) {
      return fail(new Error("project.workspace-identity-mismatch"));
    }
    const id = descriptor.remoteSessionId;
    if (releasingRoutes.has(id)) return fail(new Error("项目导航 scope 已释放"));
    const existing = routesBySessionId.get(id);
    if (existing && (
      existing.webContentsId !== webContentsId || existing.child !== child || !isCurrentRoute(existing) ||
      existing.descriptor.generation !== descriptor.generation || !sameWorkspace(existing.descriptor, descriptor)
    )) return fail(new Error("Project navigation scope conflicts with existing route"));

    // 修复原因（2026-12-27）：手机只等待 Source 首次同步；桌面必须等本代 services 登记、ACK 后才能返回。
    const desktop = pending.clientMode === "desktop-continuous";
    const route = existing ?? registerInitialRoute(child, webContentsId, descriptor, desktop ? undefined : true);
    pending.route = route;
    if (!desktop) route.mobileOnly ??= false;
    const ready = desktop
      ? waitForJoinedRouteReady(pending.win, route, descriptor)
      : route.providerProvisioningReady ?? Promise.resolve();
    void ready.then(() => {
      if (pendingProjectNavigations.get(key) !== pending) return;
      if (desktop) assertRouteReady(route, descriptor);
      else if (!isCurrentRoute(route) || route.descriptor.generation !== descriptor.generation ||
          !sameWorkspace(route.descriptor, descriptor)) throw new Error("项目导航 scope 已失效");
      pendingProjectNavigations.delete(key);
      pending.resolve(result.value);
    }).catch(fail);
  }

  function ensureHostListener(child: ElectronUtilityProcess, currentWindowId: number): void {
    // 同一 Host 重挂后不能继续捕获首窗 id，否则新窗口发出的连接回执和退出清理都会丢失。
    const existing = listenedHosts.get(child);
    if (existing) {
      existing.webContentsId = currentWindowId;
      return;
    }
    const binding = { webContentsId: currentWindowId };
    listenedHosts.set(child, binding);
    child.on("message", (message: unknown) => {
      const { webContentsId } = binding;
      // webContentsId 能被后继 Host 复用；先验发件实例，再查请求，旧失败也不能消费新等待者。
      if (appShutdownStarted || options.windowHostProcessMap.get(webContentsId) !== child) return;
      const parsed = hostResponseMessageSchema.safeParse(message);
      if (!parsed.success) return;
      if (parsed.data.type === HostResponseTypes.ProjectWorkspacePrepared) {
        acceptPreparedProjectWorkspace(
          child,
          webContentsId,
          parsed.data.requestId,
          parsed.data.result,
        );
        return;
      }
      if (parsed.data.type === HostResponseTypes.RemoteWorkspaceConnectionLog) {
        const pending = pendingByRequestKey.get(requestKey(webContentsId, parsed.data.requestId));
        if (!pending || pending.child !== child || pending.phase !== "connecting") return;
        // 多个远程连接共享 window Host，不能再从进程 label/stdout 猜日志归属；
        // Host 已带上连接 requestId，Main 只向对应发起窗口做薄转发。
        emitConnectionLog(pending.win, {
          requestId: pending.requestId,
          level: parsed.data.level,
          message: parsed.data.message,
        });
        return;
      }
      if (parsed.data.type === HostResponseTypes.ProviderProvisioningSourceChanged) {
        void providerProvisioningCoordinator.requestAll(parsed.data.trigger);
        return;
      }
      if (parsed.data.type === HostResponseTypes.ProviderProvisioningExecutionResult) {
        const pending = pendingProviderProvisioningExecutions.get(parsed.data.requestId);
        if (!pending || pending.child !== child) return;
        pendingProviderProvisioningExecutions.delete(parsed.data.requestId);
        // 修复原因（2026-12-27）：同 id 的 bind 也会换代；旧执行回执不是当前目录已同步的证据。
        const route = routesBySessionId.get(pending.remoteSessionId);
        if (!route || !isCurrentRoute(route) || route.descriptor !== pending.descriptor ||
            parsed.data.environmentKey !== buildRemoteEnvironmentKey(pending.descriptor.target)) {
          pending.reject(new Error("远程同步回执与当前 scope 不匹配"));
          return;
        }
        const logContext = {
          environmentKey: parsed.data.environmentKey,
          trigger: pending.trigger,
          status: parsed.data.status,
          durationMs: Math.max(0, monotonicNowMs() - pending.startedAtMonotonicMs),
        };
        if (parsed.data.status !== "applied" && parsed.data.status !== "already-applied") {
          const errorCode =
            parsed.data.errorCode ??
            (parsed.data.status === "unsupported"
              ? "capability-unavailable"
              : "target-apply-failed");
          // 首次失败以前在 warning 前返回，连接面板也只剩开始日志，无法区分本地与远端故障。
          // 仅记录经过 schema 校验的阶段码；远端 error 自由文本仍不进入日志或反馈。
          options.logger.warn("[provider-provisioning] Environment sync did not apply", {
            ...logContext,
            errorCode,
          });
          // 失败一律带阶段码交给协调器：lane 据此记录最近结果（数据同步页的唯一数据源），
          // 是否把失败抛给连接发布屏障由协调器按 trigger 决定（只有 environment-online 会抛出）。
          pending.reject(
            new ProviderProvisioningExecutionError(
              `Provider Provisioning ${pending.trigger === "environment-online" ? "首次" : ""}同步失败 (${parsed.data.status}; ${errorCode})`,
              errorCode,
            ),
          );
          return;
        } else {
          options.logger.info("[provider-provisioning] Environment sync completed", logContext);
        }
        pending.resolve();
        return;
      }
      if (parsed.data.type === HostResponseTypes.RemoteWorkspaceConnected) {
        handleConnected(child, webContentsId, parsed.data.requestId, parsed.data.descriptor);
        return;
      }
      if (
        parsed.data.type === HostResponseTypes.RemoteWorkspaceContextBound ||
        parsed.data.type === HostResponseTypes.RemoteWorkspaceContextBindFailed
      ) {
        const key = requestKey(webContentsId, parsed.data.requestId);
        const pending = pendingWorkspaceBindsByRequestKey.get(key);
        if (!pending || pending.route.child !== child || !isCurrentRoute(pending.route)) return;
        pendingWorkspaceBindsByRequestKey.delete(key);
        clearTimeout(pending.timeout);
        if (parsed.data.type === HostResponseTypes.RemoteWorkspaceContextBound) {
          pending.resolve(parsed.data.previousWorkspaceIdentity);
        } else {
          const error = new Error(parsed.data.error) as Error & {
            code?: string;
            retryable?: boolean;
          };
          if (parsed.data.reasonCode) error.code = parsed.data.reasonCode;
          if (parsed.data.retryable !== undefined) error.retryable = parsed.data.retryable;
          pending.reject(error);
        }
        return;
      }
      if (parsed.data.type === HostResponseTypes.RemoteWorkspaceReconnected) {
        handleReconnected(
          child,
          webContentsId,
          parsed.data.previousRemoteSessionId,
          parsed.data.descriptor,
        );
        return;
      }
      if (parsed.data.type === HostResponseTypes.RemoteWorkspaceConnectFailed) {
        const key = requestKey(webContentsId, parsed.data.requestId);
        const pending = pendingByRequestKey.get(key);
        if (!pending || pending.child !== child || pending.phase !== "connecting") return;
        pendingByRequestKey.delete(key);
        emitConnectionLog(pending.win, {
          requestId: pending.requestId,
          level: remoteConnectionFailureLogLevel(parsed.data.reasonCode ?? ""),
          message: sanitizeRemoteConnectionLog(parsed.data.error),
        });
        const error = new Error(parsed.data.error) as Error & {
          code?: string;
          retryable?: boolean;
          profileId?: string;
          resolvedWslTarget?: Required<Extract<RemoteTarget, { kind: "wsl" }>>;
        };
        if (parsed.data.reasonCode) error.code = parsed.data.reasonCode;
        if (parsed.data.retryable !== undefined) error.retryable = parsed.data.retryable;
        if (parsed.data.profileId) error.profileId = parsed.data.profileId;
        if (parsed.data.resolvedWslTarget) error.resolvedWslTarget = parsed.data.resolvedWslTarget;
        pending.reject(error);
        return;
      }
      if (parsed.data.type === HostResponseTypes.RemoteWorkspaceClosed) {
        handleClosed(child, webContentsId, parsed.data);
      }
    });
    child.once("exit", () => {
      for (const [id, route] of releasingRoutes) {
        if (route.child === child) releasingRoutes.delete(id);
      }
      const error = new Error("窗口 Local Host 已退出");
      for (const [key, pending] of pendingProjectNavigations) {
        if (pending.child !== child) continue;
        pendingProjectNavigations.delete(key);
        pending.reject(error);
      }

      for (const [requestId, pendingExecution] of pendingProviderProvisioningExecutions) {
        if (pendingExecution.child !== child) continue;
        pendingProviderProvisioningExecutions.delete(requestId);
        pendingExecution.reject(error);
      }
      for (const [key, pending] of Array.from(pendingByRequestKey)) {
        if (pending.child === child) {
          pendingByRequestKey.delete(key);
          pending.reject(error);
        }
      }
      for (const [key, pending] of Array.from(pendingWorkspaceBindsByRequestKey)) {
        if (pending.route.child !== child) continue;
        pendingWorkspaceBindsByRequestKey.delete(key);
        clearTimeout(pending.timeout);
        pending.reject(error);
      }
      for (const [sessionId, route] of Array.from(routesBySessionId)) {
        if (route.child !== child) continue;
        retireActiveRoute(route, "host-exit", () => {
          routesBySessionId.delete(sessionId);
        }, error);
        if (route.pendingRendererAttachment) {
          clearTimeout(route.pendingRendererAttachment.timeout);
          route.pendingRendererAttachment.reject(error);
        }
      }
    });
  }

  async function createRemoteWorkspaceSession(
    win: BrowserWindow,
    target: RemoteTarget,
    requestId?: string,
    context?: RemoteWorkspaceConnectContext,
    lifecycle?: {
      onConnected?: (descriptor: WindowHostRemoteWorkspaceDescriptor) => void;
    },
  ): Promise<string> {
    if (appShutdownStarted) {
      throw new Error("应用正在退出，无法创建远程工作区连接");
    }
    const child = getWindowHost(win);
    const webContentsId = win.webContents.id;
    const resolvedRequestId = requestId ?? randomUUID();
    // Renderer 的请求号可在取消后复用；旧 Host 回执只认本次投递号，日志和取消仍认 Renderer 请求号。
    for (const pending of pendingByRequestKey.values()) {
      if (pending.webContentsId === webContentsId && pending.child === child && pending.requestId === resolvedRequestId)
        throw new Error(`远程连接 requestId 重复，requestId=${resolvedRequestId}`);
    }
    const hostRequestId = randomUUID();
    const key = requestKey(webContentsId, hostRequestId);
    return new Promise<string>((resolve, reject) => {
      const pending: PendingConnect = {
        child,
        phase: "resolving",
        hostRequestId,
        requestId: resolvedRequestId,
        webContentsId,
        win,
        onConnected: lifecycle?.onConnected,
        resolve: (sessionId) => {
          pendingByRequestKey.delete(key);
          resolve(sessionId);
        },
        reject: (error) => {
          pendingByRequestKey.delete(key);
          reject(error);
        },
      };
      pendingByRequestKey.set(key, pending);
      const dispatch = async () => {
        const resolvedTarget = target.kind === "wsl" && options.resolveWslTarget
          ? await options.resolveWslTarget(target)
          : target;
        if (pendingByRequestKey.get(key) !== pending) return;
        if (appShutdownStarted || win.isDestroyed() || win.webContents.isDestroyed() ||
            options.windowHostProcessMap.get(webContentsId) !== child || child.pid == null) {
          throw new Error("窗口 Host 已失效，无法创建远程工作区连接");
        }
        emitConnectionLog(win, {
          requestId: resolvedRequestId,
          level: "info",
          message: `正在通过窗口 Host 连接 ${resolvedTarget.kind} workspace`,
        });
        pending.phase = "connecting";
        child.postMessage({
          type: HostMessageTypes.ConnectRemoteWorkspace,
          requestId: hostRequestId,
          target: resolvedTarget,
          remoteAssets: options.resolveRemoteAssetDirs(),
          ...(context?.workspacePath ? { workspacePath: context.workspacePath } : {}),
          ...(context?.workspaceIdentity ? { workspaceIdentity: context.workspaceIdentity } : {}),
          ...(context?.confirmSourceServerInstall ? { confirmSourceServerInstall: true } : {}),
        });
      };
      void dispatch().catch(pending.reject);
    });
  }

  async function bindRemoteWorkspaceSessionContext(
    sessionId: string,
    context: RemoteWorkspaceSessionContext,
    expectedWebContentsId?: number,
  ): Promise<BindRemoteWorkspaceSessionContextResult> {
    const route = routesBySessionId.get(sessionId);
    if (!route) {
      throw new Error(`未找到远程 workspace session，sessionId=${sessionId}`);
    }
    if (expectedWebContentsId != null && route.webContentsId !== expectedWebContentsId) {
      throw new Error(`远程 workspace session 不属于当前窗口，sessionId=${sessionId}`);
    }
    if (!isCurrentRoute(route)) throw new Error("远程 workspace 路由已失效");
    const requestedWorkspaceIdentity =
      context.workspaceIdentity?.trim() ||
      buildRemoteWorkspaceIdentity(context.workspacePath, route.descriptor.target);
    const workspaceIdentity = route.descriptor.sourceServerId
      ? buildServerRemoteWorkspaceIdentity({
          serverId: route.descriptor.sourceServerId,
          workspacePath: context.workspacePath,
        })
      : requestedWorkspaceIdentity;
    // 旧线路提示只用于 rekey。已知的其他 Source 身份不能先在 Main 被悄悄改写成本机选中的线路。
    if (route.descriptor.target.kind !== "server" &&
        parseRemoteWorkspaceIdentity(requestedWorkspaceIdentity)?.kind === "server" &&
        workspaceIdentity !== requestedWorkspaceIdentity) {
      throw new Error("远程 workspace 身份与当前 Source 不匹配");
    }
    const contextKey = buildWorkspaceContextBindKey({
      workspaceIdentity,
      workspacePurpose: context.workspacePurpose,
    });
    const existingFlight = workspaceContextBindFlightsBySessionId.get(sessionId);
    if (existingFlight) {
      if (existingFlight.route !== route || existingFlight.contextKey !== contextKey) {
        throw new Error(`远程 workspace session 正在绑定其它 context，sessionId=${sessionId}`);
      }
      return await existingFlight.promise;
    }
    const requestedWorkspacePurpose = context.workspacePurpose ?? route.descriptor.workspacePurpose;
    if (
      route.descriptor.workspacePath === context.workspacePath &&
      route.descriptor.workspaceIdentity === workspaceIdentity &&
      (route.descriptor.workspacePurpose ?? "project") === (requestedWorkspacePurpose ?? "project")
    ) {
      // Bug 原因：join caller 在首个 bind 完成后会再次提交同一 context。重复换代
      // attachment 会让并行初始化使用的 services 失效；已绑定 context 只等待当前 candidate ready。
      const descriptor = route.descriptor;
      await waitForRendererAttachmentReady(route);
      assertRouteReady(route, descriptor);
      return createBoundRemoteWorkspaceContextResult(route);
    }
    // 共享目录已经交给 replayable 观察者，桌面不能原地把同一 id 改绑到另一个目录。
    if (route.mobileOnly !== undefined) throw new Error("project.workspace-identity-mismatch");
    const promise = performRemoteWorkspaceSessionContextBind({
      route,
      sessionId,
      context,
      requestedWorkspaceIdentity,
      workspaceIdentity,
    });
    workspaceContextBindFlightsBySessionId.set(sessionId, {
      route,
      contextKey,
      promise,
    });
    try {
      return await promise;
    } finally {
      const current = workspaceContextBindFlightsBySessionId.get(sessionId);
      if (current?.promise === promise) {
        workspaceContextBindFlightsBySessionId.delete(sessionId);
      }
    }
  }

  async function performRemoteWorkspaceSessionContextBind(params: {
    route: RemoteAttachmentRoute;
    sessionId: string;
    context: RemoteWorkspaceSessionContext;
    requestedWorkspaceIdentity: string;
    workspaceIdentity: string;
  }): Promise<BindRemoteWorkspaceSessionContextResult> {
    const { route, sessionId, context, requestedWorkspaceIdentity, workspaceIdentity } = params;
    const { child, descriptor: previousDescriptor } = route;
    const win = BrowserWindow.getAllWindows().find(
      (candidate) => candidate.webContents.id === route.webContentsId,
    );
    if (!isCurrentRoute(route) || !win) {
      throw new Error(`未找到远程 workspace 所属窗口 Host，sessionId=${sessionId}`);
    }
    const requestId = randomUUID();
    const bindRequestKey = requestKey(route.webContentsId, requestId);
    const bindReady = new Promise<string | undefined>((resolve, reject) => {
      const timeout = setTimeout(() => {
        const pending = pendingWorkspaceBindsByRequestKey.get(bindRequestKey);
        if (!pending) return;
        pendingWorkspaceBindsByRequestKey.delete(bindRequestKey);
        try {
          child.postMessage({
            type: HostMessageTypes.CancelRemoteWorkspaceBind,
            requestId,
            remoteSessionId: sessionId,
          });
        } catch (error) {
          options.logger.warn("[window-host-remote] failed to cancel expired bind", error);
        }
        pending.reject(
          Object.assign(
            new Error(
              `workspace bind ACK 超时，sessionId=${sessionId}, timeoutMs=${workspaceBindReadyTimeoutMs}`,
            ),
            {
              // Bug 原因：超时会主动发 CancelRemoteWorkspaceBind，但本地先拒绝了无 code 的
              // Error，Renderer 永远走不到已登记的 bindCanceled i18n 分支。
              code: REMOTE_BIND_CANCELED_ERROR_CODE,
              retryable: true,
            },
          ),
        );
      }, workspaceBindReadyTimeoutMs);
      pendingWorkspaceBindsByRequestKey.set(bindRequestKey, { route, resolve, reject, timeout });
    });
    let previousWorkspaceIdentity: string | undefined;
    try {
      child.postMessage({
        type: HostMessageTypes.BindRemoteWorkspaceContext,
        requestId,
        remoteSessionId: sessionId,
        workspacePath: context.workspacePath,
        workspaceIdentity,
        ...(context.workspacePurpose ? { workspacePurpose: context.workspacePurpose } : {}),
        ...(requestedWorkspaceIdentity !== workspaceIdentity
          ? { routeWorkspaceIdentity: requestedWorkspaceIdentity }
          : {}),
      });
      previousWorkspaceIdentity = await bindReady;
    } finally {
      const pending = pendingWorkspaceBindsByRequestKey.get(bindRequestKey);
      if (pending) clearTimeout(pending.timeout);
      pendingWorkspaceBindsByRequestKey.delete(bindRequestKey);
    }
    if (!isCurrentRoute(route) || route.descriptor !== previousDescriptor) {
      throw new Error("远程 workspace 在绑定期间已换代");
    }
    // Host 已使旧代端口失效，不能让旧 ACK 在新端口交付失败后继续满足 join。
    detachRouteAttachments(route, "workspace-context-bound", new Error("远程 workspace 已重新绑定"));
    route.initialAttachmentReady = undefined;
    route.descriptor = {
      ...previousDescriptor,
      workspacePath: context.workspacePath,
      workspaceIdentity,
      ...(context.workspacePurpose ? { workspacePurpose: context.workspacePurpose } : {}),
      generation: route.descriptor.generation + 1,
    };
    // 同一 parentPort 上 Bind 先于 Attach 处理；IPC 只在 renderer 注册新 port 后返回。
    const bound = route.descriptor;
    await attachRendererPort(win, route, "workspace-context-bound");
    assertRouteReady(route, bound);
    return createBoundRemoteWorkspaceContextResult(route, previousWorkspaceIdentity);
  }

  function createBoundRemoteWorkspaceContextResult(
    route: RemoteAttachmentRoute,
    previousWorkspaceIdentity?: string,
  ): BindRemoteWorkspaceSessionContextResult {
    return {
      ...(route.descriptor.sourceServerId
        ? { sourceServerId: route.descriptor.sourceServerId }
        : {}),
      remoteSessionId: route.descriptor.remoteSessionId,
      workspacePath: route.descriptor.workspacePath!,
      workspaceIdentity: route.descriptor.workspaceIdentity!,
      ...(route.descriptor.workspacePurpose
        ? { workspacePurpose: route.descriptor.workspacePurpose }
        : {}),
      ...(previousWorkspaceIdentity ? { previousWorkspaceIdentity } : {}),
    };
  }

  function reattachRemoteWorkspaceSessionsForWindow(win: BrowserWindow, reason: string): void {
    for (const route of routesBySessionId.values()) {
      if (
        !route.mobileOnly &&
        route.webContentsId === win.webContents.id &&
        isCurrentRoute(route) && (route.connectFinalized || route.pendingRendererAttachment)
      ) {
        void attachRendererPort(win, route, reason).catch((error: unknown) => {
          options.logger.warn("[window-host-remote] renderer reattach failed", {
            sessionId: route.descriptor.remoteSessionId,
            reason,
            error,
          });
        });
      }
    }
  }

  function disposeRemoteWorkspaceSession(sessionId: string, _reason?: string): void {
    // 桌面 ACK 前关闭 A 时 Host 已在 B；ACK 后再次迟到的 A 清理则不再匹配任何路由。
    const route = routesBySessionId.get(sessionId) ?? Array.from(routesBySessionId.values()).find(
      (candidate) => candidate.previousRendererSessionId === sessionId,
    );
    if (!route || route.mobileOnly) return;
    releaseDesktopRoute(route, new Error("远程 workspace session 已释放"));
  }

  function releaseDesktopRoute(route: RemoteAttachmentRoute, error: Error): void {
    // 修复原因（2026-12-27）：桌面端口与手机端口各自交付。桌面关闭或 ACK 失败不能连带释放共享 scope。
    if (route.mobileOnly === false) {
      route.mobileOnly = true;
      route.connectFinalized = true;
      route.initialAttachmentReady = undefined;
      route.previousRendererSessionId = undefined;
      rejectRouteWaiters(route, error, true);
      detachRouteAttachments(route, "desktop-released", error);
      return;
    }
    retireActiveRoute(route, "disposed", () => routesBySessionId.delete(route.descriptor.remoteSessionId), error);
    detachRouteAttachments(route, "session-disposed", error);
    releaseHostSession(route);
  }

  function releaseHostSession(route: RemoteAttachmentRoute): void {
    if (route.child.pid == null || options.windowHostProcessMap.get(route.webContentsId) !== route.child) return;
    const { remoteSessionId } = route.descriptor;
    releasingRoutes.set(remoteSessionId, route);
    try {
      route.child.postMessage({
        type: HostMessageTypes.DisposeRemoteWorkspaceSession,
        requestId: randomUUID(),
        remoteSessionId,
      });
    } catch (error) {
      releasingRoutes.delete(remoteSessionId);
      options.logger.warn("[window-host-remote] release failed", error);
    }
  }

  function disposeRemoteWorkspaceSessionsForWindow(webContentsId: number): void {
    for (const [id, route] of releasingRoutes) {
      if (route.webContentsId === webContentsId) releasingRoutes.delete(id);
    }
    for (const [key, pending] of pendingProjectNavigations) {
      // closed 时 win.webContents 已可能销毁；用 admission 时的窗口键，不读失效对象。
      if (!key.startsWith(`${webContentsId}\0`)) continue;
      pendingProjectNavigations.delete(key);
      pending.reject(new Error("窗口已关闭，项目导航已取消"));
    }

    for (const [sessionId, route] of Array.from(routesBySessionId)) {
      if (route.webContentsId !== webContentsId) continue;
      retireActiveRoute(route, "window-closed", () => {
        routesBySessionId.delete(sessionId);
      });
      route.providerProvisioningDispose?.();
      // 窗口销毁不再保证 Host 同时退出；只摘掉本窗口端口，不向 Source 发送停止命令。
      detachRouteAttachments(route, "window-closed", new Error("窗口已关闭，attachment 已取消"));
    }
    for (const [key, pending] of Array.from(pendingByRequestKey)) {
      if (pending.webContentsId !== webContentsId) continue;
      pendingByRequestKey.delete(key);
      pending.reject(new Error("窗口已关闭，远程连接已取消"));
    }
    for (const [key, pending] of Array.from(pendingWorkspaceBindsByRequestKey)) {
      if (!key.startsWith(`${webContentsId}\0`)) continue;
      pendingWorkspaceBindsByRequestKey.delete(key);
      clearTimeout(pending.timeout);
      pending.reject(new Error("窗口已关闭，workspace bind 已取消"));
    }
  }

  function cancelPendingRemoteWorkspaceSessionsForWindow(
    webContentsId: number,
    _reason: string,
    requestId?: string,
  ): void {
    const cancelOnHost = (child: ElectronUtilityProcess, hostRequestId: string) => {
      if (child.pid == null || options.windowHostProcessMap.get(webContentsId) !== child) return;
      try {
        child.postMessage({ type: HostMessageTypes.CancelRemoteWorkspaceConnect, requestId: hostRequestId });
      } catch (error) {
        options.logger.warn("[window-host-remote] failed to cancel pending connect", error);
      }
    };
    const cancelled = Object.assign(new Error("远程连接已取消"), { code: "remote-connection-canceled" });
    const cancelUnobservedDesktop = (route: RemoteAttachmentRoute) => {
      // 修复原因（2026-12-27）：两种桌面入口共用首个端口，任何一边仍在等待都不能拆它。
      if (route.connectFinalized || route.previousRendererSessionId || !isCurrentRoute(route) ||
          Array.from(pendingByRequestKey.values()).some((other) => other.route === route) ||
          Array.from(pendingProjectNavigations.values()).some((other) =>
            other.route === route && other.clientMode === "desktop-continuous")) return;
      if (route.mobileOnly === false) return releaseDesktopRoute(route, cancelled);
      retireActiveRoute(route, "connect-cancelled", () => routesBySessionId.delete(route.descriptor.remoteSessionId), cancelled);
      detachRouteAttachments(route, "connect-cancelled", cancelled);
    };
    for (const [key, pending] of pendingProjectNavigations) {
      if (!key.startsWith(`${webContentsId}\0`) || (requestId && pending.requestId !== requestId)) continue;
      pendingProjectNavigations.delete(key);
      pending.reject(cancelled);
      if (!pending.route) cancelOnHost(pending.child, pending.hostRequestId);
      else if (pending.clientMode === "desktop-continuous") cancelUnobservedDesktop(pending.route);
    }
    for (const pending of pendingByRequestKey.values()) {
      if (pending.webContentsId !== webContentsId || (requestId && pending.requestId !== requestId)) continue;
      // 先结算本次等待，不依赖 WSL 解析、Host ACK 或首次同步回执。Host 只认本次投递号。
      pending.reject(cancelled);
      if (pending.phase === "connecting") cancelOnHost(pending.child, pending.hostRequestId);
      if (pending.route) cancelUnobservedDesktop(pending.route);
    }
  }

  function hasRemoteWorkspaceSessionForTarget(
    win: BrowserWindow,
    target: RemoteTarget,
    context?: RemoteWorkspaceSessionContext,
  ): boolean {
    const workspaceKey = context ? resolveWorkspaceKey(context) : undefined;
    return Array.from(routesBySessionId.values()).some(
      (route) =>
        route.webContentsId === win.webContents.id &&
        isCurrentRoute(route) &&
        isSameRemoteTarget(route.descriptor.target, target) &&
        (!workspaceKey ||
          resolveWorkspaceKey({
            workspacePath: route.descriptor.workspacePath ?? "",
            workspaceIdentity: route.descriptor.workspaceIdentity,
          }) === workspaceKey),
    );
  }

  function attachRemoteWorkspaceSessionHost(params: {
    windowId: number;
    remoteSessionId: string;
    workspacePath: string;
    workspaceIdentity: string;
    workspaceKey: string;
    clientMode: "web-remote-replayable";
    terminalOwnerId?: string;
  }): {
    process: ElectronUtilityProcess;
    port: MessagePortMain;
  } {
    const route = routesBySessionId.get(params.remoteSessionId);
    if (!route) {
      throw Object.assign(
        new Error(`未找到远程 workspace session，sessionId=${params.remoteSessionId}`),
        {
          code: "REMOTE_SESSION_MISSING" as const,
        },
      );
    }
    if (!isCurrentRoute(route)) {
      throw Object.assign(new Error("远程 workspace source 当前离线"), {
        code: "REMOTE_SESSION_OFFLINE" as const,
      });
    }
    const win = BrowserWindow.fromId(params.windowId);
    if (!win || win.webContents.id !== route.webContentsId) {
      throw Object.assign(new Error("远程 workspace session 不属于当前窗口"), {
        code: "REMOTE_SESSION_WINDOW_MISMATCH" as const,
      });
    }
    const descriptor = route.descriptor;
    if (
      params.clientMode !== "web-remote-replayable" ||
      workspaceContextBindFlightsBySessionId.has(params.remoteSessionId) ||
      descriptor.workspacePath !== params.workspacePath ||
      descriptor.workspaceIdentity !== params.workspaceIdentity ||
      params.workspaceKey !== params.workspaceIdentity
    ) {
      throw Object.assign(new Error("远程 workspaceKey 与 logical session 不匹配。"), {
        code: "REMOTE_WORKSPACE_IDENTITY_MISMATCH" as const,
      });
    }
    const process = route.child;
    const { port1, port2 } = createMessageChannel();
    const attachmentId = randomUUID();
    const request = {
      type: HostMessageTypes.AttachServicePort,
      requestId: randomUUID(),
      attachmentId,
      clientMode: params.clientMode,
      ...(params.terminalOwnerId ? { terminalOwnerId: params.terminalOwnerId } : {}),
      scope: {
        kind: "remote",
        ...(descriptor.sourceServerId ? { sourceServerId: descriptor.sourceServerId } : {}),
        remoteSessionId: params.remoteSessionId,
        workspacePath: params.workspacePath,
        workspaceIdentity: params.workspaceIdentity,
      },
    };
    try {
      process.postMessage(request, [port2]);
      route.mobileOnly ??= false;
      return { process, port: port1 };
    } catch (error) {
      // 修复原因（2026-12-27）：投递抛错时两个端口仍可能由 Main 持有，不能连带拆除桌面端口。
      detachServicePort(process, attachmentId, "replayable-delivery-failed");
      closeMessagePort(port1);
      closeMessagePort(port2);
      throw error;
    }
  }

  function prepareProjectWorkspace(
    win: BrowserWindow,
    request: HostProjectWorkspaceNavigationInput,
    requestId: string = randomUUID(),
    clientMode: HostProjectWorkspaceClientMode = "web-remote-replayable",
  ): Promise<HostPreparedProjectWorkspace> {
    if (appShutdownStarted || win.isDestroyed() || win.webContents.isDestroyed())
      return Promise.reject(new Error("窗口已关闭，项目导航已取消"));
    const child = getWindowHost(win);
    const hostRequestId = randomUUID();
    const key = requestKey(win.webContents.id, hostRequestId);
    if (Array.from(pendingProjectNavigations.values()).some(
      (pending) => pending.child === child && pending.win === win && pending.requestId === requestId,
    ))
      return Promise.reject(new Error("项目导航 requestId 重复"));
    return new Promise((resolve, reject) => {
      pendingProjectNavigations.set(key, {
        child,
        win,
        requestId,
        hostRequestId,
        clientMode,
        hostId: request.hostId ?? "local",
        resolve,
        reject,
      });
      try {
        child.postMessage({
          type: HostMessageTypes.PrepareProjectWorkspace,
          ...request,
          requestId: hostRequestId,
          // clientMode 只在 Main trusted entry 选择；renderer IPC 不能提交或覆盖它。
          clientMode,
        });
      } catch (error) {
        pendingProjectNavigations.delete(key);
        reject(error);
      }
    });
  }

  function resolveAutomationHost(workspaceIdentity: string): ElectronUtilityProcess | undefined {
    const identity = workspaceIdentity.trim();
    // Automation 只能消费 Host 已经确认过的远端 identity；禁止把裸路径、旧 route hint
    // 或可编辑 target 猜成执行目标，避免定时任务落到本机或另一台 Source。
    if (!identity || !parseRemoteWorkspaceIdentity(identity)) return undefined;
    const candidates = Array.from(routesBySessionId.values()).filter((route) => {
      if (
        route.descriptor.workspaceIdentity?.trim() !== identity ||
        route.attachmentState !== "attachable" ||
        !isCurrentRoute(route) ||
        route.child.pid == null
      ) {
        return false;
      }
      // route 只在当前 Host 映射和当前 session descriptor 同时成立时可执行；
      // pid 检查挡住 child 已退出但 Electron 映射尚未来得及清理的窄窗口。
      return options.windowHostProcessMap.get(route.webContentsId) === route.child;
    });
    // 同一 identity 命中多个窗口/Source 时不猜。调用方必须等唯一当前 route 或显式修复冲突。
    return candidates.length === 1 ? candidates[0]!.child : undefined;
  }

  registerDesktopProjectWorkspaceNavigationIpc({
    prepareProjectWorkspace: (win, request, requestId) =>
      prepareProjectWorkspace(win, request, requestId, "desktop-continuous"),
  });

  return {
    prepareProjectWorkspace,
    createRemoteWorkspaceSession,
    attachRemoteWorkspaceSessionHost,
    bindRemoteWorkspaceSessionContext,
    confirmRendererAttachmentReady,
    reattachRemoteWorkspaceSessionsForWindow,
    hasRemoteWorkspaceSessionForTarget,
    resolveAutomationHost,
    disposeRemoteWorkspaceSession,
    disposeRemoteWorkspaceSessionsForWindow,
    /** 数据同步页：按设备读取 Provisioning lane 的最近结果；只在本机 Main → Host 间流转。 */
    getProviderProvisioningLaneStatus: (
      sourceServerId: string,
      options?: { waitForIdle?: boolean },
    ) => providerProvisioningCoordinator.getLaneStatus(sourceServerId, options),
    /** 数据同步页「重试」：复用同一条 single-flight lane 的尾随同步。 */
    retryProviderProvisioning: (sourceServerId: string) =>
      providerProvisioningCoordinator.retry(sourceServerId),
    disposeAllAndWaitForAppShutdown: async (_reason: string) => {
      appShutdownStarted = true;
      const error = new Error("应用正在退出，远程连接已取消");
      for (const pending of pendingProjectNavigations.values()) pending.reject(error);
      pendingProjectNavigations.clear();
      for (const pending of pendingByRequestKey.values()) pending.reject(error);
      pendingByRequestKey.clear();
      for (const pending of pendingWorkspaceBindsByRequestKey.values()) {
        clearTimeout(pending.timeout);
        pending.reject(error);
      }
      pendingWorkspaceBindsByRequestKey.clear();
      for (const [sessionId, route] of Array.from(routesBySessionId)) {
        retireActiveRoute(route, "app-shutdown", () => {
          routesBySessionId.delete(sessionId);
        });
        route.providerProvisioningDispose?.();
        if (!route.pendingRendererAttachment) continue;
        clearTimeout(route.pendingRendererAttachment.timeout);
        route.pendingRendererAttachment.reject(error);
      }
      routesBySessionId.clear();
    },
    cancelPendingRemoteWorkspaceSessionsForWindow,
    handleWorkspaceRunningTaskCountChanged: () => {
      // Running-task 事实现在由窗口 Host registry/ControllerProjection 持有；Main 不再维护 WSL pool。
    },
  };
}

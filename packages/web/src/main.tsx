import "core-js/stable/array/to-sorted";
import "core-js/stable/array/to-reversed";
import "core-js/stable/object/group-by";
import { useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { serverRemoteAnonymousInfoSchema, serverRemoteInfoSchema } from "@zcode/shared";
import {
  createSurfaceServiceAccess,
  getSessionOperationIdentity,
  ServiceConnectionError,
} from "@zcode/client";
import {
  AppErrorBoundary,
  Button,
  Root,
  ZCodeIntlProvider,
  generateMobileDeviceFingerprint,
  setStreamClientId,
  useZCodeIntl,
  type Theme,
} from "@zcode/ui";
import {
  DiffsWorkerPoolProvider,
  PlatformProvider,
  ServiceProvider,
  SessionPane,
  StoreProvider,
  TabStoreProvider,
  TooltipProvider,
  V4PaneConversationProvider,
} from "@zcode/ui/replay";
import {
  bindWebAttachment,
  createWebPlatform,
  hasExactServerRemoteInfoValues,
  prepareWebAttachment,
  WebTargetChangedError,
  webTarget,
} from "#src/platform/index.js";
import type { WebAttachment, WebSessionLink } from "#src/platform/contract.js";
import {
  createWebSessionAttachController,
  parseWebSessionAttachUrl,
  WebSessionAttachError,
  type WebSessionAttachController,
} from "./session-attach/index.js";
import "./styles.css";

const VALID_THEMES = new Set<Theme>(["light", "dark", "system", "zai-light", "zai-dark"]);

function resolveWebThemePreference(defaultTheme: Theme = "zai-dark"): Theme {
  try {
    const saved = localStorage.getItem("zcode-theme");
    if (saved && VALID_THEMES.has(saved as Theme)) return saved as Theme;
  } catch {
    // 部分 WebView 禁用本地存储；主题读取失败不能让应用在发起挂接之前白屏。
    return defaultTheme;
  }
  return defaultTheme;
}

{
  const saved = resolveWebThemePreference();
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
  document.documentElement.classList.toggle("dark", resolved === "dark");
  document.documentElement.classList.toggle("theme-zai-light", appliedTheme === "zai-light");
  document.documentElement.classList.toggle("theme-zai-dark", appliedTheme === "zai-dark");
}

// undefined 是原工作台；无效的定向链接必须显式拒绝，不能当成普通打开。
const attachUrl = parseWebSessionAttachUrl(new URL(window.location.href));
const sessionLink: WebSessionLink | null | undefined = attachUrl.kind === "attach"
  ? attachUrl.link
  : attachUrl.kind === "invalid"
    ? null
    : undefined;
const root = createRoot(document.getElementById("root")!);
setStreamClientId(generateMobileDeviceFingerprint());

document.title = "ZCode";

const platform = createWebPlatform();
const wsUrl = `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}/ws`;
// 修复原因（2026-12-28）：仅普通工作台创建此槽；定向页由 controller 独占，无效链接不建槽。
const access = sessionLink === undefined ? createSurfaceServiceAccess({ kind: "websocket", url: wsUrl }) : undefined;
// 只描述页面类型，不从 UA 推断角色、连接地址、工作区或投递模式。
const clientKind = /\bZCodeAndroid\//.test(navigator.userAgent)
  ? "mobileApp"
  : /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
    ? "mobileRemote"
    : "web";

type ConnectionNotice =
  | "remote.status.connecting"
  | "remote.status.failed"
  | "remote.status.offline"
  | "remote.error.authenticationUnsupported"
  | "remote.error.hostKeyChanged"
  | "remote.error.connectionCanceled.reason"
  | "remote.error.bindSessionMissing";

function requiresRefresh(notice: ConnectionNotice): boolean {
  return notice === "remote.error.authenticationUnsupported" || notice === "remote.error.hostKeyChanged";
}

function ConnectionDialog({
  notice,
  retained,
  attempt,
}: {
  notice: ConnectionNotice;
  retained: boolean;
  attempt?: AbortController;
}) {
  const { intl } = useZCodeIntl();
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    // 共享审批弹窗可能 portal 到 body，仅禁用 Root 里的输入框挡不住旧权限按钮。
    // 原生模态框让其余文档（包括 portal）失去交互，但不销毁最后一次真实投影。
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog
      id="web-connection-dialog"
      ref={dialog}
      aria-labelledby="web-connection-title"
      onCancel={(event) => event.preventDefault()}
      className="pointer-events-auto m-auto w-[min(24rem,90vw)] rounded-xl border border-border bg-surface p-5 text-foreground shadow-lg backdrop:bg-background/50"
    >
      <h1 id="web-connection-title" role="status" className="text-ui-lg font-semibold">
        {intl.formatMessage({ id: notice })}
      </h1>
      {retained ? (
        <p className="mt-2 text-ui-base text-foreground-subtle">
          {intl.formatMessage({ id: "remote.conversation.sendUnavailable" })}
        </p>
      ) : null}
      {notice === "remote.status.connecting" ? (
        <Button className="mt-4" variant="outline" onClick={() => cancelConnect(attempt)}>
          {intl.formatMessage({ id: "remote.action.cancel" })}
        </Button>
      ) : requiresRefresh(notice) ? (
        <Button className="mt-4" onClick={() => window.location.reload()}>
          {intl.formatMessage({ id: "common.refresh" })}
        </Button>
      ) : notice !== "remote.error.bindSessionMissing" ? (
        <Button className="mt-4" onClick={() => void connect()}>
          {intl.formatMessage({ id: "remote.conversation.reconnect" })}
        </Button>
      ) : null}
    </dialog>
  );
}

const page = new AbortController();
let attached: WebAttachment | undefined;
let current: AbortController | undefined;
let backgroundAttempt: AbortController | undefined;
let suspended = false;
let frozen = false;
let recovery: "automatic" | "manual" | "reload" = "automatic";
// Android 没有默认网络时仍可访问本机调试页。这里只忽略网络提示，实际连接仍须通过
// 同源 server-info、SDK 和 Source 校验，绝不从设备标记或路径推导权限。
const localWebView = clientKind === "mobileApp" &&
  ["localhost", "127.0.0.1", "10.0.2.2"].includes(window.location.hostname);
let offline = !localWebView && navigator.onLine === false;
const attachController: WebSessionAttachController | undefined = sessionLink
  ? createWebSessionAttachController({
      link: sessionLink,
      websocketUrl: wsUrl,
      clientKind,
      signal: page.signal,
    })
  : undefined;
attachController?.onDidChange((change) => {
  // 修复原因（2026-12-28）：ready 通知先于 connect 返回，旧代关闭也可迟到。只让本次
  // 尝试发布新挂接；事件只更新已交付的同代只读状态，不能代替 SessionLease 补帧。
  if (!current || !attached || change.generation !== attached.generation) return;
  if (change.phase === "ready" && isCurrentAttachment()) {
    render();
  } else if (change.phase === "offline" && change.previous === "ready" &&
      attachController.phase === "offline" && attachController.attachment === attached) {
    disconnect("remote.status.offline");
  }
});

function AttachedSession({ attachment }: { attachment: WebAttachment }) {
  const { intl } = useZCodeIntl();
  const { services, target, clientNamespace } = attachment;
  const session = target.session;
  if (!session) return null;
  const { path, workspaceIdentity, remoteSessionId } = session.route;
  const scope = { workspacePath: path, workspaceIdentity, remoteSessionId };
  // 修复原因（2026-12-27）：完整 Root 会启动草稿、索引与后台写入。定向页只挂已有 pane，
  // 不用物理代作 key；原 registry 和 SessionLease 负责重订阅、补帧及迟到 ACK 回收。
  return (
    <TooltipProvider>
      <ServiceProvider services={services} composerClientNamespace={clientNamespace}>
        <PlatformProvider platform={platform}>
          <StoreProvider broadcastService={services.broadcastService}>
            <TabStoreProvider>
              <DiffsWorkerPoolProvider>
                <main className="flex h-full min-h-0 min-w-0 flex-col bg-background text-foreground">
                  <V4PaneConversationProvider scope={scope} sessionId={session.sessionId}>
                    <SessionPane
                      {...scope}
                      paneId="web-attachment"
                      sessionId={session.sessionId}
                      compactForRemoteControl={clientKind !== "web"}
                      readOnly={session.readOnly}
                      readOnlyReason={session.readOnly
                        ? intl.formatMessage({ id: "conversationShare.manage.importReadonly" })
                        : undefined}
                    />
                  </V4PaneConversationProvider>
                </main>
              </DiffsWorkerPoolProvider>
            </TabStoreProvider>
          </StoreProvider>
        </PlatformProvider>
      </ServiceProvider>
    </TooltipProvider>
  );
}

function render(notice?: ConnectionNotice): void {
  const services = attached?.services;
  const workspace = attached?.target.routes[0];
  root.render(
    <ZCodeIntlProvider
      settingService={sessionLink ? undefined : services?.settingService}
      broadcastService={sessionLink ? undefined : services?.broadcastService}
    >
      {attached?.target.session ? (
        <AppErrorBoundary>
          <AttachedSession attachment={attached} />
        </AppErrorBoundary>
      ) : services ? (
        <AppErrorBoundary>
          <Root
            services={services}
            platform={platform}
            initialWorkspaceAbsPath={workspace?.path}
            initialWorkspaceIdentity={workspace?.workspaceIdentity}
            composerClientNamespace={attached?.clientNamespace}
            isDesktop={false}
            preferDirectoryBrowser
            supportsEmbeddedBrowser={false}
            allowRemoteWorkspace={false}
          />
        </AppErrorBoundary>
      ) : null}
      {notice ? (
        <ConnectionDialog notice={notice} retained={Boolean(services)} attempt={current} />
      ) : null}
    </ZCodeIntlProvider>,
  );
}

function isCurrentAttachment(): boolean {
  // 修复原因（2026-12-27）：定向页的绑定信号与页面尝试不同；迟到取消和全局交互必须认同一代。
  if (!attached || attached.signal.aborted) return false;
  return attachController
    ? attachController.phase === "ready" && attachController.attachment === attached
    : current?.signal === attached.signal;
}

function cancelConnect(attempt?: AbortController): void {
  // 旧对话框的取消不能撤掉刚刚开始的下一次尝试。
  if (!attempt || current !== attempt || isCurrentAttachment()) return;
  disconnect("remote.error.connectionCanceled.reason");
}

function disconnect(notice: ConnectionNotice): void {
  const retired = current;
  current = undefined;
  backgroundAttempt = undefined;
  // 认证已撤销或来源发生变化时，旧投影也不再允许留屏。不能在同一页面里换主体复用旧缓存。
  if (sessionLink) {
    if (requiresRefresh(notice) || notice === "remote.error.bindSessionMissing") {
      recovery = "reload";
      attachController?.dispose();
      attached = undefined;
    } else {
      recovery = notice === "remote.status.offline" || notice === "remote.status.failed"
        ? "automatic"
        : "manual";
      attachController?.disconnect(new Error(notice));
    }
  } else if (requiresRefresh(notice) || notice === "remote.error.bindSessionMissing") {
    recovery = "reload";
    access?.dispose();
    attached = undefined;
  } else {
    recovery = notice === "remote.status.offline" || notice === "remote.status.failed"
      ? "automatic"
      : "manual";
    access?.disconnect();
  }
  retired?.abort();
  if (!current && !page.signal.aborted) render(notice);
}

async function connect(): Promise<void> {
  if (current || suspended || frozen || page.signal.aborted || recovery === "reload") return;
  // 独立 Server 已移除临时远端 runtime 路由。旧链接既不能插值拼接 WS 路径，也不能落回本机。
  if (sessionLink === null) return disconnect("remote.error.bindSessionMissing");
  if (offline) return disconnect("remote.status.offline");
  recovery = "automatic";
  const attempt = new AbortController();
  current = attempt;
  // 修复原因（2026-12-29）：连接尝试在多个异步边界重复检查当前引用；集中纯同步判定，保留每个边界原有的时序门禁。
  const isStaleAttempt = (): boolean => current !== attempt;
  const { signal } = attempt;
  render("remote.status.connecting");
  try {
    if (attachController) {
      const next = await (attached ? attachController.reconnect() : attachController.connect());
      if (isStaleAttempt()) return;
      // 修复原因（2026-12-28）：SDK ready 到页面接管之间也会断线，不能用已撤销的
      // replayable 代理解锁旧投影。沿用原 pane，由共享投影按已应用水位重新订阅。
      if (next.signal.aborted || attachController.phase !== "ready" ||
          attachController.attachment !== next || (attached && next.generation <= attached.generation)) {
        return disconnect("remote.status.offline");
      }
      attached = next;
      return render();
    }
    if (!access) return disconnect("remote.status.failed");
    const response = await fetch("/api/server-info", {
      cache: "no-store",
      mode: "same-origin",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal,
    });
    if (current !== attempt) return;
    if (response.status === 401 || response.status === 403) {
      return disconnect("remote.error.authenticationUnsupported");
    }
    if (!response.ok) return disconnect("remote.status.failed");
    const payload: unknown = await response.json();
    if (current !== attempt) return;
    // 匿名 schema 会忽略额外字段，也能匹配已认证且 authRequired=true 的完整描述。
    // 必须先认完整目标；匿名响应只能提示认证，不能降级到本机或缺省目录。
    const info = serverRemoteInfoSchema.safeParse(payload);
    if (!info.success) {
      return disconnect(
        serverRemoteAnonymousInfoSchema.safeParse(payload).success
          ? "remote.error.authenticationUnsupported"
          : "remote.status.failed",
      );
    }
    // 修复原因（2026-12-28）：schema 的 trim 结果不能代表 Source 原值；
    // 先拒绝被归一化的设备/工作区回包，再生成当前代 target。
    if (!hasExactServerRemoteInfoValues(payload)) {
      return disconnect("remote.status.failed");
    }
    const target = webTarget(info.data, attached?.target, sessionLink);
    const connection = await (attached ? access.reconnect() : access.connect());
    if (current !== attempt) return;
    const { generation } = connection;
    if (access.current !== connection || (attached && generation <= attached.generation)) {
      return disconnect("remote.status.failed");
    }
    // SDK 在释放监听之前先进入 closing；不能等原生 close 才封住审批和旧代理。
    const closing = connection.onDidChangeState((event) => {
      if (isStaleAttempt() || event.generation !== generation ||
          (event.state !== "closing" && event.state !== "closed")) return;
      disconnect(attached ? "remote.status.offline" : "remote.status.failed");
    });
    signal.addEventListener("abort", () => closing.dispose(), { once: true });
    const next = await prepareWebAttachment(
      target,
      {
        services: connection.services,
        onReadOnly() {
          if (current === attempt && attached?.signal === signal) render();
        },
        captureStaleWriteError(request) {
          if (!request) {
            return (outcome) => new ServiceConnectionError("stale_connection", generation, outcome);
          }
          try {
            const operation = getSessionOperationIdentity(request);
            return (outcome) => new ServiceConnectionError("stale_connection", generation, outcome, { operation });
          } catch (cause) {
            throw new ServiceConnectionError("invalid_operation_identity", generation, "not-started", { cause });
          }
        },
      },
      signal,
      clientKind,
      generation,
      attached,
    );
    if (current !== attempt) return;
    const capabilities = connection.capabilities;
    if (
      access.current !== connection ||
      capabilities?.connectionId !== next.connectionId ||
      capabilities.clientMode !== "web-remote-replayable" ||
      capabilities.deliveryProfile !== "replayable"
    ) {
      return disconnect("remote.status.failed");
    }
    // 注册表同步发布会唤醒旧树。将它和 Root 的新 props 放在同一次提交，避免旧弹窗抢先解锁。
    // 不给 Root 换 key：选择与草稿属于逻辑目标，重订阅/水位修复属于共享投影。
    flushSync(() => {
      if (isStaleAttempt()) return;
      bindWebAttachment(next);
      if (isStaleAttempt()) return;
      if (access.current !== connection) throw new Error("fault.connection.staleWorkspace");
      attached = { ...next, generation };
      render();
    });
  } catch (error) {
    // 网络错误可能包含服务地址和对端消息，界面只展示本地化状态，不泄漏连接细节。
    if (current !== attempt) return;
    if (sessionLink && error instanceof WebSessionAttachError) {
      const notice: ConnectionNotice = error.code === "authentication"
        ? "remote.error.authenticationUnsupported"
        : error.code === "missingSession"
          ? "remote.error.bindSessionMissing"
          : error.code === "aborted"
            ? "remote.error.connectionCanceled.reason"
            : error.code === "invalidTarget"
              ? "remote.error.hostKeyChanged"
              : "remote.status.failed";
      return disconnect(notice);
    }
    if (error instanceof WebTargetChangedError && error.message === "remote.error.bindSessionMissing") {
      return disconnect("remote.error.bindSessionMissing");
    }
    disconnect(
      error instanceof WebTargetChangedError ? "remote.error.hostKeyChanged" : "remote.status.failed",
    );
  }
}

const pageEvents = { signal: page.signal };
// 断线到 React 提交 showModal 之间仍可能点击 portal 或按回车提交旧审批。
// 在 Root 注册全局快捷键前拦截，保留重连按钮的原生键盘激活和点击。
function blockRetiredInteraction(event: Event): void {
  if (recovery !== "reload" && ((!sessionLink && !attached) || isCurrentAttachment())) return;
  const inDialog = event.target instanceof Element && event.target.closest("#web-connection-dialog");
  if (inDialog && event.type !== "keydown") return;
  if (!inDialog) event.preventDefault();
  event.stopImmediatePropagation();
}
for (const type of ["keydown", "click", "submit"]) {
  window.addEventListener(type, blockRetiredInteraction, { ...pageEvents, capture: true });
}

function resume(): void {
  if (recovery === "automatic" && !offline && !document.hidden) void connect();
}

window.addEventListener("offline", () => {
  if (localWebView) return;
  offline = true;
  if (current) disconnect("remote.status.offline");
}, pageEvents);
window.addEventListener("online", () => {
  offline = false;
  resume();
}, pageEvents);

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    // 移动系统也会静默挂起等待 open / Initialize 的连接。只替换入后台时的那一次尝试。
    backgroundAttempt = clientKind !== "web" ? current : undefined;
    return;
  }
  const retired = backgroundAttempt;
  backgroundAttempt = undefined;
  if (retired && retired === current) disconnect("remote.status.offline");
  resume();
}, pageEvents);
document.addEventListener("freeze", () => {
  frozen = true;
  if (current) disconnect("remote.status.offline");
}, pageEvents);
document.addEventListener("resume", () => {
  frozen = false;
  resume();
}, pageEvents);
window.addEventListener("pagehide", (event) => {
  suspended = true;
  if (!event.persisted) page.abort();
  if (current) disconnect("remote.status.offline");
  // BFCache 保留树与恢复监听，真正离开才卸载。两条路径都不调用停止/释放会话的 RPC。
  if (!event.persisted) {
    if (sessionLink) attachController?.dispose();
    else access?.dispose();
    root.unmount();
    attached = undefined;
  }
}, pageEvents);
window.addEventListener("pageshow", (event) => {
  if (!event.persisted) return;
  suspended = false;
  frozen = false;
  resume();
}, pageEvents);
void connect();

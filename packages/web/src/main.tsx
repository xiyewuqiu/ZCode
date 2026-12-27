import "core-js/stable/array/to-sorted";
import "core-js/stable/array/to-reversed";
import "core-js/stable/object/group-by";
import { useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { serverRemoteAnonymousInfoSchema, serverRemoteInfoSchema } from "@zcode/shared";
import { createSurfaceServiceAccess } from "@zcode/client";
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
  bindWebAttachment,
  createWebPlatform,
  prepareWebAttachment,
  WebTargetChangedError,
  webTarget,
} from "#src/platform/index.js";
import type { WebAttachment } from "#src/platform/contract.js";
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

const root = createRoot(document.getElementById("root")!);
setStreamClientId(generateMobileDeviceFingerprint());

document.title = "ZCode";

const platform = createWebPlatform();
const wsUrl = `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}/ws`;
// 物理代、Initialize 等待和 pending RPC 都由 SDK 管理；不缓存或改绑旧 services。
const access = createSurfaceServiceAccess({ kind: "websocket", url: wsUrl });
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
      ) : notice !== "remote.error.bindSessionMissing" ? (
        <Button className="mt-4" onClick={() => void connect()}>
          {intl.formatMessage({ id: "remote.conversation.reconnect" })}
        </Button>
      ) : null}
    </dialog>
  );
}

const page = new AbortController();
let attached: (WebAttachment & { generation: number }) | undefined;
let current: AbortController | undefined;
let backgroundAttempt: AbortController | undefined;
let suspended = false;
let frozen = false;
let manualOnly = false;
let offline = navigator.onLine === false;

function render(notice?: ConnectionNotice): void {
  const services = attached?.services;
  const workspace = attached?.target.routes[0];
  root.render(
    <ZCodeIntlProvider
      settingService={services?.settingService}
      broadcastService={services?.broadcastService}
    >
      {services ? (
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

function cancelConnect(attempt?: AbortController): void {
  // 旧对话框的取消不能撤掉刚刚开始的下一次尝试。
  if (!attempt || current !== attempt || attempt.signal === attached?.signal) return;
  disconnect("remote.error.connectionCanceled.reason");
}

function disconnect(notice: ConnectionNotice): void {
  const retired = current;
  current = undefined;
  manualOnly = notice !== "remote.status.offline" && notice !== "remote.status.failed";
  // 先撤销 SDK 连接（含等待 open / Initialize），再收回该代注册；旧 close 不得清新槽。
  access.disconnect();
  retired?.abort();
  if (!current && !page.signal.aborted) render(notice);
}

async function connect(): Promise<void> {
  if (current || suspended || frozen || page.signal.aborted) return;
  // 独立 Server 已移除临时远端 runtime 路由。旧链接既不能插值拼接 WS 路径，也不能落回本机。
  if (
    new URLSearchParams(window.location.search).has("remote") ||
    /^\/remote(?:\/|$)/.test(window.location.pathname)
  ) {
    return disconnect("remote.error.bindSessionMissing");
  }
  if (offline) return disconnect("remote.status.offline");
  manualOnly = false;
  const attempt = new AbortController();
  current = attempt;
  const { signal } = attempt;
  render("remote.status.connecting");
  try {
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
    const target = webTarget(info.data, attached?.target);
    const connection = await access.connect();
    if (current !== attempt) return;
    const { generation } = connection;
    if (access.current !== connection || (attached && generation <= attached.generation)) {
      return disconnect("remote.status.failed");
    }
    const closed = connection.onDidClose((event) => {
      if (current !== attempt || event.generation !== generation) return;
      disconnect(attached ? "remote.status.offline" : "remote.status.failed");
    });
    signal.addEventListener("abort", () => closed.dispose(), { once: true });
    const next = await prepareWebAttachment(target, connection, signal, clientKind, attached);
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
      if (current !== attempt) return;
      bindWebAttachment(next);
      if (current !== attempt) return;
      if (access.current !== connection) throw new Error("fault.connection.staleWorkspace");
      attached = { ...next, generation };
      render();
    });
  } catch (error) {
    // 网络错误可能包含服务地址和对端消息，界面只展示本地化状态，不泄漏连接细节。
    if (current !== attempt) return;
    disconnect(
      error instanceof WebTargetChangedError ? "remote.error.hostKeyChanged" : "remote.status.failed",
    );
  }
}

const pageEvents = { signal: page.signal };
// 断线到 React 提交 showModal 之间仍可能点击 portal 或按回车提交旧审批。
// 在 Root 注册全局快捷键前拦截，保留重连按钮的原生键盘激活和点击。
function blockRetiredInteraction(event: Event): void {
  if (!attached || current?.signal === attached.signal) return;
  const inDialog = event.target instanceof Element && event.target.closest("#web-connection-dialog");
  if (inDialog && event.type !== "keydown") return;
  if (!inDialog) event.preventDefault();
  event.stopImmediatePropagation();
}
for (const type of ["keydown", "click", "submit"]) {
  window.addEventListener(type, blockRetiredInteraction, { ...pageEvents, capture: true });
}

function resume(): void {
  if (!manualOnly && !offline && !document.hidden) void connect();
}

window.addEventListener("offline", () => {
  offline = true;
  if (current) disconnect("remote.status.offline");
}, pageEvents);
window.addEventListener("online", () => {
  offline = false;
  resume();
}, pageEvents);

document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    // 移动系统可能静默挂起 socket，不发 close / offline。只记已发布的观察端，不记会话事实。
    backgroundAttempt = clientKind !== "web" && current?.signal === attached?.signal ? current : undefined;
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
    access.dispose();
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

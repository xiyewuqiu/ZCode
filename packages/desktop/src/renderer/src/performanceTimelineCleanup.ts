import type { MessagePortServiceConnection } from "@zcode/client";
import type { IServiceAccessor, IZCodeAgentService } from "@zcode/services";
import { resolveWorkspaceKey, type LaunchMarks } from "@zcode/shared";
import { TID_SETTINGS_PAGE, TID_V4_COMPOSER_INPUT } from "@zcode/shared/test-ids";
import {
  conversationOpenTimingSchema,
  subscribeAckSchema,
  type ConversationOpenTiming,
  type ConversationSubscribeAck,
} from "@zcode/shared/zcode-protocol-v4";

const PERFORMANCE_TIMELINE_CLEANUP_INTERVAL_MS = 10_000;
const STARTUP_OBSERVATION_MS = 30_000;
const MAX_ATTACH_SAMPLES = 64;
const MAX_PENDING_ATTACHES = 64;
// 只限制旁路保留时间，给慢速冷恢复留出空间；绝不据此伪造一次 RPC 失败。
const ATTACH_OBSERVATION_MS = 5 * 60_000;

function isOpen(connection: MessagePortServiceConnection): boolean {
  return connection.state === "connecting" || connection.state === "ready";
}

interface AttachSample {
  sequence: number;
  scope: "local" | "remote";
  durationMs: number;
  status: "ack" | "failed";
  mode?: "snapshot" | "resume";
  openTiming?: ConversationOpenTiming;
}

const COMPOSER = `[data-testid="${TID_V4_COMPOSER_INPUT}"]`;

type StartupTimes = Partial<Record<
  | "rendererStartMs" | "reactCommitMs" | "businessCommitMs" | "hostAttachedMs" | "serviceReadyMs"
  | "firstPaintMs" | "firstContentfulPaintMs" | "firstFrameMs" | "inputReadyMs" | "firstComposerInputMs"
  | "processToMainMs" | "mainToAppReadyMs" | "appReadyToLoadUrlMs" | "loadUrlToRendererMs"
  | "appReadyToFirstFrameMs" | "appReadyToInputReadyMs",
  number
>>;

function recordLaunchSegments(startup: StartupTimes, marks: LaunchMarks | null, rendererAt: number) {
  if (!marks) return;
  const { createdAt, mainStart, appReady, loadUrl } = marks;
  if (
    ![createdAt, mainStart, appReady, loadUrl, rendererAt].every(Number.isFinite) ||
    createdAt <= 0 || createdAt > mainStart || mainStart > appReady ||
    appReady > loadUrl || loadUrl > rendererAt
  ) return;
  // T0 不可用时 Main 复用 T1；相等时无法区分退化锚点和真实零耗时，宁可缺项。
  if (createdAt < mainStart) startup.processToMainMs = Math.round(mainStart - createdAt);
  startup.mainToAppReadyMs = Math.round(appReady - mainStart);
  startup.appReadyToLoadUrlMs = Math.round(loadUrl - appReady);
  startup.loadUrlToRendererMs = Math.round(rendererAt - loadUrl);
  return rendererAt - appReady;
}

const visibility = { opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true };
const BLOCKED_COMPOSER = [
  "[inert]", "[hidden]", "[disabled]", "[readonly]",
  '[aria-hidden="true"]', '[aria-disabled="true"]', '[aria-readonly="true"]',
  '[data-pane-id][data-focused="false"]', '[data-restored-unvalidated="true"]',
].join(",");

// RootShell 在等待引导偏好时可以只有空 div；数据库页和崩溃回退也占满视口。
// 只认业务已有的结构标志，不读 textContent、输入值或错误详情。
const BUSINESS_SURFACE = [
  '[data-workspace-shell="true"]',
  `[data-testid="${TID_SETTINGS_PAGE}"]`,
  '[data-testid="onboarding-page"]',
].join(",");

const STARTUP_LOADING = '[data-testid="root-startup-loading"]';
const STARTUP_NODES = `${BUSINESS_SURFACE},${COMPOSER},${STARTUP_LOADING}`;

function findStartupNodes(root: HTMLElement) {
  const surfaces: HTMLElement[] = [];
  const composers: HTMLElement[] = [];
  let loading = false;
  for (const node of root.querySelectorAll<HTMLElement>(STARTUP_NODES)) {
    if (node.matches(STARTUP_LOADING)) loading = true;
    else if (node.matches(COMPOSER)) composers.push(node);
    else surfaces.push(node);
  }
  return { surfaces, composers, loading };
}

function isVisibleSurface(node: HTMLElement): boolean {
  if (!node.checkVisibility(visibility)) return false;
  const box = node.getBoundingClientRect();
  return box.width > 0 && box.height > 0 && box.bottom > 0 && box.right > 0 &&
    box.top < window.innerHeight && box.left < window.innerWidth;
}

function isActiveComposer(input: HTMLElement): boolean {
  return input.isContentEditable && !input.closest(BLOCKED_COMPOSER) && !!input.closest(BUSINESS_SURFACE);
}

function isEditableComposer(input: HTMLElement): boolean {
  // 缓存 pane 仍有 Lexical DOM，且启动弹层可能完全遮住可编辑节点。只读几何及状态，不读输入值。
  if (!isActiveComposer(input) || !input.checkVisibility(visibility)) return false;
  const box = input.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return false;
  const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  return hit !== null && input.contains(hit);
}

function observeStartup(startup: StartupTimes, rendererStart: number, sinceAppReady?: number) {
  const root = document.getElementById("root")!;
  const lifetime = new AbortController();
  const layout = new AbortController();
  const expiresAt = rendererStart + STARTUP_OBSERVATION_MS;
  let frame: number | undefined;
  let candidate: HTMLElement | undefined;
  let nodes: ReturnType<typeof findStartupNodes> | undefined;
  let observingTree = false;
  const observer = new MutationObserver((changes) => {
    // 只缓存候选节点，不缓存布局、焦点或可编辑性。遮罩、样式变化和第二帧不必重复扫描业务树。
    if (nodes && changes.some(({ type, attributeName, target }) =>
      (type === "childList" || attributeName === "data-testid" || attributeName === "data-workspace-shell") &&
      root.contains(target)
    )) nodes = undefined;
    schedule();
  });
  const deadline = window.setTimeout(stop, Math.max(0, Math.ceil(expiresAt - performance.now())));

  function readPaintEntries() {
    if (lifetime.signal.aborted || (startup.firstPaintMs !== undefined && startup.firstContentfulPaintMs !== undefined)) return;
    for (const entry of performance.getEntriesByType("paint")) {
      // 后台暂停会延迟截止回调；按条目自身时刻过滤，不能在迟到的快照里补入超期 paint。
      if (entry.startTime >= expiresAt) continue;
      if (entry.name === "first-paint") startup.firstPaintMs ??= Math.round(entry.startTime);
      if (entry.name === "first-contentful-paint") startup.firstContentfulPaintMs ??= Math.round(entry.startTime);
    }
  }

  function resetLayout() {
    observer.disconnect();
    observingTree = false;
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    candidate = undefined;
    nodes = undefined;
  }

  function stop() {
    if (lifetime.signal.aborted) return;
    readPaintEntries();
    lifetime.abort();
    layout.abort();
    window.clearTimeout(deadline);
    resetLayout();
  }

  function stopIfComplete() {
    if (layout.signal.aborted && startup.firstComposerInputMs !== undefined && startup.serviceReadyMs !== undefined) stop();
  }

  function active(now: number) {
    // 后台节流或长任务会让 rAF、端口和 Promise 回调抢在过期 timer 前面执行。
    if (now >= expiresAt) stop();
    return !lifetime.signal.aborted;
  }

  function sample() {
    frame = undefined;
    if (layout.signal.aborted || !active(performance.now())) return;
    if (document.hidden || !document.body.classList.contains("zcode-startup-ready")) {
      resumeLayout();
      return;
    }
    const { loading, surfaces, composers } = (nodes ??= findStartupNodes(root));
    if (loading) {
      candidate = undefined;
      return;
    }
    if (startup.firstFrameMs === undefined) {
      const surface = surfaces.find(isVisibleSurface);
      if (!surface || surface !== candidate) {
        candidate = surface;
        if (!surface) return;
        schedule();
      } else {
        candidate = undefined;
        const now = performance.now();
        if (!active(now)) return;
        startup.firstFrameMs = Math.round(now);
        if (sinceAppReady !== undefined) {
          startup.appReadyToFirstFrameMs = Math.round(sinceAppReady + now - rendererStart);
        }
      }
    }
    // 跨帧复核仅证明业务内容有绘制机会；已经能命中的编辑器不能被人为推迟一帧。
    if (startup.inputReadyMs === undefined && composers.some(isEditableComposer)) {
      const now = performance.now();
      if (!active(now)) return;
      startup.inputReadyMs = Math.round(now);
      if (sinceAppReady !== undefined) {
        startup.appReadyToInputReadyMs = Math.round(sinceAppReady + now - rendererStart);
      }
    }
    if (startup.firstFrameMs !== undefined && startup.inputReadyMs !== undefined) {
      layout.abort();
      resetLayout();
      stopIfComplete();
    }
  }

  function schedule() {
    if (layout.signal.aborted || frame !== undefined || document.hidden || !active(performance.now())) return;
    if (!observingTree) {
      // 启动动画尚未放行时不接收 React 子树的 mutation；放行后仍覆盖 body 下的遮挡弹层。
      if (!document.body.classList.contains("zcode-startup-ready")) return;
      observingTree = true;
      observer.observe(document.body, {
        subtree: true,
        childList: true,
        attributeFilter: [
          "class", "style", "inert", "hidden", "disabled", "readonly", "contenteditable",
          "aria-hidden", "aria-disabled", "aria-readonly", "data-focused", "data-restored-unvalidated",
          "data-testid", "data-workspace-shell",
        ],
      });
    }
    frame = requestAnimationFrame(sample);
  }

  function resumeLayout() {
    resetLayout();
    if (document.hidden || layout.signal.aborted || !active(performance.now())) return;
    observer.observe(document.body, { attributeFilter: ["class"] });
    schedule();
  }

  function onInput(event: Event) {
    if (!event.isTrusted || document.hidden || !(event.target instanceof HTMLElement)) return;
    const now = performance.now();
    if (!active(now) || !document.body.classList.contains("zcode-startup-ready")) return;
    // 真实输入路径不查布局、不读 event.data 或编辑器内容；其他输入框的事件不消耗这次机会。
    const composer = event.target.closest<HTMLElement>(COMPOSER);
    if (!composer || !isActiveComposer(composer)) return;
    startup.firstComposerInputMs = Math.round(now);
    root.removeEventListener("input", onInput, true);
    stopIfComplete();
  }

  return {
    stop,
    readPaintEntries,
    hostAttached(connection: MessagePortServiceConnection) {
      const now = performance.now();
      if (!active(now) || startup.hostAttachedMs !== undefined) return;
      if (!isOpen(connection)) return stop();
      startup.hostAttachedMs = Math.round(now);
      if (connection.state === "ready") startup.serviceReadyMs = Math.round(now);
      const stateListener = connection.onDidChangeState(({ state }) => {
        if (state === "closing" || state === "closed") return stop();
        const at = performance.now();
        if (state === "ready" && active(at)) {
          startup.serviceReadyMs ??= Math.round(at);
          stopIfComplete();
        }
      });
      lifetime.signal.addEventListener("abort", () => stateListener.dispose(), { once: true });
      root.addEventListener("input", onInput, { capture: true, passive: true, signal: lifetime.signal });
    },
    reactCommitted(business: boolean) {
      const now = performance.now();
      if (!active(now)) return;
      startup.reactCommitMs ??= Math.round(now);
      if (!business || startup.hostAttachedMs === undefined || startup.businessCommitMs !== undefined) return;
      startup.businessCommitMs = Math.round(now);
      const options = { signal: layout.signal };
      document.addEventListener("visibilitychange", resumeLayout, options);
      root.addEventListener("transitionstart", schedule, options);
      document.addEventListener("transitionend", schedule, options);
      document.addEventListener("animationend", schedule, options);
      window.addEventListener("resize", schedule, options);
      resumeLayout();
    },
  };
}

type Subscribe = IZCodeAgentService["subscribeConversationV4"];
type AttachTarget = { remoteSessionId?: string; sessionId: string };
interface PendingAttach extends AttachTarget {
  connection: MessagePortServiceConnection;
  workspaceKey: string;
  startedAt: number;
}

/** 只在文档级有界表内保留在途身份。即使底层 Promise 永不结算，回调也只持有匿名令牌。 */
function createAttachTracker(record: (sample: Omit<AttachSample, "sequence">) => void) {
  const pending = new Map<symbol, PendingAttach>();
  const groups = new Map<MessagePortServiceConnection, {
    tokens: Set<symbol>;
    closeListener: { dispose(): void };
  }>();
  let expiryTimer: number | undefined;
  let stopped = false;

  function take(token: symbol) {
    const attempt = pending.get(token);
    if (!attempt) return;
    pending.delete(token);
    const group = groups.get(attempt.connection)!;
    group.tokens.delete(token);
    if (!group.tokens.size) {
      group.closeListener.dispose();
      groups.delete(attempt.connection);
    }
    if (!pending.size && expiryTimer !== undefined) {
      window.clearTimeout(expiryTimer);
      expiryTimer = undefined;
    }
    return attempt;
  }

  function armExpiry() {
    if (expiryTimer !== undefined) return;
    const oldest = pending.values().next();
    if (oldest.done) return;
    const remaining = oldest.value.startedAt + ATTACH_OBSERVATION_MS - performance.now();
    expiryTimer = window.setTimeout(expire, Math.max(0, Math.ceil(remaining)));
  }

  function expire() {
    expiryTimer = undefined;
    // 所有令牌拥有同一保留期，Map 插入顺序就是到期顺序。最早项提前结算时允许空唤醒，不提前淘汰下一项。
    const now = performance.now();
    for (const [token, attempt] of pending) {
      if (now - attempt.startedAt < ATTACH_OBSERVATION_MS) break;
      take(token);
    }
    armExpiry();
  }

  function trackConnection(connection: MessagePortServiceConnection, token: symbol) {
    let group = groups.get(connection);
    if (!group) {
      group = {
        tokens: new Set(),
        closeListener: connection.onDidClose(() => invalidate(connection)),
      };
      groups.set(connection, group);
    }
    group.tokens.add(token);
  }

  function invalidate(
    connection: MessagePortServiceConnection,
    workspaceKey?: string,
    target?: AttachTarget,
  ) {
    const group = groups.get(connection);
    if (!group) return;
    for (const token of group.tokens) {
      const attempt = pending.get(token)!;
      if (workspaceKey !== undefined && attempt.workspaceKey !== workspaceKey) continue;
      if (target && (
        attempt.remoteSessionId !== target.remoteSessionId || attempt.sessionId !== target.sessionId
      )) continue;
      take(token);
    }
  }

  function finish(token: symbol, ack?: ConversationSubscribeAck) {
    const now = performance.now();
    const attempt = take(token);
    if (!attempt || !isOpen(attempt.connection)) return;
    const elapsed = now - attempt.startedAt;
    if (elapsed >= ATTACH_OBSERVATION_MS) return;
    const durationMs = Math.round(elapsed);
    const scope = attempt.remoteSessionId ? "remote" : "local";
    const parsed = subscribeAckSchema.safeParse(ack);
    if (!parsed.success || !parsed.data.subscriptionId.trim()) {
      record({ scope, status: "failed", durationMs });
      return;
    }
    // 可选分段坏了不能把有效 ACK 变成失败，更不能展开原始 ACK 或转存异常。
    const timing = ack?.openTiming === undefined
      ? undefined
      : conversationOpenTimingSchema.safeParse(ack.openTiming);
    record({
      scope,
      status: "ack",
      durationMs,
      mode: parsed.data.mode,
      ...(timing?.success ? { openTiming: timing.data } : {}),
    });
  }

  function watch(token: symbol, request: ReturnType<Subscribe>) {
    void request.then(
      (result) => finish(token, result?.ack),
      () => finish(token),
    );
  }

  function subscribe(
    connection: MessagePortServiceConnection,
    remoteSessionId: string | undefined,
    params: Parameters<Subscribe>[0],
  ) {
    const agent = connection.services.zcodeAgentService;
    if (stopped || !isOpen(connection) || params.visibility === "background") {
      return agent.subscribeConversationV4(params);
    }
    const workspaceKey = resolveWorkspaceKey(params);
    const target = { remoteSessionId: remoteSessionId ?? params.remoteSessionId, sessionId: params.sessionId };
    // 订阅号可跨代复用。新调用先作废旧令牌，不能让迟到结果结算新一代。
    invalidate(connection, workspaceKey, target);
    if (pending.size >= MAX_PENDING_ATTACHES) {
      const oldest = pending.keys().next();
      if (!oldest.done) take(oldest.value);
    }
    const token = Symbol();
    trackConnection(connection, token);
    pending.set(token, { ...target, workspaceKey, connection, startedAt: performance.now() });
    let request: ReturnType<Subscribe>;
    try {
      request = agent.subscribeConversationV4(params);
    } catch (error) {
      finish(token);
      throw error;
    }
    // 先发业务 RPC，再为整张在途表设置唤醒；同步关闭或换代已经移除的令牌不会复活。
    armExpiry();
    watch(token, request);
    return request;
  }

  return {
    subscribe,
    invalidate,
    stop() {
      stopped = true;
      for (const token of pending.keys()) take(token);
    },
  };
}

/** 每条物理连接一个观测域。只装饰已有调用和监听，不唤醒 Agent 或接触正文帧。 */
function observeAttach(
  connection: MessagePortServiceConnection,
  remoteSessionId: string | undefined,
  tracker: ReturnType<typeof createAttachTracker>,
): { services: IServiceAccessor; dispose(): void } {
  const { services } = connection;
  const agent = services.zcodeAgentService;
  let disposed = false;
  const subscribe: Subscribe = (params) => disposed
    ? agent.subscribeConversationV4(params)
    : tracker.subscribe(connection, remoteSessionId, params);

  const restarted: IZCodeAgentService["onAgentRuntimeRestarted"] = (listener) =>
    agent.onAgentRuntimeRestarted((event) => {
      tracker.invalidate(connection, event.workspaceKey);
      listener(event);
    });
  type ListenLifecycle = NonNullable<IZCodeAgentService["onAgentRuntimeLifecycle"]>;
  function observeLifecycle(listen: ListenLifecycle): ListenLifecycle {
    return (listener) => listen((event) => {
      if (event.state === "unavailable") tracker.invalidate(connection, event.workspaceKey);
      listener(event);
    });
  }
  const sessionLifecycle: IZCodeAgentService["onDynamicSessionLifecycle"] = (target) => {
    const event = agent.onDynamicSessionLifecycle(target);
    const workspaceKey = resolveWorkspaceKey(target);
    const sessionConnection = remoteSessionId ?? target.remoteSessionId;
    return (listener) => event((snapshot) => {
      if (snapshot.state === "stopping") {
        tracker.invalidate(connection, workspaceKey, {
          remoteSessionId: sessionConnection,
          sessionId: snapshot.sessionId,
        });
      }
      listener(snapshot);
    });
  };
  // ProxyChannel 的方法按 get 惰性生成，展开会丢失 RPC 成员；accessor 也有不可枚举能力。
  const observed = new Proxy(agent, {
    get(target, prop, receiver) {
      if (prop === "subscribeConversationV4") return subscribe;
      if (prop === "onAgentRuntimeRestarted") return restarted;
      if (prop === "onAgentRuntimeLifecycle") {
        const listen = target.onAgentRuntimeLifecycle;
        return listen && observeLifecycle(listen);
      }
      if (prop === "onDynamicSessionLifecycle") return sessionLifecycle;
      return Reflect.get(target, prop, receiver);
    },
  });
  return {
    services: new Proxy(services, {
      get: (target, prop, receiver) =>
        prop === "zcodeAgentService" ? observed : Reflect.get(target, prop, receiver),
    }),
    dispose() {
      disposed = true;
      tracker.invalidate(connection);
    },
  };
}

function createRendererPerformance(marks: LaunchMarks | null, rendererAt: number, rendererStart: number) {
  const startup: StartupTimes = { rendererStartMs: Math.round(rendererStart) };
  const sinceAppReady = recordLaunchSegments(startup, marks, rendererAt);
  const observation = observeStartup(startup, rendererStart, sinceAppReady);
  const sessionAttach: AttachSample[] = [];
  const connections = new WeakMap<MessagePortServiceConnection, ReturnType<typeof observeAttach>>();
  let sequence = 0;
  const tracker = createAttachTracker((sample) => {
    if (sample.openTiming) Object.freeze(sample.openTiming);
    sessionAttach.push(Object.freeze({ ...sample, sequence: ++sequence }));
    if (sessionAttach.length > MAX_ATTACH_SAMPLES) sessionAttach.shift();
  });

  window.addEventListener("pagehide", () => {
    lifetime.ended = true;
    observation.stop();
    tracker.stop();
    if (lifetime.cleanupTimer !== undefined) {
      window.clearInterval(lifetime.cleanupTimer);
      lifetime.cleanupTimer = undefined;
      clearDevelopmentTimeline();
    }
  }, { once: true });

  // 不依赖会被开发态清掉的 marks/measures。快照只暴露固定数字和枚举，调用方不能改写观测状态。
  Object.defineProperty(window, "__ZCODE_RENDERER_PERFORMANCE__", {
    configurable: true,
    get() {
      observation.readPaintEntries();
      return {
        version: 1,
        timeOrigin: performance.timeOrigin,
        startup: { ...startup },
        sessionAttach: sessionAttach.slice(),
      };
    },
  });
  return {
    hostAttached: observation.hostAttached,
    reactCommitted: observation.reactCommitted,
    observeConnection(connection: MessagePortServiceConnection, remoteSessionId?: string) {
      let observation = connections.get(connection);
      if (!observation) {
        observation = observeAttach(connection, remoteSessionId, tracker);
        connections.set(connection, observation);
      }
      return observation;
    },
  };
}

// 同一文档重复初始化（包括 Vite 替换模块）不能重装监听、覆盖 getter 或让序号从头开始。
interface PerformanceLifetime {
  renderer?: ReturnType<typeof createRendererPerformance>;
  cleanupTimer?: number;
  ended?: boolean;
}
const lifetime: PerformanceLifetime =
  (import.meta as ImportMeta & { hot?: { data: PerformanceLifetime } }).hot?.data ?? {};

export function startRendererPerformance(
  marks: LaunchMarks | null,
  rendererAt: number,
  rendererStart: number,
  query = new URLSearchParams(location.search),
) {
  if (lifetime.ended || query.get("windowKind") === "update-status") return;
  return (lifetime.renderer ??= createRendererPerformance(marks, rendererAt, rendererStart));
}

function clearDevelopmentTimeline(): void {
  // 开发版 React 的 User Timing 条目由浏览器强引用。与页面观测器共用卸载边界，保留其他原生时间线。
  window.performance.clearMeasures();
  window.performance.clearMarks();
}

export function startPerformanceTimelineCleanup(): void {
  if (!import.meta.env.DEV || !lifetime.renderer || lifetime.ended || lifetime.cleanupTimer !== undefined) return;
  lifetime.cleanupTimer = window.setInterval(clearDevelopmentTimeline, PERFORMANCE_TIMELINE_CLEANUP_INTERVAL_MS);
}

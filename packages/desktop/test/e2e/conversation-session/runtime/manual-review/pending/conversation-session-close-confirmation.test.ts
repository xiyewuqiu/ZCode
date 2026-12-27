import { copyFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { listSystemProcesses, type E2EProcessInfo } from "#e2e/helpers/e2e-process-cleanup";
import { join } from "node:path";
import { BufferReader, deserialize, VSBuffer } from "@zcode/rpc";
import { SESSION_RESIDENT_ERROR_CODES } from "@zcode/shared/session-resident";
import {
  TID_V4_BACKGROUND_WORK_CANCEL,
  TID_V4_COMPOSER_INPUT,
  TID_V4_COMPOSER_SEND,
  TID_V4_EDIT,
  TID_V4_RETRY_SUBSCRIBE,
  TID_V4_SESSION_PANE,
  TID_V4_STOP,
  TID_V4_TIMELINE,
  testId,
} from "@zcode/shared/test-ids";
import { clearAppData, DEFAULT_WORKSPACE, getAllWindowInfo, pinE2ELocale } from "#e2e/helpers/desktop-app";
import { releaseControlledReplay, waitForControlledReplay } from "#e2e/helpers/controlled-replay";
import { resolveE2ERuntimePath } from "#e2e/helpers/e2e-runtime-paths";
import type { E2ENetworkCaptureArtifact } from "#e2e/helpers/network-capture-proxy";
import { dismissOccupationOnboarding } from "#e2e/helpers/occupation-onboarding";
import { ensureProjectExpanded } from "#e2e/helpers/project-sidebar";
import { isMainRendererUrl } from "#e2e/helpers/resource-manager";
import { waitForUpstreamNetworkCapture } from "#e2e/helpers/upstream-capture";
import {
  clickV4Stop,
  getV4BackgroundWorks,
  getV4ComposerBackgroundWorkCounts,
  getV4ConfigProjection,
  getV4ConversationState,
  getV4Messages,
  getV4PaneSnapshot,
  getV4QueueAutoDrain,
  getV4QueueItems,
  getV4TimelineScrollState,
  openV4ComposerRunningBackgroundWorks,
  prepareV4ConversationE2E,
  scrollV4TimelineToTop,
  selectV4TaskById,
  sendV4Prompt,
  setV4ElectronWindowSize,
  switchV4Mode,
  V4_MAIN_PANE_ID,
  waitForV4AssistantMessageContaining,
  waitForV4ConversationState,
  waitForV4Pane,
  waitForV4QueueCount,
} from "#e2e/helpers/v4-conversation";

const observations: Array<{ stage: string; runningAgentSessionCount: number }> = [];

async function readActivity() {
  return browser.execute(async () => {
    const bridge = (
      window as unknown as {
        zcode: { getDesktopSessionActivity(): Promise<{ runningAgentSessionCount: number }> };
      }
    ).zcode;
    return bridge.getDesktopSessionActivity();
  });
}

async function expectActivity(stage: string, expected: number) {
  await browser.waitUntil(
    async () => (await readActivity()).runningAgentSessionCount === expected,
    {
      timeout: 30_000,
      interval: 100,
      timeoutMsg: `${stage}: expected ${expected} active sessions`,
    },
  );
  const activity = await readActivity();
  expect(activity).toEqual({ runningAgentSessionCount: expected });
  observations.push({ stage, ...activity });
}

async function prepareShellAndDismissOnboarding() {
  await browser.waitUntil(
    async () =>
      (await $('[data-testid="onboarding-page"]').isExisting()) ||
      (await $('[data-testid="task-settings-button"]').isExisting()),
    { timeout: 30_000, timeoutMsg: "Desktop shell/onboarding did not become ready" },
  );
  // onboarding 的 dismissed 状态会跨用例持久化，连续验收时不能假设页面再次出现。
  if (await $('[data-testid="onboarding-page"]').isExisting()) {
    await dismissOccupationOnboarding();
    await $('[data-testid="onboarding-page"]').waitForExist({ reverse: true, timeout: 15_000 });
  }
}

async function startHeldTurn(marker: string, fixture: string) {
  await sendV4Prompt(`${marker}: Keep responding until the test releases the stream.`);
  await waitForControlledReplay(fixture);
  await waitForV4AssistantMessageContaining(`${marker}_STREAMING`);
  await waitForV4ConversationState(
    (state) => state.state === "streaming",
    "Real CLI response did not enter streaming",
    30_000,
  );
  await expectActivity(marker, 1);
}

const pane = `[data-testid="${testId(TID_V4_SESSION_PANE, V4_MAIN_PANE_ID)}"]`;
const access = `${pane} [data-testid="session-access"]`;
const takeover = `${access} [data-testid="session-takeover"]`;
const ownerPrompt = "E2E_SRA_LEASE_OWNER";
const successorPrompt = "E2E_SRA_LEASE_SUCCESSOR";
const headPrompt = "E2E_SRA_ABSENT_HEAD";
const queuedPrompt = "E2E_SRA_ABSENT_QUEUED";

interface ResidentEntry {
  sessionId: string;
  workspaceIdentity?: string;
  workspacePath: string;
  ownerHostId: string;
  ownerWindowId: number;
  writeLeaseId: string;
}

// PID 不变也可能在同一进程重新签租约。只读取 Main 落盘的归属，不从登记推断 CLI 是否空闲。
async function residentOwner(sessionId: string, windowId?: number) {
  const userData = await browser.electron.execute((electron) => electron.app.getPath("userData"));
  const registry = JSON.parse(
    await readFile(join(userData, "session-resident-registry.json"), "utf8"),
  ) as { entries: ResidentEntry[] };
  const matches = registry.entries.filter((entry) => entry.sessionId === sessionId);
  expect(matches).toHaveLength(1);
  const entry = matches[0]!;
  const workspace = entry.workspaceIdentity?.trim() || entry.workspacePath;
  if (!workspace || !entry.ownerHostId || !entry.writeLeaseId) {
    throw new Error(`会话 ${sessionId} 缺少工作区、Host 或写租约`);
  }
  // 关窗只摘观察者，磁盘仍保留旧路由号。仅在有实际窗口时核对 webContents，而非 BrowserWindow.id。
  if (windowId !== undefined) {
    const route = await browser.electron.execute(
      (electron, id) => electron.BrowserWindow.fromId(id)?.webContents.id,
      windowId,
    );
    expect(route).toBeGreaterThan(0);
    expect(entry.ownerWindowId).toBe(route);
  }
  return { workspace, host: entry.ownerHostId, lease: entry.writeLeaseId };
}

interface AccessTrace {
  calls: number[][];
  refusals: number[][];
  escapes: number;
  accessAfterSubscribe: boolean;
}

declare global {
  interface Window {
    __sraTakeoverProbe?: () => AccessTrace;
  }
}

// 只旁听真实按键与调用，按同号错误区分忙拒绝和活窗拒绝，不拦截或改写产品 RPC。
async function observeAccess(sessionId: string) {
  await browser.execute((target, busyCode, rejectedCode) => {
    const original = MessagePort.prototype.postMessage;
    const decoder = new TextDecoder();
    const calls: number[][] = [];
    const refusals: number[][] = [];
    let port: MessagePort | undefined;
    let subscriptionPort: MessagePort | undefined;
    let accessAfterSubscribe = false;
    let escapes = 0;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && document.hasFocus()) escapes++;
    };
    window.addEventListener("keydown", onKey, true);
    const onReply = ({ data }: MessageEvent<unknown>) => {
      if (!(data instanceof Uint8Array)) return;
      const wire = decoder.decode(data);
      if (wire.includes(busyCode) || wire.includes(rejectedCode)) refusals.push(Array.from(data));
    };
    MessagePort.prototype.postMessage = function (
      this: MessagePort,
      ...args: [unknown, (Transferable[] | StructuredSerializeOptions)?]
    ) {
      const data = args[0];
      if (data instanceof Uint8Array) {
        const wire = decoder.decode(data);
        if (wire.includes(`"sessionId":"${target}"`)) {
          if (wire.includes("takeoverSessionOwnership")) {
            if (!port) {
              port = this;
              port.addEventListener("message", onReply);
            }
            calls.push(Array.from(data));
          } else if (wire.includes("subscribeConversationV4") && !wire.includes("unsubscribeConversationV4")) {
            subscriptionPort = this;
            calls.push(Array.from(data));
          } else if (wire.includes("getSessionAccess") && subscriptionPort === this) {
            accessAfterSubscribe = true;
          } else if (wire.includes("sendConversationCommandV4")) {
            calls.push(Array.from(data));
          }
        }
      }
      Reflect.apply(original, this, args);
    };
    window.__sraTakeoverProbe = () => {
      MessagePort.prototype.postMessage = original;
      port?.removeEventListener("message", onReply);
      window.removeEventListener("keydown", onKey, true);
      delete window.__sraTakeoverProbe;
      return { calls, refusals, escapes, accessAfterSubscribe };
    };
  }, sessionId, SESSION_RESIDENT_ERROR_CODES.ownerBusy, SESSION_RESIDENT_ERROR_CODES.takeoverRejected);
}

function rpcReader(bytes: number[]) {
  return new BufferReader(VSBuffer.wrap(Uint8Array.from(bytes)));
}

function accessHeaders(trace: AccessTrace) {
  return trace.calls.map((bytes) => deserialize(rpcReader(bytes)) as [number, number, string, string]);
}

async function expectReadonlyEscape(windowId: number, sessionId: string) {
  await browser.electron.execute((electron, id) => {
    const win = electron.BrowserWindow.fromId(id);
    if (!win) throw new Error(`找不到只读窗口 ${id}`);
    win.focus();
    win.webContents.focus();
  }, windowId);
  await browser.waitUntil(() => browser.execute(() => document.hasFocus()), {
    timeout: 15_000, timeoutMsg: "Escape 前只读窗口未聚焦",
  });
  await observeAccess(sessionId);
  let trace: AccessTrace;
  try {
    await browser.keys("Escape");
    await waitForControlledReplay("sra-owner");
    await expectActivity("SRA01-readonly-escape", 1);
    await expectReadonly(sessionId, "readonly");
  } finally {
    trace = await browser.execute(() => window.__sraTakeoverProbe!());
  }
  // 即使 Host 拒绝了越权 Stop，原流也会继续；必须证明 B 根本没有发出命令。
  expect(trace.escapes).toBe(1);
  expect(trace.calls).toHaveLength(0);
}

async function clickTakeover(sessionId: string, expected: "busy" | "active-window" | "owner") {
  await observeAccess(sessionId);
  let trace: AccessTrace;
  try {
    await $(takeover).click();
    if (expected !== "owner") {
      await expectReadonly(sessionId, "failed");
      expect(await $(access).getText()).toContain(
        expected === "busy" ? "was busy" : "close the other window",
      );
    } else {
      await $(access).waitForExist({ reverse: true, timeout: 30_000 });
      await $(`${pane}[data-session-id="${sessionId}"] [data-testid="${TID_V4_COMPOSER_INPUT}"][contenteditable="true"]`)
        .waitForDisplayed({ timeout: 30_000 });
    }
  } finally {
    trace = await browser.execute(() => window.__sraTakeoverProbe!());
  }

  const headers = accessHeaders(trace);
  expect(headers.map((header) => header[3])).toEqual(
    expected === "owner" ? ["takeoverSessionOwnership", "subscribeConversationV4"] : ["takeoverSessionOwnership"],
  );
  if (expected !== "owner") {
    expect(trace.refusals).toHaveLength(1);
    const reply = rpcReader(trace.refusals[0]!);
    // Channel RPC 的 PromiseError 信封为 [202, requestId]；其他并发调用的失败不能充当本次拒绝。
    expect(deserialize(reply)).toEqual([202, headers[0]![1]]);
    expect(deserialize(reply)).toMatchObject({
      code: expected === "busy" ? SESSION_RESIDENT_ERROR_CODES.ownerBusy : SESSION_RESIDENT_ERROR_CODES.takeoverRejected,
    });
  } else {
    expect(trace.refusals).toHaveLength(0);
    expect(trace.accessAfterSubscribe).toBe(true);
  }
}

async function reconnectObserver(sessionId: string, completed: string, rows: readonly (string | null)[]) {
  const disconnected = $(`${access}[data-state="disconnected"]`);
  await disconnected.waitForDisplayed({ timeout: 30_000 });
  expect(await disconnected.getText()).toContain("Messages may be out of date");
  expect(await $(takeover).isExisting()).toBe(false);
  await expectNoWriteControls(sessionId);
  expect(await expectConversation(sessionId, [ownerPrompt, completed])).toEqual(rows);
  // C 自 B 接管前就在旁听。不能用一次自动重挂再断开的结果冒充用户主动恢复。
  const before = await browser.execute(() => window.__sraTakeoverProbe!());
  expect(before.calls).toHaveLength(0);
  const retry = $(`${access} [data-testid="${TID_V4_RETRY_SUBSCRIBE}"]`);
  await retry.waitForClickable({ timeout: 15_000 });
  expect(await retry.getText()).toBe("Reconnect");
  await observeAccess(sessionId);
  let trace: AccessTrace;
  try {
    await retry.click();
    await expectReadonly(sessionId, "readonly");
  } finally {
    trace = await browser.execute(() => window.__sraTakeoverProbe!());
  }
  expect(accessHeaders(trace).map((header) => header[3])).toEqual(["subscribeConversationV4"]);
  expect(trace.accessAfterSubscribe).toBe(true);
  await expectConversation(sessionId, [ownerPrompt, completed]);
}

async function sessionWindows() {
  return (await getAllWindowInfo()).filter((win) => isMainRendererUrl(win.url));
}

async function hostPids() {
  return browser.electron.execute((electron) =>
    electron.app.getAppMetrics()
      .filter((metric) => metric.name?.startsWith("zcode-host-"))
      .map((metric) => metric.pid)
      .sort((a, b) => a - b),
  );
}

async function reloadSessionWindow(windowId: number, sessionId: string) {
  const handle = await browser.getWindowHandle();
  const origin = await browser.execute(() => performance.timeOrigin);
  const hosts = await hostPids();
  const windows = (await sessionWindows()).map((win) => win.id).sort();
  expect(windows).toContain(windowId);
  expect(hosts).toHaveLength(windows.length);
  // 只刷新当前文档。不能通过新建窗口、重选任务或重新提交输入来补偿恢复失败。
  await browser.refresh();
  await waitForV4Pane((snapshot) => snapshot.sessionId === sessionId, "reload 未恢复原会话");
  expect(await browser.execute(() => performance.timeOrigin)).not.toBe(origin);
  expect(await browser.getWindowHandle()).toBe(handle);
  expect((await sessionWindows()).map((win) => win.id).sort()).toEqual(windows);
  expect(await hostPids()).toEqual(hosts);
}

interface RetryProbe {
  waiting: boolean;
  reloads: number;
  finish(retry: boolean): Promise<number>;
}

// 只在 B 的一次真实刷新中使 Main → Renderer 端口投递失败。保留产品的错误处理、
// 后续刷新与重挂路径；迟到的是用户选择，不是伪造的连接或会话回执。
async function expectStaleRetryIgnored(windowId: number, sessionId: string, first: string) {
  const hosts = await hostPids();
  await browser.electron.execute((electron, id) => {
    const win = electron.BrowserWindow.fromId(id);
    if (!win) throw new Error(`只读窗口 ${id} 已关闭`);
    const app = electron.app as typeof electron.app & { __sraRetry?: RetryProbe };
    const contents = win.webContents;
    const post = contents.postMessage;
    const show = electron.dialog.showMessageBox;
    const reload = win.reload;
    let choose: ((choice: { response: number; checkboxChecked: boolean }) => void) | undefined;
    let failed = false;
    const probe: RetryProbe = {
      waiting: false,
      reloads: 0,
      async finish(retry) {
        try {
          choose?.({ response: retry ? 0 : 1, checkboxChecked: false });
          // reportConnectionFailure 的 await 已在 Main 排队，等该轮回调结算后才撤旁听。
          await new Promise<void>((resolve) => setImmediate(resolve));
          return probe.reloads;
        } finally {
          contents.postMessage = post;
          electron.dialog.showMessageBox = show;
          win.reload = reload;
          delete app.__sraRetry;
        }
      },
    };
    app.__sraRetry = probe;
    contents.postMessage = function (...args) {
      if (!failed && args[0] === "zcode:service-port") {
        failed = true;
        throw new Error("E2E_SRA_READER_PORT_DELIVERY");
      }
      return Reflect.apply(post, contents, args);
    };
    electron.dialog.showMessageBox = (...args: unknown[]) => {
      const options = args[1] as { message?: string } | undefined;
      if (failed && args[0] === win && /Could not reconnect to the local service|无法重新连接本机服务/u.test(options?.message ?? "")) {
        probe.waiting = true;
        return new Promise<{ response: number; checkboxChecked: boolean }>((resolve) => { choose = resolve; });
      }
      return Reflect.apply(show, electron.dialog, args);
    };
    win.reload = () => {
      probe.reloads++;
      reload.call(win);
    };
  }, windowId);

  const finish = (retry: boolean) => browser.electron.execute((electron, choice) => {
    const app = electron.app as typeof electron.app & { __sraRetry?: RetryProbe };
    return app.__sraRetry?.finish(choice);
  }, retry);
  let settled = false;
  try {
    await browser.refresh();
    await browser.waitUntil(() => browser.electron.execute((electron) =>
      (electron.app as typeof electron.app & { __sraRetry?: RetryProbe }).__sraRetry?.waiting === true,
    ), { timeout: 15_000, timeoutMsg: "B 投递失败没有触发真实的本机重连提示" });
    await reloadSessionWindow(windowId, sessionId);
    await pinE2ELocale("en-US");
    await waitForV4AssistantMessageContaining(first);
    await expectReadonly(sessionId, "readonly");
    const page = await browser.execute(() => performance.timeOrigin);
    const reloads = await finish(true);
    settled = true;
    expect(reloads).toBe(0);
    expect(await browser.execute(() => performance.timeOrigin)).toBe(page);
    expect(await hostPids()).toEqual(hosts);
    await expectReadonly(sessionId, "readonly");
  } finally {
    if (!settled) await finish(false);
  }
}

async function startResidentSession(marker: string, fixture: string) {
  await prepareV4ConversationE2E();
  const windows = await sessionWindows();
  expect(windows).toHaveLength(1);
  await startHeldTurn(marker, fixture);
  const { sessionId, canStop } = await getV4PaneSnapshot();
  if (!sessionId || sessionId === "draft") throw new Error(`${marker} 未绑定真实会话`);
  expect(canStop).toBe(true);
  const windowId = windows[0]!.id;
  const owner = await residentOwner(sessionId, windowId);
  return { sessionId, windowId, owner, handles: await browser.getWindowHandles() };
}

async function switchToSessionWindow(handle: string) {
  await browser.switchToWindow(handle);
  (browser.electron as typeof browser.electron & { windowHandle?: string }).windowHandle = handle;
  expect(isMainRendererUrl(await browser.getUrl())).toBe(true);
}

async function openSessionWindow(kind: "second" | "third" | "reopen", handles: string[]) {
  // 仅布置额外观察窗时屏蔽已有窗口的发现。零窗口重开必须原样经过产品的 activate 路径。
  // 超时只用于失败清理，不作为窗口已就绪或会话已挂接的依据。
  const id = await browser.electron.execute(async (electron, additional) => {
    const original = electron.BrowserWindow.getAllWindows;
    const { app } = electron;
    return new Promise<number>((resolve, reject) => {
      const created = (_event: unknown, win: { id: number }) => {
        cleanup();
        resolve(win.id);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("activate 未创建新窗口"));
      }, 15_000);
      function cleanup() {
        clearTimeout(timer);
        app.off("browser-window-created", created);
        if (additional) electron.BrowserWindow.getAllWindows = original;
      }
      app.once("browser-window-created", created);
      if (additional) electron.BrowserWindow.getAllWindows = () => [];
      try {
        app.emit("activate");
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }, kind !== "reopen");
  // 原生窗口创建早于 WebDriver 枚举完成；不要依赖句柄顺序，也不在零窗口期间访问旧 renderer。
  let handle = "";
  await browser.waitUntil(
    async () => {
      if (!(await sessionWindows()).some((win) => win.id === id)) return false;
      const added = (await browser.getWindowHandles()).filter((item) => !handles.includes(item));
      if (added.length !== 1) return false;
      handle = added[0]!;
      return true;
    },
    { timeout: 30_000, timeoutMsg: `新窗口 ${id} 未绑定唯一的主 renderer 句柄` },
  );
  await switchToSessionWindow(handle);
  await prepareShellAndDismissOnboarding();
  await ensureProjectExpanded(DEFAULT_WORKSPACE);
  return id;
}

async function closeSessionWindow(windowId: number) {
  // 新窗口启动或 reload 后会同步设置。临关窗再禁用托盘隐藏，IPC 往返保证 Main 先收到设置。
  if (process.platform === "win32") {
    await browser.execute(() => {
      const { zcode } = window as unknown as {
        zcode: { syncAppSettings(patch: { closeToTrayOnWindows: boolean }): void };
      };
      zcode.syncAppSettings({ closeToTrayOnWindows: false });
    });
    await readActivity();
  }
  await browser.electron.execute((electron, id) => {
    const win = electron.BrowserWindow.fromId(id);
    if (!win) throw new Error(`找不到待关闭的窗口 ${id}`);
    win.close();
  }, windowId);
  // 不能只等不可见：隐藏到托盘的 renderer 仍然可能持有订阅。
  await browser.waitUntil(
    async () => !(await getAllWindowInfo()).some((win) => win.id === windowId),
    { timeout: 15_000, timeoutMsg: `窗口 ${windowId} 没有实际关闭` },
  );
}

async function expectReadonly(sessionId: string, state: "readonly" | "failed") {
  const notice = $(`${access}[data-state="${state}"]`);
  await notice.waitForDisplayed({ timeout: 30_000 });
  await $(takeover).waitForClickable({ timeout: 15_000 });
  expect(await notice.getAttribute("role")).toBe("status");
  expect(await notice.getText()).toContain(
    state === "readonly" ? "This window is read-only" : "This session is still read-only",
  );
  expect(await $(takeover).getText()).toBe("Take control");
  await expectNoWriteControls(sessionId);
}

async function expectNoWriteControls(sessionId: string) {
  expect((await getV4PaneSnapshot()).sessionId).toBe(sessionId);
  // 只读提示替换整个 composer。空输入时发送键本来就禁用，还要核对原用户行没有编辑入口。
  for (const id of [TID_V4_COMPOSER_INPUT, TID_V4_COMPOSER_SEND, TID_V4_STOP]) {
    expect(await $(`${pane} [data-testid="${id}"]`).isExisting()).toBe(false);
  }
  expect(await $(`${pane} [data-testid^="${TID_V4_EDIT}-"]`).isExisting()).toBe(false);
}

async function expectWritableOwner(sessionId: string) {
  await waitForV4Pane(
    (snapshot) => snapshot.sessionId === sessionId && snapshot.canStop,
    "原写 owner 没有保留在途请求的停止权",
  );
  expect(await $(`${access}`).isExisting()).toBe(false);
}

async function expectConversation(sessionId: string, ...turns: [string, string][]) {
  expect((await getV4PaneSnapshot()).sessionId).toBe(sessionId);
  const messages = await getV4Messages();
  if (turns.at(-1)?.[0] === queuedPrompt) {
    // SRA03 的长行会让首轮退出虚拟列表；历史顺序由 mainRequests 的真实上游请求核对。
    // 仅比较实际挂载的队首助手行，仍要求整个增量连续、只有一行且跨重挂使用相同 ID。
    const replies = messages.filter(({ role, text }) => role === "assistant" && text.includes("SRA_QUEUED_TOP"));
    expect(replies).toHaveLength(1);
    const reply = replies[0]!;
    expect(reply.id).toBeTruthy();
    expect(reply.text.replace(/\s+/gu, " ")).toContain(turns.at(-1)![1]);
    return [reply.id];
  }
  expect(messages.map(({ role, text }) => ({ role, text: text.replace(/\s+/gu, " ") }))).toEqual(
    turns.flatMap(([user, assistant]) => [
      { role: "user", text: expect.stringContaining(user) },
      { role: "assistant", text: expect.stringContaining(assistant) },
    ]),
  );
  const ids = messages.map((message) => message.id);
  expect(ids.every(Boolean)).toBe(true);
  expect(new Set(ids).size).toBe(ids.length);
  return ids;
}

// 同一首段可能来自恢复快照。放行前必须缺少下一段，放行后还要停在新门上，不能用最终历史冒充订阅。
async function advanceLiveStream(fixture: "sra-owner" | "sra-queued" | "sac-quit", next: string) {
  expect((await getV4PaneSnapshot()).timelineText).not.toContain(next);
  await releaseControlledReplay(fixture);
  await waitForControlledReplay(fixture);
  await waitForV4AssistantMessageContaining(next);
}

// 首轮 marker 也出现在助手前缀里；bodyIncludes 命中并不能证明真实用户历史没有丢失或重复。
function expectUpstreamHistory(request: unknown, first: string, answer: string, next: string) {
  const { messages } = request as { messages: Array<{ role: string; content: unknown }> };
  const markers = [`${first}: Keep responding`, answer, next];
  const history = messages.flatMap(({ role, content }) => {
    const text = typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((block: { text?: string }) => block.text ?? "").join("")
        : "";
    return markers.flatMap((marker) => text.split(marker).slice(1).map(() => ({ role, marker })));
  });
  expect(history).toEqual([
    { role: "user", marker: markers[0] },
    { role: "assistant", marker: answer },
    { role: "user", marker: next },
  ]);
}

async function mainRequests(marker: string) {
  const path = process.env.E2E_PROVIDER_CAPTURE_PATH;
  if (!path) throw new Error("会话接管验收缺少 provider 抓包路径");
  const artifact = JSON.parse(await readFile(path, "utf8")) as E2ENetworkCaptureArtifact;
  // 按请求内容而不是已匹配的 fixture 计数：maxMatches 之后的漏配、失败和重复请求也必须算进去。
  return artifact.records.flatMap((record) => {
    const body = JSON.stringify(record.requestJson ?? {});
    if (
      record.method !== "POST" ||
      !record.path.includes("/messages") ||
      !body.includes(marker) ||
      body.includes("Generate a concise title") ||
      body.includes("CRITICAL: Respond with TEXT ONLY")
    ) {
      return [];
    }
    const id = record.replay?.fixtureId;
    if (id === "sra-successor") {
      expectUpstreamHistory(record.requestJson, ownerPrompt, "SRA_OWNER_DONE", successorPrompt);
    } else if (id === "sra-queued") {
      expectUpstreamHistory(record.requestJson, headPrompt, "SRA_HEAD_DONE", queuedPrompt);
    }
    return [{ id, status: record.status, code: record.statusCode }];
  });
}

// 长助手行跨越整个视口，行已挂载不代表尾文可见。测量标记本身，并扣掉底部固定的输入区。
async function expectTimelinePosition(marker: string, following: boolean) {
  await browser.waitUntil(async () => {
    const state = await getV4TimelineScrollState();
    const gap = state.scrollHeight - state.clientHeight - state.scrollTop;
    if (state.clientHeight <= 0 || state.scrollHeight <= state.clientHeight ||
        state.following !== String(following) || state.hasBackToBottom === following ||
        (following ? Math.abs(gap) > 2 : gap <= 2)) return false;
    return browser.execute((selector, target) => {
      const timeline = document.querySelector<HTMLElement>(selector);
      const dock = timeline?.querySelector('[data-v4-composer-dock="true"]');
      if (!timeline || !dock) return false;
      const bounds = timeline.getBoundingClientRect();
      const bottom = Math.min(bounds.bottom, dock.getBoundingClientRect().top);
      const rows = timeline.querySelectorAll<HTMLElement>("[data-row-id]");
      for (const row of rows) {
        if (!row.classList.contains("group/assistant-row")) continue;
        const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const start = node.textContent?.indexOf(target) ?? -1;
          if (start < 0) continue;
          const range = document.createRange();
          range.setStart(node, start);
          range.setEnd(node, start + target.length);
          const rect = range.getBoundingClientRect();
          if (rect.height > 0 && rect.top >= bounds.top && rect.bottom <= bottom) return true;
        }
      }
      return false;
    }, `${pane} [data-testid="${TID_V4_TIMELINE}"]`, marker);
  }, { timeout: 15_000, timeoutMsg: `SRA03: 主时间线未显示 ${marker} / following=${following}` });
}

async function expectQueuedTurnInFlight(sessionId: string, hosts: number[], text: string) {
  const marker = text.split(" ").at(-1)!;
  await waitForV4AssistantMessageContaining(marker);
  await expectTimelinePosition(marker, true);
  await expectWritableOwner(sessionId);
  await $(`${pane} [data-testid="${TID_V4_STOP}"]`).waitForClickable({ timeout: 15_000 });
  expect(await sessionWindows()).toHaveLength(1);
  await waitForControlledReplay("sra-queued");
  expect(await hostPids()).toEqual(hosts);
  expect(await mainRequests("E2E_SRA_ABSENT_")).toEqual([
    { id: "sra-head", status: "complete", code: 200 },
    { id: "sra-queued", status: "pending", code: undefined },
  ]);
  return expectConversation(sessionId, [headPrompt, "SRA_HEAD_DONE"], [queuedPrompt, text]);
}

const bgRoot = resolveE2ERuntimePath("close-confirmation");
const bgPrompt = "E2E_SRA_BG";
const bgDetails = '[role="tabpanel"][data-state="active"] [data-testid="background-bash-details"]';
const releaseWriter = (phase: number) => writeFile(join(bgRoot, `SRA04.${phase}.release`), "go");

function writerAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

// 从两条仍阻塞的真实工具进程往上找。Windows 的 runtime helper 也可能带启动参数，
// 取最近的 CLI 祖先，再沿实际父链核对 Host；没有完整链就失败，不能退回按进程数猜测。
function writerExecution(processes: E2EProcessInfo[], hosts: number[], writerPid: number, name: string) {
  const byPid = new Map(processes.map((item) => [item.pid, item]));
  const writer = byPid.get(writerPid);
  if (!writer?.command.includes("writer.cjs") || !writer.command.includes(name)) {
    throw new Error(`SRA05: ${name} 的实际进程与 PID 文件不符`);
  }
  let workerPid: number | undefined;
  const chain = [writerPid];
  let parent = byPid.get(writer.ppid);
  while (parent && !chain.includes(parent.pid)) {
    chain.push(parent.pid);
    if (hosts.includes(parent.pid)) {
      if (workerPid) return { hostPid: parent.pid, workerPid, writerPid, chain };
      break;
    }
    if (!workerPid && /(?:^|\s)app-server\s+--stdio(?:\s|$)/u.test(parent.command.replaceAll('"', ""))) {
      workerPid = parent.pid;
    }
    parent = byPid.get(parent.ppid);
  }
  throw new Error(`SRA05: ${name} 缺少通往本轮 Host 的 CLI 祖先链 (${chain.join(" → ")})`);
}

async function expectWorkerStarted(workerPid: number) {
  const dir = process.env.ZCODE_LOG_DIR;
  if (!dir) throw new Error("SRA05: 缺少本轮 Host 日志目录");
  const pidField = new RegExp(`\\bpid\\s*[:=]\\s*${workerPid}\\b`, "u");
  await browser.waitUntil(async () => {
    for (const file of await readdir(dir)) {
      if (!file.endsWith(".jsonl")) continue;
      const lines = (await readFile(join(dir, file), "utf8")).split("\n");
      if (lines.some((line) => {
        const index = line.indexOf("ZCode agent process started");
        return index >= 0 && pidField.test(line.slice(index).replace(/[\\"']/gu, ""));
      })) return true;
    }
    return false;
  }, { timeout: 15_000, interval: 500, timeoutMsg: `SRA05: 未找到真实 Worker ${workerPid} 的启动日志` });
}

async function launchRootWriter(side: "A" | "B", windowId: number) {
  const name = `SRA05${side}`;
  const marker = `E2E_SRA_ROOT_${side}`;
  await switchV4Mode("yolo");
  await browser.waitUntil(async () => (await getV4ConfigProjection()).mode === "yolo", {
    timeout: 15_000, timeoutMsg: `${name}: 项目草稿未切换到全权限模式`,
  });
  await sendV4Prompt(`${marker}: Run the background Bash fixture once.`);
  const parentDone = `${name}_PARENT_DONE`;
  await waitForV4AssistantMessageContaining(parentDone);
  const { sessionId } = await getV4PaneSnapshot();
  if (!sessionId || sessionId === "draft") throw new Error(`${name}: 未绑定真实会话`);
  const owner = await residentOwner(sessionId, windowId);
  const workId = await openBackgroundActivity(sessionId, parentDone, side === "A" ? 1 : 2);
  const output = await openWriterDetails(workId, `${name}_STDERR_中文`);
  const pid = Number(await readFile(join(bgRoot, `${name}.pid`), "utf8"));
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error(`${name}: 缺少 writer PID`);
  return { name, marker, side, sessionId, windowId, owner, workId, output, pid };
}

type RootWriter = Awaited<ReturnType<typeof launchRootWriter>>;

async function cancelRootWriter(writer: RootWriter) {
  const { name, sessionId, workId, pid, windowId, owner } = writer;
  expect(await residentOwner(sessionId, windowId)).toEqual(owner);
  expect(await openBackgroundActivity(sessionId, `${name}_PARENT_DONE`, writer.side === "B" ? 2 : 1)).toBe(workId);
  const cancel = $(`[data-testid="${testId(TID_V4_BACKGROUND_WORK_CANCEL, workId)}"]`);
  await cancel.waitForClickable({ timeout: 15_000 });
  await cancel.click();
  await browser.waitUntil(async () =>
    !writerAlive(pid) && (await $(bgDetails).getAttribute("data-work-id")) === workId &&
    (await $(bgDetails).getAttribute("data-status")) === "cancelled",
  { timeout: 30_000, timeoutMsg: `${name}: 原工作未被独立取消` });
  await waitForV4AssistantMessageContaining(`${name}_CANCEL_NOTED`);
  await waitForV4ConversationState(
    (state) => state.sessionId === sessionId && state.state === "idle" && state.queueCount === 0,
    `${name}: 原工具取消通知未收尾`,
  );
  expect(await residentOwner(sessionId, windowId)).toEqual(owner);
}

async function checkSharedExecution() {
  await prepareV4ConversationE2E();
  const windows = await sessionWindows();
  expect(windows).toHaveLength(1);
  const originalHosts = await hostPids();
  expect(originalHosts).toHaveLength(1);
  const aHandle = await browser.getWindowHandle();
  const names = ["SRA05A", "SRA05B"];
  const releases = names.flatMap((name) => [1, 2, 3].map((n) => join(bgRoot, `${name}.${n}.release`)));
  const writer = join(bgRoot, "writer.cjs");
  const files = [writer, ...releases, ...names.map((name) => join(bgRoot, `${name}.pid`))];
  await mkdir(bgRoot, { recursive: true });
  for (const file of files) await rm(file, { force: true });
  await copyFile(new URL("../../../../fixtures/fs/conversation-session/background-bash-output/writer.cjs", import.meta.url), writer);
  let second: number | undefined;
  let finished = false;
  try {
    second = await openSessionWindow("second", await browser.getWindowHandles());
    const bHandle = await browser.getWindowHandle();
    await prepareV4ConversationE2E();
    await switchToSessionWindow(aHandle);
    const a = await launchRootWriter("A", windows[0]!.id);
    await switchToSessionWindow(bHandle);
    const b = await launchRootWriter("B", second);
    expect(a.owner.workspace).toBe(b.owner.workspace);
    expect(a.owner.host).not.toBe(b.owner.host);
    expect(a.owner.lease).not.toBe(b.owner.lease);
    expect(a.sessionId).not.toBe(b.sessionId);
    expect(a.workId).not.toBe(b.workId);
    expect(a.output).not.toBe(b.output);
    expect(a.pid).not.toBe(b.pid);
    expect(await sessionWindows()).toHaveLength(2);
    const hosts = await hostPids();
    expect(hosts).toHaveLength(2);
    // 同一次 OS 采样必须同时包含两条活链，不能拿先后出现的同号进程作证。
    const processes = await listSystemProcesses();
    const left = writerExecution(processes, hosts, a.pid, a.name);
    const right = writerExecution(processes, hosts, b.pid, b.name);
    expect(left.hostPid).toBe(originalHosts[0]);
    expect(right.hostPid).toBe(left.hostPid);
    expect(right.workerPid).toBe(left.workerPid);
    await expectWorkerStarted(left.workerPid);

    await cancelRootWriter(b);
    await expectActivity("SRA05-only-A", 1);
    await switchToSessionWindow(aHandle);
    await closeSessionWindow(second);
    second = undefined;
    await browser.waitUntil(async () => (await hostPids()).length === 1, {
      timeout: 30_000, timeoutMsg: "SRA05: B 的窗口 Host 未退场",
    });
    expect(await hostPids()).toEqual(originalHosts);
    const survivor = writerExecution(await listSystemProcesses(), originalHosts, a.pid, a.name);
    expect(survivor).toEqual(left);
    expect(await readFile(a.output, "utf8")).not.toContain("SRA05A_SECOND_中文");
    await writeFile(join(bgRoot, "SRA05A.1.release"), "go");
    await waitForWriterOutput("SRA05A_SECOND_中文");
    await cancelRootWriter(a);
    await expectActivity("SRA05-finished", 0);
    for (const item of [a, b]) {
      expect(await mainRequests(item.marker)).toEqual(["start", "parent", "killed"].map((stage) => ({
        id: `sra-root-${item.side.toLowerCase()}-${stage}`, status: "complete", code: 200,
      })));
    }
    const artifactDir = process.env.ZCODE_E2E_ARTIFACT_DIR;
    if (!artifactDir) throw new Error("SRA05: 缺少证据目录");
    await writeFile(join(artifactDir, "SRA05-execution.json"), JSON.stringify({
      hosts, startedWorkerPid: left.workerPid,
      a: { sessionId: a.sessionId, workId: a.workId, ...left },
      b: { sessionId: b.sessionId, workId: b.workId, ...right },
      survivor,
    }, null, 2));
    finished = true;
  } finally {
    // 失败路径只放行文件屏障，不杀进程；保留文件供迟到的 writer 自行退出及诊断。
    if (!finished) for (const path of releases) await writeFile(path, "go");
    if (second !== undefined) {
      await switchToSessionWindow(aHandle);
      if ((await sessionWindows()).some((win) => win.id === second)) await closeSessionWindow(second);
    }
    if (finished) for (const path of files) await rm(path, { force: true });
  }
}

async function openBackgroundActivity(sessionId: string, parentDone = "SRA_BG_PARENT_DONE", active = 1) {
  await waitForV4AssistantMessageContaining(parentDone);
  await waitForV4ConversationState(
    (s) => s.sessionId === sessionId && s.state === "idle" && s.queueCount === 0,
    `${parentDone}: 父轮必须已经收尾，不能用前台活动证明后台保活`,
  );
  expect((await getV4PaneSnapshot()).canStop).toBe(false);
  await expectActivity(`${parentDone}-background-only`, active);
  await browser.waitUntil(async () => {
    const counts = await getV4ComposerBackgroundWorkCounts();
    return counts?.totalCount === 1 && counts.bashCount === 1;
  }, { timeout: 15_000, timeoutMsg: `${parentDone}: 原会话未显示唯一的后台 Bash` });
  await openV4ComposerRunningBackgroundWorks();
  const works = await getV4BackgroundWorks();
  expect(works).toHaveLength(1);
  const item = works[0]!;
  expect(item.status).toBe("running");
  expect(item.workId).toBeTruthy();
  return item.workId;
}

async function openWriterDetails(workId: string, marker: string) {
  await $('[data-status-capsule-content="activity"] [data-testid="background-bash-open"]').click();
  await $(bgDetails).waitForDisplayed({ timeout: 15_000 });
  expect(await $(bgDetails).getAttribute("data-work-id")).toBe(workId);
  expect(await $(bgDetails).getAttribute("data-status")).toBe("running");
  await waitForWriterOutput(marker);
  const path = await $(`${bgDetails} [data-testid="background-bash-file"]`).getAttribute("title");
  if (!path) throw new Error("SRA04: 详情缺少原始输出文件");
  return path;
}

async function waitForWriterOutput(marker: string) {
  await browser.waitUntil(
    async () => (await $(`${bgDetails} [data-testid="background-bash-output"]`).getText()).includes(marker),
    { timeout: 15_000, timeoutMsg: `SRA04: 实时详情缺少 ${marker}` },
  );
}

// 两个窗口都必须销毁；在重开前从原文件取证，不能让新页面的恢复动作代替后台执行。
async function advanceBackgroundWithoutWindows(windowId: number, output: string, hosts: number[]) {
  const handles = await browser.getWindowHandles();
  await closeSessionWindow(windowId);
  let reopened: number;
  try {
    expect(await getAllWindowInfo()).toHaveLength(0);
    const next = "SRA04_SECOND_中文";
    expect(await readFile(output, "utf8")).not.toContain(next);
    await releaseWriter(1);
    await browser.waitUntil(async () => (await readFile(output, "utf8")).includes(next), {
      timeout: 15_000, timeoutMsg: "SRA04: 零窗期间原文件没有新输出",
    });
    // B 的只读路由结算并退场后再重开，排除恰巧选到另一个仍在清理的 Host。
    await browser.waitUntil(async () => (await hostPids()).length === 1, {
      timeout: 30_000, timeoutMsg: "SRA04: 只读窗口的空闲 Host 未退场",
    });
    expect(await hostPids()).toEqual(hosts);
    expect(await getAllWindowInfo()).toHaveLength(0);
  } finally {
    reopened = await openSessionWindow("reopen", handles);
  }
  return reopened;
}

describe("Session activity close confirmation and resident sessions (pending SAC/SRA)", () => {
  afterEach(async () => {
    if (!(await browser.$(pane).isExisting())) return;
    // 只读投影也能显示 streaming，但不能向它派发清理用的 Stop。
    if ((await getV4PaneSnapshot()).canStop) {
      await clickV4Stop();
      await waitForV4ConversationState(
        (state) => state.state === "idle",
        "Cleanup stop failed",
        30_000,
      );
    }
    await browser.electron.restoreAllMocks();
  });

  after(async () => {
    const artifactDir = process.env.ZCODE_E2E_ARTIFACT_DIR;
    if (artifactDir) {
      await mkdir(artifactDir, { recursive: true });
      await writeFile(
        join(artifactDir, "SAC-activity.json"),
        JSON.stringify(observations, null, 2),
      );
    }
    await clearAppData();
  });

  it("SAC01: real Host/CLI foreground activity returns one, then zero after stop and finish", async function () {
    this.timeout(120_000);
    await prepareShellAndDismissOnboarding();
    await prepareV4ConversationE2E();
    await expectActivity("initial-idle", 0);
    await startHeldTurn("E2E_SAC_STOP", "sac-stop");
    const gateway = await waitForControlledReplay("sac-stop");
    await clickV4Stop();
    // Stop 应主动断开上游，不由测试放行。服务端断开时撤销门，不会写成正常 complete。
    await browser.waitUntil(async () => {
      const response = await fetch(`${gateway}/__e2e__/gates`, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error(`SAC01: 无法读取受控流状态 (${response.status})`);
      return !(await response.json() as string[]).includes("sac-stop");
    }, { timeout: 15_000, timeoutMsg: "SAC01: Stop 未断开原请求" });
    await waitForV4ConversationState(
      (state) => state.state === "idle",
      "Stop did not settle",
      30_000,
    );
    await expectActivity("stopped", 0);

    await startHeldTurn("E2E_SAC_FINISH", "sac-finish");
    await releaseControlledReplay("sac-finish");
    await waitForV4AssistantMessageContaining("SAC_FINISH_DONE");
    await waitForV4ConversationState(
      (state) => state.state === "idle",
      "Finish did not settle",
      30_000,
    );
    await expectActivity("finished", 0);
  });

  it("SAC01: production Main cancels real app.quit without stopping the active session", async function () {
    this.timeout(120_000);
    // 普通 WDIO 构建固定 test 后端，不能命中 production 退出门控；此段仅接收显式打包验收。
    // 打包产物也必须由当前源码以 production 后端构建；仅设置运行时 ZCODE_ENV 不生效。
    if (!(await browser.electron.execute((electron) => electron.app.isPackaged))) this.skip();
    await prepareShellAndDismissOnboarding();
    await prepareV4ConversationE2E({ skipProvider: true });
    await expectActivity("quit-initial-idle", 0);
    const dialog = await browser.electron.mock("dialog", "showMessageBoxSync");
    await dialog.mockReturnValue(1);
    await startHeldTurn("E2E_SAC_QUIT", "sac-quit");
    const { sessionId } = await getV4PaneSnapshot();
    if (!sessionId || sessionId === "draft") throw new Error("SAC01: 退出前没有真实会话");
    const windows = await sessionWindows();
    expect(windows).toHaveLength(1);
    const windowId = windows[0]!.id;
    const owner = await residentOwner(sessionId, windowId);
    const prefix = "E2E_SAC_QUIT_STREAMING";
    const rows = await expectConversation(sessionId, ["E2E_SAC_QUIT", prefix]);

    // 真实 before-quit 必须每次都重新确认，不能拿第一次取消后残留的 running 画面当作保活。
    for (const attempt of [1, 2]) {
      await browser.electron.execute((electron) => electron.app.quit());
      await expect(dialog).toHaveBeenCalledTimes(attempt);
      expect(dialog.mock.calls[attempt - 1]?.at(-1)).toMatchObject({
        type: "question",
        defaultId: 1,
        cancelId: 1,
        buttons: [expect.stringMatching(/Quit|退出/u), expect.stringMatching(/Cancel|取消/u)],
        detail: expect.stringMatching(/In-progress sessions: 1\.|正在进行的会话：1 个/u),
      });
      if (attempt === 1) await advanceLiveStream("sac-quit", "SAC_QUIT_LIVE");
      await waitForControlledReplay("sac-quit");
      await expectWritableOwner(sessionId);
      expect(await residentOwner(sessionId, windowId)).toEqual(owner);
      expect(await expectConversation(sessionId, ["E2E_SAC_QUIT", `${prefix} SAC_QUIT_LIVE`])).toEqual(rows);
      await expectActivity(`quit-cancelled-${attempt}`, 1);
    }
    await browser.saveScreenshot(join(process.env.ZCODE_E2E_ARTIFACT_DIR!, "SAC01-cancelled.png"));
    await releaseControlledReplay("sac-quit");
    await waitForV4AssistantMessageContaining("SAC_QUIT_DONE");
    await waitForV4ConversationState(
      (snapshot) => snapshot.sessionId === sessionId && snapshot.state === "idle",
      "Cancelled quit lost execution",
      30_000,
    );
    await expectActivity("quit-cancelled-then-finished", 0);
    await waitForUpstreamNetworkCapture("E2E_SAC_QUIT");
    expect(await mainRequests("E2E_SAC_QUIT")).toEqual([{ id: "sac-quit", status: "complete", code: 200 }]);
  });

  // A 关窗后 B 的私有执行端口仍会保留 A；不能在双窗接管之后等待 A 退场再做单 Host 基线。
  it("SRA03: 最后会话窗口关闭后 CLI 继续消费队列，重开原会话不重发", checkQueuedReopen).timeout(240_000);
  it("SRA04: 后台独占保活，B 只读且不能接管，零窗推进后重挂取消原 Bash", checkBackgroundReopen).timeout(240_000);
  it("SRA05: 双窗不同会话共享实际 Worker，先关 B 后 A 仍能推进并取消", checkSharedExecution).timeout(240_000);

  it("SRA01–02: B 忙拒绝后接管并续发，C 保留历史、手动重连且不能接管活窗", async function () {
    this.timeout(240_000);
    const { sessionId, windowId, handles, owner } = await startResidentSession(ownerPrompt, "sra-owner");
    const ownerHandle = await browser.getWindowHandle();
    const prefix = `${ownerPrompt}_STREAMING`;
    const live = `${prefix} SRA_READER_LIVE`;
    const continued = `${live} SRA_BUSY_LIVE`;
    const completed = `${continued} SRA_OWNER_DONE`;
    const ownerRows = await expectConversation(sessionId, [ownerPrompt, prefix]);
    let readerId: number | undefined;
    let observerId: number | undefined;
    let readerHandle = "";
    try {
      readerId = await openSessionWindow("second", handles);
      readerHandle = await browser.getWindowHandle();
      expect(await sessionWindows()).toHaveLength(2);
      await pinE2ELocale("en-US");
      await selectV4TaskById(sessionId, 30_000);
      await waitForV4AssistantMessageContaining(prefix);
      await expectReadonly(sessionId, "readonly");
      expect(await expectConversation(sessionId, [ownerPrompt, prefix])).toEqual(ownerRows);

      // B 的聚焦、Escape 和只读挂接不能夺走 A 的写租约；回到 B 后仍必须是同一份只读投影。
      await switchToSessionWindow(ownerHandle);
      await expectWritableOwner(sessionId);
      await switchToSessionWindow(readerHandle);
      await expectReadonlyEscape(readerId, sessionId);
      await switchToSessionWindow(ownerHandle);
      await expectWritableOwner(sessionId);
      await switchToSessionWindow(readerHandle);

      expect(await residentOwner(sessionId, windowId)).toEqual(owner);
      await reloadSessionWindow(readerId, sessionId);
      await pinE2ELocale("en-US");
      await waitForV4AssistantMessageContaining(prefix);
      await expectReadonly(sessionId, "readonly");
      expect(await expectConversation(sessionId, [ownerPrompt, prefix])).toEqual(ownerRows);
      await expectStaleRetryIgnored(readerId, sessionId, prefix);
      expect(await residentOwner(sessionId, windowId)).toEqual(owner);
      expect(await expectConversation(sessionId, [ownerPrompt, prefix])).toEqual(ownerRows);
      await advanceLiveStream("sra-owner", "SRA_READER_LIVE");
      await expectReadonly(sessionId, "readonly");
      expect(await expectConversation(sessionId, [ownerPrompt, live])).toEqual(ownerRows);
      await switchToSessionWindow(ownerHandle);
      await waitForV4AssistantMessageContaining("SRA_READER_LIVE");
      await expectWritableOwner(sessionId);
      expect(await expectConversation(sessionId, [ownerPrompt, live])).toEqual(ownerRows);
      expect(await residentOwner(sessionId, windowId)).toEqual(owner);
      await switchToSessionWindow(readerHandle);
      await waitForControlledReplay("sra-owner");
      expect(await mainRequests("E2E_SRA_LEASE_")).toEqual([
        { id: "sra-owner", status: "pending", code: undefined },
      ]);

      // 必须先开 C 再关 A，否则新窗口会正常复用已摘窗的 A，测不到旁观者失联。
      observerId = await openSessionWindow("third", await browser.getWindowHandles());
      const observerHandle = await browser.getWindowHandle();
      expect(await sessionWindows()).toHaveLength(3);
      await pinE2ELocale("en-US");
      await selectV4TaskById(sessionId, 30_000);
      await waitForV4AssistantMessageContaining("SRA_READER_LIVE");
      await expectReadonly(sessionId, "readonly");
      expect(await expectConversation(sessionId, [ownerPrompt, live])).toEqual(ownerRows);
      await switchToSessionWindow(readerHandle);

      // 摘掉 A 再请求，以同号 busy 回执区分忙拒绝、活窗拒绝和连接故障。
      await closeSessionWindow(windowId);
      try {
        try {
          expect((await sessionWindows()).map((win) => win.id).sort()).toEqual([readerId, observerId].sort());
          await expectReadonly(sessionId, "readonly");
          await clickTakeover(sessionId, "busy");
          await expectActivity("SRA02-takeover-refused", 1);
          expect(await residentOwner(sessionId)).toEqual(owner);
          expect(await expectConversation(sessionId, [ownerPrompt, live])).toEqual(ownerRows);
        } finally {
          // A 已销毁，B 无权 Stop。即使前置断言失败也要依次解除两个门，不能遗留挂起的原流。
          await advanceLiveStream("sra-owner", "SRA_BUSY_LIVE");
        }
        await expectReadonly(sessionId, "failed");
        expect(await expectConversation(sessionId, [ownerPrompt, continued])).toEqual(ownerRows);
        expect(await mainRequests("E2E_SRA_LEASE_")).toEqual([
          { id: "sra-owner", status: "pending", code: undefined },
        ]);
      } finally {
        await releaseControlledReplay("sra-owner");
      }
      await waitForV4AssistantMessageContaining("SRA_OWNER_DONE");
      await waitForV4ConversationState(
        (s) => s.sessionId === sessionId && s.state === "idle",
        "只读端未看到原执行收尾",
      );
      await expectActivity("SRA02-original-finished", 0);
      await expectReadonly(sessionId, "failed");
      expect(await $(access).getText()).not.toContain("running in the background");
      expect(await residentOwner(sessionId)).toEqual(owner);
      await expectConversation(sessionId, [ownerPrompt, completed]);

      await switchToSessionWindow(observerHandle);
      await waitForV4AssistantMessageContaining("SRA_OWNER_DONE");
      await expectReadonly(sessionId, "readonly");
      const observedRows = await expectConversation(sessionId, [ownerPrompt, completed]);
      await observeAccess(sessionId);
      await switchToSessionWindow(readerHandle);
      await clickTakeover(sessionId, "owner");
      const successor = await residentOwner(sessionId, readerId);
      expect(successor.workspace).toBe(owner.workspace);
      expect(successor.host).not.toBe(owner.host);
      expect(successor.lease).not.toBe(owner.lease);
      await waitForV4AssistantMessageContaining("SRA_OWNER_DONE");
      await expectConversation(sessionId, [ownerPrompt, completed]);
      await switchToSessionWindow(observerHandle);
      await reconnectObserver(sessionId, completed, observedRows);
      await clickTakeover(sessionId, "active-window");
      expect(await residentOwner(sessionId, readerId)).toEqual(successor);
      await switchToSessionWindow(readerHandle);
      await sendV4Prompt(successorPrompt);
      await waitForV4AssistantMessageContaining("SRA_SUCCESSOR_DONE");
      await waitForV4ConversationState(
        (s) => s.sessionId === sessionId && s.state === "idle" && s.queueCount === 0,
        "接管后续发未收尾",
      );
      expect(await residentOwner(sessionId, readerId)).toEqual(successor);
      const sentRows = await expectConversation(
        sessionId,
        [ownerPrompt, completed],
        [successorPrompt, "SRA_SUCCESSOR_DONE"],
      );
      await switchToSessionWindow(observerHandle);
      await waitForV4AssistantMessageContaining("SRA_SUCCESSOR_DONE");
      await expectReadonly(sessionId, "failed");
      expect(await expectConversation(
        sessionId,
        [ownerPrompt, completed],
        [successorPrompt, "SRA_SUCCESSOR_DONE"],
      )).toEqual(sentRows);
      await waitForUpstreamNetworkCapture(successorPrompt);
      expect(await mainRequests("E2E_SRA_LEASE_")).toEqual([
        { id: "sra-owner", status: "complete", code: 200 },
        { id: "sra-successor", status: "complete", code: 200 },
      ]);
    } finally {
      // 保留当前执行窗供 afterEach 清理。切换到幸存页面后再关 C，不能向已销毁的页面发送命令。
      const windows = await sessionWindows();
      const ownerOpen = windows.some((win) => win.id === windowId);
      await switchToSessionWindow(ownerOpen ? ownerHandle : readerHandle);
      if (observerId !== undefined && windows.some((win) => win.id === observerId)) {
        await closeSessionWindow(observerId);
      }
      if (ownerOpen && readerId !== undefined && windows.some((win) => win.id === readerId)) {
        await closeSessionWindow(readerId);
      }
    }
  });

  async function checkQueuedReopen() {
    const { sessionId, windowId, handles, owner } = await startResidentSession(headPrompt, "sra-head");
    await sendV4Prompt(queuedPrompt);
    await waitForV4QueueCount(1);
    const [queued] = await getV4QueueItems();
    expect(queued?.queueItemId).toBeTruthy();
    expect(queued?.text).toContain(queuedPrompt);
    expect(await getV4QueueAutoDrain()).toBe(true);

    // 本例从单个窗口 Host 开始，不把已摘窗、仍服务另一窗口的执行根当作空闲进程。
    await browser.waitUntil(async () => (await hostPids()).length === 1, {
      timeout: 30_000, timeoutMsg: "SRA03 关窗前没有唯一的本地 Host",
    });
    const hosts = await hostPids();
    expect(hosts).toHaveLength(1);
    let reopened: number;
    // 不保留任何辅助窗口。关闭后只经 Main CDP、只读登记和回放网关观测；不向旧 renderer 发命令。
    expect(await getAllWindowInfo()).toHaveLength(1);
    await closeSessionWindow(windowId);
    try {
      expect(await getAllWindowInfo()).toHaveLength(0);
      expect(await residentOwner(sessionId)).toEqual(owner);
      expect(await mainRequests("E2E_SRA_ABSENT_")).toEqual([
        { id: "sra-head", status: "pending", code: undefined },
      ]);
      await releaseControlledReplay("sra-head");
      // 队首 matcher 要求首轮尾文。只有 CLI 在无人观察时读到尾帧并推进，才会进入第二道门。
      await waitForControlledReplay("sra-queued");
      expect(await getAllWindowInfo()).toHaveLength(0);
      expect(await hostPids()).toEqual(hosts);
      expect(await residentOwner(sessionId)).toEqual(owner);
      expect(await mainRequests("E2E_SRA_ABSENT_")).toEqual([
        { id: "sra-head", status: "complete", code: 200 },
        { id: "sra-queued", status: "pending", code: undefined },
      ]);
    } finally {
      // 无人阶段断言失败也必须把驱动交回真实 renderer，不能对销毁的页面执行收尾。
      reopened = await openSessionWindow("reopen", handles);
    }
    const prefix = "SRA_QUEUED_STREAMING";
    const live = `${prefix} SRA_REOPEN_LIVE`;
    const reloaded = `${live} SRA_RELOAD_LIVE`;
    try {
      expect(reopened).not.toBe(windowId);
      // 新窗的物理路由在选任务之前就应提交，不能由首次会话 subscribe 重签租约补救。
      expect(await residentOwner(sessionId, reopened)).toEqual(owner);
      await setV4ElectronWindowSize(1100, 720);
      await selectV4TaskById(sessionId, 30_000);
      const originalRows = await expectQueuedTurnInFlight(sessionId, hosts, prefix);
      expect(await residentOwner(sessionId, reopened)).toEqual(owner);
      await advanceLiveStream("sra-queued", "SRA_REOPEN_LIVE");
      expect(await expectQueuedTurnInFlight(sessionId, hosts, live)).toEqual(originalRows);

      // 旧页明确离底。新页只能读取真实会话，不能继承旧 renderer 的内存滚动记忆。
      await scrollV4TimelineToTop();
      await expectTimelinePosition("SRA_QUEUED_TOP", false);
      await reloadSessionWindow(reopened, sessionId);
      expect(await expectQueuedTurnInFlight(sessionId, hosts, live)).toEqual(originalRows);
      await advanceLiveStream("sra-queued", "SRA_RELOAD_LIVE");
      expect(await expectQueuedTurnInFlight(sessionId, hosts, reloaded)).toEqual(originalRows);
      expect(await residentOwner(sessionId, reopened)).toEqual(owner);
      await expectActivity("SRA03-reloaded-in-flight", 1);
    } finally {
      await releaseControlledReplay("sra-queued");
    }
    await waitForV4AssistantMessageContaining("SRA_QUEUED_DONE");
    await waitForUpstreamNetworkCapture(queuedPrompt);
    await waitForV4ConversationState(
      (s) => s.sessionId === sessionId && s.state === "idle" && s.queueCount === 0,
      "重开后原会话未完成队列收尾",
    );
    await expectActivity("SRA03-reloaded-finished", 0);
    expect(await residentOwner(sessionId, reopened)).toEqual(owner);
    await expectConversation(
      sessionId,
      [headPrompt, "SRA_HEAD_DONE"],
      [queuedPrompt, `${reloaded} SRA_QUEUED_DONE`],
    );
    expect(await mainRequests("E2E_SRA_ABSENT_")).toEqual([
      { id: "sra-head", status: "complete", code: 200 },
      { id: "sra-queued", status: "complete", code: 200 },
    ]);
  }

  async function checkBackgroundReopen() {
    await prepareV4ConversationE2E();
    await switchV4Mode("yolo");
    await browser.waitUntil(async () => (await getV4ConfigProjection()).mode === "yolo", {
      timeout: 15_000, timeoutMsg: "SRA04: 项目草稿未切换到全权限模式",
    });
    const windows = await getAllWindowInfo();
    expect(windows).toHaveLength(1);
    const original = windows[0]!.id;
    const hosts = await hostPids();
    expect(hosts).toHaveLength(1);
    await mkdir(bgRoot, { recursive: true });
    // 使用专属目录和文件名，旧运行留下的 release 不能直接放行这一次的 writer。
    const pidPath = join(bgRoot, "SRA04.pid");
    const writer = join(bgRoot, "writer.cjs");
    const files = [pidPath, writer, ...[1, 2, 3].map((n) => join(bgRoot, `SRA04.${n}.release`))];
    for (const path of files) await rm(path, { force: true });
    await copyFile(new URL("../../../../fixtures/fs/conversation-session/background-bash-output/writer.cjs", import.meta.url), writer);
    let pid: number | undefined;
    try {
      await sendV4Prompt(`${bgPrompt}: Run the background Bash fixture once.`);
      await waitForV4AssistantMessageContaining("SRA_BG_PARENT_DONE");
      const { sessionId } = await getV4PaneSnapshot();
      if (!sessionId || sessionId === "draft") throw new Error("SRA04: 未绑定真实会话");
      const owner = await residentOwner(sessionId, original);
      const workId = await openBackgroundActivity(sessionId);
      const cancel = `[data-testid="${testId(TID_V4_BACKGROUND_WORK_CANCEL, workId)}"]`;
      await $(cancel).waitForClickable({ timeout: 15_000 });
      const output = await openWriterDetails(workId, "SRA04_STDERR_中文");
      const writerPid = Number(await readFile(pidPath, "utf8"));
      if (!Number.isSafeInteger(writerPid) || writerPid <= 0) throw new Error("SRA04: 缺少实际 writer PID");
      pid = writerPid;
      expect(writerAlive(pid)).toBe(true);
      const launched = [
        { id: "sra-bg-start", status: "complete", code: 200 },
        { id: "sra-bg-parent", status: "complete", code: 200 },
      ];
      expect(await mainRequests(bgPrompt)).toEqual(launched);

      const reader = await openSessionWindow("second", await browser.getWindowHandles());
      expect(await sessionWindows()).toHaveLength(2);
      expect(await hostPids()).toHaveLength(2);
      await pinE2ELocale("en-US");
      await selectV4TaskById(sessionId, 30_000);
      await expectReadonly(sessionId, "readonly");
      // 展开同一工作再验无按钮，不能用面板尚未挂载造成的空集合冒充权限校验。
      expect(await openBackgroundActivity(sessionId)).toBe(workId);
      expect(await $(access).getText()).toContain("running in the background");
      expect(await $(cancel).isExisting()).toBe(false);
      await browser.keys("Escape");
      await $('[data-status-capsule-content="activity"]').waitForExist({ reverse: true, timeout: 15_000 });
      await closeSessionWindow(original);
      await clickTakeover(sessionId, "busy");
      expect(await $(access).getText()).toContain("running in the background");
      expect(await residentOwner(sessionId)).toEqual(owner);
      await expectActivity("SRA04-background-takeover-refused", 1);

      const reopened = await advanceBackgroundWithoutWindows(reader, output, hosts);
      expect([original, reader]).not.toContain(reopened);
      expect(await residentOwner(sessionId, reopened)).toEqual(owner);
      await selectV4TaskById(sessionId, 30_000);
      expect(await openBackgroundActivity(sessionId)).toBe(workId);
      expect(await openWriterDetails(workId, "SRA04_SECOND_中文")).toBe(output);
      expect(await hostPids()).toEqual(hosts);
      expect(Number(await readFile(pidPath, "utf8"))).toBe(pid);
      expect(writerAlive(pid)).toBe(true);
      expect(await readFile(output, "utf8")).not.toContain("SRA04_THIRD_no_newline");
      await releaseWriter(2);
      await waitForWriterOutput("SRA04_THIRD_no_newline");
      expect(await mainRequests(bgPrompt)).toEqual(launched);

      // 第三个文件屏障保持关闭。只有用户点击原 workId 的取消才允许 writer 退场。
      expect(await openBackgroundActivity(sessionId)).toBe(workId);
      await $(cancel).waitForClickable({ timeout: 15_000 });
      await $(cancel).click();
      await browser.waitUntil(async () =>
        !writerAlive(writerPid) && (await $(bgDetails).getAttribute("data-status")) === "cancelled",
      { timeout: 30_000, timeoutMsg: "SRA04: 原进程未退出或原工作未结算为 cancelled" });
      expect(await $(bgDetails).getAttribute("data-work-id")).toBe(workId);
      await waitForWriterOutput("SRA04_THIRD_no_newline");
      await waitForV4AssistantMessageContaining("SRA_BG_CANCEL_NOTED");
      await waitForV4ConversationState(
        (s) => s.sessionId === sessionId && s.state === "idle" && s.queueCount === 0,
        "SRA04: 原工具的取消通知未收尾",
      );
      await expectActivity("SRA04-cancelled", 0);
      expect(await getV4ComposerBackgroundWorkCounts()).toBeNull();
      expect(await residentOwner(sessionId, reopened)).toEqual(owner);
      expect(await mainRequests(bgPrompt)).toEqual([...launched, { id: "sra-bg-killed", status: "complete", code: 200 }]);
    } finally {
      // 失败时也让 writer 自行结束，不通过强杀或清理结果满足上面的取消断言。
      if (pid === undefined || writerAlive(pid)) {
        for (const phase of [1, 2, 3]) await releaseWriter(phase);
      }
      if (pid !== undefined) {
        const current = pid;
        await browser.waitUntil(() => !writerAlive(current), { timeout: 15_000, timeoutMsg: "SRA04: writer 未退出" });
        for (const path of files) await rm(path, { force: true });
      }
    }
  }
});

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BufferReader, deserialize, VSBuffer } from "@zcode/rpc";
import { SESSION_RESIDENT_ERROR_CODES } from "@zcode/shared/session-resident";
import {
  TID_V4_COMPOSER_INPUT,
  TID_V4_COMPOSER_SEND,
  TID_V4_EDIT,
  TID_V4_SESSION_PANE,
  TID_V4_STOP,
  testId,
} from "@zcode/shared/test-ids";
import { clearAppData, DEFAULT_WORKSPACE, getAllWindowInfo, pinE2ELocale } from "#e2e/helpers/desktop-app";
import { releaseControlledReplay, waitForControlledReplay } from "#e2e/helpers/controlled-replay";
import type { E2ENetworkCaptureArtifact } from "#e2e/helpers/network-capture-proxy";
import { dismissOccupationOnboarding } from "#e2e/helpers/occupation-onboarding";
import { ensureProjectExpanded } from "#e2e/helpers/project-sidebar";
import { isMainRendererUrl } from "#e2e/helpers/resource-manager";
import { waitForUpstreamNetworkCapture } from "#e2e/helpers/upstream-capture";
import {
  clickV4Stop,
  getV4ConversationState,
  getV4Messages,
  getV4PaneSnapshot,
  getV4QueueAutoDrain,
  getV4QueueItems,
  prepareV4ConversationE2E,
  selectV4TaskById,
  sendV4Prompt,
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

declare global {
  interface Window {
    __sraTakeoverProbe?: () => { calls: number[][]; busy: number[][] };
  }
}

// 所有接管错误共用 failed 文案。只旁听本次点击所在端口，不发送、拦截或改写任何产品 RPC。
async function clickTakeover(sessionId: string, expected: "busy" | "owner") {
  await browser.execute((target, busyCode) => {
    const original = MessagePort.prototype.postMessage;
    const decoder = new TextDecoder();
    const calls: number[][] = [];
    const busy: number[][] = [];
    let port: MessagePort | undefined;
    const onReply = ({ data }: MessageEvent<unknown>) => {
      if (data instanceof Uint8Array && decoder.decode(data).includes(busyCode)) {
        busy.push(Array.from(data));
      }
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
            calls.push(Array.from(data));
          }
        }
      }
      Reflect.apply(original, this, args);
    };
    window.__sraTakeoverProbe = () => {
      MessagePort.prototype.postMessage = original;
      port?.removeEventListener("message", onReply);
      delete window.__sraTakeoverProbe;
      return { calls, busy };
    };
  }, sessionId, SESSION_RESIDENT_ERROR_CODES.ownerBusy);

  let trace: { calls: number[][]; busy: number[][] };
  try {
    await $(takeover).click();
    if (expected === "busy") {
      await expectReadonly(sessionId, "failed");
    } else {
      await $(access).waitForExist({ reverse: true, timeout: 30_000 });
      await $(`${pane}[data-session-id="${sessionId}"] [data-testid="${TID_V4_COMPOSER_INPUT}"][contenteditable="true"]`)
        .waitForDisplayed({ timeout: 30_000 });
    }
  } finally {
    trace = await browser.execute(() => window.__sraTakeoverProbe!());
  }

  const reader = (bytes: number[]) => new BufferReader(VSBuffer.wrap(Uint8Array.from(bytes)));
  const headers = trace.calls.map((bytes) => deserialize(reader(bytes)) as [number, number, string, string]);
  expect(headers.map((header) => header[3])).toEqual(
    expected === "busy" ? ["takeoverSessionOwnership"] : ["takeoverSessionOwnership", "subscribeConversationV4"],
  );
  if (expected === "busy") {
    expect(trace.busy).toHaveLength(1);
    const reply = reader(trace.busy[0]!);
    // Channel RPC 的 PromiseError 信封为 [202, requestId]；其他并发调用的失败不能充当本次拒绝。
    expect(deserialize(reply)).toEqual([202, headers[0]![1]]);
    expect(deserialize(reply)).toMatchObject({ code: SESSION_RESIDENT_ERROR_CODES.ownerBusy });
  } else {
    expect(trace.busy).toHaveLength(0);
  }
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

async function openSessionWindow(kind: "second" | "reopen", handles: string[]) {
  // 仅布置双窗时屏蔽已有窗口的发现。零窗口重开必须原样经过产品的 activate 路径。
  // 超时只用于失败清理，不作为窗口已就绪或会话已挂接的依据。
  const id = await browser.electron.execute(async (electron, second) => {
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
        if (second) electron.BrowserWindow.getAllWindows = original;
      }
      app.once("browser-window-created", created);
      if (second) electron.BrowserWindow.getAllWindows = () => [];
      try {
        app.emit("activate");
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }, kind === "second");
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
    state === "readonly" ? "Another window controls this session" : "This session is still read-only",
  );
  expect(await $(takeover).getText()).toBe("Take control");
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
  expect(messages.map(({ role, text }) => ({ role, text }))).toEqual(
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
async function advanceLiveStream(fixture: "sra-owner" | "sra-queued", next: string) {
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

async function expectQueuedTurnInFlight(sessionId: string, hosts: number[], text: string) {
  await waitForV4AssistantMessageContaining(text);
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
    await clickV4Stop();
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
    const sessionId = (await getV4ConversationState()).taskId;

    // 不 mock app.quit：让真实 before-quit 读取 Host 上报计数，再由同步原生对话框取消。
    await browser.electron.execute((electron) => electron.app.quit());
    await expect(dialog).toHaveBeenCalledTimes(1);
    await expect(dialog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        type: "question",
        defaultId: 1,
        cancelId: 1,
        buttons: expect.arrayContaining([expect.stringMatching(/Cancel|取消/u)]),
        detail: expect.stringMatching(/In-progress sessions: 1|正在进行的会话：1/u),
      }),
    );
    const state = await getV4ConversationState();
    expect(state.taskId).toBe(sessionId);
    expect(state.state).toBe("streaming");
    await waitForControlledReplay("sac-quit");
    await expectActivity("quit-cancelled-still-running", 1);
    await browser.saveScreenshot(join(process.env.ZCODE_E2E_ARTIFACT_DIR!, "SAC01-cancelled.png"));
    await releaseControlledReplay("sac-quit");
    await waitForV4ConversationState(
      (snapshot) => snapshot.state === "idle",
      "Cancelled quit lost execution",
      30_000,
    );
    await expectActivity("quit-cancelled-then-finished", 0);
  });

  it("SRA01–02: B 只读挂接，A 关窗后忙时接管失败，收尾后显式重试并续发", async function () {
    this.timeout(240_000);
    const { sessionId, windowId, handles, owner } = await startResidentSession(ownerPrompt, "sra-owner");
    const ownerHandle = await browser.getWindowHandle();
    const prefix = `${ownerPrompt}_STREAMING`;
    const live = `${prefix} SRA_READER_LIVE`;
    const continued = `${live} SRA_BUSY_LIVE`;
    const completed = `${continued} SRA_OWNER_DONE`;
    const ownerRows = await expectConversation(sessionId, [ownerPrompt, prefix]);
    let readerId: number | undefined;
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
      await browser.keys("Escape");
      await waitForControlledReplay("sra-owner");
      await expectActivity("SRA01-readonly-escape", 1);
      await expectReadonly(sessionId, "readonly");
      await switchToSessionWindow(ownerHandle);
      await expectWritableOwner(sessionId);
      await switchToSessionWindow(readerHandle);

      expect(await residentOwner(sessionId, windowId)).toEqual(owner);
      await reloadSessionWindow(readerId, sessionId);
      await pinE2ELocale("en-US");
      await waitForV4AssistantMessageContaining(prefix);
      await expectReadonly(sessionId, "readonly");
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

      // 摘掉 A 再请求，以同号 busy 回执区分忙拒绝、活窗拒绝和连接故障。
      await closeSessionWindow(windowId);
      try {
        try {
          expect((await sessionWindows()).map((win) => win.id)).toEqual([readerId]);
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
      expect(await residentOwner(sessionId)).toEqual(owner);
      await expectConversation(sessionId, [ownerPrompt, completed]);

      await clickTakeover(sessionId, "owner");
      const successor = await residentOwner(sessionId, readerId);
      expect(successor.workspace).toBe(owner.workspace);
      expect(successor.host).not.toBe(owner.host);
      expect(successor.lease).not.toBe(owner.lease);
      await waitForV4AssistantMessageContaining("SRA_OWNER_DONE");
      await expectConversation(sessionId, [ownerPrompt, completed]);
      await sendV4Prompt(successorPrompt);
      await waitForV4AssistantMessageContaining("SRA_SUCCESSOR_DONE");
      await waitForV4ConversationState(
        (s) => s.sessionId === sessionId && s.state === "idle" && s.queueCount === 0,
        "接管后续发未收尾",
      );
      expect(await residentOwner(sessionId, readerId)).toEqual(successor);
      await expectConversation(
        sessionId,
        [ownerPrompt, completed],
        [successorPrompt, "SRA_SUCCESSOR_DONE"],
      );
      await waitForUpstreamNetworkCapture(successorPrompt);
      expect(await mainRequests("E2E_SRA_LEASE_")).toEqual([
        { id: "sra-owner", status: "complete", code: 200 },
        { id: "sra-successor", status: "complete", code: 200 },
      ]);
    } finally {
      // 断言在关 A 之前失败时，移除只读 B，交给原有 afterEach 停止 A 的在途请求。
      if (readerId !== undefined && (await sessionWindows()).some((win) => win.id === windowId)) {
        await switchToSessionWindow(ownerHandle);
        if ((await sessionWindows()).some((win) => win.id === readerId)) {
          await closeSessionWindow(readerId);
        }
      }
    }
  });

  it("SRA03: 最后会话窗口关闭后 CLI 继续消费队列，重开原会话不重发", async function () {
    this.timeout(240_000);
    const { sessionId, windowId, handles, owner } = await startResidentSession(headPrompt, "sra-head");
    await sendV4Prompt(queuedPrompt);
    await waitForV4QueueCount(1);
    const [queued] = await getV4QueueItems();
    expect(queued?.queueItemId).toBeTruthy();
    expect(queued?.text).toContain(queuedPrompt);
    expect(await getV4QueueAutoDrain()).toBe(true);

    // 前一条双窗接管的旧 Host 可能仍在正常退出；先得到唯一在跑首轮的 Host，再以它为基准。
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
      await selectV4TaskById(sessionId, 30_000);
      const originalRows = await expectQueuedTurnInFlight(sessionId, hosts, prefix);
      expect(await residentOwner(sessionId, reopened)).toEqual(owner);
      await advanceLiveStream("sra-queued", "SRA_REOPEN_LIVE");
      expect(await expectQueuedTurnInFlight(sessionId, hosts, live)).toEqual(originalRows);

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
  });
});

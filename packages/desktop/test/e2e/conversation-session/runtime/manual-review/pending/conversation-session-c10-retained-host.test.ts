import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HostMessageTypes, HostResponseTypes } from "@zcode/shared";
import { TID_V4_COMPOSER_INPUT, TID_V4_SESSION_PANE, testId } from "@zcode/shared/test-ids";
import { countUpstreamRequests, waitForUpstreamRequest } from "#e2e/helpers/conversation-session-network";
import { clearAppData, DEFAULT_WORKSPACE, getAllWindowInfo } from "#e2e/helpers/desktop-app";
import { resolveE2ERuntimePath } from "#e2e/helpers/e2e-runtime-paths";
import { ensureProjectExpanded } from "#e2e/helpers/project-sidebar";
import { isMainRendererUrl } from "#e2e/helpers/resource-manager";
import {
  getV4ConfigProjection,
  getV4PaneSnapshot,
  openV4ComposerRunningBackgroundWorks,
  prepareV4ConversationE2E,
  selectV4TaskById,
  sendV4Prompt,
  switchV4Mode,
  V4_MAIN_PANE_ID,
  waitForV4AssistantMessageContaining,
  waitForV4ConversationState,
} from "#e2e/helpers/v4-conversation";

// 单独回放 BGV01 的 EXPLICIT 分支。A 留在草稿，不能靠 A 的订阅把 B 保活。
const root = resolveE2ERuntimePath("background-bash-output", "中文 空格");
const barrier = (phase: number) => join(root, `EXPLICIT.${phase}.release`);
const pane = `[data-testid="${testId(TID_V4_SESSION_PANE, V4_MAIN_PANE_ID)}"]`;
const access = `${pane} [data-testid="session-access"][data-state="readonly"]`;
const input = `${pane} [data-testid="${TID_V4_COMPOSER_INPUT}"][contenteditable="true"]`;

interface IdleTrace {
  hostId: string;
  probes: string[];
  cancelled: string[];
  held: string[];
  disposals: number;
  exits: number;
}
interface ProbeApp {
  __c10?: { trace: IdleTrace; deliver(id: string): void; restore(): void };
}

// 仅控制 B 的真实正向证明何时到达 Main；拒绝、撤销、路由、写权和进程退出均走产品路径。
async function watchNextHost() {
  await browser.electron.execute((electron, types) => {
    const app = electron.app as typeof electron.app & ProbeApp;
    const fork = electron.utilityProcess.fork;
    const trace: IdleTrace = { hostId: "", probes: [], cancelled: [], held: [], disposals: 0, exits: 0 };
    const held = new Map<string, () => void>();
    let detach: (() => void) | undefined;
    app.__c10 = {
      trace,
      deliver(id) {
        const resume = held.get(id);
        if (!resume) throw new Error("C10: 没有对应的真实空闲回执");
        held.delete(id);
        resume();
      },
      restore() {
        electron.utilityProcess.fork = fork;
        detach?.();
        delete app.__c10;
        for (const resume of held.values()) resume();
      },
    };
    electron.utilityProcess.fork = (path, args, options) => {
      const child = fork(path, args, options);
      if (!options?.serviceName?.startsWith("zcode-host-")) return child;
      electron.utilityProcess.fork = fork;
      const post = child.postMessage;
      const emitter = child as unknown as { emit(event: string, ...args: unknown[]): boolean };
      const emit = emitter.emit;
      child.postMessage = function (...args) {
        const message = args[0] as { type: string; requestId: string; hostId: string };
        if (message.type === types.init) trace.hostId = message.hostId;
        if (message.type === types.probe) trace.probes.push(message.requestId);
        if (message.type === types.cancel) trace.cancelled.push(message.requestId);
        if (message.type === types.dispose) trace.disposals++;
        return Reflect.apply(post, child, args);
      };
      emitter.emit = function (event, ...args) {
        if (event === "exit") trace.exits++;
        const message = args[0] as { type?: string; idle?: boolean; requestId: string } | undefined;
        if (event === "message" && message?.type === types.result && message.idle === true) {
          trace.held.push(message.requestId);
          held.set(message.requestId, () => Reflect.apply(emit, child, [event, ...args]));
          return true;
        }
        return Reflect.apply(emit, child, [event, ...args]);
      };
      detach = () => {
        emitter.emit = emit;
        child.postMessage = post;
      };
      return child;
    };
  }, {
    init: HostMessageTypes.InitLocal, probe: HostMessageTypes.ProbeHostIdle,
    cancel: HostMessageTypes.CancelHostIdleProbe, dispose: HostMessageTypes.Dispose,
    result: HostResponseTypes.HostIdleResult,
  });
}

async function trace(deliver?: string) {
  return browser.electron.execute((electron, id) => {
    const probe = (electron.app as typeof electron.app & ProbeApp).__c10;
    if (!probe) throw new Error("C10: Main 端未安装空闲回执探针");
    if (id) probe.deliver(id);
    return probe.trace;
  }, deliver ?? "");
}

async function focusWindow(handle: string) {
  await browser.switchToWindow(handle);
  (browser.electron as typeof browser.electron & { windowHandle?: string }).windowHandle = handle;
}

async function openPeer() {
  const before = await browser.getWindowHandles();
  const id = await browser.electron.execute((electron) => {
    const original = electron.BrowserWindow.getAllWindows;
    return new Promise<number>((resolve, reject) => {
      const created = (_event: unknown, win: { id: number }) => {
        cleanup();
        resolve(win.id);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("C10: activate 未创建窗口"));
      }, 15_000);
      function cleanup() {
        clearTimeout(timer);
        electron.app.off("browser-window-created", created);
        electron.BrowserWindow.getAllWindows = original;
      }
      // 只在 activate 发现已有窗口时隐藏 A；选取保留 Host、绑定和回收不打桩。
      electron.app.once("browser-window-created", created);
      electron.BrowserWindow.getAllWindows = () => [];
      try {
        electron.app.emit("activate");
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  });
  let handle = "";
  await browser.waitUntil(async () => {
    const added = (await browser.getWindowHandles()).filter((item) => !before.includes(item));
    if (added.length !== 1) return false;
    handle = added[0]!;
    return (await getAllWindowInfo()).some((win) => win.id === id && isMainRendererUrl(win.url));
  }, { timeout: 30_000, timeoutMsg: "C10: 未绑定唯一新窗口" });
  await focusWindow(handle);
  return { id, handle };
}

async function closePeer(id: number, survivor: string) {
  if (process.platform === "win32") {
    await browser.execute(async () => {
      const bridge = (window as unknown as {
        zcode: { syncAppSettings(patch: { closeToTrayOnWindows: boolean }): void; getDesktopSessionActivity(): Promise<unknown> };
      }).zcode;
      bridge.syncAppSettings({ closeToTrayOnWindows: false });
      await bridge.getDesktopSessionActivity();
    });
  }
  await browser.electron.execute((electron, windowId) => electron.BrowserWindow.fromId(windowId)?.close(), id);
  await focusWindow(survivor);
  await browser.waitUntil(async () => !(await getAllWindowInfo()).some((win) => win.id === id), {
    timeout: 15_000, timeoutMsg: "C10: 关闭后窗口仍存在",
  });
}

async function owner(sessionId: string, windowId: number) {
  const target = await browser.electron.execute((electron, id) => ({
    data: electron.app.getPath("userData"), route: electron.BrowserWindow.fromId(id)?.webContents.id,
  }), windowId);
  const registry = JSON.parse(await readFile(join(target.data, "session-resident-registry.json"), "utf8")) as {
    entries: Array<{ sessionId: string; ownerHostId: string; writeLeaseId: string; ownerWindowId: number }>;
  };
  const rows = registry.entries.filter((row) => row.sessionId === sessionId);
  expect(rows).toHaveLength(1);
  const row = rows[0]!;
  expect(target.route).toBeGreaterThan(0);
  expect(row.ownerWindowId).toBe(target.route);
  expect(row.ownerHostId).toBeTruthy();
  expect(row.writeLeaseId).toBeTruthy();
  return { hostId: row.ownerHostId, lease: row.writeLeaseId };
}

describe("C10 / SAC06–07 × SRA02：摘窗后台收尾与跨窗换绑（pending）", () => {
  it("旧空闲 ACK 晚于第二次摘窗；仅新证明可在接管后回收旧 Host", async function () {
    this.timeout(240_000);
    await prepareV4ConversationE2E();
    const a = await browser.getWindowHandle();
    const windows = (await getAllWindowInfo()).filter((win) => isMainRendererUrl(win.url));
    expect(windows).toHaveLength(1);
    const aId = windows[0]!.id;
    await mkdir(root, { recursive: true });
    for (const phase of [1, 2, 3]) await rm(barrier(phase), { force: true });
    await copyFile(
      new URL("../../../../fixtures/fs/conversation-session/background-bash-output/writer.cjs", import.meta.url),
      join(root, "writer.cjs"),
    );
    try {
      await watchNextHost();
      const b = await openPeer();
      await prepareV4ConversationE2E();
      expect(await browser.getWindowHandle()).toBe(b.handle);
      await switchV4Mode("yolo");
      await browser.waitUntil(async () => (await getV4ConfigProjection()).mode === "yolo", { timeout: 15_000 });
      await sendV4Prompt("E2E_BGV_EXPLICIT: Run the exact background Bash fixture.");
      await waitForV4AssistantMessageContaining("E2E_BGV_EXPLICIT_DONE", 60_000);
      const { sessionId } = await getV4PaneSnapshot();
      if (!sessionId || sessionId === "draft") throw new Error("C10: B 缺少真实会话");
      await waitForV4ConversationState(
        (s) => s.sessionId === sessionId && s.state === "idle" && s.queueCount === 0, "C10: 父轮仍未收尾",
      );
      const original = await owner(sessionId, b.id);
      expect((await trace()).hostId).toBe(original.hostId);
      await openV4ComposerRunningBackgroundWorks();
      await $('[data-status-capsule-content="activity"] [data-testid="background-bash-open"]').click();
      const details = $('[role="tabpanel"][data-state="active"] [data-testid="background-bash-details"]');
      await details.waitForDisplayed();
      expect(await details.getAttribute("data-status")).toBe("running");
      const output = await details.$('[data-testid="background-bash-file"]').getAttribute("title");
      if (!output) throw new Error("C10: 未取得原后台工作输出文件");
      await closePeer(b.id, a);
      expect(await readFile(output, "utf8")).not.toContain("EXPLICIT_THIRD_no_newline");
      for (const phase of [1, 2]) await writeFile(barrier(phase), "go");
      await browser.waitUntil(async () => (await readFile(output, "utf8")).includes("EXPLICIT_THIRD_no_newline"), {
        timeout: 15_000, timeoutMsg: "C10: 摘窗后原工作没有继续输出",
      });
      expect(await trace()).toMatchObject({ held: [], disposals: 0, exits: 0 });
      await writeFile(barrier(3), "go");
      const notification = { lastUserMessageIncludes: ["<task-notification>", "<tool-use-id>toolu_bgv_EXPLICIT</tool-use-id>", "<status>completed</status>"] };
      await waitForUpstreamRequest(notification, "C10: 原工作结束未唤醒通知轮");
      await browser.waitUntil(async () => (await trace()).held.length === 1, {
        timeout: 45_000, timeoutMsg: "C10: 后台收尾没有取得第一份真实空闲证明",
      });
      expect((await getV4PaneSnapshot()).sessionId).not.toBe(sessionId);
      const proof = await trace();
      const first = proof.held[0]!;
      expect(first).toBeTruthy();
      expect(proof.probes).toContain(first);
      expect(proof.cancelled).not.toContain(first);
      const rebound = await openPeer();
      await ensureProjectExpanded(DEFAULT_WORKSPACE);
      await selectV4TaskById(sessionId, 30_000);
      await $(input).waitForDisplayed({ timeout: 30_000 });
      expect(await owner(sessionId, rebound.id)).toEqual(original);
      expect((await trace()).cancelled).toContain(first);

      await focusWindow(a);
      await ensureProjectExpanded(DEFAULT_WORKSPACE);
      await selectV4TaskById(sessionId, 30_000);
      await $(access).waitForDisplayed({ timeout: 30_000 });
      await focusWindow(rebound.handle);
      await closePeer(rebound.id, a);
      await $(access).waitForDisplayed();
      expect(await $(input).isExisting()).toBe(false);
      const take = $(`${access} [data-testid="session-takeover"]`);
      await take.waitForClickable();
      const beforeTakeover = await trace();
      expect(beforeTakeover).toMatchObject({ held: [first], disposals: 0, exits: 0 });
      await take.click();
      await $(input).waitForDisplayed({ timeout: 30_000 });
      const current = await owner(sessionId, aId);
      expect(current.hostId).not.toBe(original.hostId);
      expect(current.lease).not.toBe(original.lease);
      await browser.waitUntil(async () => (await trace()).held.length === 2, {
        timeout: 45_000, timeoutMsg: "C10: 旧 Host 最后一条路由释放后没有重新取证",
      });
      const second = (await trace()).held[1]!;
      expect(second).toBeTruthy();
      expect(second).not.toBe(first);
      expect(beforeTakeover.probes).not.toContain(second);
      const stale = await trace(first);
      expect(stale.probes).toContain(second);
      expect(stale.cancelled).not.toContain(second);
      expect(stale).toMatchObject({ disposals: 0, exits: 0 });
      expect(await owner(sessionId, aId)).toEqual(current);
      await trace(second);
      await browser.waitUntil(async () => (await trace()).exits === 1, {
        timeout: 30_000, timeoutMsg: "C10: 同代确认空闲后 B 没有真实退出",
      });
      expect(await trace()).toMatchObject({ disposals: 1, exits: 1 });
      expect(await owner(sessionId, aId)).toEqual(current);
      expect(await $(input).isDisplayed()).toBe(true);
      expect(await countUpstreamRequests(notification)).toBe(1);
      expect(await countUpstreamRequests({ lastUserMessageIncludes: ["E2E_BGV_EXPLICIT:"] })).toBe(1);
    } finally {
      try {
        await browser.electron.execute((electron) => (electron.app as typeof electron.app & ProbeApp).__c10?.restore());
      } finally {
        // 即使 Main 探针清理失败也放行 writer，避免断言失败留下后台进程。
        for (const phase of [1, 2, 3]) await writeFile(barrier(phase), "go");
      }
      await focusWindow(a);
    }
  });

  after(async () => {
    await clearAppData();
  });
});

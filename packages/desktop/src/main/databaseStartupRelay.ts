import { randomUUID } from "node:crypto";
import { ipcMain, type BrowserWindow, type UtilityProcess } from "electron";
import {
  HostMessageTypes,
  InternalChannels,
  classifyUnexpectedProcessExit,
  databaseStartupControlSchema,
  extractProcessSystemCode,
  type DatabaseStartupState,
} from "@zcode/shared";
import { logger } from "./logger.js";

let localStorageReady = false;
let quit: (() => void) | undefined;
export function configureDatabaseStartupQuit(handler: () => void): void {
  quit = handler;
}
const readyListeners = new Set<() => void>();
/** Main 只按 Host ready 调度既有 scheduler，不拥有迁移状态或账本。 */
export function onLocalDatabaseStartupReady(listener: () => void): void {
  if (localStorageReady) listener();
  else readyListeners.add(listener);
}

interface StartupBinding {
  win: BrowserWindow;
  child: UtilityProcess;
  startupId: string;
  dispose: () => void;
}

const windowBindings = new WeakMap<BrowserWindow, StartupBinding>();
const hostBindings = new WeakMap<UtilityProcess, StartupBinding>();
export function getDatabaseStartupPortPayload(
  child: UtilityProcess,
  win?: BrowserWindow,
): { databaseStartupId: string } | undefined {
  const current = hostBindings.get(child);
  if (!current || (win && current.win !== win) || windowBindings.get(current.win) !== current) return;
  return { databaseStartupId: current.startupId };
}

export function bindDatabaseStartupRelay(
  win: BrowserWindow,
  child: UtilityProcess,
  startupId = randomUUID(),
) {
  // 重挂是可回滚的预绑定。不能先拆掉另一个活 Host 的控制面再试装新监听。
  const previous = windowBindings.get(win);
  if (hostBindings.has(child) || (previous && hostBindings.get(previous.child) === previous)) {
    throw new Error("Database startup relay is already bound");
  }
  let disposed = false;
  let latest: DatabaseStartupState | undefined;
  let exited = false;
  const current = () => !disposed && windowBindings.get(win) === binding;
  const canSend = () => current() && !win.isDestroyed() && !win.webContents.isDestroyed() &&
    !win.webContents.isCrashed();
  const forward = (state: DatabaseStartupState) => {
    if (!canSend()) return;
    try {
      win.webContents.send(InternalChannels.DatabaseStartupState, state);
    } catch (error) {
      // 页面退出与 send 可交错；保留镜像供新文档补取，不能打断 child 的其它退出监听。
      logger.warn("[database-startup] renderer unavailable", error);
    }
  };
  const applyState = (state: DatabaseStartupState) => {
    if (latest && state.startupId === latest.startupId && state.sequence <= latest.sequence) return;
    latest = state;
    forward(state);
    if (state.phase === "ready" && !localStorageReady) {
      localStorageReady = true;
      for (const listener of readyListeners) listener();
      readyListeners.clear();
    }
  };
  const receive = (state: DatabaseStartupState) => {
    if (!current() || exited || state.startupId !== startupId) return;
    applyState(state);
  };
  const sendControl = (control: ReturnType<typeof databaseStartupControlSchema.parse>) => {
    if (!current() || exited || hostBindings.get(child) !== binding) return;
    try {
      child.postMessage({ type: HostMessageTypes.DatabaseStartupControl, control });
    } catch (error) {
      logger.warn("[database-startup] host control unavailable", error);
    }
  };
  // 重挂时页面的首次 snapshot 可能早于绑定。交付端口时主动补齐同代镜像，不重跑初始化。
  const replay = () => {
    if (latest) forward(latest);
    else sendControl({ action: "snapshot" });
  };
  const control = (event: Electron.IpcMainEvent, raw: unknown) => {
    if (!canSend() || event.sender !== win.webContents || event.senderFrame !== event.sender.mainFrame) return;
    const result = databaseStartupControlSchema.safeParse(raw);
    if (!result.success) return;
    if (result.data.action === "exit") {
      quit?.();
      return;
    }
    if (result.data.action === "snapshot" && latest) forward(latest);
    if (result.data.action === "retry" && result.data.attemptId !== latest?.attemptId) return;
    sendControl(result.data);
  };
  const onExit = (code: number) => {
    if (!current() || hostBindings.get(child) !== binding) return;
    exited = true;
    hostBindings.delete(child);
    const handshakeReceived = Boolean(latest && latest.phase !== "starting");
    if (!latest) {
      const now = Date.now();
      latest = {
        schemaVersion: 1,
        startupId,
        attemptId: randomUUID(),
        sequence: 0,
        startedAt: now,
        updatedAt: now,
        phase: "starting",
        disk: [],
      };
    }
    // 即使旧代曾 ready，退出后的 reload 也只能读到失败，不能用旧证明放行新端口。
    if (latest.phase !== "failed") {
      const errorCode = classifyUnexpectedProcessExit({ handshakeReceived, code });
      const systemCode = extractProcessSystemCode({ code });
      applyState({
        ...latest,
        sequence: latest.sequence + 1,
        updatedAt: Date.now(),
        failedPhase: latest.phase,
        phase: "failed",
        errorCode,
        ...(systemCode ? { systemCode } : {}),
      });
    }
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    ipcMain.removeListener(InternalChannels.DatabaseStartupControl, control);
    win.removeListener("closed", dispose);
    child.removeListener("exit", onExit);
    if (hostBindings.get(child) === binding) hostBindings.delete(child);
    if (windowBindings.get(win) === binding) windowBindings.delete(win);
  };
  const binding: StartupBinding = { win, child, startupId, dispose };
  try {
    ipcMain.on(InternalChannels.DatabaseStartupControl, control);
    win.once("closed", dispose);
    child.once("exit", onExit);
    if (disposed || windowBindings.get(win) !== previous || hostBindings.has(child)) {
      throw new Error("Database startup binding changed during registration");
    }
    windowBindings.set(win, binding);
    hostBindings.set(child, binding);
    previous?.dispose();
  } catch (error) {
    dispose();
    throw error;
  }
  return { receive, startupId, replay, dispose };
}

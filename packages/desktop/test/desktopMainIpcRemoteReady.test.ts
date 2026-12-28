// C9-5 / C10-6 定向回归：桌面 ready ACK 与 bind 只接受原值两键，不修剪、不接受额外字段。
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

test("C9-5: 桌面 ready ACK 与 workspace bind 拒绝修剪、NUL 和额外字段", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zcode-electron-stub-"));
  const stub = join(dir, "electron.mjs");
  writeFileSync(stub, `
const handlers = globalThis.__zcodeIpcHandlers ??= { on: new Map(), handle: new Map() };
export const app = { on: () => {}, getPath: () => ${JSON.stringify(tmpdir())}, isPackaged: false };
export const BrowserWindow = { getAllWindows: () => [], fromWebContents: () => null };
export const ipcMain = {
  on: (channel, listener) => { handlers.on.set(channel, listener); },
  handle: (channel, listener) => { handlers.handle.set(channel, listener); },
  removeHandler: () => {},
  removeListener: () => {},
};
export const shell = { openExternal: async () => {} };
export const dialog = { showMessageBox: async () => ({ response: 0 }) };
export const Notification = class {};
export default { app, BrowserWindow, ipcMain, shell, dialog, Notification };
`);
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "electron") return { url: pathToFileURL(stub).href, shortCircuit: true };
      if (specifier.startsWith("@desktop/")) {
        const base = new URL(`../src/${specifier.slice("@desktop/".length)}`, import.meta.url);
        const ts = new URL(base.href.replace(/\.js$/u, ".ts"));
        return { url: existsSync(ts) ? ts.href : base.href, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
  const module = await import("../src/main/desktopMainIpcRemote.js");
  const { InternalChannels, PlatformChannels } = await import("@zcode/shared");
  const readyCalls: Array<{ id: number; payload: unknown }> = [];
  const bindCalls: Array<{ sessionId: string; context: unknown }> = [];
  const noop = () => {};
  module.registerRemoteIpcHandlers({
    logger: { info: noop, warn: noop, error: noop },
    confirmExecutableFileOpen: async () => true,
    createRemoteWorkspaceSession: async () => "unused",
    disposeRemoteWorkspaceSession: noop,
    cancelPendingRemoteWorkspaceSessionsForWindow: noop,
    bindRemoteWorkspaceSessionContext: async (sessionId, context) => {
      bindCalls.push({ sessionId, context });
      return { ok: true };
    },
    confirmRendererAttachmentReady: (id, payload) => { readyCalls.push({ id, payload }); },
    isDockerDaemonAvailable: async () => false,
    listAvailableWSLDistros: async () => [],
    listAvailableDockerContainers: async () => [],
    listSSHConfigAliases: async () => [],
  } as never);
  const ipc = (globalThis as typeof globalThis & {
    __zcodeIpcHandlers: { on: Map<string, Function>; handle: Map<string, Function> };
  }).__zcodeIpcHandlers;
  const onReady = ipc.on.get(InternalChannels.ScopedServicePortReady)!;
  const sender = { id: 7 };
  onReady({ sender }, { sessionId: "sess-1", attachmentId: "att-1" });
  onReady({ sender }, { sessionId: " sess-1", attachmentId: "att-1" });
  onReady({ sender }, { sessionId: "sess-1", attachmentId: "att-1\0" });
  onReady({ sender }, { sessionId: "sess-1", attachmentId: "att-1", mode: "desktop" });
  onReady({ sender }, null);
  assert.deepEqual(readyCalls, [{ id: 7, payload: { sessionId: "sess-1", attachmentId: "att-1" } }]);

  const onBind = ipc.handle.get(PlatformChannels.BindRemoteWorkspaceSessionContext)!;
  const bind = (payload: unknown) => onBind({ sender }, payload);
  const rejected = await bind({ remoteSessionId: " sess-1", workspacePath: "/w" });
  assert.equal(rejected.success, false);
  const rejectedNull = await bind({ remoteSessionId: "sess-1\0", workspacePath: "/w" });
  assert.equal(rejectedNull.success, false);
  const accepted = await bind({ remoteSessionId: "sess-1", workspacePath: "/w", workspaceIdentity: " remote:ssh:h:/w " });
  assert.deepEqual(accepted, { success: true, result: { ok: true } });
  assert.deepEqual(bindCalls, [{
    sessionId: "sess-1",
    context: { workspacePath: "/w", workspaceIdentity: "remote:ssh:h:/w" },
  }]);
});

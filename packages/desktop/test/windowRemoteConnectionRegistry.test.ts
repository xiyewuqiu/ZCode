// C9-5 / C9-6 定向回归：单目录失败与兄弟提交独立收口，同 Source 复用唯一逻辑会话、异源同路径隔离。
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildServerRemoteWorkspaceIdentity, type RemoteTarget } from "@zcode/shared";
import { createWindowRemoteConnectionRegistry } from "../src/host/windowRemoteConnectionRegistry.js";

type Services = { generation: number };

function target(host: string): RemoteTarget {
  return { kind: "ssh", host, username: "dev" };
}

function handleFor(sourceServerId: string, generation: number) {
  const closeListeners = new Set<(event: { recoverable?: boolean }) => void>();
  const reconnectListeners = new Set<() => void>();
  const state = { services: { generation } as Services };
  const handle = {
    sourceServerId,
    get services() {
      return state.services;
    },
    dispose: async () => {},
    onDidClose(listener: (event: { recoverable?: boolean }) => void) {
      closeListeners.add(listener);
      return { dispose: () => closeListeners.delete(listener) };
    },
    onDidReconnect(listener: () => void) {
      reconnectListeners.add(listener);
      return { dispose: () => reconnectListeners.delete(listener) };
    },
    emitClose(event: { recoverable?: boolean }) {
      for (const listener of [...closeListeners]) listener(event);
    },
    emitReconnect(nextGeneration: number) {
      state.services = { generation: nextGeneration };
      for (const listener of [...reconnectListeners]) listener();
    },
  };
  return handle;
}

function fixture(options: {
  keepAlive?: boolean;
  onSessionReconnected?: (info: {
    previous: { remoteSessionId: string; workspacePath?: string };
    current: { remoteSessionId: string; workspacePath?: string; generation: number };
    commit: () => boolean;
  }) => void | Promise<void>;
} = {}) {
  let id = 0;
  const handles = new Map<string, ReturnType<typeof handleFor>>();
  const closed: Array<{ remoteSessionId: string; recoverable?: boolean; retryable?: boolean; error?: string }> = [];
  const registry = createWindowRemoteConnectionRegistry<Services>({
    createId: () => `session-${++id}`,
    connect: async (request) => {
      const sourceServerId = request.target.kind === "ssh" && request.target.host === "other" ? "source-2" : "source-1";
      const handle = handleFor(sourceServerId, handles.size + 1);
      handles.set(`${sourceServerId}:${request.target.kind === "ssh" ? request.target.host : ""}`, handle);
      return handle;
    },
    resolveSourceServerId: (handle) => handle.sourceServerId,
    shouldKeepConnectionAlive: () => options.keepAlive === true,
    onSessionClosed: (event) => { closed.push(event); },
    ...(options.onSessionReconnected ? {
      onSessionReconnected: (info) => options.onSessionReconnected!(info),
    } : {}),
  });
  return { registry, handles, closed };
}

test("C9-5: 同 Source 单目录不可重试失败立即收口，不阻塞已提交兄弟和后续 join", async () => {
  const { registry, handles, closed } = fixture({
    keepAlive: true,
    onSessionReconnected({ previous, current, commit }) {
      if (previous.workspacePath === "/work/y") {
        throw Object.assign(new Error("denied"), { code: "remote-permission-denied", retryable: false });
      }
      assert.equal(commit(), true);
      assert.equal(current.generation, 2);
    },
  });
  const t = target("h1");
  const first = await registry.connect({ requestId: "r-x", target: t, remoteAssets: {}, workspacePath: "/work/x" });
  const second = await registry.connect({ requestId: "r-y", target: t, remoteAssets: {}, workspacePath: "/work/y" });
  assert.equal(first.remoteSessionId, "session-1");
  assert.equal(second.remoteSessionId, "session-2");
  assert.equal(first.workspaceIdentity, buildServerRemoteWorkspaceIdentity({ serverId: "source-1", workspacePath: "/work/x" }));

  const handle = [...handles.values()][0]!;
  handle.emitClose({ recoverable: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(registry.getSession(first.remoteSessionId)?.state, "disconnected");
  assert.equal(registry.getSession(second.remoteSessionId)?.state, "disconnected");

  // 断线恢复期间为已提交的兄弟目录发起 join，必须在它的 replacement 提交后继续，不等失败目录重试。
  const joined = registry.connect({ requestId: "r-x-join", target: t, remoteAssets: {}, workspacePath: "/work/x" });
  handle.emitReconnect(2);
  const joinedResult = await Promise.race([
    joined,
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("join blocked by sibling failure")), 500)),
  ]);
  assert.notEqual(joinedResult.remoteSessionId, first.remoteSessionId);
  assert.equal(registry.getSession(joinedResult.remoteSessionId)?.workspacePath, "/work/x");
  assert.equal(registry.getSession(joinedResult.remoteSessionId)?.state, "online");
  assert.equal(registry.getSession(second.remoteSessionId)?.state, "disconnected");
  assert.deepEqual(
    closed.filter((event) => event.remoteSessionId === second.remoteSessionId && event.retryable === false).map((event) => ({
      recoverable: event.recoverable, retryable: event.retryable,
    })),
    [{ recoverable: false, retryable: false }],
  );
  // 失败目录仍可显式重试，不污染已提交的 X。
  assert.equal((await registry.getSession(second.remoteSessionId))?.state, "disconnected");
  await registry.dispose();
});

test("C9-6: 不同 Profile 同 Source 复用唯一逻辑会话，异源同路径保持独立", async () => {
  const { registry } = fixture();
  const a = await registry.connect({
    requestId: "r-a", target: target("h1"), remoteAssets: {}, workspacePath: "/same/path",
  });
  const b = await registry.connect({
    requestId: "r-b", target: target("h2"), remoteAssets: {}, workspacePath: "/same/path",
  });
  assert.equal(b.remoteSessionId, a.remoteSessionId, "同 Source 同路径的不同 Profile 必须汇合到唯一 owner");
  assert.equal(registry.getStats().logicalSessionCount, 1);

  const c = await registry.connect({
    requestId: "r-c", target: target("other"), remoteAssets: {}, workspacePath: "/same/path",
  });
  assert.notEqual(c.remoteSessionId, a.remoteSessionId, "异源同路径不能共享逻辑会话");
  assert.notEqual(c.workspaceIdentity, a.workspaceIdentity);
  assert.equal(registry.getSession(c.remoteSessionId)?.sourceServerId, "source-2");
  assert.equal(registry.getStats().logicalSessionCount, 2);
  await registry.dispose();
});

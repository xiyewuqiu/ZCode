// Session resident 持久化注册表 / 应用重启恢复定向回归（node:test）：
// - 注册表只落盘归属元数据，原子写 + version/checksum；
// - 启动加载为 recoverable（无 live host），显式 acquire first-wins 接管并走既有 Host 订阅路径；
// - 可恢复期间 read 回落 local，不伪造投影/帧，不自动升级只读订阅者；
// - 删除/关闭会话清理条目，订阅失败（会话缺失）清理条目，损坏注册表 fail-safe；
// - 正常退出 freeze 快照不被 Host 退出清理删除。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { IZCodeAgentService } from "@zcode/services";
import {
  SessionResidentMessageTypes,
  sessionResidentMessageSchema,
} from "@zcode/shared/session-resident";
import { SessionResidentHub } from "../src/main/sessionResidentHub.js";
import {
  SESSION_RESIDENT_REGISTRY_FILE_NAME,
  SESSION_RESIDENT_REGISTRY_VERSION,
  type SessionResidentRegistryEntry,
} from "../src/main/sessionResidentRegistryStore.js";
import { createSessionResidentBridge } from "../src/host/sessionResidentBridge.js";
import { createSessionResidentAgentService } from "../src/host/sessionResidentAgentService.js";

type Listener<T> = (value: T) => void;

const WORKSPACE = "/workspace/demo";
const SESSION = "session-1";

function makeTempRoot(): { rootDir: string; cleanup: () => void } {
  const rootDir = mkdtempSync(join(tmpdir(), "zcode-session-resident-"));
  return {
    rootDir,
    cleanup: () => rmSync(rootDir, { recursive: true, force: true }),
  };
}

function registryFilePath(rootDir: string): string {
  return join(rootDir, SESSION_RESIDENT_REGISTRY_FILE_NAME);
}

function readRegistry(rootDir: string): {
  version: number;
  checksum: string;
  entries: Array<Record<string, unknown>>;
} {
  return JSON.parse(readFileSync(registryFilePath(rootDir), "utf8")) as {
    version: number;
    checksum: string;
    entries: Array<Record<string, unknown>>;
  };
}

function registryChecksum(entries: Array<Record<string, unknown>>): string {
  return createHash("sha256")
    .update(JSON.stringify({ version: SESSION_RESIDENT_REGISTRY_VERSION, entries }))
    .digest("hex");
}

interface FakeAgentOptions {
  failSubscribeSessionIds?: Set<string>;
}

interface FakeAgentRecord {
  calls: Array<{ method: string; params: unknown }>;
  subscribeCalls: Array<Record<string, unknown>>;
  base: IZCodeAgentService;
}

function createFakeAgent(options: FakeAgentOptions = {}): FakeAgentRecord {
  const calls: Array<{ method: string; params: unknown }> = [];
  const subscribeCalls: Array<Record<string, unknown>> = [];
  let subscriptionSequence = 0;

  const record = (method: string, params: unknown) => {
    calls.push({ method, params });
  };

  const base = {
    subscribeConversationV4: async (params: Record<string, unknown>) => {
      record("subscribeConversationV4", params);
      subscribeCalls.push(params);
      if (options.failSubscribeSessionIds?.has(String(params["sessionId"] ?? ""))) {
        throw new Error(`session not found: ${String(params["sessionId"] ?? "")}`);
      }
      subscriptionSequence += 1;
      const subscriptionId = `sub-${subscriptionSequence}`;
      return {
        ack: {
          subscriptionId,
          mode: "snapshot" as const,
          logEpoch: `epoch-${subscriptionSequence}`,
        },
      };
    },
    unsubscribeConversationV4: async (params: Record<string, unknown>) => {
      record("unsubscribeConversationV4", params);
    },
    resyncConversationV4: async (params: Record<string, unknown>) => {
      record("resyncConversationV4", params);
      return {
        ack: {
          subscriptionId: params["subscriptionId"],
          mode: "resume" as const,
          logEpoch: "epoch-resync",
        },
      };
    },
    sendConversationCommandV4: async (params: Record<string, unknown>) => {
      record("sendConversationCommandV4", params);
      const envelope = params["envelope"] as { commandId: string; type: string };
      return {
        commandId: envelope.commandId,
        status: "accepted" as const,
        revisionAtDecision: 1,
      };
    },
    closeSession: async (params: Record<string, unknown>) => {
      record("closeSession", params);
      return true;
    },
    conversationRowsRangeV4: async (params: Record<string, unknown>) => {
      record("conversationRowsRangeV4", params);
      return { rows: [{ sessionId: params["sessionId"] }], hasOlder: false };
    },
    getSessionLifecycle: async (params: Record<string, unknown>) => {
      record("getSessionLifecycle", params);
      return {
        sessionId: params["sessionId"],
        state: "ready",
        generation: 1,
        revision: 1,
        lastError: null,
      };
    },
    setConnectionFlowStateV4: async (params: Record<string, unknown>) => {
      record("setConnectionFlowStateV4", params);
    },
    setModel: async (params: Record<string, unknown>) => {
      record("setModel", params);
      return {};
    },
    attachmentBeginV4: async (params: Record<string, unknown>) => {
      record("attachmentBeginV4", params);
      return { state: "staging" };
    },
    onDynamicConversationFrame: () => (_listener: Listener<unknown>) => ({ dispose() {} }),
    onDynamicSessionLifecycle: () => (_listener: Listener<unknown>) => ({ dispose() {} }),
  };

  const proxy = new Proxy(base, {
    get(target, property, receiver) {
      if (property in target) {
        return Reflect.get(target, property, receiver);
      }
      if (typeof property === "string") {
        return async (...args: unknown[]) => {
          record(property, args[0]);
          return undefined;
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });

  return { calls, subscribeCalls, base: proxy as unknown as IZCodeAgentService };
}

class FakeHostProcess extends EventEmitter {
  readonly mainToHost: unknown[] = [];
  private hostHandler: ((raw: unknown) => boolean) | undefined;

  postMessage(message: unknown): void {
    const copy = structuredClone(message);
    this.mainToHost.push(copy);
    this.hostHandler?.(copy);
  }

  setHostHandler(handler: (raw: unknown) => boolean): void {
    this.hostHandler = handler;
  }

  hostPostMessage(message: unknown): void {
    this.emit("message", structuredClone(message));
  }
}

function createHostNode(
  hub: SessionResidentHub,
  hostId: string,
  windowId: number,
  agentOptions?: FakeAgentOptions,
) {
  const agent = createFakeAgent(agentOptions);
  const child = new FakeHostProcess();
  hub.registerHost({ hostId, windowId, child });
  const bridge = createSessionResidentBridge({
    postMessage: (message) => child.hostPostMessage(message),
    getAgentService: () => agent.base,
  });
  child.setHostHandler((message) => bridge.handleMessage(message));
  const wrapped = createSessionResidentAgentService(agent.base, bridge);
  return { agent, child, bridge, wrapped };
}

function trustedSubscribeParams(sessionId = SESSION, connectionId = "conn-test") {
  return {
    workspacePath: WORKSPACE,
    sessionId,
    __zcodeTrustedV4Connection: {
      connectionId,
      clientMode: "desktop-continuous" as const,
    },
  };
}

test("registry persists metadata atomically and app restart recovers via explicit first-wins acquire", async () => {
  const { rootDir, cleanup } = makeTempRoot();
  try {
    const hub1 = new SessionResidentHub({ registryRootDir: rootDir });
    const hostA = createHostNode(hub1, "host-a", 101);
    await hostA.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-a") as never);
    assert.equal(hub1.describeSession(SESSION)?.ownerHostId, "host-a");

    const file = readRegistry(rootDir);
    assert.equal(file.version, SESSION_RESIDENT_REGISTRY_VERSION);
    assert.equal(file.entries.length, 1);
    assert.equal(file.checksum, registryChecksum(file.entries));
    // 只存归属元数据，绝不落盘消息投影或任务事实。
    assert.deepEqual(Object.keys(file.entries[0] ?? {}).sort(), [
      "acquiredAt",
      "ownerHostId",
      "ownerWindowId",
      "sessionId",
      "workspacePath",
      "writeLeaseId",
    ]);
    assert.equal(file.entries[0]?.["sessionId"], SESSION);
    assert.equal(file.entries[0]?.["workspacePath"], WORKSPACE);
    assert.equal(file.entries[0]?.["ownerHostId"], "host-a");
    assert.equal(file.entries[0]?.["ownerWindowId"], 101);

    const parent = hub1.describeSession(SESSION)!;
    const inherited = await hostA.bridge.acquire({
      workspacePath: WORKSPACE, sessionId: "ephemeral-child", options: {}, writeOnly: true,
      childOf: { parentSessionId: SESSION, parentWriteLeaseId: parent.writeLeaseId, kind: "fork" },
    });
    assert.equal(inherited.mode, "owner");
    assert.equal(hub1.describeSession("ephemeral-child")?.ownerHostId, "host-a");
    // 正常退出：先冻结快照，随后 Host 退出清理不得删除盘上可恢复条目。
    hub1.freezeRegistryForShutdown();
    hostA.child.emit("exit");
    assert.equal(hub1.describeSession(SESSION), undefined);
    assert.deepEqual(readRegistry(rootDir).entries, file.entries);

    // 新进程加载：旧 owner 记录变为 recoverable（无 live owner Host）。
    const hub2 = new SessionResidentHub({ registryRootDir: rootDir });
    assert.equal(hub2.describeSession("ephemeral-child"), undefined);
    const recovered = hub2.describeSession(SESSION);
    assert.equal(recovered?.recoverable, true);
    assert.equal(recovered?.ownerHostId, "host-a");
    const hostB = createHostNode(hub2, "host-b", 202);
    const hostC = createHostNode(hub2, "host-c", 303);

    // 可恢复期间 read 不路由到已退出的旧 host，回落 local 走 Host B 自己的 CLI/session-store。
    const lifecycle = await hostB.wrapped.getSessionLifecycle({
      workspacePath: WORKSPACE,
      sessionId: SESSION,
    } as never);
    assert.equal((lifecycle as { state?: string } | null)?.state, "ready");
    assert.equal(
      hostB.agent.calls.some((call) => call.method === "getSessionLifecycle"),
      true,
    );
    // 只读探测不会把 Host B 自动变成 owner。
    assert.equal(hub2.describeSession(SESSION)?.recoverable, true);
    assert.equal(hub2.describeSession(SESSION)?.ownerHostId, "host-a");

    // 显式 subscribe 触发 acquire：无 live owner → first-wins 接管为 owner，经本地 base 重新打开会话。
    const ackB = await hostB.wrapped.subscribeConversationV4(
      trustedSubscribeParams(SESSION, "conn-b") as never,
    );
    assert.equal(ackB.ack.subscriptionId, "sub-1");
    assert.equal(hostB.agent.subscribeCalls.length, 1);
    const takenOver = hub2.describeSession(SESSION);
    assert.equal(takenOver?.recoverable, false);
    assert.equal(takenOver?.ownerHostId, "host-b");
    assert.equal(takenOver?.readonlyLeaseIds.length, 0);
    assert.equal(readRegistry(rootDir).entries[0]?.["ownerHostId"], "host-b");

    // 第二个新 Host 只能拿到只读 lease；写 owner 仍 first-wins 归 Host B。
    await hostC.wrapped.subscribeConversationV4(
      trustedSubscribeParams(SESSION, "conn-c") as never,
    );
    assert.equal(hub2.describeSession(SESSION)?.ownerHostId, "host-b");
    assert.equal(hub2.describeSession(SESSION)?.readonlyLeaseIds.length, 1);
    assert.equal(hostC.agent.subscribeCalls.length, 0);
  } finally {
    cleanup();
  }
});

test("concurrent cold opens elect one writer and ignore stale notifications from the previous lease", async () => {
  const target = { workspacePath: WORKSPACE, workspaceIdentity: "workspace-a", sessionId: SESSION };
  const previous = {
    ...target,
    ownerHostId: "host-a",
    ownerWindowId: 101,
    writeLeaseId: "write-27",
    acquiredAt: 1,
  };
  const saves: SessionResidentRegistryEntry[][] = [];
  const hub = new SessionResidentHub({
    registryStore: {
      filePath: "in-memory",
      // 与磁盘去重一致：重复 ID 后出现的另一工作区不得替换原恢复约束。
      load: () => [previous, { ...previous, workspaceIdentity: "workspace-b", writeLeaseId: "duplicate" }],
      save: (entries) => saves.push([...entries]),
      clear: () => assert.fail("recovery must not clear the registry"),
    },
  });
  // 刻意复用旧 hostId：仅比较 hostId 无法隔离重启前持有的写租约。
  const hostA = createHostNode(hub, "host-a", 202);
  const hostB = createHostNode(hub, "host-b", 303);
  assert.equal(await hostA.wrapped.getSessionAccess?.(target), "unavailable");
  assert.equal(hub.describeSession(SESSION)?.recoverable, true);
  assert.equal(saves.length, 0);
  const [, observer] = await Promise.all([
    hostA.wrapped.subscribeConversationV4({ ...trustedSubscribeParams(SESSION, "new-a"), ...target }),
    hostB.wrapped.subscribeConversationV4({ ...trustedSubscribeParams(SESSION, "new-b"), ...target }),
  ]);
  const owner = hub.describeSession(SESSION);
  assert.ok(owner);
  assert.equal(owner.ownerHostId, "host-a");
  assert.equal(owner.ownerWindowId, 202);
  assert.equal(owner.recoverable, false);
  assert.notEqual(owner.writeLeaseId, previous.writeLeaseId);
  assert.equal(owner.readonlyLeaseIds.length, 1);
  assert.equal(saves.length, 1);
  assert.equal(saves[0]?.[0]?.writeLeaseId, owner.writeLeaseId);
  assert.equal(hostB.agent.subscribeCalls.length, 0);
  assert.equal(await hostA.wrapped.getSessionAccess?.(target), "owner");
  assert.equal(await hostB.wrapped.getSessionAccess?.(target), "readonly");
  await assert.rejects(() => hostB.wrapped.ensureSessionReady(target), /fault\.sessionResident\.readonly/);
  await hostA.wrapped.ensureSessionReady(target);
  assert.equal(hostA.agent.calls.filter((call) => call.method === "ensureSessionReady").length, 1);
  assert.equal(hostB.agent.calls.some((call) => call.method === "ensureSessionReady"), false);

  const stale = { ...target, writeLeaseId: previous.writeLeaseId };
  hostA.child.hostPostMessage(
    sessionResidentMessageSchema.parse({
      ...stale,
      type: SessionResidentMessageTypes.OwnerUnavailable,
      reason: "stopping",
    }),
  );
  assert.deepEqual(hub.describeSession(SESSION), owner);
  await hostB.wrapped.unsubscribeConversationV4({ ...target, subscriptionId: observer.ack.subscriptionId });
  assert.deepEqual(hub.describeSession(SESSION)?.readonlyLeaseIds, []);
  // 等观察者释放后再发旧 release，避免只读 lease 的保护分支掩盖租约校验缺失。
  hostA.child.hostPostMessage(
    sessionResidentMessageSchema.parse({ ...stale, type: SessionResidentMessageTypes.OwnerRelease }),
  );
  assert.equal(hub.describeSession(SESSION)?.writeLeaseId, owner.writeLeaseId);
  assert.equal(saves.length, 1);
});

test("recoverable workspace mismatch fails closed; corrupt registry fails safe", async () => {
  const { rootDir, cleanup } = makeTempRoot();
  try {
    const hub1 = new SessionResidentHub({ registryRootDir: rootDir });
    const hostA = createHostNode(hub1, "host-a", 101);
    await hostA.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-a") as never);
    hub1.freezeRegistryForShutdown();
    hostA.child.emit("exit");

    const hub2 = new SessionResidentHub({ registryRootDir: rootDir });
    const hostB = createHostNode(hub2, "host-b", 202);
    await assert.rejects(
      () =>
        hostB.wrapped.subscribeConversationV4({
          workspacePath: "/workspace/other",
          sessionId: SESSION,
          __zcodeTrustedV4Connection: { connectionId: "conn-b", clientMode: "desktop-continuous" },
        } as never),
      /workspace mismatch/i,
    );
    assert.equal(hub2.describeSession(SESSION)?.recoverable, true);
    assert.equal(hub2.describeSession(SESSION)?.ownerHostId, "host-a");

    // 损坏 JSON / checksum 不匹配 / 版本不符：均返回空注册表，不抛异常。
    writeFileSync(registryFilePath(rootDir), "{ not-json", "utf8");
    assert.equal(new SessionResidentHub({ registryRootDir: rootDir }).describeSession(SESSION), undefined);

    writeFileSync(
      registryFilePath(rootDir),
      JSON.stringify({
        version: SESSION_RESIDENT_REGISTRY_VERSION,
        updatedAt: Date.now(),
        checksum: "0".repeat(64),
        entries: [
          {
            sessionId: SESSION,
            workspacePath: WORKSPACE,
            ownerHostId: "host-a",
            ownerWindowId: 101,
            writeLeaseId: "write-1",
            acquiredAt: 1,
          },
        ],
      }),
      "utf8",
    );
    assert.equal(new SessionResidentHub({ registryRootDir: rootDir }).describeSession(SESSION), undefined);

    writeFileSync(
      registryFilePath(rootDir),
      JSON.stringify({ version: 999, updatedAt: 1, checksum: "0".repeat(64), entries: [] }),
      "utf8",
    );
    assert.equal(new SessionResidentHub({ registryRootDir: rootDir }).describeSession(SESSION), undefined);
  } finally {
    cleanup();
  }
});

test("explicit session delete/close removes persisted entry; missing session subscribe failure cleans recovery", async () => {
  const { rootDir, cleanup } = makeTempRoot();
  try {
    const hub = new SessionResidentHub({ registryRootDir: rootDir });
    const hostA = createHostNode(hub, "host-a", 101);
    await hostA.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-a") as never);
    assert.equal(readRegistry(rootDir).entries.length, 1);

    // 显式 deleteSession 命令成功后清掉注册表条目。
    await hostA.wrapped.sendConversationCommandV4({
      workspacePath: WORKSPACE,
      envelope: {
        workspace: { workspacePath: WORKSPACE },
        commandId: "cmd-delete",
        clientId: "client",
        sessionId: SESSION,
        type: "deleteSession",
        payload: {},
        issuedAt: 1,
      },
    } as never);
    assert.equal(hub.describeSession(SESSION), undefined);
    assert.equal(readRegistry(rootDir).entries.length, 0);

    // closeSession 成功同样清理条目。
    const CLOSE_SESSION = "session-close";
    await hostA.wrapped.subscribeConversationV4(
      trustedSubscribeParams(CLOSE_SESSION, "conn-close") as never,
    );
    assert.equal(readRegistry(rootDir).entries.length, 1);
    assert.equal(
      await hostA.wrapped.closeSession({ workspacePath: WORKSPACE, sessionId: CLOSE_SESSION } as never),
      true,
    );
    assert.equal(hub.describeSession(CLOSE_SESSION), undefined);
    assert.equal(readRegistry(rootDir).entries.length, 0);

    // 缺会话：新进程恢复条目后显式 acquire 接管，但本地 subscribe 失败 → owner-release 清掉条目。
    const MISSING_SESSION = "session-missing";
    await hostA.wrapped.subscribeConversationV4(
      trustedSubscribeParams(MISSING_SESSION, "conn-missing") as never,
    );
    hub.freezeRegistryForShutdown();
    hostA.child.emit("exit");
    assert.equal(readRegistry(rootDir).entries.length, 1);

    const hub2 = new SessionResidentHub({ registryRootDir: rootDir });
    const hostB = createHostNode(hub2, "host-b", 202, {
      failSubscribeSessionIds: new Set([MISSING_SESSION]),
    });
    assert.equal(hub2.describeSession(MISSING_SESSION)?.recoverable, true);
    await assert.rejects(
      () =>
        hostB.wrapped.subscribeConversationV4(
          trustedSubscribeParams(MISSING_SESSION, "conn-b") as never,
        ),
      /session not found/,
    );
    assert.equal(hub2.describeSession(MISSING_SESSION), undefined);
    assert.equal(readRegistry(rootDir).entries.length, 0);
    assert.equal(
      new SessionResidentHub({ registryRootDir: rootDir }).describeSession(MISSING_SESSION),
      undefined,
    );
  } finally {
    cleanup();
  }
});

// Session resident 跨窗口写接管定向回归（node:test）：
// - 显式 takeover 仅在有安全条件（detached owner 同意 / 无 live owner）时原子转移 writeOwner；
// - 正常活跃 owner 拒绝接管，失败保持原 owner 不变；
// - 接管成功后旧 owner 撤销写/停止转发，新 owner 包装器清只读态并可写本地 base；
// - 其他只读订阅者 lease 清理 + pending 请求明确收口；握手期间 Host 退出不悬挂/不留半撤销状态；
// - recoverable 条目显式接管边界不与 first-wins acquire 冲突。
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { IZCodeAgentService } from "@zcode/services";
import {
  SessionResidentMessageTypes,
  sessionResidentMessageSchema,
} from "@zcode/shared/session-resident";
import { V4_WIRE_PROTOCOL_VERSION } from "@zcode/shared/zcode-protocol-v4";
import { SessionResidentHub } from "../src/main/sessionResidentHub.js";
import { SESSION_RESIDENT_REGISTRY_FILE_NAME } from "../src/main/sessionResidentRegistryStore.js";
import { createSessionResidentBridge } from "../src/host/sessionResidentBridge.js";
import { createSessionResidentAgentService } from "../src/host/sessionResidentAgentService.js";

type Listener<T> = (value: T) => void;

interface FakeAgentOptions {
  failSubscribeSessionIds?: Set<string>;
  /** 模拟 owner 有活跃执行（lifecycle starting/stopping 拒绝接管）。 */
  lifecycleState?: "unloaded" | "starting" | "ready" | "stopping" | "faulted";
  holdResync?: boolean;
  holdReads?: boolean;
}

interface FakeAgentRecord {
  calls: Array<{ method: string; params: unknown }>;
  subscribeCalls: Array<Record<string, unknown>>;
  unsubscribeCalls: Array<Record<string, unknown>>;
  lifecycle: { state: "unloaded" | "starting" | "ready" | "stopping" | "faulted" };
  emitFrame(workspacePath: string, frame: unknown): void;
  emitLifecycle(workspacePath: string, snapshot: unknown): void;
  base: IZCodeAgentService;
}

const WORKSPACE = "/workspace/demo";
const SESSION = "session-1";

function registryFilePath(rootDir: string): string {
  return join(rootDir, SESSION_RESIDENT_REGISTRY_FILE_NAME);
}

function readRegistryEntries(rootDir: string): Array<Record<string, unknown>> {
  return (
    JSON.parse(readFileSync(registryFilePath(rootDir), "utf8")) as {
      entries: Array<Record<string, unknown>>;
    }
  ).entries;
}

function workspaceKeyOf(params: unknown): string {
  const record = params as { workspacePath?: string; workspaceIdentity?: string };
  return record.workspaceIdentity?.trim() || record.workspacePath || "";
}

function createFakeAgent(options: FakeAgentOptions = {}): FakeAgentRecord {
  const calls: Array<{ method: string; params: unknown }> = [];
  const subscribeCalls: Array<Record<string, unknown>> = [];
  const unsubscribeCalls: Array<Record<string, unknown>> = [];
  const frameListeners = new Map<string, Set<Listener<unknown>>>();
  const lifecycleListeners = new Map<string, Set<Listener<unknown>>>();
  const lifecycle: FakeAgentRecord["lifecycle"] = { state: options.lifecycleState ?? "ready" };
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
      unsubscribeCalls.push(params);
    },
    resyncConversationV4: async (params: Record<string, unknown>) => {
      record("resyncConversationV4", params);
      if (options.holdResync) return new Promise(() => {});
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
        status: "accepted" as const,
        commandId: envelope.commandId,
        clientId: "client",
        type: envelope.type,
      };
    },
    conversationRowsRangeV4: async (params: Record<string, unknown>) => {
      record("conversationRowsRangeV4", params);
      if (options.holdReads) return new Promise(() => {});
      return { rows: [{ sessionId: params["sessionId"] }], hasOlder: false };
    },
    getSessionLifecycle: async (params: Record<string, unknown>) => {
      record("getSessionLifecycle", params);
      return {
        sessionId: params["sessionId"],
        state: lifecycle.state,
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
    onDynamicConversationFrame: (params: unknown) => {
      const key = workspaceKeyOf(params);
      return (listener: Listener<unknown>) => {
        const set = frameListeners.get(key) ?? new Set<Listener<unknown>>();
        set.add(listener);
        frameListeners.set(key, set);
        return {
          dispose() {
            set.delete(listener);
          },
        };
      };
    },
    onDynamicSessionLifecycle: (params: unknown) => {
      const key = workspaceKeyOf(params);
      return (listener: Listener<unknown>) => {
        const set = lifecycleListeners.get(key) ?? new Set<Listener<unknown>>();
        set.add(listener);
        lifecycleListeners.set(key, set);
        return {
          dispose() {
            set.delete(listener);
          },
        };
      };
    },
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

  return {
    calls,
    subscribeCalls,
    unsubscribeCalls,
    lifecycle,
    base: proxy as unknown as IZCodeAgentService,
    emitFrame(workspacePath, frame) {
      for (const listener of frameListeners.get(workspacePath) ?? []) listener(frame);
    },
    emitLifecycle(workspacePath, snapshot) {
      for (const listener of lifecycleListeners.get(workspacePath) ?? []) listener(snapshot);
    },
  };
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

function makeWireFrame(subscriptionId: string, topic = `conversation/${SESSION}`) {
  return {
    wireVersion: V4_WIRE_PROTOCOL_VERSION,
    kind: "complete" as const,
    deliveryKind: "online" as const,
    logicalFrameId: `frame-${subscriptionId}`,
    logicalFrameOrdinal: 1,
    topic,
    subscriptionId,
    frame: { stub: true },
  };
}

function messagesOfType(child: FakeHostProcess, type: string): Array<Record<string, unknown>> {
  return child.mainToHost.filter(
    (message) => (message as { type?: string }).type === type,
  ) as Array<Record<string, unknown>>;
}

test("sessionResident takeover protocol schemas validate strictly", () => {
  const takeover = sessionResidentMessageSchema.safeParse({
    type: SessionResidentMessageTypes.Takeover,
    requestId: "t1",
    sessionId: SESSION,
    workspacePath: WORKSPACE,
  });
  assert.equal(takeover.success, true);
  assert.equal(
    sessionResidentMessageSchema.safeParse({
      type: SessionResidentMessageTypes.Takeover,
      requestId: "t1",
      sessionId: SESSION,
      workspacePath: WORKSPACE,
      unexpected: true,
    }).success,
    false,
  );
  assert.equal(
    sessionResidentMessageSchema.safeParse({
      type: SessionResidentMessageTypes.OwnerTakeoverRequest,
      requestId: "o1",
      sessionId: SESSION,
      workspacePath: WORKSPACE,
      reason: "owner-window-detached",
    }).success,
    true,
  );
});

test("detached owner takeover atomically transfers ownership; old owner stops writing/forwarding; new owner goes local", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "zcode-session-takeover-"));
  try {
    const hub = new SessionResidentHub({ registryRootDir: rootDir });
    const hostA = createHostNode(hub, "host-a", 101);
    const hostB = createHostNode(hub, "host-b", 202);
    await hostA.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-a") as never);
    await hostB.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-b") as never);
    const before = hub.describeSession(SESSION);
    assert.equal(before?.ownerHostId, "host-a");
    assert.equal(before?.readonlyLeaseIds.length, 1);

    const framesAtB: unknown[] = [];
    hostB.wrapped.onDynamicConversationFrame({ workspacePath: WORKSPACE } as never)((frame) => {
      framesAtB.push(frame);
    });
    const ownedFrame = makeWireFrame("sub-2");
    hostA.agent.emitFrame(WORKSPACE, ownedFrame);
    assert.equal(framesAtB.length, 1);

    // owner 窗口关闭但 Host 因只读订阅被保留（detached）→ 满足安全条件。
    assert.equal(hub.detachHostWindowIfRetained(101)?.hostId, "host-a");
    const outcome = await hostB.bridge.takeover({ workspacePath: WORKSPACE, sessionId: SESSION });
    assert.equal(outcome.mode, "owner");
    assert.equal(outcome.ownerHostId, "host-b");
    assert.equal(outcome.previousOwnerHostId, "host-a");

    const after = hub.describeSession(SESSION);
    assert.equal(after?.ownerHostId, "host-b");
    assert.equal(after?.ownerWindowId, 202);
    assert.equal(after?.ownerWindowDetached, false);
    assert.equal(after?.recoverable, false);
    assert.equal(after?.readonlyLeaseIds.length, 0);
    assert.notEqual(after?.writeLeaseId, before?.writeLeaseId);
    const persisted = readRegistryEntries(rootDir)[0] ?? {};
    assert.equal(persisted["ownerHostId"], "host-b");
    assert.equal(persisted["ownerWindowId"], 202);
    assert.equal(persisted["writeLeaseId"], after?.writeLeaseId);

    // 旧 owner 已撤销写能力：写命令/写方法失败关闭，不落到 Host A 本地 base。
    await assert.rejects(
      () =>
        hostA.wrapped.sendConversationCommandV4({
          workspacePath: WORKSPACE,
          envelope: {
            workspace: { workspacePath: WORKSPACE },
            commandId: "cmd-old",
            clientId: "client",
            sessionId: SESSION,
            type: "sendText",
            payload: { text: "double-write" },
            issuedAt: 1,
          },
        } as never),
      /fault\.sessionResident\.ownerRevoked/,
    );
    await assert.rejects(
      () =>
        hostA.wrapped.setModel({
          workspacePath: WORKSPACE,
          sessionId: SESSION,
          model: { provider: "p", model: "m" },
        } as never),
      /fault\.sessionResident\.ownerRevoked/,
    );
    assert.equal(
      hostA.agent.calls.some(
        (call) => call.method === "sendConversationCommandV4" || call.method === "setModel",
      ),
      false,
    );
    // 旧 owner 停止转发该会话的只读帧（ownerLeases 清空 + lease 已摘除）。
    hostA.agent.emitFrame(WORKSPACE, makeWireFrame("sub-2", `conversation/${SESSION}#old`));
    assert.equal(framesAtB.length, 1);
    // 旧 owner 为只读订阅建立的 base 订阅被退订，避免残留订阅。
    assert.equal(hostA.agent.unsubscribeCalls.length, 1);

    // 新 owner 包装器退出只读态：写命令/写方法走 Host B 本地 base，查询也走本地。
    await hostB.wrapped.setModel({
      workspacePath: WORKSPACE,
      sessionId: SESSION,
      model: { provider: "p", model: "m" },
    } as never);
    assert.equal(hostB.agent.calls.some((call) => call.method === "setModel"), true);
    const lifecycle = await hostB.wrapped.getSessionLifecycle({
      workspacePath: WORKSPACE,
      sessionId: SESSION,
    } as never);
    assert.equal((lifecycle as { state?: string } | null)?.state, "ready");
    assert.equal(hostB.agent.calls.some((call) => call.method === "getSessionLifecycle"), true);

    // 新 owner 显式重新 subscribe 走 owner acquire + 本地 base（不复制旧投影/不重复接管）。
    const reSubscribe = await hostB.wrapped.subscribeConversationV4(
      trustedSubscribeParams(SESSION, "conn-b2") as never,
    );
    assert.ok(reSubscribe.ack.subscriptionId);
    assert.equal(hostB.agent.subscribeCalls.length, 1);
    assert.equal(hub.describeSession(SESSION)?.ownerHostId, "host-b");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("active owner rejects takeover; busy detached owner rejects and leaves ownership unchanged", async () => {
  const hub = new SessionResidentHub();
  const hostA = createHostNode(hub, "host-a", 101);
  const hostB = createHostNode(hub, "host-b", 202);
  const hostC = createHostNode(hub, "host-c", 303);
  await hostA.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-a") as never);
  await hostB.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-b") as never);
  const before = hub.describeSession(SESSION);

  // owner 窗口仍正常活跃：只读订阅者和新窗口都不能抢走写权限。
  await assert.rejects(
    () => hostB.bridge.takeover({ workspacePath: WORKSPACE, sessionId: SESSION }),
    (error: Error & { code?: string }) =>
      error.message.includes("still active") && error.code === "sessionResidentTakeoverRejected",
  );
  await assert.rejects(
    () => hostC.bridge.takeover({ workspacePath: WORKSPACE, sessionId: SESSION }),
    (error: Error & { code?: string }) => error.code === "sessionResidentTakeoverRejected",
  );
  const unchangedActive = hub.describeSession(SESSION);
  assert.equal(unchangedActive?.ownerHostId, "host-a");
  assert.equal(unchangedActive?.writeLeaseId, before?.writeLeaseId);
  assert.equal(unchangedActive?.readonlyLeaseIds.length, 1);

  // 只读订阅者写边界仍生效；owner 自己照常本地写。
  await assert.rejects(
    () =>
      hostB.wrapped.setModel({
        workspacePath: WORKSPACE,
        sessionId: SESSION,
        model: { provider: "p", model: "m" },
      } as never),
    /fault\.sessionResident\.readonly/,
  );
  await hostA.wrapped.setModel({
    workspacePath: WORKSPACE,
    sessionId: SESSION,
    model: { provider: "p", model: "m" },
  } as never);
  assert.equal(hostA.agent.calls.some((call) => call.method === "setModel"), true);

  const framesAtB: unknown[] = [];
  hostB.wrapped.onDynamicConversationFrame({ workspacePath: WORKSPACE } as never)((frame) => {
    framesAtB.push(frame);
  });

  // detach 后 owner 仍处于 starting 活跃执行：握手拒绝且原 owner/订阅不变、帧继续转发。
  hostA.agent.lifecycle.state = "starting";
  assert.equal(hub.detachHostWindowIfRetained(101)?.hostId, "host-a");
  await assert.rejects(
    () => hostB.bridge.takeover({ workspacePath: WORKSPACE, sessionId: SESSION }),
    (error: Error & { code?: string }) => error.code === "sessionResidentOwnerBusy",
  );
  const unchangedBusy = hub.describeSession(SESSION);
  assert.equal(unchangedBusy?.ownerHostId, "host-a");
  assert.equal(unchangedBusy?.writeLeaseId, before?.writeLeaseId);
  assert.equal(unchangedBusy?.readonlyLeaseIds.length, 1);
  const frame = makeWireFrame("sub-2", `conversation/${SESSION}#after-fail`);
  hostA.agent.emitFrame(WORKSPACE, frame);
  assert.deepEqual(framesAtB, [frame]);
  // 失败不撤销旧 owner 写能力。
  await hostA.wrapped.setModel({
    workspacePath: WORKSPACE,
    sessionId: SESSION,
    model: { provider: "p", model: "m" },
  } as never);
});

test("takeover cleans other readonly leases and settles their pending requests; they can explicitly re-attach", async () => {
  const hub = new SessionResidentHub();
  // 让 owner 的 resync/read 永不回包，验证接管收口 pending。
  const hostA = createHostNode(hub, "host-a", 101, { holdResync: true, holdReads: true });
  const hostB = createHostNode(hub, "host-b", 202);
  const hostC = createHostNode(hub, "host-c", 303);
  await hostA.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-a") as never);
  const ackB = await hostB.wrapped.subscribeConversationV4(
    trustedSubscribeParams(SESSION, "conn-b") as never,
  );
  const ackC = await hostC.wrapped.subscribeConversationV4(
    trustedSubscribeParams(SESSION, "conn-c") as never,
  );
  assert.notEqual(ackB.ack.subscriptionId, ackC.ack.subscriptionId);
  assert.equal(hub.describeSession(SESSION)?.readonlyLeaseIds.length, 2);

  // Host C 发起 pending resync/read（owner 不回包）。
  const pendingResync = hostC.wrapped.resyncConversationV4({
    workspacePath: WORKSPACE,
    subscriptionId: ackC.ack.subscriptionId,
    base: { logEpoch: "epoch-c", seq: 1 },
  } as never);
  const pendingRead = hostC.wrapped.conversationRowsRangeV4({
    workspacePath: WORKSPACE,
    sessionId: SESSION,
    limit: 10,
  } as never);

  assert.equal(hub.detachHostWindowIfRetained(101)?.hostId, "host-a");
  const takeoverPromise = hostB.bridge.takeover({
    workspacePath: WORKSPACE,
    sessionId: SESSION,
  });
  // 握手期间新 acquire 被明确拒绝，避免并发写归属竞争。
  const pendingAcquire = hostC.wrapped.subscribeConversationV4(
    trustedSubscribeParams(SESSION, "conn-c-during") as never,
  );
  const outcome = await takeoverPromise;
  assert.equal(outcome.mode, "owner");

  // requester 自己的旧只读 lease 静默摘除，不收 unavailable；其他订阅者收到明确不可用。
  const unavailableAtB = messagesOfType(hostB.child, SessionResidentMessageTypes.ReadonlyUnavailable);
  assert.equal(
    unavailableAtB.some((message) => message["reason"] === "owner-takeover"),
    false,
  );
  const unavailableAtC = messagesOfType(hostC.child, SessionResidentMessageTypes.ReadonlyUnavailable);
  assert.equal(unavailableAtC.length, 1);
  assert.equal(unavailableAtC[0]?.["reason"], "owner-takeover");
  assert.equal(unavailableAtC[0]?.["sessionId"], SESSION);

  // pending resync/read/acquire 全部明确失败，不悬挂。
  await assert.rejects(
    () => pendingResync,
    (error: Error & { code?: string }) => error.code === "sessionResidentOwnerUnavailable",
  );
  await assert.rejects(
    () => pendingRead,
    (error: Error & { code?: string }) => error.code === "sessionResidentOwnerUnavailable",
  );
  await assert.rejects(
    () => pendingAcquire,
    (error: Error & { code?: string }) =>
      error.code === "sessionResidentTakeoverInProgress",
  );

  const after = hub.describeSession(SESSION);
  assert.equal(after?.ownerHostId, "host-b");
  assert.equal(after?.readonlyLeaseIds.length, 0);
  // 旧 owner 为 B/C 两条只读订阅建立的 base 订阅全部退订。
  assert.equal(hostA.agent.unsubscribeCalls.length, 2);

  // Host C 显式重新 attach：对新 owner Host B 建立新的只读 lease，帧经 B 转发。
  const framesAtC: unknown[] = [];
  hostC.wrapped.onDynamicConversationFrame({ workspacePath: WORKSPACE } as never)((frame) => {
    framesAtC.push(frame);
  });
  await hostC.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-c2") as never);
  const newLeaseId = hub.describeSession(SESSION)?.readonlyLeaseIds[0];
  assert.ok(newLeaseId);
  const forwarded = makeWireFrame("sub-new-c", `conversation/${SESSION}#new`);
  // Host B 新 owner 的 ownerBridge 为 C 的内部可信订阅建立 base 订阅，这里用其 subscriptionId 发帧。
  const ownerSubscribeCalls = hostB.agent.subscribeCalls as Array<Record<string, unknown>>;
  const trustedSubscribe = ownerSubscribeCalls.find((params) => {
    const trusted = params["__zcodeTrustedV4Connection"] as { connectionId?: string } | undefined;
    return trusted?.connectionId === `session-resident:${newLeaseId}`;
  });
  assert.ok(trustedSubscribe);
  // fake 订阅返回序号递增，Host B 自己本地订阅在 takeover 后同步走本地时才有；这里直接找 C lease 对应的 ack 序号。
  const cSubscriptionId = `sub-${ownerSubscribeCalls.indexOf(trustedSubscribe) + 1}`;
  hostB.agent.emitFrame(WORKSPACE, { ...forwarded, subscriptionId: cSubscriptionId });
  assert.equal(framesAtC.length, 1);
  assert.equal((framesAtC[0] as { subscriptionId?: string }).subscriptionId, cSubscriptionId);
});

test("pending takeover settles when owner host exits or requester exits and owner consents", () => {
  const hub = new SessionResidentHub();
  const childA = new FakeHostProcess();
  const childB = new FakeHostProcess();
  hub.registerHost({ hostId: "host-a", windowId: 101, child: childA });
  hub.registerHost({ hostId: "host-b", windowId: 202, child: childB });
  const acquire = (child: FakeHostProcess, requestId: string) =>
    child.hostPostMessage({
      type: SessionResidentMessageTypes.Acquire,
      requestId,
      sessionId: SESSION,
      workspacePath: WORKSPACE,
      options: {},
    });
  acquire(childA, "a-1");
  acquire(childB, "b-1");
  const ownerSubscribe = messagesOfType(childA, SessionResidentMessageTypes.OwnerSubscribe).at(-1);
  childA.hostPostMessage({
    type: SessionResidentMessageTypes.OwnerSubscribeResult,
    requestId: ownerSubscribe?.["requestId"],
    ok: true,
    result: { ack: { subscriptionId: "sub-owner-1", mode: "snapshot", logEpoch: "epoch-1" } },
  });
  assert.equal(hub.detachHostWindowIfRetained(101)?.hostId, "host-a");

  childB.hostPostMessage({
    type: SessionResidentMessageTypes.Takeover,
    requestId: "takeover-pending",
    sessionId: SESSION,
    workspacePath: WORKSPACE,
  });
  assert.ok(messagesOfType(childA, SessionResidentMessageTypes.OwnerTakeoverRequest).length === 1);
  // 握手期间 owner Host 退出：接管明确失败、记录清理、不悬挂。
  childA.emit("exit");
  const takeoverFail = messagesOfType(childB, SessionResidentMessageTypes.TakeoverResult).at(-1);
  assert.equal(takeoverFail?.["requestId"], "takeover-pending");
  assert.equal(takeoverFail?.["ok"], false);
  assert.equal(takeoverFail?.["code"], "sessionResidentOwnerUnavailable");
  assert.equal(hub.describeSession(SESSION), undefined);
  assert.equal(
    messagesOfType(childB, SessionResidentMessageTypes.ReadonlyUnavailable).some(
      (message) => message["reason"] === "owner-host-exited",
    ),
    true,
  );

  // requester 在握手期间退出，随后 owner 同意：删除记录并清理订阅者，不留半撤销状态。
  const hub2 = new SessionResidentHub();
  const childA2 = new FakeHostProcess();
  const childB2 = new FakeHostProcess();
  const childC2 = new FakeHostProcess();
  hub2.registerHost({ hostId: "host-a", windowId: 101, child: childA2 });
  hub2.registerHost({ hostId: "host-b", windowId: 202, child: childB2 });
  hub2.registerHost({ hostId: "host-c", windowId: 303, child: childC2 });
  const acquire2 = (child: FakeHostProcess, requestId: string) =>
    child.hostPostMessage({
      type: SessionResidentMessageTypes.Acquire,
      requestId,
      sessionId: SESSION,
      workspacePath: WORKSPACE,
      options: {},
    });
  acquire2(childA2, "a-1");
  acquire2(childB2, "b-1");
  acquire2(childC2, "c-1");
  const subscribeRequests = messagesOfType(childA2, SessionResidentMessageTypes.OwnerSubscribe);
  for (const [index, request] of subscribeRequests.entries()) {
    childA2.hostPostMessage({
      type: SessionResidentMessageTypes.OwnerSubscribeResult,
      requestId: request["requestId"],
      ok: true,
      result: {
        ack: { subscriptionId: `sub-owner-${index}`, mode: "snapshot", logEpoch: `epoch-${index}` },
      },
    });
  }
  assert.equal(hub2.detachHostWindowIfRetained(101)?.hostId, "host-a");
  childB2.hostPostMessage({
    type: SessionResidentMessageTypes.Takeover,
    requestId: "takeover-origin-gone",
    sessionId: SESSION,
    workspacePath: WORKSPACE,
  });
  const ownerTakeoverRequest = messagesOfType(
    childA2,
    SessionResidentMessageTypes.OwnerTakeoverRequest,
  ).at(-1);
  childB2.emit("exit");
  childA2.hostPostMessage({
    type: SessionResidentMessageTypes.OwnerTakeoverResult,
    requestId: ownerTakeoverRequest?.["requestId"],
    ok: true,
  });
  assert.equal(hub2.describeSession(SESSION), undefined);
  assert.equal(
    messagesOfType(childC2, SessionResidentMessageTypes.ReadonlyUnavailable).some(
      (message) => message["reason"] === "owner-takeover",
    ),
    true,
  );
});

test("recoverable entry allows explicit takeover and then explicit acquire stays first-wins", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "zcode-session-takeover-recover-"));
  try {
    const hub1 = new SessionResidentHub({ registryRootDir: rootDir });
    const hostA = createHostNode(hub1, "host-a", 101);
    await hostA.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-a") as never);
    hub1.freezeRegistryForShutdown();
    hostA.child.emit("exit");

    const hub2 = new SessionResidentHub({ registryRootDir: rootDir });
    assert.equal(hub2.describeSession(SESSION)?.recoverable, true);
    const hostB = createHostNode(hub2, "host-b", 202);
    const hostC = createHostNode(hub2, "host-c", 303);

    // 可恢复条目无 live owner：显式 takeover 立即接管并落盘。
    const outcome = await hostB.bridge.takeover({ workspacePath: WORKSPACE, sessionId: SESSION });
    assert.equal(outcome.mode, "owner");
    const taken = hub2.describeSession(SESSION);
    assert.equal(taken?.recoverable, false);
    assert.equal(taken?.ownerHostId, "host-b");
    assert.equal(taken?.ownerWindowId, 202);
    assert.equal(readRegistryEntries(rootDir)[0]?.["ownerHostId"], "host-b");

    // Host B 切换为 owner：写命令走本地 base。
    await hostB.wrapped.setModel({
      workspacePath: WORKSPACE,
      sessionId: SESSION,
      model: { provider: "p", model: "m" },
    } as never);
    assert.equal(hostB.agent.calls.some((call) => call.method === "setModel"), true);

    // 后续 Host C 显式 acquire 仍按既有 first-wins/只读语义：只能只读，不能抢占。
    const ackC = await hostC.wrapped.subscribeConversationV4(
      trustedSubscribeParams(SESSION, "conn-c") as never,
    );
    assert.ok(ackC.ack.subscriptionId);
    assert.equal(hub2.describeSession(SESSION)?.ownerHostId, "host-b");
    assert.equal(hub2.describeSession(SESSION)?.readonlyLeaseIds.length, 1);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

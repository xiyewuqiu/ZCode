// Session resident 只读 attach 定向回归（node:test）：
// - main 唯一注册表 first-wins / 只读 lease；
// - 第二窗口订阅复用原始 v4 物理帧转发；
// - 只读会话写命令/写方法拒绝；
// - 只读查询与 lifecycle 经 owner Host 转发；
// - owner Host 退出发出 faulted lifecycle，不自动转移写所有权。
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { IZCodeAgentService } from "@zcode/services";
import {
  SessionResidentMessageTypes,
  sessionResidentMessageSchema,
} from "@zcode/shared/session-resident";
import { V4_WIRE_PROTOCOL_VERSION } from "@zcode/shared/zcode-protocol-v4";
import { SessionResidentHub } from "../src/main/sessionResidentHub.js";
import { createSessionResidentBridge } from "../src/host/sessionResidentBridge.js";
import { createSessionResidentAgentService } from "../src/host/sessionResidentAgentService.js";

type Listener<T> = (value: T) => void;

interface FakeAgentRecord {
  calls: Array<{ method: string; params: unknown }>;
  subscribeCalls: Array<Record<string, unknown>>;
  unsubscribeCalls: Array<Record<string, unknown>>;
  emitFrame(workspacePath: string, frame: unknown): void;
  emitLifecycle(workspacePath: string, snapshot: unknown): void;
  base: IZCodeAgentService;
}

function workspaceKeyOf(params: unknown): string {
  const record = params as { workspacePath?: string; workspaceIdentity?: string };
  return record.workspaceIdentity?.trim() || record.workspacePath || "";
}

function createFakeAgent(): FakeAgentRecord {
  const calls: Array<{ method: string; params: unknown }> = [];
  const subscribeCalls: Array<Record<string, unknown>> = [];
  const unsubscribeCalls: Array<Record<string, unknown>> = [];
  const frameListeners = new Map<string, Set<Listener<unknown>>>();
  const lifecycleListeners = new Map<string, Set<Listener<unknown>>>();
  let subscriptionSequence = 0;

  const record = (method: string, params: unknown) => {
    calls.push({ method, params });
  };

  const base = {
    subscribeConversationV4: async (params: Record<string, unknown>) => {
      record("subscribeConversationV4", params);
      subscribeCalls.push(params);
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
        status: "accepted",
        commandId: envelope.commandId,
        clientId: "client",
        type: envelope.type,
      };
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

function createHostNode(hub: SessionResidentHub, hostId: string, windowId: number) {
  const agent = createFakeAgent();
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

const WORKSPACE = "/workspace/demo";
const SESSION = "session-1";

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

test("sessionResident protocol schema validates acquire and frame envelopes", () => {
  const acquire = sessionResidentMessageSchema.safeParse({
    type: SessionResidentMessageTypes.Acquire,
    requestId: "r1",
    sessionId: SESSION,
    workspacePath: WORKSPACE,
    options: {},
  });
  assert.equal(acquire.success, true);
  if (acquire.success) {
    assert.equal(acquire.data.type, SessionResidentMessageTypes.Acquire);
  }
  const invalid = sessionResidentMessageSchema.safeParse({
    type: SessionResidentMessageTypes.Acquire,
    requestId: "r1",
    sessionId: SESSION,
    workspacePath: WORKSPACE,
    unexpected: true,
  });
  assert.equal(invalid.success, false);
});

test("first window owns session; second window gets readonly lease and receives raw v4 frames", async () => {
  const hub = new SessionResidentHub();
  const hostA = createHostNode(hub, "host-a", 101);
  const hostB = createHostNode(hub, "host-b", 202);

  const ackA = await hostA.wrapped.subscribeConversationV4(
    trustedSubscribeParams(SESSION, "conn-a") as never,
  );
  assert.equal(ackA.ack.subscriptionId, "sub-1");
  assert.equal(hub.describeSession(SESSION)?.ownerHostId, "host-a");
  assert.equal(hostA.agent.calls.filter((call) => call.method === "subscribeConversationV4").length, 1);

  const framesAtB: unknown[] = [];
  const off= hostB.wrapped.onDynamicConversationFrame({ workspacePath: WORKSPACE } as never)(
    (frame) => framesAtB.push(frame),
  );

  const ackB = await hostB.wrapped.subscribeConversationV4(
    trustedSubscribeParams(SESSION, "conn-b") as never,
  );
  assert.equal(ackB.ack.subscriptionId, "sub-2");
  // owner Host 为只读 lease 建立了独立内部可信连接订阅，没有替换 owner 自己的订阅。
  assert.equal(hostA.agent.subscribeCalls.length, 2);
  const ownerReadonlySubscribe = hostA.agent.subscribeCalls[1] as {
    __zcodeTrustedV4Connection?: { connectionId?: string };
  };
  assert.match(
    ownerReadonlySubscribe.__zcodeTrustedV4Connection?.connectionId ?? "",
    /^session-resident:/,
  );
  // Host B 的真实本地 agentService 没有为只读会话建立本地订阅。
  assert.equal(hostB.agent.subscribeCalls.length, 0);
  assert.equal(hub.describeSession(SESSION)?.readonlyLeaseIds.length, 1);

  const readonlyFrame = makeWireFrame("sub-2");
  hostA.agent.emitFrame(WORKSPACE, readonlyFrame);
  assert.deepEqual(framesAtB, [readonlyFrame]);

  // owner 自己的帧（其他 subscriptionId）不能泄漏给只读订阅者。
  hostA.agent.emitFrame(WORKSPACE, makeWireFrame("sub-1"));
  assert.equal(framesAtB.length, 1);

  // same-sub recovery 经 main 路由到 owner Host 的原 base 订阅，不触达 Host B 本地 CLI。
  const resyncResult = await hostB.wrapped.resyncConversationV4({
    workspacePath: WORKSPACE,
    subscriptionId: "sub-2",
    base: { logEpoch: "epoch-2", seq: 1 },
  } as never);
  assert.equal(resyncResult.ack.subscriptionId, "sub-2");
  assert.equal(
    hostA.agent.calls.some((call) => call.method === "resyncConversationV4"),
    true,
  );
  assert.equal(
    hostB.agent.calls.some((call) => call.method === "resyncConversationV4"),
    false,
  );

  // 退订后不再转发，重复退订不触达 Host B 本地订阅路径。
  await hostB.wrapped.unsubscribeConversationV4({ workspacePath: WORKSPACE, subscriptionId: "sub-2" } as never);
  assert.equal(hostA.agent.unsubscribeCalls.length, 1);
  assert.equal(hostA.agent.unsubscribeCalls[0]?.["subscriptionId"], "sub-2");
  assert.equal(hostB.agent.unsubscribeCalls.length, 0);
  hostA.agent.emitFrame(WORKSPACE, readonlyFrame);
  assert.equal(framesAtB.length, 1);
  await hostB.wrapped.unsubscribeConversationV4({ workspacePath: WORKSPACE, subscriptionId: "sub-2" } as never);
  assert.equal(hostB.agent.unsubscribeCalls.length, 0);
  off.dispose();
});

test("readonly session rejects commands and write methods without touching either local agent", async () => {
  const hub = new SessionResidentHub();
  const hostA = createHostNode(hub, "host-a", 101);
  const hostB = createHostNode(hub, "host-b", 202);
  await hostA.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-a") as never);
  await hostB.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-b") as never);

  const envelope = {
    workspace: { workspacePath: WORKSPACE },
    commandId: "cmd-1",
    clientId: "client",
    sessionId: SESSION,
    type: "sendText" as const,
    payload: { text: "blocked" },
    issuedAt: 1,
  };
  await assert.rejects(
    () =>
      hostB.wrapped.sendConversationCommandV4({
        workspacePath: WORKSPACE,
        envelope,
      } as never),
    /fault\.sessionResident\.readonly/,
  );
  await assert.rejects(
    () =>
      hostB.wrapped.setModel({
        workspacePath: WORKSPACE,
        sessionId: SESSION,
        model: { provider: "p", model: "m" },
      } as never),
    /fault\.sessionResident\.readonly/,
  );
  await assert.rejects(
    () =>
      hostB.wrapped.attachmentBeginV4({
        workspacePath: WORKSPACE,
        sessionId: SESSION,
        uploadId: "u1",
        fileName: "f.txt",
        mime: "text/plain",
        totalBytes: 1,
        totalChunks: 1,
        checksum: "x",
      } as never),
    /fault\.sessionResident\.readonly/,
  );
  assert.equal(
    hostB.agent.calls.some(
      (call) =>
        call.method === "sendConversationCommandV4" ||
        call.method === "setModel" ||
        call.method === "attachmentBeginV4",
    ),
    false,
  );
  assert.equal(
    hostA.agent.calls.some((call) => call.method === "sendConversationCommandV4"),
    false,
  );
});

test("readonly queries and lifecycle probe are forwarded to owner Host", async () => {
  const hub = new SessionResidentHub();
  const hostA = createHostNode(hub, "host-a", 101);
  const hostB = createHostNode(hub, "host-b", 202);
  await hostA.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-a") as never);

  // 订阅前 getSessionLifecycle 也探测到 owner 并走 owner Host，不启动 Host B 的本地 CLI。
  const lifecycleBefore = await hostB.wrapped.getSessionLifecycle({
    workspacePath: WORKSPACE,
    sessionId: SESSION,
  } as never);
  assert.equal((lifecycleBefore as { state?: string } | null)?.state, "ready");
  assert.equal(hostB.agent.calls.some((call) => call.method === "getSessionLifecycle"), false);
  assert.equal(hostA.agent.calls.some((call) => call.method === "getSessionLifecycle"), true);

  await hostB.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-b") as never);
  const rows = await hostB.wrapped.conversationRowsRangeV4({
    workspacePath: WORKSPACE,
    sessionId: SESSION,
    limit: 10,
  } as never);
  assert.deepEqual((rows as { rows: unknown[] }).rows, [{ sessionId: SESSION }]);
  assert.equal(hostB.agent.calls.some((call) => call.method === "conversationRowsRangeV4"), false);
});

test("owner Host exit notifies readonly subscriber without automatic write takeover", async () => {
  const hub = new SessionResidentHub();
  const hostA = createHostNode(hub, "host-a", 101);
  const hostB = createHostNode(hub, "host-b", 202);
  await hostA.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-a") as never);
  await hostB.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-b") as never);

  const lifecycles: Array<{ state?: string; revision?: number; lastError?: { code?: string } }> = [];
  hostB.wrapped.onDynamicSessionLifecycle({ workspacePath: WORKSPACE } as never)((snapshot) => {
    lifecycles.push(snapshot as { state?: string; revision?: number; lastError?: { code?: string } });
  });

  const subscribeCallsBeforeExit = hostB.agent.subscribeCalls.length;
  hostA.child.emit("exit");
  assert.equal(hub.describeSession(SESSION), undefined);
  assert.equal(lifecycles.length, 1);
  assert.equal(lifecycles[0]?.state, "faulted");
  assert.equal(lifecycles[0]?.lastError?.code, "fault.sessionResident.ownerUnavailable");
  assert.equal(hostB.agent.subscribeCalls.length, subscribeCallsBeforeExit);

  const lifecycleAfter = await hostB.wrapped.getSessionLifecycle({
    workspacePath: WORKSPACE,
    sessionId: SESSION,
  } as never);
  assert.equal((lifecycleAfter as { state?: string } | null)?.state, "faulted");

  // owner 消失后，只读会话写边界仍生效，不会自动变成写 owner。
  await assert.rejects(
    () =>
      hostB.wrapped.setModel({
        workspacePath: WORKSPACE,
        sessionId: SESSION,
        model: { provider: "p", model: "m" },
      } as never),
    /fault\.sessionResident\.readonly/,
  );
});

test("stale lease operations from a non-owner host are rejected", async () => {
  const hub = new SessionResidentHub();
  const hostA = createHostNode(hub, "host-a", 101);
  const hostB = createHostNode(hub, "host-b", 202);
  await hostA.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-a") as never);
  await hostB.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-b") as never);
  const leaseId = hub.describeSession(SESSION)?.readonlyLeaseIds[0];
  assert.ok(leaseId);

  // 非订阅者 Host A 尝试释放 Host B 的 lease：main 拒绝且 lease 保持。
  hostA.child.hostPostMessage({
    type: SessionResidentMessageTypes.Release,
    requestId: "forged-release",
    leaseId,
  });
  const releaseReply = hostA.child.mainToHost.at(-1) as { ok?: boolean; code?: string };
  assert.equal(releaseReply.ok, false);
  assert.equal(releaseReply.code, "sessionResidentLeaseNotOwned");
  assert.equal(hub.describeSession(SESSION)?.readonlyLeaseIds.length, 1);
});

test("explicit re-subscribe after owner exit re-acquires ownership and clears readonly state", async () => {
  const hub = new SessionResidentHub();
  const hostA = createHostNode(hub, "host-a", 101);
  const hostB = createHostNode(hub, "host-b", 202);
  await hostA.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-a") as never);
  await hostB.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-b") as never);

  const lifecycles: Array<{ state?: string }> = [];
  hostB.wrapped.onDynamicSessionLifecycle({ workspacePath: WORKSPACE } as never)((snapshot) => {
    lifecycles.push(snapshot as { state?: string });
  });
  hostA.child.emit("exit");
  assert.equal(lifecycles.at(-1)?.state, "faulted");
  await assert.rejects(
    () =>
      hostB.wrapped.setModel({
        workspacePath: WORKSPACE,
        sessionId: SESSION,
        model: { provider: "p", model: "m" },
      } as never),
    /fault\.sessionResident\.readonly/,
  );

  // 用户显式重新打开会话：显式 subscribe 触发重新 acquire，Host B 成为 owner 并清理旧 readonly 状态。
  const ack = await hostB.wrapped.subscribeConversationV4(
    trustedSubscribeParams(SESSION, "conn-b2") as never,
  );
  assert.ok(ack.ack.subscriptionId);
  assert.equal(hostB.agent.subscribeCalls.length, 1);
  assert.equal(hub.describeSession(SESSION)?.ownerHostId, "host-b");

  const lifecycle = await hostB.wrapped.getSessionLifecycle({
    workspacePath: WORKSPACE,
    sessionId: SESSION,
  } as never);
  assert.equal((lifecycle as { state?: string })?.state, "ready");
  assert.equal(hostB.agent.calls.some((call) => call.method === "getSessionLifecycle"), true);

  await hostB.wrapped.setModel({
    workspacePath: WORKSPACE,
    sessionId: SESSION,
    model: { provider: "p", model: "m" },
  } as never);
  assert.equal(hostB.agent.calls.some((call) => call.method === "setModel"), true);
  // 重开是显式 subscribe 触发的，不伪造额外订阅。
  assert.equal(hostB.agent.subscribeCalls.length, 1);
});

test("owner window close retains host for readonly leases; rebind updates owner window without copying state", async () => {
  const idleHosts: string[] = [];
  const hub = new SessionResidentHub({
    onRetainedHostIdle: (hostId) => idleHosts.push(hostId),
  });
  const hostA = createHostNode(hub, "host-a", 101);
  const hostB = createHostNode(hub, "host-b", 202);
  await hostA.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-a") as never);
  await hostB.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-b") as never);

  const framesAtB: unknown[] = [];
  hostB.wrapped.onDynamicConversationFrame({ workspacePath: WORKSPACE } as never)((frame) => {
    framesAtB.push(frame);
  });

  const retained = hub.detachHostWindowIfRetained(101);
  assert.equal(retained?.hostId, "host-a");
  assert.deepEqual(retained?.sessionIds, [SESSION]);
  assert.equal(hub.getHostIdByWindowId(101), undefined);
  assert.equal(hub.isHostDetached("host-a"), true);
  const detachedDescriptor = hub.describeSession(SESSION);
  assert.equal(detachedDescriptor?.ownerHostId, "host-a");
  assert.equal(detachedDescriptor?.ownerWindowDetached, true);
  assert.equal(detachedDescriptor?.readonlyLeaseIds.length, 1);

  // 保留 Host 的只读帧继续路由；会话状态没有复制到第二份记录。
  const frame = makeWireFrame("sub-2");
  hostA.agent.emitFrame(WORKSPACE, frame);
  assert.deepEqual(framesAtB, [frame]);

  // 新窗口显式重新 attach 到同一 owner Host：只更新 ownerWindowId 与 lease 路由元数据。
  assert.equal(hub.rebindHostWindow("host-a", 303), true);
  const rebound = hub.describeSession(SESSION);
  assert.equal(rebound?.ownerHostId, "host-a");
  assert.equal(rebound?.ownerWindowId, 303);
  assert.equal(rebound?.ownerWindowDetached, false);
  assert.equal(rebound?.readonlyLeaseIds.length, 1);
  assert.equal(hub.getHostIdByWindowId(303), "host-a");
  hostA.agent.emitFrame(WORKSPACE, makeWireFrame("sub-2", `conversation/${SESSION}#2`));
  assert.equal(framesAtB.length, 2);
  assert.equal(hostB.agent.subscribeCalls.length, 0);

  // 重绑后 Host 退出仍按 hostId 正确注销（旧 windowId 捕获会漏清理）。
  hostA.child.emit("exit");
  assert.equal(hub.describeSession(SESSION), undefined);
  assert.equal(idleHosts.length, 0);
});

test("detach does not retain host without readonly leases; retained host reports idle on last release", async () => {
  const idleHosts: string[] = [];
  const hub = new SessionResidentHub({
    onRetainedHostIdle: (hostId) => idleHosts.push(hostId),
  });
  const hostA = createHostNode(hub, "host-a", 101);
  const hostB = createHostNode(hub, "host-b", 202);
  await hostA.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-a") as never);
  assert.equal(hub.detachHostWindowIfRetained(101), null);
  assert.equal(hub.isHostDetached("host-a"), false);
  assert.equal(hub.describeSession(SESSION)?.ownerHostId, "host-a");

  await hostB.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-b") as never);
  assert.equal(hub.detachHostWindowIfRetained(101)?.hostId, "host-a");
  await hostB.wrapped.unsubscribeConversationV4({
    workspacePath: WORKSPACE,
    subscriptionId: "sub-2",
  } as never);
  assert.deepEqual(idleHosts, ["host-a"]);
});

test("pending acquire/read/resync/release settle when owner reports unavailable", () => {
  const hub = new SessionResidentHub();
  const childA = new FakeHostProcess();
  const childB = new FakeHostProcess();
  hub.registerHost({ hostId: "host-a", windowId: 101, child: childA });
  hub.registerHost({ hostId: "host-b", windowId: 202, child: childB });
  const lastMessageOf = (child: FakeHostProcess, type: string) =>
    [...child.mainToHost].reverse().find((message) => (message as { type?: string }).type === type);

  const acquire = (child: FakeHostProcess, requestId: string, sessionId = SESSION) =>
    child.hostPostMessage({
      type: SessionResidentMessageTypes.Acquire,
      requestId,
      sessionId,
      workspacePath: WORKSPACE,
      options: {},
    });

  // A 成为 owner，B 建立只读 lease。
  acquire(childA, "a-1");
  acquire(childB, "b-1");
  const ownerSubscribe = lastMessageOf(childA, SessionResidentMessageTypes.OwnerSubscribe) as {
    requestId: string;
  };
  childA.hostPostMessage({
    type: SessionResidentMessageTypes.OwnerSubscribeResult,
    requestId: ownerSubscribe.requestId,
    ok: true,
    result: { ack: { subscriptionId: "sub-owner-1", mode: "snapshot", logEpoch: "epoch-1" } },
  });
  const leaseId = hub.describeSession(SESSION)?.readonlyLeaseIds[0];
  assert.ok(leaseId);
  assert.equal(
    (lastMessageOf(childB, SessionResidentMessageTypes.AcquireResult) as { mode?: string }).mode,
    "readonly",
  );

  // 三个 pending 请求都不回包，owner 上报不可用后必须全部明确收口。
  childB.hostPostMessage({
    type: SessionResidentMessageTypes.Resync,
    requestId: "resync-pending",
    leaseId,
    base: null,
  });
  childB.hostPostMessage({
    type: SessionResidentMessageTypes.Read,
    requestId: "read-pending",
    leaseId,
    sessionId: SESSION,
    workspacePath: WORKSPACE,
    method: "conversationRowsRangeV4",
    params: {},
  });
  childA.hostPostMessage({
    type: SessionResidentMessageTypes.OwnerUnavailable,
    sessionId: SESSION,
    workspacePath: WORKSPACE,
    reason: "stopping",
  });

  const resyncResult = lastMessageOf(childB, SessionResidentMessageTypes.ResyncResult) as {
    requestId?: string;
    ok?: boolean;
    code?: string;
  };
  assert.equal(resyncResult.requestId, "resync-pending");
  assert.equal(resyncResult.ok, false);
  assert.equal(resyncResult.code, "sessionResidentOwnerUnavailable");
  const readResult = lastMessageOf(childB, SessionResidentMessageTypes.ReadResult) as {
    requestId?: string;
    ok?: boolean;
    code?: string;
  };
  assert.equal(readResult.requestId, "read-pending");
  assert.equal(readResult.ok, false);
  assert.equal(readResult.code, "sessionResidentOwnerUnavailable");
  assert.equal(
    lastMessageOf(childB, SessionResidentMessageTypes.ReadonlyUnavailable) !== undefined,
    true,
  );

  // 未完成的 release 在 owner 不可用时也明确成功收口。
  const SESSION_RELEASE = "session-release";
  acquire(childA, "a-rel", SESSION_RELEASE);
  acquire(childB, "b-rel", SESSION_RELEASE);
  const releaseOwnerSubscribe = lastMessageOf(
    childA,
    SessionResidentMessageTypes.OwnerSubscribe,
  ) as { requestId: string };
  childA.hostPostMessage({
    type: SessionResidentMessageTypes.OwnerSubscribeResult,
    requestId: releaseOwnerSubscribe.requestId,
    ok: true,
    result: { ack: { subscriptionId: "sub-owner-rel", mode: "snapshot", logEpoch: "epoch-rel" } },
  });
  const releaseLeaseId = hub.describeSession(SESSION_RELEASE)?.readonlyLeaseIds[0];
  assert.ok(releaseLeaseId);
  childB.hostPostMessage({
    type: SessionResidentMessageTypes.Release,
    requestId: "release-pending",
    leaseId: releaseLeaseId,
  });
  childA.hostPostMessage({
    type: SessionResidentMessageTypes.OwnerUnavailable,
    sessionId: SESSION_RELEASE,
    workspacePath: WORKSPACE,
    reason: "stopping",
  });
  const releaseResult = lastMessageOf(childB, SessionResidentMessageTypes.ReleaseResult) as {
    requestId?: string;
    ok?: boolean;
  };
  assert.equal(releaseResult.requestId, "release-pending");
  assert.equal(releaseResult.ok, true);

  // 未完成的只读 acquire 也明确失败，不悬挂。
  const SESSION_TWO = "session-2";
  acquire(childA, "a-2", SESSION_TWO);
  acquire(childB, "b-2", SESSION_TWO);
  childA.hostPostMessage({
    type: SessionResidentMessageTypes.OwnerUnavailable,
    sessionId: SESSION_TWO,
    workspacePath: WORKSPACE,
    reason: "stopping",
  });
  const acquireResult = lastMessageOf(childB, SessionResidentMessageTypes.AcquireResult) as {
    requestId?: string;
    ok?: boolean;
    code?: string;
  };
  assert.equal(acquireResult.requestId, "b-2");
  assert.equal(acquireResult.ok, false);
  assert.equal(acquireResult.code, "sessionResidentOwnerUnavailable");
  assert.equal(hub.describeSession(SESSION_TWO), undefined);
});

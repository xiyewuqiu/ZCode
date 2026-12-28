// Session resident 只读 attach 定向回归（node:test）：
// - main 唯一注册表 first-wins / 只读 lease；
// - 第二窗口订阅复用原始 v4 物理帧转发；
// - 只读会话写命令/写方法拒绝；
// - 只读查询与 lifecycle 经 owner Host 转发；
// - owner Host 退出发出 faulted lifecycle，不自动转移写所有权。
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { test } from "node:test";
import { ChannelClient, ChannelServer, createQueuePair, type IChannel } from "@zcode/rpc";
import type { IZCodeAgentService } from "@zcode/services";
import {
  SessionResidentMessageTypes,
  residentExecutionControlSchema,
  sessionResidentMessageSchema,
} from "@zcode/shared/session-resident";
import { V4_WIRE_PROTOCOL_VERSION } from "@zcode/shared/zcode-protocol-v4";
import { HostMessageTypes, HostResponseTypes } from "@zcode/shared";
import { TaskRealtimeBus } from "../src/main/taskRealtimeBus.js";
import { createTaskRealtimeBridge } from "../src/host/taskRealtimeBridge.js";
import { SessionResidentHub } from "../src/main/sessionResidentHub.js";
import { createSessionResidentBridge } from "../src/host/sessionResidentBridge.js";
import {
  createSessionResidentAgentService,
  createResidentExecutionClient,
  createResidentExecutionServer,
  detachSessionResidentAgentService,
} from "../src/host/sessionResidentAgentService.js";

type Listener<T> = (value: T) => void;

interface FakeAgentRecord {
  calls: Array<{ method: string; params: unknown }>;
  subscribeCalls: Array<Record<string, unknown>>;
  unsubscribeCalls: Array<Record<string, unknown>>;
  beforeSubscribeAck?: (subscriptionId: string) => void;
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
    onAgentRuntimeLifecycle: undefined,
    onAgentRuntimeRestarted: () => ({ dispose() {} }),
    subscribeConversationV4: async (params: Record<string, unknown>) => {
      record("subscribeConversationV4", params);
      subscribeCalls.push(params);
      subscriptionSequence += 1;
      const subscriptionId = `sub-${subscriptionSequence}`;
      agent.beforeSubscribeAck?.(subscriptionId);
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

  const agent: FakeAgentRecord = {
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
  return agent;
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

class FakeParentPort extends EventEmitter {
  readonly replies: unknown[] = [];

  postMessage(message: unknown): void {
    this.replies.push(structuredClone(message));
  }

  deliver(message: unknown): void {
    this.emit("message", { data: structuredClone(message) });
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
const TARGET = { workspacePath: WORKSPACE, sessionId: SESSION };

test("closing a joining window retires only its route; a replacement never inherits that route", async () => {
  const idleHosts: string[] = [];
  const hub = new SessionResidentHub({ onRetainedHostIdle: (id) => idleHosts.push(id) });
  const a = createHostNode(hub, "root", 1);
  const b = createHostNode(hub, "peer", 2);
  hub.bindLocalExecution("root", a.child, "env");
  const route = hub.bindLocalExecution("peer", b.child, "env")!;
  hub.detachHostWindowIfRetained(2, true, b.child);
  assert.equal(hub.beginHostIdleProbe("peer", b.child), true);
  b.child.emit("exit");
  assert.deepEqual(a.child.mainToHost.at(-1), { type: "execution/retire", routeId: route.routeId });
  await a.wrapped.createSession(TARGET as Parameters<IZCodeAgentService["createSession"]>[0]);
  assert.equal(hub.describeSession(SESSION)?.ownerHostId, "root");
  const next = createHostNode(hub, "peer", 3);
  const replacement = hub.bindLocalExecution("peer", next.child, "env")!;
  assert.notEqual(replacement.routeId, route.routeId);
  a.child.hostPostMessage({ type: "execution/route", routeId: route.routeId, message: {
    type: SessionResidentMessageTypes.Acquire, requestId: "stale", ...TARGET, sessionId: "stale", options: {},
  } });
  assert.equal(hub.describeSession("stale"), undefined);
  a.child.emit("exit");
  assert.equal(hub.hasLiveExecution("peer"), false);
  assert.deepEqual(next.child.mainToHost.at(-1), { type: "execution/lost", routeId: replacement.routeId });

  // 修复原因（2026-12-27）：同名无窗根不是旧窗口的后继路由；启动中就须按环境复用原进程。
  const root = new FakeHostProcess();
  const registration = { hostId: "root", child: root, environment: "env" };
  assert.equal(hub.findLocalExecutionRoot("env"), undefined);
  hub.registerLocalExecutionRoot(registration);
  hub.registerLocalExecutionRoot(registration);
  assert.equal(hub.findLocalExecutionRoot("env"), root);
  assert.equal(hub.findLocalExecutionRoot("other"), undefined);
  assert.throws(() => hub.registerLocalExecutionRoot({
    hostId: "duplicate", child: new FakeHostProcess(), environment: "env",
  }), /Duplicate local execution root/);
  assert.deepEqual(hub.listLocalExecutionRoots(), [root]);
  assert.equal(hub.hasLiveExecution("peer"), false);
  next.child.emit("exit");
  assert.deepEqual(root.mainToHost, []);

  const first = new FakeHostProcess();
  const second = new FakeHostProcess();
  hub.registerHost({ hostId: "first", windowId: 4, child: first });
  hub.registerHost({ hostId: "second", windowId: 5, child: second });
  const left = hub.bindLocalExecution("first", first, "env", root);
  const right = hub.bindLocalExecution("second", second, "env", root);
  assert.ok(left && right);
  assert.equal(left.root, root);
  assert.equal(right.root, root);
  assert.notEqual(left.routeId, right.routeId);
  const acquire = { type: SessionResidentMessageTypes.Acquire, requestId: "claim", ...TARGET, writeOnly: true };
  const routed = { type: "execution/route", routeId: right.routeId, message: acquire };
  root.hostPostMessage(acquire);
  root.hostPostMessage({ ...routed, message: { ...acquire, writeOnly: false } });
  assert.equal(hub.describeSession(SESSION), undefined);
  assert.deepEqual(root.mainToHost, []);
  root.hostPostMessage(routed);
  assert.equal(hub.describeSession(SESSION)?.ownerHostId, "second");
  assert.equal(hub.describeSession(SESSION)?.ownerWindowId, 5);
  assert.equal(hub.resolveExecutionHost({ workspacePath: WORKSPACE, targetTaskId: SESSION }), "second");

  // 修复原因（2026-12-27）：最后一扇窗的空闲证明只回收窗口 Host，不能把执行根重挂或一并回收。
  first.emit("exit");
  assert.deepEqual(root.mainToHost.at(-1), { type: "execution/retire", routeId: left.routeId });
  assert.equal(hub.detachHostWindowIfRetained(5, true, second)?.hostId, "second");
  assert.equal(hub.preferredDetachedHost(TARGET), "second");
  assert.equal(hub.beginHostIdleProbe("second", second), true);
  hub.setHostWorkPending("second", false);
  second.emit("exit");
  assert.deepEqual(root.mainToHost.at(-1), { type: "execution/retire", routeId: right.routeId });
  assert.equal(hub.getHostIdByWindowId(0), undefined);
  assert.equal(hub.rebindHostWindow("root", 6), false);
  assert.equal(hub.resolveExecutionHost(TARGET), undefined);
  assert.equal(hub.reserveStartupWarmup("root", root, TARGET), false);
  assert.equal(hub.beginHostIdleProbe("root", root), false);
  hub.setHostWorkPending("root", false);
  hub.unregisterHostById("root");
  assert.deepEqual(idleHosts, ["second"]);
  assert.equal(hub.findLocalExecutionRoot("env"), root);

  const reopened = new FakeHostProcess();
  hub.registerHost({ hostId: "reopened", windowId: 6, child: reopened });
  const fresh = hub.bindLocalExecution("reopened", reopened, "env", root);
  assert.ok(fresh);
  root.hostPostMessage(routed);
  assert.equal(hub.describeSession(SESSION), undefined);
  root.hostPostMessage({ ...routed, routeId: fresh.routeId });
  assert.equal(hub.describeSession(SESSION)?.ownerHostId, "reopened");
  // 修复原因（2026-12-27）：窗口启动中原根退出，按捕获的 child 绑定必须失败，不能改选窗口自己执行。
  const starting = new FakeHostProcess();
  hub.registerHost({ hostId: "starting", windowId: 7, child: starting });
  root.emit("exit");
  assert.throws(() => hub.bindLocalExecution("starting", starting, "env", root), /exited before binding/);
  assert.equal(hub.findLocalExecutionRoot("env"), undefined);
  assert.equal(hub.describeSession(SESSION), undefined);
  assert.equal(hub.hasLiveExecution("reopened"), false);
  assert.deepEqual(reopened.mainToHost, [{ type: "execution/lost", routeId: fresh.routeId }]);

  // C1-5：显式退出不是最后一窗摘除。沿真实的双 route 信封在各个交接边界冻结 Hub。
  for (const phase of ["acquire", "before", "lookup", "wake", "busy", "released"]) {
    let lookups = 0;
    const closing: SessionResidentHub = new SessionResidentHub({
      getRunOwnerHostId: () => {
        lookups++;
        if (phase === "acquire" || (phase === "lookup" && lookups === 2)) closing.freezeRegistryForShutdown();
        return undefined;
      },
      onRetainedHostRouted: () => {
        if (phase === "wake") closing.freezeRegistryForShutdown();
      },
    });
    const execution = new FakeHostProcess();
    closing.registerLocalExecutionRoot({ hostId: "root", child: execution, environment: "env" });
    const join = (hostId: string, windowId: number) => {
      const child = new FakeHostProcess();
      closing.registerHost({ hostId, windowId, child });
      const binding = closing.bindLocalExecution(hostId, child, "env", execution);
      assert.ok(binding);
      return {
        send: (message: unknown) => execution.hostPostMessage({ type: "execution/route", routeId: binding.routeId, message }),
        replies: () => execution.mainToHost.flatMap((raw) => {
          const control = residentExecutionControlSchema.parse(raw);
          return control.type === "execution/route" && control.routeId === binding.routeId ? [control.message] : [];
        }),
      };
    };
    const owner = join("owner", 1);
    const requester = join("requester", 2);
    owner.send(acquire);
    if (phase === "acquire") {
      const [reply] = owner.replies();
      assert.ok(reply?.type === SessionResidentMessageTypes.AcquireResult && !reply.ok);
      assert.equal(reply.code, "sessionResidentHostUnavailable");
      assert.equal(closing.describeSession(SESSION), undefined);
      continue;
    }
    const lease = closing.describeSession(SESSION)?.writeLeaseId;
    assert.ok(lease);
    assert.equal(closing.detachHostWindowIfRetained(1, true)?.hostId, "owner");
    const takeover = { type: SessionResidentMessageTypes.Takeover, ...TARGET, requestId: "handoff" };
    if (phase === "before") closing.freezeRegistryForShutdown();
    requester.send(takeover);
    assert.equal(lookups, phase === "before" ? 1 : 2, phase);
    const requests = owner.replies().filter((reply) => reply.type === SessionResidentMessageTypes.OwnerTakeoverRequest);
    if (phase === "busy" || phase === "released") {
      assert.equal(requests.length, 1);
      const request = requests[0];
      assert.ok(request);
      assert.equal(request.writeLeaseId, lease);
      closing.freezeRegistryForShutdown();
      requester.send(takeover);
      assert.deepEqual(requester.replies(), [], "重投不能抢先结算已经发出的握手");
      const ack = {
        type: SessionResidentMessageTypes.OwnerTakeoverResult, requestId: request.requestId,
        ...(phase === "busy" ? { ok: false, code: "sessionResidentOwnerBusy", error: "busy" } : { ok: true }),
      };
      owner.send(ack);
      owner.send(ack);
    } else {
      assert.equal(requests.length, 0, phase);
    }
    const replies = requester.replies();
    assert.equal(replies.length, 1, phase);
    const [reply] = replies;
    assert.ok(reply?.type === SessionResidentMessageTypes.TakeoverResult && !reply.ok, phase);
    assert.equal(reply.requestId, takeover.requestId);
    if (phase === "busy") {
      assert.equal(reply.code, "sessionResidentOwnerBusy");
      assert.equal(reply.error, "busy");
    } else if (phase === "released") {
      assert.equal(reply.code, "sessionResidentOwnerUnavailable");
    } else {
      assert.equal(reply.code, "sessionResidentHostUnavailable");
    }
    if (phase === "released") assert.equal(closing.describeSession(SESSION), undefined);
    else assert.equal(closing.describeSession(SESSION)?.writeLeaseId, lease, phase);
  }
});

test("disconnect after internal open rejects the first read and cannot replay its late result", async () => {
  const agent = createFakeAgent();
  const bridge = createSessionResidentBridge({ postMessage: () => assert.fail("read acquired a lease"), getAgentService: () => agent.base });
  const entered = Promise.withResolvers<void>();
  const read = Promise.withResolvers<null>();
  let reads = 0;
  agent.base.getStorageStartupState = async () => {
    reads++;
    entered.resolve();
    return read.promise;
  };
  const server = createResidentExecutionServer({ agent: agent.base, bridge, probe: async () => true,
    run: (_agent, request) => request() });
  const [up, down] = createQueuePair();
  const rpc = new ChannelClient(up);
  const publisher = new ChannelServer(down, "execution", 1000, true);
  publisher.registerChannel("execution", server.channel);
  publisher.ready();
  const failures: unknown[] = [];
  const opened = Promise.withResolvers<void>();
  const raw = rpc.getChannel<IChannel>("execution");
  const client = createResidentExecutionClient({
    call: (command, arg) => {
      const call = raw.call(command, arg);
      if (command === "$open") void call.then(() => opened.resolve(), () => opened.resolve());
      return call;
    },
    listen: (event, arg) => raw.listen(event, arg),
  }, (error) => failures.push(error));
  const internal = client.open(agent.base, "desktop-continuous", "internal");
  try {
    const first = internal.service.getStorageStartupState({ workspacePath: WORKSPACE });
    await Promise.race([entered.promise, first.then(() => assert.fail("read completed before release"))]);
    // 与场景一致：$open 回执先到，随后才断开首个只读请求。
    await opened.promise;
    assert.equal(server.hasPendingWork(), true);
    rpc.dispose();
    await assert.rejects(first);
    read.resolve(null);
    await server.dispose();
    assert.equal(reads, 1);
    assert.deepEqual(failures, []);
    assert.deepEqual(agent.calls, []);
  } finally {
    read.resolve(null);
    rpc.dispose();
    publisher.dispose();
    bridge.dispose();
  }
});

test("last window keeps the original approval in flight; reattachment does not resend it", async () => {
  const hub = new SessionResidentHub();
  const root = new FakeHostProcess();
  const window = new FakeHostProcess();
  hub.registerLocalExecutionRoot({ hostId: "root", child: root, environment: "env" });
  hub.registerHost({ hostId: "surface", child: window, windowId: 1 });
  const route = hub.bindLocalExecution("surface", window, "env", root)!;
  const agent = createFakeAgent();
  const bridge = createSessionResidentBridge({
    getAgentService: () => agent.base,
    postMessage: (message) => root.hostPostMessage({ type: "execution/route", routeId: route.routeId, message }),
  });
  root.setHostHandler((raw) => {
    const control = residentExecutionControlSchema.parse(raw);
    return control.type === "execution/route" && control.routeId === route.routeId && bridge.handleMessage(control.message);
  });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const send = agent.base.sendConversationCommandV4;
  agent.base.sendConversationCommandV4 = async (params) => {
    const ack = await send(params);
    entered.resolve();
    await release.promise;
    return ack;
  };
  const proof = Promise.withResolvers<boolean>();
  const server = createResidentExecutionServer({ agent: agent.base, bridge, probe: () => proof.promise,
    run: (_agent, request) => request() });
  const client = createResidentExecutionClient({
    call: (command, arg) => server.channel.call("test", command, structuredClone(arg)),
    listen: (event, arg) => server.channel.listen("test", event, structuredClone(arg)),
  }, (error) => assert.fail(String(error)));
  const internal = client.open(agent.base, "desktop-continuous", "internal");
  const page = client.open(agent.base, "desktop-continuous", "desktop");
  const approval = page.service.sendConversationCommandV4({
    workspacePath: WORKSPACE,
    envelope: { workspace: { workspacePath: WORKSPACE }, sessionId: SESSION, commandId: "approve-once",
      clientId: "client", type: "resolveInteraction", issuedAt: 1,
      payload: { interactionId: "permission", answer: { action: "accept" } } },
  });
  await Promise.race([entered.promise, approval.then(() => assert.fail("approval did not reach the original Agent"))]);
  const lease = hub.describeSession(SESSION)?.writeLeaseId;
  assert.ok(lease);
  assert.equal(hub.detachHostWindowIfRetained(1, true, window)?.hostId, "surface");
  await page.dispose();
  assert.equal(server.hasPendingWork(), true);
  assert.equal(await client.probe(), false);
  assert.equal(hub.rebindHostWindow("surface", 2), true);
  assert.equal(hub.findLocalExecutionRoot("env"), root);
  assert.equal(hub.describeSession(SESSION)?.writeLeaseId, lease);
  release.resolve();
  assert.equal((await approval).commandId, "approve-once");
  assert.equal(agent.calls.filter(({ method }) => method === "sendConversationCommandV4").length, 1);
  assert.equal(server.hasPendingWork(), false);
  // 修复原因（2026-12-28）：只在探测末尾数在途会漏掉已经进出的一次只读请求。
  const stale = client.probe();
  await internal.service.getStorageStartupState({ workspacePath: WORKSPACE });
  proof.resolve(true);
  assert.equal(await stale, false);
  assert.equal(await client.probe(), true);
  await internal.dispose();
  await server.dispose();
  bridge.dispose();
});

test("a real child exit releases its environment without erasing a replacement during lost delivery", async (t) => {
  const hub = new SessionResidentHub();
  // 只用 Node 子进程提供真实 exit；消息适配器不启动 Electron、CLI 或业务存储。
  const root = Object.assign(spawn(process.execPath, ["-e", "process.stdin.resume()"], {
    stdio: ["pipe", "ignore", "ignore"], windowsHide: true,
  }), { postMessage: (_message: unknown) => {} });
  t.after(() => { if (root.exitCode === null && root.signalCode === null) root.kill(); });
  hub.registerLocalExecutionRoot({ hostId: "root", child: root, environment: "env" });
  const exited = once(root, "exit");
  const old = new FakeHostProcess();
  const next = new FakeHostProcess();
  const replacement = new FakeHostProcess();
  const registration = { hostId: "root", child: next, environment: "env" };
  hub.registerHost({ hostId: "surface", child: old, windowId: 1 });
  hub.bindLocalExecution("surface", old, "env", root);
  old.setHostHandler(() => {
    old.emit("exit");
    hub.registerLocalExecutionRoot(registration);
    hub.registerHost({ hostId: "surface", child: replacement, windowId: 1 });
    const fresh = hub.bindLocalExecution("surface", replacement, "env", next)!;
    next.hostPostMessage({ type: "execution/route", routeId: fresh.routeId, message: {
      type: SessionResidentMessageTypes.Acquire, requestId: "fresh", ...TARGET, writeOnly: true,
    } });
    return true;
  });
  hub.unregisterHostById("root");
  assert.throws(() => hub.registerLocalExecutionRoot(registration), /Duplicate/);
  root.stdin.end();
  assert.equal(hub.findLocalExecutionRoot("env"), root);
  assert.deepEqual(await exited, [0, null]);
  assert.equal(hub.findLocalExecutionRoot("env"), next);
  assert.equal(hub.getHostProcess("surface"), replacement);
  assert.equal(hub.describeSession(SESSION)?.ownerHostId, "surface");
});

test("live windows initialize and create through one execution Agent, without sharing write grants", async () => {
  const retired: string[] = [];
  const hub = new SessionResidentHub({ onRetainedHostIdle: (id) => retired.push(id) });
  const a = createHostNode(hub, "A", 1);
  const b = createHostNode(hub, "B", 2);
  const c = createHostNode(hub, "C", 3);
  assert.equal(hub.bindLocalExecution("A", a.child, "env"), undefined);
  assert.equal(hub.bindLocalExecution("C", c.child, "different"), undefined);
  const route = hub.bindLocalExecution("B", b.child, "env")!;
  assert.equal(route.root, a.child);
  // 客户端只持有私有 Agent channel；主进程只能从原执行进程接受该路由代的租约请求。
  const relay = createSessionResidentBridge({
    getAgentService: () => a.agent.base,
    postMessage: (message) => a.child.hostPostMessage({ type: "execution/route", routeId: route.routeId, message }),
  });
  a.child.setHostHandler((message) => {
    const routed = message as { routeId?: string; message?: unknown };
    return routed.routeId === route.routeId ? relay.handleMessage(routed.message) : a.bridge.handleMessage(message);
  });
  const forged = { type: SessionResidentMessageTypes.Acquire, requestId: "forged", ...TARGET, options: {} };
  b.child.hostPostMessage(forged);
  c.child.hostPostMessage({ type: "execution/route", routeId: route.routeId, message: forged });
  assert.equal(hub.describeSession(SESSION), undefined);
  let idle = false;
  const server = createResidentExecutionServer({
    agent: a.agent.base, bridge: relay, probe: async () => idle,
    run: (_agent, request) => request(),
  });
  const channel: IChannel = {
    call: (command, arg) => server.channel.call("test", command, structuredClone(arg)),
    listen: (event, arg) => server.channel.listen("test", event, structuredClone(arg)),
  };
  const client = createResidentExecutionClient(channel, () => {});
  const internal = client.open(b.agent.base, "desktop-continuous", "internal");
  const port = client.open(b.agent.base, "desktop-continuous", "desktop");
  await Promise.all([a.wrapped.initialize(TARGET), port.service.initialize(TARGET)]);
  const create = (sessionId: string) => ({ ...TARGET, sessionId }) as Parameters<IZCodeAgentService["createSession"]>[0];
  await Promise.all([a.wrapped.createSession(create(SESSION)), port.service.createSession(create("second"))]);
  assert.equal(a.agent.calls.filter(({ method }) => method === "initialize").length, 2);
  assert.equal(a.agent.calls.filter(({ method }) => method === "createSession").length, 2);
  assert.equal(b.agent.calls.length, 0);
  assert.equal(hub.describeSession(SESSION)?.ownerHostId, "A");
  assert.equal(hub.describeSession("second")?.ownerHostId, "B");
  const frames: string[] = [];
  const listener = port.service.onDynamicConversationFrame({ workspacePath: WORKSPACE })((frame) => {
    frames.push(frame.subscriptionId);
  });
  const readonly = await port.service.subscribeConversationV4(TARGET);
  assert.equal(await port.service.getSessionAccess!(TARGET), "readonly");
  a.agent.emitFrame(WORKSPACE, makeWireFrame(readonly.ack.subscriptionId));
  assert.deepEqual(frames, [readonly.ack.subscriptionId], "same raw emitter and Hub must deliver exactly once");
  listener.dispose();
  await assert.rejects(port.service.createSession(create(SESSION)));
  // 修复原因（2026-12-28）：Hook/MCP 授信走 desktop/internal 白名单，桌面连接可转交共享执行 Agent；
  // 观察者连接仍不得调用管理工作面，也不能把只读观察当作本地管理进程。
  const observer = client.open(b.agent.base, "web-remote-replayable", "observer");
  await assert.rejects(channel.call("setWorkspaceMcpTrust", { id: 3, args: [{}] }));
  await observer.dispose();
  await channel.call("setWorkspaceMcpTrust", { id: 2, args: [{}] });
  assert.equal(a.agent.calls.filter(({ method }) => method === "setWorkspaceMcpTrust").length, 1);
  const release = { directory: WORKSPACE };
  await assert.rejects(channel.call("releaseSessionsUnderDirectory", { id: 2, args: [release] }));
  await internal.service.releaseSessionsUnderDirectory!(release);
  assert.equal(a.agent.calls.filter(({ method }) => method === "releaseSessionsUnderDirectory").length, 1);
  assert.equal(b.agent.calls.length, 0);
  await assert.rejects(port.service.initialize({ ...TARGET, remoteSessionId: "remote" }));
  hub.detachHostWindowIfRetained(1, true, a.child);
  assert.equal(hub.beginHostIdleProbe("A", a.child), false);
  await port.service.createSession(create("third"));
  await port.dispose();
  await assert.rejects(port.service.createSession(create("late")));
  assert.equal(hub.describeSession("late"), undefined);
  assert.equal(await client.probe(), false);
  idle = true;
  assert.equal(await client.probe(), true);
  await server.dispose();
  relay.dispose();
  b.child.emit("exit");
  assert.deepEqual(retired, ["A"]);
  assert.equal(hub.beginHostIdleProbe("A", a.child), true);
});

// R14：Main 按原 child 撤探测 → 占用两端直到回投退出 → 真实 exit 只结算原关联。
// Host 的业务回执与处理者收尾是两件事，不能因任一先完成就采信空闲证明。
const realtimeStop = {
  type: "stop_generation" as const, taskId: SESSION, runId: "run", workspaceKey: WORKSPACE, workspacePath: WORKSPACE,
};

test("realtime routes pin the original children through delivery, reply and owner exit", () => {
  const owner = new FakeHostProcess();
  const sender = new FakeHostProcess();
  const target = { taskId: SESSION, workspaceKey: WORKSPACE, workspacePath: WORKSPACE, runId: "run", traceId: "run" };
  const prepared: unknown[] = [];
  let draining = false;
  let recoverable = false;
  const bus = new TaskRealtimeBus({
    logger: { info() {}, warn() {} },
    getResidentSession: () => ({
      ...TARGET, ownerHostId: "other", ownerWindowId: 3, ownerWindowDetached: false,
      recoverable, writeLeaseId: "generation", acquiredAt: 1, readonlyLeaseIds: [],
    }),
    beforeHostWork: (id, child) => {
      prepared.push([id, child]);
      return !draining;
    },
  });
  type Child = Parameters<TaskRealtimeBus["registerHost"]>[0]["child"];
  const register = (hostId: string, windowId: number, child: FakeHostProcess) => {
    const physical = child as unknown as Child;
    bus.registerHost({ hostId, windowId, child: physical, workspaceKeys: [WORKSPACE] });
    return physical;
  };
  const a = register("owner", 1, owner);
  const b = register("sender", 2, sender);
  const acquire = (child: FakeHostProcess, leaseRequestId: string) => child.hostPostMessage({
    type: HostResponseTypes.TaskRunLeaseAcquire, request: { ...target, leaseRequestId },
  });
  acquire(owner, "live");
  assert.equal(bus.getRunOwnerHostId(WORKSPACE, SESSION), undefined);
  recoverable = true;
  acquire(owner, "recovered");
  assert.equal(bus.hasPendingWork("owner", a), true);
  assert.equal(bus.hasPendingWork("owner", b), false);
  draining = true;
  acquire(sender, "blocked");
  assert.deepEqual(sender.mainToHost.pop(), {
    type: HostMessageTypes.TaskRunLeaseResult,
    result: { leaseRequestId: "blocked", acquired: false, ownerHostId: "owner", reason: "owned_by_other_host" },
  });
  draining = false;
  prepared.length = 0;
  const stop = () => sender.hostPostMessage({
    type: HostResponseTypes.TaskOwnerCommandRequest, command: { ...realtimeStop, commandRequestId: "original" },
  });
  stop();
  stop();
  assert.deepEqual(prepared, [["sender", b], ["owner", a]]);
  assert.equal(sender.mainToHost.length, 0);
  owner.hostPostMessage({ type: HostResponseTypes.TaskRunLeaseRelease, target });
  assert.equal(bus.hasPendingWork("owner", a), true);
  assert.equal(bus.hasPendingWork("sender", b), true);
  let busyDuringReply = false;
  sender.setHostHandler(() => (busyDuringReply = bus.hasPendingWork("sender", b)));
  owner.emit("exit");
  assert.equal(busyDuringReply, true);
  assert.equal(bus.hasPendingWork("sender", b), false);
  const replacement = new FakeHostProcess();
  register("owner", 1, replacement);
  const delivery = owner.mainToHost.at(-1) as { command: { commandRequestId: string } };
  replacement.hostPostMessage({
    type: HostResponseTypes.TaskOwnerCommandResult,
    result: { commandRequestId: delivery.command.commandRequestId, success: true },
  });
  assert.equal(sender.mainToHost.length, 1);
  assert.deepEqual((sender.mainToHost[0] as { result: unknown }).result, {
    commandRequestId: "original", success: false, code: "OWNER_COMMAND_FAILED", error: "Host exited; outcome unknown.",
  });
  let observing = false;
  sender.setHostHandler(() => (observing = bus.hasPendingWork("sender", b)));
  replacement.hostPostMessage({ type: HostResponseTypes.TaskRealtimePublish, event: {
    type: "task_snapshot_invalidated", workspacePath: WORKSPACE, workspaceKey: WORKSPACE,
    taskId: SESSION, traceId: "run", createdAt: 1, eventId: "changed", reason: "task_status_changed",
  } });
  assert.equal(observing, true);
  assert.equal(bus.hasPendingWork("sender", b), false);
});

test("only one owner handler runs; an early reply cannot retire its asynchronous cleanup", async () => {
  const parentPort = new FakeParentPort();
  const bridge = createTaskRealtimeBridge({ hostId: "owner", parentPort });
  const deliver = (commandRequestId: string) => parentPort.deliver({
    type: HostMessageTypes.TaskOwnerCommandDeliver, command: { ...realtimeStop, commandRequestId, requesterHostId: "sender" },
  });
  let calls = 0;
  const failing = bridge.onDidReceiveOwnerCommand(async () => { calls++; throw new Error("failed"); });
  const second = bridge.onDidReceiveOwnerCommand(() => { calls++; });
  deliver("ambiguous");
  assert.equal(calls, 0);
  second.dispose();
  deliver("rejected");
  deliver("rejected");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.equal(bridge.hasPendingWork(), false);
  assert.deepEqual(parentPort.replies.map((reply) => {
    const { result } = reply as { result: { commandRequestId: string; success: boolean } };
    return [result.commandRequestId, result.success];
  }), [["ambiguous", false], ["rejected", false]]);
  failing.dispose();
  let finish!: () => void;
  const cleanup = new Promise<void>((resolve) => { finish = resolve; });
  bridge.onDidReceiveOwnerCommand(async ({ commandRequestId }) => {
    bridge.publishOwnerCommandResult({ commandRequestId, success: true });
    await cleanup;
    throw new Error("late rejection");
  });
  deliver("early");
  deliver("early"); // 原处理者还在收尾；重复投递不能再次执行，也不能发第二条 ACK。
  assert.equal(bridge.hasPendingWork(), true);
  finish();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(bridge.hasPendingWork(), false);
  assert.equal(parentPort.replies.length, 3);
  assert.deepEqual(parentPort.replies.at(-1), {
    type: HostResponseTypes.TaskOwnerCommandResult, result: { commandRequestId: "early", success: true },
  });
  const request = bridge.requestOwnerCommand(realtimeStop);
  assert.equal(bridge.hasPendingWork(), true);
  bridge.dispose();
  await assert.rejects(request, /disposed/);
  assert.equal(parentPort.listenerCount("message"), 0);
  assert.equal(bridge.hasPendingWork(), false);
});

test("message delivery keeps the original request across retries and target exit", () => {
  const bus = new TaskRealtimeBus({ logger: { info() {}, warn() {} } });
  const register = (hostId: string, windowId: number) => {
    const child = new FakeHostProcess();
    bus.registerHost({
      hostId, windowId, workspaceKeys: [WORKSPACE],
      child: child as unknown as Parameters<TaskRealtimeBus["registerHost"]>[0]["child"],
    });
    return child;
  };
  const sender = register("sender", 1);
  const target = register("target", 2);
  const request = {
    requestId: "request", messageId: "message", fromSessionId: SESSION,
    toSessionId: "session-2", createdAt: "2026-01-01T00:00:00Z", content: "hello",
  };
  const send = () => sender.hostPostMessage({ type: HostResponseTypes.SessionMessageSendRequested, request });
  const reply = (requestId: string, messageId = request.messageId) => target.hostPostMessage({
    type: HostResponseTypes.SessionMessageDeliverResult,
    result: { requestId, messageId, sessionId: SESSION, status: "success" },
  });
  target.hostPostMessage({ type: HostResponseTypes.SessionRouteAnnounce, route: { sessionId: request.toSessionId } });
  send();
  send();
  assert.equal(target.mainToHost.length, 1);
  const route = (target.mainToHost[0] as { request: typeof request }).request;
  assert.notEqual(route.requestId, request.requestId);
  reply(route.requestId, "wrong-message");
  assert.equal(sender.mainToHost.length, 0);
  reply(route.requestId);
  assert.deepEqual(sender.mainToHost[0], {
    type: HostMessageTypes.SessionMessageDeliveryResult,
    result: { requestId: request.requestId, messageId: request.messageId, sessionId: SESSION, status: "success" },
  });
  send();
  reply(route.requestId);
  assert.equal(sender.mainToHost.length, 1);
  target.emit("exit");
  const failure = sender.mainToHost[1] as { result: { requestId: string; status: string } };
  assert.equal(failure.result.status, "failed");
  assert.equal(failure.result.requestId, request.requestId);
  sender.emit("exit");
});

test("lease acquire rollback and terminal flush preserve reentrant lease ownership", () => {
  const register = (bus: TaskRealtimeBus, hostId: string) => {
    const child = new FakeHostProcess();
    bus.registerHost({
      hostId, windowId: 1, workspaceKeys: [WORKSPACE],
      child: child as unknown as Parameters<TaskRealtimeBus["registerHost"]>[0]["child"],
    });
    return child;
  };
  const request = {
    workspacePath: WORKSPACE,
    workspaceKey: WORKSPACE,
    taskId: "lease-rollback",
    runId: "run-rollback",
    traceId: "run-rollback",
    leaseRequestId: "lease-rollback-request",
  };

  const failedBus = new TaskRealtimeBus({ logger: { info() {}, warn() {} } });
  const failedChild = register(failedBus, "failed");
  let attempts = 0;
  failedChild.postMessage = () => { attempts++; throw new Error("closed"); };
  failedChild.hostPostMessage({
    type: HostResponseTypes.TaskRunLeaseAcquire,
    request,
  });
  // 无效信封在共享校验处就会被丢弃，不能把没进入过回投误认成撤销成功。
  assert.equal(attempts, 1);
  assert.equal(failedBus.getRunOwnerHostId(WORKSPACE, request.taskId), undefined);

  const retainedBus = new TaskRealtimeBus({ logger: { info() {}, warn() {} } });
  const retainedChild = register(retainedBus, "retained");
  retainedChild.hostPostMessage({
    type: HostResponseTypes.TaskRunLeaseAcquire,
    request,
  });
  retainedChild.postMessage = () => { throw new Error("closed"); };
  retainedChild.hostPostMessage({
    type: HostResponseTypes.TaskRunLeaseAcquire,
    request: { ...request, leaseRequestId: "lease-reentrant-request" },
  });
  assert.equal(retainedBus.getRunOwnerHostId(WORKSPACE, request.taskId), "retained");

  const terminalBus = new TaskRealtimeBus({ logger: { info() {}, warn() {} } });
  const terminalChild = register(terminalBus, "terminal");
  const terminalTarget = {
    workspacePath: WORKSPACE,
    workspaceKey: WORKSPACE,
    taskId: "terminal-reentry",
    runId: "run-terminal",
    traceId: "run-terminal",
  };
  let initialResult = false;
  let reentered = false;
  terminalChild.setHostHandler((raw) => {
    const type = (raw as { type?: unknown }).type;
    if (type === HostMessageTypes.TaskRunLeaseResult && !initialResult) {
      initialResult = true;
      terminalChild.hostPostMessage({
        type: HostResponseTypes.TaskStreamOpPublish,
        target: terminalTarget,
        op: {
          kind: "stream_event",
          event: { type: "task_complete", taskId: terminalTarget.taskId, traceId: terminalTarget.traceId, content: "done" },
        },
      });
    } else if (type === HostMessageTypes.TaskRealtimeDeliver && !reentered) {
      reentered = true;
      terminalChild.hostPostMessage({
        type: HostResponseTypes.TaskRunLeaseAcquire,
        request: { ...terminalTarget, leaseRequestId: "lease-terminal-reentrant" },
      });
    }
    return true;
  });
  terminalChild.hostPostMessage({
    type: HostResponseTypes.TaskRunLeaseAcquire,
    request: { ...terminalTarget, leaseRequestId: "lease-terminal" },
  });
  assert.equal(reentered, true);
  assert.equal(terminalBus.getRunOwnerHostId(WORKSPACE, terminalTarget.taskId), "terminal");
  assert.equal(terminalBus.collectMemoryDiagnostics().streamBatches, 0);
  terminalChild.hostPostMessage({ type: HostResponseTypes.TaskRunLeaseRelease, target: terminalTarget });
  assert.equal(terminalBus.getRunOwnerHostId(WORKSPACE, terminalTarget.taskId), undefined);
});

test("mirror gaps use UTF-8 bytes, survive a broken peer and follow workspace re-entry", () => {
  const bus = new TaskRealtimeBus({ logger: { info() {}, warn() {} } });
  const register = (hostId: string, windowId: number) => {
    const child = new FakeHostProcess();
    bus.registerHost({
      hostId, windowId, workspaceKeys: [WORKSPACE],
      child: child as unknown as Parameters<TaskRealtimeBus["registerHost"]>[0]["child"],
    });
    return child;
  };
  const owner = register("owner", 1);
  register("broken", 2).setHostHandler(() => { throw new Error("closed"); });
  const viewer = register("viewer", 3);
  const target = { workspacePath: WORKSPACE, workspaceKey: WORKSPACE, taskId: SESSION, runId: "r", traceId: "r" };
  owner.hostPostMessage({ type: HostResponseTypes.TaskRunLeaseAcquire, request: { ...target, leaseRequestId: "lease" } });
  const publish = (type: string, content: string) => owner.hostPostMessage({
    type: HostResponseTypes.TaskStreamOpPublish,
    target,
    op: { kind: "stream_event", event: { type, taskId: SESSION, traceId: "r", content } },
  });
  publish("agent_message_chunk", "汉".repeat(180_000));
  publish("permission_request", "confirm");
  const gap = (child: FakeHostProcess) => {
    const { event } = child.mainToHost.at(-1) as { event: { reason: string; streamWatermark: { opSeq: number } } };
    assert.equal(event.reason, "stream_mirror_gap");
    assert.ok(event.streamWatermark.opSeq >= 2);
  };
  gap(viewer);
  bus.updateHostWorkspaceKeys("viewer", []);
  bus.updateHostWorkspaceKeys("viewer", [WORKSPACE]);
  assert.equal(viewer.mainToHost.length, 2);
  viewer.emit("exit");
  gap(register("viewer", 4));
  publish("agent_message_chunk", "last");
  owner.hostPostMessage({ type: HostResponseTypes.TaskRunLeaseRelease, target });
  assert.equal(bus.getRunOwnerHostId(WORKSPACE, SESSION), undefined);
  assert.equal(bus.collectMemoryDiagnostics().streamBatches, 0);
});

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

function makeWireFrame(subscriptionId: string, logicalFrameOrdinal = 1) {
  return {
    wireVersion: V4_WIRE_PROTOCOL_VERSION,
    kind: "complete" as const,
    deliveryKind: "online" as const,
    logicalFrameId: `frame-${subscriptionId}-${logicalFrameOrdinal}`,
    logicalFrameOrdinal,
    topic: `conversation/${SESSION}`,
    subscriptionId,
    frame: { stub: true },
  };
}

test("sessionResident protocol schema validates acquire and frame envelopes", async () => {
  const shared = await import("@zcode/shared");
  const v4 = await import("@zcode/shared/zcode-protocol-v4");
  const accepts = (message: unknown) => sessionResidentMessageSchema.safeParse(message).success;
  const acquire = {
    type: SessionResidentMessageTypes.Acquire,
    requestId: "r1",
    sessionId: SESSION,
    workspacePath: WORKSPACE,
  };
  assert.deepEqual(sessionResidentMessageSchema.parse(acquire), { ...acquire, options: {} });
  assert.equal(accepts({ ...acquire, unexpected: true }), false);
  // 修复原因（2026-12-27）：私有路由也要校验内层信封，不能只凭消息类型放过缺失的请求号或租约。
  const route = { type: "execution/route", routeId: "route", message: acquire };
  assert.deepEqual(residentExecutionControlSchema.parse(route), { ...route, message: { ...acquire, options: {} } });
  for (const message of [
    { type: SessionResidentMessageTypes.Acquire, ...TARGET },
    { type: SessionResidentMessageTypes.Release, requestId: "release" },
    { ...acquire, unexpected: true },
    route,
  ]) assert.equal(residentExecutionControlSchema.safeParse({ ...route, message }).success, false);
  assert.equal(residentExecutionControlSchema.safeParse({ ...route, routeId: "route " }).success, false);
  const options = {
    clientMode: "web-remote-replayable", workflowRunDeltas: true, pluginDiscoveryUi: false, historyFirst: true,
  };
  assert.equal(accepts({ ...acquire, options }), true);
  assert.equal(accepts({ ...acquire, options: { workspaceHookReviewUi: true } }), false);
  const childOf = { parentSessionId: "parent", parentWriteLeaseId: "generation", kind: "fork" };
  const bind = { ...acquire, childOf, writeOnly: true };
  assert.equal(accepts(bind), true);
  assert.equal(accepts({ ...bind, options: {}, childOf: { ...childOf, kind: "selection_side_chat" } }), true);
  for (const invalid of [
    { ...acquire, childOf }, { ...acquire, writeOnly: false }, { ...bind, options },
    { ...bind, sessionId: "parent" }, { ...bind, childOf: { ...childOf, parentWriteLeaseId: " generation" } },
    { ...bind, childOf: { ...childOf, leaseId: "reader" } },
  ]) assert.equal(accepts(invalid), false);

  const grant = { type: SessionResidentMessageTypes.AcquireResult, requestId: "r1", ok: true, ownerHostId: "h" };
  const ack = { subscriptionId: "sub", mode: "snapshot", logEpoch: "epoch" };
  const reader = { ...grant, mode: "readonly", leaseId: "reader", result: { ack } };
  assert.equal(accepts({ ...grant, mode: "owner" }), true); // 旧 owner 信封可缺省写租约。
  assert.equal(accepts(reader), true);
  assert.equal(accepts({ ...reader, writeLeaseId: "generation" }), false);
  assert.equal(accepts({ ...reader, result: { ack: { ...ack, subscriptionId: " sub" } } }), false);
  const local = { type: SessionResidentMessageTypes.ReadResult, requestId: "r2", ok: true, route: "local" };
  assert.equal(accepts(local), true);
  assert.equal(accepts({ ...local, result: null }), false);
  assert.equal(accepts({ ...local, route: "remote", result: null }), true);

  const command = {
    clientId: "client", commandId: "cmd", issuedAt: 1, sessionId: SESSION, payload: {},
    type: "createSelectionSideSession", residentChildBindingId: "binding",
  };
  assert.equal(v4.parseCommandEnvelope(command).ok, true);
  assert.equal(v4.commandEnvelopeSchema.safeParse({ ...command, type: "compact" }).success, false);
  assert.equal(v4.commandEnvelopeSchema.safeParse({ ...command, sessionId: null }).success, false);

  // 修复原因（2026-12-27）：只有明确改发侧聊的编辑可携带关联号；原命令、行目标和 CAS 均不能被替换。
  const target = { rowId: 2, entityId: "user-input" };
  const edit = {
    ...command, type: "editUserQuery", baseRevision: 7, baseLogEpoch: "epoch",
    payload: { target, newText: "/btw follow up", replacementKind: "createSelectionSideSession" },
  };
  assert.deepEqual(v4.parseCommandEnvelope(edit), { ok: true, envelope: edit });
  assert.equal(v4.parseCommandEnvelope({ ...edit, sessionId: null }).ok, false);
  assert.equal(v4.parseCommandEnvelope({ ...edit, baseRevision: undefined }).ok, false);
  assert.equal(v4.parseCommandEnvelope({ ...edit, baseLogEpoch: undefined }).ok, false);
  assert.equal(v4.parseCommandEnvelope({ ...edit, payload: { ...edit.payload, target: { rowId: 2 } } }).ok, false);
  for (const payload of [
    { target, newText: "ordinary edit" },
    { target, newText: edit.payload.newText },
    { target, newText: edit.payload.newText, replacementKind: "sendText" },
    { target, newText: "/goal follow up", replacementKind: "sendGoalCommand" },
  ]) {
    // 先确认编辑本身有效，避免用缺少目标或 CAS 的请求误证关联号被拒绝。
    assert.equal(v4.parseCommandEnvelope({ ...edit, payload, residentChildBindingId: undefined }).ok, true);
    assert.equal(v4.parseCommandEnvelope({ ...edit, payload }).ok, false);
  }
  assert.equal(v4.commandEnvelopeSchema.safeParse({ ...edit, type: "retryTurn" }).success, false);
  assert.equal(v4.commandEnvelopeSchema.safeParse({
    ...edit, payload: { ...edit.payload, replacementKind: "createSelectionSideSession " },
  }).success, false);
  assert.equal(shared.zcodeRuntimeCapabilitiesSchema.parse({}).sessionChildBinding, undefined);
  assert.equal(shared.zcodeRuntimeCapabilitiesSchema.parse({ sessionChildBinding: true }).sessionChildBinding, true);
  assert.equal(shared.sessionBindChildResultSchema.safeParse({ bound: true, released: true }).success, false);
  const probe = { type: HostMessageTypes.ProbeHostIdle, requestId: "probe" };
  assert.equal(shared.hostIncomingMessageSchema.safeParse(probe).success, true);
  assert.equal(shared.hostIncomingMessageSchema.safeParse({ ...probe, idle: true }).success, false);
  const idle = { type: HostResponseTypes.HostIdleResult, requestId: "probe", idle: false };
  assert.equal(shared.hostResponseMessageSchema.safeParse(idle).success, true);
  assert.equal(shared.hostResponseMessageSchema.safeParse({ ...idle, requestId: "probe " }).success, false);
  assert.equal(shared.workspaceCheckIdleParamsSchema.safeParse({ sessionId: SESSION }).success, false);
  assert.equal(shared.sessionReleaseIdleResultSchema.safeParse({ released: true, idle: true }).success, false);
  const dispatch = { type: HostResponseTypes.CronRunResult, runId: "run", dispatchId: "attempt", ok: true };
  assert.equal(shared.hostResponseMessageSchema.safeParse({ ...dispatch, sessionId: SESSION }).success, true);
  assert.equal(shared.hostResponseMessageSchema.safeParse({ ...dispatch, dispatchId: "attempt " }).success, false);
  assert.equal(shared.hostResponseMessageSchema.safeParse({ ...dispatch, failureKind: "transient" }).success, false);
  assert.equal(shared.hostResponseMessageSchema.safeParse({ ...dispatch, ok: false, error: "unknown" }).success, true);
  const resync = { subscriptionId: "sub", base: { logEpoch: "epoch", seq: 0 } };
  assert.equal(v4.conversationResyncParamsSchema.safeParse(resync).success, true);
  assert.equal(v4.conversationResyncParamsSchema.safeParse({ ...resync, subscriptionId: "sub " }).success, false);
  assert.equal(accepts({ ...acquire, options: { base: { ...resync.base, seq: -1 } } }), false);

  const cacheObservation = {
    providerId: "p", modelId: "m", fingerprint: "prefix", fingerprintChanged: true,
    coldSinceLastTurn: true, expectedCacheableTokens: 1, stableSystemTokens: 1, toolTokens: 0,
    prefixMessageTokens: 0, toolCount: 0, prefixMessageCount: 0, providerReportedCache: true,
    cacheWriteTokens: 1, cacheMiss: false,
  };
  const usage = (diagnostics: object) => v4.sessionUsageStateSchema.safeParse({
    contextWindow: { usedTokens: 2, maxTokens: 10, autoCompactThresholdTokens: null, ...diagnostics },
    cumulative: { inputTokens: 2, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 1 },
  }).success;
  const cache = { inputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 1, hitRate: 0 };
  assert.equal(usage({ cache }), true);
  assert.equal(usage({ cacheObservation }), true);
  // 单侧缺测不能靠聚合补零；显式读零才与同请求聚合相符。
  assert.equal(usage({ cache, cacheObservation }), false);
  assert.equal(usage({ cache, cacheObservation: { ...cacheObservation, cacheReadTokens: 0 } }), true);
});

test("first window owns session; second window gets readonly lease and receives raw v4 frames", async () => {
  const hub = new SessionResidentHub();
  const hostA = createHostNode(hub, "host-a", 101);
  const hostB = createHostNode(hub, "host-b", 202);

  // 访问查询既不能触发首次 acquire，也不能把尚未订阅的窗口当成 owner。
  assert.equal(await hostA.wrapped.getSessionAccess?.(TARGET), "unavailable");
  assert.equal(hub.describeSession(SESSION), undefined);
  const ackA = await hostA.wrapped.subscribeConversationV4(
    trustedSubscribeParams(SESSION, "conn-a") as never,
  );
  assert.equal(await hostA.wrapped.getSessionAccess?.(TARGET), "owner");
  assert.equal(await hostB.wrapped.getSessionAccess?.(TARGET), "unavailable");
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
  assert.equal(await hostB.wrapped.getSessionAccess?.(TARGET), "readonly");
  assert.equal(
    await hostB.wrapped.getSessionAccess?.({ ...TARGET, workspaceIdentity: "another-workspace" }),
    "unavailable",
  );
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
  assert.equal(await hostB.wrapped.getSessionAccess?.(TARGET), "unavailable");
  assert.equal(hostB.agent.unsubscribeCalls.length, 0);
  hostA.agent.emitFrame(WORKSPACE, readonlyFrame);
  assert.equal(framesAtB.length, 1);
  await hostB.wrapped.unsubscribeConversationV4({ workspacePath: WORKSPACE, subscriptionId: "sub-2" } as never);
  assert.equal(hostB.agent.unsubscribeCalls.length, 0);
  off.dispose();
});

test("synchronous owner frames wait for the matching subscription ACK and arrive once in order", async () => {
  const hub = new SessionResidentHub();
  const hostA = createHostNode(hub, "host-a", 101);
  const hostB = createHostNode(hub, "host-b", 202);
  const owner = await hostA.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-a"));
  const frames: unknown[] = [];
  const listener = hostB.wrapped.onDynamicConversationFrame({ workspacePath: WORKSPACE })(
    (frame) => frames.push(frame),
  );
  hostA.agent.beforeSubscribeAck = (id) => {
    // 在 base.subscribe 返回 Promise 前就推送：必须先校验 ACK，再放行同一主题/订阅的帧。
    hostA.agent.emitFrame(WORKSPACE, makeWireFrame(id, 1));
    hostA.agent.emitFrame(WORKSPACE, makeWireFrame(owner.ack.subscriptionId));
    hostA.agent.emitFrame(WORKSPACE, { ...makeWireFrame(id), topic: "conversation/another-session" });
    hostA.agent.emitFrame(WORKSPACE, makeWireFrame(id, 2));
    assert.deepEqual(frames, []);
  };
  const { ack } = await hostB.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-b"));
  const { subscriptionId } = ack;
  hostA.agent.emitFrame(WORKSPACE, makeWireFrame(subscriptionId, 3));
  assert.deepEqual(frames, [1, 2, 3].map((ordinal) => makeWireFrame(subscriptionId, ordinal)));
  const messages = hostB.child.mainToHost.map((raw) => sessionResidentMessageSchema.parse(raw).type);
  assert.deepEqual(messages, [
    SessionResidentMessageTypes.AcquireResult,
    SessionResidentMessageTypes.ReadonlyFrame,
    SessionResidentMessageTypes.ReadonlyFrame,
    SessionResidentMessageTypes.ReadonlyFrame,
  ]);
  listener.dispose();
});

for (const overflow of ["frame count", "UTF-8 JSON bytes"]) {
  test(`initial frame staging rejects excess ${overflow}, retires the ACK and never replays a partial batch`, async () => {
    const hub = new SessionResidentHub();
    const hostA = createHostNode(hub, "host-a", 101);
    const hostB = createHostNode(hub, "host-b", 202);
    await hostA.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-a"));
    const frames: unknown[] = [];
    const listener = hostB.wrapped.onDynamicConversationFrame({ workspacePath: WORKSPACE })(
      (frame) => frames.push(frame),
    );
    const maxFrames = 1024;
    const maxBytes = 32 * 1024 * 1024;
    const count = overflow === "frame count" ? maxFrames + 1 : maxFrames / 2;
    // 半数帧即可触发字节上限。文本本身略小于 32 MiB，算上 JSON 后才越界，不能按字符数计费。
    const text = overflow === "frame count" ? "" : "帧".repeat(Math.floor(maxBytes / count / 3));
    let retiredId = "";
    hostA.agent.beforeSubscribeAck = (id) => {
      retiredId = id;
      for (let ordinal = 1; ordinal <= count; ordinal++) {
        hostA.agent.emitFrame(WORKSPACE, { ...makeWireFrame(id, ordinal), frame: { text } });
      }
    };
    const fault = "fault.subscription.initialFrameStagingOverflow";
    await assert.rejects(
      () => hostB.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "overflow")),
      { code: fault, message: fault },
    );
    assert.ok(retiredId);
    assert.deepEqual(hostA.agent.unsubscribeCalls.map((call) => call["subscriptionId"]), [retiredId]);
    assert.deepEqual(hub.describeSession(SESSION)?.readonlyLeaseIds, []);
    assert.equal(hub.describeSession(SESSION)?.ownerHostId, "host-a");
    assert.deepEqual(frames, []);

    // 上轮的缓存和晚到帧都不得污染下一次显式 attach。
    hostA.agent.beforeSubscribeAck = (id) => hostA.agent.emitFrame(WORKSPACE, makeWireFrame(id));
    const { ack } = await hostB.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "retry"));
    hostA.agent.emitFrame(WORKSPACE, makeWireFrame(retiredId, count + 1));
    assert.deepEqual(frames, [makeWireFrame(ack.subscriptionId)]);
    listener.dispose();
  });
}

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

test("readonly lifecycle and subscribe routes fence idle probes before owner dispatch", async () => {
  const events: string[] = [];
  const hub = new SessionResidentHub({
    onRetainedHostIdle: (hostId) => events.push(`idle:${hostId}`),
    onRetainedHostRouted: (hostId) => events.push(`routed:${hostId}`),
  });
  const hostA = createHostNode(hub, "host-a", 101);
  const hostB = createHostNode(hub, "host-b", 202);
  await hostA.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-a"));

  // 未订阅也允许 lifecycle 探测。扣住真实转发，证明阻止回收的是在途查询，而不是只读 lease。
  const read = Promise.withResolvers<unknown>();
  hostA.child.setHostHandler((message) => {
    read.resolve(message);
    return true;
  });
  const lifecycle = hostB.wrapped.getSessionLifecycle(TARGET);
  const request = sessionResidentMessageSchema.parse(await read.promise);
  assert.equal(request.type, SessionResidentMessageTypes.OwnerRead);
  assert.equal(hub.detachHostWindowIfRetained(101, true)?.hostId, "host-a");
  assert.deepEqual(hub.describeSession(SESSION)?.readonlyLeaseIds, []);
  assert.equal(hub.beginHostIdleProbe("host-a", hostA.child), false);
  assert.deepEqual(events, []);
  hostA.bridge.handleMessage(request);
  assert.equal((await lifecycle)?.state, "ready");
  assert.deepEqual(events, ["idle:host-a"]);
  assert.equal(hostB.agent.calls.some((call) => call.method === "getSessionLifecycle"), false);
  assert.equal(hostA.agent.calls.some((call) => call.method === "getSessionLifecycle"), true);

  // 最后一条路由结算只唤醒 Main 重询。探测封写期间 B 才打开会话，必须先撤销探测再把请求交给 A。
  assert.equal(hub.beginHostIdleProbe("host-a", hostB.child), false);
  assert.equal(hub.beginHostIdleProbe("host-a", hostA.child), true);
  hostA.child.setHostHandler((message) => {
    const parsed = sessionResidentMessageSchema.parse(message);
    events.push(parsed.type);
    return hostA.bridge.handleMessage(parsed);
  });
  const { ack } = await hostB.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-b"));
  assert.deepEqual(events, ["idle:host-a", "routed:host-a", SessionResidentMessageTypes.OwnerSubscribe]);
  assert.equal(await hostB.wrapped.getSessionAccess?.(TARGET), "readonly");
  const rows = await hostB.wrapped.conversationRowsRangeV4({
    workspacePath: WORKSPACE,
    sessionId: SESSION,
    limit: 10,
  } as never);
  assert.deepEqual((rows as { rows: unknown[] }).rows, [{ sessionId: SESSION }]);
  assert.equal(hostB.agent.calls.some((call) => call.method === "conversationRowsRangeV4"), false);
  await hostB.wrapped.unsubscribeConversationV4({ workspacePath: WORKSPACE, subscriptionId: ack.subscriptionId });
  assert.deepEqual(events.slice(3), [
    SessionResidentMessageTypes.OwnerRead,
    SessionResidentMessageTypes.OwnerUnsubscribe,
    "idle:host-a",
  ]);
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
  assert.equal(await hostB.wrapped.getSessionAccess?.(TARGET), "unavailable");
  assert.equal(hub.describeSession(SESSION), undefined);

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

test("stale reads, resync, release and frames cannot target a replacement lease", async () => {
  const hub = new SessionResidentHub();
  const hostA = createHostNode(hub, "host-a", 101);
  const hostB = createHostNode(hub, "host-b", 202);
  await hostA.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-a"));
  const previous = createSessionResidentAgentService(hostB.agent.base, hostB.bridge, "web-remote-replayable");
  const mobile = {
    ...TARGET,
    __zcodeTrustedV4Connection: {
      connectionId: "old",
      clientMode: "web-remote-replayable" as const,
      historyFirst: true,
    },
  };
  const old = await previous.subscribeConversationV4(mobile);
  const leaseId = hub.describeSession(SESSION)?.readonlyLeaseIds[0];
  assert.ok(leaseId);
  assert.deepEqual(hostA.agent.subscribeCalls.at(-1)?.["__zcodeTrustedV4Connection"], {
    connectionId: `session-resident:${leaseId}`,
    clientMode: "web-remote-replayable",
    historyFirst: true,
  });
  assert.equal(await previous.getSessionAccess?.(TARGET), "readonly");
  await previous.conversationRowsRangeV4({ ...mobile, limit: 10 } as never);
  const read = hostA.agent.calls.at(-1);
  assert.equal(read?.method, "conversationRowsRangeV4");
  assert.deepEqual((read?.params as Record<string, unknown>).__zcodeTrustedV4Connection,
    hostA.agent.subscribeCalls.at(-1)?.["__zcodeTrustedV4Connection"]);
  assert.equal(await hostB.wrapped.getSessionAccess?.(TARGET), "unavailable");
  await assert.rejects(() => previous.takeoverSessionOwnership!(TARGET), {
    code: "sessionResidentTakeoverRejected",
  });
  const current = await hostB.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "new"));
  // 同 Host 的两个 attachment 可同时观察；旧端口关闭只释放自己的 lease。
  assert.equal(hub.describeSession(SESSION)?.readonlyLeaseIds.length, 2);
  detachSessionResidentAgentService(previous);
  assert.equal(await previous.getSessionAccess?.(TARGET), "unavailable");
  const rebound = hub.describeSession(SESSION);
  assert.equal(rebound?.readonlyLeaseIds.length, 1);
  assert.notEqual(rebound?.readonlyLeaseIds[0], leaseId);
  const frames: unknown[] = [];
  const listener = hostB.wrapped.onDynamicConversationFrame({ workspacePath: WORKSPACE })(
    (frame) => frames.push(frame),
  );

  // 模拟旧连接的在途请求，直接经过 main 的 lease 校验，不能由新连接代收。
  for (const request of [
    {
      type: SessionResidentMessageTypes.Read,
      requestId: "stale-read",
      ...TARGET,
      method: "conversationRowsRangeV4",
      params: TARGET,
    },
    { type: SessionResidentMessageTypes.Resync, requestId: "stale-resync", base: null },
  ]) {
    hostB.child.hostPostMessage({ ...request, leaseId });
    const reply = hostB.child.mainToHost.at(-1) as { requestId: string; ok: boolean; code: string };
    assert.equal(reply.requestId, request.requestId);
    assert.equal(reply.ok, false);
    assert.equal(reply.code, "sessionResidentOwnerUnavailable");
  }
  hostB.child.hostPostMessage({ type: SessionResidentMessageTypes.Release, requestId: "old", leaseId });
  assert.deepEqual(hostB.child.mainToHost.at(-1), {
    type: SessionResidentMessageTypes.ReleaseResult,
    requestId: "old",
    ok: true,
    alreadyReleased: true,
  });
  hostA.child.hostPostMessage({
    type: SessionResidentMessageTypes.Frame,
    leaseId,
    frame: makeWireFrame(old.ack.subscriptionId),
  });
  await hostB.wrapped.unsubscribeConversationV4({
    workspacePath: WORKSPACE,
    subscriptionId: old.ack.subscriptionId,
  });
  const fresh = makeWireFrame(current.ack.subscriptionId);
  hostA.agent.emitFrame(WORKSPACE, fresh);
  assert.deepEqual(frames, [fresh]);
  assert.deepEqual(hub.describeSession(SESSION), rebound);
  assert.equal(await hostB.wrapped.getSessionAccess?.(TARGET), "readonly");
  listener.dispose();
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
  hostA.agent.emitFrame(WORKSPACE, makeWireFrame("sub-2", 2));
  assert.equal(framesAtB.length, 2);
  assert.equal(hostB.agent.subscribeCalls.length, 0);

  // 重绑后 Host 退出仍按 hostId 正确注销（旧 windowId 捕获会漏清理）。
  hostA.child.emit("exit");
  assert.equal(hub.describeSession(SESSION), undefined);
  assert.equal(idleHosts.length, 0);
});

test("idle host without readonly leases is not retained; last release reports idle", async () => {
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
  assert.equal(hub.detachHostWindowIfRetained(101, true)?.hostId, "host-a");
  assert.equal(hub.beginHostIdleProbe("host-a", hostA.child), false);
  // 显式退订有人等待回执。只摘除 lease 还不能回收，否则正好杀掉处理退订的 Host。
  const unsubscribe = Promise.withResolvers<unknown>();
  hostA.child.setHostHandler((message) => {
    unsubscribe.resolve(message);
    return true;
  });
  const releasing = hostB.wrapped.unsubscribeConversationV4({
    workspacePath: WORKSPACE,
    subscriptionId: "sub-2",
  });
  const request = sessionResidentMessageSchema.parse(await unsubscribe.promise);
  assert.equal(request.type, SessionResidentMessageTypes.OwnerUnsubscribe);
  assert.deepEqual(hub.describeSession(SESSION)?.readonlyLeaseIds, []);
  assert.deepEqual(idleHosts, []);
  hostA.bridge.handleMessage(request);
  await releasing;
  assert.deepEqual(idleHosts, ["host-a"]);
});

test("work alone retains the last host until idle, even without an observer", async () => {
  const idleHosts: string[] = [];
  const hub = new SessionResidentHub({ onRetainedHostIdle: (hostId) => idleHosts.push(hostId) });
  const hostA = createHostNode(hub, "host-a", 101);
  const { ack } = await hostA.wrapped.subscribeConversationV4(trustedSubscribeParams());
  await hostA.wrapped.unsubscribeConversationV4({
    workspacePath: WORKSPACE,
    subscriptionId: ack.subscriptionId,
  });
  const owner = hub.describeSession(SESSION);
  assert.ok(owner);
  assert.deepEqual(owner.readonlyLeaseIds, []);

  // 关掉最后一个窗口不等于 CLI 已排空。只有明确 idle 才能通知 main，且只通知一次。
  assert.equal(hub.detachHostWindowIfRetained(101, true)?.hostId, "host-a");
  assert.equal(hub.getHostIdByWindowId(101), undefined);
  assert.equal(hub.getHostProcess("host-a"), hostA.child);
  assert.equal(hub.describeSession(SESSION)?.ownerWindowDetached, true);
  assert.equal(hub.describeSession(SESSION)?.writeLeaseId, owner.writeLeaseId);
  hub.setHostWorkPending("host-a", true);
  hub.setHostWorkPending("unknown-host", false);
  assert.deepEqual(idleHosts, []);
  hub.setHostWorkPending("host-a", false);
  hub.setHostWorkPending("host-a", false);
  assert.deepEqual(idleHosts, ["host-a"]);
  hostA.child.emit("exit");
  assert.equal(hub.describeSession(SESSION), undefined);
});

test("both work and readonly leases must drain before a detached host is idle", async () => {
  for (const workEndsFirst of [true, false]) {
    const idleHosts: string[] = [];
    const hub = new SessionResidentHub({ onRetainedHostIdle: (hostId) => idleHosts.push(hostId) });
    const hostA = createHostNode(hub, "host-a", 101);
    const hostB = createHostNode(hub, "host-b", 202);
    await hostA.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-a"));
    const { ack } = await hostB.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-b"));
    assert.equal(hub.detachHostWindowIfRetained(101, true)?.hostId, "host-a");
    if (workEndsFirst) {
      hub.setHostWorkPending("host-a", false);
      assert.deepEqual(idleHosts, []);
      // 观察者退出只消除了前端等待者，owner 的真实退订仍占路由，不能提前通知 Main 回收。
      hostA.child.setHostHandler(() => true);
      hostB.child.emit("exit");
      const pending = sessionResidentMessageSchema.parse(hostA.child.mainToHost.at(-1));
      assert.equal(pending.type, SessionResidentMessageTypes.OwnerUnsubscribe);
      assert.deepEqual(hub.describeSession(SESSION)?.readonlyLeaseIds, []);
      assert.equal(hub.beginHostIdleProbe("host-a", hostA.child), false);
      assert.deepEqual(idleHosts, []);
      // 没有 subscriber 可 await；以原 Host 的真实回执为屏障，不用延时猜测结算。
      const settled = once(hostA.child, "message");
      hostA.bridge.handleMessage(pending);
      const result = sessionResidentMessageSchema.parse((await settled)[0]);
      assert.equal(result.type, SessionResidentMessageTypes.OwnerUnsubscribeResult);
      assert.equal(result.requestId, pending.requestId);
      assert.equal(result.ok, true);
      assert.equal(hostA.agent.unsubscribeCalls[0]?.["subscriptionId"], ack.subscriptionId);
    } else {
      await hostB.wrapped.unsubscribeConversationV4({
        workspacePath: WORKSPACE,
        subscriptionId: ack.subscriptionId,
      });
      assert.deepEqual(idleHosts, []);
      hub.setHostWorkPending("host-a", false);
    }
    assert.deepEqual(idleHosts, ["host-a"]);
  }
});

test("derived runtime binding is inherited, ephemeral and cannot be replaced by a stale parent", async () => {
  const hub = new SessionResidentHub();
  const a = createHostNode(hub, "host-a", 101);
  const b = createHostNode(hub, "host-b", 202);
  await a.wrapped.subscribeConversationV4(trustedSubscribeParams());
  const parent = hub.describeSession(SESSION)!;
  const request = {
    workspacePath: WORKSPACE, sessionId: "child", options: {}, writeOnly: true,
    childOf: { parentSessionId: SESSION, parentWriteLeaseId: parent.writeLeaseId, kind: "selection_side_chat" },
  } as const;
  await assert.rejects(b.bridge.acquire(request));
  await assert.rejects(a.bridge.acquire({ ...request, workspaceIdentity: "other" }));
  await assert.rejects(a.bridge.acquire({ ...request, childOf: { ...request.childOf, parentWriteLeaseId: "stale" } }));
  assert.equal(hub.describeSession("child"), undefined);
  const grant = await a.bridge.acquire(request);
  assert.equal(grant.mode, "owner");
  if (grant.mode !== "owner") return;
  a.bridge.noteLocalOwner(grant.owner);
  const again = await a.bridge.acquire(request);
  assert.ok(again.mode === "owner" && again.owner === grant.owner);
  await b.wrapped.subscribeConversationV4(trustedSubscribeParams("child", "client-b"));
  assert.equal(b.agent.subscribeCalls.length, 0);
  await assert.rejects(b.wrapped.ensureSessionReady({ ...TARGET, sessionId: "child" }));
  hub.detachHostWindowIfRetained(101, true, a.child);
  assert.equal(hub.resolveExecutionHost({ workspacePath: WORKSPACE, targetTaskId: "child" }), "host-a");
  await assert.rejects(b.bridge.takeover({ ...TARGET, sessionId: "child" }));
  a.child.hostPostMessage({ type: SessionResidentMessageTypes.OwnerUnavailable, ...TARGET,
    reason: "session-closed", writeLeaseId: parent.writeLeaseId });
  assert.equal(hub.describeSession("child"), undefined);
  await b.wrapped.subscribeConversationV4(trustedSubscribeParams("child", "client-b2"));
  a.child.hostPostMessage({ type: SessionResidentMessageTypes.OwnerRelease, ...TARGET,
    sessionId: "child", writeLeaseId: grant.owner.writeLeaseId });
  assert.equal(hub.describeSession("child")?.ownerHostId, "host-b");
});

test("detached child bind survives rebind but a retired generation cannot dispatch or bind again", () => {
  let running: string | undefined;
  const hub = new SessionResidentHub({ getRunOwnerHostId: (_, id) => id === "child" ? running : undefined });
  const a = new FakeHostProcess();
  const b = new FakeHostProcess();
  hub.registerHost({ hostId: "a", windowId: 101, child: a });
  hub.registerHost({ hostId: "b", windowId: 202, child: b });
  const acquire = { type: SessionResidentMessageTypes.Acquire, ...TARGET, options: {}, writeOnly: true };
  a.hostPostMessage({ ...acquire, requestId: "parent" });
  const parent = hub.describeSession(SESSION)!;
  const childOf = { parentSessionId: SESSION, parentWriteLeaseId: parent.writeLeaseId, kind: "fork" };
  const bind = { ...acquire, sessionId: "child", childOf };
  const cron = { workspacePath: WORKSPACE, targetTaskId: "child" };
  hub.detachHostWindowIfRetained(101, true, a);
  running = "b";
  a.hostPostMessage({ ...bind, requestId: "conflict" });
  assert.equal(hub.describeSession("child"), undefined);
  running = undefined;
  a.hostPostMessage({ ...bind, requestId: "bound" });
  const child = hub.describeSession("child")!;
  assert.equal(child.ownerWindowDetached, true);
  assert.notEqual(child.writeLeaseId, parent.writeLeaseId);
  assert.equal(hub.resolveExecutionHost(cron), "a");
  assert.equal(hub.rebindHostWindow("a", 303), true);
  a.hostPostMessage({ ...bind, childOf: { ...childOf, kind: "selection_side_chat" }, requestId: "changed" });
  assert.equal((a.mainToHost.at(-1) as { ok: boolean }).ok, false);
  a.hostPostMessage({ type: SessionResidentMessageTypes.OwnerRelease, workspacePath: WORKSPACE, sessionId: "child" });
  assert.equal(hub.describeSession("child")?.writeLeaseId, child.writeLeaseId);
  const release = { type: SessionResidentMessageTypes.OwnerRelease, workspacePath: WORKSPACE,
    sessionId: "child", writeLeaseId: child.writeLeaseId };
  a.hostPostMessage(release);
  a.hostPostMessage({ ...bind, requestId: "late" });
  assert.equal(hub.describeSession("child"), undefined);
  assert.equal(hub.resolveExecutionHost(cron), undefined);
  b.hostPostMessage({ ...acquire, sessionId: "child", requestId: "explicit" });
  a.hostPostMessage(release);
  assert.equal(hub.resolveExecutionHost(cron), "b");
});

test("shutdown rejects a late readonly grant, drains its original unsubscribe and fences scheduling", () => {
  const hub = new SessionResidentHub();
  const owner = new FakeHostProcess();
  const viewer = new FakeHostProcess();
  hub.registerHost({ hostId: "owner", windowId: 1, child: owner });
  hub.registerHost({ hostId: "viewer", windowId: 2, child: viewer });
  const acquire = { type: SessionResidentMessageTypes.Acquire, ...TARGET, options: {} };
  owner.hostPostMessage({ ...acquire, requestId: "own" });
  viewer.hostPostMessage({ ...acquire, requestId: "view" });
  const subscribe = sessionResidentMessageSchema.parse(owner.mainToHost.at(-1));
  assert.equal(subscribe.type, SessionResidentMessageTypes.OwnerSubscribe);
  hub.freezeRegistryForShutdown();
  assert.equal(hub.resolveExecutionHost({ workspacePath: WORKSPACE, targetTaskId: SESSION }), undefined);
  assert.equal(hub.reserveStartupWarmup("viewer", viewer, { workspacePath: "/other" }), false);
  const result = { type: SessionResidentMessageTypes.OwnerSubscribeResult, requestId: subscribe.requestId,
    ok: true, result: { ack: { subscriptionId: "late", mode: "snapshot", logEpoch: "epoch" } } };
  owner.hostPostMessage(result);
  owner.hostPostMessage(result);
  const unsubscribe = sessionResidentMessageSchema.parse(owner.mainToHost.at(-1));
  assert.equal(unsubscribe.type, SessionResidentMessageTypes.OwnerUnsubscribe);
  assert.equal(unsubscribe.leaseId, subscribe.leaseId);
  assert.equal(owner.mainToHost.length, 3);
  assert.equal(viewer.mainToHost.length, 1);
  assert.deepEqual(viewer.mainToHost[0], { type: SessionResidentMessageTypes.AcquireResult, requestId: "view",
    ok: false, code: "sessionResidentHostUnavailable", error: "Execution is closing" });
  assert.deepEqual(hub.describeSession(SESSION)?.readonlyLeaseIds, []);
  owner.hostPostMessage({ type: SessionResidentMessageTypes.OwnerUnsubscribeResult, requestId: unsubscribe.requestId, ok: true });
  assert.equal(viewer.mainToHost.length, 1);
});

test("cancelled subscribe holds the retained owner through unsubscribe and ignores the late ACK", () => {
  const idle: string[] = [];
  const hub = new SessionResidentHub({ onRetainedHostIdle: (id) => idle.push(id) });
  const a = new FakeHostProcess();
  const b = new FakeHostProcess();
  hub.registerHost({ hostId: "a", windowId: 101, child: a });
  hub.registerHost({ hostId: "b", windowId: 202, child: b });
  const acquire = { type: SessionResidentMessageTypes.Acquire, ...TARGET, options: {} };
  a.hostPostMessage({ ...acquire, requestId: "owner" });
  b.hostPostMessage({ ...acquire, requestId: "observer" });
  const subscribe = sessionResidentMessageSchema.parse(a.mainToHost.at(-1));
  assert.equal(subscribe.type, SessionResidentMessageTypes.OwnerSubscribe);
  hub.detachHostWindowIfRetained(101);
  b.hostPostMessage({ type: SessionResidentMessageTypes.Release, requestId: "cancel", leaseId: subscribe.leaseId });
  const unsubscribe = sessionResidentMessageSchema.parse(a.mainToHost.at(-1));
  assert.equal(unsubscribe.type, SessionResidentMessageTypes.OwnerUnsubscribe);
  b.hostPostMessage({ type: SessionResidentMessageTypes.Takeover, ...TARGET, requestId: "too-soon" });
  assert.equal((b.mainToHost.at(-1) as { code: string }).code, "sessionResidentOwnerBusy");
  a.hostPostMessage({ type: SessionResidentMessageTypes.OwnerSubscribeResult, requestId: subscribe.requestId,
    ok: true, result: { ack: { subscriptionId: "late", mode: "snapshot", logEpoch: "epoch" } } });
  assert.deepEqual(a.mainToHost.at(-1), unsubscribe);
  assert.deepEqual(hub.describeSession(SESSION)?.readonlyLeaseIds, []);
  assert.deepEqual(idle, []);
  a.hostPostMessage({ type: SessionResidentMessageTypes.OwnerUnsubscribeResult, requestId: unsubscribe.requestId, ok: true });
  assert.deepEqual(idle, ["a"]);
  assert.equal(b.mainToHost.filter((raw) => (raw as { requestId: string }).requestId === "observer").length, 1);
});

test("failed native rebind leaves the detached owner and its lease available for retry", async () => {
  const hub = new SessionResidentHub();
  const owner = createHostNode(hub, "host-a", 101);
  await owner.wrapped.subscribeConversationV4(trustedSubscribeParams());
  const original = hub.describeSession(SESSION);
  assert.ok(original);
  const forbidden = () => assert.fail("must reject before installing listeners");
  assert.equal(hub.rebindHostWindow("host-a", 303, forbidden), false);
  assert.equal(hub.detachHostWindowIfRetained(101, true)?.hostId, "host-a");
  createHostNode(hub, "host-b", 202);
  assert.equal(hub.rebindHostWindow("host-a", 202, forbidden), false);
  assert.equal(hub.rebindHostWindow("host-a", 303, () => undefined), false);
  assert.equal(hub.rebindHostWindow("host-a", 303, () => { throw new Error("closed"); }), false);
  assert.equal(hub.getHostIdByWindowId(303), undefined);
  assert.equal(hub.isHostDetached("host-a"), true);
  assert.equal(hub.describeSession(SESSION)?.writeLeaseId, original.writeLeaseId);
  assert.equal(hub.rebindHostWindow("host-a", 303, (child) => {
    assert.equal(child, owner.child);
    assert.equal(hub.getHostIdByWindowId(303), undefined);
    return forbidden;
  }), true);
  assert.equal(hub.getHostIdByWindowId(303), "host-a");
  assert.equal(hub.describeSession(SESSION)?.writeLeaseId, original.writeLeaseId);
});

test("native rebind rolls back on child exit and cannot revive a retiring host", () => {
  const hub = new SessionResidentHub();
  const owner = createHostNode(hub, "host-a", 101);
  hub.detachHostWindowIfRetained(101, true);
  let releases = 0;
  assert.equal(hub.rebindHostWindow("host-a", 303, () => {
    owner.child.emit("exit");
    return () => { releases += 1; };
  }), false);
  assert.equal(releases, 1);
  assert.equal(hub.getHostIdByWindowId(303), undefined);
  const next = createHostNode(hub, "host-b", 101);
  assert.equal(hub.detachHostWindowIfRetained(101, true, owner.child), null);
  assert.equal(hub.getHostProcess("host-b"), next.child);
  assert.equal(hub.getHostIdByWindowId(101), "host-b");
  hub.detachHostWindowIfRetained(101, true, next.child);
  hub.setHostWorkPending("host-b", false);
  assert.equal(hub.rebindHostWindow("host-b", 303), false);
});

test("a running task and a resident session cannot grant different execution owners", async () => {
  let running: string | undefined = "host-b";
  const hub = new SessionResidentHub({
    getRunOwnerHostId: (key, session) => key === WORKSPACE && session === SESSION ? running : undefined,
  });
  const first = createHostNode(hub, "host-a", 101);
  const owner = createHostNode(hub, "host-b", 202);
  await assert.rejects(() => first.wrapped.subscribeConversationV4(trustedSubscribeParams()));
  assert.equal(hub.describeSession(SESSION), undefined);
  assert.equal(first.agent.subscribeCalls.length, 0);
  await owner.wrapped.subscribeConversationV4(trustedSubscribeParams());
  running = undefined;
  assert.equal(hub.conflictingRunOwner("host-a", WORKSPACE, SESSION), "host-b");
  assert.equal(hub.conflictingRunOwner("host-b", WORKSPACE, SESSION), undefined);
  assert.equal(hub.conflictingRunOwner("host-a", WORKSPACE, "unrelated"), undefined);
});

test("startup warmup belongs to the physical host, not its window or a readonly observer", async () => {
  const hub = new SessionResidentHub();
  const first = createHostNode(hub, "first", 101);
  const other = createHostNode(hub, "other", 202);
  const isolated = createHostNode(hub, "isolated", 303);
  assert.equal(hub.reserveStartupWarmup("first", first.child, TARGET), true);
  assert.equal(hub.reserveStartupWarmup("other", other.child, TARGET), false);
  assert.equal(hub.reserveStartupWarmup("isolated", isolated.child, { ...TARGET, workspaceIdentity: "alternate" }), true);
  assert.equal(hub.describeSession(SESSION), undefined);
  hub.detachHostWindowIfRetained(101, true, first.child);
  assert.equal(hub.rebindHostWindow("first", 404), true);
  assert.equal(hub.reserveStartupWarmup("other", other.child, TARGET), false);
  first.child.emit("exit");
  assert.equal(hub.reserveStartupWarmup("other", first.child, TARGET), false);
  assert.equal(hub.reserveStartupWarmup("other", other.child, TARGET), true);
  other.child.emit("exit");
  await isolated.wrapped.subscribeConversationV4(trustedSubscribeParams());
  const observer = createHostNode(hub, "observer", 101);
  assert.equal(hub.reserveStartupWarmup("observer", observer.child, TARGET), false);
  await observer.wrapped.subscribeConversationV4(trustedSubscribeParams());
  assert.equal(observer.agent.subscribeCalls.length, 0);
  assert.equal(await observer.wrapped.getSessionAccess?.(TARGET), "readonly");
});

test("detached internal work uses a live grant without lending it to an unbound port", async () => {
  const hub = new SessionResidentHub();
  const host = createHostNode(hub, "host-a", 101);
  await host.wrapped.subscribeConversationV4(trustedSubscribeParams());
  const internal = createSessionResidentAgentService(host.agent.base, host.bridge, "desktop-continuous", "host-internal");
  const port = createSessionResidentAgentService(host.agent.base, host.bridge);
  const lease = hub.describeSession(SESSION)?.writeLeaseId;
  assert.ok(lease);
  hub.detachHostWindowIfRetained(101, true, host.child);
  await internal.ensureSessionReady(TARGET);
  await internal.subscribeConversationV4(trustedSubscribeParams(SESSION, "internal-background"));
  await assert.rejects(port.subscribeConversationV4(trustedSubscribeParams(SESSION, "unbound-port")));
  assert.equal(host.agent.subscribeCalls.length, 2);
  await assert.rejects(port.ensureSessionReady(TARGET));
  await assert.rejects(internal.ensureSessionReady({ ...TARGET, sessionId: "unknown" }));
  assert.equal(host.agent.calls.filter(({ method }) => method === "ensureSessionReady").length, 1);
  assert.equal(hub.describeSession(SESSION)?.writeLeaseId, lease);
  assert.equal(hub.describeSession("unknown"), undefined);
});

test("background dispatch stays on the workspace owner, including while detached", async () => {
  const hub = new SessionResidentHub();
  const first = createHostNode(hub, "host-a", 101);
  const owner = createHostNode(hub, "host-b", 202);
  const target = { workspacePath: WORKSPACE, targetTaskId: SESSION };
  await owner.wrapped.subscribeConversationV4(trustedSubscribeParams());
  assert.equal(hub.resolveExecutionHost(target), "host-b");
  assert.equal(hub.resolveExecutionHost(target, "host-a"), undefined);
  assert.equal(hub.resolveExecutionHost({ ...target, workspaceIdentity: "unrelated" }), undefined);
  assert.equal(hub.resolveExecutionHost({ workspacePath: WORKSPACE }), "host-b");
  hub.detachHostWindowIfRetained(202, true, owner.child);
  assert.equal(hub.resolveExecutionHost(target), "host-b");
  assert.equal(hub.resolveExecutionHost(target, "host-b"), "host-b");
  assert.equal(hub.resolveExecutionHost({ workspacePath: "/other" }), "host-a");
  hub.setHostWorkPending("host-b", false);
  assert.equal(hub.resolveExecutionHost(target), undefined);
  assert.equal(hub.resolveExecutionHost({ workspacePath: WORKSPACE }), "host-a");
  first.child.emit("exit");
  assert.equal(hub.resolveExecutionHost({ workspacePath: WORKSPACE }), undefined);
});

test("a late idle notification cannot reclaim a rebound host or a reused window id", () => {
  const idleHosts: string[] = [];
  const hub = new SessionResidentHub({ onRetainedHostIdle: (hostId) => idleHosts.push(hostId) });
  const hostA = createHostNode(hub, "host-a", 101);
  // 工作可能先于首次会话登记；不能仅凭注册表为空就终止 Host。
  assert.equal(hub.detachHostWindowIfRetained(101, true)?.hostId, "host-a");
  const hostB = createHostNode(hub, "host-b", 101);
  assert.equal(hub.rebindHostWindow("host-a", 303), true);
  hub.setHostWorkPending("host-a", false);
  assert.deepEqual(idleHosts, []);
  assert.equal(hub.getHostIdByWindowId(303), "host-a");
  assert.equal(hub.getHostIdByWindowId(101), "host-b");
  hostA.child.emit("exit");
  hub.setHostWorkPending("host-a", false);
  assert.equal(hub.getHostProcess("host-b"), hostB.child);
  assert.deepEqual(idleHosts, []);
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
  const initialLease = hub.describeSession(SESSION)?.writeLeaseId;
  assert.ok(initialLease);
  childA.hostPostMessage({
    type: SessionResidentMessageTypes.OwnerUnavailable,
    sessionId: SESSION,
    workspacePath: WORKSPACE,
    writeLeaseId: initialLease,
    reason: "stopping",
  });
  assert.equal(hub.describeSession(SESSION)?.writeLeaseId, initialLease);
  assert.deepEqual(hub.describeSession(SESSION)?.readonlyLeaseIds, []);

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
  const releaseLease = hub.describeSession(SESSION_RELEASE)?.writeLeaseId;
  assert.ok(releaseLease);
  childA.hostPostMessage({
    type: SessionResidentMessageTypes.OwnerUnavailable,
    sessionId: SESSION_RELEASE,
    workspacePath: WORKSPACE,
    writeLeaseId: releaseLease,
    reason: "faulted",
  });
  assert.equal(hub.describeSession(SESSION_RELEASE)?.writeLeaseId, releaseLease);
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
  const secondOwner = hub.describeSession(SESSION_TWO);
  assert.ok(secondOwner);
  childA.hostPostMessage({
    type: SessionResidentMessageTypes.OwnerUnavailable,
    sessionId: SESSION_TWO,
    workspacePath: WORKSPACE,
    writeLeaseId: secondOwner.writeLeaseId,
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
  // stopping/faulted 使旧观察者失效，不能替代 CLI 对释放写租约的明确确认。
  const retained = hub.describeSession(SESSION_TWO);
  assert.equal(retained?.ownerHostId, "host-a");
  assert.equal(retained?.writeLeaseId, secondOwner.writeLeaseId);
  assert.deepEqual(retained?.readonlyLeaseIds, []);
});

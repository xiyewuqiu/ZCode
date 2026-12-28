// C1-1/2 进程内接线验收：物理 child、索引读取及业务响应为替身，RPC、Hub、连接和只读租约走生产路径。
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { ChannelClient, ChannelServer, Emitter, type IChannel, type VSBuffer } from "@zcode/rpc";
import { IZCodeAgentService, ServiceCollection } from "@zcode/services";
import {
  connectLocalCentralService, createLocalRuntimeComposition, type createZCodeAgentService,
} from "@zcode/services/node";
import { createLocalExecutionSurface } from "../src/host/localExecutionSurface.js";
import { createResidentExecutionClient, createResidentExecutionServer } from "../src/host/sessionResidentAgentService.js";
import { createSessionResidentBridge } from "../src/host/sessionResidentBridge.js";
import { SessionResidentHub } from "../src/main/sessionResidentHub.js";

const workspace = { workspacePath: "/workspace/cold" };
const target = { ...workspace, sessionId: "cold-session" };
const noopEvent = () => () => ({ dispose() {} });
class Child extends EventEmitter {
  postMessage(message: unknown) { this.emit("delivery", structuredClone(message)); }
}

function composition() {
  const close = async (services: ServiceCollection) => {
    await services.beginClosing();
    services.markClosed();
  };
  return createLocalRuntimeComposition<ServiceCollection>({ dispose: close, disposeAndWait: close });
}

function windowRoute(hub: SessionResidentHub, root: Child, agent: IZCodeAgentService, windowId: number) {
  const hostId = `window-${windowId}`;
  const child = new Child();
  if (!hub.findLocalExecutionRoot("local")) {
    hub.registerLocalExecutionRoot({ hostId: "root", child: root, environment: "local" });
  }
  hub.registerHost({ hostId, windowId, child });
  const binding = hub.bindLocalExecution(hostId, child, "local", root)!;
  assert.equal(binding.root, root);
  const { routeId } = binding;
  const bridge = createSessionResidentBridge({
    getAgentService: () => agent,
    postMessage: (message) => root.emit("message", structuredClone({ type: "execution/route", routeId, message })),
  });
  root.on("delivery", (control) => {
    if (control.type === "execution/route" && control.routeId === routeId) bridge.handleMessage(control.message);
  });
  const server = createResidentExecutionServer({
    agent, bridge, run: (_agent, request) => request(), probe: async () => true,
  });
  const upstream = new Emitter<VSBuffer>();
  const downstream = new Emitter<VSBuffer>();
  const rpc = new ChannelServer({ onMessage: upstream.event, send: (data) => downstream.fire(data) }, "resident-execution", 1000, true);
  const transport = new ChannelClient({ onMessage: downstream.event, send: (data) => upstream.fire(data) });
  const channel = transport.getChannel<IChannel>("resident-execution");
  const calls: [string, number][] = [];
  const observed = Promise.withResolvers<void>();
  const response = Promise.withResolvers<void>();
  rpc.registerChannel("resident-execution", {
    listen: (ctx, event, arg) => server.channel.listen(ctx, event, arg),
    async call<T>(ctx: string, command: string, input: { id: number; args: unknown[] }) {
      calls.push([command, input.id]);
      const result = await server.channel.call<T>(ctx, command, input);
      if (command === "getStorageStartupState") {
        assert.equal(result, null);
        observed.resolve();
        await response.promise;
      }
      return result;
    },
  });
  const warnings: unknown[] = [];
  const client = createResidentExecutionClient(channel, (error) => warnings.push(error));
  const management: string[] = [];
  let privateAgent: ReturnType<typeof createZCodeAgentService> | undefined;
  const local = createLocalExecutionSurface(() => privateAgent ??= {
    async listPlugins() { management.push("plugins"); return { plugins: [], diagnostics: [] }; },
    async listMcpServerStatuses({ mode }: { mode: string }) { management.push(mode); return { statuses: {} }; },
    onDynamicPluginOperationProgress: noopEvent,
    disposeAll() {},
  } as unknown as ReturnType<typeof createZCodeAgentService>, () => privateAgent).service;
  const internal = client.open(local, "desktop-continuous", "internal");
  const runtime = composition();
  const starting = runtime.start(async (adopt) => {
    const services = new ServiceCollection().register(IZCodeAgentService, internal.service);
    adopt(services);
    const commit = await connectLocalCentralService(services, internal.service, workspace.workspacePath);
    commit();
    return services;
  });
  return {
    routeId, runtime, starting, calls, management, observed, response, local, internal,
    initialized: () => transport.isInitialized,
    publish: () => rpc.ready(),
    open: () => client.open(local, "desktop-continuous", "desktop"),
    async close() {
      await internal.dispose();
      await runtime.disposeAndWait();
      await server.dispose();
      bridge.dispose();
      rpc.dispose();
      transport.dispose();
      upstream.dispose();
      downstream.dispose();
      local.disposeAll();
      child.emit("exit");
      assert.deepEqual(warnings, []);
    },
  };
}

function rootAgent() {
  return {
    getStorageStartupState: async () => null,
    sendConversationCommandV4: async () => assert.fail("handshake must not dispatch commands"),
    subscribeConversationV4: async () => assert.fail("handshake must not subscribe"),
    disposeAll: () => assert.fail("window close must not dispose the root agent"),
  } as unknown as IZCodeAgentService;
}

test("C1-1: 两窗冷开空库时都等首读，读库完成前不发布、不拉 Worker、不调用激活", async () => {
  const hub = new SessionResidentHub();
  const root = new Child();
  const agent = rootAgent();
  const first = windowRoute(hub, root, agent, 1);
  const second = windowRoute(hub, root, agent, 2);
  first.publish();
  second.publish();
  await Promise.all([first.observed.promise, second.observed.promise]);
  for (const route of [first, second]) {
    assert.equal(route.runtime.state, "starting");
    assert.equal(route.runtime.services, undefined);
    assert.deepEqual(route.management, []);
    assert.deepEqual(route.calls.map(([command]) => command), ["$open", "getStorageStartupState"]);
    assert.equal(route.runtime.start(async () => assert.fail("duplicate start must share the flight")), route.starting);
  }
  first.response.resolve();
  second.response.resolve();
  const [one, two] = await Promise.all([first.starting, second.starting]);
  assert.notEqual(one, two, "每个窗口各自持有本地集合，不复制另一窗口的服务");
  for (const route of [first, second]) {
    assert.equal(route.runtime.state, "ready");
    assert.equal(route.runtime.services === one || route.runtime.services === two, true);
    assert.ok(route.calls.every(([command]) => command !== "initialize" && command !== "prepareStorage"));
    assert.deepEqual(route.management, []);
  }
  await Promise.all([first.close(), second.close()]);
  // 关闭后的再次组装必须被拒绝，不能再接收新集合。
  await assert.rejects(
    first.runtime.start(async () => { throw new Error("closed composition must not restart"); }),
    /closing/u,
  );
});

test("C1-2: 管理面在窗口本地取插件与 MCP 状态，旧连接关闭后不能再派发", async () => {
  const hub = new SessionResidentHub();
  const root = new Child();
  const agent = rootAgent();
  const route = windowRoute(hub, root, agent, 1);
  route.publish();
  await route.observed.promise;
  route.response.resolve();
  await route.starting;
  assert.equal(route.local.createSession, undefined);
  assert.equal(route.local.initialize, undefined);
  assert.equal(route.open().service.disposeAll, undefined);
  await route.internal.service.listPlugins();
  await route.internal.service.listMcpServerStatuses({ mode: "status" });
  assert.deepEqual(route.management, ["plugins", "status"]);
  assert.ok(route.calls.every(([command]) => command !== "initialize" && command !== "prepareStorage"));
  const listPlugins = route.internal.service.listPlugins;
  await route.internal.dispose();
  await assert.rejects(() => listPlugins(), /fault.connection.closed/u);
  await route.close();
  assert.throws(() => route.local.listPlugins(), /Window management closed/u);
});

test("C1-3: 读库期间关闭停止发布，迟到的空库回包不能激活", async () => {
  const hub = new SessionResidentHub();
  const root = new Child();
  const route = windowRoute(hub, root, rootAgent(), 1);
  route.publish();
  await route.observed.promise;
  const closing = route.runtime.disposeAndWait();
  route.response.resolve();
  await assert.rejects(route.starting, /fault\.connection\.closed|Local execution/u);
  await closing;
  assert.equal(route.runtime.state, "closed");
  assert.equal(route.runtime.services, undefined);
  assert.ok(route.calls.every(([command]) => command !== "initialize" && command !== "prepareStorage"));
});

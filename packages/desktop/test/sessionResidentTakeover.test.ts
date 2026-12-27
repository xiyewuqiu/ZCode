// Session resident 跨窗口写接管定向回归（node:test）：
// - 显式 takeover 仅在有安全条件（detached owner 同意 / 无 live owner）时原子转移 writeOwner；
// - 正常活跃 owner 拒绝接管，失败保持原 owner 不变；
// - 接管成功后旧 owner 撤销写/停止转发，新 owner 包装器清只读态并可写本地 base；
// - 其他只读订阅者 lease 清理 + pending 请求明确收口；握手期间 Host 退出不悬挂/不留半撤销状态；
// - recoverable 条目显式接管边界不与 first-wins acquire 冲突；H44 child binding 继承、整棵树封写和级联清理。
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { IZCodeAgentService, ZCodeAgentSessionTarget } from "@zcode/services";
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
  /** lifecycle 和执行端的原子释放结果独立：ready 也可能在排队、交互或排空。 */
  lifecycleState?: "unloaded" | "starting" | "ready" | "stopping" | "faulted";
  releaseIdle?: (params: ZCodeAgentSessionTarget) => Promise<boolean>;
  beforeCommandAck?: () => Promise<void>;
  beforeClose?: () => Promise<void>;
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
const CHILD_SESSION = "session-child";
const TARGET = { workspacePath: WORKSPACE, sessionId: SESSION };
const CHILD_TARGET = { workspacePath: WORKSPACE, sessionId: CHILD_SESSION };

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
      await options.beforeCommandAck?.();
      const envelope = params["envelope"] as { commandId: string; type: string };
      return {
        status: "accepted" as const,
        commandId: envelope.commandId,
        clientId: "client",
        type: envelope.type,
      };
    },
    closeSession: async (params: Record<string, unknown>) => {
      record("closeSession", params);
      await options.beforeClose?.();
      return true;
    },
    executeSessionDeletion: async (params: Record<string, unknown>) => {
      record("executeSessionDeletion", params);
      await options.beforeClose?.();
      return { status: "deleted" as const };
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
  readonly hostToMain: unknown[] = [];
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
    const copy = structuredClone(message);
    this.hostToMain.push(copy);
    this.emit("message", copy);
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
  const releaseCalls: Array<{ base: IZCodeAgentService; params: ZCodeAgentSessionTarget }> = [];
  const releaseIdle = agentOptions?.releaseIdle;
  const bridge = createSessionResidentBridge({
    postMessage: (message) => child.hostPostMessage(message),
    getAgentService: () => agent.base,
    // 只从 Host 内部注入；未注入时 fake base 没有进程内释放能力，不能默认同意。
    ...(releaseIdle
      ? {
          releaseIdleSessionForTakeover(base: IZCodeAgentService, params: ZCodeAgentSessionTarget) {
            releaseCalls.push({ base, params });
            return releaseIdle(params);
          },
        }
      : {}),
  });
  child.setHostHandler((message) => bridge.handleMessage(message));
  const wrapped = createSessionResidentAgentService(agent.base, bridge);
  // 直接通过 bridge 登记的 child 没有绑定 RPC attachment；只有后台门面可借用当前 grant。
  const internal = createSessionResidentAgentService(agent.base, bridge, "desktop-continuous", "host-internal");
  return { agent, child, bridge, wrapped, internal, releaseCalls };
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

function childAcquire(parentWriteLeaseId: string, sessionId = CHILD_SESSION) {
  return {
    workspacePath: WORKSPACE,
    sessionId,
    writeOnly: true as const,
    options: {},
    childOf: {
      parentSessionId: SESSION,
      parentWriteLeaseId,
      kind: "fork" as const,
    },
  };
}

function sendText(commandId: string, sessionId = SESSION) {
  return {
    workspacePath: WORKSPACE,
    envelope: {
      workspace: { workspacePath: WORKSPACE, workspaceKey: WORKSPACE },
      commandId,
      clientId: "client",
      sessionId,
      type: "sendText" as const,
      payload: { text: "write" },
      issuedAt: 1,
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

function messagesOfType(child: FakeHostProcess, type: string): Array<Record<string, unknown>> {
  return child.mainToHost.filter(
    (message) => (message as { type?: string }).type === type,
  ) as Array<Record<string, unknown>>;
}

function hostMessagesOfType(child: FakeHostProcess, type: string): Array<Record<string, unknown>> {
  return child.hostToMain.filter(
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

test("concurrent writes before subscription acquire one owner without creating observer leases", async () => {
  const hub = new SessionResidentHub();
  const hostA = createHostNode(hub, "host-a", 101);
  const hostB = createHostNode(hub, "host-b", 202);
  const [first, second] = await Promise.allSettled([
    hostA.wrapped.sendConversationCommandV4(sendText("first")),
    hostB.wrapped.sendConversationCommandV4(sendText("second")),
  ]);
  assert.equal(first.status, "fulfilled");
  assert.equal(first.value.status, "accepted");
  assert.equal(second.status, "rejected");
  assert.equal(second.reason.code, "sessionResidentReadonly");
  assert.equal(hub.describeSession(SESSION)?.ownerHostId, "host-a");
  assert.deepEqual(hub.describeSession(SESSION)?.readonlyLeaseIds, []);
  assert.equal(hostA.agent.subscribeCalls.length, 0);
  assert.equal(hostB.agent.subscribeCalls.length, 0);
  assert.equal(hostB.agent.calls.some((call) => call.method === "sendConversationCommandV4"), false);
  assert.equal(messagesOfType(hostA.child, SessionResidentMessageTypes.OwnerSubscribe).length, 0);
});

test("readonly attachment blocks every session write entrance before local base", async () => {
  const hub = new SessionResidentHub();
  const hostA = createHostNode(hub, "host-a", 101);
  const hostB = createHostNode(hub, "host-b", 202);
  await hostA.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-a"));
  await hostB.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-b"));

  const target = { workspacePath: WORKSPACE, sessionId: SESSION };
  const writes: Array<[string, () => Promise<unknown>]> = [
    ["createSession", () => hostB.wrapped.createSession(target as never)],
    ["resumeSession", () => hostB.wrapped.resumeSession(target as never)],
    ["sendConversationCommandV4", () => hostB.wrapped.sendConversationCommandV4(sendText("readonly-command"))],
    ["attachmentBeginV4", () => hostB.wrapped.attachmentBeginV4(target as never)],
    ["attachmentChunkV4", () => hostB.wrapped.attachmentChunkV4(target as never)],
    ["attachmentCommitV4", () => hostB.wrapped.attachmentCommitV4(target as never)],
    ["attachmentAbortV4", () => hostB.wrapped.attachmentAbortV4(target as never)],
    ["sendPrompt", () => hostB.wrapped.sendPrompt(target as never)],
    ["compactSession", () => hostB.wrapped.compactSession(target as never)],
    ["goalSession", () => hostB.wrapped.goalSession(target as never)],
    ["setModel", () => hostB.wrapped.setModel(target as never)],
    ["setThoughtLevel", () => hostB.wrapped.setThoughtLevel(target as never)],
    ["setMode", () => hostB.wrapped.setMode(target as never)],
    ["ensureSessionReady", () => hostB.wrapped.ensureSessionReady(target)],
    ["stopSessionRuntime", () => hostB.wrapped.stopSessionRuntime(target)],
    ["restartSessionRuntime", () => hostB.wrapped.restartSessionRuntime(target)],
    ["closeSession", () => hostB.wrapped.closeSession(target)],
    [
      "executeSessionDeletion",
      () => hostB.wrapped.executeSessionDeletion!({ workspace: { workspacePath: WORKSPACE }, sessionId: SESSION } as never),
    ],
  ];

  for (const [method, operation] of writes) {
    await assert.rejects(operation, /fault\.sessionResident\.readonly/);
    assert.equal(
      hostB.agent.calls.some((call) => call.method === method),
      false,
      `${method} must not reach the readonly Host base`,
    );
  }

  await hostB.wrapped.setConnectionFlowStateV4({ workspacePath: WORKSPACE, state: "saturated" } as never);
  assert.equal(hostB.agent.calls.some((call) => call.method === "setConnectionFlowStateV4"), false);
});

test("detached owner takeover atomically transfers ownership; old owner stops writing/forwarding; new owner goes local", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "zcode-session-takeover-"));
  try {
    const hub = new SessionResidentHub({ registryRootDir: rootDir });
    const hostA = createHostNode(hub, "host-a", 101, { releaseIdle: async () => true });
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
    assert.equal(hostA.releaseCalls.length, 1);
    assert.equal(hostA.releaseCalls[0]?.base, hostA.agent.base);
    assert.deepEqual(hostA.releaseCalls[0]?.params, TARGET);
    assert.equal(await hostA.wrapped.getSessionAccess?.(TARGET), "unavailable");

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
      () => hostA.wrapped.sendConversationCommandV4(sendText("cmd-old")),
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
    hostA.agent.emitFrame(WORKSPACE, makeWireFrame("sub-2", 2));
    assert.equal(framesAtB.length, 1);
    // 旧 owner 为只读订阅建立的 base 订阅被退订，避免残留订阅。
    assert.equal(hostA.agent.unsubscribeCalls.length, 1);

    // 旧只读订阅不会原地升级，按新归属显式重新订阅，不能改变刚授予的写租约。
    assert.equal(hostB.agent.subscribeCalls.length, 0);
    const reSubscribe = await hostB.wrapped.subscribeConversationV4(
      trustedSubscribeParams(SESSION, "conn-b2"),
    );
    assert.ok(reSubscribe.ack.subscriptionId);
    assert.equal(hostB.agent.subscribeCalls.length, 1);
    assert.equal(await hostB.wrapped.getSessionAccess?.(TARGET), "owner");
    assert.equal(hub.describeSession(SESSION)?.writeLeaseId, after?.writeLeaseId);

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
    assert.equal(hub.describeSession(SESSION)?.ownerHostId, "host-b");
    assert.equal(hostA.releaseCalls.length, 1);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("owner bridge keeps the inherited child relation across an ordinary reacquire", async () => {
  const hub = new SessionResidentHub();
  const hostA = createHostNode(hub, "host-a", 101);

  const parentGrant = await hostA.bridge.acquire({
    ...TARGET,
    writeOnly: true,
    options: {},
  });
  assert.equal(parentGrant.mode, "owner");
  if (parentGrant.mode !== "owner") return;
  hostA.bridge.noteLocalOwner(parentGrant.owner);

  const childGrant = await hostA.bridge.acquire(childAcquire(parentGrant.owner.writeLeaseId));
  assert.equal(childGrant.mode, "owner");
  if (childGrant.mode !== "owner") return;
  hostA.bridge.noteLocalOwner(childGrant.owner);

  // 普通重试不携带 childOf；它只能复用当前 binding generation，不能把 child 变成冷会话。
  const ordinaryAgain = await hostA.bridge.acquire({
    ...CHILD_TARGET,
    writeOnly: true,
    options: {},
  });
  assert.equal(ordinaryAgain.mode, "owner");
  if (ordinaryAgain.mode !== "owner") return;
  hostA.bridge.noteLocalOwner(ordinaryAgain.owner);
  assert.equal(ordinaryAgain.owner, childGrant.owner);
  assert.equal(
    hostA.bridge.localOwner(CHILD_TARGET, CHILD_SESSION),
    childGrant.owner,
  );
  assert.equal(hub.describeSession(CHILD_SESSION)?.ownerHostId, "host-a");
  assert.equal(
    hub.describeSession(CHILD_SESSION)?.writeLeaseId,
    childGrant.owner.writeLeaseId,
  );
});

test("parent takeover releases the child tree first and clears old-host child routes", async () => {
  const releaseOrder: string[] = [];
  const childReleaseStarted = Promise.withResolvers<void>();
  const allowChildRelease = Promise.withResolvers<void>();
  const hub = new SessionResidentHub();
  const hostA = createHostNode(hub, "host-a", 101, {
    releaseIdle: async (params) => {
      releaseOrder.push(params.sessionId);
      if (params.sessionId === CHILD_SESSION) {
        childReleaseStarted.resolve();
        await allowChildRelease.promise;
      }
      return true;
    },
  });
  const hostB = createHostNode(hub, "host-b", 202);

  const parentGrant = await hostA.bridge.acquire({ ...TARGET, writeOnly: true, options: {} });
  assert.equal(parentGrant.mode, "owner");
  if (parentGrant.mode !== "owner") return;
  hostA.bridge.noteLocalOwner(parentGrant.owner);
  const childGrant = await hostA.bridge.acquire(childAcquire(parentGrant.owner.writeLeaseId));
  assert.equal(childGrant.mode, "owner");
  if (childGrant.mode !== "owner") return;
  hostA.bridge.noteLocalOwner(childGrant.owner);
  // 证明普通 acquire 不会丢掉 LocalOwner 的父联系。
  const childRetry = await hostA.bridge.acquire({ ...CHILD_TARGET, writeOnly: true, options: {} });
  assert.equal(childRetry.mode, "owner");
  if (childRetry.mode !== "owner") return;
  hostA.bridge.noteLocalOwner(childRetry.owner);

  await hostB.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-parent"));
  await hostB.wrapped.subscribeConversationV4(
    trustedSubscribeParams(CHILD_SESSION, "conn-child"),
  );
  assert.equal(hub.detachHostWindowIfRetained(101)?.hostId, "host-a");

  const takeover = hostB.bridge.takeover(TARGET);
  await childReleaseStarted.promise;
  // 整棵树在 child releaseIdle 期间都已封写，不能让 parent 继续进新请求。
  await assert.rejects(
    () => hostA.wrapped.sendConversationCommandV4(sendText("parent-during-child-release")),
    (error: Error & { code?: string }) => error.code === "sessionResidentTakeoverInProgress",
  );
  await assert.rejects(
    () => hostA.wrapped.sendConversationCommandV4(sendText("child-during-release", CHILD_SESSION)),
    (error: Error & { code?: string }) => error.code === "sessionResidentTakeoverInProgress",
  );
  const childBefore = hub.describeSession(CHILD_SESSION)!;
  assert.equal(hub.resolveExecutionHost({ workspacePath: WORKSPACE, targetTaskId: CHILD_SESSION }), undefined);
  assert.equal(hub.conflictingRunOwner("host-a", WORKSPACE, CHILD_SESSION), "host-a");
  await assert.rejects(hostA.bridge.acquire(childAcquire(parentGrant.owner.writeLeaseId, "late-child")),
    { code: "sessionResidentTakeoverInProgress" });
  assert.equal(hub.describeSession("late-child"), undefined);
  assert.deepEqual(hub.describeSession(CHILD_SESSION), childBefore);
  allowChildRelease.resolve();
  const outcome = await takeover;
  assert.equal(outcome.mode, "owner");
  assert.deepEqual(releaseOrder, [CHILD_SESSION, SESSION]);
  assert.equal(hub.describeSession(CHILD_SESSION), undefined);
  assert.equal(hub.describeSession(SESSION)?.ownerHostId, "host-b");
  assert.equal(hostA.bridge.localOwner(TARGET, SESSION), undefined);
  assert.equal(hostA.bridge.localOwner(CHILD_TARGET, CHILD_SESSION), undefined);
  assert.equal(hostA.bridge.isOwnerRevoked(TARGET, SESSION), true);
  assert.equal(hostA.bridge.isOwnerRevoked(CHILD_TARGET, CHILD_SESSION), true);
  assert.equal(await hostA.wrapped.getSessionAccess?.(TARGET), "unavailable");
  assert.equal(
    await hostA.wrapped.getSessionAccess?.(CHILD_TARGET),
    "unavailable",
  );
  // B 只接管父代，原 child 观察者必须失效且继续拒写，不能静默升级。
  assert.equal(await hostB.wrapped.getSessionAccess?.(CHILD_TARGET), "unavailable");
  assert.equal(hostB.bridge.isReadonlySession(CHILD_TARGET, CHILD_SESSION), true);
  assert.equal(messagesOfType(hostB.child, SessionResidentMessageTypes.ReadonlyUnavailable)
    .filter((message) => message.sessionId === CHILD_SESSION && message.reason === "owner-takeover").length, 1);
  assert.equal(hub.resolveExecutionHost({ workspacePath: WORKSPACE, targetTaskId: CHILD_SESSION }), undefined);
  await assert.rejects(hostB.wrapped.ensureSessionReady(CHILD_TARGET), { code: "sessionResidentReadonly" });
  assert.equal(hostA.agent.unsubscribeCalls.length, 2);

  // Main 只收到父 takeover 成功；child 的本地清理不能抢先伪造成功回执。
  const ownerResults = hostMessagesOfType(hostA.child, SessionResidentMessageTypes.OwnerTakeoverResult);
  assert.equal(ownerResults.filter((message) => message["ok"] === true).length, 1);
  assert.equal(
    hostMessagesOfType(hostA.child, SessionResidentMessageTypes.OwnerRelease)
      .some((message) => message["sessionId"] === CHILD_SESSION),
    false,
  );
  for (const [sessionId, target] of [[SESSION, TARGET], [CHILD_SESSION, CHILD_TARGET]] as const) {
    await assert.rejects(
      () => hostA.wrapped.sendConversationCommandV4(sendText(`old-${sessionId}`, sessionId)),
      (error: Error & { code?: string }) => error.code === "sessionResidentOwnerRevoked",
    );
    assert.equal(
      hostA.agent.calls.some(
        (call) => call.method === "sendConversationCommandV4" &&
          (call.params as { envelope?: { sessionId?: string } }).envelope?.sessionId === target.sessionId,
      ),
      false,
    );
  }
});

for (const [failure, lifecycleState] of [
  ["busy", "stopping"],
  ["unknown", "faulted"],
] as const) {
  test(`child ${failure} blocks parent takeover without revoking the old tree`, async () => {
    const releaseOrder: string[] = [];
    const hub = new SessionResidentHub();
    const hostA = createHostNode(hub, "host-a", 101, {
      releaseIdle: async (params) => {
        releaseOrder.push(params.sessionId);
        if (params.sessionId === CHILD_SESSION) {
          if (failure === "busy") return false;
          throw new Error("child release state is unknown");
        }
        return true;
      },
    });
    const hostB = createHostNode(hub, "host-b", 202);

    const parentGrant = await hostA.bridge.acquire({ ...TARGET, writeOnly: true, options: {} });
    assert.equal(parentGrant.mode, "owner");
    if (parentGrant.mode !== "owner") return;
    hostA.bridge.noteLocalOwner(parentGrant.owner);
    const childGrant = await hostA.bridge.acquire(childAcquire(parentGrant.owner.writeLeaseId));
    assert.equal(childGrant.mode, "owner");
    if (childGrant.mode !== "owner") return;
    hostA.bridge.noteLocalOwner(childGrant.owner);

    // stopping/faulted 只是生命周期事实，不能冒充 releaseIdle 的成功证明。
    hostA.agent.emitLifecycle(WORKSPACE, { sessionId: CHILD_SESSION, state: lifecycleState });
    assert.equal(hostA.bridge.localOwner(CHILD_TARGET, CHILD_SESSION), childGrant.owner);
    await hostB.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-parent"));
    assert.equal(hub.detachHostWindowIfRetained(101)?.hostId, "host-a");
    const parentBefore = hub.describeSession(SESSION);
    const childBefore = hub.describeSession(CHILD_SESSION);

    await assert.rejects(
      () => hostB.bridge.takeover(TARGET),
      (error: Error & { code?: string }) => error.code === "sessionResidentOwnerBusy",
    );
    assert.deepEqual(releaseOrder, [CHILD_SESSION]);
    assert.deepEqual(hub.describeSession(SESSION), parentBefore);
    assert.deepEqual(hub.describeSession(CHILD_SESSION), childBefore);
    assert.equal(hostA.bridge.localOwner(CHILD_TARGET, CHILD_SESSION), childGrant.owner);
    assert.equal(
      hostMessagesOfType(hostA.child, SessionResidentMessageTypes.OwnerTakeoverResult)
        .some((message) => message["ok"] === true),
      false,
    );

    // 失败只解除封写占位，不得把旧 Host 留成“不能写但仍持有物理 Runtime”的半状态。
    await assert.rejects(hostA.wrapped.ensureSessionReady(CHILD_TARGET), { code: "sessionResidentHostUnavailable" });
    const result = await hostA.internal.sendConversationCommandV4(
      sendText(`child-after-${failure}`, CHILD_SESSION),
    );
    assert.equal(result.status, "accepted");
  });
}

test("inherited child cannot be taken over alone and can still close independently", async () => {
  const releaseCalls: string[] = [];
  const hub = new SessionResidentHub();
  const hostA = createHostNode(hub, "host-a", 101, {
    releaseIdle: async (params) => {
      releaseCalls.push(params.sessionId);
      throw new Error("standalone child takeover must not release the parent");
    },
  });
  const hostB = createHostNode(hub, "host-b", 202);

  const parentGrant = await hostA.bridge.acquire({ ...TARGET, writeOnly: true, options: {} });
  assert.equal(parentGrant.mode, "owner");
  if (parentGrant.mode !== "owner") return;
  hostA.bridge.noteLocalOwner(parentGrant.owner);
  const childGrant = await hostA.bridge.acquire(childAcquire(parentGrant.owner.writeLeaseId));
  assert.equal(childGrant.mode, "owner");
  if (childGrant.mode !== "owner") return;
  hostA.bridge.noteLocalOwner(childGrant.owner);
  await hostB.wrapped.subscribeConversationV4(trustedSubscribeParams(CHILD_SESSION, "conn-child"));
  assert.equal(hub.detachHostWindowIfRetained(101)?.hostId, "host-a");

  await assert.rejects(
    () => hostB.bridge.takeover(CHILD_TARGET),
    (error: Error & { code?: string }) => error.code === "sessionResidentTakeoverRejected",
  );
  assert.deepEqual(releaseCalls, []);
  await assert.rejects(hostA.wrapped.closeSession(CHILD_TARGET), { code: "sessionResidentHostUnavailable" });
  await hostA.internal.sendConversationCommandV4(sendText("child-before-close", CHILD_SESSION));

  await hostA.internal.closeSession(CHILD_TARGET);
  assert.equal(hostA.bridge.localOwner(CHILD_TARGET, CHILD_SESSION), undefined);
  assert.notEqual(hostA.bridge.localOwner(TARGET, SESSION), undefined);
  assert.equal(hub.describeSession(CHILD_SESSION), undefined);
  assert.equal(hub.describeSession(SESSION)?.ownerHostId, "host-a");
  assert.equal(
    hostMessagesOfType(hostA.child, SessionResidentMessageTypes.OwnerUnavailable)
      .filter((message) => message["sessionId"] === CHILD_SESSION).length,
    1,
  );
  assert.equal(
    hostMessagesOfType(hostA.child, SessionResidentMessageTypes.OwnerUnavailable)
      .some((message) => message["sessionId"] === SESSION),
    false,
  );
});

for (const operation of ["close", "delete"] as const) {
  test(`parent ${operation} fences the child before success and lets Main cascade`, async () => {
    const closeStarted = Promise.withResolvers<void>();
    const allowClose = Promise.withResolvers<void>();
    const hub = new SessionResidentHub();
    const hostA = createHostNode(hub, "host-a", 101, {
      releaseIdle: async ({ sessionId }) => sessionId === CHILD_SESSION || sessionId === "grandchild",
      beforeClose: async () => {
        closeStarted.resolve();
        await allowClose.promise;
      },
    });
    const observer = createHostNode(hub, "host-b", 202);

    const parentGrant = await hostA.bridge.acquire({ ...TARGET, writeOnly: true, options: {} });
    assert.equal(parentGrant.mode, "owner");
    if (parentGrant.mode !== "owner") return;
    hostA.bridge.noteLocalOwner(parentGrant.owner);
    const childGrant = await hostA.bridge.acquire(childAcquire(parentGrant.owner.writeLeaseId));
    assert.equal(childGrant.mode, "owner");
    if (childGrant.mode !== "owner") return;
    hostA.bridge.noteLocalOwner(childGrant.owner);
    const grandchild = await hostA.bridge.acquire({
      ...childAcquire(childGrant.owner.writeLeaseId, "grandchild"),
      childOf: { parentSessionId: CHILD_SESSION, parentWriteLeaseId: childGrant.owner.writeLeaseId, kind: "selection_side_chat" },
    });
    assert.equal(grandchild.mode, "owner");
    if (grandchild.mode !== "owner") return;
    hostA.bridge.noteLocalOwner(grandchild.owner);
    await observer.wrapped.subscribeConversationV4(trustedSubscribeParams("grandchild"));

    const close = operation === "close"
      ? hostA.internal.closeSession(TARGET)
      : hostA.internal.executeSessionDeletion!({
          workspace: { workspacePath: WORKSPACE },
          sessionId: SESSION,
        } as never);
    await closeStarted.promise;
    assert.deepEqual(hostA.releaseCalls.map(({ params }) => params.sessionId), ["grandchild", CHILD_SESSION]);
    assert.equal(hostA.bridge.localOwner(TARGET, SESSION), undefined);
    assert.equal(hostA.bridge.localOwner(CHILD_TARGET, CHILD_SESSION), undefined);
    await assert.rejects(
      () => hostA.wrapped.sendConversationCommandV4(sendText(`during-${operation}`, CHILD_SESSION)),
      (error: Error & { code?: string }) => error.code === "sessionResidentTakeoverInProgress",
    );

    allowClose.resolve();
    await close;
    assert.equal(hub.describeSession(SESSION), undefined);
    assert.equal(hub.describeSession(CHILD_SESSION), undefined);
    assert.equal(hub.describeSession("grandchild"), undefined);
    assert.equal(await observer.wrapped.getSessionAccess?.({ ...TARGET, sessionId: "grandchild" }), "unavailable");
    const unavailable = hostMessagesOfType(hostA.child, SessionResidentMessageTypes.OwnerUnavailable);
    assert.equal(unavailable.filter((message) => message["sessionId"] === SESSION).length, 1);
    assert.equal(unavailable.some((message) => message["sessionId"] === CHILD_SESSION), false);
  });
}

test("active owner rejects takeover; busy detached owner rejects and leaves ownership unchanged", async () => {
  const hub = new SessionResidentHub();
  const hostA = createHostNode(hub, "host-a", 101, { releaseIdle: async () => false });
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
  assert.equal(hostA.releaseCalls.length, 0);
  assert.equal(messagesOfType(hostA.child, SessionResidentMessageTypes.OwnerTakeoverRequest).length, 0);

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

  assert.equal(hub.detachHostWindowIfRetained(101)?.hostId, "host-a");
  // 即使会话和 Host 相同，旧租约的接管请求也不能触发当前 Worker 释放。
  const staleReply = once(hostA.child, "message");
  hostA.child.postMessage(sessionResidentMessageSchema.parse({
    type: SessionResidentMessageTypes.OwnerTakeoverRequest,
    requestId: "stale-owner-request",
    ...TARGET,
    writeLeaseId: "write-stale",
    reason: "owner-window-detached",
  }));
  const reply = sessionResidentMessageSchema.parse((await staleReply)[0]);
  assert.equal(reply.type, SessionResidentMessageTypes.OwnerTakeoverResult);
  assert.equal(reply.requestId, "stale-owner-request");
  assert.equal(reply.ok, false);
  assert.equal(reply.code, "sessionResidentOwnerRevoked");
  assert.equal(hostA.releaseCalls.length, 0);

  // detach 后 owner 仍处于 starting 活跃执行：握手拒绝且原 owner/订阅不变、帧继续转发。
  hostA.agent.lifecycle.state = "starting";
  await assert.rejects(
    () => hostB.bridge.takeover({ workspacePath: WORKSPACE, sessionId: SESSION }),
    (error: Error & { code?: string }) => error.code === "sessionResidentOwnerBusy",
  );
  const unchangedBusy = hub.describeSession(SESSION);
  assert.equal(unchangedBusy?.ownerHostId, "host-a");
  assert.equal(unchangedBusy?.writeLeaseId, before?.writeLeaseId);
  assert.equal(unchangedBusy?.readonlyLeaseIds.length, 1);
  const frame = makeWireFrame("sub-2");
  hostA.agent.emitFrame(WORKSPACE, frame);
  assert.deepEqual(framesAtB, [frame]);
  // 失败不撤销旧 owner 写能力。
  await hostA.wrapped.setModel({
    workspacePath: WORKSPACE,
    sessionId: SESSION,
    model: { provider: "p", model: "m" },
  } as never);
});

for (const [failure, options] of [
  ["missing capability", {}],
  ["busy", { releaseIdle: async () => false }],
  ["disconnected", { releaseIdle: async () => { throw new Error("worker disconnected"); } }],
] as const) {
  test(`ready is not idle: ${failure} preserves the owner, observer and write lease`, async () => {
    const hub = new SessionResidentHub();
    const hostA = createHostNode(hub, "host-a", 101, options);
    const hostB = createHostNode(hub, "host-b", 202);
    const target = { ...TARGET, workspaceIdentity: "workspace-a" };
    await hostA.wrapped.subscribeConversationV4({ ...trustedSubscribeParams(), ...target });
    const { ack } = await hostB.wrapped.subscribeConversationV4({ ...trustedSubscribeParams(), ...target });
    assert.equal((await hostB.wrapped.getSessionLifecycle(target))?.state, "ready");
    assert.equal(Reflect.get(hostA.wrapped, "releaseIdleSessionForTakeover"), undefined);
    assert.equal(hub.detachHostWindowIfRetained(101)?.hostId, "host-a");
    const before = hub.describeSession(SESSION);
    await assert.rejects(
      () => hostB.wrapped.takeoverSessionOwnership!(target),
      { code: "sessionResidentOwnerBusy" },
    );
    if (failure !== "missing capability") {
      assert.equal(hostA.releaseCalls.length, 1);
      assert.equal(hostA.releaseCalls[0]?.base, hostA.agent.base);
      assert.deepEqual(hostA.releaseCalls[0]?.params, target);
    }
    assert.deepEqual(hub.describeSession(SESSION), before);
    assert.equal(await hostB.wrapped.getSessionAccess?.(target), "readonly");
    assert.equal(hostA.agent.unsubscribeCalls.length, 0);
    assert.equal(hostA.agent.calls.some((call) => call.method === "stopSessionRuntime"), false);
    assert.equal(hostB.agent.subscribeCalls.length, 0);
    await assert.rejects(() => hostB.wrapped.ensureSessionReady(target), /fault\.sessionResident\.readonly/);
    await hostA.wrapped.ensureSessionReady(target);
    assert.equal(hostA.agent.calls.some((call) => call.method === "ensureSessionReady"), true);
    const frames: unknown[] = [];
    const listener = hostB.wrapped.onDynamicConversationFrame(target)((frame) => frames.push(frame));
    const frame = makeWireFrame(ack.subscriptionId);
    hostA.agent.emitFrame(target.workspaceIdentity, frame);
    assert.deepEqual(frames, [frame]);
    listener.dispose();
  });
}

test("an in-flight command blocks takeover; idle release fences old writes and elects one requester", async () => {
  const commandStarted = Promise.withResolvers<void>();
  const commandAck = Promise.withResolvers<void>();
  const releaseStarted = Promise.withResolvers<void>();
  const releaseResult = Promise.withResolvers<boolean>();
  const hub = new SessionResidentHub();
  const hostA = createHostNode(hub, "host-a", 101, {
    beforeCommandAck: () => {
      commandStarted.resolve();
      return commandAck.promise;
    },
    releaseIdle: () => {
      releaseStarted.resolve();
      return releaseResult.promise;
    },
  });
  const hostB = createHostNode(hub, "host-b", 202);
  const hostC = createHostNode(hub, "host-c", 303);
  await hostA.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-a"));
  await hostB.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-b"));
  await hostC.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-c"));

  // 已进入 base、尚未收到回执的命令先赢；此时不能让 CLI 开始释放。
  const oldWrite = hostA.wrapped.sendConversationCommandV4(sendText("already-running"));
  await commandStarted.promise;
  assert.equal(hub.detachHostWindowIfRetained(101)?.hostId, "host-a");
  const before = hub.describeSession(SESSION);
  await assert.rejects(
    () => hostB.wrapped.takeoverSessionOwnership!(TARGET),
    { code: "sessionResidentOwnerBusy" },
  );
  assert.equal(hostA.releaseCalls.length, 0);
  assert.deepEqual(hub.describeSession(SESSION), before);
  commandAck.resolve();
  assert.equal((await oldWrite).status, "accepted");

  // 反向竞争：先封写并等待执行端确认，只能有一次释放、一个准入的接管者。
  const takeover = hostB.wrapped.takeoverSessionOwnership!(TARGET);
  await releaseStarted.promise;
  assert.equal(hub.rebindHostWindow("host-a", 404), false);
  assert.equal(await hostA.wrapped.getSessionAccess?.(TARGET), "unavailable");
  // 原 Worker 释放本身会发 stopping；该事件不是确认，不能先摘除原租约或终止握手。
  hostA.agent.emitLifecycle(WORKSPACE, { sessionId: SESSION, state: "stopping" });
  assert.deepEqual(hub.describeSession(SESSION), before);
  await assert.rejects(
    () => hostA.wrapped.sendConversationCommandV4(sendText("after-fence")),
    { code: "sessionResidentTakeoverInProgress" },
  );
  await assert.rejects(
    () => hostC.wrapped.takeoverSessionOwnership!(TARGET),
    { code: "sessionResidentTakeoverInProgress" },
  );
  assert.equal(hostA.agent.calls.filter((call) => call.method === "sendConversationCommandV4").length, 1);
  assert.equal(hostA.releaseCalls.length, 1);
  assert.equal(hostA.agent.unsubscribeCalls.length, 0);

  // 旧请求的迟到成功、错误 Host 回传的正确 requestId 均不能完成当前握手。
  const requests = messagesOfType(hostA.child, SessionResidentMessageTypes.OwnerTakeoverRequest);
  assert.equal(requests.length, 2);
  const [previous, current] = requests;
  assert.notEqual(previous?.["requestId"], current?.["requestId"]);
  assert.equal(current?.["writeLeaseId"], before?.writeLeaseId);
  const success = (requestId: unknown) => sessionResidentMessageSchema.parse({
    type: SessionResidentMessageTypes.OwnerTakeoverResult,
    requestId,
    ok: true,
  });
  hostA.child.hostPostMessage(success(previous?.["requestId"]));
  hostC.child.hostPostMessage(success(current?.["requestId"]));
  assert.deepEqual(hub.describeSession(SESSION), before);
  assert.equal(messagesOfType(hostB.child, SessionResidentMessageTypes.TakeoverResult).length, 1);

  releaseResult.resolve(true);
  await takeover;
  const after = hub.describeSession(SESSION);
  assert.equal(after?.ownerHostId, "host-b");
  assert.notEqual(after?.writeLeaseId, before?.writeLeaseId);
  assert.deepEqual(after?.readonlyLeaseIds, []);
  assert.equal(await hostC.wrapped.getSessionAccess?.(TARGET), "unavailable");
  assert.equal(await hostA.wrapped.getSessionAccess?.(TARGET), "unavailable");
  assert.equal(hostB.agent.subscribeCalls.length, 0);
  await hostB.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "new-owner"));
  assert.equal(await hostB.wrapped.getSessionAccess?.(TARGET), "owner");
  assert.equal((await hostB.wrapped.sendConversationCommandV4(sendText("new-write"))).status, "accepted");
  assert.equal(hostA.releaseCalls.length, 1);
  hostA.child.hostPostMessage(success(current?.["requestId"]));
  assert.deepEqual(hub.describeSession(SESSION), after);
  assert.equal(messagesOfType(hostB.child, SessionResidentMessageTypes.TakeoverResult).length, 2);
});

test("takeover cleans other readonly leases and settles their pending requests; they can explicitly re-attach", async () => {
  const hub = new SessionResidentHub();
  // 让 owner 的 resync/read 永不回包，验证接管收口 pending。
  const hostA = createHostNode(hub, "host-a", 101, {
    holdResync: true,
    holdReads: true,
    releaseIdle: async () => true,
  });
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
  const reattached = await hostC.wrapped.subscribeConversationV4(trustedSubscribeParams(SESSION, "conn-c2"));
  const newLeaseId = hub.describeSession(SESSION)?.readonlyLeaseIds[0];
  assert.ok(newLeaseId);
  const forwarded = makeWireFrame(reattached.ack.subscriptionId);
  // Host B 新 owner 的 ownerBridge 为 C 的内部可信订阅建立 base 订阅，这里用其 subscriptionId 发帧。
  const ownerSubscribeCalls = hostB.agent.subscribeCalls as Array<Record<string, unknown>>;
  const trustedSubscribe = ownerSubscribeCalls.find((params) => {
    const trusted = params["__zcodeTrustedV4Connection"] as { connectionId?: string } | undefined;
    return trusted?.connectionId === `session-resident:${newLeaseId}`;
  });
  assert.ok(trustedSubscribe);
  hostB.agent.emitFrame(WORKSPACE, forwarded);
  assert.deepEqual(framesAtC, [forwarded]);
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

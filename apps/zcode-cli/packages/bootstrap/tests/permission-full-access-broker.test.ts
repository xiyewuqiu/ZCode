import { getEventListeners } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { SessionEventType, type SessionEvent } from "@zcode/contracts";
import { describe, expect, it, vi } from "vitest";
import { createProtocolInteractionBroker, requestMcpElicitation } from "../src/zcode-protocol/interaction-broker.js";
import { confirmPluginInstall } from "../src/zcode-protocol/plugin-install-interaction.js";
import { V4InteractionRegistry } from "../src/zcode-protocol-v4/interaction-registry.js";
import type { ZCodeProtocolAgentServerContext } from "../src/zcode-protocol/server-types.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function fixture(approvalMode?: "user-once") {
  const registry = new V4InteractionRegistry();
  const grant = vi.fn(async () => "event");
  const commit = deferred<void>();
  const legacy = deferred<unknown>();
  const waitForPermissionGrantCommit = vi.fn(() => commit.promise);
  const requestClient = vi.fn((_method, _params, _schema, options) => {
    options.signal.addEventListener("abort", () => legacy.reject(new Error("aborted")), {
      once: true,
    });
    return legacy.promise;
  });
  const context = {
    deps: { sessionStore: { commitPermissionFullAccess: vi.fn() } },
    sessions: new Map([["s", { app: { runtime: { grantPermissionMode: grant } } }]]),
    v4Interactions: registry,
    requestClient,
    v4Gateway: { waitForPermissionGrantCommit },
  } as unknown as ZCodeProtocolAgentServerContext;
  const broker = createProtocolInteractionBroker(context);
  const request = {
    requestId: "p",
    sessionId: "s",
    toolName: "Bash",
    toolCallId: "t",
    input: { command: "ping example.com" },
    reason: "approval",
    requestedAt: new Date(),
    ...(approvalMode ? { approvalMode, mode: "guarded" } : {}),
  } as never;
  const claimResponse = vi.fn(() => true);
  const signal = new AbortController();
  const pending = broker.requestPermission(request, { signal: signal.signal, claimResponse });
  return {
    registry,
    grant,
    commit,
    legacy,
    waitForPermissionGrantCommit,
    claimResponse,
    pending,
    signal,
  };
}

describe("审批完全访问 broker 编排", () => {
  it("Guarded 主任务单次审批可显式切到完全访问，不接受重复切到自主模式", async () => {
    const f = fixture("user-once");
    await f.pending.registered;
    await expect(f.registry.resolvePermissionMode("p", "s", "guarded")).rejects.toThrow();
    expect(f.grant).not.toHaveBeenCalled();
    f.commit.resolve();
    await f.registry.resolvePermissionMode("p", "s", "yolo");
    expect(await f.pending).toMatchObject({ decision: "allow" });
    expect(f.grant).toHaveBeenCalledExactlyOnceWith("p", "yolo", expect.any(AbortSignal));
    expect(f.signal.signal.aborted).toBe(false);
  });
  it("事务和投影完成前不放行；提交期间 legacy 应答不能抢先结束", async () => {
    const f = fixture();
    const replied = vi.fn();
    void f.pending.then(replied);
    const response = f.registry.resolvePermissionMode("p", "s", "yolo");
    await vi.waitFor(() => expect(f.waitForPermissionGrantCommit).toHaveBeenCalled());
    f.legacy.resolve({ decision: "deny" });
    await Promise.resolve();
    expect(replied).not.toHaveBeenCalled();
    f.commit.resolve();
    await response;
    expect(await f.pending).toMatchObject({ decision: "allow" });
    expect(f.grant).toHaveBeenCalledExactlyOnceWith("p", "yolo", expect.any(AbortSignal));
    expect(f.signal.signal.aborted).toBe(false);
  });
  it("提交失败保留请求，显式重试成功前没有 allow", async () => {
    const f = fixture();
    f.grant.mockRejectedValueOnce(new Error("disk full"));
    await expect(f.registry.resolvePermissionMode("p", "s", "yolo")).rejects.toThrow("disk full");
    expect(f.registry.has("p")).toBe(true);
    expect(f.waitForPermissionGrantCommit).not.toHaveBeenCalled();
    f.commit.resolve();
    await f.registry.resolvePermissionMode("p", "s", "yolo");
    expect(await f.pending).toMatchObject({ decision: "allow" });
    expect(f.claimResponse).toHaveBeenCalledOnce();
  });
  it("Hook 已赢或请求被取消时不能提交权限", async () => {
    const f = fixture();
    f.claimResponse.mockReturnValue(false);
    await expect(f.registry.resolvePermissionMode("p", "s", "yolo")).rejects.toThrow("settled");
    expect(f.grant).not.toHaveBeenCalled();
    f.signal.abort();
    await expect(f.pending).rejects.toThrow("aborted");
    expect(await f.registry.resolvePermissionMode("p", "s", "yolo")).toBe(false);
  });
});

describe("审批登记代与驻留收尾", () => {
  function connection() {
    const registry = new V4InteractionRegistry();
    registry.attachConnection();
    const rpc: Array<ReturnType<typeof deferred<unknown>> & { signal: AbortSignal }> = [];
    const commit = deferred<string>();
    const grantPermissionMode = vi.fn((_id: string, _mode: string, _signal: AbortSignal) => commit.promise);
    const waitForPermissionGrantCommit = vi.fn(async () => {});
    const recordUserInputAutoResolutionUpdate = vi.fn(async () => {});
    const context = {
      deps: { sessionStore: { commitPermissionFullAccess: vi.fn() } },
      sessions: new Map([["s", { app: { runtime: { grantPermissionMode, recordUserInputAutoResolutionUpdate } } }]]),
      v4Interactions: registry,
      v4Gateway: { waitForPermissionGrantCommit },
      requestClient: (_method: string, _params: unknown, _schema: unknown, { signal }: { signal: AbortSignal }) => {
        // 故意忽略取消，模拟旧连接在新连接已应答后才回包。
        const request = { ...deferred<unknown>(), signal };
        rpc.push(request);
        return request.promise;
      },
    } as unknown as ZCodeProtocolAgentServerContext;
    const broker = createProtocolInteractionBroker(context);
    const ask = (signal?: AbortSignal, claimResponse = () => true) => broker.requestPermission({
      requestId: "p", sessionId: "s", turnId: "turn", toolName: "Bash", toolCallId: "t",
      input: {}, reason: "approval", requestedAt: new Date(),
    } as never, { signal, claimResponse });
    const question = (turnId = "turn") => broker.requestPermission({
      requestId: "p", sessionId: "s", turnId, toolCallId: "t", toolName: "AskUserQuestion",
      input: { questions: [{
        header: "Mode", question: "Which mode?", multiSelect: false,
        options: [{ label: "A", description: "First" }, { label: "B", description: "Second" }],
      }] },
    } as never);
    return { context, broker, registry, rpc, commit, grantPermissionMode, waitForPermissionGrantCommit,
      recordUserInputAutoResolutionUpdate, ask, question };
  }

  it("恢复完成通知导致实例失效时不再发布登记或启动旧 RPC", async () => {
    const { context, registry, question, rpc, recordUserInputAutoResolutionUpdate } = connection();
    recordUserInputAutoResolutionUpdate.mockImplementationOnce(async () => { context.sessions.delete("s"); });
    const pending = question();
    await expect(pending).rejects.toMatchObject({ code: -32021 });
    await expect(pending.registered).rejects.toMatchObject({ code: -32021 });
    expect(rpc).toHaveLength(0);
    expect(registry.hasPendingForSession("s")).toBe(false);
  });

  it.each(["v4", "rpc", "failure", "disconnect", "replace", "cancel"] as const)(
    "%s：原登记裁决立即封住 Hook，重复回复和旧回包不能再抢新代的闩",
    async (path) => {
      const { registry, ask, rpc, context } = connection();
      const transport = vi.spyOn(context, "requestClient");
      const firstClaim = vi.fn(() => true);
      const nextClaim = vi.fn(() => true);
      const old = ask(undefined, firstClaim);
      const failure = new Error("RPC failed");
      const oldResult = old.catch((error: unknown) => error);
      const sent = transport.mock.calls[0]![3];
      expect(sent).not.toHaveProperty("claimResponse");
      expect(sent).not.toHaveProperty("onRegistered");
      if (path === "v4") {
        expect(registry.resolveWithContext("p", { optionId: "deny" }, owner)).toEqual({ status: "resolved" });
        expect(registry.resolveWithContext("p", allow, owner)).toEqual({ status: "alreadyResolved" });
      } else if (path === "rpc" || path === "failure") {
        if (path === "rpc") rpc[0]!.resolve({ decision: "deny" });
        else rpc[0]!.reject(failure);
        await Promise.resolve(); // 只放行传输回调，不等 broker 的多层 Promise 返回。
      } else if (path === "disconnect") {
        registry.disconnectConnection(new Error("detached"));
        registry.attachConnection();
      } else if (path === "cancel") {
        expect(registry.cancel("p", "s", "turn")).toBe(true);
      }
      const current = ask(undefined, nextClaim);
      expect(firstClaim).toHaveBeenCalledOnce();
      expect(nextClaim).not.toHaveBeenCalled();
      rpc[0]!.resolve({ decision: "allow" });
      if (path === "v4" || path === "rpc") await expect(oldResult).resolves.toMatchObject({ decision: "deny" });
      else if (path === "failure") await expect(oldResult).resolves.toBe(failure);
      else await expect(oldResult).resolves.toMatchObject({ code: -32021 });
      expect(nextClaim).not.toHaveBeenCalled();
      expect(registry.resolveWithContext("p", { optionId: "deny" }, owner)).toEqual({ status: "resolved" });
      await expect(current).resolves.toMatchObject({ decision: "deny" });
      expect(firstClaim).toHaveBeenCalledOnce();
      expect(nextClaim).toHaveBeenCalledOnce();
    },
  );

  it("工具取消传播到独立授权信号；迟到提交失败只结束本次资源占用", async () => {
    const { registry, rpc, ask, commit, grantPermissionMode } = connection();
    const tool = new AbortController();
    const pending = ask(tool.signal);
    const response = registry.resolvePermissionMode("p", "s", "yolo", "turn");
    const grantSignal = grantPermissionMode.mock.calls[0]![2];
    expect(grantSignal.aborted).toBe(false);
    tool.abort();
    expect(grantSignal.aborted).toBe(true);
    expect(rpc[0]!.signal.aborted).toBe(true);
    await expect(pending).rejects.toMatchObject({ code: -32021 });
    await expect(response).resolves.toBe(false);
    expect(registry.hasPendingForSession("s")).toBe(true);
    commit.reject(new Error("late grant failure"));
    await nextTurn();
    expect(registry.hasPendingForSession("s")).toBe(false);
  });

  it("断线立即结束恢复中的问题；旧读取只保留排空事实，不能覆盖新同号审批", async () => {
    const { context, registry, rpc, ask, question } = connection();
    const read = deferred<unknown[]>();
    context.deps.sessionStore = { sessionEntries: () => read.promise } as never;
    const old = question("old");
    expect(registry.hasPendingForSession("s")).toBe(true);
    registry.attachConnection();
    await expect(old).rejects.toMatchObject({ code: -32021 });
    await expect(old.registered).rejects.toMatchObject({ code: -32021 });
    expect(registry.has("p")).toBe(false);
    expect(registry.hasPendingForSession("s")).toBe(true);
    const current = ask();
    await current.registered;
    read.resolve([]);
    await nextTurn();
    expect(rpc).toHaveLength(1);
    expect(registry.resolve("p", { optionId: "deny" }, "s", false, "turn")).toBe(true);
    await expect(current).resolves.toMatchObject({ decision: "deny" });
    expect(registry.hasPendingForSession("s")).toBe(false);
  });

  const owner = { sessionId: "s", turnId: "turn" };
  const allow = { optionId: "allowOnce" };
  const cancelled = { status: "rejected", reasonCode: "fault.command.interactionRejected.cancelled" };

  it("同一连接的恢复读取未完成就被替换；旧读取晚到不能重新占位", async () => {
    const { context, registry, question, ask, rpc } = connection();
    const read = deferred<unknown[]>();
    context.deps.sessionStore = { sessionEntries: () => read.promise } as never;
    const old = question();
    expect(registry.resolveWithContext("p", allow, owner).status).not.toBe("resolved");
    const current = ask();
    await expect(old).rejects.toMatchObject({ code: -32021 });
    await expect(old.registered).rejects.toMatchObject({ code: -32021 });
    expect(registry.resolveWithContext("p", { optionId: "deny" }, owner)).toEqual({ status: "resolved" });
    await expect(current).resolves.toMatchObject({ decision: "deny" });
    expect(registry.hasPendingForSession("s")).toBe(true);
    read.resolve([]);
    await nextTurn();
    expect(rpc).toHaveLength(1);
    expect(registry.hasPendingForSession("s")).toBe(false);
  });

  it("恢复时可撤销；拒绝等待读取期间入站的旧命令", async () => {
    const { context, registry, question, rpc } = connection();
    const read = deferred<unknown[]>();
    context.deps.sessionStore = { sessionEntries: () => read.promise } as never;
    const first = question();
    expect(registry.cancel("p", "s", "turn")).toBe(true);
    await expect(first).rejects.toMatchObject({ code: -32021 });
    const current = question();
    const binding = registry.runWithInteractionOwner(
      { type: "resolveInteraction", payload: { interactionId: "p" } },
      async () => { await current.registered; return registry.commandBinding("p"); },
    );
    read.resolve([]);
    await expect(binding).resolves.toEqual({ rejection: cancelled.reasonCode });
    expect(rpc).toHaveLength(1);
    expect(registry.resolveWithContext("p", { action: "decline" }, owner)).toEqual({ status: "resolved" });
    await expect(current).resolves.toMatchObject({ decision: "deny" });
  });

  it("旧轮次的过期问答不能替同 ID、同工具调用的新问题提交空答案", async () => {
    const { context, registry, question } = connection();
    context.deps.sessionStore = { sessionEntries: async () => [{
      sessionID: "s", time: { updated: 10 }, data: {
        interactionId: "p", toolCallId: "t", turnId: "old",
        autoResolution: { state: "visibleCountdown", startedAt: 1, visibleAt: 2, deadlineAt: 3 },
      },
    }] } as never;
    const current = question();
    await current.registered;
    await nextTurn();
    expect(registry.resolveWithContext("p", { freeText: "B" }, owner)).toEqual({ status: "resolved" });
    await expect(current).resolves.toMatchObject({ decision: "modify", modifiedInput: { answers: { "Which mode?": "B" } } });
  });

  it("旧 RPC 的 abort 同步重入不能替同号新审批点击允许", async () => {
    const { registry, ask, rpc } = connection();
    const old = ask();
    const replay = vi.fn(() => registry.resolveWithContext("p", allow, owner));
    const revoke = vi.fn(() => registry.cancel("p", "s", "turn"));
    rpc[0]!.signal.addEventListener("abort", replay, { once: true });
    rpc[0]!.signal.addEventListener("abort", revoke, { once: true });
    const current = ask();
    await expect(old).rejects.toMatchObject({ code: -32021 });
    expect(replay).toHaveReturnedWith(cancelled);
    expect(revoke).toHaveReturnedWith(false);
    expect(registry.resolveWithContext("p", { optionId: "deny" }, owner)).toEqual({ status: "resolved" });
    await expect(current).resolves.toMatchObject({ decision: "deny" });
  });

  it.each(["answer", "grant"] as const)("%s：先注册的 abort 监听不能抢在清理前授权", async (kind) => {
    const { registry, ask, grantPermissionMode } = connection();
    const tool = new AbortController();
    const attempt = vi.fn(() => kind === "answer"
      ? registry.resolveWithContext("p", allow, owner)
      : registry.resolvePermissionModeWithContext("p", owner, "yolo"));
    tool.signal.addEventListener("abort", () => { void attempt(); }, { once: true });
    const pending = ask(tool.signal);
    tool.abort();
    expect(await attempt.mock.results[0]!.value).toEqual(cancelled);
    expect(grantPermissionMode).not.toHaveBeenCalled();
    await expect(pending).rejects.toMatchObject({ code: -32021 });
    expect(registry.hasPendingForSession("s")).toBe(false);
  });

  it("同名 session 换实例不允许旧卡片向新 runtime 提交授权", async () => {
    const { registry, ask, context, grantPermissionMode } = connection();
    const pending = ask();
    const replacement = vi.fn();
    context.sessions.set("s", { app: { runtime: { grantPermissionMode: replacement } } } as never);
    await expect(registry.resolvePermissionModeWithContext("p", owner, "yolo")).resolves.toEqual(cancelled);
    await expect(pending).rejects.toMatchObject({ code: -32021 });
    expect(grantPermissionMode).not.toHaveBeenCalled();
    expect(replacement).not.toHaveBeenCalled();
  });

  it("没有投影提交能力时保留普通审批，不授予完全访问", async () => {
    const { registry, ask, context, grantPermissionMode } = connection();
    delete context.v4Gateway;
    const pending = ask();
    await expect(registry.resolvePermissionModeWithContext("p", owner, "yolo")).rejects.toThrow("not supported");
    expect(grantPermissionMode).not.toHaveBeenCalled();
    expect(registry.resolveWithContext("p", { optionId: "deny" }, owner)).toEqual({ status: "resolved" });
    await expect(pending).resolves.toMatchObject({ decision: "deny" });
  });

  it("授权提交后换实例：不向新实例投影，已到达的旧 RPC 不能放行", async () => {
    const { registry, ask, context, rpc, commit, waitForPermissionGrantCommit } = connection();
    const pending = ask();
    const response = registry.resolvePermissionModeWithContext("p", owner, "yolo");
    rpc[0]!.resolve({ decision: "allow" });
    await nextTurn();
    context.sessions.delete("s");
    commit.resolve("event");
    await expect(response).resolves.toEqual(cancelled);
    await expect(pending).rejects.toMatchObject({ code: -32021 });
    expect(waitForPermissionGrantCommit).not.toHaveBeenCalled();
    expect(registry.hasPendingForSession("s")).toBe(false);
  });

  it("入站授权夹带取消不提交；旧命令不能认领换代后的终态", async () => {
    const { registry, ask, grantPermissionMode } = connection();
    const pending = ask();
    const command = {
      type: "resolveInteraction",
      payload: { interactionId: "p", answer: { optionId: "fullAccess", action: "cancel" } },
    };
    await registry.runWithInteractionOwner(command, async () => {
      await expect(registry.resolvePermissionModeWithContext("p", owner, "yolo")).resolves.toEqual(cancelled);
      expect(grantPermissionMode).not.toHaveBeenCalled();
    });
    const gate = deferred<void>();
    const delayed = registry.runWithInteractionOwner({ ...command, payload: { interactionId: "p" } }, async () => {
      await gate.promise;
      return registry.commandBinding("p");
    });
    const current = ask();
    await expect(pending).rejects.toMatchObject({ code: -32021 });
    registry.resolveWithContext("p", { optionId: "deny" }, owner);
    await expect(current).resolves.toMatchObject({ decision: "deny" });
    gate.resolve();
    await expect(delayed).resolves.toEqual({ rejection: cancelled.reasonCode });
  });

  it.each(["cancel", "decline"] as const)("显式 %s 不能被同时携带的允许选项覆盖", async (action) => {
    const { registry, ask } = connection();
    const pending = ask();
    registry.resolveWithContext("p", { ...allow, action }, owner);
    await expect(pending).resolves.toMatchObject({ decision: "deny" });
  });

  it("V4、RPC、撤销和迟到响应结束后均归还连接监听", async () => {
    const { registry, ask, rpc } = connection();
    const signal = registry.bindOwnerSignal()!;
    const listeners = () => getEventListeners(signal, "abort").length;
    const before = listeners();
    for (const path of ["v4", "rpc", "cancel"]) {
      const pending = ask();
      const request = rpc.at(-1)!;
      expect(listeners()).toBe(before + 1);
      if (path === "cancel") {
        registry.cancel("p", "s", "turn");
        await expect(pending).rejects.toMatchObject({ code: -32021 });
      } else {
        if (path === "v4") registry.resolveWithContext("p", { optionId: "deny" }, owner);
        else request.resolve({ decision: "deny" });
        await expect(pending).resolves.toMatchObject({ decision: "deny" });
      }
      request.resolve({ decision: "allow" });
      expect(listeners()).toBe(before);
    }
  });

  it.each(["reconnect", "replace", "cancel"] as const)(
    "%s：立即结束旧等待；同 ID 新应答仅投递一次，不依赖 RPC 响应取消",
    async (action) => {
      const { registry, rpc, ask } = connection();
      const old = ask();
      const rejected = expect(old).rejects.toMatchObject({ code: -32021 });
      await old.registered;
      if (action === "reconnect") {
        registry.disconnectConnection(new Error("detached"));
        registry.attachConnection();
      } else if (action === "cancel") {
        expect(registry.cancel("p", "s", "turn")).toBe(true);
        expect(registry.resolveWithContext("p", allow, owner)).toEqual(cancelled);
      }
      const current = ask();
      await current.registered;
      await rejected;
      expect(rpc[0]!.signal.aborted).toBe(true);
      rpc[0]!.resolve({ decision: "allow" });
      await nextTurn();
      expect(registry.hasPendingForSession("s")).toBe(true);
      expect(registry.resolveWithContext("p", { optionId: "deny" }, owner)).toEqual({ status: "resolved" });
      expect(registry.resolveWithContext("p", allow, owner)).toEqual({ status: "alreadyResolved" });
      await expect(current).resolves.toMatchObject({ decision: "deny" });
      expect(rpc[1]!.signal.aborted).toBe(true);
      rpc[1]!.reject(new Error("late transport failure"));
      expect(registry.hasPendingForSession("s")).toBe(false);
    },
  );

  it("撤销唤醒授权与已回包的 legacy；实际提交结束之前仍阻止回收", async () => {
    const { registry, rpc, ask, commit, grantPermissionMode, waitForPermissionGrantCommit } = connection();
    const pending = ask();
    const rejected = expect(pending).rejects.toMatchObject({ code: -32021 });
    const first = registry.resolvePermissionModeWithContext("p", owner, "yolo");
    const duplicate = registry.resolvePermissionModeWithContext("p", owner, "yolo");
    expect(grantPermissionMode).toHaveBeenCalledOnce();
    rpc[0]!.resolve({ decision: "allow" });
    await nextTurn();
    expect(registry.cancel("p", "s", "turn")).toBe(true);
    await expect(Promise.all([first, duplicate])).resolves.toEqual([cancelled, cancelled]);
    await rejected;
    expect(grantPermissionMode.mock.calls[0]![2].aborted).toBe(true);
    expect(registry.has("p")).toBe(false);
    expect(registry.hasPendingForSession("s")).toBe(true);
    expect(registry.hasPendingForSession("other")).toBe(false);
    commit.resolve("late");
    await nextTurn();
    expect(waitForPermissionGrantCommit).not.toHaveBeenCalled();
    expect(registry.hasPendingForSession("s")).toBe(false);
    expect(registry.resolveWithContext("p", allow, owner)).toEqual(cancelled);
  });
});

describe("无反向 RPC 的安装确认与 MCP 发布", () => {
  const installId = "plugin-install:s:t";
  const plugin = {
    pluginId: "mail@zcode-plugins-official", name: "mail", installed: false, enabled: false,
    action: "install" as const, scope: "user" as const,
  };
  function setup() {
    const registry = new V4InteractionRegistry();
    registry.attachConnection();
    const tool = new AbortController();
    const events: SessionEvent[] = [];
    const server = { v4Interactions: registry } as ZCodeProtocolAgentServerContext;
    const confirm = (emitEvent = async (event: SessionEvent) => { events.push(event); }) =>
      confirmPluginInstall(server, plugin, "Read mail", {
        sessionId: "s", toolCallId: "t", traceId: "trace", turnId: "turn", signal: tool.signal, emitEvent,
      });
    return { registry, tool, events, confirm };
  }

  it("替换安装确认唤醒旧等待，旧收尾不能消掉新卡，冲突选项不安装", async () => {
    const { registry, events, confirm, tool } = setup();
    const old = confirm();
    const current = confirm();
    await expect(old).rejects.toThrow();
    expect(events.map((event) => event.type)).toEqual([
      SessionEventType.PluginInstallRequested, SessionEventType.PluginInstallRequested,
    ]);
    expect(registry.resolve(installId, { optionId: "install" }, "s", false, "turn")).toBe(false);
    expect(registry.resolve(installId, { optionId: "install", action: "cancel" }, "s", true, "turn")).toBe(true);
    await expect(current).resolves.toBe(false);
    expect(events.at(-1)?.payload).toMatchObject({ decision: "skip" });
    expect(getEventListeners(tool.signal, "abort")).toHaveLength(0);
  });

  it.each(["cancel", "disconnect"] as const)("%s：发布尚未返回也能撤销安装等待", async (reason) => {
    const { registry, events, confirm } = setup();
    const publishing = deferred<void>();
    const pending = confirm(async (event) => {
      events.push(event);
      if (event.type === SessionEventType.PluginInstallRequested) await publishing.promise;
    });
    if (reason === "cancel") registry.cancel(installId, "s", "turn");
    else registry.attachConnection();
    await expect(pending).rejects.toThrow();
    expect(registry.has(installId)).toBe(false);
    expect(events.at(-1)?.payload).toMatchObject({ decision: "cancel" });
    publishing.reject(new Error("late publish failure"));
    await nextTurn();
    expect(events).toHaveLength(2);
  });

  it("安装选择先于发布完成，此时断线也必须退出且不安装", async () => {
    const { registry, events, confirm } = setup();
    const publishing = deferred<void>();
    const pending = confirm(async (event) => {
      events.push(event);
      if (event.type === SessionEventType.PluginInstallRequested) await publishing.promise;
    });
    expect(registry.resolve(installId, { optionId: "install" }, "s", true, "turn")).toBe(true);
    await nextTurn();
    registry.disconnectConnection(new Error("disconnected"));
    await expect(pending).rejects.toThrow("disconnected");
    expect(events.at(-1)?.payload).toMatchObject({ decision: "cancel" });
    publishing.resolve();
    await nextTurn();
    expect(events).toHaveLength(2);
  });

  it("MCP 发布时立即取消能够命中本代，不发 RPC 也不报告允许", async () => {
    const registry = new V4InteractionRegistry();
    const requestClient = vi.fn(async () => ({ action: "accept" }));
    const events: SessionEvent[] = [];
    const ingest = (_sessionId: string, event: SessionEvent) => {
      events.push(event);
      if (event.type === SessionEventType.PermissionRequested) {
        const { requestId } = event.payload as { requestId: string };
        registry.resolve(requestId, { action: "cancel" }, "s", false, "turn");
      }
    };
    const server = {
      v4Interactions: registry, sessions: new Map([["s", {}]]), requestClient, v4Gateway: { ingest },
    } as unknown as ZCodeProtocolAgentServerContext;
    await expect(requestMcpElicitation(server, {
      serverName: "demo", message: "Continue?", requestedSchema: {},
      trace: { sessionId: "s", turnId: "turn", traceId: "trace" },
    })).resolves.toEqual({ action: "cancel" });
    expect(requestClient).not.toHaveBeenCalled();
    expect(events.at(-1)?.payload).toMatchObject({ decision: "deny" });
    expect(registry.hasPendingForSession("s")).toBe(false);
  });
});

describe("CR-01 完全访问失败后的应答收口", () => {
  for (const stage of ["grant", "projection"] as const) {
    for (const order of ["before", "after"] as const) {
      it.each(["resolve", "reject"] as const)(
        `${stage} 失败，legacy %s 在失败 ${order} 到达仍收口`,
        async (kind) => {
          const f = fixture();
          const failure = deferred<never>();
          if (stage === "grant") f.grant.mockImplementationOnce(() => failure.promise);
          else f.waitForPermissionGrantCommit.mockImplementationOnce(() => failure.promise);
          const observed = vi.fn();
          const done = f.pending.then(
            (value) => observed({ value }),
            (error) => observed({ error }),
          );
          const legacyError = new Error("permission timeout");
          const settleLegacy = () =>
            kind === "resolve"
              ? f.legacy.resolve({ decision: "deny" })
              : f.legacy.reject(legacyError);
          try {
            const response = f.registry.resolvePermissionMode("p", "s", "yolo");
            const rejected = expect(response).rejects.toThrow("approval failed");
            await vi.waitFor(() =>
              expect(
                stage === "grant" ? f.grant : f.waitForPermissionGrantCommit,
              ).toHaveBeenCalled(),
            );
            if (order === "before") {
              settleLegacy();
              await nextTurn();
              expect(observed).not.toHaveBeenCalled();
            }
            failure.reject(new Error("approval failed"));
            await rejected;
            if (order === "after") settleLegacy();
            await vi.waitFor(() => expect(observed).toHaveBeenCalledOnce());
            if (kind === "resolve")
              expect(observed).toHaveBeenCalledWith({
                value: expect.objectContaining({ decision: "deny" }),
              });
            else expect(observed).toHaveBeenCalledWith({ error: legacyError });
            expect(f.registry.has("p")).toBe(false);
          } finally {
            f.signal.abort();
            await done;
          }
        },
      );
    }
  }
  it("失败后的重试重新阻挡 legacy，投影提交成功前不能提前放行", async () => {
    const f = fixture();
    const observed = vi.fn();
    const done = f.pending.then(observed, observed);
    try {
      f.grant.mockRejectedValueOnce(new Error("busy"));
      await expect(f.registry.resolvePermissionMode("p", "s", "yolo")).rejects.toThrow("busy");
      const retry = f.registry.resolvePermissionMode("p", "s", "yolo");
      await vi.waitFor(() => expect(f.waitForPermissionGrantCommit).toHaveBeenCalled());
      f.legacy.resolve({ decision: "deny" });
      await nextTurn();
      expect(observed).not.toHaveBeenCalled();
      f.commit.resolve();
      await retry;
      await done;
      expect(observed).toHaveBeenCalledWith(expect.objectContaining({ decision: "allow" }));
    } finally {
      f.signal.abort();
      await done;
    }
  });
  it("取消能解除已经进入授权等待的 legacy 超时", async () => {
    const f = fixture();
    const error = new Error("permission timeout");
    const done = f.pending.catch((value) => value);
    const response = f.registry.resolvePermissionMode("p", "s", "yolo");
    await vi.waitFor(() => expect(f.waitForPermissionGrantCommit).toHaveBeenCalled());
    f.legacy.reject(error);
    await nextTurn();
    f.signal.abort();
    expect(await done).toBe(error);
    expect(f.registry.has("p")).toBe(false);
    f.commit.resolve();
    expect(await response).toBe(false);
  });
});

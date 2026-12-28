// session/releaseUnderDirectory（docs/git/worktree.md §8.3）：CLI 是驻留会话及其忙闲的唯一判定者。
// Host 删除受管 worktree 前用它卸载 cwd 位于 worktree 内的全部驻留会话：任一会话忙时全部不卸载。
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { SessionEventType, type SessionEvent } from "@zcode/contracts";
import { zcodeProtocolMethods, type ZCodeProtocolMessage } from "@zcode/shared";
import { V4_METHODS } from "@zcode/shared/zcode-protocol-v4";
import { ZCodeProtocolAgentServer } from "../src/zcode-protocol/server.js";
import type { ZCodeProtocolAgentServerContext } from "../src/zcode-protocol/server-types.js";
import { ZCodeProtocolNdjsonConnection } from "../src/zcode-protocol/transport.js";
import type { V4GatewayHost } from "../src/zcode-protocol-v4/v4-gateway.js";
import { createFakeApp } from "./helpers/fake-zcode-app.js";

const PROJECT = join("/fixture", "repo");
const WORKTREE = join("/fixture", "worktrees", "3f2a", "repo");

async function request(server: ZCodeProtocolAgentServer, method: string, params: unknown) {
  const response = await server.handleMessage({ id: 1, method, params } as ZCodeProtocolMessage);
  if (!response || !("result" in response)) throw new Error(JSON.stringify(response));
  return response.result;
}

/** 两个会话：一个 cwd 在 worktree 子目录中，一个在项目主目录中。 */
async function boot() {
  const apps: Array<ReturnType<typeof createFakeApp>> = [];
  const server = new ZCodeProtocolAgentServer({
    createZCodeApp: (options) => {
      const app = createFakeApp(options);
      apps.push(app);
      return app;
    },
  });
  await request(server, zcodeProtocolMethods.sessionCreate, {
    workspace: { workspacePath: join(WORKTREE, "packages", "ui"), workspaceKey: PROJECT },
  });
  await request(server, zcodeProtocolMethods.sessionCreate, {
    workspace: { workspacePath: PROJECT, workspaceKey: PROJECT },
  });
  const [inWorktree, inProject] = apps as [
    ReturnType<typeof createFakeApp>,
    ReturnType<typeof createFakeApp>,
  ];
  const { context } = server as unknown as { context: ZCodeProtocolAgentServerContext };
  return { server, inWorktree, inProject, context };
}

describe("执行宿主空闲握手", () => {
  it("严格校验先于存储和租约；未知 ID 和 deferred 均不授权交接", async () => {
    const { server, context, inProject } = await boot();
    const acquire = vi.spyOn(context.sessionResidentPool!, "acquireOperation");
    const check = vi.fn(async () => {});
    const getSession = vi.fn(async () => null);
    context.deps.sessionStore = { assertSessionNotDeleting: check, getSession } as unknown as NonNullable<typeof context.deps.sessionStore>;
    const params = { sessionId: inProject.sessionId };
    expect(await server.handleMessage({ id: 2, method: zcodeProtocolMethods.workspaceCheckIdle, params }))
      .toMatchObject({ error: { code: -32602 } });
    expect(await server.handleMessage({
      id: 3, method: zcodeProtocolMethods.sessionReleaseIdle, params: { ...params, force: true },
    })).toMatchObject({ error: { code: -32602 } });
    expect(await request(server, zcodeProtocolMethods.workspaceCheckIdle, {})).toEqual({ idle: true });
    expect(check).not.toHaveBeenCalled();
    expect(getSession).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
    expect(await request(server, zcodeProtocolMethods.sessionReleaseIdle, { sessionId: "unrouted" }))
      .toEqual({ released: false });
    context.sessions.get(inProject.sessionId)!.persistence = "deferred";
    expect(await request(server, zcodeProtocolMethods.sessionReleaseIdle, params)).toEqual({ released: false });
    expect(context.sessions.has(inProject.sessionId)).toBe(true);
  });

  it("只读观察不保活；交互、准入和执行收尾依次阻止交接", async () => {
    const { server, context, inProject } = await boot();
    const { sessionId } = inProject;
    const record = context.sessions.get(sessionId)!;
    const close = vi.spyOn(inProject, "close");
    const busy = async () => {
      expect(await request(server, zcodeProtocolMethods.workspaceCheckIdle, {})).toEqual({ idle: false });
      expect(await request(server, zcodeProtocolMethods.sessionReleaseIdle, { sessionId })).toEqual({ released: false });
      expect(close).not.toHaveBeenCalled();
    };
    const unregister = context.v4Interactions.register("permission", vi.fn(), { kind: "other", sessionId });
    await busy();
    unregister();
    const commands = vi.spyOn(context.v4Gateway!, "hasResidencyBlockingCommands").mockImplementation((id) => id === sessionId);
    await busy();
    commands.mockRestore();
    record.residencyFinalizationCount = 1;
    await busy();
    record.residencyFinalizationCount = 0;
    record.legacyStreamSubscribed = true;
    expect(await request(server, zcodeProtocolMethods.workspaceCheckIdle, {})).toEqual({ idle: true });
    expect(await request(server, zcodeProtocolMethods.sessionReleaseIdle, { sessionId })).toEqual({ released: true });
    expect(close).toHaveBeenCalledOnce();
  });

  it("真实交互写回、无 record 的子任务及事件提交分别保护父会话；探测不反等 drain", async () => {
    const { server, context, inProject } = await boot();
    const { sessionId } = inProject;
    const gateway = context.v4Gateway!;
    const close = vi.spyOn(inProject, "close");
    const blocked = async () => {
      expect(await request(server, zcodeProtocolMethods.workspaceCheckIdle, {})).toEqual({ idle: false });
      expect(await request(server, zcodeProtocolMethods.sessionReleaseIdle, { sessionId }))
        .toEqual({ released: false });
      expect(close).not.toHaveBeenCalled();
    };
    const write = Promise.withResolvers<void>();
    const writing = context.v4Interactions.withSessionWork(sessionId, () => write.promise);
    try {
      await blocked();
    } finally {
      write.resolve();
      await writing;
    }
    const childId = "sess-detached";
    const child: SessionEvent = {
      id: "event-1" as SessionEvent["id"],
      sessionId: childId as SessionEvent["sessionId"],
      sequenceNumber: 1,
      timestamp: new Date(1),
      traceId: "trace-child" as SessionEvent["traceId"],
      type: SessionEventType.SessionCreated,
      payload: { mode: "default", contextWindow: 200_000 },
    };
    gateway.ingestDetachedLiveSession(childId, child, sessionId);
    expect(context.sessions.has(childId)).toBe(false);
    await blocked();
    gateway.ingestDetachedLiveSession(childId, {
      ...child,
      id: "event-2" as SessionEvent["id"],
      sequenceNumber: 2,
      turnId: "child-turn" as SessionEvent["turnId"],
      type: SessionEventType.TurnComplete,
      payload: { duration: 1, response: "done", resultType: "success", tokenCount: 1, toolCallCount: 0 },
    }, sessionId);
    expect(await request(server, zcodeProtocolMethods.workspaceCheckIdle, {})).toEqual({ idle: true });
    const abort = new AbortController();
    const commit = gateway.waitForProjectionEventCommit(sessionId, "uncommitted", { signal: abort.signal });
    try {
      await blocked();
    } finally {
      abort.abort();
      await expect(commit).rejects.toThrow();
    }
    expect(await request(server, zcodeProtocolMethods.workspaceCheckIdle, {})).toEqual({ idle: true });
    expect(await request(server, zcodeProtocolMethods.sessionReleaseIdle, { sessionId }))
      .toEqual({ released: true });
    expect(close).toHaveBeenCalledOnce();
  });

  it("存储屏障内的新交互撤销本次交接，清空后可重试", async () => {
    const { server, context, inProject } = await boot();
    const { sessionId } = inProject;
    const close = vi.spyOn(inProject, "close");
    let unregister!: () => void;
    context.deps.sessionStore = {
      assertSessionNotDeleting: vi.fn(async () => {}).mockImplementationOnce(async () => {
        unregister = context.v4Interactions.register("late", vi.fn(), { kind: "other", sessionId });
      }),
    } as unknown as NonNullable<typeof context.deps.sessionStore>;
    expect(await request(server, zcodeProtocolMethods.sessionReleaseIdle, { sessionId }))
      .toEqual({ released: false });
    expect(close).not.toHaveBeenCalled();
    unregister();
    expect(await request(server, zcodeProtocolMethods.sessionReleaseIdle, { sessionId }))
      .toEqual({ released: true });
  });

  it("异步删除预检之前封住目标及预分配 ID，其他会话仍可用", async () => {
    const { server, context, inProject, inWorktree } = await boot();
    const { sessionId } = inProject;
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const check = vi.fn(async () => {}).mockImplementationOnce(() => {
      entered.resolve();
      return resume.promise;
    });
    context.deps.sessionStore = { assertSessionNotDeleting: check } as unknown as NonNullable<typeof context.deps.sessionStore>;
    const releasing = request(server, zcodeProtocolMethods.sessionReleaseIdle, { sessionId });
    try {
      await entered.promise;
      for (const params of [
        { sessionId, type: "stop" },
        { sessionId: null, type: "createSession", payload: { sessionId } },
        { sessionId: inWorktree.sessionId, type: "forkAssistant", payload: { targetCwd: { childSessionId: sessionId } } },
      ]) {
        expect(await server.handleMessage({ id: 2, method: V4_METHODS.command, params }))
          .toMatchObject({ error: { code: -32009 } });
      }
      expect(await server.handleMessage({
        id: 3, method: zcodeProtocolMethods.sessionLifecycleEnsureReady, params: { sessionId },
      })).toMatchObject({ error: { code: -32009 } });
      for (const method of [
        zcodeProtocolMethods.sessionResume, zcodeProtocolMethods.sessionStop, zcodeProtocolMethods.sessionClose,
        zcodeProtocolMethods.sessionCancelBackgroundTask, zcodeProtocolMethods.sessionSend,
      ]) {
        expect(await server.handleMessage({ id: 4, method, params: { sessionId: ` ${sessionId} ` } }))
          .toMatchObject({ error: { code: -32009 } });
      }
      expect(check).toHaveBeenCalledTimes(1);
      expect(await request(server, zcodeProtocolMethods.sessionReleaseIdle, { sessionId: inWorktree.sessionId }))
        .toEqual({ released: true });
    } finally {
      resume.resolve();
    }
    expect(await releasing).toEqual({ released: true });
  });

  it("交接等待投影和 Inbox 后才释放原代预留；断线换代使旧成功回执失效", async () => {
    const { server, context, inProject } = await boot();
    const { sessionId } = inProject;
    const release = vi.fn(async () => {});
    context.sessions.get(sessionId)!.releaseRuntimeReservation = release;
    const draining = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const projection = vi.spyOn(context.v4Gateway!, "releaseSessionProjection");
    vi.spyOn(context.v4Gateway!, "finishSessionRelease").mockImplementationOnce(async () => {
      draining.resolve();
      await finish.promise;
    });
    const forceStop = vi.spyOn(inProject.runtime, "stopActiveForegroundExecution");
    const releasing = request(server, zcodeProtocolMethods.sessionReleaseIdle, { sessionId });
    try {
      await Promise.race([draining.promise, releasing.then(() => { throw new Error("跳过了命令收尾"); })]);
      expect(forceStop).not.toHaveBeenCalled();
      expect(projection).toHaveBeenCalledWith(sessionId);
      expect(release).not.toHaveBeenCalled();
      expect(await request(server, zcodeProtocolMethods.workspaceCheckIdle, {})).toEqual({ idle: false });
      server.disconnectClient(new Error("old worker connection closed"));
      server.setNotificationSink(vi.fn());
    } finally {
      finish.resolve();
    }
    expect(await releasing).toEqual({ released: false });
    expect(release).toHaveBeenCalledOnce();
  });

  it("关闭回调替换了执行预留时不能用新句柄签发旧交接回执", async () => {
    const { server, context, inProject } = await boot();
    const { sessionId } = inProject;
    const record = context.sessions.get(sessionId)!;
    const old = vi.fn(async () => {});
    const next = vi.fn(async () => {});
    record.releaseRuntimeReservation = old;
    vi.spyOn(inProject, "close").mockImplementationOnce(async () => {
      record.releaseRuntimeReservation = next;
    });
    expect(await server.handleMessage({ id: 2, method: zcodeProtocolMethods.sessionReleaseIdle, params: { sessionId } }))
      .toHaveProperty("error");
    expect(next).not.toHaveBeenCalled();
    expect(context.sessionLifecycle!.hasPendingWork(sessionId)).toBe(true);
    expect(await request(server, zcodeProtocolMethods.workspaceCheckIdle, {})).toEqual({ idle: false });
  });

  it("关闭失败后不能凭 registry 缺席确认释放，不能提前释放预留", async () => {
    const { server, context, inProject } = await boot();
    const { sessionId } = inProject;
    const release = vi.fn(async () => {});
    context.sessions.get(sessionId)!.releaseRuntimeReservation = release;
    vi.spyOn(inProject, "close").mockRejectedValueOnce(new Error("close failed"));
    expect(await server.handleMessage({ id: 2, method: zcodeProtocolMethods.sessionReleaseIdle, params: { sessionId } }))
      .toHaveProperty("error");
    expect(await request(server, zcodeProtocolMethods.sessionReleaseIdle, { sessionId })).toEqual({ released: false });
    expect(await request(server, zcodeProtocolMethods.workspaceCheckIdle, {})).toEqual({ idle: false });
    expect(release).not.toHaveBeenCalled();
  });

  it("命令目标只能绑定入口的 record 和执行轮；迟到的 stop 不能借新轮授权", async () => {
    const { context, inProject } = await boot();
    const { host } = context.v4Gateway as unknown as { host: V4GatewayHost };
    const { sessionId } = inProject;
    const record = context.sessions.get(sessionId)!;
    const target = host.captureExecutionTarget!(sessionId)!;
    expect(target.isCurrent()).toBe(true);
    record.activeAbortController = new AbortController();
    expect(target.isCurrent()).toBe(false);
    context.sessions.delete(sessionId);
    const missing = host.captureExecutionTarget!(sessionId)!;
    context.sessions.set(sessionId, record);
    expect(missing.isCurrent()).toBe(false);
  });

  it("加入已有激活时重读预留后的历史，不拿 M0 覆盖修复结果或继承清理权", async () => {
    const { context, inProject } = await boot();
    const { host } = context.v4Gateway as unknown as { host: V4GatewayHost };
    const { sessionId } = inProject;
    const latest: never[] = [];
    const messages = vi.fn(async () => latest);
    context.deps.sessionStore = { messages } as unknown as NonNullable<typeof context.deps.sessionStore>;
    const before = context.sessions.get(sessionId)!;
    const result = await host.resumePersistedSession!(sessionId, undefined, before.workspace, undefined, []);
    expect(result.status === "resumed" && result.persistedMessages).toBe(latest);
    expect(result).not.toHaveProperty("disposeOnFailure");
    expect(messages).toHaveBeenCalledWith({ sessionID: sessionId });
    messages.mockImplementationOnce(async () => {
      context.sessions.set(sessionId, { ...before });
      return latest;
    });
    await expect(host.resumePersistedSession!(sessionId, undefined, before.workspace, undefined, []))
      .rejects.toThrow();
    expect(context.sessions.has(sessionId)).toBe(true);
  });

  it("预检只解释旧远程路径；预留失败或取得预留后身份改变均不修复、不启动", async () => {
    const { server, context } = await boot();
    const sessionId = "sess_cold_owner";
    const workspaceIdentity = "remote:wsl:Debian:dev:/home/dev/project";
    const workspace = { workspacePath: "/home/dev/project", workspaceKey: workspaceIdentity, workspaceIdentity };
    let identity = workspaceIdentity;
    const getSession = async () => ({
      id: sessionId, workspaceID: identity, directory: identity, path: identity,
      time: { created: 1, updated: 2 },
    });
    const release = vi.fn(async () => {});
    const repairRemoteSessionPaths = vi.fn(async () => true);
    const registerSessionRuntime = vi.fn(async () => {
      identity = "remote:wsl:Debian:other:/home/dev/project";
      return release;
    }).mockRejectedValueOnce(new Error("already reserved"));
    context.deps.sessionStore = {
      getSession, registerSessionRuntime, repairRemoteSessionPaths,
    } as unknown as NonNullable<typeof context.deps.sessionStore>;
    const create = vi.spyOn(context.deps, "createZCodeApp");
    const resume = () => request(server, zcodeProtocolMethods.sessionResume, { sessionId, workspace });
    await expect(resume()).rejects.toThrow("already reserved");
    expect(release).not.toHaveBeenCalled();
    await expect(resume()).rejects.toThrow("project.session-lineage-invalid");
    expect(registerSessionRuntime).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenCalledOnce();
    expect(repairRemoteSessionPaths).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("入册前归还失败只尝试一次，生命周期隔离该 ID，不准凭空注册表交接", async () => {
    const { server, context } = await boot();
    const sessionId = "sess_unreleased";
    const release = vi.fn(async () => { throw new Error("release failed"); });
    context.deps.sessionStore = {
      getSession: async () => null,
      registerSessionRuntime: async () => release,
    } as unknown as NonNullable<typeof context.deps.sessionStore>;
    await expect(request(server, zcodeProtocolMethods.sessionResume, { sessionId })).rejects.toThrow();
    expect(release).toHaveBeenCalledOnce();
    expect(context.sessionLifecycle!.hasPendingWork(sessionId)).toBe(true);
    expect(await request(server, zcodeProtocolMethods.workspaceCheckIdle, {})).toEqual({ idle: false });
    expect(await request(server, zcodeProtocolMethods.sessionReleaseIdle, { sessionId }))
      .toEqual({ released: false });
  });

  it("旧 resume 按规范化 ID 持有请求；删除预检期间关闭后不重新激活", async () => {
    const { server, context, inProject } = await boot();
    const { sessionId } = inProject;
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const check = vi.fn(async () => {}).mockImplementationOnce(() => {
      entered.resolve();
      return proceed.promise;
    });
    context.deps.sessionStore = { assertSessionNotDeleting: check } as unknown as NonNullable<typeof context.deps.sessionStore>;
    const initialize = vi.spyOn(context.sessionLifecycle!, "initialize");
    const pending = server.handleMessage({
      id: 2, method: zcodeProtocolMethods.sessionResume, params: { sessionId: ` ${sessionId}\t` },
    });
    try {
      await entered.promise;
      expect(check).toHaveBeenCalledWith(sessionId);
      expect(context.sessionRequestCounts?.get(sessionId)).toBe(1);
      expect(context.sessionResidentPool!.operationCount(sessionId)).toBe(1);
      expect(await request(server, zcodeProtocolMethods.sessionReleaseIdle, { sessionId })).toEqual({ released: false });
      expect(await request(server, zcodeProtocolMethods.sessionClose, { sessionId: ` ${sessionId} ` }))
        .toEqual({ closed: true });
    } finally {
      proceed.resolve();
    }
    expect(await pending).toMatchObject({ error: { code: -32009 } });
    expect(initialize).not.toHaveBeenCalled();
    expect(context.sessionRequestCounts?.has(sessionId)).toBe(false);
    expect(context.sessionResidentPool!.operationCount(sessionId)).toBe(0);
  });

  it.each(["record", "connection"])("旧 resume 快照等待时更换 %s，只拒绝迟到快照", async (change) => {
    const { server, context, inProject } = await boot();
    const { sessionId } = inProject;
    const original = context.sessions.get(sessionId)!;
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    vi.spyOn(inProject, "readTodos").mockImplementationOnce(async () => {
      entered.resolve();
      await proceed.promise;
      return [];
    });
    const close = vi.spyOn(inProject, "close");
    const pending = server.handleMessage({
      id: 2, method: zcodeProtocolMethods.sessionResume, params: { sessionId: ` ${sessionId} ` },
    });
    const current = change === "record" ? { ...original } : original;
    try {
      await entered.promise;
      if (change === "record") context.sessions.set(sessionId, current);
      else server.setNotificationSink(vi.fn());
    } finally {
      proceed.resolve();
    }
    expect(await pending).toMatchObject({ error: { code: -32009 } });
    expect(context.sessions.get(sessionId)).toBe(current);
    expect(close).not.toHaveBeenCalled();
  });

  it("旧 close 不排在旧写后；摘册后仍封住 resume，真实 Inbox 排空才归还预留，换接不签成功", async () => {
    const { server, context, inProject } = await boot();
    const { sessionId } = inProject;
    const params = { sessionId: ` ${sessionId} ` };
    const release = vi.fn(async () => {});
    context.sessions.get(sessionId)!.releaseRuntimeReservation = release;
    const writing = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const setMode = inProject.setMode.bind(inProject);
    vi.spyOn(inProject, "setMode").mockImplementationOnce(async (mode) => {
      writing.resolve();
      await proceed.promise;
      return setMode(mode);
    });
    const gateway = context.v4Gateway!;
    const draining = Promise.withResolvers<void>();
    const finish = gateway.finishSessionRelease.bind(gateway);
    vi.spyOn(gateway, "finishSessionRelease").mockImplementationOnce((id) => {
      draining.resolve();
      return finish(id);
    });
    const projection = vi.spyOn(gateway, "releaseSessionProjection");
    const notify = vi.spyOn(context, "notify");
    const write = server.handleMessage({
      id: 2, method: zcodeProtocolMethods.sessionSetMode, params: { ...params, mode: "plan" },
    });
    await writing.promise;
    const closing = request(server, zcodeProtocolMethods.sessionClose, params);
    const checked = Promise.withResolvers<void>();
    const resumeGate = Promise.withResolvers<void>();
    const initialize = vi.spyOn(context.sessionLifecycle!, "initialize");
    try {
      await draining.promise;
      expect(projection).toHaveBeenCalledWith(sessionId);
      expect(context.sessions.has(sessionId)).toBe(false);
      expect(context.sessionLifecycle!.isStopping(sessionId)).toBe(true);
      expect(release).not.toHaveBeenCalled();
      server.setNotificationSink(vi.fn());
      context.deps.sessionStore = {
        assertSessionNotDeleting: () => { checked.resolve(); return resumeGate.promise; },
        getSession: async () => null,
        messages: async () => [],
      } as unknown as NonNullable<typeof context.deps.sessionStore>;
      const resume = server.handleMessage({ id: 3, method: zcodeProtocolMethods.sessionResume, params });
      await Promise.race([checked.promise, resume]);
      proceed.resolve();
      expect(await write).toHaveProperty("result");
      expect(await closing).toEqual({ closed: false });
      expect(release).toHaveBeenCalledOnce();
      resumeGate.resolve();
      expect(await resume).toMatchObject({ error: { code: -32009 } });
      expect(initialize).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalledWith(expect.objectContaining({ method: "state.updated" }));
      expect(context.sessionRequestCounts?.has(sessionId)).toBe(false);
    } finally {
      proceed.resolve();
      resumeGate.resolve();
    }
  });

  it("旧 close 排空失败不签成功，不归还原预留", async () => {
    const { server, context, inProject } = await boot();
    const { sessionId } = inProject;
    const release = vi.fn(async () => {});
    context.sessions.get(sessionId)!.releaseRuntimeReservation = release;
    vi.spyOn(context.v4Gateway!, "finishSessionRelease").mockRejectedValueOnce(new Error("drain failed"));
    expect(await server.handleMessage({
      id: 2, method: zcodeProtocolMethods.sessionClose, params: { sessionId: ` ${sessionId} ` },
    })).toHaveProperty("error");
    expect(release).not.toHaveBeenCalled();
    expect(context.sessionLifecycle!.hasPendingWork(sessionId)).toBe(true);
  });

  it("后台取消迟到只结算原调用，不更新同号后继的状态", async () => {
    const { server, context, inProject } = await boot();
    const { sessionId } = inProject;
    const original = context.sessions.get(sessionId)!;
    const entered = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const cancel = vi.fn(async (taskId: string) => {
      entered.resolve();
      await proceed.promise;
      return { taskId, status: "cancelled" as const, cancelled: true };
    });
    inProject.cancelBackgroundTask = cancel;
    const notify = vi.spyOn(context, "notify");
    const pending = request(server, zcodeProtocolMethods.sessionCancelBackgroundTask, {
      sessionId: ` ${sessionId} `, taskId: "work",
    });
    const next = { ...original, app: { ...inProject, cancelBackgroundTask: vi.fn() } };
    try {
      await entered.promise;
      context.sessions.set(sessionId, next);
    } finally {
      proceed.resolve();
    }
    expect(await pending).toMatchObject({ taskId: "work", cancelled: true });
    expect(cancel).toHaveBeenCalledOnce();
    expect(next.app.cancelBackgroundTask).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalledWith(expect.objectContaining({ method: "state.updated" }));
    expect(context.sessions.get(sessionId)).toBe(next);
  });

  it("条件关闭不能越过在途命令、尚未发事件的首发持久化或原实例边界", async () => {
    const { server, context, inProject } = await boot();
    const { sessionId } = inProject;
    const record = context.sessions.get(sessionId)!;
    record.persistence = "deferred";
    const close = vi.spyOn(inProject, "close");
    const releaseDraft = () => request(server, zcodeProtocolMethods.sessionClose, {
      sessionId: ` ${sessionId} `, expectedPersistence: "deferred",
    });
    const commands = vi.spyOn(context.v4Gateway!, "hasResidencyBlockingCommands").mockReturnValue(true);
    expect(await releaseDraft()).toEqual({ closed: false });
    commands.mockRestore();
    const stale = releaseDraft();
    const replacement = { ...record };
    context.sessions.set(sessionId, replacement);
    expect(await stale).toEqual({ closed: false });
    vi.spyOn(inProject.runtime, "isSessionPersisted").mockReturnValue(true);
    expect(await releaseDraft()).toEqual({ closed: false });
    expect(replacement.persistence).toBe("immediate");
    expect(close).not.toHaveBeenCalled();
  });

  it("租约等待前绑定控制命令；即使原 record 未换也不能停止新轮", async () => {
    const { server, context, inProject } = await boot();
    const { sessionId } = inProject;
    const record = context.sessions.get(sessionId)!;
    const command = vi.spyOn(context.v4Gateway!, "handleCommand");
    record.activeAbortController = new AbortController();
    const stop = request(server, zcodeProtocolMethods.sessionStop, { sessionId: ` ${sessionId} ` });
    const v4 = server.handleMessage({
      id: 4, method: V4_METHODS.command,
      params: { type: "pauseGoal", sessionId, commandId: "old", payload: {} },
    });
    const next = new AbortController();
    record.activeAbortController = next;
    expect(await stop).toEqual({});
    expect(await v4).toMatchObject({ error: { code: -32009 } });
    expect(command).not.toHaveBeenCalled();
    expect(next.signal.aborted).toBe(false);
  });

  it("无 sessionId 的工作区生成只保护实际借用的实例，归还后可交接", async () => {
    const { server, context, inProject, inWorktree } = await boot();
    const { sessionId } = inProject;
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const selection = { providerId: "glm", modelId: "glm-4.6" };
    vi.spyOn(inProject, "generateWorkspaceText").mockImplementation(async () => {
      entered.resolve();
      await finish.promise;
      return { text: "done", selection, finishReason: "stop" as const };
    });
    const generating = request(server, zcodeProtocolMethods.workspaceGenerateText, {
      workspace: context.sessions.get(sessionId)!.workspace,
      selection, prompt: "draft", querySource: "git_commit_message",
    });
    try {
      await entered.promise;
      expect(await request(server, zcodeProtocolMethods.sessionReleaseIdle, { sessionId }))
        .toEqual({ released: false });
      expect(await request(server, zcodeProtocolMethods.sessionReleaseIdle, { sessionId: inWorktree.sessionId }))
        .toEqual({ released: true });
    } finally {
      finish.resolve();
    }
    expect(await generating).toMatchObject({ text: "done" });
    expect(await request(server, zcodeProtocolMethods.sessionReleaseIdle, { sessionId }))
      .toEqual({ released: true });
  });

  it.each(["cancel", "failure"])("工作区借用 %s 直到模型退出才归还原 record 的收尾租约", async (kind) => {
    const { server, context, inProject } = await boot();
    const { sessionId } = inProject;
    const record = context.sessions.get(sessionId)!;
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const operationId = "workspace-borrow";
    const selection = { providerId: "glm", modelId: "glm-4.6" };
    vi.spyOn(inProject, "generateWorkspaceText").mockImplementationOnce(async () => {
      started.resolve();
      await finish.promise;
      if (kind === "failure") throw new Error("model failed");
      return { text: "late", selection, finishReason: "stop" as const };
    });
    const generating = server.handleMessage({
      id: 2, method: zcodeProtocolMethods.workspaceGenerateText,
      params: { workspace: record.workspace, operationId, selection, prompt: "draft", querySource: "git_commit_message" },
    });
    try {
      await started.promise;
      if (kind === "cancel") {
        expect(await request(server, zcodeProtocolMethods.workspaceCancelGenerateText, { operationId }))
          .toMatchObject({ cancelled: true });
      }
      expect(record.residencyFinalizationCount).toBe(1);
      expect(await request(server, zcodeProtocolMethods.sessionReleaseIdle, { sessionId }))
        .toEqual({ released: false });
    } finally {
      finish.resolve();
    }
    expect(await generating).toHaveProperty("error");
    expect(record.residencyFinalizationCount).toBe(0);
    expect(await request(server, zcodeProtocolMethods.workspaceCheckIdle, {})).toEqual({ idle: true });
    expect(await request(server, zcodeProtocolMethods.sessionReleaseIdle, { sessionId }))
      .toEqual({ released: true });
  });

  it("shutdown 等待已经摘除实例的 lifecycle 收尾，未完成交接不回成功", async () => {
    const { server, context, inProject } = await boot();
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const { sessionId } = inProject;
    context.sessions.get(sessionId)!.releaseRuntimeReservation = () => {
      entered.resolve();
      return finish.promise;
    };
    const releasing = request(server, zcodeProtocolMethods.sessionReleaseIdle, { sessionId });
    await entered.promise;
    const done = vi.fn();
    const shutdown = server.shutdown().then(done);
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(done).not.toHaveBeenCalled();
    } finally {
      finish.resolve();
    }
    await shutdown;
    expect(await releasing).toEqual({ released: false });
  });

  it("同一 NDJSON 分包里尚未进入 handler 的请求也阻止空闲和交接", async () => {
    const { server, inProject } = await boot();
    const input = new PassThrough();
    const output = new PassThrough();
    const close = vi.spyOn(inProject, "close");
    const connection = new ZCodeProtocolNdjsonConnection({
      input, output, handleMessage: (message) => server.handleMessage(message),
    });
    const replies: unknown[] = [];
    output.on("data", (data: Buffer) => replies.push(JSON.parse(data.toString())));
    connection.start();
    const params = { sessionId: inProject.sessionId };
    input.end([
      { id: 1, method: zcodeProtocolMethods.sessionRead, params },
      { id: 2, method: zcodeProtocolMethods.workspaceCheckIdle, params: {} },
      { id: 3, method: zcodeProtocolMethods.sessionReleaseIdle, params },
    ].map((request) => JSON.stringify(request)).join("\n") + "\n");
    await connection.waitForClose();
    expect(replies).toContainEqual({ id: 2, result: { idle: false } });
    expect(replies).toContainEqual({ id: 3, result: { released: false } });
    expect(close).not.toHaveBeenCalled();
  });
  it("探测不占用自己的租约；一个后台任务阻止整机回收，但不阻塞其他会话交接", async () => {
    const { server, inWorktree, inProject } = await boot();
    const probe = () => request(server, zcodeProtocolMethods.workspaceCheckIdle, {});
    const release = (sessionId: string) =>
      request(server, zcodeProtocolMethods.sessionReleaseIdle, { sessionId });
    const close = vi.spyOn(inWorktree, "close");
    const busy = vi.spyOn(inWorktree.runtime, "hasResidencyBlockingWork").mockReturnValue(true);
    expect(await probe()).toEqual({ idle: false });
    expect(await release(inWorktree.sessionId)).toEqual({ released: false });
    expect(close).not.toHaveBeenCalled();
    expect(await release(inProject.sessionId)).toEqual({ released: true });
    busy.mockReturnValue(false);
    expect(await probe()).toEqual({ idle: true });
    expect(await release(inWorktree.sessionId)).toEqual({ released: true });
    expect(await release(inWorktree.sessionId)).toEqual({ released: true });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("已摘除 record 但关闭仍未完成时，不得二次移交或报告空闲", async () => {
    const { server, inWorktree } = await boot();
    const params = { sessionId: inWorktree.sessionId };
    let started!: () => void;
    let finish!: () => void;
    const closing = new Promise<void>((resolve) => { started = resolve; });
    const closed = new Promise<void>((resolve) => { finish = resolve; });
    const close = vi.spyOn(inWorktree, "close").mockImplementation(async () => {
      started();
      await closed;
    });
    const first = request(server, zcodeProtocolMethods.sessionReleaseIdle, params);
    try {
      await Promise.race([closing, first.then(() => { throw new Error("未等待 Runtime 关闭"); })]);
      expect(await server.handleMessage({
        id: 2, method: zcodeProtocolMethods.workspaceCheckIdle, params: {},
      })).toMatchObject({ result: { idle: false } });
      expect(await server.handleMessage({
        id: 3, method: zcodeProtocolMethods.sessionReleaseIdle, params,
      })).toMatchObject({ result: { released: false } });
    } finally {
      finish();
    }
    expect(await first).toEqual({ released: true });
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe("session/releaseUnderDirectory", () => {
  it("只卸载 cwd 位于目录内的空闲会话", async () => {
    const { server, inWorktree, inProject } = await boot();
    const closeWorktree = vi.spyOn(inWorktree, "close");
    const closeProject = vi.spyOn(inProject, "close");
    expect(
      await request(server, zcodeProtocolMethods.sessionReleaseUnderDirectory, {
        directory: WORKTREE,
      }),
    ).toEqual({ released: [inWorktree.sessionId], busy: [] });
    expect(closeWorktree).toHaveBeenCalled();
    expect(closeProject).not.toHaveBeenCalled();
  });

  it("任一会话忙时全部不卸载，返回忙的会话", async () => {
    const { server, inWorktree } = await boot();
    const close = vi.spyOn(inWorktree, "close");
    vi.spyOn(inWorktree.runtime, "hasResidencyBlockingWork").mockReturnValue(true);
    expect(
      await request(server, zcodeProtocolMethods.sessionReleaseUnderDirectory, {
        directory: WORKTREE,
      }),
    ).toEqual({ released: [], busy: [inWorktree.sessionId] });
    expect(close).not.toHaveBeenCalled();
  });

  it("首个实例关闭被阻塞时同批的其他实例也已同步摘除", async () => {
    const { server, context, inWorktree, inProject } = await boot();
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    vi.spyOn(inWorktree, "close").mockImplementation(async () => {
      entered.resolve();
      await finish.promise;
    });
    const releasing = request(server, zcodeProtocolMethods.sessionReleaseUnderDirectory, {
      directory: join("/fixture"),
    });
    try {
      await entered.promise;
      expect(context.sessions.has(inProject.sessionId)).toBe(false);
    } finally {
      finish.resolve();
    }
    expect(await releasing).toEqual({ released: [inWorktree.sessionId, inProject.sessionId], busy: [] });
  });

  it("同批首个摘除同步重入启动后一个会话时撤退，不强关执行中的实例", async () => {
    const { server, context, inWorktree, inProject } = await boot();
    const first = context.sessions.get(inWorktree.sessionId)!;
    const next = context.sessions.get(inProject.sessionId)!;
    const unsubscribe = first.unsubscribe;
    first.unsubscribe = () => {
      unsubscribe?.();
      next.activeAbortController = new AbortController();
    };
    const close = vi.spyOn(inProject, "close");
    expect(await server.handleMessage({
      id: 2, method: zcodeProtocolMethods.sessionReleaseUnderDirectory,
      params: { directory: join("/fixture") },
    })).toHaveProperty("error");
    expect(close).not.toHaveBeenCalled();
    expect(context.sessions.get(inProject.sessionId)).toBe(next);
    expect(next.activeAbortController?.signal.aborted).toBe(false);
  });

  it("目录内没有驻留会话时返回空结果", async () => {
    const { server } = await boot();
    expect(
      await request(server, zcodeProtocolMethods.sessionReleaseUnderDirectory, {
        directory: join("/fixture", "worktrees", "9999", "repo"),
      }),
    ).toEqual({ released: [], busy: [] });
  });
});

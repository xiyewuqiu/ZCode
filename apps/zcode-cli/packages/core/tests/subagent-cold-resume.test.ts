import { describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createSessionId,
  createTraceId,
  createTurnId,
  type Logger,
  type SessionId,
  type SubagentPort,
} from "@zcode/contracts";
import { AgentRuntime } from "../src/runtime.js";
import { getRuntimeAgentTeam } from "../src/subagent/runtime-task-registry.js";
import {
  createExploreSubagentPort,
  readSubagentRunMetadata,
  type ExploreSubagentPortOptions,
  type ExploreSubagentRuntimeRequest,
} from "../src/subagent/runner.js";
import { InMemoryRuntimeTaskRegistry, taskRegistrationToken } from "../src/runtime-task/registry.js";
import { createRecordingSubagentSessionStore } from "./subagent-test-store.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";

// 回归 2026-11-10：registry 只在进程内存里，App 重启、进程崩溃或 session 闲置被关闭后再打开，之前的
// 子代理都不在 registry 里，SendMessage 原来直接返回找不到。新 port 模拟冷恢复后的新 runtime，
// 两个 port 只共用输出目录（metadata.json）；新 port 只能从 transcript 记下的输出文件找到它。

const PARENT_SESSION = createSessionId("parent_cold_resume");

function requestBase(name: string, sessionId: SessionId = PARENT_SESSION) {
  const turnId = createTurnId(`turn_${name}`);
  return {
    sessionId,
    trace: { traceId: createTraceId(), sessionId, turnId },
    turnId,
    workingDirectory: "/tmp",
    workspaceRoot: "/tmp",
  };
}

function sendRequest(agentId: string, sessionId: SessionId = PARENT_SESSION) {
  return {
    ...requestBase(`send_${agentId}`, sessionId),
    message: "Continue the review.",
    parentToolCallId: `call_send_${agentId}`,
    to: agentId,
  };
}

// 上一代 runtime 留下一个子代理；running 表示进程崩溃时它还在跑，metadata.json 停在 running。
// 返回它的输出文件：真实运行里结算把它写进父 transcript 的 Agent part。
async function leaveAgent(kind: "completed" | "failed" | "stopped" | "running", agentId: string) {
  const outputRootDir = await mkdtemp(join(tmpdir(), "zcode-subagent-cold-resume-"));
  const runExploreAgent: ExploreSubagentPortOptions["runExploreAgent"] = async (request, opts) => {
    await request.onSessionReady?.();
    if (kind === "failed") throw new Error("Provider rate limited the request (HTTP 429)");
    if (kind === "completed") return { events: [], response: "Done.", traceId: "trace_done" };
    // stopped 等到被停止；running 一直不结束。
    return new Promise((_, reject) =>
      opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
    );
  };
  const port = createExploreSubagentPort({
    createAgentId: () => agentId,
    emitParentEvent: async () => {},
    enqueueParentTaskNotification: () => {},
    outputRootDir,
    runExploreAgent,
  });
  const run = {
    ...requestBase(`run_${agentId}`),
    agentType: "general-purpose",
    description: `Review for ${agentId}`,
    parentToolCallId: `call_agent_${agentId}`,
    prompt: "Review the module.",
  };
  if (kind === "completed" || kind === "failed") {
    await port.run(run).catch(() => undefined);
  } else {
    await port.start?.(run);
    if (kind === "stopped") await port.stopTask?.(agentId, { initiator: "user" });
  }
  return { agentId, outputRootDir, outputFile: join(outputRootDir, PARENT_SESSION, agentId, "output.txt") };
}

// 冷恢复后的新 runtime：registry 是空的；父会话 resume 时从 transcript 建好的 agentId → outputFile 索引
// 这里直接给出（inTranscript=false 表示 transcript 里没有它）。child session 的最后写入时间由 session store
// 给出，"missing" 表示没有这个 child session。新 port 用另一个输出根目录：路径只能来自索引，不按配置推算。
function nextPort(
  previous: { agentId: string; outputFile: string },
  childUpdatedAt: number | "missing",
  { inTranscript = true }: { inTranscript?: boolean } = {},
) {
  const resumed: ExploreSubagentRuntimeRequest[] = [];
  const info = vi.fn();
  const port = createExploreSubagentPort({
    emitParentEvent: async () => {},
    enqueueParentTaskNotification: () => {},
    findTranscriptAgentOutputFile: (agentId) =>
      inTranscript && agentId === previous.agentId ? previous.outputFile : undefined,
    logger: { debug() {}, info, warn() {}, error() {} } as unknown as Logger,
    outputRootDir: join(tmpdir(), `zcode-subagent-cold-resume-other-${crypto.randomUUID()}`),
    readChildSessionUpdatedAt: async () =>
      childUpdatedAt === "missing" ? undefined : childUpdatedAt,
    runExploreAgent: async (request) => {
      resumed.push(request);
      await request.onSessionReady?.();
      return { events: [], response: "Resumed findings.", traceId: "trace_cold_resumed" };
    },
  });
  // 找回结果只看 cold_restore 这一条 info 日志。
  const coldRestoreLogs = () =>
    info.mock.calls
      .map(([, context]) => context as Record<string, unknown>)
      .filter((context) => context?.event === "subagent.send_message.cold_restore");
  return { coldRestoreLogs, port, resumed };
}

// child 在本进程启动前就不再写入：running 是被进程退出中断的。
const BEFORE_THIS_PROCESS = performance.timeOrigin - 1_000;

describe("child runtime presence", () => {
  function fixture(outputRootDir: string, onCreate?: () => void) {
    const sessionStore = createRecordingSubagentSessionStore();
    const model = vi.fn(async () => ({
      finishReason: "stop" as const, text: "done", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    }));
    const runtime = createTestAgentRuntime(PARENT_SESSION, {
      mode: "build", workingDirectory: outputRootDir, workspacePath: outputRootDir,
      subagents: { outputRootDir }, titleGeneration: { enabled: false },
    }, {
      sessionStore, eventStore: createTestSessionEventStore(), modelFactory: createTestModelFactory({ generateText: model, onCreate }),
    });
    const port = (runtime as unknown as { subagentPort: SubagentPort }).subagentPort;
    const run = {
      ...requestBase("presence"), parentToolCallId: "delegate", agentType: "general-purpose",
      description: "Check ownership", prompt: "Check the module", workingDirectory: outputRootDir, workspaceRoot: outputRootDir,
    };
    return { sessionStore, runtime, port, run, model };
  }

  it.each(["foreground", "background"] as const)("does not materialize a cancelled %s reservation", async (kind) => {
    const dir = await mkdtemp(join(tmpdir(), "zcode-late-child-"));
    const { sessionStore, runtime, port, run, model } = fixture(dir);
    const acquired = Promise.withResolvers<SessionId>();
    const unblock = Promise.withResolvers<void>();
    const release = vi.fn(async () => {});
    sessionStore.registerSessionRuntime = async (id) => {
      acquired.resolve(id);
      await unblock.promise;
      return release;
    };
    const caller = new AbortController();
    try {
      const operation = kind === "foreground" ? port.run : port.start!;
      const pending = operation(run, { signal: caller.signal });
      const id = await acquired.promise;
      expect(id).not.toBe(PARENT_SESSION);
      caller.abort();
      await expect(pending).rejects.toThrow();
      expect(release).not.toHaveBeenCalled();
      unblock.resolve();
      await runtime.close();
      expect(release).toHaveBeenCalledOnce();
      expect(model).not.toHaveBeenCalled();
      expect(await sessionStore.getSession(id)).toBeNull();
    } finally {
      unblock.resolve();
      await runtime.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not construct or persist a child when its model factory cancels after admission", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zcode-child-cancel-construction-"));
    const caller = new AbortController();
    let admitted = false;
    const { sessionStore, runtime, port, run, model } = fixture(dir, () => {
      if (admitted) caller.abort();
    });
    const release = vi.fn(async () => {});
    const reserve = vi.fn(async (_id: SessionId) => {
      admitted = true;
      return release;
    });
    sessionStore.registerSessionRuntime = reserve;
    const closed = vi.spyOn(AgentRuntime.prototype, "close");
    try {
      await expect(port.run(run, { signal: caller.signal })).rejects.toThrow();
      await port.close?.();
      expect(reserve).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
      expect(closed).not.toHaveBeenCalled();
      expect(await sessionStore.getSession(reserve.mock.calls[0]![0])).toBeNull();
      expect(model).not.toHaveBeenCalled();
    } finally {
      closed.mockRestore();
      await runtime.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("retains the child credential through drain and retries only the failed release", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zcode-child-drain-"));
    const { sessionStore, runtime, port, run } = fixture(dir);
    const drain = Promise.withResolvers<void>();
    const original = AgentRuntime.prototype.close;
    let childCloses = 0;
    const close = vi.spyOn(AgentRuntime.prototype, "close").mockImplementation(async function (this: AgentRuntime) {
      if (this !== runtime) {
        childCloses++;
        await drain.promise;
      }
      await original.call(this);
    });
    const release = vi.fn(async () => {}).mockRejectedValueOnce(new Error("release unavailable"));
    const reserve = vi.fn(async (_id: SessionId) => release);
    sessionStore.registerSessionRuntime = reserve;
    try {
      const child = await port.run(run);
      expect(childCloses).toBe(1);
      expect(release).not.toHaveBeenCalled();
      await expect(port.sendMessage!(sendRequest(child.agentId))).resolves.toMatchObject({ status: "failed" });
      expect(reserve).toHaveBeenCalledOnce();
      drain.resolve();
      await runtime.close();
      expect(release).toHaveBeenCalledTimes(2);
      expect(childCloses).toBe(1);
    } finally {
      drain.resolve();
      close.mockRestore();
      await runtime.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("revokes the captured sink and drains steering before close while the report is pending", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zcode-child-steer-drain-"));
    const { sessionStore, runtime, port, run, model } = fixture(dir);
    const registry = (runtime as unknown as { runtimeTaskRegistry: InMemoryRuntimeTaskRegistry }).runtimeTaskRegistry;
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const steering = Promise.withResolvers<void>();
    const rejectSteer = Promise.withResolvers<void>();
    const reporting = Promise.withResolvers<void>();
    const report = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const close = vi.spyOn(AgentRuntime.prototype, "close");
    const steer = vi.spyOn(AgentRuntime.prototype, "steerTurn").mockImplementation(async () => {
      steering.resolve();
      await rejectSteer.promise;
      return { kind: "rejected", reason: "no_active_turn" } as const;
    });
    sessionStore.registerSessionRuntime = async () => async () => { released.resolve(); };
    model.mockImplementationOnce(async () => {
      entered.resolve();
      await finish.promise;
      return { finishReason: "stop" as const, text: "done", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    });
    try {
      const child = await port.start!(run);
      await entered.promise;
      const captured = registry.get(child.agentId)!.messageSink!;
      sessionStore.readTodos = async ({ sessionID }) => {
        if (sessionID === child.childSessionId && !registry.get(child.agentId)?.messageSink) {
          reporting.resolve();
          await report.promise;
        }
        return [];
      };
      const sending = port.sendMessage!(sendRequest(child.agentId));
      await steering.promise;
      finish.resolve();
      await reporting.promise;
      expect(close).not.toHaveBeenCalled();
      expect(registry.get(child.agentId)?.messageSink).toBeUndefined();
      rejectSteer.resolve();
      await expect(sending).resolves.toMatchObject({ status: "failed" });
      await released.promise;
      expect(close).toHaveBeenCalledOnce();
      expect(registry.get(child.agentId)?.status).toBe("running");
      // 报告仍未提交；即使旧引用绕过 registry，也不能再进会写 TurnSteerRejected 的 steerTurn。
      await expect(captured.send({ id: "stale", message: "late" })).rejects.toThrow("revoked");
      expect(steer).toHaveBeenCalledOnce();
      report.resolve();
      await expect(port.waitForTask!(child.agentId)).resolves.toMatchObject({ status: "completed" });
    } finally {
      finish.resolve();
      rejectSteer.resolve();
      report.resolve();
      close.mockRestore();
      steer.mockRestore();
      await runtime.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("retries the exact closed child credential on demand before a same-parent resume", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zcode-child-release-retry-"));
    const { sessionStore, runtime, port, run } = fixture(dir);
    const retryStarted = Promise.withResolvers<void>();
    const allowRetry = Promise.withResolvers<void>();
    const originalClose = AgentRuntime.prototype.close;
    let childCloses = 0;
    const closings = vi.spyOn(AgentRuntime.prototype, "close").mockImplementation(async function (this: AgentRuntime) {
      await originalClose.call(this);
      if (this !== runtime) childCloses++;
    });
    const releases: Array<ReturnType<typeof vi.fn<() => Promise<void>>>> = [];
    const reserve = vi.fn(async (_id: SessionId) => {
      const release = vi.fn(async () => {});
      releases.push(release);
      if (releases.length === 1) release
        .mockRejectedValueOnce(new Error("transient release failure"))
        .mockImplementationOnce(async () => {
          retryStarted.resolve();
          await allowRetry.promise;
        });
      return release;
    });
    sessionStore.registerSessionRuntime = reserve;
    try {
      const child = await port.run(run);
      const firstRelease = releases[0]!;
      await vi.waitFor(() => expect(firstRelease).toHaveBeenCalledOnce());
      expect(childCloses).toBe(1);
      const pending = port.sendMessage!(sendRequest(child.agentId));
      await retryStarted.promise;
      // 重试未完成时不能抢占原凭据、登记新代或重复 close。
      await expect(port.sendMessage!(sendRequest(child.agentId))).resolves.toMatchObject({ status: "failed" });
      expect(firstRelease).toHaveBeenCalledTimes(2);
      expect(reserve).toHaveBeenCalledOnce();
      expect(childCloses).toBe(1);
      expect(await port.getTask!(child.agentId)).toMatchObject({ status: "completed" });
      allowRetry.resolve();
      await expect(pending).resolves.toMatchObject({ status: "success", delivery: "resumed_background" });
      expect(reserve).toHaveBeenCalledTimes(2);
      await port.waitForTask!(child.agentId);
      await port.close!();
      expect(firstRelease).toHaveBeenCalledTimes(2);
      expect(releases[1]).toHaveBeenCalledOnce();
      expect(childCloses).toBe(2);
    } finally {
      allowRetry.resolve();
      closings.mockRestore();
      await runtime.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a hot resume held by standalone without running another child", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zcode-child-hot-"));
    const { sessionStore, runtime, port, run, model } = fixture(dir);
    const release = vi.fn(async () => {});
    const reserve = vi.fn(async (_id: SessionId) => release);
    sessionStore.registerSessionRuntime = reserve;
    try {
      const child = await port.run(run);
      await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
      const registry = (runtime as unknown as { runtimeTaskRegistry: InMemoryRuntimeTaskRegistry }).runtimeTaskRegistry;
      const before = (await port.getTask!(child.agentId))!;
      const original = registry.agentTeamRegistration(child.agentId);
      expect(typeof original).toBe("symbol");
      expect(before.status).toBe("completed");
      const held = new Error("standalone owns child");
      reserve.mockRejectedValueOnce(held);
      await expect(port.sendMessage!(sendRequest(child.agentId))).rejects.toBe(held);
      expect(reserve.mock.calls).toEqual([[before.childSessionId], [before.childSessionId]]);
      // 修复原因（2026-12-28）：热续接回滚还原全部业务字段，但可枚举的私有 patch 来源 symbol 必须换代。
      // 分别核验完整字符串键快照与真实登记，不能把旧控制权也当成应恢复的终态。
      const after = (await port.getTask!(child.agentId))!;
      expect(Object.fromEntries(Object.entries(after))).toStrictEqual(Object.fromEntries(Object.entries(before)));
      const restored = registry.agentTeamRegistration(child.agentId);
      expect(typeof restored).toBe("symbol");
      expect(restored).not.toBe(original);
      // getTask 的公开类型缺少必填的 type；只补任务种类，展开后的 patchOrigin 必须来自各自快照。
      const { type } = registry.get(child.agentId)!;
      expect(taskRegistrationToken({ type, ...before })).toBe(original);
      expect(taskRegistrationToken({ type, ...after })).toBe(restored);
      expect(model).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      await runtime.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("SendMessage after a cold resume", () => {
  it.each([
    ["completed", "completed", 0],
    ["failed", "failed", 0],
    ["stopped", "killed", 0],
    ["running", "failed", BEFORE_THIS_PROCESS],
  ] as const)(
    "resumes a %s agent of the previous runtime from its metadata",
    async (kind, status, childUpdatedAt) => {
      const agentId = `agent_cold_${kind}`;
      const previous = await leaveAgent(kind, agentId);
      const { coldRestoreLogs, port, resumed } = nextPort(previous, childUpdatedAt);

      const result = await port.sendMessage!(sendRequest(agentId));

      expect(result).toMatchObject({ status: "success", delivery: "resumed_background" });
      expect(coldRestoreLogs()).toEqual([
        expect.objectContaining({
          agentId,
          metadataStatus: kind,
          outcome: "snapshot_rebuilt",
          restoredStatus: status,
        }),
      ]);
      expect(result.message).toContain(`was stopped (${status})`);
      expect(resumed).toHaveLength(1);
      expect(resumed[0]).toMatchObject({
        prompt: "Continue the review.",
        resumeFromStore: true,
        sessionId: createSessionId(`subagent_${agentId}`),
      });
      expect((await port.waitForTask?.(agentId))?.status).toBe("completed");
      // 收尾先认领终态再写结果文件：等收尾结束（close 等全部登记的工作）再读文件。
      await port.close!();
      // 恢复的运行写回原来的输出目录：下次冷恢复按 transcript 记下的同一个路径读到最新状态。
      expect(await readFile(previous.outputFile, "utf8")).toContain("Resumed findings.");
      expect(await readSubagentRunMetadata(previous)).toMatchObject({ status: "completed" });
    },
  );

  it.each([
    [
      "that the transcript does not record",
      "completed",
      PARENT_SESSION,
      0,
      false,
      { outcome: "not_in_transcript" },
    ],
    // 路径来自 transcript，不随请求的会话变：metadata.json 里的 parentSessionId 对不上就不恢复。
    [
      "of another parent session",
      "completed",
      createSessionId("other"),
      0,
      true,
      { mismatch: ["parentSessionId"], outcome: "metadata_mismatch" },
    ],
    [
      "without a child session",
      "completed",
      PARENT_SESSION,
      "missing",
      true,
      { outcome: "child_session_missing" },
    ],
    // child 在本进程启动后还有写入：可能另一个进程正在运行它。
    [
      "still written after this process started",
      "running",
      PARENT_SESSION,
      Date.now(),
      true,
      { outcome: "may_be_running_elsewhere" },
    ],
  ] as const)(
    "does not find an agent %s",
    async (_case, kind, sessionId, childUpdatedAt, inTranscript, expectedLog) => {
      const { coldRestoreLogs, port, resumed } = nextPort(
        await leaveAgent(kind, "agent_cold_lookup"),
        childUpdatedAt,
        { inTranscript },
      );

      const result = await port.sendMessage!(sendRequest("agent_cold_lookup", sessionId));

      expect(result).toMatchObject({ status: "failed" });
      expect(result.error).toBe(
        "No agent named 'agent_cold_lookup' is reachable.\nUse the agentId returned in the Agent result to message a local agent.",
      );
      expect(resumed).toHaveLength(0);
      expect(coldRestoreLogs()).toEqual([
        expect.objectContaining({ agentId: "agent_cold_lookup", ...expectedLog }),
      ]);
    },
  );

  it("does not find an agent whose metadata.json is gone", async () => {
    const previous = await leaveAgent("completed", "agent_cold_cleaned");
    await rm(join(dirname(previous.outputFile), "metadata.json"));
    const { coldRestoreLogs, port, resumed } = nextPort(previous, 0);

    const result = await port.sendMessage!(sendRequest(previous.agentId));

    expect(result.error).toBe(
      `No agent named '${previous.agentId}' is reachable.\nUse the agentId returned in the Agent result to message a local agent.`,
    );
    expect(resumed).toHaveLength(0);
    expect(coldRestoreLogs()).toEqual([expect.objectContaining({ outcome: "no_metadata" })]);
  });

  it.each([
    "branch during lookup", "branch during metadata", "transient registration", "replacement sink", "changed transcript",
    "branch during child read", "removed transcript during child read", "cancelled child read", "child read failed", "unrelated change",
  ] as const)("fences a cold SendMessage across %s and releases its observer", async (scenario) => {
    const { agentId, outputFile, outputRootDir } = await leaveAgent("completed", "agent_cold_generation");
    const metadataFile = join(dirname(outputFile), "metadata.json");
    const original = await readFile(metadataFile, "utf8");
    const registry = new InMemoryRuntimeTaskRegistry();
    registry.setActiveBranchGeneration(4);
    const subscribe = registry.subscribe.bind(registry);
    const released = vi.fn();
    vi.spyOn(registry, "subscribe").mockImplementation((listener) => {
      const off = subscribe(listener);
      return () => { off(); released(); };
    });
    const caller = new AbortController();
    let indexed: string | undefined = outputFile;
    const readChild = vi.fn(async () => {
      if (scenario === "cancelled child read") caller.abort();
      if (scenario === "branch during child read") registry.setActiveBranchGeneration(5);
      if (scenario === "removed transcript during child read") indexed = undefined;
      if (scenario === "child read failed") throw new Error("child store failed");
      return 0;
    });
    const send = vi.fn(async () => "steered" as const);
    const run = vi.fn<ExploreSubagentPortOptions["runExploreAgent"]>(async (request) => {
      await request.onSessionReady?.();
      return { events: [], response: "resumed", traceId: request.traceContext.traceId };
    });
    const emit = vi.fn(async () => {});
    const notify = vi.fn(() => undefined);
    const port = createExploreSubagentPort({
      runtimeTaskRegistry: registry,
      findTranscriptAgentOutputFile: () => {
        if (scenario === "branch during lookup") registry.setActiveBranchGeneration(5);
        return indexed;
      },
      readChildSessionUpdatedAt: readChild,
      runExploreAgent: run,
      emitParentEvent: emit,
      enqueueParentTaskNotification: notify,
    });
    try {
      const pending = port.sendMessage!(sendRequest(agentId), { signal: caller.signal });
      // sendMessage 首次让出控制权在 metadata 读取；不靠延时制造竞态。
      if (scenario === "branch during metadata") {
        registry.setActiveBranchGeneration(5);
        registry.setActiveBranchGeneration(4);
      } else if (scenario === "changed transcript") {
        indexed = join(outputRootDir, "another", "output.txt");
      } else if (scenario === "transient registration" || scenario === "replacement sink") {
        registry.register({
          taskId: agentId, agentId, type: "local_agent", agentType: "general-purpose",
          parentSessionId: PARENT_SESSION, childSessionId: createSessionId(`subagent_${agentId}`),
          status: "running", executionId: "replacement", description: "replacement", startedAt: new Date(),
          outputFile, messageSink: { send },
        });
        if (scenario === "transient registration") registry.remove(agentId);
      } else if (scenario === "unrelated change") {
        registry.remove("another-agent");
      }
      if (scenario === "unrelated change") {
        await expect(pending).resolves.toMatchObject({ status: "success", delivery: "resumed_background" });
        await expect(registry.waitForTerminal(agentId)).resolves.toMatchObject({ status: "completed", branchGeneration: 4 });
        expect(run).toHaveBeenCalledOnce();
      } else {
        if (scenario === "child read failed") await expect(pending).rejects.toThrow("child store failed");
        else await expect(pending).resolves.toMatchObject({ status: "failed" });
        if (scenario === "replacement sink") {
          expect(registry.get(agentId)?.executionId).toBe("replacement");
        } else {
          expect(registry.get(agentId)).toBeUndefined();
        }
        expect(send).not.toHaveBeenCalled();
        expect(run).not.toHaveBeenCalled();
        expect(emit).not.toHaveBeenCalled();
        expect(notify).not.toHaveBeenCalled();
        expect(await readFile(metadataFile, "utf8")).toBe(original);
        if (!scenario.includes("child read")) expect(readChild).not.toHaveBeenCalled();
      }
      expect(released).toHaveBeenCalledOnce();
    } finally {
      if (scenario === "replacement sink") registry.remove(agentId);
      await port.close?.();
      await rm(outputRootDir, { recursive: true, force: true });
    }
  });

  it("starts one runtime when two SendMessage calls race for the same cold agent", async () => {
    const { port, resumed } = nextPort(await leaveAgent("completed", "agent_cold_race"), 0);

    const results = await Promise.all([
      port.sendMessage!(sendRequest("agent_cold_race")),
      port.sendMessage!(sendRequest("agent_cold_race")),
    ]);

    expect(resumed).toHaveLength(1);
    expect(results.filter((result) => result.delivery === "resumed_background")).toHaveLength(1);
    // 另一条到达时恢复的运行还没注册 sink，接不了消息：返回失败，不排队（07-subagent.md「SendMessage 当前范围」）。
    expect(results.find((result) => result.delivery !== "resumed_background")).toMatchObject({
      status: "failed",
      message: expect.stringContaining(
        "agent_cold_race could not take the message right now. Nothing was queued;",
      ),
    });
  });

  it.each(["available", "held by standalone"] as const)("resumes a persisted child only when its presence is available (%s)", async (presence) => {
    // 两个 runtime 只共用 session store 与输出目录：第一个关闭后（App 重启、session 闲置被关闭），
    // 第二个的 registry 是空的，event store 也是新的。
    const sessionId = createSessionId(`runtime-cold-resume-${crypto.randomUUID()}`);
    const sessionStore = createRecordingSubagentSessionStore();
    const releases: Array<ReturnType<typeof vi.fn<() => Promise<void>>>> = [];
    const reserve = vi.fn(async (_id: SessionId) => {
      const release = vi.fn(async () => {});
      releases.push(release);
      return release;
    });
    sessionStore.registerSessionRuntime = reserve;
    const config = {
      mode: "build" as const,
      workingDirectory: "/workspace/project",
      subagents: { outputRootDir: await mkdtemp(join(tmpdir(), "zcode-subagent-cold-runtime-")) },
    };
    const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
    let parentCalls = 0;
    const first = createTestAgentRuntime(sessionId, config, {
      eventStore: createTestSessionEventStore(),
      sessionStore,
      modelFactory: createTestModelFactory({
        async generateText(_request: unknown, observation: any) {
          if (observation.invocationContext?.metadata?.querySource === "subagent") {
            return { finishReason: "stop", text: "Findings: module A is fine.", usage };
          }
          parentCalls++;
          if (parentCalls > 1) return { finishReason: "stop", text: "parent done", usage };
          const input = { description: "Review", prompt: "Review.", subagent_type: "Explore" };
          return {
            finishReason: "tool-calls",
            text: "",
            toolCalls: [{ id: "call_cold_explore", name: "Agent", input }],
            usage,
          };
        },
      } as never),
    });
    await first.executeTurn("Use an explore agent to review the module");
    // Agent 在 compact 之前派生：resume 后 active 分支从 compact 处开始，索引用全部消息才找得到它。
    await first.executeTurn("/compact");
    const [agentId] = Object.keys(
      (first as unknown as { runtimeTaskRegistry: { all(): object } }).runtimeTaskRegistry.all(),
    );
    await first.close();

    const resumedChildMessages: string[] = [];
    const second = createTestAgentRuntime(sessionId, config, {
      eventStore: createTestSessionEventStore(),
      sessionStore,
      modelFactory: createTestModelFactory({
        async generateText(request: { messages: unknown }) {
          resumedChildMessages.push(JSON.stringify(request.messages));
          return { finishReason: "stop", text: "Final review report.", usage };
        },
      } as never),
    });
    // 冷恢复的索引在 resume 时从父 transcript 建：之后才能按 agentId 找到上一代的子代理。
    await second.resumeFromStore();
    const subagentPort = (second as unknown as { subagentPort: SubagentPort }).subagentPort;
    await getRuntimeAgentTeam(second)!.recoverSnapshot();
    expect(reserve).toHaveBeenCalledOnce();
    expect(releases[0]).toHaveBeenCalledOnce();
    const childId = createSessionId(`subagent_${agentId}`);
    expect(reserve.mock.calls[0]).toEqual([childId]);
    if (presence === "held by standalone") {
      const metadata = join(config.subagents.outputRootDir, sessionId, agentId!, "metadata.json");
      const original = await readFile(metadata, "utf8");
      const held = new Error("standalone owns persisted child");
      reserve.mockRejectedValueOnce(held);
      await expect(subagentPort.sendMessage!(sendRequest(agentId!, sessionId))).rejects.toBe(held);
      await second.close();
      expect(resumedChildMessages).toEqual([]);
      expect(await readFile(metadata, "utf8")).toBe(original);
      expect(releases).toHaveLength(1);
    } else {
      const result = await subagentPort.sendMessage!(sendRequest(agentId!, sessionId));
      expect(result).toMatchObject({ status: "success", delivery: "resumed_background" });
      expect(await subagentPort.waitForTask!(agentId!)).toMatchObject({ status: "completed" });
      expect(resumedChildMessages[0]).toContain("Findings: module A is fine.");
      expect(resumedChildMessages[0]).toContain("Continue the review.");
      await second.close();
      expect(releases[1]).toHaveBeenCalledOnce();
    }
    expect(reserve.mock.calls).toEqual([[childId], [childId]]);
    expect(releases[0]).toHaveBeenCalledOnce();
    await rm(config.subagents.outputRootDir, { recursive: true, force: true });
  });
});

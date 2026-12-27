import { getEventListeners } from "node:events";
import { describe, expect, it } from "vitest";
import {
  AWAIT_MEMBERS_DEFAULT_TIMEOUT_MS,
  AWAIT_MEMBERS_MAX_TIMEOUT_MS,
  AWAIT_MEMBERS_MIN_TIMEOUT_MS,
  AWAIT_MEMBERS_PROVIDER_DESCRIPTION,
  AWAIT_MEMBERS_TOOL_NAME,
  AwaitMembersInputSchema,
  type AwaitMembersResult,
} from "@zcode/contracts";
import {
  InMemoryRuntimeTaskRegistry,
  type RuntimeTaskSnapshot,
} from "../src/runtime-task/registry.js";
import { resolveRuntimeDisallowedTools } from "../src/runtime/helpers/tool-allowlist.js";
import {
  awaitMembersToolEntry,
  formatAwaitMembersModelContent,
} from "../src/tool/handlers/await-members.js";
import { registerBuiltInTools } from "../src/tool/handlers/index.js";
import { createToolRegistry } from "../src/tool/registry.js";
import type { AgentRuntimeConfig } from "../src/runtime/types.js";
import type { ToolExecutionContext } from "../src/tool/types.js";

function runtimeTask(overrides: Partial<RuntimeTaskSnapshot> = {}): RuntimeTaskSnapshot {
  return {
    taskId: "agent_1",
    agentId: "agent_1",
    agentType: "general-purpose",
    description: "Audit tests",
    status: "running",
    startedAt: new Date("2026-12-26T00:00:00.000Z"),
    type: "local_agent",
    taskType: "local_agent",
    isBackgrounded: true,
    outputFile: "/tmp/zcode-agents/sess/agent_1/output.txt",
    ...overrides,
  };
}

function registryWith(...tasks: RuntimeTaskSnapshot[]): InMemoryRuntimeTaskRegistry {
  const registry = new InMemoryRuntimeTaskRegistry();
  for (const task of tasks) registry.register(task);
  return registry;
}

function runtimeConfig(patch: Partial<AgentRuntimeConfig>): AgentRuntimeConfig {
  return patch as AgentRuntimeConfig;
}

function toolContext(
  registry: InMemoryRuntimeTaskRegistry | undefined,
  overrides: Partial<ToolExecutionContext> = {},
): ToolExecutionContext {
  return {
    abortSignal: new AbortController().signal,
    ...(registry === undefined ? {} : { runtimeTaskRegistry: registry }),
    sessionId: "sess_await_members" as never,
    toolCallId: "tool_await_members",
    traceId: "trace_await_members" as never,
    workingDirectory: "/tmp",
    workspaceRoot: "/tmp",
    ...overrides,
  };
}

async function runAwait(
  input: Record<string, unknown>,
  context: ToolExecutionContext,
): Promise<AwaitMembersResult> {
  return (await awaitMembersToolEntry.handler(input, context)) as AwaitMembersResult;
}

/** 包一层 waitForTerminal，拿到 handler 交给 registry 的 signal（listener 清理只能从这里断言）。 */
function instrumentWaitSignals(registry: InMemoryRuntimeTaskRegistry): AbortSignal[] {
  const signals: AbortSignal[] = [];
  const waitForTerminal = registry.waitForTerminal.bind(registry);
  registry.waitForTerminal = (id, options) => {
    if (options?.signal) signals.push(options.signal);
    return waitForTerminal(id, options);
  };
  return signals;
}

function abortListenerCount(signal: AbortSignal): number {
  return getEventListeners(signal, "abort").length;
}

describe("await_members tool", () => {
  it("declares the provider contract and the bounded input schema", () => {
    const registry = createToolRegistry();
    registry.register(awaitMembersToolEntry);

    expect(registry.get(AWAIT_MEMBERS_TOOL_NAME)?.metadata.description).toBe(
      AWAIT_MEMBERS_PROVIDER_DESCRIPTION,
    );
    expect(awaitMembersToolEntry.metadata).toMatchObject({
      readOnly: true,
      concurrentSafe: true,
      needsApproval: false,
      sideEffectScope: "none",
      shouldDefer: true,
    });
    // 等待预算由 timeoutMs 决定；工具级超时不能先把长预算的等待砍断。
    expect(awaitMembersToolEntry.timeout).toEqual({ kind: "none" });

    expect(AwaitMembersInputSchema.parse({ members: ["agent_1"] })).toEqual({
      members: ["agent_1"],
      timeoutMs: AWAIT_MEMBERS_DEFAULT_TIMEOUT_MS,
      mode: "wait",
    });
    expect(
      AwaitMembersInputSchema.safeParse({ members: ["agent_1"], timeoutMs: AWAIT_MEMBERS_MIN_TIMEOUT_MS - 1 })
        .success,
    ).toBe(false);
    expect(
      AwaitMembersInputSchema.safeParse({ members: ["agent_1"], timeoutMs: AWAIT_MEMBERS_MAX_TIMEOUT_MS + 1 })
        .success,
    ).toBe(false);
    expect(
      AwaitMembersInputSchema.safeParse({ members: Array.from({ length: 33 }, (_, i) => `m_${i}`) })
        .success,
    ).toBe(false);
  });

  it("returns immediately when every member is already terminal, without registering a waiter", async () => {
    const registry = registryWith(
      runtimeTask({
        status: "completed",
        output: completedAgentOutput("all tests pass"),
        completedAt: new Date("2026-12-26T00:00:01.000Z"),
      }),
      runtimeTask({ taskId: "agent_2", agentId: "agent_2", description: "Fix parser", status: "failed", error: "boom" }),
    );
    const signals = instrumentWaitSignals(registry);

    const result = await runAwait(
      { members: ["agent_1", "agent_2"] },
      toolContext(registry),
    );

    expect(signals).toEqual([]);
    expect(result).toEqual({
      mode: "wait",
      accepted: false,
      timedOut: false,
      members: [
        {
          member: "agent_1",
          status: "completed",
          title: "Audit tests",
          summary: "all tests pass",
          outputFile: "/tmp/zcode-agents/sess/agent_1/output.txt",
        },
        {
          member: "agent_2",
          status: "failed",
          title: "Fix parser",
          outputFile: "/tmp/zcode-agents/sess/agent_1/output.txt",
          error: "boom",
        },
      ],
    });
  });

  it("waits for the remaining members and reports each real terminal status", async () => {
    const registry = registryWith(
      runtimeTask({ status: "completed", output: completedAgentOutput("done") }),
      runtimeTask({ taskId: "agent_2", agentId: "agent_2", description: "Second", status: "running" }),
    );
    const signals = instrumentWaitSignals(registry);

    const resultPromise = runAwait({ members: ["agent_1", "agent_2"] }, toolContext(registry));
    // handler 的同步段已经注册好 waiter：这里改 registry 就是一次真实的终态结算。
    registry.update("agent_2", (task) => ({ ...task, status: "killed", error: "stopped" }));
    const result = await resultPromise;

    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(true);
    // 完成后 waiter 自己摘掉 abort listener，不留给下一次调用。
    expect(abortListenerCount(signals[0]!)).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.members.map((member) => [member.member, member.status])).toEqual([
      ["agent_1", "completed"],
      ["agent_2", "killed"],
    ]);
  });

  it("returns a partial result with timedOut when the shared budget expires", async () => {
    const registry = registryWith(
      runtimeTask({ status: "completed", output: completedAgentOutput("done") }),
      runtimeTask({ taskId: "agent_2", agentId: "agent_2", description: "Still working", status: "running" }),
    );
    const signals = instrumentWaitSignals(registry);
    const controller = new AbortController();

    const result = await runAwait(
      { members: ["agent_1", "agent_2"], timeoutMs: 120 },
      toolContext(registry, { abortSignal: controller.signal }),
    );

    expect(result.timedOut).toBe(true);
    expect(result.members).toEqual([
      {
        member: "agent_1",
        status: "completed",
        title: "Audit tests",
        summary: "done",
        outputFile: "/tmp/zcode-agents/sess/agent_1/output.txt",
      },
      {
        member: "agent_2",
        status: "running",
        title: "Still working",
      },
    ]);
    expect(result.message).toContain("budget expired");
    expect(result.message).toContain("do not poll");
    // 超时也是 abort：内部 signal 被取消，waiter 与它的 listener 全部清掉。
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(true);
    expect(abortListenerCount(signals[0]!)).toBe(0);
    // 调用方 signal 上只挂过我们自己那一个 listener，出口处必须摘掉。
    expect(abortListenerCount(controller.signal)).toBe(0);
  });

  it("returns accepted immediately in background mode and leaves the notification channel alone", async () => {
    const registry = registryWith(runtimeTask({ status: "running" }));
    const signals = instrumentWaitSignals(registry);
    const changes: string[] = [];
    registry.subscribe(() => changes.push("changed"));

    const result = await runAwait(
      { members: ["agent_1"], mode: "background" },
      toolContext(registry),
    );

    expect(signals).toEqual([]);
    expect(result).toEqual({
      mode: "background",
      accepted: true,
      timedOut: false,
      members: [
        {
          member: "agent_1",
          status: "running",
          title: "Audit tests",
        },
      ],
    });
    // 工具是只读的：没有认领通知，也没有动任务状态。
    expect(registry.get("agent_1")?.notified).toBeUndefined();
    expect(registry.get("agent_1")?.status).toBe("running");

    // 既有完成通道照旧工作：registry 仍是那份事实源，终态变化会通知到订阅方。
    registry.update("agent_1", (task) => ({ ...task, status: "completed" }));
    expect(changes.length).toBeGreaterThan(0);
    expect(registry.get("agent_1")?.status).toBe("completed");
    expect(registry.get("agent_1")?.notified).toBeUndefined();
  });

  it("deduplicates members and reports unknown ids without creating tasks", async () => {
    const registry = registryWith(runtimeTask({ status: "completed", output: completedAgentOutput("x") }));
    const before = Object.keys(registry.all()).sort();

    const result = await runAwait(
      { members: ["agent_1", "agent_1", "ghost", " agent_1 "] },
      toolContext(registry),
    );

    expect(result.members.map((member) => [member.member, member.status])).toEqual([
      ["agent_1", "completed"],
      ["ghost", "unknown"],
    ]);
    expect(result.message).toContain("ghost");
    expect(result.message).toContain("nothing was created or guessed");
    // 未知 id 不猜、不新建：registry 条目一个都不多。
    expect(Object.keys(registry.all()).sort()).toEqual(before);
  });

  it("fails recoverably when members is only whitespace", async () => {
    const registry = registryWith(runtimeTask({ status: "running" }));

    const result = (await awaitMembersToolEntry.handler(
      { members: ["   "] },
      toolContext(registry),
    )) as { result: false; message: string };

    expect(result.result).toBe(false);
    expect(result.message).toContain("at least one non-empty task ID");
  });

  it("rejects with an AbortError on caller abort and leaves no listeners behind", async () => {
    const registry = registryWith(runtimeTask({ status: "running" }));
    const signals = instrumentWaitSignals(registry);
    const controller = new AbortController();

    const promise = runAwait(
      { members: ["agent_1"], timeoutMs: 60_000 },
      toolContext(registry, { abortSignal: controller.signal }),
    );
    // waiter 已注册；取消不是超时，必须抛错而不是返回 partial。
    controller.abort();

    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(true);
    expect(abortListenerCount(signals[0]!)).toBe(0);
    expect(abortListenerCount(controller.signal)).toBe(0);
  });

  it("surfaces a parked member as running and keeps waiting until it settles", async () => {
    const parked = registryWith(
      runtimeTask({ status: "running", parked: true }),
    );
    const timeoutResult = await runAwait(
      { members: ["agent_1"], timeoutMs: 120 },
      toolContext(parked),
    );
    // parked 不是终态：继续等，并在结果里标出来，免得模型当成卡住。
    expect(timeoutResult.timedOut).toBe(true);
    expect(timeoutResult.members[0]).toMatchObject({ status: "running", parked: true });

    const resumed = registryWith(runtimeTask({ status: "running", parked: true }));
    const promise = runAwait({ members: ["agent_1"], timeoutMs: 60_000 }, toolContext(resumed));
    resumed.update("agent_1", (task) => {
      const { parked: _parked, ...rest } = task;
      return { ...rest, status: "completed", output: completedAgentOutput("resumed result") };
    });
    const result = await promise;

    expect(result.timedOut).toBe(false);
    expect(result.members[0]).toMatchObject({ status: "completed", summary: "resumed result" });
    expect(result.members[0]).not.toHaveProperty("parked");
  });

  it("reports unknown when a member is removed from the registry while waiting", async () => {
    const registry = registryWith(runtimeTask({ status: "running" }));

    const promise = runAwait({ members: ["agent_1"], timeoutMs: 60_000 }, toolContext(registry));
    registry.remove("agent_1");
    const result = await promise;

    expect(result.timedOut).toBe(false);
    expect(result.members).toEqual([{ member: "agent_1", status: "unknown" }]);
  });

  it("merges out-of-order handoffs once without adopting replacement executions", async () => {
    const registry = registryWith(
      runtimeTask({ taskId: "a", executionId: "a1" }),
      runtimeTask({ taskId: "b", executionId: "b1" }),
      runtimeTask({ taskId: "c", executionId: "c1" }),
    );
    const signals = instrumentWaitSignals(registry);
    const result = runAwait({ members: ["a", "b", "b", "c", "absent"] }, toolContext(registry));
    registry.update("b", (task) => ({
      ...task, status: "failed", resultText: "partial\n report", error: "original failure", outputFile: undefined,
    }));
    registry.remove("c");
    registry.register(runtimeTask({ taskId: "c", executionId: "c2", status: "completed" }));
    registry.register(runtimeTask({ taskId: "absent", status: "completed" }));
    registry.register(runtimeTask({ taskId: "b", executionId: "b2" }));
    registry.update("a", (task) => ({ ...task, status: "killed" }));
    const handoff = await result;
    expect(handoff.members).toEqual([
      { member: "a", status: "killed", title: "Audit tests" },
      { member: "b", status: "failed", title: "Audit tests", summary: "partial report", error: "original failure" },
      { member: "c", status: "unknown" },
      { member: "absent", status: "unknown" },
    ]);
    expect(signals).toHaveLength(3);
    expect(new Set(signals).size).toBe(1);
    expect(registry.get("b")?.notified).toBeUndefined();
    expect(formatAwaitMembersModelContent(handoff)).not.toContain("<task-notification>");
  });

  it("keeps the settled report but not its reused path, and rejects a replacement terminal", async () => {
    const registry = registryWith(
      runtimeTask({ taskId: "first", executionId: "v1" }),
      runtimeTask({ taskId: "second", executionId: "v2", parked: true }),
      // 有 executionId 的 Agent 不允许原地改分支；旧式无执行号记录仍需单独核对分支。
      runtimeTask({ taskId: "third" }),
    );
    const ctx = toolContext(registry);
    const result = runAwait({ members: ["first", " second ", "second", "third"] }, ctx);
    registry.update("first", (task) => ({
      ...task, status: "completed", output: completedAgentOutput("old findings"),
    }));
    registry.register(runtimeTask({ taskId: "first", executionId: "new" }));
    registry.register(runtimeTask({ taskId: "second", executionId: "new", status: "completed" }));
    // 修复原因（2026-12-27）：跨分支必须先撤原登记；直接覆盖会被 registry 拒绝，根本没模拟换代。
    registry.remove("third");
    registry.register(runtimeTask({ taskId: "third", branchGeneration: 1, status: "completed" }));
    expect((await result).members).toEqual([
      { member: "first", status: "completed", title: "Audit tests", summary: "old findings" },
      { member: "second", status: "unknown" },
      { member: "third", status: "unknown" },
    ]);
    expect(abortListenerCount(ctx.abortSignal)).toBe(0);
  });

  it("detaches only branch-scoped observers and never publishes the inactive report", async () => {
    const registry = registryWith(runtimeTask());
    const owner = registry.waitForTerminal("agent_1");
    const observation = runAwait({ members: ["agent_1"], timeoutMs: 100 }, toolContext(registry));
    registry.setActiveBranchGeneration(1);
    const expected = [{ member: "agent_1", status: "unknown" }];
    expect(await observation).toMatchObject({ timedOut: false, members: expected });
    expect(registry.get("agent_1")?.status).toBe("running");
    registry.update("agent_1", (entry) => ({ ...entry, status: "completed", resultText: "old branch" }));
    expect((await owner)?.status).toBe("completed");
    expect((await runAwait({ members: ["agent_1"], mode: "background" }, toolContext(registry))).members).toEqual(expected);
    expect(registry.get("agent_1")?.notified).toBeUndefined();
  });

  it("rejects a terminal receipt from a new registration with identical scalar identity", async () => {
    const registry = registryWith(runtimeTask({ executionId: "same" }));
    registry.waitForTerminal = async (id) => {
      registry.remove(id);
      registry.register(runtimeTask({ executionId: "same", status: "completed", resultText: "other" }));
      return registry.get(id);
    };
    const result = await runAwait({ members: ["agent_1"] }, toolContext(registry));
    expect(result.members).toEqual([{ member: "agent_1", status: "unknown" }]);
  });

  it("never attaches a later waiter to a different execution or another parent", async () => {
    const registry = registryWith(
      runtimeTask({ taskId: "a", executionId: "original" }),
      runtimeTask({ taskId: "b", executionId: "before" }),
      runtimeTask({ taskId: "foreign", parentSessionId: "other-session" as never, status: "failed", error: "private" }),
    );
    const wait = registry.waitForTerminal.bind(registry);
    const watched: string[] = [];
    registry.waitForTerminal = (id, options) => {
      watched.push(id);
      if (id === "a") registry.register(runtimeTask({ taskId: "b", executionId: "replacement" }));
      return wait(id, options);
    };
    const batch = runAwait({ members: ["a", " b ", "b", "foreign"], timeoutMs: 100 }, toolContext(registry));
    registry.update("a", (task) => ({ ...task, status: "completed" }));
    const result = await batch;
    expect(watched).toEqual(["a"]);
    expect(result.timedOut).toBe(false);
    expect(result.members.slice(1)).toEqual([
      { member: "b", status: "unknown" }, { member: "foreign", status: "unknown" },
    ]);
    expect(formatAwaitMembersModelContent(result)).not.toContain("private");
  });

  it("stops attaching waiters when cancellation reenters the batch", async () => {
    const registry = registryWith(runtimeTask(), runtimeTask({ taskId: "next" }));
    const caller = new AbortController();
    const wait = registry.waitForTerminal.bind(registry);
    const watched: string[] = [];
    registry.waitForTerminal = (id, options) => {
      watched.push(id);
      const pending = wait(id, options);
      caller.abort();
      return pending;
    };
    await expect(runAwait({ members: ["agent_1", "next"] }, toolContext(registry, {
      abortSignal: caller.signal,
    }))).rejects.toMatchObject({ name: "AbortError" });
    expect(watched).toEqual(["agent_1"]);
    expect(abortListenerCount(caller.signal)).toBe(0);
  });

  it("rejects a nonterminal waiter receipt and releases its parked sibling", async () => {
    const registry = registryWith(runtimeTask({ parked: true }), runtimeTask({ taskId: "broken" }));
    const signals = instrumentWaitSignals(registry);
    const wait = registry.waitForTerminal.bind(registry);
    registry.waitForTerminal = (id, options) => id === "broken" ? Promise.resolve(registry.get(id)) : wait(id, options);
    await expect(runAwait({ members: ["agent_1", "broken"], timeoutMs: 100 }, toolContext(registry)))
      .rejects.toThrow("non-terminal");
    expect(abortListenerCount(signals[0]!)).toBe(0);
  });

  it("only refreshes same-run parked members at the shared deadline", async () => {
    const registry = registryWith(
      runtimeTask({ taskId: "a", executionId: "a1" }),
      runtimeTask({ taskId: "b", executionId: "b1" }),
      runtimeTask({ taskId: "c", executionId: "c1" }),
    );
    const signals = instrumentWaitSignals(registry);
    const result = runAwait({ members: ["a", "a", "b", "c"], timeoutMs: 100 }, toolContext(registry));
    registry.update("a", (task) => ({ ...task, parked: true }));
    registry.register(runtimeTask({ taskId: "b", executionId: "b2", parked: true }));
    registry.update("c", (task) => ({ ...task, status: "cancelled", error: "cancelled" }));
    const batch = await result;
    expect(batch.timedOut).toBe(true);
    expect(batch.members).toEqual([
      { member: "a", status: "running", title: "Audit tests", parked: true },
      { member: "b", status: "unknown" },
      { member: "c", status: "cancelled", title: "Audit tests", error: "cancelled" },
    ]);
    expect(signals).toHaveLength(3);
    expect(abortListenerCount(signals[0]!)).toBe(0);
    expect(formatAwaitMembersModelContent(batch)).toContain('parked="true"');
  });

  it("does not keep the caller or remaining waiters alive behind an unresponsive port", async () => {
    const registry = registryWith(runtimeTask({ parked: true }), runtimeTask({ taskId: "stuck" }));
    const signals = instrumentWaitSignals(registry);
    const wait = registry.waitForTerminal.bind(registry);
    const stuck = new Promise<RuntimeTaskSnapshot | undefined>(() => {});
    registry.waitForTerminal = (id, options) => id === "stuck" ? stuck : wait(id, options);
    const caller = new AbortController();
    const result = runAwait({ members: ["agent_1", "stuck"] }, toolContext(registry, { abortSignal: caller.signal }));
    caller.abort(new Error("cancelled"));
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(abortListenerCount(caller.signal)).toBe(0);
    expect(abortListenerCount(signals[0]!)).toBe(0);
    expect(registry.get("agent_1")?.parked).toBe(true);

    const partial = await runAwait({ members: ["agent_1", "stuck"], timeoutMs: 100 }, toolContext(registry));
    expect(partial.timedOut).toBe(true);
    expect(partial.members.map(({ status }) => status)).toEqual(["running", "running"]);
    expect(abortListenerCount(signals[1]!)).toBe(0);
  });

  it("does not turn an undefined waiter rejection into a successful batch", async () => {
    const registry = registryWith(runtimeTask(), runtimeTask({ taskId: "broken" }));
    const signals = instrumentWaitSignals(registry);
    const wait = registry.waitForTerminal.bind(registry);
    registry.waitForTerminal = (id, options) =>
      id === "broken" ? Promise.reject(undefined) : wait(id, options);
    const ctx = toolContext(registry);
    await expect(runAwait({ members: ["agent_1", "broken"] }, ctx)).rejects.toBeUndefined();
    expect(abortListenerCount(signals[0]!)).toBe(0);
    expect(abortListenerCount(ctx.abortSignal)).toBe(0);
  });

  it("honors cancellation before handing back an already settled batch", async () => {
    const registry = registryWith(runtimeTask({ status: "completed" }));
    const caller = new AbortController();
    const result = runAwait({ members: ["agent_1"] }, toolContext(registry, { abortSignal: caller.signal }));
    caller.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
  });

  it("propagates waiter faults and releases all siblings instead of reporting success", async () => {
    const registry = registryWith(runtimeTask(), runtimeTask({ taskId: "broken" }));
    const signals = instrumentWaitSignals(registry);
    const wait = registry.waitForTerminal.bind(registry);
    const fault = new Error("registry unavailable");
    registry.waitForTerminal = (id, options) => id === "broken" ? Promise.reject(fault) : wait(id, options);
    await expect(runAwait({ members: ["agent_1", "broken"] }, toolContext(registry))).rejects.toBe(fault);
    expect(signals[0]!.aborted).toBe(true);
    expect(abortListenerCount(signals[0]!)).toBe(0);
  });

  it.each(["wait", "background"])("rejects already cancelled %s even on the fast path", async (mode) => {
    const registry = registryWith(runtimeTask({ status: "completed" }));
    await expect(runAwait({ members: ["agent_1"], mode }, toolContext(registry, {
      abortSignal: AbortSignal.abort(),
    }))).rejects.toMatchObject({ name: "AbortError" });
  });

  it("never treats cold Agent placeholders as ready reports, but preserves live Bash output", async () => {
    const registry = registryWith(
      runtimeTask({ status: "completed", restoredFromRunMetadata: true }),
      runtimeTask({ taskId: "shell", taskType: "local_bash", type: "local_bash", outputFile: "live.log" }),
    );
    const result = await runAwait({ members: ["agent_1", "shell"], mode: "background" }, toolContext(registry));
    expect(result.members[0]).not.toHaveProperty("outputFile");
    expect(result.members[1]?.outputFile).toBe("live.log");
  });

  it("throws a configuration error when the runtime has no task registry", async () => {
    await expect(
      runAwait({ members: ["agent_1"] }, toolContext(undefined)),
    ).rejects.toThrow("Runtime task registry is not configured for await_members");
  });

  it("keeps a large batch structurally readable instead of truncating XML mid-member", () => {
    const members = Array.from({ length: 32 }, (_, index) => ({
      member: `agent_large_${index}`,
      status: index % 2 === 0 ? "failed" as const : "completed" as const,
      title: `member ${index} ${"title ".repeat(200)}`,
      summary: `summary ${index} ${"finding ".repeat(200)}`,
      error: index % 2 === 0 ? `failure ${index} ${"cause ".repeat(500)}` : undefined,
      outputFile: `/tmp/agent_large_${index}/${"report/".repeat(200)}output.txt`,
    }));

    const text = formatAwaitMembersModelContent({
      mode: "wait",
      accepted: false,
      timedOut: false,
      members,
    });

    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(
      awaitMembersToolEntry.metadata.maxOutputBytes,
    );
    expect(text).toMatch(/^<await_members[\s\S]*<\/await_members>$/);
    for (const member of members) {
      expect(text).toContain(`id="${member.member}"`);
      expect(text).toContain(`status="${member.status}"`);
    }
  });

  it("keeps settled text but drops a path reused by a fresh registration with the same ids", async () => {
    const original = runtimeTask({ status: "completed", executionId: "same", resultText: "first report" });
    const registry = registryWith(original, runtimeTask({ taskId: "pending" }));
    const waiting = runAwait({ members: ["agent_1", "pending"] }, toolContext(registry));
    registry.remove("agent_1");
    registry.register({ ...original, resultText: "other report" });
    registry.update("pending", (task) => ({ ...task, status: "completed" }));
    const { members } = await waiting;
    expect(members[0]).toMatchObject({ summary: "first report", status: "completed" });
    expect(members[0]).not.toHaveProperty("outputFile");
  });

  it("honors cancellation during the final file check even in background mode", async () => {
    const registry = registryWith(runtimeTask({ status: "completed" }));
    const caller = new AbortController();
    const get = registry.get.bind(registry);
    let reads = 0;
    registry.get = (id) => {
      if (++reads === 2) caller.abort();
      return get(id);
    };
    await expect(runAwait({ members: ["agent_1"], mode: "background" }, toolContext(registry, {
      abortSignal: caller.signal,
    }))).rejects.toMatchObject({ name: "AbortError" });
  });

  it("does not publish a withdrawn pointer while finishing a mixed batch", async () => {
    const registry = registryWith(
      runtimeTask({ status: "failed", error: "provider failed", resultText: "partial", executionId: "first" }),
      runtimeTask({ taskId: "pending", parked: true }),
    );
    const result = runAwait({ members: ["agent_1", "pending"] }, toolContext(registry));
    // 内存表锁定了终态；模拟可撤回报告引用的只读适配器，不靠已禁止的终态 update。
    const get = registry.get.bind(registry);
    registry.get = (id) => {
      const task = get(id);
      return task && id === "agent_1" ? { ...task, outputFile: undefined } : task;
    };
    registry.update("pending", (task) => ({ ...task, status: "completed", parked: false }));
    const batch = await result;
    expect(batch.members[0]).toMatchObject({ status: "failed", summary: "partial", error: "provider failed" });
    expect(batch.members[0]).not.toHaveProperty("outputFile");
  });

  it("keeps the final parked member after escaping a full batch of long failures", () => {
    const members = Array.from({ length: 31 }, (_, index) => ({
      member: `member_${index}`,
      status: "failed" as const,
      title: "&".repeat(500),
      summary: `report-${index}${"<".repeat(220)}`,
      error: `failure-${index}${'"'.repeat(1_950)}`,
      outputFile: `/${"long/".repeat(400)}report.txt`,
    }));
    const text = formatAwaitMembersModelContent({
      mode: "wait", accepted: false, timedOut: true,
      members: [...members, { member: "last", status: "running", parked: true }],
    });
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(64_000);
    expect(text).toContain('id="last" status="running" parked="true"');
    expect(text).toContain("failure-30");
    expect(text).toContain("report-30");
    expect(text).not.toContain("output_file=");
    expect(text).toContain("narrow");
    expect(text.endsWith("</await_members>")).toBe(true);
  });

  it("formats a stable model-facing block with escaped values", () => {
    const text = formatAwaitMembersModelContent({
      mode: "wait",
      accepted: false,
      timedOut: false,
      members: [
        {
          member: "agent_1",
          status: "completed",
          title: "Audit tests",
          summary: "all good",
          outputFile: "/tmp/agent_1/output.txt",
        },
        { member: "agent_2", status: "failed", title: "Fix <parser>", error: "boom & bust" },
        { member: "ghost", status: "unknown" },
      ],
      message: "No task in this runtime has the ID(s) ghost.",
    });

    expect(text).toBe(
      [
        '<await_members mode="wait" accepted="false" timed_out="false">',
        '<member id="agent_1" status="completed" title="Audit tests" output_file="/tmp/agent_1/output.txt">',
        "<summary>all good</summary>",
        "</member>",
        '<member id="agent_2" status="failed" title="Fix &lt;parser&gt;">',
        "<error>boom &amp; bust</error>",
        "</member>",
        '<member id="ghost" status="unknown"/>',
        "<message>No task in this runtime has the ID(s) ghost.</message>",
        "</await_members>",
      ].join("\n"),
    );
  });
});

describe("await_members visibility", () => {
  it.each([
    { taskType: undefined, registered: true },
    { taskType: "interactive", registered: true },
    { taskType: "fork", registered: true },
    { taskType: "workflow_parent", registered: true },
    { taskType: "workflow_child", registered: true },
    { taskType: "nested_workflow_child", registered: true },
    // 子代理不再派发子代理，嵌套等待也不开放。
    { taskType: "subagent_child", registered: false },
  ] as const)("taskType $taskType → registered $registered", ({ taskType, registered }) => {
    const registry = createToolRegistry();
    registerBuiltInTools(registry, {
      disallowedTools: resolveRuntimeDisallowedTools(runtimeConfig({ taskType })),
    });
    expect(registry.has(AWAIT_MEMBERS_TOOL_NAME)).toBe(registered);
  });
});

function completedAgentOutput(...texts: string[]) {
  return {
    status: "completed" as const,
    agentId: "agent_1",
    agentType: "general-purpose",
    description: "Audit tests",
    prompt: "Audit this",
    content: texts.map((text) => ({ type: "text" as const, text })),
    totalToolUseCount: 1,
    totalDurationMs: 10,
    totalTokens: 5,
  };
}

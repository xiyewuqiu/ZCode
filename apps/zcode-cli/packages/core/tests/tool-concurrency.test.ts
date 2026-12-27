import { getEventListeners } from "node:events";
import { describe, expect, it } from "vitest";
import { CoreErrorType, createSessionId, createTurnId, type ToolCallId } from "@zcode/contracts";
import { PermissionService, defaultPermissionConfig } from "../src/permission/service.js";
import { createToolExecutor } from "../src/tool/executor.js";
import { createToolRegistry } from "../src/tool/registry.js";
import type { ToolEntry } from "../src/tool/types.js";
import { executeToolBatch, executeToolSchedule } from "../src/tool/executor/batch-runner.js";
import type { ToolBatchExecuteOptions, ToolExecutorDeps } from "../src/tool/executor/types.js";
import type { ExecutableToolCall, ToolExecutionResult } from "../src/tool/types.js";
import { ToolScheduler } from "../src/tool/scheduler.js";
import type { ToolDependency } from "../src/tool/scheduler.js";
import { resolveToolConcurrencyResource } from "../src/tool/concurrency-policy.js";
import {
  getToolConcurrencyCoordinator,
  ToolConcurrencyCoordinator,
} from "../src/tool/executor/concurrency.js";

const id = (value: string) => value as ToolCallId;
const call = (value: string, name = "Read"): ExecutableToolCall => ({ id: value, name, input: {} });
const read = resolveToolConcurrencyResource({ toolName: "Read" }, 1);
const network = resolveToolConcurrencyResource({ sideEffectScope: "network" }, 1);

function gate() {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { ready, open };
}

function owner(maxConcurrency: number) {
  const errors: string[] = [];
  const deps = {
    maxConcurrency,
    sessionId: "session",
    registry: {
      get(name: string) {
        if (name === "Write" || name === "Edit") {
          return { metadata: { concurrentSafe: false }, permission: { sideEffectScope: "workspace" } };
        }
        if (name === "Fetch") return { metadata: { sideEffectScope: "network", concurrentSafe: true } };
        return undefined;
      },
    },
    emitEvent: async (event: { payload: { toolCallId: string } }) => {
      errors.push(event.payload.toolCallId);
    },
  } as unknown as ToolExecutorDeps;
  return { deps, errors };
}

function success(tool: ExecutableToolCall): ToolExecutionResult {
  return {
    toolCallId: tool.id,
    toolName: tool.name,
    success: true,
    output: "ok",
    durationMs: 0,
    startedAt: new Date(),
    completedAt: new Date(),
  };
}

// 流式路径逐个建立 schedule，普通路径交付完整计划；都复用同一个 deps。
async function runSchedule(
  deps: ToolExecutorDeps,
  calls: ExecutableToolCall[],
  execute: Parameters<typeof executeToolBatch>[1],
  options?: ToolBatchExecuteOptions,
  starts: string[][] = [],
  onSubmitted?: () => void,
) {
  const schedule = new ToolScheduler({ maxConcurrency: deps.maxConcurrency }).schedule(
    calls.map((tool) => ({ toolCallId: id(tool.id), toolName: tool.name, dependsOn: [] })),
  );
  const run = executeToolSchedule(
    deps,
    (batch, opts) => {
      const execution = executeToolBatch(deps, execute, batch, opts);
      onSubmitted?.();
      return execution;
    },
    calls,
    schedule,
    options,
  );
  for (;;) {
    const event = await run.next();
    if (event.done) return event.value;
    if (event.value.type === "batch_start") starts.push(event.value.toolCallIds);
  }
}

function probe(name: string, handler: ToolEntry["handler"], scope: "none" | "session" = "none"): ToolEntry {
  return {
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    metadata: {
      name, concurrentSafe: true, destructive: false, needsApproval: false,
      readOnly: true, riskLevel: "low", sideEffectScope: scope,
    },
    handler,
  };
}

function realExecutor(
  entries: ToolEntry[],
  runtimeShutdownSignal?: AbortSignal,
  workspaceIdentity?: string,
  emitEvent: ToolExecutorDeps["emitEvent"] = async () => {},
) {
  const registry = createToolRegistry();
  for (const entry of entries) registry.register(entry);
  registry.register(probe("Barrier", async () => "done", "session"));
  return createToolExecutor({
    registry,
    workspaceIdentity,
    runtimeShutdownSignal,
    maxConcurrency: 1,
    emitEvent,
    permissionService: new PermissionService(defaultPermissionConfig),
    sessionId: createSessionId("admission"),
    turnId: createTurnId("turn"),
  });
}

function scopedOwner(workspace: string, limit = 1) {
  const { deps } = owner(limit);
  deps.getWorkspaceRoot = () => workspace;
  deps.model = modelRef("m");
  return deps;
}

function modelRef(modelId: string, providerId = "provider") {
  return { providerId, modelId } as NonNullable<ToolExecutorDeps["model"]>;
}

describe("workspace and model tool admission", () => {
  it("shares a streamed model override with a different executor and isolates other identities", async () => {
    const a = scopedOwner("root-a");
    const b = scopedOwner("root-b", 8);
    a.workspaceIdentity = " stable ";
    b.getWorkspaceIdentity = () => "stable";
    b.model = modelRef("other");
    const entered = gate();
    const exit = gate();
    const submitted = gate();
    const order: string[] = [];
    const record = async (tool: ExecutableToolCall) => {
      order.push(tool.id);
      return success(tool);
    };
    const holder = executeToolBatch(a, async (tool) => {
      entered.open();
      await exit.ready;
      return success(tool);
    }, [call("online", "Fetch")]);
    await entered.ready;
    const stream = runSchedule(b, [call("stream")], record, {
      model: modelRef("m"), maxConcurrency: 99,
    }, [], submitted.open);
    await submitted.ready;
    await executeToolBatch(b, record, [call("model")]);
    await executeToolBatch(b, record, [call("provider")], { model: modelRef("m", "other") });
    await executeToolBatch({ ...a, remoteSessionId: "other" }, record, [call("remote")]);
    await executeToolBatch({ ...a, workspaceIdentity: "different" }, record, [call("ws")]);
    expect(order).toEqual(["model", "provider", "remote", "ws"]);
    exit.open();
    await Promise.all([holder, stream]);
    expect(order.at(-1)).toBe("stream");
  });

  it("never holds model capacity while queued on a cross-model write, even on cancellation", async () => {
    const a = scopedOwner("write-root");
    const b = scopedOwner("write-root");
    b.model = modelRef("other");
    const exit = gate();
    const stop = new AbortController();
    const holder = executeToolBatch(a, async (tool) => {
      await exit.ready;
      return success(tool);
    }, [call("write", "Write")]);
    const waiting = executeToolBatch(b, async () => { throw new Error("write overlap"); },
      [call("edit", "Edit")], { signal: stop.signal });
    await executeToolBatch(b, async (tool) => success(tool), [call("free")]);
    stop.abort();
    expect((await waiting)[0].error?.type).toBe(CoreErrorType.ToolCancelled);
    exit.open();
    await holder;
    expect((await executeToolBatch(b, async (tool) => success(tool), [call("retry", "Edit")]))[0].success).toBe(true);
  });

  it("rotates a cold resource past hot overflow and withdraws a shared signal from both tiers", async () => {
    const deps = scopedOwner("rotation");
    const exit = gate();
    const holder = executeToolBatch(deps, async (tool) => {
      await exit.ready;
      return success(tool);
    }, [call("first")]);
    const order: string[] = [];
    const record = async (tool: ExecutableToolCall) => {
      order.push(tool.id);
      return success(tool);
    };
    const stop = new AbortController();
    const hot = Array.from({ length: 40 }, (_, i) => executeToolBatch(deps, record, [call(`${i}`)],
      i % 2 ? { signal: stop.signal } : undefined));
    const cold = executeToolBatch(scopedOwner("rotation"), record, [call("cold", "Fetch")]);
    stop.abort();
    expect((await hot[39])[0].error?.type).toBe(CoreErrorType.ToolCancelled);
    expect(getEventListeners(stop.signal, "abort")).toHaveLength(0);
    expect(order).toEqual([]);
    exit.open();
    await Promise.all([holder, ...hot, cold]);
    expect(order).toEqual(["0", "cold", ...Array.from({ length: 19 }, (_, i) => `${2 * (i + 1)}`)]);
  });

  it("charges only running leaves to a narrow batch and lets a stream pass its parked lane", async () => {
    const deps = scopedOwner("width", 2);
    const unlock = gate();
    const exit = gate();
    const later = gate();
    const holder = executeToolBatch(deps, async (tool) => {
      await unlock.ready;
      return success(tool);
    }, [call("holder", "Write")], { model: modelRef("other") });
    const order: string[] = [];
    const record = async (tool: ExecutableToolCall) => {
      order.push(tool.id);
      if (tool.id === "first") await exit.ready;
      if (tool.id === "later") later.open();
      return success(tool);
    };
    const calls = [call("blocked", "Edit"), call("first"), call("later", "Fetch")];
    const batch = executeToolBatch(deps, record, calls, { maxConcurrency: 1 });
    try {
      await runSchedule(deps, [call("stream", "Fetch")], record);
      expect(order).toEqual(["first", "stream"]);
      exit.open();
      await later.ready;
      expect(order).toEqual(["first", "stream", "later"]);
    } finally {
      exit.open();
      unlock.open();
      await holder;
    }
    expect((await batch).map((result) => result.toolCallId)).toEqual(calls.map((tool) => tool.id));
    expect(order.at(-1)).toBe("blocked");
  });

  it("keeps foreground parent and join calls out of the single slot needed by their children", async () => {
    const parent = scopedOwner("child");
    const child = scopedOwner("child");
    const joins = ["TaskOutput", "await_members", "WaitSessions"];
    parent.registry.get = (name) => joins.includes(name) ? probe(name, async () => "ok") : undefined;
    const members = Array.from({ length: 30 }, (_, i) => call(`${i}`, i % 2 ? "Agent" : "Task"));
    const calls = [...members, ...joins.map((name) => call(name, name))];
    const started = gate();
    let count = 0;
    const results = await executeToolBatch(parent, async (tool) => {
      if (++count === calls.length) started.open();
      await started.ready;
      await executeToolBatch(child, async (nested) => success(nested), [call(`child-${tool.id}`)]);
      return success(tool);
    }, calls);
    expect(results).toHaveLength(calls.length);
  });
});

describe("CLI tool concurrency regression contract", () => {
  it("shares a real lease across execute, streamed schedules and batches until the cancelled handler exits", async () => {
    const entered = gate();
    const exit = gate();
    const starts: string[] = [];
    const stop = new AbortController();
    const executor = realExecutor([
      probe("Slow", async () => {
        entered.open();
        await exit.ready;
        throw new Error("late handler rejection");
      }),
      probe("Stream", async () => { starts.push("stream"); return "done"; }),
    ], undefined, "late-exit");
    const sibling = realExecutor([
      probe("Batch", async () => { starts.push("batch"); return "done"; }),
    ], undefined, "late-exit");
    const running = executor.execute(call("first", "Slow"), { signal: stop.signal });
    await entered.ready;
    const schedule = new ToolScheduler().schedule([
      { toolCallId: id("s"), toolName: "Stream", dependsOn: [] },
    ]);
    const stream = executor.executeSchedule([call("s", "Stream")], schedule, { maxConcurrency: 99 });
    expect((await stream.next()).value).toMatchObject({ type: "batch_start" });
    const completed = stream.next();
    await executor.execute(call("sync", "Barrier"));
    const batch = sibling.executeBatch([call("b", "Batch")]);
    stop.abort();
    expect((await running).error?.type).toBe(CoreErrorType.ToolCancelled);
    await executor.execute(call("sync2", "Barrier"));
    expect(starts).toEqual([]);
    exit.open();
    expect((await completed).value).toMatchObject({ type: "batch_complete" });
    expect((await stream.next()).done).toBe(true);
    expect((await batch)[0].success).toBe(true);
    expect(starts).toEqual(["stream", "batch"]);
  });

  it("returns a failed start's shared lease to another executor without dispatching siblings", async () => {
    const failure = new Error("start event failed");
    const starts: string[] = [];
    const entry = probe("Run", async (_, ctx) => { starts.push(ctx.toolCallId); return "ok"; });
    const broken = realExecutor([entry], undefined, "event-failure", async () => { throw failure; });
    const other = realExecutor([entry], undefined, "event-failure");
    const batch = broken.executeBatch([call("bad", "Run"), call("skipped", "Run")]);
    const next = other.execute(call("next", "Run"));
    await expect(batch).rejects.toBe(failure);
    expect((await next).success).toBe(true);
    expect(starts).toEqual(["next"]);
  });

  it("requeues a changed live entry without holding its old lane and cancels before its handler", async () => {
    const entered = gate();
    const exit = gate();
    const resolved = gate();
    const stop = new AbortController();
    const starts: string[] = [];
    const live = probe("Cached", async () => { starts.push("live"); return "done"; });
    const executor = realExecutor([
      probe("Holder", async () => { entered.open(); await exit.ready; return "done"; }),
      {
        ...probe("Cached", async () => "not live", "session"),
        resolveForExecution: async () => {
          resolved.open();
          return { status: "ready", entry: live };
        },
      },
    ], undefined, "live-requeue");
    const holder = executor.execute(call("holder", "Holder"));
    await entered.ready;
    const waiting = executor.execute(call("waiting", "Cached"), { signal: stop.signal });
    await resolved.ready;
    await executor.execute(call("sync", "Barrier"));
    stop.abort();
    expect((await waiting).error?.type).toBe(CoreErrorType.ToolCancelled);
    expect(starts).toEqual([]);
    exit.open();
    await holder;
    expect((await executor.execute(call("again", "Cached"))).success).toBe(true);
    expect(starts).toEqual(["live"]);
  });

  it("uses the canonical resource for aliases and valid deferred targets before creating workers", async () => {
    const { deps } = owner(2);
    const entry = probe("Serial", async () => "ok", "session");
    entry.metadata.concurrentSafe = false;
    deps.registry.get = (name) => name === "DeferredToolCall" ? undefined : entry;
    const coordinator = getToolConcurrencyCoordinator(deps, 2);
    const held = await coordinator.acquire({ ...read, key: "tool:Serial" });
    const stop = new AbortController();
    const calls = [
      ...Array.from({ length: 100 }, (_, i) => call(`a-${i}`, `Alias${i}`)),
      { id: "wrapped", name: "DeferredToolCall", input: { name: "Serial", input: {} } },
    ];
    const run = executeToolBatch(deps, async () => { throw new Error("unexpected handler"); }, calls, {
      signal: stop.signal,
      toolSearch: {
        enabled: true, mode: "local", discovered: new Set(),
        catalog: [{ name: "DeferredToolCall", deferred: false }, { name: "Serial", deferred: true }],
      },
    });
    expect(coordinator.activeCount).toBe(1);
    expect(coordinator.pendingCount).toBe(1);
    expect(coordinator.admissionWaiterCount).toBe(0);
    stop.abort();
    expect((await run).every((result) => result.error?.type === CoreErrorType.ToolCancelled)).toBe(true);
    held.release();
    expect(coordinator.activeCount).toBe(0);
  });

  it("honours narrow leases and immediately promotes a wider waiter when the narrow head cancels", async () => {
    const coordinator = new ToolConcurrencyCoordinator({ maxConcurrency: 2, queueLimit: 1 });
    const wide = { ...read, capacity: 2 };
    const narrow = await coordinator.acquire(read);
    const first = coordinator.acquire(wide);
    expect(coordinator.pendingCount).toBe(1);
    narrow.release();
    const active = await first;
    const stop = new AbortController();
    const head = coordinator.acquire(read, stop.signal);
    const second = coordinator.acquire(wide);
    expect(coordinator.admissionWaiterCount).toBe(1);
    stop.abort();
    await expect(head).rejects.toBe(stop.signal.reason);
    (await second).release();
    active.release();
    expect(coordinator.activeCount).toBe(0);
  });

  it("does not copy the first read's width over an exclusive member of the same batch", async () => {
    const { deps } = owner(2);
    deps.registry.get = (name) => {
      const entry = probe(name, async () => "ok");
      entry.metadata.concurrentSafe = name !== "Exclusive";
      return entry;
    };
    const stop = new AbortController();
    deps.runtimeShutdownSignal = stop.signal;
    const entered = gate();
    const exit = gate();
    const starts: string[] = [];
    const batch = executeToolBatch(deps, async (tool, options) => {
      starts.push(tool.id);
      entered.open();
      await exit.ready;
      expect(options?.signal?.aborted).toBe(true);
      return success(tool);
    }, [call("safe"), call("narrow", "Exclusive"), call("after")]);
    await entered.ready;
    expect(starts).toEqual(["safe"]);
    stop.abort();
    exit.open();
    const results = await batch;
    expect(results.map((result) => result.success)).toEqual([true, false, false]);
    expect(getToolConcurrencyCoordinator(deps, 2).activeCount).toBe(0);
  });
  it("keeps parallelGroups while not imposing a total Agent-count ceiling", () => {
    const scheduler = new ToolScheduler({ maxConcurrency: 2 });
    const tools: ToolDependency[] = Array.from({ length: 30 }, (_, index) => ({
      toolCallId: id(`agent-${index}`),
      toolName: "Agent",
      dependsOn: [],
      readOnly: true,
      concurrentSafe: true,
      sideEffectScope: "session",
    }));

    const schedule = scheduler.schedule(tools);
    expect(schedule.parallelGroups).toHaveLength(1);
    expect(schedule.parallelGroups[0]).toHaveLength(30);
    expect(schedule.items.every((item) => item.countsTowardParallelGroupLimit === false)).toBe(true);
  });

  it("uses independent Agent resources but a bounded shared read resource", () => {
    const first = resolveToolConcurrencyResource({ toolCallId: "a", toolName: "Agent" }, 2);
    const second = resolveToolConcurrencyResource({ toolCallId: "b", toolName: "Agent" }, 2);
    const read = resolveToolConcurrencyResource(
      { toolCallId: "r", toolName: "Read", readOnly: true, sideEffectScope: "none" },
      2,
    );

    expect(first.key).not.toBe(second.key);
    expect(first.capacity).toBe(1);
    expect(read).toMatchObject({ key: "scope:read", capacity: 2 });
  });

  it("respects declared resources before name-based fallback", () => {
    const tools = new ToolScheduler({ maxConcurrency: 2 }).schedule([
      { toolCallId: id("a"), toolName: "Agent", dependsOn: [], sideEffectScope: "git" },
      { toolCallId: id("b"), toolName: "Read", dependsOn: [], sideEffectScope: "network" },
      { toolCallId: id("c"), toolName: "Grep", dependsOn: [], sideEffectScope: "session", readOnly: true },
    ]);
    expect(tools.items.map((tool) => [tool.resourceKey, tool.resourceCapacity])).toEqual([
      ["scope:git", 1], ["scope:network", 2], ["tool:Grep", 2],
    ]);
  });

  it("shares live read slots across schedules, not a stale batch barrier or the caller's larger limit", async () => {
    const { deps } = owner(2);
    const first = gate();
    const last = gate();
    const full = gate();
    const submitted = gate();
    const order: string[] = [];
    const groups: string[][] = [];
    const ordinary = runSchedule(
      deps,
      [call("r1"), call("r2"), call("r3")],
      async (tool) => {
        order.push(tool.id);
        if (tool.id === "r2") full.open();
        await (tool.id === "r1" ? first.ready : last.ready);
        return success(tool);
      },
      undefined,
      groups,
    );
    await full.ready;
    const stream = runSchedule(
      deps,
      [call("s", "Grep")],
      async (tool) => {
        order.push(tool.id);
        return success(tool);
      },
      { maxConcurrency: 50 },
      [],
      submitted.open,
    );
    await submitted.ready;
    const coordinator = getToolConcurrencyCoordinator(deps, 2);
    expect(coordinator.activeCount).toBe(2);
    expect(coordinator.pendingCount).toBe(1);
    first.open();
    await stream;
    expect(order).toEqual(["r1", "r2", "s"]);
    last.open();
    expect((await ordinary).map((result) => result.toolCallId)).toEqual(["r1", "r2", "r3"]);
    expect(groups).toEqual([["r1", "r2"], ["r3"]]);
    expect(coordinator.activeCount).toBe(0);
  });

  it("keeps independent members, owners and side-effect scopes live alongside a saturated workspace", async () => {
    const { deps } = owner(1);
    const hold = gate();
    const active = gate();
    const first = executeToolBatch(deps, async (tool) => {
      active.open();
      await hold.ready;
      return success(tool);
    }, [call("w", "Write")]);
    await active.ready;
    const members = Array.from({ length: 30 }, (_, i) => call(`member-${i}`, i % 2 ? "Task" : "Agent"));
    const ready = gate();
    const started: string[] = [];
    const others = [call("r"), call("n", "Fetch"), ...members];
    const batch = executeToolBatch(deps, async (tool) => {
      started.push(tool.id);
      if (started.length === others.length) ready.open();
      await hold.ready;
      return success(tool);
    }, [call("edit", "Edit"), ...others]);
    await ready.ready;
    await executeToolBatch(owner(1).deps, async (tool) => success(tool), [call("w", "Write")]);
    expect(started).toEqual(others.map((tool) => tool.id));
    hold.open();
    await first;
    expect((await batch)[0].toolCallId).toBe("edit");
    expect(started.at(-1)).toBe("edit");
  });

  it("rotates across resources instead of letting a full lane starve another lane", async () => {
    const coordinator = new ToolConcurrencyCoordinator({ maxConcurrency: 1 });
    const first = await coordinator.acquire(read);
    const readQueued = coordinator.acquire(read);
    const networkLease = await coordinator.acquire(network);
    expect(coordinator.activeCount).toBe(2);
    expect(coordinator.pendingCount).toBe(1);
    networkLease.release();
    first.release();
    (await readQueued).release();
  });

  it("preserves FIFO within a resource while rotating between lanes", async () => {
    const coordinator = new ToolConcurrencyCoordinator({ maxConcurrency: 1 });
    const first = await coordinator.acquire(read);
    const order: string[] = [];
    const readFirstQueued = coordinator.acquire(read).then((lease) => {
      order.push("read-1");
      return lease;
    });
    const networkQueued = coordinator.acquire(network).then((lease) => {
      order.push("network");
      return lease;
    });
    const readSecondQueued = coordinator.acquire(read).then((lease) => {
      order.push("read-2");
      return lease;
    });

    const networkLease = await networkQueued;
    networkLease.release();
    expect(order).toEqual(["network"]);

    first.release();
    const readFirstLease = await readFirstQueued;
    expect(order).toEqual(["network", "read-1"]);
    readFirstLease.release();

    const readSecondLease = await readSecondQueued;
    expect(order).toEqual(["network", "read-1", "read-2"]);
    readSecondLease.release();
  });

  it("cancels queued admission without invoking execution and releases idempotently", async () => {
    const coordinator = new ToolConcurrencyCoordinator({ maxConcurrency: 1 });
    const resource = { key: "scope:read", capacity: 1, countsTowardParallelGroupLimit: true } as const;
    const first = await coordinator.acquire(resource);
    const controller = new AbortController();
    const queued = coordinator.acquire(resource, controller.signal);
    controller.abort(new Error("TURN_STOP"));

    await expect(queued).rejects.toThrow("TURN_STOP");
    expect(coordinator.pendingCount).toBe(0);
    first.release();
    first.release();
    expect(coordinator.activeCount).toBe(0);
  });

  it("returns a cancelled result for admission abort without invoking the handler", async () => {
    const first = gate();
    const started = gate();
    const controller = new AbortController();
    const handlers: string[] = [];
    const { deps, errors } = owner(1);
    const running = executeToolBatch(
      deps,
      async (tool) => {
        handlers.push(tool.id);
        started.open();
        await first.ready;
        return success(tool);
      },
      [call("first"), call("second")],
      { signal: controller.signal },
    );
    await started.ready;
    controller.abort(new Error("TURN_STOP"));
    first.open();
    const results = await running;
    expect(handlers).toEqual(["first"]);
    expect(errors).toEqual(["second"]);
    expect(results[1].error?.type).toBe(CoreErrorType.ToolCancelled);
  });

  it("settles a queued stream abort without waiting for another batch to finish", async () => {
    const { deps, errors } = owner(1);
    const coordinator = getToolConcurrencyCoordinator(deps, 1);
    const held = await coordinator.acquire(read);
    const submitted = gate();
    const stop = new AbortController();
    const stream = runSchedule(
      deps,
      [call("queued", "Grep")],
      async () => { throw new Error("unexpected handler"); },
      { signal: stop.signal },
      [],
      submitted.open,
    );
    await submitted.ready;
    expect(coordinator.pendingCount).toBe(1);
    stop.abort();
    expect((await stream)[0].error?.type).toBe(CoreErrorType.ToolCancelled);
    expect(errors).toEqual(["queued"]);
    expect(coordinator.pendingCount).toBe(0);
    expect(coordinator.activeCount).toBe(1);
    held.release();
  });

  it("withdraws just the failing batch before releasing, then waits for already started work", async () => {
    const { deps } = owner(1);
    const coordinator = getToolConcurrencyCoordinator(deps, 1);
    const workspace = await coordinator.acquire(resolveToolConcurrencyResource({ sideEffectScope: "workspace" }));
    const fail = gate();
    const sibling = gate();
    const siblingStarted = gate();
    const fatal = new Error("event failed");
    const starts: string[] = [];
    let settled = false;
    const result = executeToolBatch(deps, async (tool) => {
      starts.push(tool.id);
      if (tool.id === "bad") {
        await fail.ready;
        throw fatal;
      }
      if (tool.id === "running") {
        siblingStarted.open();
        await sibling.ready;
      }
      return success(tool);
    }, [call("bad"), call("pending"), call("waiting", "Edit"), call("running", "Agent")])
      .finally(() => { settled = true; });
    await siblingStarted.ready;
    const unrelated = coordinator.acquire(read);
    fail.open();
    const next = await unrelated;
    expect(starts).toEqual(["bad", "running"]);
    expect(coordinator.pendingCount).toBe(0);
    expect(settled).toBe(false);
    sibling.open();
    await expect(result).rejects.toBe(fatal);
    next.release();
    workspace.release();
    expect(coordinator.activeCount).toBe(0);
  });

  it("keeps normal failures local, honours turn stop, and never starts pre-cancelled groups", async () => {
    const { deps, errors } = owner(1);
    const starts: string[][] = [];
    const results = await runSchedule(
      deps,
      [call("denied", "Write"), call("stop"), call("skip")],
      async (tool) => {
        if (tool.id === "denied") return { ...success(tool), success: false };
        return {
          ...success(tool),
          turnControl: { reason: "subagent_terminal", stopTurnAfterResult: true },
        };
      },
      undefined,
      starts,
    );
    expect(starts).toEqual([["denied"], ["stop"]]);
    expect(results[2].error?.type).toBe(CoreErrorType.ToolCancelled);
    deps.getWorkspaceIdentity = () => { throw new Error("workspace already closed"); };
    const cancelled = await runSchedule(deps, [call("aborted")], async () => {
      throw new Error("unexpected handler");
    }, { signal: AbortSignal.abort() }, starts);
    expect(cancelled[0].error?.type).toBe(CoreErrorType.ToolCancelled);
    expect(starts).toHaveLength(2);
    expect(errors).toEqual(["skip", "aborted"]);
  });

  it("bounds one large batch's submitted waits and cancels unsubmitted calls in input order", async () => {
    const { deps, errors } = owner(2);
    const coordinator = getToolConcurrencyCoordinator(deps, 2);
    const held = await coordinator.acquire({ ...read, capacity: 2 });
    const calls = Array.from({ length: 100 }, (_, index) => call(`r-${index}`));
    const abort = new AbortController();
    const batch = executeToolBatch(deps, async () => {
      throw new Error("unexpected handler");
    }, calls, { signal: abort.signal, maxConcurrency: 1 });
    expect(coordinator.pendingCount + coordinator.admissionWaiterCount).toBeLessThanOrEqual(1);
    // 已发放但尚未进入执行器的 lease 也必须归还；不能等真实 handler 开始再取消。
    abort.abort();
    const results = await batch;
    expect(results.every((result) => result.error?.type === CoreErrorType.ToolCancelled)).toBe(true);
    expect(results.map((result) => result.toolCallId)).toEqual(calls.map((tool) => tool.id));
    expect(errors).toHaveLength(calls.length);
    expect(coordinator.activeCount).toBe(1);
    held.release();
  });

  it("moves admission waiters into the bounded queue without issuing extra leases", async () => {
    const coordinator = new ToolConcurrencyCoordinator({ maxConcurrency: 1, queueLimit: 1 });
    const resource = { key: "scope:read", capacity: 1, countsTowardParallelGroupLimit: true } as const;
    const first = await coordinator.acquire(resource);
    const queued = coordinator.acquire(resource);
    const controller = new AbortController();
    let admitted = false;
    const blocked = coordinator.acquire(resource, controller.signal).then((lease) => {
      admitted = true;
      return lease;
    });

    expect(coordinator.pendingCount).toBe(1);
    expect(coordinator.admissionWaiterCount).toBe(1);
    first.release();
    const second = await queued;
    expect(admitted).toBe(false);
    expect(coordinator.pendingCount).toBe(1);
    expect(coordinator.admissionWaiterCount).toBe(0);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(1);
    second.release();
    const third = await blocked;
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    expect(admitted).toBe(true);
    third.release();
    expect(coordinator.activeCount).toBe(0);
  });

  it("lets cold lanes start or resume even when a hot lane fills both waiting tiers", async () => {
    const coordinator = new ToolConcurrencyCoordinator({ maxConcurrency: 1, queueLimit: 1 });
    const first = await coordinator.acquire(read);
    const second = coordinator.acquire(read);
    const third = coordinator.acquire(read);
    const online = await coordinator.acquire(network);
    const next = coordinator.acquire(network);
    expect(coordinator.admissionWaiterCount).toBe(2);
    online.release();
    const resumed = await next;
    expect(coordinator.activeCount).toBe(2);
    expect(coordinator.pendingCount).toBe(1);
    expect(coordinator.admissionWaiterCount).toBe(1);
    resumed.release();
    first.release();
    (await second).release();
    (await third).release();
  });

  it("removes both tiers for one signal without waking cancelled siblings or losing other turns", async () => {
    const coordinator = new ToolConcurrencyCoordinator({ maxConcurrency: 1, queueLimit: 1 });
    const first = await coordinator.acquire(read);
    const stop = new AbortController();
    const queued = coordinator.acquire(read, stop.signal);
    const waiting = coordinator.acquire(read, stop.signal);
    const other = coordinator.acquire(read);
    const reason = new Error("abandon");
    expect(getEventListeners(stop.signal, "abort")).toHaveLength(1);
    stop.abort(reason);
    expect(getEventListeners(stop.signal, "abort")).toHaveLength(0);
    expect(coordinator.pendingCount).toBe(1);
    expect(coordinator.admissionWaiterCount).toBe(0);
    await expect(queued).rejects.toBe(reason);
    await expect(waiting).rejects.toBe(reason);
    first.release();
    (await other).release();
    expect(coordinator.activeCount).toBe(0);
  });
});

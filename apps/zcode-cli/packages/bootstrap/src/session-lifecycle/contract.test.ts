import { describe, expect, it, vi } from "vitest";
import { sessionLifecycleParamsSchema, sessionLifecycleSnapshotSchema } from "@zcode/shared";
import { SessionLifecycleController } from "./index.js";

describe("session lifecycle wire contract", () => {
  it("accepts terminal failure with diagnostics without inventing a cleanup-specific state", () => {
    expect(
      sessionLifecycleSnapshotSchema.parse({
        sessionId: "existing-session",
        state: "faulted",
        lastError: {
          operation: "stop",
          code: "resourceReleaseFailed",
          message: "Resources remain",
        },
      }).state,
    ).toBe("faulted");
  });
  it("rejects execution states and unsupported force-stop parameters", () => {
    expect(
      sessionLifecycleSnapshotSchema.safeParse({
        sessionId: "existing-session",
        state: "running",
        lastError: null,
      }).success,
    ).toBe(false);
    expect(
      sessionLifecycleParamsSchema.safeParse({ sessionId: "existing-session", force: true })
        .success,
    ).toBe(false);
  });
});

function lifecycleFixture() {
  let registered = false;
  const host = {
    exists: vi.fn(async () => true),
    hasRuntime: () => registered,
    validateActivation: vi.fn(async () => {}),
    activate: vi.fn(async () => { registered = true; }),
    assertCanStop: vi.fn(),
    release: vi.fn(async () => { registered = false; }),
  };
  return { host, lifecycle: new SessionLifecycleController(host) };
}

const workspace = { workspacePath: "/repo", workspaceKey: "/repo" };

function tokenFixture() {
  const registry = new Map<string, object>();
  const host = {
    exists: vi.fn(async () => true),
    hasRuntime: (id: string) => registry.has(id),
    runtimeToken: (id: string) => registry.get(id),
    validateActivation: vi.fn(async () => {}),
    activate: vi.fn(async (id: string) => { register(id); }),
    assertCanStop: vi.fn(),
    release: vi.fn(async (id: string) => { registry.delete(id); }),
    onChange: vi.fn(),
    onOperationSettled: vi.fn(),
  };
  const lifecycle = new SessionLifecycleController(host);
  function register(id: string) {
    const record = {};
    registry.set(id, record);
    lifecycle.bindRuntime(id, record);
    return record;
  }
  return { lifecycle, host, registry, register };
}

describe("session runtime registration identity", () => {
  it("does not publish or discard a different record when materialization settles", async () => {
    const { lifecycle, host, registry, register } = tokenFixture();
    const replacement = {};
    const gate = Promise.withResolvers<void>();
    const first = lifecycle.initialize("a", async () => {
      const original = register("a");
      lifecycle.bindRuntime("a", original);
      await gate.promise;
    });
    const joined = lifecycle.ensureReady("a");
    expect(joined).toBe(first);
    registry.set("a", replacement);
    expect(() => lifecycle.bindRuntime("a", replacement)).toThrow();
    gate.resolve();
    await expect(joined).rejects.toMatchObject({ code: "resourceReleaseFailed" });
    expect(host.onChange).not.toHaveBeenCalledWith(expect.objectContaining({ state: "ready" }));
    expect(host.release).not.toHaveBeenCalled();
    expect(registry.get("a")).toBe(replacement);
    expect(lifecycle.hasPendingWork("a")).toBe(true);
    await expect(lifecycle.shutdown(registry.keys(), host.release)).rejects.toBeInstanceOf(AggregateError);
    expect(host.release).not.toHaveBeenCalled();
  });

  it("does not adopt an unbound record from an identity-aware registry", async () => {
    const { lifecycle, host, registry } = tokenFixture();
    await expect(lifecycle.initialize("a", async () => { registry.set("a", {}); }))
      .rejects.toMatchObject({ code: "resourceReleaseFailed" });
    expect(host.release).not.toHaveBeenCalled();
    expect(lifecycle.isReady("a")).toBe(false);
  });

  it.each(["starting", "ready", "stopping"])("fences a swap in the %s observer", async (phase) => {
    const { lifecycle, host, registry } = tokenFixture();
    const replacement = {};
    if (phase === "stopping") await lifecycle.ensureReady("a");
    host.onChange.mockImplementation(({ state }: { state: string }) => {
      if (state === phase) registry.set("a", replacement);
    });
    const result = phase === "stopping" ? lifecycle.restart("a") : lifecycle.ensureReady("a");
    await expect(result).rejects.toMatchObject({ code: "resourceReleaseFailed" });
    expect(host.activate).toHaveBeenCalledTimes(phase === "starting" ? 0 : 1);
    expect(host.release).not.toHaveBeenCalled();
    expect(registry.get("a")).toBe(replacement);
    expect((await lifecycle.getState("a")).state).toBe("faulted");
  });

  it("refuses a replaced generation-zero runtime after asynchronous stop preflight", async () => {
    const { lifecycle, host, registry } = tokenFixture();
    registry.set("a", {});
    const gate = Promise.withResolvers<boolean>();
    host.exists.mockImplementationOnce(() => gate.promise);
    const closing = lifecycle.stop("a");
    const replacement = {};
    registry.set("a", replacement);
    gate.resolve(true);
    await expect(closing).rejects.toMatchObject({ code: "resourceReleaseFailed" });
    expect(host.release).not.toHaveBeenCalled();
    expect(registry.get("a")).toBe(replacement);
  });

  it("does not grant a delayed callback access to a replaced ready record", async () => {
    const { lifecycle, host, registry } = tokenFixture();
    await lifecycle.ensureReady("a");
    const { generation } = await lifecycle.getState("a");
    registry.set("a", {});
    expect(lifecycle.isReady("a", generation)).toBe(false);
    expect(lifecycle.restartIdle("a")).toBeUndefined();
    await expect(lifecycle.dispose("a", host.release.bind(null, "a"), generation))
      .rejects.toMatchObject({ code: "conflict" });
    await expect(lifecycle.shutdown(registry.keys(), host.release)).rejects.toBeInstanceOf(AggregateError);
    expect(host.release).not.toHaveBeenCalled();
  });

  it("drains a late-bound reservation once without reviving a closing session", async () => {
    const { lifecycle, host, registry, register } = tokenFixture();
    const materialized = Promise.withResolvers<void>();
    const cleanup = Promise.withResolvers<void>();
    const discarded = Promise.withResolvers<void>();
    host.release.mockImplementationOnce(async (id) => {
      registry.delete(id);
      discarded.resolve();
      await cleanup.promise;
    });
    const first = lifecycle.initialize("a", async () => {
      await materialized.promise;
      register("a");
    });
    const results = Promise.allSettled([first, lifecycle.ensureReady("a"), lifecycle.restart("a")]);
    const closing = lifecycle.shutdown(registry.keys(), host.release);
    materialized.resolve();
    await discarded.promise;
    expect(lifecycle.hasPendingWork("a")).toBe(true);
    expect(lifecycle.isReady("a")).toBe(false);
    cleanup.resolve();
    await closing;
    expect((await results).map((result) => result.status)).toEqual(["rejected", "rejected", "rejected"]);
    expect(host.release).toHaveBeenCalledExactlyOnceWith("a", true);
    expect(host.onChange).not.toHaveBeenCalledWith(expect.objectContaining({ state: "ready" }));
    expect(lifecycle.hasPendingWork()).toBe(false);
  });

  it("joins one failed cold restore, then publishes one shared explicit retry", async () => {
    const { lifecycle, host, register } = tokenFixture();
    const error = new Error("cold restore failed");
    host.activate.mockImplementationOnce(async (id) => {
      register(id);
      throw error;
    });
    const first = lifecycle.ensureReady("a", workspace);
    expect(lifecycle.initialize("a", async () => {}, workspace)).toBe(first);
    await expect(first).rejects.toBe(error);
    expect(host.release).toHaveBeenCalledExactlyOnceWith("a", true);
    const retry = lifecycle.ensureReady("a", workspace);
    expect(lifecycle.ensureReady("a", workspace)).toBe(retry);
    await retry;
    expect(host.activate).toHaveBeenCalledTimes(2);
    expect(host.onChange.mock.calls.filter(([snapshot]) => snapshot.state === "ready")).toHaveLength(1);
    expect(lifecycle.isReady("a")).toBe(true);
  });

  it("only drops the old validation reservation after restart, without notifying its replacement", async () => {
    const { lifecycle, host } = tokenFixture();
    await lifecycle.ensureReady("a");
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    host.validateActivation.mockImplementationOnce(() => {
      started.resolve();
      return gate.promise;
    });
    const reuse = lifecycle.initialize("a", async () => {});
    const late = lifecycle.ensureReady("a", workspace);
    await reuse;
    await started.promise;
    await lifecycle.restart("a");
    host.onOperationSettled.mockClear();
    gate.resolve();
    await expect(late).rejects.toMatchObject({ code: "conflict" });
    expect(host.onOperationSettled).not.toHaveBeenCalled();
    expect(lifecycle.hasPendingWork("a")).toBe(false);
  });
});

describe("session lifecycle admission and retirement", () => {
  it("reserves before storage, joins cold restore and never treats a joined create as success", async () => {
    const { lifecycle, host } = lifecycleFixture();
    const gate = Promise.withResolvers<boolean>();
    host.exists.mockImplementationOnce(() => gate.promise);
    const activation = vi.fn(async () => {});
    const first = lifecycle.ensureReady("a", workspace);
    const joined = lifecycle.initialize("a", activation, workspace);
    expect(lifecycle.hasPendingWork()).toBe(true);
    expect(lifecycle.hasPendingWork("b")).toBe(false);
    await expect(lifecycle.initialize("a", activation, workspace, "create")).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(
      lifecycle.ensureReady("a", { ...workspace, remoteSessionId: "other" }),
    ).rejects.toMatchObject({ code: "conflict" });
    gate.resolve(true);
    await Promise.all([first, joined]);
    expect(host.activate).toHaveBeenCalledTimes(1);
    expect(activation).not.toHaveBeenCalled();
    expect(lifecycle.hasPendingWork()).toBe(false);
    await expect(lifecycle.initialize("a", activation, workspace, "create")).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it.each(["stop", "restart"] as const)(
    "closes admission before %s preflight and never waits on a retiring projection",
    async (operation) => {
      const { lifecycle, host } = lifecycleFixture();
      await lifecycle.ensureReady("a");
      const preflight = Promise.withResolvers<boolean>();
      host.exists.mockImplementationOnce(() => preflight.promise);
      const retiring = lifecycle[operation]("a");
      expect(lifecycle.isReady("a")).toBe(false);
      expect(lifecycle.isStopping("a")).toBe(true);
      expect(lifecycle.hasPendingWork("a")).toBe(true);
      await expect(lifecycle.initialize("a", host.activate)).rejects.toMatchObject({ code: "conflict" });
      preflight.resolve(false);
      await expect(retiring).rejects.toMatchObject({ code: "sessionNotFound" });
      expect(lifecycle.isReady("a")).toBe(true);
      expect(lifecycle.hasPendingWork()).toBe(false);
      expect(host.release).not.toHaveBeenCalled();
    },
  );

  it("keeps a queued restore reserved through the stop observer gap", async () => {
    const { lifecycle, host } = lifecycleFixture();
    await lifecycle.ensureReady("a");
    const closing = lifecycle.stop("a");
    const observed = closing.then(() => lifecycle.hasPendingWork("a"));
    const restored = lifecycle.ensureReady("a");
    expect(await observed).toBe(true);
    await restored;
    expect(host.activate).toHaveBeenCalledTimes(2);
    expect(lifecycle.hasPendingWork()).toBe(false);
  });

  it("rejects a late contextless join after generation replacement", async () => {
    const { lifecycle, host } = lifecycleFixture();
    const validation = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    host.validateActivation.mockImplementationOnce(() => {
      entered.resolve();
      return validation.promise;
    });
    const startup = lifecycle.initialize("a", host.activate);
    const joined = lifecycle.ensureReady("a", workspace);
    await startup;
    await entered.promise;
    expect(lifecycle.hasPendingWork("a")).toBe(true);
    await lifecycle.restart("a");
    validation.resolve();
    await expect(joined).rejects.toMatchObject({ code: "conflict" });
    expect(lifecycle.hasPendingWork()).toBe(false);
    expect(lifecycle.isReady("a")).toBe(true);
  });

  it("does not report idle after a failed release or publish a successor", async () => {
    const { lifecycle, host } = lifecycleFixture();
    await lifecycle.ensureReady("a");
    host.release.mockRejectedValueOnce(new Error("undrained"));
    await expect(lifecycle.restart("a")).rejects.toThrow("undrained");
    expect(lifecycle.hasPendingWork("a")).toBe(true);
    expect(lifecycle.hasPendingWork()).toBe(true);
    await expect(lifecycle.ensureReady("a")).rejects.toMatchObject({ code: "recoveryRequired" });
    expect(host.activate).toHaveBeenCalledTimes(1);
  });
});

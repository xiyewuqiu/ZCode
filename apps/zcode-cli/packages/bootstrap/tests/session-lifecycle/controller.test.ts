import { describe, expect, it, vi } from "vitest";
import { SessionLifecycleController, SessionLifecycleError } from "../../src/session-lifecycle/index.js";

function fixture() {
  const runtimes = new Set<string>();
  const known = new Set(["a", "b"]);
  const host = {
    exists: vi.fn(async (id: string) => known.has(id)),
    hasRuntime: (id: string) => runtimes.has(id),
    activate: vi.fn(async (id: string) => {
      runtimes.add(id);
    }),
    validateActivation: vi.fn(async () => {}),
    assertCanStop: vi.fn(),
    release: vi.fn(async (id: string) => {
      runtimes.delete(id);
    }),
    onChange: vi.fn(),
  };
  return { host, runtimes, known, lifecycle: new SessionLifecycleController(host) };
}

describe("session runtime lifecycle", () => {
  it("owns cold restore even when the first registry probe reenters through another entry", async () => {
    const { host, runtimes, lifecycle } = fixture();
    const workspace = { workspacePath: "/repo", workspaceKey: "/repo" };
    const competing = vi.fn(async () => { runtimes.add("a"); });
    let joined: Promise<void> | undefined;
    const probe = vi.spyOn(host, "hasRuntime").mockImplementationOnce(() => {
      expect(lifecycle.hasPendingWork("a")).toBe(true);
      joined = lifecycle.initialize("a", competing, workspace);
      return false;
    });
    const first = lifecycle.ensureReady("a", workspace);
    expect(joined).toBe(first);
    await Promise.all([first, joined]);
    expect(probe).toHaveBeenCalled();
    expect(competing).not.toHaveBeenCalled();
    expect(host.activate).toHaveBeenCalledTimes(1);
    expect(host.onChange.mock.calls.map(([snapshot]) => snapshot.state)).toEqual(["starting", "ready"]);
  });

  it("keeps the original connection through preflight, queued restart and late validation", async () => {
    const { lifecycle, host } = fixture();
    const original = { workspacePath: "/repo", workspaceKey: "/repo", remoteSessionId: "one" };
    const workspace = { ...original };
    const gate = Promise.withResolvers<boolean>();
    host.exists.mockImplementationOnce(() => gate.promise);
    const pending = lifecycle.ensureReady("a", workspace);
    const restarting = lifecycle.restart("a", workspace);
    workspace.remoteSessionId = "two";
    await expect(lifecycle.ensureReady("a", workspace)).rejects.toMatchObject({ code: "conflict" });
    gate.resolve(true);
    await Promise.all([pending, restarting]);
    expect(host.activate.mock.calls).toEqual([["a", original], ["a", original]]);

    const startup = lifecycle.initialize("b", () => host.activate("b"));
    const joined = lifecycle.ensureReady("b", workspace);
    workspace.remoteSessionId = "three";
    await Promise.all([startup, joined]);
    expect(host.validateActivation).toHaveBeenLastCalledWith("b", { ...original, remoteSessionId: "two" });
  });

  it("never publishes a successful callback without a registered instance", async () => {
    const { lifecycle, host } = fixture();
    const first = lifecycle.initialize("a", async () => {}, undefined, "create");
    const joined = lifecycle.ensureReady("a");
    await expect(first).rejects.toMatchObject({ code: "conflict" });
    await expect(joined).rejects.toMatchObject({ code: "conflict" });
    expect(host.onChange).not.toHaveBeenCalledWith(expect.objectContaining({ state: "ready" }));
    expect(lifecycle.hasReleasedRuntime("a")).toBe(false);
    await lifecycle.ensureReady("a");
    expect(lifecycle.isReady("a")).toBe(true);
  });

  it("does not let a delayed disposal or validation borrow a replacement generation", async () => {
    const { lifecycle, host } = fixture();
    await lifecycle.ensureReady("a");
    const { generation } = await lifecycle.getState("a");
    const discard = vi.fn(async () => {});
    expect(lifecycle.isReady("a", generation)).toBe(true);
    await lifecycle.restart("a");
    expect(lifecycle.isReady("a", generation)).toBe(false);
    await expect(lifecycle.dispose("a", discard, generation)).rejects.toMatchObject({ code: "conflict" });
    expect(discard).not.toHaveBeenCalled();
    expect(lifecycle.isReady("a")).toBe(true);
    const current = await lifecycle.getState("a");
    await lifecycle.dispose("a", () => host.release("a"), current.generation);
    await expect(lifecycle.dispose("a", discard, current.generation)).rejects.toMatchObject({ code: "conflict" });
    expect(discard).not.toHaveBeenCalled();
    expect(host.release).toHaveBeenCalledTimes(2);
  });

  it("keeps the identity of a generation-zero record observed before the first operation", async () => {
    const { host } = fixture();
    let record = {};
    const lifecycle = new SessionLifecycleController({ ...host, runtimeToken: () => record });
    const { generation } = await lifecycle.getState("a");
    expect(lifecycle.isReady("a", generation)).toBe(true);
    record = {};
    await expect(lifecycle.dispose("a", () => host.release("a"), generation))
      .rejects.toMatchObject({ code: "conflict" });
    expect(host.release).not.toHaveBeenCalled();
  });

  it("does not grant admission when the registry probe synchronously starts retirement", async () => {
    const { lifecycle, host } = fixture();
    await lifecycle.ensureReady("a");
    let closing: Promise<void> | undefined;
    vi.spyOn(host, "hasRuntime").mockImplementationOnce(() => {
      closing = lifecycle.stop("a");
      return true;
    });
    expect(lifecycle.isReady("a")).toBe(false);
    await closing;
    expect(host.release).toHaveBeenCalledTimes(1);
  });

  it("does not report a retired generation after a reentrant restore reserved its successor", async () => {
    const { lifecycle, host } = fixture();
    await lifecycle.ensureReady("a");
    await lifecycle.stop("a");
    let restoring: Promise<void> | undefined;
    vi.spyOn(host, "hasRuntime").mockImplementationOnce(() => {
      restoring = lifecycle.ensureReady("a");
      return false;
    });
    expect(lifecycle.hasReleasedRuntime("a")).toBe(false);
    await restoring;
    expect(host.activate).toHaveBeenCalledTimes(2);
  });

  it("rejects a retired generation even during another history-only dispose", async () => {
    const { lifecycle } = fixture();
    await lifecycle.ensureReady("a");
    const { generation } = await lifecycle.getState("a");
    await lifecycle.stop("a");
    const gate = Promise.withResolvers<void>();
    const history = lifecycle.dispose("a", () => gate.promise);
    const late = lifecycle.dispose("a", async () => {}, generation);
    gate.resolve();
    await history;
    await expect(late).rejects.toMatchObject({ code: "conflict" });
  });

  it("rejects creation over a pre-existing runtime without touching its registration", async () => {
    const { lifecycle, runtimes, host } = fixture();
    runtimes.add("a");
    const create = vi.fn(async () => {});
    await expect(lifecycle.initialize("a", create, undefined, "create")).rejects.toMatchObject({ code: "conflict" });
    expect(create).not.toHaveBeenCalled();
    expect(host.release).not.toHaveBeenCalled();
    expect(host.onChange).not.toHaveBeenCalled();
    expect(lifecycle.isReady("a", 0)).toBe(true);
  });

  it.each(["ensureReady", "initialize"] as const)(
    "refuses to reuse a detached ready instance during %s preflight",
    async (method) => {
      const { lifecycle, runtimes, host } = fixture();
      await lifecycle.ensureReady("a");
      const workspace = { workspacePath: "/repo", workspaceKey: "/repo" };
      host.validateActivation.mockImplementationOnce(async () => { runtimes.delete("a"); });
      const next = method === "ensureReady"
        ? lifecycle.ensureReady("a", workspace)
        : lifecycle.initialize("a", () => host.activate("a"), workspace);
      await expect(next).rejects.toMatchObject({ code: "resourceReleaseFailed" });
      expect((await lifecycle.getState("a")).state).toBe("faulted");
      expect(host.activate).toHaveBeenCalledTimes(1);
      expect(host.release).not.toHaveBeenCalled();
    },
  );

  it("rejects an old join before starting a validation that the retiring projection might await", async () => {
    const { lifecycle, host } = fixture();
    const startup = lifecycle.initialize("a", () => host.activate("a"));
    const retiring = startup.then(() => lifecycle.stop("a"));
    const joined = lifecycle.ensureReady("a", { workspaceKey: "/repo", workspacePath: "/repo" });
    await expect(joined).rejects.toMatchObject({ code: "conflict" });
    await retiring;
    expect(host.validateActivation).not.toHaveBeenCalled();
  });

  it.each([false, true])("drains a failed create before settling its joiners and restart (cleanup failure: %s)", async (failCleanup) => {
    const { host, lifecycle, runtimes } = fixture();
    const failed = new Error("create failed after registration");
    const cleanup = new Error("discard failed");
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    host.release.mockImplementationOnce(async (id) => {
      runtimes.delete(id);
      entered.resolve();
      await gate.promise;
      if (failCleanup) throw cleanup;
    });
    const create = lifecycle.initialize("a", async () => {
      runtimes.add("a");
      throw failed;
    }, undefined, "create");
    const results = Promise.allSettled([create, lifecycle.ensureReady("a"), lifecycle.restart("a")]);
    await entered.promise;
    expect(lifecycle.isStopping("a")).toBe(true);
    expect(lifecycle.hasPendingWork("a")).toBe(true);
    await expect(lifecycle.initialize("a", async () => {})).rejects.toMatchObject({ code: "conflict" });
    gate.resolve();
    for (const result of await results) {
      expect(result.status).toBe("rejected");
      if (result.status !== "rejected") continue;
      if (failCleanup) expect(result.reason).toMatchObject({ errors: [failed, cleanup] });
      else expect(result.reason).toBe(failed);
    }
    expect(host.release).toHaveBeenCalledExactlyOnceWith("a", true);
    expect(host.activate).not.toHaveBeenCalled();
    expect(lifecycle.hasPendingWork("a")).toBe(failCleanup);
    expect(lifecycle.hasReleasedRuntime("a")).toBe(false);
    if (failCleanup) {
      await expect(lifecycle.ensureReady("a")).rejects.toMatchObject({ code: "recoveryRequired" });
    } else {
      await lifecycle.initialize("a", () => host.activate("a"), undefined, "create");
      expect(lifecycle.isReady("a")).toBe(true);
    }
  });

  it("quarantines a release that leaves an instance registered, without a second release", async () => {
    const { lifecycle, host } = fixture();
    await lifecycle.ensureReady("a");
    host.release.mockImplementationOnce(async () => {});
    const restarting = lifecycle.restart("a");
    const joined = lifecycle.ensureReady("a");
    await expect(restarting).rejects.toMatchObject({ code: "resourceReleaseFailed" });
    await expect(joined).rejects.toMatchObject({ code: "resourceReleaseFailed" });
    expect((await lifecycle.getState("a")).state).toBe("faulted");
    expect(lifecycle.isReady("a")).toBe(false);
    expect(host.activate).toHaveBeenCalledTimes(1);
    expect(host.release).toHaveBeenCalledTimes(1);
  });
  it("reserves one idle restart before async existence checks or new admission", async () => {
    const { lifecycle, host } = fixture();
    await lifecycle.ensureReady("a");
    const exists = Promise.withResolvers<boolean>();
    host.exists.mockImplementationOnce(() => exists.promise);
    const flight = lifecycle.restartIdle("a");
    expect(flight).toBeDefined();
    expect(lifecycle.idleRestartInProgress("a")).toBe(flight);
    expect(lifecycle.restartIdle("a")).toBeUndefined();
    expect(lifecycle.isReady("a")).toBe(false);
    exists.resolve(true);
    await flight;
    expect(lifecycle.idleRestartInProgress("a")).toBeUndefined();
    expect(host.release).toHaveBeenCalledTimes(1);
  });

  it("publishes the idle restart gate before reentrant host callbacks", async () => {
    const { lifecycle, host } = fixture();
    await lifecycle.ensureReady("a");
    let observed: Promise<void> | undefined;
    host.exists.mockImplementationOnce(async () => {
      observed = lifecycle.idleRestartInProgress("a");
      return true;
    });
    const restart = lifecycle.restartIdle("a");
    expect(observed).toBe(restart);
    await restart;
    expect(lifecycle.isReady("a")).toBe(true);
  });

  it("accepts reentrant projection joins only for the new ready generation", async () => {
    const { lifecycle, host } = fixture();
    await lifecycle.ensureReady("a");
    const unused = vi.fn(async () => {});
    let admitted = false;
    let joined: Promise<void> | undefined;
    host.onChange.mockImplementation(({ state }: { state: string }) => {
      if (state !== "ready") return;
      admitted = lifecycle.isReady("a") && !lifecycle.isStopping("a");
      joined = lifecycle.initialize("a", unused);
    });
    await lifecycle.restart("a");
    await joined;
    expect(admitted).toBe(true);
    expect(unused).not.toHaveBeenCalled();
    expect(host.activate).toHaveBeenCalledTimes(2);
  });

  it("does not discard by ID if shutdown reenters before activation is invoked", async () => {
    const { lifecycle, host } = fixture();
    let closing: Promise<void> | undefined;
    host.onChange.mockImplementationOnce(() => { closing = lifecycle.shutdown([], host.release); });
    await expect(lifecycle.ensureReady("a")).rejects.toMatchObject({ code: "conflict" });
    await closing;
    expect(host.activate).not.toHaveBeenCalled();
    expect(host.release).not.toHaveBeenCalled();
    expect((await lifecycle.getState("a")).state).toBe("unloaded");
  });

  it("does not give an already closing runtime to a waiter during ready notification", async () => {
    const { lifecycle, host } = fixture();
    let closing: Promise<void> | undefined;
    host.onChange.mockImplementation(({ state }: { state: string }) => {
      if (state === "ready") closing = lifecycle.shutdown([], host.release);
    });
    await expect(lifecycle.ensureReady("a")).rejects.toMatchObject({ code: "conflict" });
    await closing;
    expect(host.release).toHaveBeenCalledExactlyOnceWith("a");
  });

  it("owns history-only disposal before the first async projection drain", async () => {
    const { lifecycle, host } = fixture();
    const projection = Promise.withResolvers<void>();
    const dispose = vi.fn(() => projection.promise);
    const closing = lifecycle.dispose("a", dispose);
    const duplicate = lifecycle.dispose("a", dispose);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(lifecycle.isStopping("a")).toBe(true);
    await expect(lifecycle.initialize("a", async () => {})).rejects.toMatchObject({ code: "conflict" });
    const resume = lifecycle.ensureReady("a");
    expect(host.activate).not.toHaveBeenCalled();
    projection.resolve();
    await Promise.all([closing, duplicate, resume]);
    expect(host.activate).toHaveBeenCalledTimes(1);
    expect(host.release).not.toHaveBeenCalled();
  });

  it.each(["ensureReady", "initialize"] as const)(
    "validates %s joining an old contextless startup",
    async (method) => {
      const { lifecycle, host } = fixture();
      const gate = Promise.withResolvers<void>();
      const startup = lifecycle.initialize("a", () => gate.promise.then(() => host.activate("a")));
      const workspace = { workspacePath: "/wrong", workspaceKey: "/wrong" };
      host.validateActivation.mockRejectedValue(new Error("wrong workspace"));
      const unusedActivation = vi.fn(async () => {});
      const joined =
        method === "ensureReady"
          ? lifecycle.ensureReady("a", workspace)
          : lifecycle.initialize("a", unusedActivation, workspace);
      const rejection = expect(joined).rejects.toThrow("wrong workspace");
      gate.resolve();
      await startup;
      await rejection;
      expect(host.validateActivation).toHaveBeenCalledWith("a", workspace);
      expect(unusedActivation).not.toHaveBeenCalled();
      expect(host.release).not.toHaveBeenCalled();
      expect((await lifecycle.getState("a")).state).toBe("ready");
    },
  );

  it("registers creation ownership before persistence without running restore validation", async () => {
    const { lifecycle, host } = fixture();
    const gate = Promise.withResolvers<void>();
    const workspace = { workspacePath: "/repo", workspaceKey: "/repo" };
    host.validateActivation.mockRejectedValue(new Error("not persisted yet"));
    const startup = lifecycle.initialize("new", () => gate.promise.then(() => host.activate("new")), workspace, "create");
    const joined = lifecycle.ensureReady("new", workspace);
    await expect(
      lifecycle.ensureReady("new", { workspacePath: "/other", workspaceKey: "/other" }),
    ).rejects.toMatchObject({ code: "conflict" });
    gate.resolve();
    await Promise.all([startup, joined]);
    expect(host.validateActivation).not.toHaveBeenCalled();
  });

  it("keeps one workspace per flight and validates restart before releasing", async () => {
    const { lifecycle, host, runtimes } = fixture();
    const workspace = { workspacePath: "/repo/", workspaceKey: "/repo/" };
    const other = { workspacePath: "/other", workspaceKey: "/other" };
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    host.activate.mockImplementationOnce(async (id) => {
      entered.resolve();
      await gate.promise;
      runtimes.add(id);
    });
    const startup = lifecycle.ensureReady("a", workspace);
    await entered.promise;
    await expect(lifecycle.restart("a", other)).rejects.toMatchObject({ code: "conflict" });
    await expect(lifecycle.ensureReady("a", other)).rejects.toMatchObject({ code: "conflict" });
    const restarting = lifecycle.restart("a", workspace);
    gate.resolve();
    await Promise.all([startup, restarting]);
    expect(host.activate).toHaveBeenLastCalledWith("a", workspace);
    host.release.mockClear();
    host.validateActivation.mockRejectedValueOnce(new Error("wrong workspace"));
    await expect(lifecycle.restart("a", workspace)).rejects.toThrow("wrong workspace");
    expect(host.release).not.toHaveBeenCalled();
    expect((await lifecycle.getState("a")).state).toBe("ready");
  });

  it("does not treat a deleted persistent session as ready even if its old runtime remains", async () => {
    const { lifecycle, known } = fixture();
    await lifecycle.ensureReady("a");
    known.delete("a");
    await expect(lifecycle.ensureReady("a")).rejects.toMatchObject({ code: "sessionNotFound" });
  });
  it("queries without activating and rejects unknown identities", async () => {
    const { lifecycle, host } = fixture();
    expect(await lifecycle.getState("a")).toMatchObject({
      sessionId: "a",
      state: "unloaded",
      lastError: null,
    });
    await expect(lifecycle.getState("missing")).rejects.toMatchObject({ code: "sessionNotFound" });
    expect(host.activate).not.toHaveBeenCalled();
  });

  it("joins concurrent startup and does not expose a registered partial instance as ready", async () => {
    const { lifecycle, host, runtimes } = fixture();
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    host.activate.mockImplementation(async (id) => {
      runtimes.add(id);
      entered.resolve();
      await gate.promise;
    });
    const first = lifecycle.ensureReady("a");
    const second = lifecycle.ensureReady("a");
    await entered.promise;
    expect((await lifecycle.getState("a")).state).toBe("starting");
    gate.resolve();
    await Promise.all([first, second]);
    await lifecycle.ensureReady("a");
    expect(host.activate).toHaveBeenCalledTimes(1);
    expect((await lifecycle.getState("a")).state).toBe("ready");
  });

  it("waits for real release before recreating and joins duplicate stops", async () => {
    const { lifecycle, host, runtimes } = fixture();
    await lifecycle.ensureReady("a");
    const gate = Promise.withResolvers<void>();
    host.release.mockImplementation(async (id) => {
      runtimes.delete(id);
      await gate.promise;
    });
    const stop = lifecycle.stop("a");
    const duplicate = lifecycle.stop("a");
    const ready = lifecycle.ensureReady("a");
    expect((await lifecycle.getState("a")).state).toBe("stopping");
    expect(host.activate).toHaveBeenCalledTimes(1);
    gate.resolve();
    await Promise.all([stop, duplicate, ready]);
    expect(host.release).toHaveBeenCalledTimes(1);
    expect(host.activate).toHaveBeenCalledTimes(2);
  });

  it("owns the whole restart including its unloaded interval", async () => {
    const { lifecycle, host, runtimes } = fixture();
    await lifecycle.ensureReady("a");
    const gate = Promise.withResolvers<void>();
    host.release.mockImplementation(async (id) => {
      runtimes.delete(id);
      await gate.promise;
    });
    const restart = lifecycle.restart("a");
    const duplicate = lifecycle.restart("a");
    const ready = lifecycle.ensureReady("a");
    await expect(lifecycle.stop("a")).rejects.toMatchObject({ code: "conflict" });
    gate.resolve();
    await Promise.all([restart, duplicate, ready]);
    expect(host.release).toHaveBeenCalledTimes(1);
    expect(host.activate).toHaveBeenCalledTimes(2);
  });

  it("coalesces restart during startup without overlapping instances", async () => {
    const { lifecycle, host, runtimes } = fixture();
    const gate = Promise.withResolvers<void>();
    host.activate.mockImplementation(async (id) => {
      if (id === "a") await gate.promise;
      runtimes.add(id);
    });
    const pending = lifecycle.ensureReady("a");
    await expect(lifecycle.stop("a")).rejects.toMatchObject({ code: "conflict" });
    const restarting = lifecycle.restart("a");
    const duplicate = lifecycle.restart("a");
    expect(host.release).not.toHaveBeenCalled();
    await lifecycle.ensureReady("b");
    expect((await lifecycle.getState("b")).state).toBe("ready");
    gate.resolve();
    await pending;
    await Promise.all([restarting, duplicate]);
    expect(host.activate.mock.calls.filter(([id]) => id === "a")).toHaveLength(2);
    expect(host.release).toHaveBeenCalledTimes(1);
  });

  it("reserves restart before earlier startup observers can stop the runtime", async () => {
    const { lifecycle, host, runtimes } = fixture();
    const gate = Promise.withResolvers<void>();
    host.activate.mockImplementationOnce(async (id) => {
      await gate.promise;
      runtimes.add(id);
    });
    const startup = lifecycle.ensureReady("a");
    const competingStop = startup.then(() => lifecycle.stop("a"));
    const rejection = expect(competingStop).rejects.toMatchObject({ code: "conflict" });
    const restart = lifecycle.restart("a");
    void restart.catch(() => undefined);
    gate.resolve();
    await rejection;
    await restart;
    expect(host.release).toHaveBeenCalledTimes(1);
    expect(host.activate).toHaveBeenCalledTimes(2);
  });

  it("invalidates history-only resources even when no runtime is loaded", async () => {
    const { lifecycle, host } = fixture();
    await lifecycle.restart("a");
    expect(host.release).toHaveBeenCalledWith("a");
    expect(host.activate).toHaveBeenCalledTimes(1);
  });

  it("keeps lifecycle versions monotonic across stop and reopen", async () => {
    const { lifecycle } = fixture();
    await lifecycle.ensureReady("a");
    const first = await lifecycle.getState("a");
    await lifecycle.stop("a");
    const stopped = await lifecycle.getState("a");
    await lifecycle.ensureReady("a");
    const reopened = await lifecycle.getState("a");
    expect(stopped.revision).toBeGreaterThan(first.revision);
    expect(reopened.revision).toBeGreaterThan(stopped.revision);
    expect(reopened.generation).toBeGreaterThan(first.generation);
  });

  it("keeps a rejected preflight ready and preserves its instance", async () => {
    const { lifecycle, host } = fixture();
    await lifecycle.ensureReady("a");
    host.assertCanStop.mockImplementation(() => {
      throw new Error("busy");
    });
    await expect(lifecycle.stop("a")).rejects.toThrow("busy");
    expect((await lifecycle.getState("a")).state).toBe("ready");
    expect(host.release).not.toHaveBeenCalled();
  });

  it("cleans partial startup and allows an explicit retry", async () => {
    const { lifecycle, host, runtimes } = fixture();
    host.activate.mockImplementationOnce(async (id) => {
      runtimes.add(id);
      throw new Error("init failed");
    });
    await expect(lifecycle.ensureReady("a")).rejects.toThrow("init failed");
    expect(await lifecycle.getState("a")).toMatchObject({
      state: "unloaded",
      lastError: { operation: "ensureReady" },
    });
    expect(host.release).toHaveBeenCalledTimes(1);
    await lifecycle.ensureReady("a");
    expect(await lifecycle.getState("a")).toMatchObject({ state: "ready", lastError: null });
  });

  it("publishes one bound retry and never retires a replacement during the original drain", async () => {
    const { host } = fixture();
    let record: object | undefined;
    const release = vi.fn(async () => { record = undefined; });
    const lifecycle = new SessionLifecycleController({
      ...host,
      hasRuntime: () => record !== undefined,
      runtimeToken: () => record,
      release,
    });
    const bind = () => {
      record = {};
      lifecycle.bindRuntime("a", record);
    };
    const first = lifecycle.initialize("a", async () => {
      bind();
      throw new Error("restore failed");
    });
    expect(lifecycle.ensureReady("a")).toBe(first);
    await expect(first).rejects.toThrow("restore failed");
    expect(record).toBeUndefined();
    host.activate.mockImplementationOnce(async () => { bind(); });
    const retry = lifecycle.ensureReady("a");
    expect(lifecycle.initialize("a", async () => {})).toBe(retry);
    await retry;
    expect(host.onChange.mock.calls.filter(([snapshot]) => snapshot.state === "ready")).toHaveLength(1);

    const detached = Promise.withResolvers<void>();
    const draining = Promise.withResolvers<void>();
    release.mockImplementationOnce(async () => {
      record = undefined;
      detached.resolve();
      await draining.promise;
    });
    const restarting = lifecycle.restart("a");
    await detached.promise;
    const replacement = {};
    record = replacement;
    const closing = lifecycle.shutdown(["a"], release);
    draining.resolve();
    await expect(restarting).rejects.toMatchObject({ code: "resourceReleaseFailed" });
    await expect(closing).rejects.toBeInstanceOf(AggregateError);
    expect(record).toBe(replacement);
    expect(host.activate).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(2);
  });

  it("quarantines failed release and never restarts or replays cleanup", async () => {
    const { lifecycle, host, runtimes } = fixture();
    await lifecycle.ensureReady("a");
    host.release.mockImplementation(async (id) => {
      runtimes.delete(id);
      throw new Error("resource timeout");
    });
    const stopping = lifecycle.stop("a");
    const waiting = lifecycle.ensureReady("a");
    await expect(stopping).rejects.toThrow("resource timeout");
    await expect(waiting).rejects.toThrow("resource timeout");
    expect((await lifecycle.getState("a")).state).toBe("faulted");
    for (const action of ["ensureReady", "stop", "restart"] as const) {
      await expect(lifecycle[action]("a")).rejects.toMatchObject({ code: "recoveryRequired" });
    }
    expect(host.activate).toHaveBeenCalledTimes(1);
    expect(host.release).toHaveBeenCalledTimes(1);
  });

  it("only confirms a fully retired published generation, never history or failed startup cleanup", async () => {
    const { lifecycle, host, runtimes } = fixture();
    expect(lifecycle.hasReleasedRuntime("a")).toBe(false);
    await lifecycle.dispose("a", async () => {});
    expect(lifecycle.hasReleasedRuntime("a")).toBe(false);
    host.activate.mockRejectedValueOnce(new Error("never published"));
    await expect(lifecycle.ensureReady("a")).rejects.toThrow("never published");
    await lifecycle.dispose("a", async () => {});
    expect(lifecycle.hasReleasedRuntime("a")).toBe(false);
    await lifecycle.ensureReady("a");
    const stopping = lifecycle.stop("a");
    expect(lifecycle.hasReleasedRuntime("a")).toBe(false);
    await stopping;
    expect(lifecycle.hasReleasedRuntime("a")).toBe(true);
    runtimes.add("a");
    expect(lifecycle.hasReleasedRuntime("a")).toBe(false);
    runtimes.delete("a");
    host.activate.mockRejectedValueOnce(new Error("replacement failed"));
    const replacing = lifecycle.ensureReady("a");
    expect(lifecycle.hasReleasedRuntime("a")).toBe(false);
    await expect(replacing).rejects.toThrow("replacement failed");
    await lifecycle.dispose("a", async () => {});
    expect(lifecycle.hasReleasedRuntime("a")).toBe(false);
  });

  it("seals admission before shutdown callbacks and drains unpublished activations exactly once", async () => {
    const { lifecycle, host, runtimes } = fixture();
    const activating = Promise.withResolvers<void>();
    const cleanup = Promise.withResolvers<void>();
    const discarded = Promise.withResolvers<void>();
    const startup = lifecycle.initialize("a", async () => {
      await activating.promise;
      runtimes.add("a");
    });
    const retry = lifecycle.restart("a");
    const results = Promise.allSettled([startup, retry]);
    host.release.mockImplementationOnce(async (id) => {
      runtimes.delete(id);
      discarded.resolve();
      await cleanup.promise;
    });
    runtimes.add("b");
    let reentered: Promise<void> | undefined;
    const release = vi.fn(async (id: string) => {
      runtimes.delete(id);
      reentered = lifecycle.shutdown([], host.release);
    });
    const closing = lifecycle.shutdown(runtimes, release);
    let closed = false;
    const observed = closing.then(() => { closed = true; });
    expect(lifecycle.shutdown([], host.release)).toBe(closing);
    expect(lifecycle.isReady("b")).toBe(false);
    expect(lifecycle.isStopping("b")).toBe(true);
    expect(lifecycle.hasPendingWork("b")).toBe(true);
    await expect(lifecycle.ensureReady("b")).rejects.toMatchObject({ code: "conflict" });
    await expect(lifecycle.initialize("new", async () => {})).rejects.toMatchObject({ code: "conflict" });
    activating.resolve();
    await discarded.promise;
    expect(closed).toBe(false);
    expect(host.release).toHaveBeenCalledExactlyOnceWith("a", true);
    cleanup.resolve();
    await observed;
    expect(reentered).toBe(closing);
    expect(release).toHaveBeenCalledExactlyOnceWith("b");
    expect((await results).map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(host.activate).not.toHaveBeenCalled();
    expect(host.onChange).not.toHaveBeenCalledWith(expect.objectContaining({ state: "ready" }));
    expect(runtimes.size).toBe(0);
  });

  it("does not start after shutdown wins an existence check or restart release", async () => {
    const { lifecycle, host, runtimes } = fixture();
    await lifecycle.ensureReady("a");
    const gate = Promise.withResolvers<void>();
    const detached = Promise.withResolvers<void>();
    host.release.mockImplementationOnce(async (id) => {
      runtimes.delete(id);
      detached.resolve();
      await gate.promise;
    });
    const restart = lifecycle.restart("a");
    await detached.promise;
    const exists = Promise.withResolvers<boolean>();
    host.exists.mockImplementationOnce(() => exists.promise);
    const restore = lifecycle.ensureReady("b");
    const results = Promise.allSettled([restart, restore]);
    const closing = lifecycle.shutdown(runtimes, host.release);
    exists.resolve(true);
    gate.resolve();
    await closing;
    expect((await results).map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(host.release).toHaveBeenCalledTimes(1);
    expect(host.activate).toHaveBeenCalledTimes(1);
  });

  it("waits for a late join validation even when a sibling close fails", async () => {
    const { lifecycle, host, runtimes } = fixture();
    const validating = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    host.validateActivation.mockImplementationOnce(() => {
      entered.resolve();
      return validating.promise;
    });
    const startup = lifecycle.initialize("a", () => host.activate("a"));
    const joined = lifecycle.ensureReady("a", { workspaceKey: "/repo", workspacePath: "/repo" });
    await startup;
    await entered.promise;
    runtimes.add("b");
    const failed = Promise.withResolvers<void>();
    const release = vi.fn(async (id: string) => {
      runtimes.delete(id);
      if (id === "b") {
        failed.resolve();
        throw new Error("undrained");
      }
    });
    const closing = lifecycle.shutdown(runtimes, release);
    let settled = false;
    const rejection = expect(closing).rejects.toBeInstanceOf(AggregateError).then(() => { settled = true; });
    await failed.promise;
    expect(settled).toBe(false);
    expect(lifecycle.hasPendingWork("a")).toBe(true);
    validating.resolve();
    await expect(joined).rejects.toMatchObject({ code: "conflict" });
    await rejection;
    expect(release).toHaveBeenCalledTimes(2);
    expect((await lifecycle.getState("b")).state).toBe("faulted");
  });

  it("does not retry a failing detached close or run the restore queued behind it", async () => {
    const { lifecycle, host, runtimes } = fixture();
    await lifecycle.ensureReady("a");
    const gate = Promise.withResolvers<void>();
    const stopping = lifecycle.dispose("a", () => {
      runtimes.delete("a");
      return gate.promise;
    });
    const queued = lifecycle.ensureReady("a");
    const results = Promise.allSettled([stopping, queued]);
    const closing = lifecycle.shutdown(runtimes, host.release);
    gate.reject(new Error("release failed"));
    await expect(closing).rejects.toBeInstanceOf(AggregateError);
    expect((await results).map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(host.release).not.toHaveBeenCalled();
    expect(host.activate).toHaveBeenCalledTimes(1);
  });

  it("quarantines a failed pre-publication reservation release without discarding by ID", async () => {
    const { lifecycle, host } = fixture();
    const failure = new SessionLifecycleError("resourceReleaseFailed", "Reservation release failed", {
      cause: new AggregateError([new Error("startup"), new Error("release")]),
    });
    host.activate.mockRejectedValueOnce(failure);
    const first = lifecycle.ensureReady("a");
    const joined = lifecycle.initialize("a", async () => {});
    await expect(first).rejects.toBe(failure);
    await expect(joined).rejects.toBe(failure);
    expect(host.release).not.toHaveBeenCalled();
    expect(lifecycle.hasPendingWork("a")).toBe(true);
    expect(await lifecycle.getState("a")).toMatchObject({
      state: "faulted", lastError: { code: "resourceReleaseFailed" },
    });
    await expect(lifecycle.ensureReady("a")).rejects.toMatchObject({ code: "recoveryRequired" });
  });

  it("quarantines initialization cleanup failure with both errors retained", async () => {
    const { lifecycle, host } = fixture();
    host.activate.mockRejectedValue(new Error("init failed"));
    host.release.mockRejectedValue(new Error("cleanup failed"));
    await expect(lifecycle.ensureReady("a")).rejects.toBeInstanceOf(AggregateError);
    expect((await lifecycle.getState("a")).state).toBe("faulted");
  });
});

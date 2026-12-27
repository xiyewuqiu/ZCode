import { describe, expect, it, vi } from "vitest";
import {
  SessionLifecycleController,
  type SessionLifecycleHost,
  type SessionLifecycleSnapshot,
} from "../../src/session-lifecycle/index.js";

const id = "cold";
const workspace = { workspaceKey: "/repo", workspacePath: "/repo", remoteSessionId: "one" };

function fixture() {
  let record: { residencyFinalizationCount: number } | undefined;
  const host = {
    exists: vi.fn(async () => true),
    hasRuntime: () => !!record,
    runtimeToken: vi.fn(() => record),
    validateActivation: vi.fn(async () => {}),
    assertCanStop: vi.fn(),
    activate: vi.fn(async () => { bind(); }),
    release: vi.fn(async () => { record = undefined; }),
    onChange: vi.fn((_snapshot: SessionLifecycleSnapshot) => {}),
    onOperationSettled: vi.fn(),
  } satisfies SessionLifecycleHost;
  const lifecycle = new SessionLifecycleController(host);
  function bind(): void {
    record = { residencyFinalizationCount: 0 };
    lifecycle.bindRuntime(id, record);
  }
  return {
    host, lifecycle, bind, current: () => record, detach: () => { record = undefined; },
    reinsert(previous: NonNullable<typeof record>) {
      record = previous;
      lifecycle.bindRuntime(id, previous);
    },
  };
}

describe("cold runtime reservation and attachment", () => {
  it("opens binding only for materialization, not for a reentrant starting observer", async () => {
    const { host, lifecycle, bind, detach } = fixture();
    host.onChange.mockImplementationOnce(() => {
      expect(() => bind()).toThrow();
      detach();
    });
    await lifecycle.ensureReady(id);
    expect(host.activate).toHaveBeenCalledTimes(1);
    expect(lifecycle.isReady(id)).toBe(true);
  });

  it("does not overwrite a binding acquired during the outer registry read", async () => {
    const { host, lifecycle, bind, current } = fixture();
    await lifecycle.initialize(id, async () => {
      host.runtimeToken.mockImplementationOnce(() => {
        const stale = current();
        bind();
        return stale;
      });
      expect(() => bind()).toThrow();
      lifecycle.bindRuntime(id, current()!);
    });
    expect(lifecycle.isReady(id)).toBe(true);
  });

  it("merges identical contextless joins, including reentry during validation, but not another connection", async () => {
    const { lifecycle, host } = fixture();
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const activate = vi.fn(async () => {});
    let reentered: Promise<void> | undefined;
    host.validateActivation.mockImplementationOnce(() => {
      reentered = lifecycle.initialize(id, activate, { ...workspace });
      entered.resolve();
      return gate.promise;
    }).mockRejectedValueOnce(new Error("wrong connection"));
    const cold = lifecycle.initialize(id, host.activate);
    const joined = lifecycle.ensureReady(id, workspace);
    expect(lifecycle.initialize(id, activate, { ...workspace })).toBe(joined);
    const wrong = lifecycle.ensureReady(id, { ...workspace, remoteSessionId: "two" });
    const rejected = expect(wrong).rejects.toThrow("wrong connection");
    await cold;
    await entered.promise;
    expect(reentered).toBe(joined);
    expect(lifecycle.ensureReady(id, workspace)).toBe(joined);
    gate.resolve();
    await Promise.all([joined, rejected]);
    expect(host.validateActivation).toHaveBeenCalledTimes(2);
    expect(activate).not.toHaveBeenCalled();
    expect(lifecycle.hasPendingWork()).toBe(false);
  });

  it("shares the pending attachment with an earlier startup observer before validation begins", async () => {
    const { lifecycle, host } = fixture();
    const cold = lifecycle.initialize(id, host.activate);
    let reentered: Promise<void> | undefined;
    const observed = cold.then(() => { reentered = lifecycle.ensureReady(id, { ...workspace }); });
    const joined = lifecycle.ensureReady(id, workspace);
    await observed;
    await Promise.all([reentered, joined]);
    expect(reentered).toBe(joined);
    expect(host.validateActivation).toHaveBeenCalledTimes(1);
    expect(host.activate).toHaveBeenCalledTimes(1);
  });

  it.each(["restore", "restart"] as const)("preserves one reservation when queued %s starts materializing", async (action) => {
    const { lifecycle, host, bind } = fixture();
    await lifecycle.ensureReady(id);
    const predecessor = action === "restore" ? lifecycle.stop(id) : lifecycle.initialize(id, host.activate);
    const queued = action === "restore" ? lifecycle.ensureReady(id) : lifecycle.restart(id);
    const joined = lifecycle.ensureReady(id, workspace);
    let reentered: Promise<void> | undefined;
    let duplicate: Promise<void> | undefined;
    host.activate.mockImplementationOnce(async () => {
      reentered = lifecycle.initialize(id, host.activate, { ...workspace });
      duplicate = lifecycle.ensureReady(id);
      bind();
    });
    await Promise.all([predecessor, queued, joined]);
    expect(duplicate).toBe(queued);
    expect(reentered).toBe(joined);
    expect(host.activate).toHaveBeenCalledTimes(2);
    expect(host.release).toHaveBeenCalledTimes(1);
    expect(lifecycle.hasPendingWork()).toBe(false);
  });

  it("settles a failed unbound reservation once, without blind discard or a queued second acquisition", async () => {
    const { lifecycle, host } = fixture();
    const rollback = Promise.withResolvers<void>();
    const failed = new Error("presence rejected");
    const reserve = vi.fn(async () => {
      await rollback.promise;
      throw failed;
    });
    const cold = lifecycle.initialize(id, reserve, workspace);
    expect(lifecycle.ensureReady(id, workspace)).toBe(cold);
    const results = Promise.allSettled([cold, lifecycle.restart(id, workspace)]);
    expect(lifecycle.hasPendingWork(id)).toBe(true);
    rollback.resolve();
    for (const result of await results) expect(result).toMatchObject({ status: "rejected", reason: failed });
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(host.release).not.toHaveBeenCalled();
    expect(host.activate).not.toHaveBeenCalled();
    expect(lifecycle.hasPendingWork(id)).toBe(false);
    const retry = lifecycle.ensureReady(id, workspace);
    expect(lifecycle.initialize(id, reserve, workspace)).toBe(retry);
    await retry;
    expect(host.activate).toHaveBeenCalledTimes(1);
  });

  it("shares rejection across the queued owner and an attachment without waking an unloaded runtime", async () => {
    const { lifecycle, host } = fixture();
    await lifecycle.ensureReady(id);
    host.onOperationSettled.mockClear();
    const failure = new Error("cold recovery failed");
    host.activate.mockRejectedValueOnce(failure);
    const stop = lifecycle.stop(id);
    const restore = lifecycle.ensureReady(id);
    const joined = lifecycle.ensureReady(id, workspace);
    const results = await Promise.allSettled([stop, restore, joined]);
    expect(results).toEqual([
      { status: "fulfilled", value: undefined },
      { status: "rejected", reason: failure },
      { status: "rejected", reason: failure },
    ]);
    expect(host.release).toHaveBeenCalledTimes(1);
    expect(host.onOperationSettled).not.toHaveBeenCalled();
    expect(lifecycle.hasPendingWork(id)).toBe(false);
    await lifecycle.ensureReady(id, workspace);
    expect(host.onOperationSettled).toHaveBeenCalledExactlyOnceWith(id);
  });

  it("discards a bound restore once if deletion wins before publication", async () => {
    const { host, lifecycle, bind, current } = fixture();
    const gate = Promise.withResolvers<void>();
    const cold = lifecycle.initialize(id, async () => {
      bind();
      await gate.promise;
    });
    const joined = lifecycle.ensureReady(id);
    host.exists.mockResolvedValue(false);
    gate.resolve();
    await expect(cold).rejects.toMatchObject({ code: "sessionNotFound" });
    await expect(joined).rejects.toMatchObject({ code: "sessionNotFound" });
    expect(current()).toBeUndefined();
    expect(host.release).toHaveBeenCalledExactlyOnceWith(id, true);
    expect(host.onChange).not.toHaveBeenCalledWith(expect.objectContaining({ state: "ready" }));
    expect(lifecycle.hasReleasedRuntime(id)).toBe(false);
    expect(lifecycle.hasPendingWork(id)).toBe(false);
  });

  it.each(["ready", "joining"])("does not admit a deleted record after %s workspace validation", async (phase) => {
    const { host, lifecycle } = fixture();
    await lifecycle.ensureReady(id);
    host.validateActivation.mockImplementationOnce(async () => { host.exists.mockResolvedValue(false); });
    const reuse = phase === "joining" ? lifecycle.initialize(id, host.activate) : undefined;
    const attached = lifecycle.ensureReady(id, workspace);
    await reuse;
    await expect(attached).rejects.toMatchObject({ code: "sessionNotFound" });
    await lifecycle.dispose(id, host.release);
    expect(host.release).toHaveBeenCalledTimes(1);
  });
});

describe("retirement and deletion interleavings", () => {
  it.each(["stop", "discard"] as const)("never rebinds a retired record after %s, even across another generation", async (mode) => {
    const { lifecycle, host, current, bind, reinsert } = fixture();
    let retired: ReturnType<typeof current>;
    const first = lifecycle.initialize(id, async () => {
      bind();
      retired = current();
      if (mode === "discard") throw new Error("failed after binding");
    });
    if (mode === "stop") {
      await first;
      host.onOperationSettled.mockClear();
      await lifecycle.stop(id);
    } else {
      await expect(first).rejects.toThrow("failed after binding");
    }
    expect(host.onOperationSettled).not.toHaveBeenCalled();
    await lifecycle.ensureReady(id);
    await lifecycle.stop(id);
    const replay = lifecycle.initialize(id, async () => { reinsert(retired!); });
    expect(lifecycle.ensureReady(id)).toBe(replay);
    await expect(replay).rejects.toMatchObject({ code: "resourceReleaseFailed" });
    expect(lifecycle.isReady(id)).toBe(false);
    expect(host.release).toHaveBeenCalledTimes(2);
    expect(host.onChange.mock.calls.filter(([state]) => state.state === "ready")).toHaveLength(mode === "stop" ? 2 : 1);
  });

  it("rejects idle replacement both before and during preflight while execution still holds a reference", async () => {
    const { host, lifecycle, current } = fixture();
    await lifecycle.ensureReady(id);
    const original = current()!;
    original.residencyFinalizationCount = 1;
    expect(lifecycle.restartIdle(id)).toBeUndefined();
    original.residencyFinalizationCount = 0;
    host.validateActivation.mockImplementationOnce(async () => { original.residencyFinalizationCount = 1; });
    await expect(lifecycle.restartIdle(id)).rejects.toMatchObject({ code: "conflict" });
    expect(host.release).not.toHaveBeenCalled();
    expect(lifecycle.isReady(id)).toBe(true);
    expect(current()).toBe(original);
  });

  it("quarantines premature release even if the host already detached the referenced record", async () => {
    const { host, lifecycle, current } = fixture();
    await lifecycle.ensureReady(id);
    const original = current()!;
    original.residencyFinalizationCount = 1;
    const restarting = lifecycle.restart(id);
    expect(lifecycle.ensureReady(id)).toBe(restarting);
    await expect(restarting).rejects.toMatchObject({ code: "resourceReleaseFailed" });
    original.residencyFinalizationCount = 0;
    await expect(lifecycle.ensureReady(id)).rejects.toMatchObject({ code: "recoveryRequired" });
    expect(host.activate).toHaveBeenCalledTimes(1);
    expect(host.release).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("keeps the old owner through finalization and presence release (deleted: %s)", async (deleted) => {
    const { host, lifecycle, current, detach } = fixture();
    await lifecycle.ensureReady(id);
    const { generation } = await lifecycle.getState(id);
    const original = current()!;
    const finalizing = Promise.withResolvers<void>();
    const drained = Promise.withResolvers<void>();
    const presence = Promise.withResolvers<void>();
    const releasing = Promise.withResolvers<void>();
    original.residencyFinalizationCount = 1;
    let joined: Promise<void> | undefined;
    host.release.mockImplementationOnce(async () => {
      detach();
      joined = lifecycle.ensureReady(id);
      finalizing.resolve();
      await drained.promise;
      original.residencyFinalizationCount = 0;
      releasing.resolve();
      await presence.promise;
    });
    const restarting = lifecycle.restart(id);
    await finalizing.promise;
    expect(joined).toBe(restarting);
    expect(host.activate).toHaveBeenCalledTimes(1);
    drained.resolve();
    await releasing.promise;
    expect(lifecycle.hasPendingWork(id)).toBe(true);
    expect(host.activate).toHaveBeenCalledTimes(1);
    if (deleted) host.exists.mockResolvedValue(false);
    presence.resolve();
    if (deleted) {
      await expect(restarting).rejects.toMatchObject({ code: "sessionNotFound" });
      expect(host.activate).toHaveBeenCalledTimes(1);
      expect(current()).toBeUndefined();
    } else {
      await restarting;
      const replacement = current();
      expect(replacement).not.toBe(original);
      await expect(lifecycle.dispose(id, host.release, generation)).rejects.toMatchObject({ code: "conflict" });
      expect(lifecycle.isReady(id)).toBe(true);
      expect(current()).toBe(replacement);
    }
    expect(host.release).toHaveBeenCalledTimes(1);
  });
});

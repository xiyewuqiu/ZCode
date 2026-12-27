import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionId, createTurnId, type SessionId, type TurnSteerResult } from "@zcode/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileTouchTarget } from "../src/runtime/file-touch/contract.js";
import { FileTouchIndex } from "../src/runtime/file-touch/runtime.js";

const path = "src/never-share-this-name.ts";
const edit = (start = 4, end = 6) => ({
  intent: "private intent",
  path,
  ranges: [{ start, end }],
  toolName: "Edit",
});
const queued: TurnSteerResult = {
  kind: "queued", pendingInputId: "pending", queueLength: 1, turnId: createTurnId("receiving"),
};
const rejected: TurnSteerResult = { kind: "rejected", reason: "no_active_turn" };

function target(name: string, parentSessionId?: SessionId) {
  return {
    canRead: vi.fn(async (_paths: readonly string[]) => true),
    parentSessionId,
    sessionId: createSessionId(name),
    steer: vi.fn(async (_text: string): Promise<TurnSteerResult> => queued),
  } satisfies FileTouchTarget;
}

describe("file touch delivery generations", () => {
  it("only confirms queued notices and handles concurrent flushes without duplicate delivery", async () => {
    const failure = vi.fn();
    const index = new FileTouchIndex({ coalesceMs: 60_000, onDeliveryError: failure });
    const a = target("a");
    const b = target("b");
    const pending = Promise.withResolvers<TurnSteerResult>();
    a.steer.mockResolvedValueOnce(rejected).mockRejectedValueOnce(new Error("transport"))
      .mockReturnValueOnce(pending.promise);
    index.registerSession(a);
    index.registerSession(b);
    const touch = (sessionId: SessionId) => index.noteTouches({ mutations: [edit()], sessionId });
    try {
      touch(a.sessionId);
      touch(b.sessionId);
      expect(await index.flush()).toBe(0);
      expect(touch(b.sessionId)).toHaveLength(1);
      expect(await index.flush()).toBe(0);
      expect(failure).toHaveBeenCalledOnce();
      expect(touch(b.sessionId)).toHaveLength(1);
      const delivery = index.flush();
      await vi.waitFor(() => expect(a.steer).toHaveBeenCalledTimes(3));
      touch(b.sessionId);
      const duplicate = index.flush();
      pending.resolve(queued);
      await Promise.all([delivery, duplicate]);
      expect(touch(b.sessionId)).toEqual([]);
      expect(a.steer).toHaveBeenCalledTimes(3);
    } finally {
      pending.resolve(rejected);
      index.dispose();
    }
  });

  it("does not let a replaced source registration inherit the old warning token", async () => {
    const index = new FileTouchIndex({ coalesceMs: 60_000 });
    const a = target("target");
    const oldSource = target("source");
    const newSource = target("source");
    index.registerSession(a);
    const unregisterOldSource = index.registerSession(oldSource);
    const touch = (sessionId: SessionId) => index.noteTouches({ mutations: [edit()], sessionId });
    try {
      touch(a.sessionId);
      touch(oldSource.sessionId);
      await index.flush();
      expect(a.steer).toHaveBeenCalledOnce();

      unregisterOldSource();
      index.registerSession(newSource);
      touch(newSource.sessionId);
      await index.flush();
      expect(a.steer).toHaveBeenCalledTimes(2);
    } finally {
      index.dispose();
    }
  });

  it("does not apply a late acknowledgement or disposer to a newer target generation", async () => {
    const index = new FileTouchIndex({ coalesceMs: 60_000 });
    const old = target("a");
    const next = target("a");
    const b = target("b");
    const pending = Promise.withResolvers<TurnSteerResult>();
    old.steer.mockReturnValueOnce(pending.promise);
    const unregister = index.registerSession(old);
    index.registerSession(b);
    const touch = (sessionId: SessionId) => index.noteTouches({ mutations: [edit()], sessionId });
    try {
      touch(old.sessionId);
      touch(b.sessionId);
      const first = index.flush();
      await vi.waitFor(() => expect(old.steer).toHaveBeenCalledOnce());
      index.registerSession(next);
      unregister();
      touch(next.sessionId);
      pending.resolve(queued);
      await first;
      expect(touch(b.sessionId)).toHaveLength(1);
      await index.flush();
      expect(next.steer).toHaveBeenCalledOnce();
    } finally {
      pending.resolve(rejected);
      index.dispose();
    }
  });

  it("keeps a confirmed write visible to a sibling when the author closes before coalescing", async () => {
    const index = new FileTouchIndex({ coalesceMs: 60_000 });
    const parent = createSessionId("parent");
    const a = target("a", parent);
    const b = target("b", parent);
    try {
      index.registerSession(a);
      const closeB = index.registerSession(b);
      index.noteTouches({ mutations: [edit()], sessionId: a.sessionId });
      index.noteTouches({ mutations: [edit()], sessionId: b.sessionId });
      closeB();
      expect(await index.flush()).toBe(1);
      expect(a.steer).toHaveBeenCalledOnce();
    } finally {
      index.dispose();
    }
  });

  it("preserves whole-file scope when coalescing with a narrow change", async () => {
    const index = new FileTouchIndex({ coalesceMs: 60_000 });
    const a = target("earlier");
    const b = target("later");
    try {
      index.registerSession(a);
      index.registerSession(b);
      index.noteTouches({ sessionId: a.sessionId, mutations: [edit()] });
      index.noteTouches({ sessionId: b.sessionId, mutations: [{ ...edit(), ranges: [] }, edit()] });
      expect(await index.flush()).toBe(1);
      expect(a.steer.mock.calls[0]![0]).not.toContain("overlap=");
    } finally {
      index.dispose();
    }
  });

  it("sends the entire burst in bounded batches instead of confirming omitted records", async () => {
    const index = new FileTouchIndex({ coalesceMs: 60_000 });
    const a = target("a");
    const b = target("b");
    const mutations = Array.from({ length: 9 }, (_, i) => ({ ...edit(), path: `src/${i}.ts` }));
    try {
      index.registerSession(a);
      index.registerSession(b);
      index.noteTouches({ mutations, sessionId: a.sessionId });
      index.noteTouches({ mutations, sessionId: b.sessionId });
      expect(await index.flush()).toBe(2);
      expect(a.steer.mock.calls.flat().join(" ").match(/<conflict /gu)).toHaveLength(9);
    } finally {
      index.dispose();
    }
  });
});

describe("independent CLI file-touch indexes sharing only a private exchange directory", () => {
  let root: string;
  let workspaceDirectory: string;
  let exchangeRoot: string;
  let now: number;
  const indexes: FileTouchIndex[] = [];
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "zcode-touch-"));
    workspaceDirectory = join(root, "worktree");
    exchangeRoot = join(root, "signals");
    now = Date.now();
    await mkdir(join(workspaceDirectory, "src"), { recursive: true });
    await writeFile(join(workspaceDirectory, path), "private body");
  });
  afterEach(async () => {
    for (const index of indexes.splice(0)) index.dispose();
    await rm(root, { force: true, recursive: true });
  });

  function cli(handle: FileTouchTarget, options: {
    remoteSessionId?: string; workspaceDirectory?: string; workspaceIdentity?: string; coalesceMs?: number;
  } = {}) {
    const { coalesceMs = 60_000, ...scope } = options;
    const index = new FileTouchIndex({
      coalesceMs,
      now: () => now,
      workspace: { exchangeRoot, workspaceDirectory, workspaceIdentity: "workspace-A", ...scope },
    });
    indexes.push(index);
    index.registerSession(handle);
    return {
      index,
      async touch(mutation = edit()) {
        now++;
        await index.record({ mutations: [mutation], sessionId: handle.sessionId });
      },
      async drain() {
        await index.synchronize();
        await index.flush();
      },
    };
  }

  it("delivers over the filesystem without another write or manual scan, then deduplicates rescans", async () => {
    const a = target("a");
    const b = target("b");
    const earlier = cli(a, { coalesceMs: 0 });
    const later = cli(b);
    await earlier.touch();
    await later.touch(edit(6, 9));
    await vi.waitFor(() => expect(a.steer).toHaveBeenCalledOnce(), { timeout: 5_000 });
    expect(a.steer.mock.calls[0]![0]).toContain('overlap="6"');
    expect(a.steer.mock.calls[0]![0]).toContain(path);
    await earlier.drain();
    await later.drain();
    expect(a.steer).toHaveBeenCalledOnce();
    expect(b.steer).not.toHaveBeenCalled();
    const entries = await readdir(exchangeRoot, { recursive: true });
    const files = entries.filter((entry) => entry.endsWith(".json"));
    expect(files.length).toBeGreaterThan(0);
    const stored = await Promise.all(files.map((name) => readFile(join(exchangeRoot, name), "utf8")));
    for (const secret of [path, "private body", "private intent", "workspace-A", workspaceDirectory]) {
      expect([...entries, ...stored].join(" ")).not.toContain(secret);
    }
  });

  it("observes a different Node process even if the writer exits immediately", async () => {
    const a = target("a");
    const earlier = cli(a, { coalesceMs: 0 });
    await earlier.touch();
    const runtimeEntry = new URL("../src/runtime/file-touch/runtime.ts", import.meta.url).href;
    const script = `
      import { FileTouchIndex } from ${JSON.stringify(runtimeEntry)};
      const input = JSON.parse(process.argv[1]);
      const index = new FileTouchIndex({ workspace: input.workspace, now: () => input.at });
      index.registerSession({ sessionId: "sess_other_cli", canRead: async () => true,
        steer: async () => ({ kind: "rejected", reason: "no_active_turn" }) });
      await index.record({ sessionId: "sess_other_cli", mutations: [input.edit] });
      index.dispose();
    `;
    const input = JSON.stringify({
      at: ++now, edit: edit(5, 11), workspace: { workspaceDirectory, exchangeRoot, workspaceIdentity: "workspace-A" },
    });
    await promisify(execFile)(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "--eval", script, input]);
    await vi.waitFor(() => expect(a.steer).toHaveBeenCalledOnce(), { timeout: 5_000 });
    expect(a.steer.mock.calls[0]![0]).toContain('overlap="5-6"');
  }, 15_000);

  it("isolates identity, actual worktree, remote connection, self and both parent directions", async () => {
    const a = target("a", createSessionId("parent"));
    const first = cli(a, { remoteSessionId: "one" });
    await first.touch();
    const otherTree = join(root, "other-tree");
    await mkdir(otherTree);
    for (const source of [
      cli(target("b"), { remoteSessionId: "one", workspaceIdentity: "workspace-B" }),
      cli(target("c"), { remoteSessionId: "two" }),
      cli(target("d"), { remoteSessionId: "one", workspaceDirectory: otherTree }),
      cli(target("a"), { remoteSessionId: "one" }),
      cli(target("parent"), { remoteSessionId: "one" }),
      cli(target("child", a.sessionId), { remoteSessionId: "one" }),
    ]) await source.touch();
    const sibling = cli(target("sibling", a.parentSessionId), { remoteSessionId: "one" });
    await sibling.touch(edit(7, 12));
    await first.drain();
    expect(a.steer).not.toHaveBeenCalled();
    await sibling.touch();
    await first.drain();
    expect(a.steer).toHaveBeenCalledOnce();
  });

  it("fails closed on missing or revoked access; rejection does not suppress a new edit", async () => {
    const a = target("a");
    const b = target("b");
    const earlier = cli(a);
    const later = cli(b);
    await earlier.touch();
    b.canRead.mockResolvedValueOnce(false);
    await later.touch();
    await earlier.drain();
    expect(a.steer).not.toHaveBeenCalled();
    await later.touch();
    a.canRead.mockRejectedValueOnce(new Error("permission storage unavailable"));
    await earlier.drain();
    expect(a.steer).not.toHaveBeenCalled();
    a.steer.mockResolvedValueOnce(rejected);
    await later.touch();
    await earlier.drain();
    await earlier.drain();
    expect(a.steer).toHaveBeenCalledOnce();
    await later.touch();
    await earlier.drain();
    expect(a.steer).toHaveBeenCalledTimes(2);
  });

  it("does not widen a fragmented edit into a whole-file warning at the signal size limit", async () => {
    const a = target("fragment-target");
    const first = cli(a);
    const second = cli(target("fragment-source"));
    await first.touch(edit(2, 2));
    const ranges = Array.from({ length: 150 }, (_, i) => ({ start: i * 3 + 1, end: i * 3 + 1 }));
    await second.touch({ ...edit(), ranges });
    await first.drain();
    expect(a.steer).not.toHaveBeenCalled();
    await first.touch(edit(448, 448));
    await second.touch({ ...edit(), ranges });
    await first.drain();
    expect(a.steer.mock.calls[0]![0]).toContain('overlap="448"');
  });

  it("keeps a committed fragment if the next fragment loses permission", async () => {
    // 入批、note、发布前、交换入口、首片开始与原子提交均获准；第二片开始撤权。
    let grants = 6;
    const writer = cli({ ...target("fragments"), canEdit: () => grants-- > 0 });
    const ranges = Array.from({ length: 129 }, (_, i) => ({ start: i * 3 + 1, end: i * 3 + 1 }));
    await writer.touch({ ...edit(), ranges });
    const files = (await readdir(exchangeRoot, { recursive: true })).filter((name) => name.endsWith(".json"));
    expect(files).toHaveLength(1);
    expect(JSON.parse(await readFile(join(exchangeRoot, files[0]!), "utf8")).ranges).toEqual(ranges.slice(0, 128));
  });

  it("checks fractional signal time rather than trusting the rounded file name", async () => {
    const a = target("clock");
    const reader = cli(a);
    await reader.touch();
    const name = (await readdir(exchangeRoot, { recursive: true })).find((file) => file.endsWith(".json"))!;
    const signal = JSON.parse(await readFile(join(exchangeRoot, name), "utf8"));
    const future = name.replace(`${now}-`, `${now + 1000}-`);
    await writeFile(join(exchangeRoot, future), JSON.stringify({
      ...signal, at: now + 1000.75, sessionId: "future", origin: crypto.randomUUID(),
    }), { mode: 0o600 });
    await reader.drain();
    expect(a.steer).not.toHaveBeenCalled();
  });

  it("combines overlapping fragments without widening their ranges", async () => {
    const a = target("fragment-aggregate-target");
    const first = cli(a);
    const second = cli(target("fragment-aggregate-source"));
    const ranges = Array.from({ length: 150 }, (_, i) => ({ start: i * 3 + 1, end: i * 3 + 1 }));
    await first.touch({ ...edit(), ranges: [{ start: 1, end: 1 }, { start: 448, end: 448 }] });
    await second.touch({ ...edit(), ranges });
    await first.drain();
    expect(a.steer).toHaveBeenCalledOnce();
    expect(a.steer.mock.calls[0]![0]).toContain('overlap="1,448"');
  });

  it("keeps an overlarge range list local instead of publishing a truncated exchange", async () => {
    const a = target("bounded-target");
    const first = cli(a);
    const second = cli(target("bounded-source"));
    await first.touch(edit(2, 2));
    const before = (await readdir(exchangeRoot, { recursive: true })).filter((name) => name.endsWith(".json"));
    const ranges = Array.from({ length: 4_097 }, (_, i) => ({ start: i * 2 + 1, end: i * 2 + 1 }));
    await second.touch({ ...edit(), ranges });
    await first.drain();
    const after = (await readdir(exchangeRoot, { recursive: true })).filter((name) => name.endsWith(".json"));
    expect(after).toHaveLength(before.length);
    expect(a.steer).not.toHaveBeenCalled();
  });

  it("rejects out-of-tree paths, directory links and nested repositories before publishing", async () => {
    const outside = join(root, "outside");
    await mkdir(outside);
    await symlink(outside, join(workspaceDirectory, "linked"), process.platform === "win32" ? "junction" : "dir");
    await mkdir(join(workspaceDirectory, "nested", ".git"), { recursive: true });
    const a = cli(target("a"));
    for (const name of ["../outside/a", join(outside, "a"), "linked/a", "nested/a"]) {
      await a.touch({ ...edit(), path: name });
    }
    expect(await readdir(root)).not.toContain("signals");
  });

  it("drops work after a turn switch and refuses unrecognized records", async () => {
    const a = target("earlier");
    let active = createTurnId("before");
    const earlier = cli({ ...a, currentTurn: () => active });
    await earlier.touch();
    const original = (await readdir(exchangeRoot, { recursive: true })).find((name) => name.endsWith(".json"))!;
    const content = JSON.parse(await readFile(join(exchangeRoot, original), "utf8"));
    const forged = original.replace(`${now}-`, `${now + 1}-`);
    await writeFile(join(exchangeRoot, forged), JSON.stringify({
      ...content, at: ++now, origin: crypto.randomUUID(), sessionId: "sess_forged", body: "must-not-pass",
    }), { mode: 0o600 });
    await earlier.drain();
    expect(a.steer).not.toHaveBeenCalled();
    await cli(target("later")).touch();
    await earlier.index.synchronize();
    active = createTurnId("after");
    await earlier.index.flush();
    expect(a.steer).not.toHaveBeenCalled();
  });

  it("distinguishes source registrations sharing one exchange, even after a same-ID replacement", async () => {
    const a = target("receiving-cli");
    const earlier = cli(a);
    const b = target("first-author");
    const later = cli(b);
    const c = target("second-author");
    later.index.registerSession(c);
    await earlier.touch();
    await later.touch();
    await earlier.drain();
    await later.touch();
    now++;
    await later.index.record({ mutations: [edit()], sessionId: c.sessionId });
    await earlier.drain();
    later.index.registerSession(target("first-author"));
    await later.touch();
    await earlier.drain();
    expect(a.steer.mock.calls.map(([text]) => text)).toEqual([
      expect.stringContaining(`session="${b.sessionId}"`),
      expect.stringContaining(`session="${c.sessionId}"`),
      expect.stringContaining(`session="${b.sessionId}"`),
    ]);
  });

  it("invalidates local read evidence before overlap and warning dedup, without publishing reads", async () => {
    const a = target("reader");
    const invalidate = vi.fn();
    const earlier = cli({ ...a, captureReadEvidence: () => invalidate });
    const later = cli(target("writer"));
    const registerRead = async () => {
      now++;
      await earlier.index.record({ mutations: [], readPaths: [path], sessionId: a.sessionId });
    };
    await registerRead();
    expect((await readdir(exchangeRoot, { recursive: true })).filter((name) => name.endsWith(".json"))).toEqual([]);
    await later.touch();
    await earlier.drain();
    await earlier.drain();
    expect(invalidate).toHaveBeenCalledOnce();
    expect(a.steer).not.toHaveBeenCalled();
    await earlier.touch();
    await later.touch(edit(30, 31));
    await earlier.drain();
    expect(invalidate).toHaveBeenCalledTimes(2);
    expect(a.steer).not.toHaveBeenCalled();
    await later.touch();
    await earlier.drain();
    await registerRead();
    await later.touch();
    await earlier.drain();
    expect(invalidate).toHaveBeenCalledTimes(3);
    expect(a.steer).toHaveBeenCalledOnce();
  });

  it("does not follow a link out of a nested worktree back into a parent workspace", async () => {
    const nested = join(workspaceDirectory, "nested-tree");
    await mkdir(nested);
    await writeFile(join(nested, ".git"), "gitdir: elsewhere");
    await symlink(join(workspaceDirectory, "src"), join(nested, "alias"), process.platform === "win32" ? "junction" : "dir");
    const parent = cli(target("parent-tree"));
    await parent.touch({ ...edit(), path: "nested-tree/alias/never-share-this-name.ts" });
    expect(await readdir(root)).not.toContain("signals");
  });

  it("retains a newer write when the in-flight acknowledgement names a different turn", async () => {
    const a = target("active-target");
    const pending = Promise.withResolvers<TurnSteerResult>();
    a.steer.mockReturnValueOnce(pending.promise);
    const earlier = cli({ ...a, currentTurn: () => createTurnId("receiving") });
    const later = cli(target("author"));
    await earlier.touch();
    await later.touch();
    await earlier.index.synchronize();
    const first = earlier.index.flush();
    await vi.waitFor(() => expect(a.steer).toHaveBeenCalledOnce());
    await later.touch();
    await earlier.index.synchronize();
    pending.resolve({ kind: "queued", pendingInputId: "other", queueLength: 1, turnId: createTurnId("other") });
    expect(await first).toBe(0);
    expect(await earlier.index.flush()).toBe(1);
    await later.touch();
    await earlier.drain();
    expect(a.steer).toHaveBeenCalledTimes(2);
  });

  it("expires local touches and old on-disk events, without rearming from a stale replay", async () => {
    const a = target("a");
    const first = cli(a);
    await first.touch();
    now += 16 * 60_000;
    await first.drain();
    expect((await readdir(exchangeRoot, { recursive: true })).filter((name) => name.endsWith(".json"))).toEqual([]);
    await cli(target("b")).touch();
    await first.drain();
    expect(a.steer).not.toHaveBeenCalled();
  });
});

import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionId, createTurnId, type TurnSteerResult } from "@zcode/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import {
  existingFileTouchIndex,
  FileTouchIndex,
  intersectRanges,
  noteFileTouchConflicts,
  registerFileTouchSession,
  registerRuntimeFileTouchSession,
} from "../src/runtime/file-touch/runtime.js";
import type { FileTouchTarget } from "../src/runtime/file-touch/contract.js";
import { createReadFileStatePathKey } from "../src/tool/read-file-state.js";

const turn = { turnId: createTurnId("current") };
const queued: TurnSteerResult = { kind: "queued", pendingInputId: "guide", queueLength: 1, ...turn };
const edit = (start: number, end = start, path = "src/file.ts") => ({
  toolName: "Edit", path, ranges: [{ start, end }],
});
const linkType = process.platform === "win32" ? "junction" : "dir";

function target(id: string) {
  return {
    sessionId: createSessionId(id),
    canRead: vi.fn(async (_paths: readonly string[]) => true),
    steer: vi.fn(async (_input: string) => queued),
  } satisfies FileTouchTarget;
}

describe("settlement order through the production file touch exchange", () => {
  let root: string;
  let workspaceDirectory: string;
  let exchangeRoot: string;
  let now: number;
  const cleanups: Array<() => void> = [];
  beforeEach(async () => {
    now = Date.now();
    root = await mkdtemp(join(tmpdir(), "zcode-touch-order-"));
    workspaceDirectory = join(root, "tree");
    exchangeRoot = join(root, "exchange");
    await mkdir(join(workspaceDirectory, "src"), { recursive: true });
  });
  afterEach(async () => {
    for (const close of cleanups.splice(0)) close();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  function cli(...targets: FileTouchTarget[]) {
    const index = new FileTouchIndex({
      workspace: { workspaceDirectory, exchangeRoot }, now: () => ++now, coalesceMs: 60_000,
    });
    cleanups.push(() => index.dispose());
    for (const handle of targets) index.registerSession(handle);
    return index;
  }

  it.each([false, true])("keeps later changes seen during authorization (separate CLI: %s)", async (separate) => {
    const first = target("first");
    const second = target("second");
    const invalidate = vi.fn();
    const receiver = cli({ ...first, captureReadEvidence: () => invalidate });
    const writer = separate ? cli(second) : receiver;
    if (!separate) receiver.registerSession(second);
    // 已经有监听，不能指望首次启动时的目录补扫恰好填上授权空窗。
    await receiver.record({ sessionId: first.sessionId, mutations: [edit(1, 1, "other.ts")] });
    const permission = Promise.withResolvers<boolean>();
    const started = Promise.withResolvers<void>();
    first.canRead.mockImplementationOnce(() => { started.resolve(); return permission.promise; });
    const pending = receiver.record({ sessionId: first.sessionId, mutations: [edit(3)] });
    try {
      await started.promise;
      await writer.record({ sessionId: second.sessionId, mutations: [edit(3)] });
      await receiver.synchronize();
      permission.resolve(true);
      await pending;
      expect(invalidate).toHaveBeenCalledOnce();
      expect(await receiver.flush()).toBe(1);
      await writer.synchronize();
      expect(await writer.flush()).toBe(0);
      expect(second.steer).not.toHaveBeenCalled();
      expect(first.steer.mock.calls[0]![0]).toContain('overlap="3"');
    } finally {
      permission.resolve(false);
      await pending;
    }
  });

  it("folds all paths and normalized ranges of one settlement before publication and confirmation", async () => {
    const a = target("earlier");
    const b = target("later");
    const earlier = cli(a);
    const later = cli(b);
    const ranges = Array.from({ length: 4097 }, () => ({ start: 5, end: 3 }));
    await earlier.record({ sessionId: a.sessionId, mutations: [
      { ...edit(1), ranges }, edit(6, 8, join(workspaceDirectory, "src", "file.ts")), edit(15),
    ] });
    const files = (await readdir(exchangeRoot, { recursive: true })).filter((name) => name.endsWith(".json"));
    expect(files).toHaveLength(1);
    expect(JSON.parse(await readFile(join(exchangeRoot, files[0]!), "utf8")).ranges).toEqual([
      { start: 3, end: 8 }, { start: 15, end: 15 },
    ]);
    await later.record({ sessionId: b.sessionId, mutations: [edit(4, 7)] });
    await earlier.synchronize();
    expect(await earlier.flush()).toBe(1);
    expect(a.steer.mock.calls[0]![0]).toContain('overlap="4-7"');
    expect(intersectRanges(edit(6, 4).ranges, edit(5).ranges)).toEqual(edit(5).ranges);
    expect(intersectRanges(edit(0, 5).ranges, [])).toBeUndefined();
  });

  it("keeps distinct read generations for aliases and captures the entire batch before waiting", async () => {
    await symlink(join(workspaceDirectory, "src"), join(workspaceDirectory, "alias"), linkType);
    const a = target("reader");
    const b = target("writer");
    const original = vi.fn();
    const alias = vi.fn();
    const replacement = vi.fn();
    let current = alias;
    a.canRead.mockImplementationOnce(async () => { current = replacement; return true; });
    const index = cli({ ...a, captureReadEvidence: (path) => path.startsWith("alias") ? current : original }, b);
    await index.record({ sessionId: a.sessionId, mutations: [], readPaths: ["src/file.ts", "alias/file.ts"] });
    await index.record({ sessionId: b.sessionId, mutations: [edit(1)] });
    expect(original).toHaveBeenCalledOnce();
    expect(alias).toHaveBeenCalledOnce();
    expect(replacement).not.toHaveBeenCalled();
    expect(await index.flush()).toBe(0);
  });

  it.each(["retarget", "nested"])("rejects a route changed while permission was pending: %s", async (change) => {
    const alias = join(workspaceDirectory, "alias");
    const src = join(workspaceDirectory, "src");
    await symlink(src, alias, linkType);
    const writer = target("writer");
    writer.canRead.mockImplementationOnce(async () => {
      if (change === "nested") {
        await writeFile(join(src, ".git"), "gitdir: elsewhere");
      } else {
        const other = join(workspaceDirectory, "other");
        await mkdir(other);
        await rm(alias, { recursive: true });
        await symlink(other, alias, linkType);
      }
      return true;
    });
    await cli(writer).record({ sessionId: writer.sessionId, mutations: [edit(1, 1, "alias/file.ts")] });
    expect(writer.canRead).toHaveBeenCalledOnce();
    expect(await readdir(root)).not.toContain("exchange");
  });

  it("rejects a single lexical link whose target traverses another worktree and returns", async () => {
    const nested = join(workspaceDirectory, "nested");
    await mkdir(nested);
    await writeFile(join(nested, ".git"), "gitdir: elsewhere");
    await symlink(join(workspaceDirectory, "src"), join(nested, "back"), linkType);
    await symlink(join(nested, "back"), join(workspaceDirectory, "alias"), linkType);
    const a = target("writer");
    await cli(a).record({ sessionId: a.sessionId, mutations: [edit(1, 1, "alias/file.ts")] });
    expect(a.canRead).not.toHaveBeenCalled();
    expect(await readdir(root)).not.toContain("exchange");
  });

  it("stops the idle sweep after removing expired signals and abandoned temps, and restarts on demand", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const a = target("idle");
    const index = cli(a);
    const record = () => index.record({ sessionId: a.sessionId, mutations: [edit(2)] });
    const count = vi.getTimerCount();
    await record();
    const [scope] = await readdir(exchangeRoot);
    const directory = join(exchangeRoot, scope!);
    const [signal] = await readdir(directory);
    await writeFile(join(directory, `.${signal}.1.1.a.tmp`), "uncommitted");
    expect(vi.getTimerCount()).toBeGreaterThan(count);
    now += 16 * 60_000;
    await index.synchronize();
    expect(await readdir(directory)).toEqual([]);
    expect(vi.getTimerCount()).toBe(count);
    await record();
    expect(await readdir(directory)).toHaveLength(1);
    expect(vi.getTimerCount()).toBeGreaterThan(count);
  });

  it("confirms only the paths still readable in the same worktree after queued", async () => {
    const a = target("receiving");
    const b = target("writing");
    const earlier = cli({ ...a, currentTurn: () => turn.turnId });
    const later = cli(b);
    const mutations = [edit(1), edit(1, 1, "revoked.ts"), edit(1, 1, "stable.ts")];
    const marker = join(workspaceDirectory, "src", ".git");
    a.steer.mockImplementationOnce(async () => {
      await writeFile(marker, "gitdir: worktree");
      a.canRead.mockImplementation(async (paths) => !paths.includes("revoked.ts"));
      return queued;
    });
    await earlier.record({ sessionId: a.sessionId, mutations });
    const send = async () => {
      await later.record({ sessionId: b.sessionId, mutations });
      await earlier.synchronize();
      return earlier.flush();
    };
    expect(await send()).toBe(1);
    await rm(marker);
    a.canRead.mockResolvedValue(true);
    expect(await earlier.flush()).toBe(0);
    expect(await send()).toBe(1);
    const second = a.steer.mock.calls[1]![0];
    expect(second).toContain('path="src/file.ts"');
    expect(second).toContain('path="revoked.ts"');
    expect(second).not.toContain('path="stable.ts"');
  });

  it("never routes a retired remote settlement to an embedded index with the same cwd and ID", async () => {
    const a = target("embedded");
    const b = target("same-id");
    for (const handle of [a, b]) cleanups.push(registerFileTouchSession({ handle, workspaceDirectory }));
    const local = existingFileTouchIndex(workspaceDirectory)!;
    local.noteTouches({ sessionId: a.sessionId, mutations: [edit(1)] });
    const runtime = {
      sessionId: b.sessionId, workingDirectory: workspaceDirectory, workspaceRoot: workspaceDirectory,
      isRemoteWorkspace: () => true, config: { remoteSessionId: "connection-B" },
      shutdownSignal: new AbortController().signal,
    } as unknown as AgentRuntimeInternal;
    const retire = registerRuntimeFileTouchSession(runtime, () => "remote-workspace-B");
    retire();
    await noteFileTouchConflicts(runtime, [{
      toolCallId: "late", toolName: "Edit", success: true, output: {},
      fileMutations: [{ path: "src/file.ts", beforeContent: "a", afterContent: "b", existedBefore: true, structuredPatch: [] }],
    }], new Map(), turn);
    expect(await local.flush()).toBe(0);
    expect(a.steer).not.toHaveBeenCalled();
  });

  it("keeps child immunity distinct from fork lineage and invalidates an Explore reader", async () => {
    vi.stubEnv("ZCODE_DATA_BASE_DIR", root);
    const path = join(workspaceDirectory, "src", "file.ts");
    const key = createReadFileStatePathKey(path);
    const parentSessionId = createSessionId("parent");
    function runtime(taskType: string, toolset = "main") {
      const handle = {
        activeTurn: turn,
        config: {
          taskType, toolset, workspacePath: workspaceDirectory,
          ...(taskType === "interactive" ? {} : { parentSessionId }),
          ...(taskType === "subagent_child" ? { subagentContext: { indexWorkspaceRoot: workspaceDirectory } } : {}),
        },
        executor: { areReadsDeniedWithoutPrompt: async (paths: readonly string[]) => paths.map(() => false) },
        registry: { get: (tool: string) => ({ metadata: { readOnly: tool === "Read" } }) },
        sessionId: taskType === "interactive" ? parentSessionId : createSessionId(`${taskType}_${toolset}`),
        isRemoteWorkspace: () => false,
        shutdownSignal: new AbortController().signal,
        readFileState: new Map(),
        steerTurn: vi.fn(async () => queued),
        workspaceRoot: taskType === "subagent_child" ? join(workspaceDirectory, "src") : workspaceDirectory,
        workingDirectory: join(workspaceDirectory, "src"),
      } as unknown as AgentRuntimeInternal;
      cleanups.push(registerRuntimeFileTouchSession(handle, () => undefined));
      return handle;
    }
    const parent = runtime("interactive");
    const child = runtime("subagent_child");
    const reader = runtime("subagent_child", "explore");
    const fork = runtime("fork");
    const write = (handle: AgentRuntimeInternal, deleted = false) => noteFileTouchConflicts(handle, [{
      toolCallId: String(handle.sessionId), toolName: "ApplyPatch", success: !deleted, output: {},
      fileMutations: [{
        path, beforeContent: "before", afterContent: deleted ? null : "after", existedBefore: true,
        structuredPatch: [{ oldStart: 1, newStart: 1, oldLines: 1, newLines: deleted ? 0 : 1,
          lines: deleted ? ["-removed"] : ["-before", "+after"] }],
      }],
    }], new Map(), turn);
    reader.readFileState.set(key, { path, content: "read", readAt: new Date(), isPartialView: false });
    await noteFileTouchConflicts(reader, [{
      toolCallId: "read", toolName: "Read", success: true, output: {},
      readFileStateMetadata: { schemaVersion: 1, tool: "Read", path, readAtMs: Date.now(), revisionId: "v1",
        contentSha256: "a".repeat(64), sizeBytes: 4, mtimeMs: 1, isPartialView: false },
    }], new Map(), turn);
    await write(parent);
    expect(reader.readFileState.has(key)).toBe(false);
    await write(child);
    await write(fork, true);
    await vi.waitFor(() => expect(parent.steerTurn).toHaveBeenCalledOnce(), { timeout: 5_000 });
    expect(parent.steerTurn).toHaveBeenCalledWith(expect.objectContaining({
      expectedTurnId: turn.turnId, input: expect.stringContaining(`session="${fork.sessionId}"`),
    }));
    expect(parent.steerTurn).toHaveBeenCalledWith(expect.objectContaining({
      input: expect.not.stringContaining(`session="${child.sessionId}"`),
    }));
    expect(parent.steerTurn).toHaveBeenCalledWith(expect.objectContaining({ input: expect.not.stringContaining("overlap=") }));
    expect(reader.steerTurn).not.toHaveBeenCalled();
  });
});

import { mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createSessionId,
  createTurnId,
  SessionEventType,
  type DiffHunk,
  type SessionEvent,
  type SessionId,
  type TurnSteerResult,
} from "@zcode/contracts";
import type { FileMutationRecord, ToolExecutionResult } from "../src/tool/types.js";
import type { ToolCall } from "../src/agent/turn-state.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import { createReadFileStatePathKey } from "../src/tool/read-file-state.js";
import { createToolRegistry } from "../src/tool/registry.js";
import {
  existingFileTouchIndex,
  FileTouchIndex,
  formatFileConflictNotice,
  intersectRanges,
  noteFileTouchConflicts,
  registerFileTouchSession,
  registerRuntimeFileTouchSession,
} from "../src/runtime/file-touch/runtime.js";
import type { FileTouchConflict, FileTouchTarget } from "../src/runtime/file-touch/contract.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";

// 每个用例一套独立工作目录，模块级索引不会互相污染（窗口内合并、告警去重都按工作目录隔离）。
const WORKSPACE = `D:\\zcode-file-touch-test-${crypto.randomUUID()}`;

function createSteerTarget(input: {
  sessionId: SessionId;
  parentSessionId?: SessionId;
  result?: TurnSteerResult;
}): { inputs: string[]; target: FileTouchTarget } {
  const inputs: string[] = [];
  return {
    inputs,
    target: {
      ...(input.parentSessionId === undefined ? {} : { parentSessionId: input.parentSessionId }),
      sessionId: input.sessionId,
      steer: async (text) => {
        inputs.push(text);
        return (
          input.result ?? {
            kind: "queued",
            pendingInputId: `pending_${inputs.length}`,
            queueLength: inputs.length,
            turnId: createTurnId("file-touch-turn"),
          }
        );
      },
    },
  };
}

function hunk(newStart: number, newLines: number): DiffHunk {
  return { lines: [], newStart, newLines, oldLines: newLines, oldStart: newStart };
}

function mutation(path: string, hunks: DiffHunk[], after = "after"): FileMutationRecord {
  return {
    beforeContent: "before",
    afterContent: after,
    existedBefore: true,
    path,
    structuredPatch: hunks,
  };
}

describe("file touch conflict index", () => {
  it("warns the earlier session once, with overlap and intent, and never a diff", async () => {
    const index = new FileTouchIndex({ coalesceMs: 60_000 });
    const sessionA = createSessionId("file-touch-a");
    const sessionB = createSessionId("file-touch-b");
    const a = createSteerTarget({ sessionId: sessionA });
    const b = createSteerTarget({ sessionId: sessionB });
    index.registerSession(a.target);
    index.registerSession(b.target);

    index.noteTouches({
      mutations: [
        { intent: "seed the retry helper", path: "src/a.ts", ranges: [{ end: 20, start: 10 }], toolName: "Edit" },
      ],
      sessionId: sessionA,
    });
    const conflicts = index.noteTouches({
      mutations: [
        { intent: "rename retry helper", path: "src/a.ts", ranges: [{ end: 25, start: 15 }], toolName: "Edit" },
      ],
      sessionId: sessionB,
    });

    expect(conflicts).toEqual<FileTouchConflict[]>([
      {
        intent: "rename retry helper",
        overlaps: [{ end: 20, start: 15 }],
        path: "src/a.ts",
        sessionId: sessionB,
        toolName: "Edit",
      },
    ]);
    await index.flush();

    expect(a.inputs).toHaveLength(1);
    const notice = a.inputs[0]!;
    expect(notice).toContain('<conflict path="src/a.ts" tool="Edit"');
    expect(notice).toContain('overlap="15-20"');
    expect(notice).toContain('intent="rename retry helper"');
    // 只讲重叠与意图，不带 diff。
    expect(notice).not.toContain("@@");
    expect(notice).not.toContain("---");
    // 修改方自己不该收到告警。
    expect(b.inputs).toHaveLength(0);
    index.dispose();
  });

  it("stays silent when the edited ranges do not overlap", async () => {
    const index = new FileTouchIndex({ coalesceMs: 60_000 });
    const sessionA = createSessionId("file-touch-nonoverlap-a");
    const sessionB = createSessionId("file-touch-nonoverlap-b");
    const a = createSteerTarget({ sessionId: sessionA });
    const b = createSteerTarget({ sessionId: sessionB });
    index.registerSession(a.target);
    index.registerSession(b.target);

    index.noteTouches({
      mutations: [{ path: "src/a.ts", ranges: [{ end: 20, start: 10 }], toolName: "Edit" }],
      sessionId: sessionA,
    });
    const conflicts = index.noteTouches({
      mutations: [{ path: "src/a.ts", ranges: [{ end: 120, start: 100 }], toolName: "Edit" }],
      sessionId: sessionB,
    });

    expect(conflicts).toEqual([]);
    await index.flush();
    expect(a.inputs).toHaveLength(0);
    index.dispose();
  });

  it("treats a whole-file write on either side as overlapping", () => {
    expect(intersectRanges([], [{ end: 20, start: 10 }])).toEqual([]);
    expect(intersectRanges([{ end: 20, start: 10 }], [])).toEqual([]);
    expect(
      intersectRanges(
        [{ end: 5, start: 1 }, { end: 40, start: 30 }],
        [{ end: 32, start: 31 }],
      ),
    ).toEqual([{ end: 32, start: 31 }]);
  });

  it("coalesces a burst into a single steer", async () => {
    const index = new FileTouchIndex({ coalesceMs: 60_000 });
    const sessionA = createSessionId("file-touch-coalesce-a");
    const sessionB = createSessionId("file-touch-coalesce-b");
    const a = createSteerTarget({ sessionId: sessionA });
    const b = createSteerTarget({ sessionId: sessionB });
    index.registerSession(a.target);
    index.registerSession(b.target);

    index.noteTouches({
      mutations: [
        { path: "src/a.ts", ranges: [{ end: 5, start: 1 }], toolName: "Edit" },
        { path: "src/b.ts", ranges: [{ end: 5, start: 1 }], toolName: "Edit" },
      ],
      sessionId: sessionA,
    });
    // 两次结算、四个文件：同一合并窗口里只投递一条。
    index.noteTouches({
      mutations: [
        { intent: "sync both modules", path: "src/a.ts", ranges: [{ end: 5, start: 1 }], toolName: "Edit" },
        { path: "src/b.ts", ranges: [{ end: 5, start: 1 }], toolName: "Edit" },
        { path: "src/c.ts", ranges: [{ end: 5, start: 1 }], toolName: "Edit" },
      ],
      sessionId: sessionB,
    });
    await index.flush();

    expect(a.inputs).toHaveLength(1);
    const notice = a.inputs[0]!;
    // 同一路径同一修改方在合并窗口里只留最后一条（带意图的那次），不会放大文本。
    expect(notice.match(/<conflict /gu)).toHaveLength(2);
    expect(notice).toContain('path="src/a.ts"');
    expect(notice).toContain('path="src/b.ts"');
    expect(notice).not.toContain('path="src/c.ts"');
    expect(notice).toContain('intent="sync both modules"');
    index.dispose();
  });

  it("reports the first edit only and re-arms after the target edits the file again", async () => {
    const index = new FileTouchIndex({ coalesceMs: 60_000 });
    const sessionA = createSessionId("file-touch-first-a");
    const sessionB = createSessionId("file-touch-first-b");
    const a = createSteerTarget({ sessionId: sessionA });
    const b = createSteerTarget({ sessionId: sessionB });
    index.registerSession(a.target);
    index.registerSession(b.target);
    const touchA = () =>
      index.noteTouches({
        mutations: [{ path: "src/a.ts", ranges: [{ end: 5, start: 1 }], toolName: "Edit" }],
        sessionId: sessionA,
      });
    const touchB = () =>
      index.noteTouches({
        mutations: [{ path: "src/a.ts", ranges: [{ end: 5, start: 1 }], toolName: "Edit" }],
        sessionId: sessionB,
      });

    touchA();
    expect(touchB()).toHaveLength(1);
    // 同一对（目标, 路径, 修改方）只报一次。
    expect(touchB()).toEqual([]);
    await index.flush();
    expect(a.inputs).toHaveLength(1);

    // 目标自己又改了这个文件：告警记录清零，之后别人的改动会重新报。
    touchA();
    expect(touchB()).toHaveLength(1);
    await index.flush();
    expect(a.inputs).toHaveLength(2);
    index.dispose();
  });

  it("never warns between a parent and its own subagent", async () => {
    const index = new FileTouchIndex({ coalesceMs: 60_000 });
    const parentId = createSessionId("file-touch-parent");
    const childId = createSessionId("file-touch-child");
    const parent = createSteerTarget({ sessionId: parentId });
    const child = createSteerTarget({ parentSessionId: parentId, sessionId: childId });
    index.registerSession(parent.target);
    index.registerSession(child.target);

    index.noteTouches({
      mutations: [{ path: "src/a.ts", ranges: [{ end: 5, start: 1 }], toolName: "Edit" }],
      sessionId: parentId,
    });
    expect(
      index.noteTouches({
        mutations: [{ path: "src/a.ts", ranges: [{ end: 5, start: 1 }], toolName: "Edit" }],
        sessionId: childId,
      }),
    ).toEqual([]);
    await index.flush();
    expect(parent.inputs).toHaveLength(0);
    index.dispose();
  });

  it("drops the notice instead of queueing when the target turn cannot be steered", async () => {
    const index = new FileTouchIndex({ coalesceMs: 60_000 });
    const sessionA = createSessionId("file-touch-rejected-a");
    const sessionB = createSessionId("file-touch-rejected-b");
    const a = createSteerTarget({
      result: { kind: "rejected", reason: "no_active_turn" },
      sessionId: sessionA,
    });
    const b = createSteerTarget({ sessionId: sessionB });
    index.registerSession(a.target);
    index.registerSession(b.target);

    index.noteTouches({
      mutations: [{ path: "src/a.ts", ranges: [{ end: 5, start: 1 }], toolName: "Edit" }],
      sessionId: sessionA,
    });
    index.noteTouches({
      mutations: [{ path: "src/a.ts", ranges: [{ end: 5, start: 1 }], toolName: "Edit" }],
      sessionId: sessionB,
    });
    await expect(index.flush()).resolves.toBe(0);
    index.dispose();
  });

  it("does not confirm an in-flight batch after the target switches turns", async () => {
    const index = new FileTouchIndex({ coalesceMs: 60_000 });
    const a = createSteerTarget({ sessionId: createSessionId("turn-target") });
    const b = createSteerTarget({ sessionId: createSessionId("turn-author") });
    const firstTurn = createTurnId("first-turn");
    let active = firstTurn;
    const started = Promise.withResolvers<void>();
    const queued = Promise.withResolvers<TurnSteerResult>();
    const mutations = [{ path: "a.ts", ranges: [], toolName: "Edit" }];
    const write = (sessionId: SessionId) => index.noteTouches({ mutations, sessionId });
    try {
      index.registerSession({ ...a.target, currentTurn: () => active, steer: async () => {
        started.resolve();
        return queued.promise;
      } });
      index.registerSession(b.target);
      write(a.target.sessionId);
      write(b.target.sessionId);
      const first = index.flush();
      await started.promise;
      active = createTurnId("new-turn");
      queued.resolve({ kind: "queued", pendingInputId: "old", queueLength: 1, turnId: firstTurn });
      expect(await first).toBe(0);
      write(b.target.sessionId);
      expect(await index.flush()).toBe(0);
    } finally {
      queued.resolve({ kind: "rejected", reason: "no_active_turn" });
      index.dispose();
    }
  });

  it("only announces conflicts on one line per file", () => {
    const notice = formatFileConflictNotice([
      { overlaps: [], path: 'src/quote".ts', sessionId: "sess_x" as SessionId, toolName: "Edit" },
    ]);
    expect(notice).toContain('<conflict path="src/quote&quot;.ts"');
    expect(notice.match(/<conflict /gu)).toHaveLength(1);
  });
});

describe("file touch exchange boundaries", () => {
  const edit = (line: number, path = "a.ts") => ({ path, ranges: [{ start: line, end: line }], toolName: "Edit" });
  const linkType = process.platform === "win32" ? "junction" : "dir";

  async function fixture() {
    const root = await mkdtemp(join(tmpdir(), "zcode-touch-boundary-"));
    const tree = join(root, "tree");
    const exchangeRoot = join(root, "exchange");
    await mkdir(tree);
    const indexes: FileTouchIndex[] = [];
    let clock = Date.now();
    const cli = (workspaceDirectory = tree) => {
      const index = new FileTouchIndex({
        coalesceMs: 60_000,
        now: () => clock,
        workspace: { workspaceDirectory, exchangeRoot, workspaceIdentity: "same-project" },
      });
      indexes.push(index);
      return index;
    };
    const record = (index: FileTouchIndex, sessionId: SessionId, mutation = edit(1)) => {
      clock++;
      return index.record({ sessionId, mutations: [mutation] });
    };
    const close = async () => {
      for (const index of indexes) index.dispose();
      await rm(root, { force: true, recursive: true });
    };
    return { root, tree, exchangeRoot, cli, record, close };
  }

  it("retains both directions of local comparisons when a large change cannot be broadcast", async () => {
    const { cli, record, exchangeRoot, close } = await fixture();
    const local = cli();
    const remote = cli();
    const a = createSteerTarget({ sessionId: createSessionId("earlier") });
    const b = createSteerTarget({ sessionId: createSessionId("large") });
    const c = createSteerTarget({ sessionId: createSessionId("remote") });
    const canRead = async () => true;
    const invalidate = vi.fn();
    try {
      local.registerSession({ ...a.target, canRead, captureReadEvidence: () => invalidate });
      local.registerSession({ ...b.target, canRead });
      remote.registerSession({ ...c.target, canRead });
      await record(local, a.target.sessionId, edit(8193));
      const ranges = Array.from({ length: 4097 }, (_, i) => ({ start: 2 * i + 1, end: 2 * i + 1 }));
      await record(local, b.target.sessionId, { ...edit(1), ranges });
      expect(invalidate).toHaveBeenCalledOnce();
      expect(await local.flush()).toBe(1);
      expect(a.inputs[0]).toContain('overlap="8193"');
      expect((await readdir(exchangeRoot, { recursive: true })).filter((name) => name.endsWith(".json"))).toHaveLength(1);
      await record(remote, c.target.sessionId, edit(2));
      await local.synchronize();
      expect(await local.flush()).toBe(0);
      await record(remote, c.target.sessionId);
      await local.synchronize();
      expect(await local.flush()).toBe(1);
      expect(b.inputs[0]).toContain('overlap="1"');
    } finally {
      await close();
    }
  });

  it("invalidates a child's read on a parent write but only confirms the overlapping sibling", async () => {
    const { cli, record, close } = await fixture();
    const child = cli();
    const other = cli();
    const parentSessionId = createSessionId("parent");
    const a = createSteerTarget({ sessionId: createSessionId("child"), parentSessionId });
    const b = createSteerTarget({ sessionId: createSessionId("sibling"), parentSessionId });
    const parent = createSteerTarget({ sessionId: parentSessionId });
    const invalidate = vi.fn();
    const canRead = async () => true;
    try {
      child.registerSession({ ...a.target, canRead, captureReadEvidence: () => invalidate });
      other.registerSession({ ...b.target, canRead });
      other.registerSession({ ...parent.target, canRead });
      await record(child, a.target.sessionId);
      await record(other, parentSessionId);
      await record(other, b.target.sessionId, edit(2));
      await child.synchronize();
      expect(invalidate).toHaveBeenCalledOnce();
      expect(await child.flush()).toBe(0);
      await record(other, b.target.sessionId);
      await Promise.all([child.synchronize(), child.synchronize()]);
      expect(await child.flush()).toBe(1);
      await record(other, b.target.sessionId);
      await child.synchronize();
      expect(await child.flush()).toBe(0);
      expect(a.inputs).toEqual([expect.stringContaining(`session="${b.target.sessionId}"`)]);
    } finally {
      await close();
    }
  });

  it("does not let an older permission reply replace a newer read on the same path", async () => {
    const { cli, record, close } = await fixture();
    const index = cli();
    const a = createSteerTarget({ sessionId: createSessionId("reader") });
    const b = createSteerTarget({ sessionId: createSessionId("writer") });
    const started = Promise.withResolvers<void>();
    const permission = Promise.withResolvers<boolean>();
    const stale = vi.fn();
    const fresh = vi.fn();
    const read = () => index.record({ sessionId: a.target.sessionId, mutations: [], readPaths: ["a.ts"] });
    const canRead = vi.fn(async () => true).mockImplementationOnce(() => {
      started.resolve();
      return permission.promise;
    });
    try {
      index.registerSession({ ...a.target, canRead, captureReadEvidence: vi.fn(() => fresh).mockReturnValueOnce(stale) });
      index.registerSession({ ...b.target, canRead: async () => true });
      const pending = read();
      await started.promise;
      await read();
      permission.resolve(true);
      await pending;
      await record(index, b.target.sessionId);
      expect(stale).not.toHaveBeenCalled();
      expect(fresh).toHaveBeenCalledOnce();
      expect(await index.flush()).toBe(0);
    } finally {
      permission.resolve(false);
      await close();
    }
  });

  it("does not carry old edits or read generations into a retargeted worktree link", async () => {
    const { root, tree, cli, record, close } = await fixture();
    const alias = join(root, "active");
    const next = join(root, "next");
    const a = createSteerTarget({ sessionId: createSessionId("first-tree") });
    const b = createSteerTarget({ sessionId: createSessionId("next-tree") });
    const invalidate = vi.fn();
    const canRead = async () => true;
    try {
      await mkdir(next);
      await symlink(tree, alias, linkType);
      const first = cli(alias);
      first.registerSession({ ...a.target, canRead, captureReadEvidence: () => invalidate });
      await record(first, a.target.sessionId);
      await unlink(alias);
      await symlink(next, alias, linkType);
      const second = cli(alias);
      second.registerSession({ ...b.target, canRead });
      await record(second, b.target.sessionId);
      await first.synchronize();
      expect(await first.flush()).toBe(0);
      expect(invalidate).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });

  it("rejects a path that crosses a linked subdirectory in a nested worktree before returning", async () => {
    const { root, tree, cli, record, close } = await fixture();
    const nested = join(tree, "nested");
    const target = createSteerTarget({ sessionId: createSessionId("linked") });
    const canRead = vi.fn(async () => true);
    try {
      await mkdir(join(nested, "src"), { recursive: true });
      await mkdir(join(tree, "files"));
      await writeFile(join(nested, ".git"), "gitdir: elsewhere");
      await symlink(join(nested, "src"), join(tree, "alias"), linkType);
      await symlink(join(tree, "files"), join(nested, "src", "back"), linkType);
      const index = cli();
      index.registerSession({ ...target.target, canRead });
      await record(index, target.target.sessionId, edit(1, "alias/back/a.ts"));
      expect(canRead).not.toHaveBeenCalled();
      expect(await readdir(root)).not.toContain("exchange");
    } finally {
      await close();
    }
  });
});

describe("file touch settlement adapter", () => {
  const workspace = WORKSPACE;

  function createResult(input: {
    fileMutations?: FileMutationRecord[];
    toolCallId: string;
    toolName?: string;
  }): ToolExecutionResult {
    return {
      ...(input.fileMutations ? { fileMutations: input.fileMutations } : {}),
      output: {},
      success: true,
      toolCallId: input.toolCallId,
      toolName: input.toolName ?? "Edit",
    };
  }

  function createToolCalls(
    entries: Array<{ id: string; intent?: string }>,
  ): ReadonlyMap<string, ToolCall> {
    return new Map(
      entries.map((entry) => [
        entry.id,
        {
          id: entry.id,
          input: entry.intent === undefined ? {} : { intent: entry.intent },
          name: "Edit",
        } as ToolCall,
      ]),
    );
  }

  it("registers write mutations with intent and steers the earlier session", async () => {
    const sessionA = createSessionId("file-touch-adapter-a");
    const sessionB = createSessionId("file-touch-adapter-b");
    const a = createSteerTarget({ sessionId: sessionA });
    const b = createSteerTarget({ sessionId: sessionB });
    const disposeA = registerFileTouchSession({ handle: a.target, workspaceDirectory: workspace });
    const disposeB = registerFileTouchSession({ handle: b.target, workspaceDirectory: workspace });
    try {
      const index = existingFileTouchIndex(workspace)!;
      index.noteTouches({
        mutations: [{ path: "src/a.ts", ranges: [{ end: 20, start: 10 }], toolName: "Edit" }],
        sessionId: sessionA,
      });

      await noteFileTouchConflicts(
        {
          logger: { warn: vi.fn() },
          sessionId: sessionB,
          workingDirectory: workspace,
        } as unknown as AgentRuntimeInternal,
        [createResult({ fileMutations: [mutation("src/a.ts", [hunk(15, 3)])], toolCallId: "call_1" })],
        createToolCalls([{ id: "call_1", intent: "wire the retry path" }]),
      );
      await index.flush();

      expect(a.inputs).toHaveLength(1);
      expect(a.inputs[0]).toContain('path="src/a.ts"');
      expect(a.inputs[0]).toContain('overlap="15-17"');
      expect(a.inputs[0]).toContain('intent="wire the retry path"');
      expect(a.inputs[0]).toContain(`session="${String(sessionB)}"`);
      // 修改方自己不会被 steer。
      expect(b.inputs).toHaveLength(0);
    } finally {
      disposeA();
      disposeB();
    }
  });

  it("rechecks restored identity, active turn and cwd-relative Read restrictions on the runtime path", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-touch-workspace-"));
    const data = await mkdtemp(join(tmpdir(), "zcode-touch-signals-"));
    const turn = { turnId: createTurnId("live"), toolDisallowlist: [] as string[] };
    const denied = vi.fn(async (names: readonly string[]) => names.map((name) => name === "a.ts"));
    const runtime = {
      activeTurn: turn,
      config: { remoteSessionId: "remote" },
      executor: { areReadsDeniedWithoutPrompt: denied },
      isRemoteWorkspace: () => true,
      registry: { get: (name: string) => ({ metadata: { readOnly: name === "Read" } }) },
      sessionId: createSessionId("restored"),
      shutdownSignal: new AbortController().signal,
      workingDirectory: join(root, "src"),
      workspaceRoot: root,
    } as unknown as AgentRuntimeInternal;
    let identity: string | undefined;
    const dispose = registerRuntimeFileTouchSession(runtime, () => identity);
    const note = (state = turn) => noteFileTouchConflicts(
      runtime,
      [createResult({ fileMutations: [mutation("a.ts", [hunk(1, 1)])], toolCallId: "write" })],
      createToolCalls([{ id: "write" }]),
      state,
    );
    vi.stubEnv("ZCODE_DATA_BASE_DIR", data);
    try {
      await note(); // 远端身份缺失，不得按同路径本地权限发布。
      identity = "workspace-restored";
      await note({ ...turn, turnId: createTurnId("stale") });
      turn.toolDisallowlist.push("Read");
      await note();
      expect(denied).not.toHaveBeenCalled();
      turn.toolDisallowlist.length = 0;
      await note();
      expect(denied.mock.calls[0]![0]).toEqual(expect.arrayContaining(["a.ts", "src/a.ts"]));
      expect(await readdir(data)).toEqual([]);
      denied.mockImplementation(async (names) => names.map(() => false));
      await note();
      expect((await readdir(data, { recursive: true })).filter((name) => name.endsWith(".json"))).toHaveLength(1);
    } finally {
      dispose();
      vi.unstubAllEnvs();
      await rm(root, { force: true, recursive: true });
      await rm(data, { force: true, recursive: true });
    }
  });

  it("drops only the registered live read entry, never a replacement or a different data root", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-touch-evidence-"));
    const data = await mkdtemp(join(tmpdir(), "zcode-touch-data-"));
    const turn = { turnId: createTurnId("live") };
    const runtime = (name: string) => ({
      activeTurn: turn,
      config: {},
      executor: { areReadsDeniedWithoutPrompt: async (paths: readonly string[]) => paths.map(() => false) },
      isRemoteWorkspace: () => false,
      readFileState: new Map(),
      registry: { get: (tool: string) => ({ metadata: { readOnly: tool === "Read" } }) },
      sessionId: createSessionId(name),
      shutdownSignal: new AbortController().signal,
      steerTurn: vi.fn(),
      workingDirectory: root,
      workspaceRoot: root,
    }) as unknown as AgentRuntimeInternal;
    const reader = runtime("reader");
    const writer = runtime("writer");
    const closeReader = registerRuntimeFileTouchSession(reader, () => undefined);
    const closeWriter = registerRuntimeFileTouchSession(writer, () => undefined);
    const path = join(root, "a.ts");
    const key = createReadFileStatePathKey(path);
    const entry = { path, readAt: new Date(), isPartialView: false, content: "seen" };
    const read = () => noteFileTouchConflicts(reader, [{
      ...createResult({ toolCallId: "read", toolName: "Read" }),
      readFileStateMetadata: {
        schemaVersion: 1, tool: "Read", path, readAtMs: entry.readAt.getTime(), revisionId: "revision",
        mtimeMs: 1, sizeBytes: 4, contentSha256: "a".repeat(64), isPartialView: false,
      },
    }], new Map(), turn);
    const write = () => noteFileTouchConflicts(writer, [createResult({
      toolCallId: "write", fileMutations: [mutation(path, [hunk(1, 1)])],
    })], new Map(), turn);
    try {
      vi.stubEnv("ZCODE_DATA_BASE_DIR", data);
      reader.readFileState.set(key, entry);
      await read();
      vi.stubEnv("ZCODE_DATA_BASE_DIR", join(data, "other-user"));
      await write();
      expect(reader.readFileState.get(key)).toBe(entry);
      vi.stubEnv("ZCODE_DATA_BASE_DIR", data);
      const fresh = { ...entry, content: "reread" };
      reader.readFileState.set(key, fresh);
      await write();
      expect(reader.readFileState.get(key)).toBe(fresh);
      await read();
      // 新轮还没有工具结算，旧 turnRef 不能让已登记的旧读取证据逃过失效。
      Object.assign(reader, { activeTurn: { turnId: createTurnId("next") } });
      await write();
      expect(reader.readFileState.has(key)).toBe(false);
      Object.assign(reader, { activeTurn: turn });
      reader.readFileState.set(key, fresh);
      await read();
      // 工具轮结束后旧视图仍在 live Map 中；下一轮写前也必须重新读取。
      Object.assign(reader, { activeTurn: undefined });
      await write();
      expect(reader.readFileState.has(key)).toBe(false);
      expect(reader.steerTurn).not.toHaveBeenCalled();
    } finally {
      closeWriter();
      closeReader();
      vi.unstubAllEnvs();
      await rm(data, { force: true, recursive: true });
      await rm(root, { force: true, recursive: true });
    }
  });

  it("does not treat the three context lines in structuredPatch as changed lines", async () => {
    const a = createSteerTarget({ sessionId: createSessionId("context-a") });
    const b = createSteerTarget({ sessionId: createSessionId("context-b") });
    const disposeA = registerFileTouchSession({ handle: a.target, workspaceDirectory: workspace });
    const disposeB = registerFileTouchSession({ handle: b.target, workspaceDirectory: workspace });
    try {
      const index = existingFileTouchIndex(workspace)!;
      index.noteTouches({
        sessionId: a.target.sessionId,
        mutations: [{ path: "src/a.ts", ranges: [{ start: 4, end: 4 }], toolName: "Edit" }],
      });
      const patch = { ...hunk(1, 4), lines: [" unchanged", "-previous", "+changed", " context", " context"] };
      await noteFileTouchConflicts(
        { sessionId: b.target.sessionId, workingDirectory: workspace } as AgentRuntimeInternal,
        [createResult({ fileMutations: [mutation("src/a.ts", [patch])], toolCallId: "later" })],
        createToolCalls([{ id: "later" }]),
      );
      expect(await index.flush()).toBe(0);
      expect(a.inputs).toEqual([]);
      // 删除不推进新侧行号；前一行仍是上下文，删除点正好与第 4 行相交。
      const deletion = { ...hunk(3, 2), oldLines: 3, lines: [" context", "-removed", " following"] };
      await noteFileTouchConflicts(
        { sessionId: b.target.sessionId, workingDirectory: workspace } as AgentRuntimeInternal,
        [createResult({ fileMutations: [mutation("src/a.ts", [deletion])], toolCallId: "delete" })],
        createToolCalls([{ id: "delete" }]),
      );
      expect(await index.flush()).toBe(1);
      expect(a.inputs[0]).toContain('overlap="4"');
    } finally {
      disposeA();
      disposeB();
    }
  });

  it("does nothing for read-only results and no-op writes", async () => {
    const sessionA = createSessionId("file-touch-readonly-a");
    const sessionB = createSessionId("file-touch-readonly-b");
    const a = createSteerTarget({ sessionId: sessionA });
    const b = createSteerTarget({ sessionId: sessionB });
    const disposeA = registerFileTouchSession({ handle: a.target, workspaceDirectory: workspace });
    const disposeB = registerFileTouchSession({ handle: b.target, workspaceDirectory: workspace });
    try {
      const index = existingFileTouchIndex(workspace)!;
      index.noteTouches({
        mutations: [{ path: "src/a.ts", ranges: [], toolName: "Edit" }],
        sessionId: sessionA,
      });
      const runtime = {
        logger: { warn: vi.fn() },
        sessionId: sessionB,
        workingDirectory: workspace,
      } as unknown as AgentRuntimeInternal;

      // 只读工具：没有 fileMutations。
      await noteFileTouchConflicts(
        runtime,
        [createResult({ toolCallId: "call_read", toolName: "Read" })],
        createToolCalls([{ id: "call_read" }]),
      );
      // checkpointMissing 表示 IO 结果仍未知，不能把还没确认的写入广播给其它会话。
      await noteFileTouchConflicts(
        runtime,
        [createResult({
          fileMutations: [{ ...mutation("src/a.ts", [hunk(1, 2)]), checkpointMissing: true }],
          toolCallId: "call_unknown",
        })],
        createToolCalls([{ id: "call_unknown" }]),
      );
      // 正文没变的写入也不算改动。
      await noteFileTouchConflicts(
        runtime,
        [
          createResult({
            fileMutations: [mutation("src/a.ts", [hunk(1, 2)], "before")],
            toolCallId: "call_noop",
          }),
        ],
        createToolCalls([{ id: "call_noop" }]),
      );
      await index.flush();
      expect(a.inputs).toHaveLength(0);
      expect(b.inputs).toHaveLength(0);
    } finally {
      disposeA();
      disposeB();
    }
  });
});

// 端到端：真实 AgentRuntime 的工具结算把写/改喂给索引，另一个 runtime 结算后经 steerTurn 送进第一条会话。
describe("file touch conflicts across live runtimes", () => {
  it("steers the earlier runtime when another runtime settles a write on overlapping lines", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "zcode-file-touch-runtime-"));
    const earlierSession = createSessionId("file-touch-live-earlier");
    const laterSession = createSessionId("file-touch-live-later");
    const secondRequestStarted = Promise.withResolvers<void>();
    const secondRequestMayFinish = Promise.withResolvers<void>();
    const earlierEvents = createTestSessionEventStore();

    // 早改的会话：第一轮调用写工具（结算出触碰），第二轮请求挂住以便它保持可 steer 的活跃轮。
    let earlierRequests = 0;
    const earlierRegistry = createToolRegistry();
    earlierRegistry.register({
      handler: async (_input, context) => {
        context.recordFileMutation?.({
          afterContent: "after earlier",
          beforeContent: "before",
          existedBefore: true,
          path: "src/a.ts",
          structuredPatch: [hunk(10, 6)],
        });
        return "earlier wrote src/a.ts";
      },
      inputSchema: {},
      metadata: {
        concurrentSafe: false,
        destructive: false,
        name: "EditEarlier",
        needsApproval: false,
        readOnly: false,
        riskLevel: "medium",
        sideEffectScope: "workspace",
      },
    });
    const earlierRuntime = createTestAgentRuntime(
      earlierSession,
      {
        mode: "yolo",
        modelStreaming: "off",
        titleGeneration: { enabled: false },
        workingDirectory: workspace,
      },
      {
        eventStore: earlierEvents,
        modelFactory: createTestModelFactory({
          async generateText() {
            earlierRequests += 1;
            if (earlierRequests === 1) {
              return {
                finishReason: "tool-calls",
                text: "",
                toolCalls: [
                  { id: "call_earlier", input: { intent: "add the retry loop" }, name: "EditEarlier" },
                ],
                usage: {},
              };
            }
            secondRequestStarted.resolve();
            await secondRequestMayFinish.promise;
            return { finishReason: "stop", text: "earlier done", usage: {} };
          },
        }),
        toolRegistry: earlierRegistry,
      },
    );

    const laterRegistry = createToolRegistry();
    laterRegistry.register({
      handler: async (_input, context) => {
        context.recordFileMutation?.({
          afterContent: "after later",
          beforeContent: "before",
          existedBefore: true,
          path: "src/a.ts",
          structuredPatch: [hunk(15, 4)],
        });
        return "later wrote src/a.ts";
      },
      inputSchema: {},
      metadata: {
        concurrentSafe: false,
        destructive: false,
        name: "EditLater",
        needsApproval: false,
        readOnly: false,
        riskLevel: "medium",
        sideEffectScope: "workspace",
      },
    });
    let laterRequests = 0;
    const laterRuntime = createTestAgentRuntime(
      laterSession,
      {
        mode: "yolo",
        modelStreaming: "off",
        titleGeneration: { enabled: false },
        workingDirectory: workspace,
      },
      {
        eventStore: createTestSessionEventStore(),
        modelFactory: createTestModelFactory({
          async generateText() {
            laterRequests += 1;
            if (laterRequests === 1) {
              return {
                finishReason: "tool-calls",
                text: "",
                toolCalls: [
                  { id: "call_later", input: { intent: "move the helper" }, name: "EditLater" },
                ],
                usage: {},
              };
            }
            return { finishReason: "stop", text: "later done", usage: {} };
          },
        }),
        toolRegistry: laterRegistry,
      },
    );

    const data = await mkdtemp(join(tmpdir(), "zcode-file-touch-data-"));
    vi.stubEnv("ZCODE_DATA_BASE_DIR", data);
    const earlierTurn = earlierRuntime.executeTurn("edit src/a.ts");
    try {
      await secondRequestStarted.promise;
      await laterRuntime.executeTurn("edit src/a.ts later");

      // 不只检验进程内捷径；真实结算应已把两方的有限元数据都原子发布到协调目录。
      const signals = join(data, ".zcode", "v2", "file-touch-v1");
      const files = (await readdir(signals, { recursive: true })).filter((name) => name.endsWith(".json"));
      const records = await Promise.all(files.map((name) => readFile(join(signals, name), "utf8")));
      expect(records.map((record) => JSON.parse(record).sessionId).sort()).toEqual([earlierSession, laterSession]);
      for (const secret of ["after earlier", "after later", "src/a.ts", "move the helper"]) {
        expect(records.join(" ")).not.toContain(secret);
      }
      const steerEvent = await waitForSteerEvent(earlierEvents, earlierSession);
      const payload = steerEvent.payload as { input: string; inputPresentation?: string };
      expect(payload.inputPresentation).toBe("task_notification_steer");
      expect(payload.input).toContain("<file-conflict-notice>");
      expect(payload.input).toContain('path="src/a.ts"');
      expect(payload.input).toContain('overlap="15"');
      expect(payload.input).toContain('intent="move the helper"');
      expect(payload.input).toContain(`session="${String(laterSession)}"`);
      // 只讲重叠与意图，不带 diff。
      expect(payload.input).not.toContain("@@");
    } finally {
      vi.unstubAllEnvs();
      secondRequestMayFinish.resolve();
      await earlierTurn.catch(() => undefined);
      await laterRuntime.close();
      await earlierRuntime.close();
      await rm(data, { force: true, recursive: true });
      await rm(workspace, { force: true, recursive: true });
    }
  });
});

async function waitForSteerEvent(
  store: ReturnType<typeof createTestSessionEventStore>,
  sessionId: SessionId,
): Promise<SessionEvent> {
  let found: SessionEvent | undefined;
  await vi.waitFor(
    async () => {
      const events = await store.getEvents(sessionId);
      found = events.find(
        (event) =>
          event.type === SessionEventType.TurnSteerQueued &&
          (event.payload as { inputPresentation?: string }).inputPresentation ===
            "task_notification_steer",
      );
      expect(found).toBeDefined();
    },
    { interval: 10, timeout: 10_000 },
  );
  return found!;
}

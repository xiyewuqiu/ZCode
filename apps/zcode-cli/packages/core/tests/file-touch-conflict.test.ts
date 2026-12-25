import { mkdtemp, rm } from "node:fs/promises";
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
import { createToolRegistry } from "../src/tool/registry.js";
import {
  existingFileTouchIndex,
  FileTouchIndex,
  formatFileConflictNotice,
  intersectRanges,
  noteFileTouchConflicts,
  registerFileTouchSession,
  type FileTouchConflict,
  type FileTouchTarget,
} from "../src/runtime/file-touch/index.js";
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

  it("only announces conflicts on one line per file", () => {
    const notice = formatFileConflictNotice([
      { overlaps: [], path: 'src/quote".ts', sessionId: "sess_x" as SessionId, toolName: "Edit" },
    ]);
    expect(notice).toContain('<conflict path="src/quote&quot;.ts"');
    expect(notice.match(/<conflict /gu)).toHaveLength(1);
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

      noteFileTouchConflicts(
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
      noteFileTouchConflicts(
        runtime,
        [createResult({ toolCallId: "call_read", toolName: "Read" })],
        createToolCalls([{ id: "call_read" }]),
      );
      // 正文没变的写入也不算改动。
      noteFileTouchConflicts(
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

    const earlierTurn = earlierRuntime.executeTurn("edit src/a.ts");
    try {
      await secondRequestStarted.promise;
      await laterRuntime.executeTurn("edit src/a.ts later");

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
      secondRequestMayFinish.resolve();
      await earlierTurn.catch(() => undefined);
      await laterRuntime.close();
      await earlierRuntime.close();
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

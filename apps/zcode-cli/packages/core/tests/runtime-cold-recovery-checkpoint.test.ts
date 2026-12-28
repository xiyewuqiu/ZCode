import { describe, expect, it, vi } from "vitest";
import {
  createMessageId, createPartId, createProjectId, createSessionId, createTurnId, SessionEventType,
  type MessageWithParts, type SessionEntryInfo, type SessionInfo, type SessionInputRecord, type SessionStorePort,
} from "@zcode/contracts";
import { createToolRegistry } from "../src/tool/registry.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";

const type = "runtime/recovery_checkpoint";
const sessionID = createSessionId("checkpoint-session");
const turnId = createTurnId("turn");
const userMessageId = createMessageId("user");
const assistantMessageId = createMessageId("assistant");
const partId = createPartId("part");
const inputId = "queue_original";
const intent = { sourceCommandId: "original", queueItemId: inputId, clientId: "cli", kind: "sendText" };
const requestIdentity = "a".repeat(64);
const call = { partId, toolCallId: "tc", tool: "Read", status: "running" };
const usage = { toolCallId: "tc", tool: "Read", approval: "none", readOnly: true, status: "running" };
const checkpoint = {
  version: 1, sessionId: sessionID, journalSeq: 18, branchGeneration: 0, turnId, userMessageId,
  assistantMessageId, assistantStatus: "open", turnStatus: "open", parts: [call], usage: [usage],
};

function fixture(data: unknown = checkpoint) {
  const time = { created: 1, updated: 2 };
  const session: SessionInfo = { id: sessionID, directory: "/repo", projectID: createProjectId("global"),
    title: "Checkpoint", slug: "checkpoint", version: "1", taskType: "interactive", time };
  const input: SessionInputRecord = {
    id: inputId, sessionID, kind: "sendText", delivery: "startNow", status: "promoted", time,
    admittedSequence: 1, promotedSequence: 2, promotedMessageID: userMessageId,
    payload: { text: "PRIVATE_INPUT", requestIdentity, sourceCommandType: "sendText", conversationInputIntent: intent },
  };
  const messages: MessageWithParts[] = [{
    info: {
      id: userMessageId, role: "user", sessionID, agent: "agent", time,
      anchor: { origin: "realUser", turnId, sourceCommandId: intent.sourceCommandId },
      metadata: { conversationInputIntent: { ...intent, dispatch: { state: "drained" } } },
    },
    parts: [{ type: "text", text: "PRIVATE_INPUT", id: createPartId("text"), sessionID, messageID: userMessageId }],
  }, {
    info: {
      id: assistantMessageId, role: "assistant", sessionID, parentID: userMessageId, anchor: { turnId },
      time: { created: 2 }, mode: "build", agent: "agent", path: { cwd: "/repo", root: "/repo" }, cost: 0,
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [{ type: "tool", id: partId, messageID: assistantMessageId, sessionID, tool: "Read", callID: "tc",
      state: { status: "running", time: { start: 2 }, input: { path: "PRIVATE_PATH" } } }],
  }];
  const entries: SessionEntryInfo[] = [{ id: `${type}:${sessionID}`, sessionID, type, time, data }];
  const store = {
    getSession: vi.fn(async () => session), messages: vi.fn(async () => messages),
    readTodos: vi.fn(async () => []), readTarget: vi.fn(async () => null),
    sessionEntries: vi.fn<NonNullable<SessionStorePort["sessionEntries"]>>(async (query) => query.type === type ? entries : []),
    listSessionInputs: vi.fn<NonNullable<SessionStorePort["listSessionInputs"]>>(async ({ status }) =>
      status && input.status !== status ? [] : [input]),
    getSessionInputById: vi.fn(async () => input),
  };
  const eventStore = createTestSessionEventStore();
  const registry = createToolRegistry();
  const generateText = vi.fn(async () => ({ text: "unexpected", finishReason: "stop" as const, usage: {} }));
  const runtime = createTestAgentRuntime(sessionID, { workingDirectory: session.directory }, {
    eventStore, sessionStore: store as unknown as SessionStorePort,
    toolRegistry: registry, modelFactory: createTestModelFactory({ generateText }),
  });
  // 内置工具视图是冻结对象；只替换本测试实例的执行器，保留 Read 的真实权限与作用域。
  const handler = vi.fn(async () => "unexpected");
  registry.register({ ...registry.get("Read")!, handler }, { silentDuplicateWarning: true });
  const resume = async () => {
    await runtime.resumeFromStore({ coldRecoveryOwner: true });
    const payload = (await eventStore.getEvents(sessionID)).findLast((event) => event.type === SessionEventType.SessionResumed)?.payload;
    expect(handler).not.toHaveBeenCalled();
    expect(generateText).not.toHaveBeenCalled();
    expect(JSON.stringify(payload)).not.toMatch(/PRIVATE_INPUT|PRIVATE_PATH/);
    expect(JSON.stringify(payload)).not.toContain(requestIdentity);
    return payload;
  };
  return { store, input, entries, messages, resume };
}

describe("restart continuity without the original EventStore", () => {
  it("requires persisted admission plus the original and current tool contracts, never replays the call", async () => {
    const f = fixture();
    expect(await f.resume()).toMatchObject({ recovery: {
      history: { messageCount: 2 }, state: { branchGeneration: 0, todos: "loaded", target: "loaded" },
      checkpoint: { status: "verified", journalSeq: 18, turnId, userMessageId, assistantMessageId },
      executionResumed: false, execution: { status: "interrupted", requiresExplicitConfirmation: false },
      retryableSteps: [{ turnId, messageId: assistantMessageId, partId, toolCallId: "tc", inputId, admittedSequence: 1 }],
    } });
    f.store.sessionEntries.mockClear();
    expect(await f.resume()).toMatchObject({ recovery: {
      mode: "historyOnly", checkpoint: { status: "notRead" }, execution: { status: "notEvaluated" }, retryableSteps: [],
    } });
    expect(f.store.sessionEntries).not.toHaveBeenCalledWith({ sessionID, type });
  });

  it.each(["missing", "invalid", "stale"] as const)("preserves history with a %s boundary and no retry credentials", async (status) => {
    const f = fixture(status === "invalid" ? { ...checkpoint, version: 2 } : { ...checkpoint, branchGeneration: 1 });
    if (status === "missing") f.entries.length = 0;
    f.store.readTarget.mockRejectedValueOnce(new Error("target unavailable"));
    f.store.readTodos.mockRejectedValueOnce(new Error("todo unavailable"));
    expect(await f.resume()).toMatchObject({ recovery: {
      checkpoint: { status }, history: { messageCount: 2 }, state: { todos: "unavailable", target: "unavailable" },
      execution: { status: status === "missing" ? "notEvaluated" : "unverified" }, retryableSteps: [],
    } });
  });

  it.each(["identical", "input", "block", "declaration", "terminal"])(
    "requires confirmation for duplicate local declarations even with a verified checkpoint: %s", async (variant) => {
      const secondId = createPartId("second");
      const terminal = variant === "terminal";
      const status = terminal ? "completed" : "running";
      const f = fixture({ ...checkpoint, ...(terminal ? { assistantStatus: "completed", turnStatus: "completed" } : {}),
        parts: [{ ...call, status }, { ...call, partId: secondId, status }], usage: [{ ...usage, status }] });
      const assistant = f.messages[1]!;
      const first = assistant.parts[0];
      if (assistant.info.role !== "assistant" || first?.type !== "tool") throw new Error("Missing tool fixture");
      if (terminal) {
        assistant.info.time.completed = 4;
        first.state = { status: "completed", input: first.state.input, output: "done", title: "read", metadata: {},
          time: { start: 2, end: 3 } };
      }
      const second = structuredClone(first);
      second.id = secondId;
      if (variant === "input") second.state.input = { path: "other" };
      if (variant === "block") second.blockIndex = 1;
      if (variant === "declaration") second.declarationIndex = 1;
      assistant.parts.push(second);
      const before = structuredClone(f.messages);
      expect(await f.resume()).toMatchObject({ recovery: {
        checkpoint: { status: "verified" }, execution: { status: "interrupted", requiresExplicitConfirmation: true },
        requiresConfirmation: true, executionResumed: false, safeToContinue: [], retryableSteps: [],
        unknownEffects: (terminal ? [partId] : [partId, secondId]).map((id) => ({
          messageId: assistantMessageId, turnId, partId: id, toolCallId: "tc", requiresConfirmation: true,
        })),
      } });
      expect(f.messages).toEqual(before);
    },
  );

  it.each(["same turn", "different turn", "provider"])(
    "checks earlier declarations in the same local execution scope only: %s", async (scope) => {
      const f = fixture();
      const assistant = f.messages[1]!;
      if (assistant.info.role !== "assistant") throw new Error("Missing assistant fixture");
      const earlier = createMessageId("previous-step");
      f.messages.splice(1, 0, {
        info: { ...assistant.info, id: earlier, time: { created: 1, completed: 2 },
          anchor: { turnId: scope === "different turn" ? createTurnId("other") : turnId } },
        parts: [{ type: "tool", id: createPartId("earlier"), sessionID, messageID: earlier, callID: "tc", tool: "Read",
          ...(scope === "provider" ? { metadata: { providerExecuted: true } } : {}),
          state: { status: "completed", input: {}, output: "done", title: "read", metadata: {}, time: { start: 1, end: 2 } } }],
      });
      const duplicate = scope === "same turn";
      expect(await f.resume()).toMatchObject({ recovery: {
        checkpoint: { status: "verified" }, requiresConfirmation: duplicate,
        unknownEffects: duplicate ? [{ partId, toolCallId: "tc", requiresConfirmation: true }] : [],
        retryableSteps: duplicate ? [] : [{ partId, toolCallId: "tc", inputId }],
      } });
    },
  );

  it.each(["digest", "receipt", "source", "tool", "duplicate", "cancelled"])("withholds the candidate on %s mismatch", async (reason) => {
    const f = fixture({ ...checkpoint,
      usage: reason === "tool" ? [{ ...usage, readOnly: false }] : reason === "duplicate" ? [usage, usage] : [usage],
      turnStatus: reason === "cancelled" ? "cancelled" : "open",
    });
    if (reason === "digest") delete f.input.payload.requestIdentity;
    if (reason === "receipt") f.input.promotedMessageID = createMessageId("other");
    if (reason === "source") f.input.payload.sourceCommandType = "editMessage";
    const payload = await f.resume();
    expect(payload).toMatchObject({ recovery: { retryableSteps: [] } });
    if (reason === "cancelled") expect(payload).toMatchObject({ recovery: { execution: { status: "cancelled" } } });
  });

  it("retains a lost approval and an orphaned side effect as separate explicit confirmations", async () => {
    const f = fixture({ ...checkpoint, usage: [
      { ...usage, approval: "requested" }, { ...usage, toolCallId: "orphan", tool: "Write", readOnly: false },
    ] });
    expect(await f.resume()).toMatchObject({ recovery: {
      execution: { status: "interrupted", requiresExplicitConfirmation: true }, requiresConfirmation: true,
      pendingApprovals: [{ toolCallId: "tc", requiresConfirmation: true }],
      safeToContinue: [], retryableSteps: [], unknownEffects: [
        { toolCallId: "tc", messageId: assistantMessageId, partId, requiresConfirmation: true },
        { toolCallId: "orphan", turnId, requiresConfirmation: true },
      ],
    } });
  });

  it.each(["completed", "error", "cancelled"])("keeps %s usage without a receipt unknown even after turn completion", async (status) => {
    const f = fixture({ ...checkpoint, assistantStatus: "completed", turnStatus: "completed", parts: [],
      usage: [{ ...usage, tool: "Write", readOnly: false, status }] });
    const assistant = f.messages[1]!;
    if (assistant.info.role !== "assistant") throw new Error("Missing assistant fixture");
    assistant.info.time.completed = 4;
    assistant.parts = [];
    const payload = await f.resume();
    expect(payload).toMatchObject({ recovery: {
      checkpoint: { status: "verified" }, execution: { status: "interrupted", requiresExplicitConfirmation: true },
      executionResumed: false, requiresConfirmation: true, retryableSteps: [], safeToContinue: [],
    } });
    expect(payload).toHaveProperty("recovery.unknownEffects", [{ turnId, toolCallId: "tc", requiresConfirmation: true }]);
  });

  it.each(["same turn", "other turn", "other parent", "provider", "other tool"])(
    "only matches an earlier local receipt of this user and turn: %s", async (source) => {
      const f = fixture({ ...checkpoint, assistantStatus: "completed", turnStatus: "completed", parts: [],
        usage: [{ ...usage, tool: "Write", readOnly: false, status: "completed" }] });
      const assistant = f.messages[1]!;
      if (assistant.info.role !== "assistant") throw new Error("Missing assistant fixture");
      assistant.info.time.completed = 5;
      assistant.parts = [];
      const earlier = createMessageId("earlier");
      f.messages.splice(1, 0, {
        info: { ...assistant.info, id: earlier, time: { created: 2, completed: 3 },
          parentID: source === "other parent" ? createMessageId("other") : userMessageId,
          anchor: { turnId: source === "other turn" ? createTurnId("other") : turnId } },
        parts: [{ type: "tool", id: partId, sessionID, messageID: earlier, callID: "tc",
          tool: source === "other tool" ? "Read" : "Write",
          ...(source === "provider" ? { metadata: { providerExecuted: true } } : {}),
          state: { status: "completed", input: {}, title: "receipt", output: "done", metadata: {}, time: { start: 2, end: 3 } } }],
      });
      const matched = source === "same turn";
      expect(await f.resume()).toMatchObject({ recovery: {
        execution: { status: matched ? "completed" : "interrupted", requiresExplicitConfirmation: !matched },
        unknownEffects: matched ? [] : [{ turnId, toolCallId: "tc", requiresConfirmation: true }], retryableSteps: [],
      } });
    },
  );

  it("does not treat a running declaration as a terminal receipt or offer the read for retry", async () => {
    const f = fixture({ ...checkpoint, usage: [{ ...usage, status: "completed" }] });
    expect(await f.resume()).toMatchObject({ recovery: {
      requiresConfirmation: true, safeToContinue: [], retryableSteps: [],
      unknownEffects: [{ turnId, messageId: assistantMessageId, partId, toolCallId: "tc", requiresConfirmation: true }],
    } });
  });

  it("does not turn a mismatched part or a malformed user shell into an execution receipt", async () => {
    const changed = fixture({ ...checkpoint, parts: [{ ...call, partId: "other" }] });
    const empty = fixture();
    empty.messages[0]!.parts = [];
    for (const f of [changed, empty]) {
      expect(await f.resume()).toMatchObject({ recovery: { checkpoint: { status: "stale" }, retryableSteps: [] } });
    }
  });
});

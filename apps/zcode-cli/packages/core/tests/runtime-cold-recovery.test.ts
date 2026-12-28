import { describe, expect, it, vi } from "vitest";
import {
  CompactTrigger,
  RewindScope,
  SESSION_ENTRY_EXECUTION_STATE,
  SESSION_ENTRY_WORKSPACE_CHECKPOINT,
  SessionEventType,
  createMessageId,
  createPartId,
  createProjectId,
  createSessionEvent,
  createSessionId,
  createTurnId,
  type MessageWithParts,
  type ModelRequest,
  type SessionInfo,
  type SessionInputRecord,
  type SessionStorePort,
  type ToolPart,
} from "@zcode/contracts";
import { PROVIDER_TOOL_INTERRUPTED_RESULT } from "../src/runtime/provider-tool-rounds/contract.js";
import { createToolRegistry } from "../src/tool/registry.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";

const sessionID = createSessionId("cold-recovery");
const userID = createMessageId("original-user");
const assistantID = createMessageId("original-assistant");
const turnId = createTurnId("original-turn");
const directory = "/workspace/worktree";

function admitted(
  id: string,
  delivery: SessionInputRecord["delivery"] = "queue",
  kind = "sendText",
): SessionInputRecord {
  return {
    id,
    sessionID,
    delivery,
    kind,
    admittedSequence: 7,
    status: "admitted",
    time: { created: 1, updated: 1 },
    payload: {
      text: "UNSENT_PRIVATE_BODY",
      requestIdentity: "PRIVATE_REQUEST_DIGEST",
      sourceCommandType: kind,
      conversationInputIntent: {
        sourceCommandId: `command-${id}`,
        queueItemId: id,
        clientId: "original-client",
        kind,
        dispatch: { state: "admitted" },
      },
    },
  };
}

function tool(callID: string, toolName: string, status: "pending" | "running" | "completed"): ToolPart {
  const input = { value: "TOOL_PRIVATE_BODY" };
  return {
    type: "tool",
    id: createPartId(`${callID}-${status}`),
    sessionID,
    messageID: assistantID,
    callID,
    tool: toolName,
    state:
      status === "completed"
        ? { status, input, output: "receipt", title: "result", metadata: {}, time: { start: 1, end: 2 } }
        : status === "running"
          ? { status, input, time: { start: 1 } }
          : { status, input, raw: "{}" },
  };
}

function fixture(inputs: SessionInputRecord[] = [], parts: MessageWithParts["parts"] = []) {
  const session: SessionInfo = {
    id: sessionID,
    directory,
    projectID: createProjectId("project"),
    slug: "recover",
    title: "Recovery",
    version: "test",
    taskType: "interactive",
    time: { created: 1, updated: 2 },
  };
  const messages: MessageWithParts[] = [
    {
      info: {
        id: userID,
        sessionID,
        agent: "agent",
        role: "user",
        time: { created: 1 },
        anchor: { sourceCommandId: "command-consumed", turnId, origin: "realUser" },
        metadata: {
          conversationInputIntent: {
            sourceCommandId: "command-consumed",
            queueItemId: "consumed",
            clientId: "original-client",
            kind: "sendText",
            dispatch: { state: "drained" },
          },
        },
      },
      parts: [{ id: createPartId("history"), sessionID, messageID: userID, type: "text", text: "history" }],
    },
    {
      info: {
        id: assistantID,
        sessionID,
        role: "assistant",
        time: { created: 2 },
        parentID: userID,
        anchor: { turnId },
        mode: "build",
        agent: "agent",
        path: { cwd: directory, root: directory },
        cost: 0,
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts,
    },
  ];
  // 写端口只返回 void；测试也要按实际终态复读，不能靠 mock 调用成功推断写入。
  const settled = new Map<string, Partial<SessionInputRecord>>();
  const store = {
    getSession: vi.fn(async () => session),
    messages: vi.fn(async () => messages),
    sessionEntries: vi.fn<NonNullable<SessionStorePort["sessionEntries"]>>(async () => []),
    readTodos: vi.fn(async () => []),
    readTarget: vi.fn(async () => null),
    updateSession: vi.fn(async () => session),
    saveMessage: vi.fn(async () => {}),
    savePart: vi.fn<SessionStorePort["savePart"]>(async () => {}),
    saveSessionEntry: vi.fn(async () => {}),
    saveSessionInput: vi.fn(async () => {}),
    listSessionInputs: vi.fn<NonNullable<SessionStorePort["listSessionInputs"]>>(async ({ status }) =>
      inputs.map((row) => ({ ...row, ...settled.get(row.id) })).filter((row) => !status || row.status === status)),
    settleSessionInput: vi.fn<NonNullable<SessionStorePort["settleSessionInput"]>>(async ({ id, status, reason }) => {
      settled.set(id, { status, statusReason: reason });
    }),
    markSessionInputPromoted: vi.fn<NonNullable<SessionStorePort["markSessionInputPromoted"]>>(async ({ id, promotedMessageID }) => {
      settled.set(id, { status: "promoted", promotedMessageID });
    }),
  };
  const eventStore = createTestSessionEventStore();
  const registry = createToolRegistry();
  const generateText = vi.fn(async (_request: ModelRequest) => ({
    text: "next turn",
    finishReason: "stop" as const,
    usage: {},
  }));
  const runtime = createTestAgentRuntime(
    sessionID,
    { workingDirectory: directory, titleGeneration: { enabled: false }, modelStreaming: "off" },
    {
      eventStore,
      sessionStore: store as unknown as SessionStorePort,
      toolRegistry: registry,
      modelFactory: createTestModelFactory({ generateText }),
    },
  );
  // 只替换执行器和名字，权限、作用范围与其余契约来自本次 Runtime 的真实工具表。
  const handler = vi.fn(async () => "must not replay");
  for (const [builtin, name] of [["Read", "SafeRead"], ["Write", "ChangeState"]] as const) {
    const entry = registry.get(builtin);
    if (!entry) throw new Error(`Missing built-in fixture: ${builtin}`);
    registry.register({ ...entry, metadata: { ...entry.metadata, name }, handler });
  }
  const resumed = async () =>
    (await eventStore.getEvents(sessionID)).findLast((event) => event.type === SessionEventType.SessionResumed)?.payload;
  return { runtime, store, session, messages, eventStore, handler, generateText, resumed };
}

describe("cold recovery uses receipts, never transcript replay", () => {
  it("separates history, safe reads and external effects without executing or rewriting a tool", async () => {
    const f = fixture([], [
      tool("write", "ChangeState", "running"),
      tool("gone", "Uninstalled", "pending"),
      tool("read", "SafeRead", "running"),
      tool("settled", "ChangeState", "pending"),
      tool("settled", "ChangeState", "completed"),
    ]);
    const before = structuredClone(f.messages);
    await expect(f.runtime.resumeFromStore({ coldRecoveryOwner: true })).resolves.toMatchObject({
      directory, interruptedToolCount: 3, messageCount: 2,
    });
    expect(await f.resumed()).toMatchObject({
      recovery: {
        mode: "coldRecovery", executionResumed: false, requiresConfirmation: true,
        history: { messageCount: 2 },
        // 修复原因（2026-12-28）：历史水化仍取末项，执行恢复不能据此抹掉另一条同号 pending。
        incompleteSteps: [{ messageId: assistantID, status: "partial", completedToolCount: 1,
          failedToolCount: 0, interruptedToolCount: 4 }],
        safeToContinue: [{ messageId: assistantID, toolCallId: "read" }],
        unknownEffects: [
          { turnId, messageId: assistantID, partId: createPartId("write-running"), toolCallId: "write", requiresConfirmation: true },
          { toolCallId: "gone", requiresConfirmation: true },
          { toolCallId: "settled", partId: createPartId("settled-pending"), requiresConfirmation: true },
        ],
      },
    });
    expect(JSON.stringify(await f.resumed())).not.toContain("TOOL_PRIVATE_BODY");
    expect(f.messages).toEqual(before);
    expect(f.store.savePart).not.toHaveBeenCalled();
    expect(f.generateText).not.toHaveBeenCalled();
    expect(f.handler).not.toHaveBeenCalled();
    await f.runtime.executeTurn("what happened?");
    const request = f.generateText.mock.calls[0]![0];
    expect(JSON.stringify(request.messages)).toContain("Do not retry");
    expect(request.messages.filter((message) => message.role === "tool")).toHaveLength(4);
    expect(f.handler).not.toHaveBeenCalled();
  });

  it("keeps interrupted effects separate from unrelated successes, error receipts and approval waits", async () => {
    const other = tool("shared", "ChangeState", "completed");
    other.state.input = { value: "different" };
    const failed = tool("reported-error", "ChangeState", "completed");
    if (failed.state.status === "completed") failed.state.metadata.providerIsError = true;
    const provider = tool("server", "SafeRead", "pending");
    provider.metadata = { providerExecuted: true };
    provider.state = { status: "error", input: {}, error: PROVIDER_TOOL_INTERRUPTED_RESULT, time: { start: 1, end: 2 } };
    const f = fixture([], [tool("shared", "ChangeState", "running"), other, failed, tool("ask", "SafeRead", "pending"), provider]);
    await f.eventStore.append(createSessionEvent(SessionEventType.PermissionRequested, sessionID, {
      requestId: "approval", toolCallId: "ask", toolName: "SafeRead", input: "PRIVATE_APPROVAL",
    }, { turnId }));
    await f.runtime.resumeFromStore({ coldRecoveryOwner: true });
    expect(await f.resumed()).toMatchObject({ recovery: {
      incompleteSteps: [{ status: "partial", completedToolCount: 1, failedToolCount: 1, interruptedToolCount: 3 }],
      pendingApprovals: [{ requestId: "approval", toolCallId: "ask" }], safeToContinue: [],
      unknownEffects: [{ toolCallId: "shared" }, { toolCallId: "ask" }, { toolCallId: "server" }],
    } });
    expect(JSON.stringify(await f.resumed())).not.toContain("PRIVATE_APPROVAL");
    expect(f.handler).not.toHaveBeenCalled();
  });

  it.each([
    { source: "provider", callId: "shared-call", blank: "   " },
    { source: "different local tool", callId: "reused", blank: " " },
  ])("does not accept a $source receipt or an empty call ID as proof of a completed write", async ({ source, callId, blank }) => {
    const result = tool(callId, "SafeRead", "completed");
    if (source === "provider") result.metadata = { providerExecuted: true };
    const blankCalls = source === "provider"
      ? [tool(blank, "SafeRead", "pending")]
      : [tool(blank, "ChangeState", "pending"), tool(blank, "ChangeState", "completed")];
    const f = fixture([], [tool(callId, "ChangeState", "running"), result, ...blankCalls]);
    await f.runtime.resumeFromStore({ coldRecoveryOwner: true });
    expect(await f.resumed()).toMatchObject({
      recovery: {
        safeToContinue: [],
        unknownEffects: [
          { toolCallId: callId, requiresConfirmation: true },
          { toolCallId: blank, requiresConfirmation: true },
        ],
      },
    });
    expect(f.handler).not.toHaveBeenCalled();
    expect(f.generateText).not.toHaveBeenCalled();
  });

  it("restores checkpoint metadata once without treating it as a receipt or reapplying the change", async () => {
    const f = fixture([admitted("unconfirmed")], [tool("write", "ChangeState", "running")]);
    const checkpoint = {
      checkpointId: "write-before-snapshot", messageId: userID, toolMessageId: assistantID,
      scope: RewindScope.Workspace, snapshotRef: "zcode-artifact://test/before", fileCount: 1,
    };
    f.store.sessionEntries.mockImplementation(async ({ type }) => {
      if (type !== SESSION_ENTRY_WORKSPACE_CHECKPOINT) return [];
      return [{
        id: "workspace-checkpoint:before", type, sessionID, time: { created: 1, updated: 1 },
        data: { eventId: "before", payload: checkpoint, sequenceNumber: 71, traceId: "original", turnId },
      }];
    });
    await f.runtime.resumeFromStore({ coldRecoveryOwner: true });
    expect(await f.resumed()).toMatchObject({ recovery: {
      acceptedIntents: [{ inputId: "unconfirmed", requiresConfirmation: true }],
      unknownEffects: [{ toolCallId: "write", requiresConfirmation: true }],
    } });
    await f.runtime.resumeFromStore({ coldRecoveryOwner: true });
    const events = await f.eventStore.getEvents(sessionID);
    expect(events.filter((event) => event.type === SessionEventType.CheckpointCreated))
      .toMatchObject([{ payload: checkpoint, turnId }]);
    expect(events.some((event) => event.type === SessionEventType.RewindTriggered)).toBe(false);
    expect(f.store.markSessionInputPromoted).not.toHaveBeenCalled();
    expect(f.store.settleSessionInput).toHaveBeenCalledTimes(1);
    expect(f.store.saveSessionEntry).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: SESSION_ENTRY_WORKSPACE_CHECKPOINT }),
    );
    expect(f.handler).not.toHaveBeenCalled();
    expect(f.generateText).not.toHaveBeenCalled();
  });

  it("uses the opening high water mark even when the last restored checkpoint has a lower sequence", async () => {
    const f = fixture([admitted("old")]);
    await f.eventStore.append(createSessionEvent(SessionEventType.TurnSteerQueued, sessionID, {
      pendingInputId: "old", input: "old", targetTurnId: turnId, queueLength: 1,
    }, { sequenceNumber: 20, turnId }));
    await f.eventStore.append(createSessionEvent(SessionEventType.CheckpointCreated, sessionID, {
      checkpointId: "prior", messageId: userID, scope: RewindScope.Workspace,
      snapshotRef: "zcode-artifact://test/prior",
    }, { sequenceNumber: 3, turnId }));
    f.store.messages.mockImplementationOnce(async () => {
      await f.runtime.enqueueDeferredInput({ input: "keep me", pendingInputId: "fresh" });
      return f.messages;
    });
    await f.runtime.resumeFromStore({ coldRecoveryOwner: true });
    expect(f.store.settleSessionInput).toHaveBeenCalledTimes(1);
    expect(f.store.settleSessionInput).toHaveBeenCalledWith({
      sessionID, id: "old", status: "failed", reason: "fault.command.outcomeUnknown",
    });
    expect((await f.runtime.getProjection()).pendingSteerInputs).toMatchObject([{ pendingInputId: "fresh" }]);
    expect(f.generateText).not.toHaveBeenCalled();
  });

  it("rejects foreign materialized history before repairing any current admission", async () => {
    const f = fixture([admitted("consumed")]);
    const foreign = structuredClone(f.messages);
    foreign[0]!.info.sessionID = createSessionId("different-owner");
    await expect(f.runtime.resumeFromStore({
      coldRecoveryOwner: true, persistedMessages: foreign,
    })).rejects.toThrow(/session/i);
    expect(f.store.markSessionInputPromoted).not.toHaveBeenCalled();
    expect(f.store.settleSessionInput).not.toHaveBeenCalled();
    expect(await f.resumed()).toBeUndefined();
  });

  it("keeps inactive branches out of the current recovery decision", async () => {
    const f = fixture([], [tool("old-write", "ChangeState", "running")]);
    f.session.revert = {
      messageID: userID,
      targetMessageID: assistantID,
      branchCutAfterMessageID: assistantID,
      keptMessageIDs: [userID],
    };
    await f.runtime.resumeFromStore({ coldRecoveryOwner: true });
    expect(await f.resumed()).toMatchObject({ recovery: { unknownEffects: [], safeToContinue: [] } });
  });

  it("settles only orphaned admissions and repairs consumption by exact receipt; stale projections cannot overwrite them", async () => {
    const unresolved = admitted("orphan", "guide");
    const snapshot = structuredClone(unresolved);
    const f = fixture([
      admitted("consumed"),
      admitted("maintenance", "queue", "compact"),
      unresolved,
      admitted("wake", "queue", "backgroundNotification"),
      { ...admitted("cancelled"), status: "cancelled" },
      { ...admitted("promoted"), status: "promoted" },
      { ...admitted("foreign"), sessionID: createSessionId("other") },
    ], [{
      type: "timeline", timelineType: "context_compaction", operationId: "compact-operation",
      id: createPartId("compact-marker"), sessionID, messageID: assistantID,
      sourceCommandId: "command-maintenance", display: "separator", trigger: CompactTrigger.Manual,
      status: "completed",
    }]);
    await f.eventStore.append(createSessionEvent(SessionEventType.TurnSteerQueued, sessionID, {
      pendingInputId: unresolved.id, input: unresolved.payload.text, targetTurnId: turnId, queueLength: 1,
    }));
    await f.runtime.resumeFromStore({ coldRecoveryOwner: true });
    expect(f.store.markSessionInputPromoted).toHaveBeenCalledTimes(2);
    expect(f.store.markSessionInputPromoted).toHaveBeenCalledWith({ id: "consumed", sessionID, promotedMessageID: userID });
    expect(f.store.markSessionInputPromoted).toHaveBeenCalledWith({ id: "maintenance", sessionID, promotedMessageID: assistantID });
    expect(f.store.settleSessionInput).toHaveBeenCalledTimes(2);
    expect(f.store.settleSessionInput).toHaveBeenCalledWith({
      id: "orphan", sessionID, status: "failed", reason: "fault.command.outcomeUnknown",
    });
    expect(f.store.settleSessionInput).toHaveBeenCalledWith({
      id: "wake", sessionID, status: "discarded", reason: "session_resumed",
    });
    expect(await f.resumed()).toMatchObject({
      recoveredSteerInputCount: 0,
      recovery: { reconciledInputCount: 2, retiredSteerInputCount: 1, requiresConfirmation: true, acceptedIntents: [{
        inputId: "orphan", sourceCommandId: "command-orphan", queueItemId: "orphan",
        clientId: "original-client", kind: "sendText", admittedSequence: 7, delivery: "guide",
        requiresConfirmation: true,
      }] },
    });
    expect(JSON.stringify(await f.resumed())).not.toMatch(/UNSENT_PRIVATE_BODY|PRIVATE_REQUEST_DIGEST/);
    expect(unresolved).toEqual(snapshot);
    expect((await f.runtime.getProjection()).pendingSteerInputs).toEqual([]);
    expect(f.store.saveSessionInput).not.toHaveBeenCalled();
    expect(f.generateText).not.toHaveBeenCalled();
    f.store.listSessionInputs.mockClear();
    await f.runtime.resumeFromStore({ coldRecoveryOwner: true });
    expect(f.store.listSessionInputs).not.toHaveBeenCalled();
    expect(await f.resumed()).toMatchObject({ recovery: { mode: "historyOnly", executionResumed: false } });
    await f.runtime.executeTurn("new instruction");
    const request = JSON.stringify(f.generateText.mock.calls[0]![0].messages);
    expect(request).toContain("Do not retry");
    expect(request).not.toContain("UNSENT_PRIVATE_BODY");
  });

  it("keeps unresolved admissions visible after restarting between settlement and publication", async () => {
    const interrupted = { ...admitted("old"), status: "failed" as const, statusReason: "fault.command.outcomeUnknown" };
    const f = fixture([
      interrupted,
      { ...admitted("rejected"), status: "failed", statusReason: "fault.command.executionFailed" },
      { ...interrupted, id: "elsewhere", sessionID: createSessionId("other") },
    ]);
    await f.runtime.resumeFromStore({ coldRecoveryOwner: true });
    expect(f.store.listSessionInputs).toHaveBeenCalledWith({ sessionID, status: "failed" });
    expect(await f.resumed()).toMatchObject({
      recovery: {
        acceptedIntents: [{ inputId: "old", sourceCommandId: "command-old", requiresConfirmation: true }],
        reconciledInputCount: 0,
      },
    });
    expect(f.store.settleSessionInput).not.toHaveBeenCalled();
    expect(f.store.markSessionInputPromoted).not.toHaveBeenCalled();
    expect(f.generateText).not.toHaveBeenCalled();
    expect(JSON.stringify(await f.resumed())).not.toMatch(/UNSENT_PRIVATE_BODY|PRIVATE_REQUEST_DIGEST/);
  });

  it("keeps the command on a recovered compact marker without resubmitting the operation", async () => {
    const operationId = "compact-retry";
    const stepId = createPartId("compact-step");
    const markerId = createPartId(`${stepId}_timeline`);
    const f = fixture([admitted("maintenance", "startNow", "compact")], [
      {
        type: "timeline",
        timelineType: "context_compaction",
        operationId,
        id: markerId,
        sessionID,
        messageID: assistantID,
        sourceCommandId: "command-maintenance",
        display: "separator",
        trigger: CompactTrigger.Manual,
        status: "retrying",
      },
      {
        type: "compaction",
        operationId,
        id: stepId,
        sessionID,
        messageID: assistantID,
        auto: false,
        timelineStatus: "retrying",
      },
    ]);
    await f.runtime.resumeFromStore({ coldRecoveryOwner: true });
    expect(f.store.savePart).toHaveBeenCalledWith(
      expect.objectContaining({
        id: markerId,
        sessionID,
        messageID: assistantID,
        sourceCommandId: "command-maintenance",
        operationId,
        status: "interrupted",
      }),
      undefined,
    );
    expect(f.store.markSessionInputPromoted).toHaveBeenCalledWith({
      id: "maintenance", sessionID, promotedMessageID: assistantID,
    });
    await f.runtime.resumeFromStore({ coldRecoveryOwner: true });
    expect(f.store.savePart).toHaveBeenCalledTimes(2);
    expect(f.store.markSessionInputPromoted).toHaveBeenCalledTimes(1);
    expect(f.generateText).not.toHaveBeenCalled();
  });

  it("does not overwrite a compact marker belonging to a different operation", async () => {
    // 修复原因（2026-12-28）：createPartId 会加前缀；写入端用已生成的 stepId 派生 marker，
    // 用原始种子拼接会造出另一个键，根本没有触发同一位置的操作冲突。
    const stepId = createPartId("compact-step");
    const f = fixture([admitted("maintenance", "queue", "compact")], [
      {
        type: "timeline", timelineType: "context_compaction", operationId: "other-operation",
        id: createPartId(`${stepId}_timeline`), sessionID, messageID: assistantID,
        sourceCommandId: "command-maintenance", display: "separator", trigger: CompactTrigger.Manual,
        status: "completed",
      },
      {
        type: "compaction", operationId: "interrupted-operation", id: stepId,
        sessionID, messageID: assistantID, auto: false, timelineStatus: "started",
      },
    ]);
    const before = structuredClone(f.messages);
    await expect(f.runtime.resumeFromStore({ coldRecoveryOwner: true })).rejects.toThrow(
      "Conflicting compact timeline marker identity during recovery",
    );
    expect(f.messages).toStrictEqual(before);
    expect(f.store.saveMessage).not.toHaveBeenCalled();
    expect(f.store.savePart).not.toHaveBeenCalled();
    expect(f.store.markSessionInputPromoted).not.toHaveBeenCalled();
    expect(f.store.settleSessionInput).not.toHaveBeenCalled();
    expect(f.generateText).not.toHaveBeenCalled();
    expect(await f.resumed()).toBeUndefined();
  });

  it.each([
    { clientId: "other", kind: "sendText" },
    { clientId: "original-client", kind: "goal" },
  ])("rejects a receipt with conflicting client or kind: %o", async ({ clientId, kind }) => {
    const f = fixture([admitted("consumed", "startNow")]);
    f.messages[0]!.info.metadata = {
      conversationInputIntent: {
        sourceCommandId: "command-consumed", queueItemId: "consumed", clientId, kind, dispatch: { state: "drained" },
      },
    };
    await f.runtime.resumeFromStore({ coldRecoveryOwner: true });
    expect(f.store.markSessionInputPromoted).not.toHaveBeenCalled();
    expect(f.store.settleSessionInput).toHaveBeenCalledWith({
      id: "consumed", sessionID, status: "failed", reason: "fault.command.outcomeUnknown",
    });
  });

  it.each(["synthetic", "conflicting-client", "conflicting-intent", "duplicate-target", "empty", "fork", "rewound"])(
    "does not infer consumption from an ambiguous user receipt: %s",
    async (scenario) => {
      const row = admitted("consumed");
      const f = fixture([row]);
      const user = f.messages[0]!;
      if (scenario === "empty") user.parts = [];
      if (scenario === "fork") user.info.metadata!.forkOrigin = { sessionId: "parent", messageId: "source" };
      if (scenario === "rewound") f.session.revert = {
        messageID: userID, targetMessageID: userID, branchCutAfterMessageID: assistantID, keptMessageIDs: [],
      };
      if (scenario === "synthetic") user.info.anchor!.origin = "backgroundResult";
      if (scenario === "conflicting-client") user.info.metadata!.inputClientId = "elsewhere";
      if (scenario === "conflicting-intent") {
        row.payload.intent = admitted("different").payload.conversationInputIntent;
      }
      if (scenario === "duplicate-target") {
        const copy = structuredClone(user);
        copy.info.id = createMessageId("another-user");
        copy.parts[0]!.messageID = copy.info.id;
        copy.parts[0]!.id = createPartId("another-history");
        f.messages.push(copy);
      }
      await f.runtime.resumeFromStore({ coldRecoveryOwner: true });
      expect(f.store.markSessionInputPromoted).not.toHaveBeenCalled();
      expect(f.store.settleSessionInput).toHaveBeenCalledWith({
        id: row.id, sessionID, status: "failed", reason: "fault.command.outcomeUnknown",
      });
    },
  );

  it.each(["interactive", "subagent_child"] as const)("keeps %s preloaded history read-only without cold ownership", async (taskType) => {
    const f = fixture([admitted("held")], [{
      type: "compaction", operationId: "ongoing", id: createPartId("step"),
      sessionID, messageID: assistantID, auto: false, timelineStatus: "started",
    }]);
    f.session.taskType = taskType;
    await f.runtime.enqueueDeferredInput({ input: "new", pendingInputId: "held" });
    await f.runtime.resumeFromStore({ persistedMessages: f.messages });
    expect(await f.resumed()).toMatchObject({ recovery: { mode: "historyOnly", executionResumed: false } });
    expect(f.store.listSessionInputs).not.toHaveBeenCalled();
    expect(f.store.settleSessionInput).not.toHaveBeenCalled();
    expect(f.store.savePart).not.toHaveBeenCalled();
    expect((await f.runtime.getProjection()).pendingSteerInputs).toMatchObject([{ pendingInputId: "held" }]);
    expect((await f.eventStore.getEvents(sessionID)).map((event) => event.type))
      .not.toContain(SessionEventType.TurnSteerDiscarded);
  });

  it("does not sweep the event projection when a non-owner store has no recovery ledger APIs", async () => {
    const f = fixture();
    await f.runtime.enqueueDeferredInput({ input: "live queue", pendingInputId: "live" });
    Reflect.deleteProperty(f.store, "listSessionInputs");
    Reflect.deleteProperty(f.store, "settleSessionInput");

    await f.runtime.resumeFromStore({ persistedMessages: f.messages });

    expect((await f.runtime.getProjection()).pendingSteerInputs).toMatchObject([
      { pendingInputId: "live", input: "live queue" },
    ]);
    expect((await f.eventStore.getEvents(sessionID)).map((event) => event.type))
      .not.toContain(SessionEventType.TurnSteerDiscarded);
  });

  it("never closes a fork's first input or a live queue on a second resume", async () => {
    const f = fixture([admitted("fork-first", "startNow")]);
    await f.runtime.resumeFromStore();
    await f.runtime.enqueueDeferredInput({ input: "fresh", pendingInputId: "current" });
    await f.runtime.resumeFromStore({ coldRecoveryOwner: true });
    expect(f.store.settleSessionInput).not.toHaveBeenCalled();
    expect((await f.runtime.getProjection()).pendingSteerInputs).toMatchObject([{ pendingInputId: "current" }]);
  });

  it("does not run two recoveries on one runtime and releases the opening after a failed read", async () => {
    const f = fixture([admitted("old")]);
    const failure = new Error("interrupted history read");
    f.store.messages.mockImplementationOnce(async () => {
      await expect(f.runtime.resumeFromStore({ coldRecoveryOwner: true })).rejects.toThrow(/resume/i);
      throw failure;
    });
    await expect(f.runtime.resumeFromStore({ coldRecoveryOwner: true })).rejects.toBe(failure);
    expect(f.store.settleSessionInput).not.toHaveBeenCalled();
    expect(await f.resumed()).toBeUndefined();
    await f.runtime.resumeFromStore({ coldRecoveryOwner: true });
    expect(f.store.settleSessionInput).toHaveBeenCalledTimes(1);
  });

  it("keeps a deferred admission made by this instance before the opening snapshot", async () => {
    const f = fixture([admitted("current")]);
    await f.runtime.enqueueDeferredInput({ input: "new", pendingInputId: "current" });
    await f.runtime.resumeFromStore({ coldRecoveryOwner: true });
    expect(f.store.settleSessionInput).not.toHaveBeenCalled();
    expect((await f.runtime.getProjection()).pendingSteerInputs).toMatchObject([
      { pendingInputId: "current", input: "new" },
    ]);
  });

  it("protects replaced ledger rows even without a new queue event or a sequence change", async () => {
    const row = admitted("shared");
    const f = fixture([row]);
    await f.eventStore.append(createSessionEvent(SessionEventType.TurnSteerQueued, sessionID, {
      pendingInputId: row.id, input: "queued", targetTurnId: turnId, queueLength: 1,
    }));
    const replacement = structuredClone(row);
    replacement.payload.requestIdentity = "different-request";
    Object.assign(f.store, { getSessionInputById: async () => replacement });
    await f.runtime.resumeFromStore({ coldRecoveryOwner: true });
    expect(f.store.settleSessionInput).not.toHaveBeenCalled();
    expect(await f.resumed()).toMatchObject({ recovery: { acceptedIntents: [] } });
    expect((await f.runtime.getProjection()).pendingSteerInputs).toMatchObject([{ pendingInputId: row.id }]);
  });

  it("does not classify live work or turn an event-only queue into a retry", async () => {
    const f = fixture([], [tool("live", "SafeRead", "running")]);
    await f.runtime.resumeFromStore();
    expect(await f.resumed()).toMatchObject({ recovery: {
      mode: "historyOnly", safeToContinue: [], unknownEffects: [], incompleteSteps: [],
    } });
    expect(f.store.listSessionInputs).not.toHaveBeenCalled();
    const cold = fixture();
    await cold.eventStore.append(createSessionEvent(SessionEventType.TurnSteerQueued, sessionID, {
      pendingInputId: "lost", input: "PRIVATE_QUEUE", targetTurnId: turnId, queueLength: 1,
    }));
    await cold.runtime.resumeFromStore({ coldRecoveryOwner: true });
    expect(await cold.resumed()).toMatchObject({ recoveredSteerInputCount: 0, recovery: {
      retiredSteerInputCount: 1, acceptedIntents: [], requiresConfirmation: true,
      unconfirmedQueue: [{ inputId: "lost", targetTurnId: turnId, requiresConfirmation: true }],
    } });
    expect(JSON.stringify(await cold.resumed())).not.toContain("PRIVATE_QUEUE");
    expect(cold.store.settleSessionInput).not.toHaveBeenCalled();
    expect(cold.generateText).not.toHaveBeenCalled();
  });

  it("rechecks bulk-only writes and recovers a partially settled batch without replay", async () => {
    const f = fixture([admitted("lost"), admitted("consumed")]);
    f.store.markSessionInputPromoted.mockResolvedValueOnce(undefined);
    await expect(f.runtime.resumeFromStore({ coldRecoveryOwner: true })).rejects.toThrow(/admitted/i);
    expect(await f.resumed()).toBeUndefined();
    await f.runtime.resumeFromStore({ coldRecoveryOwner: true });
    expect(await f.resumed()).toMatchObject({ recovery: {
      acceptedIntents: [{ inputId: "lost" }], reconciledInputCount: 1, executionResumed: false,
    } });
    expect(f.store.settleSessionInput).toHaveBeenCalledTimes(1);
    expect(f.generateText).not.toHaveBeenCalled();
  });

  it("does not drop an event-only queue item when its new admission appears during hydration", async () => {
    const f = fixture();
    await f.eventStore.append(createSessionEvent(SessionEventType.TurnSteerQueued, sessionID, {
      pendingInputId: "late", input: "fresh", targetTurnId: turnId, queueLength: 1,
    }));
    Object.assign(f.store, { getSessionInputById: async () => admitted("late") });
    await f.runtime.resumeFromStore({ coldRecoveryOwner: true });
    expect(f.store.settleSessionInput).not.toHaveBeenCalled();
    expect((await f.runtime.getProjection()).pendingSteerInputs).toMatchObject([{ pendingInputId: "late" }]);
  });

  it.each(["consumed", "unconfirmed"])("reports the actual CAS result for %s", async (id) => {
    const row = admitted(id);
    const f = fixture([row]);
    const lookup = vi.fn<NonNullable<SessionStorePort["getSessionInputById"]>>()
      .mockResolvedValueOnce(row)
      .mockResolvedValue({ ...row, status: "cancelled" });
    Object.assign(f.store, { getSessionInputById: lookup });
    await f.runtime.resumeFromStore({ coldRecoveryOwner: true });
    expect(await f.resumed()).toMatchObject({
      recovery: { acceptedIntents: [], reconciledInputCount: 0 }, recoveredSteerInputCount: 0,
    });
  });

  it("does not announce completion when a conditional write leaves the original admission outstanding", async () => {
    const row = admitted("still-open");
    const f = fixture([row]);
    Object.assign(f.store, { getSessionInputById: async () => row });
    await expect(f.runtime.resumeFromStore({ coldRecoveryOwner: true })).rejects.toThrow(/admitted/i);
    expect(await f.resumed()).toBeUndefined();
  });

  it("does not sweep new input arriving while materializing history", async () => {
    const inputs: SessionInputRecord[] = [];
    const f = fixture(inputs);
    f.store.messages.mockImplementationOnce(async () => {
      inputs.push(admitted("current"));
      await f.runtime.enqueueDeferredInput({ input: "fresh", pendingInputId: "current" });
      return f.messages;
    });
    await f.runtime.resumeFromStore({ coldRecoveryOwner: true });
    expect(f.store.settleSessionInput).not.toHaveBeenCalled();
    expect((await f.runtime.getProjection()).pendingSteerInputs).toMatchObject([{ pendingInputId: "current" }]);
  });

  it("does not retire the same ID if the queue was updated after projection restore", async () => {
    const f = fixture([admitted("shared")]);
    await f.eventStore.append(createSessionEvent(SessionEventType.TurnSteerQueued, sessionID, {
      pendingInputId: "shared", input: "old", targetTurnId: turnId, queueLength: 1,
    }));
    f.store.sessionEntries.mockImplementation(async ({ type }) => {
      if (type === SESSION_ENTRY_EXECUTION_STATE) {
        await f.runtime.enqueueDeferredInput({ input: "new", pendingInputId: "shared" });
      }
      return [];
    });
    await f.runtime.resumeFromStore({ coldRecoveryOwner: true });
    expect(f.store.settleSessionInput).not.toHaveBeenCalled();
    expect((await f.runtime.getProjection()).pendingSteerInputs).toMatchObject([
      { pendingInputId: "shared", input: "new" },
    ]);
  });

  it("does not claim a successful repair for a row already settled before hydration finished", async () => {
    const row = admitted("consumed");
    const f = fixture([row]);
    const getSessionInputById = vi.fn<NonNullable<SessionStorePort["getSessionInputById"]>>(
      async () => ({ ...row, status: "cancelled" }),
    );
    Object.assign(f.store, { getSessionInputById });
    await f.runtime.resumeFromStore({ coldRecoveryOwner: true });
    expect(getSessionInputById).toHaveBeenCalledWith(row.id);
    expect(f.store.markSessionInputPromoted).not.toHaveBeenCalled();
    expect(f.store.settleSessionInput).not.toHaveBeenCalled();
    expect(await f.resumed()).toMatchObject({ recovery: { reconciledInputCount: 0, acceptedIntents: [] } });
  });

  it("rechecks admissions and projection generations after awaiting each settlement", async () => {
    const f = fixture([admitted("first"), admitted("second"), admitted("removed")]);
    for (const id of ["first", "second", "removed"]) {
      await f.eventStore.append(createSessionEvent(SessionEventType.TurnSteerQueued, sessionID, {
        pendingInputId: id, input: "old", targetTurnId: turnId, queueLength: 1,
      }));
    }
    f.store.settleSessionInput.mockImplementationOnce(async () => {
      await f.runtime.enqueueDeferredInput({ input: "replacement", pendingInputId: "first" });
      await f.runtime.enqueueDeferredInput({ input: "new", pendingInputId: "second" });
      await f.eventStore.append(createSessionEvent(SessionEventType.TurnSteerDiscarded, sessionID, {
        pendingInputIds: ["removed"], reason: "user_removed", targetTurnId: turnId,
      }));
    });
    await f.runtime.resumeFromStore({ coldRecoveryOwner: true });
    expect(f.store.settleSessionInput).toHaveBeenCalledTimes(1);
    expect((await f.runtime.getProjection()).pendingSteerInputs).toMatchObject([
      { pendingInputId: "first", input: "replacement" },
      { pendingInputId: "second", input: "new" },
    ]);
    expect((await f.eventStore.getEvents(sessionID)).filter((event) => event.type === SessionEventType.TurnSteerDiscarded))
      .toHaveLength(1);
  });

  it("stops on cancellation during settlement and does not publish or clear the queue", async () => {
    const f = fixture([admitted("partial")]);
    const controller = new AbortController();
    const failure = new Error("owner cancelled");
    await f.eventStore.append(createSessionEvent(SessionEventType.TurnSteerQueued, sessionID, {
      pendingInputId: "partial", input: "old", targetTurnId: turnId, queueLength: 1,
    }));
    f.store.settleSessionInput.mockImplementationOnce(async () => controller.abort(failure));
    await expect(f.runtime.resumeFromStore({
      coldRecoveryOwner: true, abortSignal: controller.signal,
    })).rejects.toBe(failure);
    expect(await f.resumed()).toBeUndefined();
    expect((await f.runtime.getProjection()).pendingSteerInputs).toHaveLength(1);
  });

  it.each([
    { input: "lost", method: "listSessionInputs" },
    { input: "lost", method: "settleSessionInput" },
    { input: "consumed", method: "markSessionInputPromoted" },
  ] as const)("fails before publishing success if $method is unavailable", async ({ input, method }) => {
    const f = fixture([admitted(input)]);
    Reflect.deleteProperty(f.store, method);
    await expect(f.runtime.resumeFromStore({ coldRecoveryOwner: true })).rejects.toThrow(method);
    expect(await f.resumed()).toBeUndefined();
  });

  it("does not publish a successful recovery after a ledger failure", async () => {
    const f = fixture([admitted("lost")]);
    const failure = new Error("ledger unavailable");
    f.store.settleSessionInput.mockRejectedValueOnce(failure);
    await expect(f.runtime.resumeFromStore({ coldRecoveryOwner: true })).rejects.toBe(failure);
    expect(await f.resumed()).toBeUndefined();
    expect(f.generateText).not.toHaveBeenCalled();
  });
});

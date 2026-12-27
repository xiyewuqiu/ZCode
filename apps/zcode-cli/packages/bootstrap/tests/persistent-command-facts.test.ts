import { describe, expect, it, vi } from "vitest";
import type {
  MessageWithParts,
  SessionEntryInfo,
  SessionId,
  SessionInputRecord,
  SessionStorePort,
} from "@zcode/contracts";
import { CommandInbox } from "../src/zcode-protocol-v4/command-inbox.js";
import { PersistentCommandIndex } from "../src/zcode-protocol-v4/persistent-command-index.js";
import {
  loadPersistentCommandFacts,
  savePersistentCommandFact,
  settleCompactCommandInput,
  V4_COMMAND_FACT_SESSION_ENTRY,
} from "../src/zcode-protocol-v4/persistent-command-facts.js";

const sessionId = "session-1" as SessionId;

function storeFixture() {
  const savedEntries: SessionEntryInfo[] = [];
  const messages = [
    {
      info: {
        id: "message-1",
        role: "user",
        anchor: { sourceCommandId: "command-transcript" },
      },
      parts: [],
    },
    {
      info: { id: "message-2", sessionID: sessionId, role: "assistant" },
      parts: [
        {
          type: "timeline",
          id: "part-2", sessionID: sessionId, messageID: "message-2",
          timelineType: "context_compaction", operationId: "compact-2", status: "completed",
          sourceCommandId: "command-timeline-part",
        },
      ],
    },
  ] as unknown as MessageWithParts[];
  const entries = [
    {
      id: "entry-child",
      sessionID: sessionId,
      type: V4_COMMAND_FACT_SESSION_ENTRY,
      time: { created: 1, updated: 1 },
      data: {
        source: "child",
        ack: {
          commandId: "command-child",
          status: "accepted",
          revisionAtDecision: 0,
          result: { type: "forkAssistant", sessionId: "child-1" },
        },
      },
    },
  ] satisfies SessionEntryInfo[];
  const discarded = [
    {
      id: "queue_command-discarded",
      sessionID: sessionId,
      kind: "sendText",
      delivery: "queue",
      payload: {
        text: "lost on restart",
        conversationInputIntent: { sourceCommandId: "command-discarded" },
      },
      admittedSequence: 1,
      status: "discarded",
      statusReason: "session_resumed",
      time: { created: 1, updated: 2 },
    },
    {
      id: "queue_command-admitted-before-restart",
      sessionID: sessionId,
      kind: "sendText",
      delivery: "queue",
      payload: {
        text: "admitted before process death",
        intent: { sourceCommandId: "command-admitted-before-restart" },
      },
      admittedSequence: 2,
      status: "admitted",
      time: { created: 2, updated: 2 },
    },
    {
      id: "queue_command-user-removed",
      sessionID: sessionId,
      kind: "sendText",
      delivery: "queue",
      payload: {
        text: "user removed queue item",
        conversationInputIntent: { sourceCommandId: "command-user-removed" },
      },
      admittedSequence: 3,
      status: "cancelled",
      statusReason: "user_removed",
      time: { created: 3, updated: 4 },
    },
    {
      id: "queue_command-child-start-failed",
      sessionID: sessionId,
      kind: "sendText",
      delivery: "startNow",
      payload: {
        text: "edited child input",
        conversationInputIntent: { sourceCommandId: "command-child-start-failed" },
      },
      admittedSequence: 4,
      status: "failed",
      statusReason: "fault.command.childStartFailed",
      time: { created: 4, updated: 5 },
    },
  ] satisfies SessionInputRecord[];
  const store = {
    messages: vi.fn().mockResolvedValue(messages),
    sessionEntries: vi.fn().mockResolvedValue(entries),
    listSessionInputs: vi.fn().mockResolvedValue(discarded),
    settleSessionInput: vi.fn().mockResolvedValue(undefined),
    saveSessionEntry: vi.fn().mockImplementation(async (entry: SessionEntryInfo) => {
      savedEntries.push(entry);
    }),
  } as unknown as SessionStorePort;
  return { savedEntries, store };
}

function inputFixture() {
  const { store } = storeFixture();
  const commandId = "send-original";
  const key = { sessionId, commandId };
  const intent = { sourceCommandId: commandId, clientId: "client", queueItemId: `queue_${commandId}`, kind: "sendText" };
  const input: SessionInputRecord = {
    id: intent.queueItemId, sessionID: sessionId, kind: intent.kind, delivery: "queue", status: "admitted",
    admittedSequence: 1, time: { created: 1, updated: 1 },
    payload: { text: "edited", sourceCommandType: "sendText", requestIdentity: "original", intent },
  };
  const user = {
    id: "user-1", role: "user", sessionID: sessionId, anchor: { sourceCommandId: commandId },
    metadata: { conversationInputIntent: { ...intent, dispatch: { state: "drained" } } },
  };
  const messages = (...rows: unknown[]) => {
    vi.mocked(store.messages).mockResolvedValue(rows.map((info) => ({ info, parts: [] })) as MessageWithParts[]);
  };
  messages();
  vi.mocked(store.listSessionInputs!).mockResolvedValue([input]);
  vi.mocked(store.sessionEntries!).mockResolvedValue([]);
  return { store, input, intent, user, messages, key };
}

function restart(store: SessionStorePort) {
  const index = new PersistentCommandIndex({
    loadSession: async () => ({ workspacePath: "/repo", facts: await loadPersistentCommandFacts(store, sessionId) }),
  });
  return new CommandInbox({
    getRevision: () => 1, getLogEpoch: () => "epoch",
    lookupTranscriptCommand: (key) => index.lookup("transcript", key),
    lookupTimelineCommand: (key) => index.lookup("timeline", key),
    lookupChildCommand: (key) => index.lookup("child", key),
    lookupDiscardedCommand: (key) => index.lookup("discarded", key),
  });
}

describe("persistent command facts", () => {
  it("重启后区分已准入、已消费和回执未知；重投只查账、不再执行", async () => {
    const { store, input, intent, user, messages, key } = inputFixture();
    const command = { ...key, type: "sendText", clientId: intent.clientId, issuedAt: 1, payload: { text: "original" } };
    const original = await new CommandInbox({ getRevision: () => 1, getLogEpoch: () => "epoch" }).handle(command);
    if (original.kind !== "execute") throw new Error("expected first admission");
    input.payload.requestIdentity = original.requestIdentity;
    original.settle({ status: "accepted" });
    const inbox = restart(store);
    const unknown = { status: "failed", reasonCode: "fault.command.outcomeUnknown", result: { type: "inputDisposition", delivery: "queue" } };
    expect((await inbox.query([key]))[0]?.result).toMatchObject(unknown);
    await expect(inbox.handle(command)).resolves.toMatchObject({ kind: "ack", ack: unknown });
    await expect(inbox.handle({ ...command, payload: { text: "edited" } })).resolves.toMatchObject({
      kind: "ack", ack: { status: "rejected", reasonCode: "proto.commandConflict" },
    });
    // 消息提交和回写 promotion 之间崩溃：只有唯一精确的消费凭据可以补全回执。
    messages(user);
    const result = { type: "inputAccepted", inputId: key.commandId, messageId: user.id, delivery: "queue" };
    for (const reader of [inbox, restart(store)]) {
      await expect(reader.handle({ ...command, issuedAt: 2 })).resolves.toMatchObject({
        kind: "ack", ack: { status: "duplicate", result },
      });
      expect((await reader.query([key]))[0]?.result).toEqual({
        commandId: key.commandId, status: "accepted", result, revisionAtDecision: 0,
      });
    }
    expect(input.status).toBe("admitted");
    expect(store.settleSessionInput).not.toHaveBeenCalled();
    expect(store.saveSessionEntry).not.toHaveBeenCalled();
  });

  it("裸锚点、非用户消息、错误/重复消费目标和准入 ACK 均不能证明已执行", async () => {
    const { store, intent, user, messages, key } = inputFixture();
    const { commandId } = key;
    const ack = { commandId, status: "accepted", revisionAtDecision: 2,
      result: { type: "inputAccepted", inputId: commandId, delivery: "queue" } };
    vi.mocked(store.sessionEntries!).mockResolvedValue([{
      id: "admission", type: V4_COMMAND_FACT_SESSION_ENTRY, sessionID: sessionId,
      data: { source: "timeline", ack }, time: { created: 1, updated: 1 },
    }]);
    for (const rows of [
      [{ ...user, metadata: undefined }], [{ ...user, role: "assistant" }], [{ ...user, synthetic: true }],
      [{ ...user, metadata: { conversationInputIntent: { ...intent, dispatch: { state: "queued" } } } }],
      [{ ...user, metadata: { inputIntent: { ...intent, clientId: "other" } } }],
      [{ ...user, metadata: { ...user.metadata, inputIntent: { ...intent, queueItemId: "other" } } }],
      [user, { ...user, id: "user-2" }],
    ]) {
      messages(...rows);
      const facts = await loadPersistentCommandFacts(store, sessionId);
      expect(facts.transcript).toEqual([]);
      expect(facts.timeline).toEqual([]);
      expect(facts.discarded).toEqual([expect.objectContaining({
        commandId, status: "failed", reasonCode: "fault.command.outcomeUnknown", requestIdentity: "original",
      })]);
    }
  });

  it.each([
    ["failed", "fault.command.outcomeUnknown", "fault.command.outcomeUnknown"],
    ["failed", "compact_terminal_without_marker", "fault.command.outcomeUnknown"],
    ["failed", "execution_failed", "fault.command.executionFailed"],
    ["cancelled", "user_removed", "fault.command.inputCancelled"],
    ["discarded", "session_resumed", "fault.command.inputDiscardedOnRestart"],
  ] as const)("账本已结算 %s/%s，旧用户消息和展示 marker 不能翻成成功", async (status, reason, reasonCode) => {
    const { store, input, user, key } = inputFixture();
    input.status = status;
    input.statusReason = reason;
    vi.mocked(store.messages).mockResolvedValue([{
      info: user, parts: [{ type: "timeline", sourceCommandId: key.commandId }],
    }] as unknown as MessageWithParts[]);
    expect((await restart(store).query([key]))[0]?.result).toMatchObject({ status: "failed", reasonCode });
  });

  it("持久化路径可写不可读、半写回执、相同摘要不同子会话都不能当作空查账或最后写入胜出", async () => {
    const { store } = storeFixture();
    const missing = { ...store };
    delete missing.sessionEntries;
    await expect(loadPersistentCommandFacts(missing, sessionId)).rejects.toThrow("fault.command.queryUnavailable");
    const ledger = { ...store, saveSessionInput: vi.fn() };
    delete ledger.listSessionInputs;
    await expect(loadPersistentCommandFacts(ledger, sessionId)).rejects.toThrow("fault.command.queryUnavailable");
    const [entry] = await store.sessionEntries!({ sessionID: sessionId });
    const data = entry!.data as { ack: Record<string, unknown> };
    for (const other of [
      { ...entry!, id: "v4_command_fact:child:session-1:other" },
      { ...entry!, id: "other", data: { ...data, ack: { ...data.ack, result: { type: "forkAssistant", sessionId: "other" } } } },
    ]) {
      vi.mocked(store.sessionEntries!).mockResolvedValueOnce([entry!, other]);
      await expect(loadPersistentCommandFacts(store, sessionId)).rejects.toThrow("fault.command.queryUnavailable");
    }
  });
  it("同号矛盾账本或单路读错均拒绝准入；修复后重查不残留半份结果", async () => {
    const { store, input, key } = inputFixture();
    const inbox = restart(store);
    const command = { ...key, type: "sendText", clientId: "client", issuedAt: 1, payload: { text: "original" } };
    vi.mocked(store.listSessionInputs!).mockRejectedValueOnce(new Error("interrupted"))
      .mockResolvedValueOnce([input, { ...input, status: "promoted" }]);
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(inbox.handle(command)).resolves.toMatchObject({
        kind: "ack", ack: { status: "failed", reasonCode: "fault.command.queryUnavailable" },
      });
    }
    expect((await inbox.query([key]))[0]?.result).toMatchObject({ reasonCode: "fault.command.outcomeUnknown" });
    expect(store.settleSessionInput).not.toHaveBeenCalled();
  });

  it("只剩进行中的 compact 分片不能当作执行成功或未发生", async () => {
    const { store } = storeFixture();
    const [, marker] = await store.messages({ sessionID: sessionId });
    vi.mocked(store.messages).mockResolvedValue([{
      ...marker!, parts: [{ ...marker!.parts[0]!, status: "retrying" }],
    }] as MessageWithParts[]);
    const key = { sessionId, commandId: "command-timeline-part" };
    expect((await restart(store).query([key]))[0]?.result).toEqual({
      commandId: key.commandId, status: "failed", reasonCode: "fault.command.outcomeUnknown", revisionAtDecision: 0,
    });
  });

  it("loads transcript/timeline/child/discarded by exact sourceCommandId", async () => {
    const { store } = storeFixture();
    const facts = await loadPersistentCommandFacts(store, sessionId);

    expect(facts.transcript).toEqual([
      {
        commandId: "command-transcript",
        status: "accepted",
        revisionAtDecision: 0,
      },
    ]);
    expect(facts.timeline).toEqual([
      {
        commandId: "command-timeline-part",
        status: "accepted",
        revisionAtDecision: 0,
      },
    ]);
    expect(facts.child?.[0]).toMatchObject({
      commandId: "command-child",
      result: { sessionId: "child-1" },
    });
    expect(facts.discarded).toEqual([
      {
        commandId: "command-discarded",
        status: "failed",
        reasonCode: "fault.command.inputDiscardedOnRestart",
        message: "Input was discarded when the CLI restarted; confirm before resending.",
        revisionAtDecision: 0,
        result: { type: "inputDisposition", delivery: "queue" },
      },
      {
        commandId: "command-admitted-before-restart",
        status: "failed",
        reasonCode: "fault.command.outcomeUnknown",
        message: expect.stringContaining("unknown"),
        revisionAtDecision: 0,
        result: { type: "inputDisposition", delivery: "queue" },
      },
      {
        commandId: "command-user-removed",
        status: "failed",
        reasonCode: "fault.command.inputCancelled",
        message: "Input was cancelled before it entered the transcript.",
        revisionAtDecision: 0,
      },
      expect.objectContaining({
        commandId: "command-child-start-failed",
        status: "failed",
        reasonCode: "fault.command.childStartFailed",
      }),
    ]);
    expect(store.settleSessionInput).not.toHaveBeenCalled();
  });

  it("keeps a user-removed input queryable after the in-memory LRU is gone", async () => {
    const { store } = storeFixture();
    const facts = await loadPersistentCommandFacts(store, sessionId);

    expect(facts.discarded).toContainEqual({
      commandId: "command-user-removed",
      status: "failed",
      reasonCode: "fault.command.inputCancelled",
      message: "Input was cancelled before it entered the transcript.",
      revisionAtDecision: 0,
    });
    expect(facts.discarded).toContainEqual(expect.objectContaining({
      commandId: "command-admitted-before-restart",
      reasonCode: "fault.command.outcomeUnknown",
    }));
    expect(store.settleSessionInput).not.toHaveBeenCalled();
  });

  it("cold lookup prefers compact timeline without modifying the admitted input", async () => {
    const { store } = storeFixture();
    const compact = {
      id: "queue_command-timeline-part",
      sessionID: sessionId,
      kind: "compact",
      delivery: "startNow",
      payload: { intent: { sourceCommandId: "command-timeline-part" } },
      admittedSequence: 5,
      status: "admitted",
      time: { created: 1, updated: 1 },
    } satisfies SessionInputRecord;
    const mark = vi.fn().mockResolvedValue(undefined);
    store.markSessionInputPromoted = mark;
    vi.mocked(store.listSessionInputs!).mockResolvedValue([compact]);
    const facts = await loadPersistentCommandFacts(store, sessionId);
    expect(facts.timeline).toContainEqual({
      commandId: "command-timeline-part",
      status: "accepted",
      revisionAtDecision: 0,
    });
    expect(facts.discarded).toEqual([]);
    expect(mark).not.toHaveBeenCalled();
    expect(store.settleSessionInput).not.toHaveBeenCalled();
  });

  it("运行中 compact 只结算原会话原队列项，迟到命令不能 promotion 其他输入", async () => {
    const { store } = storeFixture();
    const id = "queue_original";
    store.getSessionInputById = vi.fn().mockResolvedValue({
      id, sessionID: sessionId, kind: "compact", status: "admitted",
      payload: { intent: { sourceCommandId: "original", queueItemId: id } },
    });
    store.markSessionInputPromoted = vi.fn();
    await settleCompactCommandInput(store, sessionId, id, "command-timeline-part");
    expect(store.messages).not.toHaveBeenCalled();
    expect(store.markSessionInputPromoted).not.toHaveBeenCalled();
    expect(store.settleSessionInput).not.toHaveBeenCalled();
  });

  it("账本内两个来源指向不同命令时不借用任何一方的凭据", async () => {
    const { store } = storeFixture();
    const [input] = await store.listSessionInputs!({ sessionID: sessionId });
    vi.mocked(store.listSessionInputs!).mockResolvedValue([{
      ...input!,
      payload: { ...input!.payload, intent: { sourceCommandId: "other" }, requestIdentity: "original" },
    }]);
    await expect(loadPersistentCommandFacts(store, sessionId)).rejects.toThrow("fault.command.queryUnavailable");
  });

  it("同键的已提交输入补全原回执，不从编辑后的正文推导请求身份", async () => {
    const { store } = storeFixture();
    const commandId = "command-transcript";
    vi.mocked(store.listSessionInputs!).mockResolvedValue([{
      id: `queue_${commandId}`, sessionID: sessionId, kind: "sendText", delivery: "queue",
      payload: {
        text: "edited", sourceCommandType: "sendText", requestIdentity: "original-digest",
        intent: { sourceCommandId: commandId },
      },
      admittedSequence: 1, status: "promoted", time: { created: 1, updated: 2 },
    }]);
    const facts = await loadPersistentCommandFacts(store, sessionId);
    expect(facts.transcript).toEqual([{
      commandId, status: "accepted", revisionAtDecision: 0, requestIdentity: "original-digest",
      result: { type: "inputAccepted", delivery: "queue", inputId: commandId },
    }]);
    expect(facts.discarded).toEqual([]);
  });

  it("旧 noop 回执和 child 结果不被同 id 的裸 marker 覆盖，外会话事实不参与查重", async () => {
    const { store } = storeFixture();
    const [child] = await store.sessionEntries!({ sessionID: sessionId });
    const noop = {
      commandId: "command-timeline-part", status: "noop", reasonCode: "guard.noChange",
      revisionAtDecision: 8,
    };
    vi.mocked(store.sessionEntries!).mockResolvedValue([
      child!,
      { ...child!, id: "noop", data: { source: "timeline", ack: noop } },
      { ...child!, id: "foreign", sessionID: "other" as SessionId,
        data: { source: "child", ack: { ...noop, commandId: "foreign" } } },
    ]);
    const messages = await store.messages({ sessionID: sessionId });
    const marker = messages[1]!;
    vi.mocked(store.messages).mockResolvedValue([
      ...messages,
      { ...marker, parts: [{ ...marker.parts[0]!, sourceCommandId: "command-child" }] },
      { ...marker, info: { ...marker.info, sessionID: "other", anchor: { sourceCommandId: "foreign" } } },
    ] as MessageWithParts[]);
    const facts = await loadPersistentCommandFacts(store, sessionId);
    expect(facts.timeline).toEqual([noop]);
    expect(facts.child).toEqual([expect.objectContaining({
      commandId: "command-child", result: { type: "forkAssistant", sessionId: "child-1" },
    })]);
    expect(facts.transcript?.some((fact) => fact.commandId === "foreign")).toBe(false);
  });

  it("失败原因不能冒充重启丢弃，未决和取消不能升级为成功", async () => {
    const { store } = storeFixture();
    const inputs = await store.listSessionInputs!({ sessionID: sessionId });
    vi.mocked(store.listSessionInputs!).mockResolvedValue([
      { ...inputs[0]!, status: "failed", statusReason: "fault.command.inputDiscardedOnRestart" },
      { ...inputs[1]!, status: "failed", statusReason: "fault.command.outcomeUnknown" },
      { ...inputs[2]!, statusReason: "session_resumed" },
    ]);
    const facts = await loadPersistentCommandFacts(store, sessionId);
    expect(facts.discarded?.map((fact) => [fact.status, fact.reasonCode])).toEqual([
      ["failed", "fault.command.executionFailed"],
      ["failed", "fault.command.outcomeUnknown"],
      ["failed", "fault.command.inputCancelled"],
    ]);
    expect(store.settleSessionInput).not.toHaveBeenCalled();
  });

  it("损坏的持久回执不能当作未发生，查询失败也不补写", async () => {
    const { store } = storeFixture();
    const [child] = await store.sessionEntries!({ sessionID: sessionId });
    vi.mocked(store.sessionEntries!).mockResolvedValue([{
      ...child!, data: { source: "child", ack: { commandId: "command-child", status: "bad" } },
    }]);
    await expect(loadPersistentCommandFacts(store, sessionId)).rejects.toThrow("fault.command.queryUnavailable");
    expect(store.saveSessionEntry).not.toHaveBeenCalled();
  });

  it("同一来源的重复持久事实摘要冲突时拒绝加载，不能让后写覆盖原事实", async () => {
    const { store } = storeFixture();
    const [entry] = await store.sessionEntries!({ sessionID: sessionId });
    const originalData = entry!.data as { ack: unknown };
    vi.mocked(store.sessionEntries!).mockResolvedValue([
      {
        ...entry!,
        data: {
          source: "child",
          ack: originalData.ack,
          metadata: { requestIdentity: "original-request" },
        },
      },
      {
        ...entry!,
        id: "entry-child-conflict",
        data: {
          source: "child",
          ack: {
            commandId: "command-child",
            status: "accepted",
            revisionAtDecision: 1,
          },
          metadata: { requestIdentity: "different-request" },
        },
      },
    ]);

    await expect(loadPersistentCommandFacts(store, sessionId)).rejects.toThrow(
      "fault.command.queryUnavailable",
    );
  });

  it("保存持久事实前校验 ACK，损坏数据不能污染重启查账", async () => {
    const { store } = storeFixture();

    await expect(
      savePersistentCommandFact(store, sessionId, "timeline", {
        commandId: "bad-ack",
        status: "not-a-command-status",
        revisionAtDecision: 0,
      } as never),
    ).rejects.toThrow("fault.command.queryUnavailable");
    expect(store.saveSessionEntry).not.toHaveBeenCalled();
  });

  it("写已提交但回执丢失：同号补交不覆写原 child，异意图与不同目标分别拒绝", async () => {
    const { store, savedEntries } = storeFixture();
    const ack = {
      commandId: "fork-original", status: "accepted" as const, revisionAtDecision: 9, requestIdentity: "original",
      result: { type: "forkAssistant" as const, sessionId: "child-original" },
    };
    vi.mocked(store.sessionEntries!).mockResolvedValue(savedEntries);
    vi.mocked(store.saveSessionEntry!).mockImplementationOnce(async (entry) => {
      savedEntries.push(entry);
      throw new Error("receipt lost");
    });
    await expect(savePersistentCommandFact(store, sessionId, "child", ack)).rejects.toThrow("receipt lost");
    await savePersistentCommandFact(store, sessionId, "child", ack);
    await savePersistentCommandFact(store, sessionId, "child", {
      commandId: ack.commandId, status: "accepted", revisionAtDecision: 0,
    });
    await expect(savePersistentCommandFact(store, sessionId, "child", {
      ...ack, requestIdentity: "other",
    })).rejects.toThrow("proto.commandConflict");
    await expect(savePersistentCommandFact(store, sessionId, "child", {
      ...ack, result: { ...ack.result, sessionId: "child-other" },
    })).rejects.toThrow("fault.command.queryUnavailable");
    expect(store.saveSessionEntry).toHaveBeenCalledTimes(1);
    expect((await loadPersistentCommandFacts(store, sessionId)).child).toEqual([ack]);
  });

  it("同一 commandId 的独立会话不会互相覆盖，摘要不混入 wire ACK", async () => {
    const { store, savedEntries } = storeFixture();
    const ack = { commandId: "shared", status: "accepted" as const, revisionAtDecision: 3 };
    for (const id of [sessionId, "session-2" as SessionId]) {
      await savePersistentCommandFact(store, id, "timeline", { ...ack, requestIdentity: `digest-${id}` });
    }
    expect(new Set(savedEntries.map((entry) => entry.id)).size).toBe(2);
    expect(savedEntries[0]?.data).toEqual({
      source: "timeline", ack, metadata: { requestIdentity: "digest-session-1" },
    });
    vi.mocked(store.sessionEntries!).mockResolvedValue(savedEntries);
    const facts = await loadPersistentCommandFacts(store, sessionId);
    expect(facts.timeline).toContainEqual({ ...ack, requestIdentity: "digest-session-1" });
  });

  it.each(["forkAssistant", "createSelectionSideSession"] as const)(
    "%s 的 child 原子回执只从 metadata 取摘要，不被裸时间线或历史行降级",
    async (type) => {
      const { store } = storeFixture();
      const [entry] = await store.sessionEntries!({ sessionID: sessionId });
      const commandId = "command-transcript";
      const ack = {
        commandId, status: "accepted", revisionAtDecision: 7, result: { type, sessionId: "child-1" },
      };
      const metadata = { forkOrigin: { parentSessionId: sessionId }, requestIdentity: "original" };
      vi.mocked(store.sessionEntries!).mockResolvedValue([
        { ...entry!, data: { source: "child", ack, metadata } },
        { ...entry!, id: "marker", data: { source: "timeline", ack: {
          commandId, status: "accepted", revisionAtDecision: 0,
        } } },
      ]);
      const facts = await loadPersistentCommandFacts(store, sessionId);
      expect(facts.transcript).toEqual([{ ...ack, requestIdentity: "original" }]);
      expect(facts.child).toEqual(facts.transcript);
      expect(store.saveSessionEntry).not.toHaveBeenCalled();
    },
  );

  it("损坏的事实来源或输入关联不能降级为空查账", async () => {
    const { store } = storeFixture();
    const [entry] = await store.sessionEntries!({ sessionID: sessionId });
    vi.mocked(store.sessionEntries!).mockResolvedValueOnce([{ ...entry!, data: { source: "invalid" } }]);
    await expect(loadPersistentCommandFacts(store, sessionId)).rejects.toThrow("fault.command.queryUnavailable");
    const [input] = await store.listSessionInputs!({ sessionID: sessionId });
    vi.mocked(store.listSessionInputs!).mockResolvedValueOnce([{
      ...input!, payload: { text: "history", sourceCommandType: "sendText" },
    }]);
    await expect(loadPersistentCommandFacts(store, sessionId)).rejects.toThrow("fault.command.queryUnavailable");
    expect(store.settleSessionInput).not.toHaveBeenCalled();
  });

  it("写入前拒绝借用其他命令的摘要，写入异常原样上抛，不能报告已持久化", async () => {
    const { store, savedEntries } = storeFixture();
    const ack = { commandId: "fork", status: "accepted" as const, revisionAtDecision: 3 };
    await expect(savePersistentCommandFact(store, sessionId, "child", ack, {
      sourceCommandId: "other", requestIdentity: "other-intent",
    })).rejects.toThrow("proto.commandConflict");
    expect(store.saveSessionEntry).not.toHaveBeenCalled();
    const failure = new Error("commit failed");
    vi.mocked(store.saveSessionEntry!).mockRejectedValueOnce(failure);
    await expect(savePersistentCommandFact(store, sessionId, "child", ack, {
      sourceCommandId: ack.commandId, requestIdentity: "original",
    })).rejects.toBe(failure);
    expect(savedEntries).toEqual([]);
  });

  it("compact 只认原会话原消息的 marker；结算能力缺失或写入失败不能静默成功", async () => {
    const { store } = storeFixture();
    const commandId = "command-timeline-part";
    const id = `queue_${commandId}`;
    store.getSessionInputById = vi.fn().mockResolvedValue({
      id, sessionID: sessionId, kind: "compact", status: "admitted",
      payload: { intent: { sourceCommandId: commandId, queueItemId: id } },
    });
    const settle = () => settleCompactCommandInput(store, sessionId, id, commandId);
    await expect(settle()).rejects.toThrow("fault.command.persistentFactStoreUnavailable");
    const failure = new Error("promotion failed");
    store.markSessionInputPromoted = vi.fn().mockRejectedValueOnce(failure);
    await expect(settle()).rejects.toBe(failure);
    expect(store.settleSessionInput).not.toHaveBeenCalled();
    const [, marker] = await store.messages({ sessionID: sessionId });
    vi.mocked(store.messages).mockResolvedValueOnce([{
      ...marker!, parts: [{ ...marker!.parts[0]!, messageID: "other" }],
    }] as MessageWithParts[]);
    await settle();
    expect(store.markSessionInputPromoted).toHaveBeenCalledTimes(1);
    expect(store.settleSessionInput).toHaveBeenCalledWith({
      id, sessionID: sessionId, status: "failed", reason: "fault.command.outcomeUnknown",
    });
  });

  it("compact 半写或多目标不按最后一条 marker 晋升，也不重发", async () => {
    const { store } = storeFixture();
    const commandId = "command-timeline-part";
    const id = `queue_${commandId}`;
    const input = {
      id, sessionID: sessionId, kind: "compact", delivery: "queue", status: "admitted",
      payload: { text: "/compact", intent: { sourceCommandId: commandId, queueItemId: id } },
      admittedSequence: 1, time: { created: 1, updated: 1 },
    } satisfies SessionInputRecord;
    store.getSessionInputById = vi.fn().mockResolvedValue(input);
    store.markSessionInputPromoted = vi.fn();
    vi.mocked(store.listSessionInputs!).mockResolvedValue([input]);
    const [, marker] = await store.messages({ sessionID: sessionId });
    const part = marker!.parts[0]!;
    for (const parts of [
      [{ ...part, timelineType: "goal_verification" }],
      [{ ...part, operationId: "" }],
      [{ ...part, status: "started" }],
      [part, { ...part, id: "other", operationId: "other" }],
    ]) {
      vi.mocked(store.messages).mockResolvedValue([{ ...marker!, parts }] as MessageWithParts[]);
      const facts = await loadPersistentCommandFacts(store, sessionId);
      expect(facts.timeline).toEqual([]);
      expect(facts.discarded).toEqual([expect.objectContaining({ commandId, reasonCode: "fault.command.outcomeUnknown" })]);
      await settleCompactCommandInput(store, sessionId, id, commandId);
    }
    expect(store.markSessionInputPromoted).not.toHaveBeenCalled();
    expect(store.settleSessionInput).toHaveBeenCalledTimes(4);
    expect(store.settleSessionInput).toHaveBeenCalledWith({
      id, sessionID: sessionId, status: "failed", reason: "fault.command.outcomeUnknown",
    });
  });

  it("saves deterministic child/timeline entries for restart lookup", async () => {
    const { savedEntries, store } = storeFixture();
    await savePersistentCommandFact(
      store,
      sessionId,
      "child",
      {
        commandId: "command-fork",
        status: "accepted",
        revisionAtDecision: 0,
        result: { type: "forkAssistant", sessionId: "child-2" },
      },
      {
        parentSessionId: sessionId,
        sourceCommandId: "command-fork",
        forkTarget: {
          productTurnId: "product-1",
          transcriptTurnId: "runtime-1",
          orderedMessageIds: ["user-1", "assistant-1"],
          boundaryMessageId: "assistant-1",
        },
      },
    );

    expect(savedEntries[0]).toMatchObject({
      id: "v4_command_fact:child:session-1:command-fork",
      sessionID: sessionId,
      type: V4_COMMAND_FACT_SESSION_ENTRY,
      data: {
        source: "child",
        ack: {
          commandId: "command-fork",
          result: { sessionId: "child-2" },
        },
        metadata: {
          parentSessionId: sessionId,
          sourceCommandId: "command-fork",
          forkTarget: expect.objectContaining({ boundaryMessageId: "assistant-1" }),
        },
      },
    });
  });
});

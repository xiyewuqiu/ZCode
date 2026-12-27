import { describe, expect, it, vi } from "vitest";
import type { SessionId, SessionInputRecord, SessionStorePort } from "@zcode/contracts";
import { lookupGlobalCreateSessionCommand } from "../src/zcode-protocol-v4/create-session-command-fact.js";
import { ConversationV4Gateway } from "../src/zcode-protocol-v4/v4-gateway.js";

const sessionId = "session-created-first" as SessionId;

function record(status: SessionInputRecord["status"]): SessionInputRecord {
  return {
    id: "queue_create-command",
    sessionID: sessionId,
    kind: "sendText",
    delivery: "queue",
    payload: {
      text: "first input",
      sourceCommandType: "createSession",
      conversationInputIntent: { sourceCommandId: "create-command" },
    },
    admittedSequence: 0,
    status,
    time: { created: 1, updated: 1 },
  };
}

describe("global createSession command fact", () => {
  it("promoted firstInput 在 ACK 丢失/重启后返回第一次创建的 session", async () => {
    const store = {
      getSessionInputById: vi.fn().mockResolvedValue(record("promoted")),
    } as unknown as SessionStorePort;

    await expect(lookupGlobalCreateSessionCommand(store, "create-command")).resolves.toEqual({
      commandId: "create-command",
      status: "accepted",
      revisionAtDecision: 0,
      result: { type: "createSession", sessionId, input: { delivery: "queue", inputId: "create-command" } },
    });
    expect(store.getSessionInputById).toHaveBeenCalledWith("queue_create-command");
  });

  it("仅 admitted 的 firstInput 保持未决，不改写账本或创建第二个 session", async () => {
    const settleSessionInput = vi.fn().mockResolvedValue(undefined);
    const store = {
      getSessionInputById: vi.fn().mockResolvedValue(record("admitted")),
      messages: vi.fn().mockResolvedValue([]),
      settleSessionInput,
    } as unknown as SessionStorePort;

    await expect(lookupGlobalCreateSessionCommand(store, "create-command")).resolves.toMatchObject({
      commandId: "create-command",
      status: "failed",
      reasonCode: "fault.command.outcomeUnknown",
      result: { type: "inputDisposition", delivery: "queue" },
    });
    expect(settleSessionInput).not.toHaveBeenCalled();
  });

  it("首发已 promotion 后按原摘要、投递和消息恢复，不再读取或修补历史", async () => {
    const input = record("promoted");
    input.payload.requestIdentity = "original";
    input.promotedMessageID = "first-row" as NonNullable<SessionInputRecord["promotedMessageID"]>;
    const store = {
      getSessionInputById: vi.fn().mockResolvedValue(input), messages: vi.fn(),
    } as unknown as SessionStorePort;
    await expect(lookupGlobalCreateSessionCommand(store, "create-command")).resolves.toMatchObject({
      status: "accepted", requestIdentity: "original",
      result: {
        type: "createSession", sessionId,
        input: { delivery: "queue", inputId: "create-command", messageId: "first-row" },
      },
    });
    expect(store.messages).not.toHaveBeenCalled();
  });

  it("首发 promotion 之前已经落盘的同会话用户锚点优先于未决，不凭别的会话或同文猜测", async () => {
    const input = record("admitted");
    input.payload.requestIdentity = "original";
    input.payload.conversationInputIntent = {
      sourceCommandId: "create-command", clientId: "creator", queueItemId: input.id, kind: "sendText",
    };
    const user = {
      id: "message-1", sessionID: sessionId, role: "user", anchor: { sourceCommandId: "create-command" },
      metadata: { inputIntent: input.payload.conversationInputIntent },
    };
    const messages = vi.fn()
      .mockResolvedValueOnce([
        { info: { ...user, sessionID: "other" }, parts: [] },
        { info: { ...user, anchor: undefined }, parts: [] },
        { info: { ...user, metadata: { inputIntent: { clientId: "other" } } }, parts: [] },
      ])
      .mockResolvedValueOnce([{ info: user, parts: [] }]);
    const store = {
      getSessionInputById: vi.fn().mockResolvedValue(input), messages,
      settleSessionInput: vi.fn(), markSessionInputPromoted: vi.fn(),
    } as unknown as SessionStorePort;
    await expect(lookupGlobalCreateSessionCommand(store, "create-command")).resolves.toMatchObject({
      status: "failed", reasonCode: "fault.command.outcomeUnknown", requestIdentity: "original",
    });
    await expect(lookupGlobalCreateSessionCommand(store, "create-command")).resolves.toMatchObject({
      status: "accepted", requestIdentity: "original",
      result: { type: "createSession", sessionId, input: { messageId: user.id } },
    });
    expect(messages).toHaveBeenCalledWith({ sessionID: sessionId, contentProfile: "index" });
    expect(store.settleSessionInput).not.toHaveBeenCalled();
    expect(store.markSessionInputPromoted).not.toHaveBeenCalled();
  });

  it("首发不能靠非真实用户、空消息号、客户端或双 intent 矛盾的历史冒领成功", async () => {
    const input = record("admitted");
    const intent = { sourceCommandId: "create-command", clientId: "creator", queueItemId: input.id, kind: input.kind };
    input.payload.conversationInputIntent = intent;
    const metadata = {
      conversationInputIntent: { ...intent, dispatch: { state: "drained" } },
      inputIntent: intent, inputClientId: intent.clientId,
    };
    const anchor = { sourceCommandId: intent.sourceCommandId, origin: "realUser" };
    const user = { id: "first", sessionID: sessionId, role: "user", anchor, metadata };
    const messages = vi.fn();
    const store = { getSessionInputById: async () => input, messages } as unknown as SessionStorePort;
    for (const info of [
      { ...user, id: " " },
      { ...user, anchor: { ...anchor, origin: "synthetic" } },
      { ...user, semantics: { origin: "background_notification" } },
      { ...user, metadata: { ...metadata, inputClientId: "someone-else" } },
      { ...user, metadata: { ...metadata, inputIntent: { ...intent, kind: "compact" } } },
    ]) {
      messages.mockResolvedValueOnce([{ info, parts: [] }]);
      await expect(lookupGlobalCreateSessionCommand(store, intent.sourceCommandId)).resolves.toMatchObject({
        status: "failed", reasonCode: "fault.command.outcomeUnknown",
      });
    }
    messages.mockResolvedValue([{ info: user, parts: [] }]);
    input.payload.intent = { ...intent, kind: "compact" };
    expect((await lookupGlobalCreateSessionCommand(store, intent.sourceCommandId))?.reasonCode)
      .toBe("fault.command.outcomeUnknown");
    input.payload.intent = intent;
    await expect(lookupGlobalCreateSessionCommand(store, intent.sourceCommandId)).resolves.toMatchObject({
      status: "accepted", result: { type: "createSession", sessionId, input: { messageId: user.id } },
    });
  });

  it("重启后由 Inbox 区分无记录、未决、冲突和原创建结果，全程不二次创建", async () => {
    const key = { commandId: "create-command", sessionId: null };
    const payload = { workspaceId: "/repo", firstInput: { text: "first input" } };
    const command = { ...key, type: "createSession", clientId: "creator", issuedAt: 1, payload };
    const input = record("admitted");
    const original = new ConversationV4Gateway({
      sessionExists: () => false, emitWireFrame: () => {},
      executeCommand: async (_envelope, admission) => {
        input.payload.requestIdentity = admission?.requestIdentity;
        return { type: "createSession", sessionId };
      },
    });
    await expect(original.handleCommand(command)).resolves.toMatchObject({ status: "accepted" });
    original.dispose();

    const store = {
      getSessionInputById: vi.fn().mockResolvedValueOnce(null).mockResolvedValue(input),
      messages: vi.fn().mockResolvedValue([]),
    } as unknown as SessionStorePort;
    const executeCommand = vi.fn(async () => undefined);
    const restarted = new ConversationV4Gateway({
      sessionExists: () => false, emitWireFrame: () => {}, executeCommand,
      lookupTranscriptCommand: ({ commandId }) => lookupGlobalCreateSessionCommand(store, commandId),
    });
    const query = async () => (await restarted.queryCommands({ commands: [key] })).results[0]?.result;
    expect(await query()).toBe("unknown");
    const pending = await query();
    expect(pending).toMatchObject({ status: "failed", reasonCode: "fault.command.outcomeUnknown" });
    await expect(restarted.handleCommand(command)).resolves.toEqual(pending);
    await expect(restarted.handleCommand({
      ...command, payload: { ...payload, firstInput: { text: "replaced" } },
    })).resolves.toMatchObject({ status: "rejected", reasonCode: "proto.commandConflict" });
    input.status = "promoted";
    const retry = await restarted.handleCommand({
      ...command, issuedAt: 2, payload: { ...payload, additionalDirectories: ["/repo/new"] },
    });
    expect(retry).toMatchObject({ status: "duplicate", result: { type: "createSession", sessionId } });
    expect(retry).not.toHaveProperty("requestIdentity");
    expect(await query()).toEqual({ ...retry, status: "accepted" });
    expect(executeCommand).not.toHaveBeenCalled();
    restarted.dispose();
  });

  it("已失败且结果未知的首发不能靠历史锚点翻成成功或重发", async () => {
    const input = record("failed");
    input.statusReason = "fault.command.outcomeUnknown";
    const intent = { sourceCommandId: "create-command", clientId: "creator", queueItemId: input.id, kind: input.kind };
    input.payload.conversationInputIntent = intent;
    const store = {
      getSessionInputById: vi.fn().mockResolvedValue(input),
      messages: vi.fn().mockResolvedValue([{
        info: {
          id: "old-row", sessionID: sessionId, role: "user", anchor: { sourceCommandId: intent.sourceCommandId },
          metadata: { inputIntent: intent },
        }, parts: [],
      }]),
    } as unknown as SessionStorePort;
    await expect(lookupGlobalCreateSessionCommand(store, intent.sourceCommandId)).resolves.toMatchObject({
      status: "failed", reasonCode: "fault.command.outcomeUnknown",
    });
    expect(store.messages).not.toHaveBeenCalled();
  });

  it("损坏的首发凭据不能当作无记录重新创建，同号并发异意图立即拒绝", async () => {
    const input = record("promoted");
    input.payload.conversationInputIntent = { sourceCommandId: "other-command" };
    const loading = Promise.withResolvers<SessionInputRecord>();
    const store = { getSessionInputById: vi.fn(() => loading.promise) } as unknown as SessionStorePort;
    const executeCommand = vi.fn(async () => undefined);
    const gateway = new ConversationV4Gateway({
      sessionExists: () => false, emitWireFrame: () => {}, executeCommand,
      lookupTranscriptCommand: ({ commandId }) => lookupGlobalCreateSessionCommand(store, commandId),
    });
    const command = {
      commandId: "create-command", sessionId: null, type: "createSession", clientId: "creator", issuedAt: 1,
      payload: { workspaceId: "/repo", firstInput: { text: "first" } },
    };
    const first = gateway.handleCommand(command);
    const retry = gateway.handleCommand(command);
    const conflict = await gateway.handleCommand({ ...command, clientId: "other" });
    loading.resolve(input);
    expect(conflict).toMatchObject({ status: "rejected", reasonCode: "proto.commandConflict" });
    const failed = await first;
    expect(failed).toMatchObject({ status: "failed", reasonCode: "fault.command.queryUnavailable" });
    await expect(retry).resolves.toEqual(failed);
    expect(store.getSessionInputById).toHaveBeenCalledTimes(1);
    expect(executeCommand).not.toHaveBeenCalled();
    gateway.dispose();
  });

  it("普通 sendText 的同名 ledger 不能冒充 global createSession fact", async () => {
    const ordinary = record("promoted");
    ordinary.payload.sourceCommandType = "sendText";
    const store = {
      getSessionInputById: vi.fn().mockResolvedValue(ordinary),
    } as unknown as SessionStorePort;
    await expect(lookupGlobalCreateSessionCommand(store, "create-command")).resolves.toBeNull();
  });
});

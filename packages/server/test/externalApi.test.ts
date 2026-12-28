import { PassThrough } from "node:stream";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EXTERNAL_API_CAPABILITIES,
  EXTERNAL_API_ERROR_CODES,
  EXTERNAL_API_METHODS,
  EXTERNAL_API_SUPPORTED_CAPABILITIES,
  externalApiHelloMessageSchema,
  externalApiMessageSchema,
  externalApiSessionsStopParamsSchema,
  negotiateExternalApiHello,
  type ExternalApiError,
  type ExternalApiEvent,
  type ExternalApiEventsSubscribeResult,
  type ExternalApiHelloMessage,
  type ZCodeSessionEvent,
} from "@zcode/shared";
import { V4_WIRE_PROTOCOL_VERSION, type CommandAck, type CommandEnvelope, type CommandPayloadMap } from "@zcode/shared/zcode-protocol-v4";
import type { ZCodeAgentV4ConnectionContext } from "@zcode/services";
import {
  createExternalApiConnectionRegistry,
  createExternalApiHttpServer,
  createExternalApiServiceHandlers,
  createExternalApiStdioServer,
  createExternalApiSubscriptionManager,
  dispatchExternalApiRequest,
  establishExternalApiConnection,
  ExternalApiRequestError,
  type ExternalApiEventSink,
  type ExternalApiHttpServer,
  type ExternalApiServicePort,
  type ExternalApiStdioServer,
  type ExternalApiSubscriptionFrame,
} from "../src/external-api/index.js";

const WORKSPACE = resolve("/tmp/external-api-workspace");

const sampleSessionInfo = {
  sessionId: "sess_1",
  workspace: { workspacePath: WORKSPACE, workspaceKey: WORKSPACE },
  sessionKind: "interactive",
  title: "Demo session",
  mode: "build",
  status: "idle",
  createdAt: 10,
  updatedAt: 20,
};

const sampleSnapshot = {
  protocol: { name: "ZCode Protocol", version: 1 },
  session: sampleSessionInfo,
  settings: {},
  projection: {
    sessionId: "sess_1",
    status: "waiting",
    mode: "build",
    turnCount: 2,
    totalTokenCount: 30,
    contextUsed: 100,
    contextWindow: 1000,
    pendingPermissions: [
      {
        requestId: "perm_1",
        toolCallId: "tool_1",
        toolName: "Bash",
        reason: "run command",
        riskLevel: "high",
        options: [
          {
            optionId: "allow_once",
            kind: "allowOnce",
            name: "Allow once",
            response: { decision: "allow" },
          },
        ],
        requestedAt: 1,
      },
    ],
    activeToolCalls: [],
    backgroundJobs: [],
  },
  runtime: { eventSeq: 3, stateRevision: 5, activeTurnId: "turn_1" },
  messages: [],
};

const sampleEvent = {
  eventId: "evt_1",
  sessionId: "sess_1",
  turnId: "turn_1",
  seq: 3,
  timestamp: 123,
  type: "turn.started",
  // 真正的 turn.started 要求轮号和正文；不能让缺字段的夹具掩盖执行 ID 投影错误。
  payload: { turnNumber: 1, input: "hello" },
} satisfies ZCodeSessionEvent;

function externalBinding({ clientId, type, sessionId, payload }: CommandEnvelope): NonNullable<CommandAck["externalBinding"]> {
  return {
    clientId, sessionId, type,
    ...(type === "stop" ? { expectedForegroundExecutionId: (payload as CommandPayloadMap["stop"]).expectedForegroundExecutionId } : {}),
    ...(type === "resolveInteraction" ? { interactionId: (payload as CommandPayloadMap["resolveInteraction"]).interactionId } : {}),
  };
}

function createFakeService() {
  const listSessions = vi.fn(async () => [sampleSessionInfo]);
  const readSession = vi.fn(async () => sampleSnapshot);
  const readSessionEvents = vi.fn<ExternalApiServicePort["readSessionEvents"]>(async () => [sampleEvent]);
  const sendConversationCommandV4 = vi.fn<ExternalApiServicePort["sendConversationCommandV4"]>(
    async ({ envelope }): Promise<CommandAck> => {
      const { commandId } = envelope;
      if (envelope.type === "resolveInteraction") {
        const { answer } = envelope.payload as CommandPayloadMap["resolveInteraction"];
        return {
          commandId, status: "accepted", revisionAtDecision: 7, externalBinding: externalBinding(envelope),
          result: { type: "resolveInteraction", resolvedBy: { clientId: envelope.clientId, optionId: answer.optionId } },
        };
      }
      // 文本准入必须有匹配的 inputAccepted；普通控制命令不携带这份回执。
      return {
        commandId, status: "accepted", revisionAtDecision: 7, externalBinding: externalBinding(envelope),
        ...(envelope.type === "sendText" ? {
          result: { type: "inputAccepted", delivery: "queue", inputId: commandId } as const,
        } : {}),
      };
    },
  );
  return {
    service: {
      listSessions,
      readSession,
      readSessionEvents,
      sendConversationCommandV4,
    } as unknown as ExternalApiServicePort,
    mocks: { listSessions, readSession, readSessionEvents, sendConversationCommandV4 },
  };
}

function createHandlers(overrides: Parameters<typeof createExternalApiServiceHandlers>[0] = {} as never) {
  const fake = createFakeService();
  const handlers = createExternalApiServiceHandlers({
    service: fake.service,
    allowedWorkspaces: [WORKSPACE],
    serverVersion: "9.9.9",
    now: () => 555,
    createCommandId: () => "cmd-fixed",
    ...overrides,
  });
  return { handlers, ...fake };
}

function helloMessage(overrides: Partial<ExternalApiHelloMessage> = {}): ExternalApiHelloMessage {
  return externalApiHelloMessageSchema.parse({
    type: "external-hello",
    protocolVersion: 1,
    clientId: "client-a",
    clientVersion: "1.2.3",
    capabilities: Object.values(EXTERNAL_API_CAPABILITIES),
    ...overrides,
  });
}

function errorFrom(value: unknown): ExternalApiError {
  const message = value as { type?: string; error?: ExternalApiError };
  expect(message.type).toBe("external-error");
  expect(message.error).toBeDefined();
  return message.error!;
}

function createLineReader(stream: PassThrough) {
  let buffer = "";
  const queued: unknown[] = [];
  const waiters: Array<(value: unknown) => void> = [];
  stream.on("data", (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    while (true) {
      const index = buffer.indexOf("\n");
      if (index === -1) break;
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      const value = JSON.parse(line) as unknown;
      const waiter = waiters.shift();
      if (waiter) waiter(value);
      else queued.push(value);
    }
  });
  return {
    next(timeoutMs = 2000): Promise<unknown> {
      const existing = queued.shift();
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise((resolveLine, rejectLine) => {
        const timer = setTimeout(
          () => rejectLine(new Error("timed out waiting for stdio output line")),
          timeoutMs,
        );
        waiters.push((value) => {
          clearTimeout(timer);
          resolveLine(value);
        });
      });
    },
  };
}

describe("external API hello negotiation", () => {
  it("negotiates supported capabilities and ignores unknown ones without crashing", () => {
    const result = negotiateExternalApiHello(
      helloMessage({
        protocolVersion: 2,
        capabilities: ["sessions.read", "future.capability", "sessions.read"],
      }),
      { serverVersion: "9.9.9", connectionId: "conn_1" },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.ack.protocolVersion).toBe(2);
    expect(result.ack.connectionId).toBe("conn_1");
    expect(result.ack.capabilities).toEqual([...EXTERNAL_API_SUPPORTED_CAPABILITIES].sort());
    expect(result.ack.enabledCapabilities).toEqual(["sessions.read"]);
    expect(result.ack.unsupportedCapabilities).toEqual(["future.capability"]);
  });

  it("downgrades only on overlap and never enables the atomic sessions.write group on v1", async () => {
    const { handlers, createScope } = scopedFixture();
    const result = establishExternalApiConnection(
      helloMessage({ protocolVersion: 2, minProtocolVersion: 1, capabilities: ["sessions.write", "input.write"] }),
      { handlers, serverVersion: "9.9.9", connectionId: "conn_down", maxProtocolVersion: 1 },
    );
    if (!result.ok) throw new Error(result.error.code);
    expect(result.ack).toMatchObject({ protocolVersion: 1, enabledCapabilities: ["input.write"], unsupportedCapabilities: ["sessions.write"] });
    expect(result.ack.capabilities).not.toContain("sessions.write");
    // 嵌入端陈旧的 enabled 快照也不能绕过已协商版本，且必须先于参数校验拒绝。
    const stale = { ...result.connection, enabledCapabilities: ["sessions.write", "input.write"] };
    for (const connection of [result.connection, stale]) {
      for (const method of ["sessions/create", "sessions/stop", "sessions/compact"]) {
        const response = await dispatchExternalApiRequest(connection, { type: "external-request", id: method, method }, handlers);
        expect(errorFrom(response)).toMatchObject({ code: "capability_unavailable", details: { requiredCapability: "sessions.write", minProtocolVersion: 2 } });
      }
    }
    expect(createScope).not.toHaveBeenCalled();
  });

  it("returns structured incompatible_protocol when version ranges do not overlap", () => {
    const tooNew = negotiateExternalApiHello(
      helloMessage({ protocolVersion: 3, minProtocolVersion: 3 }),
      { serverVersion: "9.9.9", connectionId: "conn_new" },
    );
    expect(tooNew.ok).toBe(false);
    if (tooNew.ok) return;
    expect(tooNew.error.code).toBe(EXTERNAL_API_ERROR_CODES.incompatibleProtocol);
    expect(tooNew.error.details).toMatchObject({
      reason: "client_too_new",
      clientProtocolVersion: 3,
      clientMinProtocolVersion: 3,
      serverMinProtocolVersion: 1,
      serverMaxProtocolVersion: 2,
    });

    const tooOld = negotiateExternalApiHello(
      helloMessage({ protocolVersion: 1, minProtocolVersion: 1 }),
      {
        serverVersion: "9.9.9",
        connectionId: "conn_old",
        minProtocolVersion: 2,
        maxProtocolVersion: 2,
      },
    );
    expect(tooOld.ok).toBe(false);
    if (tooOld.ok) return;
    expect(tooOld.error.code).toBe(EXTERNAL_API_ERROR_CODES.incompatibleProtocol);
    expect(tooOld.error.details).toMatchObject({ reason: "client_too_old" });
  });

  it("rejects invalid version range as invalid_request", () => {
    const result = negotiateExternalApiHello(
      helloMessage({ protocolVersion: 1, minProtocolVersion: 2 }),
      { serverVersion: "9.9.9", connectionId: "conn_bad" },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe(EXTERNAL_API_ERROR_CODES.invalidRequest);
  });

  it("enables no optional capabilities when client declares none", () => {
    const result = negotiateExternalApiHello(
      helloMessage({ capabilities: undefined }),
      { serverVersion: "9.9.9", connectionId: "conn_min" },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.ack.enabledCapabilities).toEqual([]);
  });
});

describe("external API shared dispatcher and service handlers", () => {
  it("routes server/info with no capability and enforces frozen capabilities", async () => {
    const { handlers } = createHandlers();
    const established = establishExternalApiConnection(
      helloMessage({ capabilities: ["sessions.read"] }),
      { serverVersion: "9.9.9", connectionId: "conn_frozen" },
    );
    expect(established.ok).toBe(true);
    if (!established.ok) return;

    const info = await dispatchExternalApiRequest(
      established.connection,
      { type: "external-request", id: 1, method: EXTERNAL_API_METHODS.serverInfo, params: {} },
      handlers,
    );
    expect(info).toMatchObject({
      type: "external-response",
      id: 1,
      result: { serverVersion: "9.9.9", protocolVersion: 1, connectionId: "conn_frozen" },
    });

    const blocked = await dispatchExternalApiRequest(
      established.connection,
      {
        type: "external-request",
        id: 2,
        method: EXTERNAL_API_METHODS.inputSend,
        params: { workspace: { workspacePath: WORKSPACE }, sessionId: "sess_1", text: "hi" },
      },
      handlers,
    );
    expect(errorFrom(blocked).code).toBe(EXTERNAL_API_ERROR_CODES.capabilityUnavailable);
    expect(errorFrom(blocked).details).toMatchObject({
      requiredCapability: EXTERNAL_API_CAPABILITIES.inputWrite,
    });
  });

  it("delegates sessions/read, events/read, input/send, and approvals/respond to the existing service", async () => {
    const { fake, base, handlers } = scopedFixture();
    const established = establishExternalApiConnection(helloMessage(), {
      handlers,
      serverVersion: "9.9.9",
      connectionId: "conn_all",
    });
    expect(established.ok).toBe(true);
    if (!established.ok) return;
    const connection = established.connection;

    const list = await dispatchExternalApiRequest(
      connection,
      {
        type: "external-request",
        id: 1,
        method: EXTERNAL_API_METHODS.sessionsList,
        params: { workspace: { workspacePath: WORKSPACE }, limit: 5 },
      },
      handlers,
    );
    expect(list).toMatchObject({
      type: "external-response",
      result: { sessions: [{ sessionId: "sess_1", title: "Demo session", status: "idle" }] },
    });
    // 无筛选与定向列表都只能读取已有 runtime，不能为摘要冷启动 Agent。
    expect(base.mocks.listSessions).toHaveBeenCalledWith({
      workspacePath: WORKSPACE, limit: 5, runtimePolicy: "existing-only",
    });

    const selected = (sessionIds: string[]) => dispatchExternalApiRequest(connection, {
      type: "external-request", id: "list", method: EXTERNAL_API_METHODS.sessionsList,
      params: { workspace: { workspacePath: WORKSPACE }, sessionIds },
    }, handlers);
    // 修复原因（2026-12-27）：只验无筛选列表，发现不了原键被 trim 或同项目的其他会话混入响应。
    for (const id of [" sess_1", "sess_1 ", "sess\0_1"]) {
      expect(errorFrom(await selected([id])).code).toBe("invalid_request");
    }
    expect(await selected([])).toMatchObject({ type: "external-response", result: { sessions: [] } });
    expect(base.mocks.listSessions).toHaveBeenCalledOnce();
    expect(await selected(["sess_1"])).toMatchObject({ result: { sessions: [{ sessionId: "sess_1" }] } });
    expect(base.mocks.listSessions).toHaveBeenLastCalledWith({
      workspacePath: WORKSPACE, sessionIds: ["sess_1"], runtimePolicy: "existing-only",
    });
    for (const sessions of [
      [sampleSessionInfo, { ...sampleSessionInfo, sessionId: "sess_2" }],
      [sampleSessionInfo, sampleSessionInfo],
      [{ ...sampleSessionInfo, workspace: { ...sampleSessionInfo.workspace, workspaceKey: "other" } }],
    ]) {
      base.mocks.listSessions.mockResolvedValueOnce(sessions);
      expect(errorFrom(await selected(["sess_1"])).code).toBe("invalid_response");
    }

    // 修复原因（2026-12-27）：历史响应键没有请求长度上限，但仍须合法；不得用同一长键发起筛选。
    const historicalId = "s".repeat(257);
    const unfiltered = () => dispatchExternalApiRequest(connection, {
      type: "external-request", id: "history", method: EXTERNAL_API_METHODS.sessionsList,
      params: { workspace: { workspacePath: WORKSPACE } },
    }, handlers);
    base.mocks.listSessions.mockResolvedValueOnce([{ ...sampleSessionInfo, sessionId: historicalId }]);
    expect(await unfiltered()).toMatchObject({ result: { sessions: [{ sessionId: historicalId }] } });
    base.mocks.listSessions.mockResolvedValueOnce([{ ...sampleSessionInfo, sessionId: " sess_1" }]);
    expect(errorFrom(await unfiltered()).code).toBe("invalid_response");
    expect(errorFrom(await selected([historicalId])).code).toBe("invalid_request");

    const read = await dispatchExternalApiRequest(
      connection,
      {
        type: "external-request",
        id: 2,
        method: EXTERNAL_API_METHODS.sessionsRead,
        params: { workspace: { workspacePath: WORKSPACE }, sessionId: "sess_1" },
      },
      handlers,
    );
    expect(read).toMatchObject({
      type: "external-response",
      result: {
        session: { sessionId: "sess_1" },
        projection: {
          pendingApprovals: [
            {
              interactionId: "perm_1",
              toolCallId: "tool_1",
              options: [{ optionId: "allow_once", kind: "allowOnce", name: "Allow once" }],
            },
          ],
        },
      },
    });

    const events = await dispatchExternalApiRequest(
      connection,
      {
        type: "external-request",
        id: 3,
        method: EXTERNAL_API_METHODS.eventsRead,
        params: { workspace: { workspacePath: WORKSPACE }, sessionId: "sess_1", afterSeq: 2 },
      },
      handlers,
    );
    expect(events).toMatchObject({
      type: "external-response",
      result: { events: [{ eventId: "evt_1", seq: 3, type: "turn.started", turnId: "turn_1" }] },
    });

    const send = await dispatchExternalApiRequest(
      connection,
      {
        type: "external-request",
        id: 4,
        method: EXTERNAL_API_METHODS.inputSend,
        params: {
          workspace: { workspacePath: WORKSPACE },
          sessionId: "sess_1",
          text: "hello",
          requestedDelivery: "queue",
        },
      },
      handlers,
    );
    expect(send).toMatchObject({
      type: "external-response",
      result: { sessionId: "sess_1", inputId: "cmd-fixed", status: "accepted" },
    });
    expect(fake.mocks.sendConversationCommandV4).toHaveBeenCalledWith(
      expect.objectContaining({
        workspacePath: WORKSPACE,
        envelope: expect.objectContaining({
          commandId: "cmd-fixed",
          clientId: "external:client-a",
          sessionId: "sess_1",
          type: "sendText",
          payload: { text: "hello", requestedDelivery: "queue" },
          issuedAt: 555,
        }),
      }),
    );

    const approval = await dispatchExternalApiRequest(
      connection,
      {
        type: "external-request",
        id: 5,
        method: EXTERNAL_API_METHODS.approvalsRespond,
        params: {
          workspace: { workspacePath: WORKSPACE },
          sessionId: "sess_1",
          interactionId: "perm_1",
          answer: { optionId: "allow_once" },
        },
      },
      handlers,
    );
    expect(approval).toMatchObject({
      type: "external-response",
      result: { sessionId: "sess_1", interactionId: "perm_1", status: "accepted" },
    });
    expect(fake.mocks.listSessions).toHaveBeenLastCalledWith({
      workspacePath: WORKSPACE, sessionIds: ["sess_1"], runtimePolicy: "existing-only",
    });
    expect(fake.mocks.readSession).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: "sess_1", runtimePolicy: "existing-only",
    }));
    expect(fake.mocks.sendConversationCommandV4).toHaveBeenLastCalledWith(
      expect.objectContaining({
        envelope: expect.objectContaining({
          commandId: "cmd-fixed",
          clientId: "external:client-a",
          sessionId: "sess_1",
          type: "resolveInteraction",
          payload: { interactionId: "perm_1", answer: { optionId: "allow_once" } },
        }),
      }),
    );
  });

  it("maps session lifecycle writes to v4 commands and keeps close/fork unexposed", async () => {
    const sendConversationCommandV4 = vi.fn(
      async (params: { envelope: CommandEnvelope }) => {
        const binding = externalBinding(params.envelope);
        if (params.envelope.type === "createSession") {
          return {
            externalBinding: binding,
            commandId: params.envelope.commandId,
            status: "accepted",
            revisionAtDecision: 3,
            result: {
              type: "createSession",
              sessionId: "sess_new",
              input: { delivery: "startNow", inputId: params.envelope.commandId },
            },
          };
        }
        return {
          externalBinding: binding,
          commandId: params.envelope.commandId,
          status: "accepted",
          revisionAtDecision: 8,
        };
      },
    );
    const { options, scoped } = scopedFixture();
    scoped.sendConversationCommandV4 = sendConversationCommandV4 as unknown as ExternalApiServicePort["sendConversationCommandV4"];
    const handlers = createExternalApiServiceHandlers({
      ...options,
      allowedWorkspaces: [WORKSPACE, {
        workspacePath: WORKSPACE,
        workspaceIdentity: "remote:ssh:box",
        remoteSessionId: "bound-connection",
      }],
      serverVersion: "9.9.9",
      now: () => 555,
      createCommandId: () => "cmd-fixed",
    });

    // 未声明 sessions.write 的旧客户端不启用新能力。
    const legacy = establishExternalApiConnection(
      helloMessage({ capabilities: ["sessions.read"] }),
      { handlers, serverVersion: "9.9.9", connectionId: "conn_legacy" },
    );
    expect(legacy.ok).toBe(true);
    if (!legacy.ok) return;
    const blockedCreate = await dispatchExternalApiRequest(
      legacy.connection,
      {
        type: "external-request",
        id: 1,
        method: EXTERNAL_API_METHODS.sessionsCreate,
        params: { workspace: { workspacePath: WORKSPACE } },
      },
      handlers,
    );
    expect(errorFrom(blockedCreate)).toMatchObject({
      code: EXTERNAL_API_ERROR_CODES.capabilityUnavailable,
      details: { requiredCapability: EXTERNAL_API_CAPABILITIES.sessionsWrite },
    });

    const established = establishExternalApiConnection(
      helloMessage({ protocolVersion: 2, capabilities: ["sessions.write", "input.write"] }),
      { handlers, serverVersion: "9.9.9", connectionId: "conn_lifecycle" },
    );
    expect(established.ok).toBe(true);
    if (!established.ok) return;
    const connection = established.connection;

    const created = await dispatchExternalApiRequest(
      connection,
      {
        type: "external-request",
        id: 2,
        method: EXTERNAL_API_METHODS.sessionsCreate,
        params: {
          workspace: { workspacePath: WORKSPACE, workspaceIdentity: "remote:ssh:box", remoteSessionId: "bound-connection" },
          sessionId: "sess_new",
          firstInput: { text: "hello" },
          commandId: "cmd-create",
        },
      },
      handlers,
    );
    expect(created).toMatchObject({
      type: "external-response",
      result: {
        sessionId: "sess_new",
        inputId: "cmd-create",
        status: "accepted",
      },
    });
    expect(sendConversationCommandV4).toHaveBeenLastCalledWith(
      expect.objectContaining({
        workspacePath: WORKSPACE,
        workspaceIdentity: "remote:ssh:box",
        remoteSessionId: "bound-connection",
        envelope: expect.objectContaining({
          commandId: "cmd-create",
          clientId: "external:client-a",
          sessionId: null,
          type: "createSession",
          payload: {
            workspaceId: "remote:ssh:box",
            sessionId: "sess_new",
            firstInput: { text: "hello" },
          },
          issuedAt: 555,
        }),
      }),
    );

    const stopped = await dispatchExternalApiRequest(
      connection,
      {
        type: "external-request",
        id: 3,
        method: EXTERNAL_API_METHODS.sessionsStop,
        params: {
          workspace: { workspacePath: WORKSPACE },
          sessionId: "sess_1",
          expectedForegroundExecutionId: "exec_1",
        },
      },
      handlers,
    );
    expect(stopped).toMatchObject({
      type: "external-response",
      result: { sessionId: "sess_1", status: "accepted" },
    });
    expect(scoped.listSessions).toHaveBeenLastCalledWith({
      workspacePath: WORKSPACE, sessionIds: ["sess_1"], runtimePolicy: "existing-only",
    });
    expect(sendConversationCommandV4).toHaveBeenLastCalledWith(
      expect.objectContaining({
        envelope: expect.objectContaining({
          commandId: "cmd-fixed",
          clientId: "external:client-a",
          sessionId: "sess_1",
          type: "stop",
          payload: { expectedForegroundExecutionId: "exec_1" },
          issuedAt: 555,
        }),
      }),
    );

    const compacted = await dispatchExternalApiRequest(
      connection,
      {
        type: "external-request",
        id: 4,
        method: EXTERNAL_API_METHODS.sessionsCompact,
        params: { workspace: { workspacePath: WORKSPACE }, sessionId: "sess_1" },
      },
      handlers,
    );
    expect(compacted).toMatchObject({
      type: "external-response",
      result: { sessionId: "sess_1", status: "accepted" },
    });
    expect(sendConversationCommandV4).toHaveBeenLastCalledWith(
      expect.objectContaining({
        envelope: expect.objectContaining({
          commandId: "cmd-fixed",
          clientId: "external:client-a",
          sessionId: "sess_1",
          type: "compact",
          payload: {},
        }),
      }),
    );

    // 参数严格校验：多余字段拒绝，不静默剥落后执行部分语义。
    const invalidCreate = await dispatchExternalApiRequest(
      connection,
      {
        type: "external-request",
        id: 5,
        method: EXTERNAL_API_METHODS.sessionsCreate,
        params: { workspace: { workspacePath: WORKSPACE }, config: { mode: "yolo" } },
      },
      handlers,
    );
    expect(errorFrom(invalidCreate).code).toBe(EXTERNAL_API_ERROR_CODES.invalidRequest);

    // 无法安全映射的命令明确不做：未知方法返回 method_not_found。
    for (const method of ["sessions/close", "sessions/fork"]) {
      const missing = await dispatchExternalApiRequest(
        connection,
        { type: "external-request", id: method, method },
        handlers,
      );
      expect(errorFrom(missing).code).toBe(EXTERNAL_API_ERROR_CODES.methodNotFound);
    }
  });

  it("rejects forbidden workspaces, invalid params, unknown methods, and maps handler failures", async () => {
    const { handlers } = createHandlers();
    const established = establishExternalApiConnection(helloMessage(), {
      handlers,
      serverVersion: "9.9.9",
      connectionId: "conn_err",
    });
    expect(established.ok).toBe(true);
    if (!established.ok) return;
    const connection = established.connection;

    const forbidden = await dispatchExternalApiRequest(
      connection,
      {
        type: "external-request",
        id: 1,
        method: EXTERNAL_API_METHODS.sessionsList,
        params: { workspace: { workspacePath: "/tmp/other-workspace" } },
      },
      handlers,
    );
    expect(errorFrom(forbidden).code).toBe(EXTERNAL_API_ERROR_CODES.workspaceForbidden);

    const invalid = await dispatchExternalApiRequest(
      connection,
      {
        type: "external-request",
        id: 2,
        method: EXTERNAL_API_METHODS.sessionsList,
        params: { workspace: { workspacePath: WORKSPACE }, unexpected: true },
      },
      handlers,
    );
    expect(errorFrom(invalid).code).toBe(EXTERNAL_API_ERROR_CODES.invalidRequest);

    const unknownMethod = await dispatchExternalApiRequest(
      connection,
      { type: "external-request", id: 3, method: "sessions/delete" },
      handlers,
    );
    expect(errorFrom(unknownMethod).code).toBe(EXTERNAL_API_ERROR_CODES.methodNotFound);

    const internal = vi.fn();
    for (const method of ["constructor", "__proto__", "toString", "v4/command", "session/resume", "ensureSessionReady"]) {
      const blocked = await dispatchExternalApiRequest(
        connection,
        { type: "external-request", id: 4, method },
        { ...handlers, "v4/command": { handle: internal } },
      );
      expect(errorFrom(blocked).code).toBe("method_not_found");
    }
    expect(internal).not.toHaveBeenCalled();
    const failureHandlers = {
      "server/info": {
        handle: () => {
          throw ExternalApiRequestError.invalidRequest("bad input", { field: "x" });
        },
      },
      "sessions/list": {
        requiredCapability: "sessions.read",
        handle: () => {
          throw new Error("boom");
        },
      },
      "sessions/read": {
        requiredCapability: "sessions.read",
        resultSchema: externalApiHelloMessageSchema,
        handle: () => ({ ok: true }),
      },
    };
    const requestError = await dispatchExternalApiRequest(
      connection,
      { type: "external-request", id: 4, method: "server/info" },
      failureHandlers,
    );
    expect(errorFrom(requestError)).toMatchObject({
      code: EXTERNAL_API_ERROR_CODES.invalidRequest,
      message: "bad input",
      details: { field: "x" },
    });
    const handlerError = await dispatchExternalApiRequest(
      connection,
      { type: "external-request", id: 5, method: "sessions/list" },
      failureHandlers,
    );
    expect(errorFrom(handlerError)).toMatchObject({ code: EXTERNAL_API_ERROR_CODES.handlerFailed });
    const invalidResult = await dispatchExternalApiRequest(
      connection,
      { type: "external-request", id: 6, method: "sessions/read" },
      failureHandlers,
    );
    expect(errorFrom(invalidResult).code).toBe(EXTERNAL_API_ERROR_CODES.invalidResponse);
  });

  it("expires HTTP connection records by absolute TTL", () => {
    let current = 1000;
    const registry = createExternalApiConnectionRegistry({ ttlMs: 500, now: () => current });
    const established = establishExternalApiConnection(helloMessage(), {
      serverVersion: "9.9.9",
      connectionId: "conn_ttl",
      now: () => current,
    });
    expect(established.ok).toBe(true);
    if (!established.ok) return;
    registry.register(established.connection);
    expect(registry.get("conn_ttl").connection?.connectionId).toBe("conn_ttl");
    current = 1501;
    expect(registry.get("conn_ttl").expired).toBe(true);
    expect(registry.get("conn_ttl").connection).toBeUndefined();
  });
});

async function postJson(
  url: string,
  token: string | undefined,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: JSON.parse(text) as unknown };
}

function scopedFixture() {
  const fake = createFakeService();
  const dispose = vi.fn(async () => {});
  const detach = vi.fn();
  let notify: ((wire: unknown) => void) | undefined;
  let lifecycle: ((event: unknown) => void) | undefined;
  const snapshot = {
    protocolVersion: 1, logEpoch: "log-1", sessionId: "sess_1", seq: 39, revision: 17,
    queue: { autoDrain: false, pauseReason: "stopped", items: [{
      queueItemId: "q1", clientId: "private-client", sourceCommandId: "input-1", kind: "sendText",
      text: "next", admittedAt: 100, delivery: { requested: "auto", admitted: "queue" },
      order: { admissionSeq: 1 }, steer: { state: "notRequested" }, dispatch: { state: "queued" },
    }] },
    pendingInteractions: [
      { interactionId: "perm_1", kind: "permission", anchorRowId: null, createdAt: 1,
        payload: { kind: "permission", toolName: "Bash", toolCallId: "tool_1", summary: "run command",
          detail: "private-detail", options: [{ optionId: "allow_once", kind: "allowOnce", label: "Allow once" }] } },
      { interactionId: "question", kind: "userInput", anchorRowId: null, createdAt: 2,
        payload: { kind: "userInput", prompt: "Name?", freeText: true, input: "private-input" } },
      { interactionId: "sensitive", kind: "userInput", anchorRowId: null, createdAt: 3,
        payload: { kind: "userInput", prompt: "private-prompt", freeText: true, sensitive: true } },
    ],
  };
  const route = { topic: "conversation/sess_1", subscriptionId: "owner-sub" };
  const subscribeResult = { ack: { subscriptionId: route.subscriptionId, mode: "snapshot", logEpoch: "log-1" } };
  // 独立驱动 ACK 与首帧，既能模拟 Host 在 ACK 前冲刷，也能模拟 ACK 后才收到初始快照。
  const emitInitial = (subscriptionId = route.subscriptionId, initial = snapshot) => {
    const owner = { ...route, subscriptionId };
    notify?.({
      ...owner, wireVersion: V4_WIRE_PROTOCOL_VERSION, kind: "complete", deliveryKind: "initial",
      logicalFrameId: "initial", logicalFrameOrdinal: 1,
      frame: { ...owner, fromSeq: 0, toSeq: initial.seq, sentAt: 1, payload: { kind: "snapshot", snapshot: initial } },
    });
  };
  let connectionId = "";
  const scoped = {
    ...fake.service,
    helloConversationV4: vi.fn(async () => ({
      kind: "hello", protocolVersion: V4_WIRE_PROTOCOL_VERSION, connectionId,
      clientMode: "web-remote-replayable", deliveryProfile: "replayable", serverTime: 1,
      capabilities: { nativeDialogs: false, localTerminal: false, binaryFrames: false, compression: "none" }, auth: {},
    })),
    initializeConversationV4: vi.fn(async () => {}),
    subscribeConversationV4: vi.fn(async () => {
      emitInitial();
      return subscribeResult;
    }),
    unsubscribeConversationV4: vi.fn(),
    setConnectionFlowStateV4: vi.fn(),
    getWorkspaceRuntimeIdentity: vi.fn(async () => ({ identity: "runtime-1", generation: 1, workspaceKey: WORKSPACE })),
    onAgentRuntimeLifecycle: () => ({ dispose: vi.fn() }),
    onDynamicSessionLifecycle: () => (listener: typeof lifecycle) => {
      lifecycle = listener;
      return { dispose: () => { lifecycle = undefined; } };
    },
    onDynamicConversationFrame: () => (listener: typeof notify) => {
      notify = listener;
      return { dispose: () => { notify = undefined; detach(); } };
    },
    queryConversationCommandsV4: vi.fn<NonNullable<ExternalApiServicePort["queryConversationCommandsV4"]>>(async () => ({
      results: [{ key: { sessionId: "sess_1", commandId: "lost" }, result: "unknown" as const }],
    })),
  };
  const createScope = vi.fn((context: ZCodeAgentV4ConnectionContext) => {
    connectionId = context.connectionId;
    return { service: scoped, dispose };
  });
  const base = createFakeService();
  const options = {
    service: { ...scoped, ...base.service } as unknown as ExternalApiServicePort,
    allowedWorkspaces: [WORKSPACE], now: () => 555, createCommandId: () => "cmd-fixed",
    createScope: createScope as unknown as NonNullable<Parameters<typeof createExternalApiServiceHandlers>[0]["createScope"]>,
  };
  const handlers = createExternalApiServiceHandlers(options);
  return { handlers, options, base, fake, scoped, snapshot, createScope, dispose, detach, emitInitial, subscribeResult,
    interrupt: () => lifecycle?.({ sessionId: "sess_1", state: "stopping", generation: 1 }),
    notify: (id: string) => notify?.({ topic: "conversation/sess_1", subscriptionId: id }) };
}

describe("HTTP session write ownership", () => {
  const command = (commandId: string, sessionId = "sess_1") => ({
    workspacePath: WORKSPACE,
    envelope: {
      type: "renameSession" as const, clientId: "external:client-a", commandId, sessionId,
      issuedAt: 1, payload: { title: "updated" },
    },
  });

  it("binds writes to the registered HTTP lifetime, not a disposable observer or clientId", async () => {
    const { createZCodeAgentConnectionScope } = await import("@zcode/services/node");
    const { openExternalApiScope } = await import("../src/external-api/connections.js");
    const { scoped, fake } = scopedFixture();
    const agent = scoped as unknown as Parameters<typeof createZCodeAgentConnectionScope>[0];
    const registry = createExternalApiConnectionRegistry();
    const register = (connectionId: string) => {
      const result = establishExternalApiConnection(helloMessage(), { serverVersion: "1", connectionId });
      if (!result.ok) throw new Error(result.error.code);
      registry.register(result.connection);
      return registry.get(connectionId).connection!;
    };
    const open = (connection: ReturnType<typeof register>) => openExternalApiScope(
      (context, lifetime) => createZCodeAgentConnectionScope(agent, context, agent, lifetime), connection,
    );
    const first = register("first");
    const writer = await open(first);
    const observer = await open(register("second"));
    try {
      await writer.service.sendConversationCommandV4(command("one"));
      await writer.dispose();
      // 修复原因（2026-12-27）：若同一握手先写第二次，重新抢到的 lease 会掩盖临时 scope 误放权。
      await expect(observer.service.sendConversationCommandV4(command("between-scopes")))
        .rejects.toThrow(/^fault\.sessionResident\.readonly$/);
      expect(fake.mocks.sendConversationCommandV4).toHaveBeenCalledOnce();
      const next = await open(first);
      await next.service.sendConversationCommandV4(command("two"));
      await observer.service.queryConversationCommandsV4({
        workspacePath: WORKSPACE, commands: [{ sessionId: "sess_1", commandId: "one" }],
      });
      await expect(observer.service.sendConversationCommandV4(command("blocked")))
        .rejects.toThrow("fault.sessionResident.readonly");
      expect(fake.mocks.sendConversationCommandV4).toHaveBeenCalledTimes(2);
      registry.delete("first");
      await expect(next.service.sendConversationCommandV4(command("expired")))
        .rejects.toThrow("fault.connection.closed");
      await observer.service.sendConversationCommandV4(command("admitted"));
      expect(fake.mocks.sendConversationCommandV4.mock.calls.map(([{ envelope }]) => envelope.commandId))
        .toEqual(["one", "two", "admitted"]);
      await next.dispose();
    } finally {
      registry.dispose();
      await Promise.all([writer.dispose(), observer.dispose()]);
    }
  });

  it("fences a wrapped relay against Web before ACK, drains a disconnected writer and allows retry", async () => {
    const { createZCodeAgentConnectionScope } = await import("@zcode/services/node");
    const fake = createFakeService();
    const agent = fake.service as unknown as Parameters<typeof createZCodeAgentConnectionScope>[0];
    const relay = createZCodeAgentConnectionScope(new Proxy(agent, {}), {
      connectionId: "relay", clientMode: "desktop-continuous", role: "trusted-host-relay",
    }, agent);
    const web = createZCodeAgentConnectionScope(agent, {
      connectionId: "web", clientMode: "web-remote-replayable",
    }, agent);
    const hello = await web.service.helloConversationV4();
    await web.service.initializeConversationV4({
      kind: "clientHello", protocolVersion: hello.protocolVersion, clientId: "external:client-a", appVersion: "1",
    });
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof fake.mocks.sendConversationCommandV4>>>();
    fake.mocks.sendConversationCommandV4.mockReturnValueOnce(pending.promise);
    await expect(relay.service.purgeSessionData!({} as never)).rejects.toThrow("fault.sessionResident.readonly");
    await expect(relay.service.releaseSessionsUnderDirectory!({ directory: WORKSPACE }))
      .rejects.toThrow("fault.sessionResident.readonly");
    const write = relay.service.sendConversationCommandV4(command("pending"));
    await expect(web.service.sendConversationCommandV4(command("race"))).rejects.toThrow("fault.sessionResident.readonly");
    await web.service.sendConversationCommandV4(command("other", "sess_2"));
    await relay.dispose();
    await expect(web.service.sendConversationCommandV4(command("draining"))).rejects.toThrow("fault.sessionResident.readonly");
    // 修复原因（2026-12-27）：Agent 已接收的调用照常结算，但 write 结算时复核 scope，不能把迟到 ACK 交给旧连接。
    const originalAck = { commandId: "pending", status: "accepted", revisionAtDecision: 1 } satisfies CommandAck;
    expect(fake.mocks.sendConversationCommandV4.mock.calls[0]?.[0].envelope).toEqual(command("pending").envelope);
    pending.resolve({ ...originalAck });
    await Promise.all([
      expect(fake.mocks.sendConversationCommandV4.mock.results[0]?.value).resolves.toStrictEqual(originalAck),
      expect(write).rejects.toThrow(/^fault\.connection\.closed$/),
    ]);
    fake.mocks.sendConversationCommandV4.mockRejectedValueOnce(new Error("rejected before send"));
    await expect(web.service.sendConversationCommandV4(command("failed"))).rejects.toThrow("rejected before send");
    const replacement = createZCodeAgentConnectionScope(agent, {
      connectionId: "relay", clientMode: "desktop-continuous", role: "trusted-host-relay",
    }, agent);
    await expect(replacement.service.sendConversationCommandV4(command("reconnected"))).resolves.toStrictEqual({
      commandId: "reconnected", status: "accepted", revisionAtDecision: 7,
      externalBinding: { clientId: "external:client-a", sessionId: "sess_1", type: "renameSession" },
    });
    await relay.dispose();
    await expect(web.service.sendConversationCommandV4(command("stale"))).rejects.toThrow("fault.sessionResident.readonly");
    expect(fake.mocks.sendConversationCommandV4.mock.calls.map(([{ envelope }]) => envelope.commandId))
      .toEqual(["pending", "other", "failed", "reconnected"]);
    await Promise.all([web.dispose(), replacement.dispose()]);
  });
});

describe("external API scoped owner", () => {
  function connect(handlers: ReturnType<typeof createExternalApiServiceHandlers>, capabilities: string[]) {
    const result = establishExternalApiConnection(helloMessage({ protocolVersion: 2, capabilities }), { serverVersion: "1", handlers });
    if (!result.ok) throw new Error(result.error.code);
    const call = (method: string, params = {}, eventSink?: ExternalApiEventSink) =>
      dispatchExternalApiRequest(result.connection, {
        type: "external-request", id: method, method,
        params: { workspace: { workspacePath: WORKSPACE }, sessionId: "sess_1", ...params },
      }, handlers, { eventSink });
    return { call, ack: result.ack };
  }

  it("rejects untargeted stops and non-canonical command keys before opening a Host scope", async () => {
    const { handlers, createScope, fake } = scopedFixture();
    const { call } = connect(handlers, ["sessions.write", "commands.read", "input.write", "queue.write"]);
    const stop = { commandId: "stop-1", expectedForegroundExecutionId: "exec-1" };
    for (const expectedForegroundExecutionId of [undefined, null, "", " ", " exec-1", "exec-1 ", "exec\0-1", "x".repeat(257)]) {
      expect(errorFrom(await call("sessions/stop", { ...stop, expectedForegroundExecutionId })).code).toBe("invalid_request");
    }
    expect(errorFrom(await call("sessions/stop", {})).code).toBe("invalid_request");
    expect(errorFrom(await call("sessions/stop", { ...stop, sessionId: " sess_1" })).code).toBe("invalid_request");
    expect(errorFrom(await call("sessions/stop", { ...stop, commandId: "stop-1 " })).code).toBe("invalid_request");
    expect(errorFrom(await call("commands/read", { commandId: " stop-1" })).code).toBe("invalid_request");
    expect(errorFrom(await call("input/send", { inputId: "input-1 ", text: "one" })).code).toBe("invalid_request");
    expect(errorFrom(await call("queue/delete", { commandId: " delete", queueItemId: "q", baseRevision: 1 })).code)
      .toBe("invalid_request");
    expect(createScope).not.toHaveBeenCalled();
    expect(fake.mocks.sendConversationCommandV4).not.toHaveBeenCalled();
  });

  it("keeps the observed foreground target after stop deduplication eviction and never retargets a lost ACK", async () => {
    const { handlers, scoped, fake } = scopedFixture();
    const { call } = connect(handlers, ["events.read", "sessions.write", "commands.read"]);
    const { sendConversationCommandV4: send, readSessionEvents } = fake.mocks;
    const foregroundExecutionId = "exec-first";
    const observed = { ...sampleEvent, payload: { ...sampleEvent.payload, foregroundExecutionId } };
    readSessionEvents.mockResolvedValueOnce([observed]);
    expect(await call("events/read", { afterSeq: 2 })).toMatchObject({
      result: { events: [{ type: "turn.started", turnId: "turn_1", payload: { foregroundExecutionId } }] },
    });
    const stop = { commandId: "lost", expectedForegroundExecutionId: foregroundExecutionId };
    send.mockRejectedValueOnce(new Error("ACK lost"));
    expect(errorFrom(await call("sessions/stop", stop))).toMatchObject({
      code: "command_outcome_unknown", details: { sessionId: "sess_1", commandId: "lost" },
    });
    expect(await call("commands/read", { commandId: "lost" })).toMatchObject({ result: { status: "unknown" } });
    expect(send).toHaveBeenCalledOnce();
    // 模拟原命令已离开 CLI 去重窗口，新一轮在前台。外部重投只能带原 ID，不能再取当前目标。
    const stale = { status: "noop", reasonCode: "guard.stopTargetChanged" } as const;
    send.mockResolvedValueOnce({ commandId: "lost", revisionAtDecision: 8, ...stale });
    expect(await call("sessions/stop", stop)).toMatchObject({ result: stale });
    expect(errorFrom(await call("sessions/stop", { commandId: "lost" })).code).toBe("invalid_request");
    expect(send).toHaveBeenCalledTimes(2);
    for (const [{ envelope }] of send.mock.calls) {
      expect(envelope).toMatchObject({ type: "stop", sessionId: "sess_1", commandId: "lost" });
      expect(envelope.payload).toEqual({ expectedForegroundExecutionId: foregroundExecutionId });
    }
    expect(scoped.subscribeConversationV4).toHaveBeenCalledOnce();
    expect(readSessionEvents).toHaveBeenCalledOnce();
  });

  it("distinguishes unsettled command facts from confirmed input failure without retry", async () => {
    const { handlers, scoped, fake } = scopedFixture();
    const { call } = connect(handlers, ["input.write", "commands.read"]);
    const send = fake.mocks.sendConversationCommandV4;
    for (const reasonCode of ["fault.command.outcomeUnknown", "fault.command.queryUnavailable", "fault.command.inputDiscardedOnRestart"]) {
      const key = { sessionId: "sess_1", commandId: reasonCode };
      const ack: CommandAck = { commandId: key.commandId, status: "failed", revisionAtDecision: 1, reasonCode,
        result: { type: "inputDisposition", delivery: "queue" } };
      send.mockResolvedValueOnce(ack);
      scoped.queryConversationCommandsV4.mockResolvedValueOnce({ results: [{ key, result: ack }] });
      const write = await call("input/send", { inputId: key.commandId, text: "one" });
      const read = await call("commands/read", key);
      if (reasonCode === "fault.command.inputDiscardedOnRestart") {
        for (const response of [write, read]) expect(response).toMatchObject({ result: { status: "failed", reasonCode } });
      } else {
        expect(errorFrom(write)).toMatchObject({ code: "command_outcome_unknown", details: key });
        expect(read).toMatchObject({ result: { commandId: key.commandId, status: "unknown" } });
      }
    }
    expect(send).toHaveBeenCalledTimes(3);
    expect(scoped.queryConversationCommandsV4).toHaveBeenCalledTimes(3);
  });

  it("does not advertise a denied workspace or require observation ports for queue commands", async () => {
    const { options, fake } = scopedFixture();
    const denied = connect(createExternalApiServiceHandlers({ ...options, allowedWorkspaces: [] }), ["input.write", "events.read"]);
    expect(denied.ack.capabilities).toEqual([]);
    expect(errorFrom(await denied.call("input/send", { text: "blocked" })).code).toBe("capability_unavailable");
    const restricted = { ...createExternalApiServiceHandlers({
      ...options, service: { ...options.service, onDynamicConversationFrame: undefined },
    }) };
    const capabilities = ["queue.write", "queue.read", "approvals.respond", "interactions.respond"];
    const commandOnly = connect(restricted, capabilities);
    expect(commandOnly.ack.enabledCapabilities).toEqual(["queue.write"]);
    const remove = { baseRevision: 2, commandId: "drop", queueItemId: "q" };
    expect(await commandOnly.call("queue/delete", remove)).toMatchObject({ result: { status: "accepted" } });
    // 修复原因（2026-12-27）：握手冻结能力上限，不准在撤掉组内另一方法后继续执行部分写入。
    delete restricted["queue/sendNow"];
    expect(errorFrom(await commandOnly.call("queue/delete", { ...remove, commandId: "blocked" })).code)
      .toBe("capability_unavailable");
    expect(connect(restricted, capabilities).ack.enabledCapabilities).toEqual([]);
    expect(fake.mocks.sendConversationCommandV4).toHaveBeenCalledOnce();
  });

  it("maps legacy approval IDs only to the exact current V4 option", async () => {
    const { handlers, fake, snapshot } = scopedFixture();
    const { call } = connect(handlers, ["approvals.respond", "interactions.read"]);
    const options = snapshot.pendingInteractions[0]!.payload.options!;
    const option = options[0]!;
    const respond = (optionId: string) => call("approvals/respond", { interactionId: "perm_1", answer: { optionId } });
    for (const [legacy, current] of [["allow_once", "allowOnce"], ["allow_project", "allowAlways"]] as const) {
      Object.assign(option, { optionId: current, kind: current });
      expect(await respond(legacy)).toMatchObject({ result: { status: "accepted" } });
      expect(fake.mocks.sendConversationCommandV4).toHaveBeenLastCalledWith(expect.objectContaining({
        envelope: expect.objectContaining({ payload: { interactionId: "perm_1", answer: { optionId: current } } }),
      }));
      // 修复原因（2026-12-27）：同一决定同时出现旧、新 ID，或只有 ID 相同而种类不同，均不能替用户选第一项。
      options.push({ ...option, optionId: legacy });
      expect(await call("interactions/read")).toMatchObject({ result: { interactions: [{ interactionId: "question" }] } });
      for (const id of [legacy, current]) expect(errorFrom(await respond(id)).code).toBe("invalid_request");
      options.pop();
      option.kind = current === "allowOnce" ? "allowAlways" : "allowOnce";
      expect(errorFrom(await respond(legacy)).code).toBe("invalid_request");
    }
    Object.assign(option, { optionId: "allowSession", kind: "allowAlways" });
    expect(errorFrom(await respond("allow_project")).code).toBe("invalid_request");
    expect(fake.mocks.sendConversationCommandV4).toHaveBeenCalledTimes(2);
  });

  it("keeps mode changes, ambiguous options and plan approval outside ordinary answers", async () => {
    const { handlers, fake, snapshot } = scopedFixture();
    const { call } = connect(handlers, ["sessions.read", "interactions.read", "interactions.respond", "approvals.respond"]);
    const permission = sampleSnapshot.projection.pendingPermissions[0]!;
    const mode = { ...permission.options[0]!, optionId: "allowAndSwitchGuarded" };
    fake.mocks.readSession.mockResolvedValueOnce({ ...sampleSnapshot, projection: {
      ...sampleSnapshot.projection, pendingPermissions: [
        { ...permission, options: [...permission.options, mode] }, { ...permission, requestId: "mode-only", options: [mode] },
      ],
    } });
    const read = await call("sessions/read");
    expect(read).toMatchObject({ result: { projection: { pendingApprovals: [{ interactionId: "perm_1", options: [{ optionId: "allow_once" }] }] } } });
    // 修复原因（2026-12-27）：敏感项先过滤再查重，会把同号权限伪装成唯一可应答的交互。
    const sensitive = snapshot.pendingInteractions[2]!;
    sensitive.interactionId = "perm_1";
    expect(await call("interactions/read")).toMatchObject({ result: { interactions: [{ interactionId: "question" }] } });
    expect(errorFrom(await call("approvals/respond", {
      interactionId: "perm_1", answer: { optionId: "allow_once" },
    })).code).toBe("invalid_request");
    sensitive.interactionId = "sensitive";
    Object.assign(snapshot.pendingInteractions[1]!.payload, { schema: { interaction: "plan_approval" }, toolName: "ExitPlanMode" });
    const approval = snapshot.pendingInteractions[0]!.payload.options!;
    approval.push({ ...approval[0]!, label: "Another decision" });
    expect(await call("interactions/read")).toEqual({
      type: "external-response", id: "interactions/read", result: { sessionId: "sess_1", interactions: [] },
    });
    expect(errorFrom(await call("interactions/respond", { interactionId: "question", commandId: "plan", answer: {
      action: "accept", content: { answer: "approve" },
    } })).code).toBe("invalid_request");
    expect(errorFrom(await call("approvals/respond", { interactionId: "perm_1", answer: { optionId: "allow_once" } })).code)
      .toBe("invalid_request");
    expect(fake.mocks.sendConversationCommandV4).not.toHaveBeenCalled();
  });

  it.each(["sessions/read", "sessions/resume"])("%s excludes legacy user-input waits from pending approvals", async (method) => {
    const { handlers, fake } = scopedFixture();
    const { call } = connect(handlers, ["sessions.read", "sessions.resume"]);
    const permission = sampleSnapshot.projection.pendingPermissions[0]!;
    const waits = ["AskUserQuestion", "ExitPlanMode", "McpElicitation"].map((toolName) => ({
      ...permission, toolName, requestId: `wait-${toolName}`, toolCallId: `tool-${toolName}`,
    }));
    fake.mocks.readSession.mockResolvedValueOnce({ ...sampleSnapshot, projection: {
      ...sampleSnapshot.projection, pendingPermissions: [...waits, permission],
    } });
    expect(await call(method)).toMatchObject({ result: { projection: { pendingApprovals: [
      { interactionId: "perm_1", toolName: "Bash", options: [{ optionId: "allow_once" }] },
    ] } } });
    expect(fake.mocks.sendConversationCommandV4).not.toHaveBeenCalled();
  });

  it.each([
    { declared: ["sessions.write"], supported: ["sessions.write", "input.write"], missing: "input.write" },
    { declared: ["input.write"], supported: ["sessions.write", "input.write"], missing: "sessions.write" },
    { declared: ["sessions.write", "input.write"], supported: ["sessions.write"], missing: "input.write" },
  ])("blocks first input before admission when $missing is absent (client $declared, host $supported)", async ({ declared, supported, missing }) => {
    const { handlers, createScope, fake, base } = scopedFixture();
    const established = establishExternalApiConnection(helloMessage({ protocolVersion: 2, capabilities: declared }), {
      handlers, serverVersion: "1", supportedCapabilities: supported,
    });
    if (!established.ok) throw new Error(established.error.code);
    expect(established.ack.enabledCapabilities).not.toContain(missing);
    const response = await dispatchExternalApiRequest(established.connection, {
      type: "external-request", id: "create", method: "sessions/create",
      params: { workspace: { workspacePath: WORKSPACE }, firstInput: { text: "one" }, commandId: "blocked" },
    }, handlers);
    expect(errorFrom(response)).toMatchObject({
      code: "capability_unavailable", details: { method: "sessions/create", requiredCapability: missing },
    });
    expect(createScope).not.toHaveBeenCalled();
    expect(fake.mocks.sendConversationCommandV4).not.toHaveBeenCalled();
    expect(base.mocks.sendConversationCommandV4).not.toHaveBeenCalled();
  });

  it.each(["accepted", "duplicate"] as const)("requires a matching first input on %s creation but allows empty sessions", async (status) => {
    const { handlers, fake } = scopedFixture();
    const { call } = connect(handlers, ["sessions.write", "input.write"]);
    const result = { type: "createSession", sessionId: "sess_1" } as const;
    const binding = { clientId: "external:client-a", sessionId: null, type: "createSession" } as const;
    const firstInput = { text: "one" };
    for (const [commandId, inputId] of [["missing", undefined], ["mismatch", "other"], ["matching", "matching"]] as const) {
      const ack: CommandAck = { status, commandId, revisionAtDecision: 1, externalBinding: binding, result: {
        ...result, ...(inputId === undefined ? {} : { input: { delivery: "startNow" as const, inputId } }),
      } };
      fake.mocks.sendConversationCommandV4.mockResolvedValueOnce(ack);
      const response = await call("sessions/create", { firstInput, commandId });
      if (inputId === commandId) {
        expect(response).toMatchObject({ result: { status, sessionId: "sess_1", inputId } });
      } else {
        expect(errorFrom(response)).toMatchObject({ code: "command_outcome_unknown", details: { commandId, sessionId: null } });
      }
    }
    // 空创建不要求 input.write，也不能把意料之外的输入成功回执当作本次创建结果。
    const createOnly = connect(handlers, ["sessions.write"]);
    fake.mocks.sendConversationCommandV4.mockResolvedValueOnce({
      status, commandId: "empty", revisionAtDecision: 1, externalBinding: binding, result,
    });
    const empty = await createOnly.call("sessions/create", { commandId: "empty" });
    expect(empty).toMatchObject({ result: { status, sessionId: "sess_1" } });
    expect(empty).not.toHaveProperty("result.inputId");
    fake.mocks.sendConversationCommandV4.mockResolvedValueOnce({
      status, commandId: "extra", revisionAtDecision: 1, externalBinding: binding,
      result: { ...result, input: { delivery: "startNow", inputId: "extra" } },
    });
    expect(errorFrom(await createOnly.call("sessions/create", { commandId: "extra" }))).toMatchObject({
      code: "command_outcome_unknown", details: { commandId: "extra", sessionId: null },
    });
    expect(fake.mocks.sendConversationCommandV4).toHaveBeenCalledTimes(5);
  });

  it("projects interaction event references identically on reads and subscriptions", async () => {
    const { handlers, fake } = scopedFixture();
    const { call } = connect(handlers, ["events.read", "events.subscribe"]);
    const interactionTypes = ["permission.requested", "permission.resolved", "userInput.requested", "userInput.resolved"] as const;
    // 修复原因（2026-12-27）：同类请求交错出现，完成事件必须沿用各自的引用，才能检测分页或推送时串换 ID。
    const refs = interactionTypes.flatMap((type) => ["a", "b"].map((id) => ({
      type,
      payload: type.startsWith("permission.")
        ? { requestId: `permission-${id}`, toolCallId: `call-${id}` }
        : { requestId: `question-${id}` },
    }))).map((ref, i) => ({ ...sampleEvent, eventId: `ref-${i}`, seq: i + 1, ...ref }));
    fake.mocks.readSession.mockResolvedValue({ ...sampleSnapshot, runtime: { ...sampleSnapshot.runtime, eventSeq: refs.length } });
    const events = refs.map((event) => ({
      ...event,
      payload: { ...event.payload, input: "private-input", modifiedInput: "private-edit", options: ["private-response"],
        value: "private-answer", prompt: "private-prompt" },
    }));
    fake.mocks.readSessionEvents.mockResolvedValue(events);
    const read = await call("events/read");
    expect(read).toEqual({ type: "external-response", id: "events/read", result: { events: refs } });
    const frames: ExternalApiSubscriptionFrame[] = [];
    await call("events/subscribe", { maxEvents: events.length }, { ownerId: "refs", emit: (frame) => void frames.push(frame) });
    await waitFor(() => frames.length === events.length + 1);
    expect(frames.map((frame) => frame.type === "external-event" ? frame.event : frame.reason))
      .toEqual([...refs, "max_events"]);
    expect(JSON.stringify([read, frames])).not.toContain("private-");

    // 修复原因（2026-12-27）：CLI 把问题和答案分别放在调度与结果事件里；结果和流式分片可以没有工具名。
    const toolCallId = "call-1";
    const toolName = "AskUserQuestion";
    const assistantMessageId = "assistant-1";
    const input = { questions: [{ question: "private-question" }] };
    const part = { type: "tool", callId: toolCallId, tool: toolName, messageId: assistantMessageId, partId: "part-1" };
    // 每行依次为事件类型、允许出站的字段、只存在于 owner 事件中的字段。
    const samples: Array<[ZCodeSessionEvent["type"], Record<string, unknown>, Record<string, unknown>?]> = [
      ["turn.started", { turnNumber: 1, input: "hello", foregroundExecutionId: "original-execution" }, {
        originMeta: { source: "private-origin" }, attachments: [{ name: "private-attachment" }],
      }],
      ["turn.started", { turnNumber: 2, foregroundExecutionId: "model-execution" }, {
        inputVisibility: "model-only", input: "private-model-context",
      }],
      ["turn.started", { turnNumber: 3, input: "normal input" }, { foregroundExecutionId: " invalid-target" }],
      ["model.streaming", { kind: "text_delta", delta: "normal text", done: false }, { input }],
      ["model.streaming", { kind: "reasoning_delta", delta: "normal reasoning", done: false }],
      ["model.streaming", { kind: "tool_input_start", toolCallId, toolName, assistantMessageId }, { delta: "private-start" }],
      ["model.streaming", { kind: "tool_input_delta", toolCallId, assistantMessageId }, { delta: "private-fragment" }],
      ["model.streaming", { kind: "tool_input_end", toolCallId }, { delta: "private-end" }],
      ["model.streaming", { kind: "tool_call", toolCallId, toolName }, { input, delta: "private-call" }],
      ["tool.updated", { kind: "scheduled", toolCallId, toolName, assistantMessageId }, { input, display: { title: "private-title" } }],
      ["tool.updated", { kind: "started", toolCallId, toolName }, { startedAt: 1, intent: "private-intent" }],
      ["tool.updated", { kind: "progress", toolCallId }, { message: "private-progress", stdoutTail: "private-tail" }],
      ["tool.updated", { kind: "result", toolCallId }, {
        result: { success: true, content: "private-answer", display: { notes: "private-notes", preview: "private-preview" } }, duration: 1,
      }],
      ["tool.updated", { kind: "error", toolCallId }, { error: { message: "private-error" } }],
      ["tool.updated", { kind: "raw", toolCallId }, { payload: { input } }],
      ["tool.updated", { kind: "batch", toolCallIds: [toolCallId], successCount: 1, errorCount: 0 }],
      ["message.upserted", { content: "normal reply", toolCalls: [{ id: toolCallId, name: toolName }] }, {
        toolCalls: [{ id: toolCallId, name: toolName, input }],
      }],
      ["part.upserted", { part }, { part: { ...part, state: { input, output: "private-output" } } }],
      ["part.delta", { messageId: assistantMessageId, partId: part.partId, field: "input" }, { delta: "private-delta" }],
    ];
    const expected = samples.map(([type, payload], index) => ({
      ...sampleEvent, eventId: `tool-${index}`, seq: index + 1, type, payload,
    }));
    const source = expected.map((event, index) => ({ ...event, payload: { ...event.payload, ...samples[index]?.[2] } }));
    const original = structuredClone(source);
    vi.mocked(fake.service.readSessionEvents).mockResolvedValue(source);
    fake.mocks.readSession.mockResolvedValue({ ...sampleSnapshot, runtime: { ...sampleSnapshot.runtime, eventSeq: source.length } });
    const beforeResult = expected.findIndex(({ payload }) => payload.kind === "result");
    for (const afterSeq of [0, beforeResult]) {
      const page = await call("events/read", { afterSeq });
      const pushed: ExternalApiSubscriptionFrame[] = [];
      const remaining = expected.slice(afterSeq);
      await call("events/subscribe", { afterSeq, maxEvents: remaining.length }, {
        ownerId: "tool-refs", emit: (frame) => void pushed.push(frame),
      });
      await waitFor(() => pushed.length === remaining.length + 1);
      expect(page).toEqual({ type: "external-response", id: "events/read", result: { events: remaining } });
      expect(pushed.map((frame) => frame.type === "external-event" ? frame.event : frame.reason))
        .toEqual([...remaining, "max_events"]);
      expect(JSON.stringify([page, pushed])).not.toContain("private-");
      expect(source).toEqual(original);
    }
  });

  it.each(["request", "sink"])("releases a subscription on %s cancellation and stops advertising a disposed manager", async (source) => {
    const subscriptions = createExternalApiSubscriptionManager();
    const { handlers } = createHandlers({ ...scopedFixture().options, subscriptions });
    const established = establishExternalApiConnection(helloMessage(), { serverVersion: "1", handlers });
    if (!established.ok) throw new Error(established.error.code);
    const request = new AbortController();
    const stream = new AbortController();
    const close = vi.fn();
    const message = { type: "external-request", id: "s", method: "events/subscribe",
      params: { sessionId: "sess_1", workspace: { workspacePath: WORKSPACE }, afterSeq: 3 } };
    const response = await dispatchExternalApiRequest(established.connection, message, handlers, {
      signal: request.signal, eventSink: { ownerId: "stream", signal: stream.signal, emit: vi.fn(), close },
    });
    expect(response.type).toBe("external-response");
    expect(subscriptions.size()).toBe(1);
    (source === "sink" ? stream : request).abort();
    expect(subscriptions.size()).toBe(0);
    stream.abort();
    request.abort();
    subscriptions.dispose();
    expect(close).toHaveBeenCalledOnce();
    expect(connect(handlers, ["events.subscribe"]).ack.enabledCapabilities).toEqual([]);
    expect(established.connection.enabledCapabilities).toContain("events.subscribe");
    expect(errorFrom(await dispatchExternalApiRequest(established.connection, message, handlers, {
      eventSink: { ownerId: "late", emit: vi.fn() },
    })).code).toBe("capability_unavailable");
  });

  it("cancels a pending terminal frame exactly once and rejects registrations after dispose", async () => {
    const { options, interrupt, dispose } = scopedFixture();
    const subscriptions = createExternalApiSubscriptionManager({ createSubscriptionId: () => "sub" });
    const handlers = createExternalApiServiceHandlers({ ...options, subscriptions });
    const { call, ack } = connect(handlers, ["events.subscribe"]);
    const emit = vi.fn();
    const close = vi.fn();
    let release!: () => void;
    const ready = new Promise<void>((resolveReady) => { release = resolveReady; });
    expect(await call("events/subscribe", {}, { ownerId: "waiting", emit, close, ready })).toMatchObject({ result: { subscriptionId: "sub" } });
    interrupt();
    const key = { connectionId: ack.connectionId, subscriptionId: "sub" };
    expect(subscriptions.unsubscribe(key)).toBe(true);
    expect(subscriptions.unsubscribe(key)).toBe(false);
    subscriptions.dispose();
    subscriptions.dispose();
    release();
    await new Promise<void>((done) => setImmediate(done));
    expect(emit).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
    expect(subscriptions.size()).toBe(0);
    expect(() => subscriptions.subscribe({ connectionId: ack.connectionId, params: {
      workspace: { workspacePath: WORKSPACE }, sessionId: "sess_1",
    }, sink: { ownerId: "late", emit }, readEvents: async () => [] })).toThrow();
  });

  it("does not grant missing ports or fall back to unbound commands", async () => {
    const { options, base, fake, scoped, handlers } = scopedFixture();
    const requested = ["commands.read", "sessions.resume", "input.write", "queue.read", "events.subscribe"];
    const bare = establishExternalApiConnection(helloMessage(), { serverVersion: "1" });
    expect(bare).toMatchObject({ ack: { enabledCapabilities: [] } });
    const noScope = connect(createHandlers().handlers, requested);
    expect(noScope.ack.enabledCapabilities).toEqual(["events.subscribe"]);
    const partial = connect(createExternalApiServiceHandlers({
      ...options, service: { ...options.service, queryConversationCommandsV4: undefined, onDynamicConversationFrame: undefined },
    }), requested);
    expect(partial.ack.enabledCapabilities).toEqual(["input.write"]);
    const { call } = connect(handlers, requested);
    scoped.helloConversationV4.mockResolvedValueOnce({ ...await scoped.helloConversationV4(), connectionId: "other" });
    expect(errorFrom(await call("input/send", { text: "blocked" })).code).toBe("handler_failed");
    fake.mocks.listSessions.mockResolvedValueOnce([]);
    expect(errorFrom(await call("input/send", { text: "blocked" })).code).toBe("workspace_forbidden");
    expect(fake.mocks.sendConversationCommandV4).not.toHaveBeenCalled();
    expect(base.mocks.sendConversationCommandV4).not.toHaveBeenCalled();
    fake.mocks.sendConversationCommandV4.mockResolvedValueOnce({
      commandId: "wrong", status: "accepted", revisionAtDecision: 1,
      result: { type: "inputAccepted", inputId: "original", delivery: "queue" },
    });
    expect(errorFrom(await call("input/send", { text: "once", inputId: "original" }))).toMatchObject({
      code: "command_outcome_unknown", details: { commandId: "original", sessionId: "sess_1" },
    });
    expect(fake.mocks.sendConversationCommandV4).toHaveBeenCalledOnce();
  });

  it.each(["accepted", "duplicate"] as const)("only confirms %s text admission with a matching inputAccepted result", async (status) => {
    const { handlers, fake, base } = scopedFixture();
    const { call } = connect(handlers, ["input.write"]);
    const send = fake.mocks.sendConversationCommandV4;
    const cases: Array<[string, CommandAck["result"]]> = [
      ["missing", undefined],
      ["wrong-input", { type: "inputAccepted", delivery: "queue", inputId: "another" }],
      ["discarded", { type: "inputDisposition", delivery: "queue" }],
      ["confirmed", { type: "inputAccepted", delivery: "queue", inputId: "confirmed" }],
    ];
    for (const [inputId, result] of cases) {
      send.mockResolvedValueOnce({
        status, commandId: inputId, revisionAtDecision: 1, result,
        externalBinding: { clientId: "external:client-a", sessionId: "sess_1", type: "sendText" },
      });
      const response = await call("input/send", { text: "once", inputId });
      if (inputId === "confirmed") {
        expect(response).toMatchObject({ type: "external-response", result: { sessionId: "sess_1", inputId, status } });
      } else {
        expect(errorFrom(response)).toMatchObject({
          code: "command_outcome_unknown", details: { commandId: inputId, sessionId: "sess_1" },
        });
      }
    }
    expect(send.mock.calls.map(([params]) => params.envelope.commandId)).toEqual(cases.map(([id]) => id));
    expect(base.mocks.sendConversationCommandV4).not.toHaveBeenCalled();
  });

  it("rejects accepted and duplicate ACKs whose externalBinding is absent or belongs to another target", async () => {
    const { handlers, fake } = scopedFixture();
    const { call } = connect(handlers, ["sessions.write", "input.write", "approvals.respond", "commands.read"]);
    const send = fake.mocks.sendConversationCommandV4;
    const unknown = { code: "command_outcome_unknown" };
    const inputAck = (binding: Record<string, unknown> | undefined): CommandAck => ({
      commandId: "input-1", status: "accepted", revisionAtDecision: 1,
      ...(binding ? { externalBinding: binding as never } : {}),
      result: { type: "inputAccepted", delivery: "queue", inputId: "input-1" },
    });
    for (const binding of [
      undefined,
      { clientId: "external:other", sessionId: "sess_1", type: "sendText" },
      { clientId: "external:client-a", sessionId: "sess_2", type: "sendText" },
      { clientId: "external:client-a", sessionId: "sess_1", type: "renameSession" },
    ]) {
      send.mockResolvedValueOnce(inputAck(binding));
      expect(errorFrom(await call("input/send", { text: "once", inputId: "input-1" }))).toMatchObject(unknown);
    }
    expect(await call("input/send", { text: "once", inputId: "input-1" })).toMatchObject({
      result: { status: "accepted", inputId: "input-1" },
    });
    const resolved = (binding: Record<string, unknown>): CommandAck => ({
      commandId: "approve", status: "duplicate", revisionAtDecision: 1,
      externalBinding: binding as never,
      result: { type: "resolveInteraction", resolvedBy: { clientId: "external:client-a", optionId: "allow_once" } },
    });
    for (const binding of [
      { clientId: "external:client-a", sessionId: "sess_1", type: "resolveInteraction", interactionId: "other" },
      { clientId: "external:other", sessionId: "sess_1", type: "resolveInteraction", interactionId: "perm_1" },
      { clientId: "external:client-a", sessionId: "sess_1", type: "sendText", interactionId: "perm_1" },
    ]) {
      send.mockResolvedValueOnce(resolved(binding));
      expect(errorFrom(await call("approvals/respond", {
        sessionId: "sess_1", interactionId: "perm_1", commandId: "approve", answer: { optionId: "allow_once" },
      }))).toMatchObject(unknown);
    }
    send.mockResolvedValueOnce(resolved({
      clientId: "external:client-a", sessionId: "sess_1", type: "resolveInteraction", interactionId: "perm_1",
    }));
    expect(await call("approvals/respond", {
      sessionId: "sess_1", interactionId: "perm_1", commandId: "approve", answer: { optionId: "allow_once" },
    })).toMatchObject({ result: { status: "duplicate" } });
  });

  it("uses owner snapshot revision, strictly maps queue commands and filters pending interactions", async () => {
    const { handlers, fake, base, snapshot } = scopedFixture();
    const { call } = connect(handlers, ["queue.read", "queue.write", "interactions.read", "interactions.respond", "approvals.respond"]);
    const queue = await call("queue/read");
    expect(queue).toMatchObject({ result: { revision: 17, autoDrain: false, items: [{ queueItemId: "q1", text: "next", state: "queued" }] } });
    // 修复原因（2026-12-27）：重复项不能按第一条寻址；让 owner 随后换版，确保 CAS 不自动补成新版本。
    snapshot.queue.items.push({ ...snapshot.queue.items[0]!, text: "other", order: { admissionSeq: 2 } });
    expect(errorFrom(await call("queue/read")).code).toBe("invalid_response");
    snapshot.queue.items.pop();
    const interactions = await call("interactions/read");
    expect(interactions).toMatchObject({ result: { interactions: [{ interactionId: "perm_1" }, { interactionId: "question" }] } });
    expect(JSON.stringify([queue, interactions])).not.toContain("private-");
    expect(errorFrom(await call("queue/delete", { queueItemId: "q1", commandId: "x" })).code).toBe("invalid_request");
    expect(errorFrom(await call("queue/edit", { queueItemId: "q1", newText: "next", editorId: "foreign", commandId: "x" })).code).toBe("invalid_request");
    for (const interactionId of ["perm_1", "sensitive", "unknown"]) {
      expect(errorFrom(await call("interactions/respond", { interactionId, commandId: "x", answer: { freeText: "no" } })).code).toBe("invalid_request");
    }
    expect(errorFrom(await call("approvals/respond", { interactionId: "perm_1", answer: { optionId: "fullAccess" } })).code).toBe("invalid_request");
    expect(fake.mocks.sendConversationCommandV4).not.toHaveBeenCalled();
    for (const [method, type, payload] of [
      ["queue/delete", "deleteQueueItem", { queueItemId: "q1" }],
      ["queue/reorder", "reorderQueueItem", { queueItemId: "q1", beforeQueueItemId: null }],
      ["queue/setAutoDrain", "setAutoDrain", { autoDrain: true }],
      ["queue/sendNow", "sendQueuedNow", { queueItemId: "q1" }],
      ["queue/edit", "editQueueItem", { queueItemId: "q1", newText: "edit" }],
      ["interactions/respond", "resolveInteraction", { interactionId: "question", answer: { freeText: "yes" } }],
    ] as const) {
      const cas = type === "editQueueItem" || type === "resolveInteraction" ? {} : { baseRevision: 17 };
      expect(await call(method, { commandId: method, ...cas, ...payload })).toMatchObject({ result: { status: "accepted" } });
      expect(fake.mocks.sendConversationCommandV4).toHaveBeenLastCalledWith(expect.objectContaining({
        envelope: expect.objectContaining({ type, payload, ...cas, commandId: method, clientId: "external:client-a" }),
      }));
    }
    snapshot.revision = 18;
    const send = fake.mocks.sendConversationCommandV4;
    send.mockResolvedValueOnce({ commandId: "stale", status: "stale", revisionAtDecision: 18, reasonCode: "proto.staleRevision" });
    expect(await call("queue/delete", { queueItemId: "q1", commandId: "stale", baseRevision: 17 }))
      .toMatchObject({ result: { status: "stale", reasonCode: "proto.staleRevision" } });
    expect(send.mock.calls.at(-1)?.[0].envelope).toMatchObject({ commandId: "stale", baseRevision: 17 });
    expect(send).toHaveBeenCalledTimes(7);
    expect(base.mocks.sendConversationCommandV4).not.toHaveBeenCalled();
  });

  it.each(["sessions/read", "sessions/resume", "events/read", "events/subscribe"])(
    "rejects the wrong early initial epoch for %s before reading or publishing anything",
    async (method) => {
      const { handlers, snapshot, fake, scoped, detach, dispose } = scopedFixture();
      const { call } = connect(handlers, ["sessions.read", "sessions.resume", "events.read", "events.subscribe"]);
      // 默认夹具在 subscribe 返回 ACK 前发首帧。不能忽略首帧里的旧 logEpoch，转用新 ACK 查快照。
      snapshot.logEpoch = "previous-epoch";
      const emit = vi.fn();
      const controller = new AbortController();
      try {
        const response = await withTimeout(call(method, {}, { ownerId: "early", emit, signal: controller.signal }));
        expect(errorFrom(response).code).toBe("event_gap");
        expect(scoped.subscribeConversationV4).toHaveBeenCalledOnce();
        expect(fake.mocks.readSession).not.toHaveBeenCalled();
        expect(fake.mocks.readSessionEvents).not.toHaveBeenCalled();
        expect(fake.mocks.sendConversationCommandV4).not.toHaveBeenCalled();
        expect(emit).not.toHaveBeenCalled();
        expect(detach).toHaveBeenCalledOnce();
        expect(dispose).toHaveBeenCalledOnce();
      } finally {
        controller.abort();
      }
    },
  );

  it("waits for its own initial frame after ACK and replays from the resumed event cursor, not V4 seq", async () => {
    const { handlers, fake, scoped, emitInitial, subscribeResult, detach, dispose } = scopedFixture();
    const capabilities = ["sessions.resume", "events.subscribe"];
    const resumed = await connect(handlers, capabilities).call("sessions/resume");
    expect(resumed).toMatchObject({ type: "external-response", result: { eventSeq: 3, eventEpoch: expect.any(String) } });
    const { eventEpoch, eventSeq } = (resumed as { result: { eventEpoch: string; eventSeq: number } }).result;
    scoped.subscribeConversationV4.mockResolvedValueOnce(subscribeResult);
    fake.mocks.readSession.mockResolvedValueOnce({ ...sampleSnapshot, runtime: { ...sampleSnapshot.runtime, eventSeq: 4 } });
    fake.mocks.readSessionEvents.mockResolvedValueOnce([{ ...sampleEvent, eventId: "next", seq: 4 }]);
    const frames: ExternalApiSubscriptionFrame[] = [];
    const controller = new AbortController();
    try {
      const subscription = connect(handlers, capabilities).call("events/subscribe", {
        afterSeq: eventSeq, eventEpoch, maxEvents: 1, pollIntervalMs: 60000,
      }, { ownerId: "replay", signal: controller.signal, emit: (frame) => void frames.push(frame) });
      await waitFor(() => scoped.subscribeConversationV4.mock.calls.length === 2);
      emitInitial("foreign");
      await new Promise<void>((done) => setImmediate(done));
      expect(fake.mocks.readSession).toHaveBeenCalledOnce(); // 仅前一次 resume
      expect(fake.mocks.readSessionEvents).not.toHaveBeenCalled();
      expect(frames).toEqual([]);
      emitInitial();
      const response = await withTimeout(subscription);
      expect(response).toMatchObject({ type: "external-response", result: { afterSeq: 3, subscriptionId: expect.any(String) } });
      const { subscriptionId } = (response as { result: ExternalApiEventsSubscribeResult }).result;
      await waitFor(() => frames.length >= 2);
      expect(frames).toMatchObject([
        { type: "external-event", subscriptionId, event: { seq: 4, eventId: "next" } },
        { type: "external-subscription-closed", subscriptionId, reason: "max_events" },
      ]);
      expect(fake.mocks.readSessionEvents).toHaveBeenCalledOnce();
      expect(fake.mocks.readSessionEvents).toHaveBeenCalledWith({
        workspacePath: WORKSPACE, sessionId: "sess_1", runtimePolicy: "existing-only", afterSeq: 3, limit: 1,
      });
      expect(fake.mocks.sendConversationCommandV4).not.toHaveBeenCalled();
      expect(detach).toHaveBeenCalledTimes(2);
      expect(dispose).toHaveBeenCalledTimes(2);
    } finally {
      controller.abort();
    }
  });

  it("rejects an otherwise contiguous event page if the runtime changes during the read", async () => {
    const { handlers, fake, scoped, dispose } = scopedFixture();
    fake.mocks.readSessionEvents.mockImplementationOnce(async () => {
      scoped.getWorkspaceRuntimeIdentity.mockResolvedValue({ workspaceKey: WORKSPACE, identity: "replacement", generation: 2 });
      return [sampleEvent];
    });
    const response = await connect(handlers, ["events.read"]).call("events/read", { afterSeq: 2 });
    expect(errorFrom(response)).toMatchObject({ code: "event_gap", details: { afterSeq: 2 } });
    expect(fake.mocks.readSessionEvents).toHaveBeenCalledOnce();
    expect(scoped.subscribeConversationV4).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();

    // 修复原因（2026-12-27）：实例退出时 existing-only 复核会直接失败；非空短页也不能证明已追平水位 3。
    const { call } = connect(handlers, ["events.read"]);
    fake.mocks.readSessionEvents.mockImplementationOnce(async () => {
      scoped.getWorkspaceRuntimeIdentity.mockRejectedValueOnce(new Error("private-runtime-gone"));
      return [sampleEvent];
    });
    const gone = await call("events/read", { afterSeq: 2 });
    expect(errorFrom(gone)).toMatchObject({ code: "event_gap", details: { afterSeq: 2 } });
    expect(JSON.stringify(gone)).not.toContain("private-runtime-gone");
    fake.mocks.readSessionEvents.mockResolvedValueOnce([1, 2].map((seq) => ({ ...sampleEvent, seq, eventId: `event-${seq}` })));
    expect(errorFrom(await call("events/read", { afterSeq: 0, limit: 3 })))
      .toMatchObject({ code: "event_gap", details: { afterSeq: 0 } });
    expect(fake.mocks.readSessionEvents).toHaveBeenCalledTimes(3);
    expect(dispose).toHaveBeenCalledTimes(3);
  });

  it("reconnects with the real sequence, refuses a new epoch and suppresses late reads after interrupt", async () => {
    const { handlers, scoped, fake, interrupt, emitInitial, subscribeResult, detach, dispose } = scopedFixture();
    const capabilities = ["sessions.resume", "events.read", "events.subscribe"];
    const resume = await connect(handlers, capabilities).call("sessions/resume");
    expect(resume).toMatchObject({ result: { eventSeq: 3, eventEpoch: expect.any(String) } });
    const { eventEpoch } = (resume as { result: { eventEpoch: string } }).result;
    const { call } = connect(handlers, capabilities);
    expect(await call("events/read", { eventEpoch, afterSeq: 2 })).toMatchObject({ result: { events: [{ seq: 3 }] } });
    expect(errorFrom(await call("events/read", { eventEpoch, afterSeq: 4 })).code).toBe("event_gap");
    const original = { workspaceKey: WORKSPACE, identity: "runtime-1", generation: 1 };
    const replacement = { ...original, generation: 2 };
    scoped.getWorkspaceRuntimeIdentity.mockResolvedValue(replacement);
    expect(errorFrom(await call("events/read", { eventEpoch, afterSeq: 2 })).code).toBe("event_gap");
    const emit = vi.fn();
    const subscribe = () => call("events/subscribe", { afterSeq: 2, eventEpoch }, { ownerId: "stale", emit });
    expect(errorFrom(await subscribe()).code).toBe("event_gap");
    // 修复原因（2026-12-27）：新旧实例可恰好有相同序号。首帧先到、ACK 返回前换代时也不能发布挂接成功。
    scoped.getWorkspaceRuntimeIdentity.mockResolvedValue(original);
    scoped.subscribeConversationV4.mockImplementationOnce(async () => {
      emitInitial();
      scoped.getWorkspaceRuntimeIdentity.mockResolvedValue(replacement);
      return subscribeResult;
    });
    fake.mocks.readSession.mockClear();
    expect(errorFrom(await subscribe()).code).toBe("event_gap");
    expect(fake.mocks.readSession).not.toHaveBeenCalled();
    scoped.getWorkspaceRuntimeIdentity.mockResolvedValue(original);
    fake.mocks.readSession.mockImplementationOnce(async () => {
      scoped.getWorkspaceRuntimeIdentity.mockResolvedValue(replacement);
      return sampleSnapshot;
    });
    expect(errorFrom(await call("sessions/resume")).code).toBe("event_gap");
    expect(fake.mocks.readSessionEvents).toHaveBeenCalledOnce();
    expect(emit).not.toHaveBeenCalled();
    expect(detach).toHaveBeenCalledTimes(scoped.subscribeConversationV4.mock.calls.length);
    expect(dispose).toHaveBeenCalledTimes(scoped.subscribeConversationV4.mock.calls.length);
    scoped.getWorkspaceRuntimeIdentity.mockResolvedValue(original);
    let release!: () => void;
    fake.mocks.readSessionEvents.mockImplementationOnce(() => new Promise((resolveEvents) => {
      release = () => resolveEvents([sampleEvent]);
    }));
    const frames: ExternalApiSubscriptionFrame[] = [];
    await call("events/subscribe", { afterSeq: 2, eventEpoch }, { ownerId: "live", emit: (frame) => void frames.push(frame) });
    await waitFor(() => Boolean(release));
    interrupt();
    release();
    await waitFor(() => frames.length > 0);
    expect(frames).toEqual([expect.objectContaining({ type: "external-subscription-closed", reason: "poll_failed", message: "event_gap" })]);
  });

  it("cancels while a scoped subscribe ACK is pending and never publishes a stale success", async () => {
    const { handlers, scoped, dispose, detach } = scopedFixture();
    let release!: () => void;
    scoped.subscribeConversationV4.mockImplementationOnce(() => new Promise((resolveAck) => {
      release = () => resolveAck({ ack: { mode: "snapshot", subscriptionId: "late", logEpoch: "log-1" } });
    }));
    const abort = new AbortController();
    const emit = vi.fn();
    const pending = connect(handlers, ["events.subscribe"]).call("events/subscribe", {}, {
      ownerId: "gone", signal: abort.signal, emit,
    });
    await waitFor(() => Boolean(release));
    abort.abort();
    expect(await withTimeout(pending)).toMatchObject({ type: "external-error" });
    release();
    expect(dispose).toHaveBeenCalledOnce();
    expect(detach).toHaveBeenCalledOnce();
    expect(emit).not.toHaveBeenCalled();
  });
  it("rejects same-path foreign identities and old remote bindings before command admission", async () => {
    const { options, fake: { mocks }, base, createScope } = scopedFixture();
    const handlers = createExternalApiServiceHandlers({ ...options, allowedWorkspaces: [WORKSPACE, {
      workspacePath: WORKSPACE, workspaceIdentity: "box", remoteSessionId: "new",
    }] });
    const result = establishExternalApiConnection(helloMessage(), { serverVersion: "1", handlers });
    if (!result.ok) throw new Error(result.error.code);
    result.ack.enabledCapabilities.length = 0;
    // 缺身份的远端句柄及会被 trim 的原值先由 dispatcher 拒绝；形状合法但未授权的目标才走白名单。
    for (const [identity, expectedCode] of [
      [{ remoteSessionId: "new" }, "invalid_request"],
      [{ workspaceIdentity: " box", remoteSessionId: "new" }, "invalid_request"],
      [{ workspaceIdentity: "box", remoteSessionId: "new " }, "invalid_request"],
      [{ workspaceIdentity: "box" }, "workspace_forbidden"],
      [{ workspaceIdentity: "box", remoteSessionId: "old" }, "workspace_forbidden"],
      [{ workspaceIdentity: "other", remoteSessionId: "new" }, "workspace_forbidden"],
    ] as const) {
      const response = await dispatchExternalApiRequest(result.connection, {
        type: "external-request", id: 1, method: "input/send",
        params: { workspace: { workspacePath: WORKSPACE, ...identity }, sessionId: "sess_1", text: "go" },
      }, handlers);
      expect(errorFrom(response).code).toBe(expectedCode);
    }
    expect(createScope).not.toHaveBeenCalled();
    expect(base.mocks.listSessions).not.toHaveBeenCalled();
    expect(mocks.listSessions).not.toHaveBeenCalled();
    expect(base.mocks.sendConversationCommandV4).not.toHaveBeenCalled();
    expect(mocks.sendConversationCommandV4).not.toHaveBeenCalled();
  });

  it("rejects an owner reply with the right remote identity but a different workspace path", async () => {
    const { options, fake, base, dispose } = scopedFixture();
    const workspace = { workspacePath: WORKSPACE, workspaceIdentity: "box", remoteSessionId: "new" };
    const handlers = createExternalApiServiceHandlers({ ...options, allowedWorkspaces: [workspace] });
    const result = establishExternalApiConnection(helloMessage({ capabilities: ["input.write"] }), {
      serverVersion: "1", handlers,
    });
    if (!result.ok) throw new Error(result.error.code);
    // 修复原因（2026-12-27）：只改变回包路径，防止请求本身被 allowlist 拒绝而掩盖 owner 核验缺口。
    const foreignWorkspace = { ...workspace, workspaceKey: workspace.workspaceIdentity, workspacePath: resolve(WORKSPACE, "other") };
    fake.mocks.listSessions.mockResolvedValueOnce([{ ...sampleSessionInfo, workspace: foreignWorkspace }]);
    const response = await dispatchExternalApiRequest(result.connection, {
      type: "external-request", id: 1, method: "input/send",
      params: { workspace, sessionId: "sess_1", text: "go" },
    }, handlers);
    expect(fake.mocks.listSessions).toHaveBeenCalledWith({ ...workspace, sessionIds: ["sess_1"], runtimePolicy: "existing-only" });
    expect(errorFrom(response).code).toBe("invalid_response");
    expect(fake.mocks.sendConversationCommandV4).not.toHaveBeenCalled();
    expect(base.mocks.sendConversationCommandV4).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("resumes without writing, binds control to terminal scope and queries unknown ACK without resending", async () => {
    const { handlers, base, fake, scoped, createScope, dispose } = scopedFixture();
    const result = establishExternalApiConnection(helloMessage({
      capabilities: ["sessions.resume", "sessions.rename", "commands.read", "input.write"],
    }), { serverVersion: "1", handlers });
    if (!result.ok) throw new Error(result.error.code);
    const call = (method: string, params = {}) => dispatchExternalApiRequest(result.connection, {
      type: "external-request", id: method, method,
      params: { workspace: { workspacePath: WORKSPACE }, sessionId: "sess_1", ...params },
    }, handlers);
    expect(await call("sessions/resume")).toMatchObject({
      result: { session: { sessionId: "sess_1" }, eventSeq: 3, stateRevision: 5, activeTurnId: "turn_1" },
    });
    expect(scoped.subscribeConversationV4).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "sess_1", visibility: "background" }));
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(fake.mocks.sendConversationCommandV4).not.toHaveBeenCalled();
    expect(await call("sessions/rename", { title: "Demo", commandId: "rename" })).toMatchObject({ result: { status: "accepted" } });
    expect(createScope).toHaveBeenCalledWith(expect.objectContaining({ role: "terminal-client", clientMode: "web-remote-replayable" }));
    expect(scoped.initializeConversationV4).toHaveBeenCalledWith(expect.objectContaining({ clientId: "external:client-a" }));
    expect(fake.mocks.sendConversationCommandV4).toHaveBeenCalledWith(expect.objectContaining({
      envelope: expect.objectContaining({ commandId: "rename", type: "renameSession", payload: { title: "Demo" } }),
    }));
    fake.mocks.sendConversationCommandV4.mockRejectedValueOnce(new Error("private failure"));
    const failure = await call("input/send", { text: "go", inputId: "lost" });
    expect(errorFrom(failure)).toMatchObject({ code: "command_outcome_unknown", details: { commandId: "lost" } });
    expect(JSON.stringify(failure)).not.toContain("private failure");
    // 修复原因（2026-12-27）：仅模拟 Host 直接返回 unknown，无法发现错桶、错键或多条裁决被当成首次成功。
    const key = { sessionId: "sess_1", commandId: "lost" };
    const ack: CommandAck = {
      commandId: key.commandId, status: "accepted", revisionAtDecision: 8,
      externalBinding: { clientId: "external:client-a", sessionId: "sess_1", type: "sendText" },
      result: { type: "inputAccepted", inputId: key.commandId, delivery: "queue" },
    };
    const match = { key, result: ack };
    const query = scoped.queryConversationCommandsV4;
    const readUnknown = async () => {
      expect(await call("commands/read", key)).toEqual({
        type: "external-response", id: "commands/read", result: { commandId: key.commandId, status: "unknown" },
      });
    };
    await readUnknown();
    query.mockRejectedValueOnce(new Error("query unavailable"));
    await readUnknown();
    const mismatches = [
      [],
      [{ key: { ...key, commandId: "other" }, result: ack }],
      [{ key: { ...key, sessionId: "sess_2" }, result: ack }],
      [{ key: { ...key, sessionId: null }, result: ack }],
      [{ key, result: { ...ack, commandId: "other" } }],
      [{ key, result: { ...ack, result: { type: "inputAccepted", delivery: "queue", inputId: "other" } } }],
      [{ key, result: { ...ack, result: { type: "createSession", sessionId: "sess_1" } } }],
      [{ key, result: { ...ack, result: { type: "forkAssistant", sessionId: "child" } } }],
      [{ key, result: { ...ack, result: { type: "inputDisposition", delivery: "queue" } } }],
      [{ key, result: { ...ack, result: { type: "resolveInteraction", resolvedBy: { clientId: "client-a" } } } }],
      [{ key, result: { ...ack, revisionAtDecision: -1 } }],
      [match, match],
    ] satisfies Array<Awaited<ReturnType<typeof query>>["results"]>;
    for (const results of mismatches) {
      query.mockResolvedValueOnce({ results });
      await readUnknown();
    }
    query.mockResolvedValueOnce({ results: [match] });
    expect(await call("commands/read", key)).toMatchObject({
      type: "external-response", result: { commandId: key.commandId, status: "accepted", inputId: key.commandId },
    });
    expect(query).toHaveBeenCalledTimes(mismatches.length + 3);
    for (const [params] of query.mock.calls) expect(params.commands).toEqual([key]);
    const createKey = { commandId: "create", sessionId: null };
    const createBinding = { clientId: "external:client-a", sessionId: null, type: "createSession" } as const;
    for (const result of [
      { type: "inputAccepted", delivery: "queue", inputId: createKey.commandId },
      { type: "createSession", sessionId: " sess_1" },
      { type: "createSession", sessionId: "sess_1", input: { delivery: "queue", inputId: "other" } },
      { type: "createSession", sessionId: "sess_1" },
    ] as const) {
      query.mockResolvedValueOnce({ results: [{ key: createKey, result: {
        ...ack, commandId: createKey.commandId, externalBinding: createBinding, result,
      } }] });
      const expected = result.type === "createSession" && result.sessionId === "sess_1" && !("input" in result)
        ? { commandId: "create", status: "accepted", sessionId: "sess_1" }
        : { commandId: "create", status: "unknown" };
      expect(await call("commands/read", createKey)).toEqual({ type: "external-response", id: "commands/read", result: expected });
      expect(query.mock.calls.at(-1)?.[0].commands).toEqual([createKey]);
    }
    expect(fake.mocks.sendConversationCommandV4.mock.calls.map(([{ envelope }]) => envelope.commandId))
      .toEqual(["rename", "lost"]);
    expect(base.mocks.sendConversationCommandV4).not.toHaveBeenCalled();
  });

  it.each(["accepted", "duplicate"] as const)("checks %s interaction receipts against the bound client without resending", async (status) => {
    const { handlers, scoped, fake, base } = scopedFixture();
    const { call } = connect(handlers, ["commands.read", "approvals.respond"]);
    const key = { sessionId: "sess_1", commandId: "approval" };
    const send = fake.mocks.sendConversationCommandV4;
    const query = scoped.queryConversationCommandsV4;
    const receipt = (clientId: string, optionId: string): CommandAck => ({
      commandId: key.commandId, status, revisionAtDecision: 8,
      externalBinding: {
        clientId: "external:client-a", sessionId: key.sessionId, type: "resolveInteraction", interactionId: "perm_1",
      },
      result: { type: "resolveInteraction", resolvedBy: { clientId, optionId } },
    });
    // 修复原因（2026-12-27）：直接回执有原选项可核验；查账只有原键，不能认领其他客户端或越权模式的裁决。
    send.mockResolvedValueOnce(receipt("external:client-a", "deny"));
    expect(errorFrom(await call("approvals/respond", {
      ...key, interactionId: "perm_1", answer: { optionId: "allow_once" },
    })).code).toBe("command_outcome_unknown");
    expect(query).not.toHaveBeenCalled();
    for (const [clientId, optionId, expected] of [
      ["client-a", "allow_once", "unknown"],
      ["external:client-b", "allow_once", "unknown"],
      ["external:client-a", " allow_once", "unknown"],
      ["external:client-a", "allowAndSwitchGuarded", "unknown"],
      ["external:client-a", "allow_once", status],
    ] as const) {
      query.mockResolvedValueOnce({ results: [{ key, result: receipt(clientId, optionId) }] });
      expect(await call("commands/read", key)).toEqual({
        type: "external-response", id: "commands/read", result: { commandId: key.commandId, status: expected },
      });
      expect(query).toHaveBeenLastCalledWith({ workspacePath: WORKSPACE, commands: [key] });
    }
    expect(query).toHaveBeenCalledTimes(5);
    expect(send).toHaveBeenCalledOnce();
    expect(base.mocks.sendConversationCommandV4).not.toHaveBeenCalled();
  });

  it("repairs tail-only pages and refuses conflicting ids and unrecoverable gaps", async () => {
    const { handlers, mocks } = createHandlers();
    const result = establishExternalApiConnection(helloMessage(), { serverVersion: "1", handlers });
    if (!result.ok) throw new Error(result.error.code);
    const read = () => dispatchExternalApiRequest(result.connection, {
      type: "external-request", id: 1, method: "events/read",
      params: { workspace: { workspacePath: WORKSPACE }, sessionId: "sess_1", limit: 2 },
    }, handlers);
    const first = { ...sampleEvent, seq: 1, eventId: "first" };
    const second = { ...sampleEvent, seq: 2, eventId: "second" };
    mocks.readSessionEvents.mockResolvedValueOnce([second, sampleEvent]).mockResolvedValueOnce([second, first, first, sampleEvent]);
    expect(await read()).toMatchObject({ result: { events: [{ seq: 1 }, { seq: 2 }] } });
    mocks.readSessionEvents.mockResolvedValueOnce([first, { ...first, eventId: "collision" }]);
    expect(errorFrom(await read()).code).toBe("event_gap");
    mocks.readSessionEvents.mockResolvedValueOnce([second]);
    expect(errorFrom(await read()).code).toBe("event_gap");
  });
});

describe("external API HTTP transport", () => {
  let httpServer: ExternalApiHttpServer | undefined;

  afterEach(async () => {
    await httpServer?.close();
    httpServer = undefined;
  });

  it.each([1, 2])("shares v%s targeted stop negotiation, validation and conflict responses on HTTP and stdio", async (version) => {
    const { handlers, fake, createScope } = scopedFixture();
    const hello = helloMessage({ protocolVersion: version, capabilities: ["sessions.write"] });
    const params = { workspace: { workspacePath: WORKSPACE }, sessionId: "sess_1", commandId: "stop-original" };
    const targeted = { ...params, expectedForegroundExecutionId: "exec-original" };
    expect(externalApiSessionsStopParamsSchema.parse(targeted)).toEqual(targeted);
    for (const invalid of [params, { ...targeted, expectedForegroundExecutionId: " trimmed" },
      { ...targeted, commandId: "alias " }, { ...targeted, sessionId: "sess\0_1" }]) {
      expect(externalApiSessionsStopParamsSchema.safeParse(invalid).success).toBe(false);
    }
    const info = { type: "external-request", id: 1, method: "server/info" };
    const missing = { ...info, id: 2, method: "sessions/stop", params };
    const request = { ...missing, id: 3, params: targeted };
    httpServer = createExternalApiHttpServer({ handlers, authToken: "local-test", port: 0 });
    const { host, port } = await httpServer.listen();
    const base = `http://${host}:${port}/v1`;
    const handshake = await postJson(`${base}/hello`, "local-test", hello);
    const headers = { "x-zcode-external-connection-id": (handshake.body as { connectionId: string }).connectionId };
    const http = async (body: unknown) => (await postJson(`${base}/rpc`, "local-test", body, headers)).body;
    const input = new PassThrough();
    const output = new PassThrough();
    const reader = createLineReader(output);
    const stdio = createExternalApiStdioServer({ input, output, handlers });
    const pipe = (body: unknown) => { input.write(`${JSON.stringify(body)}\n`); return reader.next(); };
    try {
      const expected = { protocolVersion: version, enabledCapabilities: version === 1 ? [] : ["sessions.write"] };
      for (const ack of [handshake.body, await pipe(hello)]) expect(ack).toMatchObject(expected);
      for (const rpc of [http, pipe]) {
        expect(await rpc(info)).toMatchObject({ result: expected });
        expect(errorFrom(await rpc(missing)).code).toBe(version === 1 ? "capability_unavailable" : "invalid_request");
      }
      expect(createScope).not.toHaveBeenCalled();
      const send = fake.mocks.sendConversationCommandV4;
      for (const rpc of [http, pipe]) {
        if (version === 1) {
          expect(errorFrom(await rpc(request)).code).toBe("capability_unavailable");
          continue;
        }
        send.mockResolvedValueOnce({ commandId: params.commandId, status: "rejected", reasonCode: "proto.commandConflict", revisionAtDecision: 7 });
        expect(await rpc(request)).toMatchObject({ result: { status: "rejected", reasonCode: "proto.commandConflict" } });
      }
      expect(send).toHaveBeenCalledTimes(version === 1 ? 0 : 2);
    } finally {
      stdio.dispose();
    }
  });

  it("advertises only complete wired capability groups and the same info on HTTP and stdio", async () => {
    // 修复原因（2026-12-27）：裸服务本来就没有 sessions.write；先证实完整组可用，再只摘掉 compact。
    const fixture = scopedFixture();
    const { createScope } = fixture;
    const handlers = { ...fixture.handlers };
    delete handlers["sessions/resume"];
    const options = { handlers, serverVersion: "transport-version", supportedCapabilities: ["sessions.write", "sessions.read", "sessions.resume", "private.rpc"] };
    const hello = helloMessage({ protocolVersion: 2, capabilities: options.supportedCapabilities });
    expect(establishExternalApiConnection(hello, options)).toMatchObject({
      ok: true, ack: { enabledCapabilities: ["sessions.read", "sessions.write"] },
    });
    delete handlers[EXTERNAL_API_METHODS.sessionsCompact];
    const info = { type: "external-request", id: 1, method: "server/info" };
    httpServer = createExternalApiHttpServer({ ...options, authToken: "local-test", port: 0 });
    const address = await httpServer.listen();
    const base = `http://${address.host}:${address.port}`;
    const httpHello = await postJson(`${base}/v1/hello`, "local-test", hello);
    const headers = { "x-zcode-external-connection-id": (httpHello.body as { connectionId: string }).connectionId };
    const httpInfo = await postJson(`${base}/v1/rpc`, "local-test", info, headers);
    const input = new PassThrough();
    const output = new PassThrough();
    const reader = createLineReader(output);
    const stdio = createExternalApiStdioServer({ ...options, input, output });
    try {
      const create = { ...info, id: 2, method: "sessions/create", params: { workspace: { workspacePath: WORKSPACE } } };
      input.write(`${JSON.stringify(hello)}\n${JSON.stringify(info)}\n${JSON.stringify(create)}\n`);
      const snapshot = { protocolVersion: 2, capabilities: ["sessions.read"], enabledCapabilities: ["sessions.read"], serverVersion: "transport-version" };
      const blocked = await postJson(`${base}/v1/rpc`, "local-test", create, headers);
      expect(blocked.status).toBe(403);
      for (const [ack, response, denied] of [
        [httpHello.body, httpInfo.body, blocked.body], [await reader.next(), await reader.next(), await reader.next()],
      ]) {
        expect(ack).toMatchObject({ type: "external-hello-ack", ...snapshot, connectionId: expect.any(String),
          unsupportedCapabilities: ["private.rpc", "sessions.resume", "sessions.write"] });
        const { connectionId } = ack as { connectionId: string };
        expect(response).toMatchObject({ type: "external-response", id: info.id, result: { ...snapshot, connectionId } });
        expect(errorFrom(denied)).toMatchObject({
          code: "capability_unavailable", details: { method: create.method, requiredCapability: "sessions.write" },
        });
      }
      expect(createScope).not.toHaveBeenCalled();
    } finally {
      stdio.dispose();
    }
  });

  it("distinguishes a pre-admission write fence from a rejected ACK and an unknown outcome without resending", async () => {
    const { createZCodeAgentConnectionScope } = await import("@zcode/services/node");
    const { options, scoped, fake, base } = scopedFixture();
    const agent = scoped as unknown as Parameters<typeof createZCodeAgentConnectionScope>[0];
    const handlers = createExternalApiServiceHandlers({
      ...options,
      createScope: (context, owner) => createZCodeAgentConnectionScope(agent, context, agent, owner),
    });
    const send = fake.mocks.sendConversationCommandV4;
    const hello = helloMessage({ capabilities: ["input.write"] });
    const request = (inputId: string) => ({
      type: "external-request", id: `rpc-${inputId}`, method: "input/send",
      params: { workspace: { workspacePath: WORKSPACE }, sessionId: "sess_1", inputId, text: "once" },
    });
    httpServer = createExternalApiHttpServer({ handlers, authToken: "local-test", port: 0 });
    const { host, port } = await httpServer.listen();
    const endpoint = `http://${host}:${port}/v1`;
    const httpHello = await postJson(`${endpoint}/hello`, "local-test", hello);
    expect(httpHello.body).toMatchObject({ type: "external-hello-ack", enabledCapabilities: ["input.write"] });
    const rpc = (id: string) => postJson(`${endpoint}/rpc`, "local-test", request(id), {
      "x-zcode-external-connection-id": (httpHello.body as { connectionId: string }).connectionId,
    });
    // 两条 transport 共享同一测试 Host；自报 clientId 相同不能越过握手级写权。
    const input = new PassThrough();
    const output = new PassThrough();
    const reader = createLineReader(output);
    const stdio = createExternalApiStdioServer({ handlers, input, output });
    try {
      input.write(`${JSON.stringify(hello)}\n${JSON.stringify(request("owner"))}\n`);
      expect(await reader.next()).toMatchObject({ type: "external-hello-ack", enabledCapabilities: ["input.write"] });
      expect(await reader.next()).toMatchObject({ type: "external-response", result: { status: "accepted", inputId: "owner" } });
      expect(await rpc("blocked")).toMatchObject({ status: 403, body: {
        type: "external-error", id: "rpc-blocked", error: {
          code: "fault.sessionResident.readonly", details: { sessionId: "sess_1", commandId: "blocked" },
        },
      } });
      expect(send).toHaveBeenCalledOnce();
      input.end();
      await withTimeout(stdio.closed);

      send.mockResolvedValueOnce({
        commandId: "denied", status: "rejected", reasonCode: "fault.command.inputRejected", revisionAtDecision: 1,
      });
      expect(await rpc("denied")).toMatchObject({ status: 200, body: {
        type: "external-response", id: "rpc-denied", result: {
          status: "rejected", reasonCode: "fault.command.inputRejected", inputId: "denied",
        },
      } });
      // 只有完整的准入错误码才是明确拒绝，异常原文碰巧包含它不能当作安全重试依据。
      send.mockRejectedValueOnce(new Error("fault.sessionResident.readonly: private transport diagnostic"));
      const unknown = await rpc("lost");
      expect(unknown).toMatchObject({ status: 409, body: {
        type: "external-error", id: "rpc-lost", error: {
          code: "command_outcome_unknown", details: { sessionId: "sess_1", commandId: "lost" },
        },
      } });
      expect(JSON.stringify(unknown.body)).not.toContain("private transport diagnostic");
      expect(send.mock.calls.map(([params]) => params.envelope.commandId)).toEqual(["owner", "denied", "lost"]);
      expect(base.mocks.sendConversationCommandV4).not.toHaveBeenCalled();
    } finally {
      stdio.dispose();
    }
  });

  it("does not leave a listener behind when close races startup", async () => {
    httpServer = createExternalApiHttpServer({ handlers: createHandlers().handlers, authToken: "local-test", port: 0 });
    const starting = httpServer.listen();
    const closing = httpServer.close();
    expect(httpServer.close()).toBe(closing);
    await withTimeout(Promise.all([starting, closing]));
    expect(httpServer.server.listening).toBe(false);
    await expect(httpServer.listen()).rejects.toThrow();
  });

  it("returns a structured error if TTL expires before the first SSE frame", async () => {
    const { handlers, scoped, dispose } = scopedFixture();
    scoped.subscribeConversationV4.mockImplementationOnce(() => new Promise(() => {}));
    let now = 0;
    httpServer = createExternalApiHttpServer({ handlers, authToken: "local-test", port: 0, connectionTtlMs: 10000, now: () => now });
    const { host, port } = await httpServer.listen();
    const base = `http://${host}:${port}`;
    const hello = await postJson(`${base}/v1/hello`, "local-test", helloMessage());
    const { connectionId } = hello.body as { connectionId: string };
    const pending = postJson(`${base}/v1/events`, "local-test", {
      type: "external-request", id: 9, method: "events/subscribe",
      params: { sessionId: "sess_1", workspace: { workspacePath: WORKSPACE } },
    }, { "x-zcode-external-connection-id": connectionId });
    await waitFor(() => scoped.subscribeConversationV4.mock.calls.length > 0);
    now = 10001;
    expect(httpServer.registry.get(connectionId).expired).toBe(true);
    expect(await withTimeout(pending)).toMatchObject({ status: 400, body: {
      type: "external-error", id: 9, error: { code: "connection_expired" },
    } });
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("binds loopback by default and rejects non-loopback hosts", () => {
    const { handlers } = createHandlers();
    expect(() =>
      createExternalApiHttpServer({
        handlers,
        authToken: "secret",
        host: "0.0.0.0",
      }),
    ).toThrow(/loopback/);
  });

  it("requires bearer auth, performs hello negotiation, and reuses shared handlers over /v1/rpc", async () => {
    const { handlers, mocks } = createHandlers();
    httpServer = createExternalApiHttpServer({
      handlers,
      authToken: "secret-token",
      host: "127.0.0.1",
      port: 0,
      serverVersion: "9.9.9",
    });
    const address = await httpServer.listen();
    const base = `http://${address.host}:${address.port}`;

    const noAuth = await postJson(`${base}/v1/hello`, undefined, helloMessage());
    expect(noAuth.status).toBe(401);
    expect(errorFrom(noAuth.body).code).toBe(EXTERNAL_API_ERROR_CODES.unauthorized);

    const badRoute = await postJson(`${base}/v1/other`, "secret-token", {});
    expect(badRoute.status).toBe(404);
    expect(errorFrom(badRoute.body).code).toBe(EXTERNAL_API_ERROR_CODES.methodNotFound);

    const hello = await postJson(`${base}/v1/hello`, "secret-token", {
      ...helloMessage(),
      capabilities: ["sessions.read", "future.capability"],
    });
    expect(hello.status).toBe(200);
    const ack = hello.body as { type: string; connectionId: string; enabledCapabilities: string[]; unsupportedCapabilities: string[] };
    expect(ack.type).toBe("external-hello-ack");
    expect(ack.enabledCapabilities).toEqual(["sessions.read"]);
    expect(ack.unsupportedCapabilities).toEqual(["future.capability"]);

    const missingConnection = await postJson(
      `${base}/v1/rpc`,
      "secret-token",
      { type: "external-request", id: 1, method: EXTERNAL_API_METHODS.serverInfo },
    );
    expect(missingConnection.status).toBe(400);
    expect(errorFrom(missingConnection.body).code).toBe(EXTERNAL_API_ERROR_CODES.connectionNotFound);

    const rpcHeaders = { "x-zcode-external-connection-id": ack.connectionId };
    const info = await postJson(
      `${base}/v1/rpc`,
      "secret-token",
      { type: "external-request", id: 1, method: EXTERNAL_API_METHODS.serverInfo, params: {} },
      rpcHeaders,
    );
    expect(info.status).toBe(200);
    expect(info.body).toMatchObject({
      type: "external-response",
      id: 1,
      result: { serverVersion: "9.9.9", protocolVersion: 1, connectionId: ack.connectionId },
    });

    const list = await postJson(
      `${base}/v1/rpc`,
      "secret-token",
      {
        type: "external-request",
        id: 2,
        method: EXTERNAL_API_METHODS.sessionsList,
        params: { workspace: { workspacePath: WORKSPACE } },
      },
      rpcHeaders,
    );
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({
      type: "external-response",
      result: { sessions: [{ sessionId: "sess_1" }] },
    });
    expect(mocks.listSessions).toHaveBeenCalledTimes(1);

    const blocked = await postJson(
      `${base}/v1/rpc`,
      "secret-token",
      {
        type: "external-request",
        id: 3,
        method: EXTERNAL_API_METHODS.inputSend,
        params: { workspace: { workspacePath: WORKSPACE }, sessionId: "sess_1", text: "hi" },
      },
      rpcHeaders,
    );
    expect(blocked.status).toBe(403);
    expect(errorFrom(blocked.body).code).toBe(EXTERNAL_API_ERROR_CODES.capabilityUnavailable);

    const unknownMethod = await postJson(
      `${base}/v1/rpc`,
      "secret-token",
      { type: "external-request", id: 4, method: "sessions/delete" },
      rpcHeaders,
    );
    expect(unknownMethod.status).toBe(404);
    expect(errorFrom(unknownMethod.body).code).toBe(EXTERNAL_API_ERROR_CODES.methodNotFound);

    const incompatible = await postJson(`${base}/v1/hello`, "secret-token", {
      ...helloMessage(),
      protocolVersion: 3,
      minProtocolVersion: 3,
    });
    expect(incompatible.status).toBe(400);
    expect(errorFrom(incompatible.body).code).toBe(EXTERNAL_API_ERROR_CODES.incompatibleProtocol);

    const downgraded = await postJson(`${base}/v1/hello`, "secret-token", {
      ...helloMessage(),
      protocolVersion: 3,
      minProtocolVersion: 1,
    });
    expect(downgraded.status).toBe(200);
    expect((downgraded.body as { protocolVersion: number }).protocolVersion).toBe(2);
  });

  it("rejects oversized bodies and expired connections with structured errors", async () => {
    let current = 5000;
    const { handlers } = createHandlers();
    httpServer = createExternalApiHttpServer({
      handlers,
      authToken: "secret-token",
      host: "127.0.0.1",
      port: 0,
      serverVersion: "9.9.9",
      maxBodyBytes: 1024,
      connectionTtlMs: 1000,
      now: () => current,
    });
    const address = await httpServer.listen();
    const base = `http://${address.host}:${address.port}`;

    const hello = await postJson(`${base}/v1/hello`, "secret-token", helloMessage());
    expect(hello.status).toBe(200);
    const connectionId = (hello.body as { connectionId: string }).connectionId;
    current += 1001;
    const expired = await postJson(
      `${base}/v1/rpc`,
      "secret-token",
      { type: "external-request", id: 1, method: EXTERNAL_API_METHODS.serverInfo },
      { "x-zcode-external-connection-id": connectionId },
    );
    expect(expired.status).toBe(400);
    expect(errorFrom(expired.body).code).toBe(EXTERNAL_API_ERROR_CODES.connectionExpired);

    const oversized = await postJson(`${base}/v1/hello`, "secret-token", {
      ...helloMessage(),
      clientId: "x".repeat(3000),
    });
    expect(oversized.status).toBe(413);
    expect(errorFrom(oversized.body).code).toBe(EXTERNAL_API_ERROR_CODES.payloadTooLarge);
  });
});

describe("external API stdio transport", () => {
  const servers: ExternalApiStdioServer[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.dispose();
  });

  function startStdio(handlers: ReturnType<typeof createHandlers>["handlers"], extra = {}) {
    const input = new PassThrough();
    const output = new PassThrough();
    const reader = createLineReader(output);
    const server = createExternalApiStdioServer({
      input,
      output,
      handlers,
      serverVersion: "9.9.9",
      connectionId: "conn_stdio",
      ...extra,
    });
    servers.push(server);
    return { input, output, reader, server };
  }

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid maxLineBytes %s before reading any stdio frames",
    (maxLineBytes) => {
      const { handlers } = createHandlers();
      expect(() => startStdio(handlers, { maxLineBytes })).toThrow(RangeError);
    },
  );

  it("requires hello first, ignores unknown capabilities, and reuses shared handlers", async () => {
    const { handlers, mocks } = createHandlers();
    const { input, reader, server } = startStdio(handlers);

    input.write(
      JSON.stringify({
        ...helloMessage(),
        capabilities: ["sessions.read", "unknown.capability"],
      }) + "\n",
    );
    const ack = (await reader.next()) as {
      type: string;
      connectionId: string;
      protocolVersion: number;
      enabledCapabilities: string[];
      unsupportedCapabilities: string[];
    };
    expect(ack).toMatchObject({
      type: "external-hello-ack",
      connectionId: "conn_stdio",
      protocolVersion: 1,
      enabledCapabilities: ["sessions.read"],
      unsupportedCapabilities: ["unknown.capability"],
    });
    expect(server.getConnection()?.enabledCapabilities).toEqual(["sessions.read"]);

    input.write(
      JSON.stringify({
        type: "external-request",
        id: "r1",
        method: EXTERNAL_API_METHODS.sessionsList,
        params: { workspace: { workspacePath: WORKSPACE } },
      }) + "\n",
    );
    const list = await reader.next();
    expect(list).toMatchObject({
      type: "external-response",
      id: "r1",
      result: { sessions: [{ sessionId: "sess_1" }] },
    });
    expect(mocks.listSessions).toHaveBeenCalledTimes(1);

    input.write(
      JSON.stringify({
        type: "external-request",
        id: "r2",
        method: EXTERNAL_API_METHODS.approvalsRespond,
        params: {
          workspace: { workspacePath: WORKSPACE },
          sessionId: "sess_1",
          interactionId: "perm_1",
          answer: { action: "accept" },
        },
      }) + "\n",
    );
    const blocked = await reader.next();
    expect(errorFrom(blocked).code).toBe(EXTERNAL_API_ERROR_CODES.capabilityUnavailable);

    input.write(JSON.stringify({ type: "external-request", id: "r3", method: "unknown/method" }) + "\n");
    const unknown = await reader.next();
    expect(errorFrom(unknown).code).toBe(EXTERNAL_API_ERROR_CODES.methodNotFound);

    input.write("not-json\n");
    const badJson = await reader.next();
    expect(errorFrom(badJson).code).toBe(EXTERNAL_API_ERROR_CODES.invalidRequest);
  });

  it("returns structured incompatibility errors and stops on handshake failure", async () => {
    const { handlers } = createHandlers();
    const { input, reader, server } = startStdio(handlers);

    input.write(JSON.stringify({ type: "external-request", id: 1, method: "server/info" }) + "\n");
    const notHello = await reader.next();
    expect(errorFrom(notHello).code).toBe(EXTERNAL_API_ERROR_CODES.invalidRequest);
    await server.closed;

    const second = startStdio(handlers);
    second.input.write(
      JSON.stringify({ ...helloMessage(), protocolVersion: 3, minProtocolVersion: 3 }) + "\n",
    );
    const incompatible = await second.reader.next();
    const error = errorFrom(incompatible);
    expect(error.code).toBe(EXTERNAL_API_ERROR_CODES.incompatibleProtocol);
    expect(error.details).toMatchObject({ reason: "client_too_new" });
    await second.server.closed;
  });

  it("rejects oversized lines with payload_too_large and closes", async () => {
    const { handlers } = createHandlers();
    const { input, reader, server } = startStdio(handlers, { maxLineBytes: 128 });
    input.write(
      JSON.stringify({
        ...helloMessage(),
        clientId: "x".repeat(200),
      }) + "\n",
    );
    const response = await reader.next();
    expect(errorFrom(response).code).toBe(EXTERNAL_API_ERROR_CODES.payloadTooLarge);
    await server.closed;
  });
});

function makeEvent(seq: number, sessionId = "sess_1", type = "turn.started"): ExternalApiEvent {
  return {
    eventId: `evt_${sessionId}_${seq}`,
    sessionId,
    seq,
    type,
    timestamp: 1000 + seq,
    payload: { seq },
  };
}

function createEventService(initialEvents: ExternalApiEvent[] = []) {
  let events = [...initialEvents];
  const readSessionEvents = vi.fn(
    async (params: { sessionId?: string; afterSeq?: number; limit?: number }) => {
      const afterSeq = params.afterSeq ?? 0;
      const limit = params.limit ?? 100;
      return events
        .filter((event) => event.sessionId === params.sessionId && event.seq > afterSeq)
        .sort((left, right) => left.seq - right.seq)
        .slice(0, limit);
    },
  );
  const service = {
    listSessions: vi.fn(),
    readSession: vi.fn(),
    readSessionEvents,
    sendConversationCommandV4: vi.fn(),
  } as unknown as ExternalApiServicePort;
  return {
    service,
    readSessionEvents,
    addEvent(event: ExternalApiEvent) {
      events.push(event);
    },
    setEvents(next: ExternalApiEvent[]) {
      events = [...next];
    },
  };
}

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await new Promise((resolveWait) => setTimeout(resolveWait, 5));
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs = 3000, label = "operation"): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out: ${label}`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

interface SseFrame {
  event: string;
  data: { type: string; [key: string]: unknown };
}

function parseSseFrames(text: string): SseFrame[] {
  const frames: SseFrame[] = [];
  for (const raw of text.split("\n\n")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    let event = "message";
    const dataLines: string[] = [];
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) continue;
    frames.push({ event, data: JSON.parse(dataLines.join("\n")) as SseFrame["data"] });
  }
  return frames;
}

/** 读取 SSE 流的第一帧后返回 reader；用于流未结束时验证清理。 */
async function readFirstSseFrame(response: Response): Promise<{
  frame: SseFrame;
  cancel(): void;
}> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let parsed: SseFrame | undefined;
  while (!parsed) {
    const result = await withTimeout(reader.read(), 3000, "first SSE frame");
    if (result.done) throw new Error("SSE stream ended before first frame");
    buffer += decoder.decode(result.value, { stream: true });
    const frames = parseSseFrames(buffer);
    if (frames.length > 0) {
      parsed = frames[0]!;
      break;
    }
  }
  return {
    frame: parsed,
    cancel() {
      void reader.cancel().catch(() => undefined);
    },
  };
}

describe("external API events subscription contract", () => {
  it("publishes events.subscribe and accepts external-event/closed frames", () => {
    expect(EXTERNAL_API_SUPPORTED_CAPABILITIES).toContain(EXTERNAL_API_CAPABILITIES.eventsSubscribe);
    const event = makeEvent(3);
    const eventFrame = {
      type: "external-event",
      subscriptionId: "sub_1",
      event,
    };
    const closedFrame = {
      type: "external-subscription-closed",
      subscriptionId: "sub_1",
      reason: "max_events",
    };
    expect(externalApiMessageSchema.parse(eventFrame)).toMatchObject({ type: "external-event" });
    expect(externalApiMessageSchema.parse(closedFrame)).toMatchObject({
      type: "external-subscription-closed",
      reason: "max_events",
    });
  });

  it("keeps unknown capabilities ignored while enabling events.subscribe", async () => {
    const established = establishExternalApiConnection(
      helloMessage({ capabilities: ["events.subscribe", "future.subscribe", "sessions.read"] }),
      { handlers: createHandlers().handlers, serverVersion: "9.9.9", connectionId: "conn_sub" },
    );
    expect(established.ok).toBe(true);
    if (!established.ok) return;
    expect(established.ack.enabledCapabilities).toEqual(["events.subscribe", "sessions.read"]);
    expect(established.ack.unsupportedCapabilities).toEqual(["future.subscribe"]);
  });
});

describe("external API subscription manager and handlers", () => {
  it("polls readSessionEvents with bounded cursor, maxEvents, and emits closed frame", async () => {
    const fake = createEventService([makeEvent(3), makeEvent(4), makeEvent(5)]);
    const manager = createExternalApiSubscriptionManager({
      createSubscriptionId: () => "sub_fixed",
    });
    const handlers = createExternalApiServiceHandlers({
      service: fake.service,
      allowedWorkspaces: [WORKSPACE],
      serverVersion: "9.9.9",
      subscriptions: manager,
    });
    const established = establishExternalApiConnection(helloMessage(), {
      handlers,
      serverVersion: "9.9.9",
      connectionId: "conn_poll",
    });
    expect(established.ok).toBe(true);
    if (!established.ok) return;

    const frames: ExternalApiSubscriptionFrame[] = [];
    const sink: ExternalApiEventSink = {
      ownerId: "owner_poll",
      emit(frame) {
        frames.push(frame);
      },
    };
    const response = await dispatchExternalApiRequest(
      established.connection,
      {
        type: "external-request",
        id: 1,
        method: EXTERNAL_API_METHODS.eventsSubscribe,
        params: {
          workspace: { workspacePath: WORKSPACE },
          sessionId: "sess_1",
          afterSeq: 2,
          limit: 1,
          pollIntervalMs: 10,
          maxEvents: 2,
          maxDurationMs: 3000,
        },
      },
      handlers,
      { eventSink: sink },
    );
    expect(response).toMatchObject({
      type: "external-response",
      id: 1,
      result: {
        subscriptionId: "sub_fixed",
        sessionId: "sess_1",
        afterSeq: 2,
        pollIntervalMs: 10,
        maxEvents: 2,
        maxDurationMs: 3000,
      },
    });

    await waitFor(() => frames.length >= 3);
    expect(frames).toHaveLength(3);
    expect(frames[0]).toMatchObject({
      type: "external-event",
      subscriptionId: "sub_fixed",
      event: { seq: 3 },
    });
    expect(frames[1]).toMatchObject({
      type: "external-event",
      subscriptionId: "sub_fixed",
      event: { seq: 4 },
    });
    expect(frames[2]).toMatchObject({
      type: "external-subscription-closed",
      subscriptionId: "sub_fixed",
      reason: "max_events",
    });
    expect(fake.readSessionEvents).toHaveBeenCalledTimes(2);
    expect(fake.readSessionEvents).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ workspacePath: WORKSPACE, sessionId: "sess_1", afterSeq: 2, limit: 1 }),
    );
    expect(fake.readSessionEvents).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ afterSeq: 3, limit: 1 }),
    );
    expect(manager.size()).toBe(0);
    // 不改写既有的 afterSeq/limit 语义：seq 5 留在日志中未被消费。
    expect(frames.some((frame) => frame.type === "external-event" && frame.event.seq === 5)).toBe(false);
  });

  it("fails dispatch when transport provides no event sink", async () => {
    const fake = createEventService([makeEvent(1)]);
    const handlers = createExternalApiServiceHandlers({
      service: fake.service,
      allowedWorkspaces: [WORKSPACE],
    });
    const established = establishExternalApiConnection(helloMessage(), {
      handlers,
      serverVersion: "9.9.9",
      connectionId: "conn_nosink",
    });
    expect(established.ok).toBe(true);
    if (!established.ok) return;

    const response = await dispatchExternalApiRequest(
      established.connection,
      {
        type: "external-request",
        id: 1,
        method: EXTERNAL_API_METHODS.eventsSubscribe,
        params: { workspace: { workspacePath: WORKSPACE }, sessionId: "sess_1" },
      },
      handlers,
    );
    expect(response).toMatchObject({
      type: "external-error",
      error: { code: EXTERNAL_API_ERROR_CODES.capabilityUnavailable },
    });
  });

  it("applies backpressure: next poll waits until the previous frame write settles", async () => {
    const fake = createEventService([makeEvent(3), makeEvent(4)]);
    let now = 0;
    const manager = createExternalApiSubscriptionManager({
      now: () => now,
      createSubscriptionId: () => "sub_backpressure",
    });
    const handlers = createExternalApiServiceHandlers({
      service: fake.service,
      allowedWorkspaces: [WORKSPACE],
      subscriptions: manager,
    });
    const established = establishExternalApiConnection(helloMessage(), {
      handlers,
      serverVersion: "9.9.9",
      connectionId: "conn_bp",
    });
    expect(established.ok).toBe(true);
    if (!established.ok) return;

    const duration = 3000;
    const poll = 10;
    // 修复原因（2026-12-27）：首帧背压时既不能另起轮询，也不能在截止后继续写同一页的第二帧。
    vi.useFakeTimers();
    try {
      for (const expires of [false, true]) {
        const gate = Promise.withResolvers<void>();
        const frames: ExternalApiSubscriptionFrame[] = [];
        fake.readSessionEvents.mockClear();
        const response = await dispatchExternalApiRequest(established.connection, {
          type: "external-request", id: 1, method: EXTERNAL_API_METHODS.eventsSubscribe,
          params: {
            workspace: { workspacePath: WORKSPACE }, sessionId: "sess_1", afterSeq: 2,
            limit: expires ? 2 : 1, pollIntervalMs: poll, maxEvents: 2, maxDurationMs: duration,
          },
        }, handlers, { eventSink: {
          ownerId: "owner_bp",
          emit(frame) {
            frames.push(frame);
            if (frames.length === 1) return gate.promise;
          },
        } });
        expect(response).toMatchObject({ type: "external-response", result: { subscriptionId: "sub_backpressure" } });
        await vi.advanceTimersByTimeAsync(poll * 2);
        expect(fake.readSessionEvents).toHaveBeenCalledOnce();
        expect(frames).toMatchObject([{ type: "external-event", event: { seq: 3 } }]);
        // 仅调整时钟读数，让已在等待的微任务先于截止定时器恢复。
        if (expires) now += duration;
        gate.resolve();
        await vi.advanceTimersByTimeAsync(poll);
        expect(fake.readSessionEvents).toHaveBeenCalledTimes(expires ? 1 : 2);
        expect(frames).toMatchObject([
          { type: "external-event", event: { seq: 3 } },
          ...(expires ? [] : [{ type: "external-event", event: { seq: 4 } }]),
          { type: "external-subscription-closed", reason: expires ? "max_duration" : "max_events" },
        ]);
        expect(manager.size()).toBe(0);
      }
    } finally {
      manager.dispose();
      vi.useRealTimers();
    }
  });

  it("isolates subscriptions by session and lets unsubscribe stop polling", async () => {
    const fake = createEventService([makeEvent(1, "sess_a")]);
    const manager = createExternalApiSubscriptionManager();
    const handlers = createExternalApiServiceHandlers({
      service: fake.service,
      allowedWorkspaces: [WORKSPACE],
      subscriptions: manager,
    });
    const established = establishExternalApiConnection(helloMessage(), {
      handlers,
      serverVersion: "9.9.9",
      connectionId: "conn_iso",
    });
    expect(established.ok).toBe(true);
    if (!established.ok) return;

    const framesA: ExternalApiSubscriptionFrame[] = [];
    const framesB: ExternalApiSubscriptionFrame[] = [];
    const sinkA: ExternalApiEventSink = { ownerId: "owner_a", emit: (frame) => void framesA.push(frame) };
    const sinkB: ExternalApiEventSink = { ownerId: "owner_b", emit: (frame) => void framesB.push(frame) };

    const subscribeA = await dispatchExternalApiRequest(
      established.connection,
      {
        type: "external-request",
        id: "a",
        method: EXTERNAL_API_METHODS.eventsSubscribe,
        params: {
          workspace: { workspacePath: WORKSPACE },
          sessionId: "sess_a",
          pollIntervalMs: 10,
          maxEvents: 10,
          maxDurationMs: 3000,
        },
      },
      handlers,
      { eventSink: sinkA },
    );
    expect(subscribeA.type).toBe("external-response");
    if (subscribeA.type !== "external-response") return;
    const subscriptionA = subscribeA.result as ExternalApiEventsSubscribeResult;

    const subscribeB = await dispatchExternalApiRequest(
      established.connection,
      {
        type: "external-request",
        id: "b",
        method: EXTERNAL_API_METHODS.eventsSubscribe,
        params: {
          workspace: { workspacePath: WORKSPACE },
          sessionId: "sess_b",
          pollIntervalMs: 10,
          maxEvents: 10,
          maxDurationMs: 3000,
        },
      },
      handlers,
      { eventSink: sinkB },
    );
    expect(subscribeB.type).toBe("external-response");
    if (subscribeB.type !== "external-response") return;
    const subscriptionB = subscribeB.result as ExternalApiEventsSubscribeResult;

    await waitFor(() => framesA.length === 1);
    fake.addEvent(makeEvent(2, "sess_a"));
    fake.addEvent(makeEvent(1, "sess_b"));
    await waitFor(() => framesA.length >= 2 && framesB.length >= 1);
    expect(framesA.every((frame) => frame.type === "external-subscription-closed" || frame.event.sessionId === "sess_a")).toBe(true);
    expect(framesB.every((frame) => frame.type === "external-subscription-closed" || frame.event.sessionId === "sess_b")).toBe(true);

    // 另一条连接的 unsubscribe 不能关闭别人的订阅。
    const otherConnection = establishExternalApiConnection(helloMessage(), {
      handlers,
      serverVersion: "9.9.9",
      connectionId: "conn_other",
    });
    expect(otherConnection.ok).toBe(true);
    if (!otherConnection.ok) return;
    const wrongConnectionUnsubscribe = await dispatchExternalApiRequest(
      otherConnection.connection,
      {
        type: "external-request",
        id: "u0",
        method: EXTERNAL_API_METHODS.eventsUnsubscribe,
        params: { subscriptionId: subscriptionA.subscriptionId },
      },
      handlers,
    );
    expect(wrongConnectionUnsubscribe).toMatchObject({
      type: "external-response",
      result: { subscriptionId: subscriptionA.subscriptionId, closed: false },
    });
    expect(manager.size()).toBe(2);

    for (const [id, subscriptionId] of [
      ["u1", subscriptionB.subscriptionId],
      ["u2", subscriptionA.subscriptionId],
    ] as const) {
      const unsubscribed = await dispatchExternalApiRequest(
        established.connection,
        {
          type: "external-request",
          id,
          method: EXTERNAL_API_METHODS.eventsUnsubscribe,
          params: { subscriptionId },
        },
        handlers,
      );
      expect(unsubscribed).toMatchObject({
        type: "external-response",
        result: { subscriptionId, closed: true },
      });
    }
    expect(manager.size()).toBe(0);
    const callsAtUnsubscribe = fake.readSessionEvents.mock.calls.length;
    await new Promise((resolveWait) => setTimeout(resolveWait, 60));
    expect(fake.readSessionEvents.mock.calls.length).toBe(callsAtUnsubscribe);
  });

  it("emits closed frames for poll failure and maxDuration", async () => {
    const failing = createEventService();
    failing.readSessionEvents.mockRejectedValueOnce(new Error("log unavailable"));
    const failureManager = createExternalApiSubscriptionManager({
      createSubscriptionId: () => "sub_fail",
    });
    const failureHandlers = createExternalApiServiceHandlers({
      service: failing.service,
      allowedWorkspaces: [WORKSPACE],
      subscriptions: failureManager,
    });
    const established = establishExternalApiConnection(helloMessage(), {
      handlers: failureHandlers,
      serverVersion: "9.9.9",
      connectionId: "conn_fail",
    });
    expect(established.ok).toBe(true);
    if (!established.ok) return;

    const failureFrames: ExternalApiSubscriptionFrame[] = [];
    await dispatchExternalApiRequest(
      established.connection,
      {
        type: "external-request",
        id: 1,
        method: EXTERNAL_API_METHODS.eventsSubscribe,
        params: {
          workspace: { workspacePath: WORKSPACE },
          sessionId: "sess_1",
          pollIntervalMs: 10,
          maxEvents: 5,
          maxDurationMs: 3000,
        },
      },
      failureHandlers,
      { eventSink: { ownerId: "owner_fail", emit: (frame) => void failureFrames.push(frame) } },
    );
    await waitFor(() => failureFrames.length === 1);
    expect(failureFrames[0]).toMatchObject({
      type: "external-subscription-closed",
      subscriptionId: "sub_fail",
      reason: "poll_failed",
      message: "Event source unavailable",
    });
    expect(failureManager.size()).toBe(0);

    const idle = createEventService();
    const durationManager = createExternalApiSubscriptionManager({
      createSubscriptionId: () => "sub_duration",
    });
    const durationHandlers = createExternalApiServiceHandlers({
      service: idle.service,
      allowedWorkspaces: [WORKSPACE],
      subscriptions: durationManager,
    });
    const durationFrames: ExternalApiSubscriptionFrame[] = [];
    await dispatchExternalApiRequest(
      established.connection,
      {
        type: "external-request",
        id: 2,
        method: EXTERNAL_API_METHODS.eventsSubscribe,
        params: {
          workspace: { workspacePath: WORKSPACE },
          sessionId: "sess_1",
          pollIntervalMs: 1000,
          maxEvents: 5,
          maxDurationMs: 30,
        },
      },
      durationHandlers,
      { eventSink: { ownerId: "owner_duration", emit: (frame) => void durationFrames.push(frame) } },
    );
    await waitFor(() => durationFrames.length === 1);
    expect(durationFrames[0]).toMatchObject({
      type: "external-subscription-closed",
      subscriptionId: "sub_duration",
      reason: "max_duration",
    });
    expect(idle.readSessionEvents).not.toHaveBeenCalled();
    expect(durationManager.size()).toBe(0);
  });

  it("cancels active subscriptions when the event sink signal aborts", async () => {
    const fake = createEventService();
    const manager = createExternalApiSubscriptionManager();
    const handlers = createExternalApiServiceHandlers({
      service: fake.service,
      allowedWorkspaces: [WORKSPACE],
      subscriptions: manager,
    });
    const established = establishExternalApiConnection(helloMessage(), {
      handlers,
      serverVersion: "9.9.9",
      connectionId: "conn_abort",
    });
    expect(established.ok).toBe(true);
    if (!established.ok) return;

    const abortController = new AbortController();
    const frames: ExternalApiSubscriptionFrame[] = [];
    await dispatchExternalApiRequest(
      established.connection,
      {
        type: "external-request",
        id: 1,
        method: EXTERNAL_API_METHODS.eventsSubscribe,
        params: {
          workspace: { workspacePath: WORKSPACE },
          sessionId: "sess_1",
          pollIntervalMs: 1000,
          maxDurationMs: 5000,
        },
      },
      handlers,
      {
        eventSink: {
          ownerId: "owner_abort",
          signal: abortController.signal,
          emit: (frame) => void frames.push(frame),
        },
      },
    );
    expect(manager.size()).toBe(1);
    abortController.abort();
    expect(manager.size()).toBe(0);
    await new Promise((resolveWait) => setTimeout(resolveWait, 30));
    expect(frames).toHaveLength(0);
  });
});

describe("external API stdio event subscription push", () => {
  const servers: ExternalApiStdioServer[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) server.dispose();
  });

  function startStdio(
    handlers: ReturnType<typeof createExternalApiServiceHandlers>,
    extra = {},
  ) {
    const input = new PassThrough();
    const output = new PassThrough();
    const reader = createLineReader(output);
    const server = createExternalApiStdioServer({
      input,
      output,
      handlers,
      serverVersion: "9.9.9",
      connectionId: "conn_stdio_sub",
      ...extra,
    });
    servers.push(server);
    return { input, output, reader, server };
  }

  it.each(["eof", "output-error", "output-close"])("aborts an opening observer on %s without awaiting the ACK", async (cause) => {
    const { handlers, scoped, dispose, detach, fake } = scopedFixture();
    let release!: () => void;
    scoped.subscribeConversationV4.mockImplementationOnce(() => new Promise((resolveAck) => {
      release = () => resolveAck({ ack: { mode: "snapshot", subscriptionId: "late", logEpoch: "log-1" } });
    }));
    const { input, output, reader, server } = startStdio(handlers);
    input.write(`${JSON.stringify(helloMessage())}\n`);
    expect(await reader.next()).toMatchObject({ type: "external-hello-ack" });
    const request = { type: "external-request", id: 1, method: "events/subscribe",
      params: { workspace: { workspacePath: WORKSPACE }, sessionId: "sess_1" } };
    input.write(`${JSON.stringify(request)}\n${JSON.stringify({ ...request, id: 2 })}\n`);
    await waitFor(() => Boolean(release));
    if (cause === "eof") input.end();
    else output.destroy(cause === "output-error" ? new Error("broken pipe") : undefined);
    await withTimeout(server.closed);
    server.dispose();
    release();
    await waitFor(() => dispose.mock.calls.length > 0);
    expect(server.getConnection()).toBeUndefined();
    expect(dispose).toHaveBeenCalledOnce();
    expect(detach).toHaveBeenCalledOnce();
    expect(scoped.subscribeConversationV4).toHaveBeenCalledOnce();
    expect(fake.mocks.readSessionEvents).not.toHaveBeenCalled();
  });

  it("does not poll before the stdio response drains and removes drain listeners on disposal", async () => {
    const { handlers, fake, dispose } = scopedFixture();
    const { input, output, reader, server } = startStdio(handlers);
    input.write(`${JSON.stringify(helloMessage())}\n`);
    await reader.next();
    const blocked = vi.spyOn(output, "write").mockReturnValueOnce(false);
    try {
      input.write(`${JSON.stringify({ type: "external-request", id: 1, method: "events/subscribe",
        params: { workspace: { workspacePath: WORKSPACE }, sessionId: "sess_1", afterSeq: 2 },
      })}\n`);
      await waitFor(() => output.listenerCount("drain") > 0);
      expect(fake.mocks.readSessionEvents).not.toHaveBeenCalled();
      server.dispose();
      await withTimeout(server.closed);
      expect(output.listenerCount("drain")).toBe(0);
      expect(dispose).toHaveBeenCalledOnce();
    } finally {
      blocked.mockRestore();
    }
  });

  it("wakes on matching owner frames, reads real events once and releases scoped observation", async () => {
    const { handlers, fake, notify, dispose, detach } = scopedFixture();
    fake.mocks.readSession.mockResolvedValueOnce({ ...sampleSnapshot, runtime: { ...sampleSnapshot.runtime, eventSeq: 2 } });
    const foregroundExecutionId = "observed-via-owner-subscription";
    const event = { ...sampleEvent, payload: { ...sampleEvent.payload, foregroundExecutionId } };
    fake.mocks.readSessionEvents.mockResolvedValueOnce([]).mockResolvedValueOnce([event]);
    const { input, reader } = startStdio(handlers);
    input.write(`${JSON.stringify(helloMessage({ protocolVersion: 2 }))}\n`);
    await reader.next();
    input.write(`${JSON.stringify({
      type: "external-request", method: "events/subscribe", id: 1,
      params: { workspace: { workspacePath: WORKSPACE }, sessionId: "sess_1", afterSeq: 2, pollIntervalMs: 60000, maxEvents: 1 },
    })}\n`);
    expect(await reader.next()).toMatchObject({ type: "external-response" });
    await waitFor(() => fake.mocks.readSessionEvents.mock.calls.length === 1);
    notify("stale");
    await new Promise<void>((resolveNext) => setImmediate(resolveNext));
    expect(fake.mocks.readSessionEvents).toHaveBeenCalledTimes(1);
    notify("owner-sub");
    notify("owner-sub");
    expect(await reader.next()).toMatchObject({ type: "external-event", event: { eventId: "evt_1", seq: 3, payload: { foregroundExecutionId } } });
    expect(await reader.next()).toMatchObject({ type: "external-subscription-closed", reason: "max_events" });
    expect(fake.mocks.readSessionEvents).toHaveBeenCalledTimes(2);
    expect(detach).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("pushes external-event frames after the response and cleans up on unsubscribe/dispose", async () => {
    const fake = createEventService();
    const manager = createExternalApiSubscriptionManager();
    const handlers = createExternalApiServiceHandlers({
      service: fake.service,
      allowedWorkspaces: [WORKSPACE],
      subscriptions: manager,
    });
    const { input, reader, server } = startStdio(handlers);

    input.write(JSON.stringify(helloMessage({ capabilities: ["events.subscribe"] })) + "\n");
    await reader.next();
    expect(server.getConnection()?.enabledCapabilities).toEqual(["events.subscribe"]);

    input.write(
      JSON.stringify({
        type: "external-request",
        id: "sub-1",
        method: EXTERNAL_API_METHODS.eventsSubscribe,
        params: {
          workspace: { workspacePath: WORKSPACE },
          sessionId: "sess_1",
          afterSeq: 6,
          pollIntervalMs: 15,
          maxEvents: 10,
          maxDurationMs: 3000,
        },
      }) + "\n",
    );
    const subscribeResponse = (await reader.next()) as {
      type: string;
      id: string;
      result: ExternalApiEventsSubscribeResult;
    };
    expect(subscribeResponse).toMatchObject({
      type: "external-response",
      id: "sub-1",
      result: { sessionId: "sess_1", pollIntervalMs: 15, maxEvents: 10, maxDurationMs: 3000 },
    });
    const subscriptionId = subscribeResponse.result.subscriptionId;
    expect(manager.size()).toBe(1);

    fake.addEvent(makeEvent(7));
    const eventFrame = (await reader.next()) as ExternalApiSubscriptionFrame;
    expect(eventFrame).toMatchObject({
      type: "external-event",
      subscriptionId,
      event: { eventId: "evt_sess_1_7", seq: 7 },
    });

    input.write(
      JSON.stringify({
        type: "external-request",
        id: "unsub-1",
        method: EXTERNAL_API_METHODS.eventsUnsubscribe,
        params: { subscriptionId },
      }) + "\n",
    );
    const unsubscribeResponse = await reader.next();
    expect(unsubscribeResponse).toMatchObject({
      type: "external-response",
      id: "unsub-1",
      result: { subscriptionId, closed: true },
    });
    expect(manager.size()).toBe(0);

    // 新订阅在 stdio 关闭时也要清理，不留悬挂轮询定时器。
    input.write(
      JSON.stringify({
        type: "external-request",
        id: "sub-2",
        method: EXTERNAL_API_METHODS.eventsSubscribe,
        params: {
          workspace: { workspacePath: WORKSPACE },
          sessionId: "sess_1",
          pollIntervalMs: 1000,
          maxDurationMs: 5000,
        },
      }) + "\n",
    );
    const secondSubscribe = await reader.next();
    expect(secondSubscribe).toMatchObject({ type: "external-response", id: "sub-2" });
    expect(manager.size()).toBe(1);
    server.dispose();
    expect(manager.size()).toBe(0);
  });
});

describe("external API HTTP event subscription SSE", () => {
  let httpServer: ExternalApiHttpServer | undefined;

  afterEach(async () => {
    await httpServer?.close();
    httpServer = undefined;
  });

  it("requires auth, rejects non-subscribe requests, and streams frames over SSE", async () => {
    const fake = createEventService([makeEvent(3), makeEvent(4)]);
    const manager = createExternalApiSubscriptionManager();
    const handlers = createExternalApiServiceHandlers({
      service: fake.service,
      allowedWorkspaces: [WORKSPACE],
      serverVersion: "9.9.9",
      subscriptions: manager,
    });
    httpServer = createExternalApiHttpServer({
      handlers,
      authToken: "secret-token",
      host: "127.0.0.1",
      port: 0,
      serverVersion: "9.9.9",
    });
    const address = await httpServer.listen();
    const base = `http://${address.host}:${address.port}`;

    const noAuth = await postJson(
      `${base}/v1/events`,
      undefined,
      { type: "external-request", id: 1, method: EXTERNAL_API_METHODS.eventsSubscribe, params: {} },
    );
    expect(noAuth.status).toBe(401);
    expect(errorFrom(noAuth.body).code).toBe(EXTERNAL_API_ERROR_CODES.unauthorized);

    const hello = await postJson(
      `${base}/v1/hello`,
      "secret-token",
      helloMessage({ capabilities: ["events.subscribe"] }),
    );
    expect(hello.status).toBe(200);
    const connectionId = (hello.body as { connectionId: string }).connectionId;
    const rpcHeaders = { "x-zcode-external-connection-id": connectionId };

    const wrongMethod = await postJson(
      `${base}/v1/events`,
      "secret-token",
      { type: "external-request", id: 1, method: EXTERNAL_API_METHODS.serverInfo, params: {} },
      rpcHeaders,
    );
    expect(wrongMethod.status).toBe(400);
    expect(errorFrom(wrongMethod.body).code).toBe(EXTERNAL_API_ERROR_CODES.invalidRequest);

    const missingCapability = await postJson(
      `${base}/v1/rpc`,
      "secret-token",
      {
        type: "external-request",
        id: 2,
        method: EXTERNAL_API_METHODS.eventsSubscribe,
        params: { workspace: { workspacePath: WORKSPACE }, sessionId: "sess_1" },
      },
      rpcHeaders,
    );
    // /v1/rpc 是一次性请求，不提供事件推送出口：不能静默建立无出口订阅。
    expect(missingCapability.status).toBe(403);
    expect(errorFrom(missingCapability.body).code).toBe(
      EXTERNAL_API_ERROR_CODES.capabilityUnavailable,
    );

    const abortController = new AbortController();
    const response = await withTimeout(
      fetch(`${base}/v1/events`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer secret-token",
          ...rpcHeaders,
        },
        body: JSON.stringify({
          type: "external-request",
          id: "sse-1",
          method: EXTERNAL_API_METHODS.eventsSubscribe,
          params: {
            workspace: { workspacePath: WORKSPACE },
            sessionId: "sess_1",
            afterSeq: 2,
            limit: 1,
            pollIntervalMs: 10,
            maxEvents: 2,
            maxDurationMs: 3000,
          },
        }),
        signal: abortController.signal,
      }),
      3000,
      "SSE connect",
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const text = await withTimeout(response.text(), 3000, "SSE body");
    const frames = parseSseFrames(text);
    expect(frames.map((frame) => frame.event)).toEqual([
      "external-response",
      "external-event",
      "external-event",
      "external-subscription-closed",
    ]);
    expect(frames[0]!.data).toMatchObject({
      type: "external-response",
      id: "sse-1",
      result: { sessionId: "sess_1", afterSeq: 2, maxEvents: 2 },
    });
    expect(frames[1]!.data).toMatchObject({ type: "external-event", event: { seq: 3 } });
    expect(frames[2]!.data).toMatchObject({ type: "external-event", event: { seq: 4 } });
    expect(frames[3]!.data).toMatchObject({
      type: "external-subscription-closed",
      reason: "max_events",
    });
    expect(manager.size()).toBe(0);
  });

  it.each(["unsubscribe", "expire"])("ends the SSE stream on %s without a subsequent poll", async (operation) => {
    const { handlers, dispose } = scopedFixture();
    let now = 0;
    httpServer = createExternalApiHttpServer({ handlers, authToken: "local-test", port: 0, connectionTtlMs: 10000, now: () => now });
    const address = await httpServer.listen();
    const base = `http://${address.host}:${address.port}`;
    const hello = await postJson(`${base}/v1/hello`, "local-test", helloMessage());
    const connectionId = (hello.body as { connectionId: string }).connectionId;
    const headers = { "x-zcode-external-connection-id": connectionId };
    const response = await fetch(`${base}/v1/events`, {
      method: "POST", headers: { ...headers, authorization: "Bearer local-test" },
      body: JSON.stringify({ type: "external-request", id: 1, method: "events/subscribe",
        params: { sessionId: "sess_1", workspace: { workspacePath: WORKSPACE }, afterSeq: 3, pollIntervalMs: 60000 } }),
    });
    const reader = response.body!.getReader();
    const first = parseSseFrames(new TextDecoder().decode((await withTimeout(reader.read())).value))[0]!;
    const { subscriptionId } = first.data.result as { subscriptionId: string };
    if (operation === "expire") {
      now = 10001;
      expect(httpServer.registry.get(connectionId).expired).toBe(true);
    } else {
      const cancelled = await postJson(`${base}/v1/rpc`, "local-test", {
        type: "external-request", id: 2, method: "events/unsubscribe", params: { subscriptionId },
      }, headers);
      expect(cancelled.body).toMatchObject({ result: { closed: true } });
    }
    expect((await withTimeout(reader.read())).done).toBe(true);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("cleans up subscriptions when the SSE client disconnects", async () => {
    const fake = createEventService();
    const manager = createExternalApiSubscriptionManager();
    const handlers = createExternalApiServiceHandlers({
      service: fake.service,
      allowedWorkspaces: [WORKSPACE],
      serverVersion: "9.9.9",
      subscriptions: manager,
    });
    httpServer = createExternalApiHttpServer({
      handlers,
      authToken: "secret-token",
      host: "127.0.0.1",
      port: 0,
      serverVersion: "9.9.9",
    });
    const address = await httpServer.listen();
    const base = `http://${address.host}:${address.port}`;

    const hello = await postJson(
      `${base}/v1/hello`,
      "secret-token",
      helloMessage({ capabilities: ["events.subscribe"] }),
    );
    const connectionId = (hello.body as { connectionId: string }).connectionId;
    const abortController = new AbortController();
    const response = await withTimeout(
      fetch(`${base}/v1/events`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer secret-token",
          "x-zcode-external-connection-id": connectionId,
        },
        body: JSON.stringify({
          type: "external-request",
          id: "sse-close",
          method: EXTERNAL_API_METHODS.eventsSubscribe,
          params: {
            workspace: { workspacePath: WORKSPACE },
            sessionId: "sess_1",
            pollIntervalMs: 1000,
            maxEvents: 10,
            maxDurationMs: 5000,
          },
        }),
        signal: abortController.signal,
      }),
      3000,
      "SSE connect cleanup",
    );
    expect(response.status).toBe(200);
    const { frame, cancel } = await readFirstSseFrame(response);
    expect(frame.event).toBe("external-response");
    expect(manager.size()).toBe(1);

    cancel();
    abortController.abort();
    await waitFor(() => manager.size() === 0);
    expect(manager.size()).toBe(0);
  });
});

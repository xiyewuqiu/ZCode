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
  negotiateExternalApiHello,
  type ExternalApiError,
  type ExternalApiEvent,
  type ExternalApiEventsSubscribeResult,
  type ExternalApiHelloMessage,
} from "@zcode/shared";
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
  runtime: {},
  messages: [],
};

const sampleEvent = {
  eventId: "evt_1",
  sessionId: "sess_1",
  turnId: "turn_1",
  seq: 3,
  timestamp: 123,
  type: "turn.started",
  payload: { input: "hello" },
};

function createFakeService() {
  const listSessions = vi.fn(async () => [sampleSessionInfo]);
  const readSession = vi.fn(async () => sampleSnapshot);
  const readSessionEvents = vi.fn(async () => [sampleEvent]);
  const sendConversationCommandV4 = vi.fn(async (params: { envelope: { commandId: string } }) => ({
    commandId: params.envelope.commandId,
    status: "accepted",
    revisionAtDecision: 7,
  }));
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
        capabilities: ["sessions.read", "future.capability", "sessions.read"],
      }),
      { serverVersion: "9.9.9", connectionId: "conn_1" },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.ack.protocolVersion).toBe(1);
    expect(result.ack.connectionId).toBe("conn_1");
    expect(result.ack.capabilities).toEqual([...EXTERNAL_API_SUPPORTED_CAPABILITIES].sort());
    expect(result.ack.enabledCapabilities).toEqual(["sessions.read"]);
    expect(result.ack.unsupportedCapabilities).toEqual(["future.capability"]);
  });

  it("downgrades a newer client when it accepts the older protocol", () => {
    const result = negotiateExternalApiHello(
      helloMessage({ protocolVersion: 2, minProtocolVersion: 1 }),
      { serverVersion: "9.9.9", connectionId: "conn_down" },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.ack.protocolVersion).toBe(1);
  });

  it("returns structured incompatible_protocol when version ranges do not overlap", () => {
    const tooNew = negotiateExternalApiHello(
      helloMessage({ protocolVersion: 2, minProtocolVersion: 2 }),
      { serverVersion: "9.9.9", connectionId: "conn_new" },
    );
    expect(tooNew.ok).toBe(false);
    if (tooNew.ok) return;
    expect(tooNew.error.code).toBe(EXTERNAL_API_ERROR_CODES.incompatibleProtocol);
    expect(tooNew.error.details).toMatchObject({
      reason: "client_too_new",
      clientProtocolVersion: 2,
      clientMinProtocolVersion: 2,
      serverMinProtocolVersion: 1,
      serverMaxProtocolVersion: 1,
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
    const fake = createFakeService();
    const handlers = createExternalApiServiceHandlers({
      service: fake.service,
      allowedWorkspaces: [WORKSPACE],
      serverVersion: "9.9.9",
      now: () => 555,
      createCommandId: () => "cmd-fixed",
    });
    const established = establishExternalApiConnection(helloMessage(), {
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
    expect(fake.mocks.listSessions).toHaveBeenCalledWith(
      expect.objectContaining({ workspacePath: WORKSPACE, limit: 5 }),
    );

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
      async (params: { envelope: { commandId: string; type: string; payload: unknown } }) => {
        if (params.envelope.type === "createSession") {
          return {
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
          commandId: params.envelope.commandId,
          status: "accepted",
          revisionAtDecision: 8,
        };
      },
    );
    const handlers = createExternalApiServiceHandlers({
      service: {
        listSessions: vi.fn(),
        readSession: vi.fn(),
        readSessionEvents: vi.fn(),
        sendConversationCommandV4,
      } as unknown as ExternalApiServicePort,
      allowedWorkspaces: [WORKSPACE],
      serverVersion: "9.9.9",
      now: () => 555,
      createCommandId: () => "cmd-fixed",
    });

    // 未声明 sessions.write 的旧客户端不启用新能力。
    const legacy = establishExternalApiConnection(
      helloMessage({ capabilities: ["sessions.read"] }),
      { serverVersion: "9.9.9", connectionId: "conn_legacy" },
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
      helloMessage({ capabilities: ["sessions.write"] }),
      { serverVersion: "9.9.9", connectionId: "conn_lifecycle" },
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
          workspace: { workspacePath: WORKSPACE, workspaceIdentity: "remote:ssh:box" },
          sessionId: "sess_hint",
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
        envelope: expect.objectContaining({
          commandId: "cmd-create",
          clientId: "external:client-a",
          sessionId: null,
          type: "createSession",
          payload: {
            workspaceId: "remote:ssh:box",
            sessionId: "sess_hint",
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

    const failureHandlers = {
      "test/request-error": {
        handle: () => {
          throw ExternalApiRequestError.invalidRequest("bad input", { field: "x" });
        },
      },
      "test/handler-error": {
        handle: () => {
          throw new Error("boom");
        },
      },
      "test/invalid-result": {
        resultSchema: externalApiHelloMessageSchema,
        handle: () => ({ ok: true }),
      },
    };
    const requestError = await dispatchExternalApiRequest(
      connection,
      { type: "external-request", id: 4, method: "test/request-error" },
      failureHandlers,
    );
    expect(errorFrom(requestError)).toMatchObject({
      code: EXTERNAL_API_ERROR_CODES.invalidRequest,
      message: "bad input",
      details: { field: "x" },
    });
    const handlerError = await dispatchExternalApiRequest(
      connection,
      { type: "external-request", id: 5, method: "test/handler-error" },
      failureHandlers,
    );
    expect(errorFrom(handlerError)).toMatchObject({ code: EXTERNAL_API_ERROR_CODES.handlerFailed });
    const invalidResult = await dispatchExternalApiRequest(
      connection,
      { type: "external-request", id: 6, method: "test/invalid-result" },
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

describe("external API HTTP transport", () => {
  let httpServer: ExternalApiHttpServer | undefined;

  afterEach(async () => {
    await httpServer?.close();
    httpServer = undefined;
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
      protocolVersion: 2,
      minProtocolVersion: 2,
    });
    expect(incompatible.status).toBe(400);
    expect(errorFrom(incompatible.body).code).toBe(EXTERNAL_API_ERROR_CODES.incompatibleProtocol);

    const downgraded = await postJson(`${base}/v1/hello`, "secret-token", {
      ...helloMessage(),
      protocolVersion: 2,
      minProtocolVersion: 1,
    });
    expect(downgraded.status).toBe(200);
    expect((downgraded.body as { protocolVersion: number }).protocolVersion).toBe(1);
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
      JSON.stringify({ ...helloMessage(), protocolVersion: 2, minProtocolVersion: 2 }) + "\n",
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
      { serverVersion: "9.9.9", connectionId: "conn_sub" },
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
    const manager = createExternalApiSubscriptionManager({
      createSubscriptionId: () => "sub_backpressure",
    });
    const handlers = createExternalApiServiceHandlers({
      service: fake.service,
      allowedWorkspaces: [WORKSPACE],
      subscriptions: manager,
    });
    const established = establishExternalApiConnection(helloMessage(), {
      serverVersion: "9.9.9",
      connectionId: "conn_bp",
    });
    expect(established.ok).toBe(true);
    if (!established.ok) return;

    const abortController = new AbortController();
    const frames: ExternalApiSubscriptionFrame[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolveGate) => {
      releaseFirst = resolveGate;
    });
    let heldFirst = false;
    const sink: ExternalApiEventSink = {
      ownerId: "owner_bp",
      signal: abortController.signal,
      emit(frame) {
        frames.push(frame);
        if (frame.type === "external-event" && !heldFirst) {
          heldFirst = true;
          return firstGate;
        }
      },
    };
    await dispatchExternalApiRequest(
      established.connection,
      {
        type: "external-request",
        id: 1,
        method: EXTERNAL_API_METHODS.eventsSubscribe,
        params: {
          workspace: { workspacePath: WORKSPACE },
          sessionId: "sess_1",
          limit: 1,
          pollIntervalMs: 10,
          maxEvents: 2,
          maxDurationMs: 3000,
        },
      },
      handlers,
      { eventSink: sink },
    );

    await waitFor(() => frames.length === 1);
    await new Promise((resolveWait) => setTimeout(resolveWait, 60));
    // 第一帧写回未完成：不安排下一轮轮询，也不在内存里攒事件。
    expect(fake.readSessionEvents).toHaveBeenCalledTimes(1);
    expect(frames).toHaveLength(1);

    releaseFirst();
    await waitFor(() => fake.readSessionEvents.mock.calls.length >= 2 && frames.length >= 3);
    expect(frames.map((frame) => frame.type)).toEqual([
      "external-event",
      "external-event",
      "external-subscription-closed",
    ]);
    expect(manager.size()).toBe(0);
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
      message: "log unavailable",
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

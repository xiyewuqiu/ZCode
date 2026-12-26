import { PassThrough } from "node:stream";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EXTERNAL_API_CAPABILITIES,
  EXTERNAL_API_ERROR_CODES,
  EXTERNAL_API_METHODS,
  EXTERNAL_API_SUPPORTED_CAPABILITIES,
  externalApiHelloMessageSchema,
  negotiateExternalApiHello,
  type ExternalApiError,
  type ExternalApiHelloMessage,
} from "@zcode/shared";
import {
  createExternalApiConnectionRegistry,
  createExternalApiHttpServer,
  createExternalApiServiceHandlers,
  createExternalApiStdioServer,
  dispatchExternalApiRequest,
  establishExternalApiConnection,
  ExternalApiRequestError,
  type ExternalApiHttpServer,
  type ExternalApiServicePort,
  type ExternalApiStdioServer,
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

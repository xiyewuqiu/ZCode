import { describe, expect, it, vi } from "vitest";
import {
  createRootTraceContext,
  createSessionId,
  createToolCallId,
  createTurnId,
} from "@zcode/contracts";
import {
  createToolExecutor,
  createToolRegistry,
  defaultPermissionConfig,
  PermissionService,
  registerBuiltInTools,
} from "@zcode/core";
import { appControlCancelMethod, appControlProtocol } from "@zcode/shared";
import {
  createAppSessionControlBinding,
  type AppSessionControlBindingOptions,
} from "../../src/session-control/index.js";
import type { AppTrustedContext } from "@zcode/session-control/contracts";

const rootSession = { kind: "app" as const, workspacePath: "/workspace", sessionId: "caller" };
const ctx: AppTrustedContext = {
  callerId: "caller",
  rootSession,
  allowedScopes: [{ ...rootSession, scope: "workspace" }],
  traceId: "trace",
  turnId: "turn",
  toolCallId: "call",
};

describe("SendToSession through the App executor and reverse RPC", () => {
  const sessionId = createSessionId("caller");
  const turnId = createTurnId("send");
  const first = createToolCallId("first");
  const retry = createToolCallId("retry");
  const target = { ...rootSession, sessionId: createSessionId("target") };
  const input = { sessionId: target.sessionId, prompt: "continue" };
  const endpoint = appControlProtocol.sendToSession;

  function fixture() {
    type RequestClient = AppSessionControlBindingOptions["requestClient"];
    const requestClient = vi.fn<RequestClient>();
    const sessionControl = createAppSessionControlBinding({
      requestClient: requestClient as RequestClient,
      sessionId,
      workspacePath: rootSession.workspacePath,
    });
    const traceContext = createRootTraceContext({ sessionId, turnId });
    const registry = createToolRegistry();
    registerBuiltInTools(registry, { sessionControlKind: sessionControl.kind });
    const executor = createToolExecutor({
      registry,
      permissionService: new PermissionService(defaultPermissionConfig),
      emitEvent: async () => undefined,
      sessionId,
      turnId,
      traceContext,
      mode: "yolo",
      workingDirectory: rootSession.workspacePath,
      workspaceRoot: rootSession.workspacePath,
      sessionControl,
    });
    const send = (id: string, retryOf?: string, signal?: AbortSignal) =>
      executor.execute(
        { id, name: "SendToSession", input: retryOf ? { ...input, retryOf } : { ...input } },
        { traceContext, signal },
      );
    return { requestClient, registry, send, traceContext };
  }

  it("returns a lost ACK's identity to the model and keeps it on an inconclusive retry", async () => {
    const { requestClient, send, traceContext } = fixture();
    requestClient
      .mockRejectedValueOnce(new Error("private transport details"))
      .mockResolvedValueOnce({ ok: true, result: {} });

    // 只能从模型收到的错误里取原号；第二次 RPC 换 callId，写请求不能跟着换号。
    let retryOf: string | undefined;
    for (const [index, id] of [first, retry].entries()) {
      const result = await send(id, retryOf);
      expect(requestClient).toHaveBeenCalledTimes(index + 1);
      expect(requestClient).toHaveBeenNthCalledWith(
        index + 1,
        endpoint.method,
        { callerSessionId: sessionId, callId: id, turnId, input: { ...input, requestId: first } },
        endpoint.result,
        expect.objectContaining({ trace: { traceId: traceContext.traceId } }),
      );
      expect(result.success).toBe(false);
      const text = String(result.modelContent ?? result.error?.message);
      expect(text).toMatch(/result unknown.*`retryOf`.*Do not start a new request/);
      expect(text).not.toContain("private transport details");
      retryOf = /requestId=(\S+)/.exec(text)?.[1];
      expect(retryOf).toBe(first);
    }
  });

  it("reports explicit Host refusal without telling the model to reconcile", async () => {
    const { requestClient, send } = fixture();
    requestClient.mockResolvedValueOnce({
      ok: false,
      error: { code: "forbidden", message: "wrong source" },
    });
    const result = await send(first);
    expect(requestClient).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(false);
    const text = result.modelContent ?? result.error?.message;
    expect(text).toContain("wrong source");
    expect(text).not.toMatch(/unknown|requestId=|retryOf|may already have been admitted/);
  });

  it("cancels only the in-flight RPC and leaves admission unknown under the original id", async () => {
    const { requestClient, send } = fixture();
    const controller = new AbortController();
    requestClient
      .mockImplementationOnce((_method, _params, _schema, options) =>
        new Promise<never>((_resolve, reject) => {
          const signal = options?.signal;
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      )
      .mockResolvedValueOnce({ cancelled: true });
    const pending = send(retry, first, controller.signal);
    await vi.waitFor(() => expect(requestClient).toHaveBeenCalledTimes(1));
    controller.abort();
    const result = await pending;
    expect(requestClient.mock.calls[0]?.[3]?.signal?.aborted).toBe(true);
    expect(requestClient.mock.calls.map(([method, params]) => [method, params])).toEqual([
      [
        endpoint.method,
        { callerSessionId: sessionId, callId: retry, turnId, input: { ...input, requestId: first } },
      ],
      [appControlCancelMethod, { callerSessionId: sessionId, callId: retry }],
    ]);
    expect(result.success).toBe(false);
    const text = result.modelContent ?? result.error?.message;
    expect(text).toContain("may already have been admitted");
    expect(text).toContain(`requestId=${first}`);
    expect(text).toContain("`retryOf`");
    expect(text).not.toContain(`requestId=${retry}`);
  });

  it.each(["start_now", "queued"] as const)(
    "projects accepted/%s as a receipt to observe, not a completed execution",
    async (delivery) => {
      const { requestClient, registry, send } = fixture();
      const receipt = {
        requestId: first,
        session: target,
        operation: { session: target, sessionId: target.sessionId, commandId: "command" },
        admission: "accepted",
        delivery,
      };
      requestClient.mockResolvedValueOnce({ ok: true, result: receipt });
      const result = await send(first);
      expect(requestClient).toHaveBeenCalledTimes(1);
      expect(result.success).toBe(true);
      expect(JSON.parse(String(result.modelContent))).toEqual(receipt);
      expect(registry.toContracts().find((tool) => tool.name === "SendToSession")?.description)
        .toContain("Accepted or queued means admitted, not completed. Wait for the returned operation");
    },
  );
});

describe("App session control reverse RPC", () => {
  it("uses the actual connection and bound root identity, with strict typed response", async () => {
    const searchScope = {
      scopes: [{ kind: "app", scope: "project", projectId: "novel", sourceServerId: "source" }],
      unavailableSources: [{ sourceServerId: "remote", reason: "disconnected" }],
    };
    const result = { sessions: [], searchScope };
    const requestClient = vi.fn(async () => ({ ok: true, result }));
    const binding = createAppSessionControlBinding({
      requestClient: requestClient as never,
      sessionId: "caller",
      workspacePath: "/workspace",
    });
    await expect(binding.control.listSessions(ctx, {})).resolves.toEqual(result);
    expect(requestClient).toHaveBeenCalledWith(
      appControlProtocol.listSessions.method,
      { callerSessionId: "caller", callId: "call", turnId: "turn", input: { archived: "exclude" } },
      appControlProtocol.listSessions.result,
      expect.objectContaining({ trace: { traceId: "trace" } }),
    );
  });

  it("forwards explicit discovery filters without authority and rejects list replies missing coverage", async () => {
    const searchScope = {
      scopes: [],
      unavailableSources: [{ sourceServerId: "source", reason: "disconnected" }],
    };
    const requestClient = vi.fn(async () => ({ ok: true, result: { sessions: [], searchScope } }));
    const binding = createAppSessionControlBinding({
      requestClient: requestClient as never,
      sessionId: "caller",
      workspacePath: "/workspace",
    });
    const project = { kind: "app" as const, projectId: "novel", sourceServerId: "source" };
    await binding.control.listSessions(ctx, { project, query: "小说" });
    expect(requestClient.mock.calls[0]?.[1]).toEqual({
      callerSessionId: "caller",
      callId: "call",
      turnId: "turn",
      input: { project, query: "小说", archived: "exclude" },
    });
    requestClient.mockResolvedValue({ ok: true, result: { projects: [], searchScope } } as never);
    await expect(binding.control.listProjects(ctx, {})).resolves.toEqual({
      projects: [],
      searchScope,
    });
    requestClient.mockResolvedValue({ ok: true, result: { sessions: [] } } as never);
    await expect(binding.control.listSessions(ctx, {})).rejects.toThrow();
    requestClient.mockResolvedValue({ ok: true, result: { projects: [] } } as never);
    await expect(binding.control.listProjects(ctx, {})).rejects.toThrow();
  });
  it("never sends a forged source root and does not fall back to a CLI runtime", async () => {
    const requestClient = vi.fn();
    const binding = createAppSessionControlBinding({
      requestClient: requestClient as never,
      sessionId: "caller",
      workspacePath: "/workspace",
    });
    await expect(
      binding.control.listProjects(
        { ...ctx, rootSession: { ...rootSession, sessionId: "forged" } },
        {},
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    expect(requestClient).not.toHaveBeenCalled();
  });

  it("maps explicit Host rejection and invalid output to failures", async () => {
    const requestClient = vi.fn(async () => ({
      ok: false,
      error: { code: "forbidden", message: "wrong source" },
    }));
    const binding = createAppSessionControlBinding({
      requestClient: requestClient as never,
      sessionId: "caller",
      workspacePath: "/workspace",
    });
    await expect(binding.control.listProjects(ctx, {})).rejects.toMatchObject({
      code: "forbidden",
    });
    requestClient.mockResolvedValue({ ok: true, result: { sessions: [] } } as never);
    await expect(binding.control.listProjects(ctx, {})).rejects.toThrow();
  });

  it("keeps the submitted retry identity when a write reply is lost or invalid, without replay", async () => {
    const requestClient = vi.fn()
      .mockRejectedValueOnce(new Error("private transport details"))
      .mockResolvedValueOnce({ ok: true, result: {} })
      .mockResolvedValueOnce({ ok: false, error: { code: "forbidden", message: "wrong source" } });
    const binding = createAppSessionControlBinding({
      requestClient: requestClient as never,
      sessionId: "caller",
      workspacePath: "/workspace",
    });
    const interrupt = () => binding.control.interruptSession(ctx, {
      sessionId: "sess_target",
      expectedExecutionId: "previous-execution",
      requestId: "original",
    });
    for (const count of [1, 2]) {
      await expect(interrupt()).rejects.toMatchObject({
        code: "unavailable",
        message: expect.stringMatching(/requestId=original.*retryOf/),
      });
      expect(requestClient).toHaveBeenCalledTimes(count);
      expect(requestClient.mock.calls[count - 1]?.[1]).toMatchObject({
        callId: "call",
        input: { requestId: "original", expectedExecutionId: "previous-execution" },
      });
    }
    await expect(interrupt()).rejects.toMatchObject({ code: "forbidden", message: "wrong source" });
    expect(requestClient).toHaveBeenCalledTimes(3);
  });

  it("cancels only its own wait call and does not emit an interrupt", async () => {
    const controller = new AbortController();
    let pendingReject!: (reason: unknown) => void;
    const requestClient = vi.fn((method: string) =>
      method === appControlCancelMethod
        ? Promise.resolve({ cancelled: true })
        : new Promise((_resolve, reject) => {
            pendingReject = reject;
          }),
    );
    const binding = createAppSessionControlBinding({
      requestClient: requestClient as never,
      sessionId: "caller",
      workspacePath: "/workspace",
    });
    const waiting = binding.control.waitSessions(
      { ...ctx, signal: controller.signal },
      {
        operations: [{ session: { ...rootSession, sessionId: "target" }, commandId: "command" }],
        mode: "all",
      },
    );
    controller.abort();
    pendingReject(controller.signal.reason);
    await expect(waiting).rejects.toThrow();
    expect(requestClient.mock.calls.map(([method]) => method)).toEqual([
      appControlProtocol.waitSessions.method,
      appControlCancelMethod,
    ]);
    expect(requestClient.mock.calls[1]?.[1]).toEqual({ callerSessionId: "caller", callId: "call" });
  });
});

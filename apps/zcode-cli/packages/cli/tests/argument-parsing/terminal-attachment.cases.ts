import assert from "node:assert/strict";
import test from "node:test";
import {
  buildServerRemoteWorkspaceIdentity,
  negotiateExternalApiHello,
  type ExternalApiWorkspaceTarget,
} from "@zcode/shared";
import { connectTerminal } from "../../src/terminal-attachment/client.js";

function fixture(failure?: "direct" | "lookup" | "wrong-key") {
  const workspace: ExternalApiWorkspaceTarget = {
    workspacePath: "/worktree",
    workspaceIdentity: buildServerRemoteWorkspaceIdentity({ serverId: "source-a", workspacePath: "/project" }),
    remoteSessionId: "route-a",
  };
  const calls: Array<{ method: string; workspace: ExternalApiWorkspaceTarget }> = [];
  const session = {
    sessionId: "s-a", sessionKind: "interactive", title: "Example", status: "idle", mode: "plan",
    createdAt: 1, updatedAt: 2,
  };
  const fetcher: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.type === "external-hello") {
      const result = negotiateExternalApiHello(body, {
        serverVersion: "test", connectionId: "terminal-a",
        supportedCapabilities: ["sessions.read", "events.read", "input.write", "commands.read"],
      });
      assert.ok(result.ok);
      return Response.json(result.ack);
    }
    const { method, id, params } = body;
    calls.push({ method, workspace: params.workspace });
    const reply = (result: unknown) => Response.json({ type: "external-response", id, result });
    switch (method) {
      case "sessions/list": return reply({ sessions: [session] });
      case "sessions/read": return reply({
        session,
        projection: { mode: "plan", status: "idle", contextUsed: 0, contextWindow: 0,
          totalTokenCount: 0, turnCount: 0, pendingApprovals: [] },
      });
      case "events/read": return reply({ events: [] });
      case "input/send":
        if (failure === "direct") return reply({ sessionId: params.sessionId, commandId: params.inputId, status: "failed" });
        if (failure) throw new Error("Lost receipt");
        return reply({ sessionId: params.sessionId, inputId: params.inputId, status: "accepted" });
      case "commands/read":
        return reply({ commandId: failure === "wrong-key" ? `${params.commandId} ` : params.commandId, status: "failed" });
      default: throw new Error("Unexpected terminal operation");
    }
  };
  const connect = () => connectTerminal({
    workspace, service: { token: "fixture-only", host: undefined, port: undefined }, fetcher,
    readOnly: false, canCreate: false, interactive: true, version: "test", signal: new AbortController().signal,
  });
  return { calls, session, workspace, connect };
}

test("terminal seals failed input without retry and only trusts a matching lookup", async () => {
  for (const failure of ["direct", "lookup", "wrong-key"] as const) {
    const { calls, connect } = fixture(failure);
    const client = await connect();
    const { session } = await client.read("s-a", undefined, true);
    await assert.rejects(client.send(session, "once"), failure === "wrong-key" ? /outcome unknown/ : /input failed/);
    assert.equal(client.isReadOnly(session), true);
    const policy = client.reconnectPolicy(session);
    assert.equal(policy.readOnly, true);
    assert.equal(Boolean(policy.unconfirmedCommand), failure === "wrong-key");
    if (failure !== "wrong-key") assert.equal(client.failure(), undefined);
    await assert.rejects(client.send(session, "never"), /read-only|outcome unknown/i);
    assert.deepEqual(calls.map(({ method }) => method), ["sessions/read", "input/send",
      ...(failure === "direct" ? [] : ["commands/read"])]);
    client.close();
  }
});

test("terminal handshake pins the original project, worktree and endpoint before the first await", async () => {
  const { calls, workspace, connect } = fixture();
  const original = { ...workspace };
  const pending = connect();
  workspace.remoteSessionId = "route-b";
  const client = await pending;
  const { session } = await client.read("s-a", undefined, true);
  workspace.workspacePath = "/other";
  workspace.workspaceIdentity = buildServerRemoteWorkspaceIdentity({ serverId: "source-b", workspacePath: "/project" });
  await client.events({ sessionId: "s-a", afterSeq: 0, watermark: 0, recent: new Map() }, new AbortController().signal);
  await client.send(session, "once");
  assert.deepEqual(calls.map(({ method }) => method), ["sessions/read", "events/read", "input/send"]);
  for (const call of calls) assert.deepEqual(call.workspace, original);
  client.close();
});

test("terminal cannot silently normalize a different worktree or physical endpoint", async () => {
  for (const field of ["workspacePath", "remoteSessionId"] as const) {
    const { workspace, connect, calls } = fixture();
    workspace[field] += " ";
    await assert.rejects(connect(), /workspace/i);
    assert.deepEqual(calls, []);
  }
});

test("unrecognized service session kinds are observation only and cannot become the latest write target", async () => {
  const { session, connect, calls } = fixture();
  session.sessionKind = "future_agent_child";
  const client = await connect();
  assert.deepEqual(await client.list(), []);
  const bound = await client.read(session.sessionId, undefined, true);
  assert.equal(client.isReadOnly(bound.session), true);
  await assert.rejects(client.send(bound.session, "never"), /read-only/i);
  assert.equal(client.reconnectPolicy(bound.session).readOnly, true);
  session.sessionKind = "interactive";
  await assert.rejects(client.read(session.sessionId), /access changed/i);
  assert.deepEqual(calls.map(({ method }) => method), ["sessions/list", "sessions/read", "sessions/read"]);
  client.close();
});

test("a malformed kind cannot be trimmed into an interactive session", async () => {
  const { session, connect, calls } = fixture();
  session.sessionKind = " interactive";
  const client = await connect();
  await assert.rejects(client.read(session.sessionId, undefined, true), /session mismatch/i);
  assert.deepEqual(calls.map(({ method }) => method), ["sessions/read"]);
  client.close();
});

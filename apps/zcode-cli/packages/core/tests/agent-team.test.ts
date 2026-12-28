import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  CoreErrorType,
  RESPOND_TO_COORDINATOR_TOOL_NAME,
  SessionEventType,
  createSessionEvent,
  createSessionId,
  createTraceId,
  createTurnId,
  type SubagentPort,
} from "@zcode/contracts";
import {
  InMemoryRuntimeTaskRegistry,
  RuntimeAgentTeam,
  getRuntimeAgentTeam,
  readAgentTeamDirectory,
  readAgentTeamEventFact,
  type AgentTeamChildTasks,
  type RuntimeTaskSnapshot,
} from "../src/subagent/runtime-task-registry.js";
import { createExploreSubagentPort } from "../src/subagent/runner-implementation.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import type { SubagentRunMetadata } from "../src/subagent/runner.js";
import { done, usage } from "./subagent-profile-scenario.js";
import { createRecordingSubagentSessionStore } from "./subagent-test-store.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";

const parent = createSessionId("team-parent");
const child = createSessionId("team-member");
const other = createSessionId("team-other");
const turn = createTurnId("team-turn");
const coordinator = { sessionId: parent, branchGeneration: 0, workspaceIdentity: "workspace-a" };

function task(id: string, patch: Partial<RuntimeTaskSnapshot> = {}): RuntimeTaskSnapshot {
  return {
    type: "local_agent",
    agentId: id,
    agentType: "reviewer",
    taskId: id,
    executionId: `run-${id}`,
    parentSessionId: parent,
    childSessionId: child,
    parentToolCallId: "call-review",
    turnId: turn,
    startedAt: new Date(0),
    status: "running",
    description: "private-description",
    prompt: "private-input",
    outputFile: "private-output",
    ...patch,
  };
}

const identity = { agentId: "a", sessionId: child, executionId: "run-a" };

describe("RuntimeAgentTeam registry projection", () => {
  it("AT01: derives scoped membership, owned tasks and detached snapshots without a second roster", () => {
    const registry = new InMemoryRuntimeTaskRegistry();
    const childRegistry = new InMemoryRuntimeTaskRegistry();
    const team = new RuntimeAgentTeam({
      registry,
      coordinator: () => coordinator,
      children: () => [
        { registry: childRegistry, sessionId: child, executionId: "run-a", branchGeneration: 0 },
      ],
      transcript: () => new Map(),
      readMetadata: vi.fn(),
    });
    registry.register(task("a", { messageSink: { send: vi.fn() } }));
    registry.register(task("foreign", { parentSessionId: other }));
    registry.register(task("old", { branchGeneration: 5 }));
    registry.register(task("orphan", { childSessionId: undefined }));
    registry.register(task("self", { childSessionId: parent }));
    registry.register(task("bad", { agentId: "a" }));
    registry.register(task("placeholder", { restoredFromRunMetadata: true, status: "failed" }));
    registry.register(task("work", { type: "local_dynamic_workflow", parentSessionId: undefined }));
    childRegistry.register(task("work", { type: "local_bash", parentSessionId: undefined }));
    const first = team.snapshot();
    expect(first.coordinator).toEqual(coordinator);
    expect(first.members).toEqual([
      expect.objectContaining({
        agentId: "a", taskId: "a", parentSessionId: parent, childSessionId: child,
        parentToolCallId: "call-review", parentTurnId: turn, source: "spawned", status: "running",
        isBackgrounded: false, parked: false, executionId: "run-a",
      }),
    ]);
    expect(first.tasks).toMatchObject([
      { registrySessionId: parent, taskId: "a", owner: { role: "member", sessionId: child, agentId: "a" } },
      { registrySessionId: parent, taskId: "work", owner: { role: "coordinator", sessionId: parent } },
      {
        registrySessionId: child,
        taskId: "work",
        owner: { role: "member", sessionId: child, agentId: "a", executionId: "run-a" },
      },
    ]);
    expect(JSON.stringify(first)).not.toMatch(/private-|messageSink|traceContext/);
    registry.requestBackground("a");
    registry.update("a", (current) => ({ ...current, parked: true }));
    expect(team.snapshot().members[0]).toMatchObject({ isBackgrounded: true, parked: true });
    registry.update("a", (current) => ({ ...current, status: "completed" }));
    expect(team.snapshot().members[0]).toMatchObject({ parked: false, status: "completed" });
    expect(team.activeMember(identity)).toBeUndefined();
    expect(first.members[0]).toMatchObject({ status: "running", isBackgrounded: false });
    registry.register(task("a", { executionId: "next" }));
    expect(team.snapshot().tasks.some((item) => item.registrySessionId === child)).toBe(false);
    expect(team.activeMember(identity)).toBeUndefined();
    expect(team.activeMember({ ...identity, executionId: "next", sessionId: other })).toBeUndefined();
    registry.remove("a");
    expect(team.snapshot().members).toEqual([]);
  });

  it("AT03: treats interrupted runs as lost and does not turn transcript data into execution rights", async () => {
    const registry = new InMemoryRuntimeTaskRegistry();
    const metadata: SubagentRunMetadata = {
      parentSessionId: parent, childSessionId: child, profileId: "reviewer", status: "parked",
    };
    const transcript = new Map([["a", "private-output"], ["foreign", "another"], ["missing", "gone"]]);
    const team = new RuntimeAgentTeam({
      registry,
      coordinator: () => coordinator,
      children: () => [],
      transcript: () => transcript,
      readMetadata: async ({ agentId }) => {
        if (agentId === "foreign") return { ...metadata, parentSessionId: other };
        return agentId === "a" ? metadata : undefined;
      },
    });
    expect(team.snapshot().members).toEqual([]);
    const recovered = await team.recoverSnapshot();
    expect(recovered.historyComplete).toBe(false);
    expect(recovered.members).toMatchObject([{ agentId: "a", source: "history", status: "lost" }]);
    expect(recovered.members[0]).not.toHaveProperty("executionId");
    expect(recovered.tasks).toMatchObject([{ taskId: "a", owner: { sessionId: child } }]);
    expect(team.activeMember(identity)).toBeUndefined();
    expect(registry.all()).toEqual({});
  });

  it("AT03: rechecks registrations and coordinator generation after the metadata await", async () => {
    const registry = new InMemoryRuntimeTaskRegistry();
    const transcript = new Map([["a", "output"]]);
    const owner = { ...coordinator, remoteSessionId: "connection-one" };
    const team = new RuntimeAgentTeam({
      registry,
      coordinator: () => ({ ...owner }),
      children: () => [],
      transcript: () => transcript,
      readMetadata: async () => ({
        parentSessionId: parent, childSessionId: child, profileId: "reviewer", status: "stopped",
      }),
    });
    const pending = team.recoverSnapshot();
    registry.register(task("a"));
    expect((await pending).members).toMatchObject([{ status: "running", executionId: "run-a" }]);
    registry.remove("a");
    const stale = team.recoverSnapshot();
    owner.branchGeneration++;
    await expect(stale).rejects.toThrow(/team scope changed/i);
    const previousConnection = team.recoverSnapshot();
    owner.remoteSessionId = "connection-two";
    await expect(previousConnection).rejects.toThrow(/team scope changed/i);
    expect((await team.recoverSnapshot()).members).toMatchObject([
      { source: "history", status: "killed" },
    ]);
  });
});

function projectionFixture() {
  const registry = new InMemoryRuntimeTaskRegistry();
  const children: AgentTeamChildTasks[] = [];
  const owner = { ...coordinator, remoteSessionId: "connection" };
  const transcript = new Map<string, string>();
  const metadata: SubagentRunMetadata = {
    parentSessionId: parent, childSessionId: child, profileId: "reviewer", status: "completed", completedAt: 7,
  };
  const readMetadata = vi.fn(async (): Promise<SubagentRunMetadata | undefined> => metadata);
  const team = new RuntimeAgentTeam({
    registry, coordinator: () => owner, children: () => children, transcript: () => transcript, readMetadata,
  });
  return { team, registry, children, owner, transcript, metadata, readMetadata };
}

function lifecycle(type: SessionEventType, patch: Record<string, unknown> = {}) {
  return createSessionEvent(type, parent, {
    agentId: "a", childSessionId: child, executionId: "run-a", ...patch,
  });
}

describe("Agent Team version and ownership fences", () => {
  it("AT07: versions only visible facts, fences stale reads and binds evidence to the right execution", () => {
    const { team, registry, children, owner } = projectionFixture();
    registry.register(task("a", { parked: true }));
    const work = new InMemoryRuntimeTaskRegistry();
    const handle = { registry: work, sessionId: child, executionId: "run-a", branchGeneration: 2 };
    children.push(handle, { ...handle });
    const job = task("a", {
      type: "local_bash", parentSessionId: child, executionId: "job-1", branchGeneration: 2,
    });
    work.register(job);
    const first = team.snapshot();
    expect(first.tasks).toHaveLength(2);
    expect(first.tasks[1]).toMatchObject({
      registrySessionId: child, branchGeneration: 2, executionId: "job-1", owner: { executionId: "run-a" },
    });
    expect(first.tasks[0]).not.toHaveProperty("terminalEvidence");
    registry.update("a", (entry) => ({ ...entry, prompt: "private-changed" }));
    expect(team.snapshot(undefined, first.version).version).toBe(first.version);
    work.register({ ...job, executionId: "job-2" });
    const next = team.snapshot();
    expect(next.version).not.toBe(first.version);
    expect(() => team.snapshot(undefined, first.version)).toThrow(expect.objectContaining({
      code: "AGENT_TEAM_VERSION_CONFLICT", expectedVersion: first.version, actualVersion: next.version,
    }));
    const ended = new Date(17);
    registry.update("a", (entry) => ({ ...entry, status: "failed", completedAt: ended }));
    const terminal = team.snapshot();
    expect(terminal.tasks).toMatchObject([{
      executionId: "run-a", terminalEvidence: { source: "registry", status: "failed", completedAt: 17 },
    }]);
    registry.update("a", (entry) => ({ ...entry, status: "completed" }));
    registry.register(task("a"));
    registry.update("a", (entry) => ({ ...entry, notified: true }));
    expect(registry.get("a")).toMatchObject({ status: "failed", notified: true });
    expect(team.snapshot().version).toBe(terminal.version);
    registry.register(task("a", { executionId: "run-b" }));
    const resumed = team.snapshot();
    expect(resumed.tasks).toHaveLength(1);
    expect(resumed.tasks[0]).not.toHaveProperty("terminalEvidence");
    expect(resumed.version).not.toBe(terminal.version);
    owner.remoteSessionId = "elsewhere";
    expect(team.snapshot().version).not.toBe(resumed.version);
    expect(JSON.stringify(terminal)).not.toContain("private-");
  });

  it("AT07: version and evidence are immutable, independent of enumeration order and turn text", () => {
    const { team, registry } = projectionFixture();
    const a = task("a", { status: "completed", completedAt: new Date(5) });
    const b = task("b", { childSessionId: other });
    registry.register(a);
    registry.register(b);
    const before = team.snapshot();
    expect(Object.isFrozen(before)).toBe(true);
    expect(Object.isFrozen(before.tasks[0]!.terminalEvidence)).toBe(true);
    expect(Object.isFrozen(before.tasks[0]!.owner)).toBe(true);
    registry.remove("a");
    registry.register({ ...a, description: "new private-description" });
    expect(team.snapshot().version).toBe(before.version);
    registry.update("b", (entry) => ({ ...entry, parked: true }));
    expect(team.snapshot().version).not.toBe(before.version);
  });

  it("AT07: a reentrant replacement cannot be overwritten by the prior patch or inherit its outcome", () => {
    const { registry, team } = projectionFixture();
    registry.register(task("a"));
    registry.update("a", (entry) => {
      registry.register(task("a", { executionId: "replacement" }));
      return { ...entry, status: "completed", completedAt: new Date(8) };
    });
    expect(team.snapshot().tasks).toMatchObject([{ executionId: "replacement", status: "running" }]);
    registry.update("a", (entry) => ({ ...entry, childSessionId: other }));
    expect(team.activeMember({ ...identity, executionId: "replacement" })?.childSessionId).toBe(child);
  });

  it("AT07: history reports only observed outcomes; a later live registration invalidates its version", async () => {
    const { team, registry, transcript, metadata } = projectionFixture();
    transcript.set("a", "private-output");
    const cold = await team.recoverSnapshot();
    expect(cold.tasks[0]?.terminalEvidence).toEqual({ source: "metadata", status: "completed", completedAt: 7 });
    expect((await team.recoverSnapshot(cold.version)).version).toBe(cold.version);
    metadata.status = "parked";
    const interrupted = await team.recoverSnapshot();
    expect(interrupted.tasks[0]?.status).toBe("lost");
    expect(interrupted.tasks[0]).not.toHaveProperty("terminalEvidence");
    const recovering = team.recoverSnapshot(interrupted.version);
    registry.register(task("a"));
    await expect(recovering).rejects.toMatchObject({
      code: "AGENT_TEAM_VERSION_CONFLICT", expectedVersion: interrupted.version,
    });
    expect(team.activeMember(identity)).toBeDefined();
  });

  it.each(["child", "execution"])("AT08: quarantines both sides of a %s collision until removal", (kind) => {
    const { team, registry } = projectionFixture();
    registry.register(task("a"));
    expect(team.activeMember(identity)).toBeDefined();
    registry.register(task("b", kind === "child" ? {} : { childSessionId: other, executionId: "run-a" }));
    expect(team.snapshot()).toMatchObject({
      members: [], tasks: [], conflicts: [
        { taskId: "a", reason: "member_collision" }, { taskId: "b", reason: "member_collision" },
      ],
    });
    expect(team.activeMember(identity)).toBeUndefined();
    const spawn = lifecycle(SessionEventType.SubagentSpawned);
    expect(readAgentTeamEventFact(team.withEventFact(spawn))).toBeUndefined();
    registry.remove("b");
    expect(team.activeMember(identity)).toBeDefined();
    expect(readAgentTeamEventFact(team.withEventFact(spawn))?.summary.ownedTaskCount).toBe(1);
  });

  it("AT08: fences stale branch, malformed identity and unbound placeholders before resume", async () => {
    const { team, registry, transcript } = projectionFixture();
    const sendMessage = vi.fn<NonNullable<SubagentPort["sendMessage"]>>();
    const port = team.bind({ launch: vi.fn(), run: vi.fn(), sendMessage });
    const send = () => port.sendMessage!({
      sessionId: parent, to: "a", parentToolCallId: "continue", message: "Continue",
      workspaceRoot: "root", workingDirectory: "root", trace: { sessionId: parent, traceId: createTraceId() },
    });
    for (const patch of [{ branchGeneration: 1 }, { childSessionId: parent }, { agentId: "different" }]) {
      registry.register(task("a", { status: "completed", ...patch }));
      await expect(send()).rejects.toThrow(/coordinator/i);
      registry.remove("a");
    }
    registry.register(task("a", { status: "failed", executionId: undefined, restoredFromRunMetadata: true }));
    await expect(send()).rejects.toThrow(/coordinator/i);
    expect(sendMessage).not.toHaveBeenCalled();
    transcript.set("a", "private-output");
    registry.register(task("b"));
    await expect(send()).rejects.toThrow(/coordinator/i);
    registry.remove("b");
    sendMessage.mockResolvedValue({ status: "success", messageId: "sent" });
    await expect(send()).resolves.toMatchObject({ status: "success" });
    expect(sendMessage).toHaveBeenCalledOnce();
  });

  it("AT08: rejects ambiguous child registries instead of adding work from both", () => {
    const { team, registry, children } = projectionFixture();
    registry.register(task("a"));
    for (const id of ["one", "two"]) {
      const work = new InMemoryRuntimeTaskRegistry();
      work.register(task(id, { type: "monitor_mcp", parentSessionId: child }));
      children.push({ registry: work, sessionId: child, branchGeneration: 0, executionId: "run-a" });
    }
    const snapshot = team.snapshot();
    expect(snapshot.tasks).toMatchObject([{ taskId: "a" }]);
    expect(snapshot.conflicts).toEqual([{ taskId: "a", reason: "child_registry_collision" }]);
    expect(readAgentTeamEventFact(team.withEventFact(lifecycle(SessionEventType.SubagentMessage)))).toBeUndefined();
  });

  it("AT08: seed and lifecycle reads both withhold counts when two members share one registry", () => {
    const { team, registry, children } = projectionFixture();
    registry.register(task("a"));
    registry.register(task("b", { childSessionId: other }));
    const work = new InMemoryRuntimeTaskRegistry();
    work.register(task("work", { type: "local_bash", parentSessionId: undefined }));
    children.push(
      { registry: work, sessionId: child, executionId: "run-a", branchGeneration: 0 },
      { registry: work, sessionId: other, executionId: "run-b", branchGeneration: 0 },
    );
    const all = vi.spyOn(work, "all");
    expect(team.snapshot().conflicts).toHaveLength(2);
    expect(readAgentTeamEventFact(team.withEventFact(lifecycle(SessionEventType.SubagentMessage)))).toBeUndefined();
    expect(all).not.toHaveBeenCalled();
  });

  it("AT08: invalid history, stale placeholders and duplicate children never displace current owners", async () => {
    const { team, registry, metadata, transcript } = projectionFixture();
    const preloaded = new Map([ ["a", metadata], ["b", metadata] ]);
    expect(team.snapshot(preloaded)).toMatchObject({ members: [], tasks: [], historyComplete: false });
    expect(readAgentTeamDirectory(undefined, { id: parent, directory: "root" }, preloaded)?.size).toBe(0);
    registry.register(task("a"));
    expect(team.snapshot(preloaded)).toMatchObject({
      members: [{ agentId: "a", source: "spawned" }], historyComplete: false,
    });
    registry.remove("a");
    transcript.set("a", "private-output");
    registry.register(task("a", {
      executionId: undefined, restoredFromRunMetadata: true, status: "failed", childSessionId: other,
    }));
    expect(await team.recoverSnapshot()).toMatchObject({ members: [], historyComplete: false });
    registry.remove("a");
    metadata.resumedAt = 8;
    expect(await team.recoverSnapshot()).toMatchObject({ members: [], historyComplete: false });
    metadata.resumedAt = 5;
    expect(await team.recoverSnapshot()).toMatchObject({ members: [{ source: "history" }], historyComplete: true });
  });

  it.each(["earlier", "later", "added", "owner"])("AT09: rejects in-place %s changes during a multi-file read", async (change) => {
    const { team, transcript, owner, readMetadata, metadata } = projectionFixture();
    transcript.set("a", "one").set("b", "two").set("c", "three");
    readMetadata.mockResolvedValueOnce(metadata).mockImplementationOnce(async () => {
      if (change === "earlier") transcript.set("a", "replaced");
      if (change === "later") transcript.delete("c");
      if (change === "added") transcript.set("d", "four");
      if (change === "owner") owner.workspaceIdentity = "another-workspace";
      return metadata;
    });
    await expect(team.recoverSnapshot()).rejects.toThrow(/team scope changed/i);
  });

  it("AT09: rejects a replacement placeholder associated with a different output during recovery", async () => {
    const { team, registry, transcript } = projectionFixture();
    transcript.set("a", "private-output");
    const pending = team.recoverSnapshot();
    registry.register(task("a", {
      status: "completed", executionId: undefined, restoredFromRunMetadata: true, outputFile: "another-output",
    }));
    expect(await pending).toMatchObject({ members: [], historyComplete: false });
  });

  it("AT09: a skipped registration removed during recovery is an explicit gap", async () => {
    const { team, transcript, registry, readMetadata } = projectionFixture();
    registry.register(task("a"));
    transcript.set("a", "one").set("b", "two");
    const pending = team.recoverSnapshot();
    registry.remove("a");
    expect(await pending).toMatchObject({ members: [{ agentId: "b" }], historyComplete: false });
    expect(readMetadata).toHaveBeenCalledTimes(1);
  });

  it("AT09: binds facts to the original event and committed outcome, including stopped → killed", () => {
    const { team, registry } = projectionFixture();
    registry.register(task("a"));
    const stop = lifecycle(SessionEventType.SubagentStopped, { status: "stopped" });
    expect(readAgentTeamEventFact(team.withEventFact(stop))).toBeUndefined();
    const wrongBranch = lifecycle(SessionEventType.SubagentMessage, { branchGeneration: 9 });
    expect(readAgentTeamEventFact(team.withEventFact(wrongBranch))).toBeUndefined();
    for (const patch of [{ parentSessionId: other }, { resumed: true }, { agentType: "impostor" }]) {
      const fake = lifecycle(SessionEventType.SubagentSpawned, patch);
      expect(readAgentTeamEventFact(team.withEventFact(fake))).toBeUndefined();
    }
    const invalidPayload = createSessionEvent(SessionEventType.SubagentSpawned, parent, null);
    expect(team.withEventFact(invalidPayload)).toBe(invalidPayload);
    registry.update("a", (entry) => ({ ...entry, status: "killed" }));
    const fact = team.withEventFact(stop);
    expect(readAgentTeamEventFact({ ...fact, sequenceNumber: 12 })?.summary.ownedTaskCount).toBe(1);
    for (const patch of [{ taskId: "b" }, { status: "completed" }, { executionId: "run-b" }]) {
      const changed = { ...fact, payload: { ...(stop.payload as object), ...patch } };
      expect(readAgentTeamEventFact(changed)).toBeUndefined();
      expect(readAgentTeamEventFact(team.withEventFact(changed))).toBeUndefined();
    }
    expect(readAgentTeamEventFact({ ...fact, type: SessionEventType.SubagentSpawned })).toBeUndefined();
    registry.register(task("a", { executionId: "run-b" }));
    expect(readAgentTeamEventFact(team.withEventFact(fact))).toBeUndefined();
  });
});

describe("Agent Team generation and completion evidence", () => {
  it("AT10: binds only delegated outcomes to the version, never treating an empty or partial read as success", async () => {
    const { team, registry, children, transcript, metadata } = projectionFixture();
    registry.register(task("coordinator", { type: "local_workflow", status: "failed" }));
    expect(team.snapshot().completionEvidence.status).toBe("empty");
    registry.register(task("a", { parked: true }));
    const work = new InMemoryRuntimeTaskRegistry();
    work.register(task("job", { type: "local_bash", parentSessionId: child, status: "completed" }));
    children.push({ registry: work, sessionId: child, executionId: "run-a", branchGeneration: 0 });
    const first = team.snapshot();
    expect(first.completionEvidence).toEqual({
      version: first.version, status: "running", completed: 0, running: 1, unsuccessful: 0, lost: 0,
    });
    expect(Object.isFrozen(first.completionEvidence)).toBe(true);
    registry.update("a", (entry) => ({ ...entry, status: "completed", completedAt: new Date(18) }));
    const complete = team.snapshot().completionEvidence;
    expect(complete).toMatchObject({ status: "completed", completed: 1, running: 0 });
    expect(team.snapshot(undefined, complete.version).completionEvidence).toEqual(complete);
    registry.register(task("a", { executionId: "next" }));
    expect(() => team.snapshot(undefined, complete.version)).toThrow(/version changed/i);
    expect(team.snapshot().completionEvidence).toMatchObject({ status: "running", completed: 0 });
    registry.update("a", (entry) => ({ ...entry, status: "killed" }));
    expect(team.snapshot().completionEvidence).toMatchObject({ status: "unsuccessful", unsuccessful: 1 });
    registry.register(task("b"));
    expect(team.snapshot().completionEvidence.status).toBe("incomplete");
    registry.remove("a");
    registry.remove("b");
    transcript.set("a", "private-output");
    metadata.status = "running";
    expect((await team.recoverSnapshot()).completionEvidence).toMatchObject({ status: "incomplete", lost: 1 });
    metadata.status = "completed";
    const history = await team.recoverSnapshot();
    expect(history.completionEvidence).toMatchObject({ status: "completed", completed: 1, version: history.version });
    expect(history.members[0]).toMatchObject({ source: "history", branchGeneration: 0 });
    expect(first.completionEvidence.status).toBe("running");
  });

  it.each(["agent", "parent", "branch", "workspace", "remote"])(
    "AT11: a retired %s binding cannot lend its child registry or callbacks to a replacement",
    (change) => {
      const { team, registry, children, owner } = projectionFixture();
      registry.register(task("a"));
      const execution = team.captureExecution({ ...identity, agentType: "reviewer" });
      const work = new InMemoryRuntimeTaskRegistry();
      const read = vi.spyOn(work, "all");
      children.push({ registry: work, sessionId: child, executionId: "run-a", branchGeneration: 0, delegation: execution });
      expect(team.snapshot().members[0]?.branchGeneration).toBe(0);
      expect(read).toHaveBeenCalledOnce();
      read.mockClear();
      registry.remove("a");
      if (change === "parent") owner.sessionId = other;
      if (change === "branch") owner.branchGeneration++;
      if (change === "workspace") owner.workspaceIdentity = "workspace-b";
      if (change === "remote") owner.remoteSessionId = "different";
      registry.register(task(change === "agent" ? "b" : "a", {
        executionId: "run-a", parentSessionId: owner.sessionId, branchGeneration: owner.branchGeneration,
      }));
      expect(team.snapshot().members).toHaveLength(1);
      expect(read).not.toHaveBeenCalled();
      expect(team.executionMember(execution)).toBeUndefined();
      expect(() => team.requireActiveMember(execution)).toThrow(/coordinator/i);
    },
  );

  it("AT11: rejects a different profile and late writes changing the original delegation", () => {
    const { team, registry } = projectionFixture();
    registry.register(task("a"));
    expect(() => team.captureExecution({ ...identity, agentType: "another" })).toThrow(/coordinator/i);
    registry.update("a", (entry) => ({ ...entry, parentToolCallId: "stale", turnId: createTurnId("wrong") }));
    registry.update("a", (entry) => ({ ...entry, executionId: undefined, status: "completed" }));
    expect(team.activeMember(identity)).toMatchObject({ parentTurnId: turn, parentToolCallId: "call-review" });
    expect(team.snapshot().completionEvidence.status).toBe("running");
  });

  it("AT13: retires both waits on replacement and rejects a late patch from the old execution", async () => {
    const { registry, team } = projectionFixture();
    registry.register(task("a"));
    const old = registry.get("a")!;
    const terminal = registry.waitForTerminal("a");
    const background = registry.waitForBackgroundRequest("a");
    registry.register(task("a", { executionId: "replacement", isBackgrounded: true }));
    const current = team.snapshot();
    registry.update("a", () => ({ ...old, status: "failed" }));
    expect(team.snapshot(undefined, current.version).members).toMatchObject([
      { executionId: "replacement", status: "running" },
    ]);
    registry.update("a", (entry) => ({ ...entry, status: "completed" }));
    expect(await Promise.all([terminal, background])).toEqual([undefined, undefined]);
    expect(await registry.waitForBackgroundRequest("a")).toBeUndefined();
    expect(team.snapshot().completionEvidence.status).toBe("completed");
  });

  it("AT13: drops parked capabilities before publication and cannot rewrite a committed result", async () => {
    const { registry, team } = projectionFixture();
    const running = task("a", {
      isBackgrounded: true, parked: true, messageSink: { send: vi.fn() },
      activity: { lastProgressAt: 1, waitingForPermission: true, runningTools: [] },
    });
    registry.register(running);
    const settled = registry.waitForTerminal("a");
    registry.update("a", (entry) => ({ ...entry, status: "killed", error: "stopped" }));
    const terminal = await settled;
    for (const field of ["parked", "messageSink", "activity"]) expect(terminal).not.toHaveProperty(field);
    const before = team.snapshot();
    const changed = vi.fn();
    registry.subscribe(changed);
    registry.update("a", (entry) => ({ ...entry, ...running, status: "killed", error: "late", outputFile: "late" }));
    registry.update("a", (entry) => ({ ...entry, notified: true }));
    expect(changed).toHaveBeenCalledOnce();
    expect(registry.get("a")).toEqual({ ...terminal, notified: true });
    expect(team.snapshot(undefined, before.version).completionEvidence.unsuccessful).toBe(1);
  });

  it("AT14: unpark keeps its execution, but losing the parent registration releases a parked wait", () => {
    const { team, registry } = projectionFixture();
    registry.register(task("a", { isBackgrounded: true, parked: true }));
    const execution = team.captureExecution(identity);
    const wait = team.watchExecution(execution);
    try {
      registry.update("a", (entry) => ({ ...entry, parked: false }));
      expect(team.snapshot().members).toMatchObject([{ executionId: "run-a", parked: false }]);
      registry.update("a", (entry) => ({ ...entry, parked: true }));
      expect(wait.signal.aborted).toBe(false);
      registry.register(task("a", { executionId: "next" }));
      expect(wait.signal.aborted).toBe(true);
      expect(team.snapshot().members).toMatchObject([{ executionId: "next", parked: false }]);
    } finally {
      wait.dispose();
    }
  });

  it("AT14: a retired binding cannot be recaptured or lend work to a different execution", () => {
    const { team, registry, children, owner } = projectionFixture();
    registry.register(task("a"));
    const original = team.captureExecution(identity);
    owner.remoteSessionId = "new-connection";
    expect(() => team.captureExecution(original)).toThrow(/coordinator/i);
    owner.remoteSessionId = original.coordinator.remoteSessionId!;
    registry.register(task("a", { executionId: "replacement" }));
    const work = new InMemoryRuntimeTaskRegistry();
    const read = vi.spyOn(work, "all");
    children.push({ registry: work, sessionId: child, executionId: "replacement", branchGeneration: 0, delegation: original });
    expect(team.snapshot().tasks).toHaveLength(1);
    expect(read).not.toHaveBeenCalled();
  });

  it("AT12: invalidates a transient registration during recovery and releases observers even on failure", async () => {
    const { team, registry, transcript, readMetadata } = projectionFixture();
    transcript.set("a", "private-output");
    const subscribe = registry.subscribe.bind(registry);
    const released = vi.fn();
    vi.spyOn(registry, "subscribe").mockImplementation((listener) => {
      const unsubscribe = subscribe(listener);
      return () => { unsubscribe(); released(); };
    });
    const pending = team.recoverSnapshot();
    registry.register(task("a"));
    registry.remove("a");
    expect(await pending).toMatchObject({
      members: [], historyComplete: false, completionEvidence: { status: "incomplete", completed: 0 },
    });
    readMetadata.mockRejectedValueOnce(new Error("metadata unavailable"));
    await expect(team.recoverSnapshot()).rejects.toThrow("metadata unavailable");
    expect(released).toHaveBeenCalledTimes(2);
    expect((await team.recoverSnapshot()).completionEvidence.status).toBe("completed");
  });
});

describe("Agent Team registry ownership across generations", () => {
  it("AT15: rejects a retired registration, permits only the actual setup rollback and resets inherited results", () => {
    const { team, registry } = projectionFixture();
    registry.register(task("a", { status: "failed", completedAt: new Date(8), error: "old", resultText: "old",
      notified: true, offPeakCancelled: true, stopInitiator: "model" }));
    const prior = registry.get("a")!;
    const resume = (executionId: string) => registry.register({
      ...prior, executionId, status: "running", startedAt: new Date(10),
      traceContext: { traceId: createTraceId(), sessionId: parent, attributes: { resumed: true } },
    });
    resume("second");
    const current = registry.get("a")!;
    for (const key of ["notified", "error", "completedAt", "resultText", "offPeakCancelled", "stopInitiator"]) {
      expect(current[key as keyof RuntimeTaskSnapshot]).toBeUndefined();
    }
    registry.register({ ...prior, status: "completed" });
    expect(registry.get("a")).toBe(current);
    registry.register(prior);
    expect(team.snapshot().tasks[0]?.terminalEvidence).toMatchObject({ status: "failed", completedAt: 8 });
    resume("third");
    registry.register(current);
    registry.register(task("a", { executionId: "other", childSessionId: other }));
    registry.register(task("a", { executionId: "foreign", parentSessionId: other }));
    registry.register(task("a", { executionId: "old-branch", branchGeneration: 3 }));
    expect(team.snapshot().members).toMatchObject([{ executionId: "third", status: "running" }]);
    registry.update("a", (entry) => ({ ...entry, status: "completed" }));
    registry.register(prior);
    expect(team.snapshot().completionEvidence.status).toBe("completed");
  });

  it("AT16: dropped identities cannot be recaptured even when all scalar IDs recur", () => {
    const { team, registry, children } = projectionFixture();
    const work = new InMemoryRuntimeTaskRegistry();
    registry.register(task("a", { parked: true, messageSink: { send: vi.fn() } }));
    const old = team.captureExecution(identity);
    const handle = { registry: work, sessionId: child, executionId: "run-a", branchGeneration: 0 };
    children.push({ ...handle, delegation: old });
    registry.register({ ...registry.get("a")!, executionId: "second" });
    expect(registry.get("a")).not.toHaveProperty("messageSink");
    expect(registry.get("a")?.parked).not.toBe(true);
    const current = team.captureExecution({ ...identity, executionId: "second" });
    children.push({ ...handle, executionId: "second", delegation: current });
    work.register(task("job", { type: "local_bash", parentSessionId: child }));
    expect(team.snapshot().tasks).toHaveLength(2);
    const event = lifecycle(SessionEventType.SubagentMessage, { executionId: "second" });
    expect(readAgentTeamEventFact(team.withEventFact(event))?.summary.ownedTaskCount).toBe(2);
    registry.remove("a");
    registry.register(task("a"));
    expect(team.executionMember(old)).toBeUndefined();
    expect(team.snapshot().tasks).toHaveLength(1);
    const spawn = team.withEventFact(lifecycle(SessionEventType.SubagentSpawned));
    const wrongTurn = { ...spawn, turnId: createTurnId("wrong") };
    expect(readAgentTeamEventFact(spawn)).toBeDefined();
    expect(readAgentTeamEventFact(wrongTurn)).toBeUndefined();
    expect(readAgentTeamEventFact(team.withEventFact(wrongTurn))).toBeUndefined();
  });

  it.each(["workspaceIdentity", "remoteSessionId"] as const)("AT16: changing %s cannot rebind an existing task", async (key) => {
    const { team, registry, owner } = projectionFixture();
    registry.register(task("a"));
    registry.register(task("job", { type: "monitor_mcp", parentSessionId: undefined }));
    const operation = vi.fn(async () => registry.get("a"));
    const port = team.bind({ launch: vi.fn(), run: vi.fn(), getTask: operation, waitForTask: operation,
      stopTask: operation, backgroundTask: operation });
    owner[key] = "replacement";
    expect(team.snapshot()).toMatchObject({ members: [], tasks: [] });
    expect(team.activeMember(identity)).toBeUndefined();
    expect(readAgentTeamEventFact(team.withEventFact(lifecycle(SessionEventType.SubagentSpawned)))).toBeUndefined();
    for (const get of [port.getTask!, port.waitForTask!, port.stopTask!, port.backgroundTask!]) {
      expect(await get("a")).toBeUndefined();
    }
    expect(operation).not.toHaveBeenCalled();
  });

  it("AT18: registry facts detach dates, progress and provenance; untokened work is versioned by start", () => {
    const { team, registry } = projectionFixture();
    const attributes = { resumed: true };
    const activity = { lastProgressAt: 1, waitingForPermission: true, runningTools: [] };
    registry.register(task("a", { activity, traceContext: { traceId: createTraceId(), sessionId: parent, attributes } }));
    const first = team.snapshot();
    attributes.resumed = false;
    activity.waitingForPermission = false;
    expect(team.snapshot(undefined, first.version).members[0]).toMatchObject({ source: "resumed", waitingForPermission: true });
    const completedAt = new Date(12);
    registry.update("a", (entry) => ({ ...entry, status: "completed", completedAt }));
    const settled = team.snapshot();
    completedAt.setTime(42);
    registry.get("a")!.completedAt!.setTime(54);
    expect(team.snapshot(undefined, settled.version).tasks[0]?.terminalEvidence?.completedAt).toBe(12);
    const job = task("job", { type: "local_bash", executionId: undefined });
    registry.register(job);
    const before = team.snapshot();
    registry.register({ ...job, startedAt: new Date(1) });
    expect(team.snapshot().version).not.toBe(before.version);
    expect(team.snapshot().tasks[1]).toMatchObject({ startedAt: 1 });
  });

  it.each([NaN, 9])("AT18: invalid completion time %s cannot prove a successful delegation", (end) => {
    const { team, registry } = projectionFixture();
    registry.register(task("a", { startedAt: new Date(10), status: "completed", completedAt: new Date(end) }));
    const snapshot = team.snapshot();
    expect(snapshot.tasks[0]).not.toHaveProperty("terminalEvidence");
    expect(snapshot.completionEvidence).toMatchObject({ status: "incomplete", completed: 0 });
  });
});

describe("Agent Team registration and versioned plan", () => {
  it("AT21: publication, recapture, cancellation and completion belong to the original registration", () => {
    const { registry, team, children } = projectionFixture();
    const first = task("a");
    let old!: ReturnType<typeof team.captureExecution>;
    let previous!: RuntimeTaskSnapshot;
    let event!: ReturnType<typeof team.withEventFact>;
    const unsubscribe = registry.subscribe(() => {
      unsubscribe();
      previous = registry.get("a")!;
      old = team.captureExecution(identity);
      event = team.withEventFact(lifecycle(SessionEventType.SubagentSpawned));
      registry.remove("a");
      registry.register(first);
    });
    const registration = registry.register(first);
    expect(registration).toBe(old.registration);
    expect(registration).not.toBe(registry.agentTeamRegistration("a"));
    expect(() => team.captureExecution(old)).toThrow(/coordinator/i);
    expect(() => team.captureExecution({ ...identity, registration: old.registration })).toThrow(/coordinator/i);
    const work = { all: vi.fn(() => ({})) };
    children.push({ ...identity, registry: work, branchGeneration: 0, delegation: old });
    const current = registry.get("a")!;
    registry.update("a", () => ({ ...previous, status: "killed" }));
    registry.update("a", () => ({ ...previous, status: "completed" }));
    registry.register({ ...previous, status: "completed" });
    expect(registry.get("a")).toBe(current);
    expect(readAgentTeamEventFact(team.withEventFact(event))).toBeUndefined();
    expect(team.snapshot().members).toMatchObject([{ status: "running" }]);
    expect(work.all).not.toHaveBeenCalled();
    expect(JSON.stringify(old)).not.toContain("registration");
  });

  it.each(["completed", "failed", "killed"] as const)("AT22: only the original cold %s fact rolls back a mixed Windows path", async (status) => {
    const { registry, team, transcript } = projectionFixture();
    const outputFile = "C:\\runs/team-a/output.txt";
    transcript.set("a", outputFile);
    const prior = task("a", { outputFile, status, notified: true, executionId: undefined, restoredFromRunMetadata: true });
    const running = task("a", { outputFile: "C:\\runs\\team-a\\output.txt",
      traceContext: { sessionId: parent, traceId: createTraceId(), attributes: { resumed: true } } });
    registry.register(running, { ...prior, parentSessionId: other });
    expect(registry.get("a")).toBeUndefined();
    registry.register(running, prior);
    const pending = registry.waitForTerminal("a");
    // 目录拼接后的同路径副本没有写权；原引用也不能把登记后修改的字段带回历史。
    registry.register({ ...prior });
    expect(registry.get("a")?.status).toBe("running");
    registry.register({ ...prior, outputFile: running.outputFile });
    expect(registry.get("a")?.status).toBe("running");
    prior.outputFile = "D:\\other\\output.txt";
    prior.startedAt.setTime(99);
    registry.register(prior);
    expect(await pending).toBeUndefined();
    expect(registry.get("a")).toMatchObject({ outputFile, status, restoredFromRunMetadata: true, notified: true });
    expect(registry.get("a")?.startedAt.getTime()).toBe(0);
    prior.outputFile = outputFile;
    prior.startedAt.setTime(0);
    expect(team.snapshot().members).toEqual([]);
    const sendMessage = vi.fn<NonNullable<SubagentPort["sendMessage"]>>().mockResolvedValue({ status: "success", messageId: "ok" });
    const port = team.bind({ launch: vi.fn(), run: vi.fn(), sendMessage });
    const retry = () => port.sendMessage!({
      sessionId: parent, to: "a", parentToolCallId: "retry", message: "Continue",
      workingDirectory: "root", workspaceRoot: "root", trace: { sessionId: parent, traceId: createTraceId() },
    });
    transcript.set("a", running.outputFile!);
    await expect(retry()).rejects.toThrow(/coordinator/i);
    transcript.set("a", outputFile);
    await retry();
    expect(sendMessage).toHaveBeenCalledOnce();
    registry.remove("a");
    registry.register(running, { ...prior });
    registry.register(prior);
    expect(registry.get("a")?.status).toBe("running");
    registry.update("a", (entry) => ({ ...entry, status: "killed" }));
    registry.register(prior);
    expect(registry.get("a")?.status).toBe("killed");
    expect(registry.get("a")?.restoredFromRunMetadata).toBeUndefined();
  });

  it("AT23: serializes file claims, binds dependency evidence to its original generation and keeps parked work live", () => {
    const { team, registry } = projectionFixture();
    registry.register(task("a"));
    registry.register(task("b", { childSessionId: other }));
    const a = team.captureExecution(identity);
    const b = team.captureExecution({ agentId: "b", executionId: "run-b", sessionId: other });
    const initial = team.snapshot().plan;
    const assigned = team.assignWork(a, initial.version, { files: ["src\\a.ts"], dependsOn: [] });
    expect(() => team.assignWork(b, initial.version, { files: [], dependsOn: [] })).toThrow(/version changed/i);
    expect(() => team.assignWork(b, assigned.version, { files: ["src/./a.ts"], dependsOn: [] })).toThrow(/claimed/i);
    expect(() => team.assignWork(b, assigned.version, { files: ["../outside"], dependsOn: [] })).toThrow(/relative/i);
    expect(() => team.assignWork(b, assigned.version, { files: [], dependsOn: ["missing"] })).toThrow(/dependency/i);
    const waiting = team.assignWork(b, assigned.version, { files: ["src/b.ts"], dependsOn: ["a"] });
    expect(() => team.assignWork(a, waiting.version, { files: [], dependsOn: ["b"] })).toThrow(/cycle/i);
    registry.update("a", (entry) => ({ ...entry, parked: true }));
    const parked = team.snapshot().plan;
    expect(parked.version).not.toBe(waiting.version);
    expect(parked.tasks).toMatchObject([
      { taskId: "a", status: "running", parked: true, files: ["src/a.ts"] },
      { taskId: "b", blockedBy: ["a"], dependsOn: [{ taskId: "a", executionId: "run-a", status: "blocked" }] },
    ]);
    expect(() => team.assignWork(b, parked.version, { files: ["src/a.ts"], dependsOn: [] })).toThrow(/claimed/i);
    registry.update("a", (entry) => ({ ...entry, parked: false }));
    registry.update("a", (entry) => ({ ...entry, status: "completed" }));
    const resolved = team.snapshot().plan;
    expect(resolved.tasks[1]).toMatchObject({ blockedBy: [], dependsOn: [{ status: "completed" }] });
    expect(resolved.tasks[0]?.terminalEvidence).toMatchObject({ source: "registry", status: "completed" });
    expect(Object.isFrozen(resolved.tasks[1]?.dependsOn)).toBe(true);
    registry.remove("a");
    registry.register(task("a", { status: "completed" }));
    const replaced = team.snapshot().plan;
    expect(replaced.teamVersion).toBe(resolved.teamVersion);
    expect(replaced.version).not.toBe(resolved.version);
    expect(replaced.tasks.find((row) => row.taskId === "b")).toMatchObject({ blockedBy: ["a"], dependsOn: [{ status: "stale" }] });
    expect(() => team.assignWork(b, resolved.version, { files: [], dependsOn: [] })).toThrow(/version changed/i);
    registry.update("b", (entry) => ({ ...entry, status: "completed" }));
    expect(team.snapshot().plan.complete).toBe(false);
    expect(resolved.tasks[1]?.blockedBy).toEqual([]);
  });

  it("AT24: stale patches cannot restore claims, and only an original rollback restores dependency evidence", () => {
    const { team, registry } = projectionFixture();
    registry.register(task("a"));
    registry.register(task("b", { childSessionId: other }));
    const a = team.captureExecution(identity);
    const b = team.captureExecution({ agentId: "b", executionId: "run-b", sessionId: other });
    const first = team.assignWork(a, team.snapshot().plan.version, { files: ["old.ts"], dependsOn: [] });
    const stale = registry.get("a")!;
    team.assignWork(a, first.version, { files: ["new.ts"], dependsOn: [] });
    registry.update("a", () => ({ ...stale, parked: true }));
    const current = team.snapshot().plan;
    expect(current.tasks[0]?.files).toEqual(["new.ts"]);
    expect(first.tasks[0]?.files).toEqual(["old.ts"]);
    expect(() => team.assignWork(b, current.version, { files: ["x/../C:/file"], dependsOn: [] })).toThrow(/relative/i);
    if (process.platform === "win32") {
      expect(() => team.assignWork(b, current.version, { files: ["NEW.ts"], dependsOn: [] })).toThrow(/claimed/i);
    }
    registry.register(task("collision"));
    expect(() => team.assignWork(b, team.snapshot().plan.version, { files: ["new.ts"], dependsOn: [] })).toThrow(/conflict/i);
    registry.remove("collision");
    team.assignWork(b, team.snapshot().plan.version, { files: [], dependsOn: ["a"] });
    const original = registry.update("a", (entry) => ({ ...entry, status: "completed" }))!;
    const done = team.snapshot().plan;
    registry.register(task("a", { executionId: "resume", traceContext: {
      sessionId: parent, traceId: createTraceId(), attributes: { resumed: true },
    } }), original);
    expect(team.snapshot().plan.tasks[1]?.dependsOn[0]?.status).toBe("stale");
    registry.register(original);
    expect(registry.agentTeamRegistration("a")).not.toBe(a.registration);
    expect(team.snapshot().plan).toEqual(done);
    expect(() => team.captureExecution(a)).toThrow(/coordinator/i);
  });

  it("AT23: a failed prerequisite releases its file but cannot prove downstream completion", () => {
    const { team, registry } = projectionFixture();
    registry.register(task("a"));
    registry.register(task("b", { childSessionId: other }));
    const a = team.captureExecution(identity);
    const b = team.captureExecution({ agentId: "b", sessionId: other, executionId: "run-b" });
    team.assignWork(a, team.snapshot().plan.version, { files: ["work.ts"], dependsOn: [] });
    registry.update("a", (entry) => ({ ...entry, status: "failed" }));
    const plan = team.assignWork(b, team.snapshot().plan.version, { files: ["work.ts"], dependsOn: ["a"] });
    expect(plan.tasks[1]).toMatchObject({ files: ["work.ts"], blockedBy: ["a"] });
    registry.update("b", (entry) => ({ ...entry, status: "completed" }));
    expect(team.snapshot().plan).toMatchObject({ complete: false, tasks: [
      { terminalEvidence: { status: "failed" } }, { blockedBy: ["a"], terminalEvidence: { status: "completed" } },
    ] });
  });
});

describe("Agent Team coordinator exit", () => {
  it("AT19: shutdown reentry joins the runtime flight and the default runner stops only scoped members", async () => {
    const registry = new InMemoryRuntimeTaskRegistry();
    const runtime = createTestAgentRuntime(parent, { mode: "build", workingDirectory: "root" }, {
      runtimeTaskRegistry: registry, eventStore: createTestSessionEventStore(),
    });
    registry.register(task("a", { outputFile: undefined }));
    registry.register(task("foreign", { parentSessionId: other, outputFile: undefined }));
    registry.register(task("old", { branchGeneration: 1, outputFile: undefined }));
    registry.register(task("left", { childSessionId: other, outputFile: undefined }));
    registry.register(task("right", { childSessionId: other, outputFile: undefined }));
    let nested: Promise<void> | undefined;
    runtime.shutdownSignal.addEventListener("abort", () => { nested = runtime.closeOwnedWork(); }, { once: true });
    try {
      const first = runtime.closeOwnedWork();
      await first;
      expect(nested).toBe(first);
      expect(registry.get("a")?.status).toBe("killed");
      for (const id of ["foreign", "old", "left", "right"]) expect(registry.get(id)?.status).toBe("running");
    } finally {
      await runtime.close();
    }
  });

  it("AT19: a failed lost publication retries only the original and preserves undefined before cleanup errors", async () => {
    const { team, registry } = projectionFixture();
    registry.register(task("a"));
    registry.register(task("b", { childSessionId: other }));
    const failure = new Error("lost publication failed");
    vi.spyOn(registry, "update").mockImplementationOnce(() => { throw failure; });
    const close = vi.fn(async () => {}).mockRejectedValueOnce(undefined);
    const port = team.bind({ launch: vi.fn(), run: vi.fn(), close });
    let nested: Promise<void> | undefined;
    const off = registry.subscribe((id) => {
      if (id === "b" && registry.get(id)?.status === "lost") nested = port.close!();
    });
    const first = port.close!();
    await expect(first).rejects.toMatchObject({ errors: [undefined, failure] });
    off();
    expect(nested).toBe(first);
    expect(registry.get("a")?.status).toBe("running");
    expect(registry.get("b")?.status).toBe("lost");
    registry.remove("b");
    registry.register(task("b", { childSessionId: other }));
    await port.close!();
    await port.close!();
    expect(close).toHaveBeenCalledTimes(2);
    expect(registry.get("a")?.status).toBe("lost");
    expect(registry.get("b")?.status).toBe("running");
  });

  it("AT19: reconciles only abandoned registrations after owner cleanup, without hiding the close error", async () => {
    const { registry, team } = projectionFixture();
    registry.register(task("a", { parked: true, messageSink: { send: vi.fn() } }));
    registry.register(task("b", { childSessionId: other }));
    registry.register(task("c", { childSessionId: createSessionId("third-child") }));
    registry.register(task("foreign", { parentSessionId: other }));
    registry.register(task("work", { type: "local_bash" }));
    const original = team.captureExecution(identity);
    const watch = team.watchExecution(original);
    const waiting = registry.waitForTerminal("a");
    const background = registry.waitForBackgroundRequest("a");
    const failure = new Error("owner cleanup failed");
    const close = vi.fn(async () => {}).mockImplementationOnce(async () => {
      expect(team.activeMember(original)?.parked).toBe(true);
      registry.update("b", (current) => ({ ...current, status: "killed" }));
      registry.remove("c");
      registry.register(task("c", { childSessionId: createSessionId("third-child") }));
      throw failure;
    });
    const port = team.bind({ launch: vi.fn(), run: vi.fn(), close });
    try {
      await expect(port.close!()).rejects.toBe(failure);
      expect(team.activeMember(original)).toBeUndefined();
      expect(watch.signal.aborted).toBe(true);
      expect(await waiting).toMatchObject({ status: "lost" });
      expect(await background).toBeUndefined();
      for (const key of ["parked", "messageSink", "outputFile", "completedAt"]) {
        expect(registry.get("a")).not.toHaveProperty(key);
      }
      registry.update("a", (current) => ({ ...current, status: "completed" }));
      expect(team.snapshot().completionEvidence).toMatchObject({
        status: "incomplete", completed: 0, unsuccessful: 1, running: 1, lost: 1,
      });
      expect(team.snapshot().tasks[0]).not.toHaveProperty("terminalEvidence");
      expect(registry.get("b")?.status).toBe("killed");
      await port.close!();
      expect(close).toHaveBeenCalledTimes(2);
      for (const id of ["c", "foreign", "work"]) expect(registry.get(id)?.status).toBe("running");
    } finally {
      watch.dispose();
    }
  });

  it("AT19: owner close retry does not stop a same-id replacement registration", async () => {
    const { registry, team } = projectionFixture();
    const ownerFailure = new Error("owner close failed");
    const closeOwnedRuntimes = vi.fn(async () => {}).mockRejectedValueOnce(ownerFailure);
    const owner = createExploreSubagentPort({
      runtimeTaskRegistry: registry,
      runExploreAgent: vi.fn(async () => { throw new Error("not used"); }),
      emitParentEvent: vi.fn(async () => {}),
      closeOwnedRuntimes,
    });
    const port = team.bind(owner);
    registry.register(task("a", { outputFile: undefined }));

    let nested: Promise<void> | undefined;
    const off = registry.subscribe((id) => {
      if (id === "a" && registry.get(id)?.status === "killed") nested = owner.close!();
    });
    const firstCloseError = await port.close!().catch((error: unknown) => error);
    off();
    expect(nested).toBeDefined();
    await expect(nested).rejects.toBe(firstCloseError);
    expect(closeOwnedRuntimes).toHaveBeenCalledOnce();
    expect(firstCloseError).toBeInstanceOf(AggregateError);
    if (!(firstCloseError instanceof AggregateError)) throw new Error("Expected aggregate close error");
    expect(firstCloseError.errors).toHaveLength(1);
    expect(firstCloseError.errors[0]).toBe(ownerFailure);
    expect(registry.get("a")?.status).toBe("killed");
    registry.remove("a");
    registry.register(task("a", { executionId: "run-a", outputFile: undefined }));

    await port.close!();
    expect(closeOwnedRuntimes).toHaveBeenCalledTimes(2);
    expect(registry.get("a")).toMatchObject({ executionId: "run-a", status: "running" });
  });

  it("AT19: preserves an undefined owner rejection and leaves new registrations alone on retry", async () => {
    const { registry, team } = projectionFixture();
    registry.register(task("a"));
    const close = vi.fn(async () => {}).mockRejectedValueOnce(undefined);
    const port = team.bind({ launch: vi.fn(), run: vi.fn(), close });

    await expect(port.close!()).rejects.toBeUndefined();
    expect(registry.get("a")?.status).toBe("lost");
    registry.remove("a");
    registry.register(task("a"));
    await port.close!();
    expect(close).toHaveBeenCalledTimes(2);
    expect(registry.get("a")?.status).toBe("running");
  });

  it.each(["running", "parked"] as const)("AT20: a late %s hard-exit read cannot replace a restarted execution", async (status) => {
    const { registry, team, transcript, readMetadata, metadata } = projectionFixture();
    transcript.set("a", "C:\\runs/team-a/output.txt");
    readMetadata.mockResolvedValue({ ...metadata, status });
    const first = await team.recoverSnapshot();
    expect(first.members).toMatchObject([{ source: "history", status: "lost", completedAt: undefined }]);
    expect(first.tasks[0]).not.toHaveProperty("terminalEvidence");
    expect(first.plan.complete).toBe(false);
    expect(registry.all()).toEqual({});
    const stale = team.recoverSnapshot();
    registry.register(task("a"));
    registry.remove("a");
    await expect(stale).resolves.toMatchObject({ historyComplete: false, members: [], plan: { complete: false } });
    const replacing = team.recoverSnapshot();
    registry.register(task("a"));
    await expect(replacing).resolves.toMatchObject({
      members: [{ source: "spawned", status: "running", executionId: "run-a" }], plan: { complete: false },
    });
    expect(registry.get("a")?.status).toBe("running");
  });

  it("AT20: a restarted coordinator never infers live members from old metadata or completed siblings", async () => {
    const { registry, team, transcript, readMetadata, metadata } = projectionFixture();
    for (const id of ["a", "b", "c", "missing"]) transcript.set(id, `${id}.txt`);
    readMetadata.mockResolvedValueOnce(metadata)
      .mockResolvedValueOnce({ ...metadata, childSessionId: other, status: "running" })
      .mockResolvedValueOnce({ ...metadata, childSessionId: createSessionId("third-child"), status: "parked" })
      .mockResolvedValueOnce(undefined);
    const cold = await team.recoverSnapshot();
    expect(cold.completionEvidence).toMatchObject({ status: "incomplete", running: 0, lost: 2, completed: 1 });
    expect(cold.historyComplete).toBe(false);
    expect(cold.tasks.filter((row) => row.terminalEvidence)).toHaveLength(1);
    expect(cold.members.every((row) => row.source === "history" && !row.executionId)).toBe(true);
    expect(registry.all()).toEqual({});
    expect(team.snapshot().members).toEqual([]);
    registry.register(task("b", { childSessionId: other }));
    const live = team.snapshot(new Map([["b", { ...metadata, childSessionId: other }]]));
    expect(live.completionEvidence).toMatchObject({ status: "running", running: 1, completed: 0 });
    expect(live.tasks[0]).not.toHaveProperty("terminalEvidence");
  });
});

describe("default runtime Agent Team wiring", () => {
  it("AT02: reopens real child metadata without replay, then SendMessage resumes the same member once", async () => {
    const outputRootDir = await mkdtemp(join(tmpdir(), "zcode-agent-team-"));
    const sessionStore = createRecordingSubagentSessionStore();
    const config = {
      mode: "build" as const,
      workingDirectory: outputRootDir,
      workspacePath: outputRootDir,
      subagents: { outputRootDir, alwaysBackground: false },
      titleGeneration: { enabled: false },
    };
    let dispatched = false;
    let childCalls = 0;
    const open = () => createTestAgentRuntime(parent, config, {
      eventStore: createTestSessionEventStore(),
      sessionStore,
      modelFactory: createTestModelFactory({
        async generateText(_request, observation) {
          if (observation.invocationContext?.metadata?.querySource === "subagent") {
            childCalls++;
            return done();
          }
          if (dispatched) return done();
          dispatched = true;
          return {
            finishReason: "tool-calls", text: "", usage,
            toolCalls: [{
              id: "delegate", name: "Agent",
              input: { subagent_type: "general-purpose", description: "Review", prompt: "Review" },
            }],
          };
        },
      }),
    });
    let runtime = open();
    try {
      await runtime.executeTurn("Review with an agent");
      const first = getRuntimeAgentTeam(runtime)!.snapshot();
      expect(first.coordinator).toMatchObject({ sessionId: parent, workspaceIdentity: outputRootDir });
      expect(first.members).toMatchObject([{ status: "completed", parentToolCallId: "delegate" }]);
      expect(first.plan).toMatchObject({ teamVersion: first.version, complete: true, tasks: [{
        executionId: first.members[0]?.executionId, parked: false, files: [], dependsOn: [],
        terminalEvidence: { source: "registry", status: "completed" },
      }] });
      const member = first.members[0]!;
      await runtime.close();
      runtime = open();
      await runtime.resumeFromStore();
      const team = getRuntimeAgentTeam(runtime)!;
      expect(getRuntimeAgentTeam(runtime)).toBe(team);
      expect(Object.isFrozen(team)).toBe(true);
      expect(Object.keys(team).sort()).toEqual(["recoverSnapshot", "snapshot"]);
      expect(team.snapshot().members).toEqual([]);
      const recovered = await team.recoverSnapshot();
      expect(recovered.members).toMatchObject([
        { agentId: member.agentId, childSessionId: member.childSessionId, source: "history", status: "completed" },
      ]);
      expect(recovered.completionEvidence).toMatchObject({ status: "completed", completed: 1 });
      expect(recovered.tasks[0]?.terminalEvidence?.source).toBe("metadata");
      // AT17：没有 workspaceID 时只能按绑定 path 认领；目录与显式重建都不借用相同 ID 的另一工作区。
      const foreignPath = join(outputRootDir, "another-binding");
      expect(readAgentTeamDirectory(runtime, { id: parent, directory: outputRootDir, path: foreignPath }, new Map()))
        .toBeUndefined();
      const index = (runtime as unknown as AgentRuntimeInternal).transcriptAgentOutputFiles;
      const outputFile = index.get(member.agentId)!;
      index.delete(member.agentId);
      expect(await team.recoverSnapshot()).toMatchObject({ members: [], historyComplete: false });
      index.set(member.agentId, outputFile);
      const messages = await sessionStore.messages({ sessionID: parent });
      const anchored = messages.map(({ info, parts }) => ({ info: { ...info, anchor: { turnId: turn } }, parts }));
      const history = vi.spyOn(sessionStore, "messages");
      history.mockResolvedValueOnce(anchored);
      expect((await team.recoverSnapshot()).members[0]).toMatchObject({ parentTurnId: turn, parentToolCallId: "delegate" });
      history.mockResolvedValueOnce(anchored.map(({ info, parts }) => ({
        info, parts: parts.map((part) => part.type === "tool" ? {
          ...part, state: { status: "running" as const, input: {}, time: { start: 0 } },
        } : part),
      })));
      expect(await team.recoverSnapshot()).toMatchObject({ members: [], historyComplete: false });
      history.mockRestore();
      // AT12：同一份 metadata 不足以认领别人的 child，也不能复活被 rewind 移出的委派。
      const getSession = sessionStore.getSession.bind(sessionStore);
      const stored = vi.spyOn(sessionStore, "getSession");
      stored.mockImplementation(async (id) => {
        const session = await getSession(id);
        return session && id === member.childSessionId ? { ...session, path: foreignPath } : session;
      });
      expect(await team.recoverSnapshot()).toMatchObject({ members: [], historyComplete: false });
      stored.mockImplementation(async (id) => {
        const session = await getSession(id);
        return session && id === parent ? { ...session, path: foreignPath } : session;
      });
      await expect(team.recoverSnapshot()).rejects.toThrow(/team scope changed/i);
      stored.mockImplementation(async (id) => {
        const session = await getSession(id);
        return session && id === member.childSessionId ? { ...session, parentID: other } : session;
      });
      expect(await team.recoverSnapshot()).toMatchObject({
        members: [], historyComplete: false, completionEvidence: { status: "incomplete" },
      });
      const { info } = (await sessionStore.messages({ sessionID: parent }))[0]!;
      stored.mockImplementation(async (id) => {
        const session = await getSession(id);
        return session && id === parent ? {
          ...session, revert: { messageID: info.id, targetMessageID: info.id, keptMessageIDs: [] },
        } : session;
      });
      expect(await team.recoverSnapshot()).toMatchObject({
        members: [], historyComplete: true, completionEvidence: { status: "empty" },
      });
      stored.mockRestore();
      expect(runtime.hasRuntimeTask(member.taskId)).toBe(false);
      expect(childCalls).toBe(1);
      const internal = runtime as unknown as AgentRuntimeInternal;
      const port: SubagentPort = internal.subagentPort!;
      const sent = await port.sendMessage!({
        sessionId: parent, parentToolCallId: "continue", turnId: turn, to: member.agentId,
        message: "Continue", trace: internal.rootTraceContext,
        workspaceRoot: outputRootDir, workingDirectory: outputRootDir,
      });
      expect(sent.delivery).toBe("resumed_background");
      await port.waitForTask!(member.taskId);
      const after = await team.recoverSnapshot();
      expect(after.members).toMatchObject([{
        taskId: member.taskId, childSessionId: member.childSessionId, source: "resumed",
        status: "completed", parentToolCallId: "continue",
      }]);
      expect(after.members[0]!.executionId).not.toBe(member.executionId);
      expect(childCalls).toBe(2);
    } finally {
      await runtime.close();
      await rm(outputRootDir, { force: true, recursive: true });
    }
  });

  it.each([false, true])("AT04: verifies registration at coordinator enqueue (replaced=%s)", async (replace) => {
    const outputRootDir = await mkdtemp(join(tmpdir(), "zcode-team-route-"));
    const registry = new InMemoryRuntimeTaskRegistry();
    let original: RuntimeTaskSnapshot | undefined;
    let replacement: symbol | undefined;
    let receipt = "";
    // 修复原因（2026-12-28）：换代会唤醒旧前台 waiter，run 拒绝不代表 child 已收到工具回执。
    // 以真实 child 关闭后的占用释放为界，再核验回执与旧登记重放结果。
    const drained = Promise.withResolvers<void>();
    const sessionStore = createRecordingSubagentSessionStore();
    sessionStore.registerSessionRuntime = async () => async () => { drained.resolve(); };
    const runtime = createTestAgentRuntime(parent, {
      mode: "build", workingDirectory: outputRootDir,
      titleGeneration: { enabled: false }, subagents: { outputRootDir },
    }, {
      runtimeTaskRegistry: registry,
      eventStore: createTestSessionEventStore(),
      sessionStore,
      modelFactory: createTestModelFactory({
        async generateText(request) {
          if (original) {
            receipt = JSON.stringify(request.messages);
            if (replace) registry.register(original);
            return done();
          }
          original = Object.values(registry.all())[0]!;
          if (replace) replacement = registry.register({ ...original, executionId: "replacement" });
          return {
            finishReason: "tool-calls", text: "", usage,
            toolCalls: [{
              id: "reply", name: RESPOND_TO_COORDINATOR_TOOL_NAME,
              input: { message: "Progress report", summary: "Progress" },
            }],
          };
        },
      }),
    });
    const internal = runtime as unknown as AgentRuntimeInternal;
    const enqueue = vi.spyOn(internal, "enqueueSubagentMessage").mockReturnValue(undefined);
    const request = {
      agentType: "general-purpose", description: "Review", prompt: "Check the work",
      parentToolCallId: "delegate", sessionId: parent, trace: internal.rootTraceContext,
      workingDirectory: outputRootDir, workspaceRoot: outputRootDir,
    };
    try {
      await expect(internal.subagentPort!.run({ ...request, sessionId: other })).rejects.toThrow(/coordinator/i);
      expect(registry.all()).toEqual({});
      registry.register(task("foreign", { parentSessionId: other, status: "completed" }));
      await expect(internal.subagentPort!.sendMessage!({
        ...request, to: "foreign", message: "Continue",
      })).rejects.toThrow(/coordinator/i);
      expect(registry.get("foreign")?.parentSessionId).toBe(other);
      registry.remove("foreign");
      const run = internal.subagentPort!.run(request);
      if (replace) {
        await expect(run).rejects.toMatchObject({ type: CoreErrorType.ToolCancelled });
        expect(typeof replacement).toBe("symbol");
      } else {
        await run;
      }
      await drained.promise;
      expect(enqueue).toHaveBeenCalledTimes(replace ? 0 : 1);
      if (replace) {
        expect(receipt).toContain("failed to queue for the coordinator");
        expect(receipt).toContain("Subagent execution no longer belongs to this coordinator");
        expect(registry.agentTeamRegistration(original!.taskId)).toBe(replacement);
        expect(registry.get(original!.taskId)).toMatchObject({ executionId: "replacement", status: "running" });
      } else {
        expect(receipt).toContain("was queued for the coordinator");
        expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
          agentId: original?.agentId,
          childSessionId: original?.childSessionId,
          parentToolCallId: "delegate",
        }));
      }
    } finally {
      await runtime.close();
      await rm(outputRootDir, { force: true, recursive: true });
    }
  });
});

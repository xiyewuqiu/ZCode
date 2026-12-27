import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  createSessionEvent,
  createSessionId,
  createTraceId,
  SessionEventType,
  type SessionEvent,
} from "@zcode/contracts";
import {
  getRuntimeAgentTeam,
  InMemoryRuntimeTaskRegistry,
  RuntimeAgentTeam,
  type RuntimeTaskSnapshot,
} from "@zcode/core";
import { zcodeSessionSubagentsResultSchema } from "@zcode/shared";
import { subagentProjectionStateSchema } from "@zcode/shared/zcode-protocol-v4";
import { createRecordingSubagentSessionStore } from "../../core/tests/subagent-test-store.js";
import { createTestAgentRuntime } from "../../core/tests/test-agent-runtime.js";
import { createTestSessionEventStore } from "../../core/tests/test-event-store.js";
import { createTestModelFactory } from "../../core/tests/test-runtime-model.js";
import { listSessionSubagents } from "../src/zcode-protocol/server-operations.js";
import type { ZCodeProtocolAgentServerContext } from "../src/zcode-protocol/server-types.js";
import { ProductProjection } from "../src/zcode-protocol-v4/product-projection.js";

const parent = createSessionId("team-parent");
const child = createSessionId("team-child");
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

it("AT05: real Core events and V4 directory agree; legacy pagination and cold replay have no live authority", async () => {
  const outputRootDir = await mkdtemp(join(tmpdir(), "zcode-v4-team-"));
  const sessionStore = createRecordingSubagentSessionStore();
  const eventStore = createTestSessionEventStore();
  const gate = Promise.withResolvers<void>();
  const projection = new ProductProjection(parent, "live");
  let delegated = false;
  const runtime = createTestAgentRuntime(parent, {
    mode: "build", workingDirectory: outputRootDir,
    titleGeneration: { enabled: false }, subagents: { outputRootDir, alwaysBackground: false },
  }, {
    eventStore, sessionStore,
    eventSink: {
      async onSessionEvent(event) {
        if (event.sessionId === parent) projection.applyEvent(event);
      },
    },
    modelFactory: createTestModelFactory({
      async generateText(_request, observation) {
        if (observation.invocationContext?.metadata?.querySource === "subagent") {
          await gate.promise;
          return { finishReason: "stop", text: "reviewed", usage };
        }
        if (delegated) return { finishReason: "stop", text: "done", usage };
        delegated = true;
        return {
          finishReason: "tool-calls", text: "", usage,
          toolCalls: [{
            id: "delegate", name: "Agent",
            input: {
              intent: "review", description: "Review", prompt: "Review",
              subagent_type: "general-purpose", run_in_background: true,
            },
          }],
        };
      },
    }),
  });
  const sessions = new Map([[parent, { app: { runtime }, eventStore, stateRevision: 5 }]]);
  const context = { sessions, deps: { sessionStore } } as unknown as ZCodeProtocolAgentServerContext;
  const directory = (v4 = false) => listSessionSubagents(context, { sessionId: parent }, undefined, v4);
  try {
    await runtime.executeTurn("Delegate review");
    const snapshot = getRuntimeAgentTeam(runtime)!.snapshot();
    const member = snapshot.members[0]!;
    const team = {
      coordinatorSessionId: parent, branchGeneration: 0,
      taskId: member.taskId, source: "spawned", ownedTaskCount: 1,
    };
    const current = await directory(true);
    expect(current.running[0]?.team).toEqual(team);
    expect(projection.getSnapshot().subagents?.running[0]?.team).toEqual(team);
    const legacy = await directory();
    expect(zcodeSessionSubagentsResultSchema.parse(legacy).running[0]).not.toHaveProperty("team");
    gate.resolve();
    await vi.waitFor(() => expect(projection.getSnapshot().subagents?.ended?.[0]?.team).toEqual(team));
    expect(zcodeSessionSubagentsResultSchema.parse(await directory()).ended.items[0]).not.toHaveProperty("team");
    sessions.clear();
    const cold = await directory(true);
    const hydrated = new ProductProjection(parent, "cold");
    hydrated.seedSubagents({
      revision: cold.revision, childSessionIds: cold.childSessionIds, running: cold.running,
      ended: cold.ended.items.flatMap((item) => item.status === "lost" ? [] : [{ ...item, status: item.status }]),
    });
    const state = subagentProjectionStateSchema.parse(hydrated.getSnapshot().subagents);
    expect(state.running).toEqual([]);
    expect(state.ended?.[0]?.team).toEqual({ ...team, source: "history" });
    expect(state.ended?.[0]).not.toHaveProperty("stopControl");
  } finally {
    gate.resolve();
    await runtime.close();
    await rm(outputRootDir, { recursive: true, force: true });
  }
}, 20_000);

it("AT06: member work alone advances V4 once; stale events cannot replace a resumed member", () => {
  const registry = new InMemoryRuntimeTaskRegistry();
  const work = new InMemoryRuntimeTaskRegistry();
  const coordinator = { sessionId: parent, branchGeneration: 3, workspaceIdentity: "private-root" };
  const team = new RuntimeAgentTeam({
    registry, coordinator: () => coordinator,
    children: () => [{ registry: work, executionId: "run-1", sessionId: child, branchGeneration: 0 }],
    transcript: () => new Map(), readMetadata: vi.fn(),
  });
  const task: RuntimeTaskSnapshot = {
    type: "local_agent", taskId: "a", agentId: "a", agentType: "reviewer",
    childSessionId: child, parentSessionId: parent, executionId: "run-1", branchGeneration: 3,
    description: "Review", prompt: "private-prompt", outputFile: "private-output",
    startedAt: new Date(1), status: "running",
  };
  registry.register(task);
  const projection = new ProductProjection(parent, "epoch");
  const state = () => projection.getSnapshot().subagents!;
  const event = (type: SessionEvent["type"], patch: Record<string, unknown> = {}) =>
    team.withEventFact(createSessionEvent(type, parent, {
      agentId: "a", taskId: "a", executionId: "run-1", childSessionId: child,
      parentToolCallId: "delegate", agentType: "reviewer", background: true, ...patch,
    }));
  const spawn = event(SessionEventType.SubagentSpawned);
  expect(JSON.stringify(spawn)).not.toMatch(/ownedTaskCount|private-/);
  projection.applyEvent(spawn);
  expect(state().running[0]?.team).toEqual({
    coordinatorSessionId: parent, taskId: "a", branchGeneration: 3, source: "spawned", ownedTaskCount: 1,
  });
  const revision = state().revision;
  work.register({ ...task, type: "local_bash", parentSessionId: child, branchGeneration: 0 });
  const changed = event(SessionEventType.SubagentMessage);
  const deltas = projection.applyEvent(changed);
  expect(deltas.some((delta) => delta.op === "state.updated" && delta.patch.subagents)).toBe(true);
  expect(state().running[0]?.team?.ownedTaskCount).toBe(2);
  projection.applyEvent(event(SessionEventType.SubagentMessage));
  expect(state().revision).toBe(revision + 1);
  projection.applyEvent(createSessionEvent(SessionEventType.BackgroundTaskUpdated, parent, {
    taskId: "a", taskKind: "subagent", toolName: "Agent", childSessionId: child,
    parked: true, status: "running",
  }));
  expect(state().running[0]).toMatchObject({ parked: true, team: { ownedTaskCount: 2 } });
  registry.update("a", (entry) => ({ ...entry, status: "completed" }));
  const stopped = event(SessionEventType.SubagentStopped, { status: "completed" });
  projection.applyEvent(stopped);
  expect(state().ended?.[0]?.team).toMatchObject({ source: "spawned", ownedTaskCount: 1 });
  registry.register({
    ...task, executionId: "run-2",
    traceContext: { traceId: createTraceId(), sessionId: parent, attributes: { resumed: true } },
  });
  projection.applyEvent(event(SessionEventType.SubagentSpawned, {
    resumed: true, executionId: "run-2", parentToolCallId: "continue",
  }));
  projection.applyEvent(changed);
  projection.applyEvent(stopped);
  expect(state().running[0]).toMatchObject({
    toolCallId: "delegate", team: { source: "resumed", ownedTaskCount: 1 },
    stopControl: { taskId: "a", executionId: "run-2" },
  });
  projection.seedSubagents({ childSessionIds: [], running: [], ended: [], revision: 12 });
  projection.applyEvent(changed);
  expect(state().childSessionIds).toEqual([]);
  expect(state().running).toEqual([]);
});

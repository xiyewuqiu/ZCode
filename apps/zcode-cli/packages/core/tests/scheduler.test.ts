// ============================================================
// Test imports
// ============================================================
import { beforeEach, describe, expect, it } from "vitest";
import { ToolScheduler } from "../src/tool/scheduler.js";
import type { ToolDependency } from "../src/tool/scheduler.js";
import { CoreErrorType, type ToolCallId } from "@zcode/contracts";
import { executeToolBatch, executeToolSchedule } from "../src/tool/executor/batch-runner.js";
import type { ToolExecutorDeps } from "../src/tool/executor/types.js";
import type { ExecutableToolCall, ToolExecutionResult } from "../src/tool/types.js";

// -----------------------------------------------
// Tool Scheduler Tests
// -----------------------------------------------

describe("ToolScheduler", () => {
  let scheduler: ToolScheduler;

  beforeEach(() => {
    scheduler = new ToolScheduler();
  });

  describe("basic scheduling", () => {
    it("should handle empty tool list", () => {
      const schedule = scheduler.schedule([]);
      expect(schedule.items).toHaveLength(0);
      expect(schedule.parallelGroups).toHaveLength(0);
    });

    it("should handle single tool", () => {
      const tools: ToolDependency[] = [{ toolCallId: "tool_1" as ToolCallId, dependsOn: [] }];
      const schedule = scheduler.schedule(tools);
      expect(schedule.items).toHaveLength(1);
    });

    it("should detect circular dependencies", () => {
      const tools: ToolDependency[] = [
        { toolCallId: "tool_1" as ToolCallId, dependsOn: ["tool_2" as ToolCallId] },
        { toolCallId: "tool_2" as ToolCallId, dependsOn: ["tool_1" as ToolCallId] },
      ];
      expect(() => scheduler.schedule(tools)).toThrow();
    });
  });

  describe("parallel execution", () => {
    it("should group independent tools in parallel", () => {
      const tools: ToolDependency[] = [
        { toolCallId: "tool_1" as ToolCallId, dependsOn: [] },
        { toolCallId: "tool_2" as ToolCallId, dependsOn: [] },
        { toolCallId: "tool_3" as ToolCallId, dependsOn: [] },
      ];
      const schedule = scheduler.schedule(tools);
      expect(schedule.parallelGroups).toHaveLength(1);
    });

    it("should serialize side-effecting tools between safe batches", () => {
      const tools: ToolDependency[] = [
        {
          toolCallId: "tool_read_1" as ToolCallId,
          toolName: "Read",
          dependsOn: [],
          readOnly: true,
          concurrentSafe: true,
          destructive: false,
          sideEffectScope: "none",
        },
        {
          toolCallId: "tool_write" as ToolCallId,
          toolName: "Write",
          dependsOn: [],
          readOnly: false,
          concurrentSafe: false,
          destructive: false,
          sideEffectScope: "workspace",
        },
        {
          toolCallId: "tool_read_2" as ToolCallId,
          toolName: "Grep",
          dependsOn: [],
          readOnly: true,
          concurrentSafe: true,
          destructive: false,
          sideEffectScope: "none",
        },
      ];

      const schedule = scheduler.schedule(tools);

      expect(schedule.parallelGroups).toEqual([["tool_read_1"], ["tool_write"], ["tool_read_2"]]);
      expect(schedule.items.map((item) => item.canRunParallel)).toEqual([true, false, true]);
    });

    it("uses subagent metadata to decide whether Agent and Task can run in parallel", () => {
      const explicitlySerializedSchedule = scheduler.schedule([
        {
          toolCallId: "agent_1" as ToolCallId,
          toolName: "Agent",
          dependsOn: [],
          readOnly: true,
          concurrentSafe: false,
          sideEffectScope: "session",
        },
        {
          toolCallId: "task_1" as ToolCallId,
          toolName: "Task",
          dependsOn: [],
          readOnly: true,
          concurrentSafe: false,
          sideEffectScope: "session",
        },
      ]);
      const enabledSchedule = scheduler.schedule([
        {
          toolCallId: "agent_1" as ToolCallId,
          toolName: "Agent",
          dependsOn: [],
          readOnly: true,
          concurrentSafe: true,
          sideEffectScope: "session",
        },
        {
          toolCallId: "task_1" as ToolCallId,
          toolName: "Task",
          dependsOn: [],
          readOnly: true,
          concurrentSafe: true,
          sideEffectScope: "session",
        },
      ]);

      expect(explicitlySerializedSchedule.parallelGroups).toEqual([["agent_1"], ["task_1"]]);
      expect(enabledSchedule.parallelGroups).toEqual([["agent_1", "task_1"]]);
    });
  });

  describe("ordered settlement of independent parallelGroups", () => {
    it.each([false, true])("overlaps disjoint groups without crossing a serial fence (cancel=%s)", async (cancel) => {
      const calls: ExecutableToolCall[] = ["slow", "fast", "net", "fence", "last"].map((id) => ({
        id, name: id, input: {},
      }));
      const metadata = (name: string) => ({
        name, readOnly: true, concurrentSafe: name !== "fence", destructive: false,
        needsApproval: false, riskLevel: "low" as const,
        sideEffectScope: name === "net" ? "network" as const : "none" as const,
      });
      const deps = {
        maxConcurrency: 2, sessionId: "overlapping-groups", workspaceKey: "ordered-groups",
        registry: { get: (name: string) => ({ metadata: metadata(name) }) },
        emitEvent: async () => {},
      } as unknown as ToolExecutorDeps;
      const plan = new ToolScheduler({ maxConcurrency: deps.maxConcurrency }).schedule(
        calls.map(({ id }) => ({ ...metadata(id), toolName: id, toolCallId: id as ToolCallId, dependsOn: [] })),
      );
      expect(plan.parallelGroups).toEqual([["slow", "fast"], ["net"], ["fence"], ["last"]]);
      const controller = new AbortController();
      const release = Promise.withResolvers<void>();
      const networkDone = Promise.withResolvers<void>();
      const started: string[] = [];
      const completed: string[][] = [];
      const execute = async (call: ExecutableToolCall): Promise<ToolExecutionResult> => {
        started.push(call.id);
        if (call.id === "slow") await release.promise;
        if (call.id === "net") networkDone.resolve();
        return {
          toolCallId: call.id, toolName: call.name, success: true, output: call.id,
          startedAt: new Date(), completedAt: new Date(), durationMs: 0,
        };
      };
      const generator = executeToolSchedule(deps,
        (batch, options) => executeToolBatch(deps, execute, batch, options),
        calls, plan, { signal: controller.signal },
      );
      const run = (async () => {
        for (;;) {
          const next = await generator.next();
          if (next.done) return next.value;
          if (next.value.type === "batch_complete") {
            completed.push(next.value.results.map((result) => result.toolCallId));
          }
        }
      })();
      try {
        await networkDone.promise;
        expect(started).toEqual(["slow", "fast", "net"]);
        expect(completed).toEqual([]);
        if (cancel) controller.abort();
      } finally {
        release.resolve();
      }
      const results = await run;
      expect(completed).toEqual(plan.parallelGroups);
      expect(results.map((result) => result.toolCallId)).toEqual(calls.map((call) => call.id));
      expect(results.slice(0, 3).map((result) => result.output)).toEqual(["slow", "fast", "net"]);
      expect(started).toEqual(cancel ? ["slow", "fast", "net"] : plan.executionOrder);
      if (cancel) expect(results.slice(3).map((result) => result.error?.type)).toEqual([
        CoreErrorType.ToolCancelled, CoreErrorType.ToolCancelled,
      ]);
    });
  });

  describe("maxConcurrency", () => {
    it("should split parallel group when exceeding maxConcurrency", () => {
      const schedulerWithLimit = new ToolScheduler({ maxConcurrency: 2 });
      const tools: ToolDependency[] = [
        { toolCallId: "tool_1" as ToolCallId, dependsOn: [] },
        { toolCallId: "tool_2" as ToolCallId, dependsOn: [] },
        { toolCallId: "tool_3" as ToolCallId, dependsOn: [] },
        { toolCallId: "tool_4" as ToolCallId, dependsOn: [] },
        { toolCallId: "tool_5" as ToolCallId, dependsOn: [] },
      ];
      const schedule = schedulerWithLimit.schedule(tools);

      // With maxConcurrency=2, 5 tools should be split into 3 groups: [2, 2, 1]
      expect(schedule.parallelGroups).toHaveLength(3);
      expect(schedule.parallelGroups[0]).toHaveLength(2);
      expect(schedule.parallelGroups[1]).toHaveLength(2);
      expect(schedule.parallelGroups[2]).toHaveLength(1);
    });

    it("should respect custom maxConcurrency of 1", () => {
      const schedulerWithLimit = new ToolScheduler({ maxConcurrency: 1 });
      const tools: ToolDependency[] = [
        { toolCallId: "tool_1" as ToolCallId, dependsOn: [] },
        { toolCallId: "tool_2" as ToolCallId, dependsOn: [] },
        { toolCallId: "tool_3" as ToolCallId, dependsOn: [] },
      ];
      const schedule = schedulerWithLimit.schedule(tools);

      // With maxConcurrency=1, all tools should be serialized
      expect(schedule.parallelGroups).toHaveLength(3);
      expect(schedule.parallelGroups[0]).toHaveLength(1);
      expect(schedule.parallelGroups[1]).toHaveLength(1);
      expect(schedule.parallelGroups[2]).toHaveLength(1);
    });

    it("should not split when tool count equals maxConcurrency", () => {
      const schedulerWithLimit = new ToolScheduler({ maxConcurrency: 3 });
      const tools: ToolDependency[] = [
        { toolCallId: "tool_1" as ToolCallId, dependsOn: [] },
        { toolCallId: "tool_2" as ToolCallId, dependsOn: [] },
        { toolCallId: "tool_3" as ToolCallId, dependsOn: [] },
      ];
      const schedule = schedulerWithLimit.schedule(tools);

      // With maxConcurrency=3 and exactly 3 tools, should be one group
      expect(schedule.parallelGroups).toHaveLength(1);
      expect(schedule.parallelGroups[0]).toHaveLength(3);
    });

    it("should default to maxConcurrency=10", () => {
      const defaultScheduler = new ToolScheduler();
      const tools: ToolDependency[] = Array.from({ length: 15 }, (_, i) => ({
        toolCallId: `tool_${i}` as ToolCallId,
        dependsOn: [],
      }));
      const schedule = defaultScheduler.schedule(tools);

      // Default maxConcurrency is 10, so 15 tools should be [10, 5]
      expect(schedule.parallelGroups).toHaveLength(2);
      expect(schedule.parallelGroups[0]).toHaveLength(10);
      expect(schedule.parallelGroups[1]).toHaveLength(5);
    });
  });
});

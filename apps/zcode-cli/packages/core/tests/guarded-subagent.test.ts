import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createSessionId,
  SessionEventType,
  type ExecutionPort,
  type PermissionBrokerRequest,
  type PermissionBrokerRequestOptions,
  type SessionEvent,
} from "@zcode/contracts";
import { createManualPermissionBroker } from "../src/permission/broker.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import { InMemoryRuntimeTaskRegistry } from "../src/subagent/runtime-task-registry.js";
import { createRecordingSubagentSessionStore } from "./subagent-test-store.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createTestSessionEventStore } from "./test-event-store.js";

// 修复原因（2026-12-20，2026-12-22 更正结论）：本组用例原本靠「子会话的 rm 触发审批」验证
// **子会话的阻塞交互是否路由回父会话**。危险命令的单次确认在 e38b89c4 一度被删除，
// 已于 2026-12-22 恢复（bash.ts 的 resolveBashPermissionCapability 在 guarded 下重新产出
// userApprovalRule）。但本组用的通路仍是 requiresUserInteraction（AskUserQuestion）：
// 它验证的是「阻塞交互路由回父会话」这一条独立契约，与危险命令识别无关，两条通路互不替代。
// 路由断言（origin.kind、"sessionId 改写为父会话"）原样保留。
//
// Explore 不在这张表里：它的工具白名单（subagent/explore-tools.ts）不含 AskUserQuestion，
// 没法走提问通路；它的全量放行改由下面那条 Bash 用例覆盖。
const QUESTION_INPUT = {
  questions: [
    {
      header: "Fixture",
      question: "Proceed with the guarded fixture?",
      options: [
        { label: "Yes", description: "Continue" },
        { label: "No", description: "Stop" },
      ],
    },
  ],
};

describe("guarded real subagent ingress", () => {
  it.each(["stop", "replace"] as const)(
    "AT21: %s revokes only the original member's pending approval and late claim",
    async (action) => {
      const outputRootDir = await mkdtemp(join(tmpdir(), "zcode-team-approval-"));
      const sessionId = createSessionId("team-approval-parent");
      const registry = new InMemoryRuntimeTaskRegistry();
      const broker = createManualPermissionBroker();
      const requests: Array<{ request: PermissionBrokerRequest; options?: PermissionBrokerRequestOptions }> = [];
      let calls = 0;
      const runtime = createTestAgentRuntime(sessionId, {
        mode: "guarded", workingDirectory: outputRootDir, titleGeneration: { enabled: false },
        subagents: { outputRootDir, alwaysBackground: false },
      }, {
        runtimeTaskRegistry: registry,
        eventStore: createTestSessionEventStore(),
        sessionStore: createRecordingSubagentSessionStore(),
        permissionBroker: {
          requestPermission(request, options) {
            requests.push({ request, options });
            return broker.requestPermission(request, options);
          },
        },
        modelFactory: createTestModelFactory({
          async generateText() {
            const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
            if (++calls > 2) return { finishReason: "stop", text: "done", usage };
            return {
              finishReason: "tool-calls", text: "", usage,
              toolCalls: [{ id: `question-${calls}`, name: "AskUserQuestion", input: QUESTION_INPUT }],
            };
          },
        }),
      });
      const internal = runtime as unknown as AgentRuntimeInternal;
      const port = internal.subagentPort!;
      const runs = Promise.allSettled(["member-a", "member-b"].map((id) => port.run({
        agentType: "general-purpose", description: id, prompt: id, parentToolCallId: id,
        sessionId, trace: internal.rootTraceContext, workingDirectory: outputRootDir, workspaceRoot: outputRootDir,
      })));
      try {
        await vi.waitFor(() => expect(broker.listPendingRequests()).toHaveLength(2));
        const a = requests.find(({ request }) => request.origin?.parentToolCallId === "member-a")!;
        const b = requests.find(({ request }) => request.origin?.parentToolCallId === "member-b")!;
        const id = a.request.origin!.agentId;
        const original = registry.get(id)!;
        if (action === "replace") {
          const token = registry.agentTeamRegistration(id);
          registry.remove(id);
          registry.register({ ...original, messageSink: undefined });
          expect(registry.agentTeamRegistration(id)).not.toBe(token);
        } else {
          await expect(port.stopTask!(id)).resolves.toMatchObject({ status: "killed" });
        }
        expect(a.options?.signal?.aborted).toBe(true);
        expect(a.options?.claimResponse?.()).toBe(false);
        expect(broker.resolvePermission(a.request.requestId, { decision: "allow" })).toBe(false);
        expect(b.options?.signal?.aborted).toBe(false);
        expect(broker.listPendingRequests()).toEqual([b.request]);
        expect(broker.resolvePermission(b.request.requestId, { decision: "deny", reason: "B only" })).toBe(true);
        expect(await runs).toMatchObject([{ status: "rejected" }, { status: "fulfilled" }]);
        expect(registry.get(id)).toMatchObject({
          executionId: original.executionId, status: action === "replace" ? "running" : "killed",
        });
        expect(registry.get(b.request.origin!.agentId)?.status).toBe("completed");
        expect(broker.listPendingRequests()).toEqual([]);
      } finally {
        for (const pending of broker.listPendingRequests()) {
          broker.resolvePermission(pending.requestId, { decision: "deny" });
        }
        await runtime.close();
        await rm(outputRootDir, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ["general-purpose", false],
    ["general-purpose", true],
    ["custom", false],
  ] as const)(
    "%s routes a real pending interaction to its parent (background=%s)",
    async (agentType, background) => {
      const requests: PermissionBrokerRequest[] = [];
      let mainCalls = 0;
      let childCalls = 0;
      const childModelRequests: string[] = [];
      const eventStore = createTestSessionEventStore();
      const parentEvents: SessionEvent[] = [];
      const broker = createManualPermissionBroker({
        onRequest: (request) => {
          requests.push(request);
        },
      });
      const sessionId = createSessionId("guarded-parent");
      const runtime = createTestAgentRuntime(
        sessionId,
        {
          mode: "guarded",
          workingDirectory: "/workspace/guarded-fixture",
          bashShellSelection: {
            dialect: "posix",
            source: "auto-detected",
            display: { name: "bash" },
          },
          subagents: {
            profiles: [
              {
                name: "custom",
                description: "custom",
                source: "user",
                // 提问通路需要 AskUserQuestion 在子会话工具面里（Bash 保留，证明工具面本身没被改）。
                tools: ["Bash", "AskUserQuestion"],
                systemPrompt: "test",
                permissionMode: "bypassPermissions",
              },
            ],
          },
        },
        {
          eventStore,
          permissionBroker: {
            requestPermission: (request, options) =>
              broker.requestPermission(request, { ...options, timeoutMs: 3000 }),
          },
          modelFactory: createTestModelFactory({
            async generateText(request, observation) {
              const child =
                (observation.invocationContext?.metadata as { querySource?: string })
                  ?.querySource === "subagent";
              const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
              if (child) childModelRequests.push(JSON.stringify(request));
              if (child && ++childCalls === 1)
                return {
                  finishReason: "tool-calls",
                  text: "",
                  usage,
                  toolCalls: [
                    {
                      id: "guarded-child-question",
                      name: "AskUserQuestion",
                      input: QUESTION_INPUT,
                    },
                  ],
                };
              if (!child && ++mainCalls === 1)
                return {
                  finishReason: "tool-calls",
                  text: "",
                  usage,
                  toolCalls: [
                    {
                      id: "guarded-agent",
                      name: "Agent",
                      input: {
                        description: "test",
                        prompt: "test",
                        subagent_type: agentType,
                        run_in_background: background,
                      },
                    },
                  ],
                };
              return { finishReason: "stop", text: "done", usage };
            },
          }),
        },
      );
      const unsubscribe = runtime.subscribeEvents({
        onSessionEvent: (event) => {
          if (event.sessionId === sessionId) parentEvents.push(event);
        },
      });
      const turn = runtime.executeTurn("Run the fixture child");
      await vi.waitFor(async () => {
        expect(requests).toHaveLength(1);
        expect(
          parentEvents.some((event) => event.type === SessionEventType.PermissionRequested),
        ).toBe(true);
      });
      expect(requests).toHaveLength(1);
      // 路由身份：request 上的 sessionId 是父会话，origin 记住子代理归属。
      expect(requests[0]).toMatchObject({
        mode: "guarded",
        sessionId,
        origin: { kind: "subagent" },
        toolName: "AskUserQuestion",
      });
      const id = requests[0]!.requestId;
      expect(broker.listPendingRequests()).toHaveLength(1);
      expect(broker.resolvePermission(id, { decision: "deny", reason: "test denied" })).toBe(true);
      expect(broker.resolvePermission(id, { decision: "allow" })).toBe(false);
      await turn;
      await vi.waitFor(() =>
        expect(childModelRequests.some((request) => request.includes("test denied"))).toBe(true),
      );
      expect(
        parentEvents.filter((event) => event.type === SessionEventType.PermissionResolved),
      ).toHaveLength(1);
      expect(broker.listPendingRequests()).toEqual([]);
      unsubscribe();
    },
  );

  // 恢复原因（2026-12-22，run 50976464108）：上一条注释的前提已撤销——guarded 的危险命令
  // 单次确认在 e38b89c4 被删、已于本轮恢复（bash.ts 的 userApprovalRule →
  // PermissionService 的 approvalMode: "user-once"）。所以子代理执行 `rm -rf fixture`
  // 现在必须经父会话要一次确认，而不是直接放行。权威：spec
  // docs/dangerous-command-approval-v1-plan.md:79/:238 与 :254（guarded 子代理的危险命令
  // 经父会话 broker 以 user-once 请求，origin 标注子代理）。
  it("asks the parent once for a child's dangerous Bash under guarded", async () => {
    const requests: PermissionBrokerRequest[] = [];
    const executed: string[] = [];
    let mainCalls = 0;
    let childCalls = 0;
    const broker = createManualPermissionBroker({
      onRequest: (request) => {
        requests.push(request);
        // 立即拒绝：本用例只验证「请求确实路由到父会话且带 user-once」，
        // 不验证批准路径；让它悬着会白等 3s 的 broker 超时。
        broker.resolvePermission(request.requestId, { decision: "deny", reason: "fixture deny" });
      },
    });
    const runtime = createTestAgentRuntime(
      createSessionId("guarded-parent-bash"),
      {
        mode: "guarded",
        workingDirectory: "/workspace/guarded-fixture",
        bashShellSelection: {
          dialect: "posix",
          source: "auto-detected",
          display: { name: "bash" },
        },
        // 前台 Agent：本用例假定 `executeTurn` 返回时子会话的命令已经跑完。
        subagents: { alwaysBackground: false },
      },
      {
        eventStore: createTestSessionEventStore(),
        // 与 subagent-explore-permission-mode.test.ts 的桩同形，只是这里满足 ExecutionPort 类型。
        executionPort: {
          async run(request) {
            executed.push(JSON.stringify(request.command));
            const now = new Date();
            return {
              status: "completed",
              exitCode: 0,
              stdout: { text: "ok", bytes: 2, truncated: false },
              stderr: { text: "", bytes: 0, truncated: false },
              durationMs: 1,
              timedOut: false,
              cancelled: false,
              startedAt: now,
              completedAt: now,
            };
          },
        } satisfies ExecutionPort,
        permissionBroker: {
          requestPermission: (request, options) =>
            broker.requestPermission(request, { ...options, timeoutMs: 3000 }),
        },
        modelFactory: createTestModelFactory({
          async generateText(_request, observation) {
            const child =
              (observation.invocationContext?.metadata as { querySource?: string })
                ?.querySource === "subagent";
            const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
            if (child && ++childCalls === 1)
              return {
                finishReason: "tool-calls",
                text: "",
                usage,
                toolCalls: [
                  {
                    id: "guarded-child-rm",
                    name: "Bash",
                    input: {
                      intent: "test call",
                      // Wave 1.6：子代理的高风险命令同样先过 justification 门；本用例验证 guarded 确认路由。
                      justification:
                        "Remove the subagent fixture directory inside the workspace to verify guarded approval routing back to the parent session.",
                      command: "rm -rf fixture",
                    },
                  },
                ],
              };
            if (!child && ++mainCalls === 1)
              return {
                finishReason: "tool-calls",
                text: "",
                usage,
                toolCalls: [
                  {
                    id: "guarded-agent",
                    name: "Agent",
                    input: { description: "test", prompt: "test", subagent_type: "Explore" },
                  },
                ],
              };
            return { finishReason: "stop", text: "done", usage };
          },
        }),
      },
    );

    await runtime.executeTurn("Run the fixture child");

    // 恰好一次确认，且带 user-once 与子代理 origin —— 路由回父会话、不能被代答。
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      approvalMode: "user-once",
      mode: "guarded",
      input: { command: "rm -rf fixture" },
    });
    expect(requests[0]?.origin?.kind).toBe("subagent");
    // 未获批准前绝不执行。
    expect(executed).toHaveLength(0);
  });
});

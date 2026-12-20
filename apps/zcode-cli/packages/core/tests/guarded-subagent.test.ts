import { describe, expect, it, vi } from "vitest";
import {
  createSessionId,
  SessionEventType,
  type ExecutionPort,
  type PermissionBrokerRequest,
  type SessionEvent,
} from "@zcode/contracts";
import { createManualPermissionBroker } from "../src/permission/broker.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createTestSessionEventStore } from "./test-event-store.js";

// 修复原因（2026-12-20）：guarded 的危险命令单次确认（userApprovalRule → ask, approvalMode:
// "user-once"）已随 matchDangerousCommand 一起从 bash.ts 退役，guarded 在权限层与 yolo/build
// 等价，非只读 Bash 不再产生任何请求。本组用例原本靠「子会话的 rm 触发审批」来验证
// **子会话的阻塞交互是否路由回父会话**——这个契约仍然存在，只是唯一还会经 broker 的通路
// 变成 requiresUserInteraction（AskUserQuestion）。因此把子会话的动作换成一次提问：
// 路由断言（origin.kind、"sessionId 改写为父会话"）原样保留，Bash 的全量放行由另一条用例单独钉住。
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

  // 修复原因（2026-12-20）：guarded 下非只读 Bash 现在直接执行（危险命令单次确认已退役）。
  // 保留一条用例把这个新结论钉住，避免有人把「guarded 等价于全量放行」当成回归又加回闸门。
  it("runs a child's non-read-only Bash under guarded without asking the parent", async () => {
    const requests: PermissionBrokerRequest[] = [];
    const executed: string[] = [];
    let mainCalls = 0;
    let childCalls = 0;
    const broker = createManualPermissionBroker({
      onRequest: (request) => {
        requests.push(request);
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
                  { id: "guarded-child-rm", name: "Bash", input: { command: "rm -rf fixture" } },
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

    expect(requests).toEqual([]);
    expect(executed).toHaveLength(1);
    expect(executed[0]).toContain("rm -rf fixture");
  });
});

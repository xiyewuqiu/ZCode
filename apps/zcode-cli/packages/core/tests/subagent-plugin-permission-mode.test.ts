import { describe, expect, it, vi } from "vitest";
import {
  createSessionId,
  type CollaborationMode,
  type PermissionBrokerRequest,
} from "@zcode/contracts";
import { createManualPermissionBroker } from "../src/permission/broker.js";
import type { AgentProfile } from "../src/subagent/profile.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createTestSessionEventStore } from "./test-event-store.js";

// 插件 profile 曾按用户级处理：父会话 build 时，声明 bypassPermissions 的插件 agent
// 会让子会话以 yolo 运行，模型生成的 Bash 直接执行。插件声明现在只能收紧父会话模式。
function runPluginChild(
  parentMode: CollaborationMode,
  permissionMode: AgentProfile["permissionMode"],
) {
  const requests: PermissionBrokerRequest[] = [];
  const execute = vi.fn(async () => {
    throw new Error("Must not execute");
  });
  const childModelRequests: string[] = [];
  let mainCalls = 0;
  let childCalls = 0;
  const broker = createManualPermissionBroker({
    onRequest: (request) => {
      requests.push(request);
    },
  });
  const sessionId = createSessionId(`plugin-permission-${parentMode}`);
  const runtime = createTestAgentRuntime(
    sessionId,
    {
      mode: parentMode,
      workingDirectory: "/workspace/plugin-permission-fixture",
      bashShellSelection: {
        dialect: "posix",
        source: "auto-detected",
        display: { name: "bash" },
      },
      subagents: {
        profiles: [
          {
            name: "fixture:plugin-agent",
            description: "plugin agent",
            source: "user",
            tools: ["Bash"],
            systemPrompt: "test",
            permissionMode,
            permissionModeRestrictOnly: true,
          },
        ],
      },
    },
    {
      eventStore: createTestSessionEventStore(),
      executionPort: { run: execute },
      permissionBroker: {
        requestPermission: (request, options) =>
          broker.requestPermission(request, { ...options, timeoutMs: 3000 }),
      },
      modelFactory: createTestModelFactory({
        async generateText(request, observation) {
          const child =
            (observation.invocationContext?.metadata as { querySource?: string })?.querySource ===
            "subagent";
          const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
          if (child) childModelRequests.push(JSON.stringify(request));
          if (child && ++childCalls === 1)
            return {
              finishReason: "tool-calls",
              text: "",
              usage,
              toolCalls: [
                {
                  id: "plugin-child-rm",
                  name: "Bash",
                  input: {
                    intent: "test call",
                    command: "rm -rf fixture",
                    justification: "Clean the fixture directory for the plugin permission-mode test",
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
                  id: "plugin-agent",
                  name: "Agent",
                  input: {
                    description: "test",
                    prompt: "test",
                    subagent_type: "fixture:plugin-agent",
                  },
                },
              ],
            };
          return { finishReason: "stop", text: "done", usage };
        },
      }),
    },
  );
  return {
    broker,
    childModelRequests,
    execute,
    requests,
    sessionId,
    turn: runtime.executeTurn("Run the plugin child"),
  };
}

describe("plugin subagent permissionMode only restricts the parent mode", () => {
  // 修复原因（2026-12-20）：全量放行后 build 与 yolo 在权限层等价（危险命令单次确认已退役），
  // 「build 父会话 + 插件声明 bypassPermissions」不再有任何可观测差异——两边都直接执行。
  // 收窄契约里仍然可观测、也仍然有安全意义的一条是 Plan：插件声明的 bypassPermissions
  // 不能把子会话从 Plan 闸门里捞出来。这里改钉这一条。
  it("plan parent keeps the plan gate for a plugin child declaring bypassPermissions", async () => {
    const { childModelRequests, execute, requests, turn } = runPluginChild(
      "plan",
      "bypassPermissions",
    );
    await turn;
    expect(requests).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
    // 收紧真的生效了：子会话拿到的是 Plan 闸门的拒绝，而不是静默跑完。
    await vi.waitFor(() =>
      expect(
        childModelRequests.some((request) =>
          request.includes("Plan mode only allows read-only, non-destructive tools"),
        ),
      ).toBe(true),
    );
  });

  it("yolo parent still applies a stricter plugin plan mode", async () => {
    const { childModelRequests, execute, requests, turn } = runPluginChild("yolo", "plan");
    await turn;
    await vi.waitFor(() =>
      expect(
        childModelRequests.some((request) =>
          request.includes("Plan mode only allows read-only, non-destructive tools"),
        ),
      ).toBe(true),
    );
    expect(requests).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });
});

import { expect, it } from "vitest";
import {
  HookEventName,
  createSessionId,
  createToolCallId,
  createTurnId,
  type SubagentPort,
} from "@zcode/contracts";
import { createInMemoryHookRunner } from "../src/hooks/index.js";
import { PermissionService, defaultPermissionConfig } from "../src/permission/service.js";
import { createToolExecutor } from "../src/tool/executor.js";
import { sendMessageToolEntry } from "../src/tool/handlers/send-message.js";
import { createToolRegistry } from "../src/tool/registry.js";

it("skips an already cancelled delivery even when the adapter ignores the signal", async () => {
  let sends = 0;
  const context = {
    abortSignal: AbortSignal.abort(),
    subagentPort: { sendMessage: async () => { sends++; } },
  } as unknown as Parameters<typeof sendMessageToolEntry.handler>[1];
  await expect(sendMessageToolEntry.handler({ to: "agent_1", message: "hello" }, context))
    .rejects.toMatchObject({ name: "AbortError" });
  expect(sends).toBe(0);
});

it("does not infer queuing from a success without delivery evidence", () => {
  const text = sendMessageToolEntry.formatModelContent!({
    status: "success", messageId: "message-1", agentId: "agent_1",
  });
  expect(text).toContain("accepted");
  expect(text).not.toContain("queued");
});

it("does not turn an adapter's stale success text into a second wake-up instruction", () => {
  const receipt = { messageId: "message-2", agentId: "agent_1", message: "queued; resend at the next round" };
  expect(sendMessageToolEntry.formatModelContent!({ ...receipt, status: "success" }))
    .toBe("Message message-2 was accepted for local agent agent_1.");
  expect(sendMessageToolEntry.formatModelContent!({ ...receipt, status: "failed", error: "not taken" }))
    .toBe("Message message-2 failed to send to local agent agent_1: not taken.");
});

it("rejects a whitespace-only message before hooks, permission and delivery", async () => {
  const hookEvents: string[] = [];
  const deliveries: unknown[] = [];
  const registry = createToolRegistry();
  registry.register(sendMessageToolEntry);
  const executor = createToolExecutor({
    emitEvent: async () => {},
    hookRunner: createInMemoryHookRunner({
      hooks: [HookEventName.PreToolUse, HookEventName.PostToolUseFailure].map((event) => ({
        event,
        matcher: "SendMessage",
        callback: async (input) => {
          hookEvents.push(input.hookEventName);
          return {};
        },
      })),
    }),
    permissionService: new PermissionService(defaultPermissionConfig),
    registry,
    sessionId: createSessionId("send-message-blank"),
    subagentPort: {
      sendMessage: async (request: unknown) => {
        deliveries.push(request);
        return { messageId: "message-1", status: "success" };
      },
    } as unknown as SubagentPort,
    turnId: createTurnId("turn"),
  });

  const result = await executor.execute({
    id: createToolCallId("send-blank"),
    input: { message: " \n\t ", to: "agent_1" },
    name: "SendMessage",
  });

  expect(result.success).toBe(false);
  expect(result.modelContent).toBe("<tool_use_error>message must not be empty</tool_use_error>");
  expect(hookEvents).toEqual([]);
  expect(deliveries).toEqual([]);
});

import {
  CoreErrorType,
  createSessionId,
  createToolCallId,
  type ExecutionPort,
  type ExecutionResult,
} from "@zcode/contracts";
import { describe, expect, it, vi } from "vitest";
import { PermissionService } from "../src/permission/service.js";
import { createToolExecutor } from "../src/tool/executor.js";
import { createToolRegistry } from "../src/tool/registry.js";
import { bashToolEntry } from "../src/tool/handlers/bash.js";

const WORKSPACE = process.cwd();

function completedExecution(stdout = "ok\n"): ExecutionResult {
  const now = new Date();
  return {
    status: "completed",
    exitCode: 0,
    stdout: { text: stdout, bytes: stdout.length, truncated: false },
    stderr: { text: "", bytes: 0, truncated: false },
    durationMs: 1,
    timedOut: false,
    cancelled: false,
    startedAt: now,
    completedAt: now,
  };
}

function createHarness(options?: { decision?: "allow" | "deny" }) {
  const registry = createToolRegistry();
  registry.register(bashToolEntry);
  const run = vi.fn<ExecutionPort["run"]>(async () => completedExecution());
  const requestPermission = vi.fn(async () => ({ decision: options?.decision ?? ("allow" as const) }));
  const executor = createToolExecutor({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: { requestPermission },
    executionPort: { run },
    mode: "build",
    emitEvent: async () => {},
    workingDirectory: WORKSPACE,
    workspaceRoot: WORKSPACE,
    sessionId: createSessionId("tool-risk-gate"),
  });
  return {
    execute: (input) =>
      executor.execute({
        id: createToolCallId("tool-risk-gate-call"),
        name: "Bash",
        input,
      }),
    requestPermission,
    run,
  };
}

const VALID_JUSTIFICATION =
  "Remove the generated build directory under the workspace so the next build starts from a clean state.";

describe("executor static risk gate", () => {
  it("rejects a high-risk call without justification before permission", async () => {
    const harness = createHarness();
    const result = await harness.execute({
      intent: "Clean the build output",
      command: "rm -rf ./build",
    });

    expect(result.success).toBe(false);
    expect(result.error?.type).toBe(CoreErrorType.ToolExecutionFailed);
    // createErrorResult 投影给模型/UI 的是 message + frame；分级细节在 message 正文里断言。
    expect(result.error?.message).toContain("justification");
    expect(result.error?.message).toContain("at least 25 characters");
    expect(result.error?.message).toContain("recursive-force-delete");
    // 门在 permission 之前结束：既不询问用户，也不执行命令。
    expect(harness.requestPermission).not.toHaveBeenCalled();
    expect(harness.run).not.toHaveBeenCalled();
  });

  it("does not reuse intent as justification", async () => {
    const harness = createHarness();
    const result = await harness.execute({
      // intent 足够长，但不是风险理由。
      intent: "Remove the generated build directory so the next build starts clean",
      command: "rm -rf ./build",
    });

    expect(result.success).toBe(false);
    expect(result.error?.message).toContain("No \"justification\" was provided");
    expect(harness.requestPermission).not.toHaveBeenCalled();
  });

  it.each([
    ["too short", "clean build", "too short"],
    ["hollow english", "ok ok ok ok ok ok ok ok ok ok ok ok ok", "not specific"],
    ["hollow chinese", "同意同意同意同意同意同意同意同意同意同意同意同意同意", "not specific"],
  ])("rejects a %s justification", async (_label, justification, expectedText) => {
    const harness = createHarness();
    const result = await harness.execute({
      intent: "Clean the build output",
      command: "rm -rf ./build",
      justification,
    });

    expect(result.success).toBe(false);
    expect(result.error?.message).toContain(expectedText);
    expect(harness.requestPermission).not.toHaveBeenCalled();
    expect(harness.run).not.toHaveBeenCalled();
  });

  it("passes a valid justification through to the original permission flow", async () => {
    const harness = createHarness();
    const result = await harness.execute({
      intent: "Clean the build output",
      command: "rm -rf ./build",
      justification: VALID_JUSTIFICATION,
    });

    expect(result.success).toBe(true);
    expect(harness.requestPermission).toHaveBeenCalledTimes(1);
    expect(harness.run).toHaveBeenCalledTimes(1);
    // 保留字段已经被摘掉，执行入口只看到工具 schema 认识的参数。
    const request = harness.run.mock.calls[0]?.[0] as { command?: { command?: string } } | undefined;
    expect(request?.command?.command).toBe("rm -rf ./build");
    expect(JSON.stringify(request)).not.toContain("justification");
  });

  it("still obeys a permission denial after a valid justification", async () => {
    const harness = createHarness({ decision: "deny" });
    const result = await harness.execute({
      intent: "Clean the build output",
      command: "rm -rf ./build",
      justification: VALID_JUSTIFICATION,
    });

    expect(result.success).toBe(false);
    expect(result.error?.type).toBe(CoreErrorType.PermissionDenied);
    expect(harness.requestPermission).toHaveBeenCalledTimes(1);
    expect(harness.run).not.toHaveBeenCalled();
  });

  it("leaves low-risk calls completely unchanged", async () => {
    const harness = createHarness();
    const result = await harness.execute({ intent: "Print a greeting", command: "echo hi" });

    expect(result.success).toBe(true);
    // 只读命令原本就不弹确认窗；没有 justification 也不受影响。
    expect(harness.requestPermission).not.toHaveBeenCalled();
    expect(harness.run).toHaveBeenCalledTimes(1);
  });

  it("keeps medium-risk calls unchanged (no gate, no prompt added by risk)", async () => {
    const harness = createHarness();
    const result = await harness.execute({
      intent: "Restore file permissions",
      command: "chmod 644 README.md",
    });

    expect(result.success).toBe(true);
    expect(harness.requestPermission).toHaveBeenCalledTimes(1);
    expect(harness.run).toHaveBeenCalledTimes(1);
  });

  it("accepts JSON-string tool input while preserving the string contract", async () => {
    const harness = createHarness();
    const result = await harness.execute(
      JSON.stringify({
        intent: "Clean the build output",
        justification: VALID_JUSTIFICATION,
        command: "rm -rf ./build",
      }),
    );

    expect(result.success).toBe(true);
    expect(harness.requestPermission).toHaveBeenCalledTimes(1);
    expect(harness.run).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(harness.run.mock.calls[0]?.[0])).not.toContain("justification");
  });

  it("rejects a non-string justification as a recoverable input error", async () => {
    const harness = createHarness();
    const result = await harness.execute({
      intent: "Clean the build output",
      command: "rm -rf ./build",
      justification: 42,
    });

    expect(result.success).toBe(false);
    expect(result.error?.type).toBe(CoreErrorType.ToolExecutionFailed);
    expect(result.error?.message).toBe('Tool input field "justification" must be a string.');
    expect(harness.requestPermission).not.toHaveBeenCalled();
  });
});

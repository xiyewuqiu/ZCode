/**
 * Wave 0.4（docs/specs/desktop-agent-evolution.md §5）：超预算工具结果拒收。
 *
 * 验收口径：
 *   - 预算内的结果原样通过；
 *   - 超预算且只能截断时拒收，并回一个带 token 成本的错误（不回显正文、不返前缀）；
 *   - 已有的 artifact 落盘路径不受影响（完整输出留在文件里，模型拿预览）；
 *   - 预算可配置（工具 `maxModelTokens` > 环境变量 > 字节预算推导），`0` 显式关闭守卫。
 */

import { describe, expect, it } from "vitest";
import {
  CoreErrorType,
  createRootTraceContext,
  createSessionId,
  createToolCallId,
  createTurnId,
  SessionEventType,
  type SessionEvent,
  type ToolArtifactReadRequest,
  type ToolArtifactStorePort,
  type ToolArtifactWriteRequest,
  type ToolEntry,
} from "@zcode/contracts";
import { PermissionService, defaultPermissionConfig } from "../src/permission/service.js";
import { createToolExecutor } from "../src/tool/executor.js";
import {
  TOOL_RESULT_MAX_TOKENS_ENV,
  formatToolResultOverBudgetMessage,
  resolveToolResultTokenBudget,
} from "../src/tool/result-persistence-format.js";
import { createToolRegistry } from "../src/tool/registry.js";

class RecordingArtifactStore implements ToolArtifactStorePort {
  readonly requests: ToolArtifactWriteRequest[] = [];

  async writeToolResultArtifact(request: ToolArtifactWriteRequest) {
    this.requests.push(request);
    return {
      id: "artifact-1",
      uri: "zcode-artifact://test/artifact-1",
      path: "/artifacts/artifact-1.json",
      bytes: Buffer.byteLength(request.content, "utf8"),
      contentType: request.contentType ?? "text/plain",
      createdAt: new Date(),
    };
  }

  async readToolResultArtifact(_request: ToolArtifactReadRequest): Promise<never> {
    throw new Error("readToolResultArtifact should not be called");
  }
}

function budgetProbeEntry(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    capability: "Probe tool for the per-result token budget",
    metadata: {
      name: "BudgetProbe",
      description: "Probe",
      readOnly: true,
      destructive: false,
      concurrentSafe: true,
      timeoutMs: 1_000,
      maxOutputBytes: 1_000_000,
      sideEffectScope: "none",
      riskLevel: "low",
      needsApproval: false,
    },
    handler: async () => "payload",
    inputSchema: { type: "object", properties: {} },
    outputSchema: {},
    permission: {
      permission: "budgetProbe",
      reason: "probe",
      riskLevel: "low",
      sideEffectScope: "none",
      needsApproval: false,
      patternSources: ["toolName"],
      denyPriority: "beforeAsk",
    },
    resultBudget: { maxInlineBytes: 10_000, maxModelBytes: 10_000, strategy: "truncate" },
    timeout: { defaultMs: 1_000, maxMs: 1_000, allowCallOverride: false },
    cancellation: { supported: false, cleanup: "none", userVisibleMessage: "n/a" },
    trace: {
      required: true,
      propagateToAdapters: false,
      recordInput: "summary",
      recordOutput: "summary",
    },
    ...overrides,
  };
}

async function runBudgetTool(entry: ToolEntry, artifactStore?: ToolArtifactStorePort) {
  const sessionId = createSessionId("budget-probe");
  const turnId = createTurnId("budget-probe");
  const traceContext = createRootTraceContext({ sessionId, turnId });
  const events: SessionEvent[] = [];
  const registry = createToolRegistry();
  registry.register(entry, { silentDuplicateWarning: true });
  const executor = createToolExecutor({
    ...(artifactStore ? { artifactStore } : {}),
    emitEvent: async (event) => {
      events.push(event);
    },
    mode: "build",
    permissionBroker: {
      async requestPermission() {
        return { decision: "allow" as const };
      },
    },
    permissionService: new PermissionService(defaultPermissionConfig),
    registry,
    sessionId,
    turnId,
    traceContext,
    workingDirectory: process.cwd(),
  });
  const result = await executor.execute(
    { id: createToolCallId("call-budget"), input: {}, name: entry.metadata.name },
    { traceContext },
  );
  return {
    result,
    events,
    resultEvent: events.find((event) => event.type === SessionEventType.ToolCallResult),
  };
}

describe("per-result token budget resolution", () => {
  it("prefers the tool budget, then the env override, then the byte budget", () => {
    expect(resolveToolResultTokenBudget({ maxModelBytes: 30_000, maxModelTokens: 123 })).toBe(123);
    // 0 是显式关闭守卫，不能被环境变量或推导覆盖。
    expect(resolveToolResultTokenBudget({ maxModelBytes: 30_000, maxModelTokens: 0 })).toBe(0);

    const previous = process.env[TOOL_RESULT_MAX_TOKENS_ENV];
    process.env[TOOL_RESULT_MAX_TOKENS_ENV] = "777";
    try {
      expect(resolveToolResultTokenBudget({ maxModelBytes: 30_000 })).toBe(777);
    } finally {
      if (previous === undefined) delete process.env[TOOL_RESULT_MAX_TOKENS_ENV];
      else process.env[TOOL_RESULT_MAX_TOKENS_ENV] = previous;
    }

    // 推导沿用既有估算除数（3 字符/token），不引入第二个阈值口径。
    expect(resolveToolResultTokenBudget({ maxModelBytes: 3_000 })).toBe(1_000);
  });

  it("states the cost and the narrowing advice in the refusal text", () => {
    const message = formatToolResultOverBudgetMessage({
      budgetTokens: 10_000,
      estimatedTokens: 34_000,
      originalBytes: 120_000,
    });
    expect(message).toContain("~34k tokens");
    expect(message).toContain("per-result budget of ~10k tokens");
    expect(message).toContain("Nothing from this result was added to the context");
    expect(message).toContain("Narrow the call");
  });
});

describe("executor result budget guard", () => {
  it("passes a result that stays inside the budget", async () => {
    const { result } = await runBudgetTool(
      budgetProbeEntry({
        handler: async () => "small result",
        resultBudget: {
          maxInlineBytes: 10_000,
          maxModelBytes: 10_000,
          maxModelTokens: 1_000,
          strategy: "truncate",
        },
      }),
    );

    expect(result.success).toBe(true);
    expect(result.modelContent).toBe("small result");
    expect(result.serialization?.truncated).toBe(false);
  });

  it("rejects an over-budget result with its cost instead of truncating it", async () => {
    const payload = `NEEDLE-${"x".repeat(2_000)}`;
    const { result, resultEvent } = await runBudgetTool(
      budgetProbeEntry({
        handler: async () => payload,
        resultBudget: {
          maxInlineBytes: 200,
          maxModelBytes: 200,
          maxModelTokens: 40,
          strategy: "truncate",
        },
      }),
    );

    expect(result.success).toBe(false);
    expect(result.error?.type).toBe(CoreErrorType.ToolExecutionFailed);
    expect(result.error?.message).toContain("Tool result withheld");
    expect(result.error?.message).toContain("per-result budget of ~");
    expect(result.error?.message).toContain("Narrow the call");
    // 正文一个字都不回显：既不重复结果文本，也不返回「前 N 字符」的截断前缀。
    const modelText = String(result.modelContent ?? result.error?.message ?? "");
    expect(modelText).not.toContain("NEEDLE-");
    expect(result.error?.message).not.toContain("NEEDLE-");
    // 拒收走既有失败生命周期：没有 ToolCallResult 事件，也就没有「成功但被截断」的记录。
    expect(resultEvent).toBeUndefined();
  });

  it("keeps the persisted-output path instead of rejecting (no silent loss)", async () => {
    const artifactStore = new RecordingArtifactStore();
    const payload = `ART-${"y".repeat(4_000)}`;
    const { result } = await runBudgetTool(
      budgetProbeEntry({
        handler: async () => payload,
        resultBudget: {
          maxInlineBytes: 10_000,
          maxModelBytes: 200,
          maxModelTokens: 40,
          strategy: "artifact",
          artifact: { enabled: true, retention: "session" },
        },
      }),
      artifactStore,
    );

    expect(result.success).toBe(true);
    expect(artifactStore.requests).toHaveLength(1);
    expect(result.modelContent).toContain("<persisted-output>");
    expect(result.modelContent).toContain("/artifacts/artifact-1.json");
    expect(result.serialization?.truncated).toBe(true);
    expect(result.serialization?.artifactPath).toBe("/artifacts/artifact-1.json");
    // 结果文本只出现一次（预览里的开头），没有被再拼一遍完整正文。
    expect(String(result.modelContent).match(/ART-/g)).toHaveLength(1);
  });

  it("keeps the legacy truncation only when a tool explicitly disables the guard", async () => {
    const { result } = await runBudgetTool(
      budgetProbeEntry({
        handler: async () => "z".repeat(500),
        resultBudget: {
          maxInlineBytes: 200,
          maxModelBytes: 200,
          maxModelTokens: 0,
          strategy: "truncate",
        },
      }),
    );

    expect(result.success).toBe(true);
    expect(result.modelContent).toContain("Tool output truncated by resultBudget");
    expect(result.serialization?.truncated).toBe(true);
  });
});

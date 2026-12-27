/**
 * Wave 0.4（docs/specs/desktop-agent-evolution.md §5）：超预算工具结果拒收。
 *
 * 验收口径：
 *   - 预算内的结果原样通过；
 *   - 超预算且只能截断时拒收，并回一个带 token 成本的错误（不回显正文、不返前缀）；
 *   - 已有的 artifact 落盘路径不受影响（完整输出留在文件里，模型拿预览）；
 *   - 预算可配置（工具 `maxModelTokens` > 环境变量 > 字节预算推导），`0` 显式关闭守卫。
 */

import { describe, expect, it, vi } from "vitest";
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
import * as frameContract from "@zcode/zcode-cua/frame-contract";
import { PermissionService, defaultPermissionConfig } from "../src/permission/service.js";
import * as resultProjection from "../src/tool/executor/result-content-projection.js";
import { createToolExecutor } from "../src/tool/executor.js";
import {
  TOOL_RESULT_MAX_TOKENS_ENV,
  formatCompactPersistedOutputContent,
  formatGenericPersistedOutputContent,
  formatToolResultOverBudgetMessage,
  resolveToolResultTokenBudget,
} from "../src/tool/result-persistence-format.js";
import { createToolRegistry } from "../src/tool/registry.js";
import type { ToolExecutionResult } from "../src/tool/types.js";
import {
  modelContentForToolResult,
  stringifyToolResultOutput,
  toolBatchModelEntries,
} from "../src/runtime/helpers/tool-result.js";

const officialCuaPairMock = vi.hoisted(() => ({ enabled: false }));
vi.mock("@zcode/zcode-cua/frame-contract", async (importOriginal) => {
  const original = await importOriginal<typeof import("@zcode/zcode-cua/frame-contract")>();
  return {
    ...original,
    findOfficialCuaFrameContentPair: (content: unknown) => {
      const blocks: readonly unknown[] = Array.isArray(content) ? content : [];
      if (!officialCuaPairMock.enabled || blocks.length < 2) return undefined;
      return { image: blocks[0], imageRef: blocks[1], imageIndex: 0, imageRefIndex: 1 };
    },
  };
});

describe("runtime result projection", () => {
  const result: ToolExecutionResult = {
    toolCallId: "read-1",
    toolName: "Read",
    success: true,
    output: { raw: "not for the model" },
    serialization: {
      content: "short preview",
      truncated: true,
      originalBytes: 250_000,
      returnedBytes: 13,
      artifactPath: "/session/full.txt",
      budgetStrategy: "artifact",
    },
    startedAt: new Date(0),
    completedAt: new Date(1),
    durationMs: 1,
    hookAdditionalContexts: ["read hook"],
  };

  it("preserves serialization-only previews and adds a missing recovery reference once", () => {
    const content = stringifyToolResultOutput(result);
    expect(content).toContain("short preview");
    expect(content).toContain("250000");
    expect(content).toContain("/session/full.txt");
    expect(content).not.toContain("not for the model");
    expect(modelContentForToolResult({ ...result, modelContent: content })).toBe(content);
    const references = [{ type: "tool_reference" as const, toolName: "Read" }];
    expect(modelContentForToolResult({
      ...result,
      serialization: { ...result.serialization!, modelContent: references },
    })).toBe(references);
  });

  it("does not mistake a path substring in a preview for the recovery notice", () => {
    const preview = "Read from /session/full.txt.bak";
    const text = modelContentForToolResult({ ...result, modelContent: preview });
    expect(text).toContain(preview);
    expect(text).toContain("artifactPath=/session/full.txt, originalBytes=250000");
    expect(modelContentForToolResult({ ...result, modelContent: text })).toBe(text);
  });

  it("requires a complete artifact reference with the matching size, not a preview fragment", () => {
    const input = { content: "preview".repeat(1000), originalBytes: 250_000, persistedPath: "/session/full.txt" };
    const project = (modelContent: string) => stringifyToolResultOutput({ ...result, modelContent });
    const notice = "[Tool output truncated by resultBudget: artifactPath=/session/full.txt, originalBytes=250000";
    const generic = formatGenericPersistedOutputContent(input);
    for (const complete of [
      generic,
      formatCompactPersistedOutputContent(input),
      `short preview\n\n${notice}, maxModelBytes=150, strategy=artifact]`,
    ]) expect(project(complete)).toBe(complete);
    for (const partial of [
      generic.replace("</persisted-output>", ""),
      generic.replace("250 KB", "1 KB"),
      `${generic}\n${generic}`,
      generic.replace("preview", "<persisted-output>nested</persisted-output>"),
      `preview\n${notice}, unfinished`,
    ]) {
      const repaired = project(partial);
      expect(repaired).toBe(`${partial}\n\n${notice}]`);
      expect(project(repaired)).toBe(repaired);
    }
  });

  it("does not join disconnected markers or claim a malformed recovery path", () => {
    const preview = "[Tool output truncated by resultBudget: originalBytes=1]\nother: originalBytes=250000]";
    const serialization = { ...result.serialization!, artifactPath: "/session/a\nnot-a-path" };
    const text = stringifyToolResultOutput({ ...result, serialization, modelContent: preview });
    expect(text).toContain("[Tool output truncated by resultBudget: originalBytes=250000]");
    expect(text).toContain("read-only");
    expect(text).not.toContain("artifactPath=");
    expect(modelContentForToolResult({ ...result, serialization, modelContent: text })).toBe(text);
  });

  it("deduplicates replayed call IDs and hooks within a batch, not equal outputs of distinct calls", () => {
    const batch = toolBatchModelEntries([result, { ...result }, { ...result, toolCallId: "read-2" }], {
      registry: createToolRegistry(),
    });
    expect(batch.toolResults.map((entry) => entry.message.toolCallId)).toEqual(["read-1", "read-2"]);
    expect(batch.attachments.map((entry) => entry.content)).toEqual(["read hook", "read hook"]);
    expect(batch.toolResults[0]?.message.content).toBe(stringifyToolResultOutput(result));
  });

  it("uses only the first matching declaration result for both history and settlement", () => {
    const second = { ...result, toolCallId: "read-2" };
    const replay = { ...result, modelContent: "replayed", hookAdditionalContexts: ["extra"] };
    const batch = toolBatchModelEntries([
      { ...replay, toolName: "Other" }, { ...replay, toolCallId: "unknown" }, result, replay, second,
    ], {
      registry: createToolRegistry(),
      toolCallById: new Map([
        [result.toolCallId, { name: "Read" }],
        [second.toolCallId, { name: "Read" }],
      ]),
    });
    expect(batch.acceptedResults).toEqual([result, second]);
    expect(batch.toolResults.map((entry) => entry.message.toolCallId)).toEqual(["read-1", "read-2"]);
    expect(batch.attachments.map((entry) => entry.content)).toEqual(["read hook", "read hook"]);
  });

  it("applies each registered budget only to raw results, including exact byte and token limits", () => {
    const registry = createToolRegistry();
    const probe = budgetProbeEntry();
    for (const [name, maxModelTokens] of [["TokenProbe", 2], ["ByteProbe", 0]] as const) {
      registry.register({
        ...probe,
        metadata: { ...probe.metadata, name },
        resultBudget: { maxInlineBytes: 12, maxModelBytes: 12, maxModelTokens, strategy: "truncate" },
      }, { silentDuplicateWarning: true });
    }
    const { serialization: _serialization, ...raw } = result;
    const batch = toolBatchModelEntries([
      { ...raw, toolName: "TokenProbe", toolCallId: "exact", output: "a".repeat(6) },
      { ...raw, toolName: "TokenProbe", toolCallId: "tokens", output: "b".repeat(7) },
      { ...raw, toolName: "ByteProbe", toolCallId: "disabled", output: "c".repeat(12) },
      { ...raw, toolName: "ByteProbe", toolCallId: "bytes", output: "字".repeat(5) },
      { ...raw, toolName: "TokenProbe", toolCallId: "projected", modelContent: "p".repeat(20) },
    ], { registry });
    const messages = batch.toolResults.map((entry) => entry.message);
    expect(messages.map((message) => message.toolCallId)).toEqual([
      "exact", "tokens", "disabled", "bytes", "projected",
    ]);
    expect(messages[0]?.content).toBe("a".repeat(6));
    expect(messages[1]?.content).toContain("~3 tokens");
    expect(messages[1]?.content).toContain("2-token");
    expect(messages[1]?.content).not.toContain("b".repeat(7));
    expect(messages[2]?.content).toBe("c".repeat(12));
    expect(messages[3]?.content).toContain("15 bytes");
    expect(messages[3]?.content).toContain("12-byte");
    expect(messages[3]?.content).not.toContain("字");
    expect(messages[4]?.content).toBe("p".repeat(20));
  });

  it("marks a partial preview only once and never fabricates a recovery file", () => {
    const partial: ToolExecutionResult = {
      ...result,
      serialization: {
        content: "partial",
        truncated: true,
        originalBytes: 200,
        returnedBytes: 7,
        budgetStrategy: "truncate",
      },
    };
    const text = stringifyToolResultOutput(partial);
    expect(text).toContain("partial");
    expect(text).toContain("originalBytes=200");
    expect(text).not.toContain("artifactPath");
    expect(text).not.toContain("persisted-output");
    expect(modelContentForToolResult({ ...partial, modelContent: text })).toBe(text);
  });

  it("closes a call without replay when the raw object has no JSON representation", () => {
    const { serialization: _serialization, ...raw } = result;
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    for (const output of [circular, { toJSON: () => undefined }]) {
      const batch = toolBatchModelEntries([{ ...raw, output }], { registry: createToolRegistry() });
      expect(batch.toolResults).toHaveLength(1);
      const message = batch.toolResults[0]?.message;
      expect(message?.toolCallId).toBe(raw.toolCallId);
      expect(message?.content).toContain("could not serialize");
      expect(message?.content).toContain("side effects");
    }
  });

  it("applies the same token override to unregistered raw results without re-budgeting projections", ({ onTestFinished }) => {
    const previous = process.env[TOOL_RESULT_MAX_TOKENS_ENV];
    process.env[TOOL_RESULT_MAX_TOKENS_ENV] = "2";
    onTestFinished(() => {
      if (previous === undefined) delete process.env[TOOL_RESULT_MAX_TOKENS_ENV];
      else process.env[TOOL_RESULT_MAX_TOKENS_ENV] = previous;
    });
    const { serialization: _serialization, ...raw } = result;
    const over = { ...raw, output: "secret!" };
    const batch = toolBatchModelEntries([over], { registry: createToolRegistry() });
    expect(batch.acceptedResults).toEqual([over]);
    expect(batch.toolResults[0]?.message.content).toContain("2-token");
    expect(batch.toolResults[0]?.message.content).not.toContain(over.output);
    expect(modelContentForToolResult({ ...raw, output: "abcdef" })).toBe("abcdef");
    expect(modelContentForToolResult(result)).toContain("short preview");
    const budget = budgetProbeEntry().resultBudget;
    for (const maxModelTokens of [Number.NaN, -1, Infinity]) {
      expect(modelContentForToolResult(over, { ...budget, maxModelTokens })).toContain("2-token");
    }
    expect(modelContentForToolResult(over, { ...budget, maxModelTokens: 0 })).toBe(over.output);
    expect(modelContentForToolResult({ ...over, output: "x".repeat(100_001) }, {
      ...budget, maxModelBytes: Number.NaN, maxModelTokens: 0,
    })).toContain("100000-byte");
  });

  it("bounds unprojected UTF-8 output without claiming a file or authorizing side effect replay", () => {
    const { serialization: _serialization, ...raw } = result;
    const content = stringifyToolResultOutput({ ...raw, output: "长".repeat(40_000) });
    expect(content).toContain("120000");
    expect(content).toContain("read-only");
    expect(content).toContain("side effects");
    expect(content).not.toContain("长");
    expect(content).not.toContain("persisted-output");
    expect(modelContentForToolResult({ ...raw, output: "ok" })).toBe("ok");
  });
});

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

  it("rejects bounded model content when its shared token budget is exceeded", async () => {
    const payload = `BOUNDED-${"x".repeat(2_000)}`;
    const { result, resultEvent } = await runBudgetTool(
      budgetProbeEntry({
        handler: async () => payload,
        formatModelContent: (output) => String(output),
        // 该标记只表示工具已做 head/tail 定界，不能成为 token guard 的旁路。
        isModelContentBounded: () => true,
        resultBudget: {
          maxInlineBytes: 10_000,
          maxModelBytes: 10_000,
          maxModelTokens: 40,
          strategy: "truncate",
        },
      }),
    );

    expect(result.success).toBe(false);
    expect(result.error?.message).toContain("Tool result withheld");
    expect(result.error?.message).toContain("per-result budget of ~0.04k tokens");
    expect(result.error?.message).not.toContain("BOUNDED-");
    expect(resultEvent).toBeUndefined();
  });

  it("rejects over-budget tool references before preserving reference blocks", async () => {
    const payload = `REFERENCE-${"x".repeat(2_000)}`;
    const { result, resultEvent } = await runBudgetTool(
      budgetProbeEntry({
        handler: async () => payload,
        // tool_reference projection is an early return, but it still carries ordinary text cost.
        formatModelContent: () => [
          { type: "tool_reference" as const, toolName: "DeferredTool" },
          { type: "text" as const, text: payload },
        ],
        resultBudget: {
          maxInlineBytes: 10_000,
          maxModelBytes: 10_000,
          maxModelTokens: 40,
          strategy: "truncate",
        },
      }),
    );

    expect(result.success).toBe(false);
    expect(result.error?.message).toContain("Tool result withheld");
    expect(result.error?.message).not.toContain("REFERENCE-");
    expect(resultEvent).toBeUndefined();
  });

  it("rejects over-budget CUA content after projecting the mocked frame pair", async () => {
    // 修复原因（2026-12-27）：普通预算拒收也返回相同错误，必须核对本次模拟配对和真实投影的返回值。
    const findPair = vi.spyOn(frameContract, "findOfficialCuaFrameContentPair");
    const project = vi.spyOn(resultProjection, "projectOfficialCuaStructuredContent");
    officialCuaPairMock.enabled = true;
    try {
      const image = {
        type: "image" as const,
        mediaType: "image/png",
        dataUrl: "data:image/png;base64,aW1hZ2U=",
      };
      const imageRef = {
        type: "text" as const,
        text: JSON.stringify({
          image_ref: { frame_id: "frame-budget", width: 1, height: 1, actionable: true },
        }),
      };
      const blocks = [image, imageRef, { type: "text" as const, text: `CUA-${"x".repeat(2_000)}` }];
      const { result, resultEvent } = await runBudgetTool(
        budgetProbeEntry({
          handler: async () => ({ ok: true }),
          formatModelContent: () => blocks,
          modelContentProtection: "official_cua_frame_v1",
          resultBudget: {
            maxInlineBytes: 10_000,
            maxModelBytes: 10_000,
            maxModelTokens: 40,
            strategy: "truncate",
          },
        }),
      );

      expect(findPair).toHaveBeenCalledTimes(1);
      expect(findPair).toHaveBeenCalledWith(blocks);
      expect(findPair).toHaveReturnedWith({ image, imageRef, imageIndex: 0, imageRefIndex: 1 });
      expect(project).toHaveBeenCalledTimes(1);
      expect(project).toHaveBeenCalledWith(blocks, 10_000, "head");
      expect(project).toHaveReturnedWith({ content: blocks, truncated: false });
      expect(result.success).toBe(false);
      expect(result.error?.message).toContain("Tool result withheld");
      expect(result.error?.message).not.toContain("CUA-");
      expect(resultEvent).toBeUndefined();
    } finally {
      officialCuaPairMock.enabled = false;
      project.mockRestore();
      findPair.mockRestore();
    }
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

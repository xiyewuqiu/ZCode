/**
 * Wave 0.1（docs/specs/desktop-agent-evolution.md §5）：工具调用强制 `intent`。
 *
 * 三件事一起钉住：
 *   1. provider 看到的所有工具（内置 + MCP 代理）都带 `intent`，写/执行类在 required 里，只读工具可选；
 *   2. 归一化只有一处（executor），`intent` 不会漏进 handler 或上游 MCP server；
 *   3. 缺 intent 是结构化的可恢复错误，不是崩溃；有 intent 时它进既有的 ToolCallStarted 活动流。
 */

import { describe, expect, it } from "vitest";
import {
  CoreErrorType,
  MISSING_TOOL_INTENT_MESSAGE,
  SessionEventType,
  createRootTraceContext,
  createSessionId,
  createToolCallId,
  createTurnId,
  inspectToolIntent,
  isToolIntentRequired,
  withToolIntentSchema,
  type SessionEvent,
  type ToolCallStartedPayload,
  type ToolEntry,
} from "@zcode/contracts";
import { createMcpToolEntry } from "../src/mcp/index.js";
import { projectToolModelContract } from "../src/tool/model-contract.js";
import { PermissionService, defaultPermissionConfig } from "../src/permission/service.js";
import { createToolExecutor } from "../src/tool/executor.js";
import { applyPatchToolEntry } from "../src/tool/handlers/apply-patch.js";
import { bashToolEntry } from "../src/tool/handlers/bash.js";
import { editToolEntry } from "../src/tool/handlers/edit.js";
import { globToolEntry } from "../src/tool/handlers/glob.js";
import { jsToolEntry } from "../src/tool/handlers/node-repl.js";
import { readToolEntry } from "../src/tool/handlers/read.js";
import { writeToolEntry } from "../src/tool/handlers/write.js";
import { createToolRegistry } from "../src/tool/registry.js";
import type { ToolExecutionContext } from "../src/tool/types.js";
import { createMockMcpPort } from "./mcp-runtime-fixture.js";

function intentSchemaOf(entry: ToolEntry): {
  properties: Record<string, unknown>;
  required: string[];
} {
  const registry = createToolRegistry();
  registry.register(entry, { silentDuplicateWarning: true });
  const contract = registry.toContracts().find((tool) => tool.name === entry.metadata.name);
  const schema = contract?.inputSchema as {
    properties?: Record<string, unknown>;
    required?: string[];
  };
  return { properties: schema.properties ?? {}, required: schema.required ?? [] };
}

function probeEntry(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    capability: "Probe tool for the shared intent field",
    metadata: {
      name: "IntentProbe",
      description: "Probe",
      readOnly: false,
      destructive: false,
      concurrentSafe: true,
      timeoutMs: 1_000,
      maxOutputBytes: 10_000,
      sideEffectScope: "workspace",
      riskLevel: "low",
      needsApproval: false,
      // 与内置写/执行工具同契约：显式声明强制 intent。
      requiresIntent: true,
    },
    handler: async () => ({ ok: true }),
    inputSchema: { type: "object", properties: {} },
    outputSchema: {},
    permission: {
      permission: "intentProbe",
      reason: "probe",
      riskLevel: "low",
      sideEffectScope: "workspace",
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

async function runTool(
  entry: ToolEntry,
  input: Record<string, unknown>,
  handler?: (input: unknown, context: ToolExecutionContext) => Promise<unknown>,
) {
  const name = entry.metadata.name;
  const sessionId = createSessionId(`intent-${name}`);
  const turnId = createTurnId(`intent-${name}`);
  const traceContext = createRootTraceContext({ sessionId, turnId });
  const events: SessionEvent[] = [];
  const seenInputs: unknown[] = [];
  const registry = createToolRegistry();
  registry.register(
    {
      ...entry,
      handler: async (toolInput, context) => {
        seenInputs.push(toolInput);
        return handler ? handler(toolInput, context) : entry.handler(toolInput, context);
      },
    },
    { silentDuplicateWarning: true },
  );
  const executor = createToolExecutor({
    emitEvent: async (event) => {
      events.push(event);
    },
    mode: "yolo",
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
    { id: createToolCallId(`call-${name}`), input, name },
    { traceContext },
  );
  const started = events.find((event) => event.type === SessionEventType.ToolCallStarted);
  return {
    result,
    seenInputs,
    payload: started?.payload as ToolCallStartedPayload | undefined,
  };
}

describe("intent requirement rule", () => {
  it("has a capability rule that covers every declared write/exec tool", () => {
    // 声明方（内置写/执行工具、MCP 代理）按这条规则给出 requiresIntent；
    // 它也是防止新写工具忘记声明的判据。
    expect(isToolIntentRequired({ readOnly: false, sideEffectScope: "workspace" })).toBe(true);
    expect(isToolIntentRequired({ readOnly: false, sideEffectScope: "system" })).toBe(true);
    expect(isToolIntentRequired({ readOnly: false, sideEffectScope: "network" })).toBe(true);
    // 未声明范围按会碰外部世界处理（保守方向与 isWorldTouchingToolCall 一致）。
    expect(isToolIntentRequired({ readOnly: false })).toBe(true);

    for (const entry of [
      bashToolEntry,
      writeToolEntry,
      editToolEntry,
      applyPatchToolEntry,
      jsToolEntry,
    ]) {
      expect(entry.metadata.requiresIntent, entry.metadata.name).toBe(true);
      expect(isToolIntentRequired(entry.metadata), entry.metadata.name).toBe(true);
    }
  });

  it("leaves read-only and protocol-only tools optional", () => {
    expect(isToolIntentRequired({ readOnly: true, sideEffectScope: "none" })).toBe(false);
    expect(isToolIntentRequired({ readOnly: true, sideEffectScope: "network" })).toBe(false);
    // 只服务协议的工具（TaskStop / SubmitResult 这类）不产生需要冲突告警的副作用。
    expect(isToolIntentRequired({ readOnly: false, sideEffectScope: "session" })).toBe(false);
    expect(isToolIntentRequired({ readOnly: false, sideEffectScope: "userInteraction" })).toBe(
      false,
    );
  });
});

describe("intent schema projection", () => {
  it("marks write/exec provider contracts required and read-only ones optional", () => {
    const write = intentSchemaOf(writeToolEntry);
    expect(write.required).toContain("intent");
    expect(write.properties.intent).toMatchObject({ type: "string" });

    const bash = intentSchemaOf(bashToolEntry);
    expect(bash.required).toContain("intent");

    const read = intentSchemaOf(readToolEntry);
    expect(read.properties.intent).toMatchObject({ type: "string" });
    expect(read.required).not.toContain("intent");

    const glob = intentSchemaOf(globToolEntry);
    expect(glob.required).not.toContain("intent");
  });

  it("re-adds intent when a model-level projection replaces the input schema", () => {
    const entry = probeEntry({
      resolveModelContract: () => ({
        inputSchema: { type: "object", properties: { other: { type: "string" } } },
      }),
    });
    const registry = createToolRegistry();
    registry.register(entry, { silentDuplicateWarning: true });
    const base = registry.toContracts()[0]!;
    const projected = projectToolModelContract(base, entry, {});

    // 模型投影换掉 schema 后仍然必填 intent：provider 看到的契约与执行期拒收条件必须一致。
    expect((projected.inputSchema as { required?: string[] }).required).toContain("intent");
    expect((projected.inputSchema as { properties?: Record<string, unknown> }).properties).toHaveProperty(
      "intent",
    );
  });

  it("projects onto a copy, never onto the shared tool schema constant", () => {
    const before = JSON.stringify(writeToolEntry.inputSchema);
    const projected = withToolIntentSchema(writeToolEntry.inputSchema, { required: true });
    expect(JSON.stringify(writeToolEntry.inputSchema)).toBe(before);
    expect(JSON.stringify(projected)).not.toBe(before);
    expect((writeToolEntry.inputSchema as { required?: string[] }).required ?? []).not.toContain(
      "intent",
    );
  });

  it("leaves non-object schemas and unknown required shapes untouched", () => {
    const scalar = { type: "string" } as const;
    expect(withToolIntentSchema(scalar, { required: true })).toBe(scalar);

    const weird = { type: "object", required: "path" } as unknown as Record<string, unknown>;
    expect(withToolIntentSchema(weird, { required: true })).toBe(weird);
  });

  it("injects intent into MCP tool contracts without rewriting the server schema", () => {
    const registry = createToolRegistry();
    const serverSchema = { type: "object", properties: { query: { type: "string" } } };
    const mutable = createMcpToolEntry(
      "mcp__probe__search",
      {
        inputSchema: serverSchema,
        serverName: "probe",
        toolName: "search",
      },
      createMockMcpPort(),
      false,
    );
    const readOnly = createMcpToolEntry(
      "mcp__probe__lookup",
      {
        annotations: { readOnlyHint: true },
        inputSchema: serverSchema,
        serverName: "probe",
        toolName: "lookup",
      },
      createMockMcpPort(),
      false,
    );
    registry.register(mutable, { silentDuplicateWarning: true });
    registry.register(readOnly, { silentDuplicateWarning: true });

    const contracts = new Map(registry.toContracts().map((tool) => [tool.name, tool.inputSchema]));
    const mutableSchema = contracts.get("mcp__probe__search") as {
      properties?: Record<string, unknown>;
      required?: string[];
    };
    const readOnlySchema = contracts.get("mcp__probe__lookup") as {
      properties?: Record<string, unknown>;
      required?: string[];
    };

    expect(mutableSchema.required).toContain("intent");
    expect(readOnlySchema.properties?.intent).toMatchObject({ type: "string" });
    expect(readOnlySchema.required ?? []).not.toContain("intent");
    // 上游 server 的 schema 一字未改：intent 只是 ZCode 的调用元数据。
    expect(serverSchema).toEqual({ type: "object", properties: { query: { type: "string" } } });
    expect(mutable.inputSchema).not.toHaveProperty("properties.intent");
  });
});

describe("intent normalization", () => {
  it("trims the intent and removes it from the execution input", () => {
    const inspection = inspectToolIntent(
      { command: "ls", intent: "  list the repo root  " },
      { required: true },
    );
    expect(inspection).toEqual({
      status: "ok",
      input: { command: "ls" },
      intent: "list the repo root",
    });
  });

  it("rejects a missing or blank intent only when it is required", () => {
    expect(inspectToolIntent({ command: "ls" }, { required: true })).toEqual({
      status: "invalid",
      reason: "missing",
      message: MISSING_TOOL_INTENT_MESSAGE,
    });
    expect(inspectToolIntent({ command: "ls", intent: "   " }, { required: true })).toMatchObject({
      status: "invalid",
      reason: "missing",
    });
    expect(inspectToolIntent({ command: "ls" }, { required: false })).toEqual({
      status: "ok",
      input: { command: "ls" },
      intent: undefined,
    });
  });

  it("rejects a non-string intent and keeps the input parseable", () => {
    expect(inspectToolIntent({ intent: 42 }, { required: true })).toMatchObject({
      status: "invalid",
      reason: "invalid",
    });
  });

  it("normalizes JSON-string inputs while preserving their string representation", () => {
    expect(
      inspectToolIntent(JSON.stringify({ path: "a.ts", intent: "read a.ts" }), { required: true }),
    ).toEqual({ status: "ok", input: JSON.stringify({ path: "a.ts" }), intent: "read a.ts" });
  });
});

describe("executor intent enforcement", () => {
  it("rejects a write call without intent before the handler runs", async () => {
    let handlerCalls = 0;
    const { result, payload } = await runTool(
      { ...writeToolEntry, handler: async () => ({}) },
      { content: "hello", file_path: "/tmp/intent-probe.txt" },
      async () => {
        handlerCalls += 1;
        return {};
      },
    );

    expect(handlerCalls).toBe(0);
    expect(payload).toBeUndefined();
    expect(result.success).toBe(false);
    // 错误类型沿用统一的 ToolExecutionFailed（可恢复），正文是模型能自修的那一句。
    expect(result.error?.type).toBe(CoreErrorType.ToolExecutionFailed);
    expect(result.error?.message).toBe(MISSING_TOOL_INTENT_MESSAGE);
    // 模型看到的就是这句可自修的说明，不是崩溃栈（普通错误没有独立 modelContent，正文即 message）。
    expect(result.modelContent ?? result.error?.message).toBe(MISSING_TOOL_INTENT_MESSAGE);
  });

  it("passes a valid call through, records the intent on the started event, and hides it from the handler", async () => {
    const { result, seenInputs, payload } = await runTool(probeEntry(), {
      intent: "  probe the executor  ",
    });

    expect(result.success).toBe(true);
    expect(payload?.intent).toBe("probe the executor");
    expect(seenInputs).toEqual([{}]);
  });

  it("does not ask read-only tools for an intent", async () => {
    const entry = probeEntry({
      metadata: {
        ...probeEntry().metadata,
        name: "IntentReadProbe",
        readOnly: true,
        sideEffectScope: "none",
        // 只读工具不声明强制 intent（探针默认声明了，这里显式撤回）。
        requiresIntent: false,
      },
    });
    const { result, payload, seenInputs } = await runTool(entry, {});

    expect(result.success).toBe(true);
    expect(payload?.intent).toBeUndefined();
    expect(seenInputs).toEqual([{}]);
  });

  it("enforces the same rule for MCP tools and strips intent before the server call", async () => {
    const port = createMockMcpPort();
    const seen: unknown[] = [];
    const entry = createMcpToolEntry(
      "mcp__probe__write",
      {
        inputSchema: { type: "object", properties: { value: { type: "string" } } },
        serverName: "probe",
        toolName: "write",
      },
      {
        ...port,
        callTool: async (request) => {
          seen.push(request.arguments);
          return { content: [{ type: "text", text: "ok" }] };
        },
      },
      false,
    );

    const missing = await runTool(entry, { value: "x" });
    expect(missing.result.success).toBe(false);
    expect(missing.result.error?.message).toBe(MISSING_TOOL_INTENT_MESSAGE);

    const ok = await runTool(entry, { intent: "write the probe value", value: "x" });
    expect(ok.result.success).toBe(true);
    expect(ok.payload?.intent).toBe("write the probe value");
    // 上游 server 只收到自己的参数：intent 没有漏进 MCP 调用。
    expect(seen).toEqual([{ value: "x" }]);
  });
});

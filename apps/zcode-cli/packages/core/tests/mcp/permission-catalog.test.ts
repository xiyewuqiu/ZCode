import { expect, it, vi } from "vitest";
import type { McpConfigurationSnapshot, McpServerToolSnapshot, McpToolDescriptor } from "@zcode/contracts";
import {
  resetCapturedZCodeCuaBrokerCredentialsForTest,
  sanitizeZCodeRuntimeEnv,
  ZCODE_CUA_OFFICIAL_MCP_NAMESPACE_NAME,
  ZCODE_CUA_OFFICIAL_PLUGIN_ID,
  ZCODE_CUA_PLUGIN_AUTHORITY_ENV_KEY,
  ZCODE_PLUGIN_ID_ENV_KEY,
} from "@zcode/shared";
import { createRuntime, deferred, mcpStatus, messagesText, stdioServer, tool, toolNames } from "../mcp-runtime-fixture.js";

const lookupName = "mcp__local__lookup";
const lookup = { ...tool("local", "lookup"), name: lookupName };

function connected(...tools: McpToolDescriptor[]): McpServerToolSnapshot {
  return { status: mcpStatus("connected"), tools };
}

function call(name: string, input: Record<string, unknown> = { intent: "Look up the fixture record" }) {
  return { text: "", finishReason: "tool-calls", usage: {}, toolCalls: [{ id: "lookup", name, input }] };
}

it.each(["registered", "late", "narrowed"])("blocks a model naming an app-only tool before approval: %s", async (phase) => {
  const hidden = connected({ ...lookup, visibility: ["app"] });
  const snapshot = { local: phase === "registered" ? hidden : phase === "late" ? connected() : connected(lookup) };
  const requestPermission = vi.fn(async () => ({ decision: "allow" as const }));
  const callTool = vi.fn(async () => ({ content: [] }));
  const waitForServer = vi.fn(async () => ({ timedOut: false }));
  const { runtime, requests } = createRuntime({
    label: `app-only-${phase}`,
    snapshot,
    mcpPort: { callTool, waitForServer },
    permissionBroker: { requestPermission },
    respond: (_request, index) => {
      if (index !== 0) return;
      snapshot.local = hidden;
      return call(lookupName);
    },
  });
  try {
    await runtime.executeTurn("lookup");
    expect(toolNames(requests[0]).includes(lookupName)).toBe(phase === "narrowed");
    expect(messagesText(requests[1])).toContain("MCP tool is unavailable");
    expect(waitForServer).not.toHaveBeenCalled();
    expect(requestPermission).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
  } finally {
    runtime.beginShutdown();
  }
});

const changes: Array<{
  label: string;
  initial?: Partial<McpToolDescriptor>;
  next: Partial<McpToolDescriptor>;
  permitted?: boolean;
}> = [
  { label: "visibility", next: { visibility: ["app"] } },
  { label: "destructive", next: { annotations: { destructiveHint: true } } },
  { label: "readOnly", initial: { annotations: { readOnlyHint: true } }, next: {} },
  { label: "concurrency", initial: { annotations: { idempotentHint: true } }, next: {} },
  { label: "same projected name but different target", next: { toolName: "replacement" } },
  { label: "ordinary refresh", next: { description: "Updated description" }, permitted: true },
];

// 修复原因（2026-12-28）：在真实 broker 回调中换目录，区分「审批前已变」与「审批后才收窄」。
it.each(changes)("rechecks the MCP target after approval: $label", async ({ label, initial, next, permitted }) => {
  const snapshot = { local: connected({ ...lookup, ...initial }) };
  const requestPermission = vi.fn(async () => {
    snapshot.local = connected({ ...lookup, ...next });
    return { decision: "allow" as const };
  });
  const callTool = vi.fn(async () => ({ content: [{ type: "text", text: "record found" }] }));
  const { runtime, requests } = createRuntime({
    label: `approval-${label.replaceAll(" ", "-")}`,
    snapshot,
    mcpPort: { callTool },
    permissionBroker: { requestPermission },
    respond: (_request, index) => (index === 0 ? call(lookupName) : undefined),
  });
  try {
    await runtime.executeTurn("lookup");
    expect(toolNames(requests[0])).toContain(lookupName);
    expect(requestPermission).toHaveBeenCalledOnce();
    expect(callTool).toHaveBeenCalledTimes(permitted ? 1 : 0);
    expect(messagesText(requests[1])).toContain(permitted ? "record found" : "MCP tool is unavailable");
    if (label === "visibility") expect(toolNames(requests[1])).not.toContain(lookupName);
  } finally {
    runtime.beginShutdown();
  }
});

it("does not transfer the registered route to a different live tool with the same projected name", async () => {
  const snapshot = { local: connected(lookup) };
  const { runtime } = createRuntime({ label: "replaced-route", snapshot });
  try {
    await runtime.executeTurn("register");
    const entry = runtime.getToolRegistry().get(lookupName)!;
    snapshot.local = connected({ ...lookup, toolName: "replacement" });
    await expect(entry.resolveForExecution!({})).resolves.toMatchObject({ status: "unavailable" });
  } finally {
    runtime.beginShutdown();
  }
});

// 修复原因（2026-12-28）：工具字节完全相同也不能把在途调用交给改过启动参数的 server。
it.each([
  { phase: "before-wait", waits: 0, approvals: 0, calls: 0 },
  { phase: "waiting", waits: 1, approvals: 0, calls: 0 },
  { phase: "late-waiting", waits: 1, approvals: 0, calls: 0 },
  { phase: "approval", waits: 1, approvals: 1, calls: 0 },
  { phase: "equivalent", waits: 1, approvals: 1, calls: 1 },
  { phase: "unrelated", waits: 1, approvals: 1, calls: 1 },
])("keeps the projected MCP configuration through $phase", async ({ phase, waits, approvals, calls }) => {
  const snapshot = { local: phase === "late-waiting" ? connected() : connected(lookup) };
  let config: McpConfigurationSnapshot = { enabled: true, servers: { local: stdioServer() } };
  let notify = () => {};
  const publish = () => {
    const local = phase === "equivalent" ? stdioServer({ timeoutMs: undefined }) : stdioServer({ args: ["next.js"] });
    config = {
      enabled: true,
      servers: phase === "unrelated" ? { ...config.servers, other: stdioServer() } : { local },
    };
    notify();
  };
  const waitForServer = vi.fn(async () => {
    if (phase === "waiting" || phase === "late-waiting") publish();
    return { timedOut: false };
  });
  const requestPermission = vi.fn(async () => {
    if (phase === "approval" || phase === "equivalent" || phase === "unrelated") publish();
    return { decision: "allow" as const };
  });
  const callTool = vi.fn(async () => ({ content: [{ type: "text", text: "record found" }] }));
  const { runtime, requests } = createRuntime({
    label: `config-${phase}`,
    snapshot,
    mcpPort: { callTool, waitForServer },
    permissionBroker: { requestPermission },
    mcpConfigurationSource: {
      getSnapshot: () => config,
      subscribe(listener) {
        notify = listener;
        return () => {};
      },
      close() {},
    },
    respond: (_request, index) => {
      if (index !== 0) return;
      if (phase === "before-wait") publish();
      if (phase === "late-waiting") snapshot.local = connected(lookup);
      return call(lookupName);
    },
  });
  try {
    await runtime.executeTurn("lookup");
    expect(toolNames(requests[0]).includes(lookupName)).toBe(phase !== "late-waiting");
    expect(waitForServer).toHaveBeenCalledTimes(waits);
    expect(requestPermission).toHaveBeenCalledTimes(approvals);
    expect(callTool).toHaveBeenCalledTimes(calls);
    expect(messagesText(requests[1])).toContain(calls ? "record found" : "MCP tool is unavailable");
    // 下一正常请求必须已重新绑定；不能只拒绝旧调用，却永久保留失效的 resolver。
    const next = runtime.getToolRegistry().get(lookupName)!;
    await expect(next.resolveForExecution!({})).resolves.toMatchObject({ status: "ready" });
  } finally {
    runtime.beginShutdown();
  }
});

it.each(["authority", "approval", "alias-approval", "alias"])("keeps official CUA admission aligned with the live catalog: %s", async (scenario) => {
  const server = ZCODE_CUA_OFFICIAL_MCP_NAMESPACE_NAME;
  const authority = "fixture-authority";
  const canonical = "mcp__computer-use__lookup";
  const alias = "mcp__computer_use__lookup";
  const original = "mcp__plugin_zcode-cua_computer-use__lookup";
  const description = "catalog admission probe";
  const snapshot = {
    [server]: connected(
      { ...tool(server, "lookup"), name: original, description },
      { ...tool(server, "other"), description },
    ),
  };
  let config: McpConfigurationSnapshot = {
    enabled: true,
    servers: {
      [server]: stdioServer({ env: { [ZCODE_PLUGIN_ID_ENV_KEY]: ZCODE_CUA_OFFICIAL_PLUGIN_ID, [ZCODE_CUA_PLUGIN_AUTHORITY_ENV_KEY]: authority } }),
    },
    trustedOfficialCuaServerNames: [server],
  };
  let notify = () => {};
  sanitizeZCodeRuntimeEnv({
    ZCODE_CUA_PERMISSION_BROKER_SOCKET: "fixture-socket",
    [ZCODE_CUA_PLUGIN_AUTHORITY_ENV_KEY]: authority,
  });
  const revoke = () => {
    config = { ...config, trustedOfficialCuaServerNames: [] };
    notify();
  };
  const approvalName = scenario === "approval" ? canonical : scenario === "alias-approval" ? alias : undefined;
  const requested = deferred<void>();
  const approved = deferred<void>();
  const requestPermission = vi.fn(async () => {
    requested.resolve(undefined);
    await approved.promise;
    return { decision: "allow" as const };
  });
  const callTool = vi.fn(async () => ({ content: [] }));
  const { runtime, requests } = createRuntime({
    label: `catalog-${scenario}`,
    snapshot,
    mcpPort: { callTool },
    permissionBroker: { requestPermission },
    toolDisallowlist: scenario === "alias" ? [alias] : undefined,
    toolSearchMode: scenario === "alias" ? "native" : "off",
    mcpConfigurationSource: {
      getSnapshot: () => config,
      subscribe(listener) {
        notify = listener;
        return () => {};
      },
      close() {},
    },
    respond: (_request, index) => {
      if (index !== 0) return;
      if (approvalName) return call(approvalName);
      if (scenario === "alias") return call("ToolSearch", { query: description, max_results: 5 });
    },
  });
  try {
    const turn = runtime.executeTurn("first");
    if (approvalName) {
      // 修复原因（2026-12-28）：用真实待决审批隔开别名解析和身份撤销，不靠计时器猜测执行顺序。
      await Promise.race([requested.promise, turn]);
      revoke();
    }
    approved.resolve(undefined);
    await turn;
    const registry = runtime.getToolRegistry();
    if (approvalName) {
      expect(requestPermission).toHaveBeenCalledOnce();
      expect(callTool).not.toHaveBeenCalled();
      expect(messagesText(requests[1])).toContain("MCP tool is unavailable");
      // 修复原因（2026-12-28）：审批中撤权后，别名调用与失败回执仍须以原 ID 和准入时的规范名配对。
      const messages = requests[1]!.messages;
      expect(
        messages.flatMap((message) => message.toolCalls ?? []).find((item) => item.id === "lookup")?.name,
      ).toBe(canonical);
      expect(messages.find((message) => message.toolCallId === "lookup")?.toolName).toBe(canonical);
      expect(registry.get(alias)).toBeUndefined();
      expect(registry.get(canonical)).toBeUndefined();
      expect(registry.get(original)).toBeDefined();
      expect(registry.get(original)?.permissionCapabilityGroup).toBeUndefined();
      return;
    }
    if (scenario === "alias") {
      expect(registry.get(canonical)).toBeUndefined();
      expect(registry.get(alias)).toBeUndefined();
      expect(messagesText(requests[1])).toContain("mcp__computer-use__other");
      expect(messagesText(requests[1])).not.toContain(canonical);
      return;
    }
    const registered = registry.get(canonical)!;
    expect(registered.permissionCapabilityGroup).toBe("official_cua");
    revoke();
    await expect(registered.resolveForExecution!({})).resolves.toMatchObject({ status: "unavailable" });
    await runtime.executeTurn("trust removed");
    expect(registry.get(alias)).toBeUndefined();
    expect(registry.get(canonical)).toBeUndefined();
    expect(registry.get(original)).toBeDefined();
    expect(registry.get(original)?.permissionCapabilityGroup).toBeUndefined();
    config = { ...config, trustedOfficialCuaServerNames: [server] };
    notify();
    await runtime.executeTurn("trust restored");
    expect(registry.get(alias)?.permissionCapabilityGroup).toBe("official_cua");
    expect(registry.get(original)).toBeUndefined();
  } finally {
    runtime.beginShutdown();
    resetCapturedZCodeCuaBrokerCredentialsForTest();
  }
});

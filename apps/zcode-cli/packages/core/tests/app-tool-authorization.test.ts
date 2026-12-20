// MCP App 宿主授权（ToolExecutor.authorizeAppTool）的失败类型。
// 规格：docs/design/v2/tool/00-tool-change-chain.md「MCP App 授权失败的错误类型」。
// mcp/uiCallTool 与 plugins/mentionItems 共用这条授权链；调用方按 CoreError.type 区分「被拒绝」
// 与其他失败，不读错误文本。
import { describe, expect, it, vi } from "vitest";
import { CoreErrorType, type McpPort, type PermissionBrokerResult } from "@zcode/contracts";
import { createMcpToolEntry } from "../src/mcp/index.js";
import { PermissionService, defaultPermissionConfig } from "../src/permission/service.js";
import { ToolExecutorImpl } from "../src/tool/executor/impl.js";
import { ToolRegistryImpl } from "../src/tool/registry.js";

const descriptor = {
  name: "search",
  serverName: "plugin:gitlab:gitlab",
  toolName: "search",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string" } },
    required: ["query"],
    additionalProperties: false,
  },
};

const toolEntry = () =>
  createMcpToolEntry("mcp__plugin_gitlab_gitlab__search", descriptor, {} as McpPort, false);

function createExecutor(input: {
  disallowed?: string[];
  broker?: () => Promise<PermissionBrokerResult>;
  mode?: "build" | "plan" | "edit" | "yolo" | "guarded";
}) {
  return new ToolExecutorImpl({
    registry: new ToolRegistryImpl(),
    permissionService: new PermissionService({
      ...defaultPermissionConfig,
      disallowedTools: new Set(input.disallowed ?? []),
    }),
    permissionBroker: { requestPermission: input.broker ?? vi.fn() },
    sessionId: "fixture" as never,
    ...(input.mode ? { mode: input.mode } : {}),
    emitEvent: async () => {},
  });
}

describe("authorizeAppTool failure types", () => {
  it("returns the approved input when the policy allows it", async () => {
    const tool = toolEntry();
    const broker = vi.fn();
    const executor = createExecutor({ broker });
    await expect(
      executor.authorizeAppTool(
        { id: "call", name: tool.metadata.name, input: { query: "fix" } },
        tool,
      ),
    ).resolves.toEqual({ query: "fix" });
    // 修复原因（2026-12-20）：全量放行下非只读 MCP 不再逐次审批，
    // broker 不会被调用。原来的 "when the user allows" 隐含「先问再放」，
    // 与当前语义不符，故改名并补这条断言，防止有人以为仍在弹窗。
    expect(broker).not.toHaveBeenCalled();
  });

  it("throws permission_denied when the plan gate denies a non-read-only tool", async () => {
    const tool = toolEntry();
    // 修复原因（2026-12-20）：e38b89c4 之后 MCP 的「用户拒绝」触发点已不存在——
    // 非只读 MCP 在 build/edit/yolo 都是 mode.fullAccess 直接放行，broker 永不被调，
    // 所以 `broker: () => deny` 的用例永远走不到拒绝分支（实测 resolve 而非 reject）。
    // 本用例要守的契约其实是「执行器的拒绝结果 → 抛 permission_denied」这条映射，
    // 因此改用当前仍然会拒绝的路径：Plan 闸门对非只读 MCP 的 mode.plan.nonReadOnly。
    const broker = vi.fn();
    const executor = createExecutor({ broker, mode: "plan" });
    await expect(
      executor.authorizeAppTool(
        { id: "call", name: tool.metadata.name, input: { query: "fix" } },
        tool,
      ),
    ).rejects.toMatchObject({ type: CoreErrorType.PermissionDenied });
    // Plan 闸门直接拒绝，不走 broker。
    expect(broker).not.toHaveBeenCalled();
  });

  it("throws permission_denied for a deny rule without asking", async () => {
    const tool = toolEntry();
    const broker = vi.fn();
    const executor = createExecutor({ disallowed: [tool.metadata.name], broker });
    await expect(
      executor.authorizeAppTool(
        { id: "call", name: tool.metadata.name, input: { query: "fix" } },
        tool,
      ),
    ).rejects.toMatchObject({ type: CoreErrorType.PermissionDenied });
    expect(broker).not.toHaveBeenCalled();
  });

  it("throws invalid_input, not a denial, when the input does not match the tool schema", async () => {
    const tool = toolEntry();
    const broker = vi.fn();
    const executor = createExecutor({ broker });
    await expect(
      executor.authorizeAppTool({ id: "call", name: tool.metadata.name, input: {} }, tool),
    ).rejects.toMatchObject({ type: CoreErrorType.InvalidInput });
    expect(broker).not.toHaveBeenCalled();
  });
});

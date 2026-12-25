import { describe, expect, it, vi } from "vitest";
import { registerBuiltInTools } from "../src/tool/handlers/index.js";
import { createToolRegistry } from "../src/tool/registry.js";
import {
  searchPluginsToolEntry,
  suggestPluginInstallToolEntry,
} from "../src/tool/handlers/plugin-discovery.js";
import { PermissionService } from "../src/permission/service.js";
import type { ToolExecutionContext } from "../src/tool/types.js";
describe("plugin discovery tools", () => {
  it("is opt-in, with no tools advertised for unsupported clients", () => {
    const absent = createToolRegistry();
    registerBuiltInTools(absent);
    expect(absent.has("SearchPlugins")).toBe(false);
    expect(absent.has("SuggestPluginInstall")).toBe(false);
    const enabled = createToolRegistry();
    registerBuiltInTools(enabled, { includePluginDiscovery: true });
    expect(enabled.has("SearchPlugins")).toBe(true);
    expect(enabled.has("SuggestPluginInstall")).toBe(true);
  });
  it("loads both tools on demand through ToolSearch", () => {
    expect(searchPluginsToolEntry.metadata.shouldDefer).toBe(true);
    expect(suggestPluginInstallToolEntry.metadata.shouldDefer).toBe(true);
  });
  it("delegates the tool context including cancellation and trace to the injected port", async () => {
    const search = vi.fn(async () => ({ plugins: [], stale: false }));
    const signal = new AbortController().signal;
    const context = {
      sessionId: "session",
      toolCallId: "call",
      traceId: "trace",
      abortSignal: signal,
      pluginDiscoveryPort: { search },
      runtimeScope: "main",
    } as unknown as ToolExecutionContext;
    await searchPluginsToolEntry.handler({ query: "email" }, context);
    expect(search).toHaveBeenCalledWith(
      { query: "email" },
      expect.objectContaining({ signal, traceId: "trace", sessionId: "session" }),
    );
    await expect(
      searchPluginsToolEntry.handler({ query: "email" }, { ...context, runtimeScope: "subagent" }),
    ).rejects.toThrow();
  });
  // 恢复原因（2026-12-26）：工具自报 confirmationHandledByTool，e38b89c4 删掉读取点后
  // build 会先弹通用权限窗，工具的安装卡片排在后面（重复确认）。恢复父版本语义：
  // 工具内部显式确认绕过通用弹窗（tool.explicitConfirmation），但 project deny 与
  // plan 限制仍在它之前判定，不能被绕过；yolo 也照样要点工具卡片（卡片在 handler 里）。
  it("skips the generic prompt in build mode but retains plan and explicit deny rules", () => {
    const service = new PermissionService();
    const capability = {
      ...suggestPluginInstallToolEntry.metadata,
      permission: suggestPluginInstallToolEntry.permission,
    };
    const context = {
      toolName: "SuggestPluginInstall",
      input: {},
      riskLevel: "medium" as const,
      mode: "build" as const,
    };
    expect(service.checkPermission(context, capability)).toMatchObject({
      decision: "allow",
      ruleId: "tool.explicitConfirmation",
    });
    expect(service.checkPermission({ ...context, mode: "plan" }, capability).decision).toBe("deny");
    expect(
      service.checkPermission(context, capability, { deny: [{ toolName: context.toolName }] })
        .decision,
    ).toBe("deny");
    // 硬禁用优先于工具自报的确认合同。
    expect(
      new PermissionService({
        allowedTools: new Set(),
        allowMediumRiskInAutoMode: false,
        autoApproveHighRisk: false,
        disallowedTools: new Set([context.toolName]),
      }).checkPermission(context, capability),
    ).toMatchObject({ decision: "deny", ruleId: "rule.disallowedTools" });
    // 项目 ask 规则已退役（checkPermission 只读 deny / allow），不再改变判定。
    expect(
      service.checkPermission(context, capability, { ask: [{ toolName: context.toolName }] }),
    ).toMatchObject({ decision: "allow", ruleId: "tool.explicitConfirmation" });
    expect(suggestPluginInstallToolEntry.timeout).toEqual({ kind: "none" });
  });
});

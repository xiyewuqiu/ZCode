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
  // 注意（2026-12-26）：工具自报 confirmationHandledByTool，但该放行分支在 e38b89c4 被删除，
  // e5a59f8e 只恢复了 build/edit 的模式分级，没有恢复这条分支——当前 build 会先弹权限窗，
  // 工具的确认卡排在后面（疑似回归，已在报告中标注为未修复项）。这里如实锁定现行语义：
  // build 询问、plan 拒绝、项目 deny 拒绝，退役的 ask 规则落到 build 的询问。
  it("asks in build mode while retaining plan and explicit deny rules", () => {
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
      decision: "ask",
      ruleId: "mode.build.sideEffect",
    });
    expect(service.checkPermission({ ...context, mode: "plan" }, capability).decision).toBe("deny");
    expect(
      service.checkPermission(context, capability, { deny: [{ toolName: context.toolName }] })
        .decision,
    ).toBe("deny");
    // 项目 ask 规则已退役（checkPermission 只读 deny / allow），落到 build 的常规询问。
    expect(
      service.checkPermission(context, capability, { ask: [{ toolName: context.toolName }] }),
    ).toMatchObject({ decision: "ask", ruleId: "mode.build.sideEffect" });
    expect(suggestPluginInstallToolEntry.timeout).toEqual({ kind: "none" });
  });
});

import { describe, expect, it } from "vitest";
import {
  CronAutomationSchema,
  inheritPermissionMode,
  restrictPermissionMode,
  type CollaborationMode,
} from "@zcode/contracts";
import { PermissionService } from "../src/permission/service.js";
import { bashToolEntry } from "../src/tool/handlers/bash.js";

describe("Guarded is an opt-in mode, not a global gate", () => {
  it("independent Plan keeps its restriction over guarded dangerous commands", () => {
    const service = new PermissionService();
    const context = {
      toolName: "Bash",
      input: { command: "rm -rf build" },
      mode: "guarded" as const,
      riskLevel: "high" as const,
    };
    const capability = {
      ...bashToolEntry.metadata,
      userApprovalRule: "safety.bash.remove-critical-path",
    };
    expect(service.checkPermission({ ...context, planEnabled: true }, capability)).toMatchObject({
      decision: "deny",
      ruleId: "mode.plan.nonReadOnly",
    });
    // guarded 的危险命令单次确认已随危险命令检测退场：不涉及 Plan 时直接放行。
    expect(service.checkPermission({ ...context, planEnabled: false }, capability)).toMatchObject({
      decision: "allow",
      ruleId: "mode.fullAccess",
    });
  });
  it("guarded retains workflow session grants", () => {
    const service = new PermissionService();
    const context = {
      toolName: "CreateWorkflow",
      input: {},
      mode: "guarded" as const,
      riskLevel: "high" as const,
    };
    const capability = { alwaysAsk: true };
    // 修复原因（2026-12-20）：alwaysAsk 恢复「开窗」语义。无会话授权、无 owner 归属时
    // 落到 mode.alwaysAsk 的 ask；本用例真正要守的是下面「会话授权仍然认得这道门」。
    expect(service.checkPermission(context, capability)).toMatchObject({
      decision: "ask",
      ruleId: "mode.alwaysAsk",
    });
    service.grantSessionPermission([
      { type: "addRules", behavior: "allow", rules: [{ toolName: "CreateWorkflow" }] },
    ]);
    expect(service.checkPermission(context, capability)).toMatchObject({
      decision: "allow",
      ruleId: "rule.session.allow",
    });
  });
  it("automation records preserve explicit guarded/yolo and do not migrate absence", () => {
    const record = {
      automationId: "guarded-fixture",
      title: "fixture",
      cronExpr: "0 * * * *",
      prompt: "fixture",
      enabled: true,
      lifecycleStatus: "active",
      runCount: 0,
      recurring: true,
    };
    for (const mode of ["guarded", "yolo", undefined]) {
      const parsed = CronAutomationSchema.parse({ ...record, ...(mode ? { mode } : {}) });
      expect(parsed.mode).toBe(mode);
    }
  });
  it.each(["guarded", "yolo", "build", "edit", "plan", "auto"] as CollaborationMode[])(
    "inheritance from %s only transforms YOLO children",
    (parent) => {
      for (const child of [
        "yolo",
        "build",
        "edit",
        "plan",
        "auto",
        "guarded",
      ] as CollaborationMode[]) {
        expect(inheritPermissionMode(parent, child)).toBe(
          parent === "guarded" && child === "yolo" ? "guarded" : child,
        );
      }
    },
  );
  // 插件 profile 的 permissionMode 只能收紧：从严到宽 plan、build、edit、guarded、yolo；
  // auto 未实现，任一方是 auto 时都继承父会话模式。
  it.each([
    ["build", "yolo", "build"],
    ["build", "guarded", "build"],
    ["build", "edit", "build"],
    ["build", "build", "build"],
    ["build", "plan", "plan"],
    ["build", "auto", "build"],
    ["plan", "edit", "plan"],
    ["plan", "yolo", "plan"],
    ["edit", "yolo", "edit"],
    ["edit", "build", "build"],
    ["edit", "plan", "plan"],
    ["guarded", "yolo", "guarded"],
    ["guarded", "edit", "edit"],
    ["yolo", "yolo", "yolo"],
    ["yolo", "guarded", "guarded"],
    ["yolo", "plan", "plan"],
    ["yolo", "auto", "yolo"],
    ["auto", "plan", "auto"],
    ["auto", "yolo", "auto"],
  ] as Array<[CollaborationMode, CollaborationMode, CollaborationMode]>)(
    "restricting parent %s with child %s yields %s",
    (parent, child, expected) => {
      expect(restrictPermissionMode(parent, child)).toBe(expected);
    },
  );
  // 修复原因（2026-12-20）：危险命令的单次确认（guarded + userApprovalRule → ask）已随
  // 危险命令检测一起退役（e38b89c4 从 bash.ts 摘除 matchDangerousCommand）。
  // guarded / yolo / build / edit 在权限层现在等价，全部走 fullAccess。
  // 本用例保留「这些写命令仍被判为非只读」这条分类契约，那是安全性的实际落点。
  it("treats deletion commands as side-effecting in every mode while full access allows them", () => {
    const service = new PermissionService();
    for (const mode of ["guarded", "yolo"] as const) {
      for (const command of ["rm -rf build", "echo hello", "bash -c 'rm -rf build'"]) {
        const input = { command };
        const capability = bashToolEntry.resolvePermissionCapability?.(input, {
          mode,
          bashShellSelection: {
            dialect: "posix",
            source: "auto-detected",
            display: { name: "bash" },
          },
        });
        const decision = service.checkPermission(
          { toolName: "Bash", input, mode, riskLevel: "high" },
          { ...bashToolEntry.metadata, ...capability },
        );
        expect(decision.decision).toBe("allow");
        expect(decision.ruleId).toBe("mode.fullAccess");
        expect(decision.approvalMode).toBeUndefined();
      }
    }
    // 分类契约仍在：删除命令不会被只读通道放行。
    const dangerous = bashToolEntry.resolvePermissionCapability?.(
      { command: "rm -rf build" },
      {
        mode: "guarded",
        bashShellSelection: { dialect: "posix", source: "auto-detected", display: { name: "bash" } },
      },
    );
    expect(dangerous?.readOnly ?? false).toBe(false);
  });

  // 修复原因（2026-12-20）：bash.ts 的 resolveBashPermissionCapability 现在只做只读判定，
  // 不再产出 userApprovalRule（危险命令检测已退役）。这里验证「非只读输入不返回只读能力」。
  it("only grants a read-only capability, never a danger-command approval rule", () => {
    const input = { command: "rm -rf build" };
    const capability = bashToolEntry.resolvePermissionCapability?.(input, {
      mode: "guarded",
    });
    expect(capability).toBeUndefined();
    const legacy = bashToolEntry.resolvePermissionCapability?.(input, {
      mode: "guarded",
      bashShellSelection: {
        dialect: "legacy-shell",
        source: "legacy-fallback",
        display: { name: "system shell" },
      },
    });
    expect(legacy).toBeUndefined();
  });
});

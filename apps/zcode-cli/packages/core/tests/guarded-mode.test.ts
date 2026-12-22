import { describe, expect, it } from "vitest";
import {
  CronAutomationSchema,
  inheritPermissionMode,
  restrictPermissionMode,
  type CollaborationMode,
  type ExecutionShellSelection,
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
    // Plan 闸门优先：非只读命令在 Plan 下直接拒绝，补做的单次确认不覆盖拒绝。
    expect(service.checkPermission({ ...context, planEnabled: true }, capability)).toMatchObject({
      decision: "deny",
      ruleId: "mode.plan.nonReadOnly",
    });
    // 恢复原因（2026-12-22，复核 e38b89c4 删除面）：上一轮这里断言 `allow / mode.fullAccess`，
    // 那是把权限绕过当契约。guarded 下命中危险规则的命令必须单次确认一次，
    // 权威：docs/dangerous-command-approval-v1-plan.md:79/:238。
    expect(service.checkPermission({ ...context, planEnabled: false }, capability)).toMatchObject({
      decision: "ask",
      approvalMode: "user-once",
      ruleId: "safety.bash.remove-critical-path",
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
  // 修复原因（2026-12-22，复核 e38b89c4 删除面）：上一轮把这里写成「模式等价、一律 fullAccess」
  // 的反向锁，等于把权限绕过固化进回归网。生产端已恢复：bash.ts 在 guarded 下用
  // matchDangerousCommand 产出 userApprovalRule，PermissionService 产出 approvalMode: "user-once"。
  // 权威：docs/dangerous-command-approval-v1-plan.md:79/:238。
  // 关键区分：guarded 危险命令不再放行，yolo 仍全量放行——两者不再等价。
  it("asks once for deletion commands in guarded but lets yolo through", () => {
    const service = new PermissionService();
    const shell: ExecutionShellSelection = {
      dialect: "posix",
      source: "auto-detected",
      display: { name: "bash" },
    };
    // 同一份落权器：能力解析要拿到 mode 才能产出 userApprovalRule（生产侧由
    // resolvePermissionFlowContext 注入，此处显式传）。
    const capabilityFor = (input: unknown, mode: "guarded" | "yolo") => ({
      ...bashToolEntry.metadata,
      ...bashToolEntry.resolvePermissionCapability?.(input, { mode, bashShellSelection: shell }),
    });
    // 只列 matcher 能静态定性的形态。`bash -c 'rm -rf build'` 这类解释器包裹返回
    // unsupported（INTERPRETERS 直接 return undefined，不展开子命令），因此 guarded 下
    // 不产生 user-once——那是识别层的既有边界，不是授权层可以补的（run 50976464108 现场）。
    for (const command of ["rm -rf build", "rm -R tree"]) {
      const input = { command };
      const guarded = service.checkPermission(
        { toolName: "Bash", input, mode: "guarded", riskLevel: "high" },
        capabilityFor(input, "guarded"),
      );
      expect(guarded.decision, command).toBe("ask");
      expect(guarded.approvalMode, command).toBe("user-once");
      expect(guarded.ruleId, command).toMatch(/^safety\.bash\./);

      const yolo = service.checkPermission(
        { toolName: "Bash", input, mode: "yolo", riskLevel: "high" },
        capabilityFor(input, "yolo"),
      );
      expect(yolo.decision, command).toBe("allow");
      expect(yolo.ruleId, command).toBe("mode.fullAccess");
      expect(yolo.approvalMode, command).toBeUndefined();
    }
    // 无害命令在 guarded 下仍然免确认：只读通道不受危险规则影响。
    const harmless = service.checkPermission(
      { toolName: "Bash", input: { command: "echo hello" }, mode: "guarded", riskLevel: "high" },
      capabilityFor({ command: "echo hello" }, "guarded"),
    );
    expect(harmless.decision).toBe("allow");
    expect(harmless.approvalMode).toBeUndefined();
    // 解释器包裹是识别层的既有边界：matcher 返回 unsupported，因此不产出 userApprovalRule。
    // 钉住它，避免有人把「bash -c 里藏 rm -rf 没被拦」当成授权层回归而错改 PermissionService。
    for (const wrapped of ["bash -c 'rm -rf build'", "sh -c 'rm -r dir'"]) {
      expect(
        bashToolEntry.resolvePermissionCapability?.(
          { command: wrapped },
          { mode: "guarded", bashShellSelection: shell },
        )?.userApprovalRule,
        wrapped,
      ).toBeUndefined();
    }
    // 分类契约仍在：删除命令不会被只读通道放行。
    const dangerous = bashToolEntry.resolvePermissionCapability?.(
      { command: "rm -rf build" },
      { mode: "guarded", bashShellSelection: shell },
    );
    expect(dangerous?.readOnly ?? false).toBe(false);
  });

  // 恢复原因（2026-12-22）：bash.ts 的 resolveBashPermissionCapability 已恢复在 guarded 下
  // 用 matchDangerousCommand 产出 userApprovalRule。这里锁死三个边界：
  // 非 guarded 模式不产出、无 selection 时按 POSIX 默认文法仍能识别、显式 legacy-shell 仍 unsupported。
  it("returns a danger-command approval rule only in guarded mode", () => {
    const input = { command: "rm -rf build" };
    // 无 selection：按 GUARDED_DEFAULT_DIALECT（posix）匹配，不能静默退回 YOLO。
    const guarded = bashToolEntry.resolvePermissionCapability?.(input, { mode: "guarded" });
    expect(guarded?.userApprovalRule).toMatch(/^safety\.bash\./);
    // 非 guarded 不给危险确认：yolo / build / edit 仍是全量放行语义。
    for (const mode of ["yolo", "build", "edit"] as const) {
      const capability = bashToolEntry.resolvePermissionCapability?.(input, { mode });
      expect(capability?.userApprovalRule, mode).toBeUndefined();
    }
    // 显式 legacy-shell 无法用 AST 证明整条命令的语义，按 unsupported 处理、不给规则。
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

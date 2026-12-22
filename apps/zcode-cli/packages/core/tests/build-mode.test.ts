import { describe, expect, it } from "vitest";
import type { ToolPermissionSpec } from "@zcode/contracts";
import { PermissionService } from "../src/permission/service.js";
import { bashToolEntry } from "../src/tool/handlers/bash.js";
import { readToolEntry } from "../src/tool/handlers/read.js";
import { writeToolEntry } from "../src/tool/handlers/write.js";

// 回归锁（2026-12-22）：checkBuildMode / checkEditMode 在 e38b89c4 被整段删除，
// build/edit 模式于是与 yolo 不可区分，全部落到当时的 mode.fullAccess 兜底。
// 这与已发布契约冲突，且此前**零测试覆盖**这两个方法的 ruleId——这正是它能被静默删掉的原因。
//
// 契约：
// - docs/dynamic-workflow/launch.md:1088-1090：subagent 在该模式下会问 main agent 会问的调用，
//   「an edit or a command in Build」明确要问，「nothing in YOLO」明确不问。
// - bootstrap/src/cli-session-control/CONTRACT.md:21：新根及 fork 的权限模式显式 build，
//   该契约只有 build 真的会问才有意义。
//
// 风险/副作用口径直接复用真实 ToolEntry 的 permission spec（resolveCapability 从
// permission 读 riskLevel / sideEffectScope / needsApproval），不手写数值，避免与 handler 漂移。
// ToolEntry.permission 声明为 Partial<ToolPermissionSpec>（entry 可以只声明关心的字段），
// 这里传的是内置工具的真实声明，字段齐全，故断言为完整 spec。
describe("Build mode asks, Yolo does not", () => {
  const spec = (spec: Partial<ToolPermissionSpec> | undefined) => ({
    permission: spec as ToolPermissionSpec,
  });

  it("asks for a workspace-writing edit in build", () => {
    const service = new PermissionService();
    const decision = service.checkPermission(
      {
        toolName: "Write",
        input: { file_path: "/workspace/a.ts", content: "x" },
        mode: "build",
        riskLevel: "medium",
      },
      spec(writeToolEntry.permission),
    );
    // Write: medium + workspace + needsApproval → mode.build.sideEffect。
    expect(decision.decision).toBe("ask");
    expect(decision.ruleId).toBe("mode.build.sideEffect");
  });

  it("allows a read-only tool in build without asking", () => {
    const service = new PermissionService();
    const decision = service.checkPermission(
      {
        toolName: "Read",
        input: { file_path: "/workspace/a.ts" },
        mode: "build",
        riskLevel: "low",
      },
      spec(readToolEntry.permission),
    );
    expect(decision.decision).toBe("allow");
    expect(decision.ruleId).toBe("mode.build.readOnly");
  });

  it("lets yolo through the same Write call without asking", () => {
    const service = new PermissionService();
    const decision = service.checkPermission(
      {
        toolName: "Write",
        input: { file_path: "/workspace/a.ts", content: "x" },
        mode: "yolo",
        riskLevel: "medium",
      },
      spec(writeToolEntry.permission),
    );
    // YOLO 短路必须在 build 分级之前，否则会掉进 mode.build.sideEffect。
    expect(decision.decision).toBe("allow");
    expect(decision.ruleId).toBe("mode.fullAccess");
  });

  it("lets edit mode write files directly", () => {
    const service = new PermissionService();
    const decision = service.checkPermission(
      {
        toolName: "Write",
        input: { file_path: "/workspace/a.ts", content: "x" },
        mode: "edit",
        riskLevel: "medium",
      },
      spec(writeToolEntry.permission),
    );
    // edit 对「edit 类 + workspace」直接放行（checkEditMode 的第一条）。
    expect(decision.decision).toBe("allow");
    expect(decision.ruleId).toBe("mode.edit.fileEdit");
  });

  it("keeps guarded's harmless calls out of the build grading", () => {
    const service = new PermissionService();
    const decision = service.checkPermission(
      {
        toolName: "Write",
        input: { file_path: "/workspace/a.ts", content: "x" },
        mode: "guarded",
        riskLevel: "medium",
      },
      spec(writeToolEntry.permission),
    );
    // guarded = yolo 基础策略 + 危险命令单次确认（docs/dangerous-command-approval-v1-plan.md:67）。
    // 未命中危险规则的调用走 yolo 语义，不能落到 mode.build.sideEffect。
    expect(decision.decision).toBe("allow");
    expect(decision.ruleId).toBe("mode.fullAccess");
  });

  it("asks for a high-risk shell command in build unless autoApproveHighRisk is on", () => {
    const input = { command: "git push --force" };
    const base = {
      ...bashToolEntry.metadata,
      permission: bashToolEntry.permission as ToolPermissionSpec,
      ...bashToolEntry.resolvePermissionCapability?.(input, { mode: "build" }),
    };
    const asks = new PermissionService().checkPermission(
      { toolName: "Bash", input, mode: "build", riskLevel: "high" },
      base,
    );
    expect(asks.decision).toBe("ask");

    // autoApproveHighRisk: true 是显式选择「高风险也不必问」，此时 high 不再单独拦截。
    const permissive = new PermissionService({
      allowedTools: new Set(),
      disallowedTools: new Set(),
      autoApproveHighRisk: true,
      allowMediumRiskInAutoMode: false,
    }).checkPermission({ toolName: "Bash", input, mode: "build", riskLevel: "high" }, base);
    expect(permissive.ruleId).not.toBe("mode.build.highRisk");
  });
});

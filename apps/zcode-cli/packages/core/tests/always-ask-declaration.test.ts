// ============================================================
// 审批声明一致性守卫（2026-12-20）
// ============================================================
//
// 背景：`e38b89c4` 把 CreateWorkflow 等四个工具的 `alwaysAsk` 写成非法值 `false`
//（字段类型是 `alwaysAsk?: true`，见 contracts/src/tools/contract.ts:107），
// `7383d567` 为消类型错误把整行删掉。类型检查因此全绿，但
// `PermissionService.checkAlwaysAsk` 对这四个工具永远进不去——prepareApproval
// 不被调用，causality graph 预览、窗内调参、会话免确认三件事同时失效，
// 而没有任何测试或类型能发现它。
//
// 这个文件把那条教训钉死：声明与权限层行为必须双向一致。
// 声明在 → 必须产出 ask；声明不在 → 必须不产出 alwaysAsk 标记。

import { describe, expect, it } from "vitest";

import { PermissionService, defaultPermissionConfig } from "../src/permission/service.js";
import type { PermissionContext } from "../src/permission/service.js";
import { amendWorkflowToolEntry } from "../src/tool/handlers/amend-workflow.js";
import { createWorkflowToolEntry } from "../src/tool/handlers/create-workflow.js";
import { fillWorkflowHoleToolEntry } from "../src/tool/handlers/fill-workflow-hole.js";
import { saveWorkflowToolEntry } from "../src/tool/handlers/save-workflow.js";
import type { ToolEntry } from "../src/tool/types.js";

/** 声明了 alwaysAsk 的四个编排工具；新增同族工具时同步这里。 */
const ALWAYS_ASK_ENTRIES: readonly ToolEntry[] = [
  createWorkflowToolEntry,
  amendWorkflowToolEntry,
  saveWorkflowToolEntry,
  fillWorkflowHoleToolEntry,
];

function contextFor(entry: ToolEntry, mode: PermissionContext["mode"]): PermissionContext {
  return {
    input: {},
    mode,
    riskLevel: entry.metadata.riskLevel,
    toolName: entry.metadata.name,
  };
}

describe("alwaysAsk declaration ↔ permission layer", () => {
  it.each(ALWAYS_ASK_ENTRIES.map((entry) => [entry.metadata.name, entry] as const))(
    "%s declares alwaysAsk so the confirmation window can open",
    (_name, entry) => {
      // 声明在，权限层才有 ask 可产出。这两者缺一，确认窗就是死的。
      expect(entry.permission?.alwaysAsk).toBe(true);
    },
  );

    it.each(ALWAYS_ASK_ENTRIES.map((entry) => [entry.metadata.name, entry] as const))(
    "%s produces an ask with the alwaysAsk marker",
    (_name, entry) => {
      const service = new PermissionService(defaultPermissionConfig);
      const decision = service.checkPermission(contextFor(entry, "build"), {
        // 只传 permission 声明：resolveCapability 优先读 toolCapability.permission.alwaysAsk
        //（permission/service.ts:502），这正是生产路径上 registry 传进来的形状。
        permission: entry.permission,
        riskLevel: entry.metadata.riskLevel,
        sideEffectScope: entry.metadata.sideEffectScope,
      });

      // 全权授权不覆盖「配置确认 + 预览」：这里必须是 ask，不是 allow。
      expect(decision.decision).toBe("ask");
      expect(decision.alwaysAsk).toBe(true);
      expect(decision.ruleId).toBe("mode.alwaysAsk");
    },
  );

  it("does not mark non-alwaysAsk tools with the alwaysAsk flag", () => {
    // 反向断言：普通工具（这里拿 Bash 的 metadata 当样本）不该被误标，
    // 否则 hook 层会把它当成「不可被 allow 覆盖」，审批行为会整体变形。
    const service = new PermissionService(defaultPermissionConfig);
    const decision = service.checkPermission(
      { input: { command: "ls" }, mode: "build", riskLevel: "high", toolName: "Bash" },
      { readOnly: false, destructive: false, needsApproval: true, sideEffectScope: "system", riskLevel: "high" },
    );
    expect(decision.alwaysAsk).toBeUndefined();
  });
});

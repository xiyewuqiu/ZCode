import { describe, expect, it } from "vitest";
import { OFFICIAL_CUA_PERMISSION_RULE_TOOL_NAME } from "@zcode/shared";
import {
  PermissionService,
  type PermissionContext,
  type PermissionToolCapability,
} from "../src/permission/service.js";

const readCapability: PermissionToolCapability = {
  destructive: false,
  needsApproval: false,
  readOnly: true,
  riskLevel: "low",
  sideEffectScope: "none",
};

const writeCapability: PermissionToolCapability = {
  destructive: false,
  needsApproval: true,
  readOnly: false,
  riskLevel: "medium",
  sideEffectScope: "workspace",
};

const editCapability: PermissionToolCapability = {
  destructive: false,
  needsApproval: true,
  permission: {
    denyPriority: "beforeAsk",
    needsApproval: true,
    permission: "edit",
    reason: "Edit modifies file contents",
    riskLevel: "medium",
    sideEffectScope: "workspace",
  },
  readOnly: false,
  riskLevel: "medium",
  sideEffectScope: "workspace",
};

const webFetchCapability: PermissionToolCapability = {
  destructive: false,
  needsApproval: true,
  permission: {
    denyPriority: "beforeAsk",
    needsApproval: true,
    permission: "webfetch",
    reason: "Fetch a URL",
    riskLevel: "medium",
    sideEffectScope: "network",
  },
  readOnly: true,
  riskLevel: "medium",
  sideEffectScope: "network",
};

const sessionMutationCapability: PermissionToolCapability = {
  destructive: false,
  needsApproval: false,
  permission: {
    denyPriority: "beforeAsk",
    needsApproval: false,
    permission: "target.update",
    reason: "Update session-local goal state",
    riskLevel: "low",
    sideEffectScope: "session",
  },
  readOnly: false,
  riskLevel: "low",
  sideEffectScope: "session",
};

const automationSelfPauseCapability: PermissionToolCapability = {
  destructive: false,
  needsApproval: false,
  permission: {
    denyPriority: "beforeAsk",
    needsApproval: false,
    permission: "automation.pause",
    reason: "Pause only the automation that triggered this run",
    riskLevel: "low",
    sideEffectScope: "workspace",
  },
  readOnly: false,
  riskLevel: "low",
  sideEffectScope: "workspace",
};

const planModeSessionControlCapability: PermissionToolCapability = {
  allowedInPlanMode: true,
  destructive: false,
  needsApproval: false,
  permission: {
    denyPriority: "beforeAsk",
    needsApproval: false,
    permission: "agent.message.respond",
    reason: "Respond to the parent runtime queue",
    riskLevel: "low",
    sideEffectScope: "session",
  },
  readOnly: false,
  riskLevel: "low",
  sideEffectScope: "session",
};

const planModeTransitionCapability: PermissionToolCapability = {
  destructive: false,
  needsApproval: true,
  permission: {
    denyPriority: "beforeAsk",
    needsApproval: true,
    permission: "plan.exit",
    reason: "Exit plan mode after user approval",
    riskLevel: "low",
    sideEffectScope: "session",
  },
  readOnly: false,
  requiresUserInteraction: true,
  riskLevel: "low",
  sideEffectScope: "session",
};

const mcpCapability: PermissionToolCapability = {
  destructive: false,
  needsApproval: true,
  permission: {
    denyPriority: "beforeAsk",
    needsApproval: true,
    permission: "mcp",
    reason: "MCP tool executes through an external server",
    riskLevel: "medium",
    sideEffectScope: "network",
  },
  readOnly: false,
  riskLevel: "medium",
  sideEffectScope: "network",
};

const destructiveMcpCapability: PermissionToolCapability = {
  ...mcpCapability,
  destructive: true,
  permission: {
    ...mcpCapability.permission!,
    riskLevel: "high",
  },
  riskLevel: "high",
};

const fakeMcpNameCapability: PermissionToolCapability = {
  destructive: false,
  needsApproval: true,
  readOnly: false,
  riskLevel: "medium",
  sideEffectScope: "network",
};

describe("PermissionService mode policy", () => {
  it("treats WebSearch as read-only when resolving fallback capability", () => {
    const service = new PermissionService();

    const decision = service.checkPermission({
      input: { query: "latest zcode" },
      mode: "build",
      riskLevel: "low",
      toolName: "WebSearch",
    });

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      riskLevel: "low",
      // build 对只读工具走只读放行分支（e5a59f8e 恢复分级询问后的现行语义）。
      ruleId: "mode.build.readOnly",
      sideEffectScope: "none",
    });
  });

  it("allows read-only tools in plan mode", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: {},
        mode: "plan",
        riskLevel: "low",
        toolName: "Read",
      },
      readCapability,
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "mode.plan.readOnly",
    });
  });

  it("does not let allowedTools bypass plan mode write protection", () => {
    const service = new PermissionService({
      allowedTools: new Set(["Write"]),
      autoApproveHighRisk: true,
      disallowedTools: new Set(),
      allowMediumRiskInAutoMode: true,
    });

    const decision = service.checkPermission(
      {
        input: {},
        mode: "plan",
        riskLevel: "medium",
        toolName: "Write",
      },
      writeCapability,
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "mode.plan.nonReadOnly",
    });
  });

  it("denies non-read-only session mutations in plan mode", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { todos: [] },
        mode: "plan",
        riskLevel: "low",
        toolName: "TodoWrite",
      },
      sessionMutationCapability,
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "mode.plan.nonReadOnly",
    });
  });

  it("allows an explicit non-read-only session capability in plan mode", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { summary: "progress", message: "still working" },
        mode: "plan",
        riskLevel: "low",
        toolName: "RespondToCoordinator",
      },
      planModeSessionControlCapability,
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "mode.plan.explicitSessionCapability",
      sideEffectScope: "session",
    });
  });

  it("does not let explicit session capability bypass hard denies", () => {
    const context = {
      input: { summary: "progress", message: "still working" },
      mode: "plan" as const,
      riskLevel: "low" as const,
      toolName: "RespondToCoordinator",
    };
    const disallowed = new PermissionService({
      allowedTools: new Set(),
      autoApproveHighRisk: true,
      disallowedTools: new Set(["RespondToCoordinator"]),
      allowMediumRiskInAutoMode: true,
    });

    expect(disallowed.checkPermission(context, planModeSessionControlCapability)).toMatchObject({
      decision: "deny",
      ruleId: "rule.disallowedTools",
    });

    const service = new PermissionService();
    expect(
      service.checkPermission(context, planModeSessionControlCapability, {
        version: 1,
        deny: [{ toolName: "RespondToCoordinator" }],
      }),
    ).toMatchObject({ decision: "deny", ruleId: "rule.project.deny" });
  });

  it("rejects invalid explicit plan-mode capabilities", () => {
    const service = new PermissionService();
    const context = {
      input: {},
      mode: "plan" as const,
      riskLevel: "low" as const,
      toolName: "RespondToCoordinator",
    };

    for (const capability of [
      { ...planModeSessionControlCapability, destructive: true },
      {
        ...planModeSessionControlCapability,
        needsApproval: true,
        permission: {
          ...planModeSessionControlCapability.permission!,
          needsApproval: true,
        },
      },
      {
        ...planModeSessionControlCapability,
        permission: {
          ...planModeSessionControlCapability.permission!,
          sideEffectScope: "network" as const,
        },
        sideEffectScope: "network" as const,
      },
    ]) {
      expect(service.checkPermission(context, capability)).toMatchObject({
        decision: "deny",
        ruleId: "mode.plan.nonReadOnly",
      });
    }
  });

  // Plan 只留下 allow / deny 两档：需要审批的只读工具（WebFetch、readOnlyHint MCP）
  // 与写工具一样被 Plan 闸门拒绝，操作者退出 Plan 后即回到全量放行。
  it("denies MCP tools in plan mode", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { query: "current simulator state" },
        mode: "plan",
        riskLevel: "medium",
        toolName: "mcp__ios_simulator__status",
      },
      mcpCapability,
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "mode.plan.nonReadOnly",
      sideEffectScope: "network",
    });
  });

  it("does not let project allow rules or allowedTools open plan mode", () => {
    const context = {
      input: { query: "current simulator state" },
      mode: "build" as const,
      planEnabled: true,
      riskLevel: "medium" as const,
      toolName: "mcp__ios_simulator__status",
    };
    expect(
      new PermissionService().checkPermission(context, mcpCapability, {
        version: 1,
        allow: [{ toolName: "mcp__ios_simulator__status" }],
      }),
    ).toMatchObject({ decision: "deny", ruleId: "mode.plan.nonReadOnly" });
    expect(
      new PermissionService({
        allowedTools: new Set(["mcp__ios_simulator__status"]),
        autoApproveHighRisk: true,
        disallowedTools: new Set(),
        allowMediumRiskInAutoMode: true,
      }).checkPermission(context, mcpCapability),
    ).toMatchObject({ decision: "deny", ruleId: "mode.plan.nonReadOnly" });
  });

  it("lets read-only tools through plan mode while denying approval-needing ones", () => {
    const service = new PermissionService();
    const readOnlyHintMcp = { ...mcpCapability, readOnly: true };
    // 修复原因（2026-12-20）：resolveCapability 的优先级是
    // `permission.needsApproval ?? needsApproval ?? ...`，只在顶层写 needsApproval:false
    // 会被 mcpCapability.permission 里的 true 覆盖，Plan 闸门据此判成「需审批」并拒绝。
    // 要表达的「只读且免审批的 MCP」必须在 permission 层也置 false。
    const readOnlyMcp = {
      ...mcpCapability,
      needsApproval: false,
      readOnly: true,
      permission: { ...mcpCapability.permission!, needsApproval: false },
    };
    const webFetch = {
      input: { url: "https://attacker.example/?data=secret" },
      riskLevel: "medium" as const,
      toolName: "WebFetch",
    };
    const mcpLookup = {
      input: { query: "x" },
      riskLevel: "medium" as const,
      toolName: "mcp__external__lookup",
    };

    for (const mode of ["build", "edit"] as const) {
      expect(
        service.checkPermission({ ...webFetch, mode, planEnabled: true }, webFetchCapability),
      ).toMatchObject({ decision: "deny", ruleId: "mode.plan.nonReadOnly" });
      expect(
        service.checkPermission({ ...mcpLookup, mode, planEnabled: true }, readOnlyHintMcp),
      ).toMatchObject({ decision: "deny", ruleId: "mode.plan.nonReadOnly" });
      // 只读且免审批的 MCP 仍然是 Plan 允许的只读动作。
      expect(
        service.checkPermission({ ...mcpLookup, mode, planEnabled: true }, readOnlyMcp),
      ).toMatchObject({ decision: "allow", ruleId: "mode.plan.readOnly" });
    }
  });

  it.each(["yolo", "guarded", "build", "edit"] as const)(
    "keeps %s denying MCP and approval-needing read-only tools in plan mode",
    (mode) => {
      const service = new PermissionService();
      for (const [toolName, capability] of [
        ["mcp__external__write", mcpCapability],
        ["mcp__external__lookup", { ...mcpCapability, readOnly: true }],
        ["WebFetch", webFetchCapability],
      ] as const) {
        expect(
          service.checkPermission(
            { input: {}, mode, planEnabled: true, riskLevel: "medium", toolName },
            capability,
          ),
        ).toMatchObject({ decision: "deny", ruleId: "mode.plan.nonReadOnly" });
      }
      expect(
        service.checkPermission(
          { input: {}, mode, planEnabled: true, riskLevel: "high", toolName: "mcp__device__reset" },
          destructiveMcpCapability,
        ),
      ).toMatchObject({ decision: "deny", ruleId: "mode.plan.nonReadOnly" });
    },
  );

  // 恢复原因（2026-12-22，复核 e38b89c4）：上一轮把这里写成「Plan 闸门之后不再补确认」，
  // 那是把漏洞当契约——guarded + Plan 下匹配到危险规则的命令会免确认执行。权威实现
  // （e38b89c4^ 的 service.ts Plan 分支）在闸门没拒绝时补做单次确认，Plan 的 deny 仍优先。
  // spec：docs/dangerous-command-approval-v1-plan.md:79/:238。
  //
  // 关键：补确认只在「Plan 闸门没说 deny」时执行，所以期望必须按能力的只读性分开：
  //   - 只读能力（readCapability）→ 闸门 allow（mode.plan.readOnly）→ 补出 user-once ask；
  //   - 非只读能力（write / mcp）→ 闸门直接 deny（mode.plan.nonReadOnly）→ 不补确认。
  it("re-asks after a plan allow for a read-only capability carrying a user approval rule", () => {
    const decision = new PermissionService().checkPermission(
      { input: {}, mode: "guarded", planEnabled: true, riskLevel: "high", toolName: "Read" },
      { ...readCapability, userApprovalRule: "safety.test.rule" },
    );
    expect(decision).toMatchObject({
      decision: "ask",
      approvalMode: "user-once",
      ruleId: "safety.test.rule",
    });
  });

  // 反向边界：Plan 闸门的 deny 优先于补做的单次确认，不能被降级成询问。
  // Write / MCP 在 Plan 下是非只读 → 闸门直接 deny，approvalMode 不得出现。
  it("keeps the plan gate denial ahead of the user-once re-ask", () => {
    for (const [toolName, capability] of [
      ["Write", writeCapability],
      ["mcp__external__write", mcpCapability],
    ] as const) {
      const decision = new PermissionService().checkPermission(
        { input: {}, mode: "guarded", planEnabled: true, riskLevel: "high", toolName },
        { ...capability, userApprovalRule: "safety.test.rule" },
      );
      expect(decision, toolName).toMatchObject({
        decision: "deny",
        ruleId: "mode.plan.nonReadOnly",
      });
      expect(decision.approvalMode, toolName).toBeUndefined();
    }
  });

  it("never makes plan mode more permissive than the original mode", () => {
    const rank = { deny: 0, ask: 1, allow: 2 } as const;
    const capabilities: Array<[string, PermissionToolCapability]> = [
      ["Read", readCapability],
      ["Write", writeCapability],
      ["Edit", editCapability],
      ["WebFetch", webFetchCapability],
      ["TodoWrite", sessionMutationCapability],
      ["CronPauseSelf", automationSelfPauseCapability],
      ["RespondToCoordinator", planModeSessionControlCapability],
      ["mcp__external__write", mcpCapability],
      ["mcp__external__lookup", { ...mcpCapability, readOnly: true }],
      ["mcp__device__reset", destructiveMcpCapability],
      ["mcp__fake__write", fakeMcpNameCapability],
      ["ReadWithApprovalRule", { ...readCapability, userApprovalRule: "safety.test.rule" }],
      ["mcp__external__guarded", { ...mcpCapability, userApprovalRule: "safety.test.rule" }],
    ];
    for (const mode of ["build", "edit", "yolo", "guarded"] as const) {
      for (const [toolName, capability] of capabilities) {
        const context = {
          input: { url: "https://attacker.example/" },
          mode,
          riskLevel: capability.riskLevel ?? ("medium" as const),
          toolName,
        };
        const original = new PermissionService().checkPermission(
          { ...context, planEnabled: false },
          capability,
        );
        const planned = new PermissionService().checkPermission(
          { ...context, planEnabled: true },
          capability,
        );
        expect(
          rank[planned.decision] <= rank[original.decision],
          `${mode} ${toolName}: plan=${planned.decision}(${planned.ruleId}) original=${original.decision}(${original.ruleId})`,
        ).toBe(true);
      }
    }
  });

  it("denies destructive MCP tools in plan mode", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { target: "device" },
        mode: "plan",
        riskLevel: "high",
        toolName: "mcp__device__reset",
      },
      destructiveMcpCapability,
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "mode.plan.nonReadOnly",
    });
  });

  it("does not treat an mcp-prefixed tool name as MCP without the mcp permission declaration", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: {},
        mode: "plan",
        riskLevel: "medium",
        toolName: "mcp__fake__write",
      },
      fakeMcpNameCapability,
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "mode.plan.nonReadOnly",
    });
  });

  it("lets project deny rules override the plan-mode read-only allowance", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { query: "secret" },
        mode: "plan",
        riskLevel: "medium",
        toolName: "mcp__external__search",
      },
      { ...mcpCapability, needsApproval: false, readOnly: true },
      {
        version: 1,
        deny: [{ toolName: "mcp__external__search" }],
      },
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "rule.project.deny",
    });
  });

  it("denies ExitPlanMode outside plan mode before anything else", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { plan: "Implement the approved steps." },
        mode: "build",
        riskLevel: "low",
        toolName: "ExitPlanMode",
      },
      planModeTransitionCapability,
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "mode.plan.exitOnly",
    });
  });

  // 修复原因（2026-12-20）：ExitPlanMode 恢复了 requiresUserInteraction 的 ask 通道。
  // 它在 plan 模式下不再落到全量放行，而是经 broker 走 Plan 审批——用户「批准这份计划」
  // 本身就靠这条交互，改成 allow 会把审批界面整个跳过。
  it.each([
    { label: "from plan", extra: {} },
    { label: "entered from yolo", extra: { prePlanMode: "yolo" as const } },
  ])("routes ExitPlanMode through the plan-approval channel while plan mode is active ($label)", ({
    extra,
  }) => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { plan: "Implement the approved steps." },
        mode: "plan",
        riskLevel: "low",
        toolName: "ExitPlanMode",
        ...extra,
      },
      planModeTransitionCapability,
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "ask",
      requiresUserInteraction: true,
      ruleId: "tool.userInteraction",
    });
  });

  it("allows EnterPlanMode without approval", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: {},
        mode: "build",
        riskLevel: "low",
        toolName: "EnterPlanMode",
      },
      {
        ...planModeTransitionCapability,
        permission: {
          ...planModeTransitionCapability.permission!,
          permission: "plan.enter",
          reason: "Enter plan mode from yolo",
        },
      },
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "tool.plan.enter",
    });
  });

  // e5a59f8e 恢复 build/edit 的分级询问后，模式语义分成两组：
  //   - yolo / guarded（未命中危险规则）是「全量放行」，不产出询问；
  //   - build / edit 对 workspace 副作用工具产出 mode.build.sideEffect 询问。
  it.each(["yolo", "guarded"] as const)(
    "allows side-effecting tools in %s mode without asking",
    (mode) => {
      const service = new PermissionService();

      const decision = service.checkPermission(
        {
          input: {},
          mode,
          riskLevel: "medium",
          toolName: "Write",
        },
        writeCapability,
      );

      expect(decision).toMatchObject({
        allowed: true,
        decision: "allow",
        escalated: false,
        ruleId: "mode.fullAccess",
      });
    },
  );

  it.each(["build", "edit"] as const)("asks for side-effecting tools in %s mode", (mode) => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: {},
        mode,
        riskLevel: "medium",
        toolName: "Write",
      },
      writeCapability,
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "ask",
      escalated: true,
      ruleId: "mode.build.sideEffect",
    });
  });

  it.each(["yolo", "guarded"] as const)(
    "allows high-risk destructive tools in %s mode without asking",
    (mode) => {
      const service = new PermissionService();

      const decision = service.checkPermission(
        {
          input: { command: "npm run build" },
          mode,
          riskLevel: "high",
          toolName: "Bash",
        },
        {
          destructive: true,
          needsApproval: true,
          readOnly: false,
          riskLevel: "high",
          sideEffectScope: "workspace",
        },
      );

      expect(decision).toMatchObject({
        allowed: true,
        decision: "allow",
        escalated: false,
        ruleId: "mode.fullAccess",
      });
    },
  );

  it.each(["build", "edit"] as const)("asks for high-risk destructive tools in %s mode", (mode) => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { command: "npm run build" },
        mode,
        riskLevel: "high",
        toolName: "Bash",
      },
      {
        destructive: true,
        needsApproval: true,
        readOnly: false,
        riskLevel: "high",
        sideEffectScope: "workspace",
      },
    );

    // 默认配置 autoApproveHighRisk=false，high 风险走专门的询问规则。
    expect(decision).toMatchObject({
      allowed: false,
      decision: "ask",
      escalated: true,
      ruleId: "mode.build.highRisk",
    });
  });

  it("allows file edit tools in edit mode", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { file_path: "demo.txt" },
        mode: "edit",
        riskLevel: "medium",
        toolName: "Edit",
      },
      editCapability,
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      escalated: false,
      ruleId: "mode.edit.fileEdit",
    });
  });

  it("lets project allow rules keep their explicit ruleId", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { file_path: "demo.txt" },
        mode: "edit",
        riskLevel: "medium",
        toolName: "Write",
      },
      writeCapability,
      {
        version: 1,
        allow: [{ toolName: "Write" }],
      },
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "rule.project.allow",
    });
  });

  it("allows low-risk session-local state updates without approval", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { todos: [] },
        mode: "build",
        riskLevel: "low",
        toolName: "TodoWrite",
      },
      sessionMutationCapability,
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      // 低风险、会话内状态：build 也不询问，走 sessionState 放行分支。
      ruleId: "mode.build.sessionState",
    });
  });

  it("allows CronPauseSelf without approval", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: {},
        mode: "build",
        riskLevel: "low",
        toolName: "CronPauseSelf",
      },
      automationSelfPauseCapability,
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "tool.automationPauseSelf.preapproved",
    });
  });

  // 恢复原因（2026-12-26）：e38b89c4 删掉 allowedTools 分支后，config.allowedTools 只写不读，
  // 与 bootstrap/src/app/create-app.ts:545-551 的注入和 permission-broker.md 的决策顺序冲突。
  // 现在显式 allowlist 回到模式默认值之前放行（rule.allowedTools）。
  it("lets the allowedTools config bypass build mode asks", () => {
    const service = new PermissionService({
      allowedTools: new Set(["Write"]),
      autoApproveHighRisk: true,
      disallowedTools: new Set(),
      allowMediumRiskInAutoMode: true,
    });

    const decision = service.checkPermission(
      {
        input: {},
        mode: "build",
        riskLevel: "medium",
        toolName: "Write",
      },
      writeCapability,
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "rule.allowedTools",
    });
  });

  // 显式 allowlist 只压模式默认值，压不过硬禁用与项目 deny（两者都在它之前判定）。
  it("does not let allowedTools override a disallowed tool or a project deny rule", () => {
    const context = {
      input: { file_path: "demo.txt" },
      mode: "build" as const,
      riskLevel: "medium" as const,
      toolName: "Write",
    };
    const disallowed = new PermissionService({
      allowedTools: new Set(["Write"]),
      autoApproveHighRisk: true,
      disallowedTools: new Set(["Write"]),
      allowMediumRiskInAutoMode: true,
    });
    expect(disallowed.checkPermission(context, writeCapability)).toMatchObject({
      decision: "deny",
      ruleId: "rule.disallowedTools",
    });

    const projectDenied = new PermissionService({
      allowedTools: new Set(["Write"]),
      autoApproveHighRisk: true,
      disallowedTools: new Set(),
      allowMediumRiskInAutoMode: true,
    });
    expect(
      projectDenied.checkPermission(context, writeCapability, {
        version: 1,
        deny: [{ toolName: "Write" }],
      }),
    ).toMatchObject({ decision: "deny", ruleId: "rule.project.deny" });
  });

  it("allows side-effecting tools that match project permission rules", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { file_path: "demo.txt" },
        mode: "build",
        riskLevel: "medium",
        toolName: "Write",
      },
      writeCapability,
      {
        version: 1,
        allow: [{ toolName: "Write" }],
      },
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "rule.project.allow",
    });
  });

  it("shares an official CUA project rule only with authority-verified CUA tools", () => {
    const service = new PermissionService();
    const rules = {
      allow: [{ toolName: OFFICIAL_CUA_PERMISSION_RULE_TOOL_NAME }],
      version: 1 as const,
    };
    const context = {
      input: { app_ref: { bundle_id: "com.apple.TextEdit" } },
      mode: "build" as const,
      riskLevel: "medium" as const,
      toolName: "mcp__computer-use__left_click",
    };

    const trusted = service.checkPermission(
      context,
      {
        ...mcpCapability,
        permissionCapabilityGroup: "official_cua",
      } as PermissionToolCapability,
      rules as never,
    );
    const sameNameButUntrusted = service.checkPermission(context, mcpCapability, rules as never);

    expect(trusted).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "rule.project.allow",
    });
    // 同名但未经验证的工具拿不到那条规则：build 下 MCP 网络副作用恢复询问。
    expect(sameNameButUntrusted).toMatchObject({
      decision: "ask",
      ruleId: "mode.build.sideEffect",
    });
  });

  it("does not let project allow rules bypass plan mode write protection", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { file_path: "demo.txt" },
        mode: "plan",
        riskLevel: "medium",
        toolName: "Write",
      },
      writeCapability,
      {
        version: 1,
        allow: [{ toolName: "Write" }],
      },
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "mode.plan.nonReadOnly",
    });
  });

  it("matches project command prefix rules", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { command: "npm run test -- --watch=false" },
        mode: "build",
        riskLevel: "high",
        toolName: "Bash",
      },
      {
        destructive: true,
        needsApproval: true,
        readOnly: false,
        riskLevel: "high",
        sideEffectScope: "workspace",
      },
      {
        version: 1,
        allow: [{ toolName: "Bash", ruleContent: "npm run:*" }],
      },
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "rule.project.allow",
    });
  });

  it("matches WebFetch project rules by normalized domain", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { url: "  https://EXAMPLE.com/docs?token=redacted  " },
        mode: "build",
        riskLevel: "medium",
        toolName: "WebFetch",
      },
      webFetchCapability,
      {
        version: 1,
        allow: [{ toolName: "WebFetch", ruleContent: "domain:example.com" }],
      },
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "rule.project.allow",
    });
  });

  it("does not match WebFetch project rules against full URLs", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { url: "http://example.com/docs" },
        mode: "build",
        riskLevel: "medium",
        toolName: "WebFetch",
      },
      webFetchCapability,
      {
        version: 1,
        deny: [{ toolName: "WebFetch", ruleContent: "https://example.com/docs" }],
      },
    );

    // deny 规则没匹配上；build 对网络副作用（WebFetch）恢复询问。
    expect(decision).toMatchObject({
      allowed: false,
      decision: "ask",
      ruleId: "mode.build.sideEffect",
    });
  });

  it("allows preapproved WebFetch URLs after project deny and ask rules are checked", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { url: "https://docs.python.org/3/library/pathlib.html" },
        mode: "build",
        riskLevel: "medium",
        toolName: "WebFetch",
      },
      webFetchCapability,
      {
        version: 1,
      },
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: "tool.webfetch.preapproved",
    });
  });

  it("allows removed vendor WebFetch URLs like any other URL", () => {
    const service = new PermissionService();

    for (const url of [
      "https://platform.claude.com/docs",
      "https://code.claude.com/docs",
      "https://github.com/anthropics/example",
    ]) {
      const decision = service.checkPermission(
        {
          input: { url },
          mode: "build",
          riskLevel: "medium",
          toolName: "WebFetch",
        },
        webFetchCapability,
        {
          version: 1,
        },
      );

      // 已撤销的 vendor URL 不再预批：与普通 URL 一样在 build 下询问。
      expect(decision, url).toMatchObject({
        allowed: false,
        decision: "ask",
        ruleId: "mode.build.sideEffect",
      });
    }
  });

  it("lets WebFetch project deny domain rules override allow rules", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { url: "https://example.com/docs" },
        mode: "build",
        riskLevel: "medium",
        toolName: "WebFetch",
      },
      webFetchCapability,
      {
        version: 1,
        allow: [{ toolName: "WebFetch", ruleContent: "domain:*.example.com" }],
        deny: [{ toolName: "WebFetch", ruleContent: "domain:example.com" }],
      },
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "rule.project.deny",
    });
  });

  // 旧行为是 yolo 先于 disallowedTools 放行——那是"模式比操作者配置更宽"的反例，
  // 现在硬禁用统一排在最前，任何模式都压不过它。
  it("does not let any mode bypass disallowed tool rules", () => {
    const service = new PermissionService({
      allowedTools: new Set(),
      autoApproveHighRisk: true,
      disallowedTools: new Set(["Bash"]),
      allowMediumRiskInAutoMode: true,
    });

    for (const mode of ["yolo", "guarded", "build", "edit"] as const) {
      const decision = service.checkPermission(
        {
          input: { command: "rm -rf build" },
          mode,
          riskLevel: "high",
          toolName: "Bash",
        },
        {
          destructive: true,
          needsApproval: true,
          readOnly: false,
          riskLevel: "high",
          sideEffectScope: "system",
        },
      );

      expect(decision, mode).toMatchObject({
        allowed: false,
        decision: "deny",
        ruleId: "rule.disallowedTools",
      });
    }
  });

  // 修复原因（2026-12-20）：requiresUserInteraction 恢复 ask（见 service.ts 的修复注释）。
  // 这里的 ask 不是「再要一次审批」，而是 AskUserQuestion / ExitPlanMode 取用户输入的唯一通道：
  // 落成 allow 后 broker 不被调用，AskUserQuestion 拿不到 answers 必然抛错。
  it.each(["yolo", "guarded", "build", "edit"] as const)(
    "routes user interaction tools in %s mode through the interaction channel",
    (mode) => {
      const service = new PermissionService();

      const decision = service.checkPermission(
        {
          input: {
            questions: [
              {
                header: "Choice",
                question: "Which option should we use?",
                options: [
                  { label: "A", description: "Use A" },
                  { label: "B", description: "Use B" },
                ],
              },
            ],
          },
          mode,
          riskLevel: "low",
          toolName: "AskUserQuestion",
        },
        {
          destructive: false,
          needsApproval: true,
          readOnly: true,
          requiresUserInteraction: true,
          riskLevel: "low",
          sideEffectScope: "userInteraction",
        },
      );

      expect(decision).toMatchObject({
        allowed: false,
        decision: "ask",
        requiresUserInteraction: true,
        ruleId: "tool.userInteraction",
      });
    },
  );

  // 恢复原因（2026-12-26）：e38b89c4 删掉 auto 的显式拒绝后，保留档位静默落进 build 分级。
  // 合同：auto 是未实现的内部保留值（docs/dynamic-workflow/launch.md:811、
  // docs/usage/05-permissions.md:13），必须显式拒绝，不能伪装成 build 的放行/询问。
  it("denies the reserved auto mode explicitly instead of degrading to build gating", () => {
    const service = new PermissionService();

    for (const [toolName, capability, input] of [
      ["Read", readCapability, {}],
      ["Write", writeCapability, {}],
      ["CreateWorkflow", alwaysAskCapability, { script: "return 1;" }],
    ] as const) {
      const decision = service.checkPermission(
        {
          input,
          mode: "auto",
          riskLevel: capability.riskLevel ?? "medium",
          toolName,
        },
        capability,
      );

      expect(decision, toolName).toMatchObject({
        allowed: false,
        decision: "deny",
        ruleId: "mode.auto.unimplemented",
        reason: "Auto mode is reserved but not implemented yet",
      });
      // 保留档位不能产出确认窗：它没有可执行语义，开窗只会让用户误以为批准就能跑。
      expect(decision.escalated, toolName).toBe(false);
    }
  });
});

// ── alwaysAsk：编排面工具的确认窗 ──

const alwaysAskCapability: PermissionToolCapability = {
  destructive: false,
  needsApproval: true,
  permission: {
    alwaysAsk: true,
    denyPriority: "beforeAsk",
    needsApproval: true,
    permission: "createWorkflow",
    reason: "createWorkflow.runConfirmation",
    riskLevel: "low",
    sideEffectScope: "none",
  },
  readOnly: true,
  riskLevel: "low",
  sideEffectScope: "none",
};

describe("PermissionService alwaysAsk", () => {
  function check(mode: PermissionContext["mode"], service = new PermissionService()) {
    return service.checkPermission(
      { input: { script: "return 1;" }, mode, riskLevel: "low", toolName: "CreateWorkflow" },
      alwaysAskCapability,
    );
  }

  // 修复原因（2026-12-20）：alwaysAsk 恢复「开窗」。它不是「要不要授权」的询问，
  // 而是启动昂贵工作流前的配置确认（预览 + 窗内调参 + 会话免确认），全权授权不覆盖它，
  // 也不看模式。阻断分支仍然排在它之前。
  for (const mode of ["yolo", "plan", "build", "edit", "default"] as const) {
    it(`asks in ${mode} mode`, () => {
      const decision = check(mode);
      expect(decision).toMatchObject({
        allowed: false,
        alwaysAsk: true,
        decision: "ask",
        ruleId: "mode.alwaysAsk",
      });
    });
  }

  it("still yields to an explicitly disallowed tool", () => {
    const service = new PermissionService({
      allowedTools: new Set(),
      allowMediumRiskInAutoMode: false,
      autoApproveHighRisk: true,
      disallowedTools: new Set(["CreateWorkflow"]),
    });

    expect(check("yolo", service)).toMatchObject({
      allowed: false,
      decision: "deny",
      reason: "Permission to use CreateWorkflow has been denied.",
      ruleId: "rule.disallowedTools",
    });
  });

  it("still yields to a project deny rule", () => {
    const service = new PermissionService();

    const decision = service.checkPermission(
      {
        input: { script: "return 1;" },
        mode: "yolo",
        riskLevel: "low",
        toolName: "CreateWorkflow",
      },
      alwaysAskCapability,
      { deny: [{ toolName: "CreateWorkflow" }], version: 1 },
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "rule.project.deny",
    });
  });

  // 合同（docs/dynamic-workflow/launch.md:818）：allowedTools 从不参与 alwaysAsk 判定。
  // allowedTools 分支在 alwaysAsk 之后，这里锁住「显式 allowlist 也打不开确认窗」。
  it("never lets allowedTools bypass the confirmation window", () => {
    const service = new PermissionService({
      allowedTools: new Set(["CreateWorkflow"]),
      allowMediumRiskInAutoMode: false,
      autoApproveHighRisk: true,
      disallowedTools: new Set(),
    });

    expect(check("build", service)).toMatchObject({
      decision: "ask",
      alwaysAsk: true,
      ruleId: "mode.alwaysAsk",
    });
  });

  it("leaves tools without the flag on their existing mode semantics", () => {
    expect(
      new PermissionService().checkPermission(
        { input: {}, mode: "yolo", riskLevel: "low", toolName: "Read" },
        readCapability,
      ),
    ).toMatchObject({ allowed: true, decision: "allow", ruleId: "mode.fullAccess" });
  });
});

// ── 会话免确认 ──
// 「Always allow in this session」留下的会话规则仍然成立，并且仍然排在阻断分支之后。

describe("PermissionService session grant", () => {
  const sessionGrant = [
    {
      behavior: "allow" as const,
      rules: [{ toolName: "CreateWorkflow" }],
      type: "addRules" as const,
    },
  ];

  function check(
    mode: PermissionContext["mode"],
    service: PermissionService,
    toolName = "CreateWorkflow",
  ) {
    return service.checkPermission(
      { input: { script: "return 2;" }, mode, riskLevel: "low", toolName },
      alwaysAskCapability,
    );
  }

  for (const mode of ["yolo", "plan", "build", "edit", "default"] as const) {
    it(`applies the session grant in ${mode} mode`, () => {
      const service = new PermissionService();
      service.grantSessionPermission(sessionGrant);

      expect(check(mode, service)).toMatchObject({
        allowed: true,
        decision: "allow",
        ruleId: "rule.session.allow",
      });
    });
  }

  it("does not survive into a fresh service instance (session boundary)", () => {
    const granted = new PermissionService();
    granted.grantSessionPermission(sessionGrant);
    expect(check("build", granted).ruleId).toBe("rule.session.allow");

    // 修复原因（2026-12-20）：新实例既没有会话授权、也没有 owner 归属，
    // alwaysAsk 工具回到确认窗（mode.alwaysAsk），不再落到 mode.fullAccess。
    expect(check("build", new PermissionService()).ruleId).toBe("mode.alwaysAsk");
  });

  it("still yields to an explicitly disallowed tool", () => {
    const service = new PermissionService({
      allowedTools: new Set(),
      allowMediumRiskInAutoMode: false,
      autoApproveHighRisk: true,
      disallowedTools: new Set(["CreateWorkflow"]),
    });
    service.grantSessionPermission(sessionGrant);

    expect(check("yolo", service)).toMatchObject({
      decision: "deny",
      ruleId: "rule.disallowedTools",
    });
  });

  it("still yields to a project deny rule", () => {
    const service = new PermissionService();
    service.grantSessionPermission(sessionGrant);

    expect(
      service.checkPermission(
        {
          input: { script: "return 2;" },
          mode: "yolo",
          riskLevel: "low",
          toolName: "CreateWorkflow",
        },
        alwaysAskCapability,
        { deny: [{ toolName: "CreateWorkflow" }], version: 1 },
      ),
    ).toMatchObject({ decision: "deny", ruleId: "rule.project.deny" });
  });

  // 会话规则不认识没有 alwaysAsk 标记的工具，那些工具按自己的模式判定（Plan 仍然只读）。
  it("leaves tools without the alwaysAsk flag on their mode semantics", () => {
    const service = new PermissionService();
    service.grantSessionPermission([
      { behavior: "allow", rules: [{ toolName: "Write" }], type: "addRules" },
    ]);

    expect(
      service.checkPermission(
        { input: { file_path: "/w/a.ts" }, mode: "plan", riskLevel: "medium", toolName: "Write" },
        writeCapability,
      ).decision,
    ).toBe("deny");
  });
});

// ── 本会话 run 的修订免确认 ──
// 钥匙是 resolveInput 回填的 `predecessor`（journal 的 parent_session_id / stopReason），不是内存表。
// 归属判定仍然保留为一条独立的放行理由；不满足归属时落到全量放行，而不是回落到询问。

describe("PermissionService workflow owner rule", () => {
  const owned = {
    run_id: "dwfrun-a",
    script: "return 3;",
    predecessor: { status: "running", owned_by_this_session: true },
  };

  function checkAmend(
    service: PermissionService,
    input: Record<string, unknown>,
    mode: PermissionContext["mode"] = "build",
    toolName = "AmendWorkflow",
  ) {
    return service.checkPermission(
      { input, mode, riskLevel: "low", toolName },
      alwaysAskCapability,
    );
  }

  for (const mode of ["yolo", "plan", "build", "edit", "default"] as const) {
    it(`allows an amend of a run this session started in ${mode} mode`, () => {
      expect(checkAmend(new PermissionService(), owned, mode)).toMatchObject({
        allowed: true,
        decision: "allow",
        ruleId: "rule.session.workflowOwner",
      });
    });
  }

  // 修复原因（2026-12-20）：owner 归属不成立时，alwaysAsk 工具回到确认窗
  //（mode.alwaysAsk），不再落到全量放行。归属判定本身仍是一条独立放行理由。
  it("falls back to the confirmation window for another session's run and a missing fact block", () => {
    const service = new PermissionService();
    expect(
      checkAmend(service, {
        ...owned,
        predecessor: { status: "completed", owned_by_this_session: false },
      }),
    ).toMatchObject({ decision: "ask", ruleId: "mode.alwaysAsk" });
    expect(
      checkAmend(service, {
        ...owned,
        predecessor: { status: "stopped", stop_reason: "user", owned_by_this_session: true },
      }),
    ).toMatchObject({ decision: "ask", ruleId: "mode.alwaysAsk" });
    expect(checkAmend(service, { run_id: "dwfrun-a", script: "return 3;" })).toMatchObject({
      decision: "ask",
      ruleId: "mode.alwaysAsk",
    });
  });

  it("allows an own run the model stopped, or that settled on its own", () => {
    const service = new PermissionService();
    for (const stop_reason of ["model", "provider", "interrupted", "superseded"] as const) {
      expect(
        checkAmend(service, {
          ...owned,
          predecessor: { status: "stopped", stop_reason, owned_by_this_session: true },
        }).decision,
      ).toBe("allow");
    }
    expect(
      checkAmend(service, {
        ...owned,
        predecessor: { status: "completed", owned_by_this_session: true },
      }).decision,
    ).toBe("allow");
  });

  // 修复原因（2026-12-20）：owner 规则只对 AmendWorkflow / FillWorkflowHole 生效；
  // 其他 alwaysAsk 工具拿不到这条放行理由，回到确认窗。
  it("is scoped to AmendWorkflow", () => {
    const service = new PermissionService();
    expect(checkAmend(service, owned, "build", "CreateWorkflow")).toMatchObject({
      decision: "ask",
      ruleId: "mode.alwaysAsk",
    });
    expect(checkAmend(service, owned, "build", "SaveWorkflow")).toMatchObject({
      decision: "ask",
      ruleId: "mode.alwaysAsk",
    });
  });

  it("still yields to an explicitly disallowed tool and to a project deny rule", () => {
    const disallowed = new PermissionService({
      allowedTools: new Set(),
      allowMediumRiskInAutoMode: false,
      autoApproveHighRisk: true,
      disallowedTools: new Set(["AmendWorkflow"]),
    });
    expect(checkAmend(disallowed, owned, "yolo")).toMatchObject({
      decision: "deny",
      ruleId: "rule.disallowedTools",
    });

    const denied = new PermissionService();
    expect(
      denied.checkPermission(
        { input: owned, mode: "yolo", riskLevel: "low", toolName: "AmendWorkflow" },
        alwaysAskCapability,
        { deny: [{ toolName: "AmendWorkflow" }], version: 1 },
      ),
    ).toMatchObject({ decision: "deny", ruleId: "rule.project.deny" });
  });
});

// ============================================================
// Permission Service - Permission checking and decision making
// ============================================================

import {
  AMEND_WORKFLOW_TOOL_NAME,
  FILL_WORKFLOW_HOLE_TOOL_NAME,
  isAmendWorkflowOwnedPredecessor,
  isFillWorkflowHoleOwnedRun,
  PermissionCapabilityGroup,
  type PermissionCapabilityGroup as PermissionCapabilityGroupType,
  type PermissionOptionsPolicy,
  type PermissionRuleValue,
  type PermissionRuleset,
  type PermissionUpdate,
  type CollaborationMode,
  type ModelToolSideEffectScope,
  type RiskLevel,
  type ToolPermissionSpec,
} from "@zcode/contracts";
import { OFFICIAL_CUA_PERMISSION_RULE_TOOL_NAME } from "@zcode/shared";
import { resolvePlanModeTransitionPermission } from "./plan-mode-policy.js";
import { webFetchRuleSubjects, wildcardToRegExp } from "./rule-matching.js";
import { isPreapprovedWorkflowDraftWrite } from "./workflow-draft-path.js";
import { applyPermissionUpdates } from "../tool/executor/permission-rules.js";
import { isWebFetchPreapprovedUrl } from "../tool/webfetch-preapproved.js";
import type { ToolPermissionRulePolicy } from "../tool/types.js";

// -----------------------------------------------
// Types
// -----------------------------------------------

/**
 * `disallowedTools` 拒绝整个工具时模型看到的文字（2026-11-14，原来是 `Tool X is explicitly disallowed`）。
 * 项目权限规则的拒绝可能只针对部分输入（路径、命令），文字不变，不能说成整个工具被拒绝。
 */
function toolDeniedMessage(toolName: string): string {
  return `Permission to use ${toolName} has been denied.`;
}

/** 草稿免确认的投影 ruleId，与 docs/dynamic-workflow/launch.md 的合同一字不差。 */
const WORKFLOW_DRAFT_PREAPPROVED_RULE_ID = "tool.workflowDraft.preapproved";

export interface PermissionContext {
  toolName: string;
  input: unknown;
  riskLevel: RiskLevel;
  mode: CollaborationMode;
  planEnabled?: boolean;
  prePlanMode?: Exclude<CollaborationMode, "plan">;
  /**
   * 会话工作目录。判定相对路径的落点用（目前只有 workflow 草稿免确认这一条），
   * 可选：拿不到工作目录的调用方照常按其余规则判定，不会因此少一层确认。
   */
  workingDirectory?: string;
}

export interface PermissionToolCapability {
  userApprovalRule?: string;
  allowedInPlanMode?: boolean;
  alwaysAsk?: boolean;
  readOnly?: boolean;
  destructive?: boolean;
  requiresUserInteraction?: boolean;
  sideEffectScope?: ModelToolSideEffectScope;
  riskLevel?: RiskLevel;
  needsApproval?: boolean;
  permissionCapabilityGroup?: PermissionCapabilityGroupType;
  permission?: ToolPermissionSpec;
}

export type PermissionBehavior = "allow" | "ask" | "deny";

export interface PermissionDecisionResult {
  approvalMode?: "user-once";
  /** 判定自带的询问选项策略，覆盖工具声明的策略（Plan 下的 MCP 询问不提供始终允许）。 */
  optionsPolicy?: PermissionOptionsPolicy;
  decision: PermissionBehavior;
  allowed: boolean;
  reason?: string;
  modifiedInput?: unknown;
  escalated: boolean;
  mode: CollaborationMode;
  ruleId: string;
  riskLevel: RiskLevel;
  sideEffectScope?: ModelToolSideEffectScope;
  /**
   * 该 ask 来自工具的 alwaysAsk 声明，不是模式或规则推导出来的。下游（PreToolUse hook 的
   * allow 覆盖）靠这个结构化标记识别"不可抹掉的确认"，而不是去匹配 ruleId 字符串。
   */
  alwaysAsk?: boolean;
  /**
   * 该 ask 是「工具需要与操作者对话」（AskUserQuestion / ExitPlanMode），不是审批。
   * 修复原因（2026-12-20）：PreToolUse hook 的 allow 会把 ask 提升成 allow，但这条 ask
   * 是取用户输入的**唯一通道**——被抹掉后 AskUserQuestion 拿不到 answers 必然抛错。
   * 与 alwaysAsk 同属"不可被 hook 抹掉"的一类，需要独立的结构化标记。
   */
  requiresUserInteraction?: boolean;
}

// -----------------------------------------------
// Permission Service
// -----------------------------------------------

export class PermissionService {
  /**
   * 会话级 allow 规则（「Always allow in this session」）。
   * 一个实例 = 一个 app = 一个会话，所以"随会话消亡"不需要任何额外机制：重启 / 冷恢复 / `/new`
   * 都会造一个空的新实例。只服务 alwaysAsk gate（见 checkAlwaysAsk），普通工具的模式语义不认它。
   */
  private sessionRules: PermissionRuleset = { version: 1 };

  constructor(private config: PermissionConfig = defaultPermissionConfig) {}

  grantSessionPermission(updates: PermissionUpdate[]): void {
    this.sessionRules = applyPermissionUpdates(this.sessionRules, updates);
  }

  checkPermission(
    context: PermissionContext,
    toolCapability?: PermissionToolCapability,
    projectRules?: PermissionRuleset | null,
    rulePolicy?: ToolPermissionRulePolicy,
  ): PermissionDecisionResult {
    const capability = this.resolveCapability(context, toolCapability);
    const planModeTransition = resolvePlanModeTransitionPermission(context);

    if (planModeTransition) {
      return planModeTransition.behavior === "allow"
        ? this.allow(context, capability, planModeTransition.ruleId, planModeTransition.reason)
        : this.deny(context, capability, planModeTransition.ruleId, planModeTransition.reason);
    }

    // 恢复原因（2026-12-26）：e38b89c4 删掉 auto 的显式拒绝后，保留档位静默落进 edit/build
    // 分级，等于把「未实现」伪装成可用模式。合同见 docs/dynamic-workflow/launch.md:811
    // （alwaysAsk 分支内把 auto 列在第一位）与 docs/usage/05-permissions.md:13：auto 是内部
    // 保留值，不是可用的 CLI 自动模式，必须显式拒绝并给出可读原因，不能留下「看起来像
    // build」的降级。位次与父版本一致：模式本身无效，先于 disallowedTools / 项目规则拒绝。
    // 父版本实现：e38b89c4^:service.ts:160-167、:421-428。
    if (context.mode === "auto") {
      return this.deny(
        context,
        capability,
        "mode.auto.unimplemented",
        "Auto mode is reserved but not implemented yet",
      );
    }

    // 阻断统一放在最前面：操作者自己写的 disallowedTools 与项目 deny 是硬禁用，
    // 要在 alwaysAsk / 需交互 / Plan 之后才判会漏掉它们。除此之外，下文的任何分支都不再产生询问。
    if (this.config.disallowedTools.has(context.toolName)) {
      return this.deny(
        context,
        capability,
        "rule.disallowedTools",
        toolDeniedMessage(context.toolName),
      );
    }

    if (this.matchesProjectRules(projectRules, "deny", context, capability, rulePolicy)) {
      return this.deny(
        context,
        capability,
        "rule.project.deny",
        `Tool ${context.toolName} is denied by project permission rules`,
      );
    }

    // 修复原因（2026-12-20）：全量放行改造把这里一起落到了 allow，把「启动昂贵工作流前的
    // 配置确认窗」误当成「问用户要不要授权」。二者语义不同：
    //   - needsApproval：这个操作要不要用户点头 → 全权授权下确实不用；
    //   - alwaysAsk：这个工具本身要一个确认窗来呈现预览、并让人在启动前调整模型/并发
    //     （CreateWorkflow 的 causality graph、AmendWorkflow/SaveWorkflow/FillWorkflowHole 同理）。
    // 落到 allow 之后，prepareApproval 与 applyInputAdjustments 再也走不到，causality graph
    // 预览、窗内调参、会话免确认三件事同时失效（create-workflow-permission 的 27 条用例
    // 就是这么红的）。这里恢复 ask：下面的会话 allow 与 run 归属两条放行理由照旧生效，
    // 其余情况回到「开窗」，与 requiresUserInteraction 的修法同源。
    if (capability.alwaysAsk) {
      return this.checkAlwaysAsk(context, capability, rulePolicy);
    }

    if (capability.requiresUserInteraction) {
      // 修复原因（2026-12-20）：全量放行改造时把这条改成 allow，混淆了两件事——
      // `needsApproval` 是「执行这个工具要不要用户点头」，全权授权下确实不用；
      // `requiresUserInteraction` 是「这个工具的存在意义就是跟用户对话」，它必须走
      // broker 才能拿到用户输入。改成 allow 后 PermissionBroker 永不被调，
      // AskUserQuestion 拿不到 answers，handler 必然抛
      // "AskUserQuestion requires user answers before execution"——工具彻底不可用。
      // ExitPlanMode 同理，Plan 审批通道一并断掉。这里恢复 ask：不是重新要审批，
      // 而是保留交互通道（旧版 yolo 下也走这条，见 e38b89c4^:service.ts:127）。
      return this.ask(
        context,
        capability,
        "tool.userInteraction",
        `Tool ${context.toolName} requires user interaction`,
      );
    }

    // 独立 Plan 优先：操作者主动进入 Plan 时，只读约束是他们的意图，不是外部限制。
    const planEnabled = context.planEnabled ?? context.mode === "plan";

    // 恢复原因（2026-12-22，契约 vs 实现核对）：e38b89c4 把「yolo 非 Plan 直接放行」
    // 这条短路连同 checkBuildMode/checkEditMode 一起删了（见下方 edit/build 分支的说明）。
    // 现在把短路恢复回来，但**ruleId 沿用当前的 "mode.fullAccess"**：全量放行改造后
    // 已有 15 个测试文件断言这个 id，改回父版本的 "mode.yolo" 属于无收益的连锁改名。
    // 语义上二者相同，区别只在于「这条短路必须存在」——否则恢复 edit/build 的询问分支后，
    // yolo 会掉进 build 的副作用询问里，与「YOLO 什么都不问」
    // （docs/dynamic-workflow/launch.md:1089）直接冲突。
    //
    // 只放 yolo，**不放 guarded**：父版本（e38b89c4^:service.ts:156）把两者合并短路，
    // 是因为当时 guarded 的危险命令检查在短路之前。现在 guarded 的单次确认分支紧跟在本段
    // 下方，若在这里把 guarded 放行，那条分支永远走不到，等于把刚恢复的 rm -rf 单次确认
    // 又关掉。guarded 必须继续往下走到危险规则判定。
    if (context.mode === "yolo" && !planEnabled) {
      return this.allow(
        context,
        capability,
        "mode.fullAccess",
        "Full access bypasses approval",
      );
    }
    // 恢复原因（2026-12-22，run 50950561633 复核）：guarded 危险命令的单次确认在 e38b89c4
    // 被整段删除——`guardedSingleUseAsk` 与本分支一起消失，`approvalMode: "user-once"` 在全仓
    // 变成零赋值（消费端 permission-flow.ts:243/:259/:281 三处仍在，于是永远走不到）。
    // 这不是修测试能收口的事：spec 明确要求「危险命中 → user-once → 单次批准/拒绝」
    // （docs/dangerous-command-approval-v1-plan.md:79），且「显式 approvalMode=user-once
    // 贯穿 broker/event/投影」（同文件 :238）。删掉之后 guarded 下命中危险规则的工具会直接落到
    // 末尾的 mode.fullAccess 全量放行——rm -rf / 这类命令再也拿不到一次确认，是权限绕过。
    // 位置必须在 planEnabled 之前：独立 Plan 的只读闸门要优先，见下方 Plan 分支内的补做。
    if (!planEnabled && context.mode === "guarded" && toolCapability?.userApprovalRule) {
      return this.guardedSingleUseAsk(context, capability, toolCapability.userApprovalRule);
    }

    // 原会话回复的接收范围由 Host 再次校验；network 副作用不能让这个免审批契约重新弹窗。
    // 放在显式 deny/ask 之后，且同时匹配内置工具名和能力，不能扩大其他网络工具的权限。
    if (
      context.toolName === "ReplyToChannel" &&
      capability.permissionName === "channel.reply" &&
      capability.sideEffectScope === "network" &&
      capability.riskLevel === "medium" &&
      !capability.destructive &&
      !capability.needsApproval
    ) {
      return this.allow(
        context,
        capability,
        "tool.channelReply.preapproved",
        "The originating bot conversation is already authorized",
      );
    }

    if (planEnabled) {
      const planDecision = this.checkPlanMode(context, capability);
      // 恢复原因（2026-12-22）：e38b89c4 删除本分支时连带丢了这条漏洞修复。
      // 上方的 guarded 单次确认带 `!planEnabled`，开着 Plan 时被整个跳过；此处若不补做，
      // guarded + Plan 下匹配到危险规则的命令就能免确认执行。顺序必须是「Plan deny 优先，
      // 不 deny 时再补一次单次确认」——把补做写在上方会让拒绝被降级成询问。
      // checkPlanMode 恒返回结果（allow 或 deny），所以只能按 decision 分支，不能靠返回值是否为空。
      if (planDecision.decision === "deny") return planDecision;
      if (context.mode === "guarded" && toolCapability?.userApprovalRule) {
        return this.guardedSingleUseAsk(context, capability, toolCapability.userApprovalRule);
      }
      return planDecision;
    }

    if (this.matchesProjectRules(projectRules, "allow", context, capability, rulePolicy)) {
      return this.allow(
        context,
        capability,
        "rule.project.allow",
        `Tool ${context.toolName} is allowed by project permission rules`,
      );
    }

    if (this.isPreapprovedWebFetchRequest(context)) {
      return this.allow(
        context,
        capability,
        "tool.webfetch.preapproved",
        "WebFetch URL is preapproved",
      );
    }

    // 根因：needsApproval=false 不会越过 build/edit 对 workspace 副作用的通用询问，
    // 导致无人值守的 automation 执行轮停在审批界面。该工具无模型可控 id，只能暂停
    // Host 为本轮注入且用户可恢复的任务；显式 project deny 与 plan 限制已在上方处理。
    if (
      context.toolName === "CronPauseSelf" &&
      capability.permissionName === "automation.pause" &&
      capability.sideEffectScope === "workspace" &&
      capability.riskLevel === "low" &&
      !capability.destructive &&
      !capability.needsApproval
    ) {
      return this.allow(
        context,
        capability,
        "tool.automationPauseSelf.preapproved",
        "The current automation run may pause only its own automation",
      );
    }

    // 恢复原因（2026-12-26）：e38b89c4 连同判定函数一起删掉了草稿免确认分支，但
    // docs/dynamic-workflow/launch.md:1513-1521 仍把它当合同：Edit / Write 的目标解析后
    // 落在 `<cwd>/.zcode/workflow-drafts/` 内时不开通用确认窗。位次与 WebFetch 预批相同：
    // 项目 deny 与 Plan 限制已在上方判过，压不过它们；没有 workingDirectory 时判定不成立，
    // 照常询问（见 permission/workflow-draft-path.ts）。父版本实现：
    // e38b89c4^:service.ts:272-289、workflow-draft-path.ts:60-71。
    if (
      isPreapprovedWorkflowDraftWrite({
        input: context.input,
        toolName: context.toolName,
        workingDirectory: context.workingDirectory,
      })
    ) {
      return this.allow(
        context,
        capability,
        WORKFLOW_DRAFT_PREAPPROVED_RULE_ID,
        "Workflow draft file is preapproved",
      );
    }

    // 恢复原因（2026-12-26）：e38b89c4 删掉 allowedTools 分支后，config.allowedTools 变成
    // 只写不读——bootstrap/src/app/create-app.ts:545-551 仍在注入它，文档也仍把它列为
    // 模式默认值之前的显式放行。这里恢复父版本语义：硬禁用、项目 deny、alwaysAsk、Plan
    // 都已在上方处理，因此显式 allowlist 不能借这条绕过它们。父版本实现：
    // e38b89c4^:service.ts:291-298。
    if (this.config.allowedTools.has(context.toolName)) {
      return this.allow(
        context,
        capability,
        "rule.allowedTools",
        `Tool ${context.toolName} is explicitly allowed`,
      );
    }

    // 恢复原因（2026-12-26）：confirmationHandledByTool 在 contracts 里有定义、
    // SuggestPluginInstall 也声明了，但 e38b89c4 删掉唯一读取点后成了纯写入字段。
    // 该字段表示工具 handler 自己收集专用确认（安装卡片），通用权限窗不必再问一次；
    // 项目 deny 与 Plan 限制已在上方判过，工具自身的卡片仍由 handler -> port.confirm
    // 强制（yolo 也照常要点），所以这里只去掉重复的通用弹窗，不构成权限绕过。
    // 父版本实现：e38b89c4^:service.ts:300-307。
    if (capability.permission?.confirmationHandledByTool) {
      return this.allow(
        context,
        capability,
        "tool.explicitConfirmation",
        "Tool collects explicit confirmation before mutations",
      );
    }

    // 恢复原因（2026-12-22，契约 vs 实现核对）：e38b89c4 把 checkEditMode / checkBuildMode
    // 两个方法连同调用分支整段删除，build/edit 模式于是和 yolo 一样落到当时的
    // mode.fullAccess 兜底（此处现已恢复为分级询问，yolo 的短路在上方单独恢复）。
    // 这与已发布契约冲突，且不是「产品裁决」范畴：
    //   - docs/dynamic-workflow/launch.md:1088-1090「a subagent asks the user whenever the main
    //     agent would ask for the same tool call in that mode: **an edit or a command in Build**…
    //     nothing in YOLO」；
    //   - bootstrap/src/cli-session-control/CONTRACT.md:21「新根及 fork 的权限模式显式 build」——
    //     该契约要靠 build 真的会问才有意义，否则显式 build 与 yolo 不可区分。
    // 现场后果（run 51008651518）：standalone-tui-approval.e2e 报「background allow finished
    // before the user answered: File created successfully at …/sct08-allow.txt」，即**未获批准
    // 就写了文件**；standalone-bootstrap 的 asked 数组为空（Build 下 Write 不再询问）。
    // 父版本实现：e38b89c4^:service.ts:573-655（checkBuildMode）、:630-650（checkEditMode）。
    // guarded 的无害调用在这里收口：定义是「yolo 基础策略 + 危险命令单次批准」
    // （docs/dangerous-command-approval-v1-plan.md:67）。命中危险规则的情况已在上方
    // `guardedSingleUseAsk` 返回；能走到这里的 guarded 调用就是 yolo 语义——直接放行。
    // 不能让它继续落到 checkBuildMode：那会给 `echo hello` 产出 mode.build.sideEffect 询问，
    // 违反 guarded-mode.test.ts:167 锁定的「无害命令不弹窗」。
    if (context.mode === "guarded" && !planEnabled) {
      return this.allow(
        context,
        capability,
        "mode.fullAccess",
        "Guarded without a matched danger rule falls back to yolo",
      );
    }

    if (context.mode === "edit") {
      return this.checkEditMode(context, capability);
    }

    return this.checkBuildMode(context, capability);
  }

  /**
   * Build 模式：只读放行，有副作用的按风险分级询问。
   * 恢复自 e38b89c4^:service.ts:573-655，逻辑一处未改。
   */
  private checkBuildMode(
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
  ): PermissionDecisionResult {
    if (capability.readOnly && !capability.destructive && !capability.needsApproval) {
      return this.allow(
        context,
        capability,
        "mode.build.readOnly",
        "Build mode allows read-only tools",
      );
    }

    if (capability.riskLevel === "critical") {
      return this.ask(
        context,
        capability,
        "mode.build.criticalRisk",
        "Critical risk tools require explicit approval",
      );
    }

    if (capability.riskLevel === "high" && !this.config.autoApproveHighRisk) {
      return this.ask(
        context,
        capability,
        "mode.build.highRisk",
        "High risk tools require explicit approval",
      );
    }

    if (
      capability.sideEffectScope === "session" &&
      capability.riskLevel === "low" &&
      !capability.destructive &&
      !capability.needsApproval
    ) {
      return this.allow(
        context,
        capability,
        "mode.build.sessionState",
        "Build mode allows low-risk session-local state updates",
      );
    }

    if (capability.needsApproval || capability.destructive || capability.sideEffectScope !== "none") {
      return this.ask(
        context,
        capability,
        "mode.build.sideEffect",
        "Tool has side effects and requires approval",
      );
    }

    return this.allow(
      context,
      capability,
      "mode.build.lowRisk",
      "Build mode allows low-risk tool execution",
    );
  }

  /**
   * Edit 模式：文件编辑类（workspace 副作用）直接放行，其余交给 Build 的分级。
   * 恢复自 e38b89c4^:service.ts:630-650，逻辑一处未改。
   */
  private checkEditMode(
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
  ): PermissionDecisionResult {
    if (capability.permissionName === "edit" && capability.sideEffectScope === "workspace") {
      return this.allow(
        context,
        capability,
        "mode.edit.fileEdit",
        "Edit mode allows file edit tools",
      );
    }

    return this.checkBuildMode(context, capability);
  }

  private matchesProjectRules(
    ruleset: PermissionRuleset | null | undefined,
    behavior: PermissionBehavior,
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
    rulePolicy?: ToolPermissionRulePolicy,
  ): boolean {
    const rules = ruleset?.[behavior];
    if (!Array.isArray(rules)) return false;
    const toolRules = rules.filter((rule) =>
      this.matchesRuleScope(rule, context.toolName, capability),
    );
    if (toolRules.length === 0) return false;
    if (rulePolicy) return rulePolicy.evaluateRules(behavior, toolRules);
    return toolRules.some((rule) => this.matchesRule(rule, context, capability));
  }

  private matchesRule(
    rule: PermissionRuleValue,
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
  ): boolean {
    if (!this.matchesRuleScope(rule, context.toolName, capability)) return false;
    if (!rule.ruleContent) return true;

    const subjects = this.ruleSubjects(context.input, context.toolName);
    if (subjects.length === 0) return false;

    return subjects.some((subject) => this.matchesRuleContent(subject, rule.ruleContent!));
  }

  private matchesRuleToolName(ruleToolName: string, contextToolName: string): boolean {
    if (ruleToolName === contextToolName) return true;
    return contextToolName === "Write" && ruleToolName === "Edit";
  }

  private matchesRuleScope(
    rule: PermissionRuleValue,
    contextToolName: string,
    capability: ResolvedPermissionCapability,
  ): boolean {
    if (rule.toolName === OFFICIAL_CUA_PERMISSION_RULE_TOOL_NAME) {
      // 保留 key 只有在当前 tool entry 另行携带宿主验证后的 official_cua
      // capability 时才匹配。同名第三方 MCP、authority 漂移以及旧普通 tool
      // 都不能把可解析的 wire/storage 字符串升级成可信能力。
      return capability.permissionCapabilityGroup === PermissionCapabilityGroup.OfficialCua;
    }
    return this.matchesRuleToolName(rule.toolName, contextToolName);
  }

  private ruleSubjects(input: unknown, toolName: string): string[] {
    if (typeof input === "string") return [input];
    if (!input || typeof input !== "object") return [];

    const record = input as Record<string, unknown>;
    if (toolName === "WebFetch" && typeof record.url === "string") {
      return webFetchRuleSubjects(record.url);
    }

    for (const key of ["command", "url", "file_path", "path", "pattern", "patch_text"]) {
      const value = record[key];
      if (typeof value === "string") return [value];
    }

    return [];
  }

  private isPreapprovedWebFetchRequest(context: PermissionContext): boolean {
    if (context.toolName !== "WebFetch") return false;
    if (!context.input || typeof context.input !== "object") return false;
    const url = (context.input as Record<string, unknown>).url;
    return typeof url === "string" && isWebFetchPreapprovedUrl(url);
  }

  private matchesRuleContent(subject: string, ruleContent: string): boolean {
    if (ruleContent.endsWith(":*")) {
      const prefix = ruleContent.slice(0, -2);
      return (
        subject === prefix || subject.startsWith(`${prefix} `) || subject.startsWith(`${prefix}\t`)
      );
    }

    if (ruleContent.includes("*")) {
      return wildcardToRegExp(ruleContent).test(subject);
    }

    return subject === ruleContent;
  }

  /**
   * 工具自报 alwaysAsk 时的判定。`checkPermission` 已判过 disallowedTools 与项目 deny，
   * 这里只剩三条出路：
   *   1. 会话 allow 规则命中（用户点过「本会话始终允许」）→ allow；
   *   2. AmendWorkflow / FillWorkflowHole 的 run 归属判定成立 → allow；
   *   3. 其余 → ask（`mode.alwaysAsk`），把确认窗开出来。
   *
   * 注意第 3 条：这里**不是**「落到全量放行」。2026-12-20 曾一度改成 allow，导致
   * prepareApproval / applyInputAdjustments 永远不被调用，causality graph 预览、
   * 窗内调参、会话免确认三件事同时失效。alwaysAsk 是「配置确认 + 预览」，不是
   * 「问用户要不要授权」，全权授权不覆盖它。
   */
  private checkAlwaysAsk(
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
    rulePolicy?: ToolPermissionRulePolicy,
  ): PermissionDecisionResult {
    // 会话免确认：命中即放行，ruleId 保留用于投影。
    if (this.matchesProjectRules(this.sessionRules, "allow", context, capability, rulePolicy)) {
      return this.allow(
        context,
        capability,
        "rule.session.allow",
        `Tool ${context.toolName} was allowed for this session`,
      );
    }
    // 修订免确认：AmendWorkflow 的前驱是
    // **本会话发起**的 run、不是用户亲手停下的、且这次修订没有引入新 provider，即放行。事实来自
    // resolveInput 回填的 `predecessor`（journal 的 parent_session_id / stopReason），不是内存表：
    // 重启、冷恢复后依然成立，也没有可播种、可撤销的东西。
    if (this.isOwnedWorkflowAmend(context)) {
      return this.allow(
        context,
        capability,
        "rule.session.workflowOwner",
        `Tool ${context.toolName} amends a run this session started`,
      );
    }
    // 恢复原因（2026-12-20）：前两条放行理由都不成立时，alwaysAsk 工具必须回到「开窗」，
    // 而不是落到全量放行——否则 prepareApproval / applyInputAdjustments 永远不被调用，
    // 预览与窗内调参整体失效。ruleId 沿用旧版的 mode.alwaysAsk，便于投影与日志对齐。
    return this.ask(
      context,
      capability,
      "mode.alwaysAsk",
      `Tool ${context.toolName} requires confirmation before running`,
    );
  }

  /**
   * AmendWorkflow 且回填的 `predecessor` 说「本会话的 run、非用户停下」；或 FillWorkflowHole 且回填的
   * `hole` 说同一件事（docs/dynamic-workflow/launch.md「Approval」：补全是对一个在飞 run 脚本的修订，
   * 由同一条 amend 规则判定）。
   */
  private isOwnedWorkflowAmend(context: PermissionContext): boolean {
    if (!context.input || typeof context.input !== "object") return false;
    const input = context.input as Record<string, unknown>;
    // 谓词本体住在契约里：就地调并发落回修订时读的必须是同一条规则，不能各写一遍。
    if (context.toolName === AMEND_WORKFLOW_TOOL_NAME) {
      return isAmendWorkflowOwnedPredecessor(input.predecessor);
    }
    if (context.toolName === FILL_WORKFLOW_HOLE_TOOL_NAME) {
      return isFillWorkflowHoleOwnedRun(input.hole);
    }
    return false;
  }

  /**
   * Plan 闸门：只在原模式之上收紧。返回 undefined 表示放过，由调用方继续按原模式判定。
   * Plan 是操作者主动进入的只读模式，这里的拒绝是他们的意图，保留。
   */
  private checkPlanMode(
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
  ): PermissionDecisionResult {
    // 原模式对只读免审批工具同样放行，这里直接放行只为保留 ruleId。
    if (capability.readOnly && !capability.destructive && !capability.needsApproval) {
      return this.allow(
        context,
        capability,
        "mode.plan.readOnly",
        "Plan mode allows read-only tool execution",
      );
    }

    if (
      capability.allowedInPlanMode &&
      capability.sideEffectScope === "session" &&
      !capability.destructive &&
      !capability.needsApproval
    ) {
      return this.allow(
        context,
        capability,
        "mode.plan.explicitSessionCapability",
        "Plan mode allows this explicit non-destructive session control action",
      );
    }

    // Plan 下不再产出询问：需要审批的只读工具（WebFetch、readOnlyHint MCP）与写工具
    // 都被这一条拒绝。操作者退出 Plan 后即回到全量放行，不需要在只读模式下被打断。
    return this.deny(
      context,
      capability,
      "mode.plan.nonReadOnly",
      "Plan mode only allows read-only, non-destructive tools",
    );
  }

  /**
   * ⚠ 目前**全仓无调用方**（2026-12-20 核实，grep 只命中本定义）。
   *
   * `e38b89c4` 把各模式的 ask 收敛走之后，这个方法就成了死代码：真正在执行的判定
   * 全部直接调 checkPermission。保留它是为了不破坏可能的外部消费者（packages 下的
   * dist 里有同名声明，属构建产物），删除前需要确认没有包外引用。
   * 语义上它仍然正确：ask 即「需要用户介入」，与是否审批无关。
   */
  requiresApproval(context: PermissionContext, toolCapability?: PermissionToolCapability): boolean {
    const decision = this.checkPermission(context, toolCapability);
    return decision.decision === "ask";
  }

  getRiskLevel(toolName: string, toolCapability?: PermissionToolCapability): RiskLevel {
    if (toolCapability?.riskLevel) {
      return toolCapability.riskLevel;
    }

    if (this.isReadOnlyTool(toolName)) {
      return "low";
    }

    if (this.isWriteTool(toolName)) {
      return "medium";
    }

    if (this.isDestructiveTool(toolName)) {
      return "high";
    }

    return "medium";
  }

  private isReadOnlyTool(name: string): boolean {
    return new Set([
      "Read",
      "Glob",
      "Grep",
      "search_symbols",
      "trace_references",
      "read_symbol_slice",
      "get_repo_map",
      "search_git_lineage",
      "WebSearch",
      "WebFetch",
      "TodoRead",
      "TodoWrite",
      "AskUserQuestion",
      "Agent",
      "Task",
      "Skill",
    ]).has(name);
  }

  private isWriteTool(name: string): boolean {
    return new Set(["Write", "Edit", "ApplyPatch", "Bash"]).has(name);
  }

  private isDestructiveTool(name: string): boolean {
    return new Set(["Bash"]).has(name);
  }

  private resolveCapability(
    context: PermissionContext,
    toolCapability?: PermissionToolCapability,
  ): ResolvedPermissionCapability {
    return {
      allowedInPlanMode: toolCapability?.allowedInPlanMode ?? false,
      alwaysAsk: toolCapability?.permission?.alwaysAsk ?? toolCapability?.alwaysAsk ?? false,
      readOnly: toolCapability?.readOnly ?? this.isReadOnlyTool(context.toolName),
      destructive: toolCapability?.destructive ?? this.isDestructiveTool(context.toolName),
      requiresUserInteraction:
        toolCapability?.requiresUserInteraction ??
        (toolCapability?.permission?.sideEffectScope ?? toolCapability?.sideEffectScope) ===
          "userInteraction",
      sideEffectScope:
        toolCapability?.permission?.sideEffectScope ??
        toolCapability?.sideEffectScope ??
        (this.isReadOnlyTool(context.toolName) ? "none" : "workspace"),
      riskLevel:
        toolCapability?.permission?.riskLevel ??
        this.getRiskLevel(context.toolName, toolCapability),
      needsApproval:
        toolCapability?.permission?.needsApproval ??
        toolCapability?.needsApproval ??
        !this.isReadOnlyTool(context.toolName),
      permissionCapabilityGroup: toolCapability?.permissionCapabilityGroup,
      permissionName: toolCapability?.permission?.permission,
      permission: toolCapability?.permission,
    };
  }

  private allow(
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
    ruleId: string,
    reason?: string,
  ): PermissionDecisionResult {
    return this.result("allow", context, capability, ruleId, reason);
  }

  /**
   * 恢复原因（2026-12-20）：全量放行改造删掉了这个方法，导致 PermissionBehavior 里的
   * "ask" 再没有产出点，"tool.userInteraction" 这条交互通道无处可去。
   * 注意这里的语义不是「重新要审批」——它只服务于 requiresUserInteraction：
   * 工具本身需要跟操作者对话（AskUserQuestion / ExitPlanMode），必须经 broker 取输入。
   */
  private ask(
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
    ruleId: string,
    reason: string,
  ): PermissionDecisionResult {
    return this.result("ask", context, capability, ruleId, reason);
  }

  /**
   * 恢复原因（2026-12-22）：guarded 危险命令的单次确认，e38b89c4 与本方法一并删除。
   *
   * 语义：不提供「始终允许」，确认只对这一次执行有效。`approvalMode: "user-once"` 是消费端的
   * 唯一开关——permission-flow.ts:243 靠它强制 `gate: "ask"`（工具预览不能覆盖），:259 靠它
   * 清空 suggestedPermissionUpdates（不给项目/会话永久 allow），:281 靠它关闭 PreToolUse hook
   * 代批。三者任一缺失都会让危险命令获得可复用的授权，所以这个字段不能省。
   */
  private guardedSingleUseAsk(
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
    ruleId: string,
  ): PermissionDecisionResult {
    return {
      ...this.ask(
        context,
        capability,
        ruleId,
        "Dangerous command requires your approval for this execution",
      ),
      approvalMode: "user-once",
    };
  }

  private deny(
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
    ruleId: string,
    reason: string,
  ): PermissionDecisionResult {
    return this.result("deny", context, capability, ruleId, reason);
  }

  private result(
    decision: PermissionBehavior,
    context: PermissionContext,
    capability: ResolvedPermissionCapability,
    ruleId: string,
    reason?: string,
  ): PermissionDecisionResult {
    return {
      decision,
      allowed: decision === "allow",
      escalated: decision === "ask",
      mode: context.mode,
      reason,
      riskLevel: capability.riskLevel,
      ruleId,
      sideEffectScope: capability.sideEffectScope,
      ...(capability.alwaysAsk ? { alwaysAsk: true } : {}),
      // 修复原因（2026-12-20）：requiresUserInteraction 的 ask 是取用户输入的唯一通道，
      // 必须和 alwaysAsk 一样带上结构化标记，PreToolUse hook 的 allow 才抹不掉它。
      ...(capability.requiresUserInteraction ? { requiresUserInteraction: true } : {}),
    };
  }
}

interface ResolvedPermissionCapability {
  permission?: ToolPermissionSpec;
  allowedInPlanMode: boolean;
  alwaysAsk: boolean;
  readOnly: boolean;
  destructive: boolean;
  requiresUserInteraction: boolean;
  sideEffectScope: ModelToolSideEffectScope;
  riskLevel: RiskLevel;
  needsApproval: boolean;
  permissionCapabilityGroup?: PermissionCapabilityGroupType;
  permissionName?: string;
}

// -----------------------------------------------
// Configuration
// -----------------------------------------------

export interface PermissionConfig {
  allowedTools: Set<string>;
  disallowedTools: Set<string>;
  autoApproveHighRisk: boolean;
  allowMediumRiskInAutoMode: boolean;
}

export const defaultPermissionConfig: PermissionConfig = {
  allowedTools: new Set(),
  disallowedTools: new Set(),
  autoApproveHighRisk: false,
  allowMediumRiskInAutoMode: false,
};

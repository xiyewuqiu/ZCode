// workflow 草稿写入的权限判定，见 docs/dynamic-workflow/launch.md
// 「Script files」→「Editing a draft needs no approval」。
//
// 恢复原因（2026-12-26）：e38b89c4 把 `isPreapprovedWorkflowDraftWrite` 与
// `tool.workflowDraft.preapproved` 从权限层删掉了，e5a59f8e 只恢复了 build/edit 的模式分级，
// 没有恢复草稿预批分支，launch.md:1513-1521 因此与实现矛盾。本文件锁住恢复后的合同：
//   1. 权限层：Edit / Write 落在 `<cwd>/.zcode/workflow-drafts/` 内即 allow（不开通用确认窗）；
//      Plan、项目 deny 与硬禁用仍然压得过它；越界、同名前缀、无 workingDirectory 照常询问。
//   2. 分类层：`isWorkflowDraftPath` 仍能正确识别「在草稿目录内 / 越界 / 同名前缀」，
//      这是写执行点 symlinkFreeBase 的安全落点。
//   3. 执行器：草稿写入不调用 generic permission broker，但工具自身仍照常执行。

import { describe, expect, it, vi } from "vitest";
import nodePath from "node:path";
import { createSessionId, createToolCallId } from "@zcode/contracts";
import { createToolExecutor } from "../src/tool/executor.js";
import { recheckPermissionHookModifiedInput } from "../src/tool/executor/permission-input-recheck.js";
import { writeToolEntry } from "../src/tool/handlers/write.js";
import { createToolRegistry } from "../src/tool/registry.js";
import { isWorkflowDraftPath } from "../src/permission/workflow-draft-path.js";

import {
  PermissionService,
  type PermissionContext,
  type PermissionToolCapability,
} from "../src/permission/service.js";

const WORKING_DIRECTORY = "/ws/project";
const DRAFT_RELATIVE_PATH = ".zcode/workflow-drafts/report.dwf.ts";
const DRAFT_ABSOLUTE_PATH = "/ws/project/.zcode/workflow-drafts/report.dwf.ts";
const DRAFT_PREAPPROVAL_RULE_ID = "tool.workflowDraft.preapproved";
const BUILD_ASK_RULE_ID = "mode.build.sideEffect";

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

const writeCapability: PermissionToolCapability = {
  ...editCapability,
  permission: {
    ...editCapability.permission!,
    reason: "Write creates or overwrites files",
  },
};

function draftContext(overrides: Partial<PermissionContext> = {}): PermissionContext {
  return {
    input: { file_path: DRAFT_RELATIVE_PATH },
    mode: "build",
    riskLevel: "medium",
    toolName: "Edit",
    workingDirectory: WORKING_DIRECTORY,
    ...overrides,
  };
}

describe("workflow draft writes", () => {
  it("executes a draft write through the shared executor without a permission prompt", async () => {
    const registry = createToolRegistry();
    const handler = vi.fn(async () => ({}));
    registry.register({
      ...writeToolEntry,
      handler,
      outputSchema: undefined,
      runtimeOutputSchema: undefined,
    });
    // 草稿免确认：权限层直接 allow，generic broker 不应被调用。
    const requestPermission = vi.fn(async () => ({ decision: "allow" as const }));
    const service = new PermissionService();
    const checkPermission = vi.spyOn(service, "checkPermission");
    const executor = createToolExecutor({
      registry,
      mode: "build",
      workingDirectory: WORKING_DIRECTORY,
      sessionId: createSessionId("workflow-draft-merge"),
      emitEvent: async () => {},
      permissionService: service,
      permissionBroker: { requestPermission },
    });
    const result = await executor.execute({
      id: createToolCallId("workflow-draft-write"),
      name: "Write",
      input: { intent: "test call", file_path: DRAFT_RELATIVE_PATH, content: "draft" },
    });
    expect(result.success).toBe(true);
    expect(checkPermission.mock.results[0]?.value.ruleId).toBe(DRAFT_PREAPPROVAL_RULE_ID);
    expect(requestPermission).not.toHaveBeenCalled();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("rechecks rewritten draft input with the prepared cwd instead of the current cwd", () => {
    const service = new PermissionService();
    const checkPermission = vi.spyOn(service, "checkPermission");
    const input = { file_path: DRAFT_ABSOLUTE_PATH, content: "draft" };
    const result = recheckPermissionHookModifiedInput({
      deps: {
        permissionService: service,
        getWorkingDirectory: () => "/ws/changed",
      } as never,
      entry: writeToolEntry,
      mode: "build",
      modifiedInput: input,
      projectRules: null,
      toolCall: { id: createToolCallId("workflow-draft-recheck"), name: "Write", input },
      context: {
        mode: "build",
        workingDirectory: WORKING_DIRECTORY,
        workspaceRoot: WORKING_DIRECTORY,
      },
    });
    expect(checkPermission.mock.results[0]?.value.ruleId).toBe(DRAFT_PREAPPROVAL_RULE_ID);
    // allow 不需要权限事件重判，执行器继续使用 hook 改写后的输入。
    expect(result.permissionDecision).toBeUndefined();
  });

  it("classifies a relative draft target as inside and preapproves the Edit", () => {
    expect(
      isWorkflowDraftPath({
        filePath: DRAFT_RELATIVE_PATH,
        pathModule: nodePath.posix,
        workingDirectory: WORKING_DIRECTORY,
      }),
    ).toBe(true);
    const decision = new PermissionService().checkPermission(draftContext(), editCapability, {
      version: 1,
    });

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      escalated: false,
      ruleId: DRAFT_PREAPPROVAL_RULE_ID,
    });
  });

  it("classifies an absolute draft target as inside and preapproves the Edit", () => {
    expect(
      isWorkflowDraftPath({
        filePath: DRAFT_ABSOLUTE_PATH,
        pathModule: nodePath.posix,
        workingDirectory: WORKING_DIRECTORY,
      }),
    ).toBe(true);
    const decision = new PermissionService().checkPermission(
      draftContext({ input: { file_path: DRAFT_ABSOLUTE_PATH } }),
      editCapability,
      { version: 1 },
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: DRAFT_PREAPPROVAL_RULE_ID,
    });
  });

  it("classifies a Write into the drafts directory and preapproves it", () => {
    expect(
      isWorkflowDraftPath({
        filePath: DRAFT_RELATIVE_PATH,
        pathModule: nodePath.posix,
        workingDirectory: WORKING_DIRECTORY,
      }),
    ).toBe(true);
    const decision = new PermissionService().checkPermission(
      draftContext({ toolName: "Write" }),
      writeCapability,
      { version: 1 },
    );

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: DRAFT_PREAPPROVAL_RULE_ID,
    });
  });

  it("still classifies a target that escapes the drafts directory as outside", () => {
    // 分类落点保留：写执行点靠它为 symlinkFreeBase 决定「要不要逐级核验真实落点」。
    const escapingPath = ".zcode/workflow-drafts/../../secrets.env";
    expect(
      isWorkflowDraftPath({
        filePath: escapingPath,
        pathModule: nodePath.posix,
        workingDirectory: WORKING_DIRECTORY,
      }),
    ).toBe(false);
    // 越界目标不享受草稿预批，按 build 的 workspace 副作用询问。
    const decision = new PermissionService().checkPermission(
      draftContext({ input: { file_path: escapingPath } }),
      editCapability,
      { version: 1 },
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "ask",
      ruleId: BUILD_ASK_RULE_ID,
    });
  });

  it("still classifies a sibling directory that merely shares the name prefix as outside", () => {
    const siblingPath = ".zcode/workflow-drafts-other/report.dwf.ts";
    expect(
      isWorkflowDraftPath({
        filePath: siblingPath,
        pathModule: nodePath.posix,
        workingDirectory: WORKING_DIRECTORY,
      }),
    ).toBe(false);
    const decision = new PermissionService().checkPermission(
      draftContext({ input: { file_path: siblingPath } }),
      editCapability,
      { version: 1 },
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "ask",
      ruleId: BUILD_ASK_RULE_ID,
    });
  });

  it("asks for a tool that carries no file_path", () => {
    // ApplyPatch 的输入是 patch_text，没有单一路径可判，草稿分类对它不成立。
    const input = { patch_text: `*** Update File: ${DRAFT_RELATIVE_PATH}` };
    const decision = new PermissionService().checkPermission(
      draftContext({ input, toolName: "ApplyPatch" }),
      editCapability,
      { version: 1 },
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "ask",
      ruleId: BUILD_ASK_RULE_ID,
    });
  });

  it("asks even when the context carries no working directory", () => {
    const decision = new PermissionService().checkPermission(
      draftContext({ workingDirectory: undefined }),
      editCapability,
      { version: 1 },
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "ask",
      ruleId: BUILD_ASK_RULE_ID,
    });
  });

  it("still refuses a draft write in plan mode", () => {
    const decision = new PermissionService().checkPermission(
      draftContext({ mode: "plan" }),
      editCapability,
      { version: 1 },
    );

    expect(decision).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "mode.plan.nonReadOnly",
    });
  });

  it("lets a project deny rule on Edit override the draft preapproval", () => {
    const decision = new PermissionService().checkPermission(draftContext(), editCapability, {
      version: 1,
      deny: [{ toolName: "Edit" }],
    });

    expect(decision).toMatchObject({
      allowed: false,
      decision: "deny",
      ruleId: "rule.project.deny",
    });
  });

  it("ignores a retired project ask rule and still preapproves the draft write", () => {
    // 项目 `ask` 规则已不再被 checkPermission 读取（只有 deny / allow 生效）。
    // 草稿预批与它无关：命中草稿目录就放行，不会因退役规则回落到通用询问。
    const decision = new PermissionService().checkPermission(draftContext(), editCapability, {
      version: 1,
      ask: [{ toolName: "Edit" }],
    });

    expect(decision).toMatchObject({
      allowed: true,
      decision: "allow",
      ruleId: DRAFT_PREAPPROVAL_RULE_ID,
    });
  });
});

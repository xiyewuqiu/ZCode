// workflow 草稿写入的权限判定，见 docs/dynamic-workflow/launch.md
// 「Script files」→「Editing a draft needs no approval」。
//
// 现状（2026-12-26）：e38b89c4 把 `isPreapprovedWorkflowDraftWrite` 与
// `tool.workflowDraft.preapproved` 从权限层删掉了，e5a59f8e 只恢复了 build/edit 的模式分级，
// 没有恢复草稿预批分支。因此当前 build 对 Edit/Write（含草稿目录内的写入）一律询问，
// 而 launch.md:1513-1521 仍写着「草稿写入不需要确认窗」——这是文档与实现的偏差，已在报告中
// 标注为未修复项，本文件按**现行实现**锁定：
//   1. 权限层：build 对草稿写入询问；Plan 与项目 deny 仍然压得过；
//   2. 分类层：`isWorkflowDraftPath` 仍能正确识别「在草稿目录内 / 越界 / 同名前缀」，
//      这是写执行点 symlinkFreeBase 的安全落点。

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
  it("executes a draft write through the shared executor after the build-mode ask", async () => {
    const registry = createToolRegistry();
    const handler = vi.fn(async () => ({}));
    registry.register({
      ...writeToolEntry,
      handler,
      outputSchema: undefined,
      runtimeOutputSchema: undefined,
    });
    // build 对 workspace 副作用询问；批准后才执行（草稿预批分支已不在权限层）。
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
    expect(checkPermission.mock.results[0]?.value.ruleId).toBe(BUILD_ASK_RULE_ID);
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("rechecks rewritten draft input with the prepared cwd instead of the current cwd", () => {
    const service = new PermissionService();
    const checkPermission = vi.spyOn(service, "checkPermission");
    const input = { file_path: DRAFT_ABSOLUTE_PATH, content: "draft" };
    recheckPermissionHookModifiedInput({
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
    expect(checkPermission.mock.results[0]?.value.ruleId).toBe(BUILD_ASK_RULE_ID);
  });

  it("classifies a relative draft target as inside the drafts directory", () => {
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
      allowed: false,
      decision: "ask",
      escalated: true,
      ruleId: BUILD_ASK_RULE_ID,
    });
  });

  it("classifies an absolute draft target as inside the drafts directory", () => {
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
      allowed: false,
      decision: "ask",
      ruleId: BUILD_ASK_RULE_ID,
    });
  });

  it("classifies a Write into the drafts directory and asks in build", () => {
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
      allowed: false,
      decision: "ask",
      ruleId: BUILD_ASK_RULE_ID,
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
    // 权限层对「草稿目录内」与「越界」一视同仁：都按 build 的 workspace 副作用询问。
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

  it("lets a project deny rule on Edit override the build ask", () => {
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

  it("ignores a retired project ask rule and still asks in build", () => {
    // 项目 `ask` 规则已不再被 checkPermission 读取（只有 deny / allow 生效）。
    // 这里验证退役的 ask 规则不会改变 build 自己的副作用询问。
    const decision = new PermissionService().checkPermission(draftContext(), editCapability, {
      version: 1,
      ask: [{ toolName: "Edit" }],
    });

    expect(decision).toMatchObject({
      allowed: false,
      decision: "ask",
      ruleId: BUILD_ASK_RULE_ID,
    });
  });
});

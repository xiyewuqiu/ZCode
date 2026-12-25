import { describe, expect, it } from "vitest";
import { PermissionService } from "../src/permission/service.js";
import { replyToChannelToolEntry } from "../src/tool/handlers/reply-to-channel.js";
const capability = {
  ...replyToChannelToolEntry.metadata,
  permission: replyToChannelToolEntry.permission,
};
const context = {
  toolName: "ReplyToChannel",
  input: { parts: [{ type: "mention", refId: "m1" }] },
  riskLevel: "medium" as const,
  mode: "build" as const,
};
describe("channel reply permission", () => {
  // 断言必须带 ruleId：只有 tool.channelReply.preapproved 能证明这次放行走的是
  // 「原会话已授权」的预批，而不是模式兜底。
  it.each(["build", "edit", "plan"] as const)("does not ask again in %s", (mode) => {
    expect(new PermissionService().checkPermission({ ...context, mode }, capability)).toMatchObject(
      {
        decision: "allow",
        ruleId: "tool.channelReply.preapproved",
        sideEffectScope: "network",
      },
    );
  });
  // yolo 的放行短路排在预批之前（e5a59f8e 恢复），结果同样是「不问」，
  // 但规则来源是全量放行；这里单独钉住，避免把两种放行混为一谈。
  it("does not ask again in yolo, via the full-access short circuit", () => {
    expect(
      new PermissionService().checkPermission({ ...context, mode: "yolo" }, capability),
    ).toMatchObject({
      decision: "allow",
      ruleId: "mode.fullAccess",
      sideEffectScope: "network",
    });
  });
  // 预批的范围仍然可断言：别的网络工具、以及没声明 permission 的同名能力都拿不到
  // tool.channelReply.preapproved。e5a59f8e 之后 build 对这些副作用工具恢复询问。
  it("does not extend the preapproval to other network tools or an undeclared capability", () => {
    const service = new PermissionService();
    expect(
      service.checkPermission({ ...context, toolName: "OtherSender" }, capability),
    ).toMatchObject({ decision: "ask", ruleId: "mode.build.sideEffect" });
    expect(service.checkPermission(context, { ...capability, permission: undefined })).toMatchObject(
      { decision: "ask", ruleId: "mode.build.sideEffect" },
    );
  });
  it("still yields to a project deny rule", () => {
    expect(
      new PermissionService().checkPermission(context, capability, {
        version: 1,
        deny: [{ toolName: "ReplyToChannel" }],
      }).decision,
    ).toBe("deny");
  });
  // 修复原因（2026-12-20）：项目 `ask` 规则在 checkPermission 里已不再被读取（只有 deny / allow 生效）。
  // 这里钉住「退役的 ask 规则不会把预批重新变成询问」。
  it("ignores a retired project ask rule", () => {
    expect(
      new PermissionService().checkPermission(context, capability, {
        version: 1,
        ask: [{ toolName: "ReplyToChannel" }],
      }),
    ).toMatchObject({ decision: "allow", ruleId: "tool.channelReply.preapproved" });
  });
});

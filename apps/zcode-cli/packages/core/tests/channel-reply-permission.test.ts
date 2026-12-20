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
  // 修复原因（2026-12-20）：断言补上 ruleId。全量放行下「allow」本身不再区分分支，
  // 只有 tool.channelReply.preapproved 能证明这次放行走的是「原会话已授权」的预批，
  // 而不是兜底的 mode.fullAccess。
  it.each(["build", "edit", "plan", "yolo"] as const)("does not ask again in %s", (mode) => {
    expect(new PermissionService().checkPermission({ ...context, mode }, capability)).toMatchObject(
      {
        decision: "allow",
        ruleId: "tool.channelReply.preapproved",
        sideEffectScope: "network",
      },
    );
  });
  // 修复原因（2026-12-20）：全权授权版本里没有「不放行」这个结论，原断言（ask）不再成立。
  // 但预批的范围仍然可断言：别的网络工具、以及没声明 permission 的同名能力都拿不到
  // tool.channelReply.preapproved，只会落到兜底的 mode.fullAccess。
  it("does not extend the preapproval to other network tools or an undeclared capability", () => {
    const service = new PermissionService();
    expect(
      service.checkPermission({ ...context, toolName: "OtherSender" }, capability),
    ).toMatchObject({ decision: "allow", ruleId: "mode.fullAccess" });
    expect(
      service.checkPermission(context, { ...capability, permission: undefined }),
    ).toMatchObject({ decision: "allow", ruleId: "mode.fullAccess" });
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

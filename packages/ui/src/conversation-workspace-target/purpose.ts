import type { WorkspacePurpose } from "@zcode/shared";
import { isRemoteWorkspaceTarget } from "@/lib/workspaceServiceResolver.js";

/** 远程无项目聊天只保留历史数据，不进入任何 UI 导航或恢复候选。 */
export function isRemoteConversationWorkspace(target: {
  workspacePurpose?: WorkspacePurpose;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  remoteTarget?: unknown;
  remoteHistoryId?: string;
  sourceServerId?: string;
  kind?: string;
}): boolean {
  // 与服务准入共用同一套远端标记，空白 session 不是凭据，只有历史标记也不能恢复到本机。
  return target.workspacePurpose === "conversation" &&
    (target.kind === "remote" || isRemoteWorkspaceTarget(target));
}

import { resolveWorkspaceKey } from "@zcode/shared";
import type {
  ConversationWorkspaceTab,
  ConversationWorkspaceTarget,
  ConversationWorkspaceTargetParams,
} from "@/conversation-workspace-target/contract.js";
import { isRemoteWorkspaceTarget } from "@/lib/workspaceServiceResolver.js";

/** 解析本地“在项目外工作”的目标，远程项目不提供该操作。 */
export async function resolveConversationWorkspaceTarget(
  params: ConversationWorkspaceTargetParams,
): Promise<ConversationWorkspaceTarget> {
  const active = {
    workspacePath: params.activeWorkspacePath ?? "",
    workspaceIdentity: params.activeWorkspaceIdentity ?? undefined,
    remoteSessionId: params.activeRemoteSessionId ?? undefined,
    remoteTarget: params.activeRemoteTarget,
    remoteHistoryId: params.activeRemoteHistoryId ?? undefined,
    sourceServerId: params.activeSourceServerId ?? undefined,
  };
  // 关闭或换绑后的旧回调可能已找不到原 tab。远端声明本身就禁止解除绑定，不能再转到本机。
  if (isRemoteWorkspaceTarget(active)) throw new Error("Remote projects require a project workspace");

  const key = resolveWorkspaceKey(active);
  const candidates = params.getTabs().filter(
    (tab): tab is ConversationWorkspaceTab => tab.kind === "workspace" && resolveWorkspaceKey(tab) === key,
  );
  // 未回填 identity 的离线 tab 也会投影成路径键；不让它遮蔽同路径本机，也不将它当成本机。
  const local = candidates.find((tab) => !isRemoteWorkspaceTarget(tab));
  if (!local && candidates.length) throw new Error("Remote projects require a project workspace");
  if (local?.workspacePurpose === "conversation") return { workspacePath: local.workspacePath };
  return { workspacePath: await params.resolveLocalConversationWorkspacePath() };
}

import { resolveWorkspaceKey, sameWorkspaceRoutePath } from "@zcode/shared";
import type { ConversationWorkspaceTab } from "@/conversation-workspace-target/contract.js";
import {
  effectiveFocusedPaneId,
  V4_PRIMARY_PANE_ID,
  type PaneLayoutSnapshot,
} from "@/v4/paneLayoutStore.js";
import { selectWorkbenchGroupPaneBinding, type WorkbenchGroup } from "@/v4/workbenchGroupStore.js";

export type WorkbenchNewTaskTarget = Omit<ConversationWorkspaceTab, "kind" | "workspacePurpose">;

function targetFromScope(scope: WorkbenchNewTaskTarget): WorkbenchNewTaskTarget {
  // 分屏焦点不一定属于外壳的活动 Host，连接、来源与执行目录只能从该 pane 自己的 scope 传递。
  const workspaceIdentity = scope.workspaceIdentity?.trim();
  const remoteSessionId = scope.remoteSessionId?.trim();
  const sourceServerId = scope.sourceServerId?.trim();
  const remoteHistoryId = scope.remoteHistoryId?.trim();
  return {
    workspacePath: scope.workspacePath,
    ...(scope.worktreeCwd?.trim() ? { worktreeCwd: scope.worktreeCwd } : {}),
    ...(scope.cwd?.trim() ? { cwd: scope.cwd } : {}),
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
    ...(sourceServerId ? { sourceServerId } : {}),
    ...(remoteHistoryId ? { remoteHistoryId } : {}),
    ...(scope.remoteTarget ? { remoteTarget: scope.remoteTarget } : {}),
  };
}

export function resolveWorkbenchNewTaskTarget({
  activeWorkspacePath,
  activeWorkspaceIdentity,
  activeRemoteSessionId,
  activeWorkspaceTab,
  activeGroup,
  paneLayout,
}: {
  activeWorkspacePath: string | null;
  activeWorkspaceIdentity?: string | null;
  activeRemoteSessionId?: string | null;
  /** 只能传按 activeTabId 取得的主 pane，不按目录遍历其它 tab。 */
  activeWorkspaceTab?: ConversationWorkspaceTab;
  activeGroup: WorkbenchGroup | null;
  paneLayout: PaneLayoutSnapshot;
}): WorkbenchNewTaskTarget | null {
  if (activeGroup) {
    const binding = selectWorkbenchGroupPaneBinding(activeGroup, activeGroup.focusedPaneId);
    if (binding) return targetFromScope(binding.workspaceScope);
  }

  const focusedPaneId = effectiveFocusedPaneId(paneLayout);
  if (focusedPaneId !== V4_PRIMARY_PANE_ID) {
    const binding = paneLayout.panes[focusedPaneId];
    if (binding) return targetFromScope(binding.workspaceScope);
  }

  if (!activeWorkspacePath?.trim()) return null;
  const primary = targetFromScope({
    workspacePath: activeWorkspacePath,
    workspaceIdentity: activeWorkspaceIdentity ?? undefined,
    remoteSessionId: activeRemoteSessionId ?? undefined,
  });
  // 主 pane 不在布局表中。只有该页签本身才能提供遗漏的连接信息，不能污染上面的独立分屏。
  const tab = activeWorkspaceTab;
  if (!tab || resolveWorkspaceKey(tab) !== resolveWorkspaceKey(primary) ||
    (primary.remoteSessionId && primary.remoteSessionId !== tab.remoteSessionId?.trim())) return primary;
  // 同一远端项目的主 pane 可能直接发布 worktree 路径，不能拿 tab 根目录覆盖它。
  if (!sameWorkspaceRoutePath(tab.workspacePath, primary.workspacePath)) {
    return primary.workspaceIdentity
      ? targetFromScope({ ...tab, ...primary, workspacePath: tab.workspacePath, worktreeCwd: primary.workspacePath })
      : primary;
  }
  return targetFromScope({ ...tab, ...primary });
}

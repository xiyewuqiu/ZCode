import { useCallback, useLayoutEffect, useRef } from "react";
import { sameWorkspaceRoutePath } from "@zcode/shared";
import type {
  ProjectSidebarProps,
  ProjectTree,
  IRemoteProjectService,
  ProjectTaskNavigation,
  ProjectTaskNavigationResult,
} from "@/project-sidebar/contract.js";
import { attachRemoteProjectWorkspace } from "@/project-sidebar/remote-navigation.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import { logger } from "@/logger.js";
import { toast } from "@/components/ui/toast.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import { onTaskNavigationCommitted } from "@/store/zcodeSessionStoreNavigation.js";
import { useTabStoreApi } from "@/store/TabStoreProvider.js";
import { useRemoteWorkspaceConnectionGate } from "@/project-sidebar/useRemoteWorkspaceConnectionGate.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { getWorkspaceKey } from "@/lib/workspaceKey.js";
import {
  captureProjectMembership,
  prepareNavigationTarget,
  useProjectWorkspaceNavigation,
} from "@/project-sidebar/useProjectWorkspaceNavigation.js";

/** 打开任务才绑定 workspace；列表 mutation 不借导航创建 scope。 */
export function useProjectTaskNavigation(
  props: ProjectSidebarProps,
  tree: ProjectTree,
  remoteService?: IRemoteProjectService,
): ProjectTaskNavigation {
  const tabStore = useTabStoreApi();
  const platform = useOptionalPlatform();
  const beginNavigation = useProjectWorkspaceNavigation(tabStore);
  const waitForConnection = useRemoteWorkspaceConnectionGate(props.reconnectingRemoteWorkspaceKeys);
  const latest = useRef({ props, tree, remoteService, platform });
  useLayoutEffect(() => {
    latest.current = { props, tree, remoteService, platform };
  });
  return useCallback<ProjectTaskNavigation>(
    async (path, taskId, identity, remoteSessionId, unreadAt, options) => {
      const cancelled: ProjectTaskNavigationResult = {
        status: "unavailable",
        reason: "project.navigation-cancelled",
      };
      if (options?.signal?.aborted) return cancelled;
      const { props, tree, remoteService, platform } = latest.current;
      const workspaceKey = getWorkspaceKey(path, identity);
      const findTask = (current: ProjectTree) => current.tasks.find(
        (item) => item.taskId === taskId &&
          getWorkspaceKey(item.workspacePath, item.workspaceIdentity) === workspaceKey,
      );
      const task = findTask(tree);
      const intent = beginNavigation();
      if (!task && platform?.prepareProjectWorkspace)
        return { status: "unavailable", reason: "project.task-not-found" };
      const isLatest = () => {
        if (options?.signal?.aborted || !intent.isLatest()) return false;
        if (!task) return true;
        const current = findTask(latest.current.tree);
        return current?.hostId === task.hostId && current.projectId === task.projectId &&
          current.workspacePath === task.workspacePath && current.cwd === task.cwd;
      };
      const isCurrent = () => isLatest() && intent.isCurrent();
      let selecting = false;
      try {
        if (platform?.prepareProjectWorkspace && task) {
          const membership = task.hostId === "local" ? undefined
            : await captureProjectMembership(remoteService, task.hostId);
          if (!isCurrent()) return cancelled;
          if (membership && latest.current.props.reconnectingRemoteWorkspaceKeys.includes(workspaceKey)) {
            // 已在恢复的项目由 Root 接回 owner；不能用断连中的旧 session 提前准入。
            await waitForConnection(workspaceKey);
            if (!isCurrent()) return cancelled;
            await membership.check(task.projectId);
            if (!isCurrent()) return cancelled;
          }
          const prepared = await prepareNavigationTarget(
            platform, { hostId: task.hostId, task: { taskId, workspaceKey } },
            task.projectId, membership, isCurrent,
          );
          if (!prepared || !isCurrent()) return cancelled;
          const { target, remoteOptions } = prepared;
          // worktree 的执行目录与绑定目录分别复核，不能把 cwd 当成 tab 路径或身份。
          if (
            getWorkspaceKey(target.workspacePath, target.workspaceIdentity) !== workspaceKey ||
            !sameWorkspaceRoutePath(target.workspacePath, task.workspacePath) ||
            !sameWorkspaceRoutePath(target.cwd ?? target.workspacePath, task.cwd ?? task.workspacePath)
          ) throw new Error("project.task-directory-mismatch");
          path = target.workspacePath;
          identity = target.workspaceIdentity?.trim() || undefined;
          remoteSessionId = target.remote?.remoteSessionId;
          // 只补齐已准入的标签。激活、分屏和未读 CAS 仍走原来的 onSelectTask。
          if (remoteOptions) tabStore.getState().ensureWorkspaceTab(path, remoteOptions());
        } else if (identity && task && remoteService) {
          // 只有旧平台可走兼容分支。按初始成员绑定，不能把桥的拒绝当作能力缺失。
          const directory = await remoteService.readDirectory();
          if (!isCurrent()) return cancelled;
          const host = directory.hosts.find((item) => item.id === task.hostId);
          if (host) {
            const workspaceIdentity = identity;
            remoteSessionId = await attachRemoteProjectWorkspace({
              hostId: task.hostId,
              workspacePath: path,
              workspaceIdentity,
              expectedMembershipId: host.membershipId,
              remoteService,
              isCurrent,
              findSession: (key) =>
                Object.values(useRemoteWorkspaceSessionStore.getState().sessionsById).find(
                  (session) => session.workspaceIdentity === key,
                ),
              waitForPendingConnection: waitForConnection,
              connect: props.onConnectRemote,
              bind: (sessionId, workspacePath, guard) =>
                props.onSelectRemoteProject(sessionId, workspacePath, undefined, workspaceIdentity, guard),
              cancel: props.onCancelRemoteProject,
            });
            // 兼容绑定自己会切换 tab，返回时只能继续选择刚绑定的目标。
            const state = tabStore.getState();
            if (!isLatest() || getWorkspaceKey(state.activeWorkspacePath ?? "", state.activeWorkspaceIdentity) !== workspaceKey)
              return cancelled;
          }
        }
        if (!isLatest()) return cancelled;
        // 投递事件不能冒充实际打开，旧缓存 activeTaskId 也不能替代本次提交。
        let committed = false;
        const subscription = onTaskNavigationCommitted((target) => {
          committed = target.taskId === taskId &&
            getWorkspaceKey(target.workspacePath, target.workspaceIdentity) === workspaceKey;
        });
        try {
          selecting = true;
          await props.onSelectTask(path, taskId, identity, remoteSessionId, unreadAt);
          if (!isLatest()) return cancelled;
          const state = tabStore.getState();
          return committed && getWorkspaceKey(state.activeWorkspacePath ?? "", state.activeWorkspaceIdentity) === workspaceKey &&
            useZCodeSessionStore.getState().getWorkspaceState(path, identity).activeTaskId === taskId
            ? { status: "opened" }
            : { status: "unavailable", reason: "project.navigation-rejected" };
        } finally {
          subscription.dispose();
        }
      } catch (error) {
        // 多次点击共享失败时，已被取代的请求不能弹错，更不能释放当前用户还在使用的连接。
        if (!isLatest() || (!selecting && !intent.isCurrent()) ||
          (error instanceof Error && error.message === "project.navigation-cancelled")) return cancelled;
        logger.error("[project-sidebar] 打开任务失败", error);
        toast(String(error));
        return {
          status: "unavailable",
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    },
    [beginNavigation, tabStore, waitForConnection],
  );
}

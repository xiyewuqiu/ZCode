import { useCallback, useLayoutEffect, useRef } from "react";
import {
  remoteHostIdFromWorkspaceIdentity,
  sameWorkspaceRoutePath,
  type HostPreparedProjectWorkspace,
  type IPlatformService,
  type ProjectWorkspaceNavigationRequest,
} from "@zcode/shared";
import type { IRemoteProjectService } from "@/project-sidebar/contract.js";
import { sameRemoteRoute } from "@/lib/workspaceServiceResolver.js";
import {
  bindRemoteWorkspaceIdentity,
  bindRemoteWorkspacePath,
  clearRemoteWorkspaceConnectionState,
  getRemoteWorkspaceSession,
  useRemoteWorkspaceSessionStore,
} from "@/store/remoteWorkspaceSessionStore.js";
import type { TabStore, WorkspaceTabOptions } from "@/store/tabStore.js";
import { useZCodeSessionStore } from "@/store/zcodeSessionStore.js";
import { onTaskNavigationCommitted } from "@/store/zcodeSessionStoreNavigation.js";

// 两个入口各自计数会让先返回的旧请求改变焦点，反而取消新点击。只按窗口持有最新意图，
// 不缓存项目或连接事实。导航自身提交后仍可用 isLatest 验收目标，不再要求原 tab 活跃。
const latestIntent = new WeakMap<TabStore, object>();

export function useProjectWorkspaceNavigation(store: TabStore) {
  const pending = useRef<{ focusChanged: boolean } | null>(null);
  useLayoutEffect(() => {
    const invalidateFocus = () => {
      if (pending.current) pending.current.focusChanged = true;
    };
    const navigation = onTaskNavigationCommitted(invalidateFocus);
    const unsubscribe = store.subscribe((state, previous) => {
      if (state.activeTabId !== previous.activeTabId) invalidateFocus();
    });
    return () => {
      unsubscribe();
      navigation.dispose();
      pending.current = null;
    };
  }, [store]);

  return useCallback(() => {
    const intent = { focusChanged: false };
    pending.current = intent;
    latestIntent.set(store, intent);
    const origin = store.getState();
    const readFocus = () => origin.activeWorkspacePath
      ? useZCodeSessionStore.getState().getWorkspaceState(
          origin.activeWorkspacePath, origin.activeWorkspaceIdentity ?? undefined,
        )
      : undefined;
    const focus = readFocus();
    const isLatest = () => pending.current === intent && latestIntent.get(store) === intent;
    const isCurrent = () => {
      const current = store.getState();
      const now = readFocus();
      return isLatest() && !intent.focusChanged && current.activeTabId === origin.activeTabId &&
        current.activeWorkspacePath === origin.activeWorkspacePath &&
        current.activeWorkspaceIdentity === origin.activeWorkspaceIdentity &&
        now?.activeTaskId === focus?.activeTaskId && now?.draftFocusVersion === focus?.draftFocusVersion;
    };
    return { isLatest, isCurrent };
  }, [store]);
}

/** 只固定点击时的成员和入口，不能让等待连接、读取归属或交付端口跨越移除再加入。 */
export async function captureProjectMembership(
  service: IRemoteProjectService | undefined,
  hostId: string,
  expectedMembershipId?: string,
) {
  if (!service) throw new Error("remote-project.service-unavailable");
  const directory = await service.readDirectory();
  const host = directory.hosts.find((item) => item.id === hostId);
  if (!host || (expectedMembershipId && host.membershipId !== expectedMembershipId))
    throw new Error("remote-project.host-removed");
  const entries = directory.entries.filter((entry) => entry.hostId === hostId);
  return {
    membershipId: host.membershipId,
    async check(projectId: string | null) {
      const current = await service.readDirectory();
      if (!current.hosts.some((item) => item.id === hostId && item.membershipId === host.membershipId))
        throw new Error("remote-project.host-removed");
      if (projectId && !current.entries.some((item) =>
        item.hostId === hostId && item.projectId === projectId &&
        entries.some((entry) => entry.id === item.id && entry.projectId === projectId),
      )) throw new Error("project.navigation-stale");
    },
  };
}

/** Host 已经 bind；这里只接收 ready 后登记的端口，不申请第二次连接或释放共享会话。 */
export async function prepareNavigationTarget(
  platform: IPlatformService,
  request: ProjectWorkspaceNavigationRequest,
  projectId: string | null,
  membership: Awaited<ReturnType<typeof captureProjectMembership>> | undefined,
  isCurrent: () => boolean,
) {
  if (!platform.prepareProjectWorkspace) throw new Error("project.service-unavailable");
  const target = await platform.prepareProjectWorkspace(request);
  if (!isCurrent()) return;
  if (target.hostId !== (request.hostId ?? "local") || target.projectId !== projectId)
    throw new Error("project.navigation-stale");
  const remote = target.remote;
  if (target.hostId === "local") {
    if (remote || target.workspaceIdentity?.trim()) throw new Error("project.workspace-identity-mismatch");
    return { target, remoteOptions: undefined };
  }
  if (!membership || !remote) throw new Error("project.remote-navigation-unavailable");
  const session = getRemoteWorkspaceSession(remote.remoteSessionId);
  await membership.check(projectId);
  if (!isCurrent()) return;
  // 最后一次异步检查也可能跨过换代。推迟到调用者同步写 tab 前再核验同一个登记对象。
  return { target, remoteOptions: () => projectAttachmentOptions(target, remote, session) };
}

function projectAttachmentOptions(
  target: HostPreparedProjectWorkspace,
  remote: NonNullable<HostPreparedProjectWorkspace["remote"]>,
  session: ReturnType<typeof getRemoteWorkspaceSession>,
): WorkspaceTabOptions {
  const identity = target.workspaceIdentity?.trim();
  const id = remote.remoteSessionId;
  const state = useRemoteWorkspaceSessionStore.getState();
  const owner = identity && state.sessionIdByWorkspaceIdentity[identity];
  if (
    !identity || remoteHostIdFromWorkspaceIdentity(identity) !== target.hostId ||
    !session || state.sessionsById[id] !== session || session.sessionId !== id ||
    session.workspaceIdentity?.trim() !== identity || remote.workspaceIdentity?.trim() !== identity ||
    !session.workspacePath || !sameWorkspaceRoutePath(session.workspacePath, target.workspacePath) ||
    !remote.workspacePath || !sameWorkspaceRoutePath(remote.workspacePath, target.workspacePath) ||
    session.sourceServerId !== remote.sourceServerId || !sameRemoteRoute(session.target, remote.target) ||
    (owner && owner !== id) || state.connectionOverlayByWorkspaceKey[identity] === "reconnecting"
  ) throw new Error("project.remote-navigation-unavailable");
  // 端口注册只填 sessionsById，业务路由按身份索引查找；路径索引仅为兼容投影，不参与选连接。
  bindRemoteWorkspaceIdentity(identity, id);
  bindRemoteWorkspacePath(target.workspacePath, id);
  clearRemoteWorkspaceConnectionState(identity);
  return {
    remoteSessionId: id,
    remoteTarget: remote.target,
    workspaceIdentity: identity,
    workspacePurpose: remote.workspacePurpose ?? (target.projectId ? "project" : "conversation"),
  };
}

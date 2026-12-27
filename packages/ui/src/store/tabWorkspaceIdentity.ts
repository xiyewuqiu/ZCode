import {
  parseRemoteWorkspaceIdentity,
  resolveWorkspaceKey,
  sameWorkspaceRoutePath,
  type RemoteTarget,
} from "@zcode/shared";
import {
  isRemoteWorkspaceTarget,
  sameRemoteRoute,
  workspaceIdentityForRemoteTarget,
} from "@/lib/workspaceServiceResolver.js";

interface WorkspaceTabIdentityLike {
  workspacePath: string;
  remoteSessionId?: string;
  workspaceIdentity?: string;
  remoteTarget?: RemoteTarget;
  remoteHistoryId?: string;
  sourceServerId?: string;
}

type WorkspaceTabMatchOptions = Omit<WorkspaceTabIdentityLike, "workspacePath"> & {
  previousWorkspaceIdentity?: string;
};

// 关闭与历史恢复必须指向同一身份。仅有 sessionId/历史标记不能把裸路径当作远端清理授权。
export function remoteWorkspaceTabKey(tab: WorkspaceTabIdentityLike): string | undefined {
  return tab.workspaceIdentity?.trim() ||
    workspaceIdentityForRemoteTarget(tab.workspacePath, tab.sourceServerId, tab.remoteTarget);
}

export function isSameWorkspaceTab(
  tab: WorkspaceTabIdentityLike,
  workspacePath: string,
  options?: WorkspaceTabMatchOptions,
): boolean {
  if (!sameWorkspaceRoutePath(tab.workspacePath, workspacePath)) return false;

  const identity = options?.workspaceIdentity?.trim();
  const tabIdentity = tab.workspaceIdentity?.trim();
  const source = options?.sourceServerId?.trim() || (identity && parseRemoteWorkspaceIdentity(identity)?.sourceServerId);
  const tabSource = tab.sourceServerId?.trim() || (tabIdentity && parseRemoteWorkspaceIdentity(tabIdentity)?.sourceServerId);
  // Host 的旧线路提示只用于同一项目 rekey，不能把已经确认的另一 Source 当作旧线路。
  if (source && tabSource && source !== tabSource) return false;
  if (identity) {
    // 同身份换代不另开 tab；当前可用的 session 由 Registry 校验，不由 tab 裁决。
    return Boolean(tabIdentity && (tabIdentity === identity || tabIdentity === options?.previousWorkspaceIdentity?.trim()));
  }
  const sessionId = options?.remoteSessionId?.trim();
  if (sessionId) {
    // 缺少项目身份时，不能用旧 id 覆盖同路径但线路不同的标签。
    return tab.remoteSessionId?.trim() === sessionId &&
      (!options?.remoteTarget || !tab.remoteTarget || sameRemoteRoute(tab.remoteTarget, options.remoteTarget));
  }
  if (source) return tabSource === source;

  const historyId = options?.remoteHistoryId?.trim();
  if (historyId) return tab.remoteHistoryId?.trim() === historyId &&
    (!options?.remoteTarget || sameRemoteRoute(tab.remoteTarget, options.remoteTarget));
  // 线路不能认领已有 Source 的 tab；只有双方均为旧线路时才比较实际端点。
  if (options?.remoteTarget) return !tabIdentity && !tabSource && sameRemoteRoute(tab.remoteTarget, options.remoteTarget);
  // 路径归一只用于核对目录；本机去重与 store、请求关联共用原始 workspaceKey。
  return !isRemoteWorkspaceTarget(tab) && resolveWorkspaceKey(tab) === workspacePath;
}

import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import {
  resolveRemoteBinding,
  type WorkspaceServiceResolverState,
  type WorkspaceServiceTarget,
} from "@/lib/workspaceServiceResolver.js";

export type WorkspaceHookScope = Pick<
  WorkspaceServiceTarget,
  "sourceServerId" | "remoteHistoryId" | "worktreeCwd" | "cwd"
>;

interface WorkspaceHookTarget extends WorkspaceHookScope {
  workspacePath: string | null | undefined;
  preferredRemoteSessionId?: string | null;
  remoteSessionId?: string | null;
  workspaceIdentity?: string | null;
  remoteTarget?: unknown;
}

/** 只转换调用方的 scope；活动 tab 即使路径相同也不能为本机 pane 补出远端身份。 */
export function workspaceServiceTargetForHook(params: WorkspaceHookTarget): Partial<WorkspaceServiceTarget> {
  return {
    // 未传路径的身份/连接查询只允许读取该 attachment 登记的目录；显式空串仍由 resolver 拒绝。
    workspacePath: params.workspacePath ?? undefined,
    // 任务 cwd 不是 worktree 声明，优先级和原始路径只由共享 resolver 处理。
    worktreeCwd: params.worktreeCwd,
    cwd: params.cwd,
    workspaceIdentity: params.workspaceIdentity?.trim() || undefined,
    remoteSessionId: params.preferredRemoteSessionId?.trim() || params.remoteSessionId?.trim() || undefined,
    remoteTarget: params.remoteTarget,
    sourceServerId: params.sourceServerId?.trim() || undefined,
    remoteHistoryId: params.remoteHistoryId?.trim() || undefined,
  };
}

export function resolveRemoteWorkspaceSessionIdForTarget<TServices>(
  params: WorkspaceHookTarget & {
    state: WorkspaceServiceResolverState<TServices>;
    /** 兼容旧调用签名；活动页签不是连接凭据。 */
    activeTab?: WorkspaceServiceTarget | null;
  },
): string | null {
  return resolveRemoteBinding(workspaceServiceTargetForHook(params), params.state)?.remoteSessionId ?? null;
}

export function useResolvedRemoteWorkspaceSessionId(
  workspacePath: string | null | undefined,
  preferredRemoteSessionId?: string | null,
  workspaceIdentity?: string | null,
  remoteTarget?: unknown,
  scope?: WorkspaceHookScope,
): string | null {
  return useRemoteWorkspaceSessionStore((state) =>
    resolveRemoteWorkspaceSessionIdForTarget({
      ...scope,
      workspacePath,
      preferredRemoteSessionId,
      workspaceIdentity,
      remoteTarget,
      state,
    }),
  );
}

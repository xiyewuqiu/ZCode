import { isRemoteWorkspaceIdentity } from "@zcode/shared";
import type { RemoteTarget } from "@zcode/shared";
import { isRemoteSessionResidentTakeoverTarget } from "@/remote-connection-flow/contract.js";

export type SessionResidentRole = "owner" | "readonly" | "unavailable";
export type SessionResidentNoticeState =
  | "checking"
  | "readonly"
  | "taking-over"
  | "failed"
  | "reconnecting"
  | "disconnected"
  | "unavailable";
export type SessionResidentAccessState = "owner" | SessionResidentNoticeState;

export interface SessionResidentProjectionView {
  readonly sessionId: string | null;
  readonly status: "idle" | "connecting" | "live" | "error" | "closed";
  readonly projectionReady: boolean;
  readonly lifecycleState?: string | null;
  readonly backgroundWorks?: readonly { readonly status: string }[];
}

export interface SessionResidentAccessPolicyInput {
  /** 真正由 Host service 查询得到的角色；null 表示查询尚未完成。 */
  readonly role: SessionResidentRole | null;
  /** 只表示当前 attachment 的本地过渡，不是会话事实。 */
  readonly transition?: SessionResidentNoticeState;
  readonly ownerBusy?: boolean;
  readonly isDesktop: boolean;
  readonly workspacePath: string;
  readonly workspaceIdentity?: string | null;
  readonly remoteSessionId?: string | null;
  readonly remoteTarget?: RemoteTarget | null;
  readonly selectionSideChat?: boolean;
  readonly workspaceReadOnly?: boolean;
  readonly worktreeAvailable?: boolean;
  readonly sessionId: string | null;
  readonly readonlyLeaseActive: boolean;
  readonly projection: SessionResidentProjectionView | null;
}

export interface SessionResidentAccessView {
  /** 没有真实会话时不渲染驻留提示，draft 仍由普通 composer 处理。 */
  readonly visible: boolean;
  readonly state: SessionResidentAccessState;
  readonly ownerBusy: boolean;
  readonly canWrite: boolean;
  /** 只表示产品上可展示接管入口；实际点击仍须由服务再次校验当前 attachment。 */
  readonly canTakeover: boolean;
  readonly backgroundRunning: boolean;
}

function isCurrentProjection(
  sessionId: string | null,
  projection: SessionResidentProjectionView | null,
): boolean {
  return Boolean(
    sessionId &&
      projection?.sessionId === sessionId &&
      projection.status === "live" &&
      projection.projectionReady &&
      projection.lifecycleState !== "stopping" &&
      projection.lifecycleState !== "faulted",
  );
}

function resolveNoticeState(
  role: SessionResidentRole | null,
  transition: SessionResidentNoticeState | undefined,
): SessionResidentAccessState {
  // Host 已确认 owner 时优先收紧 UI，迟到的本地过渡状态不能重新显示接管入口。
  if (role === "owner") return "owner";
  if (transition) return transition;
  if (role === "readonly") return "readonly";
  if (role === "unavailable") return "unavailable";
  return "checking";
}

/**
 * 只把 Host 已确认的角色投影成产品门禁；本函数不保存权限，也不发起 acquire/takeover。
 * 远端排除规则统一复用 remote-connection-flow 的边界合同，避免本机接管入口误出现在远端页。
 */
export function resolveSessionResidentAccessView(
  input: SessionResidentAccessPolicyInput,
): SessionResidentAccessView {
  const visible = input.sessionId !== null;
  const state = resolveNoticeState(input.role, input.transition);
  const currentProjection = isCurrentProjection(input.sessionId, input.projection);
  const remoteTarget = isRemoteSessionResidentTakeoverTarget({
    remoteSessionId: input.remoteSessionId,
    remoteTarget: input.remoteTarget,
    workspaceIdentity: input.workspaceIdentity,
  });
  const canWrite =
    visible &&
    state === "owner" &&
    currentProjection &&
    input.workspaceReadOnly !== true &&
    input.worktreeAvailable !== false;
  const canTakeover =
    visible &&
    (state === "readonly" || state === "failed") &&
    input.isDesktop &&
    !remoteTarget &&
    !input.selectionSideChat &&
    input.workspaceReadOnly !== true &&
    input.worktreeAvailable !== false &&
    input.readonlyLeaseActive &&
    currentProjection;
  const backgroundRunning =
    (state === "readonly" || state === "failed") &&
    currentProjection &&
    Boolean(input.projection?.backgroundWorks?.some((work) => work.status === "running"));

  return {
    visible,
    state,
    ownerBusy: input.ownerBusy === true,
    canWrite,
    canTakeover,
    backgroundRunning,
  };
}

/** 本机桌面连续会话才允许接管；身份字符串只用于远端排除，不改变文件操作路径。 */
export function isLocalSessionResidentTarget(input: {
  isDesktop: boolean;
  workspaceIdentity?: string | null;
  remoteSessionId?: string | null;
  remoteTarget?: RemoteTarget | null;
}): boolean {
  const identity = input.workspaceIdentity?.trim();
  return (
    input.isDesktop &&
    !input.remoteSessionId?.trim() &&
    !input.remoteTarget &&
    !(identity && isRemoteWorkspaceIdentity(identity))
  );
}

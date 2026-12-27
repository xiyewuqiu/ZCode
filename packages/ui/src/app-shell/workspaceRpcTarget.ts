interface AppWorkspaceRpcTarget {
  workspaceIdentity?: string;
  remoteSessionId?: string;
  remoteTarget?: unknown;
}

function normalizeOptionalString(value?: string | null): string | undefined {
  const normalized = value?.trim();
  return normalized ? normalized : undefined;
}

export function resolveAppWorkspaceRpcTarget({
  activeTarget,
  explicitWorkspaceIdentity,
  explicitRemoteSessionId,
}: {
  activeTarget: AppWorkspaceRpcTarget;
  explicitWorkspaceIdentity?: string;
  explicitRemoteSessionId?: string;
}): AppWorkspaceRpcTarget {
  const identity = normalizeOptionalString(explicitWorkspaceIdentity);
  const sessionId = normalizeOptionalString(explicitRemoteSessionId);
  const activeIdentity = normalizeOptionalString(activeTarget.workspaceIdentity);
  const activeSessionId = normalizeOptionalString(activeTarget.remoteSessionId);
  // 只有调用方明确给出身份或连接代，活动 tab 才能补全缺失字段；纯路径 scope
  // 即使恰好和远端同路径，也必须继续走窗口 base services，不能借活动远端。
  const hasExplicitRoute = Boolean(identity || sessionId);
  // 焦点切换期间外壳与活动 tab 可短暂指向同路径的不同设备。两个坐标都存在时
  // 必须同时一致，不能只因 identity 一致就吞掉调用方传入的另一条 session。
  const matches = hasExplicitRoute &&
    (!identity || activeIdentity === identity) &&
    (!sessionId || activeSessionId === sessionId);
  // sessionId 本身是连接代凭据；没有调用方 identity 时不把活动 tab 的 identity/线路
  // 拼进来，避免旧 tab 的残留身份把当前 session 误投到另一 Source。
  const mayBorrowActiveTarget = Boolean(identity) && matches;
  return {
    workspaceIdentity: identity ?? undefined,
    remoteSessionId: sessionId ?? (mayBorrowActiveTarget ? activeSessionId : undefined),
    remoteTarget: mayBorrowActiveTarget ? activeTarget.remoteTarget : undefined,
  };
}

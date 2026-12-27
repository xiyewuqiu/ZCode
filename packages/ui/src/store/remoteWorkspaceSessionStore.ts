import { create } from "zustand";
import { workspaceRoutePathKey, type RemoteTarget, type WorkspacePurpose } from "@zcode/shared";
import type { IServiceAccessor } from "@zcode/services";
import { remoteAgentServiceGeneration } from "@/lib/remoteAgentServiceGeneration.js";
import { createRemoteWorkspaceDisconnectedError } from "@/lib/remoteWorkspaceServiceError.js";
import { isRemoteWorkspaceTarget, resolveRemoteBinding, type WorkspaceServiceTarget } from "@/lib/workspaceServiceResolver.js";

export interface RemoteWorkspaceSession {
  sessionId: string;
  sourceServerId?: string;
  workspacePath?: string;
  workspaceIdentity?: string;
  workspacePurpose?: WorkspacePurpose;
  /** Desktop bind 返回的旧 route tab rekey 提示；不参与 remote session 路由。 */
  previousWorkspaceIdentity?: string;
  target?: RemoteTarget;
  services: IServiceAccessor;
  dispose?: (reason?: Error) => void;
}

export type RemoteWorkspaceConnectionOverlay = "disconnected" | "reconnecting";

interface RemoteWorkspaceSessionState {
  baseServices: IServiceAccessor | null;
  sessionsById: Record<string, RemoteWorkspaceSession>;
  /** 旧 tab 生命周期的兼容投影；不能用于选择 attachment。 */
  sessionIdByWorkspacePath: Record<string, string>;
  /** 项目身份绑定当前连接代；项目根与任务执行目录可以不同。 */
  sessionIdByWorkspaceIdentity: Record<string, string>;
  connectionOverlayByWorkspaceKey: Record<string, RemoteWorkspaceConnectionOverlay>;
  registerBaseServices: (services: IServiceAccessor) => void;
  registerSession: (session: RemoteWorkspaceSession) => void;
  unregisterSession: (sessionId: string) => void;
  bindWorkspacePath: (workspacePath: string, sessionId: string) => void;
  unbindWorkspacePath: (workspacePath: string, expectedSessionId?: string) => void;
  bindWorkspaceIdentity: (workspaceIdentity: string, sessionId: string) => void;
  unbindWorkspaceIdentity: (workspaceIdentity: string, expectedSessionId?: string) => void;
  setConnectionOverlay: (workspaceKey: string, state: RemoteWorkspaceConnectionOverlay) => void;
  clearConnectionOverlay: (workspaceKey: string) => void;
}

export const useRemoteWorkspaceSessionStore = create<RemoteWorkspaceSessionState>()((set) => ({
  baseServices: null,
  sessionsById: {},
  sessionIdByWorkspacePath: {},
  sessionIdByWorkspaceIdentity: {},
  connectionOverlayByWorkspaceKey: {},
  registerBaseServices: (services) =>
    set({
      baseServices: services,
    }),
  registerSession: (session) =>
    set((state) => ({
      sessionsById: {
        ...state.sessionsById,
        [session.sessionId]: session,
      },
    })),
  unregisterSession: (sessionId) =>
    set((state) => {
      const nextSessionsById = { ...state.sessionsById };
      delete nextSessionsById[sessionId];

      const nextSessionIdByWorkspacePath = Object.fromEntries(
        Object.entries(state.sessionIdByWorkspacePath).filter(
          ([, currentSessionId]) => currentSessionId !== sessionId,
        ),
      );

      const nextSessionIdByWorkspaceIdentity = Object.fromEntries(
        Object.entries(state.sessionIdByWorkspaceIdentity).filter(
          ([, currentSessionId]) => currentSessionId !== sessionId,
        ),
      );

      return {
        sessionsById: nextSessionsById,
        sessionIdByWorkspacePath: nextSessionIdByWorkspacePath,
        sessionIdByWorkspaceIdentity: nextSessionIdByWorkspaceIdentity,
      };
    }),
  bindWorkspacePath: (path, sessionId) =>
    set((state) => {
      const key = workspaceRoutePathKey(path);
      if (!key.trim() || state.sessionIdByWorkspacePath[key] === sessionId) return state;
      return { sessionIdByWorkspacePath: { ...state.sessionIdByWorkspacePath, [key]: sessionId } };
    }),
  unbindWorkspacePath: (path, expectedSessionId) =>
    set((state) => {
      const workspacePath = workspaceRoutePathKey(path);
      const owner = state.sessionIdByWorkspacePath[workspacePath];
      // 旧 tab 的 cleanup 可晚于新绑定，不能删除同路径另一设备或重连后的 owner。
      if (!owner || (expectedSessionId && expectedSessionId !== owner)) {
        return state;
      }

      const nextSessionIdByWorkspacePath = {
        ...state.sessionIdByWorkspacePath,
      };
      delete nextSessionIdByWorkspacePath[workspacePath];

      return {
        ...state,
        sessionIdByWorkspacePath: nextSessionIdByWorkspacePath,
      };
    }),
  bindWorkspaceIdentity: (identity, sessionId) =>
    set((state) => {
      const key = identity.trim();
      if (!key || state.sessionIdByWorkspaceIdentity[key] === sessionId) return state;
      // 激活旧 tab 的 effect 可能晚于重连。已注销的 session 不能覆盖新 owner。
      const session = state.sessionsById[sessionId];
      if (!session || session.sessionId !== sessionId) return state;
      const attachedIdentity = session.workspaceIdentity?.trim();
      if (attachedIdentity && attachedIdentity !== key) return state;
      return { sessionIdByWorkspaceIdentity: { ...state.sessionIdByWorkspaceIdentity, [key]: sessionId } };
    }),
  unbindWorkspaceIdentity: (identity, expectedSessionId) =>
    set((state) => {
      const workspaceIdentity = identity.trim();
      const owner = state.sessionIdByWorkspaceIdentity[workspaceIdentity];
      if (!owner || (expectedSessionId && expectedSessionId !== owner)) {
        return state;
      }

      const nextSessionIdByWorkspaceIdentity = {
        ...state.sessionIdByWorkspaceIdentity,
      };
      delete nextSessionIdByWorkspaceIdentity[workspaceIdentity];

      return {
        ...state,
        sessionIdByWorkspaceIdentity: nextSessionIdByWorkspaceIdentity,
      };
    }),
  setConnectionOverlay: (workspaceKey, overlay) =>
    set((state) => ({
      connectionOverlayByWorkspaceKey: {
        ...state.connectionOverlayByWorkspaceKey,
        [workspaceKey]: overlay,
      },
    })),
  clearConnectionOverlay: (workspaceKey) =>
    set((state) => {
      if (!(workspaceKey in state.connectionOverlayByWorkspaceKey)) {
        return state;
      }
      const next = { ...state.connectionOverlayByWorkspaceKey };
      delete next[workspaceKey];
      return { connectionOverlayByWorkspaceKey: next };
    }),
}));

export function registerRemoteWorkspaceSession(session: RemoteWorkspaceSession): void {
  // 同一 remoteSessionId 的 proxy 可连续换代，而不同 React consumer 的 effect
  // 提交顺序不可靠。session 注册是权威换代顺序，先在共享 generation 模块预分配
  // 单调代际，避免迟到的中间 proxy 把 transport 从最新代切回去。
  // Web/测试降级 accessor 可能暂未提供 agent transport；真正可订阅时 registry 仍会
  // 按首次观察分配 generation，不能为了预注册破坏这种兼容形态。
  if (session.services.zcodeAgentService) {
    remoteAgentServiceGeneration(session.services.zcodeAgentService);
  }
  const previousSession = useRemoteWorkspaceSessionStore.getState().sessionsById[session.sessionId];
  if (previousSession && previousSession !== session) {
    // 同一 remoteSessionId 的 attachment 换代时，旧 MessagePort 仍可能有挂起 RPC。
    // 先终结旧 transport，确保 provider sync 的 in-flight Promise 不会跨代永久悬置。
    previousSession.dispose?.(createRemoteWorkspaceDisconnectedError());
  }
  useRemoteWorkspaceSessionStore.getState().registerSession(session);
}

export function registerBaseWorkspaceServices(services: IServiceAccessor): void {
  useRemoteWorkspaceSessionStore.getState().registerBaseServices(services);
}

export function unregisterRemoteWorkspaceSession(sessionId: string): void {
  const session = useRemoteWorkspaceSessionStore.getState().sessionsById[sessionId];
  useRemoteWorkspaceSessionStore.getState().unregisterSession(sessionId);
  // 同步可能发生在 workspace bind 之前，无法仅靠索引清理 in-flight。
  // 注入的 disposer 直接终结 attachment，使 ChannelClient 将挂起 RPC fail-closed。
  session?.dispose?.(createRemoteWorkspaceDisconnectedError());
}

export function bindRemoteWorkspacePath(workspacePath: string, sessionId: string): void {
  useRemoteWorkspaceSessionStore.getState().bindWorkspacePath(workspacePath, sessionId);
}

export function unbindRemoteWorkspacePath(workspacePath: string, expectedSessionId?: string): void {
  useRemoteWorkspaceSessionStore.getState().unbindWorkspacePath(workspacePath, expectedSessionId);
}

export function bindRemoteWorkspaceIdentity(workspaceIdentity: string, sessionId: string): void {
  useRemoteWorkspaceSessionStore.getState().bindWorkspaceIdentity(workspaceIdentity, sessionId);
}

export function unbindRemoteWorkspaceIdentity(workspaceIdentity: string, expectedSessionId?: string): void {
  useRemoteWorkspaceSessionStore.getState().unbindWorkspaceIdentity(workspaceIdentity, expectedSessionId);
}

export function setRemoteWorkspaceConnectionState(
  workspaceKey: string,
  state: RemoteWorkspaceConnectionOverlay,
): void {
  useRemoteWorkspaceSessionStore.getState().setConnectionOverlay(workspaceKey, state);
}

export function clearRemoteWorkspaceConnectionState(workspaceKey: string): void {
  useRemoteWorkspaceSessionStore.getState().clearConnectionOverlay(workspaceKey);
}

export function getRemoteWorkspaceConnectionState(
  workspaceKey: string,
): RemoteWorkspaceConnectionOverlay | undefined {
  return useRemoteWorkspaceSessionStore.getState().connectionOverlayByWorkspaceKey[workspaceKey];
}

export function getRemoteWorkspaceSession(sessionId: string): RemoteWorkspaceSession | null {
  return useRemoteWorkspaceSessionStore.getState().sessionsById[sessionId] ?? null;
}

/** 当前在册代理的远程 session 身份；旧代代理不匹配，仅用于 scope 诊断。 */
export function findRemoteWorkspaceSessionIdForAgentService(agentService: object): string | null {
  for (const session of Object.values(useRemoteWorkspaceSessionStore.getState().sessionsById)) {
    if (session.services.zcodeAgentService === agentService) {
      return session.sessionId;
    }
  }
  return null;
}

/** 旧入口必须另给连接凭据。即使此刻只有一台设备打开该目录，路径也不能证明调用方归属。 */
export function getRemoteWorkspaceServicesForPath(
  workspacePath: string,
  scope?: Omit<WorkspaceServiceTarget, "workspacePath">,
): IServiceAccessor | null {
  return resolveRemoteBinding({ ...scope, workspacePath }, useRemoteWorkspaceSessionStore.getState())?.services ?? null;
}

export function getRemoteWorkspaceServicesForIdentity(
  workspaceIdentity: string,
): IServiceAccessor | null {
  return workspaceIdentity.trim() ? resolveRegisteredWorkspaceServices({ workspaceIdentity }) : null;
}

export function getRegisteredBaseWorkspaceServices(): IServiceAccessor | null {
  return useRemoteWorkspaceSessionStore.getState().baseServices;
}

export function resolveRegisteredWorkspaceServices(
  params: Partial<WorkspaceServiceTarget>,
): IServiceAccessor | null {
  const state = useRemoteWorkspaceSessionStore.getState();
  if (!isRemoteWorkspaceTarget(params)) return state.baseServices;
  return resolveRemoteBinding(params, state)?.services ?? null;
}

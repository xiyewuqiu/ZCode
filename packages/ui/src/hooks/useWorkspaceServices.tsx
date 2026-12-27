import { resolveWorkspaceKey } from "@zcode/shared";
import type { IServiceAccessor } from "@zcode/services";
import { Event, ProxyChannel, type IChannel } from "@zcode/rpc";
import { useShallow } from "zustand/react/shallow";
import { useOptionalServices, useServices } from "@/hooks/useServices.js";
import {
  useRemoteWorkspaceSessionStore,
  type RemoteWorkspaceSession,
} from "@/store/remoteWorkspaceSessionStore.js";
import {
  workspaceServiceTargetForHook,
  type WorkspaceHookScope,
} from "@/hooks/useResolvedRemoteWorkspaceSessionId.js";
import {
  isRemoteWorkspaceTarget,
  resolveRemoteBinding,
  resolveWorkspaceCwd,
  type WorkspaceServiceTarget,
} from "@/lib/workspaceServiceResolver.js";
import { REMOTE_WORKSPACE_DISCONNECTED_ERROR_CODE } from "@/lib/remoteWorkspaceServiceError.js";

let disconnectedRemoteServices: IServiceAccessor | null = null;

interface WorkspaceServiceTargetTab {
  workspacePath: string;
  workspaceIdentity?: string | null;
  remoteSessionId?: string | null;
  remoteTarget?: unknown;
}

function createDisconnectedRemoteServices(): IServiceAccessor {
  const createDisconnectedError = () => {
    const error = new Error(REMOTE_WORKSPACE_DISCONNECTED_ERROR_CODE) as Error & {
      code: string;
    };
    error.code = REMOTE_WORKSPACE_DISCONNECTED_ERROR_CODE;
    return error;
  };
  const disconnectedChannel: IChannel = {
    call: () => Promise.reject(createDisconnectedError()),
    listen: () => Event.None,
  };
  // 断连代理曾自行维护普通事件白名单，新增 onAgentRuntimeRestarted 后被误判成
  // RPC 方法并返回 Promise，释放订阅时触发 Promise.dispose 崩溃。这里复用真实 RPC 代理的
  // 事件分类契约：命令明确拒绝，普通/动态事件统一返回空订阅，避免两套规则再次漂移。
  const serviceProxy = ProxyChannel.toService<object>(disconnectedChannel);

  return new Proxy(Object.create(null), {
    get() {
      return serviceProxy;
    },
  }) as IServiceAccessor;
}

export function getDisconnectedRemoteServices(): IServiceAccessor {
  if (!disconnectedRemoteServices) {
    disconnectedRemoteServices = createDisconnectedRemoteServices();
  }
  return disconnectedRemoteServices;
}

export function resolveWorkspaceServicesForTarget(params: {
  currentContextServices: IServiceAccessor;
  resolvedRemoteSessionId: string | null;
  baseServices: IServiceAccessor | null;
  sessionsById: Record<string, Pick<RemoteWorkspaceSession, "services">>;
  isRemoteTarget: boolean;
  /** 无 workspace 的设置 user/server scope 可显式指定 SourceSettingsAttachment。 */
  unscopedServices?: IServiceAccessor;
}): IServiceAccessor {
  const remoteSessionId = params.resolvedRemoteSessionId?.trim();
  if (!remoteSessionId) {
    return params.isRemoteTarget
      ? getDisconnectedRemoteServices()
      : (params.unscopedServices ?? params.baseServices ?? params.currentContextServices);
  }
  // 跨 workspace 的清理信号只带原 session。若已换代，不能借新代理关闭旧会话。
  const state = useRemoteWorkspaceSessionStore.getState();
  const binding = resolveRemoteBinding({ remoteSessionId }, state);
  return binding && state.sessionsById[remoteSessionId] === params.sessionsById[remoteSessionId]
    ? binding.services
    : getDisconnectedRemoteServices();
}

export function resolveBaseWorkspaceServices(
  contextServices: IServiceAccessor,
  registeredBaseServices: IServiceAccessor | null,
): IServiceAccessor {
  return registeredBaseServices ?? contextServices;
}

export function resolveWorkspaceServiceIsRemoteTarget(params: Parameters<typeof workspaceServiceTargetForHook>[0] & {
  /** 仅兼容旧调用，不再按活动位置、页签数量或相同路径推断连接。 */
  activeWorkspacePath?: string | null;
  activeWorkspaceIdentity?: string | null;
  activeTab?: WorkspaceServiceTargetTab | null;
  workspaceTabs?: readonly WorkspaceServiceTargetTab[];
}): boolean {
  return isRemoteWorkspaceTarget(workspaceServiceTargetForHook(params));
}

export function useBaseWorkspaceServices(): IServiceAccessor {
  const contextServices = useServices();
  const registeredBaseServices = useRemoteWorkspaceSessionStore((state) => state.baseServices);

  // App 会在当前激活 workspace 外层再套一层 ServiceProvider。
  // 激活远端 tab 后，useServices() 读到的是远端 host；但 timeline/search/workspace
  // 这类跨 workspace 查询里的本地 shard 必须继续查本机 host。
  // 这里优先使用 renderer 启动时注册的根 services，避免远端连接污染本地任务列表。
  return resolveBaseWorkspaceServices(contextServices, registeredBaseServices);
}

export function useOptionalBaseWorkspaceServices(): IServiceAccessor | null {
  const contextServices = useOptionalServices();
  const registeredBaseServices = useRemoteWorkspaceSessionStore((state) => state.baseServices);

  // usage entitlement 等 app-global 能力曾从当前 workspace ServiceProvider
  // 取服务；远端 tab 在 attachment ready 前会得到断连代理并产生无效 RPC。base host 才是
  // app-global 权威；Web/SSR 未注册 base services 时保留原有 context/null 降级语义。
  return registeredBaseServices ?? contextServices;
}

export interface WorkspaceServicesResolution {
  services: IServiceAccessor;
  workspaceKey?: string;
  workspaceIdentity?: string;
  cwd?: string;
  sourceServerId?: string;
  /** 同一 session 可重注册，外层 accessor 也可复用；异步提交必须同时核对登记对象和原代理。 */
  attachment?: RemoteWorkspaceSession;
  agent?: IServiceAccessor["zcodeAgentService"];
  remoteSessionId: string | null;
  isRemoteTarget: boolean;
  connectionKind: "local-ready" | "remote-waiting" | "remote-ready";
  rpcReady: boolean;
}

interface WorkspaceServicesOptions extends WorkspaceHookScope {
  unscopedServices?: IServiceAccessor;
  forceUnscoped?: boolean;
}

/** 异步操作提交前重读 Registry；仅比较工作区键会漏掉换代、同 ID 换代理和工作树切换。 */
export function isCurrentWorkspaceResolution(
  target: WorkspaceServiceTarget,
  resolution: WorkspaceServicesResolution,
): boolean {
  if (!resolution.rpcReady || resolveWorkspaceCwd(target) !== resolution.cwd) return false;
  const state = useRemoteWorkspaceSessionStore.getState();
  if (!isRemoteWorkspaceTarget(target)) {
    return !resolution.isRemoteTarget && resolveWorkspaceKey(target) === resolution.workspaceKey &&
      (!state.baseServices || state.baseServices === resolution.services);
  }
  const binding = resolveRemoteBinding(target, state);
  return Boolean(binding && resolution.isRemoteTarget &&
    binding.workspaceIdentity === resolution.workspaceIdentity &&
    binding.sourceServerId === resolution.sourceServerId &&
    binding.remoteSessionId === resolution.remoteSessionId &&
    state.sessionsById[binding.remoteSessionId] === resolution.attachment &&
    binding.services === resolution.services && binding.services.zcodeAgentService === resolution.agent);
}

export function useWorkspaceServicesResolution(
  workspacePath: string | null | undefined,
  preferredRemoteSessionId?: string | null,
  workspaceIdentity?: string | null,
  remoteTarget?: unknown,
  options?: WorkspaceServicesOptions,
): WorkspaceServicesResolution {
  const currentContextServices = useServices();
  const target = workspaceServiceTargetForHook({
    ...options,
    workspacePath,
    preferredRemoteSessionId,
    workspaceIdentity,
    remoteTarget,
  });
  // 设置页允许显式选择独立的 user/server 代理，但不能仅凭一个开关把失联工作区降级到本机。
  const isRemoteTarget = isRemoteWorkspaceTarget(target) && !(options?.forceUnscoped && options.unscopedServices);
  return useRemoteWorkspaceSessionStore(useShallow((state): WorkspaceServicesResolution => {
    // 旧实现先订阅 sessionId，再用第二次快照按 ID 取服务；同 ID 换代时可能把旧准入套在新代理上。
    // 在同一份 Registry 快照中完成准入和取服务，离线时既不发 RPC，也不借当前 Provider。
    const binding = isRemoteTarget ? resolveRemoteBinding(target, state) : undefined;
    const attachment = binding && state.sessionsById[binding.remoteSessionId];
    const services = isRemoteTarget
      ? binding?.services ?? getDisconnectedRemoteServices()
      : options?.unscopedServices ?? resolveBaseWorkspaceServices(currentContextServices, state.baseServices);
    const path = target.workspacePath ?? attachment?.workspacePath;
    const identity = binding?.workspaceIdentity ?? (isRemoteTarget ? target.workspaceIdentity : undefined);
    return {
      services,
      workspaceKey: path === undefined ? identity : resolveWorkspaceKey({ workspacePath: path, workspaceIdentity: identity }),
      workspaceIdentity: identity,
      cwd: path === undefined ? undefined : resolveWorkspaceCwd({ ...target, workspacePath: path }),
      sourceServerId: binding?.sourceServerId ?? (isRemoteTarget ? target.sourceServerId : undefined),
      attachment,
      agent: binding?.services.zcodeAgentService,
      remoteSessionId: binding?.remoteSessionId ?? null,
      isRemoteTarget,
      connectionKind: !isRemoteTarget ? "local-ready" : binding ? "remote-ready" : "remote-waiting",
      rpcReady: !isRemoteTarget || Boolean(binding),
    };
  }));
}

export function useWorkspaceServices(
  workspacePath: string | null | undefined,
  preferredRemoteSessionId?: string | null,
  workspaceIdentity?: string | null,
  remoteTarget?: unknown,
  options?: WorkspaceServicesOptions,
): IServiceAccessor {
  return useWorkspaceServicesResolution(
    workspacePath,
    preferredRemoteSessionId,
    workspaceIdentity,
    remoteTarget,
    options,
  ).services;
}

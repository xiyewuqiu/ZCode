import type { IServiceAccessor } from "@zcode/services";
import {
  buildRemoteEnvironmentKey,
  buildRemoteWorkspaceIdentity,
  buildServerRemoteWorkspaceIdentity,
  parseRemoteWorkspaceIdentity,
  remoteHostIdFromWorkspaceIdentity,
  remoteTargetSchema,
  resolveWorkspaceKey,
  sameWorkspaceRoutePath,
  type RemoteTarget,
} from "@zcode/shared";

export interface WorkspaceServiceTarget {
  /** 绑定目录和任务执行目录分开；调用方已知 worktree 时显式传入。 */
  workspacePath: string;
  worktreeCwd?: string;
  /** 任务元数据直接发布的执行目录；不参与项目身份构造。 */
  cwd?: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  sourceServerId?: string;
  remoteTarget?: unknown;
  remoteHistoryId?: string;
}

interface WorkspaceServiceAttachment<TServices> {
  services: TServices;
  sessionId?: string;
  workspacePath?: string;
  workspaceIdentity?: string;
  sourceServerId?: string;
  target?: RemoteTarget;
}

export interface WorkspaceServiceResolverState<TServices = IServiceAccessor> {
  sessionsById: Record<string, WorkspaceServiceAttachment<TServices>>;
  sessionIdByWorkspaceIdentity: Record<string, string>;
  /** 兼容仍投影旧路径索引的调用者；路径从来不是选择连接的凭据。 */
  sessionIdByWorkspacePath?: Record<string, string>;
  connectionOverlayByWorkspaceKey?: Record<string, "disconnected" | "reconnecting">;
}

interface RemoteBinding {
  workspaceIdentity: string;
  remoteSessionId: string;
  sourceServerId?: string;
}

export interface ResolvedWorkspaceServices extends Partial<RemoteBinding> {
  services: IServiceAccessor;
  isRemoteWorkspace: boolean;
  workspaceKey: string;
  workspacePath: string;
  cwd: string;
}

/** 保留实际线路以冻结操作；即使 serverId 未变，Server 端点变化也属于新线路。 */
export function sameRemoteRoute(a: RemoteTarget | undefined, b: RemoteTarget | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || buildRemoteEnvironmentKey(a) !== buildRemoteEnvironmentKey(b)) return false;
  return a.kind !== "server" || b.kind !== "server" ||
    buildRemoteEnvironmentKey({ kind: "server", url: a.url }) ===
      buildRemoteEnvironmentKey({ kind: "server", url: b.url });
}

/** 旧 scope 只能用明确的 Source 或线路补身份；不能从路径索引或活动 tab 借一条连接。 */
export function workspaceIdentityForRemoteTarget(
  workspacePath: string,
  sourceServerId?: string,
  target?: RemoteTarget,
): string | undefined {
  try {
    if (sourceServerId?.trim()) {
      return buildServerRemoteWorkspaceIdentity({ serverId: sourceServerId, workspacePath }).trim();
    }
    return target && buildRemoteWorkspaceIdentity(workspacePath, target).trim();
  } catch {
    // 共享构造器拒绝无有效字符的 Server authority；保留离线态，不降级到本机或其它线路。
    return undefined;
  }
}

/** 旧端未发布项目 identity 时，仅反查已指定 session 的绑定，不按目录或 Source 遍历找连接。 */
function registeredIdentityForSession(
  bindings: Record<string, string>,
  sessionId: string,
): string | undefined {
  let identity: string | undefined;
  for (const key of Object.keys(bindings)) {
    if (bindings[key] !== sessionId) continue;
    // rekey 交接期旧键与新键并存，不能用枚举顺序或任务 cwd 裁决归属。
    if (identity !== undefined) return undefined;
    identity = key;
  }
  return identity;
}

/** 唯一的 attachment 准入点。绑定已换代时，旧 tab 的 sessionId 不能抢回路由。 */
export function resolveRemoteBinding<TServices>(
  target: Partial<WorkspaceServiceTarget>,
  state: WorkspaceServiceResolverState<TServices>,
): (RemoteBinding & { services: TServices }) | undefined {
  const requiredSessionId = target.remoteSessionId?.trim();
  const source = target.sourceServerId?.trim();
  const explicit = target.workspaceIdentity?.trim();
  // 旧调用用 true 表示远端标记；这既不是线路，也不授予任何连接。
  const route = target.remoteTarget && target.remoteTarget !== true
    ? remoteTargetSchema.safeParse(target.remoteTarget)
    : undefined;
  if (route && !route.success) return undefined;
  // 仅有 session 时先取它登记的项目身份；用 cwd 拼 Source 身份可能恰好选中另一个项目。
  const requested = explicit || (!requiredSessionId && target.workspacePath
    ? workspaceIdentityForRemoteTarget(target.workspacePath, source, route?.data)
    : undefined);
  const bindings = state.sessionIdByWorkspaceIdentity;
  // 修复原因（2026-12-27）：身份索引换到 B 后，显式 A 仍是调用约束，不能把 A 的操作改派给 B。
  const sessionId = requested ? bindings[requested] : requiredSessionId;
  if (!sessionId || (requiredSessionId && sessionId !== requiredSessionId)) return undefined;
  const session = state.sessionsById[sessionId];
  if (!session?.services || (session.sessionId !== undefined && session.sessionId !== sessionId)) {
    return undefined;
  }
  // 旧端口未发布身份时，正向索引命中也不能免去排歧：重绑途中两个 Host 的键
  // 可能暂指同一个 session。只有 attachment 明示归属，或反向唯一，才可交付服务。
  const identity = session.workspaceIdentity?.trim() || registeredIdentityForSession(bindings, sessionId);
  if (!identity || (requested && identity !== requested) || bindings[identity] !== sessionId) return undefined;

  const boundPath = session.workspacePath;
  const path = target.workspacePath ?? boundPath;
  if (!path?.trim() || (boundPath !== undefined && !boundPath.trim())) return undefined;
  const overlays = state.connectionOverlayByWorkspaceKey;
  if (overlays?.[identity] || (!explicit && overlays?.[path])) return undefined;
  // 项目身份和当前 session 已经确定了归属。旧端口可能登记的是 worktree，不能再用
  // 该目录重建项目键。仅由 Source / 线路和目录补出的身份仍须核对登记目录。
  if (!explicit && !requiredSessionId) {
    if (!boundPath && !session.workspaceIdentity?.trim()) return undefined;
    if (boundPath && !sameWorkspaceRoutePath(boundPath, path) &&
      !sameWorkspaceRoutePath(boundPath, resolveWorkspaceCwd({ ...target, workspacePath: path }))) return undefined;
  }
  const attachedSource = session.sourceServerId?.trim();
  if (source && attachedSource && source !== attachedSource) return undefined;

  const host = remoteHostIdFromWorkspaceIdentity(identity);
  if (!host) return undefined;
  const stableSource = parseRemoteWorkspaceIdentity(identity)?.sourceServerId;
  const directServer = session.target?.kind === "server" || route?.data.kind === "server";
  // 直连 Server 的 identity 也可能来自显示名或 URL；不能凭这个字段把它升级成管理域 Source。
  const sourceServerId = attachedSource || (directServer ? undefined : stableSource);
  if (source && !sourceServerId) return undefined;
  // 稳定 Source 允许换线路，不允许换设备。直连 Server 的显式 serverId 也是归属声明，
  // 不能用另一个端点的同路径或旧 tab 中的身份跳过核对；名称和 URL 不是 Source 凭据。
  const requestedServer = route?.data.kind === "server" ? route.data.serverId?.trim() : undefined;
  const attachedServer = session.target?.kind === "server" ? session.target.serverId?.trim() : undefined;
  for (const authority of [attachedSource || source, requestedServer, attachedServer]) {
    if (!authority) continue;
    const verified = workspaceIdentityForRemoteTarget(path, authority);
    if (!verified || !stableSource || remoteHostIdFromWorkspaceIdentity(verified) !== host) {
      return undefined;
    }
  }
  // 线路只验证 authority，不用实际 cwd 重建项目键；旧端没有 target 时也遵循同一规则。
  const routeMatchesHost = (targetRoute: RemoteTarget) => {
    const physical = workspaceIdentityForRemoteTarget(session.workspacePath ?? path, undefined, targetRoute);
    return Boolean(physical && remoteHostIdFromWorkspaceIdentity(physical) === host);
  };
  if (!stableSource && session.target && !routeMatchesHost(session.target)) return undefined;
  // 只有请求本身声明了稳定 Source 才能换线路；直连 Server 两端均已给出实际线路时仍需核对端点。
  const canChangeRoute = sourceServerId && (explicit || source) && !(directServer && session.target);
  if (route && !canChangeRoute) {
    // 名称相同的直连端点不是同一线路；缺登记端点时，不能只用名称生成的 authority 放行。
    const matches = session.target
      ? sameRemoteRoute(route.data, session.target)
      : (route.data.kind !== "server" || Boolean(requestedServer)) && routeMatchesHost(route.data);
    if (!matches) return undefined;
  }
  return {
    workspaceIdentity: identity,
    remoteSessionId: sessionId,
    sourceServerId,
    services: session.services,
  };
}

/** 重连流程只核对指定的旧 owner，不得把已换绑的新 owner 当成旧 owner 返回。 */
export function matchesWorkspaceAttachment<TServices>(
  target: WorkspaceServiceTarget,
  sessionId: string,
  state: WorkspaceServiceResolverState<TServices>,
): boolean {
  // 待核对的 ID 不是目标的连接凭据，不能倒灌给只有路径的 tab。
  return resolveRemoteBinding(target, state)?.remoteSessionId === sessionId;
}

export function resolveWorkspaceRemoteSessionId<TServices>(
  target: WorkspaceServiceTarget,
  state: WorkspaceServiceResolverState<TServices>,
): string | undefined {
  // 该兼容入口只用于向既有 workspace 操作提供 Host；显式 session/identity
  // 已经是连接凭据，允许任务的真实 cwd 不同于项目 attachment 根，但不开放裸路径猜连。
  return resolveRemoteBinding(target, state)?.remoteSessionId;
}

export function isRemoteWorkspaceTarget(
  target: Partial<WorkspaceServiceTarget>,
  resolvedRemoteSessionId?: string,
): boolean {
  return Boolean(target.workspaceIdentity?.trim() || target.remoteSessionId?.trim() ||
    target.sourceServerId?.trim() || target.remoteTarget || target.remoteHistoryId?.trim() ||
    resolvedRemoteSessionId);
}

export function resolveWorkspaceCwd({ workspacePath, worktreeCwd, cwd }: WorkspaceServiceTarget): string {
  // 只用 trim 判空，不能改写包含真实尾空格的文件名。空白 worktreeCwd 不遮蔽任务 cwd。
  if (worktreeCwd?.trim()) return worktreeCwd;
  return cwd?.trim() ? cwd : workspacePath;
}

export function resolveWorkspaceServices(
  target: WorkspaceServiceTarget,
  baseServices: IServiceAccessor,
  state: WorkspaceServiceResolverState,
): ResolvedWorkspaceServices | null {
  const { workspacePath } = target;
  const cwd = resolveWorkspaceCwd(target);
  if (!isRemoteWorkspaceTarget(target)) {
    if (!workspacePath.trim()) return null;
    return {
      services: baseServices,
      isRemoteWorkspace: false,
      workspaceKey: resolveWorkspaceKey(target),
      workspacePath,
      cwd,
    };
  }

  // 只消费当前连接的事实；挂接未完成或冲突时不返回本机服务，也不回填旧 tab 的 id。
  // 与服务 Hook 共享操作目录语义：旧调用只有当前 session 和任务 cwd，不能要求 cwd 等于项目根。
  const binding = resolveRemoteBinding(target, state);
  if (!binding) return null;
  return {
    ...binding,
    isRemoteWorkspace: true,
    workspaceKey: resolveWorkspaceKey({ workspacePath, workspaceIdentity: binding.workspaceIdentity }),
    workspacePath,
    cwd,
  };
}

export function buildWorkspaceServiceLookup(
  workspaceTabs: WorkspaceServiceTarget[],
  baseServices: IServiceAccessor,
  state: WorkspaceServiceResolverState,
): Map<string, ResolvedWorkspaceServices> {
  const lookup = new Map<string, ResolvedWorkspaceServices>();
  for (const tab of workspaceTabs) {
    const resolved = resolveWorkspaceServices(tab, baseServices, state);
    if (resolved) lookup.set(resolved.workspaceKey, resolved);
  }
  return lookup;
}

import {
  parseRemoteWorkspaceIdentity,
  remoteHostIdFromWorkspaceIdentity,
  resolveWorkspaceKey,
  sameWorkspaceRoutePath,
  workspaceRoutePathKey,
  type ContextStatusSnapshot,
  type RemoteTarget,
  type TabId,
} from "@zcode/shared";
import { formatRemoteWorkspaceTargetSubtitle } from "@/lib/remoteWorkspaceHistory.js";
import {
  isRemoteWorkspaceTarget,
  resolveWorkspaceCwd,
  resolveWorkspaceServices,
  sameRemoteRoute,
  workspaceIdentityForRemoteTarget,
  type WorkspaceServiceTarget,
} from "@/lib/workspaceServiceResolver.js";
import type { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import { isWorkspaceTab, type WindowTabState, type WorkspaceTabState } from "@/store/tabStore.js";
import type { IndexService } from "./contract.index.js";

type BaseServices = Parameters<typeof resolveWorkspaceServices>[1];
type Registry = Pick<
  ReturnType<typeof useRemoteWorkspaceSessionStore.getState>,
  | "sessionsById"
  | "sessionIdByWorkspaceIdentity"
  | "connectionOverlayByWorkspaceKey"
> & { baseServices?: BaseServices | null };
type Session = Registry["sessionsById"][string];
type IndexTab = Partial<WorkspaceTabState> & WorkspaceServiceTarget;

export interface IndexWorkspaceTarget {
  workspaceKey: string;
  workspaceIdentity?: string;
  /** 冻结本次请求的项目绑定目录；不是发给索引服务的 worktree 路径。 */
  workspacePath: string;
  /** 实际索引目录，仅用于展示与所属 Host 内的文件操作，不是跨 Host 的行键。 */
  path: string;
  label: string;
  tabId?: TabId;
  hostKey: string;
  hostLabel?: string;
  remoteSessionId?: string;
  sourceServerId?: string;
  remoteTarget?: RemoteTarget;
  /** 同一个 session 可以重新注册 attachment；对象引用只作本次连接代的比较凭据。 */
  attachment?: Session;
  /** 冻结实际服务与代理；同一 attachment 外壳也可能在原地换代。 */
  accessor?: Session["services"];
  agent?: Session["services"]["zcodeAgentService"];
  /** null 表示没有可信的远端 attachment，绝不替换成本机服务。 */
  service: IndexService | null;
}

export function workspaceLabelOf(path: string): string {
  return path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;
}

/** 只合并本机路径别名；浏览器的操作系统不能决定远端文件名是否区分大小写。 */
function localPathKey(path: string): string {
  const key = workspaceRoutePathKey(path);
  return /^(?:[A-Za-z]:[\\/]|[\\/]{2})/u.test(path) ? key.toLowerCase() : key;
}

/** 只解析调用者给出的工作区，不能借当前激活页签的 Host 或同路径 session。 */
export function resolveIndexTarget(
  tab: IndexTab,
  base: BaseServices,
  registry: Registry,
): IndexWorkspaceTarget {
  const resolved = resolveWorkspaceServices(tab, base, registry);
  const path = resolved?.cwd ?? resolveWorkspaceCwd(tab);
  const common = { workspacePath: tab.workspacePath, path, tabId: tab.id, label: workspaceLabelOf(path) };
  if (!(resolved?.isRemoteWorkspace ?? isRemoteWorkspaceTarget(tab))) {
    return {
      ...common,
      workspaceKey: resolved?.workspaceKey ?? resolveWorkspaceKey(tab),
      hostKey: "local",
      accessor: resolved?.services,
      service: resolved?.services.contextService ?? null,
    };
  }

  // 只有 resolver 批准的当前代可提供服务。离线行只从 tab 自身恢复展示信息，
  // 无身份的 tab ID 仅占位，不能用裸路径遮蔽本机 recent，也不能发布成 workspace 身份。
  const workspaceIdentity = resolved?.workspaceIdentity || tab.workspaceIdentity?.trim() ||
    workspaceIdentityForRemoteTarget(tab.workspacePath, tab.sourceServerId, tab.remoteTarget);
  const workspaceKey = resolved?.workspaceKey ?? (workspaceIdentity || tab.id || resolveWorkspaceKey(tab));
  const hostKey = (workspaceIdentity && remoteHostIdFromWorkspaceIdentity(workspaceIdentity)) || "remote";
  const remoteSessionId = resolved?.remoteSessionId;
  const attachment = remoteSessionId ? registry.sessionsById[remoteSessionId] : undefined;
  const remoteTarget = attachment?.target ?? tab.remoteTarget;
  // 直连名称也能构成 server 类型的键，但不是 Source 身份。在线行只采纳准入结果。
  const sourceId = resolved ? resolved.sourceServerId : tab.sourceServerId?.trim() ||
    (workspaceIdentity && remoteTarget?.kind !== "server"
      ? parseRemoteWorkspaceIdentity(workspaceIdentity)?.sourceServerId
      : undefined);
  // Web 在同一个 accessor 上登记明确的远端绑定；Desktop 混合 accessor 若遗漏
  // contextService 覆盖则会命中本机索引，不能把这条线路交给批查或删除动作。
  const services = resolved?.services;
  const service = services && (services === base || services.contextService !== base.contextService)
    ? services.contextService
    : null;
  const subtitle = remoteTarget && formatRemoteWorkspaceTargetSubtitle(remoteTarget);
  return {
    ...common,
    workspaceKey,
    workspaceIdentity,
    hostKey,
    hostLabel: subtitle && sourceId && !subtitle.endsWith(` · ${sourceId}`)
      ? `${subtitle} · ${sourceId}`
      : subtitle || (workspaceIdentity ? hostKey : undefined),
    remoteTarget,
    remoteSessionId,
    sourceServerId: sourceId,
    attachment,
    accessor: services,
    agent: services?.zcodeAgentService,
    service: service ?? null,
  };
}

export function collectIndexTargets(
  tabs: readonly WindowTabState[],
  recentProjects: readonly string[],
  base: BaseServices,
  registry: Registry,
): IndexWorkspaceTarget[] {
  const byKey = new Map<string, IndexWorkspaceTarget>();
  for (const tab of tabs) {
    if (!isWorkspaceTab(tab) || !tab.workspacePath.trim()) continue;
    const target = resolveIndexTarget(tab, base, registry);
    // 与激活及请求投影严格共用 workspaceKey。大小写、分隔符等目录别名仅用于回包核对，
    // 不能改写行键，也不能让项目的执行 cwd 遮蔽以它为根的另一个工作区。
    const key = target.workspaceKey;
    // 重绑过渡期旧 tab 可能先枚举到；同一身份只保留一行，不能让未获准的目录盖住当前绑定。
    const existing = byKey.get(key);
    if (!existing || (!existing.service && target.service)) byKey.set(key, target);
  }
  // recentProjects 是本机目录，只有本机 tab 能覆盖它，同路径远端不是同一工作区。
  for (const workspacePath of recentProjects) {
    if (!workspacePath?.trim()) continue;
    const key = resolveWorkspaceKey({ workspacePath });
    if (!byKey.has(key)) byKey.set(key, resolveIndexTarget({ workspacePath }, base, registry));
  }
  const targets = [...byKey.values()];
  excludeAmbiguousIndexServices(targets);
  return targets;
}

/** 只处理本轮新建的行，不改 Registry 的 attachment 或服务对象。 */
function excludeAmbiguousIndexServices(targets: readonly IndexWorkspaceTarget[]): void {
  // 索引 RPC 只带路径。若不同远端错误共用同一代理，同目录的请求发出后无法区分 Host；
  // 保留各自的行与身份，但不批查或提交动作。正常的独立代理及同 Host 的 Web 复用不受影响。
  const routes = new Map<IndexService, Map<string, IndexWorkspaceTarget[]>>();
  for (const target of targets) {
    if (!target.service || target.hostKey === "local") continue;
    const paths = routes.get(target.service) ?? new Map<string, IndexWorkspaceTarget[]>();
    routes.set(target.service, paths);
    const path = workspaceRoutePathKey(target.path);
    const group = paths.get(path) ?? [];
    group.push(target);
    paths.set(path, group);
  }
  for (const paths of routes.values()) {
    for (const group of paths.values()) {
      if (group.some((row) => row.hostKey !== group[0]?.hostKey)) {
        for (const row of group) row.service = null;
      }
    }
  }
}

export function sameIndexRoute(a: IndexWorkspaceTarget, b: IndexWorkspaceTarget): boolean {
  return (
    a.workspaceKey === b.workspaceKey &&
    sameWorkspaceRoutePath(a.workspacePath, b.workspacePath) &&
    sameWorkspaceRoutePath(a.path, b.path) &&
    a.workspaceIdentity === b.workspaceIdentity &&
    a.hostKey === b.hostKey &&
    a.tabId === b.tabId &&
    a.remoteSessionId === b.remoteSessionId &&
    a.sourceServerId === b.sourceServerId &&
    a.attachment === b.attachment &&
    a.accessor === b.accessor &&
    a.agent === b.agent &&
    a.service === b.service &&
    // 旧 attachment 可能只在 tab 上保留线路；同一 Source 改线后不能沿用旧推送或删除确认。
    sameRemoteRoute(a.remoteTarget, b.remoteTarget)
  );
}

/** 弹窗可能跨过一次重绑；命令准入不能只相信上次 render 捕获的服务。 */
export function isLiveIndexRoute(
  target: IndexWorkspaceTarget,
  tabs: readonly WindowTabState[],
  base: BaseServices,
  registry: Registry,
): boolean {
  // 断开后调用方可能仍持有上次 render 的 base。完整 Registry 中的 null 表示撤销，
  // 和仅投影身份索引、没有 baseServices 字段的只读快照不同。
  if (target.hostKey === "local" && registry.baseServices !== undefined && registry.baseServices !== base) return false;
  if (!target.tabId) {
    return target.hostKey === "local" && target.accessor === base && target.service === base.contextService;
  }
  const tab = tabs.find((candidate) => candidate.id === target.tabId);
  return Boolean(tab && isWorkspaceTab(tab) && sameIndexRoute(target, resolveIndexTarget(tab, base, registry)));
}

/** 旧 Host 缺失身份字段时只在本次请求/订阅所属服务内唯一匹配，绝不向全页广播路径。 */
export function matchIndexSnapshot(
  targets: readonly IndexWorkspaceTarget[],
  snapshot: ContextStatusSnapshot,
): IndexWorkspaceTarget | undefined {
  // 缺路径不是根目录；即便有身份也不能用它代替实际路径。
  if (!snapshot.workspacePath?.trim()) return undefined;
  const identity = snapshot.workspaceIdentity?.trim();
  const hostKey = snapshot.hostKey?.trim();
  const remoteSessionId = snapshot.remoteSessionId?.trim();
  const { worktreeKey } = snapshot;
  // 同一项目下的 worktree 可共享项目身份；不能只按 identity 接收另一目录的推送。
  const matches = targets.filter((target) => {
    if (!target.service || (hostKey && hostKey !== target.hostKey)) return false;
    if (remoteSessionId && remoteSessionId !== target.remoteSessionId) return false;
    if (target.hostKey === "local") {
      const cwd = localPathKey(target.path);
      return (!identity || localPathKey(identity) === localPathKey(target.workspaceKey)) &&
        localPathKey(snapshot.workspacePath) === cwd &&
        (worktreeKey === undefined || localPathKey(worktreeKey) === cwd);
    }
    return (!identity || identity === target.workspaceKey) &&
      sameWorkspaceRoutePath(target.path, snapshot.workspacePath) &&
      (worktreeKey === undefined || sameWorkspaceRoutePath(target.path, worktreeKey));
  });
  return matches.length === 1 ? matches[0] : undefined;
}

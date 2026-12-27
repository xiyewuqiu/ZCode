/* eslint-disable max-lines -- 远端 workspace 历史集中维护持久化、凭据和 MCP 路径映射元数据，拆分会扩大恢复链路回归面。 */
import type {
  AppSettings,
  PersistedWorkspaceSessionEntry,
  RemoteTarget,
  RemoteTargetSnapshot,
  RemoteWorkspaceSessionEntry,
} from "@zcode/shared";
import {
  buildRemoteWorkspaceIdentity,
  buildServerRemoteWorkspaceIdentity,
  parseRemoteWorkspaceIdentity,
  resolveWorkspaceKey,
  workspaceRoutePathKey,
} from "@zcode/shared";
import {
  isRemoteWorkspaceTarget,
  sameRemoteRoute,
  workspaceIdentityForRemoteTarget,
} from "./workspaceServiceResolver.js";
export { buildRemoteWorkspaceIdentity };
import type { WindowTabState } from "@/store/tabStore.js";
import { isWorkspaceTab } from "@/store/tabStore.js";

const REMOTE_WORKSPACE_SESSION_LIMIT = 20;

export type CommitRemoteWorkspaceSessionMutation = (
  mutation: RemoteWorkspaceSessionMutation,
  isCurrent?: () => boolean | Promise<boolean>,
) => Promise<RemoteWorkspaceSessionEntry | undefined>;

interface RemoteWorkspaceSessionMutation {
  entry: RemoteWorkspaceSessionEntry;
  previousEntry: RemoteWorkspaceSessionEntry | null;
  baseRemoteSessions: readonly RemoteWorkspaceSessionEntry[];
  nextRemoteSessions: RemoteWorkspaceSessionEntry[];
  credentialsToSave: {
    key: string;
    value: string;
  }[];
  credentialKeysToDelete: string[];
}

interface RemoveRemoteWorkspaceSessionEntriesResult {
  nextRemoteSessions: RemoteWorkspaceSessionEntry[];
  credentialKeysToDelete: string[];
}

function buildRemoteWorkspacePasswordCredentialKey(workspaceKey: string): string {
  return `remote-workspace:${workspaceKey}:password`;
}

function buildRemoteWorkspacePrivateKeyPassphraseCredentialKey(workspaceKey: string): string {
  return `remote-workspace:${workspaceKey}:private-key-passphrase`;
}

function buildRemoteWorkspaceServerTokenCredentialKey(workspaceKey: string): string {
  return `remote-workspace:${workspaceKey}:server-token`;
}

function collectOwnedRemoteWorkspaceCredentialKeys(snapshot: RemoteTargetSnapshot): string[] {
  // 历史快照可引用 Profile 凭据，但引用不转移所有权。此前重投影移除引用时
  // 把 Profile 密码也加入删除列表，导致冷启动后失去认证；所有历史清理只收集自有 key。
  const isOwned = (key: string | undefined): key is string =>
    typeof key === "string" && key.startsWith("remote-workspace:");
  if (snapshot.kind === "ssh") {
    return [snapshot.passwordCredentialKey, snapshot.privateKeyPassphraseCredentialKey].filter(
      isOwned,
    );
  }

  if (snapshot.kind === "server") {
    return [snapshot.tokenCredentialKey].filter(isOwned);
  }

  return [];
}

export function getWorkspaceDisplayLabel(workspacePath: string): string {
  const normalized = workspacePath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  return segments[segments.length - 1] ?? workspacePath;
}

export function hasRemoteWorkspaceIdentity(entry: {
  remoteSessionId?: string;
  remoteTarget?: RemoteTarget;
  remoteHistoryId?: string;
  sourceServerId?: string;
  workspaceIdentity?: string;
}): boolean {
  return isRemoteWorkspaceTarget(entry);
}

export function isSshRemoteWorkspaceIdentity(workspaceIdentity?: string | null): boolean {
  return workspaceIdentity?.trim().startsWith("remote:ssh:") === true;
}

type WslRemoteTargetLike = Extract<RemoteTarget | RemoteTargetSnapshot, { kind: "wsl" }>;

function getWslRemoteTargetUser(target: WslRemoteTargetLike): string | undefined {
  return target.user?.trim() || undefined;
}

function formatWslRemoteTargetAuthority(target: WslRemoteTargetLike): string {
  const user = getWslRemoteTargetUser(target);
  if (target.distro) {
    return user ? `wsl:${target.distro}:${user}` : `wsl:${target.distro}`;
  }

  return user ? `wsl:default:${user}` : "wsl";
}

function getServerRemoteTargetDisplayName(
  target: Extract<RemoteTarget | RemoteTargetSnapshot, { kind: "server" }>,
): string {
  return target.name?.trim() || target.serverId?.trim() || formatServerRemoteTargetHost(target);
}

function formatServerRemoteTargetHost(
  target: Extract<RemoteTarget | RemoteTargetSnapshot, { kind: "server" }>,
): string {
  try {
    return new URL(target.url.trim()).host;
  } catch {
    return target.url.trim();
  }
}

export function formatRemoteWorkspaceTargetSubtitle(
  target: RemoteTarget | RemoteTargetSnapshot,
): string {
  switch (target.kind) {
    case "ssh":
      return `SSH · ${target.username}@${target.host}${target.port ? `:${target.port}` : ""}`;
    case "wsl": {
      const user = getWslRemoteTargetUser(target);
      return ["WSL", target.distro, user].filter(Boolean).join(" · ");
    }
    case "docker":
      return `Docker · ${target.container}`;
    case "server":
      return `Server · ${getServerRemoteTargetDisplayName(target)}`;
  }
}

export function formatRemoteWorkspaceHeaderHostLabel(
  target: RemoteTarget | RemoteTargetSnapshot,
): string {
  switch (target.kind) {
    case "ssh":
      return target.port && target.port !== 22 ? `${target.host}:${target.port}` : target.host;
    case "wsl":
      return formatWslRemoteTargetAuthority(target);
    case "docker":
      return `docker:${target.container}`;
    case "server":
      return formatServerRemoteTargetHost(target);
  }
}

export function formatRemoteWorkspaceDisplayLabel(
  label: string,
  target?: RemoteTarget | RemoteTargetSnapshot,
): string {
  // 线路信息属于设备原子/悬浮详情，不能把硬编码 SSH alias 拼进项目名称；
  // 这样既避免窄侧栏截断，也让标题可本地化。target 参数保留兼容旧调用方。
  void target;
  return label;
}

// 历史快照和在线 Target 共用 shared 构造器；两套路径归一规则会让同一目录产生不同路由键。
export function resolveRemoteWorkspaceSessionIdentity(
  entry: Pick<RemoteWorkspaceSessionEntry, "workspacePath" | "target" | "workspaceIdentity">,
): string {
  return entry.workspaceIdentity?.trim() || buildRemoteWorkspaceIdentity(entry.workspacePath, entry.target).trim();
}

export function buildWorkspaceSessionKey(entry: {
  workspacePath: string;
  workspaceIdentity?: string;
} | RemoteWorkspaceSessionEntry): string {
  // 老版本远端快照可能只有 target。先按明确线路补回身份，不能把多台设备合并到裸路径键。
  if ("kind" in entry && entry.kind === "remote") return resolveRemoteWorkspaceSessionIdentity(entry);
  return resolveWorkspaceKey(entry);
}

function normalizeOptionalPath(path: string | undefined): string | undefined {
  const trimmed = path?.trim();
  return trimmed ? trimmed : undefined;
}

export function findMatchingRemoteWorkspaceSessionEntry(
  sessions: RemoteWorkspaceSessionEntry[],
  workspacePath: string,
  target: RemoteTarget | RemoteTargetSnapshot,
  preferredWorkspaceIdentity?: string,
): RemoteWorkspaceSessionEntry | null {
  if (!workspacePath.trim()) return null;
  const preferred = preferredWorkspaceIdentity?.trim();
  const pathKey = workspaceRoutePathKey(workspacePath);
  // 历史中的项目身份和实际目录不是一回事；同一项目的另一 worktree 不得继承本次快照。
  const candidates = sessions.filter((entry) => workspaceRoutePathKey(entry.workspacePath) === pathKey);
  if (preferred) {
    const exact = candidates.find((entry) => resolveRemoteWorkspaceSessionIdentity(entry) === preferred);
    if (exact) return exact;
    // 只允许 Host 绑定后的稳定 Source 接管旧线路条目，不能把另一条稳定 Source 记录当成别名。
    if (!parseRemoteWorkspaceIdentity(preferred)?.sourceServerId) return null;
  }
  const legacy = workspaceIdentityForRemoteTarget(workspacePath, undefined, target);
  if (!legacy || (preferred && target.kind === "server" && target.serverId?.trim())) return null;
  return candidates.find((entry) =>
    resolveRemoteWorkspaceSessionIdentity(entry) === legacy &&
    (!preferred || (sameRemoteRoute(entry.target, target) &&
      !(entry.target.kind === "server" && entry.workspaceIdentity?.trim()))),
  ) ?? null;
}

export function createRemoteTargetSnapshot(
  workspaceKey: string,
  target: RemoteTarget,
  previousSnapshot?: RemoteTargetSnapshot,
): RemoteTargetSnapshot {
  const sourceServerOwnedCredentials =
    parseRemoteWorkspaceIdentity(workspaceKey)?.kind === "server";
  switch (target.kind) {
    case "ssh":
      return {
        kind: "ssh",
        host: target.host,
        port: target.port,
        username: target.username,
        ...(target.sshConfigAlias?.trim() ? { sshConfigAlias: target.sshConfigAlias.trim() } : {}),
        assetInstallMode: target.assetInstallMode,
        privateKeyPath: target.privateKeyPath,
        passwordCredentialKey:
          !sourceServerOwnedCredentials && target.password && target.password.length > 0
            ? previousSnapshot?.kind === "ssh" && previousSnapshot.passwordCredentialKey
              ? previousSnapshot.passwordCredentialKey
              : buildRemoteWorkspacePasswordCredentialKey(workspaceKey)
            : undefined,
        privateKeyPassphraseCredentialKey:
          !sourceServerOwnedCredentials &&
          target.privateKeyPassphrase &&
          target.privateKeyPassphrase.length > 0
            ? previousSnapshot?.kind === "ssh" && previousSnapshot.privateKeyPassphraseCredentialKey
              ? previousSnapshot.privateKeyPassphraseCredentialKey
              : buildRemoteWorkspacePrivateKeyPassphraseCredentialKey(workspaceKey)
            : undefined,
      };
    case "wsl": {
      const user = target.user?.trim();
      return {
        kind: "wsl",
        distro: target.distro,
        ...(user ? { user } : {}),
      };
    }
    case "docker":
      return {
        kind: "docker",
        container: target.container,
      };
    case "server":
      return {
        kind: "server",
        url: target.url,
        ...(target.name?.trim() ? { name: target.name.trim() } : {}),
        ...(target.workspacePath?.trim() ? { workspacePath: target.workspacePath.trim() } : {}),
        ...(target.serverId?.trim() ? { serverId: target.serverId.trim() } : {}),
        tokenCredentialKey:
          target.token && target.token.length > 0
            ? previousSnapshot?.kind === "server" && previousSnapshot.tokenCredentialKey
              ? previousSnapshot.tokenCredentialKey
              : buildRemoteWorkspaceServerTokenCredentialKey(workspaceKey)
            : undefined,
      };
  }
}

export function createRemoteTargetFromSnapshot(
  snapshot: RemoteTargetSnapshot,
  credentials: {
    password: string | null;
    privateKeyPassphrase: string | null;
    token?: string | null;
  },
): RemoteTarget {
  switch (snapshot.kind) {
    case "ssh":
      return {
        kind: "ssh",
        host: snapshot.host,
        port: snapshot.port,
        username: snapshot.username,
        ...(snapshot.sshConfigAlias ? { sshConfigAlias: snapshot.sshConfigAlias } : {}),
        ...(snapshot.assetInstallMode ? { assetInstallMode: snapshot.assetInstallMode } : {}),
        ...(snapshot.privateKeyPath ? { privateKeyPath: snapshot.privateKeyPath } : {}),
        ...(credentials.password ? { password: credentials.password } : {}),
        ...(credentials.privateKeyPassphrase
          ? { privateKeyPassphrase: credentials.privateKeyPassphrase }
          : {}),
      };
    case "wsl":
      return {
        kind: "wsl",
        distro: snapshot.distro,
        ...(snapshot.user ? { user: snapshot.user } : {}),
      };
    case "docker":
      return {
        kind: "docker",
        container: snapshot.container,
      };
    case "server":
      return {
        kind: "server",
        url: snapshot.url,
        ...(snapshot.name ? { name: snapshot.name } : {}),
        ...(snapshot.workspacePath ? { workspacePath: snapshot.workspacePath } : {}),
        ...(snapshot.serverId ? { serverId: snapshot.serverId } : {}),
        ...(credentials.token ? { token: credentials.token } : {}),
      };
  }
}

export function upsertRemoteWorkspaceSessionEntries(
  sessions: RemoteWorkspaceSessionEntry[],
  nextEntry: RemoteWorkspaceSessionEntry,
): RemoteWorkspaceSessionEntry[] {
  const nextWorkspaceKey = buildWorkspaceSessionKey(nextEntry);
  return [
    nextEntry,
    ...sessions.filter((entry) => buildWorkspaceSessionKey(entry) !== nextWorkspaceKey),
  ]
    .sort((left, right) => right.lastOpenedAt - left.lastOpenedAt)
    .slice(0, REMOTE_WORKSPACE_SESSION_LIMIT);
}

export function removeRemoteWorkspaceSessionEntries(
  sessions: readonly RemoteWorkspaceSessionEntry[],
  workspaceKeys: readonly string[],
): RemoveRemoteWorkspaceSessionEntriesResult {
  const workspaceKeySet = new Set(
    workspaceKeys.map((workspaceKey) => workspaceKey.trim()).filter(Boolean),
  );
  const credentialKeysToDelete = new Set<string>();
  const nextRemoteSessions: RemoteWorkspaceSessionEntry[] = [];

  for (const session of sessions) {
    const sessionWorkspaceKey = buildWorkspaceSessionKey(session);
    if (!workspaceKeySet.has(sessionWorkspaceKey)) {
      nextRemoteSessions.push(session);
      continue;
    }

    for (const credentialKey of collectOwnedRemoteWorkspaceCredentialKeys(session.target)) {
      credentialKeysToDelete.add(credentialKey);
    }
  }

  return {
    nextRemoteSessions,
    credentialKeysToDelete: unreferencedCredentialKeys(credentialKeysToDelete, nextRemoteSessions),
  };
}

// 旧线路与已识别身份可能仍引用同一个历史凭据。移除其中一个入口不等于最后引用消失。
export function unreferencedCredentialKeys(
  candidates: Iterable<string>,
  retained: readonly RemoteWorkspaceSessionEntry[],
): string[] {
  const keys = new Set(candidates);
  if (keys.size === 0) return [];
  for (const session of retained) {
    for (const key of collectOwnedRemoteWorkspaceCredentialKeys(session.target)) keys.delete(key);
  }
  return [...keys];
}

export function buildRemoteWorkspaceSessionMutation(params: {
  remoteSessions: RemoteWorkspaceSessionEntry[];
  workspacePath: string;
  localWorkspacePath?: string;
  workspaceIdentity?: string;
  target: RemoteTarget;
  workspacePurpose?: "project" | "conversation";
  lastConnectionStatus: RemoteWorkspaceSessionEntry["lastConnectionStatus"];
  lastConnectionError?: string;
  lastConnectionErrorCode?: string;
  touchOpenedAt: boolean;
}): RemoteWorkspaceSessionMutation {
  const currentEntry = findMatchingRemoteWorkspaceSessionEntry(
    params.remoteSessions,
    params.workspacePath,
    params.target,
    params.workspaceIdentity,
  );
  const workspaceKey = resolveRemoteWorkspaceSessionIdentity({
    workspacePath: params.workspacePath,
    workspaceIdentity: params.workspaceIdentity?.trim() || currentEntry?.workspaceIdentity,
    target: params.target,
  });
  const nextSnapshot =
    params.lastConnectionStatus === "failed" && currentEntry
      ? currentEntry.target
      : createRemoteTargetSnapshot(workspaceKey, params.target, currentEntry?.target);
  const localWorkspacePath = normalizeOptionalPath(
    params.localWorkspacePath ?? currentEntry?.localWorkspacePath,
  );
  // 错误码与文案同写同清：新失败只用自己的码（可以没有），只更新状态时沿用原记录。
  const lastConnectionErrorCode =
    params.lastConnectionStatus !== "failed"
      ? undefined
      : params.lastConnectionError !== undefined
        ? params.lastConnectionErrorCode
        : currentEntry?.lastConnectionErrorCode;
  const nextEntry: RemoteWorkspaceSessionEntry = {
    kind: "remote",
    workspacePath: params.workspacePath,
    ...(params.workspacePurpose || currentEntry?.workspacePurpose
      ? {
          workspacePurpose: params.workspacePurpose ?? currentEntry?.workspacePurpose,
        }
      : {}),
    // Bugfix: filesystem MCP 同步需要用“本机 workspace -> 远端 workspace”映射。
    // 远端历史之前只保存远端路径，已连接后的 Settings/Header 入口无法再恢复本机基准路径。
    ...(localWorkspacePath ? { localWorkspacePath } : {}),
    workspaceIdentity: workspaceKey,
    target: nextSnapshot,
    lastOpenedAt: params.touchOpenedAt ? Date.now() : (currentEntry?.lastOpenedAt ?? Date.now()),
    lastConnectionStatus: params.lastConnectionStatus,
    lastConnectionError:
      params.lastConnectionStatus === "failed"
        ? (params.lastConnectionError ?? currentEntry?.lastConnectionError)
        : undefined,
    ...(lastConnectionErrorCode ? { lastConnectionErrorCode } : {}),
  };
  const credentialsToSave: { key: string; value: string }[] = [];

  if (
    params.target.kind === "ssh" &&
    nextSnapshot.kind === "ssh" &&
    params.target.password &&
    nextSnapshot.passwordCredentialKey
  ) {
    credentialsToSave.push({
      key: nextSnapshot.passwordCredentialKey,
      value: params.target.password,
    });
  }

  if (
    params.target.kind === "ssh" &&
    nextSnapshot.kind === "ssh" &&
    params.target.privateKeyPassphrase &&
    nextSnapshot.privateKeyPassphraseCredentialKey
  ) {
    credentialsToSave.push({
      key: nextSnapshot.privateKeyPassphraseCredentialKey,
      value: params.target.privateKeyPassphrase,
    });
  }

  if (
    params.target.kind === "server" &&
    nextSnapshot.kind === "server" &&
    params.target.token &&
    nextSnapshot.tokenCredentialKey
  ) {
    credentialsToSave.push({
      key: nextSnapshot.tokenCredentialKey,
      value: params.target.token,
    });
  }

  return {
    entry: nextEntry,
    previousEntry: currentEntry,
    baseRemoteSessions: params.remoteSessions,
    // 修复原因（2026-12-27）：失败项沿用旧快照，不能把本次尝试的授权写入旧快照引用的存储位置。
    credentialsToSave: params.lastConnectionStatus === "failed" ? [] : credentialsToSave,
    ...projectRemoteWorkspaceSessionChange(params.remoteSessions, currentEntry, nextEntry),
  };
}

export function rebaseRemoteWorkspaceSessionMutation(
  mutation: RemoteWorkspaceSessionMutation,
  remoteSessions: RemoteWorkspaceSessionEntry[],
) {
  // 修复原因（2026-12-27）：异步保存时另一条记录可先提交，整份写回会丢失更新或复活已删除项。
  // 原条目被替换/移除，或换键目标已被别人占用时，本请求失效；否则只合并这一次变更。
  if (mutation.baseRemoteSessions === remoteSessions) return mutation;
  const { previousEntry, entry } = mutation;
  const key = buildWorkspaceSessionKey(entry);
  const ownerOfKey = (entries: readonly RemoteWorkspaceSessionEntry[]) =>
    entries.find((candidate) => buildWorkspaceSessionKey(candidate) === key);
  if ((previousEntry && !remoteSessions.includes(previousEntry)) ||
      ownerOfKey(remoteSessions) !== ownerOfKey(mutation.baseRemoteSessions)) {
    return undefined;
  }
  return projectRemoteWorkspaceSessionChange(remoteSessions, previousEntry, entry);
}

function projectRemoteWorkspaceSessionChange(
  remoteSessions: RemoteWorkspaceSessionEntry[],
  previousEntry: RemoteWorkspaceSessionEntry | null,
  entry: RemoteWorkspaceSessionEntry,
) {
  // Host 确认换键后只替换已核对过的旧对象；保留排序、容量和仍被其它快照引用的自有项。
  const nextRemoteSessions = upsertRemoteWorkspaceSessionEntries(
    previousEntry ? remoteSessions.filter((candidate) => candidate !== previousEntry) : remoteSessions,
    entry,
  );
  const retained = new Set(nextRemoteSessions);
  const sourceOwned = parseRemoteWorkspaceIdentity(buildWorkspaceSessionKey(entry))?.kind === "server";
  const removedKeys = new Set<string>();
  for (const previous of remoteSessions) {
    if (retained.has(previous)) continue;
    for (const key of collectOwnedRemoteWorkspaceCredentialKeys(previous.target)) {
      // 稳定身份接管后，旧版仍需使用旧线路的回滚引用。
      if (sourceOwned && key.startsWith("remote-workspace:remote:") && !key.includes(":remote:server:")) continue;
      removedKeys.add(key);
    }
  }
  return {
    nextRemoteSessions,
    credentialKeysToDelete: unreferencedCredentialKeys(removedKeys, nextRemoteSessions),
  };
}

export function buildPersistedWorkspaceSessionEntries(
  tabs: WindowTabState[],
  remoteSessionsByWorkspaceKey: ReadonlyMap<string, RemoteWorkspaceSessionEntry>,
): PersistedWorkspaceSessionEntry[] {
  return tabs.reduce<PersistedWorkspaceSessionEntry[]>((entries, tab) => {
    if (!isWorkspaceTab(tab)) {
      return entries;
    }

    if (hasRemoteWorkspaceIdentity(tab)) {
      const workspaceKey = buildWorkspaceSessionKey(tab);
      const remoteEntry = remoteSessionsByWorkspaceKey.get(workspaceKey);

      // lastWorkspaceSession 现在是远端 workspace 的唯一持久化来源。
      // 如果这里因为 tab 断连就把 remote 项漏掉，下次启动会直接丢失“手动重连”的入口。
      // 因此只要当前 tab 具有远端身份，就必须写回完整 remote 条目。
      if (!remoteEntry) {
        return entries;
      }

      entries.push(remoteEntry);
      return entries;
    }

    entries.push({
      kind: "local",
      workspacePath: tab.workspacePath,
      ...(tab.workspacePurpose ? { workspacePurpose: tab.workspacePurpose } : {}),
    });
    return entries;
  }, []);
}

export function readPersistedWorkspaceSessionEntries(
  settings: Pick<
    AppSettings,
    | "lastWorkspaceSession"
    | "lastActiveWorkspace"
    | "sourceServerWorkspaceHistory"
    | "connectionProfiles"
    | "remoteConversationWorkspaceBySourceServerId"
  >,
): PersistedWorkspaceSessionEntry[] {
  // 新版只恢复活动执行目录；旧字段仅供首次导入或连接旧 Server 使用。
  if (settings.lastActiveWorkspace !== undefined) {
    return settings.lastActiveWorkspace ? [settings.lastActiveWorkspace] : [];
  }
  const projectAliases = mergeIdentityAliases([
    buildSourceProfileWorkspaceIdentityAliases(
      settings.sourceServerWorkspaceHistory ?? [],
      settings.connectionProfiles ?? [],
    ),
  ]);
  const conversationAliases = buildSourceConversationWorkspaceIdentityAliases(settings);

  const result: PersistedWorkspaceSessionEntry[] = [];
  const remoteIndexByKey = new Map<string, number>();
  for (const entry of settings.lastWorkspaceSession ?? []) {
    if (entry.kind === "local") {
      result.push(entry);
      continue;
    }
    const currentIdentity = resolveRemoteWorkspaceSessionIdentity(entry);
    const aliasKey = `${entry.workspacePath}\0${currentIdentity}`;
    const projectAlias = projectAliases.get(aliasKey);
    const conversationAlias = conversationAliases.get(aliasKey);
    // project history 与 device conversation map 理论上不会声明同一路径；旧数据若冲突，
    // 保持 legacy identity fail-closed，不能把 workspace 猜到任一 Source。
    const stableAlias =
      projectAlias && conversationAlias && projectAlias !== conversationAlias
        ? undefined
        : (projectAlias ?? conversationAlias);
    const normalized = stableAlias
      ? {
          ...entry,
          workspaceIdentity: stableAlias,
          ...(conversationAlias === stableAlias
            ? { workspacePurpose: "conversation" as const }
            : {}),
        }
      : entry;
    const workspaceKey = buildWorkspaceSessionKey(normalized);
    const existingIndex = remoteIndexByKey.get(workspaceKey);
    if (existingIndex === undefined) {
      remoteIndexByKey.set(workspaceKey, result.length);
      result.push(normalized);
      continue;
    }
    const existing = result[existingIndex];
    if (existing?.kind === "remote" && normalized.lastOpenedAt > existing.lastOpenedAt) {
      result[existingIndex] = {
        ...existing,
        ...normalized,
        localWorkspacePath: normalized.localWorkspacePath ?? existing.localWorkspacePath,
      };
    }
  }
  return result;
}

function buildSourceConversationWorkspaceIdentityAliases(
  settings: Pick<AppSettings, "connectionProfiles" | "remoteConversationWorkspaceBySourceServerId">,
): Map<string, string> {
  const candidatesByAlias = new Map<string, Set<string>>();
  for (const profile of settings.connectionProfiles ?? []) {
    const sourceServerId = profile.sourceServerId?.trim();
    if (!sourceServerId || profile.lifecycleState === "retired") {
      continue;
    }
    const workspacePath =
      settings.remoteConversationWorkspaceBySourceServerId?.[sourceServerId]?.workspacePath;
    if (!workspacePath) continue;

    // Bug 原因：rollback writer 必须为旧 Desktop 写 route identity，但 conversation
    // 按合同不进入 project history，reader 过去没有逆映射来源，重启后只能恢复成 pending tab。
    // 这里同时要求已绑定 Profile 的精确 authority 与设备级 canonical path，且只接受唯一 Source。
    const legacyIdentity = buildRemoteWorkspaceIdentity(workspacePath, profile.target);
    const stableIdentity = buildServerRemoteWorkspaceIdentity({
      serverId: sourceServerId,
      workspacePath,
    });
    const aliasKey = `${workspacePath}\0${legacyIdentity}`;
    const candidates = candidatesByAlias.get(aliasKey) ?? new Set<string>();
    candidates.add(stableIdentity);
    candidatesByAlias.set(aliasKey, candidates);
  }

  const aliases = new Map<string, string>();
  for (const [aliasKey, candidates] of candidatesByAlias) {
    if (candidates.size !== 1) continue;
    const stableIdentity = candidates.values().next().value;
    if (stableIdentity) aliases.set(aliasKey, stableIdentity);
  }
  return aliases;
}

function buildSourceProfileWorkspaceIdentityAliases(
  historyEntries: NonNullable<AppSettings["sourceServerWorkspaceHistory"]>,
  profiles: NonNullable<AppSettings["connectionProfiles"]>,
): Map<string, string> {
  const candidatesByAlias = new Map<string, Set<string>>();
  for (const history of historyEntries) {
    const sourceServerId = history.sourceServerId?.trim();
    if (!sourceServerId) continue;
    const stableIdentity = buildServerRemoteWorkspaceIdentity({
      serverId: sourceServerId,
      workspacePath: history.workspacePath,
    });
    for (const profile of profiles) {
      if (
        profile.lifecycleState === "retired" ||
        profile.sourceServerId?.trim() !== sourceServerId
      ) {
        continue;
      }
      const legacyIdentity = buildRemoteWorkspaceIdentity(history.workspacePath, profile.target);
      if (legacyIdentity === stableIdentity) continue;
      const aliasKey = `${history.workspacePath}\0${legacyIdentity}`;
      const candidates = candidatesByAlias.get(aliasKey) ?? new Set<string>();
      candidates.add(stableIdentity);
      candidatesByAlias.set(aliasKey, candidates);
    }
  }

  const aliases = new Map<string, string>();
  for (const [aliasKey, candidates] of candidatesByAlias) {
    if (candidates.size !== 1) continue;
    const stableIdentity = candidates.values().next().value;
    if (stableIdentity) aliases.set(aliasKey, stableIdentity);
  }
  return aliases;
}

function mergeIdentityAliases(
  aliasMaps: readonly ReadonlyMap<string, string>[],
): Map<string, string> {
  const candidatesByAlias = new Map<string, Set<string>>();
  for (const aliasMap of aliasMaps) {
    for (const [aliasKey, stableIdentity] of aliasMap) {
      const candidates = candidatesByAlias.get(aliasKey) ?? new Set<string>();
      candidates.add(stableIdentity);
      candidatesByAlias.set(aliasKey, candidates);
    }
  }
  const aliases = new Map<string, string>();
  for (const [aliasKey, candidates] of candidatesByAlias) {
    if (candidates.size !== 1) continue;
    const stableIdentity = candidates.values().next().value;
    if (stableIdentity) aliases.set(aliasKey, stableIdentity);
  }
  return aliases;
}

export interface RemoteWorkspaceSessionIdentityRekey {
  workspacePath: string;
  previousWorkspaceIdentity: string;
  workspaceIdentity: string;
}

export function projectRemoteWorkspaceSessionIdentityAliases(
  remoteSessions: readonly RemoteWorkspaceSessionEntry[],
  sourceServerWorkspaceHistoryOrSettings:
    | NonNullable<AppSettings["sourceServerWorkspaceHistory"]>
    | Pick<
        AppSettings,
        | "sourceServerWorkspaceHistory"
        | "connectionProfiles"
        | "remoteConversationWorkspaceBySourceServerId"
      >,
): {
  remoteSessions: RemoteWorkspaceSessionEntry[];
  identityRekeys: RemoteWorkspaceSessionIdentityRekey[];
} {
  const sourceServerWorkspaceHistory = Array.isArray(sourceServerWorkspaceHistoryOrSettings)
    ? sourceServerWorkspaceHistoryOrSettings
    : (sourceServerWorkspaceHistoryOrSettings.sourceServerWorkspaceHistory ?? []);
  const settings: Pick<
    AppSettings,
    | "sourceServerWorkspaceHistory"
    | "connectionProfiles"
    | "remoteConversationWorkspaceBySourceServerId"
  > = Array.isArray(sourceServerWorkspaceHistoryOrSettings)
    ? {}
    : sourceServerWorkspaceHistoryOrSettings;
  const aliases = mergeIdentityAliases([
    buildSourceProfileWorkspaceIdentityAliases(
      sourceServerWorkspaceHistory,
      settings.connectionProfiles ?? [],
    ),
    buildSourceConversationWorkspaceIdentityAliases({
      connectionProfiles: settings.connectionProfiles ?? [],
      remoteConversationWorkspaceBySourceServerId:
        settings.remoteConversationWorkspaceBySourceServerId,
    }),
  ]);
  const identityRekeys = remoteSessions.flatMap((entry) => {
    const previousWorkspaceIdentity = resolveRemoteWorkspaceSessionIdentity(entry);
    const workspaceIdentity = aliases.get(`${entry.workspacePath}\0${previousWorkspaceIdentity}`);
    return workspaceIdentity
      ? [
          {
            workspacePath: entry.workspacePath,
            previousWorkspaceIdentity,
            workspaceIdentity,
          },
        ]
      : [];
  });
  const projectedEntries = readPersistedWorkspaceSessionEntries({
    lastWorkspaceSession: [...remoteSessions],
    sourceServerWorkspaceHistory,
    ...(settings.connectionProfiles ? { connectionProfiles: settings.connectionProfiles } : {}),
    ...(settings.remoteConversationWorkspaceBySourceServerId
      ? {
          remoteConversationWorkspaceBySourceServerId:
            settings.remoteConversationWorkspaceBySourceServerId,
        }
      : {}),
  });
  return {
    remoteSessions: projectedEntries.flatMap((entry) => (entry.kind === "remote" ? [entry] : [])),
    identityRekeys,
  };
}

export function getRemoteWorkspaceSessionEntries(
  settings: Pick<
    AppSettings,
    | "lastWorkspaceSession"
    | "sourceServerWorkspaceHistory"
    | "connectionProfiles"
    | "remoteConversationWorkspaceBySourceServerId"
  >,
): RemoteWorkspaceSessionEntry[] {
  return readPersistedWorkspaceSessionEntries(settings).flatMap((entry) =>
    entry.kind === "remote" ? [entry] : [],
  );
}

export function buildRemoteWorkspaceSessionEntryMap(
  entries: readonly RemoteWorkspaceSessionEntry[],
): Map<string, RemoteWorkspaceSessionEntry> {
  return new Map(entries.map((entry) => [buildWorkspaceSessionKey(entry), entry] as const));
}

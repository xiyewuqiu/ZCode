import {
  buildRemoteHostWorkspaceIdentity,
  buildRemoteWorkspaceIdentity,
  parseRemoteWorkspaceIdentity,
  remoteHostIdFromWorkspaceIdentity,
  type AppSettings,
  type PersistedWorkspaceSessionEntry,
} from "@zcode/shared";
import type { VirtualProject } from "#src/project-storage/contract.js";
import type { RemoteProjectDirectory, RemoteProjectHost } from "#src/remote-projects/contract.js";

const key = (entry: PersistedWorkspaceSessionEntry) =>
  entry.kind === "local"
    ? entry.workspacePath
    : entry.workspaceIdentity?.trim() ||
      buildRemoteWorkspaceIdentity(entry.workspacePath, entry.target);

/** 单向兼容投影。输入必须是同一 SQLite 快照，不读取旧集合重建成员。 */
export function projectWorkspaceSettings(
  projects: readonly VirtualProject[],
  directory: RemoteProjectDirectory,
  settings: AppSettings,
): Pick<
  AppSettings,
  "lastActiveWorkspace" | "lastWorkspaceSession" | "recentProjects" | "lastActiveTabIndex"
> {
  const localPaths = [
    ...new Set(
      projects
        .filter((project) => !project.deleted)
        .flatMap((project) => project.roots.map((root) => root.rootPath)),
    ),
  ];
  const lastWorkspaceSession: PersistedWorkspaceSessionEntry[] = localPaths.map(
    (workspacePath) => ({ kind: "local", workspacePath, workspacePurpose: "project" }),
  );
  const hosts = new Map(directory.hosts.map((host) => [host.id, host]));
  const identityOrder = [...localPaths];
  const seen = new Set<string>();
  for (const entry of directory.entries) {
    const host = hosts.get(entry.hostId);
    // 与本地已删项目一致，远端已删除的入口不导出给旧版本。
    if (!host?.target || entry.deleted) continue;
    const paths = entry.roots.map((root) => root.rootPath);
    for (const workspacePath of paths) {
      const stableKey = buildRemoteHostWorkspaceIdentity(host.id, workspacePath);
      if (seen.has(stableKey)) continue;
      seen.add(stableKey);
      identityOrder.push(stableKey);
      const target = host.target;
      // 旧版通过 snapshot 中的实际 credential key 取凭据；不制造无值的镜像 key。
      lastWorkspaceSession.push({
        kind: "remote",
        workspacePath,
        workspaceIdentity: stableKey,
        workspacePurpose: "project",
        target,
        lastOpenedAt: host.lastOpenedAt ?? 0,
        lastConnectionStatus: host.lastConnectionStatus === "failed" ? "failed" : "connected",
      });
    }
  }

  let active = settings.lastActiveWorkspace ?? null;
  if (active?.kind === "remote") {
    const identity = key(active);
    let host: RemoteProjectHost | undefined = hosts.get(
      remoteHostIdFromWorkspaceIdentity(identity) ?? "",
    );
    if (!host && parseRemoteWorkspaceIdentity(identity)?.kind !== "server") {
      const route = remoteHostIdFromWorkspaceIdentity(
        buildRemoteWorkspaceIdentity(active.workspacePath, active.target),
      );
      const matches = directory.hosts.filter(
        (candidate) =>
          candidate.target &&
          remoteHostIdFromWorkspaceIdentity(
            buildRemoteWorkspaceIdentity(active!.workspacePath, candidate.target),
          ) === route,
      );
      if (matches.length === 1) host = matches[0];
    }
    const retained =
      host &&
      directory.entries.some(
        (entry) =>
          entry.hostId === host.id &&
          entry.roots.some((root) => root.rootPath === active!.workspacePath),
      );
    active =
      host?.target && (retained || active.workspacePurpose === "conversation")
        ? {
            ...active,
            target: host.target,
            workspaceIdentity: buildRemoteHostWorkspaceIdentity(host.id, active.workspacePath),
          }
        : null;
  }
  const activeIndex = active ? identityOrder.indexOf(key(active)) : -1;
  return {
    lastActiveWorkspace: active,
    lastWorkspaceSession,
    recentProjects: localPaths.slice(0, 10),
    lastActiveTabIndex: Math.max(0, activeIndex),
  };
}

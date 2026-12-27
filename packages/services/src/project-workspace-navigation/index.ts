import { z } from "zod";
import {
  buildRemoteHostWorkspaceIdentity,
  remoteHostIdFromWorkspaceIdentity,
  resolveWorkspaceKey,
  sameWorkspaceRoutePath,
} from "@zcode/shared";
import type { ProjectTask } from "#src/project/contract.js";
import { readProjectCatalog } from "#src/project-catalog/index.js";
import type {
  ProjectDirectories,
  ProjectNavigationPort,
  ProjectWorkspaceNavigation,
} from "#src/project-workspace-navigation/contract.js";
export type {
  ProjectNavigationRequest,
  ProjectNavigationResult,
  ProjectNavigationPort,
} from "#src/project-workspace-navigation/contract.js";

const requestSchema = z
  .object({
    projectId: z.string().min(1).nullable().optional(),
    hostId: z.string().min(1).optional(),
    draftId: z.string().uuid().optional(),
    reuseDraft: z.boolean().optional(),
    task: z
      .object({ taskId: z.string().min(1), workspaceKey: z.string().min(1) })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    (request) =>
      (!request.task || (request.projectId === undefined && request.draftId === undefined)) &&
      (!request.draftId || !request.projectId) &&
      (!request.reuseDraft || Boolean(request.draftId)),
    "Task navigation cannot prepare a draft",
  );

function assertTaskDirectories(task: ProjectTask, directories: ProjectDirectories): void {
  // 移动只改归属，不能用旧项目的入口批准新项目，也不能把合法的 null 补成同目录项目。
  if (directories.projectId !== task.projectId) throw new Error("project.navigation-stale");
  // 工作树共用项目的绑定目录和身份，只比这两项会漏掉执行目录被替换或丢失。
  if (
    resolveWorkspaceKey(directories) !== resolveWorkspaceKey(task) ||
    (directories.workspaceIdentity?.trim() || undefined) !== (task.workspaceIdentity?.trim() || undefined) ||
    !sameWorkspaceRoutePath(directories.workspacePath, task.workspacePath) ||
    !sameWorkspaceRoutePath(
      directories.cwd ?? directories.workspacePath,
      task.cwd ?? task.workspacePath,
    )
  )
    throw new Error("project.task-directory-mismatch");
}

async function assertDraftProject(
  service: ProjectNavigationPort["projectService"],
  hostId: string,
  directories: ProjectDirectories,
): Promise<void> {
  if (directories.projectId === null) return;
  // prepareSession 检查目录期间另一窗口可以编辑 roots。只对新建复核，不用新根覆盖历史 cwd。
  const projects = await service.readProjects({ hostId });
  const project = projects.find(
    (item) => item.hostId === hostId && item.id === directories.projectId && !item.deleted,
  );
  const primary = project?.roots.find((root) => root.isPrimary);
  if (!project || !primary || !sameWorkspaceRoutePath(primary.rootPath, directories.workspacePath))
    throw new Error("project.navigation-stale");
  const additional = project.roots.filter((root) => !root.isPrimary);
  if (
    additional.length !== directories.additionalDirectories.length ||
    additional.some((root, index) => !sameWorkspaceRoutePath(root.rootPath, directories.additionalDirectories[index]!))
  )
    throw new Error("project.navigation-stale");
}

export function createProjectWorkspaceNavigation(
  port: ProjectNavigationPort,
): ProjectWorkspaceNavigation {
  return {
    async prepare(input) {
      const request = requestSchema.parse(input);
      const hostId = request.hostId ?? "local";
      // 导航必须先有远程项目，不能因设备在线就分配无归属目录和 logical scope。
      if (hostId !== "local" && !request.task && !request.projectId)
        throw new Error("project.remote-project-required");
      const params = {
        hostId,
        ...(request.projectId ? { projectId: request.projectId } : {}),
        ...(request.draftId ? { draftId: request.draftId, reuseDraft: request.reuseDraft } : {}),
      };
      const readTask = async () => {
        const target = request.task;
        if (!target) return undefined;
        const tree = await port.projectService.readTree({ hostId, includeDeleted: true });
        const task = tree.tasks.find(
          (item) =>
            item.hostId === hostId &&
            item.taskId === target.taskId &&
            resolveWorkspaceKey(item) === target.workspaceKey,
        );
        if (!task) throw new Error("project.task-not-found");
        // 路由按 hostId 选权威服务，不能把冲突的远端身份交给另一台设备或本机解析。
        const identity = task.workspaceIdentity?.trim();
        if (identity && remoteHostIdFromWorkspaceIdentity(identity) !== (hostId === "local" ? null : hostId))
          throw new Error("project.task-directory-mismatch");
        if (
          task.projectId !== null &&
          !tree.projects.some((project) => project.id === task.projectId && project.hostId === hostId)
        )
          throw new Error("project.not-retained");
        return task;
      };
      const resolveDirectories = async (task?: ProjectTask) => {
        if (task) {
          const directories = await port.projectService.resolveSessionDirectories(task, hostId);
          assertTaskDirectories(task, directories);
          return directories;
        }
        const directories = await port.projectService.prepareSession(params);
        if (directories.projectId !== (request.projectId ?? null))
          throw new Error("project.navigation-stale");
        await assertDraftProject(port.projectService, hostId, directories);
        return directories;
      };
      if (hostId === "local") return { ...(await resolveDirectories(await readTask())), hostId };

      // 等目录返回后才取 owner，会把旧请求挂到刚重连的新连接。已有任务直接固定初始入口，
      // 不用跨设备项目目录的末次快照替代它（也不为恢复任务查询其它设备）。
      const owner = port.readConnectionOwner(hostId);
      if (!owner) throw new Error("project.host-offline");
      const catalog = request.task ? undefined : await readProjectCatalog(port);
      const before = catalog?.directory ?? (await port.remoteProjectService.readDirectory());
      const host = before.hosts.find((item) => item.id === hostId);
      if (!host?.target || host.connectionStatus !== "online") throw new Error("project.host-offline");
      const assertOwner = () => {
        if (port.readConnectionOwner(hostId) !== owner) throw new Error("project.navigation-stale");
      };
      assertOwner();
      const existing = await readTask();
      const projectId = existing ? existing.projectId : request.projectId;
      if (
        !existing &&
        !catalog?.projects.some((item) => item.id === projectId && item.hostId === hostId)
      )
        throw new Error("project.not-retained");
      const entryIds = new Set(
        before.entries
          .filter((entry) => entry.hostId === hostId && entry.projectId === projectId)
          .map((entry) => entry.id),
      );
      if (projectId && !entryIds.size) throw new Error("project.not-retained");
      const assertMembership = async () => {
        const current = await port.remoteProjectService.readDirectory();
        assertOwner();
        // 连接态与成员可独立变化；旧单根入口升级时还会保留 ID 却改变指向。
        if (
          !current.hosts.some(
            (item) =>
              item.id === hostId &&
              item.membershipId === host.membershipId &&
              item.connectionStatus === "online" &&
              item.target,
          ) ||
          (projectId &&
            !current.entries.some(
              (item) =>
                item.hostId === hostId && item.projectId === projectId && entryIds.has(item.id),
            ))
        )
          throw new Error("project.navigation-stale");
      };
      assertOwner();
      const prepared = await resolveDirectories(existing);
      // ProjectService 已按原任务核对 cwd。受管 worktree 的项目身份可指向另一根目录，
      // 这里只校验 Host，不按 cwd 重建已有身份，也不拿身份中的路径替换实际目录。
      const workspaceIdentity =
        prepared.workspaceIdentity?.trim() ||
        buildRemoteHostWorkspaceIdentity(hostId, prepared.workspacePath).trim();
      if (!prepared.workspacePath.trim() || remoteHostIdFromWorkspaceIdentity(workspaceIdentity) !== hostId)
        throw new Error("project.task-directory-mismatch");
      const directories = { ...prepared, workspaceIdentity };
      await assertMembership();
      // 临时 scope 准备期间任务可被移走，旧入口仍存在不等于任务仍在原项目。
      // 把异步复核放在 Registry 提交前，失败只撤销本次尚未发布的 scope。
      const remote = await port.openRemoteWorkspace({
        host,
        directories,
        owner,
        async assertCurrent() {
          assertOwner();
          const currentTask = await readTask();
          if (currentTask) assertTaskDirectories(currentTask, prepared);
          else await assertDraftProject(port.projectService, hostId, prepared);
          await assertMembership();
        },
      });
      // 复用已有 scope 也可能等待旧 wrapper 释放。回包不能替换已准入的项目或连接代。
      assertOwner();
      if (
        (remote.workspaceIdentity !== undefined && remote.workspaceIdentity.trim() !== workspaceIdentity) ||
        (remote.workspacePath !== undefined && !sameWorkspaceRoutePath(remote.workspacePath, prepared.workspacePath))
      )
        throw new Error("project.navigation-stale");
      return { ...directories, hostId, remote };
    },
  };
}

import type { DatabaseSync } from "node:sqlite";
import {
  resolveWorkspaceKey,
  parseRemoteWorkspaceIdentity,
  remoteHostIdFromWorkspaceIdentity,
} from "@zcode/shared";

export const OWNERSHIP_DECIDED = 1;

function hostForWorkspace(workspaceKey: string): { hostId: string; kind: string } {
  const parsed = parseRemoteWorkspaceIdentity(workspaceKey);
  return {
    hostId: remoteHostIdFromWorkspaceIdentity(workspaceKey) ?? "local",
    kind: parsed?.kind ?? "local",
  };
}

export function ensureHost(db: DatabaseSync, workspaceKey: string, ownerHostId?: string): string {
  const { hostId, kind } = ownerHostId
    ? { hostId: ownerHostId, kind: ownerHostId === "local" ? "local" : "server" }
    : hostForWorkspace(workspaceKey);
  db.prepare(
    "INSERT OR IGNORE INTO hosts(host_id,kind,position) VALUES(?,?,(SELECT count(*) FROM hosts))",
  ).run(hostId, kind);
  return hostId;
}

function uniqueRootProject(db: DatabaseSync, hostId: string, rootPath: string): string | null {
  const projects = db
    .prepare(`SELECT p.project_id FROM projects p JOIN project_roots r USING(project_id)
    WHERE p.host_id=? AND p.deleted=0 AND r.root_path=? LIMIT 2`)
    .all(hostId, rootPath) as { project_id: string }[];
  return projects.length === 1 ? projects[0]!.project_id : null;
}

interface InheritedWorktreePlacement {
  rootPath: string;
  worktreeRoot: string;
  executionDirectories: string | null;
}

/**
 * 同目录 fork 子任务的 cwd 唯一来自父行。子任务行有两个首次写入点（CLI 首次上报、App Control
 * 分叉预留），两处都在各自写事务中调用这里；父任务不在 worktree 中时返回 null，沿用普通规则。
 * 附加目录一并继承，避免按项目 roots 推导时把源仓库交给 worktree 任务（I3）。
 */
export function readInheritedWorktreePlacement(
  db: DatabaseSync,
  parent: { workspaceKey: string; hostId: string; taskId: string },
): InheritedWorktreePlacement | null {
  const row = db
    .prepare(
      "SELECT root_path,worktree_root,execution_directories FROM tasks WHERE workspace_key=? AND task_id=? AND host_id=?",
    )
    .get(parent.workspaceKey, parent.taskId, parent.hostId) as
    | {
        root_path: string | null;
        worktree_root: string | null;
        execution_directories: string | null;
      }
    | undefined;
  if (!row || row.worktree_root === null || row.root_path === null) return null;
  return {
    rootPath: row.root_path,
    worktreeRoot: row.worktree_root,
    executionDirectories: row.execution_directories,
  };
}

/** 新版本插入身份和首次归属，不借旧列生成 CLI 事实。调用方与 INSERT 共用写事务。 */
export function admitTaskIdentity(
  db: DatabaseSync,
  task: {
    workspacePath: string;
    workspaceIdentity?: string;
    taskId: string;
    forkedFromTaskId?: string;
  },
  ownerHostId?: string,
): void {
  const key = resolveWorkspaceKey(task);
  const hostId = ensureHost(db, key, ownerHostId);
  // 已接纳的归属（含 NULL）只由用户组织操作改变；重复事实不能重新继承父项目。
  const existing = db
    .prepare(
      "SELECT host_id,project_id,ownership_decided,forked_from_task_id FROM tasks WHERE workspace_key=? AND task_id=?",
    )
    .get(key, task.taskId) as
    | {
        host_id: string | null;
        project_id: string | null;
        ownership_decided: number;
        forked_from_task_id: string | null;
      }
    | undefined;
  if (!existing) return;
  if (existing.host_id != null) return;

  let projectId: string | null;
  // 同目录 fork 的子会话与父会话共用 cwd；父任务在受管 worktree 中时，cwd 不等于 workspace_path。
  let worktreePlacement: InheritedWorktreePlacement | null = null;
  if (task.forkedFromTaskId) {
    // Bug 原因：共享 cwd 的项目不唯一，按 root 推断会丢失 fork 归属；父行是唯一事实源。
    // 与子行 INSERT 共用事务，限制同 Host/workspace；父归属不可用时回滚，不能固化为 NULL。
    const parent = db
      .prepare(`SELECT t.project_id,p.project_id AS resolved_project_id
      FROM tasks t LEFT JOIN projects p ON p.project_id=t.project_id AND p.host_id=t.host_id
      WHERE t.workspace_key=? AND t.task_id=? AND t.host_id=? AND t.ownership_decided=?`)
      .get(key, task.forkedFromTaskId, hostId, OWNERSHIP_DECIDED) as
      | { project_id: string | null; resolved_project_id: string | null }
      | undefined;
    if (!parent || (parent.project_id !== null && parent.resolved_project_id === null))
      throw new Error(`Fork parent ownership is unavailable: ${task.forkedFromTaskId}`);
    projectId = parent.project_id;
    // Bug 原因：子行曾一律写 root_path=workspace_path，worktree 任务"在当前 worktree 中分叉"
    // 的子任务 cwd 被记成项目主目录，Git 面板、终端、文件树都作用到主目录，删除 worktree 时也
    // 看不到它。CLI 中子会话的 directory 继承父会话，Host 的 cwd 同样从父行继承（worktree.md §3.6）。
    worktreePlacement = readInheritedWorktreePlacement(db, {
      workspaceKey: key,
      hostId,
      taskId: task.forkedFromTaskId,
    });
  } else {
    projectId = uniqueRootProject(db, hostId, task.workspacePath);
  }
  if (worktreePlacement) {
    db.prepare(
      "UPDATE tasks SET host_id=?,root_path=?,worktree_root=?,execution_directories=?,project_id=?,ownership_decided=? WHERE workspace_key=? AND task_id=? AND host_id IS NULL",
    ).run(
      hostId,
      worktreePlacement.rootPath,
      worktreePlacement.worktreeRoot,
      worktreePlacement.executionDirectories,
      projectId,
      OWNERSHIP_DECIDED,
      key,
      task.taskId,
    );
    return;
  }
  db.prepare(
    "UPDATE tasks SET host_id=?,root_path=workspace_path,project_id=?,ownership_decided=? WHERE workspace_key=? AND task_id=? AND host_id IS NULL",
  ).run(hostId, projectId, OWNERSHIP_DECIDED, key, task.taskId);
  if (task.forkedFromTaskId) {
    // 首次事实与 ACK 任一先到，都继承父任务已经固化的执行目录。
    db.prepare(`UPDATE tasks SET execution_directories=(SELECT execution_directories FROM tasks
      WHERE workspace_key=? AND task_id=? AND host_id=? AND root_path=?)
      WHERE workspace_key=? AND task_id=? AND execution_directories IS NULL`).run(
      key,
      task.forkedFromTaskId,
      hostId,
      task.workspacePath,
      key,
      task.taskId,
    );
  }
}

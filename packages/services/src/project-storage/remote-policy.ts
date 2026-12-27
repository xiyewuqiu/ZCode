import { isAbsolute, relative } from "node:path";
import type { VirtualProject } from "#src/project-storage/contract.js";

// 修复原因（2026-12-27）：预留与远端复核各写了一遍 cwd 边界，统一沿用原判据，允许根本身，拒绝 .. 前缀和跨盘路径。
function isCwdInWorktree(worktreeRoot: string, cwd: string): boolean {
  const relativeCwd = relative(worktreeRoot, cwd);
  return !relativeCwd.startsWith("..") && !isAbsolute(relativeCwd);
}

/**
 * worktree 任务的放置：workspace 是项目，cwd 位于受管 worktree 内（docs/git/worktree.md §6.6.1）。
 * 只允许有项目归属、cwd 在 worktree 根内的组合；其他组合说明调用方装配错误，直接拒绝。
 * 本地与远程相同（§3.13）：远程项目的 Host 是 Source Server Core，worktree 在它所在的机器上。
 */
export function resolveWorktreePlacement(input: {
  projectId: string | null;
  cwd?: string;
  worktreeRoot?: string;
}): { cwd: string; worktreeRoot: string } | null {
  if (input.cwd === undefined && input.worktreeRoot === undefined) return null;
  if (!input.cwd || !input.worktreeRoot) throw new Error("project.worktree-placement-incomplete");
  if (!input.projectId) throw new Error("project.worktree-requires-project");
  if (!isCwdInWorktree(input.worktreeRoot, input.cwd))
    throw new Error("project.worktree-cwd-outside-root");
  return { cwd: input.cwd, worktreeRoot: input.worktreeRoot };
}

/** 远端限制必须依据持库宿主，不能让请求中的 hostId 或 addMissingRoot 绕过。 */
export function assertRemoteProjectRoots(
  ownerHostId: string | undefined,
  roots: readonly string[],
  previous?: VirtualProject,
): void {
  if (!ownerHostId || ownerHostId === "local") return;
  if (roots.length !== 1) throw new Error("project.remote-single-root-required");
  if (previous && (previous.roots.length !== 1 || previous.roots[0]?.rootPath !== roots[0]))
    throw new Error("project.remote-root-immutable");
}

/**
 * 新建、移动和恢复共用约束；固定执行配置也不能给远端会话增加第二个目录。
 * cwd 只能是项目 root，或者该 root 映射到任务受管 worktree 后的路径（docs/git/worktree.md §6.6.1、§3.13）：
 * `<worktreeRoot>/<root 相对源仓库的路径>`。worktree 中的路径由 Host 在预留时写入，这里只核对它确实
 * 位于该任务的 worktree 根内，不接受其他目录。
 */
export function assertRemoteTaskDirectories(
  ownerHostId: string | undefined,
  project: VirtualProject | null | undefined,
  cwd: string,
  additionalDirectories: readonly string[] = [],
  worktreeRoot?: string | null,
): void {
  if (!ownerHostId || ownerHostId === "local") return;
  if (!project) throw new Error("project.remote-project-required");
  assertRemoteProjectRoots(
    ownerHostId,
    project.roots.map((root) => root.rootPath),
  );
  if (additionalDirectories.length) throw new Error("project.remote-single-root-required");
  if (project.roots[0]?.rootPath === cwd) return;
  if (worktreeRoot && isCwdInWorktree(worktreeRoot, cwd)) return;
  throw new Error("project.cwd-not-in-roots");
}

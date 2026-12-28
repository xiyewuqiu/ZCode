import { createHash } from "node:crypto";
import { lstat, readlink, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { isRemoteWorkspaceIdentity } from "@zcode/shared";
import { isPathWithin } from "@zcode/shared/node";
import { normalizeToolPathForComparison } from "../../tool/path-normalization.js";
import type { FileTouchWorkspace } from "./contract.types.js";

const MAX_LINK_HOPS = 40;

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalized(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

export function exchangeRoot(workspace: FileTouchWorkspace): string {
  const base = process.env.ZCODE_DATA_BASE_DIR?.trim() || process.env.HOME?.trim() || homedir();
  return resolve(workspace.exchangeRoot ?? join(base, ".zcode", "v2", "file-touch-v1"));
}

/** 磁盘已按执行端数据根隔离；进程内复用也必须区分它，不能借用另一根的监听和目标。 */
export function bindingKey(workspace: FileTouchWorkspace): string {
  return JSON.stringify([normalized(exchangeRoot(workspace)), scopeKey(workspace)]);
}

export function scopeKey(workspace: FileTouchWorkspace): string {
  const root = normalized(resolve(workspace.workspaceDirectory));
  return hash(JSON.stringify([
    workspace.workspaceIdentity?.trim() || normalized(resolve(workspace.workspacePath || root)),
    root,
    workspace.remoteSessionId?.trim() || null,
  ]));
}

export function pathKey(path: string): string {
  return hash(normalized(path));
}

export function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

async function statIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (missing(error)) return;
    throw error;
  }
}

// 删除后文件/父目录可能已不存在。只解析最近存在的祖先；悬空链接的 realpath 必须失败，不能当成普通缺失路径。
async function canonicalPath(absolute: string): Promise<string> {
  let ancestor = absolute;
  while (!(await statIfPresent(ancestor))) {
    const parent = dirname(ancestor);
    if (parent === ancestor) throw new Error("File touch has no accessible ancestor");
    ancestor = parent;
  }
  return resolve(await realpath(ancestor), relative(ancestor, absolute));
}

/** realpath 会折叠整条链接链；逐跳检查中途进入另一工作树又返回的路径。 */
async function collectRoute(
  root: string, absolute: string, actualRoot: string, actualExecution: string, parents: Set<string>,
): Promise<boolean> {
  let pending = relative(root, absolute).split(sep);
  let directory = actualRoot;
  let hops = 0;
  while (pending.length) {
    const part = pending.shift()!;
    if (normalized(part) === ".git") return false;
    const candidate = join(directory, part);
    if (!(await statIfPresent(candidate))?.isSymbolicLink()) {
      if (pending.length) parents.add(candidate);
      directory = candidate;
      continue;
    }
    if (++hops > MAX_LINK_HOPS) return false;
    const link = await readlink(candidate);
    let destination = resolve(directory, process.platform === "win32" ? normalizeToolPathForComparison(link) : link);
    if (isPathWithin(root, destination) || destination === root) {
      destination = resolve(actualRoot, relative(root, destination));
    }
    if (destination !== actualRoot && !isPathWithin(actualRoot, destination)) return false;
    if (isPathWithin(actualExecution, candidate) && destination !== actualExecution &&
        !isPathWithin(actualExecution, destination)) return false;
    pending = [...relative(actualRoot, destination).split(sep).filter(Boolean), ...pending];
    directory = actualRoot;
  }
  return true;
}

/** 只接受本机已有的候选路径。绝不把对端输入当成路径交给文件系统或权限服务。 */
export async function authorizePath(
  workspace: FileTouchWorkspace,
  path: string,
  canRead: (paths: readonly string[]) => Promise<boolean>,
  executionRoot?: string,
): Promise<{ path: string; key: string } | undefined> {
  // 修复原因（2026-12-27）：权限端口等待期间链接可能改指或新增嵌套仓库。旧授权不能沿用到新路由。
  const requested = await inspectPath(workspace, path, executionRoot);
  if (!requested || !(await canRead(requested.forms))) return;
  const current = await inspectPath(workspace, path, executionRoot);
  if (!current || requested.route !== current.route || requested.key !== current.key) return;
  return { path: current.path, key: current.key };
}

async function inspectPath(workspace: FileTouchWorkspace, path: string, executionRoot?: string) {
  // 直接使用绑定索引时也不能拿缺失的远端身份回退到本地同名目录。
  const identity = workspace.workspaceIdentity?.trim();
  const connection = workspace.remoteSessionId?.trim();
  if ((connection && !identity) || (!connection && isRemoteWorkspaceIdentity(identity ?? ""))) return;
  const root = resolve(workspace.workspaceDirectory);
  const execution = resolve(executionRoot ?? root);
  const absolute = resolve(root, path);
  if (!isPathWithin(root, absolute) || !isPathWithin(execution, absolute)) return;
  const [actualRoot, actualExecution, actual] = await Promise.all([
    realpath(root), realpath(execution), canonicalPath(absolute),
  ]);
  if (!isPathWithin(actualRoot, actual) || !isPathWithin(actualExecution, actual)) return;
  const localPath = relative(actualRoot, actual).split(sep).join("/");
  // 最终 realpath 和字面路径都可能在父仓，途中的目录链接却穿过了另一棵 worktree。
  const parents = new Set<string>();
  for (const [boundary, candidate] of [[root, absolute], [actualRoot, actual]] as const) {
    if (normalized(relative(boundary, candidate)).split(sep).includes(".git")) return;
    for (let parent = dirname(candidate); isPathWithin(boundary, parent); parent = dirname(parent)) {
      parents.add(parent);
    }
  }
  if (!(await collectRoute(root, absolute, actualRoot, actualExecution, parents))) return;
  for (const parent of parents) if (await statIfPresent(join(parent, ".git"))) return;
  const forms = [...new Set([path, absolute, actual, localPath, relative(root, absolute), relative(execution, absolute)])];
  const route = JSON.stringify([bindingKey(workspace), actualRoot, actualExecution, actual, [...parents]]);
  // 注册时不做 IO；在已授权路径上绑定物理根。普通根沿用 v1 摘要，链接改指后不能复用旧编辑代。
  const key = normalized(root) === normalized(actualRoot)
    ? pathKey(localPath)
    : hash(JSON.stringify([normalized(actualRoot), normalized(localPath)]));
  return { path: localPath, key, forms, route };
}

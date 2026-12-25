/**
 * 工作区索引开关注册表（v3 M4：索引默认关闭，按工作区显式启用）。
 *
 * 为什么开关必须落在索引根目录而不是桌面 `settings.json`：
 * 索引根是 Host、CLI、TUI 三个进程共享的（`resolveSharedContextIndexRootDir`），
 * 只有把开关和 `context-v2.sqlite` 放在同一个目录下，所有进程才看得到同一份事实。
 * 放进桌面设置文件时 CLI 永远读不到，`search_symbols` 之类的工具就无法在索引缺席时
 * 给出「去设置页开启」这种可执行提示。
 *
 * 为什么默认关闭：建库是重 IO（大仓库分钟级扫盘 + Tree-sitter 解析 + SQLite 写入）。
 * 「打开项目」「查询状态」「挂载 TUI」都不是用户要求索引的信号；只有用户在
 * Settings → Context Engine 里对某个工作区点「启用索引」才算显式同意。
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

/** 与 `context-v2.sqlite` 同级的开关文件；索引根迁移时一起搬走。 */
export const INDEX_SETTINGS_FILE = "index-settings.json";
/** 文件结构版本；未知版本一律按「全部未启用」处理，绝不猜测未来字段。 */
export const INDEX_SETTINGS_VERSION = 1;

export interface WorkspaceIndexEntry {
  enabled: boolean;
  /** 最近一次切换时间（Unix 毫秒），仅用于展示与排查。 */
  updatedAt: number;
}

export interface IndexSettings {
  version: number;
  workspaces: Record<string, WorkspaceIndexEntry>;
}

function emptySettings(): IndexSettings {
  // 每次返回新对象：调用方可能往 workspaces 里写，共享常量会被串改。
  return { version: INDEX_SETTINGS_VERSION, workspaces: {} };
}

/**
 * 工作区缓存目录键：sha256(规范化绝对路径) 前 16 位。
 *
 * 必须与 `ContextIndexer.resolveWorkspaceCacheDir` 的规则逐字一致（Windows 小写），
 * 否则开关指向的 key 与实际索引目录对不上——表现就是「启用后仍然是未启用」。
 */
export function resolveWorkspaceIndexKey(workspacePath: string): string {
  const resolved = resolve(workspacePath);
  const canonical = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

function settingsPathOf(indexRoot: string): string {
  return join(resolve(indexRoot), INDEX_SETTINGS_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 解析开关文件；缺失/损坏/版本不符一律「全部未启用」。
 *
 * 这里刻意不抛错：损坏的开关文件不能让工具调用崩掉，也不能被当成「已启用」而
 * 偷偷建库——两种错误里，默认关闭是安全的那一种。
 */
function parseSettings(raw: string): IndexSettings {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return emptySettings();
    if (parsed.version !== INDEX_SETTINGS_VERSION || !isRecord(parsed.workspaces)) {
      return emptySettings();
    }
    const workspaces: Record<string, WorkspaceIndexEntry> = {};
    for (const [key, value] of Object.entries(parsed.workspaces)) {
      if (!isRecord(value) || typeof value.enabled !== "boolean") continue;
      workspaces[key] = {
        enabled: value.enabled,
        updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
      };
    }
    return { version: INDEX_SETTINGS_VERSION, workspaces };
  } catch {
    return emptySettings();
  }
}

/** 同步读开关文件（工具门禁用）。不做进程内缓存：Host 切换后 CLI 必须立刻看到。 */
function readSettingsSync(indexRoot: string): IndexSettings {
  try {
    return parseSettings(readFileSync(settingsPathOf(indexRoot), "utf-8"));
  } catch {
    return emptySettings();
  }
}

/**
 * 某工作区是否已启用索引。缺省 **false**；磁盘上存在 `context-v2.sqlite`
 * 不代表已启用——那是历史遗留数据，不是用户的当前意图。
 */
export function isIndexEnabled(indexRoot: string, workspacePath: string): boolean {
  if (!workspacePath.trim()) return false;
  return readSettingsSync(indexRoot).workspaces[resolveWorkspaceIndexKey(workspacePath)]?.enabled === true;
}

/** 异步读全量开关（管理页列「已启用 / 未启用」用）；缺失或损坏返回空表。 */
export async function readIndexSettings(indexRoot: string): Promise<IndexSettings> {
  try {
    return parseSettings(await readFile(settingsPathOf(indexRoot), "utf-8"));
  } catch {
    return emptySettings();
  }
}

/**
 * 同一进程内的写串行化：`setIndexEnabled` 是「读整份 JSON → 改一个 key → 原子回写」，
 * 两个并发切换各读旧值再各自回写，后写的会覆盖先写的（丢开关）。
 */
const writeChains = new Map<string, Promise<void>>();

/** 先写同目录临时文件再 rename：读者要么看到旧整份，要么看到新整份，不会读到半份 JSON。 */
async function writeSettings(indexRoot: string, settings: IndexSettings): Promise<void> {
  const root = resolve(indexRoot);
  await mkdir(root, { recursive: true });
  const target = settingsPathOf(root);
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, `${JSON.stringify(settings, null, 2)}\n`, "utf-8");
  await rename(temp, target);
}

/** 落一个工作区的开关。写入前重新读盘，避免覆盖其它进程刚写入的条目。 */
export async function setIndexEnabled(
  indexRoot: string,
  workspacePath: string,
  enabled: boolean,
): Promise<void> {
  const key = resolveWorkspaceIndexKey(workspacePath);
  const chainKey = settingsPathOf(indexRoot);
  const previous = writeChains.get(chainKey) ?? Promise.resolve();
  const task = previous
    .catch(() => undefined)
    .then(async () => {
      const settings = await readIndexSettings(indexRoot);
      settings.workspaces[key] = { enabled, updatedAt: Date.now() };
      await writeSettings(indexRoot, settings);
    });
  writeChains.set(chainKey, task);
  try {
    await task;
  } finally {
    if (writeChains.get(chainKey) === task) writeChains.delete(chainKey);
  }
}

/** 删除索引时一并摘掉开关条目，避免「库没了却还显示已启用」。 */
export async function forgetIndexEntry(indexRoot: string, workspacePath: string): Promise<void> {
  const key = resolveWorkspaceIndexKey(workspacePath);
  const chainKey = settingsPathOf(indexRoot);
  const previous = writeChains.get(chainKey) ?? Promise.resolve();
  const task = previous
    .catch(() => undefined)
    .then(async () => {
      const settings = await readIndexSettings(indexRoot);
      if (!settings.workspaces[key]) return;
      delete settings.workspaces[key];
      await writeSettings(indexRoot, settings);
    });
  writeChains.set(chainKey, task);
  try {
    await task;
  } finally {
    if (writeChains.get(chainKey) === task) writeChains.delete(chainKey);
  }
}

/**
 * 迁移索引根时把开关文件一起搬到新根。
 *
 * 漏掉这一步的后果：库搬过去了、开关还在旧根，所有工作区瞬间变成「未启用」，
 * 用户看到的是「迁移把索引弄丢了」。开关为空时不新建文件，避免制造空壳。
 */
export async function copyIndexSettings(sourceRoot: string, targetRoot: string): Promise<void> {
  const settings = await readIndexSettings(sourceRoot);
  if (Object.keys(settings.workspaces).length === 0) return;
  await writeSettings(targetRoot, settings);
}

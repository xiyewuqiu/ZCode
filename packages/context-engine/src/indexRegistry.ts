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
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isRemoteWorkspaceIdentity } from "@zcode/shared";
import { atomicWritePrivateTextFile, isPathWithin, withFileLock } from "@zcode/shared/node";

/** 与 `context-v2.sqlite` 同级的开关文件；索引根迁移时一起搬走。 */
export const INDEX_SETTINGS_FILE = "index-settings.json";
/** 文件结构版本；未知版本一律按「全部未启用」处理，绝不猜测未来字段。 */
export const INDEX_SETTINGS_VERSION = 1;

export interface WorkspaceIndexEntry {
  enabled: boolean;
  /** 最近一次切换时间（Unix 毫秒），仅用于展示与排查。 */
  updatedAt: number;
  /** 最近的启用代；关闭后仅作清盘复核，不能凭此字段放行。旧版缺省按 legacy 兼容。 */
  enablementId?: string;
}

export interface IndexSettings {
  version: number;
  workspaces: Record<string, WorkspaceIndexEntry>;
}

function emptySettings(): IndexSettings {
  // 每次返回新对象：调用方可能往 workspaces 里写，共享常量会被串改。
  return { version: INDEX_SETTINGS_VERSION, workspaces: {} };
}

/** 只规范化本机路径；同一 Windows 索引根的写入必须进入同一条锁队列。 */
function canonicalPathOf(path: string): string {
  // 空根交给 resolve 会误用当前进程的 cwd，读到或改掉别的工作区的开关。
  if (!path.trim()) throw new Error("Index root or workspace path is required");
  const resolved = resolve(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** 工作区开关和缓存目录共用同一个 SHA-256 前 16 位键。 */
export function resolveWorkspaceIndexKey(workspacePath: string): string {
  // 远端身份已包含所属 Host，不能让本机 cwd 或 Windows 大小写折叠改变它。
  // 只有身份去首尾空白；本机路径两端的空格可能属于目录名，必须沿用原来的磁盘键。
  const identity = workspacePath.trim();
  const key = isRemoteWorkspaceIdentity(identity) ? identity : canonicalPathOf(workspacePath);
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function settingsPathOf(indexRoot: string): string {
  return join(canonicalPathOf(indexRoot), INDEX_SETTINGS_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isWorkspaceIndexEntry(value: unknown): value is WorkspaceIndexEntry {
  // v1 只有授权代可缺省。把缺失的 updatedAt 补成 0 会让残缺条目在重启后重新放行。
  return (
    isRecord(value) &&
    typeof value.enabled === "boolean" &&
    typeof value.updatedAt === "number" &&
    Number.isFinite(value.updatedAt) &&
    value.updatedAt >= 0 &&
    (value.enablementId === undefined ||
      (typeof value.enablementId === "string" && value.enablementId.trim().length > 0))
  );
}

/** 只读门禁会把解析失败降为未启用；修改时必须上报，不能拿空表覆盖未知版本。 */
function parseSettings(raw: string): IndexSettings {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed) || parsed.version !== INDEX_SETTINGS_VERSION || !isRecord(parsed.workspaces)) {
    throw new Error(`Invalid or unsupported ${INDEX_SETTINGS_FILE}`);
  }
  const workspaces: Record<string, WorkspaceIndexEntry> = {};
  for (const [key, value] of Object.entries(parsed.workspaces)) {
    if (!/^[0-9a-f]{16}$/.test(key) || !isWorkspaceIndexEntry(value)) {
      throw new Error(`Invalid workspace entry in ${INDEX_SETTINGS_FILE}`);
    }
    // 保留同版本的扩展字段，切换一个工作区不能顺手改写其他条目。
    workspaces[key] = value;
  }
  return { ...parsed, version: INDEX_SETTINGS_VERSION, workspaces };
}

/** 同步读开关文件（工具门禁用）。不做进程内缓存：Host 切换后 CLI 必须立刻看到。 */
function readSettingsSync(indexRoot: string): IndexSettings {
  try {
    return parseSettings(readFileSync(settingsPathOf(indexRoot), "utf-8"));
  } catch {
    return emptySettings();
  }
}

// 旧版没有 enablementId，读取和删除复核必须认同一个既有代，不能用 updatedAt 推断。
function enablementOf(entry: WorkspaceIndexEntry | undefined): string | undefined {
  return entry?.enabled === true ? entry.enablementId ?? "legacy" : undefined;
}

/** 返回当前启用代；缺失、损坏、关闭都返回 undefined。 */
export function getIndexEnablementId(indexRoot: string, workspacePath: string): string | undefined {
  if (!workspacePath.trim()) return undefined;
  return enablementOf(readSettingsSync(indexRoot).workspaces[resolveWorkspaceIndexKey(workspacePath)]);
}

/**
 * 某工作区是否已启用索引。缺省 **false**；磁盘上存在 `context-v2.sqlite`
 * 不代表已启用——那是历史遗留数据，不是用户的当前意图。
 */
export function isIndexEnabled(indexRoot: string, workspacePath: string): boolean {
  return getIndexEnablementId(indexRoot, workspacePath) !== undefined;
}

/** 异步读全量开关（管理页列「已启用 / 未启用」用）；缺失或损坏返回空表。 */
export async function readIndexSettings(indexRoot: string): Promise<IndexSettings> {
  try {
    return parseSettings(await readFile(settingsPathOf(indexRoot), "utf-8"));
  } catch {
    return emptySettings();
  }
}

/** 更新时只有 ENOENT 表示首次写入；权限错误、暂时的 IO 故障等不能被当成空表。 */
async function readSettingsForUpdate(filePath: string): Promise<IndexSettings | undefined> {
  try {
    return parseSettings(await readFile(filePath, "utf-8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

type SettingsUpdate = (
  current: IndexSettings | undefined,
) => IndexSettings | undefined | Promise<IndexSettings | undefined>;

// 只标记清盘回调自身的异步调用链；其他请求仍由共享锁排队，不会被误判为重入。
const cleanupScope = new AsyncLocalStorage<{ active: boolean }>();

/** 同一根的所有写入都必须先拿共享文件锁，再重读整份 JSON。 */
async function updateSettings(target: string, update: SettingsUpdate, onCommitted?: () => void): Promise<void> {
  await withSettingsLocks([target], async (assertOwned) => {
    const current = await readSettingsForUpdate(target);
    // update 可能执行不可逆的清盘。读取完成后与真正发布 JSON 前都必须仍持有原锁。
    await assertOwned();
    const next = await update(current);
    if (next) {
      await atomicWritePrivateTextFile(target, `${JSON.stringify(next, null, 2)}\n`, undefined, assertOwned);
    }
    // 修复原因（2026-12-27）：解锁后新代可先启用再关闭，事后读 enabled 无法判定原代是否还能发布。
    // 原锁内确认提交（或已清盘），同步投递，不在锁内等待订阅者或再次选择清盘目标。
    if (!next || onCommitted) await assertOwned();
    onCommitted?.();
  });
}

/**
 * 根迁移要按稳定顺序拿源、目标两把锁，避免两个迁移方向互相等待；所有锁都由
 * withFileLock 的 finally 释放。只在这里编排锁，不嵌套 updateSettings，避免重复拿锁。
 */
async function withSettingsLocks<T>(
  filePaths: readonly string[],
  operation: (assertOwned: () => Promise<void>) => Promise<T>,
): Promise<T> {
  // withFileLock 的进程内 FIFO 不可重入。清盘中再等开关写入会卡在自己的队尾，
  // 永远到不了释放文件锁的 finally；嵌套迁移也会破坏下方的全局取锁顺序。
  if (cleanupScope.getStore()?.active) {
    throw new Error("Cannot mutate index settings during index cleanup");
  }
  const ordered = [...new Set(filePaths)].sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );

  const owners: Array<() => Promise<void>> = [];
  const assertOwned = async (): Promise<void> => {
    // 迁移等待目标锁时源锁也可能被替换，不能只核对最后一把。
    await Promise.all(owners.map((check) => check()));
  };
  const acquire = (index: number): Promise<T> => {
    const filePath = ordered[index];
    if (!filePath) return operation(assertOwned);
    return withFileLock(filePath, (check) => {
      owners.push(check);
      return acquire(index + 1);
    });
  };

  return acquire(0);
}

// undefined 表示普通开关操作，null 则明确表示删除准入时没有条目；不能和旧版无代号条目合并。
type DeletionTarget = Readonly<WorkspaceIndexEntry> | null;

/** 删除是写命令。准入快照不能用只读列表的空表兜底，只有 ENOENT 或确无条目才表示缺席。 */
export async function readIndexDeletionTarget(indexRoot: string, workspacePath: string): Promise<DeletionTarget> {
  const key = resolveWorkspaceIndexKey(workspacePath);
  return (await readSettingsForUpdate(settingsPathOf(indexRoot)))?.workspaces[key] ?? null;
}

function assertDeletionTarget(entry: WorkspaceIndexEntry | undefined, expected: DeletionTarget): void {
  if ((entry === undefined) !== (expected === null) || entry?.enablementId !== expected?.enablementId) {
    throw new Error("Cannot delete an index whose authorization changed");
  }
}

/** 落一个工作区的开关。删除撤权时需提供准入快照，等待写锁期间不允许误关新代。 */
export async function setIndexEnabled(
  indexRoot: string,
  workspacePath: string,
  enabled: boolean,
  deletionTarget?: DeletionTarget,
): Promise<void> {
  if (!workspacePath.trim()) throw new Error("workspacePath is required to set index status");
  if (typeof enabled !== "boolean") throw new TypeError("Index status must be a boolean");
  const key = resolveWorkspaceIndexKey(workspacePath);
  await updateSettings(settingsPathOf(indexRoot), (settings = emptySettings()) => {
    // 缺条目就是关闭，迟到的禁用不能重新写出删除掉的条目；重复启用则原样保留旧代。
    const previous = settings.workspaces[key];
    // 前一个删除可能已摘掉条目。此时无权可撤，是否已清盘由 forgetIndexEntry 在锁内确认。
    if (!previous && !enabled) return undefined;
    if (deletionTarget !== undefined) assertDeletionTarget(previous, deletionTarget);
    if (previous?.enabled === enabled) return undefined;
    // disabled 条目保留刚撤销的代号，以便清盘识别等锁期间的「关 → 开 → 关」。
    // 只有 enabled=true 才授权；重新启用永远生成新代，不复用关闭前的值或时间戳。
    settings.workspaces[key] = {
      ...previous,
      enabled,
      updatedAt: Date.now(),
      ...(enabled ? { enablementId: randomUUID() } : {}),
    };
    return settings;
  });
}

/** 删除索引时一并摘掉开关条目，避免「库没了却还显示已启用」。 */
export async function forgetIndexEntry(
  indexRoot: string,
  workspacePath: string,
  beforeForget?: () => Promise<void>,
  deletionTarget?: DeletionTarget,
  onCommitted?: () => void,
): Promise<void> {
  if (!workspacePath.trim()) return;
  const key = resolveWorkspaceIndexKey(workspacePath);
  const target = settingsPathOf(indexRoot);
  // Host 在撤权前冻结目标；禁止等监听、引擎和摘要排空后重新取样，届时新代也可能已经关闭。
  // 兼容直接操作注册表的旧调用方：无清盘回调且没有开关时不创建根目录。
  const observed = deletionTarget === undefined
    ? await readIndexDeletionTarget(indexRoot, workspacePath)
    : deletionTarget;
  if (!beforeForget && !observed) return;
  if (deletionTarget === undefined && beforeForget && observed?.enabled) throw new Error("Cannot forget an enabled index");
  await updateSettings(target, async (settings) => {
    const entry = settings?.workspaces[key];
    if (entry?.enabled && (beforeForget || !observed?.enabled)) {
      throw new Error("Cannot forget an enabled index");
    }
    if (!entry && observed) {
      // 同代的并发删除可以先完成。只在条目和目录都已消失时幂等返回；不能让旧回调再碰新目录。
      try {
        await lstat(join(canonicalPathOf(indexRoot), key));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    }
    assertDeletionTarget(entry, observed);
    if (beforeForget) {
      const scope = { active: true };
      try {
        await cleanupScope.run(scope, beforeForget);
      } finally {
        // 回调派生的异步任务可能晚于清盘结束，不能永久继承重入标记。
        scope.active = false;
      }
    }
    if (!entry || !settings) return undefined;
    delete settings.workspaces[key];
    return settings;
  }, onCommitted);
}

/** 调用方须在迁移时冻结源根；本函数再锁住源/目标设置文件并拒绝覆盖。 */
export async function copyIndexSettings(sourceRoot: string, targetRoot: string): Promise<void> {
  const source = canonicalPathOf(sourceRoot);
  const target = canonicalPathOf(targetRoot);
  if (source === target) return;
  if (isPathWithin(source, target) || isPathWithin(target, source)) {
    throw new Error("Index settings source and target roots must not contain each other");
  }

  const sourceFile = settingsPathOf(source);
  const targetFile = settingsPathOf(target);
  await withSettingsLocks([sourceFile, targetFile], async (assertOwned) => {
    await assertOwned();
    const snapshot = await readSettingsForUpdate(sourceFile);
    // 空源也要在锁内校验目标，不能把目标开关损坏或已存在误报成迁移成功。
    const existing = await readSettingsForUpdate(targetFile);
    if (existing) {
      throw new Error(`Index migration target already contains ${INDEX_SETTINGS_FILE}`);
    }
    if (!snapshot || Object.keys(snapshot.workspaces).length === 0) return;
    await atomicWritePrivateTextFile(targetFile, `${JSON.stringify(snapshot, null, 2)}\n`, undefined, assertOwned);
  });
}

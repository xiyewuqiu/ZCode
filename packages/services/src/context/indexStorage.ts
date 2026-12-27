/**
 * 工作区索引的磁盘读面、轻量摘要与状态投影（v3 全局管理页）。
 *
 * 为什么单独一层：
 * - 列表要一次回答 20 个工作区的状态，逐条打开 SQLite 代价太高；摘要文件
 *   （`index-summary.json`）与索引库同目录，读取只是小文件 read。
 * - 删除 / 占用统计都是纯文件系统操作，与引擎生命周期无关，放这里才能被单测和复用。
 *
 * 工作区目录和库名复用引擎公开入口；开关、摘要、清盘必须指向同一份数据。
 * 引擎状态 → `ContextStatusSnapshot` 的缺省投影也只在这里完成。
 */
import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
  CONTEXT_SQLITE_FILE,
  INDEX_SETTINGS_FILE,
  resolveWorkspaceIndexKey,
  type ContextEngine,
} from "@zcode/context-engine";
import {
  isContextVectorIndexing,
  resolveContextIndexState as resolveIndexState,
  type ContextIndexRootInfo,
  type ContextStatusSnapshot,
} from "@zcode/shared";
import { withFileLock } from "@zcode/shared/node";

export const CONTEXT_DB_FILE = CONTEXT_SQLITE_FILE;
/** WAL 边文件：删除索引与统计占用时必须一起处理。 */
const CONTEXT_DB_SIDECAR_SUFFIXES = ["-wal", "-shm"] as const;
const INDEX_SUMMARY_FILE = "index-summary.json";
const INDEX_SUMMARY_VERSION = 1;
// 诊断与删除都在 Host 主线程上调用 DatabaseSync；不能因旧读者占锁而长时间阻塞取消。
const SQLITE_PROBE_TIMEOUT_MS = 250;

interface IndexSummaryFile {
  version: number;
  indexBytes?: number;
  snapshot: ContextStatusSnapshot;
}

export interface IndexSummaryReadResult {
  snapshot: ContextStatusSnapshot;
  indexBytes?: number;
}

/** 没有索引时的零值快照：`indexState: "idle"` 是唯一事实，不猜「磁盘上有没有库」。 */
export function idleSnapshot(workspacePath: string): ContextStatusSnapshot {
  return {
    workspacePath,
    ready: false,
    readyChannels: { fts: false, symbols: false, vectors: false, graph: false },
    indexing: false,
    vectorIndexing: false,
    fileCount: 0,
    symbolCount: 0,
    chunkCount: 0,
    edgeCount: 0,
    vectorCount: 0,
    fileSummaryCount: 0,
    fileVectorCount: 0,
    cochangeEdgeCount: 0,
    watching: false,
    lastIndexedAt: null,
    lineageCommits: 0,
    lineageIndexing: false,
    indexState: "idle",
  };
}

interface SummaryQueue {
  /** 链尾只表示已结算，前一笔失败不挡住后续快照。屏障另行报告这批写入的错误。 */
  tail: Promise<void>;
  errors: unknown[];
}

export interface IndexStorage {
  cacheDirOf(workspacePath: string): string;
  /** 单个工作区索引库（主库 + 边文件）占用。 */
  readIndexBytes(workspacePath: string): Promise<number>;
  /**
   * 写摘要：调用方可省略 indexBytes，届时由本存储队列在写入前统计实际占用。
   * isCurrent 用于阻止退休代在清盘后重新落盘。
   */
  writeSummary(
    workspacePath: string,
    snapshot: ContextStatusSnapshot,
    indexBytes?: number,
    isCurrent?: () => boolean,
  ): Promise<void>;
  /** 等待该工作区已经入队的摘要写入完成，删除/清盘前必须先过此屏障。 */
  flushSummary(workspacePath: string): Promise<void>;
  /** 只读摘要；缺失返回 null，损坏、版本不符、权限或 I/O 错误直接抛出。 */
  readSummary(workspacePath: string): Promise<IndexSummaryReadResult | null>;
  forgetSummary(workspacePath: string): void;
  clearSummaryCache(): void;
  /** 根目录下真正有索引库的工作区目录。 */
  listWorkspaceDirs(): Promise<string[]>;
  readRootInfo(): Promise<ContextIndexRootInfo>;
  /** 只读 SQLite meta.schema_version；缺文件返回 null，其他错误原样暴露。 */
  readSchemaVersion(dbPath: string): Promise<string | null>;
  /** 由 Host 先在注册表锁外 flushSummary，再在 forgetIndexEntry 的锁内调用。 */
  deleteWorkspaceDir(workspacePath: string): Promise<void>;
}

/** 与 indexRegistry 的 settingsPathOf 共用同一文件锁，Windows 进程内 FIFO 也按小写绝对路径排队。 */
function settingsLockPath(root: string): string {
  if (!root.trim()) throw new Error("Index root is required");
  const absolute = resolve(root);
  return join(process.platform === "win32" ? absolute.toLowerCase() : absolute, INDEX_SETTINGS_FILE);
}

function indexDbFileNames(): string[] {
  return [
    CONTEXT_DB_FILE,
    ...CONTEXT_DB_SIDECAR_SUFFIXES.map((suffix) => `${CONTEXT_DB_FILE}${suffix}`),
  ];
}

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isIndexState(value: unknown): value is NonNullable<ContextStatusSnapshot["indexState"]> {
  return value === "idle" || value === "building" || value === "paused" || value === "error";
}

function isValidSummarySnapshot(value: unknown, workspacePath: string): value is ContextStatusSnapshot {
  if (!isRecord(value)) return false;
  // 旧版可缺少可选字段，但错误类型不能透传给列表做加法或渲染成错误消息。
  // 按存储键核对而非直接覆盖路径，避免把另一工作区的计数和故障归给当前行。
  const counts = [
    value.chunkCount, value.edgeCount, value.vectorCount, value.fileSummaryCount,
    value.fileVectorCount, value.cochangeEdgeCount, value.lineageCommits,
    value.degradedFileCount, value.failedFileCount, value.indexBytes,
  ];
  const flags = [
    value.vectorIndexing, value.vectorEnabled, value.rerankEnabled, value.watching,
    value.lineageIndexing, value.truncated, value.indexEnabled,
  ];
  const strings = [value.workspaceIdentity, value.hostKey, value.worktreeKey, value.lastError];
  const channels = value.readyChannels;
  return (
    typeof value.workspacePath === "string" &&
    value.workspacePath.trim().length > 0 &&
    resolveWorkspaceIndexKey(value.workspacePath) === resolveWorkspaceIndexKey(workspacePath) &&
    typeof value.ready === "boolean" &&
    typeof value.indexing === "boolean" &&
    isCount(value.fileCount) &&
    isCount(value.symbolCount) &&
    (value.lastIndexedAt === null ||
      (typeof value.lastIndexedAt === "number" && Number.isFinite(value.lastIndexedAt) && value.lastIndexedAt >= 0)) &&
    counts.every((item) => item === undefined || isCount(item)) &&
    flags.every((item) => item === undefined || typeof item === "boolean") &&
    strings.every((item) => item === undefined || typeof item === "string") &&
    (value.backend === undefined || value.backend === "sqlite-v2" || value.backend === "memory") &&
    (value.indexState === undefined || isIndexState(value.indexState)) &&
    (value.languages === undefined ||
      (Array.isArray(value.languages) && value.languages.every((item) => typeof item === "string"))) &&
    (channels === undefined ||
      (isRecord(channels) &&
        [channels.fts, channels.symbols, channels.vectors, channels.graph].every((item) => typeof item === "boolean")))
  );
}

/** 只把确实不存在的文件记为缺失；目录占位、权限和 I/O 故障都必须进入诊断。 */
async function indexFileSize(path: string): Promise<number | null> {
  try {
    const info = await stat(path);
    if (!info.isFile()) throw new Error(`Context index path is not a regular file: ${path}`);
    return info.size;
  } catch (error) {
    if (isNotFoundError(error)) return null;
    throw error;
  }
}

/**
 * 已在注册表锁内禁用并排空本 Host，但另一进程可能仍持有旧句柄。POSIX 的 rm 可直接
 * 解链正在使用的 WAL；旧句柄最后关闭时甚至会碰到重启用后同名的边车。WAL 下单独
 * BEGIN EXCLUSIVE 等价于 IMMEDIATE，必须在首次访问前先设置连接级 EXCLUSIVE 锁模式。
 * 锁拿不到则让删除失败可重试，不切日志模式，不建库，不根据错误文本猜测损坏。
 */
async function requireIdleDatabase(dir: string): Promise<void> {
  const dbPath = join(dir, CONTEXT_DB_FILE);
  try {
    if (!(await lstat(dir)).isDirectory() || !(await lstat(dbPath)).isFile()) {
      throw new Error(`Unexpected context index path: ${dbPath}`);
    }
  } catch (error) {
    if (isNotFoundError(error)) return;
    throw error;
  }
  const uri = pathToFileURL(dbPath);
  uri.searchParams.set("mode", "rw"); // 禁止探测与打开之间已消失的主库被重建。
  const db = new DatabaseSync(uri.href);
  try {
    db.exec(`PRAGMA busy_timeout = ${SQLITE_PROBE_TIMEOUT_MS}`);
    if (db.prepare("PRAGMA locking_mode = EXCLUSIVE").get()?.locking_mode !== "exclusive") {
      throw new Error(`Cannot obtain exclusive access to context index: ${dbPath}`);
    }
    db.exec("BEGIN EXCLUSIVE; ROLLBACK;");
  } finally {
    // Windows 不能带着探测句柄清盘。外层注册表锁保护关闭到删除之间的准入窗口。
    db.close();
  }
}

async function sumIndexBytes(dir: string): Promise<number> {
  let total = 0;
  for (const name of indexDbFileNames()) {
    total += (await indexFileSize(join(dir, name))) ?? 0;
  }
  return total;
}

async function workspaceDirsAt(root: string): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (isNotFoundError(error)) return [];
    throw error;
  }
  const result: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(root, entry.name);
    if ((await indexFileSize(join(dir, CONTEXT_DB_FILE))) !== null) result.push(dir);
  }
  return result;
}

function coldReadSnapshot(
  workspacePath: string,
  snapshot: ContextStatusSnapshot,
): ContextStatusSnapshot {
  // 旧引擎可能把持久 last_error 和内存 idle 一起写入；冷读没有活跃构建，不能用 idle 掩盖失败。
  // 写入时也投影一次：旧读端拿到新摘要同样不能把它当作完成凭据或恢复后台任务。
  const cold: ContextStatusSnapshot = {
    ...snapshot,
    workspacePath,
    ready: false,
    readyChannels: { fts: false, symbols: false, vectors: false, graph: false },
    indexing: false,
    vectorIndexing: false,
    watching: false,
    lineageIndexing: false,
    // 暂停令牌和构建任务只存在于驻留实例；冷读不能给新 Host 伪造「继续」入口。
    // 历史失败仍可诊断，包括旧引擎在暂停或 idle 时一起保存的 lastError。
    indexState: resolveIndexState({
      indexing: false,
      indexState: snapshot.indexState === "error" ? "error" : "idle",
      ...(snapshot.lastError ? { lastError: snapshot.lastError } : {}),
    }),
  };
  // 开关、模型配置属于当前 Host；字节数由队列统计。旧摘要不能冒充当前的权限、模型或占用。
  delete cold.indexEnabled;
  delete cold.vectorEnabled;
  delete cold.rerankEnabled;
  delete cold.indexBytes;
  if (!cold.lastError?.trim()) delete cold.lastError;
  return cold;
}

/**
 * 创建磁盘读面。`getRoot` 是取值函数而不是字符串：根目录的所有权在 Host，
 * 存储层只跟随当前根读写，不在这里另造配置或自行切换根。
 */
export function createIndexStorage(getRoot: () => string): IndexStorage {
  /** 每个工作区最近一次写入的摘要 JSON，用于去重（工具调用会高频触发状态推送）。 */
  const lastSummaryJson = new Map<string, string>();
  /**
   * 同一工作区的摘要写入串行化。
   *
   * 为什么必须串行：`persistSummarySnapshot` 是 fire-and-forget，两次并发写各自先
   * `stat` 再 `rename`；旧快照后落盘就会覆盖新计数，而去重键仍记着新 JSON，
   * 后续同值写入被永久跳过——管理页会一直显示过期计数，且没有任何报错。
   */
  const summaryWriteChains = new Map<string, SummaryQueue>();
  const deletions = new Map<string, Promise<void>>();

  const cacheDirOf = (workspacePath: string): string =>
    join(getRoot(), resolveWorkspaceIndexKey(workspacePath));

  const flushDir = async (dir: string): Promise<void> => {
    const queue = summaryWriteChains.get(dir);
    if (!queue) return;
    // 等待期间还可能追加写入。先排空再报错，不能第一笔失败就放行清盘，也不能
    // 因后面一笔成功、链尾已恢复而把前一笔失败吞掉。
    let tail: Promise<void>;
    do {
      tail = queue.tail;
      await tail;
    } while (tail !== queue.tail);
    if (queue.errors.length === 1) throw queue.errors[0];
    if (queue.errors.length > 1) throw new AggregateError(queue.errors, "Index summary writes failed");
  };

  const readSummaryText = async (summaryPath: string): Promise<string | null> => {
    try {
      return await readFile(summaryPath, "utf-8");
    } catch (error) {
      // 只有摘要确实不存在才回落 idle；权限/I/O 故障必须让上层显示 unavailable。
      if (isNotFoundError(error)) return null;
      throw error;
    }
  };

  const readSummary = async (workspacePath: string): Promise<IndexSummaryReadResult | null> => {
    const summaryPath = join(cacheDirOf(workspacePath), INDEX_SUMMARY_FILE);
    const raw = await readSummaryText(summaryPath);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (
      !isRecord(parsed) ||
      parsed.version !== INDEX_SUMMARY_VERSION ||
      !isValidSummarySnapshot(parsed.snapshot, workspacePath)
    ) {
      throw new Error(`Invalid or unsupported ${INDEX_SUMMARY_FILE}: ${summaryPath}`);
    }
    if (parsed.indexBytes !== undefined && !isCount(parsed.indexBytes)) {
      throw new Error(`Invalid indexBytes in ${INDEX_SUMMARY_FILE}: ${summaryPath}`);
    }

    const snapshot = parsed.snapshot;
    return {
      snapshot: coldReadSnapshot(workspacePath, snapshot),
      ...(typeof parsed.indexBytes === "number" ? { indexBytes: parsed.indexBytes } : {}),
    };
  };

  return {
    cacheDirOf,

    readIndexBytes(workspacePath: string): Promise<number> {
      return sumIndexBytes(cacheDirOf(workspacePath));
    },

    async writeSummary(
      workspacePath: string,
      snapshot: ContextStatusSnapshot,
      indexBytes?: number,
      isCurrent?: () => boolean,
    ): Promise<void> {
      const root = getRoot();
      const lockPath = settingsLockPath(root);
      const dir = join(root, resolveWorkspaceIndexKey(workspacePath));
      const current = () => !deletions.has(dir) && getRoot() === root && (!isCurrent || isCurrent());
      if (!current()) return;
      if (indexBytes !== undefined && !isCount(indexBytes)) {
        throw new Error("indexBytes must be a non-negative safe integer");
      }
      // 在覆盖路径前核对原始快照，避免一次串行写入把别的工作区或非法计数永久写入有效摘要。
      if (!isValidSummarySnapshot(snapshot, workspacePath)) throw new Error("Invalid context index summary snapshot");
      // 发起时冻结列表数据，不把当前进程的授权、完成凭据和队列活动持久化。
      const snapshotAtEnqueue = coldReadSnapshot(workspacePath, snapshot);
      if (snapshot.languages) snapshotAtEnqueue.languages = [...snapshot.languages];

      // 先排队后统计占用。若把 stat 放在队列外，旧快照可能最后才入队并覆盖新计数。
      const queue: SummaryQueue = summaryWriteChains.get(dir) ?? { tail: Promise.resolve(), errors: [] };
      const task = queue.tail.then(async () => {
        if (!current()) return;
        const actualIndexBytes = indexBytes ?? (await sumIndexBytes(dir));
        if (!current()) return;
        const payload: IndexSummaryFile = {
          version: INDEX_SUMMARY_VERSION,
          indexBytes: actualIndexBytes,
          snapshot: snapshotAtEnqueue,
        };
        const json = JSON.stringify(payload);
        const target = join(dir, INDEX_SUMMARY_FILE);
        // 其他 Host 可以删除或替换同一摘要，进程内去重键不证明磁盘上还是这份内容。
        if (lastSummaryJson.get(dir) === json && (await readSummaryText(target)) === json) return;
        if (!current()) return;
        // 统计和临时写不占注册表锁。暂存在同一索引根，不能为了写临时文件先复活工作区目录。
        // Host 的根已由启用动作创建；独立写入没有引擎时才需准备根。
        if (!isCurrent) await mkdir(root, { recursive: true });
        const temp = join(root, `.${INDEX_SUMMARY_FILE}.${process.pid}.${randomUUID()}.tmp`);
        let published = false;
        try {
          await writeFile(temp, json, { encoding: "utf-8", mode: 0o600 });
          if (!current()) return;
          // 只在本进程串行挡不住另一窗口清盘。和 forgetIndexEntry 共用锁，锁内重验
          // 启用代与实例后才允许 mkdir → rename；关闭/删除先拿到锁则本次写入作废。
          await withFileLock(lockPath, async () => {
            if (!current()) return;
            await mkdir(dir, { recursive: true });
            if (!current()) return;
            await rename(temp, target);
            published = true;
            lastSummaryJson.set(dir, json);
          });
        } finally {
          if (!published) await rm(temp, { force: true });
        }
      });
      // 失败同时交给本次调用和已加入的清盘屏障，后续请求仍按发起顺序执行。
      const tail = task.catch((error: unknown) => {
        queue.errors.push(error);
      });
      queue.tail = tail;
      summaryWriteChains.set(dir, queue);
      try {
        await task;
      } finally {
        if (queue.tail === tail) summaryWriteChains.delete(dir);
      }
    },

    flushSummary(workspacePath: string): Promise<void> {
      return flushDir(cacheDirOf(workspacePath));
    },

    readSummary,

    forgetSummary(workspacePath: string): void {
      lastSummaryJson.delete(cacheDirOf(workspacePath));
    },

    clearSummaryCache(): void {
      // 只清去重缓存，不打断已入队写入；调用方若要清盘必须先 flushSummary。
      lastSummaryJson.clear();
    },

    listWorkspaceDirs(): Promise<string[]> {
      return workspaceDirsAt(getRoot());
    },

    async readRootInfo(): Promise<ContextIndexRootInfo> {
      // 目录枚举和逐库统计跟随发起时的同一根，不能在异步返回后改用另一根。
      const root = getRoot();
      const dirs = await workspaceDirsAt(root);
      let totalBytes = 0;
      for (const dir of dirs) totalBytes += await sumIndexBytes(dir);
      return { root, workspaceCount: dirs.length, totalBytes };
    },

    /**
     * 只读 SQLite `meta.schema_version`，仅用于诊断展示。
     * 不做 schema 推断、迁移或建库；缺少主库才返回 null，其他错误必须传给调用方。
     */
    async readSchemaVersion(dbPath: string): Promise<string | null> {
      // ENOENT 只在探测主库时代表未建库。已存在库的开锁、查表或读版本失败必须原样报告。
      if ((await indexFileSize(dbPath)) === null) return null;
      const [wal, shm, journal] = await Promise.all([
        indexFileSize(`${dbPath}-wal`),
        indexFileSize(`${dbPath}-shm`),
        indexFileSize(`${dbPath}-journal`),
      ]);
      const uri = pathToFileURL(dbPath);
      // SQLite 即使 readOnly 也可能补建边车。静态库按不可变文件读；已有 WAL 时必须
      // 读取未 checkpoint 的提交，不能借 immutable 绕过 WAL，也不能在诊断时补建 SHM。
      if (wal === null && journal === null) uri.searchParams.set("immutable", "1");
      else if (wal !== null && shm === null) throw new Error(`Missing SHM for index WAL: ${dbPath}`);
      const db = new DatabaseSync(uri.href, { readOnly: true });
      try {
        db.exec(`PRAGMA busy_timeout = ${SQLITE_PROBE_TIMEOUT_MS}`);
        const version = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value;
        // 与内核开库判据一致：合法旧版本可展示，缺行、空串或非法值不是“没有库”。
        if (typeof version !== "string" || !/^(0|[1-9]\d*)$/.test(version) || !Number.isSafeInteger(Number(version))) {
          throw new Error(`Missing or invalid schema_version in ${dbPath}`);
        }
        return version;
      } finally {
        db.close();
      }
    },

    deleteWorkspaceDir(workspacePath: string): Promise<void> {
      const dir = cacheDirOf(workspacePath);
      const pending = deletions.get(dir);
      if (pending) return pending;
      // Host 已在锁外撤销准入并 flush。这里处于 forgetIndexEntry 的注册表锁内，
      // 若还有新写者，它可能正在排队拿同一把锁；只能拒绝清盘，不能再 await 队尾。
      if (summaryWriteChains.has(dir)) {
        return Promise.reject(new Error("Cannot delete index while summary writes are pending"));
      }
      lastSummaryJson.delete(dir);
      const deletion = requireIdleDatabase(dir).then(async () => {
        await rm(dir, { recursive: true, force: true });
        try {
          await lstat(dir);
        } catch (error) {
          if (isNotFoundError(error)) return;
          throw error;
        }
        throw new Error(`Context index directory still exists after deletion: ${dir}`);
      }).finally(() => {
        deletions.delete(dir);
      });
      deletions.set(dir, deletion);
      return deletion;
    },
  };
}

/**
 * 引擎会以可选字段暴露 v3 的透明性信息（截断/降级/失败/语言/通道/生命周期）。
 * 用结构化探测而不是类型断言，引擎还没实现时字段自然缺席。
 */
function readEngineExtras(status: unknown): Partial<ContextStatusSnapshot> {
  if (!status || typeof status !== "object") return {};
  const record = status as Record<string, unknown>;
  const extras: Partial<ContextStatusSnapshot> = {};
  if (typeof record.workspaceIdentity === "string") extras.workspaceIdentity = record.workspaceIdentity;
  if (typeof record.hostKey === "string") extras.hostKey = record.hostKey;
  if (isCount(record.indexBytes)) extras.indexBytes = record.indexBytes;
  if (typeof record.truncated === "boolean") extras.truncated = record.truncated;
  if (isCount(record.degradedFileCount)) extras.degradedFileCount = record.degradedFileCount;
  if (isCount(record.failedFileCount)) extras.failedFileCount = record.failedFileCount;
  if (typeof record.lastError === "string" && record.lastError) extras.lastError = record.lastError;
  if (Array.isArray(record.languages)) {
    extras.languages = record.languages.filter(
      (item): item is string => typeof item === "string" && item.length > 0,
    );
  }
  if (typeof record.worktreeKey === "string" && record.worktreeKey) {
    extras.worktreeKey = record.worktreeKey;
  }
  if (record.readyChannels && typeof record.readyChannels === "object") {
    const channels = record.readyChannels as Record<string, unknown>;
    extras.readyChannels = {
      fts: channels.fts === true,
      symbols: channels.symbols === true,
      vectors: channels.vectors === true,
      graph: channels.graph === true,
    };
  }
  if (isIndexState(record.indexState)) extras.indexState = record.indexState;
  return extras;
}

// Host 和缺字段的旧端消费者必须解释同一份快照，不能各自把补算映射为建库。
export { resolveIndexState };

/**
 * 通道就绪度回退：仅旧端没有 readyChannels 时按完整 ready 代推导。
 * 计数非完成凭据；向量还必须有 provider，避免空库或残留旧向量误报可用。
 */
export function resolveReadyChannels(
  snapshot: ContextStatusSnapshot,
): NonNullable<ContextStatusSnapshot["readyChannels"]> {
  // 摘要和旧引擎可能按行数填入 true。只有当前完成代能放行通道，显式 false 则不能被
  // 计数翻回 true。即使还有旧向量，未启用 provider 也不能进行语义检索。
  const ready = snapshot.ready === true && snapshot.indexEnabled !== false;
  const channels = snapshot.readyChannels;
  // 向量总数包含旧模型，不能从计数补签当前模型可用。旧端缺一种计数不等于零；
  // 只有两类计数都明确为零时，才否决旧端“空仓即向量就绪”的错误标记。
  const vectors = channels?.vectors === true && !(snapshot.vectorCount === 0 && snapshot.fileVectorCount === 0);
  return {
    fts: ready && (channels?.fts ?? true),
    symbols: ready && (channels?.symbols ?? true),
    vectors: ready && snapshot.vectorEnabled === true && vectors,
    graph: ready && (channels?.graph ?? true),
  };
}

export function toSnapshot(
  workspacePath: string,
  status: ReturnType<ContextEngine["getStatus"]>,
  watching: boolean,
): ContextStatusSnapshot {
  const snapshot: ContextStatusSnapshot = {
    workspacePath,
    ready: status.ready,
    indexing: status.indexing,
    ...(status.vectorIndexing !== undefined ? { vectorIndexing: status.vectorIndexing } : {}),
    fileCount: status.fileCount,
    symbolCount: status.symbolCount,
    ...(status.chunkCount !== undefined ? { chunkCount: status.chunkCount } : {}),
    ...(status.edgeCount !== undefined ? { edgeCount: status.edgeCount } : {}),
    ...(status.vectorCount !== undefined ? { vectorCount: status.vectorCount } : {}),
    ...(status.vectorEnabled !== undefined ? { vectorEnabled: status.vectorEnabled } : {}),
    ...(status.rerankEnabled !== undefined ? { rerankEnabled: status.rerankEnabled } : {}),
    ...(status.fileSummaryCount !== undefined ? { fileSummaryCount: status.fileSummaryCount } : {}),
    ...(status.fileVectorCount !== undefined ? { fileVectorCount: status.fileVectorCount } : {}),
    ...(status.cochangeEdgeCount !== undefined
      ? { cochangeEdgeCount: status.cochangeEdgeCount }
      : {}),
    watching,
    ...(status.backend !== undefined ? { backend: status.backend } : {}),
    lastIndexedAt: status.lastIndexedAt,
    ...(status.lineageCommits !== undefined ? { lineageCommits: status.lineageCommits } : {}),
    ...(status.lineageIndexing !== undefined ? { lineageIndexing: status.lineageIndexing } : {}),
    ...readEngineExtras(status),
  };
  // 两个信号必须先从原始快照读取；先改 indexing 会抹掉旧引擎的补算标志。
  const vectorIndexing = isContextVectorIndexing(snapshot);
  snapshot.indexState = resolveIndexState(snapshot);
  snapshot.indexing = snapshot.indexState === "building";
  if (snapshot.vectorIndexing !== undefined || vectorIndexing) snapshot.vectorIndexing = vectorIndexing;
  if (snapshot.indexState === "paused" && snapshot.lineageIndexing) snapshot.lineageIndexing = false;
  // 推送、列表和导出必须用同一口径，不能只有导出时才校验通道。
  snapshot.readyChannels = resolveReadyChannels(snapshot);
  return snapshot;
}

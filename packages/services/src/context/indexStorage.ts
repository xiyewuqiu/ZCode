/**
 * 工作区索引的磁盘读面、轻量摘要与状态投影（v3 全局管理页）。
 *
 * 为什么单独一层：
 * - 列表要一次回答 20 个工作区的状态，逐条打开 SQLite 代价太高；摘要文件
 *   （`index-summary.json`）与索引库同目录，读取只是小文件 read。
 * - 删除 / 迁移 / 占用统计都是纯文件系统操作，与引擎生命周期无关，放这里才能被单测和复用。
 *
 * 布局必须与内核 `resolveWorkspaceCacheDir`（`context-engine/src/indexer.ts`）一致：
 * `{root}/{sha256(规范化绝对路径) 前 16 位}/context-v2.sqlite`。
 *
 * 状态投影（引擎状态 → `ContextStatusSnapshot`）也放这里：v3 透明性字段在引擎侧可能
 * 还没实现，缺省推导必须只有一处口径，避免 UI 与服务各猜一套。
 */
import { createHash } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ContextEngine } from "@zcode/context-engine";
import type { ContextIndexRootInfo, ContextStatusSnapshot } from "@zcode/shared";

/** 与内核 `context-v2.sqlite` 同名的索引库文件（context-engine/src/sqliteStore.ts）。 */
export const CONTEXT_DB_FILE = "context-v2.sqlite";
/** WAL 边文件：删除索引与统计占用时必须一起处理。 */
const CONTEXT_DB_SIDECAR_SUFFIXES = ["-wal", "-shm"] as const;
const INDEX_SUMMARY_FILE = "index-summary.json";
const INDEX_SUMMARY_VERSION = 1;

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
    indexing: false,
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

/** 与内核保持一致的工作区目录键：sha256(规范化绝对路径) 前 16 位。 */
function resolveWorkspaceCacheKey(workspacePath: string): string {
  const canonical = process.platform === "win32" ? workspacePath.toLowerCase() : workspacePath;
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

export interface IndexStorage {
  cacheDirOf(workspacePath: string): string;
  /** 单个工作区索引库（主库 + 边文件）占用。 */
  readIndexBytes(workspacePath: string): Promise<number>;
  /** 写摘要（内部按 JSON 去重；失败只降级为返回错误，不影响索引本体）。 */
  writeSummary(
    workspacePath: string,
    snapshot: ContextStatusSnapshot,
    indexBytes: number,
  ): Promise<void>;
  /** 只读摘要；缺失/解析失败/版本不符都返回 null（调用方回落 idle）。 */
  readSummary(workspacePath: string): Promise<IndexSummaryReadResult | null>;
  forgetSummary(workspacePath: string): void;
  clearSummaryCache(): void;
  /** 根目录下真正有索引库的工作区目录。 */
  listWorkspaceDirs(): Promise<string[]>;
  readRootInfo(): Promise<ContextIndexRootInfo>;
  readSchemaVersion(dbPath: string): Promise<string | null>;
  copyWorkspaceDir(source: string, target: string): Promise<void>;
  verifyCopiedWorkspaceDir(sourceDir: string, targetDir: string): Promise<boolean>;
  deleteWorkspaceDir(workspacePath: string): Promise<void>;
}

function indexDbFileNames(): string[] {
  return [
    CONTEXT_DB_FILE,
    ...CONTEXT_DB_SIDECAR_SUFFIXES.map((suffix) => `${CONTEXT_DB_FILE}${suffix}`),
  ];
}

async function sumIndexBytes(dir: string): Promise<number> {
  let total = 0;
  for (const name of indexDbFileNames()) {
    try {
      const info = await stat(join(dir, name));
      if (info.isFile()) total += info.size;
    } catch {
      // 文件不存在是常态（未建库 / 已 checkpoint）。
    }
  }
  return total;
}

async function hasIndexDb(dir: string): Promise<boolean> {
  try {
    return (await stat(join(dir, CONTEXT_DB_FILE))).isFile();
  } catch {
    return false;
  }
}

/**
 * 创建磁盘读面。`getRoot` 是取值函数而不是字符串：迁移索引根后同一个存储实例
 * 必须立刻指向新根，不能在创建时固化路径。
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
  const summaryWriteChains = new Map<string, Promise<void>>();

  const cacheDirOf = (workspacePath: string): string =>
    join(getRoot(), resolveWorkspaceCacheKey(resolve(workspacePath)));

  const readSummary = async (workspacePath: string): Promise<IndexSummaryReadResult | null> => {
    try {
      const raw = await readFile(join(cacheDirOf(workspacePath), INDEX_SUMMARY_FILE), "utf-8");
      const parsed = JSON.parse(raw) as Partial<IndexSummaryFile>;
      if (parsed.version !== INDEX_SUMMARY_VERSION || !parsed.snapshot) return null;
      return {
        snapshot: { ...parsed.snapshot, workspacePath },
        ...(typeof parsed.indexBytes === "number" ? { indexBytes: parsed.indexBytes } : {}),
      };
    } catch {
      return null;
    }
  };

  return {
    cacheDirOf,

    readIndexBytes(workspacePath: string): Promise<number> {
      return sumIndexBytes(cacheDirOf(workspacePath));
    },

    async writeSummary(
      workspacePath: string,
      snapshot: ContextStatusSnapshot,
      indexBytes: number,
    ): Promise<void> {
      const dir = cacheDirOf(workspacePath);
      const payload: IndexSummaryFile = {
        version: INDEX_SUMMARY_VERSION,
        ...(indexBytes > 0 ? { indexBytes } : {}),
        snapshot,
      };
      const json = JSON.stringify(payload);
      if (lastSummaryJson.get(dir) === json) return;

      const previous = summaryWriteChains.get(dir) ?? Promise.resolve();
      const task = previous
        .catch(() => undefined)
        .then(async () => {
          // 排队期间可能已有同内容写入完成，入队后再判一次。
          if (lastSummaryJson.get(dir) === json) return;
          lastSummaryJson.set(dir, json);
          try {
            await mkdir(dir, { recursive: true });
            // 先写同目录临时文件再 rename：读者不会读到半份 JSON。
            const target = join(dir, INDEX_SUMMARY_FILE);
            const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
            await writeFile(temp, json, "utf-8");
            await rename(temp, target);
          } catch (error) {
            // 去重键必须回滚，否则后续更新会被永久静默丢弃。
            lastSummaryJson.delete(dir);
            throw error;
          }
        });
      summaryWriteChains.set(dir, task);
      try {
        await task;
      } finally {
        if (summaryWriteChains.get(dir) === task) summaryWriteChains.delete(dir);
      }
    },

    readSummary,

    forgetSummary(workspacePath: string): void {
      lastSummaryJson.delete(cacheDirOf(workspacePath));
    },

    clearSummaryCache(): void {
      lastSummaryJson.clear();
    },

    async listWorkspaceDirs(): Promise<string[]> {
      let entries: string[];
      try {
        entries = await readdir(getRoot());
      } catch {
        return [];
      }
      const result: string[] = [];
      for (const name of entries) {
        const dir = join(getRoot(), name);
        if (await hasIndexDb(dir)) result.push(dir);
      }
      return result;
    },

    async readRootInfo(): Promise<ContextIndexRootInfo> {
      const root = getRoot();
      let entries: string[];
      try {
        entries = await readdir(root);
      } catch {
        return { root, workspaceCount: 0, totalBytes: 0 };
      }
      let workspaceCount = 0;
      let totalBytes = 0;
      for (const name of entries) {
        const dir = join(root, name);
        if (!(await hasIndexDb(dir))) continue;
        workspaceCount += 1;
        totalBytes += await sumIndexBytes(dir);
      }
      return { root, workspaceCount, totalBytes };
    },

    /**
     * 只读 schema 版本（迁移校验用）。
     * 打开失败返回 null：老版本/损坏库不阻塞迁移判断，交给调用方按「源也没有版本」处理。
     */
    async readSchemaVersion(dbPath: string): Promise<string | null> {
      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        db.exec("PRAGMA busy_timeout = 2000");
        const row = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as
          | { value?: string }
          | undefined;
        return row?.value ?? null;
      } catch {
        return null;
      } finally {
        db?.close();
      }
    },

    /**
     * 复制工作区索引目录（迁移用）。
     *
     * 不能直接 `cp` 运行中的 WAL 库：`-wal` 里可能还有未 checkpoint 的页，
     * 复制主库 + 边车的顺序/时机会产生不一致快照。这里对 SQLite 文件改用
     * `VACUUM INTO`（SQLite 自己保证一致性快照），其余文件按普通文件复制，
     * `-wal`/`-shm` 由 VACUUM 的结果替代、不再复制。
     */
    async copyWorkspaceDir(source: string, target: string): Promise<void> {
      await mkdir(target, { recursive: true });
      const entries = await readdir(source, { withFileTypes: true });
      for (const entry of entries) {
        const sourcePath = join(source, entry.name);
        const targetPath = join(target, entry.name);
        if (!entry.isFile()) {
          continue;
        }
        if (entry.name.endsWith("-wal") || entry.name.endsWith("-shm")) {
          continue;
        }
        if (entry.name === CONTEXT_DB_FILE) {
          await rm(targetPath, { force: true });
          const db = new DatabaseSync(sourcePath, { readOnly: true });
          try {
            db.exec("PRAGMA busy_timeout = 5000");
            // 路径里的单引号按 SQLite 字符串字面量转义；缓存目录不会包含换行等异常字符。
            db.exec(`VACUUM INTO '${targetPath.replaceAll("'", "''")}'`);
          } finally {
            db.close();
          }
          continue;
        }
        await copyFile(sourcePath, targetPath);
      }
    },

    /**
     * 迁移后校验：目标库存在、`integrity_check` 为 ok、schema 版本与源一致。
     *
     * 不再比较文件大小：`VACUUM INTO` 会压实页，大小天然不同；用完整性检查 +
     * schema 版本才能真正证明「复制出来的是可用的同一个索引」。
     */
    async verifyCopiedWorkspaceDir(sourceDir: string, targetDir: string): Promise<boolean> {
      const sourceDb = join(sourceDir, CONTEXT_DB_FILE);
      const targetDb = join(targetDir, CONTEXT_DB_FILE);
      try {
        const targetInfo = await stat(targetDb);
        if (!targetInfo.isFile() || targetInfo.size === 0) return false;
      } catch {
        return false;
      }
      const [sourceVersion, targetVersion] = await Promise.all([
        this.readSchemaVersion(sourceDb),
        this.readSchemaVersion(targetDb),
      ]);
      if (sourceVersion !== null && sourceVersion !== targetVersion) return false;
      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(targetDb, { readOnly: true });
        const row = db.prepare("PRAGMA integrity_check").get() as
          | { integrity_check?: string }
          | undefined;
        return row?.integrity_check === "ok";
      } catch {
        return false;
      } finally {
        db?.close();
      }
    },

    /** 幂等删除：目录不存在视为成功。 */
    async deleteWorkspaceDir(workspacePath: string): Promise<void> {
      const dir = cacheDirOf(workspacePath);
      lastSummaryJson.delete(dir);
      await rm(dir, { recursive: true, force: true });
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
  if (typeof record.truncated === "boolean") extras.truncated = record.truncated;
  if (typeof record.degradedFileCount === "number") {
    extras.degradedFileCount = record.degradedFileCount;
  }
  if (typeof record.failedFileCount === "number") extras.failedFileCount = record.failedFileCount;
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
  const rawState = record.indexState;
  if (
    rawState === "idle" ||
    rawState === "building" ||
    rawState === "paused" ||
    rawState === "error"
  ) {
    extras.indexState = rawState;
  }
  return extras;
}

/**
 * `indexState` 的单一推导口径：
 * 引擎显式给值优先；否则由 `indexing` 推导，其余情况一律 `idle`（`ready` 由 `ready` 字段表达）。
 */
export function resolveIndexState(
  snapshot: Pick<ContextStatusSnapshot, "indexing" | "indexState">,
): NonNullable<ContextStatusSnapshot["indexState"]> {
  return snapshot.indexState ?? (snapshot.indexing ? "building" : "idle");
}

/** 通道就绪度回退：引擎未上报时按计数推导，避免 UI 显示「全部不可用」。 */
export function resolveReadyChannels(
  snapshot: ContextStatusSnapshot,
): NonNullable<ContextStatusSnapshot["readyChannels"]> {
  return (
    snapshot.readyChannels ?? {
      fts: (snapshot.chunkCount ?? 0) > 0,
      symbols: snapshot.symbolCount > 0,
      vectors: (snapshot.vectorCount ?? 0) + (snapshot.fileVectorCount ?? 0) > 0,
      graph: (snapshot.edgeCount ?? 0) > 0,
    }
  );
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
    lineageCommits: status.lineageCommits,
    lineageIndexing: status.lineageIndexing,
    ...readEngineExtras(status),
  };
  // 显式写 indexState：UI 与管理页对「正在建 / 暂停 / 失败 / 空闲」只认这一个字段。
  snapshot.indexState = resolveIndexState(snapshot);
  return snapshot;
}

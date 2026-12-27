import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isAsyncFunction, isPromise } from "node:util/types";
import { classifyDatabaseStartupError, databaseStartupErrorDetails, type DatabaseStartupErrorCode } from "@zcode/shared";
import type { ContextChunk, ContextEdge, ContextEngineLogger, ContextSymbol } from "./contract.js";
import type { ContextLanguage } from "./languages.js";
import { normalizePosix, toWorkspaceRelative } from "./paths.js";
import type { QuantizedVectorPayload, QuantizedVectorRecord } from "./quantizedVectors.js";
import { buildChunkFtsSearchText } from "./tokenizer.js";
import { VectorCache } from "./vectorCache.js";

/**
 * Context Engine V2 SQLite WAL 持久化存储核心（建表与事务写入）。
 */

export const CONTEXT_SQLITE_FILE = "context-v2.sqlite";
/**
 * 索引库 schema 版本。
 *
 * 6：chunks_trigram 改用 FTS5 外部内容模式（content='chunks'），不再复制原文。
 * 实测同一工作区的 trigram 表占 1949MB，改后省约 41%。旧库布局不同，
 * 必须由持有独占权的迁移流程处理；普通连接无权在打开失败时删除库或边车。
 */
export const CONTEXT_SQLITE_SCHEMA_VERSION = 6;

/**
 * 只有完整扫描、文件写入与边重建都结束后才会写入 complete。
 * 文件表有数据不等于索引可用：中途崩溃可能留下半库，必须靠这个持久化边界判定 ready。
 */
export const CONTEXT_BUILD_STATE_META_KEY = "index_build_state";
export const CONTEXT_BUILD_STATE_BUILDING = "building";
export const CONTEXT_BUILD_STATE_COMPLETE = "complete";
const BUILD_GENERATION_META_KEY = "index_build_generation";
// DatabaseSync 在 busy handler 内不会派发 pause/cancel。只短等一次，超时原样交给调用方，
// 不在同步线程上循环重试，也不重放可能已有副作用的事务回调。
export const SQLITE_BUSY_TIMEOUT_MS = 250;
// 超大文件必须独占事务，按文本切片和轻量行分别设协作检查点，避免逐行读授权注册表。
const CHUNKS_PER_GUARD = 16;
const ROWS_PER_GUARD = 512;
const MAX_FAILURE_METADATA_BYTES = 8 * 1024 * 1024;
const SYNC_TRANSACTION_ERROR = "context-engine: sqlite transaction callback must be synchronous";

// 普通函数也能返回 Promise，甚至只排队一个微任务。回滚只能撤销同步部分；异步延续
// 不得在原事务退出后再通过 store 另开一次写事务。作用域不持有连接或工作区数据。
const transactionScope = new AsyncLocalStorage<{ active: boolean }>();

function assertSynchronousScope(): void {
  if (transactionScope.getStore()?.active === false) throw new TypeError(SYNC_TRANSACTION_ERROR);
}

// 必须在同一条 SELECT 中取完成凭据；分次读会把另一连接新写的时间戳拼到旧代上。
const INDEX_MARKER_COLUMNS = `
  (SELECT coalesce(value, '') FROM meta WHERE key='${CONTEXT_BUILD_STATE_META_KEY}') AS build_state,
  (SELECT value FROM meta WHERE key='${BUILD_GENERATION_META_KEY}') AS generation,
  (SELECT value FROM meta WHERE key='last_indexed_at') AS last_indexed_at,
  (SELECT value FROM meta WHERE key='last_error') AS last_error`;

// 旧库可残留同模型、不同内容的行，VectorCache 会排除它们。状态与检索入口共用同一判据：
// 按模型索引找候选、按主键核对源版本，首条命中即停，不统计整表也不读取向量载荷。
export const MODEL_VECTOR_COLUMN = `CASE WHEN $modelKey IS NOT NULL THEN EXISTS (
  SELECT 1 FROM vectors v JOIN chunks c ON c.id = v.chunk_id AND c.content_hash = v.content_hash
  WHERE v.model_key = $modelKey
  UNION ALL SELECT 1 FROM file_vectors v
  JOIN file_summaries s ON s.file_path = v.file_path AND s.summary_hash = v.summary_hash
  JOIN files f ON f.file_path = s.file_path AND f.sha256 = s.file_sha256 WHERE v.model_key = $modelKey
) END AS model_vectors`;

type IndexMarkerRow = Record<"build_state" | "generation" | "last_indexed_at" | "last_error", string | null>;

export interface IndexMarker {
  complete: boolean;
  generation: string | null;
  lastIndexedAt: number | null;
  lastError: string | null;
}

function parseIndexedAt(value: string | null): number | null {
  if (typeof value !== "string") return null;
  const time = Number(value);
  return Number.isFinite(time) && time > 0 ? time : null;
}

// 修复原因（2026-12-27）：状态和精确检索必须认同一个覆盖事实；只有旧库缺键可兼容，坏值不能默认为完整。
export function parseTruncatedMarker(raw: string | null): boolean {
  if (raw !== null && raw !== "0" && raw !== "1") throw new Error("context-engine: invalid truncated marker");
  return raw === "1";
}

function parseMetaCount(key: string, raw: string): number {
  // 旧库缺键与写坏了计数不是一回事，后者不能把一次不完整的扫描展示成零失败。
  const value = Number(raw);
  if (typeof raw !== "string" || !/^(0|[1-9]\d*)$/u.test(raw) || !Number.isSafeInteger(value)) {
    throw new Error(`context-engine: invalid meta count: ${key}`);
  }
  return value;
}

function sameMarkerRow(a: IndexMarkerRow, b: IndexMarkerRow): boolean {
  return a.build_state === b.build_state && a.generation === b.generation &&
    a.last_indexed_at === b.last_indexed_at && a.last_error === b.last_error;
}

function toIndexMarker(row: IndexMarkerRow): IndexMarker {
  const lastIndexedAt = parseIndexedAt(row.last_indexed_at);
  return {
    complete: row.build_state === null
      ? lastIndexedAt !== null
      : row.build_state === CONTEXT_BUILD_STATE_COMPLETE,
    generation: row.generation,
    lastIndexedAt,
    lastError: row.last_error || null,
  };
}

/**
 * chunks_trigram 使用 FTS5 的外部内容模式（content='chunks'），只维护倒排索引、
 * 不再复制一份原文。
 *
 * 为什么必须这样：默认模式下 FTS5 会另存完整内容。实测一个真实工作区
 * （4098 文件 / 49557 chunk）的索引库达到 3.4GB，其中 chunks_trigram 独占 1949MB
 * ——是 chunks.content（266MB）的 7.3 倍。同一份代码文本存了三遍
 * （chunks、chunks_fts_content、chunks_trigram_content），既吃磁盘也让
 * 首次打开与查询时的页缓存压力成倍上升。
 *
 * chunks_fts 保留内容模式：它索引的是 file_path / symbol_name / search_tokens，
 * 这些短字符串不在 chunks 里，且整表只有 124MB。
 *
 * 外部内容模式要求写入时 FTS 与基表同步，由 schema 里的三个 chunks_trigram 触发器承担；
 * 代码侧不再手工插入/删除该表。
 */
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS files (
  file_path TEXT PRIMARY KEY, language TEXT, text_only INTEGER NOT NULL,
  mtime_ms REAL NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL,
  total_tokens INTEGER NOT NULL, imports_json TEXT NOT NULL, updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY, file_path TEXT NOT NULL REFERENCES files(file_path) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL, symbol_name TEXT, kind TEXT,
  start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, signature TEXT,
  content_hash TEXT NOT NULL, content TEXT NOT NULL, tokens_approx INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunks_file ON chunks(file_path);
CREATE INDEX IF NOT EXISTS idx_chunks_hash ON chunks(content_hash);

CREATE TABLE IF NOT EXISTS symbols (
  id TEXT PRIMARY KEY, file_path TEXT NOT NULL REFERENCES files(file_path) ON DELETE CASCADE,
  name TEXT NOT NULL, norm_name TEXT NOT NULL, kind TEXT NOT NULL,
  start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, doc_start_line INTEGER,
  signature TEXT NOT NULL, exported INTEGER NOT NULL, container_name TEXT
);
CREATE INDEX IF NOT EXISTS idx_symbols_norm ON symbols(norm_name);
CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(file_path);

CREATE TABLE IF NOT EXISTS edges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_file TEXT NOT NULL REFERENCES files(file_path) ON DELETE CASCADE,
  source_symbol TEXT, target_file TEXT, target_symbol TEXT NOT NULL,
  kind TEXT NOT NULL, line INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_edges_target_sym ON edges(target_symbol);
CREATE INDEX IF NOT EXISTS idx_edges_target_file ON edges(target_file);
CREATE INDEX IF NOT EXISTS idx_edges_source_file ON edges(source_file);

CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  chunk_id UNINDEXED, file_path, symbol_name, search_tokens, tokenize='unicode61'
);

CREATE VIRTUAL TABLE IF NOT EXISTS chunks_trigram USING fts5(
  chunk_id UNINDEXED, file_path, raw_text, content='chunks', content_rowid='rowid', tokenize='trigram'
);

-- 外部内容模式下 FTS 不能自己感知基表变化，必须由触发器同步。
-- 这是 SQLite 文档对外部内容模式的推荐做法：普通 DELETE 会报
-- "no such column: T.chunk_id"，只有 'delete' 命令能正确维护倒排索引。
CREATE TRIGGER IF NOT EXISTS chunks_trigram_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunks_trigram(rowid, chunk_id, file_path, raw_text)
  VALUES (new.rowid, new.id, new.file_path, new.content);
END;
CREATE TRIGGER IF NOT EXISTS chunks_trigram_ad AFTER DELETE ON chunks BEGIN
  INSERT INTO chunks_trigram(chunks_trigram, rowid, chunk_id, file_path, raw_text)
  VALUES ('delete', old.rowid, old.id, old.file_path, old.content);
END;
CREATE TRIGGER IF NOT EXISTS chunks_trigram_au AFTER UPDATE ON chunks BEGIN
  INSERT INTO chunks_trigram(chunks_trigram, rowid, chunk_id, file_path, raw_text)
  VALUES ('delete', old.rowid, old.id, old.file_path, old.content);
  INSERT INTO chunks_trigram(rowid, chunk_id, file_path, raw_text)
  VALUES (new.rowid, new.id, new.file_path, new.content);
END;

CREATE TABLE IF NOT EXISTS vectors (
  chunk_id TEXT PRIMARY KEY REFERENCES chunks(id) ON DELETE CASCADE,
  content_hash TEXT NOT NULL, model_key TEXT NOT NULL, dims INTEGER NOT NULL,
  scale REAL NOT NULL, bin_sig BLOB NOT NULL, int8_vec BLOB NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vectors_model ON vectors(model_key, content_hash);

CREATE TABLE IF NOT EXISTS lineage_commits (
  sha TEXT PRIMARY KEY, short_sha TEXT NOT NULL, author TEXT NOT NULL, authored_at INTEGER NOT NULL,
  subject TEXT NOT NULL, body TEXT NOT NULL, intent TEXT NOT NULL, summary TEXT NOT NULL,
  modules_json TEXT NOT NULL, files_json TEXT NOT NULL, symbols_json TEXT NOT NULL, edge_cases_json TEXT NOT NULL,
  excerpt TEXT NOT NULL, terms_json TEXT NOT NULL, length INTEGER NOT NULL, enriched INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS lineage_skipped (sha TEXT PRIMARY KEY);

CREATE TABLE IF NOT EXISTS cochange_edges (
  file_a TEXT NOT NULL, file_b TEXT NOT NULL, weight REAL NOT NULL,
  commit_count INTEGER NOT NULL, last_authored_at INTEGER NOT NULL, PRIMARY KEY (file_a, file_b)
);
CREATE INDEX IF NOT EXISTS idx_cochange_a ON cochange_edges(file_a);
CREATE INDEX IF NOT EXISTS idx_cochange_b ON cochange_edges(file_b);

CREATE TABLE IF NOT EXISTS file_summaries (
  file_path TEXT PRIMARY KEY REFERENCES files(file_path) ON DELETE CASCADE,
  file_sha256 TEXT NOT NULL, summary TEXT NOT NULL, summary_hash TEXT NOT NULL,
  enriched INTEGER NOT NULL, updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS file_vectors (
  file_path TEXT PRIMARY KEY REFERENCES files(file_path) ON DELETE CASCADE,
  summary_hash TEXT NOT NULL, model_key TEXT NOT NULL, dims INTEGER NOT NULL,
  scale REAL NOT NULL, bin_sig BLOB NOT NULL, int8_vec BLOB NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_file_vectors_model ON file_vectors(model_key, summary_hash);
`;

export interface StoredFileMeta {
  filePath: string;
  language: ContextLanguage | null;
  textOnly: boolean;
  mtimeMs: number;
  size: number;
  sha256: string;
  totalTokens: number;
  imports: string[];
  updatedAt: number;
}

export interface StoredChunkRow extends Omit<ContextChunk, "kind"> {
  // 持久库也能读到旧版切片种类，不能按当前解析器的枚举收窄。
  kind?: string;
}

export interface UpsertFilePayload {
  meta: StoredFileMeta;
  symbols: readonly ContextSymbol[];
  chunks: readonly ContextChunk[];
}

export interface ContextDbStats extends IndexMarker {
  fileCount: number;
  symbolCount: number;
  chunkCount: number;
  edgeCount: number;
  vectorCount: number;
  fileSummaryCount: number;
  fileVectorCount: number;
  /** 仅指定模型时返回；两类向量计数仍是全表总数。 */
  hasModelVectors?: boolean;
  cochangeEdgeCount: number;
  goModulePath: string | null;
  truncated: boolean;
  /** 只投影已持久化的统计；旧库或尚未提交统计的首建不凭空补零。 */
  degradedFileCount?: number;
  failedFileCount?: number;
}

type StatusStats = ContextDbStats & { lineageCommits: number };

interface CachedStats {
  totals: Omit<StatusStats, "hasModelVectors">;
  modelKey: string | null;
  hasModelVectors: boolean;
}

interface PreservedVector extends QuantizedVectorPayload {
  contentHash: string;
  modelKey: string;
  updatedAt: number;
}

// 触发器 RAISE(IGNORE) 不抛异常。必写行被跳过时必须回滚，尤其不能拿上一次的
// lastInsertRowid 写 FTS，或给缺边的索引签发 complete。条件模型写入则允许零命中。
export function requireOneChange(result: { changes: number | bigint }, table: string): void {
  if (Number(result.changes) !== 1) throw new Error(`context-engine: ${table} write skipped`);
}

export class ContextSqliteStore {
  private closed = false;
  // 只有本连接最外层的 COMMIT 才会落盘；子批次释放保存点后仍须保留其准入条件。
  private commitChecks: Array<() => boolean> | null = null;
  /**
   * getStats 的计数缓存。
   *
   * 为什么必须缓存：设置页索引状态卡在索引进行中每 3 秒轮询一次 getStatus，
   * 而 `COUNT(*) FROM edges` 在真实库（77MB / 3 个索引）上实测 26ms——
   * SQLite 选了 `SCAN edges USING COVERING INDEX idx_edges_source_file`，
   * 把整张覆盖索引扫一遍。DatabaseSync 是同步的，这 26ms 会直接按住事件循环，
   * 在流式输出期间表现为周期性掉帧。8 条 COUNT 合计实测 45ms/次。
   *
   * 每次命中前统一核对本连接的变化计数及 schema 版本；其他连接的提交由 data_version 探测。
   *
   * 进程重启后第一次 getStats 会重算一次，这是正确代价。索引是否 ready 由完整 build marker
   * 决定，不再由 `stats.fileCount` 推导。
   */
  private statsCache: CachedStats | null = null;
  /**
   * 上次计算计数时观察到的 `PRAGMA data_version`。
   *
   * 为什么需要它：缓存是**进程内**的，而写库的人不一定是失效缓存的人。
   * Host 与 Agent 共用同一个 `context-v2.sqlite`（`ZCODE_CONTEXT_INDEX_ROOT`
   * 同一路径），一端写入后，另一端的 statsCache 永远不会失效。
   *
   * 后果不是"数字旧一点"：状态计数和完整 build marker 必须一起观察外部写入，
   * 否则 Host 可能继续展示旧快照并重复触发不必要的全量索引。
   *
   * SQLite 的 `data_version` 恰好只在本连接之外有写入时变化（实测：自写不 bump，
   * 他进程写会 bump），探测成本 0.006–0.012ms，正好用来做跨进程失效。
   */
  private statsDataVersion = 0;
  private localChanges = 0;
  private schemaVersion = 0;
  /**
   * 向量表常驻缓存（按表 + 模型键）。
   *
   * 为什么必须缓存：语义检索每轮都会 `SELECT ... FROM vectors WHERE model_key = ?`，
   * 真实库 9 万条 1024 维向量约 128MB；每轮对话重新读一遍是纯同步 IO，
   * 直接把 Host 主线程按住几十到上百毫秒。向量只在建库/增量时变化，
   * 用 `data_version`（跨进程）+ 事务提交（本进程）双条件失效即可。
   */
  private readonly vectorCache: VectorCache;
  private cachedStmts?: ReturnType<ContextSqliteStore["prepareStatements"]>;
  private markerStmt?: ReturnType<DatabaseSync["prepare"]>;
  private versionStmt?: ReturnType<DatabaseSync["prepare"]>;

  private constructor(
    readonly dbPath: string,
    readonly db: DatabaseSync,
    private readonly logger: ContextEngineLogger,
    private readonly canWrite?: () => boolean,
  ) {
    this.vectorCache = new VectorCache(db, () => this.getDataVersion());
  }

  private stmts() {
    return (this.cachedStmts ??= this.prepareStatements());
  }

  private prepareStatements() {
    const { db } = this;
    return {
      selectPreservedVectors: db.prepare(`SELECT v.content_hash AS contentHash, v.model_key AS modelKey,
          v.dims, v.scale, v.bin_sig AS binary, v.int8_vec AS int8, v.updated_at AS updatedAt
        FROM chunks c JOIN vectors v ON v.chunk_id = c.id AND v.content_hash = c.content_hash
        WHERE c.file_path = ?`),
      insertFile: db.prepare(`INSERT INTO files(
        file_path, language, text_only, mtime_ms, size, sha256, total_tokens, imports_json, updated_at
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      insertSym: db.prepare(`INSERT INTO symbols(
        id, file_path, name, norm_name, kind, start_line, end_line, doc_start_line, signature, exported, container_name
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      insertChunk: db.prepare(`INSERT INTO chunks(
        id, file_path, chunk_index, symbol_name, kind, start_line, end_line, signature, content_hash, content, tokens_approx
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
      insertFts: db.prepare(`INSERT INTO chunks_fts(rowid, chunk_id, file_path, symbol_name, search_tokens)
        VALUES(?, ?, ?, ?, ?)`),
      insertVector: db.prepare(`INSERT OR REPLACE INTO vectors(
        chunk_id, content_hash, model_key, dims, scale, bin_sig, int8_vec, updated_at
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`),
      touchMtime: db.prepare("UPDATE files SET mtime_ms = ? WHERE file_path = ?"),
      selectChunkRowids: db.prepare("SELECT rowid FROM chunks WHERE file_path = ?"),
      deleteFtsByRowid: db.prepare("DELETE FROM chunks_fts WHERE rowid = ?"),
      deleteFile: db.prepare("DELETE FROM files WHERE file_path = ?"),
      insertEdge: db.prepare(`INSERT INTO edges(source_file, source_symbol, target_file, target_symbol, kind, line)
        VALUES(?, ?, ?, ?, ?, ?)`),
      deleteEdgesBySource: db.prepare("DELETE FROM edges WHERE source_file = ?"),
      hasEdgesBySource: db.prepare("SELECT 1 FROM edges WHERE source_file = ? LIMIT 1"),
      selectEdgeTargetSymbols: db.prepare("SELECT DISTINCT target_symbol FROM edges WHERE target_file = ?"),
      updateEdgeTargetBySymbol: db.prepare("UPDATE edges SET target_file = ? WHERE target_file = ? AND target_symbol = ?"),
      clearEdgeTargetBySymbol: db.prepare("UPDATE edges SET target_file = NULL WHERE target_file = ? AND target_symbol = ?"),
      fillNullEdgeTargetBySymbol: db.prepare("UPDATE edges SET target_file = ? WHERE target_file IS NULL AND target_symbol = ?"),
    };
  }

  static open(
    cacheDir: string | null | undefined,
    logger: ContextEngineLogger,
    canWrite?: () => boolean,
  ): ContextSqliteStore {
    assertSynchronousScope();
    const dbPath = cacheDir ? join(cacheDir, CONTEXT_SQLITE_FILE) : ":memory:";
    let db: DatabaseSync | undefined;
    try {
      // 删除在另一进程完成时，旧请求可能刚好跨过 mkdir。只撤销本次新建且仍为空的目录，
      // 绝不递归移除其他连接已经建立的库；SQLite 自己不会在父目录消失后重建目录。
      assertCurrent(canWrite);
      if (cacheDir) {
        const created = mkdirSync(cacheDir, { recursive: true });
        try {
          assertCurrent(canWrite);
        } catch (error) {
          if (created) {
            try {
              rmdirSync(cacheDir);
            } catch (cleanupError) {
              const code = (cleanupError as NodeJS.ErrnoException).code;
              if (code !== "ENOENT" && code !== "ENOTEMPTY") {
                logger.warn("context-engine: failed to remove unused index directory", cleanupError);
              }
            }
          }
          throw error;
        }
      }
      db = new DatabaseSync(dbPath);
      const store = new ContextSqliteStore(dbPath, db, logger, canWrite);
      store.initialize();
      return store;
    } catch (error) {
      // 构造、配置、校验和建表只持有这一个句柄。即使确认为损坏，本连接也不能证明
      // 没有其他 Host / CLI 持有同一库；绝不能删除主库、WAL 或 SHM 再试一次。
      if (db?.isOpen) {
        try {
          db.close();
        } catch (closeError) {
          logger.warn("context-engine: failed to close uninitialized sqlite database", closeError);
        }
      }
      logger.warn(
        `context-engine: sqlite open failed (${classifyIndexOpenError(error)}); preserving index at ${dbPath}`,
        error,
      );
      throw error;
    }
  }

  private initialize(): void {
    const { db } = this;
    // 读 sqlite_schema 和切换 journal_mode 都可能取锁，必须提前设置有限等待。
    db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);
    assertCurrent(this.canWrite);
    const initialized = this.readSnapshot(() => hasCompatibleSchema(db));
    if (this.dbPath !== ":memory:") {
      // 文件库先开 WAL 再设 auto_vacuum 会保持 0；已有库不能靠这个 PRAGMA 改造布局。
      if (!initialized) {
        assertCurrent(this.canWrite);
        db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
      }
      // auto_vacuum 也可能等待文件锁，不能沿用等待前的授权去切换持久日志模式。
      assertCurrent(this.canWrite);
      // 切换失败时 SQLite 也可以只返回旧模式而不抛错；不能把这种连接当作 WAL 库交给两端共用。
      const mode = db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode;
      if (mode !== "wal") throw new Error(`context-engine: cannot enable WAL (journal_mode=${mode})`);
      db.exec("PRAGMA synchronous = NORMAL;");
      db.exec("PRAGMA journal_size_limit = 67108864;");
    }
    db.exec("PRAGMA temp_store = MEMORY;");
    db.exec("PRAGMA foreign_keys = ON;");
    // 已有库不会再经过建表事务；等 PRAGMA 解锁时若已撤权，也不能交出旧实例。
    if (initialized) return assertCurrent(this.canWrite);

    // 两端可能同时观察到空库。拿到写锁后再判一次；DDL 与版本必须同生共灭，
    // 否则第二个连接会看到有 meta 但没有 schema_version 的中间态。
    this.runTransaction(() => {
      if (hasCompatibleSchema(db)) return;
      db.exec(SCHEMA_SQL);
      this.setMeta("schema_version", String(CONTEXT_SQLITE_SCHEMA_VERSION));
    });
  }

  getDataVersion(): number {
    // data_version 不感知同连接的 SQL；total_changes() 又不统计 DROP TABLE 等 DDL。
    // 一次探测覆盖两类本地写入，否则缺表后仍可能从缓存返回上一次的成功统计和向量。
    this.versionStmt ??= this.db.prepare(
      "SELECT data_version, schema_version, total_changes() AS writes FROM pragma_data_version CROSS JOIN pragma_schema_version",
    );
    const row = this.versionStmt.get();
    if (!row) throw new Error("context-engine: missing sqlite version probe");
    const { data_version: version, schema_version: schema, writes } = row;
    if (typeof version !== "number" || !Number.isSafeInteger(version) ||
        typeof schema !== "number" || !Number.isSafeInteger(schema) ||
        typeof writes !== "number" || !Number.isSafeInteger(writes)) {
      throw new Error("context-engine: invalid sqlite version probe");
    }
    if (writes !== this.localChanges || schema !== this.schemaVersion) {
      this.localChanges = writes;
      this.schemaVersion = schema;
      this.clearCaches();
    }
    // 调用方拿它做跨连接代校验，不能把本地提交混入 SQLite 原始版本。
    return version;
  }

  private clearCaches(): void {
    this.statsCache = null;
    this.vectorCache.clear();
  }

  private vectorReader(): VectorCache {
    // 保存点内可以连续读、写、回滚。不能命中事务前的旧向量，也不能发布未提交副本。
    return this.db.isTransaction ? new VectorCache(this.db, () => this.getDataVersion()) : this.vectorCache;
  }

  /** 语义检索用：切片向量，按 (表, 模型键) 常驻缓存，`data_version` 变化即失效。 */
  getVectorsForModel(modelKey: string): QuantizedVectorRecord[] {
    return this.vectorReader().getVectors("vectors", "chunk_id", modelKey);
  }

  /** 语义检索用：文件摘要向量；与切片向量同一套缓存/失效规则。 */
  getFileVectorsForModel(modelKey: string): QuantizedVectorRecord[] {
    return this.vectorReader().getVectors("file_vectors", "file_path", modelKey);
  }

  /** 只建立同步 WAL 读快照，不抢写锁。已有事务直接复用，绝不结束调用方的事务。 */
  readSnapshot<T>(read: () => T): T {
    if (this.db.isTransaction) return this.callSync(read);
    this.db.exec("BEGIN DEFERRED;");
    try {
      const result = this.callSync(read);
      // 只读路径从不提交；即使回调误用了原生 db 写入也不能落盘。
      this.db.exec("ROLLBACK;");
      return result;
    } catch (error) {
      this.rollback(error, false);
      throw error;
    }
  }

  /** 旧库可只有失败总数。未知部分只能等完整扫描，不能把坏 JSON / 坏计数当作已恢复。 */
  getFileFailures(workspacePath?: string): { failedPaths: Set<string>; legacyCount: number } {
    // 先由 SQLite 限制返回大小，避免无界的旧元数据在 JS 线程上反序列化。
    const row = this.db.prepare(`SELECT
      (SELECT CASE WHEN length(CAST(value AS BLOB)) > ? THEN 0 ELSE value END
         FROM meta WHERE key='failed_file_paths') AS paths,
      (SELECT value FROM meta WHERE key='failed_file_count') AS count`).get(MAX_FAILURE_METADATA_BYTES);
    if (row?.paths === 0) throw new Error("context-engine: failed_file_paths exceeds metadata limit");
    if (!row || (row.paths !== null && typeof row.paths !== "string") ||
        (row.count !== null && typeof row.count !== "string")) {
      throw new Error("context-engine: invalid file failure metadata");
    }
    let paths: unknown;
    try {
      paths = row.paths === null ? [] : JSON.parse(row.paths);
    } catch (error) {
      throw new Error("context-engine: invalid failed_file_paths", { cause: error });
    }
    if (!Array.isArray(paths)) throw new Error("context-engine: invalid failed_file_paths");
    const failedPaths = new Set<string>();
    for (const path of paths) {
      if (typeof path !== "string" || !path || path.includes("\0") || failedPaths.has(path) ||
          path === ".." || path.startsWith("../") || normalizePosix(path) !== path ||
          (workspacePath !== undefined && toWorkspaceRelative(workspacePath, path) !== path)) {
        throw new Error("context-engine: invalid failed_file_paths");
      }
      failedPaths.add(path);
    }
    const count = row.count === null ? 0 : parseMetaCount("failed_file_count", row.count);
    if (count < failedPaths.size) throw new Error("context-engine: failed_file_count is smaller than its path set");
    return { failedPaths, legacyCount: count > failedPaths.size ? count : 0 };
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
    if (!row) return null;
    if (typeof row.value !== "string") throw new Error(`context-engine: invalid meta value: ${key}`);
    return row.value;
  }

  setMeta(key: string, value: string): void {
    // 单写也要受启用资格约束；批次内复用外层事务，不逐行读取开关。
    this.writeUnit(() => {
      if (key === "failed_file_paths" && Buffer.byteLength(value, "utf8") > MAX_FAILURE_METADATA_BYTES) {
        throw new Error("context-engine: failed_file_paths exceeds metadata limit");
      }
      const { changes } = this.db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES(?, ?)").run(key, value);
      // 触发器 RAISE(IGNORE) 不抛 SQL 错误；时间戳、错误和完成标记任何一个漏写都必须回滚。
      if (Number(changes) !== 1) throw new Error(`context-engine: meta write skipped: ${key}`);
    });
  }

  private readIndexMarker(): IndexMarkerRow {
    this.markerStmt ??= this.db.prepare(`SELECT ${INDEX_MARKER_COLUMNS}`);
    return this.markerStmt.get() as unknown as IndexMarkerRow;
  }

  getIndexMarker(): IndexMarker {
    return toIndexMarker(this.readIndexMarker());
  }

  isCurrentIndexBuild(generation: string): boolean {
    const row = this.readIndexMarker();
    return row.generation === generation && row.build_state === CONTEXT_BUILD_STATE_BUILDING;
  }

  private transitionBuild<T>(change: () => T): T {
    // 返回代号或发布成功必须代表真正落盘，不能把外层仍可回滚的 RELEASE 当作 COMMIT。
    if (this.writing) throw new Error("context-engine: index build transition requires its own transaction");
    return this.runTransaction(change);
  }

  beginIndexBuild(isCurrent?: () => boolean): string {
    // Host 与 CLI 的本地运行令牌会重号；持久代号须跨连接唯一，完成后保留供增量比对。
    assertCurrent(isCurrent);
    const previous = this.readIndexMarker();
    const generation = randomUUID();
    return this.transitionBuild(() => {
      // 等锁时另一写者可能已抢代或签发错误，即便调用方只传本地取消令牌也不能覆盖它。
      assertCurrent(isCurrent);
      if (!sameMarkerRow(previous, this.readIndexMarker())) {
        throw new IndexGenerationChangedError("context-engine: index changed before build admission");
      }
      this.setMeta(BUILD_GENERATION_META_KEY, generation);
      this.setMeta(CONTEXT_BUILD_STATE_META_KEY, CONTEXT_BUILD_STATE_BUILDING);
      // 开始构建只撤销 ready，不能提前推进时间或清空诊断。锁内写后不符是真实故障，不是取消。
      if (!sameMarkerRow(this.readIndexMarker(), { ...previous, generation, build_state: CONTEXT_BUILD_STATE_BUILDING })) {
        throw new Error("context-engine: inconsistent index start marker");
      }
      return generation;
    });
  }

  failIndexBuild(generation: string, message: string, isCurrent?: () => boolean, truncated = false): boolean {
    // 错误和成功竞争同一 building 代。不能在锁外验代后再单独提交 last_error。
    if ((isCurrent && isCurrent() !== true) || !this.isCurrentIndexBuild(generation)) return false;
    return this.transitionBuild(() => {
      const before = this.readIndexMarker();
      if (before.generation !== generation || before.build_state !== CONTEXT_BUILD_STATE_BUILDING ||
          (isCurrent && isCurrent() !== true)) return false;
      if (!message.trim()) throw new Error("context-engine: missing index failure message");
      if (truncated) this.setMeta("truncated", "1");
      this.setMeta("last_error", message);
      if ((truncated && this.getMeta("truncated") !== "1") ||
          !sameMarkerRow(this.readIndexMarker(), { ...before, last_error: message })) {
        throw new Error("context-engine: inconsistent index failure marker");
      }
      assertCurrent(isCurrent);
      return true;
    });
  }

  completeIndexBuild(
    generation: string, lastIndexedAt: number, isCurrent?: () => boolean, fullScanTruncated?: boolean,
  ): boolean {
    // 已取消/已失效的完成请求不等另一连接的写锁；拿到锁后仍必须重新判断。
    if ((isCurrent && isCurrent() !== true) || !this.isCurrentIndexBuild(generation)) return false;
    return this.transitionBuild(() => {
      if (!this.isCurrentIndexBuild(generation) || (isCurrent && isCurrent() !== true)) return false;
      if (!Number.isFinite(lastIndexedAt) || lastIndexedAt <= 0) {
        throw new RangeError("context-engine: invalid index completion timestamp");
      }
      // 只有确认全扫未超额的完成代能清除旧标记。增量省略此参数，不重判覆盖范围。
      if (fullScanTruncated === false) this.setMeta("truncated", "0");
      this.setMeta("last_indexed_at", String(lastIndexedAt));
      this.setMeta("last_error", "");
      // 增量调用方的令牌包含 building 判据，必须在最后一次状态切换前复核，不能在切换后误拒自己。
      assertCurrent(isCurrent);
      this.setMeta(CONTEXT_BUILD_STATE_META_KEY, CONTEXT_BUILD_STATE_COMPLETE);
      // 新完成代不能走无 state 的旧库兼容分支，四项写入后的事实必须完全匹配。
      const marker = this.readIndexMarker();
      if (marker.build_state !== CONTEXT_BUILD_STATE_COMPLETE || marker.generation !== generation ||
          (fullScanTruncated !== undefined && this.getMeta("truncated") !== (fullScanTruncated ? "1" : "0")) ||
          marker.last_indexed_at !== String(lastIndexedAt) || marker.last_error !== "") {
        throw new Error("context-engine: inconsistent index completion marker");
      }
      return true;
    });
  }

  private callSync<T>(fn: () => T): T {
    assertSynchronousScope();
    if (isAsyncFunction(fn)) throw new TypeError(SYNC_TRANSACTION_ERROR);
    const scope = { active: true };
    try {
      const out = transactionScope.run(scope, fn);
      if (out && typeof (out as { then?: unknown }).then === "function") {
        if (isPromise(out)) void out.catch((error) => this.logger.warn(SYNC_TRANSACTION_ERROR, error));
        throw new TypeError(SYNC_TRANSACTION_ERROR);
      }
      return out;
    } finally {
      scope.active = false;
    }
  }

  private rollback(error: unknown, nested: boolean): void {
    // FULL / IOERR 等可能已自动回滚。清理失败须封住外层提交，但不能盖掉原始异常。
    if (!this.db.isOpen || !this.db.isTransaction) return;
    try {
      this.db.exec(nested ? "ROLLBACK TO index_batch; RELEASE index_batch" : "ROLLBACK;");
    } catch (rollbackError) {
      if (nested) this.commitChecks?.push(() => { throw error; });
      this.logger.warn("context-engine: sqlite rollback failed", rollbackError);
      try {
        this.close();
      } catch (closeError) {
        this.logger.warn("context-engine: failed to close sqlite after rollback failure", closeError);
      }
    }
  }

  private get writing(): boolean {
    assertSynchronousScope();
    if (this.closed) throw new Error("ContextSqliteStore is closed");
    // 裸 BEGIN 没有准入/提交校验；SQLite 自动回滚后也不能在原回调中另开事务偷跑。
    const owned = this.commitChecks !== null;
    if (this.db.isTransaction !== owned) throw new Error("context-engine: unexpected sqlite transaction state");
    return owned;
  }

  runTransaction<T>(fn: () => T, isCurrent?: () => boolean): T {
    const nested = this.writing;
    // 已取消的批次不能卡在另一写者的 busy_timeout 上；锁前结果不能替代锁内校验。
    if (isAsyncFunction(fn)) throw new TypeError(SYNC_TRANSACTION_ERROR);
    if (!nested) {
      assertCurrent(this.canWrite);
      assertCurrent(isCurrent);
    }
    const checks = this.commitChecks ?? [];
    const start = checks.length;
    // 同名保存点总是匹配最近的一层。子批失败即使被外层捕获，也不能留下半批数据。
    this.db.exec(nested ? "SAVEPOINT index_batch" : "BEGIN IMMEDIATE;");
    this.commitChecks = checks;
    try {
      // 等写锁期间可能换代；批写期间开关也能被另一进程撤销。
      assertCurrent(this.canWrite);
      assertCurrent(isCurrent);
      if (isCurrent) checks.push(isCurrent);
      const out = this.callSync(fn);
      if (!this.db.isTransaction) throw new Error("context-engine: sqlite transaction ended before commit");
      for (let i = start; i < checks.length; i++) assertCurrent(checks[i]);
      assertCurrent(this.canWrite);
      this.db.exec(nested ? "RELEASE index_batch" : "COMMIT;");
      return out;
    } catch (error) {
      checks.length = start;
      this.rollback(error, nested);
      throw error;
    } finally {
      // 迟到的完成请求、重复模型批次都可能零写入。读缓存前已有 getDataVersion 屏障，
      // 不能因为空事务也执行了 COMMIT 就强迫下一次查询重扫整张向量表和边表。
      if (!nested) this.commitChecks = null;
    }
  }

  // 单文件和单个边源不能拆开提交。批次内复用外层事务，但不能让调用方捕获 SQL 错误后
  // 仍提交已经删旧、尚未写新的半个文件；需要局部恢复时由调用方显式建立子事务保存点。
  private writeUnit(write: () => void): void {
    if (!this.writing) return this.runTransaction(write);
    try {
      write();
    } catch (error) {
      this.commitChecks!.push(() => { throw error; });
      throw error;
    }
  }

  private checkBatch(): void {
    assertCurrent(this.canWrite);
    for (const current of this.commitChecks!) assertCurrent(current);
  }

  upsertFileInTransaction(payload: UpsertFilePayload, options?: { skipDelete?: boolean }): void {
    this.writeUnit(() => this.writeFile(payload, options?.skipDelete));
  }

  private writeFile(payload: UpsertFilePayload, skipDelete?: boolean): void {
    const { meta, symbols, chunks } = payload;
    const s = this.stmts();

    const vectorByHash = new Map<string, PreservedVector>();
    if (!skipDelete) {
      // 表按 chunk_id 只容纳一个模型。仅复用与旧切片匹配的向量；相同内容取最新一份，
      // 避免每个新切片再遍历整份文件的向量，以及按遍历顺序用旧模型覆盖新模型。
      const vectors = s.selectPreservedVectors.all(meta.filePath) as unknown as PreservedVector[];
      for (const vector of vectors) {
        // 检索端不会认领空模型键，重切片时也不能用这种旧行挤掉可复用的同内容向量。
        if (typeof vector.modelKey !== "string" || !vector.modelKey.trim()) continue;
        const prev = vectorByHash.get(vector.contentHash);
        if (!prev || prev.updatedAt < vector.updatedAt) vectorByHash.set(vector.contentHash, vector);
      }
      this.deleteFile(meta.filePath);
    }

    requireOneChange(s.insertFile.run(
      meta.filePath, meta.language, meta.textOnly ? 1 : 0,
      meta.mtimeMs, meta.size, meta.sha256, meta.totalTokens, JSON.stringify(meta.imports), meta.updatedAt,
    ), "files");

    for (const [index, sym] of symbols.entries()) {
      if (index && index % ROWS_PER_GUARD === 0) this.checkBatch();
      if (sym.filePath !== meta.filePath) throw new Error("context-engine: symbol belongs to another file");
      const normName = sym.name.toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]/gu, "");
      requireOneChange(s.insertSym.run(
        sym.id, sym.filePath, sym.name, normName, sym.kind,
        sym.startLine, sym.endLine, sym.docStartLine ?? null,
        sym.signature, sym.exported ? 1 : 0, sym.containerName ?? null,
      ), "symbols");
    }

    for (const [index, chunk] of chunks.entries()) {
      if (index && index % CHUNKS_PER_GUARD === 0) this.checkBatch();
      if (chunk.filePath !== meta.filePath) throw new Error("context-engine: chunk belongs to another file");
      const inserted = s.insertChunk.run(
        chunk.id, chunk.filePath, chunk.chunkIndex, chunk.symbolName ?? null, chunk.kind ?? null,
        chunk.startLine, chunk.endLine, chunk.signature ?? null,
        chunk.contentHash, chunk.content, chunk.tokensApprox,
      );
      requireOneChange(inserted, "chunks");
      requireOneChange(s.insertFts.run(
        inserted.lastInsertRowid, chunk.id, chunk.filePath, chunk.symbolName ?? "",
        buildChunkFtsSearchText(chunk.content, chunk.filePath, chunk.symbolName),
      ), "chunks_fts");
      // chunks_trigram 由 schema 里的 AFTER INSERT 触发器自动维护
      // （外部内容模式要求走 'delete'/'insert' 命令，手工插会破坏索引一致性）。

      const prev = vectorByHash.get(chunk.contentHash);
      if (prev) {
        requireOneChange(s.insertVector.run(
          chunk.id, chunk.contentHash, prev.modelKey, prev.dims, prev.scale, prev.binary, prev.int8, prev.updatedAt,
        ), "vectors");
      }
    }
  }

  touchFileMtime(filePath: string, mtimeMs: number): void {
    this.writeUnit(() => requireOneChange(this.stmts().touchMtime.run(mtimeMs, filePath), "files.mtime_ms"));
  }

  deleteFileFtsAndRows(filePath: string): void {
    this.writeUnit(() => this.deleteFile(filePath));
  }

  private deleteFile(filePath: string): void {
    const s = this.stmts();
    // FTS5 `chunk_id` 为 UNINDEXED，按 IN (SELECT id ...) 触发 O(N) 全表扫描；
    // 通过 chunks.rowid 主键对齐 FTS rowid 删除可降为 O(log N) 常数级。
    //
    // chunks_trigram 不用手工删：schema 里的 AFTER DELETE 触发器会在
    // deleteFile 级联删除 chunks 时同步维护索引（外部内容模式必须走 'delete' 命令）。
    const rows = s.selectChunkRowids.all(filePath) as Array<{ rowid: number | bigint }>;
    for (const [index, { rowid }] of rows.entries()) {
      if (index && index % CHUNKS_PER_GUARD === 0) this.checkBatch();
      s.deleteFtsByRowid.run(rowid);
    }
    // 重复删除可以零命中，但如果触发器拒删后原行仍在，前面的 FTS 删除也必须回滚。
    const deleted = s.deleteFile.run(filePath);
    if (!deleted.changes && this.db.prepare("SELECT 1 FROM files WHERE file_path = ?").get(filePath)) {
      throw new Error("context-engine: files delete skipped");
    }
  }

  clearAllEdgesInTransaction(): void {
    this.writeUnit(() => {
      this.db.exec("DELETE FROM edges;");
      if (this.db.prepare("SELECT 1 FROM edges LIMIT 1").get()) {
        throw new Error("context-engine: edges delete skipped");
      }
    });
  }

  insertEdgesBatchInTransaction(edges: readonly ContextEdge[]): void {
    this.writeUnit(() => this.insertEdges(edges));
  }

  private insertEdges(edges: readonly ContextEdge[], sourceFile?: string): void {
    const { insertEdge } = this.stmts();
    for (const [index, edge] of edges.entries()) {
      if (index && index % ROWS_PER_GUARD === 0) this.checkBatch();
      if (sourceFile !== undefined && edge.sourceFile !== sourceFile) {
        throw new Error("context-engine: edge belongs to another source");
      }
      requireOneChange(insertEdge.run(
        edge.sourceFile, edge.sourceSymbol ?? null, edge.targetFile ?? null,
        edge.targetSymbol, edge.kind, edge.line,
      ), "edges");
    }
  }

  replaceAllEdgesInTransaction(edges: readonly ContextEdge[]): void {
    this.writeUnit(() => {
      this.clearAllEdgesInTransaction();
      this.insertEdges(edges);
    });
  }

  replaceEdgesForFiles(edgesBySource: ReadonlyMap<string, readonly ContextEdge[]>): void {
    this.writeUnit(() => {
      const { deleteEdgesBySource, hasEdgesBySource } = this.stmts();
      for (const [sourceFile, fileEdges] of edgesBySource) {
        deleteEdgesBySource.run(sourceFile);
        // 空数组表示已确认无引用。触发器拒删若未报错，不能把旧边继续当作本代的结果。
        if (hasEdgesBySource.get(sourceFile)) throw new Error("context-engine: source edges delete skipped");
        this.insertEdges(fileEdges, sourceFile);
      }
    });
  }

  /** 某文件当前所有 edge 的 target_symbol 去重集合（用于删除/重命名后反查重绑）。 */
  listEdgeTargetSymbolsForFile(filePath: string): string[] {
    const rows = this.stmts().selectEdgeTargetSymbols.all(filePath) as Array<{ target_symbol: string }>;
    return rows.map((row) => row.target_symbol);
  }

  /**
   * 按 `target_symbol` 重绑某个目标文件上的 edge.target_file。
   *
   * `mapping` 的值是新的 target_file；`null` 表示该符号已无唯一导出者，必须置空，
   * 避免留下指向已删除文件的悬空边（`edges.target_file` 没有外键约束）。
   */
  reconcileEdgeTargetsInTransaction(
    filePath: string,
    mapping: ReadonlyMap<string, string | null>,
  ): void {
    this.writeUnit(() => {
      const { updateEdgeTargetBySymbol, clearEdgeTargetBySymbol, fillNullEdgeTargetBySymbol } = this.stmts();
      for (const [targetSymbol, nextTarget] of mapping) {
        if (nextTarget === null) {
          clearEdgeTargetBySymbol.run(filePath, targetSymbol);
        } else if (nextTarget === filePath) {
          // 新绑定：只填悬空边，不动已经指向别处的边。
          fillNullEdgeTargetBySymbol.run(nextTarget, targetSymbol);
        } else {
          updateEdgeTargetBySymbol.run(nextTarget, filePath, targetSymbol);
        }
      }
    });
  }

  checkpointWal(mode: "PASSIVE" | "TRUNCATE" = "PASSIVE", isCurrent?: () => boolean): void {
    if (this.closed || this.dbPath === ":memory:") return;
    // checkpoint 不能放入写事务；竞争由 SQLite 返回 busy，真正的 I/O 错误不能吞掉。
    if (this.writing) throw new Error("context-engine: cannot checkpoint inside a transaction");
    assertCurrent(this.canWrite);
    assertCurrent(isCurrent);
    const result = this.db.prepare(`PRAGMA wal_checkpoint(${mode})`).get();
    if (result?.busy === 1) this.logger.warn("context-engine: sqlite WAL checkpoint busy");
  }

  /**
   * 增量回收空闲页。
   *
   * 索引是「重建频率不低 + 删除频繁」的负载：文件改名、删除、chunk 重新切分
   * 都会留下空闲页。实测一个真实工作区的库有 23.8% 碎片（766MB），
   * 且此前完全没有回收机制，碎片只增不减。
   *
   * 用 `incremental_vacuum` 而不是 `VACUUM`：后者在 3GB 库上要几十秒并持有
   * 排他写锁，用户会明显卡住；前者按页回收，可以分批做。
   *
   * @param maxPages 每次最多回收多少页（默认 2000 页 ≈ 8MB），
   *                 刻意限制单次工作量，避免在索引路径上产生长事务。
   */
  reclaimFreePages(maxPages = 2000, isCurrent?: () => boolean): void {
    if (this.closed || this.dbPath === ":memory:") return;
    if (!Number.isSafeInteger(maxPages) || maxPages <= 0) throw new RangeError("context-engine: invalid vacuum budget");
    assertCurrent(this.canWrite);
    assertCurrent(isCurrent);
    // 1 = FULL，2 = INCREMENTAL。旧库不能靠切换 PRAGMA 改造，且不能自动执行全库 VACUUM。
    if (this.db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum !== 2) return;
    const free = this.db.prepare("PRAGMA freelist_count").get()?.freelist_count;
    if (typeof free !== "number" || free < maxPages) return;
    const marker = this.readIndexMarker();
    this.runTransaction(() => {
      this.db.exec(`PRAGMA incremental_vacuum(${maxPages});`);
    }, () => (!isCurrent || isCurrent() === true) && sameMarkerRow(marker, this.readIndexMarker()));
  }

  private writeVectorBatch(
    table: "vectors" | "file_vectors",
    ids: readonly string[],
    write: () => number,
    isCurrent?: () => boolean,
  ): number {
    // 每包提交都会触发状态广播。只补几十条向量就重数全仓 edges / symbols，会同步卡住 Host。
    // 嵌套事务还可回滚，或原快照已被别的写者作废时，仍走普通失效路径。
    if (!this.statsCache || this.writing) return this.runTransaction(write, isCurrent);
    let updated: CachedStats | undefined;
    const written = this.runTransaction(() => {
      const version = this.getDataVersion();
      const base = this.statsCache;
      if (!base || version !== this.statsDataVersion) return write();
      const previousChanges = this.localChanges;
      const key = table === "vectors" ? "chunk_id" : "file_path";
      const field = table === "vectors" ? "vectorCount" : "fileVectorCount";
      // REPLACE、重复 ID、失效的哈希都使写入数不等于净增加数。只按本批主键在锁内取差值。
      const probe = this.db.prepare(
        `SELECT COUNT(*) AS n, ${MODEL_VECTOR_COLUMN} FROM ${table} WHERE ${key} IN (SELECT value FROM json_each($ids))`,
      );
      const keys = JSON.stringify(ids);
      const probeBatch = (modelKey: string | null) => {
        const row = probe.get({ $modelKey: modelKey, $ids: keys });
        if (typeof row?.n !== "number") throw new Error("context-engine: invalid vector batch count");
        return { count: row.n, hasModelVectors: row.model_vectors === 1 };
      };
      const before = probeBatch(null).count;
      const changed = write();
      // 触发器等若还改了别的行，不能继续复用其余表的统计。版本探测也会失效旧向量缓存。
      if (changed && this.getDataVersion() === version && this.localChanges === previousChanges + changed) {
        // REPLACE 可在总数不变时移走缓存模型的最后一条向量，不能只按本批写入模型推断。
        const after = probeBatch(base.modelKey);
        updated = {
          modelKey: base.modelKey,
          hasModelVectors: after.hasModelVectors,
          totals: { ...base.totals, [field]: base.totals[field] + after.count - before },
        };
      }
      return changed;
    }, isCurrent);
    // 只有最外层 COMMIT 成功才发布；外部紧随其后的提交仍由原 statsDataVersion 拦截。
    if (updated) this.statsCache = updated;
    return written;
  }

  upsertVectorsInTransaction(
    modelKey: string,
    entries: readonly (QuantizedVectorPayload & { chunkId: string; contentHash: string })[],
    isCurrent?: () => boolean,
  ): number {
    // 空模型键在检索侧没有所有者，不能让它替换已有有效模型的结果。非空键逐字匹配。
    if (entries.length === 0 || !modelKey.trim()) return 0;
    // 异步返回时切片可能已被改写或删除，也可能已由另一端补齐。只写仍待补算的版本，
    // 与 listPendingVectorChunks 使用同一判据，不能把重复结果计成新进度。
    return this.writeVectorBatch("vectors", entries.map((e) => e.chunkId), () => {
      const stmt = this.db.prepare(
        `INSERT OR REPLACE INTO vectors(chunk_id, content_hash, model_key, dims, scale, bin_sig, int8_vec, updated_at)
         SELECT c.id, c.content_hash, ?, ?, ?, ?, ?, ? FROM chunks c
         WHERE c.id = ? AND c.content_hash = ? AND NOT EXISTS (
           SELECT 1 FROM vectors v WHERE v.chunk_id = c.id AND v.content_hash = c.content_hash AND v.model_key = ?
         )`,
      );
      const now = Date.now();
      let changed = 0;
      for (const e of entries) {
        const result = stmt.run(modelKey, e.dims, e.scale, e.binary, e.int8, now, e.chunkId, e.contentHash, modelKey);
        changed += Number(result.changes);
      }
      return changed;
    }, isCurrent);
  }

  upsertFileSummariesInTransaction(
    entries: readonly {
      filePath: string;
      fileSha256: string;
      summary: string;
      summaryHash: string;
      enriched: boolean;
    }[],
    isCurrent?: () => boolean,
  ): number {
    if (entries.length === 0) return 0;
    // 同一 SHA 只允许「缺失 → 结构摘要 → 首次增强」，迟到的重放不计进度。
    return this.runTransaction(() => {
      const stmt = this.db.prepare(
        `INSERT OR REPLACE INTO file_summaries(file_path, file_sha256, summary, summary_hash, enriched, updated_at)
         SELECT f.file_path, f.sha256, ?, ?, ?, ? FROM files f
         WHERE f.file_path = ? AND f.sha256 = ? AND NOT EXISTS (
           SELECT 1 FROM file_summaries fs WHERE fs.file_path = f.file_path AND fs.file_sha256 = f.sha256
             AND (fs.enriched = 1 OR ? = 0)
         )`,
      );
      // 文件向量外键指向 files，不会随摘要换版级联失效。只在本次确实写入后清旧向量，
      // 否则过期回调会删掉新结果，或让补算窗口的 fileVectorCount 虚高。
      const invalidate = this.db.prepare("DELETE FROM file_vectors WHERE file_path = ? AND summary_hash <> ?");
      const now = Date.now();
      let changed = 0;
      for (const e of entries) {
        const enriched = e.enriched ? 1 : 0;
        const result = stmt.run(e.summary, e.summaryHash, enriched, now, e.filePath, e.fileSha256, enriched);
        if (Number(result.changes) === 0) continue;
        invalidate.run(e.filePath, e.summaryHash);
        changed++;
      }
      return changed;
    }, isCurrent);
  }

  upsertFileVectorsInTransaction(
    modelKey: string,
    entries: readonly (QuantizedVectorPayload & { filePath: string; summaryHash: string })[],
    isCurrent?: () => boolean,
  ): number {
    if (entries.length === 0 || !modelKey.trim()) return 0;
    return this.writeVectorBatch("file_vectors", entries.map((e) => e.filePath), () => {
      // 除了复核摘要哈希，还要确认摘要属于当前文件；旧库残留的摘要不能给新文件补向量。
      const stmt = this.db.prepare(
        `INSERT OR REPLACE INTO file_vectors(file_path, summary_hash, model_key, dims, scale, bin_sig, int8_vec, updated_at)
         SELECT fs.file_path, fs.summary_hash, ?, ?, ?, ?, ?, ? FROM file_summaries fs
         JOIN files f ON f.file_path = fs.file_path AND f.sha256 = fs.file_sha256
         WHERE fs.file_path = ? AND fs.summary_hash = ? AND NOT EXISTS (
           SELECT 1 FROM file_vectors v WHERE v.file_path = fs.file_path
             AND v.summary_hash = fs.summary_hash AND v.model_key = ?
         )`,
      );
      const now = Date.now();
      let changed = 0;
      for (const e of entries) {
        const result = stmt.run(modelKey, e.dims, e.scale, e.binary, e.int8, now, e.filePath, e.summaryHash, modelKey);
        changed += Number(result.changes);
      }
      return changed;
    }, isCurrent);
  }

  // 修复原因（2026-12-27）：重建校验只需实际行数，不能因旧覆盖标记损坏而挡住整扫自修复。
  getFileCount(): number {
    const count = this.db.prepare("SELECT COUNT(*) AS n FROM files").get()?.n;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
      throw new Error("context-engine: invalid file count");
    }
    return count;
  }

  getStats(modelKey?: string): ContextDbStats {
    // 保留原计数接口的字段集合；管理页另取与共变边同一提交的历史条数。
    const { lineageCommits: _lineageCommits, ...stats } = this.getStatusStats(modelKey);
    return stats;
  }

  getStatusStats(modelKey?: string): StatusStats {
    // 切模型不改变 data_version。仅无参调用可复用任意模型的全表计数，且不能多返回模型字段。
    const key = modelKey?.trim() ? modelKey : null;
    const snapshot = (cache: CachedStats): StatusStats => modelKey === undefined
      ? { ...cache.totals }
      : { ...cache.totals, hasModelVectors: cache.hasModelVectors };
    // 先取版本，再用单条 SELECT 读取同一快照的计数与完成代。若两者之间外部提交，
    // 下次最多多算一次；反过来会把旧快照标成新版本。事务内不复用或发布未提交缓存。
    const inTransaction = this.db.isTransaction;
    const dataVersion = this.getDataVersion();
    const cached = this.statsCache;
    if (!inTransaction && cached && dataVersion === this.statsDataVersion) {
      if (modelKey === undefined || cached.modelKey === key) return snapshot(cached);
      // 切换模型不影响全库计数。只探测新模型，前后版本一致才可拼回原完成代。
      const row = this.db.prepare(`SELECT ${MODEL_VECTOR_COLUMN}`).get({ $modelKey: key });
      if (this.getDataVersion() === dataVersion && this.statsCache === cached) {
        this.statsCache = { ...cached, modelKey: key, hasModelVectors: row?.model_vectors === 1 };
        return snapshot(this.statsCache);
      }
    }
    const row = this.db.prepare(
      `SELECT
         (SELECT COUNT(*) FROM files) AS fileCount,
         (SELECT COUNT(*) FROM symbols) AS symbolCount,
         (SELECT COUNT(*) FROM chunks) AS chunkCount,
         (SELECT COUNT(*) FROM edges) AS edgeCount,
         (SELECT COUNT(*) FROM vectors) AS vectorCount,
         (SELECT COUNT(*) FROM file_summaries WHERE enriched = 1) AS fileSummaryCount,
         (SELECT COUNT(*) FROM file_vectors) AS fileVectorCount,
         (SELECT COUNT(*) FROM cochange_edges) AS cochangeEdgeCount,
         (SELECT COUNT(*) FROM lineage_commits) AS lineageCommits,
         (SELECT value FROM meta WHERE key='go_module_path') AS goModulePath,
         (SELECT value FROM meta WHERE key='truncated') AS truncated,
         (SELECT value FROM meta WHERE key='degraded_file_count') AS degraded,
         (SELECT value FROM meta WHERE key='failed_file_count') AS failed,
         ${MODEL_VECTOR_COLUMN},
         ${INDEX_MARKER_COLUMNS}`,
    ).get({ $modelKey: key }) as unknown as IndexMarkerRow &
      Omit<CachedStats["totals"], keyof IndexMarker | "truncated" | "degradedFileCount" | "failedFileCount"> &
      Record<"truncated" | "degraded" | "failed", string | null> & { model_vectors: number | null };
    // 读完完成代再逐键读统计会混入另一连接的下一代。轮询只需两个标量，不加载失败路径集合；
    // 首次读取就失败的路径从未写进 files，失败数不能像降级数一样按 fileCount 截断。
    const { build_state, generation, last_indexed_at, last_error, truncated, degraded, failed, model_vectors, ...counts } = row;
    const totals = {
      ...counts,
      ...toIndexMarker({ build_state, generation, last_indexed_at, last_error }),
      truncated: parseTruncatedMarker(truncated),
      ...(degraded !== null ? { degradedFileCount: Math.min(counts.fileCount, parseMetaCount("degraded_file_count", degraded)) } : {}),
      ...(failed !== null ? { failedFileCount: parseMetaCount("failed_file_count", failed) } : {}),
    };
    const result = { totals, modelKey: key, hasModelVectors: model_vectors === 1 };
    if (!inTransaction) {
      // 调用方拿到的是快照，不共享缓存对象，避免一次本地修改伪造后续轮询的完成凭据。
      this.statsCache = result;
      this.statsDataVersion = dataVersion;
    }
    return snapshot(result);
  }

  close(): void {
    if (this.closed) return;
    // 关闭失败必须传给上层；提前标记 closed 会让删除流程误判句柄已释放且无法重试。
    this.db.close();
    this.closed = true;
    this.cachedStmts = undefined;
    this.markerStmt = this.versionStmt = undefined;
    this.clearCaches();
  }
}

class IndexGenerationChangedError extends Error {
  readonly code = "index_generation_changed";
}

function assertCurrent(isCurrent?: () => boolean): void {
  if (isCurrent && isCurrent() !== true) {
    throw new IndexGenerationChangedError("context-engine: index write permission or generation changed");
  }
}

class IncompatibleIndexSchemaError extends Error {
  readonly kind = "schema_mismatch";

  constructor(found: string) {
    super(`context-engine: incompatible schema_version ${found}; expected ${CONTEXT_SQLITE_SCHEMA_VERSION}`);
  }
}

/** 仅真正的空库允许首次建表；缺表、读版本失败或版本值异常不能当作升级授权。 */
function hasCompatibleSchema(db: DatabaseSync): boolean {
  const objects = db.prepare("SELECT type, name FROM sqlite_schema").all();
  if (objects.length === 0) return false;
  const names = new Set(objects.map(({ type, name }) => `${type}:${name}`));
  if (!names.has("table:meta")) throw new Error("context-engine: existing index has no meta table");
  const version = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get()?.value;
  if (typeof version !== "string" || !/^(0|[1-9]\d*)$/.test(version) || !Number.isSafeInteger(Number(version))) {
    throw new Error("context-engine: missing or invalid schema_version");
  }
  if (version !== String(CONTEXT_SQLITE_SCHEMA_VERSION)) throw new IncompatibleIndexSchemaError(version);

  // 不能对残缺的同版本库补建空表：旧 complete 会把丢失的 FTS / 边伪装成真实零命中。
  for (const name of [
    "table:files", "table:chunks", "table:symbols", "table:edges", "table:vectors",
    "table:lineage_commits", "table:lineage_skipped", "table:cochange_edges",
    "table:file_summaries", "table:file_vectors", "table:chunks_fts", "table:chunks_trigram",
    // queryReferenceEdges 用 INDEXED BY 强制此索引，缺失时不能到首次查询才发现库不可用。
    "index:idx_symbols_file",
    "trigger:chunks_trigram_ai", "trigger:chunks_trigram_ad", "trigger:chunks_trigram_au",
  ]) {
    if (!names.has(name)) throw new Error(`context-engine: missing index object ${name}`);
  }
  // sqlite_schema 里有记录不代表当前 SQLite 运行时能加载 FTS5；只准备语句，不扫描索引。
  db.prepare("SELECT rowid FROM chunks_fts UNION ALL SELECT rowid FROM chunks_trigram LIMIT 0");
  return true;
}

function classifyIndexOpenError(error: unknown): DatabaseStartupErrorCode | "index_generation_changed" {
  if (error instanceof IndexGenerationChangedError) return error.code;
  if (error instanceof IncompatibleIndexSchemaError) return error.kind;
  // 提取原始 cause 的结构化码，不让通用包装的 kind、ERR_SQLITE_ERROR 或文案冒充损坏。
  const { sqliteCode, systemCode } = databaseStartupErrorDetails(error);
  const primary = sqliteCode !== undefined && sqliteCode > 0 ? sqliteCode & 0xff : undefined;
  if (systemCode === "EROFS") return "permission_denied";
  if (systemCode === "EBUSY" || systemCode === "EAGAIN") return "lock_timeout";
  const kind = classifyDatabaseStartupError({ code: systemCode, errcode: primary });
  // 共享分类器处理 SQLITE_BUSY (5)，还需覆盖 SQLITE_LOCKED (6) 及扩展码。
  if (kind === "sql_failed" && primary === 6) return "lock_timeout";
  return kind;
}

/**
 * 冷启动只认完整 build marker，绝不拿 files 表的非零计数冒充 ready。
 * `last_indexed_at` 是 v3 marker 写入前的兼容元数据；新库一旦写过 state，就只信 state。
 */
export function hasCompleteIndexMarker(
  store: Pick<ContextSqliteStore, "getMeta"> & Partial<Pick<ContextSqliteStore, "getIndexMarker">>,
): boolean {
  if (store.getIndexMarker) return store.getIndexMarker().complete;
  // 兼容只提供 getMeta 的调用方；实际 SQLite 连接始终走上面的原子快照。
  const state = store.getMeta(CONTEXT_BUILD_STATE_META_KEY);
  if (state !== null) return state === CONTEXT_BUILD_STATE_COMPLETE;
  return parseIndexedAt(store.getMeta("last_indexed_at")) !== null;
}

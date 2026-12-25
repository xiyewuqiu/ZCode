import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ContextChunk,
  ContextEdge,
  ContextEngineLogger,
  ContextSymbol,
} from "./contract.js";
import type { ContextLanguage } from "./languages.js";
import type { QuantizedVectorRecord } from "./quantizedVectors.js";
import { buildChunkFtsSearchText } from "./tokenizer.js";

/**
 * Context Engine V2 SQLite WAL 持久化存储核心（建表与事务写入）。
 */

export const CONTEXT_SQLITE_FILE = "context-v2.sqlite";
/**
 * 索引库 schema 版本。
 *
 * 6：chunks_trigram 改用 FTS5 外部内容模式（content='chunks'），不再复制原文。
 * 实测同一工作区的 trigram 表占 1949MB，改后省约 41%。旧库布局不同，
 * 版本不匹配时由初始化逻辑删库重建——索引是可重建的派生数据，重建比原地迁移
 * 更简单也更可靠（原地 ALTER 一个 2GB 的 FTS 表风险与耗时都不划算）。
 */
export const CONTEXT_SQLITE_SCHEMA_VERSION = 6;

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
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS files (
  file_path TEXT PRIMARY KEY,
  language TEXT,
  text_only INTEGER NOT NULL,
  mtime_ms REAL NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  total_tokens INTEGER NOT NULL,
  imports_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY,
  file_path TEXT NOT NULL REFERENCES files(file_path) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  symbol_name TEXT,
  kind TEXT,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  signature TEXT,
  content_hash TEXT NOT NULL,
  content TEXT NOT NULL,
  tokens_approx INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunks_file ON chunks(file_path);
CREATE INDEX IF NOT EXISTS idx_chunks_hash ON chunks(content_hash);

CREATE TABLE IF NOT EXISTS symbols (
  id TEXT PRIMARY KEY,
  file_path TEXT NOT NULL REFERENCES files(file_path) ON DELETE CASCADE,
  name TEXT NOT NULL,
  norm_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  start_line INTEGER NOT NULL,
  end_line INTEGER NOT NULL,
  doc_start_line INTEGER,
  signature TEXT NOT NULL,
  exported INTEGER NOT NULL,
  container_name TEXT
);
CREATE INDEX IF NOT EXISTS idx_symbols_norm ON symbols(norm_name);
CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(file_path);

CREATE TABLE IF NOT EXISTS edges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_file TEXT NOT NULL REFERENCES files(file_path) ON DELETE CASCADE,
  source_symbol TEXT,
  target_file TEXT,
  target_symbol TEXT NOT NULL,
  kind TEXT NOT NULL,
  line INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_edges_target_sym ON edges(target_symbol);
CREATE INDEX IF NOT EXISTS idx_edges_target_file ON edges(target_file);
CREATE INDEX IF NOT EXISTS idx_edges_source_file ON edges(source_file);

CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  chunk_id UNINDEXED,
  file_path,
  symbol_name,
  search_tokens,
  tokenize='unicode61'
);

CREATE VIRTUAL TABLE IF NOT EXISTS chunks_trigram USING fts5(
  chunk_id UNINDEXED,
  file_path,
  raw_text,
  content='chunks',
  content_rowid='rowid',
  tokenize='trigram'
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
  content_hash TEXT NOT NULL,
  model_key TEXT NOT NULL,
  dims INTEGER NOT NULL,
  scale REAL NOT NULL,
  bin_sig BLOB NOT NULL,
  int8_vec BLOB NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vectors_model ON vectors(model_key, content_hash);

CREATE TABLE IF NOT EXISTS lineage_commits (
  sha TEXT PRIMARY KEY,
  short_sha TEXT NOT NULL,
  author TEXT NOT NULL,
  authored_at INTEGER NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  intent TEXT NOT NULL,
  summary TEXT NOT NULL,
  modules_json TEXT NOT NULL,
  files_json TEXT NOT NULL,
  symbols_json TEXT NOT NULL,
  edge_cases_json TEXT NOT NULL,
  excerpt TEXT NOT NULL,
  terms_json TEXT NOT NULL,
  length INTEGER NOT NULL,
  enriched INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS lineage_skipped (
  sha TEXT PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS cochange_edges (
  file_a TEXT NOT NULL,
  file_b TEXT NOT NULL,
  weight REAL NOT NULL,
  commit_count INTEGER NOT NULL,
  last_authored_at INTEGER NOT NULL,
  PRIMARY KEY (file_a, file_b)
);
CREATE INDEX IF NOT EXISTS idx_cochange_a ON cochange_edges(file_a);
CREATE INDEX IF NOT EXISTS idx_cochange_b ON cochange_edges(file_b);

CREATE TABLE IF NOT EXISTS file_summaries (
  file_path TEXT PRIMARY KEY REFERENCES files(file_path) ON DELETE CASCADE,
  file_sha256 TEXT NOT NULL,
  summary TEXT NOT NULL,
  summary_hash TEXT NOT NULL,
  enriched INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS file_vectors (
  file_path TEXT PRIMARY KEY REFERENCES files(file_path) ON DELETE CASCADE,
  summary_hash TEXT NOT NULL,
  model_key TEXT NOT NULL,
  dims INTEGER NOT NULL,
  scale REAL NOT NULL,
  bin_sig BLOB NOT NULL,
  int8_vec BLOB NOT NULL,
  updated_at INTEGER NOT NULL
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

export interface StoredChunkRow {
  id: string;
  filePath: string;
  chunkIndex: number;
  symbolName?: string;
  kind?: string;
  startLine: number;
  endLine: number;
  signature?: string;
  contentHash: string;
  content: string;
  tokensApprox: number;
}

export interface UpsertFilePayload {
  meta: StoredFileMeta;
  symbols: readonly ContextSymbol[];
  chunks: readonly ContextChunk[];
}

export interface ContextDbStats {
  fileCount: number;
  symbolCount: number;
  chunkCount: number;
  edgeCount: number;
  vectorCount: number;
  fileSummaryCount: number;
  fileVectorCount: number;
  cochangeEdgeCount: number;
  lastIndexedAt: number | null;
  goModulePath: string | null;
  truncated: boolean;
}

export class ContextSqliteStore {
  readonly dbPath: string;
  readonly db: DatabaseSync;
  private closed = false;
  /**
   * getStats 的计数缓存。
   *
   * 为什么必须缓存：设置页索引状态卡在索引进行中每 3 秒轮询一次 getStatus，
   * 而 `COUNT(*) FROM edges` 在真实库（77MB / 3 个索引）上实测 26ms——
   * SQLite 选了 `SCAN edges USING COVERING INDEX idx_edges_source_file`，
   * 把整张覆盖索引扫一遍。DatabaseSync 是同步的，这 26ms 会直接按住事件循环，
   * 在流式输出期间表现为周期性掉帧。8 条 COUNT 合计实测 45ms/次。
   *
   * 计数只有在数据变更后才可能变化，所以在事务提交处失效缓存即可：
   * - runTransaction 覆盖 upsertFileInTransaction / 批量写入等主路径；
   * - 单独调用的事务外写入（edges 系列、touchFileMtime）显式失效。
   *
   * 缓存本身不持久化：进程重启后第一次 getStats 会重算一次，这是正确代价。
   */
  private statsCache: ContextDbStats | null = null;
  /**
   * 上次计算计数时观察到的 `PRAGMA data_version`。
   *
   * 为什么需要它：缓存是**进程内**的，而写库的人不一定是失效缓存的人。
   * Host 与 Agent 共用同一个 `context-v2.sqlite`（`ZCODE_CONTEXT_INDEX_ROOT`
   * 同一路径），一端写入后，另一端的 statsCache 永远不会失效。
   *
   * 后果不是"数字旧一点"，而是功能回归：`syncExternalReadyFlag` 靠
   * `stats.fileCount > 0` 判断索引是否就绪。Agent 刚建好索引，Host 缓存仍是 0，
   * 于是下一次 queryContext 掉进 runFullIndex，把整个工作区重索一遍。
   *
   * SQLite 的 `data_version` 恰好只在本连接之外有写入时变化（实测：自写不 bump，
   * 他进程写会 bump），探测成本 0.006–0.012ms，正好用来做跨进程失效。
   */
  private statsDataVersion = 0;
  /**
   * 向量表常驻缓存（按表 + 模型键）。
   *
   * 为什么必须缓存：语义检索每轮都会 `SELECT ... FROM vectors WHERE model_key = ?`，
   * 真实库 9 万条 1024 维向量约 128MB；每轮对话重新读一遍是纯同步 IO，
   * 直接把 Host 主线程按住几十到上百毫秒。向量只在建库/增量时变化，
   * 用 `data_version`（跨进程）+ 事务提交（本进程）双条件失效即可。
   */
  private vectorCache = new Map<
    string,
    { dataVersion: number; records: QuantizedVectorRecord[] }
  >();
  private constructor(dbPath: string, db: DatabaseSync) {
    this.dbPath = dbPath;
    this.db = db;
  }

  private cachedStmts:
    | {
        selectPreservedVectors: ReturnType<DatabaseSync["prepare"]>;
        insertFile: ReturnType<DatabaseSync["prepare"]>;
        insertSym: ReturnType<DatabaseSync["prepare"]>;
        insertChunk: ReturnType<DatabaseSync["prepare"]>;
        insertFts: ReturnType<DatabaseSync["prepare"]>;
        insertVector: ReturnType<DatabaseSync["prepare"]>;
        touchMtime: ReturnType<DatabaseSync["prepare"]>;
        selectChunkRowids: ReturnType<DatabaseSync["prepare"]>;
        deleteFtsByRowid: ReturnType<DatabaseSync["prepare"]>;
        deleteFile: ReturnType<DatabaseSync["prepare"]>;
        insertEdge: ReturnType<DatabaseSync["prepare"]>;
        deleteEdgesBySource: ReturnType<DatabaseSync["prepare"]>;
        selectEdgeTargetSymbols: ReturnType<DatabaseSync["prepare"]>;
        updateEdgeTargetBySymbol: ReturnType<DatabaseSync["prepare"]>;
        clearEdgeTargetBySymbol: ReturnType<DatabaseSync["prepare"]>;
        fillNullEdgeTargetBySymbol: ReturnType<DatabaseSync["prepare"]>;
      }
    | undefined;

  private stmts() {
    if (this.cachedStmts) return this.cachedStmts;
    this.cachedStmts = {
      selectPreservedVectors: this.db.prepare(
        `SELECT content_hash, model_key, dims, scale, bin_sig, int8_vec, updated_at
         FROM vectors WHERE chunk_id IN (SELECT id FROM chunks WHERE file_path = ?)`,
      ),
      insertFile: this.db.prepare(
        `INSERT INTO files(file_path, language, text_only, mtime_ms, size, sha256, total_tokens, imports_json, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      insertSym: this.db.prepare(
        `INSERT INTO symbols(id, file_path, name, norm_name, kind, start_line, end_line, doc_start_line, signature, exported, container_name)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      insertChunk: this.db.prepare(
        `INSERT INTO chunks(id, file_path, chunk_index, symbol_name, kind, start_line, end_line, signature, content_hash, content, tokens_approx)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      insertFts: this.db.prepare(
        `INSERT INTO chunks_fts(rowid, chunk_id, file_path, symbol_name, search_tokens) VALUES(?, ?, ?, ?, ?)`,
      ),
      insertVector: this.db.prepare(
        `INSERT OR REPLACE INTO vectors(chunk_id, content_hash, model_key, dims, scale, bin_sig, int8_vec, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      touchMtime: this.db.prepare("UPDATE files SET mtime_ms = ? WHERE file_path = ?"),
      selectChunkRowids: this.db.prepare("SELECT rowid FROM chunks WHERE file_path = ?"),
      deleteFtsByRowid: this.db.prepare("DELETE FROM chunks_fts WHERE rowid = ?"),
      deleteFile: this.db.prepare("DELETE FROM files WHERE file_path = ?"),
      insertEdge: this.db.prepare(
        `INSERT INTO edges(source_file, source_symbol, target_file, target_symbol, kind, line)
         VALUES(?, ?, ?, ?, ?, ?)`,
      ),
      deleteEdgesBySource: this.db.prepare("DELETE FROM edges WHERE source_file = ?"),
      selectEdgeTargetSymbols: this.db.prepare(
        "SELECT DISTINCT target_symbol FROM edges WHERE target_file = ?",
      ),
      updateEdgeTargetBySymbol: this.db.prepare(
        "UPDATE edges SET target_file = ? WHERE target_file = ? AND target_symbol = ?",
      ),
      clearEdgeTargetBySymbol: this.db.prepare(
        "UPDATE edges SET target_file = NULL WHERE target_file = ? AND target_symbol = ?",
      ),
      fillNullEdgeTargetBySymbol: this.db.prepare(
        "UPDATE edges SET target_file = ? WHERE target_file IS NULL AND target_symbol = ?",
      ),
    };
    return this.cachedStmts;
  }

  static open(
    cacheDir: string | null | undefined,
    logger: ContextEngineLogger,
  ): ContextSqliteStore {
    if (!cacheDir) {
      return new ContextSqliteStore(":memory:", ContextSqliteStore.openAndInitialize(":memory:"));
    }
    mkdirSync(cacheDir, { recursive: true });
    const dbPath = join(cacheDir, CONTEXT_SQLITE_FILE);
    try {
      return new ContextSqliteStore(dbPath, ContextSqliteStore.openAndInitialize(dbPath));
    } catch (error) {
      logger.warn(
        `context-engine: resetting corrupt/incompatible sqlite index at ${dbPath}`,
        error,
      );
      unlinkSidecars(dbPath);
      return new ContextSqliteStore(dbPath, ContextSqliteStore.openAndInitialize(dbPath));
    }
  }

  private static openAndInitialize(dbPath: string): DatabaseSync {
    const isMemory = dbPath === ":memory:";
    const configure = (conn: DatabaseSync): void => {
      if (!isMemory) {
        // auto_vacuum 必须在 journal_mode=WAL 之前设置。
        //
        // 实测（真实文件库，不是 :memory:）：先 WAL 再设 INCREMENTAL，读回是
        // `auto_vacuum = 0`（完全关闭）；顺序反过来才是 2（INCREMENTAL）。
        // 内存库上两种顺序都读 2，所以这个错误只有落在真实文件上才暴露。
        // 直接后果是 reclaimFreePages 每次都命中 "不是 INCREMENTAL 就返回" 的
        // 提前退出，碎片回收从未真正执行——真实索引库里 766MB 空闲页就是这么攒下的。
        conn.exec("PRAGMA auto_vacuum = INCREMENTAL;");
        conn.exec("PRAGMA journal_mode = WAL;");
        conn.exec("PRAGMA synchronous = NORMAL;");
        conn.exec("PRAGMA busy_timeout = 5000;");
        conn.exec("PRAGMA journal_size_limit = 67108864;");
      }
      conn.exec("PRAGMA temp_store = MEMORY;");
      conn.exec("PRAGMA foreign_keys = ON;");
    };

    const db = new DatabaseSync(dbPath);
    try {
      configure(db);
      const hasMeta = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'")
        .get();
      if (hasMeta) {
        const verRow = db.prepare("SELECT value FROM meta WHERE key='schema_version'").get() as
          | { value?: string }
          | undefined;
        if (verRow?.value !== String(CONTEXT_SQLITE_SCHEMA_VERSION)) {
          db.close();
          if (!isMemory) unlinkSidecars(dbPath);
          const fresh = new DatabaseSync(dbPath);
          configure(fresh);
          fresh.exec(SCHEMA_SQL);
          fresh
            .prepare("INSERT OR REPLACE INTO meta(key, value) VALUES('schema_version', ?)")
            .run(String(CONTEXT_SQLITE_SCHEMA_VERSION));
          return fresh;
        }
        db.exec(SCHEMA_SQL);
        return db;
      }

      db.exec(SCHEMA_SQL);
      db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES('schema_version', ?)").run(
        String(CONTEXT_SQLITE_SCHEMA_VERSION),
      );
      return db;
    } catch (error) {
      try {
        db.close();
      } catch {
        // 忽略关闭异常
      }
      throw error;
    }
  }

  getDataVersion(): number {
    if (this.closed) return 0;
    const row = this.db.prepare("PRAGMA data_version").get() as
      | { data_version?: number }
      | undefined;
    return typeof row?.data_version === "number" ? row.data_version : 0;
  }

  /** 语义检索用：切片向量，按 (表, 模型键) 常驻缓存，`data_version` 变化即失效。 */
  getVectorsForModel(modelKey: string): QuantizedVectorRecord[] {
    return this.readVectorsCached("vectors", "chunk_id", modelKey);
  }

  /** 语义检索用：文件摘要向量；与切片向量同一套缓存/失效规则。 */
  getFileVectorsForModel(modelKey: string): QuantizedVectorRecord[] {
    return this.readVectorsCached("file_vectors", "file_path", modelKey);
  }

  private readVectorsCached(
    table: "vectors" | "file_vectors",
    keyColumn: "chunk_id" | "file_path",
    modelKey: string,
  ): QuantizedVectorRecord[] {
    if (this.closed) return [];
    const cacheKey = `${table}:${modelKey}`;
    const dataVersion = this.getDataVersion();
    const cached = this.vectorCache.get(cacheKey);
    if (cached && cached.dataVersion === dataVersion) {
      return cached.records;
    }
    try {
      const rows = this.db
        .prepare(
          `SELECT ${keyColumn} AS id, dims, scale, bin_sig, int8_vec FROM ${table} WHERE model_key = ?`,
        )
        .all(modelKey) as Array<{
        id: string;
        dims: number;
        scale: number;
        bin_sig: Uint8Array;
        int8_vec: Uint8Array;
      }>;
      const records = rows.map((row) => ({
        chunkId: row.id,
        dims: row.dims,
        scale: row.scale,
        binary: row.bin_sig instanceof Uint8Array ? row.bin_sig : new Uint8Array(row.bin_sig),
        int8: row.int8_vec instanceof Uint8Array ? row.int8_vec : new Uint8Array(row.int8_vec),
      }));
      this.vectorCache.set(cacheKey, { dataVersion, records });
      return records;
    } catch {
      // 旧库/只读目录等异常：返回空，让上层退回词法+图，不阻断查询。
      return [];
    }
  }

  /** 读 data_version（跨进程写入探测）。失败时返回上一次值，让缓存保守地继续失效。 */
  private readDataVersion(): number {
    try {
      const row = this.db.prepare("PRAGMA data_version").get() as
        | { data_version?: number }
        | undefined;
      return typeof row?.data_version === "number" ? row.data_version : -1;
    } catch {
      // 读不到就给一个不可能相等的值：宁可重算，也不能返回过期计数。
      return -1;
    }
  }

  getMeta(key: string): string | null {
    if (this.closed) return null;
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
      | { value?: string }
      | undefined;
    return typeof row?.value === "string" ? row.value : null;
  }

  setMeta(key: string, value: string): void {
    if (this.closed) return;
    this.db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES(?, ?)").run(key, value);
  }

  runTransaction<T>(fn: () => T): T {
    if (this.closed) throw new Error("ContextSqliteStore is closed");
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const out = fn();
      this.db.exec("COMMIT;");
      // 事务提交后计数与向量表都可能已变：下一次 getStats / 语义检索必须重算。
      this.statsCache = null;
      this.vectorCache.clear();
      return out;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // 忽略回滚失败
      }
      throw error;
    }
  }

  upsertFileInTransaction(payload: UpsertFilePayload, options?: { skipDelete?: boolean }): void {
    const { meta, symbols, chunks } = payload;
    const s = this.stmts();

    const vectorByHash = new Map<
      string,
      {
        content_hash: string;
        model_key: string;
        dims: number;
        scale: number;
        bin_sig: Uint8Array;
        int8_vec: Uint8Array;
        updated_at: number;
      }
    >();
    if (!options?.skipDelete) {
      const preservedVectors = s.selectPreservedVectors.all(meta.filePath) as Array<{
        content_hash: string;
        model_key: string;
        dims: number;
        scale: number;
        bin_sig: Uint8Array;
        int8_vec: Uint8Array;
        updated_at: number;
      }>;
      for (const v of preservedVectors) {
        vectorByHash.set(`${v.model_key}:${v.content_hash}`, v);
      }
      this.deleteFileFtsAndRows(meta.filePath);
    }

    s.insertFile.run(
      meta.filePath,
      meta.language,
      meta.textOnly ? 1 : 0,
      meta.mtimeMs,
      meta.size,
      meta.sha256,
      meta.totalTokens,
      JSON.stringify(meta.imports),
      meta.updatedAt,
    );

    for (const sym of symbols) {
      const normName = sym.name.toLowerCase().replace(/[^a-z0-9\u3400-\u9fff]/gu, "");
      s.insertSym.run(
        sym.id,
        sym.filePath,
        sym.name,
        normName,
        sym.kind,
        sym.startLine,
        sym.endLine,
        sym.docStartLine ?? null,
        sym.signature,
        sym.exported ? 1 : 0,
        sym.containerName ?? null,
      );
    }

    for (const chunk of chunks) {
      const info = s.insertChunk.run(
        chunk.id,
        chunk.filePath,
        chunk.chunkIndex,
        chunk.symbolName ?? null,
        chunk.kind ?? null,
        chunk.startLine,
        chunk.endLine,
        chunk.signature ?? null,
        chunk.contentHash,
        chunk.content,
        chunk.tokensApprox,
      );
      const rowid = info.lastInsertRowid;
      s.insertFts.run(
        rowid,
        chunk.id,
        chunk.filePath,
        chunk.symbolName ?? "",
        buildChunkFtsSearchText(chunk.content, chunk.filePath, chunk.symbolName),
      );
      // chunks_trigram 由 schema 里的 AFTER INSERT 触发器自动维护
      // （外部内容模式要求走 'delete'/'insert' 命令，手工插会破坏索引一致性）。

      if (vectorByHash.size > 0) {
        for (const [, prev] of vectorByHash) {
          if (prev.content_hash === chunk.contentHash) {
            s.insertVector.run(
              chunk.id,
              chunk.contentHash,
              prev.model_key,
              prev.dims,
              prev.scale,
              prev.bin_sig,
              prev.int8_vec,
              prev.updated_at,
            );
          }
        }
      }
    }
  }

  touchFileMtime(filePath: string, mtimeMs: number): void {
    this.stmts().touchMtime.run(mtimeMs, filePath);
  }

  deleteFileFtsAndRows(filePath: string): void {
    const s = this.stmts();
    // FTS5 `chunk_id` 为 UNINDEXED，按 IN (SELECT id ...) 触发 O(N) 全表扫描；
    // 通过 chunks.rowid 主键对齐 FTS rowid 删除可降为 O(log N) 常数级。
    //
    // chunks_trigram 不用手工删：schema 里的 AFTER DELETE 触发器会在
    // deleteFile 级联删除 chunks 时同步维护索引（外部内容模式必须走 'delete' 命令）。
    const rows = s.selectChunkRowids.all(filePath) as Array<{ rowid: number | bigint }>;
    for (const { rowid } of rows) {
      s.deleteFtsByRowid.run(rowid);
    }
    s.deleteFile.run(filePath);
    // 级联删除会带走 chunks/symbols/vectors，计数缓存必须失效。
    // （通常在事务内，runTransaction 也会失效一次，这里覆盖直调场景。）
    this.statsCache = null;
  }

  clearAllEdgesInTransaction(): void {
    this.db.exec("DELETE FROM edges;");
  }

  insertEdgesBatchInTransaction(edges: readonly ContextEdge[]): void {
    const { insertEdge } = this.stmts();
    for (const edge of edges) {
      insertEdge.run(
        edge.sourceFile,
        edge.sourceSymbol ?? null,
        edge.targetFile ?? null,
        edge.targetSymbol,
        edge.kind,
        edge.line,
      );
    }
  }

  replaceAllEdgesInTransaction(edges: readonly ContextEdge[]): void {
    this.clearAllEdgesInTransaction();
    this.insertEdgesBatchInTransaction(edges);
  }

  replaceEdgesForFiles(edgesBySource: ReadonlyMap<string, readonly ContextEdge[]>): void {
    const { deleteEdgesBySource, insertEdge } = this.stmts();
    for (const [sourceFile, fileEdges] of edgesBySource) {
      deleteEdgesBySource.run(sourceFile);
      for (const edge of fileEdges) {
        insertEdge.run(
          edge.sourceFile,
          edge.sourceSymbol ?? null,
          edge.targetFile ?? null,
          edge.targetSymbol,
          edge.kind,
          edge.line,
        );
      }
    }
    // 事务外写入：计数缓存必须显式失效，否则 edgeCount 会停在旧值。
    this.statsCache = null;
  }

  /** 某文件当前所有 edge 的 target_symbol 去重集合（用于删除/重命名后反查重绑）。 */
  listEdgeTargetSymbolsForFile(filePath: string): string[] {
    const rows = this.stmts().selectEdgeTargetSymbols.all(filePath) as Array<{
      target_symbol: string;
    }>;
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
    const {
      updateEdgeTargetBySymbol,
      clearEdgeTargetBySymbol,
      fillNullEdgeTargetBySymbol,
    } = this.stmts();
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
    this.statsCache = null;
  }

  checkpointWal(mode: "PASSIVE" | "TRUNCATE" = "PASSIVE"): void {
    if (this.closed || this.dbPath === ":memory:") return;
    try {
      this.db.exec(`PRAGMA wal_checkpoint(${mode});`);
    } catch {
      // 忽略 WAL 检查点竞争
    }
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
  reclaimFreePages(maxPages = 2000): void {
    if (this.closed || this.dbPath === ":memory:") return;
    try {
      const mode = this.db.prepare("PRAGMA auto_vacuum").get() as
        | { auto_vacuum?: number }
        | undefined;
      // 1 = FULL，2 = INCREMENTAL。库是旧版本建的（auto_vacuum=0）时这里是 0，
      // 需要整库 VACUUM 才能切过去——那属于版本升级路径，不在每条索引路径上做。
      if (mode?.auto_vacuum !== 2) return;
      const free = this.db.prepare("PRAGMA freelist_count").get() as
        | { freelist_count?: number }
        | undefined;
      if ((free?.freelist_count ?? 0) < maxPages) return;
      this.db.exec(`PRAGMA incremental_vacuum(${Math.max(1, Math.floor(maxPages))});`);
    } catch {
      // 回收失败不影响索引正确性，下次全量索引还会再来一次。
    }
  }

  upsertVectorsInTransaction(
    modelKey: string,
    entries: readonly {
      chunkId: string;
      contentHash: string;
      dims: number;
      scale: number;
      binary: Uint8Array;
      int8: Uint8Array;
    }[],
  ): void {
    const stmt = this.db.prepare(
      `INSERT OR REPLACE INTO vectors(chunk_id, content_hash, model_key, dims, scale, bin_sig, int8_vec, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const now = Date.now();
    this.runTransaction(() => {
      for (const e of entries) {
        stmt.run(e.chunkId, e.contentHash, modelKey, e.dims, e.scale, e.binary, e.int8, now);
      }
    });
  }

  upsertFileSummariesInTransaction(
    entries: readonly {
      filePath: string;
      fileSha256: string;
      summary: string;
      summaryHash: string;
      enriched: boolean;
    }[],
  ): void {
    const stmt = this.db.prepare(
      `INSERT OR REPLACE INTO file_summaries(file_path, file_sha256, summary, summary_hash, enriched, updated_at)
       SELECT f.file_path, ?, ?, ?, ?, ?
       FROM files f WHERE f.file_path = ? AND f.sha256 = ?`,
    );
    const now = Date.now();
    this.runTransaction(() => {
      for (const e of entries) {
        stmt.run(
          e.fileSha256,
          e.summary,
          e.summaryHash,
          e.enriched ? 1 : 0,
          now,
          e.filePath,
          e.fileSha256,
        );
      }
    });
  }

  upsertFileVectorsInTransaction(
    modelKey: string,
    entries: readonly {
      filePath: string;
      summaryHash: string;
      dims: number;
      scale: number;
      binary: Uint8Array;
      int8: Uint8Array;
    }[],
  ): void {
    const stmt = this.db.prepare(
      `INSERT OR REPLACE INTO file_vectors(file_path, summary_hash, model_key, dims, scale, bin_sig, int8_vec, updated_at)
       SELECT fs.file_path, ?, ?, ?, ?, ?, ?, ?
       FROM file_summaries fs WHERE fs.file_path = ? AND fs.summary_hash = ?`,
    );
    const now = Date.now();
    this.runTransaction(() => {
      for (const e of entries) {
        stmt.run(
          e.summaryHash,
          modelKey,
          e.dims,
          e.scale,
          e.binary,
          e.int8,
          now,
          e.filePath,
          e.summaryHash,
        );
      }
    });
  }

  getStats(): ContextDbStats {
    if (this.closed) {
      return {
        fileCount: 0,
        symbolCount: 0,
        chunkCount: 0,
        edgeCount: 0,
        vectorCount: 0,
        fileSummaryCount: 0,
        fileVectorCount: 0,
        cochangeEdgeCount: 0,
        lastIndexedAt: null,
        goModulePath: null,
        truncated: false,
      };
    }
    // 命中缓存直接返回：状态轮询每 3 秒一次，而重算一次要 45ms 同步阻塞。
    // 只在没有任何写入发生时缓存才有意义——失效点见 statsCache 的注释。
    const cached = this.statsCache;
    // 跨进程失效：data_version 只在本连接之外有写入时变化，用它确认缓存仍然新鲜。
    // 少了这一步，Host 侧缓存会在 Agent 建完索引后仍报 fileCount=0，
    // 把下一次查询变成一次白跑的全量索引。
    const dataVersion = this.readDataVersion();
    if (
      cached &&
      dataVersion === this.statsDataVersion &&
      cached.goModulePath === this.getMeta("go_module_path") &&
      cached.truncated === (this.getMeta("truncated") === "1")
    ) {
      return cached;
    }
    const counts = this.db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM files) AS file_count,
           (SELECT COUNT(*) FROM symbols) AS symbol_count,
           (SELECT COUNT(*) FROM chunks) AS chunk_count,
           (SELECT COUNT(*) FROM edges) AS edge_count,
           (SELECT COUNT(*) FROM vectors) AS vector_count,
           (SELECT COUNT(*) FROM file_summaries WHERE enriched = 1) AS file_summary_count,
           (SELECT COUNT(*) FROM file_vectors) AS file_vector_count,
           (SELECT COUNT(*) FROM cochange_edges) AS cochange_edge_count`,
      )
      .get() as {
      file_count: number;
      symbol_count: number;
      chunk_count: number;
      edge_count: number;
      vector_count: number;
      file_summary_count: number;
      file_vector_count: number;
      cochange_edge_count: number;
    };
    const lastStr = this.getMeta("last_indexed_at");
    const lastIndexedAt = lastStr ? Number(lastStr) : null;
    const stats: ContextDbStats = {
      fileCount: counts.file_count,
      symbolCount: counts.symbol_count,
      chunkCount: counts.chunk_count,
      edgeCount: counts.edge_count,
      vectorCount: counts.vector_count,
      fileSummaryCount: counts.file_summary_count,
      fileVectorCount: counts.file_vector_count,
      cochangeEdgeCount: counts.cochange_edge_count,
      lastIndexedAt: lastIndexedAt && Number.isFinite(lastIndexedAt) ? lastIndexedAt : null,
      goModulePath: this.getMeta("go_module_path"),
      truncated: this.getMeta("truncated") === "1",
    };
    this.statsCache = stats;
    this.statsDataVersion = dataVersion;
    return stats;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.cachedStmts = undefined;
    this.vectorCache.clear();
    try {
      this.db.close();
    } catch {
      // 忽略关闭异常
    }
  }
}

function unlinkSidecars(dbPath: string): void {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      rmSync(`${dbPath}${suffix}`, { force: true });
    } catch {
      // 忽略无法清理的残留边车文件
    }
  }
}

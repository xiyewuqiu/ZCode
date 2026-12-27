import type { DatabaseSync } from "node:sqlite";
import { classifyDatabaseStartupError, databaseStartupErrorDetails, type DatabaseStartupErrorCode } from "@zcode/shared";
import type { ContextChunk, ContextSymbol } from "./contract.js";
import type { ContextLanguage } from "./languages.js";
import type { QuantizedVectorPayload } from "./quantizedVectors.js";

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
export const BUILD_GENERATION_META_KEY = "index_build_generation";
// DatabaseSync 在 busy handler 内不会派发 pause/cancel。只短等一次，超时原样交给调用方，
// 不在同步线程上循环重试，也不重放可能已有副作用的事务回调。
export const SQLITE_BUSY_TIMEOUT_MS = 250;

// 必须在同一条 SELECT 中取完成凭据；分次读会把另一连接新写的时间戳拼到旧代上。
export const INDEX_MARKER_COLUMNS = `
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

export type IndexMarkerRow = Record<"build_state" | "generation" | "last_indexed_at" | "last_error", string | null>;

export interface IndexMarker {
  complete: boolean;
  generation: string | null;
  lastIndexedAt: number | null;
  lastError: string | null;
}

export function parseIndexedAt(value: string | null): number | null {
  if (typeof value !== "string") return null;
  const time = Number(value);
  return Number.isFinite(time) && time > 0 ? time : null;
}

// 修复原因（2026-12-27）：状态和精确检索必须认同一个覆盖事实；只有旧库缺键可兼容，坏值不能默认为完整。
export function parseTruncatedMarker(raw: string | null): boolean {
  if (raw !== null && raw !== "0" && raw !== "1") throw new Error("context-engine: invalid truncated marker");
  return raw === "1";
}

export function parseMetaCount(key: string, raw: string): number {
  // 旧库缺键与写坏了计数不是一回事，后者不能把一次不完整的扫描展示成零失败。
  const value = Number(raw);
  if (typeof raw !== "string" || !/^(0|[1-9]\d*)$/u.test(raw) || !Number.isSafeInteger(value)) {
    throw new Error(`context-engine: invalid meta count: ${key}`);
  }
  return value;
}

export function sameMarkerRow(a: IndexMarkerRow, b: IndexMarkerRow): boolean {
  return a.build_state === b.build_state && a.generation === b.generation &&
    a.last_indexed_at === b.last_indexed_at && a.last_error === b.last_error;
}

export function toIndexMarker(row: IndexMarkerRow): IndexMarker {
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
export const SCHEMA_SQL = `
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

export type StatusStats = ContextDbStats & { lineageCommits: number };

export interface CachedStats {
  totals: Omit<StatusStats, "hasModelVectors">;
  modelKey: string | null;
  hasModelVectors: boolean;
}

export interface PreservedVector extends QuantizedVectorPayload {
  contentHash: string;
  modelKey: string;
  updatedAt: number;
}

// 触发器 RAISE(IGNORE) 不抛异常。必写行被跳过时必须回滚，尤其不能拿上一次的
// lastInsertRowid 写 FTS，或给缺边的索引签发 complete。条件模型写入则允许零命中。
export function requireOneChange(result: { changes: number | bigint }, table: string): void {
  if (Number(result.changes) !== 1) throw new Error(`context-engine: ${table} write skipped`);
}

export class IndexGenerationChangedError extends Error {
  readonly code = "index_generation_changed";
}

export function assertCurrent(isCurrent?: () => boolean): void {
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
export function hasCompatibleSchema(db: DatabaseSync): boolean {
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

export function classifyIndexOpenError(error: unknown): DatabaseStartupErrorCode | "index_generation_changed" {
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

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isAsyncFunction, isPromise } from "node:util/types";
import type { ContextEngineLogger } from "./contract.js";
import { normalizePosix, toWorkspaceRelative } from "./paths.js";
import type { QuantizedVectorRecord } from "./quantizedVectors.js";
import { VectorCache } from "./vectorCache.js";
import {
  BUILD_GENERATION_META_KEY,
  CONTEXT_BUILD_STATE_BUILDING,
  CONTEXT_BUILD_STATE_COMPLETE,
  CONTEXT_BUILD_STATE_META_KEY,
  CONTEXT_SQLITE_SCHEMA_VERSION,
  INDEX_MARKER_COLUMNS,
  SCHEMA_SQL,
  SQLITE_BUSY_TIMEOUT_MS,
  IndexGenerationChangedError,
  type CachedStats,
  type IndexMarker,
  type IndexMarkerRow,
  assertCurrent,
  hasCompatibleSchema,
  parseMetaCount,
  sameMarkerRow,
  toIndexMarker,
} from "./sqliteStoreSchema.js";

const MAX_FAILURE_METADATA_BYTES = 8 * 1024 * 1024;
const SYNC_TRANSACTION_ERROR = "context-engine: sqlite transaction callback must be synchronous";

// 普通函数也能返回 Promise，甚至只排队一个微任务。回滚只能撤销同步部分；异步延续
// 不得在原事务退出后再通过 store 另开一次写事务。作用域不持有连接或工作区数据。
const transactionScope = new AsyncLocalStorage<{ active: boolean }>();

export function assertSynchronousScope(): void {
  if (transactionScope.getStore()?.active === false) throw new TypeError(SYNC_TRANSACTION_ERROR);
}

export abstract class ContextSqliteStoreCore {
  protected closed = false;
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
  protected statsCache: CachedStats | null = null;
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
  protected statsDataVersion = 0;
  protected localChanges = 0;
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
  private cachedStmts?: ReturnType<ContextSqliteStoreCore["prepareStatements"]>;
  private markerStmt?: ReturnType<DatabaseSync["prepare"]>;
  private versionStmt?: ReturnType<DatabaseSync["prepare"]>;

  protected constructor(
    readonly dbPath: string,
    readonly db: DatabaseSync,
    protected readonly logger: ContextEngineLogger,
    protected readonly canWrite?: () => boolean,
  ) {
    this.vectorCache = new VectorCache(db, () => this.getDataVersion());
  }

  protected stmts() {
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

  protected initialize(): void {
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

  protected readIndexMarker(): IndexMarkerRow {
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

  protected get writing(): boolean {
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
  protected writeUnit(write: () => void): void {
    if (!this.writing) return this.runTransaction(write);
    try {
      write();
    } catch (error) {
      this.commitChecks!.push(() => { throw error; });
      throw error;
    }
  }

  protected checkBatch(): void {
    assertCurrent(this.canWrite);
    for (const current of this.commitChecks!) assertCurrent(current);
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

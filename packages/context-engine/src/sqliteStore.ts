import { mkdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ContextEdge, ContextEngineLogger } from "./contract.js";
import type { QuantizedVectorPayload } from "./quantizedVectors.js";
import { buildChunkFtsSearchText } from "./tokenizer.js";
import { assertSynchronousScope, ContextSqliteStoreCore } from "./sqliteStoreCore.js";
import {
  CONTEXT_BUILD_STATE_COMPLETE,
  CONTEXT_BUILD_STATE_META_KEY,
  CONTEXT_SQLITE_FILE,
  INDEX_MARKER_COLUMNS,
  MODEL_VECTOR_COLUMN,
  type CachedStats,
  type ContextDbStats,
  type IndexMarker,
  type IndexMarkerRow,
  type PreservedVector,
  type StatusStats,
  type UpsertFilePayload,
  assertCurrent,
  classifyIndexOpenError,
  parseIndexedAt,
  parseMetaCount,
  parseTruncatedMarker,
  requireOneChange,
  sameMarkerRow,
  toIndexMarker,
} from "./sqliteStoreSchema.js";

export {
  CONTEXT_BUILD_STATE_BUILDING,
  CONTEXT_BUILD_STATE_COMPLETE,
  CONTEXT_BUILD_STATE_META_KEY,
  CONTEXT_SQLITE_FILE,
  CONTEXT_SQLITE_SCHEMA_VERSION,
  MODEL_VECTOR_COLUMN,
  SQLITE_BUSY_TIMEOUT_MS,
  parseTruncatedMarker,
  requireOneChange,
} from "./sqliteStoreSchema.js";
export type {
  ContextDbStats,
  IndexMarker,
  StoredChunkRow,
  StoredFileMeta,
  UpsertFilePayload,
} from "./sqliteStoreSchema.js";

// 超大文件必须独占事务，按文本切片和轻量行分别设协作检查点，避免逐行读授权注册表。
const CHUNKS_PER_GUARD = 16;
const ROWS_PER_GUARD = 512;

/**
 * Context Engine V2 SQLite WAL 持久化存储核心（建表与事务写入）。
 */
export class ContextSqliteStore extends ContextSqliteStoreCore {
  private constructor(
    dbPath: string,
    db: DatabaseSync,
    logger: ContextEngineLogger,
    canWrite?: () => boolean,
  ) {
    super(dbPath, db, logger, canWrite);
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

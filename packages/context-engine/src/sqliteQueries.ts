import type { ContextEdge, ContextSymbol } from "./contract.js";
import type { ContextLanguage } from "./languages.js";
import type { QuantizedVectorRecord } from "./quantizedVectors.js";
import { MODEL_VECTOR_COLUMN, type ContextSqliteStore, type StoredChunkRow } from "./sqliteStore.js";

/**
 * Context Engine V2 SQLite 只读查询集合（与写入核心分离，保持单文件简洁）。
 */

/** 文件快筛、故障重试和完成代必须来自同一视图。取完立即释放，不能跨扫描或解析持有读锁。 */
export function readIndexRecoverySnapshot(store: ContextSqliteStore, workspacePath?: string) {
  return store.readSnapshot(() => ({
    // 旧库可能没有 generation。版本必须先于文件行读取，不能给旧文件基线补上后来的版本号。
    dataVersion: store.getDataVersion(),
    marker: store.getIndexMarker(),
    ...store.getFileFailures(workspacePath),
    existingStats: listFileStats(store),
  }));
}

export function listFileStats(
  store: ContextSqliteStore,
): Map<
  string,
  {
    mtimeMs: number;
    size: number;
    sha256: string;
    language: ContextLanguage | null;
    textOnly: boolean;
  }
> {
  const result: ReturnType<typeof listFileStats> = new Map();
  const rows = store.db
    .prepare("SELECT file_path, mtime_ms, size, sha256, language, text_only FROM files")
    .all() as Array<{
    file_path: string;
    mtime_ms: number;
    size: number;
    sha256: string;
    language: ContextLanguage | null;
    text_only: number;
  }>;
  for (const row of rows) {
    result.set(row.file_path, {
      mtimeMs: row.mtime_ms,
      size: row.size,
      sha256: row.sha256,
      language: row.language,
      textOnly: row.text_only === 1,
    });
  }
  return result;
}

export function loadAllFilesForGraph(
  store: ContextSqliteStore,
): Array<{ path: string; imports: string[]; language: ContextLanguage | null }> {
  const rows = store.db
    .prepare("SELECT file_path, imports_json, language FROM files ORDER BY file_path ASC")
    .all() as Array<{ file_path: string; imports_json: string; language: string | null }>;
  return rows.map((row) => ({
    path: row.file_path,
    imports: parseImports(row.imports_json),
    language: (row.language as ContextLanguage | null) ?? null,
  }));
}

function queryRows<T>(
  store: ContextSqliteStore,
  sql: string,
  ...params: Array<string | number | Uint8Array | null>
): T[] {
  return store.db.prepare(sql).all(...params) as unknown as T[];
}

export function loadAllSymbolsGroupedByFile(
  store: ContextSqliteStore,
): Map<string, ContextSymbol[]> {
  const grouped = new Map<string, ContextSymbol[]>();
  const rows = queryRows<SymbolDbRow>(
    store,
    `SELECT id, file_path, name, kind, start_line, end_line, doc_start_line, signature, exported, container_name
     FROM symbols ORDER BY file_path ASC, start_line ASC`,
  );
  for (const row of rows) {
    let bucket = grouped.get(row.file_path);
    if (!bucket) {
      bucket = [];
      grouped.set(row.file_path, bucket);
    }
    bucket.push(mapSymbolRow(row));
  }
  return grouped;
}

export function loadChunksByIds(
  store: ContextSqliteStore,
  ids: readonly string[],
): Map<string, StoredChunkRow> {
  const out = new Map<string, StoredChunkRow>();
  if (ids.length === 0) return out;
  const placeholders = ids.map(() => "?").join(", ");
  const rows = queryRows<ChunkDbRow>(
    store,
    `SELECT id, file_path, chunk_index, symbol_name, kind, start_line, end_line, signature, content_hash, content, tokens_approx
     FROM chunks WHERE id IN (${placeholders})`,
    ...ids,
  );
  for (const row of rows) {
    out.set(row.id, mapChunkRow(row));
  }
  return out;
}

export function loadFirstChunksForFiles(
  store: ContextSqliteStore,
  filePaths: readonly string[],
): StoredChunkRow[] {
  if (filePaths.length === 0) return [];
  const placeholders = filePaths.map(() => "?").join(", ");
  const rows = queryRows<ChunkDbRow>(
    store,
    `SELECT id, file_path, chunk_index, symbol_name, kind, start_line, end_line, signature, content_hash, content, tokens_approx
     FROM chunks WHERE file_path IN (${placeholders}) AND chunk_index = 0`,
    ...filePaths,
  );
  return rows.map(mapChunkRow);
}

export function queryFtsChunks(
  store: ContextSqliteStore,
  matchExpr: string,
  limit: number,
): Array<{ chunkId: string; rank: number }> {
  // LIMIT -1 在 SQLite 里是不限量；空查询没有可执行的 MATCH，不属于读库失败。
  if (!matchExpr.trim() || limit <= 0) return [];
  // 只有 MATCH 成功且没有命中才是空结果，锁、缺表或 FTS5 不可用必须交给调用方诊断。
  const rows = queryRows<{ chunk_id: string; rank: number }>(
    store,
    `SELECT chunk_id, bm25(chunks_fts) AS rank
     FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY rank LIMIT ?`,
    matchExpr,
    limit,
  );
  return rows.map((r) => ({ chunkId: r.chunk_id, rank: r.rank }));
}

export function queryTrigramChunks(
  store: ContextSqliteStore,
  probeExpr: string,
  limit: number,
  reference?: { focusFile: string | null },
): string[] {
  // 单个短词组不出 trigram；只有这种正常降级和真实零命中能返回空，不能吞掉读库错误。
  const probe = probeExpr.trim();
  if (!probe || limit <= 0) return [];
  // 只有合法的短字面量可以短路；未闭合的引号等 MATCH 错误仍应由 SQLite 报出。
  const literal = /^"((?:[^"]|"")*)"$/u.exec(probe)?.[1]?.replaceAll('""', '"');
  if (literal !== undefined ? /^.{0,2}$/su.test(literal) : /^[\w\u0080-\u{10ffff}]{1,2}$/u.test(probe)) {
    return [];
  }

  // 外部内容表没有 chunk_id 列，必须由 rowid 回连基表。追引用只查正文，避免路径
  // 同名的无关文件耗尽窗口；在 LIMIT 前按焦点和源码位置排序，不能依赖建库写入顺序。
  const rows = queryRows<{ chunk_id: string }>(
    store,
    `SELECT c.id AS chunk_id
     FROM chunks_trigram JOIN chunks c ON c.rowid = chunks_trigram.rowid
     WHERE chunks_trigram MATCH ?
     ORDER BY ${reference ? "(c.file_path = ?) DESC, c.file_path, c.start_line, c.chunk_index, c.id" : "chunks_trigram.rowid"}
     LIMIT ?`,
    ...(reference ? [`raw_text : ${probe}`, reference.focusFile, limit] : [probe, limit]),
  );
  return rows.map((r) => r.chunk_id);
}

/**
 * 按 token 命中文件路径的排序列表。
 *
 * 语义：命中 token 数降序 → 同分按 JS 的 localeCompare 字典序 → 取前 limit 条。
 *
 * 曾经尝试把过滤下推到 SQL（`instr(lower(file_path), ?)` + 候选截断）来省掉
 * 全量拉取。实测这个方向**不成立**，两个原因都必须记住：
 *
 * 1. **正确性**：候选窗口截断会丢掉排序靠前的结果。真实库（15775 文件）上
 *    「context index」共 611 个命中，前 400 行截断让 top20 丢了 7 条；
 *    六 token 的真实 hybrid 用集丢了 19 条。检索质量静默下降，没有任何报错。
 * 2. **性能不成立**：去掉截断后把命中数与排序交给 SQL，实测比这里慢 2–3 倍
 *    （单 token 1.66ms -> 4.05ms，六 token 7.88ms -> 23.36ms）——每行 × token 数
 *    的 `instr()` 调用比纯 JS `includes` 更贵。而且 SQL 的 `file_path ASC`
 *    与 JS `localeCompare` 不同序，要完全同序只得拉回 JS 再排，等于白做。
 *
 * 所以保留全量拉取 + JS 排序：11.77ms 的绝对值不值得用正确性和语义漂移去换。
 * 真要再优化，应给 files 表加 norm_path 预小写列 + FTS（schema 变更，另案评估）。
 */
export function findFilePathsMatching(
  store: ContextSqliteStore,
  tokens: readonly string[],
  limit: number,
): string[] {
  if (tokens.length === 0) return [];
  const matched = new Map<string, number>();
  const all = store.db.prepare("SELECT file_path FROM files").all() as Array<{ file_path: string }>;
  for (const { file_path } of all) {
    const lower = file_path.toLowerCase();
    let hits = 0;
    for (const t of tokens) {
      if (lower.includes(t)) hits += 1;
    }
    if (hits > 0) matched.set(file_path, hits);
  }
  return [...matched.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([p]) => p);
}

export function queryMatchingSymbols(
  store: ContextSqliteStore,
  exactTokens: readonly string[],
  partialTokens: readonly string[],
  limit: number,
): ContextSymbol[] {
  const found = new Map<string, ContextSymbol>();
  if (exactTokens.length > 0) {
    // 长草稿的精确标识符集合没有分词窗口上限。单参数绑定避免超过 SQLite 变量数，
    // 仍由数据库在所有命中中排序取前 limit 条，不能先截断输入再假装未命中。
    const exactRows = queryRows<SymbolDbRow>(
      store,
      `SELECT id, file_path, name, kind, start_line, end_line, doc_start_line, signature, exported, container_name
       FROM symbols WHERE norm_name IN (SELECT value FROM json_each(?)) ORDER BY exported DESC LIMIT ?`,
      JSON.stringify(exactTokens),
      limit,
    );
    for (const row of exactRows) found.set(row.id, mapSymbolRow(row));
  }
  for (const token of partialTokens.slice(0, 6)) {
    if (token.length < 3 || found.size >= limit) continue;
    // 词元和 norm_name 都是小写。标识符里的下划线是字面量，不是 LIKE 的单字符通配符。
    const rows = queryRows<SymbolDbRow>(
      store,
      `SELECT id, file_path, name, kind, start_line, end_line, doc_start_line, signature, exported, container_name
       FROM symbols WHERE instr(norm_name, ?) > 0 ORDER BY exported DESC LIMIT ?`,
      token,
      Math.max(10, Math.floor(limit / 2)),
    );
    for (const row of rows) {
      if (!found.has(row.id)) found.set(row.id, mapSymbolRow(row));
    }
  }
  return [...found.values()].slice(0, limit);
}

export function findChunksForRange(
  store: ContextSqliteStore,
  filePath: string,
  startLine: number,
  endLine: number,
): StoredChunkRow[] {
  const rows = queryRows<ChunkDbRow>(
    store,
    `SELECT id, file_path, chunk_index, symbol_name, kind, start_line, end_line, signature, content_hash, content, tokens_approx
     FROM chunks WHERE file_path = ? AND end_line >= ? AND start_line <= ? ORDER BY chunk_index ASC LIMIT 4`,
    filePath,
    startLine,
    endLine,
  );
  return rows.map(mapChunkRow);
}

export type PendingVectorChunkRow = Pick<StoredChunkRow, "id" | "filePath" | "contentHash" | "content">;

// 同一完成代只排一次优先级。每包都重新排序余下全仓会退化成平方级扫描，且失败的
// 首屏会反复占满 LIMIT。只保存整数行号，不持有跨模型请求的 SQLite 游标或正文。
export function listPendingVectorChunkIds(
  store: ContextSqliteStore,
  modelKey: string,
  limit = -1,
  excludedChunkIds?: ReadonlySet<string>,
): number[] {
  if (!modelKey.trim() || limit === 0) return [];
  const excluded = excludedChunkIds?.size ? JSON.stringify([...excludedChunkIds]) : undefined;
  const statement = store.db.prepare(
    `SELECT c.rowid AS rid FROM chunks c JOIN files f ON f.file_path = c.file_path
       WHERE NOT EXISTS (
         SELECT 1 FROM vectors v WHERE v.chunk_id = c.id AND v.model_key = ? AND v.content_hash = c.content_hash
       ) ${excluded ? "AND c.id NOT IN (SELECT value FROM json_each(?))" : ""}
       ORDER BY CASE
         WHEN f.text_only = 0
           AND (c.file_path LIKE 'packages/%' OR c.file_path LIKE 'apps/%' OR c.file_path LIKE 'src/%')
           AND c.file_path NOT LIKE '%/test/%'
           AND c.file_path NOT LIKE '%/tests/%'
           AND c.file_path NOT LIKE '%/fixtures/%'
           AND c.file_path NOT LIKE '%/__tests__/%'
           AND c.file_path NOT LIKE '%.test.%'
           AND c.file_path NOT LIKE '%.spec.%'
         THEN 0
         WHEN f.text_only = 0
           AND c.file_path NOT LIKE '%/test/%'
           AND c.file_path NOT LIKE '%/tests/%'
           AND c.file_path NOT LIKE '%/fixtures/%'
         THEN 1
         WHEN f.text_only = 0 THEN 2
         WHEN c.file_path LIKE '%.md' THEN 3
         ELSE 4
       END, c.file_path, c.chunk_index, c.rowid LIMIT ?`,
  );
  const ids: number[] = [];
  for (const row of statement.iterate(modelKey, ...(excluded ? [excluded] : []), limit)) {
    ids.push(row.rid as number);
  }
  return ids;
}

export function listPendingVectorChunks(
  store: ContextSqliteStore,
  modelKey: string,
  page: number | readonly number[],
  excludedChunkIds?: ReadonlySet<string>,
): PendingVectorChunkRow[] {
  if (!modelKey.trim() || (typeof page === "number" && page <= 0)) return [];
  const ids = typeof page === "number" ? listPendingVectorChunkIds(store, modelKey, page, excludedChunkIds) : page;
  if (!ids.length) return [];
  // 行号只是调度提示，不能作为缓存键。另一端可能已补齐或删除本页；回表和提交都要重验。
  return queryRows<PendingVectorChunkRow>(store,
    `SELECT c.id, c.file_path AS filePath, c.content_hash AS contentHash, c.content
       FROM json_each(?) p JOIN chunks c ON c.rowid = p.value
      WHERE NOT EXISTS (
        SELECT 1 FROM vectors v WHERE v.chunk_id = c.id AND v.model_key = ? AND v.content_hash = c.content_hash
      ) ORDER BY p.key`,
    JSON.stringify(ids), modelKey,
  );
}

// 行号相同的切片可能已被原地替换。先于词法召回记下两类写入版本，向量回表后再复核，
// 避免在等待模型时把新向量合到旧正文上，也不跨 await 持有 SQLite 事务或游标。
export function captureVectorSnapshot(
  store: ContextSqliteStore,
  modelKey: string,
): (() => boolean) | null {
  if (!modelKey.trim()) return null;
  const version = store.getDataVersion();
  // 入场时的 ready 早于词法召回；若别的连接已进入 building，不能拿半库向量启动模型。
  // 先记版本再复核完成凭据，后续换代由下面的版本比较统一拒绝。
  if (!store.getIndexMarker().complete) return null;
  const changes = store.db.prepare("SELECT total_changes() AS n");
  const writes = changes.get()?.n;
  // 和状态快照一样只探测当前内容的首条记录，维度和字节数由量化检索检查常驻向量。
  const present = store.db.prepare(`SELECT ${MODEL_VECTOR_COLUMN}`).get({ $modelKey: modelKey });
  if (present?.model_vectors !== 1) return null;
  return () => store.db.isOpen && version === store.getDataVersion() && writes === changes.get()?.n;
}

export function loadVectorsForModel(
  store: ContextSqliteStore,
  modelKey: string,
): QuantizedVectorRecord[] {
  // 向量表走 store 的常驻缓存：语义检索每轮都读全表会在 Host 主线程造成同步 IO 卡顿。
  return store.getVectorsForModel(modelKey);
}

export function queryReferenceEdges(
  store: ContextSqliteStore,
  symbolName: string,
  limit: number,
  focusFile: string | null = null,
  targetFiles: ReadonlySet<string> | null = null,
): ContextEdge[] {
  // SQLite 的负 LIMIT 表示无限制，不能让无效窗口退化为读取全仓同名引用。
  if (!Number.isSafeInteger(limit) || limit <= 0) return [];
  // 限定名可能对应多个文件。按定义顺序排一次，避免每个目标都重复扫描同名边和未解析边。
  // null 不限制目标；空集合只允许未解析边。焦点与限定名必须同时满足。
  const targets = focusFile
    ? targetFiles && !targetFiles.has(focusFile) ? [] : [focusFile]
    : targetFiles ? [...targetFiles] : null;
  const filter = targets === null ? "" : targets.length
    ? `AND (target_file IS NULL OR target_file IN (${targets.map(() => "?").join(", ")}))`
    : "AND target_file IS NULL";
  const priority = targets?.length
    ? `CASE target_file ${targets.map((_, i) => `WHEN ? THEN ${i}`).join(" ")} ELSE ${targets.length} END,`
    : "";
  const rows = store.db
    .prepare(
      `SELECT source_file, source_symbol, target_file, kind, line
       FROM edges e WHERE target_symbol = ? AND kind != 'import' ${filter}
         AND NOT EXISTS (
           SELECT 1 FROM symbols s INDEXED BY idx_symbols_file
           WHERE s.file_path = e.source_file AND s.start_line = e.line
             AND s.name = e.target_symbol AND s.kind NOT IN ('import', 'export')
         )
       ORDER BY ${priority} ${targets ? "(source_file = COALESCE(target_file, ?)) DESC," : ""}
                source_file, line, kind, source_symbol IS NULL, source_symbol, target_file
       LIMIT ?`,
    )
    .iterate(symbolName, ...(targets ?? []), ...(targets ?? []), ...(targets ? [focusFile ?? targets[0] ?? null] : []), limit);
  const edges: ContextEdge[] = [];
  for (const row of rows) {
    edges.push({
      sourceFile: row.source_file as string,
      ...(row.source_symbol ? { sourceSymbol: row.source_symbol as string } : {}),
      ...(row.target_file ? { targetFile: row.target_file as string } : {}),
      targetSymbol: symbolName,
      kind: row.kind as ContextEdge["kind"],
      line: row.line as number,
    });
  }
  return edges;
}

export function findCochangeNeighbors(
  store: ContextSqliteStore,
  seedFiles: readonly string[],
  limit: number,
): Map<string, Array<{ filePath: string; weight: number }>> {
  const result = new Map<string, Array<{ filePath: string; weight: number }>>();
  if (seedFiles.length === 0) return result;
  const placeholders = seedFiles.map(() => "?").join(", ");
  const rows = store.db
    .prepare(
      `SELECT ce.file_a, ce.file_b, ce.weight
       FROM cochange_edges ce
       INNER JOIN files fa ON fa.file_path = ce.file_a
       INNER JOIN files fb ON fb.file_path = ce.file_b
       WHERE (ce.file_a IN (${placeholders}) AND ce.file_b NOT IN (${placeholders}))
          OR (ce.file_b IN (${placeholders}) AND ce.file_a NOT IN (${placeholders}))
       ORDER BY ce.weight DESC
       LIMIT ?`,
    )
    .all(...seedFiles, ...seedFiles, ...seedFiles, ...seedFiles, limit) as Array<{
    file_a: string;
    file_b: string;
    weight: number;
  }>;
  const seedSet = new Set(seedFiles);
  const addNeighbor = (seed: string, partner: string, weight: number): void => {
    let list = result.get(seed);
    if (!list) {
      list = [];
      result.set(seed, list);
    }
    if (!list.some((item) => item.filePath === partner)) {
      list.push({ filePath: partner, weight });
    }
  };
  for (const r of rows) {
    if (seedSet.has(r.file_a) && !seedSet.has(r.file_b)) {
      addNeighbor(r.file_a, r.file_b, r.weight);
    }
    if (seedSet.has(r.file_b) && !seedSet.has(r.file_a)) {
      addNeighbor(r.file_b, r.file_a, r.weight);
    }
  }
  return result;
}

export interface FileForSummaryBuild {
  filePath: string;
  fileSha256: string;
  language: ContextLanguage | null;
  imports: string[];
  firstChunkContent: string;
  symbols: ContextSymbol[];
}

// 两类摘要都需分次读取文件、切片和符号。另一连接可以在 SELECT 之间提交；
// 写回时只核对文件 SHA，挡不住旧 SHA 混入新符号。只在同步取数期间共享 WAL 读快照。
function readSummaryBatch<T>(
  store: ContextSqliteStore,
  limit: number,
  read: (store: ContextSqliteStore, limit: number) => T[],
): T[] {
  if (limit <= 0) return [];
  if (store.db.isTransaction) return read(store, limit);
  store.db.exec("SAVEPOINT read_summary");
  try {
    return read(store, limit);
  } finally {
    if (store.db.isTransaction) store.db.exec("RELEASE read_summary");
  }
}

export function listFilesMissingSummary(
  store: ContextSqliteStore,
  limit: number,
): FileForSummaryBuild[] {
  return readSummaryBatch(store, limit, readMissingSummaries);
}

function readMissingSummaries(store: ContextSqliteStore, limit: number): FileForSummaryBuild[] {
  const fileRows = store.db
    .prepare(
      `SELECT f.file_path, f.sha256, f.language, f.imports_json
       FROM files f
       LEFT JOIN file_summaries fs ON fs.file_path = f.file_path AND fs.file_sha256 = f.sha256
       WHERE fs.file_path IS NULL
       ORDER BY f.file_path ASC
       LIMIT ?`,
    )
    .all(limit) as Array<{
    file_path: string;
    sha256: string;
    language: string | null;
    imports_json: string;
  }>;
  if (fileRows.length === 0) return [];

  const paths = fileRows.map((r) => r.file_path);
  const firstChunks = loadFirstChunksForFiles(store, paths);
  const chunkByFile = new Map(firstChunks.map((c) => [c.filePath, c.content]));
  const placeholders = paths.map(() => "?").join(", ");
  const symbolRows = queryRows<SymbolDbRow>(
    store,
    `SELECT id, file_path, name, kind, start_line, end_line, doc_start_line, signature, exported, container_name
     FROM symbols WHERE file_path IN (${placeholders}) ORDER BY file_path ASC, exported DESC, start_line ASC`,
    ...paths,
  );
  const symsByFile = new Map<string, ContextSymbol[]>();
  for (const row of symbolRows) {
    let bucket = symsByFile.get(row.file_path);
    if (!bucket) symsByFile.set(row.file_path, (bucket = []));
    bucket.push(mapSymbolRow(row));
  }

  return fileRows.map((r) => ({
    filePath: r.file_path,
    fileSha256: r.sha256,
    language: (r.language as ContextLanguage | null) ?? null,
    imports: parseImports(r.imports_json),
    firstChunkContent: chunkByFile.get(r.file_path) ?? "",
    symbols: symsByFile.get(r.file_path) ?? [],
  }));
}

export interface PendingFileSummaryEnrichmentRow {
  filePath: string;
  fileSha256: string;
  language: ContextLanguage | null;
  imports: string[];
  exports: string[];
  excerpt: string;
}

export function listPendingFileSummaryEnrichments(
  store: ContextSqliteStore,
  limit: number,
): PendingFileSummaryEnrichmentRow[] {
  return readSummaryBatch(store, limit, readPendingEnrichments);
}

function readPendingEnrichments(store: ContextSqliteStore, limit: number): PendingFileSummaryEnrichmentRow[] {
  // 先排出本批文件，再按路径取首块。提前 JOIN chunks 会为每个候选遍历它的全部切片。
  const rows = store.db
    .prepare(
      `SELECT f.file_path, f.sha256, f.language, f.imports_json,
              (SELECT COUNT(*) FROM symbols s WHERE s.file_path = f.file_path AND s.exported = 1) * 2 +
              (SELECT COUNT(*) FROM edges e WHERE e.target_file = f.file_path) AS importance
       FROM files f
       INNER JOIN file_summaries fs ON fs.file_path = f.file_path AND fs.file_sha256 = f.sha256
       WHERE f.text_only = 0
         AND fs.enriched = 0
         AND f.total_tokens >= 60
       ORDER BY
         CASE
           WHEN f.file_path LIKE '%/test/%'
             OR f.file_path LIKE '%/tests/%'
             OR f.file_path LIKE '%/e2e/%'
             OR f.file_path LIKE '%.test.%'
             OR f.file_path LIKE '%.spec.%'
           THEN 1
           ELSE 0
         END ASC,
         importance DESC,
         f.total_tokens DESC
       LIMIT ?`,
    )
    .all(limit) as Array<{
    file_path: string;
    sha256: string;
    language: string | null;
    imports_json: string;
  }>;
  if (rows.length === 0) return [];

  const paths = rows.map((r) => r.file_path);
  const chunks = loadFirstChunksForFiles(store, paths);
  const excerpts = new Map(chunks.map((c) => [c.filePath, c.content.slice(0, 2_400)]));
  const placeholders = paths.map(() => "?").join(", ");
  const symbolRows = queryRows<SymbolDbRow>(
    store,
    `SELECT id, file_path, name, kind, start_line, end_line, doc_start_line, signature, exported, container_name
     FROM symbols WHERE file_path IN (${placeholders}) AND kind != 'import' ORDER BY exported DESC, start_line ASC`,
    ...paths,
  );
  const exportsByFile = new Map<string, string[]>();
  for (const row of symbolRows) {
    let bucket = exportsByFile.get(row.file_path);
    if (!bucket) exportsByFile.set(row.file_path, (bucket = []));
    if (bucket.length < 12) {
      bucket.push(row.signature || row.name);
    }
  }

  return rows.map((r) => ({
    filePath: r.file_path,
    fileSha256: r.sha256,
    language: (r.language as ContextLanguage | null) ?? null,
    imports: parseImports(r.imports_json),
    exports: exportsByFile.get(r.file_path) ?? [],
    excerpt: excerpts.get(r.file_path) ?? "",
  }));
}

export interface PendingFileVectorRow {
  filePath: string;
  summaryHash: string;
  summary: string;
}

// 摘要增强会替换旧摘要，文件向量必须同时核对文件和摘要两个版本。空白或非文本的
// 历史摘要不能作为模型输入，否则一行坏数据就会让整包有效向量被拒收。
const PENDING_FILE_VECTOR = `JOIN files f ON f.file_path = fs.file_path AND f.sha256 = fs.file_sha256
  WHERE typeof(fs.summary) = 'text' AND length(trim(fs.summary)) > 0 AND NOT EXISTS (
    SELECT 1 FROM file_vectors fv WHERE fv.file_path = fs.file_path
      AND fv.model_key = ? AND fv.summary_hash = fs.summary_hash
  )`;

export function listPendingFileVectorIds(store: ContextSqliteStore, modelKey: string, limit = -1): number[] {
  if (!modelKey.trim() || limit === 0) return [];
  const statement = store.db.prepare(
    `SELECT fs.rowid AS rid FROM file_summaries fs ${PENDING_FILE_VECTOR}
      ORDER BY fs.enriched DESC, fs.file_path LIMIT ?`,
  );
  const ids: number[] = [];
  for (const row of statement.iterate(modelKey, limit)) ids.push(row.rid as number);
  return ids;
}

export function listPendingFileVectors(
  store: ContextSqliteStore,
  modelKey: string,
  page: number | readonly number[],
): PendingFileVectorRow[] {
  if (!modelKey.trim() || (typeof page === "number" && page <= 0)) return [];
  const ids = typeof page === "number" ? listPendingFileVectorIds(store, modelKey, page) : page;
  if (!ids.length) return [];
  return queryRows<PendingFileVectorRow>(store,
    `SELECT fs.file_path AS filePath, fs.summary_hash AS summaryHash, fs.summary
       FROM json_each(?) p JOIN file_summaries fs ON fs.rowid = p.value
       ${PENDING_FILE_VECTOR} ORDER BY p.key`,
    JSON.stringify(ids), modelKey,
  );
}

export function loadFileVectorsForModel(
  store: ContextSqliteStore,
  modelKey: string,
): QuantizedVectorRecord[] {
  // 与切片向量同一套常驻缓存/失效规则。
  return store.getFileVectorsForModel(modelKey);
}

export function loadFileSummariesMap(
  store: ContextSqliteStore,
  filePaths: readonly string[],
): Map<string, string> {
  const out = new Map<string, string>();
  if (filePaths.length === 0) return out;
  const placeholders = filePaths.map(() => "?").join(", ");
  // 精排文档与文件向量一样，只能使用当前文件版本的摘要。
  const rows = store.db
    .prepare(`SELECT fs.file_path, fs.summary FROM file_summaries fs
              JOIN files f ON f.file_path = fs.file_path AND f.sha256 = fs.file_sha256
              WHERE fs.file_path IN (${placeholders})`)
    .all(...filePaths) as Array<{ file_path: string; summary: string }>;
  for (const r of rows) {
    if (typeof r.summary === "string" && r.summary.trim()) out.set(r.file_path, r.summary);
  }
  return out;
}

export function findFileGraphNeighbors(
  store: ContextSqliteStore,
  seedFiles: readonly string[],
  limit: number,
): Map<string, string[]> {
  const neighbors = new Map<string, Set<string>>();
  if (seedFiles.length === 0) return new Map();
  const placeholders = seedFiles.map(() => "?").join(", ");
  // 一对文件之间可能有数百处调用。先去掉种子内部边和重复文件对，再计入邻域窗口。
  const rows = store.db
    .prepare(
      `SELECT DISTINCT source_file, target_file FROM edges
       WHERE target_file IS NOT NULL AND (
         (source_file IN (${placeholders}) AND target_file NOT IN (${placeholders})) OR
         (target_file IN (${placeholders}) AND source_file NOT IN (${placeholders}))
       ) LIMIT ?`,
    )
    .all(...seedFiles, ...seedFiles, ...seedFiles, ...seedFiles, limit) as Array<{
      source_file: string;
      target_file: string;
    }>;
  const seedSet = new Set(seedFiles);
  for (const r of rows) {
    if (r.source_file === r.target_file) continue;
    if (seedSet.has(r.source_file)) {
      let s = neighbors.get(r.source_file);
      if (!s) neighbors.set(r.source_file, (s = new Set()));
      s.add(r.target_file);
    }
    if (seedSet.has(r.target_file)) {
      let s = neighbors.get(r.target_file);
      if (!s) neighbors.set(r.target_file, (s = new Set()));
      s.add(r.source_file);
    }
  }
  const out = new Map<string, string[]>();
  for (const [k, v] of neighbors) out.set(k, [...v]);
  return out;
}

interface PageRankEdgeGroup {
  sourceFile: string;
  targetFile: string | null;
  weightUnits: number;
  lastId: number;
}

// 先按 (source_file, rowid) 续读原始边，再聚合这一页。仅限制源文件数不能约束单个
// 高出度文件的 GROUP BY 临时表。必须连空目标、自环一起推进游标，过滤留给消费方。
export function* readGraphAdjacencyForPageRank(
  store: ContextSqliteStore,
  paths: readonly string[],
): Generator<PageRankEdgeGroup[]> {
  if (!paths.length) return;
  // 后台重建会删除旧边再追加新 id。固定本轮上界，不能分页时反复追读同一源文件的新边。
  const maxId = store.db.prepare("SELECT MAX(id) AS lastId FROM edges").get()?.lastId;
  if (typeof maxId !== "number") return;
  const edgesPerPage = 4_096;
  const statement = store.db.prepare(
    `SELECT source_file AS sourceFile, target_file AS targetFile, MAX(id) AS lastId,
            SUM(CASE kind WHEN 'import' THEN 10 WHEN 'call' THEN 15 WHEN 'jsx' THEN 14 ELSE 8 END) AS weightUnits
     FROM (
       SELECT id, source_file, target_file, kind FROM edges WHERE source_file = ? AND id > ? AND id <= ?
       UNION ALL
       SELECT id, source_file, target_file, kind FROM edges WHERE source_file > ? AND source_file <= ? AND id <= ?
       ORDER BY source_file, id LIMIT ?
     ) GROUP BY source_file, target_file ORDER BY source_file, lastId`,
  );
  let source = paths[0]!;
  let id = 0;
  for (;;) {
    // 同步耗尽这一页后才交给调用方让出事件循环，不能跨 await 占用共享写连接的游标。
    const page = statement.all(
      source, id, maxId, source, paths[paths.length - 1]!, maxId, edgesPerPage,
    ) as unknown as PageRankEdgeGroup[];
    const last = page.at(-1);
    if (!last) return;
    source = last.sourceFile;
    id = last.lastId;
    yield page;
  }
}

interface SymbolDbRow {
  id: string;
  file_path: string;
  name: string;
  kind: string;
  start_line: number;
  end_line: number;
  doc_start_line: number | null;
  signature: string;
  exported: number;
  container_name: string | null;
}

interface ChunkDbRow {
  id: string;
  file_path: string;
  chunk_index: number;
  symbol_name: string | null;
  kind: string | null;
  start_line: number;
  end_line: number;
  signature: string | null;
  content_hash: string;
  content: string;
  tokens_approx: number;
}

function mapSymbolRow(row: SymbolDbRow): ContextSymbol {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind as ContextSymbol["kind"],
    filePath: row.file_path,
    startLine: row.start_line,
    endLine: row.end_line,
    ...(typeof row.doc_start_line === "number" ? { docStartLine: row.doc_start_line } : {}),
    signature: row.signature,
    exported: row.exported === 1,
    ...(row.container_name ? { containerName: row.container_name } : {}),
  };
}

function mapChunkRow(row: ChunkDbRow): StoredChunkRow {
  return {
    id: row.id,
    filePath: row.file_path,
    chunkIndex: row.chunk_index,
    ...(row.symbol_name ? { symbolName: row.symbol_name } : {}),
    ...(row.kind ? { kind: row.kind } : {}),
    startLine: row.start_line,
    endLine: row.end_line,
    ...(row.signature ? { signature: row.signature } : {}),
    contentHash: row.content_hash,
    content: row.content,
    tokensApprox: row.tokens_approx,
  };
}

function parseImports(raw: string): string[] {
  // 导入列表损坏不是“没有导入”。伪造空数组会让边重建覆盖上一份有效关系并误签完成代。
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
    throw new Error("context-engine: invalid files.imports_json");
  }
  return parsed;
}

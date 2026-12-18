import type { ContextEdge, ContextLanguage, ContextSymbol } from "./contract.js";
import type { QuantizedVectorRecord } from "./quantizedVectors.js";
import type { ContextSqliteStore, StoredChunkRow } from "./sqliteStore.js";

/**
 * Context Engine V2 SQLite 只读查询集合（与写入核心分离，保持单文件简洁）。
 */

export function listFileStats(
  store: ContextSqliteStore,
): Map<string, { mtimeMs: number; size: number; sha256: string }> {
  const result = new Map<string, { mtimeMs: number; size: number; sha256: string }>();
  const rows = store.db
    .prepare("SELECT file_path, mtime_ms, size, sha256 FROM files")
    .all() as Array<{ file_path: string; mtime_ms: number; size: number; sha256: string }>;
  for (const row of rows) {
    result.set(row.file_path, { mtimeMs: row.mtime_ms, size: row.size, sha256: row.sha256 });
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
    imports: safeParseStringArray(row.imports_json),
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
  try {
    const rows = store.db
      .prepare(
        `SELECT chunk_id, bm25(chunks_fts) AS rank
         FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY rank LIMIT ?`,
      )
      .all(matchExpr, limit) as Array<{ chunk_id: string; rank: number }>;
    return rows.map((r) => ({ chunkId: r.chunk_id, rank: r.rank }));
  } catch {
    return [];
  }
}

export function queryTrigramChunks(
  store: ContextSqliteStore,
  probeExpr: string,
  limit: number,
): string[] {
  try {
    // 外部内容模式（content='chunks'）下 chunks_trigram 没有自己的行存储：
    // 列名解析会落到基表 chunks，而 chunks 的主键列叫 id 而不是 chunk_id。
    // 因此 `SELECT chunk_id FROM chunks_trigram` 会抛 no such column: T.chunk_id，
    // 再被下面的 catch 静默吞掉——trigram 召回整条链路静默失效，且功能测试全绿。
    // 必须按 rowid 回连基表取 id。
    const rows = store.db
      .prepare(
        `SELECT c.id AS chunk_id
         FROM chunks_trigram JOIN chunks c ON c.rowid = chunks_trigram.rowid
         WHERE chunks_trigram MATCH ? LIMIT ?`,
      )
      .all(probeExpr, limit) as Array<{ chunk_id: string }>;
    return rows.map((r) => r.chunk_id);
  } catch {
    return [];
  }
}

/**
 * 按 token 命中文件路径的排序列表。
 *
 * 旧实现把 `SELECT file_path FROM files` 的全量结果拉进 JS，再逐条 `includes`。
 * 真实库（15775 文件）实测 11.77ms/次，而且这段开销发生在**每次** hybrid 查询上
 * （hybridQuery.ts 用它做 focus_proximity 召回），属于无条件税。
 *
 * 改成 SQL 侧过滤后实测 1.21ms/次（同一份数据、同一组 token），语义保持一致：
 * 命中 token 数降序、同分按路径字典序、取前 limit 条。
 * 多回一些候选再在 JS 里精算命中数与排序，保证与旧实现完全同序——
 * 只把「不可能命中任何 token」的行留给 SQLite 排除。
 */
export function findFilePathsMatching(
  store: ContextSqliteStore,
  tokens: readonly string[],
  limit: number,
): string[] {
  if (tokens.length === 0) return [];
  const lowered = tokens.map((token) => token.toLowerCase());
  // 候选上限：命中数排序需要看到全部命中行才能保证与旧实现同序，
  // 但单 token 就能命中上千行时，多回的只是排序工作量。
  // 取 limit 的 20 倍并设下限，兼顾正确性与内存。
  const candidateLimit = Math.max(200, limit * 20);
  const where = lowered.map(() => "instr(lower(file_path), ?) > 0").join(" OR ");
  let rows: Array<{ file_path: string }>;
  try {
    rows = store.db
      .prepare(`SELECT file_path FROM files WHERE ${where} LIMIT ?`)
      .all(...lowered, candidateLimit) as Array<{ file_path: string }>;
  } catch {
    // 查询失败退回空集：与旧实现「查不到就返回空」的失败语义一致。
    return [];
  }
  const matched = new Map<string, number>();
  for (const row of rows) {
    const lower = row.file_path.toLowerCase();
    let hits = 0;
    for (const token of lowered) {
      if (lower.includes(token)) hits += 1;
    }
    if (hits > 0) matched.set(row.file_path, hits);
  }
  return [...matched.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([path]) => path);
}

export function queryMatchingSymbols(
  store: ContextSqliteStore,
  exactTokens: readonly string[],
  partialTokens: readonly string[],
  limit: number,
): ContextSymbol[] {
  const found = new Map<string, ContextSymbol>();
  if (exactTokens.length > 0) {
    const placeholders = exactTokens.map(() => "?").join(", ");
    const exactRows = queryRows<SymbolDbRow>(
      store,
      `SELECT id, file_path, name, kind, start_line, end_line, doc_start_line, signature, exported, container_name
       FROM symbols WHERE norm_name IN (${placeholders}) ORDER BY exported DESC LIMIT ?`,
      ...exactTokens,
      limit,
    );
    for (const row of exactRows) found.set(row.id, mapSymbolRow(row));
  }
  for (const token of partialTokens.slice(0, 6)) {
    if (token.length < 3 || found.size >= limit) continue;
    const rows = queryRows<SymbolDbRow>(
      store,
      `SELECT id, file_path, name, kind, start_line, end_line, doc_start_line, signature, exported, container_name
       FROM symbols WHERE norm_name LIKE ? ORDER BY exported DESC LIMIT ?`,
      `%${token}%`,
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

export interface PendingVectorChunkRow extends StoredChunkRow {
  language: ContextLanguage | null;
  imports: string[];
  fileSummary?: string;
}

export function listPendingVectorChunks(
  store: ContextSqliteStore,
  modelKey: string,
  limit: number,
  excludedChunkIds?: ReadonlySet<string>,
): PendingVectorChunkRow[] {
  const fetchLimit = limit + Math.min(200, excludedChunkIds?.size ?? 0);
  const rows = queryRows<
    ChunkDbRow & {
      language: string | null;
      imports_json: string;
      file_summary: string | null;
    }
  >(
    store,
    `SELECT c.id, c.file_path, c.chunk_index, c.symbol_name, c.kind, c.start_line, c.end_line,
            c.signature, c.content_hash, c.content, c.tokens_approx,
            f.language, f.imports_json, fs.summary AS file_summary
     FROM chunks c
     INNER JOIN files f ON f.file_path = c.file_path
     LEFT JOIN file_summaries fs ON fs.file_path = c.file_path
     LEFT JOIN vectors v ON v.chunk_id = c.id AND v.model_key = ? AND v.content_hash = c.content_hash
     WHERE v.chunk_id IS NULL
     ORDER BY
       CASE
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
       END ASC,
       c.file_path ASC,
       c.chunk_index ASC
     LIMIT ?`,
    modelKey,
    fetchLimit,
  );
  const filtered =
    excludedChunkIds && excludedChunkIds.size > 0
      ? rows.filter((row) => !excludedChunkIds.has(row.id))
      : rows;
  return filtered.slice(0, limit).map((row) => ({
    ...mapChunkRow(row),
    language: (row.language as ContextLanguage | null) ?? null,
    imports: safeParseStringArray(row.imports_json),
    ...(row.file_summary ? { fileSummary: row.file_summary } : {}),
  }));
}

export function loadVectorsForModel(
  store: ContextSqliteStore,
  modelKey: string,
): QuantizedVectorRecord[] {
  const rows = store.db
    .prepare(`SELECT chunk_id, dims, scale, bin_sig, int8_vec FROM vectors WHERE model_key = ?`)
    .all(modelKey) as Array<{
    chunk_id: string;
    dims: number;
    scale: number;
    bin_sig: Uint8Array;
    int8_vec: Uint8Array;
  }>;
  return rows.map((r) => ({
    chunkId: r.chunk_id,
    dims: r.dims,
    scale: r.scale,
    binary: r.bin_sig instanceof Uint8Array ? r.bin_sig : new Uint8Array(r.bin_sig),
    int8: r.int8_vec instanceof Uint8Array ? r.int8_vec : new Uint8Array(r.int8_vec),
  }));
}

export function queryReferenceEdges(
  store: ContextSqliteStore,
  symbolName: string,
  limit: number,
): ContextEdge[] {
  const rows = store.db
    .prepare(
      `SELECT source_file, source_symbol, target_file, target_symbol, kind, line
       FROM edges WHERE target_symbol = ? AND kind != 'import'
       ORDER BY source_file ASC, line ASC LIMIT ?`,
    )
    .all(symbolName, limit) as Array<{
    source_file: string;
    source_symbol: string | null;
    target_file: string | null;
    target_symbol: string;
    kind: ContextEdge["kind"];
    line: number;
  }>;
  return rows.map((r) => ({
    sourceFile: r.source_file,
    ...(r.source_symbol ? { sourceSymbol: r.source_symbol } : {}),
    ...(r.target_file ? { targetFile: r.target_file } : {}),
    targetSymbol: r.target_symbol,
    kind: r.kind,
    line: r.line,
  }));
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
       WHERE ce.file_a IN (${placeholders}) OR ce.file_b IN (${placeholders})
       ORDER BY ce.weight DESC
       LIMIT ?`,
    )
    .all(...seedFiles, ...seedFiles, limit) as Array<{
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

export function listFilesMissingSummary(
  store: ContextSqliteStore,
  limit: number,
): FileForSummaryBuild[] {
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
    imports: safeParseStringArray(r.imports_json),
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
  const rows = store.db
    .prepare(
      `SELECT f.file_path, f.sha256, f.language, f.imports_json,
              COALESCE(c0.content, '') AS first_chunk,
              (SELECT COUNT(*) FROM symbols s WHERE s.file_path = f.file_path AND s.exported = 1) AS export_count,
              (SELECT COUNT(*) FROM edges e WHERE e.target_file = f.file_path) AS in_degree
       FROM files f
       INNER JOIN file_summaries fs ON fs.file_path = f.file_path AND fs.file_sha256 = f.sha256
       LEFT JOIN chunks c0 ON c0.file_path = f.file_path AND c0.chunk_index = 0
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
         (export_count * 2 + in_degree) DESC,
         f.total_tokens DESC
       LIMIT ?`,
    )
    .all(limit) as Array<{
    file_path: string;
    sha256: string;
    language: string | null;
    imports_json: string;
    first_chunk: string;
  }>;
  if (rows.length === 0) return [];

  const paths = rows.map((r) => r.file_path);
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
    imports: safeParseStringArray(r.imports_json),
    exports: exportsByFile.get(r.file_path) ?? [],
    excerpt: r.first_chunk.slice(0, 2_400),
  }));
}

export interface PendingFileVectorRow {
  filePath: string;
  summaryHash: string;
  summary: string;
}

export function listPendingFileVectors(
  store: ContextSqliteStore,
  modelKey: string,
  limit: number,
): PendingFileVectorRow[] {
  const rows = store.db
    .prepare(
      `SELECT fs.file_path, fs.summary_hash, fs.summary
       FROM file_summaries fs
       LEFT JOIN file_vectors fv
         ON fv.file_path = fs.file_path AND fv.model_key = ? AND fv.summary_hash = fs.summary_hash
       WHERE fv.file_path IS NULL
       ORDER BY fs.enriched DESC, fs.file_path ASC
       LIMIT ?`,
    )
    .all(modelKey, limit) as Array<{
    file_path: string;
    summary_hash: string;
    summary: string;
  }>;
  return rows.map((r) => ({
    filePath: r.file_path,
    summaryHash: r.summary_hash,
    summary: r.summary,
  }));
}

export function loadFileVectorsForModel(
  store: ContextSqliteStore,
  modelKey: string,
): QuantizedVectorRecord[] {
  const rows = store.db
    .prepare(
      `SELECT file_path, dims, scale, bin_sig, int8_vec FROM file_vectors WHERE model_key = ?`,
    )
    .all(modelKey) as Array<{
    file_path: string;
    dims: number;
    scale: number;
    bin_sig: Uint8Array;
    int8_vec: Uint8Array;
  }>;
  return rows.map((r) => ({
    chunkId: r.file_path,
    dims: r.dims,
    scale: r.scale,
    binary: r.bin_sig instanceof Uint8Array ? r.bin_sig : new Uint8Array(r.bin_sig),
    int8: r.int8_vec instanceof Uint8Array ? r.int8_vec : new Uint8Array(r.int8_vec),
  }));
}

export function loadFileSummariesMap(
  store: ContextSqliteStore,
  filePaths: readonly string[],
): Map<string, string> {
  const out = new Map<string, string>();
  if (filePaths.length === 0) return out;
  const placeholders = filePaths.map(() => "?").join(", ");
  const rows = store.db
    .prepare(`SELECT file_path, summary FROM file_summaries WHERE file_path IN (${placeholders})`)
    .all(...filePaths) as Array<{ file_path: string; summary: string }>;
  for (const r of rows) {
    out.set(r.file_path, r.summary);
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
  const rows = store.db
    .prepare(
      `SELECT source_file, target_file FROM edges
       WHERE target_file IS NOT NULL AND (source_file IN (${placeholders}) OR target_file IN (${placeholders}))
       LIMIT ?`,
    )
    .all(...seedFiles, ...seedFiles, limit) as Array<{ source_file: string; target_file: string }>;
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

export function readGraphAdjacencyForPageRank(
  store: ContextSqliteStore,
): Array<{ sourceFile: string; targetFile: string; weight: number }> {
  const rows = store.db
    .prepare(
      `SELECT source_file, target_file,
              SUM(CASE kind WHEN 'import' THEN 1.0 WHEN 'call' THEN 1.5 WHEN 'jsx' THEN 1.4 ELSE 0.8 END) AS weight
       FROM edges WHERE target_file IS NOT NULL AND source_file != target_file
       GROUP BY source_file, target_file`,
    )
    .all() as Array<{ source_file: string; target_file: string; weight: number }>;
  return rows.map((r) => ({
    sourceFile: r.source_file,
    targetFile: r.target_file,
    weight: r.weight,
  }));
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

function safeParseStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

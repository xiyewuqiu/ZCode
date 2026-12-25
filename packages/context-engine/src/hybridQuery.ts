import type {
  ContextDirtyFileOverlay,
  ContextEmbeddingProvider,
  ContextEngineLogger,
  ContextQueryInput,
  ContextQueryItem,
  ContextQueryMatchReason,
  ContextQueryResult,
  ContextRerankProvider,
  ContextSymbol,
} from "./contract.js";
import { buildFileChunks } from "./chunker.js";
import { executeExactQuery } from "./exactQuery.js";
import { extractSymbols } from "./extract/index.js";
import { detectFileKind } from "./languages.js";
import { dirnamePosix, toWorkspaceRelative } from "./paths.js";
import {
  normalizeL2,
  quantizeVector,
  scoreInt8Cosine,
  searchQuantizedVectors,
} from "./quantizedVectors.js";
import { expandQuery } from "./queryExpansion.js";
import {
  clampSnippet,
  isContextSymbolKind,
  MAX_ITEMS_PER_FILE,
  MAX_SNIPPET_LINES,
} from "./snippet.js";
import type { ContextSqliteStore, StoredChunkRow } from "./sqliteStore.js";
import {
  findChunksForRange,
  findCochangeNeighbors,
  findFileGraphNeighbors,
  findFilePathsMatching,
  loadChunksByIds,
  loadFileSummariesMap,
  loadFileVectorsForModel,
  loadFirstChunksForFiles,
  loadVectorsForModel,
  queryFtsChunks,
  queryMatchingSymbols,
  queryTrigramChunks,
} from "./sqliteQueries.js";
import {
  buildChunkFtsSearchText,
  buildFtsOrMatchQuery,
  extractTrigramProbes,
  normalizeIdentifier,
  tokenizePathSegments,
} from "./tokenizer.js";
import { withSyntaxTree } from "./treeSitter.js";

/**
 * 四路混合检索引擎 V2：
 * 1. 精确符号名与路径匹配（Exact Symbol / Path）
 * 2. FTS5 `unicode61` 全文 BM25（无 48 词上限、含 CJK 双语）
 * 3. FTS5 `trigram` 精确子串与报错字面量召回
 * 4. 可选量化语义向量（1-bit Hamming 粗排 + Int8 精排）
 * 再通过 RRF（Reciprocal Rank Fusion）+ 1~2 跳调用/导入图邻域扩展 + 焦点文件加权融合排序，
 * 并支持 `dirtyOverlays` 实时内存覆盖未保存修改。
 */

const DEFAULT_LIMIT = 12;
const MAX_LIMIT = 50;
const RRF_K = 60;

const WEIGHT_SYMBOL_EXACT = 3.2;
const WEIGHT_FTS_BM25 = 2.1;
const WEIGHT_TRIGRAM = 1.75;
const WEIGHT_SEMANTIC_VECTOR = 2.6;
const WEIGHT_FILE_SUMMARY = 1.8;
const WEIGHT_GRAPH_NEIGHBOR = 0.95;
const WEIGHT_COCHANGE = 1.9;
const WEIGHT_DIRTY_OVERLAY = 1.15;

const RERANK_DOC_MAX_CHARS = 1_500;
const RERANK_POOL_PER_FILE = 5;

interface CandidateAccumulator {
  chunk: StoredChunkRow;
  score: number;
  reasons: Set<ContextQueryMatchReason>;
  matchedSymbol?: ContextSymbol;
  isDirtyOverlay: boolean;
}

export interface HybridQueryOptions {
  embeddingProvider?: ContextEmbeddingProvider | null;
  rerankProvider?: ContextRerankProvider | null;
  logger: ContextEngineLogger;
  /**
   * 索引是否就绪（v3 literal/regex 用）。
   *
   * 未就绪时索引里可能是半成品，"没命中" 不可信——literal/regex 直接走有界扫盘。
   * 缺省（undefined）视为按库内是否有 chunk 自行判断，兼容独立调用 hybridQuery 的场景。
   */
  indexReady?: boolean;
  /** 扫盘文件上限（与建库 scanner 的 maxFiles 保持一致）。 */
  maxScanFiles?: number;
  /** 扫盘单文件字节上限。 */
  maxFileBytes?: number;
  /** 额外 ignore 规则（.zcodeignore 之外的调用方配置）。 */
  extraIgnore?: readonly string[];
}

export async function executeHybridQuery(
  store: ContextSqliteStore,
  input: ContextQueryInput,
  options: HybridQueryOptions,
): Promise<ContextQueryResult> {
  const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(input.limit ?? DEFAULT_LIMIT)));
  const mode = input.mode ?? "hybrid";
  const rawQuery = input.query.trim();

  if (!rawQuery) {
    return fallbackFocusResult(store, input.workspacePath, input.focusFiles, limit);
  }

  const expanded = expandQuery(rawQuery);
  const terms = expanded.terms;
  const termTokens = terms.map((t) => t.token);
  const exactTokens = [...expanded.exactTokens];
  const trigramProbes = extractTrigramProbes(rawQuery);
  const proximity = buildProximity(input.workspacePath, input.focusFiles ?? []);

  // 实时脏文件 overlay 归一化，凡落在 overlay 中的磁盘旧记录在排序阶段被新切片替代。
  const overlayByPath = new Map<string, string>();
  for (const overlay of input.dirtyOverlays ?? []) {
    const rel = toWorkspaceRelative(input.workspacePath, overlay.filePath);
    if (rel && typeof overlay.content === "string") {
      overlayByPath.set(rel, overlay.content);
    }
  }

  // ---------- v3 M1：literal / regex 独立检索路 ----------
  // 默认 hybrid 路径一个字节都不改；只有显式 mode 才进入这条更严格的「验证命中」路线。
  if (mode === "literal" || mode === "regex") {
    return executeExactQuery({
      store,
      queryInput: input,
      mode,
      rawQuery,
      limit,
      overlayByPath,
      deps: {
        logger: options.logger,
        indexReady: options.indexReady,
        maxScanFiles: options.maxScanFiles,
        maxFileBytes: options.maxFileBytes,
        extraIgnore: options.extraIgnore,
      },
    });
  }

  const candidates = new Map<string, CandidateAccumulator>();
  const bump = (
    chunk: StoredChunkRow,
    deltaScore: number,
    reason: ContextQueryMatchReason,
    matchedSymbol?: ContextSymbol,
    isDirtyOverlay = false,
  ): void => {
    let entry = candidates.get(chunk.id);
    if (!entry) {
      entry = {
        chunk,
        score: 0,
        reasons: new Set<ContextQueryMatchReason>(),
        ...(matchedSymbol ? { matchedSymbol } : {}),
        isDirtyOverlay,
      };
      candidates.set(chunk.id, entry);
    }
    entry.score += deltaScore;
    entry.reasons.add(reason);
    if (matchedSymbol && !entry.matchedSymbol) {
      entry.matchedSymbol = matchedSymbol;
    }
    if (isDirtyOverlay) entry.isDirtyOverlay = true;
  };

  // ---------- 路径 1：精确符号名 & 文件路径 ----------
  const symbolMatches = queryMatchingSymbols(store, exactTokens, termTokens, 80);
  const symbolByChunkKey = new Map<string, ContextSymbol>();
  for (let idx = 0; idx < symbolMatches.length; idx += 1) {
    const sym = symbolMatches[idx]!;
    if (overlayByPath.has(sym.filePath)) continue;
    const chunks = findChunksForRange(
      store,
      sym.filePath,
      sym.docStartLine ?? sym.startLine,
      sym.endLine,
    );
    const targetChunk = chunks[0];
    if (!targetChunk) continue;
    const normSym = normalizeIdentifier(sym.name);
    const exactMatch = normSym === expanded.normalized || expanded.exactTokens.has(normSym);
    const rrf = (exactMatch ? WEIGHT_SYMBOL_EXACT * 1.4 : WEIGHT_SYMBOL_EXACT) / (RRF_K + idx + 1);
    const bonus = (exactMatch ? 0.08 : 0.03) + (sym.exported ? 0.01 : 0);
    symbolByChunkKey.set(targetChunk.id, sym);
    bump(targetChunk, rrf + bonus, "symbol_exact", sym);
  }

  const pathHits = findFilePathsMatching(store, termTokens.slice(0, 6), 20);
  if (pathHits.length > 0) {
    const firstChunks = loadFirstChunksForFiles(
      store,
      pathHits.filter((p) => !overlayByPath.has(p)),
    );
    const rankByPath = new Map(pathHits.map((p, i) => [p, i]));
    for (const chunk of firstChunks) {
      const rank = rankByPath.get(chunk.filePath) ?? 20;
      bump(chunk, 1.4 / (RRF_K + rank + 1), "focus_proximity");
    }
  }

  // ---------- 路径 2：FTS5 unicode61 BM25 ----------
  if (mode !== "symbol") {
    const matchExpr = buildFtsOrMatchQuery(termTokens);
    if (matchExpr) {
      const ftsHits = queryFtsChunks(store, matchExpr, 120);
      const chunksMap = loadChunksByIds(
        store,
        ftsHits.map((h) => h.chunkId),
      );
      for (let i = 0; i < ftsHits.length; i += 1) {
        const chunk = chunksMap.get(ftsHits[i]!.chunkId);
        if (!chunk || overlayByPath.has(chunk.filePath)) continue;
        bump(chunk, WEIGHT_FTS_BM25 / (RRF_K + i + 1), "fts_bm25", symbolByChunkKey.get(chunk.id));
      }
    }
  }

  // ---------- 路径 3：FTS5 trigram 精确子串 / 报错码 / CJK 字面 ----------
  if (mode !== "symbol" && trigramProbes.length > 0) {
    const seenTrigramChunks = new Set<string>();
    const trigramRankedIds: string[] = [];
    for (const probe of trigramProbes) {
      const ids = queryTrigramChunks(store, probe, 40);
      for (const id of ids) {
        if (!seenTrigramChunks.has(id)) {
          seenTrigramChunks.add(id);
          trigramRankedIds.push(id);
        }
      }
    }
    if (trigramRankedIds.length > 0) {
      const chunksMap = loadChunksByIds(store, trigramRankedIds.slice(0, 90));
      for (let i = 0; i < trigramRankedIds.length && i < 90; i += 1) {
        const chunk = chunksMap.get(trigramRankedIds[i]!);
        if (!chunk || overlayByPath.has(chunk.filePath)) continue;
        bump(chunk, WEIGHT_TRIGRAM / (RRF_K + i + 1), "trigram", symbolByChunkKey.get(chunk.id));
      }
    }
  }

  // ---------- 路径 4：双粒度量化语义向量（切片 Int8 + 文件摘要 Int8 + RRF） ----------
  let usedVectors = false;
  let usedFileSummaries = false;
  let queryVecNorm: Float32Array | null = null;
  if ((mode === "hybrid" || mode === "semantic") && options.embeddingProvider) {
    const records = loadVectorsForModel(store, options.embeddingProvider.modelKey);
    const fileVecRecords = loadFileVectorsForModel(store, options.embeddingProvider.modelKey);
    if (records.length > 0 || fileVecRecords.length > 0) {
      try {
        const [queryVec] = await options.embeddingProvider.embed([rawQuery], "query");
        if (queryVec && queryVec.length > 0) {
          usedVectors = true;
          queryVecNorm = normalizeL2(queryVec);
          if (records.length > 0) {
            const vectorHits = searchQuantizedVectors(queryVecNorm, records, 90);
            const chunksMap = loadChunksByIds(
              store,
              vectorHits.map((v) => v.chunkId),
            );
            for (let i = 0; i < vectorHits.length; i += 1) {
              const hit = vectorHits[i]!;
              const chunk = chunksMap.get(hit.chunkId);
              if (!chunk || overlayByPath.has(chunk.filePath)) continue;
              const rrfScore = WEIGHT_SEMANTIC_VECTOR / (RRF_K + i + 1);
              bump(
                chunk,
                rrfScore + hit.score * 0.04,
                "semantic_vector",
                symbolByChunkKey.get(chunk.id),
              );
            }
          }
          if (fileVecRecords.length > 0) {
            const fileHits = searchQuantizedVectors(queryVecNorm, fileVecRecords, 24);
            if (fileHits.length > 0) {
              usedFileSummaries = true;
              const fileHitMap = new Map(
                fileHits.map((h, i) => [h.chunkId, { rank: i, score: h.score }]),
              );
              const hitPaths = fileHits
                .map((h) => h.chunkId)
                .filter((fp) => !overlayByPath.has(fp));
              const existingFiles = new Set([...candidates.values()].map((c) => c.chunk.filePath));
              const missingFileChunks = loadFirstChunksForFiles(
                store,
                hitPaths.filter((fp) => !existingFiles.has(fp)).slice(0, 12),
              );
              for (const chunk of missingFileChunks) {
                const info = fileHitMap.get(chunk.filePath);
                if (!info) continue;
                bump(
                  chunk,
                  WEIGHT_FILE_SUMMARY / (RRF_K + info.rank + 1) + info.score * 0.03,
                  "file_summary",
                  symbolByChunkKey.get(chunk.id),
                );
              }
              for (const acc of candidates.values()) {
                const info = fileHitMap.get(acc.chunk.filePath);
                if (info) {
                  acc.score += (WEIGHT_FILE_SUMMARY * 0.7) / (RRF_K + info.rank + 1);
                  acc.reasons.add("file_summary");
                }
              }
            }
          }
        }
      } catch (error) {
        options.logger.debug(
          "context-engine: query vector embed skipped; using lexical/graph fusion",
          error,
        );
      }
    }
  }

  // ---------- 路径 5：实时未保存 Dirty Overlays 即时切片与打分 ----------
  if (overlayByPath.size > 0) {
    await scoreDirtyOverlays({
      overlayByPath,
      terms: termTokens,
      exactTokens: expanded.exactTokens,
      normalizedQuery: expanded.normalized,
      trigramProbes,
      queryVecNorm,
      embeddingProvider: options.embeddingProvider ?? null,
      logger: options.logger,
      bump,
    });
  }

  // ---------- 路径 6：多跳图邻域 + Git 共变图 + Focus Proximity 融合 ----------
  const topSeedFiles = [...candidates.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .map((c) => c.chunk.filePath);

  if (topSeedFiles.length > 0) {
    const neighborMap = findFileGraphNeighbors(store, topSeedFiles, 60);
    const neighborFiles: string[] = [];
    const neighborSeen = new Set<string>(topSeedFiles);
    for (const seed of topSeedFiles) {
      for (const n of neighborMap.get(seed) ?? []) {
        if (!neighborSeen.has(n) && !overlayByPath.has(n)) {
          neighborSeen.add(n);
          neighborFiles.push(n);
        }
      }
    }
    const existingFiles = new Set([...candidates.values()].map((c) => c.chunk.filePath));
    const missingNeighborFiles = neighborFiles.filter((f) => !existingFiles.has(f)).slice(0, 12);
    if (missingNeighborFiles.length > 0) {
      for (const chunk of loadFirstChunksForFiles(store, missingNeighborFiles)) {
        bump(chunk, WEIGHT_GRAPH_NEIGHBOR / (RRF_K + 20), "call_graph");
      }
    }

    const cochangeMap = findCochangeNeighbors(store, topSeedFiles, 30);
    const cochangeWeights = new Map<string, number>();
    for (const seed of topSeedFiles) {
      for (const partner of cochangeMap.get(seed) ?? []) {
        if (overlayByPath.has(partner.filePath)) continue;
        const prevW = cochangeWeights.get(partner.filePath) ?? 0;
        if (partner.weight > prevW) cochangeWeights.set(partner.filePath, partner.weight);
      }
    }
    const afterGraphFiles = new Set([...candidates.values()].map((c) => c.chunk.filePath));
    const missingCochangeFiles = [...cochangeWeights.entries()]
      .filter(([fp]) => !afterGraphFiles.has(fp))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([fp]) => fp);
    if (missingCochangeFiles.length > 0) {
      for (const chunk of loadFirstChunksForFiles(store, missingCochangeFiles)) {
        const w = cochangeWeights.get(chunk.filePath) ?? 0.5;
        bump(chunk, (WEIGHT_COCHANGE / (RRF_K + 10)) * Math.min(1.6, 0.8 + w * 0.3), "cochange");
      }
    }

    for (const acc of candidates.values()) {
      const fp = acc.chunk.filePath;
      if (neighborSeen.has(fp) && !topSeedFiles.includes(fp)) {
        acc.score += WEIGHT_GRAPH_NEIGHBOR / (RRF_K + 35);
        acc.reasons.add("import_graph");
      }
      const coWeight = cochangeWeights.get(fp);
      if (coWeight !== undefined && !topSeedFiles.includes(fp)) {
        acc.score += (WEIGHT_COCHANGE / (RRF_K + 12)) * Math.min(1.6, 0.8 + coWeight * 0.3);
        acc.reasons.add("cochange");
      }
      const prox = lookupProximity(proximity, fp);
      if (prox > 0) {
        acc.score += prox * 0.015;
        acc.reasons.add("focus_proximity");
      }
      if (acc.isDirtyOverlay) {
        acc.score += WEIGHT_DIRTY_OVERLAY * 0.025;
      }
    }
  }

  let sorted = [...candidates.values()].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.chunk.filePath < b.chunk.filePath
      ? -1
      : a.chunk.filePath > b.chunk.filePath
        ? 1
        : a.chunk.startLine - b.chunk.startLine;
  });

  // ---------- 路径 7：Cross-Encoder 交叉精排（如 /v1/rerank + bge-rr-v2-m3） ----------
  let usedRerank = false;
  if (!input.disableRerank && mode !== "symbol" && options.rerankProvider && sorted.length > 1) {
    const poolSize = Math.min(36, Math.max(limit * 3, 24));
    const rerankPool = selectRerankPool(sorted, poolSize);
    if (rerankPool.length > 1) {
      const fileSummaries = loadFileSummariesMap(store, [
        ...new Set(rerankPool.map((acc) => acc.chunk.filePath)),
      ]);
      const docs = rerankPool.map((acc) => formatRerankDocument(acc, fileSummaries));
      const requestedTopN = Math.min(
        rerankPool.length,
        Math.max(limit * 2, options.rerankProvider.defaultTopN ?? limit * 2),
      );
      try {
        const rerankHits = await options.rerankProvider.rerank(rawQuery, docs, requestedTopN);
        if (rerankHits.length > 0) {
          usedRerank = applyRerankScores(rerankPool, sorted, rerankHits);
          if (usedRerank) {
            sorted = [...candidates.values()].sort((a, b) => b.score - a.score);
          }
        }
      } catch (error) {
        options.logger.debug(
          "context-engine: cross-encoder rerank skipped; keeping RRF rank",
          error,
        );
      }
    }
  }

  // 同文件区间去重，最多保留 MAX_ITEMS_PER_FILE 个不重叠片段。
  const perFileCount = new Map<string, number>();
  const perFileRanges = new Map<string, Array<[number, number]>>();
  const finalItems: ContextQueryItem[] = [];

  for (const acc of sorted) {
    if (finalItems.length >= limit) break;
    const fp = acc.chunk.filePath;
    const count = perFileCount.get(fp) ?? 0;
    if (count >= MAX_ITEMS_PER_FILE) continue;
    const ranges = perFileRanges.get(fp) ?? [];
    const overlaps = ranges.some(([s, e]) => acc.chunk.startLine <= e && acc.chunk.endLine >= s);
    if (overlaps) continue;

    ranges.push([acc.chunk.startLine, acc.chunk.endLine]);
    perFileRanges.set(fp, ranges);
    perFileCount.set(fp, count + 1);

    const symbol = acc.matchedSymbol;
    const kind = symbol?.kind ?? (isContextSymbolKind(acc.chunk.kind) ? acc.chunk.kind : undefined);
    finalItems.push({
      filePath: fp,
      ...(acc.chunk.symbolName
        ? { symbolName: acc.chunk.symbolName }
        : symbol
          ? {
              symbolName: symbol.containerName
                ? `${symbol.containerName}.${symbol.name}`
                : symbol.name,
            }
          : {}),
      ...(kind ? { kind } : {}),
      startLine: acc.chunk.startLine,
      endLine: Math.min(acc.chunk.endLine, acc.chunk.startLine + MAX_SNIPPET_LINES - 1),
      ...(acc.chunk.signature
        ? { signature: acc.chunk.signature }
        : symbol?.signature
          ? { signature: symbol.signature }
          : {}),
      snippet: clampSnippet(acc.chunk.content),
      score: Number(acc.score.toFixed(6)),
      matchReasons: [...acc.reasons],
      ...(acc.isDirtyOverlay ? { isDirtyOverlay: true } : {}),
    });
  }

  return {
    items: finalItems,
    total: candidates.size,
    usedVectors,
    ...(usedRerank ? { usedRerank: true } : {}),
    ...(usedFileSummaries ? { usedFileSummaries: true } : {}),
  };
}
async function scoreDirtyOverlays(input: {
  overlayByPath: ReadonlyMap<string, string>;
  terms: readonly string[];
  exactTokens: ReadonlySet<string>;
  normalizedQuery: string;
  trigramProbes: readonly string[];
  queryVecNorm: Float32Array | null;
  embeddingProvider: ContextEmbeddingProvider | null;
  logger: ContextEngineLogger;
  bump: (
    chunk: StoredChunkRow,
    delta: number,
    reason: ContextQueryMatchReason,
    matchedSymbol?: ContextSymbol,
    isDirtyOverlay?: boolean,
  ) => void;
}): Promise<void> {
  const overlayChunks: Array<{ chunk: StoredChunkRow; score: number; sym?: ContextSymbol }> = [];
  for (const [filePath, source] of input.overlayByPath) {
    const detected = detectFileKind(filePath);
    const language = detected?.language ?? null;
    let symbols: ContextSymbol[] = [];
    let chunks: StoredChunkRow[] = [];

    if (language) {
      const parsed = await withSyntaxTree(
        language,
        source,
        (root) => {
          const ext = extractSymbols(language, root, source);
          const symList: ContextSymbol[] = ext.symbols.map((d, idx) => ({
            id: `${filePath}#overlay:${idx}`,
            name: d.name,
            kind: d.kind,
            filePath,
            startLine: d.startLine,
            endLine: d.endLine,
            ...(d.docStartLine ? { docStartLine: d.docStartLine } : {}),
            signature: d.signature,
            exported: d.exported,
            ...(d.containerName ? { containerName: d.containerName } : {}),
          }));
          const built = buildFileChunks({ filePath, language, root, source, symbols: symList });
          return { symList, built };
        },
        input.logger,
      );
      if (parsed) {
        symbols = parsed.symList;
        chunks = parsed.built;
      }
    }
    if (chunks.length === 0) {
      chunks = buildFileChunks({ filePath, language: null, root: null, source, symbols });
    }

    for (const chunk of chunks) {
      const ftsDoc = buildChunkFtsSearchText(chunk.content, filePath, chunk.symbolName);
      const lowerContent = chunk.content.toLowerCase();
      let lexicalScore = 0;
      for (const term of input.terms) {
        if (ftsDoc.includes(term)) lexicalScore += 1;
      }
      for (const rawProbe of input.trigramProbes) {
        const clean = rawProbe.replace(/^"|"$/g, "").toLowerCase();
        if (clean.length >= 3 && lowerContent.includes(clean)) lexicalScore += 1.5;
      }
      let symHit: ContextSymbol | undefined;
      for (const sym of symbols) {
        if (sym.endLine < chunk.startLine || sym.startLine > chunk.endLine) continue;
        const norm = normalizeIdentifier(sym.name);
        if (norm === input.normalizedQuery || input.exactTokens.has(norm)) {
          lexicalScore += 3;
          symHit = sym;
        }
      }
      for (const tok of tokenizePathSegments(filePath)) {
        if (input.terms.includes(tok)) lexicalScore += 0.6;
      }
      if (lexicalScore > 0 || input.queryVecNorm) {
        overlayChunks.push({ chunk, score: lexicalScore, ...(symHit ? { sym: symHit } : {}) });
      }
    }
  }

  if (overlayChunks.length === 0) return;

  if (input.queryVecNorm && input.embeddingProvider) {
    try {
      const toEmbed = overlayChunks.slice(0, 16);
      const vecs = await input.embeddingProvider.embed(
        toEmbed.map((o) => `${o.chunk.filePath}\n${o.chunk.content}`),
        "document",
      );
      for (let i = 0; i < toEmbed.length; i += 1) {
        const vec = vecs[i];
        if (!vec || vec.length !== input.queryVecNorm.length) continue;
        const q = quantizeVector(vec);
        const cos = scoreInt8Cosine(input.queryVecNorm, q.scale, q.int8);
        if (cos > 0.15) toEmbed[i]!.score += cos * 2.5;
      }
    } catch {
      // 向量计算失败不影响实时词法匹配
    }
  }

  overlayChunks.sort((a, b) => b.score - a.score);
  for (let i = 0; i < overlayChunks.length; i += 1) {
    const item = overlayChunks[i]!;
    if (item.score <= 0) continue;
    input.bump(
      item.chunk,
      WEIGHT_FTS_BM25 / (RRF_K + i + 1) + Math.min(0.15, item.score * 0.015),
      "dirty_overlay",
      item.sym,
      true,
    );
  }
}

function fallbackFocusResult(
  store: ContextSqliteStore,
  workspacePath: string,
  focusFiles: readonly string[] | undefined,
  limit: number,
): ContextQueryResult {
  const relFocus = (focusFiles ?? [])
    .map((f) => toWorkspaceRelative(workspacePath, f))
    .filter((f): f is string => Boolean(f));
  if (relFocus.length === 0) {
    return { items: [], total: 0, usedVectors: false };
  }
  const chunks = loadFirstChunksForFiles(store, relFocus.slice(0, limit));
  return {
    items: chunks.map((chunk) => ({
      filePath: chunk.filePath,
      ...(chunk.symbolName ? { symbolName: chunk.symbolName } : {}),
      startLine: chunk.startLine,
      endLine: Math.min(chunk.endLine, chunk.startLine + MAX_SNIPPET_LINES - 1),
      ...(chunk.signature ? { signature: chunk.signature } : {}),
      snippet: clampSnippet(chunk.content),
      score: 1,
      matchReasons: ["focus_proximity"],
    })),
    total: chunks.length,
    usedVectors: false,
  };
}

function buildProximity(workspacePath: string, focusFiles: readonly string[]): Map<string, number> {
  const proximity = new Map<string, number>();
  const bump = (key: string, weight: number): void => {
    const current = proximity.get(key);
    if (current === undefined || current < weight) proximity.set(key, weight);
  };
  for (const focusFile of focusFiles) {
    const rel = toWorkspaceRelative(workspacePath, focusFile);
    if (!rel) continue;
    bump(rel, 6);
    let dir = dirnamePosix(rel);
    let weight = 3;
    while (dir !== "." && dir.length > 0) {
      bump(dir, weight);
      dir = dirnamePosix(dir);
      weight = Math.max(0.75, weight * 0.6);
    }
  }
  return proximity;
}

function lookupProximity(proximity: ReadonlyMap<string, number>, filePath: string): number {
  const exact = proximity.get(filePath);
  if (exact !== undefined) return exact;
  let dir = dirnamePosix(filePath);
  while (dir !== "." && dir.length > 0) {
    const dirWeight = proximity.get(dir);
    if (dirWeight !== undefined) return dirWeight;
    dir = dirnamePosix(dir);
  }
  return 0;
}

export function normalizeOverlayKey(
  workspacePath: string,
  overlay: ContextDirtyFileOverlay,
): string | null {
  return toWorkspaceRelative(workspacePath, overlay.filePath);
}

function selectRerankPool(
  sorted: readonly CandidateAccumulator[],
  poolSize: number,
): CandidateAccumulator[] {
  const pool: CandidateAccumulator[] = [];
  const perFile = new Map<string, number>();
  const perFileRanges = new Map<string, Array<[number, number]>>();
  for (const acc of sorted) {
    if (pool.length >= poolSize) break;
    const fp = acc.chunk.filePath;
    const count = perFile.get(fp) ?? 0;
    if (count >= RERANK_POOL_PER_FILE) continue;
    const ranges = perFileRanges.get(fp) ?? [];
    if (ranges.some(([s, e]) => acc.chunk.startLine <= e && acc.chunk.endLine >= s)) continue;
    ranges.push([acc.chunk.startLine, acc.chunk.endLine]);
    perFileRanges.set(fp, ranges);
    perFile.set(fp, count + 1);
    pool.push(acc);
  }
  return pool;
}

function formatRerankDocument(
  acc: CandidateAccumulator,
  fileSummaries: ReadonlyMap<string, string>,
): string {
  const symName = acc.chunk.symbolName ?? acc.matchedSymbol?.name;
  const sig = acc.chunk.signature ?? acc.matchedSymbol?.signature;
  const summaryRaw = fileSummaries.get(acc.chunk.filePath);
  const summaryLine = summaryRaw
    ?.split(/\r?\n/u)
    .find((line) => line.trim() && !line.startsWith("File:"));
  const header = [
    `File: ${acc.chunk.filePath}:${acc.chunk.startLine}-${acc.chunk.endLine}`,
    symName ? `Symbol: ${symName}${sig ? ` — ${sig.slice(0, 140)}` : ""}` : null,
    summaryLine ? `File Context: ${summaryLine.slice(0, 160)}` : null,
  ]
    .filter((line): line is string => Boolean(line))
    .join("\n");
  const body =
    acc.chunk.content.length > RERANK_DOC_MAX_CHARS
      ? `${acc.chunk.content.slice(0, RERANK_DOC_MAX_CHARS)}\n...`
      : acc.chunk.content;
  return `${header}\n${body}`;
}

function applyRerankScores(
  pool: readonly CandidateAccumulator[],
  allSorted: readonly CandidateAccumulator[],
  hits: readonly { index: number; score: number }[],
): boolean {
  if (hits.length === 0) return false;
  let minRerank = Number.POSITIVE_INFINITY;
  let maxRerank = Number.NEGATIVE_INFINITY;
  for (const h of hits) {
    if (h.score < minRerank) minRerank = h.score;
    if (h.score > maxRerank) maxRerank = h.score;
  }
  const rerankSpan = maxRerank - minRerank;
  const maxRrf = Math.max(1e-6, allSorted[0]?.score ?? 1);
  const rerankedSet = new Set<CandidateAccumulator>();

  for (const hit of hits) {
    const acc = pool[hit.index];
    if (!acc) continue;
    rerankedSet.add(acc);
    const normRerank = rerankSpan > 1e-9 ? (hit.score - minRerank) / rerankSpan : 1;
    const normRrf = Math.min(1, acc.score / maxRrf);
    acc.score = 0.72 * normRerank + 0.28 * normRrf + (acc.isDirtyOverlay ? 0.08 : 0) + 0.2;
    acc.reasons.add("rerank");
  }
  if (rerankedSet.size === 0) return false;

  // 未进入 Cross-Encoder 结果的尾部候选缩放到 [0, 0.2)，保证被精排命中的窗口稳居最前。
  for (const acc of allSorted) {
    if (!rerankedSet.has(acc)) {
      acc.score = Math.min(0.19, (acc.score / maxRrf) * 0.19);
    }
  }
  return true;
}

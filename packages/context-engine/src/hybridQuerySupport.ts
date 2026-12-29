import type {
  ContextDirtyFileOverlay,
  ContextEngineLogger,
  ContextQueryInput,
  ContextQueryMatchReason,
  ContextQueryResult,
  ContextSymbol,
} from "./contract.js";
import { buildFileChunks } from "./chunker.js";
import { chunkEmbeddingText, packEmbeddingBatches } from "./embeddingClient.js";
import { extractSymbols } from "./extract/index.js";
import { detectFileKind } from "./languages.js";
import { dirnamePosix, toWorkspaceRelative } from "./paths.js";
import { quantizeVector, scoreInt8Cosine } from "./quantizedVectors.js";
import { clampSnippet, MAX_SNIPPET_LINES } from "./snippet.js";
import type { ContextSqliteStore, StoredChunkRow } from "./sqliteStore.js";
import {
  findCochangeNeighbors,
  findFileGraphNeighbors,
  loadFirstChunksForFiles,
} from "./sqliteQueries.js";
import {
  buildChunkFtsSearchText,
  normalizeIdentifier,
  tokenizePathSegments,
} from "./tokenizer.js";
import { withSyntaxTree } from "./treeSitter.js";

// hybridQuery 的评分、图邻域与脏覆盖辅助实现；拆分只为控制单文件体积，行为与原实现一致。

export const MAX_LIMIT = 50;
export const RRF_K = 60;

export const WEIGHT_SYMBOL_EXACT = 3.2;
export const WEIGHT_FTS_BM25 = 2.1;
export const WEIGHT_TRIGRAM = 1.75;
export const WEIGHT_SEMANTIC_VECTOR = 2.6;
export const WEIGHT_FILE_SUMMARY = 1.8;
const WEIGHT_GRAPH_NEIGHBOR = 0.95;
const WEIGHT_COCHANGE = 1.9;
const WEIGHT_DIRTY_OVERLAY = 1.15;

const RERANK_DOC_MAX_CHARS = 1_500;
const OVERLAY_EMBED_LIMIT = 16;

export interface CandidateAccumulator {
  chunk: StoredChunkRow;
  score: number;
  reasons: Set<ContextQueryMatchReason>;
  matchedSymbol?: ContextSymbol;
  isDirtyOverlay: boolean;
}

export type CandidateMap = Map<string, CandidateAccumulator>;

export function bump(
  candidates: CandidateMap,
  chunk: StoredChunkRow,
  deltaScore: number,
  reason: ContextQueryMatchReason,
  matchedSymbol?: ContextSymbol,
): CandidateAccumulator {
  const entry: CandidateAccumulator = candidates.get(chunk.id) ?? {
    chunk, score: 0, reasons: new Set(), isDirtyOverlay: reason === "dirty_overlay",
    ...(matchedSymbol ? { matchedSymbol } : {}),
  };
  // 同一召回路只给同一切片投一次票；不同路的证据和分数仍按 RRF 融合。
  if (!entry.reasons.has(reason)) entry.score += deltaScore;
  entry.reasons.add(reason);
  candidates.set(chunk.id, entry);
  return entry;
}

// ---------- 路径 6：图邻域、Git 共变与焦点融合 ----------
export function addNeighborhood(
  store: ContextSqliteStore,
  candidates: CandidateMap,
  overlayByPath: ReadonlyMap<string, string>,
  proximity: ReadonlyMap<string, number>,
): void {
  if (!candidates.size || !store.db.isOpen) return;
  // 窗口按文件而非切片计数，否则一个长文件的前五个切片会占满所有种子名额。
  const files = new Set([...candidates.values()].sort(compareRrf).map((acc) => acc.chunk.filePath));
  const seeds = [...files].slice(0, 5);
  const graph = findFileGraphNeighbors(store, seeds, 60);
  const neighbors = new Set<string>();
  const cochange = findCochangeNeighbors(store, seeds, 30);
  const weights = new Map<string, number>();
  for (const seed of seeds) {
    for (const path of graph.get(seed) ?? []) {
      if (!overlayByPath.has(path)) neighbors.add(path);
    }
    for (const { filePath, weight } of cochange.get(seed) ?? []) {
      if (!overlayByPath.has(filePath) && weight > (weights.get(filePath) ?? 0)) {
        weights.set(filePath, weight);
      }
    }
  }
  const missing = [...neighbors].filter((path) => !files.has(path)).slice(0, 12);
  for (const chunk of loadFirstChunksForFiles(store, missing)) {
    files.add(chunk.filePath);
    bump(candidates, chunk, WEIGHT_GRAPH_NEIGHBOR / (RRF_K + 20), "call_graph");
  }
  const partners = [...weights.entries()]
    .filter(([path]) => !files.has(path))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([path]) => path);
  for (const chunk of loadFirstChunksForFiles(store, partners)) {
    const weight = weights.get(chunk.filePath)!;
    bump(candidates, chunk, (WEIGHT_COCHANGE / (RRF_K + 10)) * Math.min(1.6, 0.8 + weight * 0.3), "cochange");
  }
  for (const acc of candidates.values()) {
    const fp = acc.chunk.filePath;
    // 新引入的邻居已经拿过本路分数，只给其他路召回的候选追加证据。
    if (neighbors.has(fp) && !acc.reasons.has("call_graph")) {
      acc.score += WEIGHT_GRAPH_NEIGHBOR / (RRF_K + 35);
      acc.reasons.add("import_graph");
    }
    const weight = weights.get(fp);
    if (weight !== undefined && !acc.reasons.has("cochange")) {
      acc.score += (WEIGHT_COCHANGE / (RRF_K + 12)) * Math.min(1.6, 0.8 + weight * 0.3);
      acc.reasons.add("cochange");
    }
    const prox = lookupProximity(proximity, fp);
    if (prox > 0) {
      acc.score += prox * 0.015;
      acc.reasons.add("focus_proximity");
    }
    if (acc.isDirtyOverlay) acc.score += WEIGHT_DIRTY_OVERLAY * 0.025;
  }
}

export function compareRrf(a: CandidateAccumulator, b: CandidateAccumulator): number {
  if (b.score !== a.score) return b.score - a.score;
  if (a.chunk.filePath !== b.chunk.filePath) return a.chunk.filePath < b.chunk.filePath ? -1 : 1;
  return a.chunk.startLine - b.chunk.startLine;
}

interface OverlayChunk {
  chunk: StoredChunkRow;
  score: number;
  sym?: ContextSymbol;
  semantic?: boolean;
}

async function collectOverlayChunks(input: {
  overlayByPath: ReadonlyMap<string, string>;
  terms: readonly string[];
  exactTokens: ReadonlySet<string>;
  normalizedQuery: string;
  trigramProbes: readonly string[];
  queryVecNorm: Float32Array | null;
  logger: ContextEngineLogger;
}): Promise<OverlayChunk[]> {
  const overlayChunks: OverlayChunk[] = [];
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
        if (sym.startLine < chunk.startLine || sym.startLine > chunk.endLine) continue;
        const norm = normalizeIdentifier(sym.name);
        if (norm && (norm === input.normalizedQuery || input.exactTokens.has(norm))) {
          // 与磁盘切片相同，合并块内多条声明不重复累加符号分。
          lexicalScore += 3;
          symHit = sym;
          break;
        }
      }
      for (const tok of tokenizePathSegments(filePath)) {
        if (input.terms.includes(tok)) lexicalScore += 0.6;
      }
      // 零词法分且已超出向量窗口的块不会命中，不能把整份草稿留下来参与排序。
      if (lexicalScore > 0 || (input.queryVecNorm && overlayChunks.length < OVERLAY_EMBED_LIMIT)) {
        overlayChunks.push({ chunk, score: lexicalScore, ...(symHit ? { sym: symHit } : {}) });
      }
    }
  }
  return overlayChunks;
}

export async function scoreDirtyOverlays(input: {
  overlayByPath: ReadonlyMap<string, string>;
  terms: readonly string[];
  exactTokens: ReadonlySet<string>;
  normalizedQuery: string;
  trigramProbes: readonly string[];
  queryVecNorm: Float32Array | null;
  embedDocuments: (texts: string[]) => Promise<Float32Array[] | null>;
  logger: ContextEngineLogger;
  lexical: CandidateMap;
  semantic: CandidateMap | undefined;
}): Promise<void> {
  const overlayChunks = await collectOverlayChunks(input);
  if (overlayChunks.length === 0) return;

  const merge = (candidates: CandidateMap) => {
    const ranked = [...overlayChunks].sort((a, b) => b.score - a.score);
    for (const [i, item] of ranked.entries()) {
      if (item.score <= 0) break;
      const score = WEIGHT_FTS_BM25 / (RRF_K + i + 1) + Math.min(0.15, item.score * 0.015);
      const candidate = bump(candidates, item.chunk, score, "dirty_overlay", item.sym);
      if (item.semantic) candidate.reasons.add("semantic_vector");
    }
    return ranked;
  };
  // 两种排名复用同一次解析；先收下词法得分，不能让后续语义加分污染取消时的回退。
  const ranked = merge(input.lexical);
  if (input.queryVecNorm && input.semantic) {
    // 按词法排名分配有限的嵌入名额，再由零分块补齐，避免首份长草稿挤掉后面的精确命中。
    const batches = packEmbeddingBatches(
      ranked.slice(0, OVERLAY_EMBED_LIMIT),
      ({ chunk }) => chunkEmbeddingText(chunk.filePath, chunk.content),
      OVERLAY_EMBED_LIMIT,
    );
    for (const batch of batches) {
      const vectors = await input.embedDocuments(batch.map(({ text }) => text));
      if (!vectors) break;
      for (const [i, vec] of vectors.entries()) {
        const q = quantizeVector(vec);
        const cos = scoreInt8Cosine(input.queryVecNorm, q.scale, q.int8);
        if (cos > 0.15) {
          batch[i]!.item.score += cos * 2.5;
          batch[i]!.item.semantic = true;
        }
      }
    }
    merge(input.semantic);
  }
}

export function fallbackFocusResult(
  store: ContextSqliteStore,
  input: ContextQueryInput,
  overlayByPath: ReadonlyMap<string, string>,
  limit: number,
): ContextQueryResult {
  // 缺文件或已清空的草稿不占展示名额。分批取回，不能为填满窗口把全量焦点路径绑定到一次 SQL。
  const seen = new Set<string>();
  const focus: string[] = [];
  const chunks: StoredChunkRow[] = [];
  const appendPage = () => {
    const rows = loadFirstChunksForFiles(store, focus.filter((path) => !overlayByPath.has(path)));
    const disk = new Map(rows.map((chunk) => [chunk.filePath, chunk]));
    for (const filePath of focus) {
      const source = overlayByPath.get(filePath);
      const chunk = source === undefined ? disk.get(filePath)
        : buildFileChunks({ filePath, language: null, root: null, source, symbols: [] })[0];
      if (chunk) chunks.push(chunk);
      if (chunks.length === limit) break;
    }
    focus.length = 0;
  };
  for (const file of input.focusFiles ?? []) {
    const path = toWorkspaceRelative(input.workspacePath, file);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    focus.push(path);
    if (focus.length === MAX_LIMIT) appendPage();
    if (chunks.length === limit) break;
  }
  if (focus.length) appendPage();
  return {
    items: chunks.map((chunk) => ({
      filePath: chunk.filePath,
      ...(chunk.symbolName ? { symbolName: chunk.symbolName } : {}),
      startLine: chunk.startLine,
      endLine: Math.min(chunk.endLine, chunk.startLine + MAX_SNIPPET_LINES - 1),
      ...(chunk.signature ? { signature: chunk.signature } : {}),
      snippet: clampSnippet(chunk.content),
      score: 1,
      matchReasons: overlayByPath.has(chunk.filePath) ? ["focus_proximity", "dirty_overlay"] : ["focus_proximity"],
      ...(overlayByPath.has(chunk.filePath) ? { isDirtyOverlay: true } : {}),
    })),
    total: chunks.length,
    usedVectors: false,
  };
}

export function buildProximity(workspacePath: string, focusFiles: readonly string[]): Map<string, number> {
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

// 精排池和最终展示沿用各自的窗口，闭区间重叠判定必须一致，且按排名补齐剩余名额。
export function selectCandidates(
  sorted: readonly CandidateAccumulator[],
  poolSize: number,
  perFileLimit: number,
): CandidateAccumulator[] {
  const pool: CandidateAccumulator[] = [];
  const perFileRanges = new Map<string, Array<[number, number]>>();
  for (const acc of sorted) {
    if (pool.length >= poolSize) break;
    const fp = acc.chunk.filePath;
    const ranges = perFileRanges.get(fp) ?? [];
    if (ranges.length >= perFileLimit) continue;
    if (ranges.some(([s, e]) => acc.chunk.startLine <= e && acc.chunk.endLine >= s)) continue;
    ranges.push([acc.chunk.startLine, acc.chunk.endLine]);
    perFileRanges.set(fp, ranges);
    pool.push(acc);
  }
  return pool;
}

// cAST 会合并相邻声明；精排和最终输出都使用实际命中的符号，不能混用主符号的名称与另一条签名。
export function candidateSymbolName(acc: CandidateAccumulator): string | undefined {
  const symbol = acc.matchedSymbol;
  if (!symbol) return acc.chunk.symbolName;
  return symbol.containerName ? `${symbol.containerName}.${symbol.name}` : symbol.name;
}

export function formatRerankDocument(
  acc: CandidateAccumulator,
  fileSummaries: ReadonlyMap<string, string>,
): string {
  const symName = candidateSymbolName(acc);
  const sig = acc.matchedSymbol?.signature ?? acc.chunk.signature;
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

export function applyRerankScores(
  pool: readonly CandidateAccumulator[],
  allSorted: readonly CandidateAccumulator[],
  hits: readonly { index: number; score: number }[],
): boolean {
  const scores = hits.map((hit) => hit.score);
  const minRerank = Math.min(...scores);
  const rerankSpan = Math.max(...scores) - minRerank;
  if (!Number.isFinite(rerankSpan)) return false;
  const maxRrf = Math.max(1e-6, allSorted[0]?.score ?? 1);

  for (const hit of hits) {
    const acc = pool[hit.index]!;
    const normRerank = rerankSpan > 1e-9 ? (hit.score - minRerank) / rerankSpan : 1;
    const normRrf = Math.min(1, acc.score / maxRrf);
    acc.score = 0.72 * normRerank + 0.28 * normRrf + (acc.isDirtyOverlay ? 0.08 : 0) + 0.2;
    acc.reasons.add("rerank");
  }
  // 未进入 Cross-Encoder 结果的尾部候选缩放到 [0, 0.2)，保证被精排命中的窗口稳居最前。
  for (const acc of allSorted) {
    if (!acc.reasons.has("rerank")) {
      acc.score = Math.min(0.19, (acc.score / maxRrf) * 0.19);
    }
  }
  return true;
}

import type {
  ContextEmbeddingProvider,
  ContextEngineLogger,
  ContextQueryInput,
  ContextQueryItem,
  ContextQueryResult,
  ContextRerankHit,
  ContextRerankProvider,
} from "./contract.js";
import { snapshotEmbeddingBatch, withModelTimeout } from "./embeddingClient.js";
import { executeExactQuery } from "./exactQuery.js";
import { toWorkspaceRelative } from "./paths.js";
import { normalizeL2, searchQuantizedVectorsAsync } from "./quantizedVectors.js";
import { expandQuery } from "./queryExpansion.js";
import { selectRerankHits } from "./rerankClient.js";
import {
  clampSnippet,
  isContextSymbolKind,
  MAX_ITEMS_PER_FILE,
  MAX_SNIPPET_LINES,
} from "./snippet.js";
import type { ContextSqliteStore } from "./sqliteStore.js";
import {
  captureVectorSnapshot,
  findChunksForRange,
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
import { buildFtsOrMatchQuery, extractTrigramProbes, normalizeIdentifier } from "./tokenizer.js";
import {
  MAX_LIMIT,
  RRF_K,
  WEIGHT_FILE_SUMMARY,
  WEIGHT_FTS_BM25,
  WEIGHT_SEMANTIC_VECTOR,
  WEIGHT_SYMBOL_EXACT,
  WEIGHT_TRIGRAM,
  addNeighborhood,
  applyRerankScores,
  buildProximity,
  bump,
  candidateSymbolName,
  compareRrf,
  fallbackFocusResult,
  formatRerankDocument,
  scoreDirtyOverlays,
  selectCandidates,
  type CandidateMap,
} from "./hybridQuerySupport.js";

export { normalizeOverlayKey } from "./hybridQuerySupport.js";

/**
 * 四路混合检索引擎：
 * 1. 精确符号名与路径匹配（Exact Symbol / Path）
 * 2. FTS5 `unicode61` 全文 BM25（无 48 词上限、含 CJK 双语）
 * 3. FTS5 `trigram` 精确子串与报错字面量召回
 * 4. 可选量化语义向量（1-bit Hamming 粗排 + Int8 精排）
 * 再通过 RRF（Reciprocal Rank Fusion）+ 1~2 跳调用/导入图邻域扩展 + 焦点文件加权融合排序，
 * 并支持 `dirtyOverlays` 实时内存覆盖未保存修改。
 */

const DEFAULT_LIMIT = 12;

// 交互查询的 embedding、脏文件向量和精排共享预算，不能累加后台批处理的长超时。
const QUERY_MODEL_BUDGET_MS = 1_500;
const RERANK_POOL_PER_FILE = 5;
const TRIGRAM_CANDIDATE_LIMIT = 90;

export interface HybridQueryOptions {
  /** 引擎本地的取消信号，不进入跨进程查询 DTO。 */
  signal?: AbortSignal;
  embeddingProvider?: ContextEmbeddingProvider | null;
  rerankProvider?: ContextRerankProvider | null;
  logger: ContextEngineLogger;
  /**
   * 索引是否就绪（v3 literal/regex 用）。
   *
   * 未就绪时索引里可能是半成品，"没命中" 不可信——literal/regex 直接走有界扫盘。
   * 缺省时由精确查询复核库内完成凭据，兼容独立调用 hybridQuery 的场景。
   */
  indexReady?: boolean;
  /** 仅精确查询复核：已接收变更但尚未写入 SQLite 时，旧完成代仍会显示就绪。 */
  isIndexCurrent?: () => boolean;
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
  // 非数字经 Math.floor 转成 NaN 后，所有 >= limit 的截断都会失效，跨进程输入也要守住窗口。
  const requested = typeof input.limit === "number" && !Number.isNaN(input.limit) ? input.limit : DEFAULT_LIMIT;
  const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(requested)));
  const mode = input.mode ?? "hybrid";
  const exact = mode === "literal" || mode === "regex";
  if (exact) options.signal?.throwIfAborted();
  // 精确匹配的前后空白、换行本身就是查询的一部分，不能按混合检索关键词裁掉。
  const rawQuery = exact ? input.query : input.query.trim();

  // 空查询的焦点回退也要尊重覆盖，尤其不能返回已经被清空的磁盘旧内容。
  const overlayByPath = new Map<string, string>();
  for (const overlay of input.dirtyOverlays ?? []) {
    const rel = toWorkspaceRelative(input.workspacePath, overlay.filePath);
    if (rel && typeof overlay.content === "string") {
      overlayByPath.set(rel, overlay.content);
    }
  }

  // 空精确查询也不能用焦点文件冒充命中。只传本次读取的令牌，不让它进入跨进程 DTO。
  if (exact) {
    return executeExactQuery({
      store,
      queryInput: input,
      mode,
      rawQuery,
      limit,
      overlayByPath,
      deps: {
        logger: options.logger,
        signal: options.signal,
        indexReady: options.indexReady,
        isIndexCurrent: options.isIndexCurrent,
        maxScanFiles: options.maxScanFiles,
        maxFileBytes: options.maxFileBytes,
        extraIgnore: options.extraIgnore,
      },
    });
  }
  if (!rawQuery) return fallbackFocusResult(store, input, overlayByPath, limit);

  // 分词、召回和等待语法树都在交互请求内，不能在它们耗尽时间后再给模型一整轮预算。
  const deadline = performance.now() + QUERY_MODEL_BUDGET_MS;
  const inBudget = () => performance.now() < deadline;
  const expanded = expandQuery(rawQuery);
  const termTokens = expanded.terms.map((t) => t.token);
  const trigramProbes = extractTrigramProbes(rawQuery);
  const proximity = buildProximity(input.workspacePath, input.focusFiles ?? []);
  const { signal } = options;
  // signal 同时代表引擎运行代和配置代；它作废的是模型结果，不是已取得的词法与图证据。
  const active = () => store.db.isOpen && !signal?.aborted;
  const allowModels = options.indexReady !== false && mode !== "symbol" && active() && inBudget();
  const embeddingProvider = allowModels && (mode === "hybrid" || mode === "semantic")
    ? options.embeddingProvider : null;
  const rerankProvider = allowModels && !input.disableRerank ? options.rerankProvider : null;
  const modelKey = embeddingProvider?.modelKey;
  const dimensions = embeddingProvider?.dimensions;
  const rerankKey = rerankProvider?.modelKey;
  const rerankTopN = rerankProvider?.defaultTopN;
  // 普通增量不撤销查询信号。直接调用混合检索也必须复核完成代，不能因为没传 indexReady
  // 就允许精排使用 building 库；查询期间换代时，旧正文和新图不能拼成一次结果。
  const modelMarker = embeddingProvider || rerankProvider ? store.getIndexMarker() : null;
  const currentCode = () => {
    if (!modelMarker?.complete || !store.db.isOpen) return false;
    const marker = store.getIndexMarker();
    return marker.complete && marker.generation === modelMarker.generation &&
      marker.lastIndexedAt === modelMarker.lastIndexedAt;
  };
  const currentEmbedding = () => active() && options.embeddingProvider === embeddingProvider &&
    embeddingProvider?.modelKey === modelKey && embeddingProvider?.dimensions === dimensions;
  let snapshot =
    modelMarker?.complete && typeof modelKey === "string" && modelKey.trim() &&
    (dimensions === undefined || (Number.isSafeInteger(dimensions) && dimensions > 0)) && currentEmbedding()
      ? captureVectorSnapshot(store, modelKey)
      : null;
  const lexical: CandidateMap = new Map();

  // ---------- 路径 1：精确符号名 & 文件路径 ----------
  const symbolMatches = queryMatchingSymbols(store, [...expanded.exactTokens], termTokens, 80);
  for (const sym of symbolMatches) {
    if (overlayByPath.has(sym.filePath)) continue;
    // 长注释可能单独成块，按声明行取块，不能把只含注释的首块当作符号正文。
    const [targetChunk] = findChunksForRange(store, sym.filePath, sym.startLine, sym.startLine);
    if (!targetChunk || lexical.has(targetChunk.id)) continue;
    const normSym = normalizeIdentifier(sym.name);
    const exactMatch = normSym === expanded.normalized || expanded.exactTokens.has(normSym);
    const rrf = (exactMatch ? WEIGHT_SYMBOL_EXACT * 1.4 : WEIGHT_SYMBOL_EXACT) / (RRF_K + lexical.size + 1);
    const bonus = (exactMatch ? 0.08 : 0.03) + (sym.exported ? 0.01 : 0);
    bump(lexical, targetChunk, rrf + bonus, "symbol_exact", sym);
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
      bump(lexical, chunk, 1.4 / (RRF_K + rank + 1), "focus_proximity");
    }
  }

  // ---------- 路径 2/3：BM25 与 trigram 各自排名，按切片去重后只回表一次 ----------
  if (mode !== "symbol") {
    const matchExpr = buildFtsOrMatchQuery(termTokens);
    const fts = matchExpr ? queryFtsChunks(store, matchExpr, 120) : [];
    const bm25 = new Set(fts.map((hit) => hit.chunkId));
    const trigram = new Set<string>();
    for (const probe of trigramProbes) {
      for (const id of queryTrigramChunks(store, probe, 40)) {
        trigram.add(id);
        if (trigram.size === TRIGRAM_CANDIDATE_LIMIT) break;
      }
      if (trigram.size === TRIGRAM_CANDIDATE_LIMIT) break;
    }
    const chunks = loadChunksByIds(store, [...new Set([...bm25, ...trigram])]);
    const merge = (ids: Set<string>, weight: number, reason: "fts_bm25" | "trigram") => {
      let rank = 0;
      for (const id of ids) {
        const chunk = chunks.get(id);
        if (!chunk || overlayByPath.has(chunk.filePath)) continue;
        rank += 1;
        bump(lexical, chunk, weight / (RRF_K + rank), reason);
      }
    };
    merge(bm25, WEIGHT_FTS_BM25, "fts_bm25");
    merge(trigram, WEIGHT_TRIGRAM, "trigram");
  }

  // ---------- 路径 4：双粒度量化语义向量（切片 Int8 + 文件摘要 Int8 + RRF） ----------
  const requestModel = async <T>(request: (requestSignal: AbortSignal) => Promise<T>) => {
    const result = await withModelTimeout(deadline - performance.now(), signal, request);
    // 同步阻塞的自定义模型可能抢在已经到期的定时器前完成，不能让迟到结果越过共享预算。
    if (!inBudget()) throw new Error("Context query model budget exhausted");
    return result;
  };
  const currentSemantic = () => currentEmbedding() && snapshot?.() === true;
  const current = () => inBudget() && currentSemantic();
  let queryVecNorm: Float32Array | null = null;
  const embed = async (texts: string[], kind: "query" | "document") => {
    // 等待语法树解析时也可能换代；不要对过期候选再发起一批文档请求。
    if (!embeddingProvider || !current()) return null;
    const count = texts.length;
    let vectors: Float32Array[];
    try {
      const raw = await requestModel((s) => embeddingProvider.embed(texts, kind, s));
      if (!currentEmbedding()) return null;
      vectors = snapshotEmbeddingBatch(raw, count, queryVecNorm?.length ?? dimensions);
    } catch (error) {
      if (!signal?.aborted) options.logger.debug("context-engine: embedding skipped; using lexical/graph fusion", error);
      return null;
    }
    // 查询向量只依赖查询文本，还没读取任何文档向量。补算持续提交时，不能因为一次
    // 无关写入就让首批向量始终不可用。只在代码完成代和原词法候选仍一致时换一次读快照；
    // 从第一张向量表开始扫描后不再换代，草稿、图种子、精排都必须属于该快照。
    if (kind === "query" && modelKey && inBudget() && currentEmbedding() && !snapshot?.() && currentCode()) {
      const refreshed = captureVectorSnapshot(store, modelKey);
      if (!refreshed) return null;
      const rows = loadChunksByIds(store, [...lexical.keys()]);
      for (const [id, { chunk }] of lexical) {
        if (rows.get(id)?.contentHash !== chunk.contentHash) return null;
      }
      snapshot = refreshed;
    }
    // 校验也会消耗预算；版本读取放在模型 catch 之外，不能把 SQLite 异常吞成空批次。
    return current() ? vectors : null;
  };

  let semantic: CandidateMap | undefined;
  if (snapshot && modelKey) {
    const queryVec = (await embed([rawQuery], "query"))?.[0];
    if (queryVec && current()) {
      queryVecNorm = normalizeL2(queryVec);
      const vectorHits = await searchQuantizedVectorsAsync(
        queryVecNorm, loadVectorsForModel(store, modelKey), 90, current,
      );
      const fileHits = current() ? await searchQuantizedVectorsAsync(
        queryVecNorm, loadFileVectorsForModel(store, modelKey), 24, current,
      ) : [];
      if ((vectorHits.length || fileHits.length || overlayByPath.size) && current()) {
        // 保留纯词法候选，避免等待脏文件向量或精排时换模型后，旧分数、原因和图种子泄漏。
        semantic = new Map();
        for (const [id, acc] of lexical) semantic.set(id, { ...acc, reasons: new Set(acc.reasons) });
        const chunksMap = loadChunksByIds(store, vectorHits.map((hit) => hit.chunkId));
        for (const [rank, hit] of vectorHits.entries()) {
          const chunk = chunksMap.get(hit.chunkId);
          if (!chunk || overlayByPath.has(chunk.filePath)) continue;
          bump(semantic, chunk, WEIGHT_SEMANTIC_VECTOR / (RRF_K + rank + 1) + hit.score * 0.04,
            "semantic_vector");
        }
        if (fileHits.length > 0) {
          const fileHitMap = new Map(
            fileHits.map((hit, rank) => [hit.chunkId, { rank, score: hit.score }]),
          );
          // 先给已召回的切片补分，再引入仅靠文件摘要命中的文件；同一条摘要不能加两次。
          const existingFiles = new Set<string>();
          for (const acc of semantic.values()) {
            existingFiles.add(acc.chunk.filePath);
            const info = fileHitMap.get(acc.chunk.filePath);
            if (info) {
              acc.score += (WEIGHT_FILE_SUMMARY * 0.7) / (RRF_K + info.rank + 1);
              acc.reasons.add("file_summary");
            }
          }
          const missing = [...fileHitMap.keys()].filter(
            (fp) => !overlayByPath.has(fp) && !existingFiles.has(fp),
          );
          for (const chunk of loadFirstChunksForFiles(store, missing.slice(0, 12))) {
            const info = fileHitMap.get(chunk.filePath)!;
            bump(semantic, chunk, WEIGHT_FILE_SUMMARY / (RRF_K + info.rank + 1) + info.score * 0.03,
              "file_summary");
          }
        }
      }
    }
  }

  // ---------- 路径 5：实时未保存 Dirty Overlays 即时切片与打分 ----------
  // 回表也会消耗预算。一旦该路按时完成，之后精排超时只丢精排，不能撤掉有效的向量分。
  if (semantic && !current()) semantic = undefined;
  if (overlayByPath.size > 0) {
    await scoreDirtyOverlays({
      overlayByPath,
      terms: termTokens,
      exactTokens: expanded.exactTokens,
      normalizedQuery: expanded.normalized,
      trigramProbes,
      queryVecNorm: semantic ? queryVecNorm : null,
      embedDocuments: (texts) => embed(texts, "document"),
      logger: options.logger,
      lexical,
      semantic,
    });
    if (semantic && !currentSemantic()) semantic = undefined;
  }

  // 维度不符、全被草稿覆盖或零命中时，精排只依赖词法结果；后续向量补写不能撤销这次精排。
  if (semantic && ![...semantic.values()].some(({ reasons }) =>
    reasons.has("semantic_vector") || reasons.has("file_summary"))) {
    semantic = undefined;
  }
  const rank = (candidates: CandidateMap) => {
    addNeighborhood(store, candidates, overlayByPath, proximity);
    return [...candidates.values()].sort(compareRrf);
  };
  let sorted = rank(semantic ?? lexical);

  // ---------- 路径 7：Cross-Encoder 交叉精排（如 /v1/rerank + bge-rr-v2-m3） ----------
  let usedRerank = false;
  const currentRerank = () => active() && options.rerankProvider === rerankProvider &&
    rerankProvider?.modelKey === rerankKey && Object.is(rerankProvider?.defaultTopN, rerankTopN) &&
    (!semantic || currentSemantic()) && currentCode();
  if (
    rerankProvider && typeof rerankKey === "string" && rerankKey.trim() &&
    sorted.length > 1 && inBudget() && currentRerank()
  ) {
    const poolSize = Math.min(36, Math.max(limit * 3, 24));
    const rerankPool = selectCandidates(sorted, poolSize, RERANK_POOL_PER_FILE);
    if (rerankPool.length > 1) {
      // 覆盖正文时不能把旧磁盘摘要拼回精排文档。
      const paths = [...new Set(rerankPool.filter((acc) => !acc.isDirtyOverlay).map((acc) => acc.chunk.filePath))];
      const fileSummaries = loadFileSummariesMap(store, paths);
      const docs = rerankPool.map((acc) => formatRerankDocument(acc, fileSummaries));
      // 精排能独立于向量运行。文件增强不改代码完成代，只核对本次精排用到的摘要，
      // 不能接受旧摘要的迟到分数，也不能让无关文件的后台补写撤销有效的词法精排。
      const currentSummaries = () => {
        if (semantic || !paths.length) return true;
        const latest = loadFileSummariesMap(store, paths);
        return paths.every((path) => latest.get(path) === fileSummaries.get(path));
      };
      let selected: ContextRerankHit[] = [];
      try {
        // 显式 Top N 是精排返回窗口，只有未配置时才按展示数量自适应，两者都不能超出实际候选。
        const topN = Math.floor(rerankTopN ?? 0);
        const requestedTopN = Math.min(rerankPool.length, Number.isFinite(topN) && topN > 0 ? topN : limit * 2);
        const hits = await requestModel((s) => rerankProvider.rerank(rawQuery, docs, requestedTopN, s));
        // 先验结构再判断是否为空。缺字段、伪数组或重复下标是模型异常，不是正常零命中。
        selected = selectRerankHits(hits, rerankPool.length, requestedTopN);
      } catch (error) {
        if (!signal?.aborted) options.logger.debug("context-engine: cross-encoder rerank skipped; keeping RRF rank", error);
      }
      // 读完成代失败要向上抛出，不能被误判成精排离线。空结果与失效批次都不改动 RRF 分数。
      if (selected.length && currentRerank() && currentSummaries() && inBudget()) {
        usedRerank = applyRerankScores(rerankPool, sorted, selected);
        // 只在整批生效后稳定重排，分数相同的尾部沿用原 RRF 顺序，而非候选插入顺序。
        if (usedRerank) sorted.sort((a, b) => b.score - a.score);
      }
    }
  }

  // 代码完成代变了，原词法候选也可能已经被删除或复用行号。只重取一次本地证据，
  // 不重发模型请求；这个入口没有 provider，因而不再捕获模型完成代或递归重试。
  if (modelMarker?.complete && store.db.isOpen && !currentCode()) {
    return executeHybridQuery(store, input, { ...options, embeddingProvider: null, rerankProvider: null });
  }
  // 仅模型或向量换代时旧分数已经影响图种子和精排池，不能只清标记。
  if (semantic && !currentSemantic()) {
    semantic = undefined;
    sorted = rank(lexical);
    usedRerank = false;
  }
  const finalItems: ContextQueryItem[] = [];
  for (const acc of selectCandidates(sorted, limit, MAX_ITEMS_PER_FILE)) {
    const symbolName = candidateSymbolName(acc);
    const kind = acc.matchedSymbol?.kind ?? (isContextSymbolKind(acc.chunk.kind) ? acc.chunk.kind : undefined);
    const signature = acc.matchedSymbol?.signature ?? acc.chunk.signature;
    finalItems.push({
      filePath: acc.chunk.filePath,
      ...(symbolName ? { symbolName } : {}),
      ...(kind ? { kind } : {}),
      startLine: acc.chunk.startLine,
      endLine: Math.min(acc.chunk.endLine, acc.chunk.startLine + MAX_SNIPPET_LINES - 1),
      ...(signature ? { signature } : {}),
      snippet: clampSnippet(acc.chunk.content),
      score: Number(acc.score.toFixed(6)),
      matchReasons: [...acc.reasons],
      ...(acc.isDirtyOverlay ? { isDirtyOverlay: true } : {}),
    });
  }

  // 仅保留实际参与融合且仍有效的向量路，不以模型是否配置、请求是否成功来推断。
  const usedVectors = semantic !== undefined;
  const usedFileSummaries = usedVectors && sorted.some((acc) => acc.reasons.has("file_summary"));
  return {
    items: finalItems,
    total: sorted.length,
    usedVectors,
    ...(usedRerank ? { usedRerank: true } : {}),
    ...(usedFileSummaries ? { usedFileSummaries: true } : {}),
  };
}

import { join, resolve } from "node:path";
import type {
  ContextEmbeddingProvider,
  ContextEngine,
  ContextEngineLogger,
  ContextEngineOptions,
  ContextEngineRetrievalConfig,
  ContextFileSummaryEnricher,
  ContextIndexStatus,
  ContextLineageQueryInput,
  ContextLineageQueryResult,
  ContextQueryInput,
  ContextQueryResult,
  ContextRerankProvider,
  ContextTraceReferencesInput,
  ContextTraceReferencesResult,
  RepoMapInput,
  RepoMapResult,
} from "./contract.js";
import { yieldToEventLoop } from "./async.js";
import { commitFileWritesInBatches } from "./batchedWrites.js";
import { reconcileEdgeTargets } from "./edgeReconcile.js";
import { rebuildEdgesForSubset, rebuildWorkspaceEdges } from "./edgeGraph.js";
import type { ExtractedReferenceDraft } from "./extract/index.js";
import { ensureStructuralFileSummaries } from "./fileSummaryQueue.js";
import { runFullIndexPass, type FullIndexRunDeps } from "./fullIndexRun.js";
import { processWorkspaceFile } from "./fileProcessor.js";
import { executeHybridQuery } from "./hybridQuery.js";
import { resolveWorkspaceIndexKey } from "./indexRegistry.js";
import { detectFileKind } from "./languages.js";
import { createChangeFilter, WorkspaceIndexRuns, type ContextIndexLifecycle, type IndexBatch } from "./lifecycle.js";
import { LineageIndexer } from "./lineage/indexer.js";
import { toWorkspaceRelative } from "./paths.js";
import { buildRepoMapFromStore } from "./repoMap.js";
import { CONTEXT_BUILD_STATE_META_KEY, ContextSqliteStore, type UpsertFilePayload } from "./sqliteStore.js";
import { loadAllSymbolsGroupedByFile, readIndexRecoverySnapshot } from "./sqliteQueries.js";
import { buildContextStatusSnapshot, computeIndexBytes, countDegradedFiles } from "./statusSnapshot.js";
import { traceReferencesFromStore } from "./traceReferences.js";
import { processVectorQueue } from "./vectorQueue.js";

const DEFAULT_MAX_FILES = 20_000;
const DEFAULT_MAX_FILE_BYTES = 1_572_864; // 1.5 MiB
const DEFAULT_CONCURRENCY = 6;
const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const MAX_CONCURRENCY = 16;

const NOOP_LOGGER: ContextEngineLogger = {
  debug: () => undefined,
  warn: () => undefined,
};

type IndexMarker = ReturnType<ContextSqliteStore["getIndexMarker"]>;
type References = Map<string, ExtractedReferenceDraft[]>;
type EdgeChanges = Parameters<FullIndexRunDeps["rebuildEdges"]>[0];

class WorkspaceState extends WorkspaceIndexRuns {
  store?: ContextSqliteStore;
  indexBytes: number | null = null;
  /** 只在引擎 dispose 时终止只读查询；pause/cancel 的运行令牌不能杀掉暂停期间的 exact 读。 */
  private readonly disposalController = new AbortController();
  /** 取写锁前失败不会改磁盘；外部完成、撤销或更新诊断后，旧错误不得覆盖新快照。 */
  failure: { marker: IndexMarker; message: string } | null = null;
  vectors: {
    controller: AbortController;
    signal: AbortSignal;
    marker: IndexMarker;
    running: Promise<void>;
  } | null = null;

  constructor(readonly workspacePath: string) {
    super();
  }

  get disposalSignal(): AbortSignal {
    return this.disposalController.signal;
  }

  disposeReadSignal(): void {
    this.disposalController.abort();
  }
}

type LoadedWorkspace = WorkspaceState & { store: ContextSqliteStore };

function hasStore(state: WorkspaceState): state is LoadedWorkspace {
  return state.store !== undefined;
}

function sameCompletion(current: IndexMarker, previous: IndexMarker): boolean {
  return (
    current.complete && previous.complete && current.generation === previous.generation &&
    current.lastIndexedAt === previous.lastIndexedAt
  );
}

function sameMarker(current: IndexMarker, previous: IndexMarker): boolean {
  return current.complete === previous.complete && current.generation === previous.generation &&
    current.lastIndexedAt === previous.lastIndexedAt && current.lastError === previous.lastError;
}

function canAutoBuild(state: LoadedWorkspace, marker: IndexMarker): boolean {
  // 半库可能仍由另一个 Host 写入。不能用查询或 watcher 猜测它已崩溃；
  // 旧版 building 也可能没有代号，只有确实缺凭据的空库/旧库允许首查自动补建。
  return marker.complete || (marker.generation === null && marker.lastError === null &&
    state.store.getMeta(CONTEXT_BUILD_STATE_META_KEY) === null);
}

/** 在调用方的写事务内重读：读盘期间别的增量也可能只登记了失败，而没有更换代码代。 */
function updateFailedPaths(store: ContextSqliteStore, paths: readonly string[], failed: boolean): void {
  const { failedPaths: existing, legacyCount } = store.getFileFailures();
  // 未知路径不能拿新故障凑数，否则二者数量一旦相等，下次修复就会误清旧故障。
  if (legacyCount && failed) return;
  for (const path of paths) {
    if (failed) existing.add(path);
    else existing.delete(path);
  }
  store.setMeta("failed_file_paths", JSON.stringify([...existing]));
  store.setMeta("failed_file_count", String(Math.max(legacyCount, existing.size)));
}

function generationChanged(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "index_generation_changed";
}

/**
 * 工作区运行代只管本实例的准入与中断；完成代由 SQLite 事务签发，不能互相替代。
 * 全量、增量共用一个写入队列；查询不等待它，向量、摘要与 Git 历史也不阻塞 ready。
 */
export class ContextIndexer implements ContextEngine, ContextIndexLifecycle {
  private readonly cacheDir: string | null;
  private readonly maxFiles: number;
  private readonly maxFileBytes: number;
  private readonly extraIgnore: readonly string[];
  private readonly concurrency: number;
  private readonly cacheTtlMs: number;
  private readonly logger: ContextEngineLogger;
  private readonly onDidUpdateStatus: ((workspacePath: string) => void) | undefined;
  private readonly states = new Map<string, WorkspaceState>();
  private readonly lineage: LineageIndexer;
  private embeddingProvider: ContextEmbeddingProvider | null;
  private rerankProvider: ContextRerankProvider | null;
  private readonly fileSummaryEnricher: ContextFileSummaryEnricher | null;
  private contextualSummariesEnabled: boolean;
  private vectorConfig = new AbortController();
  private rerankConfig = new AbortController();
  private readonly readers = new Set<Promise<void>>();
  private disposePromise: Promise<void> | null = null;

  constructor(options: ContextEngineOptions = {}, private readonly canWrite?: () => boolean) {
    this.cacheDir = options.cacheDir ? resolve(options.cacheDir) : null;
    this.maxFiles = Math.max(1, Math.floor(options.maxFiles ?? DEFAULT_MAX_FILES));
    this.maxFileBytes = Math.max(1024, Math.floor(options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES));
    this.extraIgnore = [...(options.ignore ?? [])];
    const requestedConcurrency = Math.floor(options.concurrency ?? DEFAULT_CONCURRENCY);
    this.concurrency = Math.min(MAX_CONCURRENCY, Math.max(1, requestedConcurrency));
    this.cacheTtlMs = Math.max(0, Math.floor(options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS));
    this.logger = options.logger ?? NOOP_LOGGER;
    this.onDidUpdateStatus = options.onDidUpdateStatus;
    this.embeddingProvider = options.embeddingProvider ?? null;
    this.rerankProvider = options.rerankProvider ?? null;
    this.fileSummaryEnricher = options.fileSummaryEnricher ?? null;
    this.contextualSummariesEnabled = options.contextualSummariesEnabled ?? true;
    // 历史任务只能借已有句柄。旧回调和状态读取都不允许通过 resolver 重建工作区目录。
    this.lineage = new LineageIndexer(options, (path) =>
      this.isCurrent() ? this.states.get(resolveWorkspaceIndexKey(path))?.store ?? null : null,
    );
  }

  /** 开关代由 Host/CLI 捕获；驻留句柄、未撤销的运行令牌都不能代替它。 */
  private isCurrent(signal?: AbortSignal): boolean {
    return !this.disposePromise && !signal?.aborted && (!this.canWrite || this.canWrite() === true);
  }

  queryContext(input: ContextQueryInput): Promise<ContextQueryResult> {
    const exact = input.mode === "literal" || input.mode === "regex";
    return this.read(input.workspacePath, (state, ready) => executeHybridQuery(state.store, input, {
      // 暂停/取消只撤销写入代；此时新发起的精确读取仍可扫盘，并且必须能在 dispose 时终止。
      signal: exact
        ? (state.suppressed ? state.disposalSignal : state.signal)
        : AbortSignal.any([state.signal, this.vectorConfig.signal, this.rerankConfig.signal]),
      // 半库只读已有词法/图数据，不能为了失去完成凭据的向量阻塞首查。
      embeddingProvider: ready ? this.embeddingProvider : null,
      rerankProvider: ready ? this.rerankProvider : null,
      logger: this.logger,
      // 已收变更但尚未落库时，旧完成凭据仍在；精确查询不得把旧结果（尤其零命中）当成事实。
      indexReady: ready && (!exact || (!state.running && !state.hasPending)),
      isIndexCurrent: exact ? () => !state.running && !state.hasPending : undefined,
      maxScanFiles: this.maxFiles,
      maxFileBytes: this.maxFileBytes,
      extraIgnore: this.extraIgnore,
    }));
  }

  getRepoSymbolMap(input: RepoMapInput, signal?: AbortSignal): Promise<RepoMapResult> {
    const requestSignal = combineSignals(input.signal, signal);
    return this.read(
      input.workspacePath,
      (_state, _ready, activeSignal) => buildRepoMapFromStore(
        _state.store,
        input,
        this.logger,
        activeSignal,
      ),
      "code",
      requestSignal,
    );
  }

  traceReferences(
    input: ContextTraceReferencesInput,
    signal?: AbortSignal,
  ): Promise<ContextTraceReferencesResult> {
    const requestSignal = combineSignals(input.signal, signal);
    return this.read(
      input.workspacePath,
      (_state, _ready, activeSignal) => traceReferencesFromStore(_state.store, input, activeSignal),
      "code",
      requestSignal,
    );
  }

  private async read<T>(
    workspacePath: string,
    query: (state: LoadedWorkspace, ready: boolean, signal: AbortSignal) => Promise<T>,
    source: "code" | "lineage" = "code",
    requestSignal?: AbortSignal,
  ): Promise<T> {
    requestSignal?.throwIfAborted();
    // CLI 可直接释放引擎；PageRank 等查询让出事件循环后还要回库，不能只排空写入者就关库。
    const reader = Promise.withResolvers<void>();
    this.readers.add(reader.promise);
    try {
      // Git 查询也必须归还句柄，但它不是代码首查，不能顺便启动全仓扫描。
      const state = this.ensureState(workspacePath);
      requestSignal?.throwIfAborted();
      // 完成凭据只属于本次读取，不能覆盖异步批次稍后用来交接补算的凭据。
      const marker = source === "code" ? this.readMarker(state) : null;
      if (marker) this.beforeQuery(state, marker);
      // beforeQuery 可能同步准入了新的全量并轮换运行令牌；查询必须绑定准入后的当前令牌。
      const activeSignal = requestSignal ? AbortSignal.any([state.signal, requestSignal]) : state.signal;
      return await query(state, marker?.complete === true, activeSignal);
    } finally {
      this.readers.delete(reader.promise);
      reader.resolve();
    }
  }

  /** 冷读只返回空快照或暂停意图；已有句柄则一次读取计数和完成凭据，不驱动任何队列。 */
  getStatus(workspacePath: string): ContextIndexStatus {
    const resolvedPath = resolve(workspacePath);
    const state = this.isCurrent() ? this.states.get(resolveWorkspaceIndexKey(resolvedPath)) : undefined;
    const stats = state?.store?.getStatusStats(this.embeddingProvider?.modelKey) ?? null;
    return buildContextStatusSnapshot({
      workspacePath,
      resolvedPath,
      state: state ? {
        workspacePath: state.workspacePath,
        ...(state.store ? { backend: state.store.dbPath === ":memory:" ? "memory" : "sqlite-v2" } : {}),
        // 等待外部完成代或失败后归还的通知都没有写入者，不能用待处理路径掩盖空闲或失败。
        building: !state.suppressed && state.running !== null,
        vectorBuilding: Boolean(stats && !state.suppressed && state.vectors && !state.vectors.signal.aborted &&
          sameCompletion(stats, state.vectors.marker)),
        lastError: stats && state.failure && sameMarker(stats, state.failure.marker) ? state.failure.message : null,
        paused: state.paused,
        indexBytes: state.indexBytes,
      } : null,
      stats,
      lineage: this.lineageStatus(state, stats?.lineageCommits),
      vectorEnabled: Boolean(this.embeddingProvider),
      rerankEnabled: Boolean(this.rerankProvider),
    });
  }

  getLineageStatus(workspacePath: string): { indexedCommits: number; indexing: boolean } {
    return this.lineageStatus(this.isCurrent() ? this.states.get(resolveWorkspaceIndexKey(workspacePath)) : undefined);
  }

  private lineageStatus(state?: WorkspaceState, committedCount?: number): { indexedCommits: number; indexing: boolean } {
    if (!state?.store) return { indexedCommits: 0, indexing: false };
    const status = this.lineage.getStatus(state.workspacePath, committedCount);
    return state.suppressed ? { ...status, indexing: false } : status;
  }

  queryLineage(input: ContextLineageQueryInput): Promise<ContextLineageQueryResult> {
    // 与代码查询共用借用和释放边界；不能把释放后拒绝的新查询伪装成 Git 历史为空。
    return this.read(input.workspacePath, (state) => this.lineage.queryLineage(
      { ...input, workspacePath: state.workspacePath },
      { signal: state.signal, allowRefresh: !state.suppressed },
    ), "lineage");
  }

  pause(workspacePath?: string): void {
    this.stop("paused", workspacePath);
  }

  cancel(workspacePath?: string): void {
    this.stop("cancelled", workspacePath);
  }

  private stop(mode: "paused" | "cancelled", workspacePath?: string): void {
    if (this.disposePromise) return;
    const targets = this.targets(workspacePath);
    for (const state of targets) state.stop(mode);
    for (const state of targets) this.notifyStatus(state.workspacePath);
  }

  resume(workspacePath?: string): void {
    if (!this.isCurrent()) return;
    for (const target of this.targets(workspacePath)) {
      // 正常增量也会短暂处于 building；重复继续只加入既有排空，不把它升级为全量。
      if (!target.suppressed && target.running) continue;
      const state = this.ensureState(target.workspacePath);
      const interrupted = state.suppressed;
      const marker = this.readMarker(state);
      state.allow();
      if (!marker.complete || (state.failure && !state.hasPending)) state.requestFull();
      // 代码已就绪时没有下一次全量替我们重启被暂停的 Git 任务；普通保存不打断它。
      if (interrupted && !state.fullPending) this.refreshLineage(state, state.signal);
      if (state.hasPending) this.startBackground(state);
      else this.scheduleVectorIndexing(state, marker);
      this.notifyStatus(state.workspacePath);
    }
  }

  async refresh(workspacePath: string): Promise<void> {
    if (!this.isCurrent()) return;
    const state = this.ensureState(workspacePath);
    state.allow();
    state.requestFull();
    // 即使旧批次尚未退出，返回的也是包含补跑在内的同一个排空承诺。
    await this.start(state);
  }

  async applyFileChanges(
    workspacePath: string,
    changedRelativePaths: readonly string[],
  ): Promise<void> {
    if (changedRelativePaths.length === 0 || !this.isCurrent()) return;
    const target = this.workspace(workspacePath);
    let accepted = false;
    for (const raw of changedRelativePaths) {
      // 工作区根不是文件，常规归一化会滤掉它；仅保留监听明确传入的点，不放宽其他路径校验。
      const rel = raw === "." ? raw : toWorkspaceRelative(target.workspacePath, raw);
      if (!rel) continue;
      target.enqueue(rel);
      accepted = true;
    }
    if (!accepted || target.suppressed || !target.hasPending || target.scanning) return;
    // 在途增量可能已把库置为 building。只有排空者能取下一批，后来者不据此另排首建。
    if (target.running) return target.running;
    const state = this.ensureState(workspacePath);
    // 首次通知先查磁盘完成代；冷状态的零值不代表空库，也不能让增量给半库补签。
    const marker = this.readMarker(state);
    if (!marker.complete) {
      if (!canAutoBuild(state, marker)) return;
      state.requestFull(false);
      this.startBackground(state, marker);
      return;
    }
    await this.start(state);
  }

  updateRetrievalConfig(config: ContextEngineRetrievalConfig): void {
    if (!this.isCurrent()) return;
    const previous = this.embeddingProvider;
    const previousRerank = this.rerankProvider;
    const contextual = this.contextualSummariesEnabled;
    if (config.embeddingProvider !== undefined) this.embeddingProvider = config.embeddingProvider;
    if (config.rerankProvider !== undefined) this.rerankProvider = config.rerankProvider;
    if (config.contextualSummariesEnabled !== undefined) {
      this.contextualSummariesEnabled = config.contextualSummariesEnabled;
    }
    // A → B → A 时 modelKey 又相同，只有同步撤销旧信号才能挡住第一个 A 的迟到结果。
    const vectorsChanged = previous !== this.embeddingProvider || contextual !== this.contextualSummariesEnabled;
    const rerankChanged = previousRerank !== this.rerankProvider;
    const oldVectors = this.vectorConfig;
    const oldRerank = this.rerankConfig;
    if (vectorsChanged) this.vectorConfig = new AbortController();
    if (rerankChanged) this.rerankConfig = new AbortController();
    if (vectorsChanged) oldVectors.abort();
    if (rerankChanged) oldRerank.abort();
    for (const state of this.states.values()) {
      if (!hasStore(state)) continue;
      if (!state.suppressed) this.scheduleVectorIndexing(state);
      this.notifyStatus(state.workspacePath);
    }
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    // 先封准入再触发 abort，防止取消监听器重入；重复释放必须等同一批句柄真正关闭。
    const closing = Promise.withResolvers<void>();
    this.disposePromise = closing.promise;
    void this.closeAll().then(closing.resolve, closing.reject);
    return closing.promise;
  }

  private async closeAll(): Promise<void> {
    // 封口后先收集读写者，再触发可同步重入的 abort；取消请求不等于任务已经归还句柄。
    const pending = [...this.readers];
    for (const state of this.states.values()) {
      if (state.running) pending.push(state.running);
      if (state.vectors) pending.push(state.vectors.running);
      // 只读查询的 disposal signal 与写入运行令牌分离；关引擎时二者都必须失效。
      state.disposeReadSignal();
      state.stop("cancelled");
    }
    this.vectorConfig.abort();
    this.rerankConfig.abort();
    const [lineage] = await Promise.allSettled([this.lineage.dispose(), ...pending]);
    const errors: unknown[] = [];
    if (lineage?.status === "rejected") errors.push(lineage.reason);
    for (const state of this.states.values()) {
      try {
        state.store?.close();
      } catch (error) {
        errors.push(error);
      }
    }
    this.states.clear();
    if (errors.length) throw new AggregateError(errors, "context-engine: failed to close index");
  }

  private targets(workspacePath?: string): WorkspaceState[] {
    return workspacePath ? [this.workspace(workspacePath)] : [...this.states.values()];
  }

  private workspace(workspacePath: string): WorkspaceState {
    if (this.disposePromise) throw new Error("context engine is disposed");
    const resolvedPath = resolve(workspacePath);
    // Windows 大小写不同的路径落到同一个库，暂停令牌和写队列也必须用同一个键。
    const key = resolveWorkspaceIndexKey(resolvedPath);
    let state = this.states.get(key);
    if (!state) {
      state = new WorkspaceState(resolvedPath);
      this.states.set(key, state);
    }
    return state;
  }

  private ensureState(workspacePath: string): LoadedWorkspace {
    const state = this.workspace(workspacePath);
    // 关闭后重新启用会更换授权代。复用驻留库不能绕过只在 open 时执行的校验。
    if (!this.isCurrent()) throw new Error("context-engine: index authorization revoked");
    if (hasStore(state)) return state;
    const workspaceCacheDir = this.cacheDir
      ? join(this.cacheDir, resolveWorkspaceIndexKey(state.workspacePath)) : undefined;
    const store = ContextSqliteStore.open(workspaceCacheDir, this.logger, () => this.isCurrent());
    try {
      const indexBytes = computeIndexBytes(store.dbPath);
      return Object.assign(state, { store, indexBytes });
    } catch (error) {
      // 开库成功不等于初始化成功；未交给工作区的句柄不能阻塞下一次打开或删除。
      store.close();
      throw error;
    }
  }

  private readMarker(state: LoadedWorkspace): IndexMarker {
    // 外部进程既能完成也能撤销 ready。准入读取一次凭据，不把它缓存成第二份完成状态。
    const marker = state.store.getIndexMarker();
    if (state.failure && !sameMarker(marker, state.failure.marker)) state.failure = null;
    return marker;
  }

  private beforeQuery(state: LoadedWorkspace, marker: IndexMarker): void {
    if (state.suppressed || state.running) return;
    // 失败通知可能同步触发查询。相同凭据上的失败等下次变更或显式命令，绝不靠查询重试。
    if (state.failure || !canAutoBuild(state, marker)) return;
    const stale = this.cacheTtlMs > 0 && marker.lastIndexedAt !== null &&
      Date.now() - marker.lastIndexedAt > this.cacheTtlMs;
    if (!marker.complete || stale) state.requestFull(false);
    if (state.hasPending) this.startBackground(state, marker);
    // 冷启动复用完整库时没有代码任务的 idle 通知，补算必须在首个模型请求前发布开始态。
    else if (this.scheduleVectorIndexing(state, marker)) this.notifyStatus(state.workspacePath);
  }

  private startBackground(state: LoadedWorkspace, deferFrom?: IndexMarker): void {
    if (state.running) return; // 旧代退出前的继续已入队，只让一个调用方负责后台错误。
    void this.start(state, deferFrom).catch((error: unknown) => {
      this.logger.warn("context-engine: background refresh failed", error);
    });
  }

  private start(state: LoadedWorkspace, deferFrom?: IndexMarker): Promise<void> {
    // 排空只交接最后一批亲自核实的完成代；并发查询读取的新代不能替旧批次授权补算。
    let published: IndexMarker | undefined;
    return state.start(
      async (batch) => {
        const expected = deferFrom;
        deferFrom = undefined;
        published = await this.performBatch(state, batch, expected);
        return published !== undefined;
      },
      (completed) => {
        if (!this.isCurrent()) return;
        if (completed && published) this.scheduleVectorIndexing(state, published);
        this.notifyStatus(state.workspacePath);
      },
    );
  }

  private async performBatch(
    state: LoadedWorkspace,
    batch: IndexBatch,
    expected?: IndexMarker,
  ): Promise<IndexMarker | undefined> {
    const { signal, full } = batch;
    // 全量换令牌时旧向量已经失效；由接手者发布停算，不能等旧 finally 越权发事件。
    if (full && state.vectors) this.notifyStatus(state.workspacePath);
    // start 已同步占住 running。把 BEGIN IMMEDIATE 的同步锁等待移出首查调用栈，
    // 让出期间如果已被另一连接接手，就不能再凭首查时的旧快照抢代。
    if (expected) await yieldToEventLoop();
    if (!this.isCurrent(signal)) return;
    const marker = this.readMarker(state);
    if (!batch.explicit && (!canAutoBuild(state, marker) || (expected && !sameMarker(marker, expected)))) return;
    if (!full && !marker.complete) return;
    // 引用只服务本批。完整代的未变边在库里，半库由全量执行体重新解析；
    // 不跨 await 后的外部换代复用上一批的 AST，也不为每次单文件保存复制全仓引用。
    const refs: References = new Map();
    try {
      const generation = full
        ? await this.performFullIndex(state, marker, refs, signal)
        : await this.performIncremental(state, marker, refs, batch);
      if (generation === undefined || !this.isCurrent(signal)) return;
      const current = this.readMarker(state);
      if (!current.complete || current.generation !== generation) return;
      // 无内容变更的增量没有签新代，旧库的 null 代号本身不能证明仍是取批时的完成凭据。
      if (generation === marker.generation && !sameMarker(current, marker)) return;
      state.failure = null;
      // 未抢到写入代或已经失效的全量不能启动 Git；历史独立排空，不阻塞代码就绪。
      if (full) this.refreshLineage(state, signal);
      this.finishMaintenance(state, current, signal, full);
      return current;
    } catch (error) {
      if (!this.isCurrent(signal) || generationChanged(error)) return;
      // 抢锁前就失败时保留本地诊断；已抢代的失败由各自执行体持久化，绝不能在这里无条件写错。
      state.failure = { marker, message: errorMessage(error) };
      throw error;
    }
  }

  private refreshLineage(state: LoadedWorkspace, signal: AbortSignal): void {
    if (!this.isCurrent(signal)) return;
    void this.lineage.refresh(state.workspacePath, { signal }).catch((error) => {
      if (this.isCurrent(signal)) this.logger.debug("context-engine: lineage refresh failed", error);
    });
  }

  private async performFullIndex(
    state: LoadedWorkspace,
    marker: IndexMarker,
    refs: References,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const result = await runFullIndexPass({
      workspacePath: state.workspacePath,
      store: state.store,
      admittedMarker: marker,
      ready: marker.complete,
      refsByFile: refs,
      maxFiles: this.maxFiles,
      maxFileBytes: this.maxFileBytes,
      concurrency: this.concurrency,
      extraIgnore: this.extraIgnore,
      logger: this.logger,
      isInterrupted: () => !this.isCurrent(signal),
      onProgress: () => {
        if (!signal.aborted) this.notifyStatus(state.workspacePath);
      },
      onScanError: (error) => {
        if (!signal.aborted) this.logger.warn("context-engine: workspace scan failed", error);
      },
      rebuildEdges: (input) => this.rebuildEdgesAfterPass(state, refs, signal, input),
    });
    return result.completed ? result.generation : undefined;
  }

  private async performIncremental(
    state: LoadedWorkspace,
    marker: IndexMarker,
    refs: References,
    batch: IndexBatch,
  ): Promise<string | null | undefined> {
    const { store, workspacePath } = state;
    const { signal } = batch;
    // 无代号的旧库可能在相同时间戳下被另一连接改写，额外核对取文件快照前的 data_version。
    // 新库只认代码代，不能把另一连接补写向量、历史造成的版本变化当作抢代。
    // 文件基线、失败路径和完成代必须来自同一只读快照；分次读取会把另一连接的恢复状态拼进本批。
    const recovery = readIndexRecoverySnapshot(store);
    if (!sameMarker(recovery.marker, marker)) return;
    const legacyVersion = recovery.marker.generation === null ? recovery.dataVersion : null;
    const original = () => this.isCurrent(signal) && sameMarker(store.getIndexMarker(), marker) &&
      (legacyVersion === null || store.getDataVersion() === legacyVersion);
    const existingStats = recovery.existingStats;
    const failedPaths = recovery.failedPaths;
    const recovered: string[] = [];
    const toUpsert: UpsertFilePayload[] = [];
    const touchedMtimes: Array<{ filePath: string; mtimeMs: number }> = [];
    const toDelete: string[] = [];
    const included = createChangeFilter(workspacePath, this.extraIgnore, signal);
    for (const path of batch.paths) {
      if (signal.aborted) return;
      const detected = detectFileKind(path);
      if (!detected) continue;
      const prev = existingStats.get(path);
      // watcher 与 CLI 都能直接通知被忽略的文件；不能读入其源码，也不能留下旧的可检索行。
      const visible = await included(path);
      if (!original()) return;
      if (!visible) {
        if (prev) toDelete.push(path);
        if (failedPaths.has(path)) recovered.push(path);
        continue;
      }
      const outcome = await processWorkspaceFile({
        workspacePath,
        entry: { path, language: detected.language, textOnly: detected.textOnly },
        // 已失败的路径必须重新解析；正常通知也要验哈希，避免同长度、同时间戳的覆盖被漏掉。
        prev: failedPaths.has(path) ? undefined : prev,
        verifyContent: true,
        maxFileBytes: this.maxFileBytes,
        logger: this.logger,
      });
      // 文件 IO 期间外部也能换代，迟到的读盘失败和成功都不能影响新一代。
      if (!original()) return;
      if (outcome.status === "failed") {
        // 本批尚未提交文件，不能提前核销前面读成功的路径；只登记故障并保留旧符号和完成时间。
        if (!failedPaths.has(path)) store.runTransaction(() => updateFailedPaths(store, [path], true), original);
        throw new Error(`context-engine: cannot index ${path} (${outcome.failureReason ?? "read_failed"})`);
      }
      if (failedPaths.has(path) && (outcome.status === "deleted" || outcome.payload)) recovered.push(path);
      if (outcome.status === "deleted" && prev) {
        toDelete.push(path);
        refs.delete(path);
      } else if (outcome.status === "updated" && outcome.payload) {
        toUpsert.push(outcome.payload);
        refs.set(path, outcome.references);
      } else if (outcome.status === "hash_matched_mtime" && outcome.mtimeMs !== undefined) {
        touchedMtimes.push({ filePath: path, mtimeMs: outcome.mtimeMs });
      }
    }

    // 只触碰 mtime 不改变检索结果。真正换行前在写锁内复核原完成凭据，不能覆盖并发首建。
    if (!original()) return;
    const mutated = toUpsert.length > 0 || toDelete.length > 0;
    const generation = mutated ? store.beginIndexBuild(original) : null;
    const isCurrent = generation === null ? original :
      () => this.isCurrent(signal) && store.isCurrentIndexBuild(generation);
    const isInterrupted = () => !isCurrent();
    try {
      // 增量换代只撤销依赖旧内容的向量/摘要，不打断共享工作区信号上的 Git 历史和查询。
      if (generation !== null && state.vectors && !state.vectors.signal.aborted) {
        state.vectors.controller.abort();
        if (isCurrent()) this.notifyStatus(workspacePath);
      }
      const committed = await commitFileWritesInBatches({
        store,
        touchedMtimes,
        toDelete,
        toUpsert,
        existingPaths: new Set(existingStats.keys()),
        shouldStop: () => signal.aborted,
        isCurrent,
        onCheckpoint: () => {
          if (isCurrent()) this.notifyStatus(workspacePath);
        },
      });
      if (!committed || !isCurrent()) return;
      if (generation === null) {
        // 首次读取就失败的文件可能从未有过 files 行。确认删除也要销账，但不补签代码代。
        if (recovered.length) store.runTransaction(() => updateFailedPaths(store, recovered, false), isCurrent);
        return marker.generation;
      }
      await this.rebuildEdgesAfterPass(state, refs, signal, {
        updatedFiles: toUpsert.map((payload) => payload.meta.filePath),
        removedFiles: toDelete,
        shouldRebuildAll: false,
        isInterrupted,
      });
      if (!isCurrent()) return;
      const degraded = countDegradedFiles(store);
      store.runTransaction(() => {
        store.setMeta("degraded_file_count", String(degraded));
        if (recovered.length) updateFailedPaths(store, recovered, false);
      }, isCurrent);
      if (store.completeIndexBuild(generation, Date.now(), isCurrent)) return generation;
    } catch (error) {
      if (!this.isCurrent(signal) || generationChanged(error)) return;
      // 只触碰 mtime 的批次未取得新代，不能给原完成代写入错误，交由上层记录本地诊断。
      if (generation === null) throw error;
      try {
        // 错误和完成竞争同一 building 代；禁止在锁外单独写 last_error 清掉别人的新代。
        if (!store.failIndexBuild(generation, errorMessage(error), isCurrent)) return;
      } catch (persistError) {
        // 等待写锁时已换代，旧批次既不能落错，也不能让排在它后面的新命令收到旧错误。
        if (generationChanged(persistError)) return;
        this.logger.warn("context-engine: cannot persist incremental index error", persistError);
      }
      throw error;
    }
  }

  private async rebuildEdgesAfterPass(
    state: LoadedWorkspace,
    refsByFile: References,
    signal: AbortSignal,
    input: EdgeChanges,
  ): Promise<void> {
    const isInterrupted = () => signal.aborted || Boolean(input.isInterrupted?.());
    const changedFiles = [...input.updatedFiles, ...input.removedFiles];
    if (isInterrupted() || (!changedFiles.length && !input.shouldRebuildAll)) return;
    const { workspacePath, store } = state;
    const edgeInput = {
      workspacePath,
      store,
      refsByFile,
      logger: this.logger,
      knownGoModulePath: store.getMeta("go_module_path"),
      isInterrupted,
    };
    if (input.shouldRebuildAll) {
      await rebuildWorkspaceEdges(edgeInput);
      if (isInterrupted() || changedFiles.length === 0) return;
      // 大批量修改也会走整图分支，但它只替换 refs 已知的源文件。仅当全部文件均已解析，
      // 才能跳过未变调用方的目标重绑，避免用同名导出的推断覆盖显式 import。
      // complete 前的持久标记仍可能属于上次截断，或在首建时尚不存在；沿用本次全扫的覆盖结论。
      if (input.fullScanTruncated === false && store.getMeta("failed_file_count") === "0" &&
          refsByFile.size === store.getStats().fileCount) return;
    }
    const symbolsByFile = loadAllSymbolsGroupedByFile(store);
    if (!input.shouldRebuildAll && input.updatedFiles.length > 0) {
      await rebuildEdgesForSubset({ ...edgeInput, sourceFiles: input.updatedFiles, symbolsByFile });
    }
    // 配置解析会让出执行权；暂停或外部抢代可能恰好发生在子集写入和重绑之间。
    if (!isInterrupted() && changedFiles.length > 0) {
      reconcileEdgeTargets({ store, symbolsByFile, changedFiles, isInterrupted });
    }
  }

  private finishMaintenance(
    state: LoadedWorkspace,
    marker: IndexMarker,
    signal: AbortSignal,
    full: boolean,
  ): void {
    const { store } = state;
    const interrupted = () => !this.isCurrent(signal) || !sameCompletion(store.getIndexMarker(), marker);
    try {
      // 可选摘要失败不是代码索引失败；这里已经提交 complete，不能回滚或清除其他代的错误。
      ensureStructuralFileSummaries(store, interrupted);
      if (interrupted()) return;
      if (full) {
        store.checkpointWal("PASSIVE");
        store.reclaimFreePages();
      }
      state.indexBytes = computeIndexBytes(store.dbPath);
    } catch (error) {
      if (!signal.aborted) this.logger.warn("context-engine: index maintenance failed", error);
    }
  }

  private scheduleVectorIndexing(state: LoadedWorkspace, completed?: IndexMarker): boolean {
    const provider = this.embeddingProvider;
    if (!provider || state.suppressed || state.running || !this.isCurrent()) return false;
    const marker = this.readMarker(state);
    // 从排空回调启动时必须仍是本批提交的完成代；外部新代留给它自己的准入请求。
    if (!marker.complete || (completed && !sameCompletion(marker, completed))) return false;
    const previous = state.vectors;
    // 队列遇到限流会正常返回，由它按模型管理冷却。这里只合并在途请求，不能把一次
    // 返回当作全代已算完；后续查询、配置或文件变更可再触发，finally 本身绝不重试。
    if (previous && !previous.signal.aborted && sameCompletion(marker, previous.marker)) return false;
    const controller = new AbortController();
    const signal = AbortSignal.any([state.signal, this.vectorConfig.signal, controller.signal]);
    const contextual = this.contextualSummariesEnabled;
    const current = () => this.isCurrent(signal) && sameCompletion(state.store.getIndexMarker(), marker);
    const isDisposed = () => state.vectors?.signal !== signal || !current();
    // 旧模型可能无视 abort；新队列排在旧队列之后，旧 finally 只能释放自己的位置。
    const running = Promise.resolve(previous?.running)
      .then(async () => {
        if (isDisposed()) return;
        await processVectorQueue({
          store: state.store,
          workspacePath: state.workspacePath,
          getProvider: () => provider,
          fileSummaryEnricher: this.fileSummaryEnricher,
          isContextualSummariesEnabled: () => contextual,
          isDisposed,
          signal,
          logger: this.logger,
          onBatchCommitted: () => {
            if (!isDisposed()) this.notifyStatus(state.workspacePath);
          },
        });
      })
      .finally(() => {
        if (state.vectors?.running !== running) return;
        // 无待算行、限流、模型失败也要报结束。先释放本队列，监听器同步读到的才是空闲态。
        state.vectors = null;
        if (current()) this.notifyStatus(state.workspacePath);
      })
      .catch((error: unknown) => {
        if (!signal.aborted) this.logger.warn("context-engine: vector indexing failed", error);
      });
    // 先交接所有权再取消旧请求，防止 abort 监听器重入时旧队列覆盖刚排好的新队列。
    state.vectors = { controller, signal, marker, running };
    previous?.controller.abort();
    return state.vectors?.running === running && !signal.aborted;
  }

  private notifyStatus(workspacePath: string): void {
    if (!this.isCurrent()) return;
    try {
      this.onDidUpdateStatus?.(workspacePath);
    } catch (error) {
      this.logger.warn("context-engine: status listener failed", error);
    }
  }
}

function combineSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const active = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  return AbortSignal.any(active);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

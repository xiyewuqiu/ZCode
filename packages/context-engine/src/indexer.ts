import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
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
import { commitFileWritesInBatches } from "./batchedWrites.js";
import { reconcileEdgeTargets } from "./edgeReconcile.js";
import { rebuildEdgesForSubset, rebuildWorkspaceEdges } from "./edgeGraph.js";
import type { ExtractedReferenceDraft } from "./extract/index.js";
import { ensureStructuralFileSummaries } from "./fileSummaryQueue.js";
import { runFullIndexPass } from "./fullIndexRun.js";
import {
  processWorkspaceFile,
  type FileProcessOutcome,
} from "./fileProcessor.js";
import { executeHybridQuery } from "./hybridQuery.js";
import { detectFileKind } from "./languages.js";
import type { ContextIndexLifecycle } from "./lifecycle.js";
import { LineageIndexer } from "./lineage/indexer.js";
import { toWorkspaceRelative } from "./paths.js";
import { buildRepoMapFromStore } from "./repoMap.js";
import { ContextSqliteStore, CONTEXT_SQLITE_FILE, type UpsertFilePayload } from "./sqliteStore.js";
import {
  listFileStats,
  loadAllSymbolsGroupedByFile,
} from "./sqliteQueries.js";
import {
  buildContextStatusSnapshot,
  computeIndexBytes,
  type StatusStateView,
} from "./statusSnapshot.js";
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

interface WorkspaceState {
  workspacePath: string;
  store: ContextSqliteStore;
  ready: boolean;
  running: Promise<void> | null;
  vectorRunning: Promise<void> | null;
  backgroundResumed: boolean;
  lastIndexedAt: number | null;
  disposed: boolean;
  refsByFile: Map<string, ExtractedReferenceDraft[]>;
  pendingPaths: Set<string>;
  /** 用户显式暂停：阻止自动开跑，并打断在跑构建。 */
  paused: boolean;
  /** cancel 后抑制自动开跑，直到 refresh/resume 再次显式要求。 */
  autoStartSuppressed: boolean;
  /** 单调递增的运行令牌：pause/cancel 递增即可让旧构建在下一个检查点退出。 */
  runToken: number;
  lastError: string | null;
  /** `context-v2.sqlite` + 边车文件的字节数缓存（getStatus 不能每次 stat）。 */
  indexBytes: number | null;
}

/**
 * Context Engine V2 协调器：
 * - 单库共享：每个 workspace 对应一份 `<cacheDir>/context-v2.sqlite`（WAL 并发安全）；
 * - 三级增量过滤：`mtimeMs + size` 未变跳过读盘；读盘后 `sha256` 未变跳过 AST 与切片；
 * - 实时增量：`applyFileChanges` 精准更新单个文件与关联图边，触发后台向量增量补算；
 * - 无向量降级：Embedding Provider 缺席/失败时不影响词法 FTS5 + Trigram + AST 图检索；
 * - v3：查询永不等首建——空库立即返回，索引在后台推进，`getStatus().indexState` 如实上报。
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
  private readonly abort = new AbortController();
  private embeddingProvider: ContextEmbeddingProvider | null;
  private rerankProvider: ContextRerankProvider | null;
  private readonly fileSummaryEnricher: ContextFileSummaryEnricher | null;
  private contextualSummariesEnabled: boolean;
  private disposed = false;
  /**
   * 生命周期意图的种子集合：管理页可能在引擎还未加载该工作区时就点「暂停/取消」。
   * 真正的事实仍在 `WorkspaceState.paused/autoStartSuppressed`，这里只负责把意图
   * 传递给之后 `ensureState` 创建的状态，避免两份状态互相漂移。
   */
  private readonly pausedWorkspacePaths = new Set<string>();
  private readonly suppressedWorkspacePaths = new Set<string>();

  constructor(options: ContextEngineOptions = {}) {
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
    this.lineage = new LineageIndexer(options, (workspacePath) => {
      try {
        return this.ensureState(workspacePath).store;
      } catch {
        return null;
      }
    });
  }

  async queryContext(input: ContextQueryInput): Promise<ContextQueryResult> {
    const state = this.ensureState(input.workspacePath);
    this.syncExternalReadyFlag(state);
    // v3 M2：查询不再 await 首建。空库立即返回空结果，索引在后台推进；
    // 调用方通过 getStatus().indexState/indexing 判断「没找到」是否可信。
    this.beforeQuery(state);
    return executeHybridQuery(state.store, input, {
      embeddingProvider: this.embeddingProvider,
      rerankProvider: this.rerankProvider,
      logger: this.logger,
      // literal/regex 索引缺席时的有界扫盘上限与过滤器（与建库扫描完全一致）。
      indexReady: state.ready,
      maxScanFiles: this.maxFiles,
      maxFileBytes: this.maxFileBytes,
      extraIgnore: this.extraIgnore,
    });
  }

  async getRepoSymbolMap(input: RepoMapInput): Promise<RepoMapResult> {
    const state = this.ensureState(input.workspacePath);
    this.syncExternalReadyFlag(state);
    this.beforeQuery(state);
    return buildRepoMapFromStore(state.store, input, this.logger);
  }

  async traceReferences(input: ContextTraceReferencesInput): Promise<ContextTraceReferencesResult> {
    const state = this.ensureState(input.workspacePath);
    this.syncExternalReadyFlag(state);
    this.beforeQuery(state);
    return traceReferencesFromStore(state.store, input);
  }

  /**
   * 只读状态快照（v3）。
   *
   * 约束：**无副作用**且禁止全库扫描。计数来自 store.getStats() 的进程内缓存，
   * 其余字段来自 meta 单键读取与缓存字节数；具体拼装见 statusSnapshot.ts。
   */
  getStatus(workspacePath: string): ContextIndexStatus {
    const resolvedPath = resolve(workspacePath);
    let state = this.states.get(resolvedPath);
    if (!state && !this.disposed && this.cacheDir) {
      const workspaceCacheDir = resolveWorkspaceCacheDir(this.cacheDir, resolvedPath);
      if (workspaceCacheDir && existsSync(join(workspaceCacheDir, CONTEXT_SQLITE_FILE))) {
        state = this.ensureState(resolvedPath);
      }
    }
    const stats = state ? state.store.getStats() : null;
    if (state && !state.disposed) {
      this.syncExternalReadyFlag(state);
    }
    return buildContextStatusSnapshot({
      workspacePath,
      resolvedPath,
      state: state ? this.toStatusStateView(state) : null,
      stats,
      lineage: this.lineage.getStatus(workspacePath),
      vectorEnabled: Boolean(this.embeddingProvider),
      rerankEnabled: Boolean(this.rerankProvider),
    });
  }

  /** 把内部状态收敛成状态快照需要的只读视图（顺带缓存索引库字节数）。 */
  private toStatusStateView(state: WorkspaceState): StatusStateView {
    if (state.indexBytes === null) {
      state.indexBytes = computeIndexBytes(state.store.dbPath);
    }
    return {
      workspacePath: state.workspacePath,
      store: state.store,
      ready: state.ready,
      building: state.running !== null,
      vectorBuilding: state.vectorRunning !== null,
      lastIndexedAt: state.lastIndexedAt,
      lastError: state.lastError,
      paused: state.paused,
      indexBytes: state.indexBytes,
    };
  }

  getLineageStatus(workspacePath: string): { indexedCommits: number; indexing: boolean } {
    return this.lineage.getStatus(workspacePath);
  }

  async queryLineage(input: ContextLineageQueryInput): Promise<ContextLineageQueryResult> {
    if (this.disposed) {
      return { items: [], total: 0, indexedCommits: 0 };
    }
    return this.lineage.queryLineage(input);
  }

  /**
   * 暂停后台索引（v3 生命周期）。
   *
   * 除了阻止自动开跑，还要打断在跑的构建：递增 `runToken`，构建在下一个批次边界退出，
   * 已提交的 chunk 保留，未写盘的部分丢弃。`getStatus().indexState` 回到 `paused`。
   */
  pause(workspacePath?: string): void {
    const states = this.targetStates(workspacePath);
    if (states.length === 0 && workspacePath) {
      // 工作区还没加载：只记录意图，绝不为了暂停去 open 数据库。
      const resolvedPath = resolve(workspacePath);
      this.pausedWorkspacePaths.add(resolvedPath);
      this.suppressedWorkspacePaths.delete(resolvedPath);
      return;
    }
    for (const state of states) {
      state.paused = true;
      state.runToken += 1;
      this.pausedWorkspacePaths.add(state.workspacePath);
      this.notifyStatus(state.workspacePath);
    }
  }

  /** 继续被暂停/取消的工作区；未完成首建时立即补跑。 */
  resume(workspacePath?: string): void {
    const states = this.targetStates(workspacePath);
    if (states.length === 0 && workspacePath) {
      const resolvedPath = resolve(workspacePath);
      this.pausedWorkspacePaths.delete(resolvedPath);
      this.suppressedWorkspacePaths.delete(resolvedPath);
      return;
    }
    for (const state of states) {
      state.paused = false;
      state.autoStartSuppressed = false;
      this.pausedWorkspacePaths.delete(state.workspacePath);
      this.suppressedWorkspacePaths.delete(state.workspacePath);
      if (!state.ready) {
        this.startBackgroundRefresh(state);
      } else {
        this.maybeResumePendingVectors(state);
      }
      this.notifyStatus(state.workspacePath);
    }
  }

  /**
   * 取消当前构建（v3 生命周期）：保留已落库数据，清空待处理路径，
   * 并抑制自动重跑直到 `resume()` / `refresh()` 再次显式要求。
   */
  cancel(workspacePath?: string): void {
    const states = this.targetStates(workspacePath);
    if (states.length === 0 && workspacePath) {
      this.suppressedWorkspacePaths.add(resolve(workspacePath));
      return;
    }
    for (const state of states) {
      state.autoStartSuppressed = true;
      state.runToken += 1;
      state.pendingPaths.clear();
      this.suppressedWorkspacePaths.add(state.workspacePath);
      this.notifyStatus(state.workspacePath);
    }
  }

  async refresh(workspacePath: string): Promise<void> {
    const state = this.ensureState(workspacePath);
    // 显式刷新是最高优先级意图：清掉暂停/取消抑制，保证「重建」按钮永远能干活。
    state.paused = false;
    state.autoStartSuppressed = false;
    this.pausedWorkspacePaths.delete(state.workspacePath);
    this.suppressedWorkspacePaths.delete(state.workspacePath);
    void this.lineage.refresh(state.workspacePath).catch((error) => {
      this.logger.debug("context-engine: lineage refresh failed", error);
    });
    await this.runFullIndex(state);
  }

  async applyFileChanges(
    workspacePath: string,
    changedRelativePaths: readonly string[],
  ): Promise<void> {
    if (this.disposed || changedRelativePaths.length === 0) return;
    const state = this.ensureState(workspacePath);
    // 与 queryContext / getRepoSymbolMap 保持一致：先认领「库里已有数据」这个事实。
    //
    // 漏掉这一行会产生一次白跑的全量索引：进程重启后 state.ready 仍是 false，
    // 而索引库里可能已有几万个 chunk。第一次工具改文件就会掉进下面的全量分支，
    // 把整个工作区重新索引一遍。它虽然是 fire-and-forget（调用方 void），
    // 但会占住 CPU 与 SQLite 写锁，用户感受到的就是
    // 「编辑完文件立刻发消息，界面卡住」。
    this.syncExternalReadyFlag(state);
    const targets = new Set<string>();
    for (const raw of changedRelativePaths) {
      const rel = toWorkspaceRelative(state.workspacePath, raw);
      if (rel) targets.add(rel);
    }
    if (targets.size === 0) return;

    if (!state.ready) {
      // v3 M2：未就绪时**绝不**在这里同步跑全量索引（旧实现 `await runFullIndex`，
      // 把一次编辑变成分钟级阻塞）。路径先挂到运行中的构建上，构建收尾后再消费；
      // 没有在跑就后台起一个，本次调用立即返回。
      for (const rel of targets) state.pendingPaths.add(rel);
      state.backgroundResumed = true;
      this.kickIndexing(state);
      return;
    }
    if (state.running) {
      for (const rel of targets) state.pendingPaths.add(rel);
      return;
    }

    const existingStats = listFileStats(state.store);
    let mutated = false;

    const toUpsert: FileProcessOutcome[] = [];
    const touchedMtimes: Array<{ filePath: string; mtimeMs: number }> = [];
    const toDelete: string[] = [];

    for (const relPath of targets) {
      if (this.disposed || state.disposed) return;
      const detected = detectFileKind(relPath);
      if (!detected) continue;

      const prev = existingStats.get(relPath);
      const outcome = await processWorkspaceFile({
        workspacePath: state.workspacePath,
        entry: { path: relPath, language: detected.language, textOnly: detected.textOnly },
        prev,
        maxFileBytes: this.maxFileBytes,
        logger: this.logger,
      });
      if (outcome.status === "deleted") {
        if (prev) {
          toDelete.push(relPath);
          state.refsByFile.delete(relPath);
          mutated = true;
        }
      } else if (outcome.status === "updated") {
        toUpsert.push(outcome);
        state.refsByFile.set(relPath, outcome.references);
        mutated = true;
      } else if (outcome.status === "hash_matched_mtime" && outcome.mtimeMs !== undefined) {
        touchedMtimes.push({ filePath: relPath, mtimeMs: outcome.mtimeMs });
      }
    }

    if (touchedMtimes.length > 0 && !this.disposed && !state.disposed) {
      // mtime 触碰也要写盘；与删除/写入共用分批器，避免大目录形成长事务。
      const committed = await commitFileWritesInBatches({
        store: state.store,
        touchedMtimes,
        toDelete: [],
        toUpsert: [],
        existingPaths: new Set(existingStats.keys()),
        shouldStop: () => this.disposed || state.disposed,
      });
      if (!committed) return;
    }

    if (!mutated || this.disposed || state.disposed) return;

    state.store.runTransaction(() => {
      state.store.setMeta("last_indexed_at", String(Date.now()));
    });
    const committed = await commitFileWritesInBatches({
      store: state.store,
      touchedMtimes: [],
      toDelete,
      toUpsert: toUpsert
        .map((item) => item.payload)
        .filter((payload): payload is UpsertFilePayload => Boolean(payload)),
      existingPaths: new Set(existingStats.keys()),
      shouldStop: () => this.disposed || state.disposed,
      onCheckpoint: () => this.notifyStatus(state.workspacePath),
    });
    if (!committed) return;

    const changedSourceFiles = toUpsert
      .map((u) => u.payload?.meta.filePath)
      .filter((p): p is string => Boolean(p));
    const changedFiles = [...changedSourceFiles, ...toDelete];
    if (changedFiles.length > 0) {
      // 符号表只加载一次：子集重建与 target_file 重解析共用同一份快照。
      const symbolsByFile = loadAllSymbolsGroupedByFile(state.store);
      if (changedSourceFiles.length > 0) {
        await rebuildEdgesForSubset({
          workspacePath: state.workspacePath,
          store: state.store,
          refsByFile: state.refsByFile,
          logger: this.logger,
          sourceFiles: changedSourceFiles,
          symbolsByFile,
        });
      }
      // 删除文件/改符号名后，别处 edges 的 target_file 可能悬空或缺失；
      // 按 target_symbol 反查重绑（v3 M2 边丢失修复）。
      reconcileEdgeTargets({ store: state.store, symbolsByFile, changedFiles });
    }
    state.lastIndexedAt = Date.now();
    state.lastError = null;
    // 同步清 meta：否则 getStatus 在 state 重建后会读到上一次失败留下的旧错误。
    state.store.setMeta("last_error", "");
    state.indexBytes = null;
    state.backgroundResumed = true;
    ensureStructuralFileSummaries(state.store, () => this.disposed || state.disposed);
    this.notifyStatus(state.workspacePath);
    this.scheduleVectorIndexing(state);
  }

  private maybeResumePendingVectors(state: WorkspaceState): void {
    if (this.disposed || state.disposed || !state.ready || state.backgroundResumed) return;
    if (!this.embeddingProvider) return;
    state.backgroundResumed = true;
    this.scheduleVectorIndexing(state);
  }

  updateRetrievalConfig(config: ContextEngineRetrievalConfig): void {
    const prevEmbedKey = this.embeddingProvider?.modelKey;
    const prevContextual = this.contextualSummariesEnabled;
    if (config.embeddingProvider !== undefined) {
      this.embeddingProvider = config.embeddingProvider;
    }
    if (config.rerankProvider !== undefined) {
      this.rerankProvider = config.rerankProvider;
    }
    if (config.contextualSummariesEnabled !== undefined) {
      this.contextualSummariesEnabled = config.contextualSummariesEnabled;
    }

    const configExpanded =
      Boolean(this.embeddingProvider) &&
      (this.embeddingProvider?.modelKey !== prevEmbedKey ||
        (!prevContextual && this.contextualSummariesEnabled && Boolean(this.fileSummaryEnricher)));
    for (const state of this.states.values()) {
      this.syncExternalReadyFlag(state);
      if (configExpanded) {
        state.backgroundResumed = false;
      }
      if (this.embeddingProvider && state.ready) {
        this.scheduleVectorIndexing(state);
      }
      this.notifyStatus(state.workspacePath);
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.abort.abort();
    const pending: Promise<unknown>[] = [];
    for (const state of this.states.values()) {
      state.disposed = true;
      if (state.running) pending.push(state.running);
      if (state.vectorRunning) pending.push(state.vectorRunning);
    }
    await Promise.allSettled([...pending, this.lineage.dispose()]);
    for (const state of this.states.values()) {
      state.store.close();
    }
    this.states.clear();
  }

  private isStale(state: WorkspaceState): boolean {
    if (this.cacheTtlMs <= 0 || state.lastIndexedAt === null) return false;
    return Date.now() - state.lastIndexedAt > this.cacheTtlMs;
  }

  /** 查询前的后台推进：不 await，只保证「要么在跑、要么刚踢起来」。 */
  private beforeQuery(state: WorkspaceState): void {
    this.kickIndexing(state);
    this.maybeResumePendingVectors(state);
  }

  /**
   * 后台索引的唯一入口。
   *
   * 所有自动触发都必须经过这里，才能同时尊重 pause/cancel：
   * - `paused`：用户显式暂停，不自动开跑；
   * - `autoStartSuppressed`：cancel 之后不自动重跑，等 refresh/resume。
   */
  private kickIndexing(state: WorkspaceState): void {
    if (this.disposed || state.disposed) return;
    if (state.paused || state.autoStartSuppressed) return;
    if (state.running) return;
    if (!state.ready || this.isStale(state)) {
      this.startBackgroundRefresh(state);
    }
  }

  /** 生命周期方法的目标状态集合；省略路径表示全部工作区。 */
  private targetStates(workspacePath?: string): WorkspaceState[] {
    if (!workspacePath) {
      return [...this.states.values()].filter((state) => !state.disposed);
    }
    const resolvedPath = resolve(workspacePath);
    const existing = this.states.get(resolvedPath);
    if (existing) return [existing];
    // 尚未加载的工作区只记录意图，等 ensureState 时生效（不在这里 open 数据库）。
    return [];
  }

  private ensureState(workspacePath: string): WorkspaceState {
    if (this.disposed) {
      throw new Error("context engine is disposed");
    }
    const resolvedPath = resolve(workspacePath);
    const existing = this.states.get(resolvedPath);
    if (existing) return existing;

    const workspaceCacheDir = resolveWorkspaceCacheDir(this.cacheDir, resolvedPath);
    const store = ContextSqliteStore.open(workspaceCacheDir, this.logger);
    const stats = store.getStats();
    const state: WorkspaceState = {
      workspacePath: resolvedPath,
      store,
      ready: stats.fileCount > 0,
      running: null,
      vectorRunning: null,
      backgroundResumed: false,
      lastIndexedAt: stats.lastIndexedAt,
      disposed: false,
      refsByFile: new Map(),
      pendingPaths: new Set(),
      paused: this.pausedWorkspacePaths.has(resolvedPath),
      autoStartSuppressed: this.suppressedWorkspacePaths.has(resolvedPath),
      runToken: 0,
      lastError: store.getMeta("last_error"),
      indexBytes: null,
    };
    this.states.set(resolvedPath, state);
    if (state.ready && this.embeddingProvider) {
      this.scheduleVectorIndexing(state);
    }
    return state;
  }

  private startBackgroundRefresh(state: WorkspaceState): void {
    if (state.running || this.disposed || state.disposed) return;
    void this.runFullIndex(state).catch((error) => {
      this.logger.warn("context-engine: background refresh failed", error);
    });
  }

  /** 运行令牌是否已被 pause/cancel/dispose 作废。 */
  private isRunInterrupted(state: WorkspaceState, token: number): boolean {
    return (
      this.disposed ||
      state.disposed ||
      state.runToken !== token ||
      state.paused ||
      state.autoStartSuppressed
    );
  }

  private runFullIndex(state: WorkspaceState): Promise<void> {
    if (this.disposed || state.disposed) return Promise.resolve();
    if (state.running) return state.running;
    const token = (state.runToken += 1);
    let run!: Promise<void>;
    run = this.performFullIndex(state, token)
      .then(() => {
        // 只有「真正跑完且就绪」才清错误：扫描失败或被 pause/cancel 打断不算成功。
        if (state.runToken === token && state.ready) {
          state.lastError = null;
          state.store.setMeta("last_error", "");
        }
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        state.lastError = message;
        try {
          state.store.setMeta("last_error", message);
        } catch {
          // 库已关闭时忽略
        }
        this.logger.warn("context-engine: index refresh failed", error);
      })
      .finally(async () => {
        if (state.running === run) state.running = null;
        // 只有在索引真正就绪且没有被暂停/取消时才消费排队路径：
        // 否则会在扫描失败或用户暂停后无限重跑。
        const shouldFlush =
          state.ready &&
          !state.paused &&
          !state.autoStartSuppressed &&
          !this.disposed &&
          !state.disposed &&
          state.pendingPaths.size > 0;
        if (shouldFlush) {
          const queued = [...state.pendingPaths];
          state.pendingPaths.clear();
          await this.applyFileChanges(state.workspacePath, queued).catch(() => undefined);
        }
        // resume 可能在被打断的构建还没退出时就被调用；这里在构建真正结束后
        // 按当前意图补跑一次，避免「继续」按钮点完却没人干活。
        if (
          !this.disposed &&
          !state.disposed &&
          !state.ready &&
          !state.paused &&
          !state.autoStartSuppressed &&
          !state.lastError
        ) {
          this.kickIndexing(state);
        }
      });
    state.running = run;
    return run;
  }

  private async performFullIndex(state: WorkspaceState, token: number): Promise<void> {
    const result = await runFullIndexPass({
      workspacePath: state.workspacePath,
      store: state.store,
      ready: state.ready,
      refsByFile: state.refsByFile,
      maxFiles: this.maxFiles,
      maxFileBytes: this.maxFileBytes,
      concurrency: this.concurrency,
      extraIgnore: this.extraIgnore,
      logger: this.logger,
      isInterrupted: () => this.isRunInterrupted(state, token),
      onProgress: () => this.notifyStatus(state.workspacePath),
      onScanError: (error) => {
        state.lastError = error instanceof Error ? error.message : String(error);
      },
      rebuildEdges: (input) => this.rebuildEdgesAfterPass(state, input),
    });
    if (!result.completed) return;

    state.ready = true;
    state.lastIndexedAt = result.lastIndexedAt ?? Date.now();
    state.backgroundResumed = true;
    state.lastError = null;
    state.indexBytes = null;
    ensureStructuralFileSummaries(state.store, () => this.disposed || state.disposed);
    state.store.checkpointWal("PASSIVE");
    // 全量索引会删掉大量旧 chunk（文件改名、内容变化），是碎片产生的主要时刻。
    // 在这里做一次有上限的增量回收，避免库随使用无限膨胀。
    state.store.reclaimFreePages();
    this.notifyStatus(state.workspacePath);
    this.scheduleVectorIndexing(state);
  }

  /** 扫描收尾后的边重建：子集/整体由本轮变更量决定，随后按 target_symbol 重绑。 */
  private async rebuildEdgesAfterPass(
    state: WorkspaceState,
    input: { updatedFiles: readonly string[]; removedFiles: readonly string[]; shouldRebuildAll: boolean },
  ): Promise<void> {
    const changedFiles = [...input.updatedFiles, ...input.removedFiles];
    if (changedFiles.length === 0 && !input.shouldRebuildAll) return;
    const symbolsByFile = loadAllSymbolsGroupedByFile(state.store);
    const edgeInput = {
      workspacePath: state.workspacePath,
      store: state.store,
      refsByFile: state.refsByFile,
      logger: this.logger,
      knownGoModulePath: state.store.getMeta("go_module_path"),
    };
    if (input.shouldRebuildAll) {
      await rebuildWorkspaceEdges(edgeInput);
    } else if (input.updatedFiles.length > 0) {
      await rebuildEdgesForSubset({ ...edgeInput, sourceFiles: input.updatedFiles, symbolsByFile });
    }
    if (changedFiles.length > 0) {
      reconcileEdgeTargets({ store: state.store, symbolsByFile, changedFiles });
    }
  }

  private syncExternalReadyFlag(state: WorkspaceState): void {
    if (state.ready) return;
    const stats = state.store.getStats();
    if (stats.fileCount > 0) {
      state.ready = true;
      state.lastIndexedAt = stats.lastIndexedAt;
    }
  }

  private scheduleVectorIndexing(state: WorkspaceState): void {
    const provider = this.embeddingProvider;
    if (!provider || this.disposed || state.disposed || state.vectorRunning) return;

    const run = processVectorQueue({
      store: state.store,
      workspacePath: state.workspacePath,
      getProvider: () => this.embeddingProvider,
      fileSummaryEnricher: this.fileSummaryEnricher,
      isContextualSummariesEnabled: () => this.contextualSummariesEnabled,
      isDisposed: () => this.disposed || state.disposed,
      signal: this.abort.signal,
      logger: this.logger,
      onBatchCommitted: () => this.notifyStatus(state.workspacePath),
    })
      .catch(() => undefined)
      .finally(() => {
        state.vectorRunning = null;
      });

    state.vectorRunning = run;
  }

  private notifyStatus(workspacePath: string): void {
    if (this.disposed) return;
    try {
      this.onDidUpdateStatus?.(workspacePath);
    } catch {
      // 忽略通知订阅者异常
    }
  }
}


function resolveWorkspaceCacheDir(
  baseCacheDir: string | null | undefined,
  resolvedWorkspacePath: string,
): string | undefined {
  if (!baseCacheDir) return undefined;
  const canonical =
    process.platform === "win32" ? resolvedWorkspacePath.toLowerCase() : resolvedWorkspacePath;
  const key = createHash("sha256").update(canonical).digest("hex").slice(0, 16);
  return join(baseCacheDir, key);
}

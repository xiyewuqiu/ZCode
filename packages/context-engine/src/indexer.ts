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
import { mapLimit, yieldToEventLoop } from "./async.js";
import type { ExtractedReferenceDraft } from "./extract/index.js";
import { ensureStructuralFileSummaries } from "./fileSummaryQueue.js";
import {
  processWorkspaceFile,
  readGoModulePath,
  type FileProcessOutcome,
} from "./fileProcessor.js";
import { executeHybridQuery } from "./hybridQuery.js";
import { resolveAllWorkspaceEdges } from "./imports.js";
import { detectFileKind } from "./languages.js";
import { LineageIndexer } from "./lineage/indexer.js";
import { toWorkspaceRelative } from "./paths.js";
import { buildRepoMapFromStore } from "./repoMap.js";
import { scanWorkspace, type ScannedFile, type ScanResult } from "./scanner.js";
import { ContextSqliteStore, CONTEXT_SQLITE_FILE, type UpsertFilePayload } from "./sqliteStore.js";
import {
  listFileStats,
  loadAllFilesForGraph,
  loadAllSymbolsGroupedByFile,
} from "./sqliteQueries.js";
import { traceReferencesFromStore } from "./traceReferences.js";
import { processVectorQueue } from "./vectorQueue.js";
import { buildWorkspaceConfigResolver } from "./workspaceConfigResolver.js";

const DEFAULT_MAX_FILES = 20_000;
const DEFAULT_MAX_FILE_BYTES = 1_572_864; // 1.5 MiB
const DEFAULT_CONCURRENCY = 6;
const DEFAULT_CACHE_TTL_MS = 5 * 60_000;
const MAX_CONCURRENCY = 16;
const STORE_WRITE_BATCH_SIZE = 40;
/**
 * 增量写入的批次上限——按**内容量**而不是文件数切分。
 *
 * 为什么不能只看文件数：实测每文件 20 chunk × 100KB 时，
 * 40 文件一批的单事务要 9.2 秒，稳定超过 busy_timeout(5000)，
 * 而同一批里若换成 20 个 1KB 小文件只需几十毫秒。文件数不是成本，
 * chunk 数与正文字节才是。
 *
 * 实测（80 文件 × 20 chunk × 100KB）最大单事务耗时：
 *   文件数 batch=40 -> 9212ms  ❌ 超 busy_timeout
 *   文件数 batch=10 -> 4848ms  ✅
 *   文件数 batch= 4 -> 1436ms  ✅
 *   按 chunk 数封顶 80 -> 与 batch=4 同量级，且不受单文件大小影响
 *
 * 取 80：给 1KB 小文件保留足够批量（避免每文件一个事务的额外开销），
 * 同时把 100KB 大文件压到 4 个一批。让出事件循环的成本远低于一次 5s 卡死。
 */
const STORE_WRITE_MAX_CHUNKS_PER_BATCH = 80;
const EDGE_WRITE_BATCH_SIZE = 10_000;
const WAL_CHECKPOINT_BATCH_INTERVAL = 25;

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
}

/**
 * Context Engine V2 协调器：
 * - 单库共享：每个 workspace 对应一份 `<cacheDir>/context-v2.sqlite`（WAL 并发安全）；
 * - 三级增量过滤：`mtimeMs + size` 未变跳过读盘；读盘后 `sha256` 未变跳过 AST 与切片；
 * - 实时增量：`applyFileChanges` 精准更新单个文件与关联图边，触发后台向量增量补算；
 * - 无向量降级：Embedding Provider 缺席/失败时不影响词法 FTS5 + Trigram + AST 图检索。
 */
export class ContextIndexer implements ContextEngine {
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
    if (!state.ready && !state.running) {
      await this.runFullIndex(state);
    } else if (this.isStale(state) && !state.running) {
      this.startBackgroundRefresh(state);
    }
    return executeHybridQuery(state.store, input, {
      embeddingProvider: this.embeddingProvider,
      rerankProvider: this.rerankProvider,
      logger: this.logger,
    });
  }

  async getRepoSymbolMap(input: RepoMapInput): Promise<RepoMapResult> {
    const state = this.ensureState(input.workspacePath);
    this.syncExternalReadyFlag(state);
    if (!state.ready && !state.running) {
      await this.runFullIndex(state);
    } else if (this.isStale(state) && !state.running) {
      this.startBackgroundRefresh(state);
    }
    return buildRepoMapFromStore(state.store, input, this.logger);
  }

  async traceReferences(input: ContextTraceReferencesInput): Promise<ContextTraceReferencesResult> {
    const state = this.ensureState(input.workspacePath);
    this.syncExternalReadyFlag(state);
    if (!state.ready && !state.running) {
      await this.runFullIndex(state);
    } else if (this.isStale(state) && !state.running) {
      this.startBackgroundRefresh(state);
    }
    return traceReferencesFromStore(state.store, input);
  }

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
      this.maybeResumePendingVectors(state);
    }
    const lineage = this.lineage.getStatus(workspacePath);
    const ready = Boolean(state && (state.ready || (stats && stats.fileCount > 0)));
    return {
      workspacePath,
      ready,
      indexing: state ? state.running !== null : false,
      fileCount: stats?.fileCount ?? 0,
      symbolCount: stats?.symbolCount ?? 0,
      chunkCount: stats?.chunkCount ?? 0,
      edgeCount: stats?.edgeCount ?? 0,
      vectorCount: stats?.vectorCount ?? 0,
      vectorEnabled: Boolean(this.embeddingProvider),
      rerankEnabled: Boolean(this.rerankProvider),
      fileSummaryCount: stats?.fileSummaryCount ?? 0,
      fileVectorCount: stats?.fileVectorCount ?? 0,
      cochangeEdgeCount: stats?.cochangeEdgeCount ?? 0,
      backend: "sqlite-v2",
      lastIndexedAt: stats?.lastIndexedAt ?? state?.lastIndexedAt ?? null,
      lineageCommits: lineage.indexedCommits,
      lineageIndexing: lineage.indexing,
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

  async refresh(workspacePath: string): Promise<void> {
    const state = this.ensureState(workspacePath);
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
    if (!state.ready && !state.running) {
      await this.runFullIndex(state);
      return;
    }
    if (state.running) {
      for (const raw of changedRelativePaths) {
        const rel = toWorkspaceRelative(state.workspacePath, raw);
        if (rel) state.pendingPaths.add(rel);
      }
      return;
    }

    const targets = new Set<string>();
    for (const raw of changedRelativePaths) {
      const rel = toWorkspaceRelative(state.workspacePath, raw);
      if (rel) targets.add(rel);
    }
    if (targets.size === 0) return;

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
      // 同样分批：mtime 触碰也要写盘，大目录下同样会形成长事务。
      for (let i = 0; i < touchedMtimes.length; i += STORE_WRITE_BATCH_SIZE * 5) {
        if (this.disposed || state.disposed) return;
        const slice = touchedMtimes.slice(i, i + STORE_WRITE_BATCH_SIZE * 5);
        state.store.runTransaction(() => {
          for (const item of slice) {
            state.store.touchFileMtime(item.filePath, item.mtimeMs);
          }
        });
        await yieldToEventLoop();
      }
    }

    if (!mutated || this.disposed || state.disposed) return;

    // 分批提交并让出事件循环——与 performFullIndex 的做法保持一致。
    //
    // 为什么必须分批：DatabaseSync 是同步的，一个事务期间事件循环完全停摆。
    // 实测一次工具触发的大改动（40 个大文件）单事务要 14.7s，期间定时器
    // 实测最长停 1425ms，用户感受是「编辑完文件发消息界面卡住」。
    //
    // 另一个后果是写锁：单事务一旦超过 busy_timeout(5000)，共用同一个
    // context-v2.sqlite 的另一端（Host 与 Agent 共用索引库）就会抛
    // SQLITE_BUSY，而 CLI 侧的调用点把它 catch 成 undefined —— 索引更新
    // 静默丢失。分批把单事务压到秒级以下，这个窗口基本消失。
    state.store.runTransaction(() => {
      state.store.setMeta("last_indexed_at", String(Date.now()));
    });
    let writeBatchCount = 0;
    for (let i = 0; i < toDelete.length; i += STORE_WRITE_BATCH_SIZE) {
      if (this.disposed || state.disposed) return;
      const slice = toDelete.slice(i, i + STORE_WRITE_BATCH_SIZE);
      state.store.runTransaction(() => {
        for (const del of slice) state.store.deleteFileFtsAndRows(del);
      });
      await yieldToEventLoop();
    }
    for (let i = 0; i < toUpsert.length; ) {
      if (this.disposed || state.disposed) return;
      // 按 chunk 数累加切批：单文件也可能一次带进上千 chunk，
      // 只看文件数会让一个大文件独自顶穿 busy_timeout。
      let chunkBudget = 0;
      let end = i;
      while (end < toUpsert.length && end - i < STORE_WRITE_BATCH_SIZE) {
        const chunks = toUpsert[end]!.payload?.chunks.length ?? 1;
        if (end > i && chunkBudget + chunks > STORE_WRITE_MAX_CHUNKS_PER_BATCH) break;
        chunkBudget += chunks;
        end += 1;
      }
      if (end === i) end = i + 1;
      const slice = toUpsert.slice(i, end);
      i = end;
      state.store.runTransaction(() => {
        for (const item of slice) {
          if (!item.payload) continue;
          state.store.upsertFileInTransaction(item.payload, {
            skipDelete: !existingStats.has(item.payload.meta.filePath),
          });
        }
      });
      writeBatchCount += 1;
      if (writeBatchCount % WAL_CHECKPOINT_BATCH_INTERVAL === 0) {
        state.store.checkpointWal("PASSIVE");
        this.notifyStatus(state.workspacePath);
      }
      await yieldToEventLoop();
    }

    const changedSourceFiles = toUpsert
      .map((u) => u.payload?.meta.filePath)
      .filter((p): p is string => Boolean(p));
    if (changedSourceFiles.length > 0) {
      await this.rebuildEdgesForSubset(state, changedSourceFiles);
    }
    state.lastIndexedAt = Date.now();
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

  private runFullIndex(state: WorkspaceState): Promise<void> {
    if (this.disposed || state.disposed) return Promise.resolve();
    if (state.running) return state.running;
    const run = this.performFullIndex(state)
      .catch((error) => {
        this.logger.warn("context-engine: index refresh failed", error);
      })
      .finally(async () => {
        state.running = null;
        if (state.pendingPaths.size > 0 && !this.disposed && !state.disposed) {
          const queued = [...state.pendingPaths];
          state.pendingPaths.clear();
          await this.applyFileChanges(state.workspacePath, queued).catch(() => undefined);
        }
      });
    state.running = run;
    return run;
  }

  private async performFullIndex(state: WorkspaceState): Promise<void> {
    let scan: ScanResult;
    try {
      scan = await scanWorkspace({
        workspacePath: state.workspacePath,
        maxFiles: this.maxFiles,
        extraIgnore: this.extraIgnore,
        logger: this.logger,
      });
    } catch (error) {
      this.logger.warn("context-engine: workspace scan failed", error);
      return;
    }
    if (this.disposed || state.disposed) return;

    if (scan.truncated) {
      this.logger.warn(
        `context-engine: scan truncated at ${this.maxFiles} files for ${state.workspacePath}`,
      );
    }

    const existingStats = listFileStats(state.store);
    const scannedSet = new Set(scan.files.map((f) => f.path));
    const removedPaths: string[] = [];
    for (const oldPath of existingStats.keys()) {
      if (!scannedSet.has(oldPath)) {
        removedPaths.push(oldPath);
        state.refsByFile.delete(oldPath);
      }
    }

    const outcomes = await mapLimit<ScannedFile, FileProcessOutcome>(
      scan.files,
      this.concurrency,
      (entry) =>
        processWorkspaceFile({
          workspacePath: state.workspacePath,
          entry,
          prev: existingStats.get(entry.path),
          maxFileBytes: this.maxFileBytes,
          logger: this.logger,
        }),
    );
    if (this.disposed || state.disposed) return;

    const updatedPayloads: UpsertFilePayload[] = [];
    const touchedMtimes: Array<{ filePath: string; mtimeMs: number }> = [];
    for (const outcome of outcomes) {
      if (!outcome) continue;
      if (outcome.status === "updated" && outcome.payload) {
        updatedPayloads.push(outcome.payload);
        state.refsByFile.set(outcome.payload.meta.filePath, outcome.references);
      } else if (outcome.status === "deleted") {
        removedPaths.push(outcome.filePath);
        state.refsByFile.delete(outcome.filePath);
      } else if (outcome.status === "hash_matched_mtime" && outcome.mtimeMs !== undefined) {
        touchedMtimes.push({ filePath: outcome.filePath, mtimeMs: outcome.mtimeMs });
      }
    }

    const now = Date.now();
    const goModulePath = await readGoModulePath(state.workspacePath);

    if (
      removedPaths.length > 0 ||
      updatedPayloads.length > 0 ||
      touchedMtimes.length > 0 ||
      !state.ready
    ) {
      // 分批提交并让出事件循环，避免大型工作区首建单次同步事务长期锁死宿主 RPC 与 WAL 膨胀。
      for (let i = 0; i < touchedMtimes.length; i += STORE_WRITE_BATCH_SIZE * 5) {
        if (this.disposed || state.disposed) return;
        const slice = touchedMtimes.slice(i, i + STORE_WRITE_BATCH_SIZE * 5);
        state.store.runTransaction(() => {
          for (const item of slice) state.store.touchFileMtime(item.filePath, item.mtimeMs);
        });
        await yieldToEventLoop();
      }
      for (let i = 0; i < removedPaths.length; i += STORE_WRITE_BATCH_SIZE) {
        if (this.disposed || state.disposed) return;
        const slice = removedPaths.slice(i, i + STORE_WRITE_BATCH_SIZE);
        state.store.runTransaction(() => {
          for (const delPath of slice) state.store.deleteFileFtsAndRows(delPath);
        });
        await yieldToEventLoop();
      }
      let writeBatchCount = 0;
      for (let i = 0; i < updatedPayloads.length; i += STORE_WRITE_BATCH_SIZE) {
        if (this.disposed || state.disposed) return;
        const slice = updatedPayloads.slice(i, i + STORE_WRITE_BATCH_SIZE);
        state.store.runTransaction(() => {
          for (const payload of slice) {
            state.store.upsertFileInTransaction(payload, {
              skipDelete: !existingStats.has(payload.meta.filePath),
            });
          }
        });
        writeBatchCount += 1;
        if (writeBatchCount % WAL_CHECKPOINT_BATCH_INTERVAL === 0) {
          state.store.checkpointWal("PASSIVE");
          this.notifyStatus(state.workspacePath);
        }
        await yieldToEventLoop();
      }
      if (this.disposed || state.disposed) return;
      state.store.runTransaction(() => {
        if (goModulePath) {
          state.store.setMeta("go_module_path", goModulePath);
        } else {
          state.store.db.prepare("DELETE FROM meta WHERE key='go_module_path'").run();
        }
        state.store.setMeta("truncated", scan.truncated ? "1" : "0");
        state.store.setMeta("last_indexed_at", String(now));
      });
    } else {
      state.store.setMeta("last_indexed_at", String(now));
    }

    if (removedPaths.length > 0 || updatedPayloads.length > 0) {
      const shouldRebuildAll =
        allUpdatedOrFullThreshold(updatedPayloads.length, scan.files.length) &&
        state.refsByFile.size >= scan.files.length * 0.5;
      if (shouldRebuildAll) {
        await this.rebuildWorkspaceEdges(state, goModulePath);
      } else if (updatedPayloads.length > 0) {
        await this.rebuildEdgesForSubset(
          state,
          updatedPayloads.map((p) => p.meta.filePath),
          goModulePath,
        );
      }
    } else if (state.store.getStats().edgeCount === 0) {
      await this.rebuildWorkspaceEdges(state, goModulePath);
    }

    state.ready = true;
    state.lastIndexedAt = now;
    state.backgroundResumed = true;
    ensureStructuralFileSummaries(state.store, () => this.disposed || state.disposed);
    state.store.checkpointWal("PASSIVE");
    // 全量索引会删掉大量旧 chunk（文件改名、内容变化），是碎片产生的主要时刻。
    // 在这里做一次有上限的增量回收，避免库随使用无限膨胀。
    state.store.reclaimFreePages();
    this.notifyStatus(state.workspacePath);
    this.scheduleVectorIndexing(state);
  }

  private syncExternalReadyFlag(state: WorkspaceState): void {
    if (state.ready) return;
    const stats = state.store.getStats();
    if (stats.fileCount > 0) {
      state.ready = true;
      state.lastIndexedAt = stats.lastIndexedAt;
    }
  }

  private async rebuildEdgesForSubset(
    state: WorkspaceState,
    sourceFiles: readonly string[],
    knownGoModulePath?: string | null,
  ): Promise<void> {
    if (this.disposed || state.disposed || sourceFiles.length === 0) return;
    const allFiles = loadAllFilesForGraph(state.store);
    if (allFiles.length === 0) return;
    const knownPaths = new Set(allFiles.map((f) => f.path));
    const symbolsByFile = loadAllSymbolsGroupedByFile(state.store);
    const configResolver = await buildWorkspaceConfigResolver(state.workspacePath, [...knownPaths]);
    const goModulePath =
      knownGoModulePath !== undefined ? knownGoModulePath : state.store.getMeta("go_module_path");

    const fileMap = new Map(allFiles.map((f) => [f.path, f]));
    const subsetInputs = sourceFiles
      .map((path) => fileMap.get(path))
      .filter((f): f is NonNullable<typeof f> => Boolean(f))
      .map((file) => ({
        filePath: file.path,
        imports: file.imports,
        references: state.refsByFile.get(file.path) ?? [],
      }));
    if (subsetInputs.length === 0) return;

    const { edges } = resolveAllWorkspaceEdges({
      files: subsetInputs,
      symbolsByFile,
      knownPaths,
      goModulePath,
      configResolver,
    });

    const grouped = new Map<string, import("./contract.js").ContextEdge[]>();
    for (const s of sourceFiles) grouped.set(s, []);
    for (const edge of edges) {
      grouped.get(edge.sourceFile)?.push(edge);
    }
    state.store.runTransaction(() => {
      state.store.replaceEdgesForFiles(grouped);
    });
  }

  private async rebuildWorkspaceEdges(
    state: WorkspaceState,
    knownGoModulePath?: string | null,
  ): Promise<void> {
    if (this.disposed || state.disposed) return;
    const allFiles = loadAllFilesForGraph(state.store);
    if (allFiles.length === 0) return;

    const knownPaths = new Set(allFiles.map((f) => f.path));
    const symbolsByFile = loadAllSymbolsGroupedByFile(state.store);
    const configResolver = await buildWorkspaceConfigResolver(state.workspacePath, [...knownPaths]);
    const goModulePath =
      knownGoModulePath !== undefined ? knownGoModulePath : state.store.getMeta("go_module_path");

    const fileInputs = allFiles.map((file) => ({
      filePath: file.path,
      imports: file.imports,
      references: state.refsByFile.get(file.path) ?? [],
    }));
    const { edges } = resolveAllWorkspaceEdges({
      files: fileInputs,
      symbolsByFile,
      knownPaths,
      goModulePath,
      configResolver,
    });

    state.store.runTransaction(() => {
      state.store.clearAllEdgesInTransaction();
    });
    for (let i = 0; i < edges.length; i += EDGE_WRITE_BATCH_SIZE) {
      if (this.disposed || state.disposed) return;
      const slice = edges.slice(i, i + EDGE_WRITE_BATCH_SIZE);
      state.store.runTransaction(() => {
        state.store.insertEdgesBatchInTransaction(slice);
      });
      await yieldToEventLoop();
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

function allUpdatedOrFullThreshold(updatedCount: number, totalScanned: number): boolean {
  return updatedCount > Math.max(50, totalScanned * 0.5);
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

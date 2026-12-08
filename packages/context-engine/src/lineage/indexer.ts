import { resolve } from "node:path";
import type {
  ContextEngineLogger,
  ContextEngineOptions,
  ContextLineageEnricher,
  ContextLineageQueryInput,
  ContextLineageQueryResult,
} from "../contract.js";
import { readLineageCache, writeLineageCache } from "./cache.js";
import { isGitRepository, listRecentCommits, readCommitDetails } from "./git.js";
import { queryLineageIndex } from "./query.js";
import { applyEnrichment, buildStoredCommit, isNoiseOnlyCommit } from "./summarize.js";
import type { StoredLineageCommit } from "./types.js";

const DEFAULT_MAX_COMMITS = 60;
const HARD_MAX_COMMITS = 200;
/** 为跳过噪声提交预留扫描窗口；扫描与索引都保持有界。 */
const SCAN_MULTIPLIER = 3;
const MAX_SCAN_COMMITS = 200;
/** 同一 workspace 的 refresh 节流，避免连续点击/状态轮询反复跑 git。 */
const REFRESH_THROTTLE_MS = 10_000;
const NOT_REPOSITORY_RETRY_MS = 60_000;
/** 模型增强单次超时；严格的串行执行保证同一时间最多一个模型请求。 */
const ENRICH_TIMEOUT_MS = 45_000;
const MAX_ENRICH_PER_RUN = 5;
const PERSIST_EVERY_COMMITS = 10;

interface LineageWorkspaceState {
  workspacePath: string;
  commits: StoredLineageCommit[];
  bySha: Map<string, StoredLineageCommit>;
  skipped: Set<string>;
  loading: Promise<void> | null;
  running: Promise<void> | null;
  enriching: Promise<void> | null;
  persistTail: Promise<void>;
  lastRefreshAt: number;
  notRepository: boolean;
  generatedAt: number;
  disposed: boolean;
}

/**
 * 增量 Git 历史索引器。
 *
 * 生命周期约定：
 * - 构造不执行 git；第一次 refresh/queryLineage 才读本地缓存。
 * - 缓存按 commit SHA 复用，只有窗口内未见过且未被标记噪声的提交才跑 `git show`。
 * - refresh 的 git 遍历由调用方后台触发；查询只读已有摘要，不等待 git。
 * - 模型增强在确定性索引完成后单独串行运行，可被 dispose 中止，且每轮最多 5 条。
 */
export class LineageIndexer {
  private readonly cacheDir: string | null;
  private readonly maxCommits: number;
  private readonly enricher: ContextLineageEnricher | undefined;
  private readonly onDidUpdate: ((workspacePath: string) => void) | undefined;
  private readonly logger: ContextEngineLogger;
  private readonly states = new Map<string, LineageWorkspaceState>();
  private readonly abort = new AbortController();
  private disposed = false;

  constructor(options: ContextEngineOptions = {}) {
    this.cacheDir = options.cacheDir ? resolve(options.cacheDir) : null;
    const requested = Math.floor(options.lineage?.maxCommits ?? DEFAULT_MAX_COMMITS);
    this.maxCommits = Math.min(HARD_MAX_COMMITS, Math.max(1, requested));
    this.enricher = options.lineage?.enricher;
    this.onDidUpdate = options.lineage?.onDidUpdate;
    this.logger = options.logger ?? { debug: () => undefined, warn: () => undefined };
  }

  async queryLineage(input: ContextLineageQueryInput): Promise<ContextLineageQueryResult> {
    if (this.disposed) {
      return { items: [], total: 0, indexedCommits: 0 };
    }
    const state = this.ensureState(input.workspacePath);
    if (state.loading) {
      await state.loading;
    }
    if (state.notRepository) {
      return { items: [], total: 0, indexedCommits: 0 };
    }
    // 查询只读当前摘要；缺失/过期时后台补齐，绝不让 git 拖慢调用方。
    if (this.shouldRefresh(state)) {
      this.kickRefresh(state);
    }
    return queryLineageIndex(state.commits, input);
  }

  /** 增量刷新；调用方可以 await，但 ContextService 只把它当作后台任务。 */
  async refresh(workspacePath: string): Promise<void> {
    if (this.disposed) return;
    const state = this.ensureState(workspacePath);
    if (state.loading) {
      await state.loading;
    }
    if (this.disposed || state.disposed) return;
    if (state.running) {
      return state.running;
    }
    if (Date.now() - state.lastRefreshAt < this.throttleMs(state)) {
      return;
    }
    state.lastRefreshAt = Date.now();

    const run = this.performRefresh(state)
      .catch((error) => {
        this.logger.warn("context-engine: lineage refresh failed", error);
      })
      .finally(() => {
        state.running = null;
        this.notify(state);
      });
    state.running = run;
    return run;
  }

  getStatus(workspacePath: string): { indexedCommits: number; indexing: boolean } {
    const state = this.states.get(resolve(workspacePath));
    return {
      indexedCommits: state && !state.notRepository ? state.commits.length : 0,
      indexing: this.disposed
        ? false
        : Boolean(state && (state.loading || state.running || state.enriching)),
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.abort.abort();
    const pending: Promise<unknown>[] = [];
    for (const state of this.states.values()) {
      state.disposed = true;
      if (state.loading) pending.push(state.loading);
      if (state.running) pending.push(state.running);
      if (state.enriching) pending.push(state.enriching);
      pending.push(state.persistTail);
    }
    this.states.clear();
    await Promise.allSettled(pending);
  }

  private throttleMs(state: LineageWorkspaceState): number {
    return state.notRepository ? NOT_REPOSITORY_RETRY_MS : REFRESH_THROTTLE_MS;
  }

  private shouldRefresh(state: LineageWorkspaceState): boolean {
    if (state.running || this.disposed || state.disposed) {
      return false;
    }
    return Date.now() - state.lastRefreshAt >= this.throttleMs(state);
  }

  private kickRefresh(state: LineageWorkspaceState): void {
    void this.refresh(state.workspacePath).catch((error) => {
      this.logger.debug("context-engine: background lineage refresh failed", error);
    });
  }

  private ensureState(workspacePath: string): LineageWorkspaceState {
    if (this.disposed) {
      throw new Error("context lineage indexer is disposed");
    }
    const resolvedPath = resolve(workspacePath);
    const existing = this.states.get(resolvedPath);
    if (existing) {
      return existing;
    }
    const state: LineageWorkspaceState = {
      workspacePath: resolvedPath,
      commits: [],
      bySha: new Map(),
      skipped: new Set(),
      loading: null,
      running: null,
      enriching: null,
      persistTail: Promise.resolve(),
      lastRefreshAt: 0,
      notRepository: false,
      generatedAt: 0,
      disposed: false,
    };
    this.states.set(resolvedPath, state);
    const loading = this.loadCache(state).finally(() => {
      state.loading = null;
    });
    state.loading = loading;
    return state;
  }

  private async loadCache(state: LineageWorkspaceState): Promise<void> {
    if (!this.cacheDir) return;
    try {
      const cache = await readLineageCache(this.cacheDir, state.workspacePath, this.logger);
      if (!cache || state.disposed || this.disposed) return;
      state.commits = cache.commits;
      state.bySha = new Map(cache.commits.map((commit) => [commit.sha, commit]));
      state.skipped = new Set(cache.skipped);
      state.generatedAt = cache.generatedAt;
    } catch (error) {
      this.logger.warn("context-engine: failed to load lineage cache", error);
    }
  }

  private async performRefresh(state: LineageWorkspaceState): Promise<void> {
    const signal = this.abort.signal;
    if (signal.aborted) return;

    const repository = await isGitRepository(state.workspacePath, signal);
    if (this.disposed || state.disposed || signal.aborted) return;
    if (!repository) {
      state.notRepository = true;
      // 不清理磁盘缓存：workspace 暂时不可用（网络盘/权限）时保持可恢复；
      // 内存查询由 notRepository 直接返回空，避免给出可能失效的历史。
      return;
    }
    state.notRepository = false;

    const scanLimit = Math.min(
      MAX_SCAN_COMMITS,
      Math.max(this.maxCommits + 10, this.maxCommits * SCAN_MULTIPLIER),
    );
    const metadataList = await listRecentCommits(state.workspacePath, scanLimit, signal);
    if (!metadataList) {
      this.logger.debug(`context-engine: git log unavailable for ${state.workspacePath}`);
      return;
    }
    if (this.disposed || state.disposed || signal.aborted) return;

    const selected: StoredLineageCommit[] = [];
    let newCount = 0;
    for (const metadata of metadataList) {
      if (selected.length >= this.maxCommits) break;
      if (this.disposed || state.disposed || signal.aborted) return;

      const cached = state.bySha.get(metadata.sha);
      if (cached) {
        selected.push(cached);
        continue;
      }
      if (state.skipped.has(metadata.sha)) {
        continue;
      }

      const details = await readCommitDetails(state.workspacePath, metadata.sha, signal);
      if (!details) {
        // 单条提交读取失败不缓存：下一轮 refresh 重试，不污染其它提交。
        this.logger.debug(`context-engine: lineage skipped unreadable commit ${metadata.shortSha}`);
        continue;
      }
      if (isNoiseOnlyCommit(details)) {
        state.skipped.add(metadata.sha);
        continue;
      }

      const commit = buildStoredCommit(metadata, details);
      state.bySha.set(commit.sha, commit);
      selected.push(commit);
      newCount += 1;
      if (newCount % PERSIST_EVERY_COMMITS === 0) {
        // 中途落盘时保留尚未访问到的旧缓存条目，避免中断后把已索引提交从磁盘抹掉。
        state.commits = rehydrate(mergeWithCached(state.commits, selected), state.bySha);
        await this.persist(state);
      }
    }

    // 并发的模型增强可能已替换同一 SHA 的条目；以 bySha 的最新版本为准再冻结窗口。
    state.commits = rehydrate(selected, state.bySha);
    state.bySha = new Map(state.commits.map((commit) => [commit.sha, commit]));
    // skipped 只保留本次扫描窗口内的 SHA，避免分支切换后集合无限增长。
    const scannedShas = new Set(metadataList.map((metadata) => metadata.sha));
    state.skipped = new Set([...state.skipped].filter((sha) => scannedShas.has(sha)));
    state.generatedAt = Date.now();
    await this.persist(state);

    if (!this.disposed && !state.disposed) {
      void this.startEnrichment(state);
    }
  }

  private startEnrichment(state: LineageWorkspaceState): Promise<void> {
    if (!this.enricher || this.disposed || state.disposed) {
      return Promise.resolve();
    }
    if (state.enriching) {
      return state.enriching;
    }
    const run = this.performEnrichment(state)
      .catch((error) => {
        this.logger.warn("context-engine: lineage enrichment failed", error);
      })
      .finally(() => {
        state.enriching = null;
        this.notify(state);
      });
    state.enriching = run;
    return run;
  }

  private async performEnrichment(state: LineageWorkspaceState): Promise<void> {
    const enricher = this.enricher;
    if (!enricher) return;

    const candidates = state.commits
      .filter((commit) => !commit.enriched && commit.excerpt.length > 0)
      .slice(0, MAX_ENRICH_PER_RUN);

    for (const candidate of candidates) {
      if (this.disposed || state.disposed || this.abort.signal.aborted) return;
      // refresh 可能已替换窗口；只增强当前仍在缓存里的同一 SHA。
      const current = state.bySha.get(candidate.sha);
      if (!current || current.enriched) continue;

      const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(ENRICH_TIMEOUT_MS)]);
      let enrichment;
      try {
        enrichment = await enricher({
          workspacePath: state.workspacePath,
          signal,
          commit: {
            sha: current.sha,
            shortSha: current.shortSha,
            subject: current.subject,
            body: current.body,
            files: current.files,
            modules: current.modules,
            symbols: current.symbols,
            edgeCases: current.edgeCases,
            intent: current.intent,
            summary: current.summary,
            excerpt: current.excerpt,
          },
        });
      } catch (error) {
        // 模型侧失败时停止本轮，避免对剩余候选连续打无谓请求；下次 refresh 再试。
        this.logger.debug("context-engine: lineage enrichment request failed", error);
        return;
      }
      if (this.disposed || state.disposed || this.abort.signal.aborted) return;
      if (!enrichment) {
        // 没有可用模型：本轮整批跳过，保持确定性摘要。
        return;
      }

      const updated = applyEnrichment(current, enrichment);
      const index = state.commits.findIndex((commit) => commit.sha === updated.sha);
      if (index >= 0) {
        state.commits[index] = updated;
      }
      state.bySha.set(updated.sha, updated);
      await this.persist(state);
    }
  }

  private persist(state: LineageWorkspaceState): Promise<void> {
    if (!this.cacheDir) return Promise.resolve();
    // 串行化写入：确定性索引与模型增强可能交替触发，避免旧快照覆盖新结果。
    state.persistTail = state.persistTail.then(
      () => this.writeSnapshot(state),
      () => this.writeSnapshot(state),
    );
    return state.persistTail;
  }

  private async writeSnapshot(state: LineageWorkspaceState): Promise<void> {
    if (!this.cacheDir || this.disposed || state.disposed) return;
    await writeLineageCache(
      this.cacheDir,
      state.workspacePath,
      {
        generatedAt: state.generatedAt || Date.now(),
        skipped: [...state.skipped],
        commits: state.commits,
      },
      this.logger,
    );
  }

  private notify(state: LineageWorkspaceState): void {
    if (this.disposed || state.disposed) return;
    try {
      this.onDidUpdate?.(state.workspacePath);
    } catch (error) {
      this.logger.warn("context-engine: lineage status listener failed", error);
    }
  }
}

/** 中途落盘快照：新窗口在前，尚未访问到的旧缓存追加在后，避免中断丢进度。 */
function mergeWithCached(
  previous: readonly StoredLineageCommit[],
  selected: readonly StoredLineageCommit[],
): StoredLineageCommit[] {
  const selectedShas = new Set(selected.map((commit) => commit.sha));
  const merged = [...selected];
  for (const commit of previous) {
    if (selectedShas.has(commit.sha)) continue;
    merged.push(commit);
    if (merged.length >= HARD_MAX_COMMITS) break;
  }
  return merged;
}

/** 同 SHA 以 bySha 的最新对象为准，避免后台增强的更新被并发 refresh 的旧引用覆盖。 */
function rehydrate(
  commits: readonly StoredLineageCommit[],
  bySha: ReadonlyMap<string, StoredLineageCommit>,
): StoredLineageCommit[] {
  return commits.map((commit) => bySha.get(commit.sha) ?? commit);
}

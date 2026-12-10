import { resolve } from "node:path";
import type {
  ContextEngineLogger,
  ContextEngineOptions,
  ContextLineageEnricher,
  ContextLineageQueryInput,
  ContextLineageQueryResult,
} from "../contract.js";
import type { ContextSqliteStore } from "../sqliteStore.js";
import { isGitRepository, listRecentCommits, readCommitDetails } from "./git.js";
import { queryLineageIndex } from "./query.js";
import { readLineageFromStore, writeLineageToStore } from "./sqlitePersistence.js";
import { applyEnrichment, buildStoredCommit, isNoiseOnlyCommit } from "./summarize.js";
import type { StoredLineageCommit } from "./types.js";

const DEFAULT_MAX_COMMITS = 60;
const HARD_MAX_COMMITS = 200;
const SCAN_MULTIPLIER = 3;
const MAX_SCAN_COMMITS = 200;
const REFRESH_THROTTLE_MS = 10_000;
const NOT_REPOSITORY_RETRY_MS = 60_000;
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
  lastLoadedDataVersion: number;
  notRepository: boolean;
  generatedAt: number;
  disposed: boolean;
}

export type LineageStoreResolver = (workspacePath: string) => ContextSqliteStore | null;

/**
 * 增量 Git 历史索引器（V2）：
 * 持久化复用工作区 `context-v2.sqlite` 中的 `lineage_commits` 与 `lineage_skipped`，
 * 支持 `data_version` 感知跨进程变更，不阻塞主链路或占用独立 JSON 文件。
 */
export class LineageIndexer {
  private readonly maxCommits: number;
  private readonly enricher: ContextLineageEnricher | undefined;
  private readonly onDidUpdate: ((workspacePath: string) => void) | undefined;
  private readonly logger: ContextEngineLogger;
  private readonly resolveStore: LineageStoreResolver | undefined;
  private readonly states = new Map<string, LineageWorkspaceState>();
  private readonly abort = new AbortController();
  private disposed = false;

  constructor(
    options: ContextEngineOptions = {},
    resolveStore?: LineageStoreResolver,
  ) {
    const requested = Math.floor(options.lineage?.maxCommits ?? DEFAULT_MAX_COMMITS);
    this.maxCommits = Math.min(HARD_MAX_COMMITS, Math.max(1, requested));
    this.enricher = options.lineage?.enricher;
    this.onDidUpdate = options.lineage?.onDidUpdate;
    this.logger = options.logger ?? { debug: () => undefined, warn: () => undefined };
    this.resolveStore = resolveStore;
  }

  async queryLineage(input: ContextLineageQueryInput): Promise<ContextLineageQueryResult> {
    if (this.disposed) {
      return { items: [], total: 0, indexedCommits: 0 };
    }
    const state = this.ensureState(input.workspacePath);
    if (state.loading) await state.loading;
    this.syncExternalStoreIfChanged(state);
    if (state.notRepository) {
      return { items: [], total: 0, indexedCommits: 0 };
    }
    if (this.shouldRefresh(state)) {
      this.kickRefresh(state);
    }
    return queryLineageIndex(state.commits, input);
  }

  async refresh(workspacePath: string): Promise<void> {
    if (this.disposed) return;
    const state = this.ensureState(workspacePath);
    if (state.loading) await state.loading;
    this.syncExternalStoreIfChanged(state);
    if (this.disposed || state.disposed) return;
    if (state.running) return state.running;
    if (Date.now() - state.lastRefreshAt < this.throttleMs(state)) return;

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
    if (state) this.syncExternalStoreIfChanged(state);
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
    if (state.running || this.disposed || state.disposed) return false;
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
    if (existing) return existing;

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
      lastLoadedDataVersion: -1,
      notRepository: false,
      generatedAt: 0,
      disposed: false,
    };
    this.states.set(resolvedPath, state);
    const loading = Promise.resolve()
      .then(() => this.loadFromStore(state))
      .finally(() => {
        state.loading = null;
      });
    state.loading = loading;
    return state;
  }

  private loadFromStore(state: LineageWorkspaceState): void {
    if (!this.resolveStore || state.disposed || this.disposed) return;
    try {
      const store = this.resolveStore(state.workspacePath);
      if (!store) return;
      const ver = store.getDataVersion();
      const snapshot = readLineageFromStore(store);
      state.lastLoadedDataVersion = ver;
      if (snapshot.commits.length === 0 && snapshot.skipped.length === 0) return;
      state.commits = snapshot.commits;
      state.bySha = new Map(snapshot.commits.map((c) => [c.sha, c]));
      state.skipped = new Set(snapshot.skipped);
      state.generatedAt = snapshot.generatedAt;
    } catch (error) {
      this.logger.warn("context-engine: failed to load sqlite lineage", error);
    }
  }

  private syncExternalStoreIfChanged(state: LineageWorkspaceState): void {
    if (!this.resolveStore || state.disposed || this.disposed || state.running) return;
    try {
      const store = this.resolveStore(state.workspacePath);
      if (!store) return;
      const ver = store.getDataVersion();
      if (ver !== state.lastLoadedDataVersion) {
        this.loadFromStore(state);
      }
    } catch {
      // 忽略瞬态只读探测错误
    }
  }

  private async performRefresh(state: LineageWorkspaceState): Promise<void> {
    const signal = this.abort.signal;
    if (signal.aborted) return;

    const repository = await isGitRepository(state.workspacePath, signal);
    if (this.disposed || state.disposed || signal.aborted) return;
    if (!repository) {
      state.notRepository = true;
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
      if (state.skipped.has(metadata.sha)) continue;

      const details = await readCommitDetails(state.workspacePath, metadata.sha, signal);
      if (!details) {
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
        state.commits = rehydrate(mergeWithCached(state.commits, selected), state.bySha);
        await this.persist(state);
      }
    }

    state.commits = rehydrate(selected, state.bySha);
    state.bySha = new Map(state.commits.map((c) => [c.sha, c]));
    const scannedShas = new Set(metadataList.map((m) => m.sha));
    state.skipped = new Set([...state.skipped].filter((sha) => scannedShas.has(sha)));
    state.generatedAt = Date.now();
    await this.persist(state);

    if (!this.disposed && !state.disposed) {
      void this.startEnrichment(state);
    }
  }

  private startEnrichment(state: LineageWorkspaceState): Promise<void> {
    if (!this.enricher || this.disposed || state.disposed) return Promise.resolve();
    if (state.enriching) return state.enriching;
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
        this.logger.debug("context-engine: lineage enrichment request failed", error);
        return;
      }
      if (this.disposed || state.disposed || this.abort.signal.aborted) return;
      if (!enrichment) return;

      const updated = applyEnrichment(current, enrichment);
      const index = state.commits.findIndex((c) => c.sha === updated.sha);
      if (index >= 0) state.commits[index] = updated;
      state.bySha.set(updated.sha, updated);
      await this.persist(state);
    }
  }

  private persist(state: LineageWorkspaceState): Promise<void> {
    if (!this.resolveStore) return Promise.resolve();
    state.persistTail = state.persistTail.then(
      () => this.writeSnapshot(state),
      () => this.writeSnapshot(state),
    );
    return state.persistTail;
  }

  private writeSnapshot(state: LineageWorkspaceState): void {
    if (!this.resolveStore || this.disposed || state.disposed) return;
    const store = this.resolveStore(state.workspacePath);
    if (!store) return;
    writeLineageToStore(store, state.commits, [...state.skipped]);
    state.lastLoadedDataVersion = store.getDataVersion();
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

function mergeWithCached(
  previous: readonly StoredLineageCommit[],
  selected: readonly StoredLineageCommit[],
): StoredLineageCommit[] {
  const selectedShas = new Set(selected.map((c) => c.sha));
  const merged = [...selected];
  for (const commit of previous) {
    if (selectedShas.has(commit.sha)) continue;
    merged.push(commit);
    if (merged.length >= HARD_MAX_COMMITS) break;
  }
  return merged;
}

function rehydrate(
  commits: readonly StoredLineageCommit[],
  bySha: ReadonlyMap<string, StoredLineageCommit>,
): StoredLineageCommit[] {
  return commits.map((c) => bySha.get(c.sha) ?? c);
}

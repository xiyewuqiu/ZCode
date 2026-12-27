import { resolve } from "node:path";
import type {
  ContextEngineLogger,
  ContextEngineOptions,
  ContextLineageEnricher,
  ContextLineageQueryInput,
  ContextLineageQueryResult,
} from "../contract.js";
import { withModelTimeout } from "../embeddingClient.js";
import { resolveWorkspaceIndexKey } from "../indexRegistry.js";
import type { ContextSqliteStore } from "../sqliteStore.js";
import { isGitRepository, listRecentCommits, readCommitDetails, readLineageHead } from "./git.js";
import { queryLineageIndex } from "./query.js";
import { readLineageFromStore, readLineageRevision, writeLineageToStore } from "./sqlitePersistence.js";
import { applyEnrichment, buildStoredCommit, isNoiseOnlyCommit } from "./summarize.js";
import type { StoredLineageCommit } from "./types.js";

const DEFAULT_MAX_COMMITS = 60;
const HARD_MAX_COMMITS = 200;
const SCAN_MULTIPLIER = 3;
const REFRESH_THROTTLE_MS = 10_000;
const NOT_REPOSITORY_RETRY_MS = 60_000;
const ENRICH_TIMEOUT_MS = 45_000;
const MAX_ENRICH_PER_RUN = 5;
const MAX_ENRICH_ATTEMPTS = 3;
const MAX_COMMIT_READ_ATTEMPTS = 3;
const PERSIST_EVERY_COMMITS = 10;

type Publication = "published" | "stopped" | { nextHead: string };

interface LineageRun {
  controller: AbortController;
  signal: AbortSignal;
  owners: Map<AbortSignal | undefined, { wait: Promise<void>; onAbort: () => void }>;
  scan: Promise<void> | null;
  enrichment: Promise<void> | null;
  done: Promise<void>;
  resolveDone: () => void;
}

interface LineageWorkspaceState {
  workspacePath: string;
  commits: StoredLineageCommit[];
  bySha: Map<string, StoredLineageCommit>;
  skipped: Set<string>;
  source: { store: ContextSqliteStore; version: number; revision: string | null } | null;
  run: LineageRun | null;
  lastRefreshAt: number;
  lastSignal?: AbortSignal;
  notRepository: boolean;
  enrichmentAttempts: Map<string, number>;
  commitReadAttempts: Map<string, number>;
}

export type LineageStoreResolver = (workspacePath: string) => ContextSqliteStore | null;

/**
 * 每个工作树只有一个运行代：读已有快照 → 按 HEAD 复用 SHA → 分批提交 → 可选模型增强。
 * SQLite 是同步事务，提交成功后才替换可查询快照；不让待写队列或模型持有第二份可发布状态。
 */
export class LineageIndexer {
  private readonly maxCommits: number;
  private readonly enricher: ContextLineageEnricher | undefined;
  private readonly onDidUpdate: ((workspacePath: string) => void) | undefined;
  private readonly logger: ContextEngineLogger;
  private readonly resolveStore: LineageStoreResolver | undefined;
  private readonly states = new Map<string, LineageWorkspaceState>();
  private disposePromise: Promise<void> | null = null;

  constructor(options: ContextEngineOptions = {}, resolveStore?: LineageStoreResolver) {
    const requested = Math.floor(options.lineage?.maxCommits ?? DEFAULT_MAX_COMMITS);
    this.maxCommits = Number.isNaN(requested)
      ? DEFAULT_MAX_COMMITS : Math.min(HARD_MAX_COMMITS, Math.max(1, requested));
    this.enricher = options.lineage?.enricher;
    this.onDidUpdate = options.lineage?.onDidUpdate;
    this.logger = options.logger ?? { debug: () => undefined, warn: () => undefined };
    this.resolveStore = resolveStore;
  }

  async queryLineage(
    input: ContextLineageQueryInput,
    options?: { signal?: AbortSignal; allowRefresh?: boolean },
  ): Promise<ContextLineageQueryResult> {
    if (this.disposePromise) return { items: [], total: 0, indexedCommits: 0 };
    const state = this.ensureState(input.workspacePath);
    // 暂停时仍须认领其他进程已提交的快照（包括清空），但不能启动 Git、模型或写入。
    this.syncExternalStoreIfChanged(state);
    if (options?.allowRefresh !== false && !options?.signal?.aborted &&
        !this.throttled(state) && (!state.run || state.run.signal.aborted)) {
      // 非仓库也要允许节流到期后重新探测，否则在原目录 git init 后查询永远无法恢复。
      void this.refresh(state.workspacePath, options).catch((error) => {
        this.logger.debug("context-engine: background lineage refresh failed", error);
      });
    }
    return queryLineageIndex(state.notRepository ? [] : state.commits, input);
  }

  async refresh(workspacePath: string, options?: { signal?: AbortSignal }): Promise<void> {
    if (this.disposePromise || options?.signal?.aborted) return;
    const state = this.ensureState(workspacePath);
    // 仅查询触发的后台探测受节流；显式刷新必须看见刚发生的提交或分支改写。
    this.syncExternalStoreIfChanged(state);
    const store = state.source?.store;
    if (this.resolveStore && !store) return;
    while (state.run) {
      const previous = state.run;
      if (!previous.signal.aborted && previous.scan) return this.joinScan(previous, options?.signal);
      // 旧模型也可能正在执行发布前的 Git 检查。等进程退出后重新准入，不能直接沿用
      // 第一个唤醒者的 Promise：它的信号也可能已撤销，或与本次请求来自不同调用方。
      previous.controller.abort();
      await Promise.allSettled([previous.scan, previous.enrichment]);
      if (this.disposePromise || options?.signal?.aborted) return;
      this.syncExternalStoreIfChanged(state);
      // 退出期间若句柄已被摘下或换绑，旧请求不能借用新实例继续执行。
      if (state.source?.store !== store) return;
    }
    if (this.disposePromise || options?.signal?.aborted) return;

    const controller = new AbortController();
    const completed = Promise.withResolvers<void>();
    const run: LineageRun = {
      controller,
      signal: controller.signal,
      owners: new Map(),
      scan: null,
      enrichment: null,
      done: completed.promise,
      resolveDone: () => completed.resolve(),
    };
    state.run = run;
    state.lastSignal = run.signal;
    state.lastRefreshAt = Date.now();
    // 先登记任务再进入异步执行体，避免同步回调重入 dispose 时漏掉本代。
    run.scan = Promise.resolve()
      .then(() => this.performRefresh(state, run))
      .catch((error) => {
        if (this.isCurrent(state, run)) this.logger.warn("context-engine: lineage refresh failed", error);
      })
      .finally(() => this.finish(state, run, "scan"));
    return this.joinScan(run, options?.signal);
  }

  private joinScan(run: LineageRun, signal?: AbortSignal): Promise<void> {
    // 已撤销的调用方不应占住这一代；这也是注册监听前的 abort 竞态保护。
    if (signal?.aborted) return Promise.resolve();
    // 全量构建和历史查询可共用一次扫描，但不能把首个调用方的取消权交给整个工作树。
    // 同一工作区信号只订阅一次；扫描返回后仍保留订阅，暂停还要能中止可选摘要。
    const existing = run.owners.get(signal);
    if (existing) return existing.wait;
    const cancelled = Promise.withResolvers<void>();
    const onAbort = () => {
      run.owners.delete(signal);
      // 仍有其他调用方时只结束自己的等待；最后一位等待 Git 真正退出，再归还互斥权。
      if (run.owners.size) cancelled.resolve();
      else run.controller.abort();
    };
    const wait = Promise.race([run.scan!, cancelled.promise]);
    run.owners.set(signal, { wait, onAbort });
    signal?.addEventListener("abort", onAbort, { once: true });
    // addEventListener 不会为已经 aborted 的 signal 追发事件；补一次复核，避免
    // 取消发生在上面的检查与监听注册之间时，调用方永久等到 Git 超时。
    if (signal?.aborted) onAbort();
    return wait;
  }

  getStatus(workspacePath: string, committedCount?: number): { indexedCommits: number; indexing: boolean } {
    if (this.disposePromise) return { indexedCommits: 0, indexing: false };
    // 轮询只观察运行令牌。同步检索缓存会加载提交正文、重置重试记录甚至 abort 在途任务，
    // 不能把它放到状态读面。完整状态调用方已在统计共变边的同一条 SELECT 中取得提交数。
    const state = this.states.get(resolveWorkspaceIndexKey(workspacePath));
    if (committedCount === undefined && this.resolveStore) {
      // 单独的 Git 状态读取也只借现有句柄，不为一个计数重扫代码表。
      const store = this.resolveStore(resolve(workspacePath));
      if (!store) return { indexedCommits: 0, indexing: false };
      const count = store.db.prepare("SELECT COUNT(*) AS n FROM lineage_commits").get()?.n;
      if (typeof count !== "number") throw new Error("context-engine: invalid lineage commit count");
      committedCount = count;
    }
    return {
      indexedCommits: state?.notRepository ? 0 : Math.min(this.maxCommits, committedCount ?? state?.commits.length ?? 0),
      indexing: Boolean(state?.run && !state.run.signal.aborted),
    };
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    const closing = Promise.withResolvers<void>();
    this.disposePromise = closing.promise;
    const pending: Promise<void>[] = [];
    for (const { run } of this.states.values()) {
      if (!run) continue;
      // scan 完成后才可能登记 enrichment；等待 run.done 覆盖这段动态交接，
      // dispose 不能在 Git 已停但模型增强仍在途时提前向上层报已关闭。
      pending.push(run.done);
      run.controller.abort();
    }
    this.states.clear();
    void Promise.allSettled(pending).then(() => closing.resolve());
    return closing.promise;
  }

  private throttled(state: LineageWorkspaceState): boolean {
    // 新全量、暂停和取消都会撤销工作区信号；继续不能被上一代的时间戳吞掉。
    if (!state.lastSignal || state.lastSignal.aborted) return false;
    const interval = state.notRepository ? NOT_REPOSITORY_RETRY_MS : REFRESH_THROTTLE_MS;
    return Date.now() - state.lastRefreshAt < interval;
  }

  private ensureState(workspacePath: string): LineageWorkspaceState {
    // 运行态和 SQLite 使用同一个工作树键；仅执行 Git 时使用原路径，不能按共享的 .git 目录合并。
    const key = resolveWorkspaceIndexKey(workspacePath);
    const existing = this.states.get(key);
    if (existing) return existing;
    const state: LineageWorkspaceState = {
      workspacePath: resolve(workspacePath),
      commits: [],
      bySha: new Map(),
      skipped: new Set(),
      source: null,
      run: null,
      lastRefreshAt: 0,
      notRepository: false,
      enrichmentAttempts: new Map(),
      commitReadAttempts: new Map(),
    };
    this.states.set(key, state);
    return state;
  }

  private syncExternalStoreIfChanged(state: LineageWorkspaceState): void {
    if (!this.resolveStore || this.disposePromise) return;
    const store = this.resolveStore(state.workspacePath);
    if (!store) {
      // 句柄被摘下后，旧代不再拥有查询或发布权；不能只清 source，仍把旧提交当作新库的命中。
      state.source = null;
      state.commits = [];
      state.bySha.clear();
      state.skipped.clear();
      state.enrichmentAttempts.clear();
      state.commitReadAttempts.clear();
      state.lastRefreshAt = 0;
      state.notRepository = false;
      state.run?.controller.abort();
      return;
    }
    const version = store.getDataVersion();
    const source = state.source;
    // PRAGMA data_version 不记录同一连接的提交。只读查询也要认领新摘要和空快照，
    // 不能等下次有写冲突才发现另一位使用同一句柄的写者已换代。
    if (source?.store === store && version === source.version && source.revision === readLineageRevision(store)) return;
    const snapshot = readLineageFromStore(store);
    // 文件、向量也共用这份 SQLite，只有历史换代才能撤销在途的增强请求。
    if (source?.store === store && source.revision === snapshot.revision &&
        snapshot.commits.length === state.bySha.size && snapshot.skipped.length === state.skipped.size &&
        snapshot.commits.every((commit) => state.bySha.get(commit.sha)?.enriched === commit.enriched) &&
        snapshot.skipped.every((sha) => state.skipped.has(sha))) {
      source.version = version;
      return;
    }
    if (source && source.store !== store) {
      state.enrichmentAttempts.clear();
      state.commitReadAttempts.clear();
      state.lastRefreshAt = 0;
      state.notRepository = false;
    }
    state.source = { store, version, revision: snapshot.revision };
    state.commits = snapshot.commits.slice(0, this.maxCommits);
    state.bySha = new Map(snapshot.commits.map((commit) => [commit.sha, commit]));
    state.skipped = new Set(snapshot.skipped);
    if (state.commits.length) state.notRepository = false;
    // abort 监听器可同步重入查询，先发布整份新快照，不能让它再看到旧 revision。
    if (source) state.run?.controller.abort();
  }

  private async performRefresh(state: LineageWorkspaceState, run: LineageRun): Promise<void> {
    if (!this.isCurrent(state, run)) return;
    const { signal } = run;
    const repository = await isGitRepository(state.workspacePath, signal);
    if (!this.isCurrent(state, run)) return;
    state.notRepository = !repository;
    if (!repository) return;

    let head = await readLineageHead(state.workspacePath, signal);
    if (!this.isCurrent(state, run) || head === null) return;
    const result = await this.scanHead(state, run, head);
    if (!this.isCurrent(state, run) || result === "stopped") return;
    if (result !== "published") {
      head = result.nextHead;
      if (!(await this.rescanMovedHead(state, run, head)) || !this.isCurrent(state, run)) return;
    }
    for (const sha of state.enrichmentAttempts.keys()) {
      if (!state.bySha.has(sha)) state.enrichmentAttempts.delete(sha);
    }
    if (!this.enricher) return;
    const scannedHead = head;
    run.enrichment = Promise.resolve()
      .then(() => this.performEnrichment(state, run, scannedHead))
      .catch((error) => {
        if (this.isCurrent(state, run)) this.logger.warn("context-engine: lineage enrichment failed", error);
      })
      .finally(() => this.finish(state, run, "enrichment"));
  }

  private async rescanMovedHead(state: LineageWorkspaceState, run: LineageRun, head: string): Promise<boolean> {
    // 扫描期间收到的刷新已经合并到本代。只丢弃旧批会连新分支的刷新意图一起丢掉；
    // 用复核时读到的 SHA 串行补扫一次。若仍在切换则退出并让下次查询绕过节流。
    if (!this.isCurrent(state, run)) return false;
    const result = await this.scanHead(state, run, head);
    if (typeof result === "object") run.controller.abort();
    return result === "published";
  }

  private async scanHead(state: LineageWorkspaceState, run: LineageRun, head: string): Promise<Publication> {
    const { signal } = run;
    const scanLimit = Math.min(
      HARD_MAX_COMMITS,
      Math.max(this.maxCommits + 10, this.maxCommits * SCAN_MULTIPLIER),
    );
    const metadata = head ? await listRecentCommits(state.workspacePath, scanLimit, signal, head) : [];
    if (!this.isCurrent(state, run)) return "stopped";
    if (!metadata) {
      this.logger.debug(`context-engine: git log unavailable for ${state.workspacePath}`);
      return "stopped";
    }

    // 重写分支后只复用本次 log 仍可达的 SHA。中间批也按新顺序补齐、裁到配置上限，
    // 不把旧分支尾部拼回去；未提交的新对象和噪声判断留在本代，取消时一起丢弃。
    const scanned = new Set(metadata.map((item) => item.sha));
    const skipped = new Set([...state.skipped].filter((sha) => scanned.has(sha)));
    const available = new Map(state.bySha);
    const snapshot = () => metadata.flatMap(({ sha }) => available.get(sha) ?? []).slice(0, this.maxCommits);
    for (const sha of state.commitReadAttempts.keys()) {
      if (!scanned.has(sha)) state.commitReadAttempts.delete(sha);
    }
    let selected = 0;
    let added = 0;
    for (const item of metadata) {
      if (selected >= this.maxCommits) break;
      if (available.has(item.sha)) {
        selected += 1;
        continue;
      }
      const attempts = state.commitReadAttempts.get(item.sha) ?? 0;
      if (skipped.has(item.sha) || attempts >= MAX_COMMIT_READ_ATTEMPTS) continue;
      const details = await readCommitDetails(state.workspacePath, item.sha, signal);
      if (!this.isCurrent(state, run)) return "stopped";
      if (!details) {
        state.commitReadAttempts.set(item.sha, attempts + 1);
        this.logger.debug(`context-engine: lineage skipped unreadable commit ${item.shortSha}`);
        continue;
      }
      state.commitReadAttempts.delete(item.sha);
      if (isNoiseOnlyCommit(details)) {
        skipped.add(item.sha);
        continue;
      }
      available.set(item.sha, buildStoredCommit(item, details));
      selected += 1;
      added += 1;
      if (added % PERSIST_EVERY_COMMITS === 0 && selected < this.maxCommits) {
        const result = await this.publish(state, run, head, snapshot(), skipped);
        if (result !== "published") return result;
        if (!this.isCurrent(state, run)) return "stopped";
      }
    }
    return this.publish(state, run, head, snapshot(), skipped);
  }

  private async performEnrichment(state: LineageWorkspaceState, run: LineageRun, head: string): Promise<void> {
    const enricher = this.enricher;
    if (!enricher) return;
    const candidates = state.commits.filter((commit) =>
      !commit.enriched && commit.excerpt && (state.enrichmentAttempts.get(commit.sha) ?? 0) < MAX_ENRICH_ATTEMPTS,
    ).slice(0, MAX_ENRICH_PER_RUN);
    for (const current of candidates) {
      if (!this.ownsSnapshot(state, run)) return;
      const attempts = state.enrichmentAttempts.get(current.sha) ?? 0;
      let enrichment;
      try {
        // 自定义模型可能不响应 abort。只让请求参与竞速，迟到的 resolve/reject 都接触不到库。
        enrichment = await withModelTimeout(ENRICH_TIMEOUT_MS, run.signal, (signal) => enricher({
          workspacePath: state.workspacePath,
          signal,
          commit: {
            sha: current.sha,
            shortSha: current.shortSha,
            subject: current.subject,
            body: current.body,
            files: [...current.files],
            modules: [...current.modules],
            symbols: [...current.symbols],
            edgeCases: [...current.edgeCases],
            intent: current.intent,
            summary: current.summary,
            excerpt: current.excerpt,
          },
        }));
      } catch (error) {
        if (!this.isCurrent(state, run)) return;
        this.logger.debug("context-engine: lineage enrichment request failed", error);
      }
      // 失败同样是异步结果：外部已换代时，连新快照的重试额度也不能扣。
      if (!this.ownsSnapshot(state, run) || state.bySha.get(current.sha) !== current) return;
      const updated = enrichment ? applyEnrichment(current, enrichment) : current;
      if (updated === current) {
        state.enrichmentAttempts.set(current.sha, attempts + 1);
        return;
      }
      const commits = state.commits.map((commit) => commit === current ? updated : commit);
      const result = await this.publish(state, run, head, commits, state.skipped);
      if (result !== "published") {
        // 模型等待期间发生 checkout 时只校正当前分支的确定性历史，不重放旧候选和模型请求。
        if (result !== "stopped") await this.rescanMovedHead(state, run, result.nextHead);
        return;
      }
    }
  }

  private async publish(
    state: LineageWorkspaceState,
    run: LineageRun,
    head: string,
    commits: StoredLineageCommit[],
    skipped: ReadonlySet<string>,
  ): Promise<Publication> {
    if (!this.isCurrent(state, run)) return "stopped";
    // git show 和模型都可能跨过 checkout/rebase；用固定 HEAD 读取，在发布边界重新确认。
    const currentHead = await readLineageHead(state.workspacePath, run.signal);
    // 即使本批 SHA 全部复用、不会进入写事务，也不能拿旧快照继续启动增强或发布进度。
    if (currentHead === null || !this.ownsSnapshot(state, run)) return "stopped";
    if (currentHead !== head) return { nextHead: currentHead };
    const source = state.source;
    const changed = state.bySha.size !== commits.length || commits.some((c) => state.bySha.get(c.sha) !== c) ||
      state.skipped.size !== skipped.size || [...skipped].some((sha) => !state.skipped.has(sha));
    if (source && changed) {
      const revision = writeLineageToStore(source.store, commits, [...skipped], {
        expectedRevision: source.revision,
        previous: state.bySha,
        isCurrent: () => this.isCurrent(state, run) && state.source === source,
      });
      if (!revision) {
        // 另一连接已提交新代，当前批次和后续增强都失去发布权，不能换用新代号继续写。
        run.controller.abort();
        this.syncExternalStoreIfChanged(state);
        return "stopped";
      }
      source.revision = revision;
    }
    if (!this.isCurrent(state, run)) return "stopped";
    state.commits = commits;
    state.bySha = new Map(commits.map((commit) => [commit.sha, commit]));
    state.skipped = new Set(skipped);
    return "published";
  }

  private isCurrent(state: LineageWorkspaceState, run: LineageRun): boolean {
    return !this.disposePromise && state.run === run && !run.signal.aborted &&
      (!this.resolveStore || this.resolveStore(state.workspacePath) === state.source?.store);
  }

  private ownsSnapshot(state: LineageWorkspaceState, run: LineageRun): boolean {
    if (!this.isCurrent(state, run)) return false;
    this.syncExternalStoreIfChanged(state);
    return this.isCurrent(state, run);
  }

  private finish(state: LineageWorkspaceState, run: LineageRun, task: "scan" | "enrichment"): void {
    if (state.run !== run) {
      // 旧代的 finally 不能碰新代状态，但它仍必须让 dispose 释放自己等待的句柄。
      run.resolveDone();
      return;
    }
    run[task] = null;
    let notify = false;
    try {
      notify = this.ownsSnapshot(state, run);
    } catch (error) {
      // 状态复核失败也必须释放互斥位和订阅，不能让后续刷新一直加入已结束的任务。
      run.controller.abort();
      this.logger.warn("context-engine: cannot verify lineage snapshot", error);
    }
    if (!run.scan && !run.enrichment) {
      state.run = null;
      // 节流只认历史代自己的令牌。若保存后调用方（例如代码索引批次）才被撤销，
      // 不能把该撤销泄漏成下一次 Git 查询的强制刷新；真正被暂停/替换的代其自身已 aborted。
      state.lastSignal = run.signal;
      for (const [signal, owner] of run.owners) signal?.removeEventListener("abort", owner.onAbort);
      run.owners.clear();
      run.resolveDone();
    }
    if (!notify) return;
    try {
      this.onDidUpdate?.(state.workspacePath);
    } catch (error) {
      this.logger.warn("context-engine: lineage status listener failed", error);
    }
  }
}

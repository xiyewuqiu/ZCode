import { watch, type FSWatcher } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  INDEX_SETTINGS_FILE,
  createContextEngine,
  forgetIndexEntry,
  getIndexEnablementId,
  readIndexDeletionTarget,
  resolveWorkspaceIndexKey,
  setIndexEnabled,
  testEmbeddingProviderConnection,
  testRerankProviderConnection,
  type ContextEmbeddingProvider,
  type ContextEngine,
  type ContextEngineLogger,
  type ContextEngineOptions,
  type ContextEngineRetrievalConfig,
  type ContextFileSummaryEnricher,
  type ContextIndexLifecycle,
  type ContextLineageEnricher,
  type ContextRerankProvider,
  type WorkspaceIndexEntry,
} from "@zcode/context-engine";
import type {
  ContextEmbeddingSettings,
  ContextEmbeddingTestResult,
  ContextIndexRootInfo,
  ContextLineageQueryInput,
  ContextLineageQueryResult,
  ContextQueryInput,
  ContextQueryResult,
  ContextRerankSettings,
  ContextRerankTestResult,
  ContextStatusSnapshot,
  ContextTraceReferencesInput,
  ContextTraceReferencesResult,
  RepoMapInput,
  RepoMapResult,
} from "@zcode/shared";
import { isRemoteWorkspaceIdentity } from "@zcode/shared";
import { resolveSharedContextIndexRootDir } from "@zcode/shared/node";
import { Emitter, Event, type IDisposable } from "@zcode/rpc";
import { getDataBaseDir } from "#src/paths.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type { IFileWatcherService } from "#src/fileWatcher/fileWatcher.js";
import type { IContextService } from "./context.js";
import {
  CONTEXT_DB_FILE,
  createIndexStorage,
  idleSnapshot,
  resolveIndexState,
  resolveReadyChannels,
  toSnapshot,
  type IndexStorage,
} from "./indexStorage.js";

const log = createServiceLogger("context-service");

/**
 * 每个 Host 进程允许驻留的 workspace 引擎数。
 * 引擎只在被使用时创建；超出上限按最近使用淘汰空闲引擎，避免 engines Map 随访问过的
 * workspace 数量无界增长（缓存索引本体在磁盘，淘汰后可重新加载）。
 */
const MAX_WORKSPACE_ENGINES = 8;
const WATCH_DEBOUNCE_MS = 250;
const IGNORED_WATCH_SEGMENTS = new Set([
  ".git",
  "node_modules",
  "dist",
  "out",
  ".zcode",
  ".next",
  "target",
  "build",
  ".turbo",
  "__pycache__",
  ".venv",
]);

interface WorkspaceWatchState {
  watcherId: string | null;
  subscription: IDisposable | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  pendingRelPaths: Set<string>;
  needsFullRefresh: boolean;
  disposed: boolean;
  /** watch() 尚未完成时，退休必须等待它解析并主动 unwatch，避免幽灵监听。 */
  setupPromise: Promise<void>;
}

interface EngineEntry {
  engine: ContextEngine;
  workspaceKey: string;
  /** 只接收过冷暂停/取消的实例没有打开库，零值不能冲掉磁盘上的历史摘要。 */
  activated: boolean;
  /** 开关条目的代标识；跨进程关闭再开启后，旧引擎不得继续写盘。 */
  enablementId: string;
  generation: number;
  lastUsed: number;
  /** 正在使用该引擎的调用数（含后台索引）；非 0 时不能被淘汰。 */
  active: number;
  /** 保留抑制意图的实例不能被 LRU 换掉。取消期间的事件在 Host 防抖之前就须丢弃。 */
  lifecyclePinned: "pause" | "cancel" | null;
  /** 退休即封准入；最后一个借用者归还时开始一次性释放 watcher 和 engine。 */
  retired: PromiseWithResolvers<void> | null;
  disposing: boolean;
  watchCleanupPromise: Promise<void> | null;
  watchState: WorkspaceWatchState | null;
}

/**
 * 引擎生命周期以特性探测方式接入：内核导出 `ContextIndexLifecycle`，旧引擎没有方法时
 * 管理页的暂停/继续/取消会自动隐藏，不需要第二套接口定义。
 */
type LifecycleAction = keyof ContextIndexLifecycle;

export interface ContextService extends IContextService {
  /** 仅供同 Host 的增强器比对开关代；不进入 RPC 快照，也不因读取创建引擎。 */
  readIndexEnablementId(workspacePath: string): string | undefined;
  /** 运行期热更新量化语义向量、Rerank 精排与文件 AI 摘要配置（Settings 变更或销毁时由 Host 调用）。 */
  updateRetrievalConfig(config: ContextEngineRetrievalConfig): void;
  /** 释放所有 workspace 的索引与文件监听；由 Host 的 dispose 生命周期调用。 */
  dispose(): Promise<void>;
}

export interface CreateContextServiceOptions {
  /** 测试或宿主自定义引擎工厂；缺省使用 `@zcode/context-engine`。 */
  createEngine?: (
    options: ContextEngineOptions,
    canWrite?: () => boolean,
  ) => ContextEngine;
  /** 可选模型增强；只在 Host 能解析 enhancerModel 时注入。 */
  lineageEnricher?: ContextLineageEnricher;
  /** 可选文件职责摘要增强；按限额给高优先级源码生成双语摘要。 */
  fileSummaryEnricher?: ContextFileSummaryEnricher;
  /** 初始文件摘要增强开关（缺省开启）。 */
  contextualSummariesEnabled?: boolean;
  /** 可选 Host 文件监听服务；注入后自动对已激活工作区执行增量重索。 */
  fileWatcherService?: Pick<IFileWatcherService, "watch" | "unwatch" | "onDynamicChange">;
  /** 可选初始语义向量提供方；缺失时自动使用三路混合检索。 */
  embeddingProvider?: ContextEmbeddingProvider | null;
  /** 可选初始交叉重排提供方；缺失时自动跳过 Rerank 保留 RRF。 */
  rerankProvider?: ContextRerankProvider | null;
  /** 可选从安全凭据库读取当前已存 Embedding API Key（测试连接时缺省兜底）。 */
  loadEmbeddingApiKey?: () => Promise<string | undefined>;
  /** 可选从安全凭据库读取当前已存 Rerank API Key（测试连接时缺省兜底）。 */
  loadRerankApiKey?: () => Promise<string | undefined>;
  /** 可选覆盖测试语义向量连通性实现。 */
  testEmbeddingConnection?: (
    settings: ContextEmbeddingSettings,
    apiKey?: string,
  ) => Promise<ContextEmbeddingTestResult>;
  /** 可选覆盖测试交叉重排连通性实现。 */
  testRerankConnection?: (
    settings: ContextRerankSettings,
    apiKey?: string,
  ) => Promise<ContextRerankTestResult>;
  /** 可选网络 fetch（注入代理 / NoProxy / CA TLS 配置）。 */
  fetch?: typeof globalThis.fetch;
}

function isWorkspacePath(path: string): boolean {
  // RPC 已选定所属 Host。把 identity 交给 resolve 会在本进程 cwd 下授权、创建甚至删除另一份索引。
  return typeof path === "string" && !!path.trim() && !path.includes("\0") && !isRemoteWorkspaceIdentity(path.trim());
}

function shouldIgnoreChangedPath(relPosixPath: string): boolean {
  const normalized = relPosixPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!normalized) return false;
  return normalized.split("/").some((segment) => IGNORED_WATCH_SEGMENTS.has(segment));
}

/**
 * Context Engine 的 Host 侧服务（V2）。
 *
 * - 与 CLI 共享 `{dataBaseDir}/.zcode/v2/context-index` SQLite WAL 根目录；
 * - 对已激活的工作区开启递归文件监听 + 防抖增量重索；
 * - 支持运行期热插拔量化语义向量提供方（Ollama / OpenAI 兼容）。
 */
export function createContextService(options: CreateContextServiceOptions = {}): ContextService {
  // Windows 路径大小写别名共用开关和 SQLite，也必须共用命令链、引擎与释放屏障。
  // 哈希只用作本 Host 的表键；交给引擎、监听器和 RPC 的仍是实际路径。
  const engines = new Map<string, EngineEntry>();
  const entryFor = (path: string) => isWorkspacePath(path) ? engines.get(resolveWorkspaceIndexKey(path)) : undefined;
  /** 同步工厂也可能重入查询或关闭；尚未交给 engines 的资源由创建者负责归还。 */
  const creating = new Map<string, Promise<void>>();
  const retiredEntries = new Set<EngineEntry>();
  const pendingSummaries = new Set<Promise<void>>();
  let registryWatcher: FSWatcher | undefined;
  const emitter = new Emitter<{ id: string; snapshot: ContextStatusSnapshot }>();
  const statusSubscriptions = new WeakMap<(snapshot: ContextStatusSnapshot) => void, IDisposable>();
  // 仅在同步分发期间持有快照。同一工作区的监听器若重入并推送新状态，外层分发
  // 恢复时不能把旧的 building 送到已经看到 paused 的后续订阅者，其他工作区不受影响。
  const dispatching = new Map<string, ContextStatusSnapshot>();
  const fireStatus = (snapshot: ContextStatusSnapshot): boolean => {
    const id = resolveWorkspaceIndexKey(snapshot.workspacePath);
    dispatching.set(id, snapshot);
    try {
      emitter.fire({ id, snapshot });
      return !disposed && dispatching.get(id) === snapshot;
    } finally {
      dispatching.delete(id);
    }
  };
  const logger: ContextEngineLogger = {
    debug: (...args: unknown[]) => log.debug(undefined, ...args),
    warn: (...args: unknown[]) => log.warn(undefined, ...args),
  };
  const createEngine = options.createEngine ?? createContextEngine;
  let activeEmbeddingProvider: ContextEmbeddingProvider | null = options.embeddingProvider ?? null;
  let activeRerankProvider: ContextRerankProvider | null = options.rerankProvider ?? null;
  let activeContextualSummariesEnabled = options.contextualSummariesEnabled ?? true;
  let retrievalRevision = 0;
  let disposed = false;
  let disposePromise: Promise<void> | null = null;
  let usageClock = 0;
  let generationClock = 0;
  // 关闭态删除前后 enablementId 都为空，不能仅靠它识别跨过清盘点的冷读。
  let deletionRevision = 0;
  /** 索引根由 Host 启动时确定；跨进程迁移未具备一致切换基础，运行期不改它。 */
  const indexRootDir = resolveSharedContextIndexRootDir({
    dataBaseDir: getDataBaseDir(),
    env: process.env,
  });
  /** 摘要/占用/根目录统计等磁盘读面；根目录用取值函数，迁移后自动指向新根。 */
  const storage: IndexStorage = createIndexStorage(() => indexRootDir);

  /** 只附加本次准入/读面复核过的开关，不能在投影时另读一代去配旧快照。 */
  const markSnapshotEnabled = (
    snapshot: ContextStatusSnapshot,
    enabled: boolean,
  ): ContextStatusSnapshot => ({ ...snapshot, indexEnabled: enabled });

  const assertServiceActive = (): void => {
    if (disposed) throw new Error("context service is disposed");
  };

  /** 同一工作区的生命周期命令共用一条链；失败不阻断后续显式命令。 */
  const workspaceCommandChains = new Map<string, Promise<unknown>>();
  const enqueueWorkspaceCommand = <T>(
    workspacePath: string,
    command: (path: string) => Promise<T>,
  ): Promise<T> => {
    if (disposed) return Promise.reject(new Error("context service is disposed"));
    // resolve("") 会变成 Host 的 cwd。尤其删除不能绕过注册表对空目标的拒绝。
    if (!isWorkspacePath(workspacePath)) return Promise.reject(new Error("workspacePath is required"));
    const path = resolve(workspacePath);
    const key = resolveWorkspaceIndexKey(path);
    const previous = workspaceCommandChains.get(key);
    // 先占位，防止同步状态订阅重入；空链直接准入，不能让同栈后到的查询越过暂停。
    const task = Promise.withResolvers<T>();
    workspaceCommandChains.set(key, task.promise);
    const run = async (): Promise<void> => {
      try {
        assertServiceActive();
        task.resolve(await command(path));
      } catch (error) {
        task.reject(error);
      } finally {
        if (workspaceCommandChains.get(key) === task.promise) workspaceCommandChains.delete(key);
      }
    };
    if (previous) void previous.then(run, run);
    else void run();
    return task.promise;
  };

  const isCurrentEntry = (workspacePath: string, entry: EngineEntry): boolean =>
    !disposed && !entry.retired && entryFor(workspacePath) === entry &&
    currentEnablement(entry.workspaceKey) === entry.enablementId;

  /**
   * 摘要只是列表加速器，但不能让退休代的异步写覆盖新代。
   * 直接把写入交给存储队列；占用统计也必须在同一队列内完成，不能先读后排队。
   */
  const persistSummarySnapshot = (
    workspacePath: string,
    snapshot: ContextStatusSnapshot,
    entry: EngineEntry,
  ): void => {
    const pending = storage.writeSummary(
      workspacePath, snapshot, undefined, () => isCurrentEntry(workspacePath, entry),
    );
    // 引擎可能已被关闭或淘汰，dispose 不能只从仍驻留的工作区推断待写摘要。
    pendingSummaries.add(pending);
    void pending.then(
      () => pendingSummaries.delete(pending),
      (error: unknown) => {
        pendingSummaries.delete(pending);
        log.warn(undefined, "写入工作区索引摘要失败", {
          workspacePath,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );
  };

  const clearWatchChanges = (ws: WorkspaceWatchState): void => {
    if (ws.debounceTimer) clearTimeout(ws.debounceTimer);
    ws.debounceTimer = null;
    ws.pendingRelPaths.clear();
    ws.needsFullRefresh = false;
  };

  const stopWatchState = (entry: EngineEntry): Promise<void> => {
    const ws = entry.watchState;
    if (!ws) return entry.watchCleanupPromise ?? Promise.resolve();
    entry.watchState = null;
    ws.disposed = true;
    clearWatchChanges(ws);
    const cleanup = (async () => {
      // 只由停止路径解除订阅。watch 迟到或订阅抛错时也在同一个屏障里归还 id，
      // 不能让 setup 的降级 catch 把 unwatch 失败吞成“已停止”。
      await ws.setupPromise;
      try {
        ws.subscription?.dispose();
      } finally {
        if (ws.watcherId !== null) await options.fileWatcherService?.unwatch({ id: ws.watcherId });
      }
    })();
    entry.watchCleanupPromise = cleanup;
    return cleanup;
  };

  const disposeRetiredEntryIfIdle = (entry: EngineEntry): void => {
    const retirement = entry.retired;
    if (!retirement || entry.active !== 0 || entry.disposing) return;
    entry.disposing = true;
    const release = async (): Promise<void> => {
      // 退订失败也必须尝试关库；保留两个失败，不能让后一个异常掩盖前一个。
      const errors: unknown[] = [];
      try {
        await stopWatchState(entry);
      } catch (error) {
        errors.push(error);
      }
      try {
        await entry.engine.dispose();
      } catch (error) {
        errors.push(error);
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw new AggregateError(errors, "Failed to release workspace index");
    };
    void release().then(retirement.resolve, retirement.reject);
  };

  const closeRegistryWatcher = (): void => {
    const watcher = registryWatcher;
    registryWatcher = undefined;
    watcher?.close();
  };

  const retireEntry = (entry: EngineEntry): Promise<void> => {
    if (entry.retired) return entry.retired.promise;
    const retirement = Promise.withResolvers<void>();
    entry.retired = retirement;
    const key = resolveWorkspaceIndexKey(entry.workspaceKey);
    if (engines.get(key) === entry) engines.delete(key);
    retiredEntries.add(entry);
    // 被动撤权和 LRU 没有等待者，仍需观察失败；显式关闭/删除等待原承诺，不能吞错。
    void retirement.promise.then(
      () => retiredEntries.delete(entry),
      (error: unknown) => {
        retiredEntries.delete(entry);
        log.warn(undefined, "释放 Context Engine 失败", error);
      },
    );
    if (!engines.size) closeRegistryWatcher();
    void stopWatchState(entry).catch((error: unknown) => {
      log.warn(undefined, "停止工作区索引监听失败", error);
    });
    // 先摘表再取消：cancel 可同步推送或重入 dispose，且构建本身也持有 active。
    try {
      (entry.engine as Partial<ContextIndexLifecycle>).cancel?.(entry.workspaceKey);
    } catch (error) {
      log.warn(undefined, "退休工作区索引时取消构建失败", error);
    }
    disposeRetiredEntryIfIdle(entry);
    return retirement.promise;
  };

  const finishEntryUse = (entry: EngineEntry, use: "operation" | "status" = "operation"): void => {
    entry.active -= 1;
    disposeRetiredEntryIfIdle(entry);
    // 状态轮询只归还借用，不因列表顺序触发 LRU 淘汰或停掉其他工作区的监听。
    if (use === "operation") trimEngines();
  };

  /** 淘汰判据必须是无异常的：trimEngines 在操作 finally 里执行，不能覆盖原调用的结果。 */
  const isEvictable = (entry: EngineEntry): boolean => {
    const key = entry.workspaceKey;
    if (entry.active !== 0 || !isCurrentEntry(key, entry) || entry.lifecyclePinned) return false;
    try {
      const status = entry.engine.getStatus(key);
      // 代码、向量和 Git 历史任务分别上报，不能在可选队列仍运行时淘汰引擎。
      if (entry.retired || status.indexState === "paused" || status.indexing || status.vectorIndexing) return false;
      return !(status.lineageIndexing ?? entry.engine.getLineageStatus(key).indexing);
    } catch {
      return false;
    }
  };

  /**
   * 只淘汰空闲且未在索引的引擎。退休先摘 Map，再由统一门闩一次性释放 watcher/engine。
   */
  const trimEngines = (): void => {
    if (disposed || engines.size <= MAX_WORKSPACE_ENGINES) return;
    const candidates = [...engines.values()].sort((left, right) => left.lastUsed - right.lastUsed);
    for (const entry of candidates) {
      if (engines.size <= MAX_WORKSPACE_ENGINES) break;
      // 前一实例的取消回调可能同步借用后续候选者，必须到淘汰当下才判断。
      if (isEvictable(entry) && entry.active === 0 && !entry.retired) void retireEntry(entry);
    }
  };

  const liveSnapshot = (workspacePath: string, entry: EngineEntry): ContextStatusSnapshot =>
    markSnapshotEnabled(
      toSnapshot(workspacePath, entry.engine.getStatus(entry.workspaceKey), Boolean(entry.watchState?.subscription)),
      true,
    );

  const publishStatus = (
    workspacePath: string,
    entry: EngineEntry,
  ): ContextStatusSnapshot | undefined => {
    if (!isCurrentEntry(workspacePath, entry)) return;
    const snapshot = liveSnapshot(workspacePath, entry);
    // 读 SQLite 期间别的窗口也能提交关开。摘要的写入守卫不能替代事件发布前的复核。
    if (!isCurrentEntry(workspacePath, entry)) return;
    if (entry.activated) persistSummarySnapshot(workspacePath, snapshot, entry);
    if (entry.retired || disposed || !fireStatus(snapshot)) return;
    // 本地监听器可同步关闭服务或切换工作区，不把旧代快照作为动作回执。
    return isCurrentEntry(workspacePath, entry) ? snapshot : undefined;
  };

  const emitStatus = (workspacePath: string, entry: EngineEntry): void => {
    try {
      publishStatus(workspacePath, entry);
    } catch (error) {
      log.warn(undefined, "发布索引状态失败", error);
    }
  };

  const startWatchForWorkspace = (workspaceKey: string, entry: EngineEntry): void => {
    const watcherService = options.fileWatcherService;
    // 上次订阅失败后也必须先等旧 id 真正归还，再允许重试挂监听。
    if (!watcherService || entry.watchState || entry.watchCleanupPromise || !isCurrentEntry(workspaceKey, entry)) return;

    // watch 本身可以同步重入关停。必须先公布屏障，再把控制权交给外部服务。
    const setup = Promise.withResolvers<void>();
    const watchState: WorkspaceWatchState = {
      watcherId: null,
      subscription: null,
      debounceTimer: null,
      pendingRelPaths: new Set(),
      needsFullRefresh: false,
      disposed: false,
      setupPromise: setup.promise,
    };
    entry.watchState = watchState;
    const isWatching = () => entry.watchState === watchState && !watchState.disposed &&
      isCurrentEntry(workspaceKey, entry);
    const releaseWatch = (): void => {
      if (entry.watchState !== watchState) return;
      const cleanup = stopWatchState(entry);
      void cleanup.then(
        () => {
          if (!entry.retired && entry.watchCleanupPromise === cleanup) entry.watchCleanupPromise = null;
        },
        (error: unknown) => log.warn(undefined, "工作区索引监听清理失败", error),
      );
    };

    const flushWatchChanges = (): void => {
      watchState.debounceTimer = null;
      if (!isWatching()) return;
      // 同批只要有一次根目录变化，具体文件列表就不再完整。只发一个根通知，
      // 交给内核按自动任务排队；显式 refresh 会错误解除用户的暂停或取消。
      const relPaths = watchState.needsFullRefresh ? ["."] : [...watchState.pendingRelPaths];
      clearWatchChanges(watchState);
      if (relPaths.length === 0) return;
      // Host 底层 watcher 失效也会发最后一条根通知再释放 id。保留这次刷新，但不能
      // 永远把这个空订阅报告为 watching 或挡住下一次显式使用时重新挂监听。
      if (relPaths[0] === "." && watchState.watcherId !== null) {
        try {
          if (watcherService.onDynamicChange(watchState.watcherId) === Event.None) releaseWatch();
        } catch (error) {
          releaseWatch();
          log.warn(undefined, "工作区索引监听已失效", error);
        }
      }
      void applyChanges(entry, relPaths).catch((error: unknown) => {
        log.debug(undefined, "增量更新工作区索引失败", {
          workspacePath: workspaceKey,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    };

    const subscribe = async (): Promise<void> => {
      try {
        // 跨窗口快速关开不会经过本窗口的命令链。只等旧监听归还，不等旧查询结束。
        const key = resolveWorkspaceIndexKey(workspaceKey);
        const previous = [...retiredEntries].flatMap((old) =>
          old.watchCleanupPromise && resolveWorkspaceIndexKey(old.workspaceKey) === key
            ? [old.watchCleanupPromise] : [],
        );
        if (previous.length) await waitForCleanup(previous);
        if (!isWatching()) return;
        const { id } = await watcherService.watch({ path: workspaceKey, recursive: true });
        // 即使已在等待 watch 的过程中退休，id 也必须交还给 stopWatchState。
        watchState.watcherId = id;
        if (!isWatching()) return;
        const changes = watcherService.onDynamicChange(id);
        if (changes === Event.None) throw new Error("workspace watcher closed before subscription");
        if (!isWatching()) return;
        watchState.subscription = changes((event) => {
          if (!isWatching() || entry.lifecyclePinned === "cancel") return;
          if (event.dirPath && entryFor(event.dirPath) !== entry) return;
          // changedPath 缺失和明确指向工作区根（relative 返回空串）都不是无效事件。
          const rel = event.changedPath && event.changedPath !== "."
            ? relative(workspaceKey, resolve(workspaceKey, event.changedPath)).split(sep).join("/")
            : "";
          if (!rel) {
            watchState.needsFullRefresh = true;
            watchState.pendingRelPaths.clear();
          } else {
            // 只拒绝真正越界的段或不同盘符；..foo 仍是合法的工作区内文件。
            if (isAbsolute(rel) || rel === ".." || rel.startsWith("../") || shouldIgnoreChangedPath(rel)) return;
            if (!watchState.needsFullRefresh) watchState.pendingRelPaths.add(rel);
          }
          if (watchState.debounceTimer) clearTimeout(watchState.debounceTimer);
          watchState.debounceTimer = setTimeout(flushWatchChanges, WATCH_DEBOUNCE_MS);
        });
        if (isWatching()) emitStatus(workspaceKey, entry);
      } catch (error: unknown) {
        if (!watchState.disposed) {
          // 清理会等待 setupPromise，此处不能反向等待它。
          releaseWatch();
          log.warn(undefined, "开启工作区索引监听失败，退回手动与查询刷新", {
            workspacePath: workspaceKey,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        setup.resolve();
      }
    };
    void subscribe();
  };

  const currentEnablement = (key: string): string | undefined => {
    const enablementId = getIndexEnablementId(indexRootDir, key);
    const entry = entryFor(key);
    // 跨进程关闭未必会在本窗口触发命令。发现撤销时先摘下旧实例，不能在 disabled
    // 分支提前返回、让 watcher 和 SQLite 句柄一直占到下次启用；在途引用仍按原规则归还。
    if (entry && entry.enablementId !== enablementId) void retireEntry(entry);
    return enablementId;
  };

  /**
   * 空闲窗口没有查询或文件事件来触发守卫，仍可能一直占着另一窗口准备删除的 SQLite。
   * 开关是 rename 替换的，只监听已存在的根目录；通知仅唤醒复核，不作为授权事实。
   */
  const observeRegistry = (): void => {
    if (disposed || registryWatcher || !engines.size) return;
    try {
      const watcher = watch(indexRootDir, { persistent: false }, (_event, name) => {
        if (registryWatcher !== watcher || (name && name.toLowerCase() !== INDEX_SETTINGS_FILE)) return;
        for (const entry of [...engines.values()]) currentEnablement(entry.workspaceKey);
      });
      registryWatcher = watcher;
      watcher.on("error", (error) => {
        if (registryWatcher !== watcher) return;
        closeRegistryWatcher();
        log.warn(undefined, "索引开关监听中断，继续按请求核对授权", error);
        for (const entry of [...engines.values()]) currentEnablement(entry.workspaceKey);
      });
    } catch (error) {
      log.warn(undefined, "无法监听索引开关，继续按请求核对授权", error);
    }
  };

  const getEngineEntry = (workspacePath: string, expectedEnablementId?: string): EngineEntry => {
    assertServiceActive();
    if (!isWorkspacePath(workspacePath)) throw new Error("workspacePath is required");
    const key = resolve(workspacePath);
    const enablementId = currentEnablement(key);
    if (expectedEnablementId !== undefined && expectedEnablementId !== enablementId) {
      throw new Error("workspace index authorization changed");
    }
    if (!enablementId) {
      throw new Error(
        "workspace index is disabled; enable it in Settings → Context Engine before using index-backed queries",
      );
    }
    assertServiceActive(); // 退休旧代时的 cancel 可能同步触发关闭。
    const existing = entryFor(key);
    if (existing) {
      // 旧代引擎的取消回调也能重入这里，不用外层较早读到的授权覆盖它刚登记的新代。
      if (existing.retired || existing.enablementId !== enablementId) {
        throw new Error("workspace index authorization changed");
      }
      existing.lastUsed = ++usageClock;
      observeRegistry();
      return existing;
    }
    const id = resolveWorkspaceIndexKey(key);
    if (creating.has(id)) throw new Error("workspace index creation is already in progress");
    const generation = ++generationClock;
    // 同一次启用内也会发生 LRU 换代或 Host 退出，单查开关会让已摘表的旧实例继续写入。
    const canWrite = (): boolean => {
      const current = engines.get(id);
      return current?.generation === generation && isCurrentEntry(key, current);
    };
    const onUpdate = (path: string): void => {
      const current = engines.get(id);
      if (current?.generation !== generation || entryFor(path) !== current) return;
      emitStatus(current.workspaceKey, current);
      // 向量/历史任务可晚于最后一次查询退出，不能等下一次业务调用再收回空闲实例。
      if (!current.retired && current.active === 0) trimEngines();
    };
    const creation = Promise.withResolvers<void>();
    creating.set(id, creation.promise);
    let entry: EngineEntry | undefined;
    try {
      const engine = createEngine(
        {
          cacheDir: indexRootDir,
          logger,
          embeddingProvider: activeEmbeddingProvider,
          rerankProvider: activeRerankProvider,
          ...(options.fileSummaryEnricher
            ? { fileSummaryEnricher: options.fileSummaryEnricher }
            : {}),
          contextualSummariesEnabled: activeContextualSummariesEnabled,
          onDidUpdateStatus: onUpdate,
          lineage: {
            ...(options.lineageEnricher ? { enricher: options.lineageEnricher } : {}),
            onDidUpdate: onUpdate,
          },
        },
        canWrite,
      );
      entry = {
        engine, workspaceKey: key, enablementId, generation,
        lastUsed: ++usageClock, active: 0, activated: false, lifecyclePinned: null,
        retired: null, disposing: false, watchCleanupPromise: null, watchState: null,
      };
      // 工厂尚未返回时 dispose 只能看到创建屏障，不能在关停后再把新引擎挂回表中。
      assertServiceActive();
      engines.set(id, entry);
      observeRegistry();
      return entry;
    } finally {
      creating.delete(id);
      creation.resolve(disposed && entry ? retireEntry(entry) : undefined);
    }
  };

  const useEntry = async <T>(
    entry: EngineEntry,
    operation: (engine: ContextEngine, entry: EngineEntry) => Promise<T>,
  ): Promise<T> => {
    assertServiceActive();
    if (!isCurrentEntry(entry.workspaceKey, entry)) throw new Error("workspace index authorization changed");
    entry.active += 1;
    try {
      return await operation(entry.engine, entry);
    } finally {
      // 同步抛错与异步拒绝必须走同一个归还点，否则 delete/dispose 会一直等着旧引用。
      finishEntryUse(entry);
    }
  };

  const applyChanges = (entry: EngineEntry, paths: readonly string[]): Promise<void> =>
    useEntry(entry, async (engine) => {
      try {
        await engine.applyFileChanges(entry.workspaceKey, paths);
      } finally {
        emitStatus(entry.workspaceKey, entry);
      }
    });

  const activateEntry = (entry: EngineEntry): void => {
    // 先借用再执行可重入的 watch；返回时若已退休，不得再向旧引擎提交请求。
    startWatchForWorkspace(entry.workspaceKey, entry);
    if (!isCurrentEntry(entry.workspaceKey, entry)) throw new Error("workspace index authorization changed");
    entry.activated = true;
  };

  const runQuery = async <Input extends { workspacePath: string }, Result>(
    input: Input,
    query: (engine: ContextEngine, request: Input) => Promise<Result>,
  ): Promise<Result> => {
    // 只取一次调用方的参数。监听器或本地调用方修改原对象，也不能让 A 的授权操作 B 的库。
    const request = { ...input };
    const entry = getEngineEntry(request.workspacePath);
    request.workspacePath = entry.workspaceKey;
    return useEntry(entry, async (engine) => {
      activateEntry(entry);
      let result: Result;
      try {
        result = await query(engine, request);
      } finally {
        // 查询可能启动首次索引或历史刷新。只向实际借用的实例发布，不按路径另找新代。
        emitStatus(entry.workspaceKey, entry);
      }
      // 关开后同路径可能已经重新 ready，增强器的后置状态读取无法识别旧结果。
      // 在归还借用前拦截失权的成功回执；查询本身失败时保留原异常。
      if (!isCurrentEntry(entry.workspaceKey, entry)) throw new Error("workspace index authorization changed");
      return result;
    });
  };

  const startIndexing = async (workspacePath: string, entry: EngineEntry): Promise<void> => {
    // RPC 只持有受理期间的借用；构建必须另借一次，直到内核真正排空才能归还。
    const running = useEntry(entry, async (engine) => {
      try {
        await engine.refresh(workspacePath);
      } finally {
        // 受理后的失败由内核 lastError 上报，失权/退休代不会再向新实例发布。
        emitStatus(workspacePath, entry);
      }
    });
    void running.catch((error: unknown) => {
      log.warn(undefined, "后台索引失败", {
        workspacePath,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    // ContextIndexer 在首次让出前同步登记 running。已受理就返回，不能让整轮扫描
    // 堵住行内暂停/取消；开库等在登记前就失败的请求仍走原 RPC 错误路径。
    if (!isCurrentEntry(workspacePath, entry)) return;
    const accepted = entry.engine.getStatus(workspacePath).indexing;
    if (!accepted && isCurrentEntry(workspacePath, entry)) await running;
  };

  const status = async (workspacePath: string): Promise<ContextStatusSnapshot> => {
    assertServiceActive();
    // 默认关闭（v3 M4）：状态读取只读摘要或已驻留引擎，绝不因轮询创建引擎。
    return readWorkspaceSnapshot(workspacePath);
  };

  const readSummaryFailureSnapshot = (
    workspacePath: string,
    enabled: boolean,
    error: unknown,
  ): ContextStatusSnapshot =>
    markSnapshotEnabled(
      {
        ...idleSnapshot(workspacePath),
        indexState: "error",
        lastError: error instanceof Error ? error.message : String(error),
      },
      enabled,
    );

  /**
   * v3 只读单工作区状态（`listIndexStatuses` / 生命周期动作的公共读面）。
   *
   * 关键约束：**默认绝不创建引擎、绝不打开 SQLite**。已驻留引擎直接读；未驻留读摘要；
   * 摘要缺失（哪怕磁盘上有库）返回 idle 零值——判断「有没有建过库」不是这里的职责，
   * 列表页只负责如实展示「当前可读到的信息」。
   */
  const readWorkspaceSnapshot = async (
    workspacePath: string,
  ): Promise<ContextStatusSnapshot> => {
    assertServiceActive();
    if (!isWorkspacePath(workspacePath)) throw new Error("workspacePath is required");
    const key = resolve(workspacePath);
    const enablementId = currentEnablement(key);
    const indexEnabled = enablementId !== undefined;
    const entry = entryFor(key);
    if (entry && !entry.retired && entry.enablementId === enablementId) {
      // 管理页轮询不是业务使用，不能反复把所有驻留实例推到 LRU 队尾。
      entry.active += 1;
      try {
        // 统计期间另一个窗口既能撤权也能提交新完成代；最后再读实时状态，
        // 成功和失败都只能返回本次借用所属的实例，不能把旧错误标成新代已启用。
        const indexBytes = await storage.readIndexBytes(key);
        if (!isCurrentEntry(key, entry)) return readWorkspaceSnapshot(workspacePath);
        const snapshot = liveSnapshot(workspacePath, entry);
        if (!isCurrentEntry(key, entry)) return readWorkspaceSnapshot(workspacePath);
        return { ...snapshot, indexBytes };
      } catch (error) {
        if (!isCurrentEntry(key, entry)) return readWorkspaceSnapshot(workspacePath);
        return readSummaryFailureSnapshot(workspacePath, true, error);
      } finally {
        finishEntryUse(entry, "status");
      }
    }
    const revision = deletionRevision;
    const stale = (): boolean => {
      assertServiceActive();
      return revision !== deletionRevision || currentEnablement(key) !== enablementId || !!entryFor(key);
    };
    try {
      const summary = await storage.readSummary(key);
      if (stale()) return readWorkspaceSnapshot(workspacePath);
      if (!summary) return markSnapshotEnabled(idleSnapshot(workspacePath), indexEnabled);
      // 关闭保库。老摘要没有占用时只 stat 文件，不借开关推断磁盘统计。
      const indexBytes = summary.indexBytes ?? (await storage.readIndexBytes(key));
      // 异步读摘要期间可能发生删除、关开或同代首查；不能用冷摘要覆盖刚驻留的实例。
      if (stale()) return readWorkspaceSnapshot(workspacePath);
      return markSnapshotEnabled(
        {
          ...summary.snapshot,
          workspacePath,
          indexState: indexEnabled ? resolveIndexState(summary.snapshot) : "idle",
          indexBytes,
        },
        indexEnabled,
      );
    } catch (error) {
      // 一行摘要不可读不能中断整组，也不能把迟到错误投影到新授权代。
      if (stale()) return readWorkspaceSnapshot(workspacePath);
      return readSummaryFailureSnapshot(workspacePath, indexEnabled, error);
    }
  };

  /** 生命周期动作统一下发：开关关闭时不触碰旧 entry；动作本身计入 active，退休后自然完成。 */
  const runLifecycleAction = async (
    key: string,
    action: LifecycleAction,
  ): Promise<ContextStatusSnapshot> => {
    const enablementId = currentEnablement(key);
    if (enablementId === undefined) return readWorkspaceSnapshot(key);
    // 冷启动时也要把暂停/取消交给内核；内核可在不开库的情况下记住抑制，
    // 只读一次摘要当作动作成功会让下一次查询直接启动首建。
    const entry = getEngineEntry(key, enablementId);
    return useEntry(entry, async (engine) => {
      const method = (engine as Partial<ContextIndexLifecycle>)[action];
      if (typeof method !== "function") return readWorkspaceSnapshot(key);
      method.call(engine, entry.workspaceKey);
      entry.lifecyclePinned = action === "resume" ? null : action;
      if (action === "cancel" && entry.watchState) clearWatchChanges(entry.watchState);
      if (action === "resume") activateEntry(entry);
      return publishStatus(key, entry) ?? readWorkspaceSnapshot(key);
    });
  };

  const waitForCleanup = async (pending: Iterable<Promise<void>>): Promise<void> => {
    const results = await Promise.allSettled(pending);
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  };

  const revokeWorkspace = async (key: string, deletionTarget?: WorkspaceIndexEntry | null): Promise<void> => {
    // rename 生效早于写锁释放。期间只读、订阅或内核写入守卫都可能先摘下旧代，
    // 所以不能只等 engines.get(key)，也不能误杀另一窗口刚重新授权的新代。
    const workspaceId = resolveWorkspaceIndexKey(key);
    const entries = new Set<EngineEntry>();
    const collectRetired = (): void => {
      for (const entry of retiredEntries) {
        if (resolveWorkspaceIndexKey(entry.workspaceKey) === workspaceId) entries.add(entry);
      }
    };
    collectRetired();
    const previous = entryFor(key);
    if (previous) entries.add(previous);
    try {
      await setIndexEnabled(indexRootDir, key, false, deletionTarget);
    } finally {
      // 注册表损坏、权限丢失或已提交 rename 后的失败同样要按真实开关撤权；
      // 不能因写入抛错一直占着旧监听，也不能在写失败而授权仍有效时强行关库。
      if (!disposed) currentEnablement(key);
    }
    assertServiceActive();
    collectRetired();
    const pending: Promise<void>[] = [];
    for (const entry of entries) {
      if (!entry.retired) continue;
      // 关闭只等停监听和空闲实例释放。删除才需要排空所有旧借用和摘要。
      if (deletionTarget !== undefined || entry.active === 0) pending.push(entry.retired.promise);
      else if (entry.watchCleanupPromise) pending.push(entry.watchCleanupPromise);
    }
    await waitForCleanup(pending);
  };

  return {
    onDidChangeStatus(listener) {
      // Emitter 遍历的是监听器快照，前一位回调可以同步退订下一位或关闭整个服务。
      // 单个订阅者异常也不能把已提交的启用、关闭或删除变成一次失败 RPC。
      // 包装回调会绕过 Emitter 原有的 Set 去重；先退旧订阅，旧句柄也不能误删后来的注册。
      statusSubscriptions.get(listener)?.dispose();
      const subscription = emitter.event(({ id, snapshot }) => {
        if (disposed || statusSubscriptions.get(listener) !== subscription || dispatching.get(id) !== snapshot) return;
        try {
          listener(snapshot);
        } catch (error) {
          log.warn(undefined, "索引状态订阅者处理失败", error);
        }
      });
      statusSubscriptions.set(listener, subscription);
      return { dispose() {
        if (statusSubscriptions.get(listener) !== subscription) return;
        statusSubscriptions.delete(listener);
        subscription.dispose();
      } };
    },

    getStatus: status,

    readIndexEnablementId(workspacePath) {
      assertServiceActive();
      return isWorkspacePath(workspacePath) ? currentEnablement(workspacePath) : undefined;
    },

    refresh(workspacePath: string): Promise<ContextStatusSnapshot> {
      return enqueueWorkspaceCommand(workspacePath, async (key) => {
        const enablementId = currentEnablement(key);
        if (enablementId === undefined) return readWorkspaceSnapshot(workspacePath);
        const entry = getEngineEntry(key, enablementId);
        return useEntry(entry, async () => {
          activateEntry(entry);
          await startIndexing(entry.workspaceKey, entry);
          entry.lifecyclePinned = null;
          return publishStatus(workspacePath, entry) ?? readWorkspaceSnapshot(workspacePath);
        });
      });
    },

    /**
     * v3 M4：显式启用某工作区索引。
     *
     * 顺序固定为「先落开关 → 再创建引擎 → 启动构建」；同一目标命令串行，
     * 重复启用不改开关代、不重复挂监听，也不并发启动构建。
     */
    enableIndex(workspacePath: string): Promise<ContextStatusSnapshot> {
      return enqueueWorkspaceCommand(workspacePath, async (key) => {
        const enablementId = currentEnablement(key);
        const previousEntry = entryFor(key);
        if (enablementId === undefined) await setIndexEnabled(indexRootDir, key, true);
        const entry = getEngineEntry(key, enablementId);
        return useEntry(entry, async (engine) => {
          // 重复启用不是继续；尤其 cancel 后 indexState 可为 idle/error，不能据此解除抑制。
          if (!entry.lifecyclePinned) {
            activateEntry(entry);
            const status = engine.getStatus(entry.workspaceKey);
            // 仅查过 Git 历史或上次开库失败也会留下驻留实例；它不证明已受理代码构建。
            const needsBuild = previousEntry !== entry || !status.ready || status.indexState === "error";
            if (needsBuild && !status.indexing && status.indexState !== "paused" && status.indexState !== "building") {
              await startIndexing(entry.workspaceKey, entry);
            }
          }
          return publishStatus(key, entry) ?? readWorkspaceSnapshot(key);
        });
      });
    },

    /**
     * v3 M4：关闭某工作区索引。
     *
     * 「关闭」不是「删除」：取消在跑构建、停止文件监听、释放内存里的引擎，
     * 但保留 `context-v2.sqlite` 与摘要；再启用可复用已提交数据，仍要扫描期间的变化。
     */
    disableIndex(workspacePath: string): Promise<ContextStatusSnapshot> {
      return enqueueWorkspaceCommand(workspacePath, async (key) => {
        await revokeWorkspace(key);
        const snapshot = await readWorkspaceSnapshot(key);
        if (!disposed && snapshot.indexEnabled === false && currentEnablement(key) === undefined) {
          fireStatus(snapshot);
        }
        return snapshot;
      });
    },

    /**
     * v3：只读批量状态。默认 `startIndexing: false`，保证全局管理页「打开即建库」不可能发生。
     */
    async listIndexStatuses(
      workspacePaths: readonly string[],
      _listOptions: { startIndexing?: boolean } = {},
    ): Promise<ContextStatusSnapshot[]> {
      assertServiceActive();
      const seen = new Set<string>();
      const unique: string[] = [];
      for (const raw of workspacePaths) {
        if (!raw?.trim()) continue;
        // trim 只用于排除空项；含尾空格的实际目录与开关、SQLite 必须按原路径绑定。
        const key = resolveWorkspaceIndexKey(raw);
        if (seen.has(key)) continue;
        seen.add(key);
        unique.push(raw);
      }
      const snapshots: ContextStatusSnapshot[] = [];
      for (const workspacePath of unique) {
        // 批读是冷/热都只读的管理面；即使旧调用方传入 startIndexing，也不能在列表路径建引擎。
        snapshots.push(await readWorkspaceSnapshot(workspacePath));
      }
      return snapshots;
    },

    deleteIndex(workspacePath: string): Promise<void> {
      if (disposed) return Promise.reject(new Error("context service is disposed"));
      if (!isWorkspacePath(workspacePath)) return Promise.reject(new Error("workspacePath is required"));
      // 排队前发起严格读取，不能等上一条命令排空后才挑删除目标。立即接住读错，按原命令顺序交还。
      const admission = readIndexDeletionTarget(indexRootDir, workspacePath).then(
        (target) => ({ target }), (error: unknown) => ({ error }),
      );
      return enqueueWorkspaceCommand(workspacePath, async (key) => {
        const id = resolveWorkspaceIndexKey(key);
        const observed = await admission;
        if ("error" in observed) throw observed.error;
        const { target } = observed;
        assertServiceActive();
        await revokeWorkspace(key, target);
        // 删除前必须等摘要队列排空，否则迟到 rename 会把已删目录复活。
        await storage.flushSummary(key);
        assertServiceActive();
        // 注册表锁内再次核对开关；另一窗口若已重新启用，整个删除必须拒绝。
        await forgetIndexEntry(indexRootDir, key, async () => {
          assertServiceActive();
          // 排空期间另一个窗口可能完整地关开再关闭，锁内看到 disabled 仍不证明本 Host
          // 没借过中间那一代。持锁不能等其摘要写入，只能拒绝本次清盘并允许重试。
          currentEnablement(key);
          if (entryFor(key) || [...retiredEntries].some((old) => resolveWorkspaceIndexKey(old.workspaceKey) === id)) {
            throw new Error("Workspace index cleanup is still in progress; retry deletion");
          }
          await storage.deleteWorkspaceDir(key);
          deletionRevision += 1;
        }, target);
        // 解锁后另一个窗口可以立即重新启用，不能再推送旧删除命令的零值。
        if (!disposed && currentEnablement(key) === undefined) {
          fireStatus(markSnapshotEnabled(idleSnapshot(workspacePath), false));
        }
      });
    },

    pauseIndexing(workspacePath: string): Promise<ContextStatusSnapshot> {
      return enqueueWorkspaceCommand(workspacePath, (key) => runLifecycleAction(key, "pause"));
    },

    resumeIndexing(workspacePath: string): Promise<ContextStatusSnapshot> {
      return enqueueWorkspaceCommand(workspacePath, (key) => runLifecycleAction(key, "resume"));
    },

    cancelIndexing(workspacePath: string): Promise<ContextStatusSnapshot> {
      return enqueueWorkspaceCommand(workspacePath, (key) => runLifecycleAction(key, "cancel"));
    },

    async exportDiagnostics(workspacePath: string): Promise<string> {
      assertServiceActive();
      const snapshot = await readWorkspaceSnapshot(workspacePath);
      const dir = storage.cacheDirOf(workspacePath);
      const [rootInfo, indexBytes, schemaVersion] = await Promise.all([
        storage.readRootInfo(),
        storage.readIndexBytes(workspacePath),
        storage.readSchemaVersion(join(dir, CONTEXT_DB_FILE)),
      ]);
      const payload = {
        version: 1,
        exportedAt: new Date().toISOString(),
        workspacePath,
        indexRoot: indexRootDir,
        workspaceCacheDir: dir,
        schemaVersion,
        root: rootInfo,
        indexBytes,
        indexState: resolveIndexState(snapshot),
        // 语言矩阵与通道就绪度决定「没找到」是否可信，诊断必须原样带出。
        languages: snapshot.languages ?? [],
        readyChannels: resolveReadyChannels(snapshot),
        lastError: snapshot.lastError ?? null,
        // 冷摘要的占用可能来自上个进程；导出内外层统一使用本次实测值（包括零）。
        snapshot: { ...snapshot, indexBytes },
      };
      return JSON.stringify(payload, null, 2);
    },

    async getIndexRootInfo(): Promise<ContextIndexRootInfo> {
      assertServiceActive();
      return storage.readRootInfo();
    },

    /**
     * v3：迁移索引根。
     *
     * 当前 Host 无法证明驻留 CLI、Agent 与重启后的进程会同时切根，因此跨根迁移
     * 必须明确拒绝；同根规范化后才是安全 no-op，不能复制一份假切换。
     */
    async migrateIndexRoot(newRoot: string): Promise<ContextIndexRootInfo> {
      if (disposed) throw new Error("context service is disposed");
      const trimmedRoot = newRoot.trim();
      if (!trimmedRoot) throw new Error("new index root is required");
      const targetRoot = resolve(trimmedRoot);
      const sourceRoot = resolve(indexRootDir);
      const sameRoot =
        process.platform === "win32"
          ? targetRoot.toLowerCase() === sourceRoot.toLowerCase()
          : targetRoot === sourceRoot;
      if (sameRoot) return storage.readRootInfo();
      throw new Error(
        "index root migration is unavailable: this Host cannot guarantee cross-process root switching",
      );
    },

    query(input: ContextQueryInput): Promise<ContextQueryResult> {
      return runQuery(input, (engine, request) => engine.queryContext(request));
    },

    getRepoSymbolMap(input: RepoMapInput): Promise<RepoMapResult> {
      return runQuery(input, (engine, request) => engine.getRepoSymbolMap(request));
    },

    queryLineage(input: ContextLineageQueryInput): Promise<ContextLineageQueryResult> {
      return runQuery(input, (engine, request) => engine.queryLineage(request));
    },

    traceReferences(input: ContextTraceReferencesInput): Promise<ContextTraceReferencesResult> {
      return runQuery(input, (engine, request) => engine.traceReferences(request));
    },

    async notifyFileChanges(
      workspacePath: string,
      changedRelativePaths: readonly string[],
    ): Promise<void> {
      assertServiceActive();
      // 写后回调可能来自关开之前，不能靠这条通知为新授权代创建引擎或监听。
      const entry = entryFor(workspacePath);
      if (!entry || !isCurrentEntry(workspacePath, entry)) return;
      return applyChanges(entry, changedRelativePaths);
    },

    async testEmbeddingConnection(
      settings: ContextEmbeddingSettings,
      apiKey?: string,
    ): Promise<ContextEmbeddingTestResult> {
      assertServiceActive();
      const resolvedKey =
        apiKey !== undefined
          ? apiKey
          : await options.loadEmbeddingApiKey?.().catch(() => undefined);
      // 凭据读取让出后 Host 可能已关闭，不能再通过退役的网络代理发请求。
      assertServiceActive();
      if (options.testEmbeddingConnection) {
        return options.testEmbeddingConnection(settings, resolvedKey);
      }
      return testEmbeddingProviderConnection(
        settings,
        resolvedKey,
        options.fetch ? { fetch: options.fetch } : undefined,
      );
    },

    async testRerankConnection(
      settings: ContextRerankSettings,
      apiKey?: string,
    ): Promise<ContextRerankTestResult> {
      assertServiceActive();
      let resolvedKey = apiKey;
      if (resolvedKey === undefined) {
        resolvedKey = await options.loadRerankApiKey?.().catch(() => undefined);
        assertServiceActive();
        if (resolvedKey === undefined && settings.useEmbeddingApiKey !== false) {
          resolvedKey = await options.loadEmbeddingApiKey?.().catch(() => undefined);
          assertServiceActive();
        }
      }
      if (options.testRerankConnection) {
        return options.testRerankConnection(settings, resolvedKey);
      }
      return testRerankProviderConnection(
        settings,
        resolvedKey,
        options.fetch ? { fetch: options.fetch } : undefined,
      );
    },

    updateRetrievalConfig(config: ContextEngineRetrievalConfig): void {
      assertServiceActive();
      if (config.embeddingProvider !== undefined) {
        activeEmbeddingProvider = config.embeddingProvider;
      }
      if (config.rerankProvider !== undefined) {
        activeRerankProvider = config.rerankProvider;
      }
      if (config.contextualSummariesEnabled !== undefined) {
        activeContextualSummariesEnabled = config.contextualSummariesEnabled;
      }
      // 状态监听器可同步提交下一次局部配置。用合并后的全量值投递，新轮次接管尚未更新的
      // 实例；期间新建的实例已从构造参数拿到新配置，不能让旧遍历再覆盖一次。
      const revision = ++retrievalRevision;
      const resolvedConfig = {
        embeddingProvider: activeEmbeddingProvider,
        rerankProvider: activeRerankProvider,
        contextualSummariesEnabled: activeContextualSummariesEnabled,
      };
      for (const entry of [...engines.values()]) {
        if (disposed || revision !== retrievalRevision) break;
        const workspacePath = entry.workspaceKey;
        if (!isCurrentEntry(workspacePath, entry)) continue;
        entry.active += 1;
        try {
          entry.engine.updateRetrievalConfig(resolvedConfig);
          if (revision === retrievalRevision) emitStatus(workspacePath, entry);
        } catch (error: unknown) {
          // 单个工作区的配置刷新失败只能影响该 entry；不能中断后续工作区的热更新。
          log.warn(undefined, "刷新工作区 Context Engine 配置失败", {
            workspacePath,
            error: error instanceof Error ? error.message : String(error),
          });
        } finally {
          finishEntryUse(entry);
        }
      }
    },

    dispose(): Promise<void> {
      if (disposePromise) return disposePromise;
      // 取消和退订可同步重入，先公布同一释放承诺，再封准入、摘表和中断构建。
      const closing = Promise.withResolvers<void>();
      disposePromise = closing.promise;
      disposed = true;
      const entries = [...engines.values(), ...retiredEntries];
      engines.clear();
      closeRegistryWatcher();
      emitter.dispose();
      // 开关写入可能还在等跨进程锁。命令错误交还原调用方，退出只等其结束；
      // 引擎、监听和已排队摘要的释放失败则随 dispose 一并返回。
      const commands = Promise.allSettled(workspaceCommandChains.values()).then(() => undefined);
      void waitForCleanup([commands, ...creating.values(), ...pendingSummaries, ...entries.map(retireEntry)])
        .then(closing.resolve, closing.reject);
      return disposePromise;
    },
  };
}

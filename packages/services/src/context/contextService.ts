import { join, relative, resolve } from "node:path";
import {
  copyIndexSettings,
  createContextEngine,
  forgetIndexEntry,
  isIndexEnabled,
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
import { resolveSharedContextIndexRootDir } from "@zcode/shared/node";
import { Emitter, type IDisposable } from "@zcode/rpc";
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
}

interface EngineEntry {
  engine: ContextEngine;
  lastUsed: number;
  /** 正在使用该引擎的调用数（含后台索引）；非 0 时不能被淘汰。 */
  active: number;
  watchState: WorkspaceWatchState | null;
}

/**
 * 引擎生命周期以特性探测方式接入：内核导出 `ContextIndexLifecycle`，旧引擎没有方法时
 * 管理页的暂停/继续/取消会自动隐藏，不需要第二套接口定义。
 */
type LifecycleAction = keyof ContextIndexLifecycle;

export interface ContextService extends IContextService {
  /** 运行期热更新量化语义向量、Rerank 精排与文件 AI 摘要配置（Settings 变更或销毁时由 Host 调用）。 */
  updateRetrievalConfig(config: ContextEngineRetrievalConfig): void;
  /** 释放所有 workspace 的索引与文件监听；由 Host 的 dispose 生命周期调用。 */
  dispose(): Promise<void>;
}

export interface CreateContextServiceOptions {
  /** 测试或宿主自定义引擎工厂；缺省使用 `@zcode/context-engine`。 */
  createEngine?: (options: ContextEngineOptions) => ContextEngine;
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
  const engines = new Map<string, EngineEntry>();
  const emitter = new Emitter<ContextStatusSnapshot>();
  const logger: ContextEngineLogger = {
    debug: (...args: unknown[]) => log.debug(undefined, ...args),
    warn: (...args: unknown[]) => log.warn(undefined, ...args),
  };
  const createEngine = options.createEngine ?? createContextEngine;
  let activeEmbeddingProvider: ContextEmbeddingProvider | null = options.embeddingProvider ?? null;
  let activeRerankProvider: ContextRerankProvider | null = options.rerankProvider ?? null;
  let activeContextualSummariesEnabled = options.contextualSummariesEnabled ?? true;
  let disposed = false;
  let usageClock = 0;
  /**
   * 索引根目录是服务内唯一可变状态（v3 `migrateIndexRoot`）：新建引擎一律读它，
   * 迁移成功后在这里切换；迁移失败时保持原值，旧索引继续可用。
   */
  let indexRootDir = resolveSharedContextIndexRootDir({
    dataBaseDir: getDataBaseDir(),
    env: process.env,
  });
  /** 摘要/占用/根目录统计等磁盘读面；根目录用取值函数，迁移后自动指向新根。 */
  const storage: IndexStorage = createIndexStorage(() => indexRootDir);

  /**
   * 给状态快照附加「索引是否启用」（v3 M4 的唯一开关事实）。
   *
   * 读的是索引根下的 `index-settings.json` 小文件，**不打开 SQLite**：这条路径要服务
   * 管理页 20 行 × 每 3 秒的轮询，任何一次建库/开库都会让「只是看看状态」变成重操作。
   * 默认 false：没有条目、文件损坏、版本不认识都按未启用处理。
   */
  const markSnapshotEnabled = (
    snapshot: ContextStatusSnapshot,
    enabled: boolean = isIndexEnabled(indexRootDir, snapshot.workspacePath),
  ): ContextStatusSnapshot => ({ ...snapshot, indexEnabled: enabled });

  /** 摘要只是列表加速器：写失败降级为 debug（丢了下一页会回落 idle），不影响索引本身。 */
  const persistSummarySnapshot = (workspacePath: string, snapshot: ContextStatusSnapshot): void => {
    void storage
      .readIndexBytes(workspacePath)
      .then((bytes) => storage.writeSummary(workspacePath, snapshot, bytes))
      .catch((error: unknown) => {
        log.debug(undefined, "写入工作区索引摘要失败", {
          workspacePath,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  };

  const stopWatchState = (entry: EngineEntry): void => {
    const ws = entry.watchState;
    if (!ws) return;
    entry.watchState = null;
    ws.disposed = true;
    if (ws.debounceTimer) {
      clearTimeout(ws.debounceTimer);
      ws.debounceTimer = null;
    }
    ws.subscription?.dispose();
    ws.subscription = null;
    const watcherId = ws.watcherId;
    ws.watcherId = null;
    if (watcherId && options.fileWatcherService) {
      void options.fileWatcherService.unwatch({ id: watcherId }).catch(() => undefined);
    }
  };

  const disposeEngineEntry = (entry: EngineEntry): void => {
    stopWatchState(entry);
    void entry.engine.dispose().catch((error: unknown) => {
      log.warn(undefined, "释放 Context Engine 失败", error);
    });
  };

  /** 淘汰判据必须是无异常的：trimEngines 在操作 finally 里执行，不能覆盖原调用的结果。 */
  const isEvictable = (key: string, entry: EngineEntry): boolean => {
    if (entry.active !== 0) return false;
    try {
      const status = entry.engine.getStatus(key);
      // 代码索引与 Git 历史索引都不在跑时才能释放，避免后台任务落在已 dispose 的实例上。
      return !status.indexing && !entry.engine.getLineageStatus(key).indexing;
    } catch {
      return false;
    }
  };

  /**
   * 只淘汰空闲且未在索引的引擎：调用方仍持有引用（active > 0）时不 dispose，
   * 避免在途查询拿到已释放实例。每次操作结束都会重试，Map 最终收敛到上限。
   */
  const trimEngines = (): void => {
    if (disposed || engines.size <= MAX_WORKSPACE_ENGINES) return;
    const candidates = [...engines.entries()]
      .filter(([key, entry]) => isEvictable(key, entry))
      .sort((left, right) => left[1].lastUsed - right[1].lastUsed);
    for (const [key, entry] of candidates) {
      if (engines.size <= MAX_WORKSPACE_ENGINES) break;
      engines.delete(key);
      disposeEngineEntry(entry);
    }
  };

  const emitStatus = (workspacePath: string, entry: EngineEntry): void => {
    if (disposed) return;
    try {
      const snapshot = markSnapshotEnabled(
        toSnapshot(
          workspacePath,
          entry.engine.getStatus(workspacePath),
          Boolean(entry.watchState?.watcherId),
        ),
      );
      // refresh / 增量索引 / 查询结束都会走到这里：顺手刷新摘要，全局管理页才有新鲜计数。
      persistSummarySnapshot(workspacePath, snapshot);
      emitter.fire(snapshot);
    } catch (error) {
      log.warn(undefined, "发布索引状态失败", error);
    }
  };

  const startWatchForWorkspace = (workspaceKey: string, entry: EngineEntry): void => {
    const watcherService = options.fileWatcherService;
    if (!watcherService || disposed || entry.watchState) return;

    const watchState: WorkspaceWatchState = {
      watcherId: null,
      subscription: null,
      debounceTimer: null,
      pendingRelPaths: new Set(),
      needsFullRefresh: false,
      disposed: false,
    };
    entry.watchState = watchState;

    const flushWatchChanges = (): void => {
      watchState.debounceTimer = null;
      if (disposed || watchState.disposed) return;
      const needFull = watchState.needsFullRefresh || watchState.pendingRelPaths.size > 40;
      const relPaths = [...watchState.pendingRelPaths];
      watchState.pendingRelPaths.clear();
      watchState.needsFullRefresh = false;

      if (needFull) {
        startIndexing(workspaceKey, entry);
        return;
      }
      if (relPaths.length === 0) return;

      entry.active += 1;
      void entry.engine
        .applyFileChanges(workspaceKey, relPaths)
        .then(() => emitStatus(workspaceKey, entry))
        .catch((error: unknown) => {
          log.debug(undefined, "增量更新工作区索引失败", {
            workspacePath: workspaceKey,
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          entry.active -= 1;
          trimEngines();
        });
    };

    void watcherService
      .watch({ path: workspaceKey, recursive: true })
      .then(({ id }) => {
        if (disposed || watchState.disposed) {
          void watcherService.unwatch({ id }).catch(() => undefined);
          return;
        }
        watchState.watcherId = id;
        watchState.subscription = watcherService.onDynamicChange(id)((event) => {
          if (disposed || watchState.disposed) return;
          if (event.changedPath) {
            const rel = relative(workspaceKey, event.changedPath).replace(/\\/g, "/");
            if (!rel || rel.startsWith("..") || shouldIgnoreChangedPath(rel)) {
              return;
            }
            watchState.pendingRelPaths.add(rel);
          } else {
            watchState.needsFullRefresh = true;
          }
          if (watchState.debounceTimer) clearTimeout(watchState.debounceTimer);
          watchState.debounceTimer = setTimeout(flushWatchChanges, WATCH_DEBOUNCE_MS);
        });
        emitStatus(workspaceKey, entry);
      })
      .catch((error: unknown) => {
        if (!watchState.disposed) {
          entry.watchState = null;
          watchState.disposed = true;
          log.debug(undefined, "开启工作区索引监听失败，退回手动与查询刷新", {
            workspacePath: workspaceKey,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
  };

  const getEngineEntry = (workspacePath: string): EngineEntry => {
    if (disposed) {
      throw new Error("context service is disposed");
    }
    const key = resolve(workspacePath);
    const existing = engines.get(key);
    if (existing) {
      existing.lastUsed = ++usageClock;
      return existing;
    }
    // 默认关闭（v3 M4）：未启用时拒绝创建引擎。创建引擎会打开 SQLite，而查询路径
    // （query/traceReferences 等）在内核里会顺带 kick 后台索引——那就绕过了「只有
    // 显式启用才建库」。enableIndex 先写开关再调用这里，所以不会被自己挡住。
    if (!isIndexEnabled(indexRootDir, key)) {
      throw new Error(
        "workspace index is disabled; enable it in Settings → Context Engine before using index-backed queries",
      );
    }
    const entry: EngineEntry = {
      engine: createEngine({
        // 读服务内可变根目录：迁移成功后新建的引擎必须落到新根。
        cacheDir: indexRootDir,
        logger,
        embeddingProvider: activeEmbeddingProvider,
        rerankProvider: activeRerankProvider,
        ...(options.fileSummaryEnricher
          ? { fileSummaryEnricher: options.fileSummaryEnricher }
          : {}),
        contextualSummariesEnabled: activeContextualSummariesEnabled,
        onDidUpdateStatus: (updatedWorkspacePath: string) => {
          const current = engines.get(resolve(updatedWorkspacePath));
          if (current) {
            emitStatus(updatedWorkspacePath, current);
          }
        },
        lineage: {
          ...(options.lineageEnricher ? { enricher: options.lineageEnricher } : {}),
          // Git 历史在后台完成后补发一次状态，UI 胶囊能收敛到真实的 lineageCommits。
          onDidUpdate: (updatedWorkspacePath: string) => {
            const current = engines.get(resolve(updatedWorkspacePath));
            if (current) {
              emitStatus(updatedWorkspacePath, current);
            }
          },
        },
      }),
      lastUsed: ++usageClock,
      active: 0,
      watchState: null,
    };
    engines.set(key, entry);
    startWatchForWorkspace(key, entry);
    // 不在插入时立即 trim：此时 entry.active 还是 0，若其它引擎都在用，刚创建的引擎
    // 可能成为唯一候选而被淘汰。runWithEngine 的 finally 会在调用结束后统一收敛上限。
    return entry;
  };

  const runWithEngine = async <T>(
    workspacePath: string,
    operation: (engine: ContextEngine, entry: EngineEntry) => Promise<T>,
  ): Promise<T> => {
    const entry = getEngineEntry(workspacePath);
    entry.active += 1;
    try {
      return await operation(entry.engine, entry);
    } finally {
      entry.active -= 1;
      trimEngines();
    }
  };

  const startIndexing = (workspacePath: string, entry: EngineEntry): void => {
    // 后台索引也计入 active：索引期间引擎不能被 LRU 淘汰，否则结果会落在已释放实例上。
    entry.active += 1;
    void entry.engine
      .refresh(workspacePath)
      .then(() => emitStatus(workspacePath, entry))
      .catch((error) => {
        log.warn(undefined, "后台索引失败", {
          workspacePath,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        entry.active -= 1;
        trimEngines();
      });
  };

  const status = async (workspacePath: string): Promise<ContextStatusSnapshot> => {
    // 默认关闭（v3 M4）：未启用时连引擎都不创建，只读磁盘摘要/零值。
    // 「打开项目/查询状态/轮询胶囊」因此不可能把索引建起来；建库唯一入口是 enableIndex。
    if (!isIndexEnabled(indexRootDir, workspacePath)) {
      return readWorkspaceSnapshot(workspacePath, false);
    }
    return runWithEngine(workspacePath, async (engine, entry) => {
      // v3：读状态绝不启动索引。
      //
      // 旧实现这里会 `startIndexing`，导致「打开设置页/挂载 TUI」就把整个工作区扫一遍；
      // 建库只允许由首次查询（内核 M2 的 kickIndexing）或显式 refresh 触发。
      const snapshot = markSnapshotEnabled(
        toSnapshot(
          workspacePath,
          engine.getStatus(workspacePath),
          Boolean(entry.watchState?.watcherId),
        ),
      );
      // 读状态不发布事件，但摘要要跟上：否则管理页会一直读到上一次 push 的旧计数。
      persistSummarySnapshot(workspacePath, snapshot);
      return snapshot;
    });
  };

  /**
   * v3 只读单工作区状态（`listIndexStatuses` / 生命周期动作的公共读面）。
   *
   * 关键约束：**默认绝不创建引擎、绝不打开 SQLite**。已驻留引擎直接读；未驻留读摘要；
   * 摘要缺失（哪怕磁盘上有库）返回 idle 零值——判断「有没有建过库」不是这里的职责，
   * 列表页只负责如实展示「当前可读到的信息」。
   */
  const readWorkspaceSnapshot = async (
    workspacePath: string,
    startIndexingIfIdle: boolean,
  ): Promise<ContextStatusSnapshot> => {
    const key = resolve(workspacePath);
    // 未启用时禁止「未就绪就建库」这条分支：它只能被 enableIndex 显式打开，
    // 否则一个遗留的 startIndexing 调用就能绕过默认关闭。
    const indexEnabled = isIndexEnabled(indexRootDir, key);
    const allowStart = startIndexingIfIdle && indexEnabled;
    const entry = engines.get(key);
    if (entry) {
      entry.lastUsed = ++usageClock;
      const snapshot = markSnapshotEnabled(
        toSnapshot(
          workspacePath,
          entry.engine.getStatus(key),
          Boolean(entry.watchState?.watcherId),
        ),
        indexEnabled,
      );
      // 驻留引擎的占用现算（最多 8 个）；未驻留走摘要里的缓存值，避免列表打开 DB。
      const indexBytes = await storage.readIndexBytes(workspacePath);
      return indexBytes > 0 ? { ...snapshot, indexBytes } : snapshot;
    }
    if (allowStart) {
      // 显式 opt-in：只有调用方明确要求「未就绪就建库」时才走这条路径。
      // 注意不能复用 `status()`——v3 已把读状态改成零副作用，这里必须显式 startIndexing，
      // 否则该选项会变成静默 no-op（名字说会建、实际不建）。
      const startedEntry = getEngineEntry(workspacePath);
      startIndexing(workspacePath, startedEntry);
      const snapshot = markSnapshotEnabled(
        toSnapshot(
          workspacePath,
          startedEntry.engine.getStatus(workspacePath),
          Boolean(startedEntry.watchState?.watcherId),
        ),
        indexEnabled,
      );
      persistSummarySnapshot(workspacePath, snapshot);
      return snapshot;
    }
    const summary = await storage.readSummary(workspacePath);
    if (summary) {
      const snapshot = summary.snapshot;
      const indexBytes = summary.indexBytes ?? (await storage.readIndexBytes(workspacePath));
      return markSnapshotEnabled(
        {
          ...snapshot,
          watching: false,
          indexState: resolveIndexState(snapshot),
          ...(indexBytes > 0 ? { indexBytes } : {}),
        },
        indexEnabled,
      );
    }
    return markSnapshotEnabled(idleSnapshot(workspacePath), indexEnabled);
  };

  /** 生命周期动作统一下发：引擎缺席或未实现时返回当前只读快照（语义等价于「没变」）。 */
  const runLifecycleAction = async (
    workspacePath: string,
    action: LifecycleAction,
  ): Promise<ContextStatusSnapshot> => {
    const key = resolve(workspacePath);
    const entry = engines.get(key);
    const method = entry
      ? (entry.engine as ContextEngine & Partial<ContextIndexLifecycle>)[action]
      : undefined;
    if (!entry || typeof method !== "function") {
      return readWorkspaceSnapshot(workspacePath, false);
    }
    entry.lastUsed = ++usageClock;
    try {
      await method.call(entry.engine, workspacePath);
    } catch (error) {
      log.warn(undefined, `工作区索引生命周期动作失败: ${action}`, {
        workspacePath,
        error: error instanceof Error ? error.message : String(error),
      });
      return readWorkspaceSnapshot(workspacePath, false);
    }
    return runWithEngine(workspacePath, async (engine, currentEntry) => {
      const snapshot = markSnapshotEnabled(
        toSnapshot(
          workspacePath,
          engine.getStatus(workspacePath),
          Boolean(currentEntry.watchState?.watcherId),
        ),
      );
      persistSummarySnapshot(workspacePath, snapshot);
      emitter.fire(snapshot);
      return snapshot;
    });
  };

  return {
    onDidChangeStatus: emitter.event,

    getStatus: status,

    async refresh(workspacePath: string): Promise<ContextStatusSnapshot> {
      // 默认关闭（v3 M4）：显式 refresh 也不能建库，唯一入口是 enableIndex。
      // 否则管理页/旧调用方残留的一次 refresh 就能把「默认关闭」变成摆设。
      if (!isIndexEnabled(indexRootDir, workspacePath)) {
        return readWorkspaceSnapshot(workspacePath, false);
      }
      return runWithEngine(workspacePath, async (engine, entry) => {
        await engine.refresh(workspacePath);
        const snapshot = markSnapshotEnabled(
          toSnapshot(
            workspacePath,
            engine.getStatus(workspacePath),
            Boolean(entry.watchState?.watcherId),
          ),
        );
        emitStatus(workspacePath, entry);
        return snapshot;
      });
    },

    /**
     * v3 M4：显式启用某工作区索引。
     *
     * 顺序固定为「先落开关 → 再创建引擎 → 启动构建」：
     * 开关是跨进程唯一事实，先写它才能保证 CLI 下次工具调用立刻放行；
     * 构建走 `startIndexing`（内核 `refresh` 的 fire-and-forget 封装），
     * 管理页立刻能拿到 building 状态，不会因为等整库建完而卡住 UI。
     */
    async enableIndex(workspacePath: string): Promise<ContextStatusSnapshot> {
      const key = resolve(workspacePath);
      await setIndexEnabled(indexRootDir, key, true);
      const entry = getEngineEntry(key);
      startIndexing(key, entry);
      const snapshot = markSnapshotEnabled(
        toSnapshot(key, entry.engine.getStatus(key), Boolean(entry.watchState?.watcherId)),
        true,
      );
      persistSummarySnapshot(key, snapshot);
      emitter.fire(snapshot);
      return snapshot;
    },

    /**
     * v3 M4：关闭某工作区索引。
     *
     * 「关闭」不是「删除」：取消在跑构建、停止文件监听、释放内存里的引擎，
     * 但 `context-v2.sqlite` 与摘要原样保留——重新启用后继续增量，不用重扫全仓。
     */
    async disableIndex(workspacePath: string): Promise<ContextStatusSnapshot> {
      const key = resolve(workspacePath);
      await setIndexEnabled(indexRootDir, key, false);
      const entry = engines.get(key);
      if (entry) {
        const cancel = (entry.engine as ContextEngine & Partial<ContextIndexLifecycle>).cancel;
        if (typeof cancel === "function") {
          try {
            // 生命周期接口是同步的（`cancel(): void`），这里只负责吞掉异常：
            // 取消失败不影响关闭，开关已经落盘，后续也不会再自动开跑。
            cancel.call(entry.engine, key);
          } catch {
            // 引擎已释放 / 旧实现异常都不阻断关闭流程。
          }
        }
        stopWatchState(entry);
        if (entry.active === 0) {
          engines.delete(key);
          await entry.engine.dispose().catch((error: unknown) => {
            log.warn(undefined, "释放 Context Engine 失败", error);
          });
        }
        // active !== 0：在途查询仍持有引擎，绝不中途释放；它不会再被新调用复用
        // （getEngineEntry 已被开关挡住），等 enable 时复用或进程退出时统一释放。
      }
      const snapshot = await readWorkspaceSnapshot(key, false);
      emitter.fire(snapshot);
      return snapshot;
    },

    /**
     * v3：只读批量状态。默认 `startIndexing: false`，保证全局管理页「打开即建库」不可能发生。
     */
    async listIndexStatuses(
      workspacePaths: readonly string[],
      listOptions: { startIndexing?: boolean } = {},
    ): Promise<ContextStatusSnapshot[]> {
      const seen = new Set<string>();
      const unique: string[] = [];
      for (const raw of workspacePaths) {
        const trimmed = raw?.trim();
        if (!trimmed) continue;
        const key = resolve(trimmed);
        if (seen.has(key)) continue;
        seen.add(key);
        unique.push(trimmed);
      }
      const snapshots: ContextStatusSnapshot[] = [];
      for (const workspacePath of unique) {
        snapshots.push(
          await readWorkspaceSnapshot(workspacePath, listOptions.startIndexing === true),
        );
      }
      return snapshots;
    },

    async deleteIndex(workspacePath: string): Promise<void> {
      const key = resolve(workspacePath);
      const entry = engines.get(key);
      if (entry) {
        // 先摘掉 Map 再释放：释放期间到达的状态推送不应再引用这个工作区。
        engines.delete(key);
        stopWatchState(entry);
        await entry.engine.dispose().catch((error: unknown) => {
          log.warn(undefined, "释放 Context Engine 失败", error);
        });
      }
      // 幂等：目录不存在 / 已被删掉都视为成功。
      await storage.deleteWorkspaceDir(key).catch((error: unknown) => {
        log.warn(undefined, "删除工作区索引失败", {
          workspacePath,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      // 库没了就必须摘掉开关条目，否则管理页会显示「已启用但 0 文件」的自相矛盾状态。
      await forgetIndexEntry(indexRootDir, key).catch((error: unknown) => {
        log.warn(undefined, "删除工作区索引开关失败", {
          workspacePath,
          error: error instanceof Error ? error.message : String(error),
        });
      });
      // 广播 idle 快照，管理页与胶囊无需再猜「删掉了但界面还在显示旧计数」。
      emitter.fire(markSnapshotEnabled(idleSnapshot(workspacePath), false));
    },

    pauseIndexing(workspacePath: string): Promise<ContextStatusSnapshot> {
      return runLifecycleAction(workspacePath, "pause");
    },

    resumeIndexing(workspacePath: string): Promise<ContextStatusSnapshot> {
      return runLifecycleAction(workspacePath, "resume");
    },

    cancelIndexing(workspacePath: string): Promise<ContextStatusSnapshot> {
      return runLifecycleAction(workspacePath, "cancel");
    },

    async exportDiagnostics(workspacePath: string): Promise<string> {
      const snapshot = await readWorkspaceSnapshot(workspacePath, false);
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
        snapshot,
      };
      return JSON.stringify(payload, null, 2);
    },

    getIndexRootInfo(): Promise<ContextIndexRootInfo> {
      return storage.readRootInfo();
    },

    /**
     * v3：迁移索引根。
     *
     * 顺序固定为「复制 → 校验 → 切换」：任何一步失败都保留旧根（旧索引仍可查询），
     * 也绝不删除旧副本——磁盘占用不是约束，丢索引才是。
     */
    async migrateIndexRoot(newRoot: string): Promise<ContextIndexRootInfo> {
      const targetRoot = resolve(newRoot.trim());
      if (!targetRoot || targetRoot === indexRootDir) return storage.readRootInfo();
      const sourceRoot = indexRootDir;
      try {
        const workspaces = await storage.listWorkspaceDirs();
        for (const sourceDir of workspaces) {
          const targetDir = join(targetRoot, sourceDir.slice(sourceRoot.length + 1));
          await storage.copyWorkspaceDir(sourceDir, targetDir);
          if (!(await storage.verifyCopiedWorkspaceDir(sourceDir, targetDir))) {
            log.warn(undefined, "索引根迁移校验失败，保留旧根", { sourceDir, targetDir });
            return storage.readRootInfo();
          }
        }
        // 开关文件与库同根：不搬走的话迁移后所有工作区突然变「未启用」，用户会以为索引丢了。
        await copyIndexSettings(sourceRoot, targetRoot);
        // 校验通过才切换：驻留引擎仍指向旧库，空闲的先释放，忙的留给 LRU 收敛，
        // 避免旧根目录被继续写入后与新根出现双份事实。
        for (const [key, entry] of engines.entries()) {
          if (entry.active !== 0) continue;
          engines.delete(key);
          disposeEngineEntry(entry);
        }
        indexRootDir = targetRoot;
        storage.clearSummaryCache();
        return storage.readRootInfo();
      } catch (error) {
        log.warn(undefined, "迁移索引根失败，保留旧根", {
          targetRoot,
          error: error instanceof Error ? error.message : String(error),
        });
        // 迁移失败必须显式报告旧根（storage 已指向旧根），调用方据此保持原状。
        return storage.readRootInfo();
      }
    },

    async query(input: ContextQueryInput): Promise<ContextQueryResult> {
      return runWithEngine(input.workspacePath, async (engine, entry) => {
        try {
          return await engine.queryContext(input);
        } finally {
          // 查询可能触发首次索引或后台刷新；完成后再广播状态，UI 才能拿到真实计数。
          emitStatus(input.workspacePath, entry);
        }
      });
    },

    async getRepoSymbolMap(input: RepoMapInput): Promise<RepoMapResult> {
      return runWithEngine(input.workspacePath, async (engine, entry) => {
        try {
          return await engine.getRepoSymbolMap(input);
        } finally {
          emitStatus(input.workspacePath, entry);
        }
      });
    },

    async queryLineage(input: ContextLineageQueryInput): Promise<ContextLineageQueryResult> {
      return runWithEngine(input.workspacePath, async (engine, entry) => {
        try {
          return await engine.queryLineage(input);
        } finally {
          // 查询可能顺带启动后台 Git 历史索引；广播一次让 UI 看到 lineageIndexing。
          emitStatus(input.workspacePath, entry);
        }
      });
    },

    async traceReferences(
      input: ContextTraceReferencesInput,
    ): Promise<ContextTraceReferencesResult> {
      return runWithEngine(input.workspacePath, async (engine, entry) => {
        try {
          return await engine.traceReferences(input);
        } finally {
          emitStatus(input.workspacePath, entry);
        }
      });
    },

    async notifyFileChanges(
      workspacePath: string,
      changedRelativePaths: readonly string[],
    ): Promise<void> {
      // 未启用时文件写入不做增量重索：这是后台维护动作，不是用户要求建库。
      if (!isIndexEnabled(indexRootDir, workspacePath)) return;
      return runWithEngine(workspacePath, async (engine, entry) => {
        await engine.applyFileChanges(workspacePath, changedRelativePaths);
        emitStatus(workspacePath, entry);
      });
    },

    async testEmbeddingConnection(
      settings: ContextEmbeddingSettings,
      apiKey?: string,
    ): Promise<ContextEmbeddingTestResult> {
      const resolvedKey =
        apiKey !== undefined
          ? apiKey
          : await options.loadEmbeddingApiKey?.().catch(() => undefined);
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
      const resolvedKey =
        apiKey !== undefined
          ? apiKey
          : settings.useEmbeddingApiKey !== false
            ? ((await options.loadRerankApiKey?.().catch(() => undefined)) ??
              (await options.loadEmbeddingApiKey?.().catch(() => undefined)))
            : await options.loadRerankApiKey?.().catch(() => undefined);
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
      if (config.embeddingProvider !== undefined) {
        activeEmbeddingProvider = config.embeddingProvider;
      }
      if (config.rerankProvider !== undefined) {
        activeRerankProvider = config.rerankProvider;
      }
      if (config.contextualSummariesEnabled !== undefined) {
        activeContextualSummariesEnabled = config.contextualSummariesEnabled;
      }
      for (const [workspacePath, entry] of engines.entries()) {
        entry.engine.updateRetrievalConfig(config);
        emitStatus(workspacePath, entry);
      }
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      const activeEngines = [...engines.values()];
      engines.clear();
      emitter.dispose();
      await Promise.all(
        activeEngines.map((entry) => {
          stopWatchState(entry);
          return entry.engine.dispose().catch((error: unknown) => {
            log.warn(undefined, "释放 Context Engine 失败", error);
          });
        }),
      );
    },
  };
}

import { relative, resolve } from "node:path";
import {
  createContextEngine,
  testEmbeddingProviderConnection,
  testRerankProviderConnection,
  type ContextEmbeddingProvider,
  type ContextEngine,
  type ContextEngineLogger,
  type ContextEngineOptions,
  type ContextEngineRetrievalConfig,
  type ContextFileSummaryEnricher,
  type ContextLineageEnricher,
  type ContextRerankProvider,
} from "@zcode/context-engine";
import type {
  ContextEmbeddingSettings,
  ContextEmbeddingTestResult,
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

function toSnapshot(
  workspacePath: string,
  status: ReturnType<ContextEngine["getStatus"]>,
  watching: boolean,
): ContextStatusSnapshot {
  return {
    workspacePath,
    ready: status.ready,
    indexing: status.indexing,
    fileCount: status.fileCount,
    symbolCount: status.symbolCount,
    ...(status.chunkCount !== undefined ? { chunkCount: status.chunkCount } : {}),
    ...(status.edgeCount !== undefined ? { edgeCount: status.edgeCount } : {}),
    ...(status.vectorCount !== undefined ? { vectorCount: status.vectorCount } : {}),
    ...(status.vectorEnabled !== undefined ? { vectorEnabled: status.vectorEnabled } : {}),
    ...(status.rerankEnabled !== undefined ? { rerankEnabled: status.rerankEnabled } : {}),
    ...(status.fileSummaryCount !== undefined ? { fileSummaryCount: status.fileSummaryCount } : {}),
    ...(status.fileVectorCount !== undefined ? { fileVectorCount: status.fileVectorCount } : {}),
    ...(status.cochangeEdgeCount !== undefined
      ? { cochangeEdgeCount: status.cochangeEdgeCount }
      : {}),
    watching,
    ...(status.backend !== undefined ? { backend: status.backend } : {}),
    lastIndexedAt: status.lastIndexedAt,
    lineageCommits: status.lineageCommits,
    lineageIndexing: status.lineageIndexing,
  };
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
      emitter.fire(
        toSnapshot(
          workspacePath,
          entry.engine.getStatus(workspacePath),
          Boolean(entry.watchState?.watcherId),
        ),
      );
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
    const cacheDir = resolveSharedContextIndexRootDir({
      dataBaseDir: getDataBaseDir(),
      env: process.env,
    });
    const entry: EngineEntry = {
      engine: createEngine({
        cacheDir,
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
    return runWithEngine(workspacePath, async (engine, entry) => {
      const current = engine.getStatus(workspacePath);
      // getStatus 本身不触发全量扫盘；首次读取若未就绪则触发全量，否则由引擎内部续传挂起向量任务。
      if (!current.ready && !current.indexing) {
        startIndexing(workspacePath, entry);
      }
      return toSnapshot(
        workspacePath,
        engine.getStatus(workspacePath),
        Boolean(entry.watchState?.watcherId),
      );
    });
  };

  return {
    onDidChangeStatus: emitter.event,

    getStatus: status,

    async refresh(workspacePath: string): Promise<ContextStatusSnapshot> {
      return runWithEngine(workspacePath, async (engine, entry) => {
        await engine.refresh(workspacePath);
        const snapshot = toSnapshot(
          workspacePath,
          engine.getStatus(workspacePath),
          Boolean(entry.watchState?.watcherId),
        );
        emitStatus(workspacePath, entry);
        return snapshot;
      });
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

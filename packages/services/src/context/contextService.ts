import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import {
  createContextEngine,
  type ContextEngine,
  type ContextEngineLogger,
  type ContextEngineOptions,
  type ContextLineageEnricher,
} from "@zcode/context-engine";
import type {
  ContextLineageQueryInput,
  ContextLineageQueryResult,
  ContextQueryInput,
  ContextQueryResult,
  ContextStatusSnapshot,
  RepoMapInput,
  RepoMapResult,
} from "@zcode/shared";
import { Emitter } from "@zcode/rpc";
import { getAppConfigDir } from "#src/paths.js";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type { IContextService } from "./context.js";

const log = createServiceLogger("context-service");

/**
 * 每个 Host 进程允许驻留的 workspace 引擎数。
 * 引擎只在被使用时创建；超出上限按最近使用淘汰空闲引擎，避免 engines Map 随访问过的
 * workspace 数量无界增长（缓存索引本体在磁盘，淘汰后可重新加载）。
 */
const MAX_WORKSPACE_ENGINES = 8;

interface EngineEntry {
  engine: ContextEngine;
  lastUsed: number;
  /** 正在使用该引擎的调用数（含后台索引）；非 0 时不能被淘汰。 */
  active: number;
}

export interface ContextService extends IContextService {
  /** 释放所有 workspace 的索引；由 Host 的 dispose 生命周期调用。 */
  dispose(): Promise<void>;
}

export interface CreateContextServiceOptions {
  /** 测试或宿主自定义引擎工厂；缺省使用 `@zcode/context-engine`。 */
  createEngine?: (options: ContextEngineOptions) => ContextEngine;
  /** 可选模型增强；只在 Host 能解析 enhancerModel 时注入。 */
  lineageEnricher?: ContextLineageEnricher;
}

function workspaceCacheDir(workspacePath: string): string {
  const hash = createHash("sha256").update(resolve(workspacePath)).digest("hex").slice(0, 16);
  return join(getAppConfigDir(), "context-index", hash);
}

function toSnapshot(
  workspacePath: string,
  status: ReturnType<ContextEngine["getStatus"]>,
): ContextStatusSnapshot {
  return {
    workspacePath,
    ready: status.ready,
    indexing: status.indexing,
    fileCount: status.fileCount,
    symbolCount: status.symbolCount,
    lastIndexedAt: status.lastIndexedAt,
    lineageCommits: status.lineageCommits,
    lineageIndexing: status.lineageIndexing,
  };
}

/**
 * Context Engine 的 Host 侧服务。
 *
 * 每个 workspace 独立引擎与缓存目录；不在构造时扫描文件系统。第一次 getStatus/query/
 * getRepoSymbolMap 才创建引擎并启动索引。refresh 只等待代码索引，Git 历史索引在后台
 * 增量执行并通过 onDidUpdate 补发状态。事件只在索引/查询完成后发布，不额外起 timer。
 */
export function createContextService(options: CreateContextServiceOptions = {}): ContextService {
  const engines = new Map<string, EngineEntry>();
  const emitter = new Emitter<ContextStatusSnapshot>();
  const logger: ContextEngineLogger = {
    debug: (...args: unknown[]) => log.debug(undefined, ...args),
    warn: (...args: unknown[]) => log.warn(undefined, ...args),
  };
  const createEngine = options.createEngine ?? createContextEngine;
  let disposed = false;
  let usageClock = 0;

  const disposeEngine = (engine: ContextEngine): void => {
    void engine.dispose().catch((error) => {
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
      disposeEngine(entry.engine);
    }
  };

  const emitStatus = (workspacePath: string, engine: ContextEngine): void => {
    if (disposed) return;
    try {
      emitter.fire(toSnapshot(workspacePath, engine.getStatus(workspacePath)));
    } catch (error) {
      log.warn(undefined, "发布索引状态失败", error);
    }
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
    const entry: EngineEntry = {
      engine: createEngine({
        cacheDir: workspaceCacheDir(key),
        logger,
        lineage: {
          ...(options.lineageEnricher ? { enricher: options.lineageEnricher } : {}),
          // Git 历史在后台完成后补发一次状态，UI 胶囊能收敛到真实的 lineageCommits。
          onDidUpdate: (updatedWorkspacePath: string) => {
            const current = engines.get(resolve(updatedWorkspacePath));
            if (current) {
              emitStatus(updatedWorkspacePath, current.engine);
            }
          },
        },
      }),
      lastUsed: ++usageClock,
      active: 0,
    };
    engines.set(key, entry);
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
      .then(() => emitStatus(workspacePath, entry.engine))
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
      // getStatus 本身不触发索引；首次读取时补一次后台刷新，保证 UI 不需要额外调用。
      if (!current.ready && !current.indexing) {
        startIndexing(workspacePath, entry);
      }
      return toSnapshot(workspacePath, engine.getStatus(workspacePath));
    });
  };

  return {
    onDidChangeStatus: emitter.event,

    getStatus: status,

    async refresh(workspacePath: string): Promise<ContextStatusSnapshot> {
      return runWithEngine(workspacePath, async (engine) => {
        await engine.refresh(workspacePath);
        const snapshot = toSnapshot(workspacePath, engine.getStatus(workspacePath));
        emitStatus(workspacePath, engine);
        return snapshot;
      });
    },

    async query(input: ContextQueryInput): Promise<ContextQueryResult> {
      return runWithEngine(input.workspacePath, async (engine) => {
        try {
          return await engine.queryContext(input);
        } finally {
          // 查询可能触发首次索引或后台刷新；完成后再广播状态，UI 才能拿到真实计数。
          emitStatus(input.workspacePath, engine);
        }
      });
    },

    async getRepoSymbolMap(input: RepoMapInput): Promise<RepoMapResult> {
      return runWithEngine(input.workspacePath, async (engine) => {
        try {
          return await engine.getRepoSymbolMap(input);
        } finally {
          emitStatus(input.workspacePath, engine);
        }
      });
    },

    async queryLineage(input: ContextLineageQueryInput): Promise<ContextLineageQueryResult> {
      return runWithEngine(input.workspacePath, async (engine) => {
        try {
          return await engine.queryLineage(input);
        } finally {
          // 查询可能顺带启动后台 Git 历史索引；广播一次让 UI 看到 lineageIndexing。
          emitStatus(input.workspacePath, engine);
        }
      });
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      const activeEngines = [...engines.values()];
      engines.clear();
      emitter.dispose();
      await Promise.all(
        activeEngines.map((entry) =>
          entry.engine.dispose().catch((error) => {
            log.warn(undefined, "释放 Context Engine 失败", error);
          }),
        ),
      );
    },
  };
}

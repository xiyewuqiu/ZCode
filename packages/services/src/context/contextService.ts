import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import {
  createContextEngine,
  type ContextEngine,
  type ContextEngineLogger,
} from "@zcode/context-engine";
import type {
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

export interface ContextService extends IContextService {
  /** 释放所有 workspace 的索引；由 Host 的 dispose 生命周期调用。 */
  dispose(): Promise<void>;
}

export interface CreateContextServiceOptions {
  /** 测试或宿主自定义引擎工厂；缺省使用 `@zcode/context-engine`。 */
  createEngine?: (options: {
    cacheDir: string;
    logger?: ContextEngineLogger;
  }) => ContextEngine;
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
  };
}

/**
 * Context Engine 的 Host 侧服务。
 *
 * 每个 workspace 独立引擎与缓存目录；不在构造时扫描文件系统。第一次 getStatus/query/
 * getRepoSymbolMap 才创建引擎并启动索引，refresh 等待增量刷新完成。事件只在
 * 索引/查询完成后发布，不额外起 timer。
 */
export function createContextService(options: CreateContextServiceOptions = {}): ContextService {
  const engines = new Map<string, ContextEngine>();
  const emitter = new Emitter<ContextStatusSnapshot>();
  const logger: ContextEngineLogger = {
    debug: (...args: unknown[]) => log.debug(undefined, ...args),
    warn: (...args: unknown[]) => log.warn(undefined, ...args),
  };
  const createEngine = options.createEngine ?? createContextEngine;
  let disposed = false;

  const getEngine = (workspacePath: string): ContextEngine => {
    if (disposed) {
      throw new Error("context service is disposed");
    }
    const key = resolve(workspacePath);
    let engine = engines.get(key);
    if (!engine) {
      engine = createEngine({ cacheDir: workspaceCacheDir(key), logger });
      engines.set(key, engine);
    }
    return engine;
  };

  const emitStatus = (workspacePath: string, engine: ContextEngine): void => {
    if (disposed) return;
    try {
      emitter.fire(toSnapshot(workspacePath, engine.getStatus(workspacePath)));
    } catch (error) {
      log.warn(undefined, "发布索引状态失败", error);
    }
  };

  const startIndexing = (workspacePath: string, engine: ContextEngine): void => {
    void engine
      .refresh(workspacePath)
      .then(() => emitStatus(workspacePath, engine))
      .catch((error) => {
        log.warn(undefined, "后台索引失败", {
          workspacePath,
          error: error instanceof Error ? error.message : String(error),
        });
      });
  };

  const status = async (workspacePath: string): Promise<ContextStatusSnapshot> => {
    const engine = getEngine(workspacePath);
    const current = engine.getStatus(workspacePath);
    // getStatus 本身不触发索引；首次读取时补一次后台刷新，保证 UI 不需要额外调用。
    if (!current.ready && !current.indexing) {
      startIndexing(workspacePath, engine);
    }
    return toSnapshot(workspacePath, engine.getStatus(workspacePath));
  };

  return {
    onDidChangeStatus: emitter.event,

    getStatus: status,

    async refresh(workspacePath: string): Promise<ContextStatusSnapshot> {
      const engine = getEngine(workspacePath);
      await engine.refresh(workspacePath);
      const snapshot = toSnapshot(workspacePath, engine.getStatus(workspacePath));
      emitStatus(workspacePath, engine);
      return snapshot;
    },

    async query(input: ContextQueryInput): Promise<ContextQueryResult> {
      const engine = getEngine(input.workspacePath);
      try {
        return await engine.queryContext(input);
      } finally {
        // 查询可能触发首次索引或后台刷新；完成后再广播状态，UI 才能拿到真实计数。
        emitStatus(input.workspacePath, engine);
      }
    },

    async getRepoSymbolMap(input: RepoMapInput): Promise<RepoMapResult> {
      const engine = getEngine(input.workspacePath);
      try {
        return await engine.getRepoSymbolMap(input);
      } finally {
        emitStatus(input.workspacePath, engine);
      }
    },

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      const activeEngines = [...engines.values()];
      engines.clear();
      emitter.dispose();
      await Promise.all(
        activeEngines.map((engine) =>
          engine.dispose().catch((error) => {
            log.warn(undefined, "释放 Context Engine 失败", error);
          }),
        ),
      );
    },
  };
}

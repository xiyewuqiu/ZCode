import { join, resolve } from "node:path";
import {
  forgetIndexEntry,
  readIndexDeletionTarget,
  resolveWorkspaceIndexKey,
  setIndexEnabled,
  testEmbeddingProviderConnection,
  testRerankProviderConnection,
  type ContextEngineRetrievalConfig,
  type ContextIndexLifecycle,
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
import type { IContextService } from "./context.js";
import {
  CONTEXT_DB_FILE,
  idleSnapshot,
  resolveIndexState,
  resolveReadyChannels,
} from "./indexStorage.js";

import { createContextEnginePool, isWorkspacePath, type CreateContextServiceOptions } from "./contextServiceEngines.js";
export type { CreateContextServiceOptions } from "./contextServiceEngines.js";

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

/**
 * Context Engine 的 Host 侧服务（V2）。
 *
 * - 与 CLI 共享 `{dataBaseDir}/.zcode/v2/context-index` SQLite WAL 根目录；
 * - 对已激活的工作区开启递归文件监听 + 防抖增量重索；
 * - 支持运行期热插拔量化语义向量提供方（Ollama / OpenAI 兼容）。
 */
export function createContextService(options: CreateContextServiceOptions = {}): ContextService {
  const pool = createContextEnginePool(options);
  const {
    indexRootDir, storage, entryFor, retiredEntries, currentEnablement, assertServiceActive,
    getEngineEntry, acquireEntry, finishEntryUse, isCurrentEntry, activateEntry, clearWatchChanges,
    runQuery, startIndexing, applyChanges, enqueueWorkspaceCommand, waitForCleanup,
    fireStatus, publishStatus, liveSnapshot, markSnapshotEnabled,
    onDidChangeStatus, updateRetrievalConfig, dispose,
  } = pool;
  type EngineEntry = ReturnType<typeof getEngineEntry>;
  // 关闭态删除前后 enablementId 都为空，不能仅靠它识别跨过清盘点的冷读。
  let deletionRevision = 0;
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
  const readWorkspaceSnapshot = async (workspacePath: string): Promise<ContextStatusSnapshot> => {
    assertServiceActive();
    if (!isWorkspacePath(workspacePath)) throw new Error("workspacePath is required");
    const key = resolve(workspacePath);
    // 修复原因（2026-12-27）：跨代冷读和借用都须先归还再重采一次；反复切换不能递归拖住整组状态和增强请求。
    const first = await sampleWorkspaceSnapshot(workspacePath, key);
    if (first) return first;
    assertServiceActive();
    const second = await sampleWorkspaceSnapshot(workspacePath, key);
    if (second) return second;
    assertServiceActive();
    return readSummaryFailureSnapshot(workspacePath, currentEnablement(key) !== undefined,
      new Error("Workspace index changed while reading status"));
  };

  const sampleWorkspaceSnapshot = async (
    workspacePath: string, key: string,
  ): Promise<ContextStatusSnapshot | undefined> => {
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
        if (!isCurrentEntry(key, entry)) return undefined;
        const snapshot = liveSnapshot(workspacePath, entry);
        if (!isCurrentEntry(key, entry)) return undefined;
        return { ...snapshot, indexBytes };
      } catch (error) {
        if (!isCurrentEntry(key, entry)) return undefined;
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
      if (stale()) return undefined;
      if (!summary) return markSnapshotEnabled(idleSnapshot(workspacePath), indexEnabled);
      // 关闭保库。老摘要没有占用时只 stat 文件，不借开关推断磁盘统计。
      const indexBytes = summary.indexBytes ?? (await storage.readIndexBytes(key));
      // 异步读摘要期间可能发生删除、关开或同代首查；不能用冷摘要覆盖刚驻留的实例。
      if (stale()) return undefined;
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
      if (stale()) return undefined;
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
    return acquireEntry(entry, async (engine) => {
      const method = (engine as Partial<ContextIndexLifecycle>)[action];
      if (typeof method !== "function") return readWorkspaceSnapshot(key);
      method.call(engine, entry.workspaceKey);
      entry.lifecyclePinned = action === "resume" ? null : action;
      if (action === "cancel" && entry.watchState) clearWatchChanges(entry.watchState);
      if (action === "resume") activateEntry(entry);
      return publishStatus(key, entry) ?? readWorkspaceSnapshot(key);
    });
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
      if (!pool.disposed) currentEnablement(key);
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
    onDidChangeStatus,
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
        return acquireEntry(entry, async () => {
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
        return acquireEntry(entry, async (engine) => {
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
        if (!pool.disposed && snapshot.indexEnabled === false && currentEnablement(key) === undefined) {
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
      if (pool.disposed) return Promise.reject(new Error("context service is disposed"));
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
        }, target, () => {
          // 修复原因（2026-12-27）：摘条目提交后在原注册表锁内投递零值，避免迟到覆盖关开再关闭的新代保库统计。
          if (!pool.disposed) fireStatus(markSnapshotEnabled(idleSnapshot(workspacePath), false));
        });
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
      if (pool.disposed) throw new Error("context service is disposed");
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

    updateRetrievalConfig,
    dispose,
  };
}

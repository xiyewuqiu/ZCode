import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  resolveWorkspaceIndexKey,
} from "@zcode/context-engine";
import { Event, type IDisposable } from "@zcode/rpc";
import type { IFileWatcherService } from "#src/fileWatcher/fileWatcher.js";

export interface WorkspaceWatchState {
  watcherId: string | null;
  subscription: IDisposable | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  pendingRelPaths: Set<string>;
  needsFullRefresh: boolean;
  disposed: boolean;
  /** watch() 尚未完成时，退休必须等待它解析并主动 unwatch，避免幽灵监听。 */
  setupPromise: Promise<void>;
}

/** 监听器只借用引擎条目的生命周期字段，不拥有引擎或索引状态。 */
export interface ContextWorkspaceWatchEntry {
  readonly workspaceKey: string;
  watchState: WorkspaceWatchState | null;
  watchCleanupPromise: Promise<void> | null;
  retired: PromiseWithResolvers<void> | null;
  lifecyclePinned: "pause" | "cancel" | null;
}

export interface ContextWorkspaceWatchDependencies {
  watcherService?: Pick<IFileWatcherService, "watch" | "onDynamicChange">;
  retiredEntries: Iterable<ContextWorkspaceWatchEntry>;
  isCurrentEntry(workspacePath: string, entry: ContextWorkspaceWatchEntry): boolean;
  entryFor(path: string): ContextWorkspaceWatchEntry | undefined;
  clearWatchChanges(state: WorkspaceWatchState): void;
  stopWatchState(entry: ContextWorkspaceWatchEntry): Promise<void>;
  applyChanges(entry: ContextWorkspaceWatchEntry, paths: readonly string[]): Promise<void>;
  emitStatus(workspacePath: string, entry: ContextWorkspaceWatchEntry): void;
  waitForCleanup(pending: Iterable<Promise<void>>): Promise<void>;
  shouldIgnoreChangedPath(path: string): boolean;
  warn(message: string, error?: unknown): void;
  debug(message: string, details: Record<string, unknown>): void;
  debounceMs: number;
}

/**
 * 为一个已激活的工作区建立递归监听。
 *
 * 监听器不创建引擎、不改变开关代，也不自行决定退休；所有权仍在 ContextService，
 * 这里只负责把文件事件合并后交回服务的 applyChanges 端口。
 */
export function startContextWorkspaceWatch(
  workspaceKey: string,
  entry: ContextWorkspaceWatchEntry,
  deps: ContextWorkspaceWatchDependencies,
): void {
  const watcherService = deps.watcherService;
  if (!watcherService || entry.watchState || entry.watchCleanupPromise || !deps.isCurrentEntry(workspaceKey, entry)) {
    return;
  }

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
  const isWatching = () =>
    entry.watchState === watchState && !watchState.disposed && deps.isCurrentEntry(workspaceKey, entry);
  const releaseWatch = (): void => {
    if (entry.watchState !== watchState) return;
    const cleanup = deps.stopWatchState(entry);
    void cleanup.then(
      () => {
        if (!entry.retired && entry.watchCleanupPromise === cleanup) entry.watchCleanupPromise = null;
      },
      (error: unknown) => deps.warn("工作区索引监听清理失败", error),
    );
  };

  const flushWatchChanges = (): void => {
    watchState.debounceTimer = null;
    if (!isWatching()) return;
    // 同批只要有一次根目录变化，具体文件列表就不再完整。只发一个根通知，
    // 交给内核按自动任务排队；显式 refresh 会错误解除用户的暂停或取消。
    const relPaths = watchState.needsFullRefresh ? ["."] : [...watchState.pendingRelPaths];
    deps.clearWatchChanges(watchState);
    if (relPaths.length === 0) return;
    // Host 底层 watcher 失效也会发最后一条根通知再释放 id。保留这次刷新，但不能
    // 永远把这个空订阅报告为 watching 或挡住下一次显式使用时重新挂监听。
    if (relPaths[0] === "." && watchState.watcherId !== null) {
      try {
        if (watcherService.onDynamicChange(watchState.watcherId) === Event.None) releaseWatch();
      } catch (error) {
        releaseWatch();
        deps.warn("工作区索引监听已失效", error);
      }
    }
    void deps.applyChanges(entry, relPaths).catch((error: unknown) => {
      deps.debug("增量更新工作区索引失败", {
        workspacePath: workspaceKey,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };

  const subscribe = async (): Promise<void> => {
    try {
      // 跨窗口快速关开不会经过本窗口的命令链。只等旧监听归还，不等旧查询结束。
      const key = resolveWorkspaceIndexKey(workspaceKey);
      const previous = [...deps.retiredEntries].flatMap((old) =>
        old.watchCleanupPromise && resolveWorkspaceIndexKey(old.workspaceKey) === key
          ? [old.watchCleanupPromise]
          : [],
      );
      if (previous.length) await deps.waitForCleanup(previous);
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
        if (event.dirPath && deps.entryFor(event.dirPath) !== entry) return;
        // changedPath 缺失和明确指向工作区根（relative 返回空串）都不是无效事件。
        const rel = event.changedPath && event.changedPath !== "."
          ? relative(workspaceKey, resolve(workspaceKey, event.changedPath)).split(sep).join("/")
          : "";
        if (!rel) {
          watchState.needsFullRefresh = true;
          watchState.pendingRelPaths.clear();
        } else {
          // 只拒绝真正越界的段或不同盘符；..foo 仍是合法的工作区内文件。
          if (isAbsolute(rel) || rel === ".." || rel.startsWith("../") || deps.shouldIgnoreChangedPath(rel)) return;
          if (!watchState.needsFullRefresh) watchState.pendingRelPaths.add(rel);
        }
        if (watchState.debounceTimer) clearTimeout(watchState.debounceTimer);
        watchState.debounceTimer = setTimeout(flushWatchChanges, deps.debounceMs);
      });
      if (isWatching()) deps.emitStatus(workspaceKey, entry);
    } catch (error: unknown) {
      if (!watchState.disposed) {
        // 清理会等待 setupPromise，此处不能反向等待它。
        releaseWatch();
        deps.warn("开启工作区索引监听失败，退回手动与查询刷新", error);
      }
    } finally {
      setup.resolve();
    }
  };
  void subscribe();
}

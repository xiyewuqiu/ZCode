import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { ContextEngineLogger } from "./contract.js";
import { mapLimit, yieldToEventLoop } from "./async.js";
import { createFileBatchWriter } from "./batchedWrites.js";
import type { ExtractedReferenceDraft } from "./extract/index.js";
import {
  processWorkspaceFile,
  type FileProcessOutcome,
} from "./fileProcessor.js";
import { toWorkspaceRelative } from "./paths.js";
import { readIndexRecoverySnapshot } from "./sqliteQueries.js";
import { scanWorkspace, type ScannedFile, type ScanResult } from "./scanner.js";
import {
  type ContextSqliteStore,
  type UpsertFilePayload,
} from "./sqliteStore.js";
import { countDegradedFiles } from "./statusSnapshot.js";

/**
 * 一次全量/刷新扫描的执行体（v3 M2 从 `indexer.ts` 抽出）。
 *
 * 职责边界：
 * - 本模块只做「扫描 → 三级快筛解析 → 分批写库 → 边重建回调」；
 * - ready/lastIndexedAt/向量队列/状态广播等引擎状态由调用方在 `completed` 后处理；
 * - 中断检查通过 `isInterrupted()` 注入（pause/cancel/dispose 统一由引擎判定）。
 */

export interface FullIndexRunDeps {
  workspacePath: string;
  store: ContextSqliteStore;
  /** 自动扫描必须沿用准入时的凭据；重新取样会把刚抢到写权的另一窗口当作可接管的旧代。 */
  admittedMarker?: ReturnType<ContextSqliteStore["getIndexMarker"]>;
  /** 本轮开始前是否已就绪（冷启动时即使零变化也要写 meta）。 */
  ready: boolean;
  /** 本进程已解析的文件引用；扫描结果会就地补全。 */
  refsByFile: Map<string, ExtractedReferenceDraft[]>;
  maxFiles: number;
  maxFileBytes: number;
  concurrency: number;
  extraIgnore: readonly string[];
  logger: ContextEngineLogger;
  /** pause/cancel/dispose 的协作检查点。 */
  isInterrupted: () => boolean;
  /** 每批提交后的进度通知（通常触发一次状态广播）。 */
  onProgress: () => void;
  /** 扫描失败的内存投影；持久化由本执行体按本代 guard 负责。 */
  onScanError: (error: unknown) => void;
  /** 边重建：由引擎注入（子集重建 + 全量重建 + target_symbol 重绑）。 */
  rebuildEdges: (input: {
    updatedFiles: readonly string[];
    removedFiles: readonly string[];
    shouldRebuildAll: boolean;
    /** 本轮全扫的覆盖事实；增量批次不能推断整仓是否截断。 */
    fullScanTruncated?: boolean;
    isInterrupted?: () => boolean;
  }) => Promise<void>;
}

export interface FullIndexRunResult {
  /** false 表示被中断、扫描失败或持久代失效；调用方不得把 ready 置真。 */
  completed: boolean;
  /** 完成时的索引时间戳（Unix ms）。 */
  lastIndexedAt: number | null;
  /** 仅 completed=true 时返回；调用方据此拒绝发布过期内存投影。 */
  generation?: string;
}

// mapLimit 只限制同时工作的解析器，不限制返回数组里积压的源码和 chunk。按窗先写后读，
// 边解析仍等所有文件和符号写完，跨窗口只保留路径和引用草稿。
const PARSE_WINDOW_SIZE = 40;
type ExistingFileStats = ReturnType<typeof readIndexRecoverySnapshot>["existingStats"];

export async function runFullIndexPass(deps: FullIndexRunDeps): Promise<FullIndexRunResult> {
  const maxFiles = normalizePositiveLimit(deps.maxFiles, "maxFiles");
  const maxFileBytes = normalizePositiveLimit(deps.maxFileBytes, "maxFileBytes");
  const concurrency = normalizePositiveLimit(deps.concurrency, "concurrency");
  const stopped = { completed: false, lastIndexedAt: null };
  if (deps.isInterrupted()) return stopped;
  const { store, refsByFile } = deps;
  const previous = deps.admittedMarker ?? store.getIndexMarker();
  const reuseStoredEdges = deps.ready && previous.complete;
  let generation: string;
  try {
    // 等写锁期间另一个 Host 可能刚接管或完成。不能按旧 ready 跳过水合，
    // 更不能拿排队前的扫描意图覆盖它的新代。
    generation = store.beginIndexBuild(() => {
      if (deps.isInterrupted()) return false;
      const marker = store.getIndexMarker();
      return marker.generation === previous.generation && marker.complete === previous.complete &&
        marker.lastIndexedAt === previous.lastIndexedAt && marker.lastError === previous.lastError;
    });
  } catch (error) {
    if (isIndexGenerationChangedError(error)) return stopped;
    throw error;
  }

  const isCurrentBuild = () => !deps.isInterrupted() && store.isCurrentIndexBuild(generation);
  const isInterrupted = () => !isCurrentBuild();
  try {
    if (isInterrupted()) return stopped;
    // 旧代中断时可能只有解析结果，没有对应的文件事务；缓存不能作为水合凭据。
    refsByFile.clear();
    let scan: ScanResult | undefined;
    try {
      // scanner 达到上限就停止。多探一项才能区分「刚好满额」和「确有未遍历文件」。
      scan = await scanWorkspace({
        workspacePath: deps.workspacePath,
        maxFiles: maxFiles + 1,
        extraIgnore: deps.extraIgnore,
        logger: deps.logger,
      });
      if (scan.files.length > maxFiles) {
        scan.files.pop();
        scan.truncated = true;
      }
      const unreadable = scan.unreadableDirectories ?? [];
      if (scan.incomplete || unreadable.length) {
        // 不可读目录、深度限制、规则文件读取失败都不是空目录，禁止按差集删行或签完成代。
        const reason = unreadable.length
          ? `unreadable directories: ${unreadable.map((path) => path || ".").join(", ")}`
          : "scanner reported an incomplete traversal";
        throw new Error(`context-engine: workspace scan incomplete; ${reason}`);
      }
    } catch (error) {
      // 遍历失败不证明超额；只有扫描器确实碰到预算时才随错误一起登记截断，不能覆盖旧标记。
      if (isCurrentBuild() && persistIndexFailure(store, deps.logger, generation, error, isCurrentBuild, scan?.truncated) && isCurrentBuild()) {
        deps.onScanError(error);
      }
      return stopped;
    }
    if (isInterrupted()) return stopped;
    if (scan.truncated) {
      // 文件解析可能被暂停或取消，等到批次收尾再登记会让已确认的超额从进度和重启快照中消失。
      store.runTransaction(() => store.setMeta("truncated", "1"), isCurrentBuild);
      deps.logger.warn(`context-engine: scan limited to ${maxFiles} files for ${deps.workspacePath}`);
    }

    const recovery = readIndexRecoverySnapshot(store, deps.workspacePath);
    if (recovery.marker.generation !== generation || recovery.marker.complete || !isCurrentBuild()) return stopped;
    const { existingStats, failedPaths, legacyCount } = recovery;
    // 中断后若先按较小预算重试，complete 只保证预算内的边已写入。首次恢复完整覆盖时
    // 必须重新解析未变调用方；仅重绑已有边无法补回预算外从未写入的引用。
    const restoreReferences = !reuseStoredEdges || (!scan.truncated && store.getMeta("truncated") === "1");
    const removedPaths = await findRemovedPaths(deps, scan, existingStats, failedPaths, isInterrupted);
    if (isInterrupted()) return stopped;
    const updatedFiles: string[] = [];
    const commit = createFileBatchWriter();
    const writer = {
      store,
      existingPaths: new Set(existingStats.keys()),
      shouldStop: deps.isInterrupted,
      isCurrent: () => store.isCurrentIndexBuild(generation),
      onCheckpoint: deps.onProgress,
    };

    for (let start = 0; start < scan.files.length; start += PARSE_WINDOW_SIZE) {
      if (isInterrupted()) return stopped;
      const entries = scan.files.slice(start, start + PARSE_WINDOW_SIZE);
      const outcomes = await mapLimit<ScannedFile, FileProcessOutcome>(entries, concurrency, (entry) => {
        if (deps.isInterrupted()) return Promise.resolve(null);
        // 引用可复用时只重试故障路径。仅有计数的旧库无法定位，须全量复核。
        const retry = restoreReferences || legacyCount > 0 || failedPaths.has(entry.path);
        return processWorkspaceFile({
          workspacePath: deps.workspacePath,
          entry,
          prev: retry ? undefined : existingStats.get(entry.path),
          maxFileBytes,
          logger: deps.logger,
        });
      });
      if (isInterrupted()) return stopped;

      const toUpsert: UpsertFilePayload[] = [];
      const touchedMtimes: Array<{ filePath: string; mtimeMs: number }> = [];
      for (const outcome of outcomes) {
        if (!outcome) throw new Error("context-engine: missing file processing result");
        const { filePath } = outcome;
        if (outcome.status === "failed") {
          // 读取失败不是删除：保留原行和边，下一轮不能再用旧 mtime/hash 跳过它。
          failedPaths.add(filePath);
          continue;
        }
        failedPaths.delete(filePath);
        if (outcome.status === "updated") {
          if (!outcome.payload) throw new Error(`context-engine: missing index payload for ${filePath}`);
          toUpsert.push(outcome.payload);
          updatedFiles.push(filePath);
          refsByFile.set(filePath, outcome.references);
        } else if (outcome.status === "deleted" && existingStats.has(filePath)) {
          removedPaths.push(filePath);
        } else if (outcome.status === "hash_matched_mtime" && outcome.mtimeMs !== undefined) {
          touchedMtimes.push({ filePath, mtimeMs: outcome.mtimeMs });
        }
      }
      const committed = await commit({ ...writer, touchedMtimes, toDelete: [], toUpsert });
      if (!committed) return stopped;
    }

    const goModuleRead = await readGoModulePathForIndex(deps.workspacePath);
    if (isInterrupted()) return stopped;
    // go.mod 的权限/I/O 失败不是文件已删除，不能清掉旧路径让整库 Go 引用解析漂移。
    if (goModuleRead.kind === "unreadable") {
      deps.logger.warn("context-engine: cannot read go.mod; preserving previous module path", goModuleRead.error);
    }
    const degradedTotal = countDegradedFiles(store);
    // 预算截断时仍保留旧库中无法定位的故障计数，和路径同事务提交。
    const failedTotal = Math.max(failedPaths.size, scan.truncated ? legacyCount : 0);
    store.runTransaction(() => {
      if (goModuleRead.kind === "ok" && goModuleRead.path) {
        store.setMeta("go_module_path", goModuleRead.path);
      } else if (goModuleRead.kind !== "unreadable") {
        store.db.prepare("DELETE FROM meta WHERE key='go_module_path'").run();
      }
      store.setMeta("degraded_file_count", String(degradedTotal));
      store.setMeta("failed_file_paths", JSON.stringify([...failedPaths]));
      store.setMeta("failed_file_count", String(failedTotal));
    }, isCurrentBuild);

    // 从完整代刷新且失败路径都有旧行时，保留旧边并上报 partial；停在 building 会阻断随后
    // 针对该文件的增量修复。首建缺基线、缺行或预算外故障无法定位时仍不能补签完成代。
    const unresolved = [...failedPaths].some((path) => !reuseStoredEdges || !existingStats.has(path));
    if (unresolved || (scan.truncated && legacyCount > 0)) {
      const error = new Error(`context-engine: ${failedTotal} file(s) could not be indexed`);
      if (persistIndexFailure(store, deps.logger, generation, error, isCurrentBuild) && isCurrentBuild()) {
        deps.onScanError(error);
      }
      return stopped;
    }

    const uniqueRemovedPaths = [...new Set(removedPaths)];
    if (uniqueRemovedPaths.length) {
      const committed = await commit({
        ...writer,
        touchedMtimes: [],
        toDelete: uniqueRemovedPaths,
        toUpsert: [],
      });
      if (!committed) return stopped;
    }

    // 完整覆盖时每行都应已重解析，或在上面确认可保留旧行的失败集合中；预算外行不作此推断。
    if (!scan.truncated && restoreReferences && refsByFile.size + failedPaths.size !== store.getStats().fileCount) {
      throw new Error("context-engine: cannot restore all references from an incomplete index");
    }
    if (isInterrupted()) return stopped;
    if (restoreReferences || updatedFiles.length || uniqueRemovedPaths.length) {
      await deps.rebuildEdges({
        updatedFiles,
        removedFiles: uniqueRemovedPaths,
        shouldRebuildAll: restoreReferences || updatedFiles.length > Math.max(50, scan.files.length * 0.5),
        fullScanTruncated: scan.truncated,
        isInterrupted,
      });
    }
    if (isInterrupted()) return stopped;
    const now = Date.now();
    if (!store.completeIndexBuild(generation, now, isCurrentBuild, scan.truncated)) return stopped;
    return { completed: true, lastIndexedAt: now, generation };
  } catch (error) {
    if (isIndexGenerationChangedError(error) || deps.isInterrupted()) return stopped;
    if (!isCurrentBuild()) return stopped;
    if (persistIndexFailure(store, deps.logger, generation, error, isCurrentBuild)) throw error;
    return stopped;
  } finally {
    refsByFile.clear();
  }
}

async function findRemovedPaths(
  deps: FullIndexRunDeps,
  scan: ScanResult,
  existingStats: ExistingFileStats,
  failedPaths: Set<string>,
  isInterrupted: () => boolean,
): Promise<string[]> {
  const omitted = new Set(existingStats.keys());
  for (const path of failedPaths) omitted.add(path);
  for (const file of scan.files) omitted.delete(file.path);
  const removed: string[] = [];
  const paths = [...omitted];
  for (let start = 0; start < paths.length; start += PARSE_WINDOW_SIZE) {
    if (isInterrupted()) break;
    const window = paths.slice(start, start + PARSE_WINDOW_SIZE);
    // 完整遍历还会淘汰新被忽略的路径。截断的差集则混有未扫描的活文件，
    // 只复核旧路径是否确已消失，不读取预算外的源码，也不为每条路径同步重读授权注册表。
    const missing = scan.truncated
      ? await mapLimit(window, deps.concurrency, (path) => confirmRemoval(deps, path, failedPaths))
      : window;
    for (const path of missing) {
      if (path === null) continue;
      failedPaths.delete(path);
      if (existingStats.has(path)) removed.push(path);
    }
    if (!scan.truncated && start % (PARSE_WINDOW_SIZE * 8) === 0) await yieldToEventLoop();
  }
  return removed;
}

async function confirmRemoval(
  deps: FullIndexRunDeps,
  path: string,
  failedPaths: Set<string>,
): Promise<string | null> {
  if (toWorkspaceRelative(deps.workspacePath, path) !== path) return null;
  try {
    // 单次 lstat(完整路径) 仍会跟随中间目录的软链，必须与扫描器一样逐段排除。
    const parts = path.split("/");
    let current = deps.workspacePath;
    for (const [index, part] of parts.entries()) {
      current = join(current, part);
      const info = await lstat(current);
      if (index === parts.length - 1 ? !info.isFile() : !info.isDirectory()) return path;
    }
    return null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return path;
    deps.logger.warn(`context-engine: cannot verify omitted file ${path}; preserving indexed data`, error);
    failedPaths.add(path);
    return null;
  }
}

interface GoModulePathRead {
  kind: "ok" | "missing" | "invalid" | "unreadable";
  path?: string | null;
  error?: unknown;
}

async function readGoModulePathForIndex(workspacePath: string): Promise<GoModulePathRead> {
  try {
    const content = await readFile(join(workspacePath, "go.mod"), "utf8");
    const match = /^\s*module\s+(\S+)/mu.exec(content);
    return match?.[1] ? { kind: "ok", path: match[1] } : { kind: "invalid", path: null };
  } catch (error) {
    const code =
      typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing", path: null };
    if (code === "EISDIR") return { kind: "invalid", path: null };
    return { kind: "unreadable", error };
  }
}

function isIndexGenerationChangedError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "index_generation_changed"
  );
}

function normalizePositiveLimit(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`context-engine: invalid ${name} limit`);
  }
  return value;
}

function persistIndexFailure(
  store: ContextSqliteStore,
  logger: ContextEngineLogger,
  generation: string,
  error: unknown,
  isCurrent: () => boolean,
  truncated = false,
): boolean {
  const message = error instanceof Error ? error.message : String(error);
  try {
    if (!isCurrent()) return false;
    // 错误、截断标记与 building 代必须由存储层以同一 guarded transition 竞争完成。
    return store.failIndexBuild(generation, message, isCurrent, truncated);
  } catch (persistError) {
    if (!isIndexGenerationChangedError(persistError)) {
      logger.warn("context-engine: cannot persist index error", persistError);
    }
    return false;
  }
}

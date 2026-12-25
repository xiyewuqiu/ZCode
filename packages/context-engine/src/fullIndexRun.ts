import type { ContextEngineLogger } from "./contract.js";
import { mapLimit } from "./async.js";
import { commitFileWritesInBatches } from "./batchedWrites.js";
import type { ExtractedReferenceDraft } from "./extract/index.js";
import {
  processWorkspaceFile,
  readGoModulePath,
  type FileProcessOutcome,
} from "./fileProcessor.js";
import { listFileStats } from "./sqliteQueries.js";
import { scanWorkspace, type ScannedFile } from "./scanner.js";
import type { ContextSqliteStore, UpsertFilePayload } from "./sqliteStore.js";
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
  /** 扫描失败回写 lastError：否则调用方 finally 会把失败当成「被打断」无限重跑。 */
  onScanError: (error: unknown) => void;
  /** 边重建：由引擎注入（子集重建 + 全量重建 + target_symbol 重绑）。 */
  rebuildEdges: (input: {
    updatedFiles: readonly string[];
    removedFiles: readonly string[];
    shouldRebuildAll: boolean;
  }) => Promise<void>;
}

export interface FullIndexRunResult {
  /** false 表示被中断或扫描失败；调用方不得把 ready 置真。 */
  completed: boolean;
  /** 完成时的索引时间戳（Unix ms）。 */
  lastIndexedAt: number | null;
}

export async function runFullIndexPass(deps: FullIndexRunDeps): Promise<FullIndexRunResult> {
  let scan;
  try {
    scan = await scanWorkspace({
      workspacePath: deps.workspacePath,
      maxFiles: deps.maxFiles,
      extraIgnore: deps.extraIgnore,
      logger: deps.logger,
    });
  } catch (error) {
    deps.logger.warn("context-engine: workspace scan failed", error);
    deps.onScanError(error);
    return { completed: false, lastIndexedAt: null };
  }
  if (deps.isInterrupted()) return { completed: false, lastIndexedAt: null };

  if (scan.truncated) {
    deps.logger.warn(
      `context-engine: scan truncated at ${deps.maxFiles} files for ${deps.workspacePath}`,
    );
  }

  const existingStats = listFileStats(deps.store);
  const scannedSet = new Set(scan.files.map((file) => file.path));
  const removedPaths: string[] = [];
  for (const oldPath of existingStats.keys()) {
    if (!scannedSet.has(oldPath)) {
      removedPaths.push(oldPath);
      deps.refsByFile.delete(oldPath);
    }
  }

  const outcomes = await mapLimit<ScannedFile, FileProcessOutcome>(
    scan.files,
    deps.concurrency,
    (entry) =>
      processWorkspaceFile({
        workspacePath: deps.workspacePath,
        entry,
        prev: existingStats.get(entry.path),
        maxFileBytes: deps.maxFileBytes,
        logger: deps.logger,
      }),
  );
  if (deps.isInterrupted()) return { completed: false, lastIndexedAt: null };

  const updatedPayloads: UpsertFilePayload[] = [];
  const touchedMtimes: Array<{ filePath: string; mtimeMs: number }> = [];
  let failedFileCount = 0;
  for (const outcome of outcomes) {
    if (!outcome) continue;
    if (outcome.status === "updated" && outcome.payload) {
      updatedPayloads.push(outcome.payload);
      deps.refsByFile.set(outcome.payload.meta.filePath, outcome.references);
    } else if (outcome.status === "deleted") {
      removedPaths.push(outcome.filePath);
      deps.refsByFile.delete(outcome.filePath);
      failedFileCount += 1;
    } else if (outcome.status === "hash_matched_mtime" && outcome.mtimeMs !== undefined) {
      touchedMtimes.push({ filePath: outcome.filePath, mtimeMs: outcome.mtimeMs });
    }
  }

  const now = Date.now();
  const goModulePath = await readGoModulePath(deps.workspacePath);

  if (
    removedPaths.length > 0 ||
    updatedPayloads.length > 0 ||
    touchedMtimes.length > 0 ||
    !deps.ready
  ) {
    const committed = await commitFileWritesInBatches({
      store: deps.store,
      touchedMtimes,
      toDelete: removedPaths,
      toUpsert: updatedPayloads,
      existingPaths: new Set(existingStats.keys()),
      shouldStop: deps.isInterrupted,
      onCheckpoint: deps.onProgress,
    });
    if (!committed || deps.isInterrupted()) return { completed: false, lastIndexedAt: null };
    // degraded 是整个库的事实（language 有值但 text_only=1），用一次 COUNT 拿全量，
    // 而不是只统计本轮变化的文件——后者会在增量刷新时把历史计数抹成 0。
    const degradedTotal = countDegradedFiles(deps.store);
    deps.store.runTransaction(() => {
      if (goModulePath) {
        deps.store.setMeta("go_module_path", goModulePath);
      } else {
        deps.store.db.prepare("DELETE FROM meta WHERE key='go_module_path'").run();
      }
      deps.store.setMeta("truncated", scan.truncated ? "1" : "0");
      deps.store.setMeta("degraded_file_count", String(degradedTotal));
      deps.store.setMeta("failed_file_count", String(failedFileCount));
      deps.store.setMeta("last_indexed_at", String(now));
    });
  } else {
    // 无变化的重复 refresh 必须幂等：只更新时间戳，不重写行、不覆盖历史计数。
    deps.store.setMeta("last_indexed_at", String(now));
  }

  if (removedPaths.length > 0 || updatedPayloads.length > 0) {
    const shouldRebuildAll =
      updatedPayloads.length > Math.max(50, scan.files.length * 0.5) &&
      deps.refsByFile.size >= scan.files.length * 0.5;
    await deps.rebuildEdges({
      updatedFiles: updatedPayloads.map((payload) => payload.meta.filePath),
      removedFiles: removedPaths,
      shouldRebuildAll,
    });
  } else if (deps.store.getStats().edgeCount === 0) {
    await deps.rebuildEdges({ updatedFiles: [], removedFiles: [], shouldRebuildAll: true });
  }

  return { completed: true, lastIndexedAt: now };
}


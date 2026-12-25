import { statSync } from "node:fs";
import type { ContextIndexStatus } from "./contract.js";
import { CONTEXT_LANGUAGES } from "./languages.js";
import type { ContextDbStats, ContextSqliteStore } from "./sqliteStore.js";

/**
 * 索引状态快照构建（v3 M2）。
 *
 * 从 `ContextIndexer.getStatus` 抽出来，只为了两件事：
 * 1. 把「无副作用 / 不扫全库」写成可读的单一实现；
 * 2. 控制 indexer.ts 的体积（仓库规则单文件 ≤ 800 行）。
 *
 * 计数全部来自 `store.getStats()` 的进程内缓存；其余字段来自 meta 单键读取与
 * 状态里缓存的字节数，绝不在这里跑 `COUNT(*)` 或遍历文件表。
 */
export interface StatusStateView {
  workspacePath: string;
  store: ContextSqliteStore;
  /** 索引是否已被本进程确认为就绪（库里有数据或本轮建完）。 */
  ready: boolean;
  /** 代码索引是否在跑（不含向量队列）。 */
  building: boolean;
  /** 向量/摘要队列是否在跑。 */
  vectorBuilding: boolean;
  lastIndexedAt: number | null;
  lastError: string | null;
  paused: boolean;
  /** 已缓存的索引库字节数；null 表示尚未计算（由调用方算完回填）。 */
  indexBytes: number | null;
}

export interface BuildStatusSnapshotInput {
  workspacePath: string;
  resolvedPath: string;
  state: StatusStateView | null;
  stats: ContextDbStats | null;
  lineage: { indexedCommits: number; indexing: boolean };
  vectorEnabled: boolean;
  rerankEnabled: boolean;
}

export function buildContextStatusSnapshot(input: BuildStatusSnapshotInput): ContextIndexStatus {
  const { state, stats } = input;
  const ready = Boolean(state && (state.ready || (stats && stats.fileCount > 0)));
  const indexing = state ? state.building || state.vectorBuilding : false;
  const indexState = state
    ? state.paused
      ? "paused"
      : state.building
        ? "building"
        : state.lastError
          ? "error"
          : "idle"
    : "idle";
  const lastError = state?.lastError ?? (state ? state.store.getMeta("last_error") : null);
  const chunkCount = stats?.chunkCount ?? 0;
  const symbolCount = stats?.symbolCount ?? 0;
  const edgeCount = stats?.edgeCount ?? 0;
  const vectorCount = stats?.vectorCount ?? 0;
  return {
    workspacePath: input.workspacePath,
    worktreeKey: state?.workspacePath ?? input.resolvedPath,
    ready,
    indexing,
    fileCount: stats?.fileCount ?? 0,
    symbolCount,
    chunkCount,
    edgeCount,
    vectorCount,
    vectorEnabled: input.vectorEnabled,
    rerankEnabled: input.rerankEnabled,
    fileSummaryCount: stats?.fileSummaryCount ?? 0,
    fileVectorCount: stats?.fileVectorCount ?? 0,
    cochangeEdgeCount: stats?.cochangeEdgeCount ?? 0,
    backend: "sqlite-v2",
    lastIndexedAt: stats?.lastIndexedAt ?? state?.lastIndexedAt ?? null,
    lineageCommits: input.lineage.indexedCommits,
    lineageIndexing: input.lineage.indexing,
    truncated: stats?.truncated ?? false,
    degradedFileCount: state ? readMetaCount(state.store, "degraded_file_count") : 0,
    failedFileCount: state ? readMetaCount(state.store, "failed_file_count") : 0,
    indexState,
    ...(lastError ? { lastError } : {}),
    ...(state ? { indexBytes: state.indexBytes ?? 0 } : {}),
    languages: [...CONTEXT_LANGUAGES],
    readyChannels: {
      fts: chunkCount > 0,
      symbols: symbolCount > 0,
      vectors: vectorCount > 0,
      graph: edgeCount > 0,
    },
  };
}

/** 读取 meta 里的计数字符串；非法值按 0 处理，绝不抛错（状态查询必须永远可用）。 */
function readMetaCount(store: ContextSqliteStore, key: string): number {
  const raw = store.getMeta(key);
  if (!raw) return 0;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

/**
 * 「按文本降级索引」的文件数（有 grammar 但解析失败）。
 *
 * 注意不能把 `text_only=1` 全算进来：Markdown/JSON/YAML 等本来就是**按设计**走文本切片
 * （`language` 为 NULL），把它们计成 degraded 会让管理页在文档仓库上显示几千条“降级”。
 * `fileProcessor` 在 AST 失败时会保留 `language` 并置 `text_only=1`，所以这里的判据是
 * 「text_only 且有 language」——语义与 `ContextStatusSnapshot.degradedFileCount` 的注释一致。
 */
export function countDegradedFiles(store: ContextSqliteStore): number {
  try {
    const row = store.db
      .prepare("SELECT COUNT(*) AS c FROM files WHERE text_only = 1 AND language IS NOT NULL")
      .get() as { c?: number } | undefined;
    return typeof row?.c === "number" ? row.c : 0;
  } catch {
    return 0;
  }
}

/**
 * 计算索引库（含 WAL/SHM 边车）磁盘占用。
 * 调用方负责把结果缓存回状态——状态轮询路径每 3 秒一次，不能反复 stat。
 */
export function computeIndexBytes(dbPath: string): number {
  let total = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      total += statSync(`${dbPath}${suffix}`).size;
    } catch {
      // 边车文件可能不存在
    }
  }
  return total;
}

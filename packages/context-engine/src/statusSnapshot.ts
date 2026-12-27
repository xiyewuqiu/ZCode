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
 * 计数和完成凭据只取调用方传入的 `store.getStatusStats()` 快照；字节数取已缓存的值。
 * 轮询投影不持有库句柄，避免另一连接恰好换代时混用两代数据。
 */
export interface StatusStateView {
  workspacePath: string;
  backend?: ContextIndexStatus["backend"];
  /** 代码索引是否在跑（不含向量队列）。 */
  building: boolean;
  /** 向量/摘要队列是否在跑。 */
  vectorBuilding: boolean;
  /** 仅限与本次统计同一代的本地诊断；持久错误直接取 stats。 */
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
  const { state } = input;
  // 冷读不打开库，也不借上次驻留时的统计。完成凭据、时间与持久错误必须同源，
  // 再读 state.ready 或另查 marker 会把旧计数和另一代的完成凭据拼在一起。
  const stats = state ? input.stats : null;
  const ready = stats?.complete === true;
  // indexer 已按同一 marker 筛过抢锁前失败的本地诊断；失败不撤销之前真正提交的完整代。
  const lastError = state?.lastError?.trim() || stats?.lastError?.trim() || null;
  const indexing = Boolean(state?.building && !state.paused);
  const indexState = state?.paused ? "paused" : indexing ? "building" : lastError ? "error" : "idle";
  const chunkCount = stats?.chunkCount ?? 0;
  const symbolCount = stats?.symbolCount ?? 0;
  const edgeCount = stats?.edgeCount ?? 0;
  const vectorCount = stats?.vectorCount ?? 0;
  const fileVectorCount = stats?.fileVectorCount ?? 0;
  return {
    workspacePath: input.workspacePath,
    worktreeKey: state?.workspacePath ?? input.resolvedPath,
    ready,
    // 首批向量可查时摘要仍可能在跑；不能用向量数推断队列结束，也不能把旧代的任务报成建库。
    indexing,
    vectorIndexing: ready && Boolean(state?.vectorBuilding && !state.paused),
    fileCount: stats?.fileCount ?? 0,
    symbolCount,
    chunkCount,
    edgeCount,
    vectorCount,
    vectorEnabled: input.vectorEnabled,
    rerankEnabled: input.rerankEnabled,
    fileSummaryCount: stats?.fileSummaryCount ?? 0,
    fileVectorCount,
    cochangeEdgeCount: stats?.cochangeEdgeCount ?? 0,
    // 冷暂停只登记了意图，没有句柄；不能伪造存储后端、占用或扫描结果。
    ...(state?.backend !== undefined ? { backend: state.backend } : {}),
    lastIndexedAt: stats?.lastIndexedAt ?? null,
    lineageCommits: stats ? input.lineage.indexedCommits : 0,
    lineageIndexing: Boolean(stats && !state?.paused && input.lineage.indexing),
    ...(stats?.truncated !== undefined ? { truncated: stats.truncated } : {}),
    // 分次读 meta 会把外部下一代的失败数拼到本代。缺键的旧库保留未知，首次读取
    // 就失败的路径没有 files 行，不能再按 fileCount 截断失败数。
    ...(stats?.degradedFileCount !== undefined ? { degradedFileCount: stats.degradedFileCount } : {}),
    ...(stats?.failedFileCount !== undefined ? { failedFileCount: stats.failedFileCount } : {}),
    indexState,
    ...(lastError ? { lastError } : {}),
    ...(state?.indexBytes != null ? { indexBytes: state.indexBytes } : {}),
    languages: [...CONTEXT_LANGUAGES],
    // readyChannels 表示“完整索引代上的可用通道”，不是拿半库当前已有行数猜可用性。
    // 空完整库仍然就绪；向量是可选通道，未配置 provider 时即使磁盘上有旧向量也不可用。
    readyChannels: {
      fts: ready,
      symbols: ready,
      // 换模型后旧向量仍计入总数，但检索只读取当前模型的切片或文件向量。
      vectors: ready && input.vectorEnabled && stats?.hasModelVectors === true,
      graph: ready,
    },
  };
}

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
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
  // 该计数在完成代提交前执行；SQLite 读失败不能伪装成 0 再签发 complete。
  const count = store.db
    .prepare("SELECT COUNT(*) AS c FROM files WHERE text_only = 1 AND language IS NOT NULL")
    .get()?.c;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    throw new Error("context-engine: invalid degraded file count");
  }
  return count;
}

/**
 * 计算索引库（含 WAL/SHM 边车）磁盘占用。
 * 调用方负责把结果缓存回状态——状态轮询路径每 3 秒一次，不能反复 stat。
 */
export function computeIndexBytes(dbPath: string): number {
  // 内存库没有磁盘路径，不能碰巧统计到 cwd 下同名的普通文件。
  if (dbPath === ":memory:") return 0;
  let total = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    const path = `${dbPath}${suffix}`;
    try {
      const info = statSync(path);
      if (!info.isFile()) throw new Error(`context-engine: expected index file at ${path}`);
      total += info.size;
    } catch (error) {
      // 调用方已打开主库。只有 checkpoint 后消失的边车可忽略，主库丢失不能报成正常零占用。
      if (!suffix || !isNotFoundError(error)) throw error;
    }
  }
  return total;
}

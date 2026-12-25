import { yieldToEventLoop } from "./async.js";
import type { ContextSqliteStore, UpsertFilePayload } from "./sqliteStore.js";

/**
 * 索引写入的分批提交器（增量与全量共用）。
 *
 * 为什么必须分批：`DatabaseSync` 是同步的，一个事务期间事件循环完全停摆。
 * 实测一次工具触发的大改动（40 个大文件）单事务要 14.7s，期间定时器最长停
 * 1425ms，用户感受是「编辑完文件发消息界面卡住」。
 *
 * 另一个后果是写锁：单事务一旦超过 busy_timeout(5000)，共用同一个
 * context-v2.sqlite 的另一端（Host 与 Agent 共用索引库）就会抛 SQLITE_BUSY，
 * 而 CLI 侧的调用点把它 catch 成 undefined —— 索引更新静默丢失。
 * 分批把单事务压到秒级以下，这个窗口基本消失。
 */

const STORE_WRITE_BATCH_SIZE = 40;
/**
 * 增量写入的批次上限——按**内容量**而不是文件数切分。
 *
 * 为什么不能只看文件数：实测每文件 20 chunk × 100KB 时，40 文件一批的单事务
 * 要 9.2 秒，稳定超过 busy_timeout(5000)，而同一批里若换成 20 个 1KB 小文件
 * 只需几十毫秒。文件数不是成本，chunk 数与正文字节才是。
 *
 * 实测（80 文件 × 20 chunk × 100KB）最大单事务耗时：
 *   文件数 batch=40 -> 9212ms  ❌ 超 busy_timeout
 *   文件数 batch=10 -> 4848ms  ✅
 *   文件数 batch= 4 -> 1436ms  ✅
 *   按 chunk 数封顶 80 -> 与 batch=4 同量级，且不受单文件大小影响
 */
const STORE_WRITE_MAX_CHUNKS_PER_BATCH = 80;
const WAL_CHECKPOINT_BATCH_INTERVAL = 25;

export interface CommitFileWritesInput {
  store: ContextSqliteStore;
  touchedMtimes: readonly { filePath: string; mtimeMs: number }[];
  /** 需要删除的 workspace 相对路径。 */
  toDelete: readonly string[];
  /** 已解析好的写入负载（不在这里做 AST 解析）。 */
  toUpsert: readonly UpsertFilePayload[];
  /** 库里已存在的路径集合：决定 upsert 是否需要先删旧行。 */
  existingPaths: ReadonlySet<string>;
  /** pause/cancel/dispose 的协作检查点；返回 true 时立即停止后续批次。 */
  shouldStop: () => boolean;
  /** 每 N 个写入批次触发一次的进度回调（通常是状态广播）。 */
  onCheckpoint?: () => void;
}

/**
 * 按「mtime 触碰 → 删除 → 写入」顺序分批提交。
 *
 * 返回 false 表示中途被 `shouldStop` 打断：已提交的批次保留，调用方不得继续
 * 写后续状态（尤其不能把 ready 置真）。
 */
export async function commitFileWritesInBatches(
  input: CommitFileWritesInput,
): Promise<boolean> {
  const { store, touchedMtimes, toDelete, toUpsert, existingPaths, shouldStop } = input;

  for (let i = 0; i < touchedMtimes.length; i += STORE_WRITE_BATCH_SIZE * 5) {
    if (shouldStop()) return false;
    const slice = touchedMtimes.slice(i, i + STORE_WRITE_BATCH_SIZE * 5);
    store.runTransaction(() => {
      for (const item of slice) {
        store.touchFileMtime(item.filePath, item.mtimeMs);
      }
    });
    await yieldToEventLoop();
  }

  for (let i = 0; i < toDelete.length; i += STORE_WRITE_BATCH_SIZE) {
    if (shouldStop()) return false;
    const slice = toDelete.slice(i, i + STORE_WRITE_BATCH_SIZE);
    store.runTransaction(() => {
      for (const delPath of slice) store.deleteFileFtsAndRows(delPath);
    });
    await yieldToEventLoop();
  }

  let writeBatchCount = 0;
  for (let i = 0; i < toUpsert.length; ) {
    if (shouldStop()) return false;
    // 按 chunk 数累加切批：单文件也可能一次带进上千 chunk，
    // 只看文件数会让一个大文件独自顶穿 busy_timeout。
    let chunkBudget = 0;
    let end = i;
    while (end < toUpsert.length && end - i < STORE_WRITE_BATCH_SIZE) {
      const chunks = toUpsert[end]?.chunks.length ?? 1;
      if (end > i && chunkBudget + chunks > STORE_WRITE_MAX_CHUNKS_PER_BATCH) break;
      chunkBudget += chunks;
      end += 1;
    }
    if (end === i) end = i + 1;
    const slice = toUpsert.slice(i, end);
    i = end;
    store.runTransaction(() => {
      for (const payload of slice) {
        store.upsertFileInTransaction(payload, {
          skipDelete: !existingPaths.has(payload.meta.filePath),
        });
      }
    });
    writeBatchCount += 1;
    if (writeBatchCount % WAL_CHECKPOINT_BATCH_INTERVAL === 0) {
      store.checkpointWal("PASSIVE");
      input.onCheckpoint?.();
    }
    await yieldToEventLoop();
  }

  return true;
}

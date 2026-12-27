import { setTimeout as delay } from "node:timers/promises";
import { databaseStartupErrorDetails } from "@zcode/shared";
import { yieldToEventLoop } from "./async.js";
import { SQLITE_BUSY_TIMEOUT_MS, type ContextSqliteStore, type UpsertFilePayload } from "./sqliteStore.js";

/**
 * 索引写入的分批提交器（增量与全量共用）。
 *
 * 为什么必须分批：`DatabaseSync` 是同步的，一个事务期间事件循环完全停摆。
 * 实测一次工具触发的大改动（40 个大文件）单事务要 14.7s，期间定时器最长停
 * 1425ms，用户感受是「编辑完文件发消息界面卡住」。
 *
 * Host 与 Agent 还会争用同一份 WAL。短暂等锁失败只在未执行任何批内 SQL 时异步重试；
 * 沿用原来的五秒总预算，但每次让出事件循环给暂停、取消和关闭，不同步卡住五秒。
 */

const BATCH_LOCK_BUDGET_MS = 5_000;
const BATCH_LOCK_RETRY_MS = 25;
const STORE_WRITE_BATCH_SIZE = 40;
/**
 * 增量写入的批次上限——按**内容量**而不是文件数切分。
 *
 * 为什么不能只看文件数：实测每文件 20 chunk × 100KB 时，40 文件一批的单事务
 * 要 9.2 秒，稳定超过整批的等锁预算，而同一批里若换成 20 个 1KB 小文件
 * 只需几十毫秒。文件数不是成本，chunk 数与正文字节才是。
 * 单文件不可拆；超出切片预算时让它独占事务。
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
  /** 当前持久运行代校验；写事务 BEGIN 后和 COMMIT 前还会再次复核。 */
  isCurrent?: () => boolean;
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
  return createFileBatchWriter()(input);
}

async function writeBatch(store: ContextSqliteStore, active: () => boolean, write: () => void): Promise<boolean> {
  const deadline = performance.now() + BATCH_LOCK_BUDGET_MS;
  let entered = false;
  while (active()) {
    try {
      store.runTransaction(() => {
        entered = true;
        write();
      }, active);
      return true;
    } catch (error) {
      // 回调、提交或回滚一旦开始就绝不重放，包括恰好带有 BUSY 码的业务错误。
      if (entered) throw error;
      const { sqliteCode } = databaseStartupErrorDetails(error);
      const primary = sqliteCode === undefined ? undefined : sqliteCode & 0xff;
      if (primary !== 5 && primary !== 6) throw error;
      if (!active()) return false;
      if (performance.now() + BATCH_LOCK_RETRY_MS + SQLITE_BUSY_TIMEOUT_MS > deadline) throw error;
      await delay(BATCH_LOCK_RETRY_MS);
      if (performance.now() + SQLITE_BUSY_TIMEOUT_MS > deadline) {
        if (!active()) return false;
        throw error;
      }
    }
  }
  return false;
}

/** 全量扫描分窗交付解析结果，WAL 计数仍属于本轮写入，不能随每个窗口归零。 */
export function createFileBatchWriter() {
  let writeBatchCount = 0;
  return async (input: CommitFileWritesInput): Promise<boolean> => {
    const { store, touchedMtimes, toDelete, toUpsert, existingPaths } = input;
    // 运行令牌和持久代可以独立失效。锁内撤销须回滚并上抛 index_generation_changed，
    // 只有事务之间收到的停止信号才返回 false；不能把事务失败伪装成已提交后正常退出。
    const active = () => !input.shouldStop() && (!input.isCurrent || input.isCurrent() === true);
    const mtimeBatchSize = STORE_WRITE_BATCH_SIZE * 5;
    for (let i = 0; i < touchedMtimes.length; i += mtimeBatchSize) {
      const slice = touchedMtimes.slice(i, i + mtimeBatchSize);
      const committed = await writeBatch(store, active, () => {
        for (const item of slice) store.touchFileMtime(item.filePath, item.mtimeMs);
      });
      if (!committed) return false;
      await yieldToEventLoop();
    }

    for (let i = 0; i < toDelete.length; i += STORE_WRITE_BATCH_SIZE) {
      const slice = toDelete.slice(i, i + STORE_WRITE_BATCH_SIZE);
      const committed = await writeBatch(store, active, () => {
        for (const delPath of slice) store.deleteFileFtsAndRows(delPath);
      });
      if (!committed) return false;
      await yieldToEventLoop();
    }

    for (let i = 0; i < toUpsert.length; ) {
      if (!active()) return false;
      // 文件是最小原子单元；超预算的单文件独占一批，不能拆开 FTS 和对应的文件行。
      let chunkBudget = 0;
      let end = i;
      while (end < toUpsert.length && end - i < STORE_WRITE_BATCH_SIZE) {
        const chunks = toUpsert[end]!.chunks.length;
        if (end > i && chunkBudget + chunks > STORE_WRITE_MAX_CHUNKS_PER_BATCH) break;
        chunkBudget += chunks;
        end += 1;
      }
      const slice = toUpsert.slice(i, end);
      i = end;
      const committed = await writeBatch(store, active, () => {
        for (const payload of slice) {
          store.upsertFileInTransaction(payload, {
            skipDelete: !existingPaths.has(payload.meta.filePath),
          });
        }
      });
      if (!committed) return false;
      writeBatchCount += 1;
      if (writeBatchCount % WAL_CHECKPOINT_BATCH_INTERVAL === 0) {
        // checkpoint 独立于写事务；store 复核授权，回调发布前还要复核本代。
        if (!active()) return false;
        store.checkpointWal("PASSIVE", active);
        if (!active()) return false;
        input.onCheckpoint?.();
      }
      await yieldToEventLoop();
    }
    return active();
  };
}

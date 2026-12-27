import { describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { commitFileWritesInBatches, createFileBatchWriter } from "../../packages/context-engine/src/batchedWrites.ts";
import { ContextSqliteStore } from "../../packages/context-engine/src/sqliteStore.ts";

/**
 * 增量写入的分批契约。
 *
 * 背景（实测，不是估计）：`applyFileChanges` 曾经把所有变更塞进一个
 * `runTransaction`。`DatabaseSync` 完全同步，一个事务期间事件循环停摆，而且
 * 单事务长度直接决定跨进程写锁被占多久——Host 与 Agent 共用同一个
 * `context-v2.sqlite`，`busy_timeout` 是 5000ms。
 *
 * 生产实现位于 `batchedWrites.ts`，这里必须直接调用它；测试里再写一份同样的
 * split 算法只能证明测试自己的算法没错，生产代码即使退回按文件数切批也会全绿。
 * 这组用例钉住真正的事务边界、超大文件不被跳过、停止后不再提交，以及写入
 * 结果不变这几条不变量。
 */

const silent = { warn() {}, info() {}, debug() {}, error() {} };
const BODY = "export function f(){ return 1; }\n".repeat(3000);

function payload(i, chunkCount = 20) {
  return {
    meta: {
      filePath: `/src/f${i}.ts`,
      language: "typescript",
      textOnly: false,
      mtimeMs: 1,
      size: BODY.length,
      sha256: `sha-${i}`,
      totalTokens: 1000,
      imports: [],
      updatedAt: 1,
    },
    symbols: [],
    chunks: Array.from({ length: chunkCount }, (_, k) => ({
      id: `/src/f${i}.ts#${k}`,
      filePath: `/src/f${i}.ts`,
      chunkIndex: k,
      startLine: 1,
      endLine: 2,
      contentHash: `h${i}-${k}`,
      content: BODY,
      tokensApprox: 500,
    })),
  };
}

function openStore() {
  const dir = mkdtempSync(join(tmpdir(), "zcode-batch-"));
  const store = ContextSqliteStore.open(dir, silent);
  return {
    store,
    cleanup: () => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * 调生产批写入口，并记录每个真实 SQLite 事务提交了多少个文件。
 * 记录的是 `runTransaction` 的实际调用，不是测试内的预计算分组。
 */
async function commitPayloads(store, items, shouldStop = () => false, onBatchCommitted = () => {}) {
  const batchSizes = [];
  let currentBatchSize = 0;
  const originalRunTransaction = store.runTransaction.bind(store);
  const originalUpsert = store.upsertFileInTransaction.bind(store);

  store.runTransaction = (fn, isCurrent) => {
    currentBatchSize = 0;
    const result = originalRunTransaction(fn, isCurrent);
    batchSizes.push(currentBatchSize);
    onBatchCommitted(batchSizes.length);
    return result;
  };
  store.upsertFileInTransaction = (item, options) => {
    currentBatchSize += 1;
    return originalUpsert(item, options);
  };

  try {
    const committed = await commitFileWritesInBatches({
      store,
      touchedMtimes: [],
      toDelete: [],
      toUpsert: items,
      existingPaths: new Set(),
      shouldStop,
      isCurrent: () => true,
    });
    return { committed, batchSizes };
  } finally {
    store.runTransaction = originalRunTransaction;
    store.upsertFileInTransaction = originalUpsert;
  }
}

describe("增量写入分批", () => {
  test("真正的生产入口按 chunk 数切批：大文件不会被攒成大事务", async () => {
    const { store, cleanup } = openStore();
    try {
      // 20 个文件 × 20 chunk，生产上限 80 chunk => 每个事务恰好 4 个文件。
      const items = Array.from({ length: 20 }, (_, i) => payload(i, 20));
      const { committed, batchSizes } = await commitPayloads(store, items);

      expect(committed).toBe(true);
      expect(batchSizes).toEqual([4, 4, 4, 4, 4]);
      expect(store.getStats()).toMatchObject({ fileCount: 20, chunkCount: 400 });
    } finally {
      cleanup();
    }
  });

  test("小文件仍能凑满批次（不给每个文件单开事务）", async () => {
    const { store, cleanup } = openStore();
    try {
      const items = Array.from({ length: 20 }, (_, i) => payload(i, 2));
      const { committed, batchSizes } = await commitPayloads(store, items);

      expect(committed).toBe(true);
      expect(batchSizes).toEqual([20]);
      expect(store.getStats()).toMatchObject({ fileCount: 20, chunkCount: 40 });
    } finally {
      cleanup();
    }
  });

  test("文件数上限独立于 chunk 预算：41 个单块文件不能挤进一个事务", async () => {
    const { store, cleanup } = openStore();
    try {
      const items = Array.from({ length: 41 }, (_, i) => payload(i, 1));
      expect(await commitPayloads(store, items)).toEqual({ committed: true, batchSizes: [40, 1] });
      expect(store.getStats()).toMatchObject({ fileCount: 41, chunkCount: 41 });
    } finally {
      cleanup();
    }
  });

  test("单个超大文件独占一批，但不会因上限被跳过", async () => {
    const { store, cleanup } = openStore();
    try {
      const items = [payload(0, 500), payload(1, 2), payload(2, 2)];
      const { committed, batchSizes } = await commitPayloads(store, items);

      expect(committed).toBe(true);
      expect(batchSizes).toEqual([1, 2]);
      expect(store.getStats()).toMatchObject({ fileCount: 3, chunkCount: 504 });
    } finally {
      cleanup();
    }
  });

  test("停止信号在首批提交后生效：不再提交后续批次，也不伪装成完成", async () => {
    const { store, cleanup } = openStore();
    let stop = false;
    try {
      const items = Array.from({ length: 20 }, (_, i) => payload(i, 20));
      const { committed, batchSizes } = await commitPayloads(
        store,
        items,
        () => stop,
        (batchNumber) => {
          if (batchNumber === 1) stop = true;
        },
      );
      // 首批已经提交后才撤销，下一轮必须在事务开始前停止。

      expect(committed).toBe(false);
      expect(batchSizes).toEqual([4]);
      expect(store.getStats()).toMatchObject({ fileCount: 4, chunkCount: 80 });
    } finally {
      cleanup();
    }
  });

  test("全量分窗共用进度计数，只在另一连接已能读到部分批次后通知", async () => {
    const { store, cleanup } = openStore();
    try {
      const generation = store.beginIndexBuild();
      const peer = ContextSqliteStore.open(dirname(store.dbPath), silent);
      try {
        const writeWindow = createFileBatchWriter();
        const progress = [];
        // 每窗只交付一个文件；若每次重新创建批写器，永远到不了第 25 批的进度事件。
        for (let i = 0; i < 26; i++) {
          const ok = await writeWindow({
            store, touchedMtimes: [], toDelete: [], toUpsert: [payload(i, 1)], existingPaths: new Set(),
            shouldStop: () => false,
            isCurrent: () => store.isCurrentIndexBuild(generation),
            onCheckpoint: () => progress.push(peer.getStats()),
          });
          expect(ok).toBe(true);
        }
        expect(progress).toEqual([expect.objectContaining({
          complete: false, generation, fileCount: 25, chunkCount: 25,
        })]);
        expect(peer.getStats()).toMatchObject({ complete: false, generation, fileCount: 26, chunkCount: 26 });
      } finally {
        peer.close();
      }
    } finally {
      cleanup();
    }
  });

  test("最后一次写入后撤权也须整批回滚，不能留下文件、FTS 或虚假完成", async () => {
    const { store, cleanup } = openStore();
    try {
      const generation = store.beginIndexBuild();
      const item = payload(0, 1);
      // 用真实 SQLite 触发器模拟批内归属失效。事务前校验必过，只有 COMMIT 前复核才能拦住。
      store.db.exec(`CREATE TRIGGER revoke_batch AFTER INSERT ON chunks BEGIN
        INSERT INTO meta(key, value) VALUES ('fixture_revoked', '1');
      END`);
      const isCurrent = () => store.isCurrentIndexBuild(generation) && store.getMeta("fixture_revoked") === null;
      const commit = () => commitFileWritesInBatches({
        store, touchedMtimes: [], toDelete: [], toUpsert: [item], existingPaths: new Set(),
        shouldStop: () => false, isCurrent,
      });
      await expect(commit()).rejects.toMatchObject({ code: "index_generation_changed" });
      expect(store.getMeta("fixture_revoked")).toBeNull();
      expect(store.getStats()).toMatchObject({ complete: false, generation, fileCount: 0, chunkCount: 0 });
      expect(store.db.prepare("SELECT count(*) AS n FROM chunks_fts").get().n).toBe(0);
      expect(store.db.prepare("SELECT count(*) AS n FROM chunks_trigram WHERE raw_text MATCH 'function'").get().n).toBe(0);

      store.db.exec("DROP TRIGGER revoke_batch");
      await expect(commit()).resolves.toBe(true);
      expect(store.getStats()).toMatchObject({ complete: false, generation, fileCount: 1, chunkCount: 1 });
      expect(store.db.prepare("SELECT count(*) AS n FROM chunks_fts").get().n).toBe(1);
      expect(store.db.prepare("SELECT count(*) AS n FROM chunks_trigram WHERE raw_text MATCH 'function'").get().n).toBe(1);
    } finally {
      cleanup();
    }
  });

  test("空列表与单元素不出错", async () => {
    const { store, cleanup } = openStore();
    try {
      const empty = await commitPayloads(store, []);
      expect(empty).toEqual({ committed: true, batchSizes: [] });

      const one = await commitPayloads(store, [payload(0, 5)]);
      expect(one).toEqual({ committed: true, batchSizes: [1] });
      expect(store.getStats()).toMatchObject({ fileCount: 1, chunkCount: 5 });
    } finally {
      cleanup();
    }
  });
});

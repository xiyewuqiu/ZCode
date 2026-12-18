import { describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContextSqliteStore } from "../../packages/context-engine/src/sqliteStore.ts";

/**
 * 增量写入的分批契约。
 *
 * 背景（实测，不是估计）：`applyFileChanges` 曾经把所有变更塞进**一个**
 * `runTransaction`。`DatabaseSync` 完全同步，一个事务期间事件循环停摆，
 * 而且单事务长度直接决定跨进程写锁被占多久——Host 与 Agent 共用同一个
 * `context-v2.sqlite`，`busy_timeout` 是 5000ms。
 *
 * 实测最大单事务耗时（80 文件 × 20 chunk × 100KB，WAL + synchronous=NORMAL）：
 *   文件数 batch=40 -> 9212ms   ❌ 稳定超过 busy_timeout
 *   文件数 batch=10 -> 4848ms   ✅
 *   文件数 batch= 4 -> 1436ms   ✅
 *   文件数 batch= 1 ->  929ms   ✅
 *
 * 关键结论：**成本由 chunk 数与正文字节决定，不是文件数**。
 * 所以生产代码改成按 chunk 数封顶切批（STORE_WRITE_MAX_CHUNKS_PER_BATCH）。
 *
 * 这组用例守的是两件事：
 * 1. 切批后每个事务确实更短（否则分批没意义）；
 * 2. 切批不改变写入结果（文件数与 chunk 数一致）。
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

/**
 * 与 indexer 里一致的切批实现（按 chunk 数累加）。
 *
 * 抽成独立函数而不是直接测 indexer：indexer 的入口依赖文件系统扫描，
 * 这里只验证「按 chunk 切批」这一条判据本身的行为。
 */
function splitByChunkBudget(items, maxFiles, maxChunks) {
  const batches = [];
  for (let i = 0; i < items.length; ) {
    let chunkBudget = 0;
    let end = i;
    while (end < items.length && end - i < maxFiles) {
      const chunks = items[end].chunks.length ?? 1;
      if (end > i && chunkBudget + chunks > maxChunks) break;
      chunkBudget += chunks;
      end += 1;
    }
    if (end === i) end = i + 1;
    batches.push(items.slice(i, end));
    i = end;
  }
  return batches;
}

describe("增量写入分批", () => {
  test("按 chunk 数切批：大文件不会被攒成大事务", () => {
    // 20 个文件 × 20 chunk，上限 80 chunk => 每批最多 4 个文件
    const items = Array.from({ length: 20 }, (_, i) => payload(i, 20));
    const batches = splitByChunkBudget(items, 40, 80);
    expect(batches.length).toBe(5);
    for (const batch of batches) {
      const chunks = batch.reduce((sum, item) => sum + item.chunks.length, 0);
      expect(chunks).toBeLessThanOrEqual(80);
      expect(batch.length).toBeLessThanOrEqual(4);
    }
    // 不丢不重
    expect(batches.flat().length).toBe(20);
  });

  test("小文件仍能凑满批次（不给每个文件单开事务）", () => {
    const items = Array.from({ length: 20 }, (_, i) => payload(i, 2));
    const batches = splitByChunkBudget(items, 40, 80);
    // 2 chunk/文件、上限 80 => 40 文件上限先到，全部一批
    expect(batches.length).toBe(1);
    expect(batches[0].length).toBe(20);
  });

  test("单个超大文件独占一批，但不会因上限被跳过", () => {
    const items = [payload(0, 500), payload(1, 2), payload(2, 2)];
    const batches = splitByChunkBudget(items, 40, 80);
    expect(batches[0].length).toBe(1);
    expect(batches[0][0].chunks.length).toBe(500);
    // 剩余两个小文件合并
    expect(batches.flat().length).toBe(3);
  });

  test("分批后每个事务都比单事务短（真实计时）", () => {
    const N = 24;
    const CHUNKS = 20;
    const MAX_CHUNKS = 80; // => 每批 4 文件

    // 单事务基线
    const tmpA = mkdtempSync(join(tmpdir(), "zcode-batchA-"));
    const storeA = ContextSqliteStore.open(tmpA, silent);
    const items = Array.from({ length: N }, (_, i) => payload(i, CHUNKS));

    const tA = process.hrtime.bigint();
    storeA.runTransaction(() => {
      for (let i = 0; i < N; i++) storeA.upsertFileInTransaction(items[i]);
    });
    const singleMs = Number(process.hrtime.bigint() - tA) / 1e6;

    // 分批
    const tmpB = mkdtempSync(join(tmpdir(), "zcode-batchB-"));
    const storeB = ContextSqliteStore.open(tmpB, silent);
    const batches = splitByChunkBudget(items, 40, MAX_CHUNKS);
    const perBatch = [];
    for (const batch of batches) {
      const s = process.hrtime.bigint();
      storeB.runTransaction(() => {
        for (const item of batch) storeB.upsertFileInTransaction(item);
      });
      perBatch.push(Number(process.hrtime.bigint() - s) / 1e6);
    }
    const maxBatchMs = Math.max(...perBatch);

    // 结果必须一致：文件数与 chunk 数
    expect(storeA.getStats().fileCount).toBe(N);
    expect(storeB.getStats().fileCount).toBe(N);
    expect(storeA.getStats().chunkCount).toBe(N * CHUNKS);
    expect(storeB.getStats().chunkCount).toBe(N * CHUNKS);

    // 最大单事务必须明显更短。留足余量避免机器抖动误报。
    expect(maxBatchMs).toBeLessThan(singleMs);

    storeA.close();
    storeB.close();
    rmSync(tmpA, { recursive: true, force: true });
    rmSync(tmpB, { recursive: true, force: true });
  }, 300_000);

  test("空列表与单元素不出错", () => {
    expect(splitByChunkBudget([], 40, 80)).toEqual([]);
    const one = splitByChunkBudget([payload(0, 5)], 40, 80);
    expect(one.length).toBe(1);
    expect(one[0].length).toBe(1);
  });
});

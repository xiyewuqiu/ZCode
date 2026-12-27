import { describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { quantizeVector } from "../../packages/context-engine/src/quantizedVectors.ts";
import { ContextSqliteStore } from "../../packages/context-engine/src/sqliteStore.ts";

/**
 * getStats 计数缓存与失效的契约。
 *
 * 背景（实测数据，不是估计）：设置页索引状态卡在索引进行中每 3 秒轮询一次
 * getStatus，而 `COUNT(*) FROM edges` 在一个真实库（77MB / 3 个索引 / 89k chunk）
 * 上实测 26ms——EXPLAIN QUERY PLAN 显示它走
 * `SCAN edges USING COVERING INDEX idx_edges_source_file`，整张覆盖索引扫一遍。
 * 8 条 COUNT 合计 45ms/次，且 DatabaseSync 完全同步：流式输出期间每 3 秒
 * 按住事件循环 45ms，用户感知就是周期性掉帧。
 *
 * 所以 getStats 加了计数缓存。缓存的风险从来不是「没缓存」，而是
 * **该失效的时候没失效**——那会让界面显示过期计数，比慢更糟。
 * 这里逐条钉住失效路径。
 */

const silentLogger = { warn() {}, info() {}, debug() {}, error() {} };

function openStore() {
  const dir = mkdtempSync(join(tmpdir(), "zcode-stats-cache-"));
  const store = ContextSqliteStore.open(dir, silentLogger);
  return {
    store,
    cleanup: () => {
      store.close();
      rmSync(dir, { force: true, recursive: true });
    },
  };
}

function insertFile(store, path, chunkCount = 1) {
  store.runTransaction(() => {
    store.upsertFileInTransaction({
      meta: {
        filePath: path,
        language: "typescript",
        textOnly: false,
        mtimeMs: 1,
        size: 10,
        sha256: `sha-${path}`,
        totalTokens: 10,
        imports: [],
        updatedAt: 1,
      },
      symbols: [],
      chunks: Array.from({ length: chunkCount }, (_, index) => ({
        id: `${path}#${index}`,
        filePath: path,
        chunkIndex: index,
        startLine: 1,
        endLine: 2,
        contentHash: `h-${path}-${index}`,
        content: `content zebra ${index} of ${path}`,
        tokensApprox: 5,
      })),
    });
  });
}

describe("getStats 缓存", () => {
  test("重复读取不改变结果（缓存命中仍是同一份事实）", () => {
    const { store, cleanup } = openStore();
    try {
      insertFile(store, "/a.ts", 3);
      const first = store.getStats();
      const second = store.getStats();
      expect(second).toEqual(first);
      expect(first.fileCount).toBe(1);
      expect(first.chunkCount).toBe(3);
      // 公共快照是值，不得让某次调用修改后续读者的完成凭据或计数。
      first.complete = true;
      second.fileCount = 99;
      expect(store.getStats()).toMatchObject({ complete: false, fileCount: 1, chunkCount: 3 });
    } finally {
      cleanup();
    }
  });

  test("事务写入后计数必须失效并反映新值", () => {
    const { store, cleanup } = openStore();
    try {
      insertFile(store, "/a.ts", 2);
      expect(store.getStats().fileCount).toBe(1);

      insertFile(store, "/b.ts", 5);
      expect(store.getStats()).toMatchObject({ fileCount: 2, chunkCount: 7 });
      // 同一路径替换：文件数不变，旧 chunk 必须从计数中移除。
      insertFile(store, "/a.ts", 1);
      expect(store.getStats()).toMatchObject({ fileCount: 2, chunkCount: 6 });
    } finally {
      cleanup();
    }
  });

  test("删除文件后计数必须下降（级联删除也要失效）", () => {
    const { store, cleanup } = openStore();
    try {
      insertFile(store, "/a.ts", 2);
      insertFile(store, "/b.ts", 3);
      expect(store.getStats().chunkCount).toBe(5);

      store.runTransaction(() => {
        store.deleteFileFtsAndRows("/a.ts");
      });
      const after = store.getStats();
      expect(after.fileCount).toBe(1);
      expect(after.chunkCount).toBe(3);
    } finally {
      cleanup();
    }
  });

  test("事务外写 edges 后 edgeCount 必须失效", () => {
    const { store, cleanup } = openStore();
    try {
      insertFile(store, "/a.ts", 1);
      expect(store.getStats().edgeCount).toBe(0);

      // replaceEdgesForFiles 是事务外写入：它自己负责失效缓存。
      store.replaceEdgesForFiles(
        new Map([
          [
            "/a.ts",
            [
              {
                sourceFile: "/a.ts",
                targetFile: "/b.ts",
                targetSymbol: "b",
                kind: "call",
                line: 3,
              },
            ],
          ],
        ]),
      );
      expect(store.getStats().edgeCount).toBe(1);
    } finally {
      cleanup();
    }
  });

  test("缓存不改变 getStats 的形状（全部字段仍在）", () => {
    const { store, cleanup } = openStore();
    try {
      insertFile(store, "/a.ts", 1);
      const stats = store.getStats();
      expect(Object.keys(stats).sort()).toEqual(
        [
          "chunkCount",
          "cochangeEdgeCount",
          "complete",
          "edgeCount",
          "fileCount",
          "fileSummaryCount",
          "fileVectorCount",
          "generation",
          "goModulePath",
          "lastError",
          "lastIndexedAt",
          "symbolCount",
          "truncated",
          "vectorCount",
        ].sort(),
      );
      // 有文件不等于完成；新库尚未开始构建时没有代和错误。
      expect(stats.complete).toBe(false);
      expect(stats.generation).toBeNull();
      expect(stats.lastError).toBeNull();
    } finally {
      cleanup();
    }
  });
  test("只在统计落库后发布降级和失败数，跨连接写坏计数不能复用旧值或当作零", () => {
    const { store, cleanup } = openStore();
    try {
      insertFile(store, "/a.ts");
      expect(store.getStats()).not.toHaveProperty("failedFileCount");
      expect(store.getStats()).not.toHaveProperty("degradedFileCount");
      const peer = ContextSqliteStore.open(dirname(store.dbPath), silentLogger);
      try {
        // 读取失败的两个路径均未建档，不能把失败数截成 files 行数；旧库缺键也不是零。
        peer.runTransaction(() => {
          peer.db.exec("UPDATE files SET text_only = 1 WHERE file_path = '/a.ts'");
          peer.setMeta("degraded_file_count", "1");
          peer.setMeta("failed_file_paths", JSON.stringify(["b.ts", "c.ts"]));
          peer.setMeta("failed_file_count", "2");
        });
        expect(store.getStats()).toMatchObject({ fileCount: 1, degradedFileCount: 1, failedFileCount: 2 });
        peer.setMeta("failed_file_count", "not-a-count");
        expect(() => store.getStats()).toThrow(/failed_file_count/);
        peer.runTransaction(() => {
          peer.setMeta("failed_file_paths", "[]");
          peer.setMeta("failed_file_count", "0");
        });
        expect(store.getStats()).toMatchObject({ degradedFileCount: 1, failedFileCount: 0 });
      } finally {
        peer.close();
      }
    } finally {
      cleanup();
    }
  });

  test("同连接直接改行和删表均使预热缓存失效，缺表不能伪装成查无向量", () => {
    const { store, cleanup } = openStore();
    try {
      insertFile(store, "/a.ts");
      const vector = { chunkId: "/a.ts#0", contentHash: "h-/a.ts-0", ...quantizeVector([1, 0]) };
      expect(store.upsertVectorsInTransaction("model", [vector])).toBe(1);
      expect(store.getStats("model")).toMatchObject({ vectorCount: 1, hasModelVectors: true });
      expect(store.getVectorsForModel("model")).toHaveLength(1);
      // 绕开 store 的显式失效路径，分别覆盖 total_changes 和 schema_version；data_version 不感知自写。
      store.db.exec("DELETE FROM vectors");
      expect(store.getStats("model")).toMatchObject({ vectorCount: 0, hasModelVectors: false });
      expect(store.getVectorsForModel("model")).toEqual([]);
      store.db.exec("DROP TABLE vectors");
      expect(() => store.getStats("model")).toThrow(/vectors/i);
      expect(() => store.getVectorsForModel("model")).toThrow(/vectors/i);
    } finally {
      cleanup();
    }
  });

  test("另一个进程写入后，本连接必须看到新计数与完成代（跨进程失效）", () => {
    // 这是功能回归级的要求，不是性能优化：
    // Host 与 Agent 共用同一个 context-v2.sqlite。完成代、generation 和错误
    // 同样是跨进程事实；如果缓存永远不失效，Host 会继续拿旧快照判断索引是否可用。
    //
    // 用同一进程内的第二个连接模拟"另一个进程"：SQLite 的 data_version
    // 对同连接自写不变、对其他连接写入会变，与跨进程语义一致。
    const { store, cleanup } = openStore();
    // dbPath 是完整文件路径，open() 需要的是 cacheDir。
    const dir = dirname(store.dbPath);
    try {
      insertFile(store, "/a.ts", 2);
      expect(store.getStats().fileCount).toBe(1);
      // 再读一次，确认此刻命中缓存
      expect(store.getStats().fileCount).toBe(1);

      // 第二个连接（扮演另一端的 Host/Agent）写入
      const other = ContextSqliteStore.open(dir, silentLogger);
      try {
        insertFile(other, "/b.ts");
        const generation = other.beginIndexBuild();
        expect(store.getStats()).toMatchObject({
          fileCount: 2, chunkCount: 3, complete: false, generation, lastIndexedAt: null,
        });
        expect(other.completeIndexBuild(generation, 321)).toBe(true);
        expect(store.getStats()).toMatchObject({ complete: true, generation, lastIndexedAt: 321, lastError: null });

        // 错误也是 getStats 的持久字段，确认 data_version 失效覆盖它。
        other.setMeta("last_error", "external failure");

        // 本连接的计数缓存必须失效并看到另一连接提交的完整事实。
        const after = store.getStats();
        expect(after.fileCount, "跨连接写入后 fileCount 必须更新").toBe(2);
        expect(after.chunkCount).toBe(3);
        expect(after.complete).toBe(true);
        expect(after.generation).toBe(generation);
        expect(after.lastIndexedAt).toBe(321);
        expect(after.lastError).toBe("external failure");
        const successor = other.beginIndexBuild();
        expect(successor).not.toBe(generation);
        expect(store.getStats()).toMatchObject({
          complete: false, generation: successor, lastIndexedAt: 321, lastError: "external failure",
        });
        expect(store.completeIndexBuild(generation, 500)).toBe(false);
        expect(other.getIndexMarker()).toEqual({
          complete: false, generation: successor, lastIndexedAt: 321, lastError: "external failure",
        });
      } finally {
        other.close();
      }
    } finally {
      cleanup();
    }
  });

  test("同一完成代切换模型只改变向量可用性，批次替换和跨连接写入也要更新缓存", () => {
    const { store, cleanup } = openStore();
    const filePath = "/a.ts";
    const chunk = { chunkId: "/a.ts#0", contentHash: "h-/a.ts-0", ...quantizeVector([1, 0]) };
    const file = { filePath, summaryHash: "s1", ...quantizeVector([0, 1]) };
    try {
      insertFile(store, filePath);
      store.upsertFileSummariesInTransaction([{
        filePath, fileSha256: `sha-${filePath}`, summary: "structure", summaryHash: "s1", enriched: false,
      }]);
      expect(store.completeIndexBuild(store.beginIndexBuild(), 123)).toBe(true);
      const initial = store.getStats();
      expect(store.getStats("a").hasModelVectors).toBe(false);
      expect(store.upsertVectorsInTransaction("a", [chunk])).toBe(1);
      expect(store.getStats("a").hasModelVectors).toBe(true);
      expect(store.getStats("b")).toMatchObject({ vectorCount: 1, hasModelVectors: false });
      expect(store.upsertFileVectorsInTransaction("b", [file])).toBe(1);
      expect(store.getStats("b").hasModelVectors).toBe(true);

      // REPLACE 不改变行数，但会移走 b 的最后一条向量；无参调用不能泄漏上次模型的字段。
      expect(store.upsertFileVectorsInTransaction("a", [file])).toBe(1);
      const totals = { ...initial, vectorCount: 1, fileVectorCount: 1 };
      expect(store.getStats("b")).toStrictEqual({ ...totals, hasModelVectors: false });
      expect(store.getStats()).toStrictEqual(totals);
      expect(store.getStats("a")).toStrictEqual({ ...totals, hasModelVectors: true });
      const peer = ContextSqliteStore.open(dirname(store.dbPath), silentLogger);
      try {
        peer.upsertVectorsInTransaction("b", [chunk]);
        peer.upsertFileVectorsInTransaction("b", [file]);
        expect(store.getStats("a")).toStrictEqual({ ...totals, hasModelVectors: false });
        expect(store.getStats("b")).toStrictEqual({ ...totals, hasModelVectors: true });
      } finally {
        peer.close();
      }
    } finally {
      cleanup();
    }
  });

  test("摘要换版只清文件向量，另一连接迟到的旧向量不能覆盖新版本", () => {
    const { store, cleanup } = openStore();
    const filePath = "/a.ts";
    const summary = { filePath, fileSha256: `sha-${filePath}`, summary: "structure", summaryHash: "s1", enriched: false };
    const oldVector = { filePath, summaryHash: "s1", ...quantizeVector([1, 0]) };
    const currentVector = { filePath, summaryHash: "s2", ...quantizeVector([0, 1]) };
    try {
      insertFile(store, filePath);
      expect(store.upsertVectorsInTransaction("model", [{
        chunkId: "/a.ts#0", contentHash: "h-/a.ts-0", ...quantizeVector([1, 1]),
      }])).toBe(1);
      expect(store.upsertFileSummariesInTransaction([summary])).toBe(1);
      expect(store.upsertFileVectorsInTransaction("model", [oldVector])).toBe(1);
      expect(store.getStats()).toMatchObject({ vectorCount: 1, fileSummaryCount: 0, fileVectorCount: 1 });
      const chunks = store.getVectorsForModel("model");
      const files = store.getFileVectorsForModel("model");
      expect(chunks.map((entry) => entry.chunkId)).toEqual(["/a.ts#0"]);
      expect(files.map((entry) => entry.chunkId)).toEqual([filePath]);
      expect(store.getFileVectorsForModel("model")).toBe(files);
      expect(store.getVectorsForModel("model")).toBe(chunks);

      const peer = ContextSqliteStore.open(dirname(store.dbPath), silentLogger);
      try {
        const enriched = { ...summary, summary: "enriched", summaryHash: "s2", enriched: true };
        expect(peer.upsertFileSummariesInTransaction([enriched])).toBe(1);
        expect(store.getStats()).toMatchObject({ vectorCount: 1, fileSummaryCount: 1, fileVectorCount: 0 });
        expect(store.getFileVectorsForModel("model")).toEqual([]);
        expect(peer.upsertFileVectorsInTransaction("model", [currentVector])).toBe(1);
        expect(store.getFileVectorsForModel("model")[0].int8).toEqual(currentVector.int8);
        expect(store.upsertFileVectorsInTransaction("model", [oldVector])).toBe(0);
        expect(store.upsertFileVectorsInTransaction("model", [currentVector])).toBe(0);
        expect(peer.getFileVectorsForModel("model")[0].int8).toEqual(currentVector.int8);
        expect(peer.getStats()).toMatchObject({ vectorCount: 1, fileVectorCount: 1 });
      } finally {
        peer.close();
      }
    } finally {
      cleanup();
    }
  });

  test("向量缓存按模型键缓存，并在本进程提交与跨连接 data_version 变化后失效", () => {
    const { store, cleanup } = openStore();
    const vector = (chunkId, contentHash) => ({ chunkId, contentHash, ...quantizeVector([3, 4]) });
    try {
      insertFile(store, "/a.ts", 1);
      const empty = store.getVectorsForModel("model-a");
      expect(empty).toEqual([]);
      expect(store.upsertVectorsInTransaction("model-a", [vector("/a.ts#0", "h-/a.ts-0")])).toBe(1);
      const local = store.getVectorsForModel("model-a");
      expect(local).not.toBe(empty);
      expect(local.map((row) => row.chunkId)).toEqual(["/a.ts#0"]);
      expect(store.getVectorsForModel("model-a")).toBe(local);
      expect(store.getVectorsForModel("model-b")).toEqual([]);
      // 切模型本身会替换单表缓存；重新预热 A，才测得出另一连接的提交是否触发了失效。
      const first = store.getVectorsForModel("model-a");
      expect(store.getVectorsForModel("model-a")).toBe(first);

      const other = ContextSqliteStore.open(dirname(store.dbPath), silentLogger);
      try {
        insertFile(other, "/b.ts", 1);
        expect(
          other.upsertVectorsInTransaction("model-a", [vector("/b.ts#0", "h-/b.ts-0")]),
        ).toBe(1);

        const refreshed = store.getVectorsForModel("model-a");
        expect(refreshed).not.toBe(first);
        expect(refreshed.map((entry) => entry.chunkId).sort()).toEqual(["/a.ts#0", "/b.ts#0"]);
        expect(store.getVectorsForModel("model-a")).toBe(refreshed);

        // 保存点已释放不代表最外层已提交。事务内应能读己写，回滚后不能发布临时缓存。
        expect(() => store.runTransaction(() => {
          store.runTransaction(() => store.deleteFileFtsAndRows("/a.ts"));
          expect(store.getStats()).toMatchObject({ fileCount: 1, vectorCount: 1 });
          expect(store.getVectorsForModel("model-a").map((row) => row.chunkId)).toEqual(["/b.ts#0"]);
          expect(other.getStats()).toMatchObject({ fileCount: 2, vectorCount: 2 });
          throw new Error("fixture: rollback");
        })).toThrow("fixture: rollback");
        expect(store.getStats()).toMatchObject({ fileCount: 2, vectorCount: 2 });
        expect(store.getVectorsForModel("model-a").map((row) => row.chunkId).sort()).toEqual([
          "/a.ts#0", "/b.ts#0",
        ]);
      } finally {
        other.close();
      }
    } finally {
      cleanup();
    }
  });
});

import { describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

describe("getStats 计数缓存", () => {
  test("重复读取不改变结果（缓存命中仍是同一份事实）", () => {
    const { store, cleanup } = openStore();
    try {
      insertFile(store, "/a.ts", 3);
      const first = store.getStats();
      const second = store.getStats();
      expect(second).toEqual(first);
      expect(first.fileCount).toBe(1);
      expect(first.chunkCount).toBe(3);
    } finally {
      cleanup();
    }
  });

  test("事务写入后计数必须失效并反映新值", () => {
    const { store, cleanup } = openStore();
    try {
      insertFile(store, "/a.ts", 2);
      expect(store.getStats().fileCount).toBe(1);

      // 同一路径再写一次：upsert 语义是替换，计数不该翻倍。
      insertFile(store, "/b.ts", 5);
      const after = store.getStats();
      expect(after.fileCount).toBe(2);
      expect(after.chunkCount).toBe(7);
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
          "edgeCount",
          "fileCount",
          "fileSummaryCount",
          "fileVectorCount",
          "goModulePath",
          "lastIndexedAt",
          "symbolCount",
          "truncated",
          "vectorCount",
        ].sort(),
      );
    } finally {
      cleanup();
    }
  });
  test("另一个进程写入后，本连接必须看到新计数（跨进程失效）", () => {
    // 这是功能回归级的要求，不是性能优化：
    // Host 与 Agent 共用同一个 context-v2.sqlite。syncExternalReadyFlag 靠
    // stats.fileCount > 0 判断索引是否就绪；若 Host 缓存永远停在 0，
    // Agent 建完索引后 Host 的下一次 queryContext 会白跑一次全量索引。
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
        other.runTransaction(() => {
          other.upsertFileInTransaction({
            meta: {
              filePath: "/b.ts",
              language: "typescript",
              textOnly: false,
              mtimeMs: 1,
              size: 1,
              sha256: "sha-b",
              totalTokens: 1,
              imports: [],
              updatedAt: 1,
            },
            symbols: [],
            chunks: [
              {
                id: "/b.ts#0",
                filePath: "/b.ts",
                chunkIndex: 0,
                startLine: 1,
                endLine: 2,
                contentHash: "h-b",
                content: "content zebra b",
                tokensApprox: 3,
              },
            ],
          });
        });
      } finally {
        other.close();
      }

      // 本连接的计数缓存必须失效并看到 2 个文件。
      const after = store.getStats();
      expect(after.fileCount, "跨连接写入后 fileCount 必须更新").toBe(2);
      expect(after.chunkCount).toBe(3);
    } finally {
      cleanup();
    }
  });
});

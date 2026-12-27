import { describe, expect, onTestFinished, test } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queryTrigramChunks } from "../../packages/context-engine/src/sqliteQueries.ts";
import { ContextSqliteStore } from "../../packages/context-engine/src/sqliteStore.ts";

/**
 * chunks_trigram 的外部内容模式（FTS5 `content=`）契约。
 *
 * 为什么需要这组用例：这个改动直接决定索引库体积。实测一个真实工作区
 * （4098 文件 / 49557 chunk）的索引库是 3.4GB，其中 chunks_trigram 占 1949MB——
 * 因为默认内容模式会把完整原文再存一份。改成外部内容模式后实测省 31%。
 *
 * 生产 schema 的三个触发器分别维护插入、删除与更新。不要在测试里重建一套同名
 * 触发器，否则生产漏接、退回复制原文或错误使用普通 DELETE，回归仍会全绿。
 */

const CHUNK_TEXT =
  'export function computeRollingHash(input){ return createHash("sha256").update(input).digest("hex"); }';
const silentLogger = { warn() {}, info() {}, debug() {}, error() {} };

function openStore(dir) {
  const store = ContextSqliteStore.open(dir, silentLogger);
  onTestFinished(() => store.close());
  return store;
}

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "zcode-trigram-store-"));
  // Vitest 逆序清理：先关各自的 SQLite 连接，再删除本用例独占的目录。
  onTestFinished(() => rm(dir, { force: true, recursive: true }));
  return dir;
}

function insertChunk(store, id, filePath, content) {
  store.upsertFileInTransaction({
    meta: {
      filePath,
      language: "typescript",
      textOnly: false,
      mtimeMs: 1,
      size: content.length,
      sha256: `sha-${id}`,
      totalTokens: 1,
      imports: [],
      updatedAt: 1,
    },
    symbols: [],
    chunks: [{
      id, filePath, chunkIndex: 0, startLine: 1, endLine: 1,
      contentHash: `hash-${id}`, content, tokensApprox: 1,
    }],
  });
}

function trigramHits(db, needle) {
  // 不 JOIN 基表，避免幽灵 rowid 恰好在回连时消失。
  return db.prepare("SELECT count(*) AS c FROM chunks_trigram WHERE raw_text MATCH ?").get(needle).c;
}

describe("chunks_trigram 外部内容模式", () => {
  test("插入后能按内容子串命中（trigram 支持任意子串）", () => {
    const store = openStore();
    insertChunk(store, "c1", "/src/hash.ts", CHUNK_TEXT);
    expect(trigramHits(store.db, "computeRollingHash")).toBe(1);
    expect(trigramHits(store.db, "createHash")).toBe(1);
    expect(trigramHits(store.db, "puteRolling")).toBe(1);
  });

  test("删除基表行后索引同步消失（不能留下幽灵命中）", () => {
    const store = openStore();
    insertChunk(store, "c1", "/src/hash.ts", CHUNK_TEXT);
    insertChunk(store, "c2", "/src/other.ts", `${CHUNK_TEXT} // second`);
    expect(trigramHits(store.db, "computeRollingHash")).toBe(2);
    store.db.prepare("DELETE FROM chunks WHERE id = ?").run("c1");
    expect(trigramHits(store.db, "computeRollingHash")).toBe(1);
    expect(queryTrigramChunks(store, "computeRollingHash", 10)).toEqual(["c2"]);
  });

  test("更新基表内容后旧索引不残留", () => {
    const store = openStore();
    insertChunk(store, "c1", "/src/hash.ts", CHUNK_TEXT);
    expect(trigramHits(store.db, "computeRollingHash")).toBe(1);
    store.db.prepare("UPDATE chunks SET content = ? WHERE id = ?").run(
      "export const renamedFunction = () => 42;", "c1",
    );
    expect(trigramHits(store.db, "computeRollingHash")).toBe(0);
    expect(trigramHits(store.db, "renamedFunction")).toBe(1);
    expect(queryTrigramChunks(store, "renamedFunction", 10)).toEqual(["c1"]);
  });

  test("混合写入后检查 FTS 结构及实际命中与基表的一致性", () => {
    const store = openStore();
    const { db } = store;
    store.runTransaction(() => {
      for (let index = 0; index < 50; index += 1) {
        insertChunk(store, `c${index}`, `/src/f${index}.ts`, `${CHUNK_TEXT} // ${index}`);
      }
      db.prepare("DELETE FROM chunks WHERE id = ?").run("c7");
      db.prepare("UPDATE chunks SET content = ? WHERE id = ?").run("replaced", "c8");
    });
    // 无 rank 的 integrity-check 只检查 FTS 内部结构，不能当作外部内容一致的证据。
    expect(() => db.exec("INSERT INTO chunks_trigram(chunks_trigram) VALUES('integrity-check')")).not.toThrow();
    for (const [needle, count] of [["computeRollingHash", 48], ["replaced", 1]]) {
      const actual = db.prepare("SELECT rowid FROM chunks_trigram WHERE raw_text MATCH ? ORDER BY rowid").all(needle);
      const expected = db.prepare("SELECT rowid FROM chunks WHERE instr(content, ?) > 0 ORDER BY rowid").all(needle);
      expect(expected).toHaveLength(count);
      expect(actual).toEqual(expected);
    }
  });

  test("索引不复制原文，体积显著小于内容模式", () => {
    const store = openStore();
    const { db } = store;
    store.runTransaction(() => {
      for (let index = 0; index < 200; index += 1) {
        insertChunk(store, `c${index}`, `/src/f${index}.ts`, CHUNK_TEXT.repeat(6));
      }
    });
    // 对照组才用默认内容模式。相同基表、相同分词、相同段合并状态，分别测两张表实际占用页数。
    db.exec(`CREATE VIRTUAL TABLE copied USING fts5(chunk_id UNINDEXED, file_path, raw_text, tokenize='trigram');
      INSERT INTO copied(rowid, chunk_id, file_path, raw_text) SELECT rowid, id, file_path, content FROM chunks;
      INSERT INTO copied(copied) VALUES ('optimize');
      INSERT INTO chunks_trigram(chunks_trigram) VALUES ('optimize');`);
    expect(db.prepare("SELECT count(*) AS c FROM copied WHERE raw_text MATCH 'computeRollingHash'").get().c).toBe(200);
    expect(trigramHits(db, "computeRollingHash")).toBe(200);
    // Node 的 SQLite 不一定带 dbstat；只在这个独占内存库中测删除前后实际使用页之差。
    const usedPages = () => db.prepare("PRAGMA page_count").get().page_count -
      db.prepare("PRAGMA freelist_count").get().freelist_count;
    const both = usedPages();
    db.exec("DROP TABLE copied");
    const withoutCopy = usedPages();
    db.exec("DROP TABLE chunks_trigram");
    const externalPages = withoutCopy - usedPages();
    const copiedPages = both - withoutCopy;
    expect(externalPages).toBeGreaterThan(0);
    expect(externalPages).toBeLessThan(copiedPages * 0.85);
  });

  test("生产查询按 rowid 回连基表；短词、零命中与真正的查询错误须区分", () => {
    const store = openStore();
    insertChunk(store, "c1", "/src/hash.ts", CHUNK_TEXT);
    insertChunk(store, "c2", "/src/other.ts", "export const unrelated = 1;");
    // 丢失 JOIN 时 FTS 会向 chunks 读取不存在的 chunk_id，不能吞成空召回。
    expect(() => store.db.prepare("SELECT chunk_id FROM chunks_trigram WHERE chunks_trigram MATCH ?")
      .all("computeRollingHash")).toThrow(/no such column/i);
    expect(queryTrigramChunks(store, "computeRollingHash", 10)).toEqual(["c1"]);
    expect(queryTrigramChunks(store, "unrelated", 10)).toEqual(["c2"]);
    expect(queryTrigramChunks(store, '"ab"', 10)).toEqual([]);
    expect(queryTrigramChunks(store, "missingMarker", 10)).toEqual([]);
    expect(() => queryTrigramChunks(store, '"unterminated', 10)).toThrow();
    store.db.exec("DROP TABLE chunks_trigram");
    expect(() => queryTrigramChunks(store, "unrelated", 10)).toThrow(/chunks_trigram/i);
  });

  test("外部内容模式下不存在重复的 content 影子表", () => {
    const store = openStore();
    insertChunk(store, "c1", "/src/hash.ts", CHUNK_TEXT);
    const shadow = store.db.prepare("SELECT name FROM sqlite_master WHERE name = 'chunks_trigram_content'").all();
    expect(shadow).toEqual([]);
  });

  test("生产文件库的插入、替换、删除都通过触发器维护外部内容索引", async () => {
    const store = openStore(await tempDir());
    insertChunk(store, "c1", "/src/hash.ts", CHUNK_TEXT);
    expect(queryTrigramChunks(store, "computeRollingHash", 10)).toEqual(["c1"]);
    insertChunk(store, "c2", "/src/hash.ts", "export const renamedProductionMarker = 42;");
    expect(queryTrigramChunks(store, "computeRollingHash", 10)).toEqual([]);
    expect(queryTrigramChunks(store, "renamedProductionMarker", 10)).toEqual(["c2"]);
    store.deleteFileFtsAndRows("/src/hash.ts");
    expect(queryTrigramChunks(store, "renamedProductionMarker", 10)).toEqual([]);
    expect(trigramHits(store.db, "renamedProductionMarker")).toBe(0);
  });
});

describe("索引库的增量空间回收", () => {
  test("文件库先设置 auto_vacuum=INCREMENTAL 再启 WAL，分批回收确实归还页面", async () => {
    const dir = await tempDir();
    // 反面锚点必须落盘：内存库检测不出先开 WAL 再设 auto_vacuum 会停留在 0。
    const wrongOrder = new DatabaseSync(join(dir, "wrong-order.sqlite"));
    try {
      wrongOrder.exec("PRAGMA journal_mode = WAL; PRAGMA auto_vacuum = INCREMENTAL; CREATE TABLE t(id INTEGER PRIMARY KEY)");
      expect(wrongOrder.prepare("PRAGMA auto_vacuum").get().auto_vacuum).toBe(0);
    } finally {
      wrongOrder.close();
    }
    const store = openStore(dir);
    const { db } = store;
    expect(db.prepare("PRAGMA journal_mode").get().journal_mode).toBe("wal");
    expect(db.prepare("PRAGMA auto_vacuum").get().auto_vacuum).toBe(2);
    db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, data TEXT)");
    const insert = db.prepare("INSERT INTO t(data) VALUES(?)");
    store.runTransaction(() => {
      for (let index = 0; index < 5000; index += 1) insert.run("x".repeat(2000));
    });
    const before = db.prepare("PRAGMA page_count").get().page_count;
    db.exec("DELETE FROM t WHERE id <= 4000");
    const freePages = () => db.prepare("PRAGMA freelist_count").get().freelist_count;
    const fragmented = freePages();
    expect(fragmented).toBeGreaterThan(1);
    store.reclaimFreePages(1);
    expect(freePages()).toBe(fragmented - 1);
    store.reclaimFreePages(freePages());
    expect(freePages()).toBe(0);
    expect(db.prepare("PRAGMA page_count").get().page_count).toBeLessThan(before);
    expect(db.prepare("SELECT count(*) AS n FROM t").get().n).toBe(1000);
  });

  test("没有 auto_vacuum=INCREMENTAL 时 incremental_vacuum 是空操作", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("PRAGMA auto_vacuum = NONE; CREATE TABLE t(id INTEGER PRIMARY KEY, data TEXT)");
      const insert = db.prepare("INSERT INTO t(data) VALUES(?)");
      db.exec("BEGIN");
      for (let index = 0; index < 2000; index += 1) insert.run("x".repeat(2000));
      db.exec("COMMIT; DELETE FROM t WHERE id <= 1500");
      const fragmented = db.prepare("PRAGMA freelist_count").get().freelist_count;
      const before = db.prepare("PRAGMA page_count").get().page_count;
      db.exec("PRAGMA incremental_vacuum(100000)");
      expect(fragmented).toBeGreaterThan(0);
      expect(db.prepare("PRAGMA page_count").get().page_count).toBe(before);
      expect(db.prepare("PRAGMA freelist_count").get().freelist_count).toBe(fragmented);
    } finally {
      db.close();
    }
  });
});

import { describe, expect, test } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * chunks_trigram 的外部内容模式（FTS5 `content=`）契约。
 *
 * 为什么需要这组用例：这个改动直接决定索引库体积。实测一个真实工作区
 * （4098 文件 / 49557 chunk）的索引库是 3.4GB，其中 chunks_trigram 占 1949MB——
 * 因为默认内容模式会把完整原文再存一份。改成外部内容模式后实测省 31%。
 *
 * 但外部内容模式有三个容易踩的坑，每一个都会让搜索静默失效：
 * 1. 写入必须由触发器同步（手工 INSERT 会重复写索引）；
 * 2. 删除必须走 `'delete'` 命令（普通 DELETE 报 "no such column"）；
 * 3. 更新必须 delete + insert 两条（否则旧索引残留）。
 *
 * 这三条都是「不报错但结果错」的失败方式，所以必须逐条钉住。
 *
 * 这里用与生产 schema 完全一致的结构独立建库，不依赖 context-engine 内部实现，
 * 避免测试跟着实现一起漂移。
 */

const CHUNK_TEXT =
  'export function computeRollingHash(input){ return createHash("sha256").update(input).digest("hex"); }';

function createDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE chunks (
      id TEXT PRIMARY KEY,
      file_path TEXT NOT NULL,
      content TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE chunks_trigram USING fts5(
      chunk_id UNINDEXED,
      file_path,
      raw_text,
      content='chunks',
      content_rowid='rowid',
      tokenize='trigram'
    );
    CREATE TRIGGER chunks_trigram_ai AFTER INSERT ON chunks BEGIN
      INSERT INTO chunks_trigram(rowid, chunk_id, file_path, raw_text)
      VALUES (new.rowid, new.id, new.file_path, new.content);
    END;
    CREATE TRIGGER chunks_trigram_ad AFTER DELETE ON chunks BEGIN
      INSERT INTO chunks_trigram(chunks_trigram, rowid, chunk_id, file_path, raw_text)
      VALUES ('delete', old.rowid, old.id, old.file_path, old.content);
    END;
    CREATE TRIGGER chunks_trigram_au AFTER UPDATE ON chunks BEGIN
      INSERT INTO chunks_trigram(chunks_trigram, rowid, chunk_id, file_path, raw_text)
      VALUES ('delete', old.rowid, old.id, old.file_path, old.content);
      INSERT INTO chunks_trigram(rowid, chunk_id, file_path, raw_text)
      VALUES (new.rowid, new.id, new.file_path, new.content);
    END;
  `);
  return db;
}

function insertChunk(db, id, filePath, content) {
  db.prepare("INSERT INTO chunks(id, file_path, content) VALUES(?, ?, ?)").run(
    id,
    filePath,
    content,
  );
}

function trigramHits(db, needle) {
  return db
    .prepare("SELECT count(*) AS c FROM chunks_trigram WHERE raw_text MATCH ?")
    .get(needle).c;
}

describe("chunks_trigram 外部内容模式", () => {
  test("插入后能按内容子串命中（trigram 支持任意子串）", () => {
    const db = createDb();
    insertChunk(db, "c1", "/src/hash.ts", CHUNK_TEXT);
    // 中间片段也要命中，这是 trigram 相对普通分词索引的价值所在。
    expect(trigramHits(db, "computeRollingHash")).toBe(1);
    expect(trigramHits(db, "createHash")).toBe(1);
    db.close();
  });

  test("删除基表行后索引同步消失（不能留下幽灵命中）", () => {
    const db = createDb();
    insertChunk(db, "c1", "/src/hash.ts", CHUNK_TEXT);
    insertChunk(db, "c2", "/src/other.ts", `${CHUNK_TEXT} // second`);
    expect(trigramHits(db, "computeRollingHash")).toBe(2);

    db.prepare("DELETE FROM chunks WHERE id = ?").run("c1");
    // 幽灵命中会让搜索返回已删除的文件，用户在界面上点进去发现文件不存在。
    expect(trigramHits(db, "computeRollingHash")).toBe(1);
    db.close();
  });

  test("更新基表内容后旧索引不残留", () => {
    const db = createDb();
    insertChunk(db, "c1", "/src/hash.ts", CHUNK_TEXT);
    expect(trigramHits(db, "computeRollingHash")).toBe(1);

    db.prepare("UPDATE chunks SET content = ? WHERE id = ?").run(
      "export const renamedFunction = () => 42;",
      "c1",
    );
    // 旧内容必须从索引里消失，否则搜索结果指向已经不存在的代码。
    expect(trigramHits(db, "computeRollingHash")).toBe(0);
    expect(trigramHits(db, "renamedFunction")).toBe(1);
    db.close();
  });

  test("索引与基表保持一致（integrity-check）", () => {
    const db = createDb();
    for (let index = 0; index < 50; index += 1) {
      insertChunk(db, `c${index}`, `/src/f${index}.ts`, `${CHUNK_TEXT} // ${index}`);
    }
    db.prepare("DELETE FROM chunks WHERE id = ?").run("c7");
    db.prepare("UPDATE chunks SET content = ? WHERE id = ?").run("replaced", "c8");
    // 外部内容模式下索引与内容一致性不会自动校验，必须显式跑。
    expect(() => db.exec("INSERT INTO chunks_trigram(chunks_trigram) VALUES('integrity-check')")).not.toThrow();
    db.close();
  });

  test("索引不复制原文，体积显著小于内容模式", () => {
    // 这条用例守的是「不许回退成 content 模式」：一旦有人删掉 content= 声明，
    // 索引表会重新复制一份原文，体积回涨约 45%，而功能测试全都还是绿的。
    const text = CHUNK_TEXT.repeat(6);
    const build = (externalContent) => {
      const db = new DatabaseSync(":memory:");
      db.exec("CREATE TABLE chunks (id TEXT PRIMARY KEY, file_path TEXT, content TEXT);");
      if (externalContent) {
        db.exec(`CREATE VIRTUAL TABLE tri USING fts5(chunk_id UNINDEXED, file_path, raw_text,
          content='chunks', content_rowid='rowid', tokenize='trigram');
          CREATE TRIGGER tri_ai AFTER INSERT ON chunks BEGIN
            INSERT INTO tri(rowid, chunk_id, file_path, raw_text) VALUES(new.rowid,new.id,new.file_path,new.content);
          END;`);
      } else {
        db.exec(`CREATE VIRTUAL TABLE tri USING fts5(chunk_id UNINDEXED, file_path, raw_text, tokenize='trigram');`);
      }
      const ins = db.prepare("INSERT INTO chunks(id, file_path, content) VALUES(?, ?, ?)");
      const insTri = db.prepare(
        "INSERT INTO tri(rowid, chunk_id, file_path, raw_text) VALUES(?, ?, ?, ?)",
      );
      for (let index = 0; index < 200; index += 1) {
        const row = ins.run(`c${index}`, `/src/f${index}.ts`, text);
        if (!externalContent) {
          insTri.run(row.lastInsertRowid, `c${index}`, `/src/f${index}.ts`, text);
        }
      }
      const bytes = db
        .prepare("SELECT sum(pgsize) AS b FROM dbstat WHERE name LIKE 'tri%'")
        .get().b;
      const hits = db.prepare("SELECT count(*) AS c FROM tri WHERE raw_text MATCH 'computeRollingHash'").get().c;
      db.close();
      return { bytes, hits };
    };

    const copied = build(false);
    const external = build(true);
    expect(copied.hits).toBe(200);
    expect(external.hits).toBe(200);
    // 外部内容模式必须明显更小；给足余量避免不同 SQLite 版本实现差异导致误报。
    expect(external.bytes).toBeLessThan(copied.bytes * 0.85);
  });

  /**
   * 生产查询形状的回归。
   *
   * 上一轮改成外部内容模式后，sqliteQueries 里仍然写着
   * `SELECT chunk_id FROM chunks_trigram WHERE chunks_trigram MATCH ?`。
   * 外部内容模式下列名解析会落到基表 chunks，而 chunks 的主键叫 id 不叫 chunk_id，
   * 于是每次查询都抛 `no such column: T.chunk_id`，再被 catch 静默吞成空数组——
   * trigram 召回整条链路对所有新库完全失效，而上面那些 raw_text MATCH 用例全绿。
   *
   * 所以这条必须照抄生产查询形状：按 rowid 回连基表取 id。
   */
  test("按生产查询形状能取回 chunk id（回连基表，不能直取 chunk_id）", async () => {
    // 直接调生产实现，而不是抄一份 SQL：只要有人把语句改错，这里必须红。
    const { queryTrigramChunks } = await import(
      "../../packages/context-engine/src/sqliteQueries.ts"
    );
    const db = createDb();
    insertChunk(db, "c1", "/src/hash.ts", CHUNK_TEXT);
    insertChunk(db, "c2", "/src/other.ts", "export const unrelated = 1;");

    // 反面锚点：直取 chunk_id 在生产 schema 上必然失败，这正是当年的 bug。
    expect(() =>
      db
        .prepare("SELECT chunk_id FROM chunks_trigram WHERE chunks_trigram MATCH ?")
        .all("computeRollingHash"),
    ).toThrow(/no such column/i);

    // queryTrigramChunks 只读 store.db，用一个最小替身即可覆盖真实 SQL。
    const store = { db };
    expect(queryTrigramChunks(store, "computeRollingHash", 10)).toEqual(["c1"]);
    expect(queryTrigramChunks(store, "unrelated", 10)).toEqual(["c2"]);
    db.close();
  });

  test("外部内容模式下不存在重复的 content 影子表", () => {
    // 默认内容模式会建 chunks_trigram_content 再存一份全文。
    // 实测真实库里它占 278MB，是「同一份代码文本存三遍」的中间那一份。
    const db = createDb();
    insertChunk(db, "c1", "/src/hash.ts", CHUNK_TEXT);
    const shadow = db
      .prepare("SELECT name FROM sqlite_master WHERE name = 'chunks_trigram_content'")
      .all();
    expect(shadow).toEqual([]);
    db.close();
  });
});

/**
 * 增量空间回收。
 *
 * 索引是「重建频率不低 + 删除频繁」的负载：文件改名、删除、chunk 重新切分都会
 * 留下空闲页。实测一个真实工作区的库有 23.8% 碎片（766MB），而且此前代码里
 * 没有任何 vacuum 机制——碎片只增不减。
 *
 * 用 `incremental_vacuum` 而不是 `VACUUM`：后者在 3GB 库上要几十秒并持排他写锁，
 * 用户会明显卡住；前者可按页分批回收。代价是 auto_vacuum 必须在建表前设为
 * INCREMENTAL，建库之后改不了（要整库 VACUUM）。
 */
describe("索引库的增量空间回收", () => {
  test("auto_vacuum=INCREMENTAL 时 incremental_vacuum 能真正还空间", () => {
    const db = new DatabaseSync(":memory:");
    // 注意：:memory: 库的 auto_vacuum 也必须在建表前设置。
    db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
    db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, data TEXT);");
    const insert = db.prepare("INSERT INTO t(data) VALUES(?)");
    db.exec("BEGIN");
    for (let index = 0; index < 5000; index += 1) insert.run("x".repeat(2000));
    db.exec("COMMIT");

    const before = db.prepare("PRAGMA page_count").get().page_count;
    db.exec("DELETE FROM t WHERE id <= 4000;");
    const fragmented = db.prepare("PRAGMA freelist_count").get().freelist_count;
    expect(fragmented, "删除后应产生空闲页").toBeGreaterThan(0);

    db.exec("PRAGMA incremental_vacuum(100000);");
    const after = db.prepare("PRAGMA page_count").get().page_count;
    const remaining = db.prepare("PRAGMA freelist_count").get().freelist_count;

    expect(remaining, "回收后不应残留空闲页").toBe(0);
    expect(after, "库应实际变小").toBeLessThan(before);
    db.close();
  });

  test("没有 auto_vacuum=INCREMENTAL 时 incremental_vacuum 是空操作", () => {
    // 这条守的是「别指望对旧库直接回收」：auto_vacuum 默认 0，
    // 此时 incremental_vacuum 什么都不做，必须先整库 VACUUM 才能切模式。
    // 代码里的 reclaimFreePages 因此先读 PRAGMA auto_vacuum 再决定，避免白跑。
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, data TEXT);");
    const insert = db.prepare("INSERT INTO t(data) VALUES(?)");
    db.exec("BEGIN");
    for (let index = 0; index < 2000; index += 1) insert.run("x".repeat(2000));
    db.exec("COMMIT");
    db.exec("DELETE FROM t WHERE id <= 1500;");
    const fragmented = db.prepare("PRAGMA freelist_count").get().freelist_count;
    const before = db.prepare("PRAGMA page_count").get().page_count;

    db.exec("PRAGMA incremental_vacuum(100000);");
    const after = db.prepare("PRAGMA page_count").get().page_count;

    expect(fragmented).toBeGreaterThan(0);
    expect(after, "auto_vacuum=0 时不应有任何变化").toBe(before);
    db.close();
  });

  /**
   * pragma 顺序的回归（必须用真实文件库）。
   *
   * 生产代码里曾经先 `journal_mode = WAL` 再设 `auto_vacuum = INCREMENTAL`。
   * 真实文件库上这个顺序会让 auto_vacuum 停留在 0（关闭），于是
   * reclaimFreePages 每次都提前返回，碎片回收从未执行——真实库里 766MB
   * 空闲页就是这么攒下来的。
   *
   * 关键：`:memory:` 库对两种顺序都读回 2，所以上面那些内存库用例
   * 永远不会发现这个错。必须落盘测。
   */
  test("真实文件库上 auto_vacuum 必须先于 WAL 设置", () => {
    const readMode = (order) => {
      const dir = mkdtempSync(join(tmpdir(), "zcode-av-"));
      const file = join(dir, "t.sqlite");
      const db = new DatabaseSync(file);
      if (order === "wal-first") {
        db.exec("PRAGMA journal_mode = WAL;");
        db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
      } else {
        db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
        db.exec("PRAGMA journal_mode = WAL;");
      }
      db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, data TEXT);");
      const mode = db.prepare("PRAGMA auto_vacuum").get().auto_vacuum;
      db.close();
      rmSync(dir, { force: true, recursive: true });
      return mode;
    };

    // 反面锚点：先 WAL 会让 auto_vacuum 变成 0，这正是当年的 bug。
    expect(readMode("wal-first")).toBe(0);
    // 生产必须取这个顺序。
    expect(readMode("auto-vacuum-first")).toBe(2);
  });
});

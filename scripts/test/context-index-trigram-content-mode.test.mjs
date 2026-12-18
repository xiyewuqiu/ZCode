import { describe, expect, test } from "vitest";
import { DatabaseSync } from "node:sqlite";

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
});

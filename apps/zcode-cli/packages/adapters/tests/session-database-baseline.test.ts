import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { sqliteStorage } from "@zcode/shared/sqlite-storage";
import { prepareSessionDatabase } from "../src/storage/session-store/schema/index.js";

describe("Independent session database baseline", () => {
  it("creates current storage directly and preserves data when reopened", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      expect((await prepareSessionDatabase(db, ":memory:")).initialized).toBe(true);
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map((row) => row.name);
      expect(tables).toEqual(expect.arrayContaining(["session", "message", "part", "session_input", "session_purge"]));
      expect(tables).not.toContain("schema_migration");
      db.exec("INSERT INTO session(id,project_id,slug,directory,title,version,time_created,time_updated) VALUES('kept','project','kept','/workspace','Kept title','1',1,2)");
      expect((await prepareSessionDatabase(db, ":memory:")).initialized).toBe(false);
      expect(db.prepare("SELECT title,time_created,time_updated FROM session WHERE id='kept'").get()).toEqual({ title: "Kept title", time_created: 1, time_updated: 2 });
    } finally { db.close(); }
  });

  it("rejects an upstream database without changing its data or adding a baseline", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE TABLE session(id TEXT PRIMARY KEY); INSERT INTO session VALUES('upstream')");
      await expect(prepareSessionDatabase(db, ":memory:")).rejects.toMatchObject({ kind: "schema_mismatch" });
      expect(db.prepare("SELECT * FROM session").all()).toEqual([{ id: "upstream" }]);
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()).toEqual([{ name: "session" }]);
    } finally { db.close(); }
  });

  it("rejects modified structure and leaves it available for diagnosis", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      await prepareSessionDatabase(db, ":memory:");
      db.exec("CREATE TABLE unexpected(id TEXT PRIMARY KEY)");
      await expect(prepareSessionDatabase(db, ":memory:")).rejects.toMatchObject({ kind: "schema_mismatch" });
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='unexpected'").get()?.name).toBe("unexpected");
    } finally { db.close(); }
  });

  it("rolls back the complete initialization when schema creation fails", async () => {
    const db = new DatabaseSync(":memory:");
    try {
      await expect(sqliteStorage.prepare(db, { id: "failed", version: 1, sql: "CREATE TABLE first(id TEXT); INSERT INTO missing VALUES(1)" })).rejects.toThrow();
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all()).toEqual([]);
      expect(db.isTransaction).toBe(false);
    } finally { db.close(); }
  });

  it("cancels before commit without leaving initialized business tables", async () => {
    const db = new DatabaseSync(":memory:");
    const controller = new AbortController();
    const reason = new Error("Cancelled initialization");
    try {
      await expect(sqliteStorage.prepare(db, { id: "cancelled", version: 1, sql: "CREATE TABLE items(id TEXT)" }, {
        signal: controller.signal,
        onProgress: (progress) => { if (progress.phase === "committing") controller.abort(reason); },
      })).rejects.toBe(reason);
      expect(db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all()).toEqual([]);
      expect(db.isTransaction).toBe(false);
    } finally { db.close(); }
  });
});

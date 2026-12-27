import { appendFileSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createMessageId,
  createPartId,
  createProjectId,
  createSessionId,
  createToolCallId,
  createTurnId,
  type ForkCommitBundle,
  type MessageId,
  type SessionId,
  type WorkspaceId,
} from "@zcode/contracts";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";
import { prepareSessionDatabase } from "../src/storage/session-store/schema/index.js";
import {
  checksumOf,
  compactProjectedJournals,
  createSessionJournal,
  decodeJournalEntryLine,
  getSessionJournalPaths,
  recoverSessionJournal,
} from "../src/storage/session-store/journal/index.js";
import type { MessageRow } from "../src/storage/session-store/rows.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function createTempRoot(name: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), `zcode-${name}-`));
  roots.push(root);
  return root;
}

function messageInput(
  sessionID: SessionId,
  id: string,
  created = 1_000,
  text = id,
): {
  info: Parameters<SqliteSessionStore["saveMessage"]>[0];
  part: Parameters<SqliteSessionStore["savePart"]>[0];
} {
  const messageID = createMessageId(id);
  return {
    info: {
      id: messageID,
      sessionID,
      role: "user",
      time: { created },
      agent: "zcode-agent",
    },
    part: {
      id: createPartId(`${id}-part`),
      sessionID,
      messageID,
      type: "text",
      text,
    },
  };
}

// 修复原因（2026-12-28）：createSessionId 会添加前缀。需要提前安装文件或 SQL 钩子时，
// 先构造一次输入并复用其 id，不能把已生成的会话 ID 再当作种子传入。
function sessionInput(root: string, seed: string) {
  return {
    id: createSessionId(seed),
    projectID: createProjectId(`${seed}-project`),
    slug: seed,
    directory: root,
    title: seed,
    version: "0.1.0",
  };
}

async function createSession(store: SqliteSessionStore, root: string, seed: string): Promise<SessionId> {
  const input = sessionInput(root, seed);
  await store.createSession(input);
  return input.id;
}

const projectionKey = "scope = 'session' and scope_id = ? and namespace = 'session-journal' and key = 'projection'";

function projection(dbPath: string, sessionID: SessionId): { seq: number; checksum: string } | null {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare(`select value from local_setting where ${projectionKey}`).get(sessionID);
    return row ? JSON.parse(String(row.value)) : null;
  } finally {
    db.close();
  }
}

// 只操作各用例自己的临时库。崩溃前回滚的是投影及同事务水位，不是文件 ack。
function rewindProjection(dbPath: string, id: SessionId, entry?: { seq: number; checksum: string }): void {
  const db = new DatabaseSync(dbPath);
  try {
    if (entry) {
      db.prepare(`update local_setting set value = ? where ${projectionKey}`)
        .run(JSON.stringify({ seq: entry.seq, checksum: entry.checksum }), id);
    } else {
      db.prepare(`delete from local_setting where ${projectionKey}`).run(id);
    }
  } finally {
    db.close();
  }
}

// 修复原因（2026-12-27）：任意进程告警都能命中空断言，必须辨认提交后维护失败的专用告警码。
function expectCompactionWarning(warning: unknown): void {
  expect(warning).toHaveBeenCalledWith(expect.any(String), { code: "SESSION_JOURNAL_COMPACTION" });
}

describe("session journal persistence", () => {
  it("distinguishes a torn UTF-8 string from corruption after an otherwise valid header", async () => {
    const root = await createTempRoot("journal-prefix");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const store = await SqliteSessionStore.open({ dbPath });
    const id = await createSession(store, root, "prefix");
    store.close();
    const { journal } = getSessionJournalPaths(rootDir, id);
    const before = await readFile(journal);
    const writer = createSessionJournal({ rootDir });
    const row = writer.loadSessionState(id)!.state.session!;
    const entry = writer.appendEntry(id, [{ kind: "session.put", row: { ...row, title: "中断" } }]);
    const line = Buffer.from(JSON.stringify(entry));
    const prefix = line.subarray(0, line.indexOf("中断"));
    for (const bad of [
      Buffer.concat([prefix, Buffer.from([0xff])]),
      Buffer.concat([prefix, Buffer.from('"!')]),
      Buffer.from(JSON.stringify(entry).replace(entry.checksum, "x".repeat(64)).slice(0, -1)),
      Buffer.concat([line, Buffer.from("garbage")]),
    ]) {
      const bytes = Buffer.concat([before, bad]);
      await writeFile(journal, bytes);
      await expect(SqliteSessionStore.open({ dbPath })).rejects.toThrow(/journal/i);
      expect(await readFile(journal)).toEqual(bytes);
      expect(projection(dbPath, id)?.seq).toBe(1);
    }
    await writeFile(journal, Buffer.concat([before, line.subarray(0, prefix.length + 1)]));
    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
      expect(await readFile(journal)).toEqual(before);
      await reopened.updateSession({ id, title: "continued" });
      expect(projection(dbPath, id)?.seq).toBe(2);
    } finally {
      reopened.close();
    }
  });

  it("preserves an impossible batch tail and repairs only prefixes the writer can finish", async () => {
    const root = await createTempRoot("journal-batch-prefix");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const store = await SqliteSessionStore.open({ dbPath });
    const id = await createSession(store, root, "batch-prefix");
    store.close();
    const paths = getSessionJournalPaths(rootDir, id);
    const before = await readFile(paths.journal);
    const snapshot = await readFile(paths.snapshot);
    const position = projection(dbPath, id);
    expect(position?.seq).toBe(1);
    createSessionJournal({ rootDir }).appendEntry(id, [{ kind: "message.remove", messageID: "removed" }],
      42, { id: "批次\u0001", index: 10, size: 12 });
    const line = (await readFile(paths.journal)).subarray(before.length, -1);
    const text = line.toString("utf8");
    const header = text.slice(0, text.indexOf(',"batch":'));
    const damaged = Buffer.concat([before, Buffer.from(`${header},"batch":{"id":null,`)]);
    await writeFile(paths.journal, damaged);
    await expect(SqliteSessionStore.open({ dbPath })).rejects.toThrow(/journal/i);
    expect(await readFile(paths.journal)).toEqual(damaged);
    expect(await readFile(paths.snapshot)).toEqual(snapshot);
    expect(projection(dbPath, id)).toEqual(position);

    const batchID = `${header},"batch":{"id":`;
    const index = `${batchID}"b","index":`;
    const size = `${index}10,"size":`;
    const removeID = text.slice(0, text.indexOf('"removed"'));
    for (const tail of [
      `${batchID}n`, `${batchID}null`, `${batchID}7,`, `${batchID}""`, `${batchID}"bad\\/`,
      `${index}-`, `${index}-1,`, `${index}1.`, `${index}1e`, `${index}9007199254740991`,
      `${size}0`, `${size}1}`, `${size}10}`, `${size}9007199254740992`,
      `${index}9007199254740990,"size":8`, `${removeID}n`, `${removeID}-`,
    ]) {
      const bytes = Buffer.concat([before, Buffer.from(tail)]);
      await writeFile(paths.journal, bytes);
      expect(() => createSessionJournal({ rootDir }).loadSessionState(id), tail).toThrow(/journal/i);
      expect(await readFile(paths.journal)).toEqual(bytes);
    }

    // 从实际编码字节截取，覆盖 UTF-8、JSON 转义、数字、删除 ID 和摘要尚未写完的情况。
    const cutInside = (marker: string, bytes: number) => {
      const start = line.indexOf(marker);
      expect(start, marker).toBeGreaterThan(0);
      return line.subarray(0, start + bytes);
    };
    for (const tail of [
      cutInside("批次", 1), cutInside("\\u0001", 4), cutInside("10,", 1),
      cutInside("removed", 2), line.subarray(0, -1),
    ]) {
      await writeFile(paths.journal, Buffer.concat([before, tail]));
      expect(createSessionJournal({ rootDir }).loadSessionState(id)?.interruptedTail).toEqual(tail);
    }
    // index=10 时 size=1 尚可续写成 12，不能在末位数字之前按完整批次拒绝。
    await writeFile(paths.journal, Buffer.concat([before, cutInside("12}", 1)]));
    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
      expect(await readFile(paths.journal)).toEqual(before);
      expect(projection(dbPath, id)).toEqual(position);
      await reopened.updateSession({ id, title: "continued" });
      expect(projection(dbPath, id)?.seq).toBe(2);
    } finally {
      reopened.close();
    }
  });

  it("never replaces an old log that changed after the snapshot was published", async () => {
    const root = await createTempRoot("journal-replace-race");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const input = sessionInput(root, "replace-race");
    const { id } = input;
    const paths = getSessionJournalPaths(rootDir, id);
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const store = await SqliteSessionStore.open({ dbPath, journal: {
      maxJournalEntries: 1,
      hooks: { beforeJournalReplace: () => appendFileSync(paths.journal, '{"version":1,') },
    } });
    try {
      await store.createSession(input);
      expectCompactionWarning(warning);
      expect((await readFile(paths.journal, "utf8")).endsWith('\n{"version":1,')).toBe(true);
      expect(projection(dbPath, id)?.seq).toBe(1);
    } finally {
      warning.mockRestore();
      store.close();
    }
    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
      await reopened.updateSession({ id, title: "continued" });
      expect(projection(dbPath, id)?.seq).toBe(2);
      expect(createSessionJournal({ rootDir }).loadSessionState(id)?.state.session?.title).toBe("continued");
    } finally {
      reopened.close();
    }
  });

  it("does not acknowledge or compact a different SQL projection", async () => {
    const root = await createTempRoot("journal-projection-drift");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const store = await SqliteSessionStore.open({ dbPath });
    const id = await createSession(store, root, "drift");
    store.close();
    const journal = createSessionJournal({ rootDir, maxJournalEntries: 1 });
    const row = journal.loadSessionState(id)!.state.session!;
    journal.appendEntry(id, [{ kind: "session.put", row: { ...row, title: "expected" } }]);
    const paths = getSessionJournalPaths(rootDir, id);
    const bytes = await readFile(paths.journal);
    const db = new DatabaseSync(dbPath);
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      db.exec(`create temp trigger drift after update on session when new.title = 'expected'
        begin update session set title = 'different' where id = new.id; end`);
      expect(() => recoverSessionJournal(db, journal)).toThrow(/projection/i);
      expect(projection(dbPath, id)?.seq).toBe(1);
      expect(db.prepare("select title from session where id=?").get(id)?.title).toBe("drift");
      expect(await readFile(paths.journal)).toEqual(bytes);
      db.exec("drop trigger drift");
      recoverSessionJournal(db, createSessionJournal({ rootDir }));
      db.prepare("update session set title = 'newer' where id=?").run(id);
      journal.loadSessionState(id);
      compactProjectedJournals(db, journal, [id]);
      expectCompactionWarning(warning);
      expect(await readFile(paths.journal)).toEqual(bytes);
      expect(projection(dbPath, id)?.seq).toBe(2);
    } finally {
      warning.mockRestore();
      db.close();
    }
  });

  it("does not re-admit a materialized terminal input while repairing another row", async () => {
    const root = await createTempRoot("journal-terminal-replay");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const store = await SqliteSessionStore.open({ dbPath });
    const id = await createSession(store, root, "terminal");
    await store.saveSessionInput({ sessionID: id, id: "input", kind: "sendText", delivery: "queue", payload: { text: "x" } });
    await store.settleSessionInput({ sessionID: id, id: "input", status: "failed" });
    store.close();
    const journal = createSessionJournal({ rootDir });
    const loaded = journal.loadSessionState(id)!;
    rewindProjection(dbPath, id, loaded.entries[0]);
    journal.appendEntry(id, [{ kind: "session.put", row: { ...loaded.state.session!, title: "after" } }]);
    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
      expect((await reopened.getSession(id))?.title).toBe("after");
      expect((await reopened.getSessionInputById("input"))?.status).toBe("failed");
      expect(projection(dbPath, id)?.seq).toBe(4);
    } finally {
      reopened.close();
    }
  });

  it("keeps distinct part keys and rejects live transcript rebinds before journaling", async () => {
    const root = await createTempRoot("journal-transcript-owner");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const store = await SqliteSessionStore.open({ dbPath });
    try {
      const id = await createSession(store, root, "transcript");
      const other = await createSession(store, root, "other");
      const a = messageInput(id, "a:b");
      const b = messageInput(id, "a");
      a.part.id = createPartId("c");
      b.part.id = createPartId("b:c");
      await store.commitMessageBundle({ sessionID: id, messages: [
        { info: a.info, parts: [a.part] }, { info: b.info, parts: [b.part] },
      ] });
      expect(createSessionJournal({ rootDir }).loadSessionState(id)?.state.parts).toHaveLength(2);
      await expect(store.saveMessage({ ...a.info, sessionID: other })).rejects.toThrow(/owner/i);
      await expect(store.savePart({ ...a.part, messageID: b.info.id })).rejects.toThrow(/owner/i);
      await expect(store.savePart({ ...b.part, sessionID: other, id: createPartId("foreign") })).rejects.toThrow(/owner/i);
      expect(projection(dbPath, id)?.seq).toBe(2);
      expect(projection(dbPath, other)?.seq).toBe(1);
      expect(await store.messages({ sessionID: other })).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("rejects a replayed part rebind even when both messages share one session", async () => {
    const root = await createTempRoot("journal-replay-part-owner");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const store = await SqliteSessionStore.open({ dbPath });
    const id = await createSession(store, root, "replay-part-owner");
    const first = messageInput(id, "first");
    const second = messageInput(id, "second");
    await store.saveMessage(first.info);
    await store.savePart(first.part);
    await store.saveMessage(second.info);
    store.close();

    const journal = createSessionJournal({ rootDir });
    const before = journal.loadSessionState(id)!;
    const existingPart = before.state.parts.find((row) => row.id === first.part.id)!;
    const prior = before.entries.at(-1)!;
    journal.appendEntry(id, [{
      kind: "part.put",
      row: { ...existingPart, message_id: second.info.id },
    }]);
    const paths = getSessionJournalPaths(rootDir, id);
    const bytes = await readFile(paths.journal);
    rewindProjection(dbPath, id, prior);

    await expect(SqliteSessionStore.open({ dbPath })).rejects.toThrow(/part.*(identity|owner)|parent.*owner/i);
    expect(await readFile(paths.journal)).toEqual(bytes);
    expect(projection(dbPath, id)).toEqual({ seq: prior.seq, checksum: prior.checksum });
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(db.prepare("select message_id from part where id=?").get(first.part.id)?.message_id).toBe(
        first.info.id,
      );
    } finally {
      db.close();
    }
  });

  it("invalidates a cached history frame only after another connection commits", async () => {
    const root = await createTempRoot("journal-version");
    const dbPath = join(root, "db.sqlite");
    const first = await SqliteSessionStore.open({ dbPath });
    const second = await SqliteSessionStore.open({ dbPath });
    try {
      const before = first.sessionHistoryVersion();
      const id = await createSession(first, root, "history-version");
      expect(first.sessionHistoryVersion()).toBe(before);
      await second.updateSession({ id, title: "changed elsewhere" });
      expect(first.sessionHistoryVersion()).not.toBe(before);
      await first.saveMessage(messageInput(id, "third").info);
      expect(projection(dbPath, id)?.seq).toBe(3);
    } finally {
      second.close();
      first.close();
    }
  });

  it("does not replay old puts over a newer projection with a missing or stale cursor", async () => {
    const root = await createTempRoot("journal-stale-facts");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const store = await SqliteSessionStore.open({ dbPath });
    const id = await createSession(store, root, "stale-facts");
    await store.saveMessage(messageInput(id, "removed").info);
    await store.updateSession({ id, title: "old title" });
    store.close();
    const paths = getSessionJournalPaths(rootDir, id);
    const bytes = await readFile(paths.journal);
    const first = createSessionJournal({ rootDir }).loadSessionState(id)!.entries[0]!;
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare("update session set title = 'new title', title_source = 'custom' where id = ?").run(id);
      db.prepare("delete from message where session_id = ?").run(id);
      for (const cursor of [first, undefined]) {
        rewindProjection(dbPath, id, cursor);
        await expect(SqliteSessionStore.open({ dbPath })).rejects.toThrow(/projection/i);
        expect(db.prepare("select title from session where id=?").get(id)?.title).toBe("new title");
        expect(db.prepare("select id from message where session_id=?").get(id)).toBeUndefined();
        expect(projection(dbPath, id)?.seq).toBe(cursor?.seq);
        expect(await readFile(paths.journal)).toEqual(bytes);
      }
    } finally {
      db.close();
    }
  });

  it("binds an identical legacy projection without executing its historical mutations", async () => {
    const root = await createTempRoot("journal-legacy-ack");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const store = await SqliteSessionStore.open({ dbPath });
    const id = await createSession(store, root, "legacy-ack");
    await store.updateSession({ id, title: "final" });
    store.close();
    const position = projection(dbPath, id);
    const first = createSessionJournal({ rootDir }).loadSessionState(id)!.entries[0]!;
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("create temp trigger no_replay before update on session begin select raise(abort,'stale write'); end");
      for (const cursor of [first, undefined]) {
        rewindProjection(dbPath, id, cursor);
        expect(recoverSessionJournal(db, createSessionJournal({ rootDir })).replayedEntries).toBe(0);
        expect(projection(dbPath, id)).toEqual(position);
      }
    } finally {
      db.close();
    }
  });

  it.each([0, 1])("restores a v1 snapshot at %i without inventing a journal entry", async (seq) => {
    const root = await createTempRoot("journal-legacy-boundary");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const store = await SqliteSessionStore.open({ dbPath, journal: { maxJournalEntries: 1 } });
    const id = await createSession(store, root, "legacy-boundary");
    store.close();
    const paths = getSessionJournalPaths(rootDir, id);
    const state = createSessionJournal({ rootDir }).loadSessionState(id)!.state;
    const snapshot = { version: 1, sessionId: id, seq, time: 10, state };
    await writeFile(paths.snapshot, JSON.stringify({ ...snapshot, checksum: checksumOf(snapshot) }));
    const db = new DatabaseSync(dbPath);
    db.prepare("delete from session where id=?").run(id);
    db.close();
    rewindProjection(dbPath, id);
    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
      expect((await reopened.getSession(id))?.title).toBe("legacy-boundary");
      expect(projection(dbPath, id)).toEqual(seq ? { seq, checksum: checksumOf(snapshot) } : null);
      await reopened.saveMessage(messageInput(id, "resumed").info);
      expect(projection(dbPath, id)?.seq).toBe(seq + 1);
    } finally {
      reopened.close();
    }
  });

  it("keeps the original tail and rolls back every projection on recovery failure", async () => {
    const root = await createTempRoot("journal-replay-rollback");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const store = await SqliteSessionStore.open({ dbPath });
    const id = await createSession(store, root, "rollback");
    const other = await createSession(store, root, "other");
    await store.saveMessage(messageInput(other, "protected").info);
    store.close();
    const journal = createSessionJournal({ rootDir });
    const original = journal.loadSessionState(other)!.state.messages[0]!;
    journal.appendEntry(id, [
      { kind: "message.put", row: { ...original, id: "first", session_id: id } },
      { kind: "message.put", row: { ...original, session_id: id } },
    ]);
    const paths = getSessionJournalPaths(rootDir, id);
    await appendFile(paths.journal, '{"version":1,');
    const bytes = await readFile(paths.journal);
    await expect(SqliteSessionStore.open({ dbPath })).rejects.toThrow(/owner/i);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(db.prepare("select id, session_id from message").all()).toEqual([
        { id: createMessageId("protected"), session_id: other },
      ]);
      expect(projection(dbPath, id)?.seq).toBe(1);
      expect(await readFile(paths.journal)).toEqual(bytes);
    } finally {
      db.close();
    }
  });

  it("undoes only the exact synced append, never bytes added by another writer", async () => {
    const root = await createTempRoot("journal-sync-failure");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const afterAppendSync = vi.fn<(id: string) => void>();
    const store = await SqliteSessionStore.open({ dbPath, journal: { hooks: { afterAppendSync } } });
    try {
      const id = await createSession(store, root, "sync-failure");
      const { journal } = getSessionJournalPaths(rootDir, id);
      const before = await readFile(journal);
      afterAppendSync.mockImplementationOnce(() => { throw new Error("sync fault"); });
      await expect(store.updateSession({ id, title: "多字节" })).rejects.toThrow("sync fault");
      expect(await readFile(journal)).toEqual(before);
      afterAppendSync.mockImplementationOnce(() => {
        appendFileSync(journal, "foreign tail");
        throw new Error("changed");
      });
      const db = (store as unknown as { db: DatabaseSync }).db;
      await expect(store.updateSession({ id, title: "not mine" })).rejects.toThrow(/outcome uncertain/i);
      expect((await readFile(journal, "utf8")).endsWith("foreign tail")).toBe(true);
      // 追加尚未返回，外层没有 marker；尾部撤销失败也必须隔离原连接。
      expect(db.isOpen).toBe(false);
      await expect(store.getSession(id)).rejects.toThrow();
      const observer = new DatabaseSync(dbPath, { readOnly: true });
      try {
        expect(observer.prepare("select title from session where id=?").get(id)?.title).toBe("sync-failure");
      } finally {
        observer.close();
      }
      expect(projection(dbPath, id)?.seq).toBe(1);
    } finally {
      store.close();
    }
  });

  it("does not compact an equal-length replacement using a cached projection", async () => {
    const root = await createTempRoot("journal-cached-compact");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const store = await SqliteSessionStore.open({ dbPath });
    const id = await createSession(store, root, "cached");
    store.close();
    const journal = createSessionJournal({ rootDir, maxJournalBytes: 1 });
    journal.loadSessionState(id);
    const probe = createSessionJournal({ rootDir });
    probe.loadSessionState(id);
    const paths = getSessionJournalPaths(rootDir, id);
    const before = await readFile(paths.snapshot);
    const damaged = (await readFile(paths.journal, "utf8")).replace('"version":1', '"version":9');
    await writeFile(paths.journal, damaged);
    expect(() => probe.loadForProjection(id, projection(dbPath, id))).toThrow(/journal/i);
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const db = new DatabaseSync(dbPath);
    try {
      compactProjectedJournals(db, journal, [id]);
      expectCompactionWarning(warning);
      expect(await readFile(paths.snapshot)).toEqual(before);
      expect(await readFile(paths.journal, "utf8")).toBe(damaged);
    } finally {
      warning.mockRestore();
      db.close();
    }
  });

  it("does not resurrect an acknowledged removal from an older snapshot during tail replay", async () => {
    const root = await createTempRoot("snapshot-delete");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const store = await SqliteSessionStore.open({ dbPath, journal: { maxJournalEntries: 2 } });
    const sessionID = await createSession(store, root, "snapshot-delete");
    const { info } = messageInput(sessionID, "removed");
    try {
      await store.saveMessage(info);
      await store.removeMessage({ sessionID, messageID: info.id });
      await store.removeMessage({ sessionID, messageID: info.id });
      await store.commitMessageBundle({ sessionID, messages: [] });
      expect(projection(dbPath, sessionID)?.seq).toBe(3);
    } finally {
      store.close();
    }
    const journal = createSessionJournal({ rootDir });
    expect(journal.loadSessionState(sessionID)?.snapshotState.messages).toHaveLength(1);
    journal.appendEntry(sessionID, [{ kind: "session.touch", timeUpdated: 42 }]);
    for (let pass = 0; pass < 2; pass++) {
      const reopened = await SqliteSessionStore.open({ dbPath });
      try {
        expect(await reopened.messages({ sessionID })).toEqual([]);
        expect(projection(dbPath, sessionID)?.seq).toBe(4);
      } finally {
        reopened.close();
      }
    }
  });

  it("recovers a snapshot alone and resumes after a post-replace maintenance error", async () => {
    const root = await createTempRoot("snapshot-only");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const store = await SqliteSessionStore.open({ dbPath, journal: {
      maxJournalEntries: 1,
      hooks: { afterJournalReplace: vi.fn().mockImplementationOnce(() => { throw new Error("after rename"); }) },
    } });
    const input = sessionInput(root, "snapshot-only");
    const sessionID = input.id;
    try {
      await store.createSession(input);
      expectCompactionWarning(warning);
      await store.saveMessage(messageInput(sessionID, "next").info);
      expect(projection(dbPath, sessionID)?.seq).toBe(2);
    } finally {
      warning.mockRestore();
      store.close();
    }
    const paths = getSessionJournalPaths(rootDir, sessionID);
    expect(await readFile(paths.journal, "utf8")).toBe("");
    const raw = new DatabaseSync(dbPath);
    raw.exec("pragma foreign_keys = on");
    raw.prepare("delete from session where id=?").run(sessionID);
    raw.close();
    rewindProjection(dbPath, sessionID);
    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
      expect(await reopened.messages({ sessionID })).toHaveLength(1);
      expect(projection(dbPath, sessionID)?.seq).toBe(2);
    } finally {
      reopened.close();
    }
    await writeFile(paths.snapshot, "{}");
    await expect(SqliteSessionStore.open({ dbPath })).rejects.toThrow(/snapshot/i);
    expect(await readFile(paths.snapshot, "utf8")).toBe("{}");
  });

  it("never truncates a complete bad line, a sequence gap or a committed torn line", async () => {
    const root = await createTempRoot("journal-damage");
    const dbPath = join(root, "db.sqlite");
    const store = await SqliteSessionStore.open({ dbPath });
    const sessionID = await createSession(store, root, "damaged");
    await store.saveMessage(messageInput(sessionID, "two").info);
    store.close();
    const { journal } = getSessionJournalPaths(join(root, "session-journal"), sessionID);
    const original = await readFile(journal, "utf8");
    const [first, second] = original.trimEnd().split("\n");
    for (const damaged of [
      `${first}\n{bad}\n${second}\n`, `${second}\n`, `${first}\n${second!.slice(0, -5)}`,
      `${original}{"version":999}\n`, `${original}${second}\n`, `${original}${second}`,
      `${original}{"version":999}`, `${original}{"version":1,"sessionId":"other",`,
    ]) {
      await writeFile(journal, damaged);
      await expect(SqliteSessionStore.open({ dbPath })).rejects.toThrow(/journal/i);
      expect(await readFile(journal, "utf8")).toBe(damaged);
      expect(projection(dbPath, sessionID)?.seq).toBe(2);
    }
    await writeFile(journal, original);
    rewindProjection(dbPath, sessionID, { seq: 2, checksum: "a".repeat(64) });
    await expect(SqliteSessionStore.open({ dbPath })).rejects.toThrow(/watermark/i);
    expect(await readFile(journal, "utf8")).toBe(original);
  });

  it("keeps command identity and promotion local to the admitted session and input", async () => {
    const root = await createTempRoot("input-owner");
    const dbPath = join(root, "db.sqlite");
    const store = await SqliteSessionStore.open({ dbPath });
    try {
      const sessionID = await createSession(store, root, "input-owner");
      const other = await createSession(store, root, "other-owner");
      const identity = { requestIdentity: "request-1", sourceCommandType: "sendText" };
      const input = { id: "same-id", sessionID, kind: "sendText", delivery: "queue" as const, payload: { text: "first", ...identity } };
      await store.saveSessionInput(input);
      await expect(store.saveSessionInput({ ...input, sessionID: other })).rejects.toThrow(/session/i);
      await expect(store.saveSessionInput({ ...input, payload: { text: "bad", requestIdentity: "other" } })).rejects.toThrow(/identity/i);
      expect(projection(dbPath, other)?.seq).toBe(1);
      expect(projection(dbPath, sessionID)?.seq).toBe(2);
      await store.saveSessionInput({ ...input, payload: { text: "runtime" } });
      await store.updateSessionInputs({ sessionID, updates: [{ id: input.id, text: "edited" }] });
      expect((await store.getSessionInputById(input.id))?.payload).toMatchObject({ ...identity, text: "edited" });
      const item = messageInput(sessionID, "promoted");
      const promote = { sessionID, id: input.id, message: item.info, parts: [item.part] };
      await expect(store.promoteSessionInput({ ...promote, sessionID: other })).rejects.toThrow(/session/i);
      await store.promoteSessionInput(promote);
      const position = projection(dbPath, sessionID);
      await store.promoteSessionInput(promote);
      await store.saveSessionInput(input);
      expect(projection(dbPath, sessionID)).toEqual(position);
      expect((await store.getSessionInputById(input.id))?.payload).toMatchObject({ ...identity, text: "edited" });
      expect(await store.messages({ sessionID })).toHaveLength(1);
      expect(await store.messages({ sessionID: other })).toEqual([]);
    } finally {
      store.close();
    }
  });
  it("persists ordered journal lines with valid checksums and replays state on reopen", async () => {
    const root = await createTempRoot("journal-basic");
    const dbPath = join(root, "db.sqlite");
    const sessionID = await (async () => {
      const store = await SqliteSessionStore.open({ dbPath });
      try {
        const id = await createSession(store, root, "journal-basic-session");
        const first = messageInput(id, "first");
        const second = messageInput(id, "second", 1_001);
        await store.saveMessage(first.info);
        await store.savePart(first.part);
        await store.commitMessageBundle!({
          sessionID: id,
          messages: [{ info: second.info, parts: [second.part] }],
        });
        await store.updateSession({ id, title: "renamed" });
        await store.removePart({
          sessionID: id,
          messageID: second.info.id,
          partID: second.part.id,
        });
        return id;
      } finally {
        store.close();
      }
    })();

    const paths = getSessionJournalPaths(join(root, "session-journal"), sessionID);
    const lines = (await readFile(paths.journal, "utf8"))
      .split("\n")
      .filter((line) => line.length > 0);
    // 修复原因（2026-12-27）：只数行会漏掉缺序和拆批；六次有效提交各占一条，SQL 水位应绑定最后一条原文。
    const entries = lines.map(decodeJournalEntryLine);
    expect(entries.map((entry) => entry?.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(entries.every((entry) => entry?.sessionId === sessionID)).toBe(true);
    const position = { seq: 6, checksum: entries.at(-1)?.checksum };
    expect(projection(dbPath, sessionID)).toEqual(position);

    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
      expect(projection(dbPath, sessionID)).toEqual(position);
      expect((await reopened.getSession(sessionID))?.title).toBe("renamed");
      const messages = await reopened.messages({ sessionID });
      expect(messages.map((message) => message.info.id)).toEqual([
        createMessageId("first"),
        createMessageId("second"),
      ]);
      expect(messages[0]?.parts).toHaveLength(1);
      expect(messages[1]?.parts).toEqual([]);
    } finally {
      reopened.close();
    }
  });

  it("replays an unacknowledged journal entry into SQLite on open, idempotently", async () => {
    const root = await createTempRoot("journal-recovery");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    let sessionID: SessionId;
    {
      const store = await SqliteSessionStore.open({ dbPath });
      try {
        sessionID = await createSession(store, root, "journal-recovery-session");
        const first = messageInput(sessionID, "before-crash");
        await store.saveMessage(first.info);
        await store.savePart(first.part);
      } finally {
        store.close();
      }
    }

    // 模拟 journal 已追加、SQLite 事务尚未提交（崩溃点：journal 有、DB 无、ack 未推进）。
    const journal = createSessionJournal({ rootDir });
    const crashMessageID = createMessageId("crash-message");
    const crashRow: MessageRow = {
      id: crashMessageID,
      session_id: sessionID,
      sequence: 1,
      time_created: 2_000,
      time_updated: 2_000,
      data: JSON.stringify({ role: "user", time: { created: 2_000 }, agent: "zcode-agent" }),
    };
    const entry = journal.appendEntry(sessionID, [
      { kind: "message.put", row: crashRow },
      { kind: "session.touch", timeUpdated: 2_000 },
    ]);
    expect(entry.seq).toBe(4);
    expect(projection(dbPath, sessionID)?.seq).toBe(3);

    for (let pass = 0; pass < 2; pass += 1) {
      const store = await SqliteSessionStore.open({ dbPath });
      try {
        expect(projection(dbPath, sessionID)).toEqual({ seq: entry.seq, checksum: entry.checksum });
        const messages = await store.messages({ sessionID });
        expect(messages.map((message) => message.info.id)).toEqual([
          createMessageId("before-crash"),
          crashMessageID,
        ]);
        expect((await store.getSession(sessionID))?.time.updated).toBeGreaterThanOrEqual(2_000);
      } finally {
        store.close();
      }
    }
    const reloaded = createSessionJournal({ rootDir }).loadSessionState(sessionID);
    expect(reloaded?.lastSeq).toBe(entry.seq);
    expect(reloaded?.entries.at(-1)).toEqual(entry);
  });

  it("compacts journal into snapshot when threshold is reached and keeps data readable", async () => {
    const root = await createTempRoot("journal-compact");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const sessionID = await (async () => {
      const store = await SqliteSessionStore.open({
        dbPath,
        journal: { maxJournalEntries: 2 },
      });
      try {
        const id = await createSession(store, root, "journal-compact-session");
        for (let index = 0; index < 6; index += 1) {
          const item = messageInput(id, `message-${index}`, 1_000 + index);
          await store.saveMessage(item.info);
          await store.savePart(item.part);
        }
        return id;
      } finally {
        store.close();
      }
    })();

    const paths = getSessionJournalPaths(rootDir, sessionID);
    const snapshotText = await readFile(paths.snapshot, "utf8");
    expect(snapshotText).toContain("journal-compact-session");
    const journalText = await readFile(paths.journal, "utf8");
    // 修复原因（2026-12-27）：建会话后六对消息/分片共 13 次提交，阈值为 2；第 13 条不能随快照被截掉。
    const tail = decodeJournalEntryLine(journalText.trimEnd());
    expect(tail).toMatchObject({ sessionId: sessionID, seq: 13 });
    expect(projection(dbPath, sessionID)).toEqual({ seq: 13, checksum: tail?.checksum });
    const journal = createSessionJournal({ rootDir }).loadSessionState(sessionID);
    expect(journal?.snapshotSeq).toBe(12);
    expect(journal?.entries).toEqual([tail]);
    expect(journal?.state.messages).toHaveLength(6);

    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
      const messages = await reopened.messages({ sessionID });
      expect(messages).toHaveLength(6);
      expect(messages.map((message) => message.info.id)).toEqual(
        Array.from({ length: 6 }, (_, index) => createMessageId(`message-${index}`)),
      );
    } finally {
      reopened.close();
    }
  });

  it("is crash-safe between snapshot write and journal replacement", async () => {
    const root = await createTempRoot("journal-compact-crash");
    const dbPath = join(root, "db.sqlite");
    let sessionID: SessionId;
    {
      let injected = false;
      const store = await SqliteSessionStore.open({
        dbPath,
        journal: {
          maxJournalEntries: 1,
          hooks: {
            beforeJournalReplace: () => {
              if (injected) return;
              injected = true;
              throw new Error("injected crash before journal replacement");
            },
          },
        },
      });
      const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
      try {
        const id = await createSession(store, root, "compact-crash-session");
        expect(projection(dbPath, id)?.seq).toBe(1);
        expectCompactionWarning(warning);
      } finally {
        warning.mockRestore();
        store.close();
      }
      sessionID = createSessionId("compact-crash-session");
    }

    // 新快照已写、旧日志仍在：重开不重复应用，后续追加从正确 seq 继续。
    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
      expect((await reopened.getSession(sessionID))?.id).toBe(sessionID);
      const next = messageInput(sessionID, "after-compact-crash", 3_000);
      await reopened.saveMessage(next.info);
      await reopened.savePart(next.part);
      expect((await reopened.messages({ sessionID })).map((message) => message.info.id)).toEqual([
        createMessageId("after-compact-crash"),
      ]);
    } finally {
      reopened.close();
    }
    const finalStore = await SqliteSessionStore.open({ dbPath });
    try {
      expect((await finalStore.messages({ sessionID })).map((message) => message.info.id)).toEqual([
        createMessageId("after-compact-crash"),
      ]);
    } finally {
      finalStore.close();
    }
  });

  it("keeps the committed projection usable when trim lock release fails before COMMIT", async () => {
    const root = await createTempRoot("journal-trim-commit-failure");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const store = await SqliteSessionStore.open({ dbPath, journal: { maxJournalEntries: 1 } });
    const db = (store as unknown as { db: DatabaseSync }).db;
    const originalExec = db.exec.bind(db);
    let commitCount = 0;
    try {
      const sessionID = await createSession(store, root, "trim-commit-failure");
      const before = projection(dbPath, sessionID);
      db.exec = ((sql: string) => {
        if (sql.trim().toLowerCase() === "commit") {
          commitCount += 1;
          // 本次写入先提交业务事务，再在 trim 的锁释放阶段注入失败；trim 不能把
          // 已经提交的水位留在快照之后，否则重开会把真实数据误判为损坏。
          if (commitCount === 2) throw new Error("injected trim commit failure");
        }
        return originalExec(sql);
      }) as typeof db.exec;

      const item = messageInput(sessionID, "trim-commit-message", 2_000);
      await expect(store.saveMessage(item.info)).resolves.toBeUndefined();
      expect(projection(dbPath, sessionID)?.seq).toBe((before?.seq ?? 0) + 1);
      expect((await store.messages({ sessionID })).map((row) => row.info.id)).toEqual([item.info.id]);
    } finally {
      db.exec = originalExec;
      store.close();
    }

    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
      expect((await reopened.messages({ sessionID: createSessionId("trim-commit-failure") })).map(
        (row) => row.info.id,
      )).toEqual([createMessageId("trim-commit-message")]);
    } finally {
      reopened.close();
    }
    const loaded = createSessionJournal({ rootDir }).loadSessionState(createSessionId("trim-commit-failure"));
    expect(loaded?.state.messages.map((row) => row.id)).toEqual([
      createMessageId("trim-commit-message"),
    ]);
  });

  it("does not trim files ahead of the SQL watermark when the trim transaction aborts", async () => {
    const root = await createTempRoot("journal-trim-rollback");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const store = await SqliteSessionStore.open({ dbPath, journal: { maxJournalEntries: 1 } });
    const db = (store as unknown as { db: DatabaseSync }).db;
    const originalExec = db.exec.bind(db);
    let commitCount = 0;
    let sessionID: SessionId;
    try {
      sessionID = await createSession(store, root, "trim-rollback");
      const paths = getSessionJournalPaths(rootDir, sessionID);
      const before = await readFile(paths.journal);
      db.exec = ((sql: string) => {
        if (sql.trim().toLowerCase() === "commit") {
          commitCount += 1;
          // 第一次 commit 是业务事务；第二次是旧实现错误地用于 trim 的事务。
          if (commitCount === 2) throw new Error("injected trim rollback");
        }
        return originalExec(sql);
      }) as typeof db.exec;
      const item = messageInput(sessionID, "trim-rollback-message", 3_000);
      await expect(store.saveMessage(item.info)).resolves.toBeUndefined();
      // 第二次提交失败只留下新快照和完整旧前缀，不能把业务提交误报为失败或先清空原文。
      expect(commitCount).toBe(2);
      const retained = await readFile(paths.journal);
      expect(retained.length).toBeGreaterThan(before.length);
      const boundary = decodeJournalEntryLine(retained.toString("utf8").trimEnd());
      expect(boundary?.seq).toBe(2);
      expect(projection(dbPath, sessionID)).toEqual({ seq: 2, checksum: boundary?.checksum });
      expect((await store.messages({ sessionID })).map((row) => row.info.id)).toEqual([item.info.id]);
      await store.updateSession({ id: sessionID, title: "continued" });
      expect(projection(dbPath, sessionID)?.seq).toBe(3);
      expect(await readFile(paths.journal, "utf8")).toBe("");
    } finally {
      db.exec = originalExec;
      store.close();
    }
    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
      expect((await reopened.messages({ sessionID: sessionID! })).map((row) => row.info.id)).toEqual([
        createMessageId("trim-rollback-message"),
      ]);
    } finally {
      reopened.close();
    }
  });

  it("truncates a corrupt journal tail on recover and continues from the last valid seq", async () => {
    const root = await createTempRoot("journal-corrupt-tail");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    let sessionID: SessionId;
    {
      const store = await SqliteSessionStore.open({ dbPath });
      try {
        sessionID = await createSession(store, root, "journal-corrupt-session");
        const item = messageInput(sessionID, "kept-message");
        await store.saveMessage(item.info);
        await store.savePart(item.part);
      } finally {
        store.close();
      }
    }
    const paths = getSessionJournalPaths(rootDir, sessionID);
    await appendFile(paths.journal, '{"version":1,"sessionId":', "utf8");

    const recovered = await SqliteSessionStore.open({ dbPath });
    try {
      const next = messageInput(sessionID, "after-tail", 4_000);
      await recovered.saveMessage(next.info);
      await recovered.savePart(next.part);
      expect((await recovered.messages({ sessionID })).map((message) => message.info.id)).toEqual([
        createMessageId("kept-message"),
        createMessageId("after-tail"),
      ]);
    } finally {
      recovered.close();
    }
    const journal = createSessionJournal({ rootDir }).loadSessionState(sessionID);
    expect(journal?.truncatedInvalidTail).toBe(false);
    expect(journal?.state.messages.map((message) => message.id)).toEqual([
      createMessageId("kept-message"),
      createMessageId("after-tail"),
    ]);
    const finalLines = (await readFile(paths.journal, "utf8"))
      .split("\n")
      .filter((line) => line.length > 0);
    for (const line of finalLines) expect(decodeJournalEntryLine(line)).not.toBeNull();
  });

  it("imports an existing SQLite database as a seq=0 baseline snapshot without losing sessions", async () => {
    const root = await createTempRoot("journal-legacy");
    const dbPath = join(root, "db.sqlite");
    const sessionID = createSessionId("legacy-session");
    const legacyMessageID = createMessageId("legacy-message");
    const legacyPartID = createPartId("legacy-part");
    const db = new DatabaseSync(dbPath);
    try {
      await prepareSessionDatabase(db, dbPath);
      db.prepare(
        `insert into session (
          id, project_id, slug, directory, title, version, time_created, time_updated
        ) values (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(sessionID, "legacy-project", "legacy", root, "Legacy title", "0.1.0", 10, 20);
      db.prepare(
        `insert into message (id, session_id, time_created, time_updated, data)
         values (?, ?, ?, ?, ?)`,
      ).run(
        legacyMessageID,
        sessionID,
        10,
        10,
        JSON.stringify({ role: "user", time: { created: 10 }, agent: "zcode-agent" }),
      );
      db.prepare(
        `insert into part (id, message_id, session_id, time_created, time_updated, data)
         values (?, ?, ?, ?, ?, ?)`,
      ).run(
        legacyPartID,
        legacyMessageID,
        sessionID,
        10,
        10,
        JSON.stringify({ type: "text", text: "legacy text", time: { start: 10, end: 10 } }),
      );
    } finally {
      db.close();
    }

    const opened = await SqliteSessionStore.open({ dbPath });
    try {
      const legacyMessages = await opened.messages({ sessionID });
      expect(legacyMessages).toHaveLength(1);
      const next = messageInput(sessionID, "new-message", 30);
      await opened.saveMessage(next.info);
      await opened.savePart(next.part);
    } finally {
      opened.close();
    }

    const journal = createSessionJournal({ rootDir: join(root, "session-journal") }).loadSessionState(
      sessionID,
    );
    expect(journal?.snapshotSeq).toBe(0);
    expect(journal?.snapshotState.session?.id).toBe(sessionID);
    expect(journal?.snapshotState.messages.map((row) => row.id)).toEqual([legacyMessageID]);
    expect(journal?.snapshotState.parts.map((row) => row.id)).toEqual([legacyPartID]);
    expect(journal?.state.messages.map((row) => row.id)).toEqual([
      legacyMessageID,
      createMessageId("new-message"),
    ]);

    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
      const messages = await reopened.messages({ sessionID });
      expect(messages.map((message) => message.info.id)).toEqual([
        legacyMessageID,
        createMessageId("new-message"),
      ]);
      expect(messages[0]?.parts[0]).toMatchObject({ type: "text", text: "legacy text" });
      expect((await reopened.getSession(sessionID))?.title).toBe("Legacy title");
    } finally {
      reopened.close();
    }
  });

  it("writes nothing to journal when the SQLite projection fails or input is not serializable", async () => {
    const root = await createTempRoot("journal-rollback");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const store = await SqliteSessionStore.open({ dbPath });
    try {
      const sessionID = await createSession(store, root, "journal-rollback-session");
      const paths = getSessionJournalPaths(rootDir, sessionID);
      const before = await readFile(paths.journal, "utf8");

      const bad = messageInput(sessionID, "bad-bundle");
      const second = messageInput(sessionID, "bad-second");
      const invalidPart = {
        ...second.part,
        metadata: { invalid: 1n },
      } as unknown as typeof second.part;
      await expect(
        store.commitMessageBundle!({
          sessionID,
          messages: [
            { info: bad.info, parts: [bad.part] },
            { info: second.info, parts: [invalidPart] },
          ],
        }),
      ).rejects.toThrow(/BigInt/);
      expect(await store.messages({ sessionID })).toEqual([]);
      expect(await readFile(paths.journal, "utf8")).toBe(before);

      const triggerDb = new DatabaseSync(dbPath);
      triggerDb.exec(
        "CREATE TRIGGER fail_message_insert BEFORE INSERT ON message BEGIN SELECT RAISE(ABORT, 'injected'); END",
      );
      triggerDb.close();
      await expect(store.saveMessage(messageInput(sessionID, "trigger-fail").info)).rejects.toThrow(
        /injected/,
      );
      expect(await store.messages({ sessionID })).toEqual([]);
      expect(await readFile(paths.journal, "utf8")).toBe(before);
    } finally {
      store.close();
    }
  });

  it("deletes journal artifacts when a session is permanently purged", async () => {
    const root = await createTempRoot("journal-purge");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const store = await SqliteSessionStore.open({ dbPath });
    try {
      const sessionID = await createSession(store, root, "journal-purge-session");
      const item = messageInput(sessionID, "purged-message");
      await store.saveMessage(item.info);
      await store.savePart(item.part);
      const preview = await store.inspectSessionDeletion(sessionID);
      await store.beginSessionDeletion(sessionID, preview.revision, "op", []);
      await store.completeSessionDeletion(sessionID);
      const paths = getSessionJournalPaths(rootDir, sessionID);
      await expect(readFile(paths.snapshot, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(paths.journal, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(paths.meta, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      expect(await store.getSession(sessionID)).toBeNull();
    } finally {
      store.close();
    }
    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
      expect(await reopened.getSession(createSessionId("journal-purge-session"))).toBeNull();
    } finally {
      reopened.close();
    }
  });

  it("journals fork child state and replays it into every public query after a crash before commit", async () => {
    const root = await createTempRoot("journal-fork-recovery");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const parentId = createSessionId("fork-journal-parent");
    const childId = createSessionId("fork-journal-child");
    const childItem = messageInput(childId, "fork-child-message", 2_000, "fork body");
    const bundle: ForkCommitBundle = {
      child: {
        id: childId,
        parentID: parentId,
        projectID: createProjectId("fork-journal-project"),
        slug: "fork-journal-child",
        directory: root,
        title: "fork child",
        version: "0.1.0",
      },
      messages: [{ info: childItem.info, parts: [childItem.part] }],
      entries: [],
      commandFact: {
        parentSessionId: String(parentId),
        sourceCommandId: "fork-journal-command",
        ack: {
          commandId: "fork-journal-command",
          status: "accepted",
          revisionAtDecision: 1,
          result: { type: "forkAssistant", sessionId: childId },
        },
        metadata: {},
      },
    };

    {
      const store = await SqliteSessionStore.open({ dbPath });
      try {
        const parentId2 = await createSession(store, root, "fork-journal-parent");
        expect(parentId2).toBe(parentId);
        const parentItem = messageInput(parentId, "fork-parent-message", 1_000);
        await store.saveMessage(parentItem.info);
        await store.savePart(parentItem.part);
        await store.commitForkBundle!(bundle);
      } finally {
        store.close();
      }
    }

    const childJournal = createSessionJournal({ rootDir }).loadSessionState(childId);
    expect(childJournal?.state.session?.id).toBe(childId);
    expect(childJournal?.state.messages.map((row) => row.id)).toEqual([childItem.info.id]);
    expect(childJournal?.state.parts.map((row) => row.id)).toEqual([childItem.part.id]);
    const parentJournal = createSessionJournal({ rootDir }).loadSessionState(parentId);
    const rawBefore = new DatabaseSync(dbPath, { readOnly: true });
    const parentTimeBefore = (
      rawBefore.prepare("select time_updated from session where id = ?").get(parentId) as {
        time_updated: number;
      }
    ).time_updated;
    rawBefore.close();
    expect(parentJournal?.state.session?.time_updated).toBe(parentTimeBefore);

    // 模拟「journal 已提交、SQLite 事务未提交/ack 未推进」：删掉 child 的 SQLite 投影并回退 ack。
    const raw = new DatabaseSync(dbPath);
    raw.exec("pragma foreign_keys = on");
    raw.prepare("delete from session where id = ?").run(childId);
    raw.close();
    expect(projection(dbPath, childId)?.seq).toBe(1);
    rewindProjection(dbPath, childId);
    rewindProjection(dbPath, parentId, parentJournal!.entries.at(-2));

    for (let pass = 0; pass < 2; pass += 1) {
      const reopened = await SqliteSessionStore.open({ dbPath });
      try {
        expect((await reopened.getSession(childId))?.parentID).toBe(parentId);
        expect((await reopened.listSessions({ directory: root })).map((row) => row.id)).toEqual(
          expect.arrayContaining([parentId, childId]),
        );
        const messages = await reopened.messages({ sessionID: childId });
        expect(messages.map((message) => message.info.id)).toEqual([childItem.info.id]);
        expect(messages[0]?.parts.map((part) => part.id)).toEqual([childItem.part.id]);
        expect(messages[0]?.parts[0]).toMatchObject({ type: "text", text: "fork body" });
        const single = await reopened.messageWithParts({
          sessionID: childId,
          messageID: childItem.info.id,
        });
        expect(single?.info.id).toBe(childItem.info.id);
        expect(single?.parts[0]).toMatchObject({ type: "text", text: "fork body" });
      } finally {
        reopened.close();
      }
    }
    const recoveredJournal = createSessionJournal({ rootDir }).loadSessionState(childId);
    expect(projection(dbPath, childId)?.seq).toBe(recoveredJournal?.lastSeq);
    expect(recoveredJournal?.state.session?.id).toBe(childId);
    expect(recoveredJournal?.state.messages.map((row) => row.id)).toEqual([childItem.info.id]);
    expect(recoveredJournal?.state.parts.map((row) => row.id)).toEqual([childItem.part.id]);
  });

  it("rolls back appended journal entries when SQLite COMMIT fails for writes, promote, and fork", async () => {
    const root = await createTempRoot("journal-commit-failure");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const store = await SqliteSessionStore.open({ dbPath });
    const db = (store as unknown as { db: DatabaseSync }).db;
    const originalExec = db.exec.bind(db);
    let failNextCommit = false;
    db.exec = ((sql: string) => {
      if (failNextCommit && sql.trim().toLowerCase() === "commit") {
        failNextCommit = false;
        throw new Error("injected commit failure");
      }
      return originalExec(sql);
    }) as typeof db.exec;
    let sessionID: SessionId | undefined;
    try {
      sessionID = await createSession(store, root, "journal-commit-failure-session");
      const paths = getSessionJournalPaths(rootDir, sessionID);
      const journalBefore = await readFile(paths.journal, "utf8");

      failNextCommit = true;
      const message = messageInput(sessionID, "commit-fail-message", 2_000);
      await expect(store.saveMessage(message.info)).rejects.toThrow("injected commit failure");
      expect(await store.messages({ sessionID })).toEqual([]);
      expect(await readFile(paths.journal, "utf8")).toBe(journalBefore);
      const afterFailure = createSessionJournal({ rootDir }).loadSessionState(sessionID);
      expect(projection(dbPath, sessionID)?.seq).toBe(afterFailure?.lastSeq);
      expect(afterFailure?.state.messages).toEqual([]);

      await store.saveMessage(message.info);
      expect((await store.messages({ sessionID })).map((row) => row.info.id)).toEqual([
        message.info.id,
      ]);

      // promoteSessionInput 内部自己持有事务：commit 失败时同样撤销刚追加的 message/part 条目。
      await store.saveSessionInput({
        id: "commit-failure-input",
        sessionID,
        kind: "sendText",
        delivery: "queue",
        payload: { text: "queued" },
      });
      const beforePromote = await readFile(paths.journal, "utf8");
      failNextCommit = true;
      const promoted = messageInput(sessionID, "commit-fail-promoted", 3_000);
      await expect(
        store.promoteSessionInput({
          id: "commit-failure-input",
          sessionID,
          message: promoted.info,
          parts: [promoted.part],
        }),
      ).rejects.toThrow("injected commit failure");
      expect(await store.messages({ sessionID })).toHaveLength(1);
      expect(await store.getSessionInputById("commit-failure-input")).toMatchObject({
        status: "admitted",
      });
      expect(await readFile(paths.journal, "utf8")).toBe(beforePromote);

      // fork 事务有 parent touch + child 全量两条 journal 条目：commit 失败必须逆序全部撤销。
      const parentId = sessionID;
      const childId = createSessionId("commit-fail-fork-child");
      const childMessage = messageInput(childId, "commit-fail-fork-message", 4_000);
      const bundle: ForkCommitBundle = {
        child: {
          id: childId,
          parentID: parentId,
          projectID: createProjectId("fork-commit-failure"),
          slug: "commit-fail-fork-child",
          directory: root,
          title: "failed child",
          version: "0.1.0",
        },
        messages: [{ info: childMessage.info, parts: [childMessage.part] }],
        entries: [],
        commandFact: {
          parentSessionId: String(parentId),
          sourceCommandId: "commit-fail-fork-command",
          ack: {
            commandId: "commit-fail-fork-command",
            status: "accepted",
            revisionAtDecision: 1,
            result: { type: "forkAssistant", sessionId: childId },
          },
          metadata: {},
        },
      };
      const parentBefore = createSessionJournal({ rootDir }).loadSessionState(parentId);
      const parentJournalTextBefore = await readFile(paths.journal, "utf8");
      failNextCommit = true;
      await expect(store.commitForkBundle!(bundle)).rejects.toThrow("injected commit failure");
      expect(await store.getSession(childId)).toBeNull();
      expect(await store.messages({ sessionID: childId })).toEqual([]);
      expect(await readFile(paths.journal, "utf8")).toBe(parentJournalTextBefore);
      const parentAfterFailure = createSessionJournal({ rootDir }).loadSessionState(parentId);
      expect(parentAfterFailure?.lastSeq).toBe(parentBefore?.lastSeq);
      expect(parentAfterFailure?.state.session?.time_updated).toBe(
        parentBefore?.state.session?.time_updated,
      );
      const childAfterFailure = createSessionJournal({ rootDir }).loadSessionState(childId);
      expect(childAfterFailure?.lastSeq).toBe(0);
      expect(childAfterFailure?.state.session).toBeNull();

      await store.commitForkBundle!(bundle);
      expect((await store.messages({ sessionID: childId })).map((row) => row.info.id)).toEqual([
        childMessage.info.id,
      ]);
    } finally {
      db.exec = originalExec;
      store.close();
    }
    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
      expect((await reopened.listSessions({ directory: root })).map((row) => row.id)).toEqual(
        expect.arrayContaining([sessionID!, createSessionId("commit-fail-fork-child")]),
      );
      expect(
        (await reopened.messages({ sessionID: createSessionId("commit-fail-fork-child") })).map(
          (row) => row.info.id,
        ),
      ).toEqual([createMessageId("commit-fail-fork-message")]);
    } finally {
      reopened.close();
    }
  });

  it("keeps a connection usable after a planner AggregateError before any append", async () => {
    const root = await createTempRoot("journal-planner-error");
    const dbPath = join(root, "db.sqlite");
    const store = await SqliteSessionStore.open({ dbPath });
    try {
      const sessionID = await createSession(store, root, "planner");
      const failure = new AggregateError([new Error("bad plan")], "invalid fork");
      await expect(store.commitForkFromSource({ sessionID, build() { throw failure; } })).rejects.toBe(failure);
      expect(projection(dbPath, sessionID)?.seq).toBe(1);
      await store.updateSession({ id: sessionID, title: "continued" });
      expect(projection(dbPath, sessionID)?.seq).toBe(2);
    } finally {
      store.close();
    }
  });

  it("preserves the queue commit error and committed input after a lost response", async () => {
    const root = await createTempRoot("journal-queue-commit");
    const dbPath = join(root, "db.sqlite");
    const store = await SqliteSessionStore.open({ dbPath });
    const id = await createSession(store, root, "queue");
    const db = (store as unknown as { db: DatabaseSync }).db;
    const exec = db.exec.bind(db);
    const lost = new Error("queue response lost");
    try {
      await store.saveSessionInput({ sessionID: id, id: "input", kind: "sendText", delivery: "queue", payload: { text: "x" } });
      db.exec = (sql) => {
        exec(sql);
        if (sql.toLowerCase() === "commit") throw lost;
      };
      await expect(store.updateSessionInputs({ sessionID: id, updates: [{ id: "input", text: "edited" }] }))
        .rejects.toMatchObject({ cause: lost });
      expect(db.isOpen).toBe(false);
      expect(projection(dbPath, id)?.seq).toBe(3);
    } finally {
      db.exec = exec;
      store.close();
    }
    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
      expect((await reopened.getSessionInputById("input"))?.payload.text).toBe("edited");
      expect(projection(dbPath, id)?.seq).toBe(3);
    } finally {
      reopened.close();
    }
  });

  it.each([false, true])("isolates a lost COMMIT response without trimming the append (missing cursor: %s)", async (missing) => {
    const root = await createTempRoot("journal-commit-response");
    const dbPath = join(root, "db.sqlite");
    const store = await SqliteSessionStore.open({ dbPath });
    const id = await createSession(store, root, "lost-response");
    const db = (store as unknown as { db: DatabaseSync }).db;
    const exec = db.exec.bind(db);
    const paths = getSessionJournalPaths(join(root, "session-journal"), id);
    try {
      db.exec = (sql) => {
        exec(sql);
        if (sql.toLowerCase() !== "commit") return;
        // 水位突然缺失不等于回到提交前的水位，不能据此撤销已落盘的追加。
        if (missing) db.prepare(`delete from local_setting where ${projectionKey}`).run(id);
        throw new Error("response lost");
      };
      await expect(store.updateSession({ id, title: "committed" })).rejects.toThrow(/uncertain/i);
      db.exec = exec;
      expect(db.isOpen).toBe(false);
      const bytes = await readFile(paths.journal, "utf8");
      const entry = decodeJournalEntryLine(bytes.trimEnd().split("\n").at(-1)!);
      expect(entry?.seq).toBe(2);
      expect(projection(dbPath, id)).toEqual(missing ? null : { seq: 2, checksum: entry!.checksum });
      await expect(store.getSession(id)).rejects.toThrow();
      await expect(store.updateSession({ id, title: "stale connection" })).rejects.toThrow();
      expect(await readFile(paths.journal, "utf8")).toBe(bytes);
    } finally {
      db.exec = exec;
      store.close();
    }
    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
      expect((await reopened.getSession(id))?.title).toBe("committed");
      expect(projection(dbPath, id)?.seq).toBe(2);
      await reopened.updateSession({ id, title: "continued" });
      expect(projection(dbPath, id)?.seq).toBe(3);
    } finally {
      reopened.close();
    }
  });

  it("does not mistake a missing first watermark for proof the first commit rolled back", async () => {
    const root = await createTempRoot("journal-first-commit-response");
    const dbPath = join(root, "db.sqlite");
    const input = sessionInput(root, "first-response");
    const { id } = input;
    const store = await SqliteSessionStore.open({ dbPath });
    const db = (store as unknown as { db: DatabaseSync }).db;
    const exec = db.exec.bind(db);
    try {
      db.exec = (sql) => {
        exec(sql);
        if (sql.toLowerCase() !== "commit") return;
        db.prepare(`delete from local_setting where ${projectionKey}`).run(id);
        throw new Error("first response lost");
      };
      await expect(store.createSession(input)).rejects.toThrow(/uncertain/i);
      expect(db.isOpen).toBe(false);
      expect(createSessionJournal({ rootDir: join(root, "session-journal") }).loadSessionState(id)?.lastSeq).toBe(1);
      expect(projection(dbPath, id)).toBeNull();
    } finally {
      db.exec = exec;
      store.close();
    }
    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
      expect((await reopened.getSession(id))?.id).toBe(id);
      expect(projection(dbPath, id)?.seq).toBe(1);
    } finally {
      reopened.close();
    }
  });

  it("rebuilds a missing snapshot only from a complete creation log", async () => {
    const root = await createTempRoot("journal-full-log");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const store = await SqliteSessionStore.open({ dbPath });
    const id = await createSession(store, root, "complete-log");
    await store.saveMessage(messageInput(id, "kept").info);
    store.close();
    const paths = getSessionJournalPaths(rootDir, id);
    await rm(paths.snapshot);
    const restored = await SqliteSessionStore.open({ dbPath });
    try {
      expect((await restored.messages({ sessionID: id })).map((item) => item.info.id)).toEqual([createMessageId("kept")]);
      expect(createSessionJournal({ rootDir }).loadSessionState(id)?.snapshotSeq).toBe(2);
      await restored.updateSession({ id, title: "continued" });
    } finally {
      restored.close();
    }
    await rm(paths.snapshot);
    const suffix = await readFile(paths.journal);
    await expect(SqliteSessionStore.open({ dbPath })).rejects.toThrow(/journal/i);
    expect(await readFile(paths.journal)).toEqual(suffix);
    expect(projection(dbPath, id)?.seq).toBe(3);
  });

  it("refuses a stale prefix ending before the snapshot boundary", async () => {
    const root = await createTempRoot("journal-short-prefix");
    const dbPath = join(root, "db.sqlite");
    const store = await SqliteSessionStore.open({ dbPath, journal: { maxJournalEntries: 2 } });
    const id = await createSession(store, root, "prefix");
    const paths = getSessionJournalPaths(join(root, "session-journal"), id);
    const first = await readFile(paths.journal);
    await store.updateSession({ id, title: "second" });
    store.close();
    await writeFile(paths.journal, first);
    await expect(SqliteSessionStore.open({ dbPath })).rejects.toThrow(/boundary/i);
    expect(await readFile(paths.journal)).toEqual(first);
    expect(projection(dbPath, id)?.seq).toBe(2);
  });

  it("accepts a stale prefix after a second compaction", async () => {
    const root = await createTempRoot("journal-second-compaction-prefix");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    let replaceAttempts = 0;
    const warning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    const store = await SqliteSessionStore.open({
      dbPath,
      journal: {
        maxJournalEntries: 1,
        hooks: {
          beforeJournalReplace: () => {
            replaceAttempts += 1;
            if (replaceAttempts === 2) throw new Error("injected second compaction");
          },
        },
      },
    });
    let id: SessionId;
    try {
      id = await createSession(store, root, "second-compaction-prefix");
      await store.updateSession({ id, title: "second" });
      expectCompactionWarning(warning);
      expect(projection(dbPath, id)?.seq).toBe(2);
    } finally {
      warning.mockRestore();
      store.close();
    }

    expect(replaceAttempts).toBe(2);
    const paths = getSessionJournalPaths(rootDir, id);
    const lines = (await readFile(paths.journal, "utf8")).trimEnd().split("\n");
    expect(lines).toHaveLength(1);
    const boundary = decodeJournalEntryLine(lines[0]!);
    expect(boundary?.seq).toBe(2);
    const stale = createSessionJournal({ rootDir }).loadSessionState(id)!;
    expect(stale.snapshotSeq).toBe(2);
    expect(stale.snapshotEntryChecksum).toBe(boundary?.checksum);
    expect(stale.journalEntryCount).toBe(1);
    expect(stale.entries).toEqual([]);

    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
      expect((await reopened.getSession(id))?.title).toBe("second");
      expect(projection(dbPath, id)).toEqual({ seq: 2, checksum: boundary?.checksum });
      // 修复原因（2026-12-27）：旧前缀存在不等于还有一笔要回放；下一笔必须紧跟快照边界且与 SQL 同摘要。
      await reopened.updateSession({ id, title: "third" });
      const continued = createSessionJournal({ rootDir }).loadSessionState(id)!;
      expect(continued.entries.map(({ seq }) => seq)).toEqual([3]);
      expect(continued.state.session?.title).toBe("third");
      expect(projection(dbPath, id)).toEqual({ seq: 3, checksum: continued.entries[0]?.checksum });
    } finally {
      reopened.close();
    }
  });

  it("replays ownership transfers in batch order rather than directory order", async () => {
    const root = await createTempRoot("journal-batch-order");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const store = await SqliteSessionStore.open({ dbPath });
    const a = await createSession(store, root, "batch-a");
    const b = await createSession(store, root, "batch-b");
    const c = await createSession(store, root, "batch-c");
    const entryID = "moving";
    await store.saveSessionEntry({ id: entryID, sessionID: a, type: "move", time: { created: 1, updated: 1 }, data: {} });
    store.close();
    const journal = createSessionJournal({ rootDir });
    const row = journal.loadSessionState(a)!.state.sessionEntries[0]!;
    for (const [previous, next] of [[a, b], [b, c]] as const) {
      journal.appendEntry(next, [{ kind: "session_entry.put", row: { ...row, session_id: next } }],
        1, { id: next, index: 0, size: 2 });
      journal.appendEntry(previous, [{ kind: "session_entry.remove", entryID }],
        1, { id: next, index: 1, size: 2 });
    }
    vi.spyOn(journal, "sessionIds").mockReturnValue([c, b, a]);
    const db = new DatabaseSync(dbPath);
    try {
      expect(recoverSessionJournal(db, journal).replayedEntries).toBe(4);
      expect(db.prepare("select session_id from session_entry where id=?").get(entryID)?.session_id).toBe(c);
      expect(recoverSessionJournal(db, journal).replayedEntries).toBe(0);
    } finally {
      db.close();
    }
  });

  it("rolls back projection and journal together when staging the SQL watermark fails", async () => {
    const root = await createTempRoot("journal-watermark-failure");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const store = await SqliteSessionStore.open({ dbPath });
    const sessionID = await createSession(store, root, "watermark-session");
    const paths = getSessionJournalPaths(rootDir, sessionID);
    const message = messageInput(sessionID, "watermark-message");
    try {
      const db = (store as unknown as { db: DatabaseSync }).db;
      const before = await readFile(paths.journal, "utf8");
      const previous = projection(dbPath, sessionID);
      db.exec(`create temp trigger reject_position before update on local_setting
        when new.namespace='session-journal' begin select raise(abort,'watermark failed'); end`);
      await expect(store.saveMessage(message.info)).rejects.toThrow(/watermark failed/);
      expect(projection(dbPath, sessionID)).toEqual(previous);
      expect(await store.messages({ sessionID })).toEqual([]);
      expect(await readFile(paths.journal, "utf8")).toBe(before);
      db.exec("drop trigger reject_position");
      db.exec(`create temp trigger stale_position after update on local_setting
        when new.namespace='session-journal' and new.value<>old.value
        and json_extract(new.value,'$.seq') > json_extract(old.value,'$.seq')
        begin update local_setting set value=old.value where scope=new.scope and scope_id=new.scope_id
          and namespace=new.namespace and key=new.key; end`);
      await expect(store.saveMessage(message.info)).rejects.toThrow(/watermark/i);
      expect(projection(dbPath, sessionID)).toEqual(previous);
      expect(await store.messages({ sessionID })).toEqual([]);
      expect(await readFile(paths.journal, "utf8")).toBe(before);
      db.exec("drop trigger stale_position");
      await store.saveMessage(message.info);
      expect(projection(dbPath, sessionID)?.seq).toBe(2);
      expect(store.debugCounts().localSettings).toBe(0);
      await expect(readFile(paths.meta)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      store.close();
    }

    // 伪造领先的旧文件不能吞掉真正待投影的尾部。
    await writeFile(paths.meta, JSON.stringify({ version: 1, sessionId: sessionID, ackedSeq: 91, snapshotSeq: 91 }));
    createSessionJournal({ rootDir }).appendEntry(sessionID, [
      { kind: "message.remove", messageID: message.info.id },
    ]);
    for (let pass = 0; pass < 2; pass++) {
      const reopened = await SqliteSessionStore.open({ dbPath });
      try {
        expect(await reopened.messages({ sessionID })).toEqual([]);
        expect(projection(dbPath, sessionID)?.seq).toBe(3);
      } finally {
        reopened.close();
      }
    }
  });

  it("journals maintenance session updates and session_entry touch side effects without creating duplicate rows", async () => {
    const root = await createTempRoot("journal-maintenance");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const workspaceID = "remote:wsl:Debian:dev:/home/dev/project" as WorkspaceId;
    const store = await SqliteSessionStore.open({ dbPath });
    const sessionID = createSessionId("journal-maintenance-session");
    const claimID = createSessionId("journal-maintenance-claim");
    let repairSeq = 0;
    try {
      await store.createSession({
        id: sessionID,
        projectID: createProjectId("journal-maintenance"),
        workspaceID,
        slug: "journal-maintenance-session",
        directory: workspaceID,
        path: workspaceID,
        title: "维护会话",
        permission: { mode: "build" },
        version: "3.4.2",
        time: { created: 1, updated: 2 },
      });
      await expect(
        store.repairRemoteSessionPaths!({
          sessionID,
          workspaceID,
          expectedDirectory: workspaceID,
          expectedPath: workspaceID,
          directory: "/home/dev/project",
          path: "/home/dev/project",
          timeUpdated: 2,
        }),
      ).resolves.toBe(true);
      const afterRepair = createSessionJournal({ rootDir }).loadSessionState(sessionID);
      expect(afterRepair?.state.session).toMatchObject({
        directory: "/home/dev/project",
        path: "/home/dev/project",
        project_id: createProjectId("journal-maintenance"),
      });
      repairSeq = afterRepair!.lastSeq;

      await expect(
        store.repairRemoteSessionPaths!({
          sessionID,
          workspaceID,
          expectedDirectory: workspaceID,
          expectedPath: workspaceID,
          directory: "/home/dev/project",
          path: "/home/dev/project",
          timeUpdated: 2,
        }),
      ).resolves.toBe(false);
      expect(createSessionJournal({ rootDir }).loadSessionState(sessionID)?.lastSeq).toBe(repairSeq);

      await store.saveSessionEntry({
        id: "maintenance-touch-entry",
        sessionID,
        type: "test/maintenance",
        time: { created: 1, updated: 5_000 },
        data: { ok: true },
      });
      const dbTimeAfterEntry = (await store.getSession(sessionID))?.time.updated;
      expect(dbTimeAfterEntry).toBe(5_000);
      const afterEntry = createSessionJournal({ rootDir }).loadSessionState(sessionID);
      expect(afterEntry?.lastSeq).toBeGreaterThan(repairSeq);
      expect(afterEntry?.state.session?.time_updated).toBe(dbTimeAfterEntry);
      const entrySeq = afterEntry!.lastSeq;

      await store.saveSessionEntry({
        id: "maintenance-no-touch-entry",
        sessionID,
        type: "test/maintenance",
        time: { created: 1, updated: 9_999 },
        data: { ok: true },
        touchSession: false,
      });
      const afterNoTouchEntry = createSessionJournal({ rootDir }).loadSessionState(sessionID);
      // session_entry 本身已入 journal：即使 touchSession=false 也追加整行 put，但不推进 session.touch。
      expect(afterNoTouchEntry?.lastSeq).toBe(entrySeq + 1);
      expect(afterNoTouchEntry?.state.session?.time_updated).toBe(dbTimeAfterEntry);
      expect(afterNoTouchEntry?.state.sessionEntries.map((row) => row.id)).toEqual(
        expect.arrayContaining(["maintenance-touch-entry", "maintenance-no-touch-entry"]),
      );

      await store.createSession({
        id: claimID,
        projectID: createProjectId("journal-maintenance-claim"),
        slug: "journal-maintenance-claim",
        directory: root,
        title: "待认领",
        version: "3.3.6",
        time: { created: 1, updated: 2 },
      });
      await expect(
        store.claimLegacySessionWorkspace!({
          sessionIDs: [claimID],
          directory: root,
          workspaceID,
        }),
      ).resolves.toBe(1);
      expect(createSessionJournal({ rootDir }).loadSessionState(claimID)?.state.session?.workspace_id).toBe(
        workspaceID,
      );
      const claimSeq = createSessionJournal({ rootDir }).loadSessionState(claimID)!.lastSeq;
      await expect(
        store.claimLegacySessionWorkspace!({
          sessionIDs: [claimID],
          directory: root,
          workspaceID,
        }),
      ).resolves.toBe(0);
      expect(createSessionJournal({ rootDir }).loadSessionState(claimID)?.lastSeq).toBe(claimSeq);
    } finally {
      store.close();
    }

    // 模拟崩溃前滚：SQLite 回到旧值、ack 回退；恢复必须把维修后的 session 投影写回且不产生半状态。
    const raw = new DatabaseSync(dbPath);
    raw
      .prepare("update session set directory = ?, path = ?, time_updated = ? where id = ?")
      .run(workspaceID, workspaceID, 2, sessionID);
    raw.close();
    const entries = createSessionJournal({ rootDir }).loadSessionState(sessionID)!.entries;
    rewindProjection(dbPath, sessionID, entries.find((entry) => entry.seq === repairSeq - 1));
    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
      expect(await reopened.getSession(sessionID)).toMatchObject({
        directory: "/home/dev/project",
        path: "/home/dev/project",
        time: { created: 1, updated: 5_000 },
      });
      expect((await reopened.messages({ sessionID }))).toEqual([]);
    } finally {
      reopened.close();
    }
    const recovered = createSessionJournal({ rootDir }).loadSessionState(sessionID);
    expect(projection(dbPath, sessionID)?.seq).toBe(recovered?.lastSeq);
    expect(recovered?.state.session).toMatchObject({
      directory: "/home/dev/project",
      path: "/home/dev/project",
      time_updated: 5_000,
    });
  });

  it("journals session-owned tables and replays entries, inputs, todos, target, and usage after a crash", async () => {
    const root = await createTempRoot("journal-owned-tables");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const sessionID = createSessionId("journal-owned-tables-session");
    const entryID = "journal-owned-entry";
    const promotedInputID = "journal-owned-input-promoted";
    const settledInputID = "journal-owned-input-settled";
    const modelUsageID = "journal-owned-model";
    const toolUsageID = "journal-owned-tool";
    const turnUsageID = createTurnId("journal-owned-turn");

    {
      const store = await SqliteSessionStore.open({ dbPath });
      try {
        await store.createSession({
          id: sessionID,
          projectID: createProjectId("journal-owned-tables-project"),
          slug: "journal-owned-tables-session",
          directory: root,
          title: "owned tables",
          version: "0.1.0",
        });
        await store.saveSessionEntry({
          id: entryID,
          sessionID,
          type: "test/owned",
          time: { created: 10, updated: 20 },
          data: { ok: true },
        });
        await store.saveSessionInput!({
          id: promotedInputID,
          sessionID,
          kind: "sendText",
          delivery: "queue",
          payload: { text: "first" },
        });
        await store.updateSessionInputs!({
          sessionID,
          updates: [{ id: promotedInputID, text: "first-edited" }],
        });
        await store.markSessionInputPromoted!({
          id: promotedInputID,
          sessionID,
          promotedMessageID: createMessageId("journal-owned-promoted-message"),
        });
        await store.saveSessionInput!({
          id: settledInputID,
          sessionID,
          kind: "sendText",
          delivery: "guide",
          payload: { text: "second" },
        });
        await store.settleSessionInput!({
          id: settledInputID,
          sessionID,
          status: "failed",
          reason: "test",
        });
        await store.updateTodos({
          sessionID,
          todos: [
            { content: "first todo", status: "pending", priority: "high" },
            { content: "second todo", status: "completed", priority: "low" },
          ],
        });
        await store.updateTodos({
          sessionID,
          todos: [{ content: "final todo", status: "in_progress", priority: "medium" }],
        });
        await store.setTarget({ sessionID, objective: "Ship table journal" });
        await store.updateTargetStatus({ sessionID, status: "paused" });
        await store.recordModelUsage({
          id: modelUsageID,
          logicalRequestId: "journal-owned-logical",
          modelId: "test-model",
          providerId: "test-provider",
          querySource: "main_turn",
          sessionID,
          startedAt: 1_000,
          status: "completed",
        });
        await store.upsertTurnUsage({
          sessionID,
          turnID: turnUsageID,
          startedAt: 1_000,
          status: "completed",
        });
        await store.upsertToolUsage({
          id: toolUsageID,
          sessionID,
          startedAt: 1_000,
          status: "completed",
          toolCallID: createToolCallId("journal-owned-call"),
          toolName: "Read",
        });
      } finally {
        store.close();
      }
    }

    const journal = createSessionJournal({ rootDir }).loadSessionState(sessionID);
    expect(journal?.state.sessionEntries.map((row) => row.id)).toEqual([entryID]);
    expect(journal?.state.sessionInputs.map((row) => [row.id, row.status])).toEqual([
      [promotedInputID, "promoted"],
      [settledInputID, "failed"],
    ]);
    expect(journal?.state.todos.map((row) => row.content)).toEqual(["final todo"]);
    expect(journal?.state.sessionTarget?.status).toBe("paused");
    expect(journal?.state.modelUsages.map((row) => row.id)).toEqual([modelUsageID]);
    expect(journal?.state.toolUsages.map((row) => row.id)).toEqual([toolUsageID]);
    expect(journal?.state.turnUsages.map((row) => row.turn_id)).toEqual([turnUsageID]);
    const opKinds = new Set(journal?.entries.flatMap((entry) => entry.ops.map((op) => op.kind)));
    for (const kind of [
      "session_entry.put",
      "session_input.put",
      "todo.replace",
      "session_target.put",
      "model_usage.put",
      "tool_usage.put",
      "turn_usage.put",
    ]) {
      expect(opKinds.has(kind)).toBe(true);
    }

    // 模拟「journal 已提交、SQLite 投影回滚/客户端崩溃」：删掉 session 投影（级联全部会话自有表）并回退 ack。
    const raw = new DatabaseSync(dbPath);
    raw.exec("pragma foreign_keys = on");
    raw.prepare("delete from session where id = ?").run(sessionID);
    raw.close();
    rewindProjection(dbPath, sessionID);

    for (let pass = 0; pass < 2; pass += 1) {
      const reopened = await SqliteSessionStore.open({ dbPath });
      try {
        expect((await reopened.getSession(sessionID))?.id).toBe(sessionID);
        expect((await reopened.sessionEntries({ sessionID })).map((row) => row.id)).toEqual([
          entryID,
        ]);
        const inputs = await reopened.listSessionInputs!({ sessionID });
        expect(inputs.map((row) => [row.id, row.status])).toEqual([
          [promotedInputID, "promoted"],
          [settledInputID, "failed"],
        ]);
        expect(inputs[0]?.payload.text).toBe("first-edited");
        expect(inputs[1]?.statusReason).toBe("test");
        expect(await reopened.readTodos({ sessionID })).toEqual([
          { content: "final todo", status: "in_progress", priority: "medium" },
        ]);
        expect((await reopened.readTarget({ sessionID }))?.status).toBe("paused");
        expect(reopened.debugCounts(sessionID)).toMatchObject({
          sessionEntries: 1,
          modelUsage: 1,
          toolUsage: 1,
          turnUsage: 1,
          targets: 1,
          todos: 1,
        });
      } finally {
        reopened.close();
      }
    }
  });

  it("replays remove ops and empty todo replace for migrated tables idempotently", async () => {
    const root = await createTempRoot("journal-owned-removes");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const sessionID = createSessionId("journal-owned-removes-session");
    const entryID = "journal-remove-entry";
    const inputID = "journal-remove-input";
    const modelUsageID = "journal-remove-model";
    const toolUsageID = "journal-remove-tool";
    const turnUsageID = createTurnId("journal-remove-turn");

    {
      const store = await SqliteSessionStore.open({ dbPath });
      try {
        await store.createSession({
          id: sessionID,
          projectID: createProjectId("journal-owned-removes-project"),
          slug: "journal-owned-removes-session",
          directory: root,
          title: "removes",
          version: "0.1.0",
        });
        await store.saveSessionEntry({
          id: entryID,
          sessionID,
          type: "test/remove",
          time: { created: 1, updated: 2 },
          data: { remove: true },
        });
        await store.saveSessionInput!({
          id: inputID,
          sessionID,
          kind: "sendText",
          delivery: "queue",
          payload: { text: "remove me" },
        });
        await store.updateTodos({
          sessionID,
          todos: [{ content: "remove todo", status: "pending", priority: "low" }],
        });
        await store.setTarget({ sessionID, objective: "Remove target" });
        await store.recordModelUsage({
          id: modelUsageID,
          logicalRequestId: "journal-remove-logical",
          modelId: "test-model",
          providerId: "test-provider",
          querySource: "main_turn",
          sessionID,
          startedAt: 1_000,
          status: "completed",
        });
        await store.upsertToolUsage({
          id: toolUsageID,
          sessionID,
          startedAt: 1_000,
          status: "completed",
          toolCallID: createToolCallId("journal-remove-call"),
          toolName: "Read",
        });
        await store.upsertTurnUsage({
          sessionID,
          turnID: turnUsageID,
          startedAt: 1_000,
          status: "completed",
        });
      } finally {
        store.close();
      }
    }

    createSessionJournal({ rootDir }).appendEntry(sessionID, [
      { kind: "session_entry.remove", entryID },
      { kind: "session_input.remove", inputID },
      { kind: "todo.replace", rows: [] },
      { kind: "session_target.remove" },
      { kind: "model_usage.remove", usageID: modelUsageID },
      { kind: "tool_usage.remove", usageID: toolUsageID },
      { kind: "turn_usage.remove", turnID: turnUsageID },
    ]);
    const raw = new DatabaseSync(dbPath);
    raw.exec("pragma foreign_keys = on");
    raw.prepare("delete from session where id = ?").run(sessionID);
    raw.close();
    rewindProjection(dbPath, sessionID);

    for (let pass = 0; pass < 2; pass += 1) {
      const reopened = await SqliteSessionStore.open({ dbPath });
      try {
        expect((await reopened.getSession(sessionID))?.id).toBe(sessionID);
        expect(await reopened.sessionEntries({ sessionID })).toEqual([]);
        expect(await reopened.listSessionInputs!({ sessionID })).toEqual([]);
        expect(await reopened.readTodos({ sessionID })).toEqual([]);
        expect(await reopened.readTarget({ sessionID })).toBeNull();
        expect(reopened.debugCounts(sessionID)).toMatchObject({
          sessionEntries: 0,
          modelUsage: 0,
          toolUsage: 0,
          turnUsage: 0,
          targets: 0,
          todos: 0,
        });
      } finally {
        reopened.close();
      }
    }
  });

  it.each([
    ["session_entry", "sessionEntries"], ["model_usage", "modelUsages"], ["tool_usage", "toolUsages"],
  ] as const)("captures the SQL-only %s owner before rebind and recovers both sides after rollback failure", async (table, collection) => {
    const root = await createTempRoot("journal-first-transfer");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const previous = createSessionId("original");
    const id = "transferred";
    const seed = new DatabaseSync(dbPath);
    try {
      await prepareSessionDatabase(seed, dbPath);
      seed.prepare(`insert into session (id, project_id, slug, directory, title, version, time_created, time_updated)
        values (?, 'project', 'original', ?, 'original', '1', 1, 1)`).run(previous, root);
      if (table === "session_entry") {
        seed.prepare(`insert into session_entry (id, session_id, type, time_created, time_updated, data)
          values (?, ?, 'test/transfer', 1, 1, '{}')`).run(id, previous);
      } else if (table === "model_usage") {
        seed.prepare(`insert into model_usage (id, session_id, logical_request_id, query_source, provider_id, model_id, status, started_at)
          values (?, ?, 'request', 'main_turn', 'provider', 'model', 'completed', 1)`).run(id, previous);
      } else {
        seed.prepare(`insert into tool_usage (id, session_id, tool_call_id, tool_name, status, started_at)
          values (?, ?, 'call', 'Read', 'completed', 1)`).run(id, previous);
      }
    } finally {
      seed.close();
    }
    const store = await SqliteSessionStore.open({ dbPath });
    const next = await createSession(store, root, "new-owner");
    const db = (store as unknown as { db: DatabaseSync }).db;
    const exec = db.exec.bind(db);
    const move = () => {
      if (table === "session_entry") return store.saveSessionEntry({
        id, sessionID: next, type: "test/transfer", time: { created: 1, updated: 2 }, data: { moved: true },
      });
      if (table === "model_usage") return store.recordModelUsage({
        id, sessionID: next, logicalRequestId: "request", querySource: "main_turn", providerId: "provider",
        modelId: "model", status: "completed", startedAt: 2,
      });
      return store.upsertToolUsage({
        id, sessionID: next, toolCallID: createToolCallId("call"), toolName: "Read", status: "completed", startedAt: 2,
      });
    };
    try {
      expect(createSessionJournal({ rootDir }).hasSession(previous)).toBe(false);
      db.exec = (sql) => {
        if (/^(commit|rollback)$/i.test(sql.trim())) throw new Error("transaction response unavailable");
        exec(sql);
      };
      await expect(move()).rejects.toThrow(/uncertain/i);
      expect(db.isOpen).toBe(false);
      expect(projection(dbPath, previous)).toBeNull();
      expect(projection(dbPath, next)?.seq).toBe(1);
    } finally {
      db.exec = exec;
      store.close();
    }
    const journal = createSessionJournal({ rootDir });
    const from = journal.loadSessionState(previous)!;
    const to = journal.loadSessionState(next)!;
    expect(from.snapshotSeq).toBe(0);
    expect(from.snapshotState[collection]).toMatchObject([{ id, session_id: previous }]);
    expect(from.state[collection]).toEqual([]);
    expect(to.state[collection]).toMatchObject([{ id, session_id: next }]);
    const put = to.entries.at(-1)!;
    expect(put.batch).toMatchObject({ index: 0, size: 2 });
    expect(from.entries).toMatchObject([{
      seq: 1, batch: { id: put.batch!.id, index: 1, size: 2 }, ops: [{ kind: `${table}.remove` }],
    }]);
    for (let pass = 0; pass < 2; pass++) {
      const reopened = await SqliteSessionStore.open({ dbPath });
      try {
        const observer = (reopened as unknown as { db: DatabaseSync }).db;
        expect(observer.prepare(`select session_id from ${table} where id=?`).get(id)?.session_id).toBe(next);
        expect(projection(dbPath, previous)).toEqual({ seq: 1, checksum: from.entries[0]!.checksum });
        expect(projection(dbPath, next)).toEqual({ seq: 2, checksum: put.checksum });
      } finally {
        reopened.close();
      }
    }
  });

  it("rebinds session_entry to the new session and removes the stale fact from the old journal", async () => {
    const root = await createTempRoot("journal-entry-rebind");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const firstSessionID = createSessionId("journal-rebind-first");
    const secondSessionID = createSessionId("journal-rebind-second");
    const entryID = "journal-rebind-entry";

    {
      const store = await SqliteSessionStore.open({ dbPath });
      try {
        await store.createSession({
          id: firstSessionID,
          projectID: createProjectId("journal-rebind-project"),
          slug: "journal-rebind-first",
          directory: root,
          title: "first",
          version: "0.1.0",
        });
        await store.createSession({
          id: secondSessionID,
          projectID: createProjectId("journal-rebind-project"),
          slug: "journal-rebind-second",
          directory: root,
          title: "second",
          version: "0.1.0",
        });
        await store.saveSessionEntry({
          id: entryID,
          sessionID: firstSessionID,
          type: "test/rebind",
          time: { created: 1, updated: 2 },
          data: { owner: "first" },
        });
        await store.saveSessionEntry({
          id: entryID,
          sessionID: secondSessionID,
          type: "test/rebind",
          time: { created: 1, updated: 3 },
          data: { owner: "second" },
        });
      } finally {
        store.close();
      }
    }

    const journal = createSessionJournal({ rootDir });
    expect(journal.loadSessionState(firstSessionID)?.state.sessionEntries).toEqual([]);
    expect(journal.loadSessionState(secondSessionID)?.state.sessionEntries).toEqual([
      expect.objectContaining({ id: entryID, session_id: secondSessionID }),
    ]);
    const firstOps = journal
      .loadSessionState(firstSessionID)!
      .entries.flatMap((entry) => entry.ops.map((op) => op.kind));
    expect(firstOps).toEqual([
      "session.put",
      "session_entry.put",
      "session_entry.remove",
    ]);

    const firstPosition = projection(dbPath, firstSessionID);
    const secondPosition = projection(dbPath, secondSessionID);
    // 水位丢失或回退，但整批已经物化：不得重放历史 put，尤其不能先把 entry 改回原 owner。
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("create temp trigger no_rebind before update on session_entry begin select raise(abort,'duplicate transfer'); end");
      for (const missing of [false, true]) {
        for (const id of [firstSessionID, secondSessionID]) {
          rewindProjection(dbPath, id, missing ? undefined : journal.loadSessionState(id)!.entries.at(-2));
        }
        expect(recoverSessionJournal(db, journal).replayedEntries).toBe(0);
        expect(projection(dbPath, firstSessionID)).toEqual(firstPosition);
        expect(projection(dbPath, secondSessionID)).toEqual(secondPosition);
      }
    } finally {
      db.close();
    }

    for (let pass = 0; pass < 2; pass += 1) {
      const reopened = await SqliteSessionStore.open({ dbPath });
      try {
        expect(await reopened.sessionEntries({ sessionID: firstSessionID })).toEqual([]);
        expect(
          (await reopened.sessionEntries({ sessionID: secondSessionID })).map((row) => row.id),
        ).toEqual([entryID]);
      } finally {
        reopened.close();
      }
    }
  });

  it("journals maintenance writes on a legacy SQLite session before any journal exists", async () => {
    const root = await createTempRoot("journal-legacy-maintenance");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const sessionID = createSessionId("legacy-maintenance");
    const workspaceID = "remote:wsl:Debian:legacy:/home/dev/project" as WorkspaceId;
    const raw = new DatabaseSync(dbPath);
    try {
      await prepareSessionDatabase(raw, dbPath);
      raw.prepare(
        `insert into session (
          id, project_id, workspace_id, slug, directory, path, title, version,
          time_created, time_updated
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        sessionID,
        "legacy-maintenance-project",
        workspaceID,
        "legacy-maintenance",
        workspaceID,
        workspaceID,
        "Legacy maintenance",
        "0.1.0",
        1,
        2,
      );
    } finally {
      raw.close();
    }

    const store = await SqliteSessionStore.open({ dbPath });
    try {
      await expect(
        store.repairRemoteSessionPaths!({
          sessionID,
          workspaceID,
          expectedDirectory: workspaceID,
          expectedPath: workspaceID,
          directory: "/home/dev/project",
          path: "/home/dev/project",
          timeUpdated: 3,
        }),
      ).resolves.toBe(true);
    } finally {
      store.close();
    }

    const loaded = createSessionJournal({ rootDir }).loadSessionState(sessionID);
    expect(loaded?.snapshotSeq).toBe(0);
    expect(loaded?.snapshotState.session?.directory).toBe(workspaceID);
    expect(loaded?.state.session).toMatchObject({
      directory: "/home/dev/project",
      path: "/home/dev/project",
    });
    expect(loaded?.entries).toHaveLength(1);
  });

  it("captures session-owned tables in the lazy baseline snapshot for existing SQLite sessions", async () => {
    const root = await createTempRoot("journal-owned-baseline");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const sessionID = await (async () => {
      const store = await SqliteSessionStore.open({ dbPath });
      try {
        const id = await createSession(store, root, "journal-owned-baseline-session");
        await store.saveSessionEntry({
          id: "baseline-entry",
          sessionID: id,
          type: "test/baseline",
          time: { created: 1, updated: 2 },
          data: { baseline: true },
        });
        await store.saveSessionInput!({
          id: "baseline-input",
          sessionID: id,
          kind: "sendText",
          delivery: "queue",
          payload: { text: "baseline" },
        });
        await store.updateTodos({
          sessionID: id,
          todos: [{ content: "baseline todo", status: "pending", priority: "high" }],
        });
        await store.setTarget({ sessionID: id, objective: "Baseline target" });
        await store.recordModelUsage({
          id: "baseline-model",
          logicalRequestId: "baseline-logical",
          modelId: "test-model",
          providerId: "test-provider",
          querySource: "main_turn",
          sessionID: id,
          startedAt: 1_000,
          status: "completed",
        });
        return id;
      } finally {
        store.close();
      }
    })();
    await rm(rootDir, { recursive: true, force: true });
    await expect(SqliteSessionStore.open({ dbPath })).rejects.toThrow(/missing.*journal/i);
    // 仅 SQLite 行、从未启用 journal 的合法独立版库没有水位。
    rewindProjection(dbPath, sessionID);

    const store = await SqliteSessionStore.open({ dbPath });
    try {
      await store.updateSession({ id: sessionID, title: "after-legacy" });
    } finally {
      store.close();
    }

    const journal = createSessionJournal({ rootDir }).loadSessionState(sessionID);
    expect(journal?.snapshotSeq).toBe(0);
    expect(journal?.snapshotState.sessionEntries.map((row) => row.id)).toEqual(["baseline-entry"]);
    expect(journal?.snapshotState.sessionInputs.map((row) => row.id)).toEqual(["baseline-input"]);
    expect(journal?.snapshotState.todos.map((row) => row.content)).toEqual(["baseline todo"]);
    expect(journal?.snapshotState.sessionTarget?.objective).toBe("Baseline target");
    expect(journal?.snapshotState.modelUsages.map((row) => row.id)).toEqual(["baseline-model"]);
  });

  it("reads legacy v1 snapshots that predate migrated table collections", async () => {
    const root = await createTempRoot("journal-legacy-snapshot");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const sessionID = createSessionId("legacy-snapshot-session");
    const legacyMessageID = createMessageId("legacy-snapshot-message");
    const legacyPartID = createPartId("legacy-snapshot-part");
    const db = new DatabaseSync(dbPath);
    let state: {
      session: Record<string, unknown>;
      messages: Record<string, unknown>[];
      parts: Record<string, unknown>[];
    };
    try {
      await prepareSessionDatabase(db, dbPath);
      db.prepare(
        `insert into session (
          id, project_id, slug, directory, title, version, time_created, time_updated
        ) values (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(sessionID, "legacy-project", "legacy", root, "Legacy", "0.1.0", 10, 20);
      db.prepare(
        `insert into message (id, session_id, time_created, time_updated, data)
         values (?, ?, ?, ?, ?)`,
      ).run(
        legacyMessageID,
        sessionID,
        10,
        10,
        JSON.stringify({ role: "user", time: { created: 10 }, agent: "zcode-agent" }),
      );
      db.prepare(
        `insert into part (id, message_id, session_id, time_created, time_updated, data)
         values (?, ?, ?, ?, ?, ?)`,
      ).run(
        legacyPartID,
        legacyMessageID,
        sessionID,
        10,
        10,
        JSON.stringify({ type: "text", text: "legacy", time: { start: 10, end: 10 } }),
      );
      state = {
        session: { ...(db.prepare("select * from session where id = ?").get(sessionID) as object) } as Record<
          string,
          unknown
        >,
        messages: [
          { ...(db.prepare("select * from message where session_id = ?").get(sessionID) as object) } as Record<
            string,
            unknown
          >,
        ],
        parts: [
          { ...(db.prepare("select * from part where session_id = ?").get(sessionID) as object) } as Record<
            string,
            unknown
          >,
        ],
      };
    } finally {
      db.close();
    }
    const paths = getSessionJournalPaths(rootDir, sessionID);
    await mkdir(rootDir, { recursive: true });
    const record = { version: 1, sessionId: sessionID, seq: 0, time: 100, state };
    await writeFile(
      paths.snapshot,
      `${JSON.stringify({ ...record, checksum: checksumOf(record) }, null, 2)}\n`,
      "utf8",
    );

    const store = await SqliteSessionStore.open({ dbPath });
    try {
      await store.updateSession({ id: sessionID, title: "legacy-updated" });
    } finally {
      store.close();
    }

    const loaded = createSessionJournal({ rootDir }).loadSessionState(sessionID);
    expect(loaded?.entries.map((entry) => entry.seq)).toEqual([1]);
    expect(loaded?.state.session?.title).toBe("legacy-updated");
    expect(loaded?.state.messages.map((row) => row.id)).toEqual([legacyMessageID]);
    expect(loaded?.state.sessionEntries).toEqual([]);
    expect(loaded?.state.sessionInputs).toEqual([]);
    expect(loaded?.state.todos).toEqual([]);
    expect(loaded?.state.sessionTarget).toBeNull();
  });

  it("journals fork child entries, initial input, goal, and parent command fact", async () => {
    const root = await createTempRoot("journal-fork-owned");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const parentId = createSessionId("journal-fork-owned-parent");
    const childId = createSessionId("journal-fork-owned-child");
    const commandId = "journal-fork-owned-command";
    const entryId = "journal-fork-owned-entry";
    const inputId = "journal-fork-owned-input";
    const childItem = messageInput(childId, "journal-fork-owned-message", 2_000, "fork body");
    const bundle: ForkCommitBundle = {
      child: {
        id: childId,
        parentID: parentId,
        projectID: createProjectId("journal-fork-owned-project"),
        slug: "journal-fork-owned-child",
        directory: root,
        title: "fork child",
        version: "0.1.0",
      },
      messages: [{ info: childItem.info, parts: [childItem.part] }],
      goal: {
        source: {
          sessionID: childId,
          targetID: "journal-fork-owned-target",
          objective: "fork goal",
          summaryTitle: null,
          status: "active",
          tokenBudget: null,
          tokensUsed: 0,
          timeUsedSeconds: 0,
          time: { created: 1, updated: 2 },
        },
        status: "active",
      },
      entries: [
        {
          id: entryId,
          sessionID: childId,
          type: "test/fork-entry",
          time: { created: 1, updated: 2 },
          data: { fork: true },
        },
      ],
      initialInput: {
        id: inputId,
        sessionID: childId,
        kind: "sendText",
        delivery: "startNow",
        payload: { text: "fork input" },
      },
      commandFact: {
        parentSessionId: String(parentId),
        sourceCommandId: commandId,
        ack: {
          commandId,
          status: "accepted",
          revisionAtDecision: 1,
          result: { type: "forkAssistant", sessionId: childId },
        },
        metadata: {},
      },
    };

    {
      const store = await SqliteSessionStore.open({ dbPath });
      try {
        await createSession(store, root, "journal-fork-owned-parent");
        await store.commitForkBundle!(bundle);
      } finally {
        store.close();
      }
    }

    const parentJournal = createSessionJournal({ rootDir }).loadSessionState(parentId);
    expect(parentJournal?.state.sessionEntries.map((row) => row.id)).toEqual([
      `v4_command_fact:child:${parentId}:${commandId}`,
    ]);
    const childJournal = createSessionJournal({ rootDir }).loadSessionState(childId);
    expect(childJournal?.state.sessionEntries.map((row) => row.id)).toEqual([entryId]);
    expect(childJournal?.state.sessionInputs.map((row) => row.id)).toEqual([inputId]);
    expect(childJournal?.state.sessionTarget?.target_id).toBe("journal-fork-owned-target");
    expect(childJournal?.state.messages.map((row) => row.id)).toEqual([childItem.info.id]);

    const raw = new DatabaseSync(dbPath);
    raw.exec("pragma foreign_keys = on");
    raw.prepare("delete from session where id = ?").run(childId);
    raw.close();
    rewindProjection(dbPath, childId);
    const parentEntry = parentJournal!.entries.at(-1)!;
    expect(parentEntry.batch?.size).toBe(2);
    expect(parentEntry.batch?.id).toBe(childJournal!.entries.at(-1)?.batch?.id);
    // 不能仅凭一条残留日志把缺失的一半批次前滚。
    await expect(SqliteSessionStore.open({ dbPath })).rejects.toThrow(/incomplete.*batch/i);
    expect(projection(dbPath, childId)).toBeNull();
    rewindProjection(dbPath, parentId, parentJournal!.entries.at(-2));

    for (let pass = 0; pass < 2; pass += 1) {
      const reopened = await SqliteSessionStore.open({ dbPath });
      try {
        expect((await reopened.sessionEntries({ sessionID: childId })).map((row) => row.id)).toEqual([
          entryId,
        ]);
        expect((await reopened.listSessionInputs!({ sessionID: childId })).map((row) => row.id)).toEqual([
          inputId,
        ]);
        expect((await reopened.readTarget({ sessionID: childId }))?.targetID).toBe(
          "journal-fork-owned-target",
        );
        expect((await reopened.messages({ sessionID: childId })).map((row) => row.info.id)).toEqual([
          childItem.info.id,
        ]);
      } finally {
        reopened.close();
      }
    }
  });

  it("rolls back journal tails and projections when SQLite COMMIT fails for migrated table writes", async () => {
    const root = await createTempRoot("journal-owned-rollback");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const store = await SqliteSessionStore.open({ dbPath });
    const db = (store as unknown as { db: DatabaseSync }).db;
    const originalExec = db.exec.bind(db);
    let failNextCommit = false;
    db.exec = ((sql: string) => {
      if (failNextCommit && sql.trim().toLowerCase() === "commit") {
        failNextCommit = false;
        throw new Error("injected commit failure");
      }
      return originalExec(sql);
    }) as typeof db.exec;
    const sessionID = createSessionId("journal-owned-rollback-session");
    try {
      await store.createSession({
        id: sessionID,
        projectID: createProjectId("journal-owned-rollback-project"),
        slug: "journal-owned-rollback-session",
        directory: root,
        title: "rollback",
        version: "0.1.0",
      });
      const paths = getSessionJournalPaths(rootDir, sessionID);
      const journalBefore = await readFile(paths.journal, "utf8");
      const expectFailedCommit = async (before: string, action: () => Promise<unknown>) => {
        failNextCommit = true;
        await expect(action()).rejects.toThrow("injected commit failure");
        expect(await readFile(paths.journal, "utf8")).toBe(before);
      };

      await expectFailedCommit(journalBefore, () =>
        store.saveSessionEntry({
          id: "rollback-entry",
          sessionID,
          type: "test/rollback",
          time: { created: 1, updated: 2 },
          data: { rollback: true },
        }),
      );
      await expectFailedCommit(journalBefore, () =>
        store.saveSessionInput!({
          id: "rollback-input",
          sessionID,
          kind: "sendText",
          delivery: "queue",
          payload: { text: "rollback" },
        }),
      );
      await expectFailedCommit(journalBefore, () =>
        store.updateSessionInputs!({
          sessionID,
          updates: [{ id: "missing-input", text: "noop" }],
        }),
      );
      await store.saveSessionInput!({
        id: "rollback-input",
        sessionID,
        kind: "sendText",
        delivery: "queue",
        payload: { text: "kept" },
      });
      const journalWithInput = await readFile(paths.journal, "utf8");
      await expectFailedCommit(journalWithInput, () =>
        store.updateSessionInputs!({
          sessionID,
          updates: [{ id: "rollback-input", text: "edited" }],
        }),
      );
      expect((await store.getSessionInputById("rollback-input"))?.payload.text).toBe("kept");
      await expectFailedCommit(journalWithInput, () =>
        store.markSessionInputPromoted!({
          id: "rollback-input",
          sessionID,
          promotedMessageID: createMessageId("rollback-promoted"),
        }),
      );
      await expectFailedCommit(journalWithInput, () =>
        store.settleSessionInput!({
          id: "rollback-input",
          sessionID,
          status: "cancelled",
        }),
      );
      expect(await store.getSessionInputById("rollback-input")).toMatchObject({ status: "admitted" });
      await expectFailedCommit(journalWithInput, () =>
        store.updateTodos({
          sessionID,
          todos: [{ content: "rolled back todo", status: "pending", priority: "low" }],
        }),
      );
      expect(await store.readTodos({ sessionID })).toEqual([]);
      await expectFailedCommit(journalWithInput, () =>
        store.setTarget({ sessionID, objective: "rolled back goal" }),
      );
      expect(await store.readTarget({ sessionID })).toBeNull();
      await expectFailedCommit(journalWithInput, () =>
        store.recordModelUsage({
          id: "rollback-model",
          logicalRequestId: "rollback-logical",
          modelId: "test-model",
          providerId: "test-provider",
          querySource: "main_turn",
          sessionID,
          startedAt: 1_000,
          status: "completed",
        }),
      );
      await expectFailedCommit(journalWithInput, () =>
        store.upsertTurnUsage({
          sessionID,
          turnID: createTurnId("rollback-turn"),
          startedAt: 1_000,
          status: "completed",
        }),
      );
      await expectFailedCommit(journalWithInput, () =>
        store.upsertToolUsage({
          id: "rollback-tool",
          sessionID,
          startedAt: 1_000,
          status: "completed",
          toolCallID: createToolCallId("rollback-call"),
          toolName: "Read",
        }),
      );
      expect(store.debugCounts(sessionID)).toMatchObject({
        sessionEntries: 0,
        modelUsage: 0,
        toolUsage: 0,
        turnUsage: 0,
        targets: 0,
        todos: 0,
      });
      // 不可序列化输入在 SQL 与 journal 追加前失败。
      await expect(
        store.saveSessionInput!({
          id: "bad-input",
          sessionID,
          kind: "sendText",
          delivery: "queue",
          payload: { text: "bad", invalid: 1n },
        }),
      ).rejects.toThrow(/BigInt/);
      expect(await store.getSessionInputById("bad-input")).toBeNull();
      expect(await readFile(paths.journal, "utf8")).toBe(journalWithInput);
    } finally {
      db.exec = originalExec;
      store.close();
    }
    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
      expect((await reopened.getSession(sessionID))?.id).toBe(sessionID);
      expect((await reopened.listSessionInputs!({ sessionID })).map((row) => row.id)).toEqual([
        "rollback-input",
      ]);
    } finally {
      reopened.close();
    }
  });
});

import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  createMessageId,
  createPartId,
  createProjectId,
  createSessionId,
  type MessageId,
  type SessionId,
} from "@zcode/contracts";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";
import { prepareSessionDatabase } from "../src/storage/session-store/schema/index.js";
import {
  createSessionJournal,
  decodeJournalEntryLine,
  getSessionJournalPaths,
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

async function createSession(store: SqliteSessionStore, root: string, id: string): Promise<SessionId> {
  const sessionID = createSessionId(id);
  await store.createSession({
    id: sessionID,
    projectID: createProjectId(`${id}-project`),
    slug: id,
    directory: root,
    title: id,
    version: "0.1.0",
  });
  return sessionID;
}

describe("session journal persistence", () => {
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
    expect(lines.length).toBeGreaterThanOrEqual(5);
    for (const line of lines) expect(decodeJournalEntryLine(line)).not.toBeNull();

    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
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
    expect(entry.seq).toBeGreaterThan(1);

    for (let pass = 0; pass < 2; pass += 1) {
      const store = await SqliteSessionStore.open({ dbPath });
      try {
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
    expect(reloaded?.ackedSeq).toBe(entry.seq);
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
    expect(journalText.split("\n").filter((line) => line.length > 0).length).toBeLessThanOrEqual(1);
    const journal = createSessionJournal({ rootDir }).loadSessionState(sessionID);
    expect(journal?.snapshotSeq).toBeGreaterThan(0);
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
      try {
        await expect(createSession(store, root, "compact-crash-session")).rejects.toThrow(
          "injected crash before journal replacement",
        );
      } finally {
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
});

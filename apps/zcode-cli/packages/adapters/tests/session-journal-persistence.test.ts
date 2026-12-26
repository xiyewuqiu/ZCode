import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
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

async function resetJournalMeta(rootDir: string, sessionIds: readonly SessionId[]): Promise<void> {
  for (const sessionId of sessionIds) {
    const paths = getSessionJournalPaths(rootDir, sessionId);
    const meta = JSON.parse(await readFile(paths.meta, "utf8")) as {
      version: number;
      sessionId: string;
      ackedSeq: number;
      snapshotSeq: number;
    };
    await writeFile(
      paths.meta,
      `${JSON.stringify({ ...meta, ackedSeq: 0, snapshotSeq: 0 }, null, 2)}\n`,
      "utf8",
    );
  }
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
    const childPaths = getSessionJournalPaths(rootDir, childId);
    const meta = JSON.parse(await readFile(childPaths.meta, "utf8")) as {
      version: number;
      sessionId: string;
      ackedSeq: number;
      snapshotSeq: number;
    };
    expect(meta.ackedSeq).toBeGreaterThan(0);
    await writeFile(
      childPaths.meta,
      `${JSON.stringify({ ...meta, ackedSeq: 0, snapshotSeq: 0 }, null, 2)}\n`,
      "utf8",
    );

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
    expect(recoveredJournal?.ackedSeq).toBe(recoveredJournal?.lastSeq);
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
      expect(afterFailure?.ackedSeq).toBe(afterFailure?.lastSeq);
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

  it("keeps committed writes successful when ack metadata fails and replays idempotently", async () => {
    const root = await createTempRoot("journal-ack-failure");
    const dbPath = join(root, "db.sqlite");
    const rootDir = join(root, "session-journal");
    const store = await SqliteSessionStore.open({
      dbPath,
      journal: {
        hooks: {
          beforeMetaWrite: (_sessionId, meta) => {
            if (meta.ackedSeq === 2) throw new Error("injected ack meta failure");
          },
        },
      },
    });
    const sessionID = createSessionId("journal-ack-failure-session");
    const message = messageInput(sessionID, "ack-failure-message", 2_500);
    try {
      await store.createSession({
        id: sessionID,
        projectID: createProjectId("journal-ack-failure-session-project"),
        slug: "journal-ack-failure-session",
        directory: root,
        title: "ack failure",
        version: "0.1.0",
      });
      // ack meta 写失败发生在 commit 之后：写入必须成功，disk ack 保持旧值。
      await expect(store.saveMessage(message.info)).resolves.toBeUndefined();
      expect((await store.messages({ sessionID })).map((row) => row.info.id)).toEqual([
        message.info.id,
      ]);
      const paths = getSessionJournalPaths(rootDir, sessionID);
      const meta = JSON.parse(await readFile(paths.meta, "utf8")) as { ackedSeq: number };
      expect(meta.ackedSeq).toBe(1);
    } finally {
      store.close();
    }

    for (let pass = 0; pass < 2; pass += 1) {
      const reopened = await SqliteSessionStore.open({ dbPath });
      try {
        expect((await reopened.messages({ sessionID })).map((row) => row.info.id)).toEqual([
          message.info.id,
        ]);
      } finally {
        reopened.close();
      }
    }
    const journal = createSessionJournal({ rootDir }).loadSessionState(sessionID);
    expect(journal?.ackedSeq).toBe(journal?.lastSeq);
    expect(journal?.state.messages.map((row) => row.id)).toEqual([message.info.id]);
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
    const paths = getSessionJournalPaths(rootDir, sessionID);
    const meta = JSON.parse(await readFile(paths.meta, "utf8")) as {
      version: number;
      sessionId: string;
      ackedSeq: number;
      snapshotSeq: number;
    };
    await writeFile(
      paths.meta,
      `${JSON.stringify({ ...meta, ackedSeq: repairSeq - 1, snapshotSeq: 0 }, null, 2)}\n`,
      "utf8",
    );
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
    expect(recovered?.ackedSeq).toBe(recovered?.lastSeq);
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
    await resetJournalMeta(rootDir, [sessionID]);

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
    await resetJournalMeta(rootDir, [sessionID]);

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
      "session.touch",
      "session_entry.remove",
    ]);

    // 旧会话只剩 remove 待重放（真实崩溃点：commit 后 ack 未推进）；新会话全量重放。两种日志扫描顺序都应收敛到 new owner。
    const firstPaths = getSessionJournalPaths(rootDir, firstSessionID);
    const firstMeta = JSON.parse(await readFile(firstPaths.meta, "utf8")) as {
      version: number;
      sessionId: string;
      ackedSeq: number;
      snapshotSeq: number;
    };
    await writeFile(
      firstPaths.meta,
      `${JSON.stringify(
        { ...firstMeta, ackedSeq: firstMeta.ackedSeq - 1, snapshotSeq: 0 },
        null,
        2,
      )}\n`,
      "utf8",
    );
    await resetJournalMeta(rootDir, [secondSessionID]);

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
    await resetJournalMeta(rootDir, [childId]);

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

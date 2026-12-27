import { execFile } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createSessionId, type SharedContextImportCommitBundle } from "@zcode/contracts";
import { createSqliteSessionStore } from "../src/storage/index.js";
import { getSessionJournalPaths, type SessionJournal } from "../src/storage/session-store/journal/index.js";
import {
  CHILD_ID,
  EXISTING_ID,
  HISTORY_MARKER,
  PARENT_ID,
  SURVIVOR_ID,
  forkBundle,
  messageInput,
  seedFailedForkRace,
  sessionInput,
} from "./fixtures/session-transaction-race.js";

const roots: string[] = [];
const stores: Awaited<ReturnType<typeof createSqliteSessionStore>>[] = [];
async function openStore(failFork = false) {
  const directory = await mkdtemp(join(tmpdir(), "session-transaction-"));
  roots.push(directory);
  const dbPath = join(directory, "db.sqlite");
  const store = await createSqliteSessionStore({
    dbPath,
    ...(failFork ? { forkCommitFaultAt: "beforeCommit" as const } : {}),
  });
  stores.push(store);
  return { store, dbPath, directory };
}
afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("connection-wide transaction isolation", () => {
  it("预留提交成功但回执丢失，不能留下未交付句柄的孤儿登记", async () => {
    const { store, directory } = await openStore();
    await store.createSession(sessionInput(PARENT_ID, directory));
    const db = (store as unknown as { db: DatabaseSync }).db;
    const exec = db.exec.bind(db);
    db.exec = (sql: string) => {
      exec(sql);
      if (sql.trim().toLowerCase() === "commit") {
        db.exec = exec;
        throw new Error("lost reservation receipt");
      }
    };
    try {
      await expect(store.registerSessionRuntime(PARENT_ID)).rejects.toThrow("lost reservation receipt");
    } finally {
      db.exec = exec;
    }
    const release = await store.registerSessionRuntime(PARENT_ID);
    await release();
  });

  it("低层 purge 提交失败不丢原日志，提交后清理中断可按终态回执续办", async () => {
    const { store, directory, dbPath } = await openStore();
    await store.createSession(sessionInput(PARENT_ID, directory));
    const paths = getSessionJournalPaths(join(directory, "session-journal"), PARENT_ID);
    const { db, journal } = store as unknown as { db: DatabaseSync; journal: SessionJournal };
    const exec = db.exec.bind(db);
    db.exec = (sql: string) => {
      if (sql.trim().toLowerCase() === "commit") throw new Error("purge commit failed");
      exec(sql);
    };
    try {
      await expect(store.purgeSessions([PARENT_ID])).rejects.toThrow("purge commit failed");
    } finally {
      db.exec = exec;
    }
    expect(await store.getSession(PARENT_ID)).not.toBeNull();
    await expect(stat(paths.journal)).resolves.toBeDefined();
    await expect(stat(paths.snapshot)).resolves.toBeDefined();

    const remove = journal.deleteSession.bind(journal);
    journal.deleteSession = () => { throw new Error("journal cleanup failed"); };
    try {
      await expect(store.purgeSessions([PARENT_ID])).rejects.toThrow("journal cleanup failed");
    } finally {
      journal.deleteSession = remove;
    }
    expect((await store.inspectSessionDeletion(PARENT_ID)).completed).toBe(true);
    store.close();
    const reopened = await createSqliteSessionStore({ dbPath });
    stores.push(reopened);
    expect(await reopened.getSession(PARENT_ID)).toBeNull();
    await reopened.purgeSessions([PARENT_ID]);
    await expect(stat(paths.journal)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(paths.snapshot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("fork 子条目不能从未参与该批次的会话夺取全局主键", async () => {
    const { store, directory } = await openStore();
    await store.createSession(sessionInput(PARENT_ID, directory));
    await store.createSession(sessionInput(SURVIVOR_ID, directory));
    const entry = {
      id: "unrelated-entry", sessionID: SURVIVOR_ID, type: "note",
      time: { created: 1, updated: 1 }, data: { text: "original" },
    };
    await store.saveSessionEntry(entry);
    const bundle = forkBundle(directory, CHILD_ID);
    await expect(store.commitForkBundle({
      ...bundle, entries: [{ ...entry, sessionID: CHILD_ID }],
    })).rejects.toThrow(/owner mismatch/);
    expect(await store.getSession(CHILD_ID)).toBeNull();
    expect(await store.sessionEntries({ sessionID: SURVIVOR_ID })).toMatchObject([entry]);
  });

  it("fork 回滚不撤销其他会话已成功的创建、更新和历史写入", async () => {
    const { store, directory } = await openStore(true);
    const results = await seedFailedForkRace(store, directory);
    expect(results[0]).toMatchObject({
      status: "rejected",
      reason: expect.objectContaining({ message: expect.stringContaining("beforeCommit") }),
    });
    expect(results.slice(1).map((result) => result.status)).toEqual(Array(4).fill("fulfilled"));
    expect(await store.getSession(CHILD_ID)).toBeNull();
    expect((await store.getSession(EXISTING_ID))?.title).toBe("independent update");
    expect((await store.getSession(SURVIVOR_ID))?.id).toBe(SURVIVOR_ID);
    expect((await store.messages({ sessionID: SURVIVOR_ID }))[0]?.parts[0]).toMatchObject({
      type: "text",
      text: HISTORY_MARKER,
    });
  });

  it("同时发起的成功 fork 各自提交，重启后 child 历史仍在", async () => {
    const { store, directory, dbPath } = await openStore();
    await store.createSession(sessionInput(PARENT_ID, directory));
    const childIds = [createSessionId("fork-one"), createSessionId("fork-two")];
    const results = await Promise.allSettled(
      childIds.map((id) => store.commitForkBundle(forkBundle(directory, id))),
    );
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    store.close();
    stores.splice(stores.indexOf(store), 1);
    const reopened = await createSqliteSessionStore({ dbPath });
    stores.push(reopened);
    for (const id of childIds) {
      expect((await reopened.getSession(id))?.parentID).toBe(PARENT_ID);
      expect((await reopened.messages({ sessionID: id }))[0]?.parts[0]).toMatchObject({
        text: HISTORY_MARKER,
        sessionID: id,
      });
    }
  });

  it("写入进程退出后，新进程仍能打开未受 fork 回滚影响的会话", async () => {
    const { directory, dbPath, store } = await openStore();
    store.close();
    stores.splice(stores.indexOf(store), 1);
    const worker = fileURLToPath(
      new URL("./fixtures/session-transaction-process.ts", import.meta.url),
    );
    const run = async (mode: string) =>
      JSON.parse(
        (
          await promisify(execFile)(
            process.execPath,
            ["--import", "tsx", worker, mode, dbPath, directory],
            { env: { ...process.env, NODE_NO_WARNINGS: "1" } },
          )
        ).stdout,
      ) as { pid: number; sessionId: string };
    const seed = await run("seed");
    const resumed = await run("resume");
    expect(resumed.pid).not.toBe(seed.pid);
    expect(resumed.sessionId).toBe(SURVIVOR_ID);
  }, 20_000);

  it.each(["import", "transition", "promotion"] as const)(
    "%s 回滚也不能撤销同连接上其他会话的创建",
    async (operation) => {
      const { store, dbPath, directory } = await openStore();
      const imported = createSessionId("imported-context");
      const context = messageInput(imported);
      const bundle: SharedContextImportCommitBundle = {
        session: sessionInput(imported, directory),
        contextMessage: {
          ...context,
          info: {
            ...context.info,
            role: "user",
            source: "shared_context",
            visibility: "model-only",
            metadata: { contextId: "context" },
          },
        },
        provenance: {
          id: `${imported}:context`,
          sessionID: imported,
          type: "v4/shared_context_import",
          time: { created: 1, updated: 1 },
          data: { contextId: "context", status: "pending" },
        },
      };
      if (operation === "transition") await store.commitSharedContextImportBundle(bundle);
      if (operation === "promotion") await store.createSession(sessionInput(imported, directory));
      const db = new DatabaseSync(dbPath);
      try {
        if (operation === "import")
          db.exec(
            "CREATE TRIGGER fail_import BEFORE INSERT ON session_entry WHEN NEW.type = 'v4/shared_context_import' BEGIN SELECT RAISE(ABORT, 'test rollback'); END",
          );
        if (operation === "transition")
          db.exec(
            "CREATE TRIGGER fail_transition BEFORE UPDATE ON message BEGIN SELECT RAISE(ABORT, 'test rollback'); END",
          );
      } finally {
        db.close();
      }
      const failed =
        operation === "import"
          ? store.commitSharedContextImportBundle(bundle)
          : operation === "transition"
            ? store.transitionSharedContextImport({
                sessionID: imported,
                contextId: "context",
                expectedStatus: "pending",
                status: "reserved",
              })
            : store.promoteSessionInput({
                id: "input",
                sessionID: imported,
                message: {
                  ...context.info,
                  metadata: {
                    inputIntent: {
                      sharedContextRefs: [{ kind: "shared_context_import", context_id: "missing" }],
                    },
                  },
                },
                parts: context.parts,
              });
      const results = await Promise.allSettled([
        failed,
        store.createSession(sessionInput(SURVIVOR_ID, directory)),
      ]);
      expect(results[0]).toMatchObject({
        status: "rejected",
        reason: expect.objectContaining({
          message: expect.stringContaining(
            operation === "promotion" ? "shared context import is missing" : "test rollback",
          ),
        }),
      });
      expect(results[1]?.status).toBe("fulfilled");
      expect((await store.getSession(SURVIVOR_ID))?.id).toBe(SURVIVOR_ID);
      if (operation === "import") expect(await store.getSession(imported)).toBeNull();
      if (operation === "promotion")
        expect(await store.messages({ sessionID: imported })).toEqual([]);
      if (operation === "transition")
        expect(
          (await store.sessionEntries({ sessionID: imported, type: "v4/shared_context_import" }))[0]
            ?.data,
        ).toMatchObject({ status: "pending" });
    },
  );
});

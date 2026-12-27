import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getSessionJournalPaths } from "../src/storage/session-store/journal/index.js";
import { SqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";
import {
  beginSessionDeletion,
  completeSessionDeletion,
  inspectSessionDeletions,
} from "../src/storage/session-store/repositories/sessions.js";
import { createMessageId, createTurnId, type ProjectId, type SessionId } from "@zcode/contracts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "permanent-delete-"));
  roots.push(root);
  const store = await SqliteSessionStore.open({ dbPath: join(root, "db.sqlite") });
  const session = (id: string, parentID?: string, taskType = "interactive") =>
    store.createSession({
      id: id as SessionId,
      projectID: "project" as never,
      slug: id,
      directory: "/work/example",
      title: id,
      version: "1",
      parentID: parentID as SessionId | undefined,
      taskType: taskType as never,
    });
  await session("root");
  await session("child", "root", "subagent_child");
  await session("fork", "root", "fork");
  return { store, session };
}

it.each(["purge", "complete"])("%s 仅清除本树投影水位，终态回写失败不提交正文删除", async (mode) => {
  const { store } = await setup();
  const db = new DatabaseSync(store.getDatabasePath());
  const id = "root" as SessionId;
  try {
    const watermarks = () => db.prepare(
      "select scope_id from local_setting where scope='session' and namespace='session-journal' and key='projection' order by scope_id",
    ).all().map((row) => row.scope_id);
    const paths = getSessionJournalPaths(join(dirname(store.getDatabasePath()), "session-journal"), id);
    await expect(stat(paths.snapshot)).resolves.toBeDefined();
    await expect(stat(paths.journal)).resolves.toBeDefined();
    expect(watermarks()).toEqual(["child", "fork", "root"]);
    if (mode === "complete") {
      const preview = await store.inspectSessionDeletion(id);
      await store.beginSessionDeletion(id, preview.revision, "operation", []);
      // 日志仍在时也必须拒绝；清除空目标原本会直接返回 false，绕开仓库写入检查。
      await expect(store.clearTarget({ sessionID: id })).rejects.toThrow("session-data.deleting");
      // 在终态写回处中断；只查公开读取会被 deleting 屏障遮住，必须核对真实投影。
      const interrupted = new Proxy(db, {
        get(target, property) {
          if (property === "prepare") return (sql: string) => {
            if (/update\s+session_purge/i.test(sql)) throw new Error("receipt write failed");
            return target.prepare(sql);
          };
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      expect(() => completeSessionDeletion(interrupted, id)).toThrow("receipt write failed");
      expect(db.isTransaction).toBe(false);
      expect(db.prepare("select id from session order by id").all().map((row) => row.id))
        .toEqual(["child", "fork", "root"]);
      expect(watermarks()).toEqual(["child", "fork", "root"]);
      await store.completeSessionDeletion(id);
    } else {
      await store.purgeSessions([id]);
    }
    expect(watermarks()).toEqual(["fork"]);
    expect(db.prepare("select id from session").all().map((row) => row.id)).toEqual(["fork"]);
    expect(db.prepare("select session_id from session_purge where state='deleted' order by session_id")
      .all().map((row) => row.session_id)).toEqual(["child", "root"]);
    // SQL 回滚撤不掉已落盘的 seq=0 快照，不能只观察水位或等下一次清理后再断言。
    await expect(stat(paths.snapshot)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(store.updateSession({ id, title: "late" })).rejects.toThrow("session-data.deleting");
    await expect(stat(paths.snapshot)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(paths.journal)).rejects.toMatchObject({ code: "ENOENT" });
    expect(watermarks()).toEqual(["fork"]);
  } finally {
    db.close();
    store.close();
  }
});
describe("会话运行预留", () => {
  it("不同连接和同一连接都不能二次物化，迟到释放不能撤销新一代", async () => {
    const { store } = await setup();
    const other = await SqliteSessionStore.open({ dbPath: store.getDatabasePath() });
    const id = "root" as SessionId;
    try {
      const release = await store.registerSessionRuntime(id);
      await expect(store.registerSessionRuntime(id)).rejects.toThrow("session-data.running");
      await expect(other.registerSessionRuntime(id)).rejects.toThrow("session-data.running");
      const releaseFork = await other.registerSessionRuntime("fork" as SessionId);
      await release();
      const next = await store.registerSessionRuntime(id);
      await release();
      await expect(other.registerSessionRuntime(id)).rejects.toThrow("session-data.running");
      await next();
      const takeover = await other.registerSessionRuntime(id);
      expect((await store.inspectSessionDeletion(id)).foreignRuntime).toBe(true);
      await takeover();
      await releaseFork();
      expect((await store.inspectSessionDeletion(id)).foreignRuntime).toBe(false);
    } finally {
      other.close();
      store.close();
    }
  });

  it("同连接并发只发一份预留，其他事务中的释放失败后仍可重试", async () => {
    const { store } = await setup();
    const db = (store as unknown as { db: DatabaseSync }).db;
    const id = "root" as SessionId;
    const projection = () => db.prepare(
      "select value from local_setting where scope='session' and scope_id=? and namespace='session-journal' and key='projection'",
    ).get(id);
    try {
      const initial = projection();
      const [winner, loser] = await Promise.allSettled([
        store.registerSessionRuntime(id), store.registerSessionRuntime(id),
      ]);
      expect(loser).toMatchObject({ status: "rejected", reason: { code: "running" } });
      if (winner.status !== "fulfilled") throw winner.reason;
      db.exec("begin immediate");
      try {
        // 误入外层事务的 DELETE 会被回滚，不能把释放句柄提前标记为已消费。
        await expect(winner.value()).rejects.toThrow();
        expect(() => store.close()).toThrow();
        expect(db.isTransaction).toBe(true);
      } finally {
        db.exec("rollback");
      }
      await expect(store.registerSessionRuntime(id)).rejects.toMatchObject({ code: "running" });
      await winner.value();
      const next = await store.registerSessionRuntime(id);
      await winner.value();
      expect((await store.inspectSessionDeletion(id)).localRuntimeIds).toEqual([id]);
      await next();
      expect(projection()).toEqual(initial);
    } finally {
      store.close();
    }
  });

  it("同 PID 即使复制了本地 owner 前缀也不是本代，不能续删或在关闭时越权回收", async () => {
    const { store } = await setup();
    const db = new DatabaseSync(store.getDatabasePath());
    const id = "root" as SessionId;
    try {
      const release = await store.registerSessionRuntime(id);
      const { revision } = await store.inspectSessionDeletion(id);
      await store.beginSessionDeletion(id, revision, "operation", []);
      db.prepare("update session_runtime_presence set owner_id=owner_id || ':other' where session_id=?").run(id);
      expect(await store.inspectSessionDeletion(id)).toMatchObject({ foreignRuntime: true, localRuntimeIds: [] });
      await expect(store.completeSessionDeletion(id)).rejects.toMatchObject({ code: "running" });
      store.close();
      await release();
      expect(db.prepare("select 1 from session_runtime_presence where session_id=?").get(id)).toBeDefined();
    } finally {
      db.close();
      store.close();
    }
  });

  it("只有明确死亡的旧进程可回收，不把访问受限当作死亡", async () => {
    const { store } = await setup();
    const db = new DatabaseSync(store.getDatabasePath());
    const id = "root" as SessionId;
    const probe = vi.spyOn(process, "kill");
    const pid = process.pid + 1;
    try {
      db.prepare("insert into session_runtime_presence(session_id,owner_id,process_id) values(?,?,?)")
        .run(id, "old", pid);
      probe.mockImplementationOnce(() => { throw Object.assign(new Error(), { code: "EPERM" }); });
      await expect(store.registerSessionRuntime(id)).rejects.toThrow("session-data.running");
      // 在探测与回收之间尝试由第二连接抢写，证明探测前已有 SQLite 写锁。
      let competingWrite: unknown;
      probe.mockImplementationOnce(() => {
        try {
          db.prepare("delete from session_runtime_presence where session_id=?").run(id);
        } catch (error) {
          competingWrite = error;
        }
        throw Object.assign(new Error(), { code: "ESRCH" });
      });
      const release = await store.registerSessionRuntime(id);
      expect(competingWrite).toMatchObject({ errcode: 5 }); // SQLITE_BUSY
      expect(probe).toHaveBeenCalledWith(pid, 0);
      await release();
      expect(db.prepare("select 1 from session_runtime_presence where session_id=?").get(id))
        .toBeUndefined();
    } finally {
      probe.mockRestore();
      db.close();
      store.close();
    }
  });

  it("同一连接换代后旧删除预检不得放行，异连接不能越过尚未释放的预留", async () => {
    const { store } = await setup();
    const other = await SqliteSessionStore.open({ dbPath: store.getDatabasePath() });
    const id = "root" as SessionId;
    const child = "child" as SessionId;
    const fork = "fork" as SessionId;
    const paths = getSessionJournalPaths(join(dirname(store.getDatabasePath()), "session-journal"), child);
    try {
      const before = await other.inspectSessionDeletion(id);
      const first = await store.registerSessionRuntime(child);
      const original = await store.inspectSessionDeletion(id);
      expect(original.localRuntimeIds).toEqual([child]);
      await first();
      const release = await store.registerSessionRuntime(child);
      await expect(store.beginSessionDeletion(id, original.revision, "old", [])).rejects.toMatchObject({ code: "changed" });
      await expect(other.beginSessionDeletion(id, before.revision, "other", [])).rejects.toMatchObject({ code: "running" });
      // 低层清理没有空闲 Runtime 交接流程；必须在删日志前拒绝整棵树。
      for (const candidate of [store, other]) {
        await expect(candidate.purgeSessions([id])).rejects.toMatchObject({ code: "running" });
        expect(await candidate.getSession(id)).not.toBeNull();
        await expect(stat(paths.journal)).resolves.toBeDefined();
      }
      const releaseFork = await other.registerSessionRuntime(fork);
      const current = await store.inspectSessionDeletion(id);
      await store.beginSessionDeletion(id, current.revision, "current", []);
      await expect(other.registerSessionRuntime(child)).rejects.toThrow("session-data.deleting");
      await expect(other.completeSessionDeletion(id)).rejects.toMatchObject({ code: "running" });
      await other.purgeSessions([id]);
      await expect(stat(paths.journal)).resolves.toBeDefined();
      await release();
      await other.completeSessionDeletion(id);
      await expect(stat(paths.journal)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(store.registerSessionRuntime(child)).rejects.toThrow("session-data.deleting");
      await expect(store.registerSessionRuntime(fork)).rejects.toMatchObject({ code: "running" });
      await releaseFork();
    } finally {
      other.close();
      store.close();
    }
  });

  it("同 PID、非法 PID 和无法判定的探测错误均不授权抢占或删除", async () => {
    const { store } = await setup();
    const db = new DatabaseSync(store.getDatabasePath());
    const id = "root" as SessionId;
    const probe = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error(), { code: "ESRCH" });
    });
    try {
      const { revision } = await store.inspectSessionDeletion(id);
      db.prepare("insert into session_runtime_presence(session_id,owner_id,process_id) values(?,?,?)")
        .run(id, "unknown", process.pid);
      const setPid = db.prepare("update session_runtime_presence set process_id=? where owner_id='unknown'");
      const assertBlocked = async () => {
        await expect(store.registerSessionRuntime(id)).rejects.toMatchObject({ code: "running" });
        expect((await store.inspectSessionDeletion(id)).foreignRuntime).toBe(true);
        await expect(store.beginSessionDeletion(id, revision, "op", [])).rejects.toMatchObject({ code: "running" });
        await expect(store.purgeSessions([id])).rejects.toMatchObject({ code: "running" });
      };
      for (const pid of [process.pid, 0, -1, 1.5, 2 ** 32, 2n ** 62n]) {
        setPid.run(pid);
        await assertBlocked();
      }
      expect(probe).not.toHaveBeenCalled();
      const pid = process.pid + 1;
      setPid.run(pid);
      probe.mockImplementation(() => { throw new Error("unknown process state"); });
      await assertBlocked();
      expect(probe).toHaveBeenCalledWith(pid, 0);
      expect(db.prepare("select owner_id from session_runtime_presence where session_id=?").get(id))
        .toMatchObject({ owner_id: "unknown" });
    } finally {
      probe.mockRestore();
      db.close();
      store.close();
    }
  });

  it("一条死亡记录不能盖过同会话其他持有者；拒绝登记时回滚本次清退", async () => {
    const { store } = await setup();
    const db = new DatabaseSync(store.getDatabasePath());
    const id = "root" as SessionId;
    const deadPid = process.pid + 1;
    const probe = vi.spyOn(process, "kill").mockImplementation((pid) => {
      throw Object.assign(new Error(), { code: pid === deadPid ? "ESRCH" : "EPERM" });
    });
    try {
      const insert = db.prepare(
        "insert into session_runtime_presence(session_id,owner_id,process_id) values(?,?,?)",
      );
      insert.run(id, "a-dead", deadPid);
      insert.run(id, "b-unknown", deadPid + 1);
      const owners = () => db.prepare(
        "select owner_id from session_runtime_presence where session_id=? order by owner_id",
      ).all(id).map((row) => row.owner_id);
      expect((await store.inspectSessionDeletion(id)).foreignRuntime).toBe(true);
      expect(owners()).toEqual(["a-dead", "b-unknown"]);
      await expect(store.registerSessionRuntime(id)).rejects.toMatchObject({ code: "running" });
      expect(owners()).toEqual(["a-dead", "b-unknown"]);
      probe.mockImplementation(() => { throw Object.assign(new Error(), { code: "ESRCH" }); });
      const release = await store.registerSessionRuntime(id);
      expect(owners()).toHaveLength(1);
      await release();
      expect(owners()).toEqual([]);
    } finally {
      probe.mockRestore();
      db.close();
      store.close();
    }
  });

  it("关闭连接只清理自身各代，不能按字符串前缀撤销相似 owner", async () => {
    const { store } = await setup();
    const db = new DatabaseSync(store.getDatabasePath());
    const id = "root" as SessionId;
    try {
      const release = await store.registerSessionRuntime(id);
      const { owner_id } = db.prepare("select owner_id from session_runtime_presence where session_id=?")
        .get(id) as { owner_id: string };
      const sibling = `${owner_id.slice(0, owner_id.lastIndexOf(":"))}-other:token`;
      db.prepare("insert into session_runtime_presence(session_id,owner_id,process_id) values(?,?,?)")
        .run("fork", sibling, process.pid);
      store.close();
      await release();
      expect(db.prepare("select owner_id from session_runtime_presence").all()).toEqual([{ owner_id: sibling }]);
    } finally {
      db.close();
      store.close();
    }
  });

  it("旧句柄重放不会删除同一连接后继代的预留", async () => {
    const { store } = await setup();
    const db = new DatabaseSync(store.getDatabasePath());
    const id = "root" as SessionId;
    try {
      const staleRelease = await store.registerSessionRuntime(id);
      // 模拟旧进程已被确定清理、但旧调用方随后才迟到释放；后继登记必须拿到新 token。
      db.prepare("delete from session_runtime_presence where session_id=?").run(id);
      const currentRelease = await store.registerSessionRuntime(id);
      await staleRelease();
      expect(db.prepare("select 1 from session_runtime_presence where session_id=?").get(id))
        .toBeDefined();
      await currentRelease();
    } finally {
      db.close();
      store.close();
    }
  });
});

describe("永久删除存储", () => {
  it("准入凭据阻止重建和运行态注册，删除 owned tree 但保留独立 fork", async () => {
    const { store, session } = await setup();
    try {
      const preview = await store.inspectSessionDeletion("root" as SessionId);
      expect(preview.sessionIds.sort()).toEqual(["child", "root"]);
      expect(preview.forks.map((f) => f.sessionId)).toEqual(["fork"]);
      await store.beginSessionDeletion("root" as SessionId, preview.revision, "operation", []);
      await expect(store.registerSessionRuntime("root" as SessionId)).rejects.toThrow(
        "session-data.deleting",
      );
      await store.completeSessionDeletion("root" as SessionId);
      expect(await store.getSession("root" as SessionId)).toBeNull();
      expect(await store.getSession("child" as SessionId)).toBeNull();
      expect(await store.getSession("fork" as SessionId)).not.toBeNull();
      await expect(session("root")).rejects.toThrow(/session-data\.deleting|journal/i);
      await store.completeSessionDeletion("root" as SessionId);
    } finally {
      store.close();
    }
  });

  it("终态墓碑拒绝迟到投影写，重试和读取都不复活会话", async () => {
    const { store } = await setup();
    const id = "root" as SessionId;
    const messageID = createMessageId("late-message");
    try {
      const preview = await store.inspectSessionDeletion(id);
      await store.beginSessionDeletion(id, preview.revision, "operation", []);
      await store.completeSessionDeletion(id);

      await expect(
        store.updateSession({ id, title: "late title" }),
      ).rejects.toThrow();
      await expect(
        store.saveMessage({
          id: messageID,
          sessionID: id,
          role: "user",
          time: { created: 1 },
          agent: "zcode-agent",
        }),
      ).rejects.toThrow();
      await expect(
        store.saveSessionEntry({
          id: "late-entry",
          sessionID: id,
          type: "late",
          time: { created: 1, updated: 1 },
          data: { late: true },
        }),
      ).rejects.toThrow();
      await expect(
        store.saveSessionInput({
          id: "late-input",
          sessionID: id,
          kind: "sendText",
          delivery: "queue",
          payload: { text: "late" },
        }),
      ).rejects.toThrow();
      await expect(
        store.updateTodos({
          sessionID: id,
          todos: [{ content: "late", status: "pending", priority: "low" }],
        }),
      ).rejects.toThrow();

      // 迟到写失败后，所有 session-scoped 读取必须仍以墓碑为准，不能返回旧 snapshot 或半份投影。
      expect(await store.getSession(id)).toBeNull();
      expect(await store.messages({ sessionID: id })).toEqual([]);
      expect(await store.sessionEntries({ sessionID: id })).toEqual([]);
      expect(await store.listSessionInputs({ sessionID: id })).toEqual([]);
      expect(await store.readTodos({ sessionID: id })).toEqual([]);
      await store.completeSessionDeletion(id);
    } finally {
      store.close();
    }
  });

  it("低层 purge 也保留终态删除凭据，重复 purge 与重开不允许同 ID 复活", async () => {
    const { store } = await setup();
    const id = "root" as SessionId;
    const dbPath = store.getDatabasePath();
    try {
      await store.purgeSessions([id]);
      await store.purgeSessions([id]);
      expect(await store.getSession(id)).toBeNull();
      await expect(
        store.createSession({
          id,
          projectID: "project" as never,
          slug: id,
          directory: "/work/example",
          title: "late recreate",
          version: "1",
        }),
      ).rejects.toThrow();
    } finally {
      store.close();
    }
    const reopened = await SqliteSessionStore.open({ dbPath });
    try {
      expect(await reopened.getSession(id)).toBeNull();
      expect(await reopened.messages({ sessionID: id })).toEqual([]);
      await expect(
        reopened.createSession({
          id,
          projectID: "project" as never,
          slug: id,
          directory: "/work/example",
          title: "late recreate after reopen",
          version: "1",
        }),
      ).rejects.toThrow();
    } finally {
      reopened.close();
    }
  });

  it("永久删除同时清理执行预留，不留下可阻塞后续重试的 presence", async () => {
    const { store } = await setup();
    const db = new DatabaseSync(store.getDatabasePath());
    const id = "root" as SessionId;
    try {
      const release = await store.registerSessionRuntime(id);
      const preview = await store.inspectSessionDeletion(id);
      await store.beginSessionDeletion(id, preview.revision, "operation", []);
      await store.completeSessionDeletion(id);
      expect(db.prepare("select 1 from session_runtime_presence where session_id=?").get(id))
        .toBeUndefined();
      await release();
    } finally {
      db.close();
      store.close();
    }
  });
  it("deleting 期间原行仍在，目标、用量和项目输入历史均不可见", async () => {
    const { store } = await setup();
    const sessionID = "child" as SessionId;
    const root = "root" as SessionId;
    const projectID = "project" as never;
    const range = { since: 0, until: 10, tzOffsetMs: 0 };
    try {
      await store.setTarget({ sessionID, objective: "private", status: "paused" });
      await store.recordInputHistory({ sessionID, projectID, text: "private", kind: "prompt" });
      await store.recordModelUsage({
        sessionID, id: "usage", logicalRequestId: "request", querySource: "main_turn",
        providerId: "provider", modelId: "model", status: "completed", startedAt: 1, inputTokens: 7,
      });
      expect((await store.queryAppUsage(range)).totals.totalTokens).toBe(7);
      const { revision } = await store.inspectSessionDeletion(root);
      await store.beginSessionDeletion(root, revision, "operation", []);
      expect(await store.readTarget({ sessionID })).toBeNull();
      expect(await store.recallPreviousInputHistory({ projectID })).toBeNull();
      expect(await store.queryTaskUsage({ sessionID })).toMatchObject({ modelRequestCount: 0, totalTokens: 0 });
      expect(await store.queryAppUsage(range)).toMatchObject({
        totals: { totalTokens: 0 }, models: [], days: [], dayModels: [],
      });
    } finally {
      store.close();
    }
  });

  it("删除准入后先排除整树再分页和去重，保留独立 fork 与无会话输入", async () => {
    const { store } = await setup();
    const projectID = "project" as ProjectId;
    const root = "root" as SessionId;
    const fork = "fork" as SessionId;
    const record = (text: string, created: number, sessionID?: SessionId) =>
      store.recordInputHistory({ projectID, sessionID, text, time: { created }, kind: "prompt" });
    const recall = (skip: number) => store.recallPreviousInputHistory({ projectID, skip });
    try {
      const unbound = await record("unbound", 1);
      await record("root", 2, root);
      const kept = await record("kept", 3, fork);
      await record("child", 4, "child" as SessionId);
      expect(await recall(0)).toMatchObject({ text: "child" });
      const { revision } = await store.inspectSessionDeletion(root);
      await store.beginSessionDeletion(root, revision, "delete-root", []);
      expect(await recall(0)).toEqual(kept);
      expect(await recall(1)).toEqual(unbound);
      expect(await recall(2)).toBeNull();
      expect(await record("kept", 5, fork)).toBeNull();
      expect(await record("child", 6, fork)).not.toBeNull();
    } finally {
      store.close();
    }
  });

  it("用量查询中途另一连接准入删除，本次统计完整、下次只剩独立 fork", async () => {
    const { store } = await setup();
    const root = "root" as SessionId;
    const child = "child" as SessionId;
    const fork = "fork" as SessionId;
    const range = { since: 0, until: 2 * 86_400_000, tzOffsetMs: 0 };
    const writer = new DatabaseSync(store.getDatabasePath());
    const reader = (store as unknown as { db: DatabaseSync }).db;
    const prepare = reader.prepare.bind(reader);
    const record = async (sessionID: SessionId, startedAt: number, durationMs: number) => {
      const status = sessionID === child ? "error" : "completed";
      await store.recordModelUsage({
        sessionID, id: `model-${sessionID}`, logicalRequestId: sessionID, querySource: "main_turn",
        providerId: "provider", modelId: sessionID, status, startedAt, inputTokens: durationMs,
        timeToFirstTokenMs: durationMs,
      });
      await store.upsertTurnUsage({
        sessionID, turnID: createTurnId(sessionID), status: "completed", startedAt, durationMs,
      });
      await store.upsertToolUsage({
        sessionID, id: `tool-${sessionID}`, toolCallID: sessionID, toolName: sessionID,
        status, startedAt, durationMs,
      });
    };
    try {
      const empty = await store.queryTaskUsage({ sessionID: root });
      await record(fork, 1, 3);
      const kept = await store.queryAppUsage(range);
      const keptTask = await store.queryTaskUsage({ sessionID: fork });
      expect(kept).toMatchObject({
        turnTotals: { totalSessions: 1, totalTurns: 1, longestSessionMs: 3 },
        toolTotals: { toolCallCount: 1 }, days: [{ totalTokens: 3, turnCount: 1, toolCallCount: 1 }],
      });
      await record(root, 2, 10);
      await record(child, 86_400_001, 20);
      const before = await store.queryAppUsage(range);
      expect(before.totals.modelRequestCount).toBe(3);
      const { revision } = await store.inspectSessionDeletion(root);
      // 第一条模型统计已取数；让另一连接在轮次统计之前提交，不能拼接两个版本。
      let admitted = false;
      reader.prepare = (sql: string) => {
        if (!admitted && sql.includes("from turn_usage")) {
          beginSessionDeletion(writer, root, "other", revision, "delete-root", []);
          admitted = true;
        }
        return prepare(sql);
      };
      expect(await store.queryAppUsage(range)).toEqual(before);
      expect(admitted).toBe(true);
      expect(await store.queryAppUsage(range)).toEqual(kept);
      for (const sessionID of [root, child]) {
        expect(await store.queryTaskUsage({ sessionID })).toEqual({ ...empty, sessionID });
      }
      expect(await store.queryTaskUsage({ sessionID: fork })).toEqual(keptTask);
    } finally {
      reader.prepare = prepare;
      writer.close();
      store.close();
    }
  });

  it("独立 fork 准入删除后不再列入父预检，自己的续删凭据仍有效", async () => {
    const { store, session } = await setup();
    const root = "root" as SessionId;
    const fork = "fork" as SessionId;
    try {
      await session("kept", root, "fork");
      const before = await store.inspectSessionDeletion(root);
      expect(before.forks.map((item) => item.sessionId)).toEqual([fork, "kept"]);
      const { revision } = await store.inspectSessionDeletion(fork);
      await store.beginSessionDeletion(fork, revision, "delete-fork", []);
      const current = await store.inspectSessionDeletion(root);
      expect(current.forks.map((item) => item.sessionId)).toEqual(["kept"]);
      const batch = await store.inspectSessionDeletions([{ sessionId: root }, { sessionId: fork }]);
      expect(batch[0]).toEqual(current);
      expect(batch[1]).toMatchObject({ deleting: true, sessionIds: [fork] });
      await expect(store.beginSessionDeletion(root, before.revision, "stale", []))
        .rejects.toMatchObject({ code: "changed" });
      await store.completeSessionDeletion(fork);
      expect((await store.inspectSessionDeletion(fork)).completed).toBe(true);
      expect(await store.getSession(root)).not.toBeNull();
    } finally {
      store.close();
    }
  });

  it("分片归属冲突时拒绝跨会话级联删除，不能先删本树日志", async () => {
    const { store } = await setup();
    const db = new DatabaseSync(store.getDatabasePath());
    const id = "root" as SessionId;
    try {
      db.exec(`insert into message(id, session_id, time_created, time_updated, data) values('m','root',1,1,'{}');
        insert into part(id, message_id, session_id, time_created, time_updated, data) values('p','m','fork',1,1,'{}')`);
      await expect(store.purgeSessions([id])).rejects.toThrow(/owner mismatch/);
      expect(db.prepare("select session_id from part where id='p'").get()).toMatchObject({ session_id: "fork" });
      expect(await store.getSession(id)).not.toBeNull();
      const paths = getSessionJournalPaths(join(dirname(store.getDatabasePath()), "session-journal"), id);
      await expect(stat(paths.journal)).resolves.toBeDefined();
    } finally {
      db.close();
      store.close();
    }
  });

  it("确认后出现新子会话时不接受旧计划", async () => {
    const { store, session } = await setup();
    try {
      const preview = await store.inspectSessionDeletion("root" as SessionId);
      await session("newchild", "root", "subagent_child");
      await expect(
        store.beginSessionDeletion("root" as SessionId, preview.revision, "operation", []),
      ).rejects.toThrow("session-data.changed");
      expect(await store.getSession("root" as SessionId)).not.toBeNull();
    } finally {
      store.close();
    }
  });
});

/** 只统计引用扫描 SQL（含 zcode-artifact:// 的 13 条），其余 prepare 原样透传。 */
function countingReferenceScans(db: DatabaseSync) {
  const counter = { scans: 0 };
  const proxy = new Proxy(db, {
    get(target, property) {
      if (property === "prepare")
        return (sql: string) => {
          if (sql.includes("zcode-artifact://")) counter.scans++;
          return target.prepare(sql);
        };
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: proxy, counter };
}

describe("批量删除预检", () => {
  async function batchSetup() {
    const root = await mkdtemp(join(tmpdir(), "permanent-delete-batch-"));
    roots.push(root);
    const dbPath = join(root, "db.sqlite");
    const store = await SqliteSessionStore.open({ dbPath });
    const db = new DatabaseSync(dbPath);
    const session = (id: string, parentID?: string, taskType = "interactive") =>
      store.createSession({
        id: id as SessionId,
        projectID: "project" as never,
        slug: id,
        directory: "/work/example",
        title: `标题-${id}`,
        version: "1",
        parentID: parentID as SessionId | undefined,
        taskType: taskType as never,
      });
    let seq = 0;
    const part = (sessionId: string, url: string) => {
      const id = `ref-${seq++}`;
      db.prepare(
        "INSERT INTO message(id,session_id,time_created,time_updated,data) VALUES(?,?,1,1,'{}')",
      ).run(`${id}-m`, sessionId);
      db.prepare(
        "INSERT INTO part(id,message_id,session_id,time_created,time_updated,data) VALUES(?,?,?,1,1,?)",
      ).run(id, `${id}-m`, sessionId, JSON.stringify({ url }));
    };
    return {
      store,
      db,
      session,
      part,
      close: () => {
        db.close();
        store.close();
      },
    };
  }

  it("批量与逐个预检结果完全一致：跨根引用、树内引用、fork、工作流 journal 与续删回执", async () => {
    const { store, db, session, part, close } = await batchSetup();
    try {
      await session("a");
      await session("a-child", "a", "subagent_child");
      await session("a-fork", "a", "fork");
      await session("b");
      await session("c");
      await session("d");
      await session("kept");
      // a 的产物被同批 b 引用：以 a 的视角 b 在树外，必须算外部引用。
      part("b", "zcode-artifact://a/shared");
      // 同一树内的引用随根删除，不算外部引用。
      part("a-child", "zcode-artifact://a/private");
      // b 的产物被 a 的附属会话引用；fork 也引用 a。
      part("a-child", "zcode-artifact://b/report");
      part("a-fork", "zcode-artifact://a/shared");
      // c 的产物只出现在保留会话的工作流 journal 里。
      db.exec(`INSERT INTO dwf_run(id,parent_session_id,caps_max_concurrency,status,time_created,time_updated) VALUES('run','kept',1,'completed',1,1);
        INSERT INTO dwf_event(run_id,sequence,type,payload_json,time_created) VALUES('run',1,'artifact','{"uri":"zcode-artifact://c/chart"}',1);`);
      // d 已进入删除中：回执里保留的附件即使没有引用方也要出现在 references。
      const fresh = await store.inspectSessionDeletion("d" as SessionId);
      await store.beginSessionDeletion("d" as SessionId, fresh.revision, "op", [
        { sessionId: "d" as SessionId, artifactId: "kept-file" },
      ]);
      const ids = ["a", "b", "c", "d", "missing"] as SessionId[];
      const single = [];
      for (const id of ids) single.push(await store.inspectSessionDeletion(id));
      const batch = await store.inspectSessionDeletions(ids.map((sessionId) => ({ sessionId })));
      expect(batch).toEqual(single);
      expect(batch[0]!.forks.map((fork) => fork.sessionId)).toEqual(["a-fork"]);
      expect(batch[0]!.references).toEqual([
        {
          sessionId: "a",
          artifactId: "shared",
          referrers: [
            { sessionId: "a-fork", title: "标题-a-fork" },
            { sessionId: "b", title: "标题-b" },
          ],
        },
      ]);
      expect(batch[1]!.references.map((ref) => ref.referrers[0]!.sessionId)).toEqual(["a-child"]);
      expect(batch[2]!.references.map((ref) => ref.referrers[0]!.sessionId)).toEqual(["kept"]);
      expect(batch[3]).toMatchObject({
        deleting: true,
        references: [{ sessionId: "d", artifactId: "kept-file", referrers: [] }],
      });
      expect(batch[4]!.sessionIds).toEqual([]);
      // 扫描判定相同时，批量与逐个结果也一致；回执里有保留附件的根仍会扫描。
      const flags = ids.map((sessionId, index) => ({
        sessionId,
        scanArtifactReferences: index % 2 === 0,
      }));
      const singleFlags = [];
      for (const target of flags)
        singleFlags.push(
          await store.inspectSessionDeletion(target.sessionId, {
            scanArtifactReferences: target.scanArtifactReferences,
          }),
        );
      expect(await store.inspectSessionDeletions(flags)).toEqual(singleFlags);
      // 重复目标各自独立计算。
      expect(
        await store.inspectSessionDeletions([
          { sessionId: "a" as SessionId },
          { sessionId: "a" as SessionId },
        ]),
      ).toEqual([single[0], single[0]]);
    } finally {
      close();
    }
  });

  it("读完树后另一个连接登记，批量预检不能拼接两个版本，写锁复检仍须拦截", async () => {
    const { store, db, session, close } = await batchSetup();
    const id = "root" as SessionId;
    const reader = (store as unknown as { db: DatabaseSync }).db;
    const prepare = reader.prepare.bind(reader);
    try {
      await session(id);
      const before = await store.inspectSessionDeletion(id);
      let inserted = false;
      reader.prepare = (sql: string) => {
        if (!inserted && sql.includes("from session_runtime_presence")) {
          db.prepare("insert into session_runtime_presence(session_id,owner_id,process_id) values(?,?,?)")
            .run(id, "other", process.pid);
          inserted = true;
        }
        return prepare(sql);
      };
      expect(await store.inspectSessionDeletions([{ sessionId: id }])).toEqual([before]);
      expect(inserted).toBe(true);
      await expect(store.beginSessionDeletion(id, before.revision, "op", [])).rejects.toMatchObject({ code: "running" });
    } finally {
      reader.prepare = prepare;
      close();
    }
  });

  it("无产物的根不执行引用扫描；写锁内复检沿用同一判定", async () => {
    const { store, db, session, part, close } = await batchSetup();
    try {
      await session("a");
      await session("b");
      part("b", "zcode-artifact://a/lost");
      const counted = countingReferenceScans(db);
      const skipped = inspectSessionDeletions(
        counted.db,
        [
          { root: "a" as SessionId, scanArtifactReferences: false },
          { root: "b" as SessionId, scanArtifactReferences: false },
        ],
        "owner",
      );
      expect(counted.counter.scans).toBe(0);
      // 产物文件不存在时不再列入保留附件（规格：只对实际存在产物文件的会话扫描）。
      expect(skipped[0]!.references).toEqual([]);
      const scanned = inspectSessionDeletions(counted.db, [{ root: "a" as SessionId }], "owner");
      expect(counted.counter.scans).toBe(13);
      expect(scanned[0]!.references.map((ref) => ref.artifactId)).toEqual(["lost"]);
      // 预检用 false 得到的 revision，写锁内必须用同一判定才能通过；用不同判定会被视为清单变化。
      await expect(
        store.beginSessionDeletion("a" as SessionId, skipped[0]!.revision, "op", []),
      ).rejects.toThrow("session-data.changed");
      await store.beginSessionDeletion("a" as SessionId, skipped[0]!.revision, "op", [], {
        scanArtifactReferences: false,
      });
      expect((await store.inspectSessionDeletion("a" as SessionId)).deleting).toBe(true);
    } finally {
      close();
    }
  });

  it("300 个会话整批只跑一轮引用 SQL，结果与逐个一致", async () => {
    const { store, db, session, part, close } = await batchSetup();
    try {
      const ids: SessionId[] = [];
      for (let index = 0; index < 300; index++) {
        const id = `s${String(index).padStart(3, "0")}`;
        await session(id);
        ids.push(id as SessionId);
      }
      // 每个会话引用下一个会话的产物，形成跨根引用链。
      for (let index = 0; index < 300; index++)
        part(ids[index]!, `zcode-artifact://${ids[(index + 1) % 300]}/file-${index}`);
      const counted = countingReferenceScans(db);
      let started = performance.now();
      const single = ids.map(
        (root) => inspectSessionDeletions(counted.db, [{ root }], "owner")[0]!,
      );
      const singleMs = performance.now() - started;
      expect(counted.counter.scans).toBe(300 * 13);
      counted.counter.scans = 0;
      started = performance.now();
      const batch = inspectSessionDeletions(
        counted.db,
        ids.map((root) => ({ root })),
        "owner",
      );
      const batchMs = performance.now() - started;
      expect(counted.counter.scans).toBe(13);
      expect(batch).toEqual(single);
      expect(batch[1]!.references[0]!.referrers).toEqual([
        { sessionId: "s000", title: "标题-s000" },
      ]);
      // 耗时只做记录，不作断言。
      console.info(
        `[permanent-deletion] 300 根逐个 ${singleMs.toFixed(1)}ms，整批 ${batchMs.toFixed(1)}ms`,
      );
    } finally {
      close();
    }
  });
});

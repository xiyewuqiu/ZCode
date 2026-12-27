import type { DatabaseSync } from "node:sqlite";
import type { SessionId, TodoItem } from "@zcode/contracts";
import { decodeTodoRow } from "../codecs.js";
import type { TodoRow } from "../rows.js";
import {
  assertSessionWritable,
  isSessionPermanentlyDeleted,
  readInSnapshot,
  touchSession,
} from "./sessions.js";

export async function readTodos(
  db: DatabaseSync,
  input: { sessionID: SessionId },
): Promise<TodoItem[]> {
  // 删除屏障与正文必须来自同一 SQLite snapshot，避免墓碑提交夹在两次读取之间。
  return readInSnapshot(db, () => {
    if (isSessionPermanentlyDeleted(db, input.sessionID)) return [];
    const rows = db
      .prepare(
        `
        select * from todo
        where session_id = ?
        order by position asc
        `,
      )
      .all(input.sessionID) as unknown as TodoRow[];

    return rows.map(decodeTodoRow);
  });
}

export interface UpdateTodosJournalHook {
  onBegin(): void;
  /** 事务提交前在锁内调用：store 据此追加同事务的 session.touch。 */
  onBeforeCommit(db: DatabaseSync, sessionID: SessionId): void;
}

export function updateTodos(
  db: DatabaseSync,
  input: { sessionID: SessionId; todos: TodoItem[] },
  journalHook?: UpdateTodosJournalHook,
): void {
  assertSessionWritable(db, input.sessionID);
  const now = Date.now();

  db.exec("begin immediate");
  try {
    journalHook?.onBegin();
    db.prepare("delete from todo where session_id = ?").run(input.sessionID);
    if (input.todos.length > 0) {
      const insert = db.prepare(
        `
        insert into todo (
          session_id, content, status, priority, position, time_created, time_updated
        ) values (?, ?, ?, ?, ?, ?, ?)
        `,
      );

      for (const [position, todo] of input.todos.entries()) {
        insert.run(input.sessionID, todo.content, todo.status, todo.priority, position, now, now);
      }
    }
    touchSession(db, input.sessionID, now);
    journalHook?.onBeforeCommit(db, input.sessionID);
    db.exec("commit");
  } catch (error) {
    try {
      if (db.isTransaction) db.exec("rollback");
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], "Todo update rollback failed", {
        cause: error,
      });
    }
    throw error;
  }
}

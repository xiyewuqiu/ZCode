import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { SessionId } from "@zcode/contracts";
import type { SessionStoreDebugCounts } from "../options.js";

export function debugCounts(db: DatabaseSync, sessionID?: SessionId): SessionStoreDebugCounts {
  const scoped = sessionID ? " where session_id = ?" : "";
  const values = sessionID ? [sessionID] : [];
  return {
    sessions: count(db, "session", sessionID ? " where id = ?" : "", values),
    messages: count(db, "message", scoped, values),
    parts: count(db, "part", scoped, values),
    todos: count(db, "todo", scoped, values),
    targets: count(db, "session_target", scoped, values),
    sessionEntries: count(db, "session_entry", scoped, values),
    localSettings: count(db, "local_setting",
      " where not (scope='session' and namespace='session-journal' and key='projection')", []),
    inputHistory: count(db, "input_history", scoped, values),
    modelUsage: count(db, "model_usage", scoped, values),
    toolUsage: count(db, "tool_usage", scoped, values),
    turnUsage: count(db, "turn_usage", scoped, values),
  };
}

function count(db: DatabaseSync, table: string, where: string, values: SQLInputValue[]): number {
  const row = db.prepare(`select count(*) as count from ${table}${where}`).get(...values) as {
    count: number;
  };
  return row.count;
}

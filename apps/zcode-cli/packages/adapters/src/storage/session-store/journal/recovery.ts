import type { DatabaseSync } from "node:sqlite";
import {
  MODEL_USAGE_COLUMNS,
  SESSION_ENTRY_COLUMNS,
  SESSION_INPUT_COLUMNS,
  SESSION_TARGET_COLUMNS,
  TODO_COLUMNS,
  TOOL_USAGE_COLUMNS,
  TURN_USAGE_COLUMNS,
  type MessageRow,
  type ModelUsageRow,
  type PartRow,
  type SessionEntryRow,
  type SessionInputRow,
  type SessionRow,
  type SessionTargetRow,
  type TodoRow,
  type ToolUsageRow,
  type TurnUsageRow,
} from "../rows.js";
import type {
  SessionJournalEntry,
  SessionJournalOp,
  SessionJournalState,
} from "./contract.js";
import type { SessionJournal } from "./store.js";

const SESSION_COLUMNS = [
  "owner_project_path",
  "id",
  "project_id",
  "workspace_id",
  "parent_id",
  "trace_id",
  "task_type",
  "slug",
  "directory",
  "path",
  "title",
  "title_source",
  "title_message_id",
  "version",
  "share_url",
  "summary_additions",
  "summary_deletions",
  "summary_files",
  "summary_diffs",
  "revert",
  "permission",
  "time_created",
  "time_updated",
  "time_title_updated",
  "time_compacting",
  "time_deleted",
  "last_outcome",
] as const;

const SESSION_UPDATE_COLUMNS = SESSION_COLUMNS.filter((column) => column !== "id");

type SqlValue = string | number | null;

function columnValues(row: Record<string, unknown>, columns: readonly string[]): SqlValue[] {
  return columns.map((column) => {
    const value = row[column];
    if (value === undefined || value === null) return null;
    if (typeof value === "string" || typeof value === "number") return value;
    throw new Error(`Unsupported journal row column value: ${column}`);
  });
}

function spreadRow<T>(value: unknown): T | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return { ...(value as Record<string, unknown>) } as T;
}

function spreadRows<T>(values: readonly unknown[]): T[] {
  const rows: T[] = [];
  for (const value of values) {
    const captured = spreadRow<T>(value);
    if (captured) rows.push(captured);
  }
  return rows;
}

export function captureSessionRow(db: DatabaseSync, sessionId: string): SessionRow | undefined {
  return spreadRow<SessionRow>(
    db.prepare("select * from session where id = ?").get(sessionId),
  );
}

export function captureMessageRow(
  db: DatabaseSync,
  sessionId: string,
  messageID: string,
): MessageRow | undefined {
  return spreadRow<MessageRow>(
    db.prepare("select * from message where id = ? and session_id = ?").get(messageID, sessionId),
  );
}

export function capturePartRow(
  db: DatabaseSync,
  sessionId: string,
  messageID: string,
  partID: string,
): PartRow | undefined {
  return spreadRow<PartRow>(
    db
      .prepare("select * from part where id = ? and message_id = ? and session_id = ?")
      .get(partID, messageID, sessionId),
  );
}

export function captureSessionEntryRow(
  db: DatabaseSync,
  sessionId: string,
  entryID: string,
): SessionEntryRow | undefined {
  return spreadRow<SessionEntryRow>(
    db
      .prepare("select * from session_entry where id = ? and session_id = ?")
      .get(entryID, sessionId),
  );
}

export function captureSessionInputRow(
  db: DatabaseSync,
  sessionId: string,
  inputID: string,
): SessionInputRow | undefined {
  return spreadRow<SessionInputRow>(
    db
      .prepare("select * from session_input where id = ? and session_id = ?")
      .get(inputID, sessionId),
  );
}

export function captureTodoRows(db: DatabaseSync, sessionId: string): TodoRow[] {
  return spreadRows<TodoRow>(
    db
      .prepare("select * from todo where session_id = ? order by position asc")
      .all(sessionId) as readonly unknown[],
  );
}

export function captureSessionTargetRow(
  db: DatabaseSync,
  sessionId: string,
): SessionTargetRow | undefined {
  return spreadRow<SessionTargetRow>(
    db.prepare("select * from session_target where session_id = ?").get(sessionId),
  );
}

export function captureModelUsageRow(
  db: DatabaseSync,
  sessionId: string,
  usageID: string,
): ModelUsageRow | undefined {
  return spreadRow<ModelUsageRow>(
    db
      .prepare("select * from model_usage where id = ? and session_id = ?")
      .get(usageID, sessionId),
  );
}

export function captureToolUsageRow(
  db: DatabaseSync,
  sessionId: string,
  usageID: string,
): ToolUsageRow | undefined {
  return spreadRow<ToolUsageRow>(
    db
      .prepare("select * from tool_usage where id = ? and session_id = ?")
      .get(usageID, sessionId),
  );
}

export function captureTurnUsageRow(
  db: DatabaseSync,
  sessionId: string,
  turnID: string,
): TurnUsageRow | undefined {
  return spreadRow<TurnUsageRow>(
    db
      .prepare("select * from turn_usage where session_id = ? and turn_id = ?")
      .get(sessionId, turnID),
  );
}

export function captureSessionTouchTime(
  db: DatabaseSync,
  sessionId: string,
): number | undefined {
  const row = db.prepare("select time_updated from session where id = ?").get(sessionId) as
    | { time_updated: number }
    | undefined;
  return row ? row.time_updated : undefined;
}

export function captureSessionJournalState(
  db: DatabaseSync,
  sessionId: string,
): SessionJournalState {
  const session = captureSessionRow(db, sessionId) ?? null;
  const messages = spreadRows<MessageRow>(
    db
      .prepare(
        `select * from message where session_id = ?
         order by sequence is null, sequence, time_created, rowid`,
      )
      .all(sessionId) as readonly unknown[],
  );
  const parts = spreadRows<PartRow>(
    db
      .prepare(
        `select * from part where session_id = ?
         order by message_id, sequence is null, sequence, time_created, id`,
      )
      .all(sessionId) as readonly unknown[],
  );
  const sessionEntries = spreadRows<SessionEntryRow>(
    db
      .prepare(
        `select * from session_entry where session_id = ?
         order by time_created, rowid`,
      )
      .all(sessionId) as readonly unknown[],
  );
  const sessionInputs = spreadRows<SessionInputRow>(
    db
      .prepare(
        `select * from session_input where session_id = ?
         order by admitted_sequence, rowid`,
      )
      .all(sessionId) as readonly unknown[],
  );
  const todos = captureTodoRows(db, sessionId);
  const sessionTarget = captureSessionTargetRow(db, sessionId) ?? null;
  const modelUsages = spreadRows<ModelUsageRow>(
    db
      .prepare(
        `select * from model_usage where session_id = ?
         order by started_at, id`,
      )
      .all(sessionId) as readonly unknown[],
  );
  const toolUsages = spreadRows<ToolUsageRow>(
    db
      .prepare(
        `select * from tool_usage where session_id = ?
         order by started_at, id`,
      )
      .all(sessionId) as readonly unknown[],
  );
  const turnUsages = spreadRows<TurnUsageRow>(
    db
      .prepare(
        `select * from turn_usage where session_id = ?
         order by started_at, turn_id`,
      )
      .all(sessionId) as readonly unknown[],
  );
  return {
    session,
    messages,
    parts,
    sessionEntries,
    sessionInputs,
    todos,
    sessionTarget,
    modelUsages,
    toolUsages,
    turnUsages,
  };
}

export function captureSessionPutOps(db: DatabaseSync, sessionId: string): SessionJournalOp[] {
  const row = captureSessionRow(db, sessionId);
  return row ? [{ kind: "session.put", row }] : [];
}

/** 只记录 session 行的 touch 时间；不替已迁移表生成整行事实。 */
export function captureSessionTouchOps(db: DatabaseSync, sessionId: string): SessionJournalOp[] {
  const touch = captureSessionTouchTime(db, sessionId);
  return touch !== undefined ? [{ kind: "session.touch", timeUpdated: touch }] : [];
}

export function captureSessionEntryPutOps(
  db: DatabaseSync,
  sessionId: string,
  entryID: string,
): SessionJournalOp[] {
  const row = captureSessionEntryRow(db, sessionId, entryID);
  return row ? [{ kind: "session_entry.put", row }] : [];
}

/** session_entry 写入的完整 ops：整行 put 必填，touchSession 决定是否附带 session.touch。 */
export function captureSessionEntryWriteOps(
  db: DatabaseSync,
  sessionId: string,
  entryID: string,
  touchSession: boolean,
): SessionJournalOp[] {
  const ops = captureSessionEntryPutOps(db, sessionId, entryID);
  if (touchSession) ops.push(...captureSessionTouchOps(db, sessionId));
  return ops;
}

export function captureSessionInputPutOps(
  db: DatabaseSync,
  sessionId: string,
  inputID: string,
): SessionJournalOp[] {
  const row = captureSessionInputRow(db, sessionId, inputID);
  return row ? [{ kind: "session_input.put", row }] : [];
}

export function captureTodoReplaceOps(db: DatabaseSync, sessionId: string): SessionJournalOp[] {
  return [
    { kind: "todo.replace", rows: captureTodoRows(db, sessionId) },
    ...captureSessionTouchOps(db, sessionId),
  ];
}

export function captureModelUsagePutOps(
  db: DatabaseSync,
  sessionId: string,
  usageID: string,
): SessionJournalOp[] {
  const row = captureModelUsageRow(db, sessionId, usageID);
  return row ? [{ kind: "model_usage.put", row }] : [];
}

export function captureToolUsagePutOps(
  db: DatabaseSync,
  sessionId: string,
  usageID: string,
): SessionJournalOp[] {
  const row = captureToolUsageRow(db, sessionId, usageID);
  return row ? [{ kind: "tool_usage.put", row }] : [];
}

export function captureTurnUsagePutOps(
  db: DatabaseSync,
  sessionId: string,
  turnID: string,
): SessionJournalOp[] {
  const row = captureTurnUsageRow(db, sessionId, turnID);
  return row ? [{ kind: "turn_usage.put", row }] : [];
}

/** 捕获会话当前完整投影行（session + 消息 + part + 会话自有表），用于 fork 等批量创建一条原子条目。 */
export function captureFullSessionJournalOps(
  db: DatabaseSync,
  sessionId: string,
): SessionJournalOp[] {
  const state = captureSessionJournalState(db, sessionId);
  const ops: SessionJournalOp[] = [];
  if (state.session) ops.push({ kind: "session.put", row: state.session });
  for (const row of state.messages) ops.push({ kind: "message.put", row });
  for (const row of state.parts) ops.push({ kind: "part.put", row });
  for (const row of state.sessionEntries) ops.push({ kind: "session_entry.put", row });
  for (const row of state.sessionInputs) ops.push({ kind: "session_input.put", row });
  if (state.todos.length > 0) ops.push({ kind: "todo.replace", rows: state.todos });
  if (state.sessionTarget) ops.push({ kind: "session_target.put", row: state.sessionTarget });
  for (const row of state.modelUsages) ops.push({ kind: "model_usage.put", row });
  for (const row of state.toolUsages) ops.push({ kind: "tool_usage.put", row });
  for (const row of state.turnUsages) ops.push({ kind: "turn_usage.put", row });
  return ops;
}

export function captureMessageWriteOps(
  db: DatabaseSync,
  sessionId: string,
  messageID: string,
): SessionJournalOp[] {
  const ops: SessionJournalOp[] = [];
  const row = captureMessageRow(db, sessionId, messageID);
  if (row) ops.push({ kind: "message.put", row });
  const touch = captureSessionTouchTime(db, sessionId);
  if (touch !== undefined) ops.push({ kind: "session.touch", timeUpdated: touch });
  return ops;
}

export function capturePartWriteOps(
  db: DatabaseSync,
  sessionId: string,
  messageID: string,
  partID: string,
): SessionJournalOp[] {
  const ops: SessionJournalOp[] = [];
  const row = capturePartRow(db, sessionId, messageID, partID);
  if (row) ops.push({ kind: "part.put", row });
  const touch = captureSessionTouchTime(db, sessionId);
  if (touch !== undefined) ops.push({ kind: "session.touch", timeUpdated: touch });
  return ops;
}

export type JournalTouchedRow =
  | { kind: "message"; messageID: string }
  | { kind: "part"; messageID: string; partID: string }
  | { kind: "session_entry"; entryID: string }
  | { kind: "session_input"; inputID: string };

/** 批量入口（promote/bundle/permission）在一次事务里写入多行后统一捕获，末尾补一条 session.touch。 */
export function captureTouchedJournalOps(
  db: DatabaseSync,
  sessionId: string,
  touched: readonly JournalTouchedRow[],
): SessionJournalOp[] {
  const ops: SessionJournalOp[] = [];
  const seen = new Set<string>();
  for (const item of touched) {
    if (item.kind === "message") {
      const key = `message:${item.messageID}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const row = captureMessageRow(db, sessionId, item.messageID);
      if (row) ops.push({ kind: "message.put", row });
    } else if (item.kind === "part") {
      const key = `part:${item.messageID}:${item.partID}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const row = capturePartRow(db, sessionId, item.messageID, item.partID);
      if (row) ops.push({ kind: "part.put", row });
    } else if (item.kind === "session_entry") {
      const key = `session_entry:${item.entryID}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const row = captureSessionEntryRow(db, sessionId, item.entryID);
      if (row) ops.push({ kind: "session_entry.put", row });
    } else {
      const key = `session_input:${item.inputID}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const row = captureSessionInputRow(db, sessionId, item.inputID);
      if (row) ops.push({ kind: "session_input.put", row });
    }
  }
  const touch = captureSessionTouchTime(db, sessionId);
  if (touch !== undefined) ops.push({ kind: "session.touch", timeUpdated: touch });
  return ops;
}

function sessionRowExists(db: DatabaseSync, id: string): boolean {
  return Boolean(db.prepare("select 1 from session where id = ?").get(id));
}

function messageRowExists(db: DatabaseSync, id: string): boolean {
  return Boolean(db.prepare("select 1 from message where id = ?").get(id));
}

function partRowExists(db: DatabaseSync, id: string): boolean {
  return Boolean(db.prepare("select 1 from part where id = ?").get(id));
}

function insertSessionRow(db: DatabaseSync, row: SessionRow): void {
  db.prepare(
    `insert into session (${SESSION_COLUMNS.join(",")})
     values (${SESSION_COLUMNS.map(() => "?").join(",")})`,
  ).run(...columnValues(row as unknown as Record<string, unknown>, SESSION_COLUMNS));
}

export function upsertSessionRow(db: DatabaseSync, row: SessionRow): void {
  if (!sessionRowExists(db, row.id)) {
    insertSessionRow(db, row);
    return;
  }
  db.prepare(
    `update session set ${SESSION_UPDATE_COLUMNS.map((column) => `${column} = ?`).join(", ")}
     where id = ?`,
  ).run(
    ...columnValues(row as unknown as Record<string, unknown>, SESSION_UPDATE_COLUMNS),
    row.id,
  );
}

function insertMessageRow(db: DatabaseSync, row: MessageRow): void {
  db.prepare(
    `insert into message (id, session_id, time_created, time_updated, data, sequence)
     values (?, ?, ?, ?, ?, ?)`,
  ).run(row.id, row.session_id, row.time_created, row.time_updated, row.data, row.sequence);
  // sequence_autofill 触发器会把 NULL 改写成 max+1；历史 NULL sequence 必须原样保留。
  if (row.sequence === null) {
    db.prepare("update message set sequence = null where id = ?").run(row.id);
  }
}

export function upsertMessageRow(db: DatabaseSync, row: MessageRow): void {
  if (!messageRowExists(db, row.id)) {
    insertMessageRow(db, row);
    return;
  }
  db.prepare(
    `update message
     set session_id = ?, time_created = ?, time_updated = ?, data = ?, sequence = ?
     where id = ?`,
  ).run(row.session_id, row.time_created, row.time_updated, row.data, row.sequence, row.id);
}

function insertPartRow(db: DatabaseSync, row: PartRow): void {
  db.prepare(
    `insert into part (id, message_id, session_id, time_created, time_updated, data, sequence)
     values (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.message_id,
    row.session_id,
    row.time_created,
    row.time_updated,
    row.data,
    row.sequence,
  );
  if (row.sequence === null) {
    db.prepare("update part set sequence = null where id = ?").run(row.id);
  }
}

export function upsertPartRow(db: DatabaseSync, row: PartRow): void {
  if (!partRowExists(db, row.id)) {
    insertPartRow(db, row);
    return;
  }
  db.prepare(
    `update part
     set message_id = ?, session_id = ?, time_created = ?, time_updated = ?, data = ?, sequence = ?
     where id = ?`,
  ).run(
    row.message_id,
    row.session_id,
    row.time_created,
    row.time_updated,
    row.data,
    row.sequence,
    row.id,
  );
}

function insertColumnRow(
  db: DatabaseSync,
  table: string,
  columns: readonly string[],
  row: Record<string, unknown>,
): void {
  db.prepare(
    `insert into ${table} (${columns.join(",")})
     values (${columns.map(() => "?").join(",")})`,
  ).run(...columnValues(row, columns));
}

function upsertColumnRow(
  db: DatabaseSync,
  table: string,
  columns: readonly string[],
  conflictColumns: readonly string[],
  row: Record<string, unknown>,
): void {
  const updateColumns = columns.filter((column) => !conflictColumns.includes(column));
  db.prepare(
    `insert into ${table} (${columns.join(",")})
     values (${columns.map(() => "?").join(",")})
     on conflict(${conflictColumns.join(",")}) do update set
       ${updateColumns.map((column) => `${column} = excluded.${column}`).join(", ")}`,
  ).run(...columnValues(row, columns));
}

function insertIfMissing(
  db: DatabaseSync,
  existsSql: string,
  existsArgs: readonly SqlValue[],
  table: string,
  columns: readonly string[],
  row: Record<string, unknown>,
): void {
  if (db.prepare(existsSql).get(...existsArgs)) return;
  insertColumnRow(db, table, columns, row);
}

/** 快照只补缺失行，不覆盖 SQLite 中已经更新的行（未迁移写入面可能领先于快照）。 */
export function applyJournalSnapshotState(db: DatabaseSync, state: SessionJournalState): void {
  if (state.session && !sessionRowExists(db, state.session.id)) {
    insertSessionRow(db, state.session);
  }
  for (const message of state.messages) {
    if (!messageRowExists(db, message.id)) insertMessageRow(db, message);
  }
  for (const part of state.parts) {
    if (!partRowExists(db, part.id)) insertPartRow(db, part);
  }
  for (const row of state.sessionEntries) {
    insertIfMissing(
      db,
      "select 1 from session_entry where id = ?",
      [row.id],
      "session_entry",
      SESSION_ENTRY_COLUMNS,
      row as unknown as Record<string, unknown>,
    );
  }
  for (const row of state.sessionInputs) {
    insertIfMissing(
      db,
      "select 1 from session_input where id = ?",
      [row.id],
      "session_input",
      SESSION_INPUT_COLUMNS,
      row as unknown as Record<string, unknown>,
    );
  }
  for (const row of state.todos) {
    insertIfMissing(
      db,
      "select 1 from todo where session_id = ? and position = ?",
      [row.session_id, row.position],
      "todo",
      TODO_COLUMNS,
      row as unknown as Record<string, unknown>,
    );
  }
  if (state.sessionTarget) {
    const row = state.sessionTarget;
    insertIfMissing(
      db,
      "select 1 from session_target where session_id = ?",
      [row.session_id],
      "session_target",
      SESSION_TARGET_COLUMNS,
      row as unknown as Record<string, unknown>,
    );
  }
  for (const row of state.modelUsages) {
    insertIfMissing(
      db,
      "select 1 from model_usage where id = ?",
      [row.id],
      "model_usage",
      MODEL_USAGE_COLUMNS,
      row as unknown as Record<string, unknown>,
    );
  }
  for (const row of state.toolUsages) {
    insertIfMissing(
      db,
      "select 1 from tool_usage where id = ?",
      [row.id],
      "tool_usage",
      TOOL_USAGE_COLUMNS,
      row as unknown as Record<string, unknown>,
    );
  }
  for (const row of state.turnUsages) {
    insertIfMissing(
      db,
      "select 1 from turn_usage where session_id = ? and turn_id = ?",
      [row.session_id, row.turn_id],
      "turn_usage",
      TURN_USAGE_COLUMNS,
      row as unknown as Record<string, unknown>,
    );
  }
}

export function applyJournalEntryToDatabase(db: DatabaseSync, entry: SessionJournalEntry): void {
  const sessionId = entry.sessionId;
  for (const op of entry.ops) {
    switch (op.kind) {
      case "session.put":
        upsertSessionRow(db, op.row);
        break;
      case "session.touch":
        db.prepare(
          "update session set time_updated = max(time_updated, ?) where id = ?",
        ).run(op.timeUpdated, sessionId);
        break;
      case "message.put":
        upsertMessageRow(db, op.row);
        break;
      case "message.remove":
        db.prepare("delete from part where message_id = ? and session_id = ?").run(
          op.messageID,
          sessionId,
        );
        db.prepare("delete from message where id = ? and session_id = ?").run(
          op.messageID,
          sessionId,
        );
        break;
      case "part.put":
        upsertPartRow(db, op.row);
        break;
      case "part.remove":
        db.prepare(
          "delete from part where id = ? and message_id = ? and session_id = ?",
        ).run(op.partID, op.messageID, sessionId);
        break;
      case "session_entry.put":
        upsertColumnRow(
          db,
          "session_entry",
          SESSION_ENTRY_COLUMNS,
          ["id"],
          op.row as unknown as Record<string, unknown>,
        );
        break;
      case "session_entry.remove":
        db.prepare("delete from session_entry where id = ? and session_id = ?").run(
          op.entryID,
          sessionId,
        );
        break;
      case "session_input.put":
        upsertColumnRow(
          db,
          "session_input",
          SESSION_INPUT_COLUMNS,
          ["id"],
          op.row as unknown as Record<string, unknown>,
        );
        break;
      case "session_input.remove":
        db.prepare("delete from session_input where id = ? and session_id = ?").run(
          op.inputID,
          sessionId,
        );
        break;
      case "todo.replace":
        db.prepare("delete from todo where session_id = ?").run(sessionId);
        for (const row of op.rows) {
          insertColumnRow(db, "todo", TODO_COLUMNS, row as unknown as Record<string, unknown>);
        }
        break;
      case "session_target.put":
        upsertColumnRow(
          db,
          "session_target",
          SESSION_TARGET_COLUMNS,
          ["session_id"],
          op.row as unknown as Record<string, unknown>,
        );
        break;
      case "session_target.remove":
        db.prepare("delete from session_target where session_id = ?").run(sessionId);
        break;
      case "model_usage.put":
        upsertColumnRow(
          db,
          "model_usage",
          MODEL_USAGE_COLUMNS,
          ["id"],
          op.row as unknown as Record<string, unknown>,
        );
        break;
      case "model_usage.remove":
        db.prepare("delete from model_usage where id = ? and session_id = ?").run(
          op.usageID,
          sessionId,
        );
        break;
      case "tool_usage.put":
        upsertColumnRow(
          db,
          "tool_usage",
          TOOL_USAGE_COLUMNS,
          ["id"],
          op.row as unknown as Record<string, unknown>,
        );
        break;
      case "tool_usage.remove":
        db.prepare("delete from tool_usage where id = ? and session_id = ?").run(
          op.usageID,
          sessionId,
        );
        break;
      case "turn_usage.put":
        upsertColumnRow(
          db,
          "turn_usage",
          TURN_USAGE_COLUMNS,
          ["session_id", "turn_id"],
          op.row as unknown as Record<string, unknown>,
        );
        break;
      case "turn_usage.remove":
        db.prepare("delete from turn_usage where session_id = ? and turn_id = ?").run(
          sessionId,
          op.turnID,
        );
        break;
    }
  }
}

export interface SessionJournalRecoverySummary {
  recoveredSessions: number;
  replayedEntries: number;
  truncatedSessions: number;
}

/**
 * 打开数据库后、对外可用前执行恢复：
 * 快照只补缺失行 → 在单个事务内按 seq 升序重放 seq > max(snapshotSeq, ackedSeq) 的条目 → 更新 ack。
 */
export function recoverSessionJournal(
  db: DatabaseSync,
  journal: SessionJournal,
): SessionJournalRecoverySummary {
  let recoveredSessions = 0;
  let replayedEntries = 0;
  let truncatedSessions = 0;
  for (const sessionId of journal.sessionIds()) {
    const loaded = journal.loadPendingRecovery(sessionId);
    if (!loaded) continue;
    if (loaded.truncatedInvalidTail) truncatedSessions += 1;
    const applied = Math.max(loaded.snapshotSeq, loaded.ackedSeq);
    const pending = loaded.entries.filter((entry) => entry.seq > applied);
    if (pending.length === 0) continue;
    db.exec("begin immediate");
    try {
      applyJournalSnapshotState(db, loaded.snapshotState);
      for (const entry of pending) applyJournalEntryToDatabase(db, entry);
      db.exec("commit");
    } catch (error) {
      try {
        if (db.isTransaction) db.exec("rollback");
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], "Session journal recovery rollback failed", {
          cause: error,
        });
      }
      throw error;
    }
    // ack 只加速下次恢复，不产生事实；meta 写失败不能让已完成的 DB 前滚导致打开失败。
    try {
      journal.acknowledge(sessionId, loaded.lastSeq);
    } catch {
      /* 下次打开按旧 ack 幂等重放。 */
    }
    journal.maybeCompact(sessionId);
    recoveredSessions += 1;
    replayedEntries += pending.length;
  }
  return { recoveredSessions, replayedEntries, truncatedSessions };
}

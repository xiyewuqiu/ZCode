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
  SessionJournalLoaded,
  SessionJournalOp,
  SessionJournalState,
  SessionJournalWatermark,
} from "./contract.js";
import {
  captureSessionJournalState,
  compactProjectedJournals,
  projectedSessionIds,
  readJournalWatermark,
  repairInterruptedTails,
  stageJournalWatermark,
  type SessionJournal,
} from "./store.js";
import {
  MESSAGE_ROW_COLUMNS,
  PART_ROW_COLUMNS,
  SESSION_ROW_COLUMNS,
  applyJournalEntry,
  assertPendingProjection,
  journalOpOwnershipError,
  projectionDigest,
  stableStringify,
} from "./codecs.js";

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

export { captureSessionJournalState } from "./store.js";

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
  return fullSessionOps(captureSessionJournalState(db, sessionId));
}

function fullSessionOps(state: SessionJournalState): SessionJournalOp[] {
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
      // part.id 是全局主键；拼接两个可含冒号的 ID 会把不同分片当成同一行。
      const key = `part:${item.partID}`;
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

export function upsertSessionRow(db: DatabaseSync, row: SessionRow): void {
  upsertColumnRow(db, "session", SESSION_ROW_COLUMNS, ["id"], row);
}

export function upsertMessageRow(db: DatabaseSync, row: MessageRow): void {
  upsertColumnRow(db, "message", MESSAGE_ROW_COLUMNS, ["id"], row);
  // sequence_autofill 触发器会把 NULL 改写成 max+1；历史 NULL sequence 必须原样保留。
  if (row.sequence === null) db.prepare("update message set sequence = null where id = ?").run(row.id);
}

export function upsertPartRow(db: DatabaseSync, row: PartRow): void {
  // 外键只验证 message.id，不能据此推断分片的 session_id 也和父消息一致。
  if (!db.prepare("select 1 from message where id=? and session_id=?").get(row.message_id, row.session_id)) {
    throw new Error("Session journal part parent owner mismatch");
  }
  // 修复依据：在线 savePart 的冲突条件同时锁定 message_id/session_id；回放若只检查父行存在，
  // 就会把同会话的既有分片改绑到另一条消息，导致 live/replay 两套归属规则不一致。
  const existing = db.prepare("select message_id, session_id from part where id=?").get(row.id) as
    | { message_id: string; session_id: string }
    | undefined;
  if (existing && (existing.message_id !== row.message_id || existing.session_id !== row.session_id)) {
    throw new Error("Session journal part identity mismatch");
  }
  upsertColumnRow(db, "part", PART_ROW_COLUMNS, ["id"], row);
  if (row.sequence === null) db.prepare("update part set sequence = null where id = ?").run(row.id);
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
  row: object,
  previousOwner?: string,
): void {
  const updateColumns = columns.filter((column) => !conflictColumns.includes(column));
  const values = columnValues(row as Record<string, unknown>, columns);
  let binding = "";
  if (columns.includes("session_id") && !conflictColumns.includes("session_id")) {
    // 全局主键冲突不是转移授权。只有同批旧 owner 的 remove 才能允许对应 entry/usage 改绑。
    binding = ` where ${table}.session_id in (excluded.session_id, ?)`;
    values.push(previousOwner ?? null);
    if (table === "part") binding += " and part.message_id = excluded.message_id";
  }
  const result = db.prepare(
    `insert into ${table} (${columns.join(",")})
     values (${columns.map(() => "?").join(",")})
     on conflict(${conflictColumns.join(",")}) do update set
       ${updateColumns.map((column) => `${column} = excluded.${column}`).join(", ")}${binding}`,
  ).run(...values);
  if (!result.changes) throw new Error("Session journal projection owner mismatch");
}

/** 已有投影中缺失的行可能已被删除；绝不能用旧快照逐行补回。 */
export function applyJournalSnapshotState(db: DatabaseSync, state: SessionJournalState): void {
  if (!state.session || sessionRowExists(db, state.session.id)) return;
  for (const [table, rows] of [
    ["message", state.messages], ["part", state.parts], ["session_entry", state.sessionEntries],
    ["session_input", state.sessionInputs], ["model_usage", state.modelUsages], ["tool_usage", state.toolUsages],
  ] as const) {
    const exists = db.prepare(`select 1 from ${table} where id = ?`);
    for (const row of rows) {
      if (exists.get(row.id)) throw new Error("Session journal snapshot owner conflict");
    }
  }
  projectOps(db, state.session.id, fullSessionOps(state));
}

export function applyJournalEntryToDatabase(
  db: DatabaseSync,
  entry: SessionJournalEntry,
  batch: readonly SessionJournalEntry[] = [entry],
  settledInputs?: ReadonlySet<string>,
): void {
  if (!db.isTransaction) throw new Error("Session journal replay requires a projection transaction");
  const position = readJournalWatermark(db, entry.sessionId);
  if (position && entry.seq <= position.seq) {
    if (entry.seq === position.seq && entry.checksum !== position.checksum) throw new Error("Session journal watermark mismatch");
    return;
  }
  if (entry.batch && entry.batch.size !== batch.length) throw new Error("Incomplete session journal batch");
  // 游标落后不代表每一行都落后。同批还有消息要恢复时，也不能将已经核对过的终态输入重新准入。
  const ops = settledInputs?.size ? entry.ops.filter((op) => {
    if (op.kind === "session_input.put") return !settledInputs.has(op.row.id);
    if (op.kind === "session_input.remove") return !settledInputs.has(op.inputID);
    return true;
  }) : entry.ops;
  projectOps(db, entry.sessionId, ops, batch);
}

function projectOps(
  db: DatabaseSync,
  sessionId: string,
  ops: SessionJournalOp[],
  batch: readonly SessionJournalEntry[] = [],
): void {
  for (const op of ops) {
    if (journalOpOwnershipError(sessionId, op)) throw new Error("Session journal op owner mismatch");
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
        if (db.prepare("select 1 from part where message_id=? and session_id<>?").get(op.messageID, sessionId) &&
          captureMessageRow(db, sessionId, op.messageID)) throw new Error("Session journal cascade owner mismatch");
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
      case "model_usage.put":
      case "tool_usage.put": {
        const [table, columns] = op.kind === "session_entry.put" ? ["session_entry", SESSION_ENTRY_COLUMNS] as const
          : op.kind === "model_usage.put" ? ["model_usage", MODEL_USAGE_COLUMNS] as const
          : ["tool_usage", TOOL_USAGE_COLUMNS] as const;
        const previous = batch.find((member) => member.sessionId !== sessionId && member.ops.some((remove) => {
          if (remove.kind === "session_entry.remove") return table === "session_entry" && remove.entryID === op.row.id;
          return (remove.kind === "model_usage.remove" || remove.kind === "tool_usage.remove") &&
            remove.kind === `${table}.remove` && remove.usageID === op.row.id;
        }));
        upsertColumnRow(db, table, columns, ["id"], op.row, previous?.sessionId);
        break;
      }
      case "session_entry.remove":
        db.prepare("delete from session_entry where id = ? and session_id = ?").run(
          op.entryID,
          sessionId,
        );
        break;
      case "session_input.put": {
        const existing = captureSessionInputRow(db, sessionId, op.row.id);
        if (existing && existing.status !== "admitted") {
          if (stableStringify(existing) !== stableStringify(op.row)) throw new Error("Session journal terminal input conflict");
          break;
        }
        upsertColumnRow(db, "session_input", SESSION_INPUT_COLUMNS, ["id"], op.row);
        break;
      }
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
        upsertColumnRow(db, "session_target", SESSION_TARGET_COLUMNS, ["session_id"], op.row);
        break;
      case "session_target.remove":
        db.prepare("delete from session_target where session_id = ?").run(sessionId);
        break;
      case "model_usage.remove":
        db.prepare("delete from model_usage where id = ? and session_id = ?").run(
          op.usageID,
          sessionId,
        );
        break;
      case "tool_usage.remove":
        db.prepare("delete from tool_usage where id = ? and session_id = ?").run(
          op.usageID,
          sessionId,
        );
        break;
      case "turn_usage.put":
        upsertColumnRow(db, "turn_usage", TURN_USAGE_COLUMNS, ["session_id", "turn_id"], op.row);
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

interface RecoveryPlan {
  loaded: SessionJournalLoaded;
  restoreSnapshot: boolean;
  pending: SessionJournalEntry[];
  materialized: boolean;
  expectedDigest: string;
  settledInputs?: ReadonlySet<string>;
  position?: SessionJournalWatermark;
}

function planRecovery(
  db: DatabaseSync,
  loaded: SessionJournalLoaded,
  watermark: SessionJournalWatermark | null,
): RecoveryPlan | undefined {
  const { sessionId, snapshotState, snapshotSeq, snapshotEntryChecksum, entries, lastSeq } = loaded;
  const exists = sessionRowExists(db, sessionId);
  if (watermark && !exists) throw new Error("Session journal watermark has no projection");
  const restoreSnapshot = !exists && snapshotState.session !== null;
  if (!restoreSnapshot && !loaded.missingSnapshot && lastSeq === (watermark?.seq ?? 0)) return;
  const position = entries.at(-1) ?? (snapshotEntryChecksum ? { seq: snapshotSeq, checksum: snapshotEntryChecksum } : undefined);
  if (lastSeq > 0 && !position) throw new Error("Missing session journal snapshot boundary");
  const applied = (watermark?.seq ?? snapshotSeq) - snapshotSeq;
  const pending = entries.slice(applied);
  if (!exists) return { loaded, restoreSnapshot, pending, position, materialized: false, expectedDigest: projectionDigest(loaded.state) };

  const current = captureSessionJournalState(db, sessionId);
  let materialized: boolean;
  if (!watermark) {
    // 旧 ack 不能证明 SQL 已提交。即使终态一致，也要保留成员用于批次完整性校验。
    const digest = projectionDigest(current);
    materialized = digest === projectionDigest(loaded.state);
    if (!materialized && (entries.length !== 1 || !snapshotState.session || digest !== projectionDigest(snapshotState))) {
      throw new Error("Session journal projection has no verified watermark");
    }
  } else {
    const before = entries.slice(0, applied).reduce(applyJournalEntry, snapshotState);
    if (loaded.missingSnapshot && projectionDigest(current) !== projectionDigest(before)) {
      throw new Error("Missing session journal snapshot for nonempty projection baseline");
    }
    if (!pending.length) return;
    materialized = assertPendingProjection(current, before, loaded.state, pending);
  }
  // 预期值从真实 SQL 前态归约，保留未触及的行和更大的 touch，不能按旧快照补回已删除的行。
  const expected = materialized ? current : pending.reduce(applyJournalEntry, current);
  const terminal = new Map(current.sessionInputs.filter((row) => row.status !== "admitted").map((row) => [row.id, row]));
  const settledInputs = new Set(expected.sessionInputs.filter((row) =>
    terminal.has(row.id) && stableStringify(terminal.get(row.id)) === stableStringify(row)).map((row) => row.id));
  return { loaded, restoreSnapshot, pending, position, materialized, settledInputs, expectedDigest: projectionDigest(expected) };
}

interface RecoveryBatch {
  entries: SessionJournalEntry[];
  next: RecoveryBatch[];
  waiting: number;
}

/** 每会话 seq 只约束本会话；同批次共享一个节点，不能以文件名排序决定多次改绑的输赢。 */
function orderedRecoveryBatches(plans: readonly RecoveryPlan[]): RecoveryBatch[] {
  const groups = new Map<string, RecoveryBatch>();
  const batches: RecoveryBatch[] = [];
  for (const { pending } of plans) {
    let previous: RecoveryBatch | undefined;
    for (const entry of pending) {
      const { batch } = entry;
      let group = batch && groups.get(batch.id);
      if (!group) {
        group = { entries: [], next: [], waiting: 0 };
        if (batch) groups.set(batch.id, group);
        batches.push(group);
      }
      group.entries.push(entry);
      if (previous) {
        previous.next.push(group);
        group.waiting++;
      }
      previous = group;
    }
  }
  for (const { entries } of groups.values()) {
    const size = entries[0]!.batch!.size;
    if (size !== entries.length) throw new Error("Incomplete session journal batch");
    entries.sort((a, b) => a.batch!.index - b.batch!.index);
    if (new Set(entries.map((entry) => entry.sessionId)).size !== size ||
      entries.some(({ batch }, i) => batch?.size !== size || batch.index !== i)) {
      throw new Error("Inconsistent session journal batch");
    }
  }
  const ordered = batches.filter((batch) => !batch.waiting);
  for (const batch of ordered) {
    for (const next of batch.next) if (--next.waiting === 0) ordered.push(next);
  }
  if (ordered.length !== batches.length) throw new Error("Cyclic session journal batch order");
  return ordered;
}

/** 水位和投影必须共用同一事务；未记录的部分 fork 不能被当作已执行命令。 */
export function recoverSessionJournal(
  db: DatabaseSync,
  journal: SessionJournal,
  signal?: AbortSignal,
): SessionJournalRecoverySummary {
  const plans: RecoveryPlan[] = [];
  const due: string[] = [];
  const tails: SessionJournalLoaded[] = [];
  let replayedEntries = 0;
  signal?.throwIfAborted();
  db.exec("begin immediate");
  try {
    const ids = new Set([...journal.sessionIds(), ...projectedSessionIds(db)]);
    const deleting = db.prepare("select 1 from session_purge where session_id=?");
    for (const id of ids) {
      signal?.throwIfAborted();
      if (deleting.get(id)) continue;
      if (!journal.hasSession(id)) throw new Error("Missing session journal for committed watermark");
      const watermark = readJournalWatermark(db, id);
      journal.release(id);
      const loaded = journal.loadForProjection(id, watermark);
      if (loaded.interruptedTail) tails.push(loaded);
      const plan = planRecovery(db, loaded, watermark);
      if (plan) plans.push(plan);
      if (journal.needsCompaction(id)) due.push(id);
      else journal.release(id);
    }
    const batches = orderedRecoveryBatches(plans);
    for (const { loaded, restoreSnapshot } of plans) {
      signal?.throwIfAborted();
      if (restoreSnapshot) applyJournalSnapshotState(db, loaded.snapshotState);
    }
    const bySession = new Map(plans.map((plan) => [plan.loaded.sessionId, plan]));
    const active = new Set(plans.filter((plan) => !plan.materialized).map((plan) => plan.loaded.sessionId));
    for (const { entries } of batches) {
      signal?.throwIfAborted();
      // 整批已物化只补水位。A→B→C 时 B 的前后态都为空，但仍须串起中间两次移交。
      if (!entries.some((entry) => active.has(entry.sessionId))) continue;
      for (const entry of entries) {
        const plan = bySession.get(entry.sessionId)!;
        if (plan.materialized && plan.pending.length === 1) continue;
        active.add(entry.sessionId);
        applyJournalEntryToDatabase(db, entry, entries, plan.settledInputs);
        replayedEntries++;
      }
    }
    for (const { loaded, position, expectedDigest } of plans) {
      const actual = captureSessionJournalState(db, loaded.sessionId);
      if (!actual.session || projectionDigest(actual) !== expectedDigest) {
        throw new Error("Session journal projection differs from the recovered facts");
      }
      if (position) stageJournalWatermark(db, loaded.sessionId, position);
    }
    signal?.throwIfAborted();
    db.exec("commit");
  } catch (error) {
    try {
      if (db.isTransaction) db.exec("rollback");
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], "Session journal recovery rollback failed", { cause: error });
    }
    throw error;
  }
  // 在 SQL 提交前清尾，会让后续批次失败或取消时丢失原始恢复证据。
  const truncatedSessions = repairInterruptedTails(db, journal, tails);
  compactProjectedJournals(db, journal, due);
  for (const id of due) journal.release(id);
  for (const tail of tails) journal.release(tail.sessionId);
  return { recoveredSessions: plans.length, replayedEntries, truncatedSessions };
}

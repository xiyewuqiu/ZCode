import { createHash } from "node:crypto";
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
import {
  SESSION_JOURNAL_FORMAT_VERSION,
  emptyJournalState,
  type SessionJournalEntry,
  type SessionJournalOp,
  type SessionJournalRecord,
  type SessionJournalSnapshot,
  type SessionJournalSnapshotData,
  type SessionJournalState,
} from "./contract.js";

type StoredValue = string | number | null;
type StoredObject = Record<string, StoredValue>;

const SESSION_ROW_COLUMNS = [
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

const MESSAGE_ROW_COLUMNS = [
  "id",
  "session_id",
  "sequence",
  "time_created",
  "time_updated",
  "data",
] as const;

const PART_ROW_COLUMNS = [
  "id",
  "message_id",
  "session_id",
  "sequence",
  "time_created",
  "time_updated",
  "data",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStoredValue(value: unknown): value is StoredValue {
  if (value === null || typeof value === "string") return true;
  return typeof value === "number" && Number.isFinite(value);
}

function normalizeRow(value: unknown, columns: readonly string[]): StoredObject | null {
  if (!isRecord(value)) return null;
  const row: StoredObject = {};
  for (const column of columns) {
    if (!Object.prototype.hasOwnProperty.call(value, column)) return null;
    const field = value[column];
    if (!isStoredValue(field)) return null;
    row[column] = field;
  }
  return row;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) sorted[key] = stableValue(value[key]);
    return sorted;
  }
  return value;
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(stableValue(value)) ?? "null";
}

export function checksumOf(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

function cloneRow<T>(row: T): T {
  return { ...(row as unknown as Record<string, unknown>) } as T;
}

function normalizeRowList(
  value: unknown,
  columns: readonly string[],
): StoredObject[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const rows: StoredObject[] = [];
  for (const candidate of value) {
    const row = normalizeRow(candidate, columns);
    if (!row) return null;
    rows.push(row);
  }
  return rows;
}

function normalizeOp(value: unknown): SessionJournalOp | null {
  if (!isRecord(value)) return null;
  if (value.kind === "session.put") {
    const row = normalizeRow(value.row, SESSION_ROW_COLUMNS);
    return row ? { kind: "session.put", row: row as unknown as SessionRow } : null;
  }
  if (value.kind === "session.touch") {
    const timeUpdated = value.timeUpdated;
    return typeof timeUpdated === "number" && Number.isFinite(timeUpdated)
      ? { kind: "session.touch", timeUpdated }
      : null;
  }
  if (value.kind === "message.put") {
    const row = normalizeRow(value.row, MESSAGE_ROW_COLUMNS);
    return row ? { kind: "message.put", row: row as unknown as MessageRow } : null;
  }
  if (value.kind === "message.remove") {
    return typeof value.messageID === "string" && value.messageID.length > 0
      ? { kind: "message.remove", messageID: value.messageID }
      : null;
  }
  if (value.kind === "part.put") {
    const row = normalizeRow(value.row, PART_ROW_COLUMNS);
    return row ? { kind: "part.put", row: row as unknown as PartRow } : null;
  }
  if (value.kind === "part.remove") {
    return typeof value.messageID === "string" &&
      value.messageID.length > 0 &&
      typeof value.partID === "string" &&
      value.partID.length > 0
      ? { kind: "part.remove", messageID: value.messageID, partID: value.partID }
      : null;
  }
  if (value.kind === "session_entry.put") {
    const row = normalizeRow(value.row, SESSION_ENTRY_COLUMNS);
    return row ? { kind: "session_entry.put", row: row as unknown as SessionEntryRow } : null;
  }
  if (value.kind === "session_entry.remove") {
    return typeof value.entryID === "string" && value.entryID.length > 0
      ? { kind: "session_entry.remove", entryID: value.entryID }
      : null;
  }
  if (value.kind === "session_input.put") {
    const row = normalizeRow(value.row, SESSION_INPUT_COLUMNS);
    return row ? { kind: "session_input.put", row: row as unknown as SessionInputRow } : null;
  }
  if (value.kind === "session_input.remove") {
    return typeof value.inputID === "string" && value.inputID.length > 0
      ? { kind: "session_input.remove", inputID: value.inputID }
      : null;
  }
  if (value.kind === "todo.replace") {
    const rows = normalizeRowList(value.rows, TODO_COLUMNS);
    return rows ? { kind: "todo.replace", rows: rows as unknown as TodoRow[] } : null;
  }
  if (value.kind === "session_target.put") {
    const row = normalizeRow(value.row, SESSION_TARGET_COLUMNS);
    return row ? { kind: "session_target.put", row: row as unknown as SessionTargetRow } : null;
  }
  if (value.kind === "session_target.remove") {
    return { kind: "session_target.remove" };
  }
  if (value.kind === "model_usage.put") {
    const row = normalizeRow(value.row, MODEL_USAGE_COLUMNS);
    return row ? { kind: "model_usage.put", row: row as unknown as ModelUsageRow } : null;
  }
  if (value.kind === "model_usage.remove") {
    return typeof value.usageID === "string" && value.usageID.length > 0
      ? { kind: "model_usage.remove", usageID: value.usageID }
      : null;
  }
  if (value.kind === "tool_usage.put") {
    const row = normalizeRow(value.row, TOOL_USAGE_COLUMNS);
    return row ? { kind: "tool_usage.put", row: row as unknown as ToolUsageRow } : null;
  }
  if (value.kind === "tool_usage.remove") {
    return typeof value.usageID === "string" && value.usageID.length > 0
      ? { kind: "tool_usage.remove", usageID: value.usageID }
      : null;
  }
  if (value.kind === "turn_usage.put") {
    const row = normalizeRow(value.row, TURN_USAGE_COLUMNS);
    return row ? { kind: "turn_usage.put", row: row as unknown as TurnUsageRow } : null;
  }
  if (value.kind === "turn_usage.remove") {
    return typeof value.turnID === "string" && value.turnID.length > 0
      ? { kind: "turn_usage.remove", turnID: value.turnID }
      : null;
  }
  return null;
}

export function normalizeJournalState(value: unknown): SessionJournalState | null {
  if (!isRecord(value)) return null;
  let session: SessionRow | null = null;
  if (value.session !== null) {
    const row = normalizeRow(value.session, SESSION_ROW_COLUMNS);
    if (!row) return null;
    session = row as unknown as SessionRow;
  }
  if (!Array.isArray(value.messages) || !Array.isArray(value.parts)) return null;
  const messages: MessageRow[] = [];
  for (const candidate of value.messages) {
    const row = normalizeRow(candidate, MESSAGE_ROW_COLUMNS);
    if (!row) return null;
    messages.push(row as unknown as MessageRow);
  }
  const parts: PartRow[] = [];
  for (const candidate of value.parts) {
    const row = normalizeRow(candidate, PART_ROW_COLUMNS);
    if (!row) return null;
    parts.push(row as unknown as PartRow);
  }
  // 旧版快照（同一 format version）只有 session/message/part：缺失的新集合按空处理，
  // 校验和仍按磁盘上的原始 state 计算，避免破坏既有 journal 的可读性。
  const sessionEntries = normalizeRowList(value.sessionEntries, SESSION_ENTRY_COLUMNS);
  const sessionInputs = normalizeRowList(value.sessionInputs, SESSION_INPUT_COLUMNS);
  const todos = normalizeRowList(value.todos, TODO_COLUMNS);
  const modelUsages = normalizeRowList(value.modelUsages, MODEL_USAGE_COLUMNS);
  const toolUsages = normalizeRowList(value.toolUsages, TOOL_USAGE_COLUMNS);
  const turnUsages = normalizeRowList(value.turnUsages, TURN_USAGE_COLUMNS);
  if (!sessionEntries || !sessionInputs || !todos || !modelUsages || !toolUsages || !turnUsages) {
    return null;
  }
  let sessionTarget: SessionTargetRow | null = null;
  if (value.sessionTarget !== undefined && value.sessionTarget !== null) {
    const row = normalizeRow(value.sessionTarget, SESSION_TARGET_COLUMNS);
    if (!row) return null;
    sessionTarget = row as unknown as SessionTargetRow;
  }
  return {
    session,
    messages,
    parts,
    sessionEntries: sessionEntries as unknown as SessionEntryRow[],
    sessionInputs: sessionInputs as unknown as SessionInputRow[],
    todos: todos as unknown as TodoRow[],
    sessionTarget,
    modelUsages: modelUsages as unknown as ModelUsageRow[],
    toolUsages: toolUsages as unknown as ToolUsageRow[],
    turnUsages: turnUsages as unknown as TurnUsageRow[],
  };
}

/** 校验 op 是否属于该会话；remove/touch 作用于条目的 sessionId，无需 row。 */
export function journalOpOwnershipError(sessionId: string, op: SessionJournalOp): string | null {
  switch (op.kind) {
    case "session.put":
      return op.row.id === sessionId ? null : `session.put id ${op.row.id} != ${sessionId}`;
    case "session.touch":
      return null;
    case "message.put":
      return op.row.session_id === sessionId
        ? null
        : `message.put session ${op.row.session_id} != ${sessionId}`;
    case "message.remove":
      return null;
    case "part.put":
      return op.row.session_id === sessionId
        ? null
        : `part.put session ${op.row.session_id} != ${sessionId}`;
    case "part.remove":
      return null;
    case "session_entry.put":
      return op.row.session_id === sessionId
        ? null
        : `session_entry.put session ${op.row.session_id} != ${sessionId}`;
    case "session_entry.remove":
      return null;
    case "session_input.put":
      return op.row.session_id === sessionId
        ? null
        : `session_input.put session ${op.row.session_id} != ${sessionId}`;
    case "session_input.remove":
      return null;
    case "todo.replace":
      return op.rows.every((row) => row.session_id === sessionId)
        ? null
        : `todo.replace row owner != ${sessionId}`;
    case "session_target.put":
      return op.row.session_id === sessionId
        ? null
        : `session_target.put session ${op.row.session_id} != ${sessionId}`;
    case "session_target.remove":
      return null;
    case "model_usage.put":
      return op.row.session_id === sessionId
        ? null
        : `model_usage.put session ${op.row.session_id} != ${sessionId}`;
    case "model_usage.remove":
      return null;
    case "tool_usage.put":
      return op.row.session_id === sessionId
        ? null
        : `tool_usage.put session ${op.row.session_id} != ${sessionId}`;
    case "tool_usage.remove":
      return null;
    case "turn_usage.put":
      return op.row.session_id === sessionId
        ? null
        : `turn_usage.put session ${op.row.session_id} != ${sessionId}`;
    case "turn_usage.remove":
      return null;
  }
}

function upsertRowById<T extends { id: string }>(rows: readonly T[], row: T): T[] {
  const index = rows.findIndex((candidate) => candidate.id === row.id);
  return index >= 0
    ? rows.map((candidate, current) => (current === index ? row : candidate))
    : [...rows, row];
}

function removeRowById<T extends { id: string }>(rows: readonly T[], id: string): T[] {
  return rows.filter((row) => row.id !== id);
}

function upsertTurnUsageRow(
  rows: readonly TurnUsageRow[],
  row: TurnUsageRow,
): TurnUsageRow[] {
  const index = rows.findIndex((candidate) => candidate.turn_id === row.turn_id);
  return index >= 0
    ? rows.map((candidate, current) => (current === index ? row : candidate))
    : [...rows, row];
}

export function applyJournalOps(
  state: SessionJournalState,
  ops: readonly SessionJournalOp[],
): SessionJournalState {
  let {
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
  } = state;
  for (const op of ops) {
    switch (op.kind) {
      case "session.put":
        session = cloneRow(op.row);
        break;
      case "session.touch":
        if (session) {
          session = {
            ...session,
            time_updated: Math.max(session.time_updated, op.timeUpdated),
          };
        }
        break;
      case "message.put": {
        const row = cloneRow(op.row);
        messages = upsertRowById(messages, row);
        break;
      }
      case "message.remove":
        messages = messages.filter((message) => message.id !== op.messageID);
        parts = parts.filter((part) => part.message_id !== op.messageID);
        break;
      case "part.put": {
        const row = cloneRow(op.row);
        parts = upsertRowById(parts, row);
        break;
      }
      case "part.remove":
        parts = parts.filter(
          (part) => !(part.id === op.partID && part.message_id === op.messageID),
        );
        break;
      case "session_entry.put":
        sessionEntries = upsertRowById(sessionEntries, cloneRow(op.row));
        break;
      case "session_entry.remove":
        sessionEntries = removeRowById(sessionEntries, op.entryID);
        break;
      case "session_input.put":
        sessionInputs = upsertRowById(sessionInputs, cloneRow(op.row));
        break;
      case "session_input.remove":
        sessionInputs = removeRowById(sessionInputs, op.inputID);
        break;
      case "todo.replace":
        todos = op.rows.map((row) => cloneRow(row));
        break;
      case "session_target.put":
        sessionTarget = cloneRow(op.row);
        break;
      case "session_target.remove":
        sessionTarget = null;
        break;
      case "model_usage.put":
        modelUsages = upsertRowById(modelUsages, cloneRow(op.row));
        break;
      case "model_usage.remove":
        modelUsages = removeRowById(modelUsages, op.usageID);
        break;
      case "tool_usage.put":
        toolUsages = upsertRowById(toolUsages, cloneRow(op.row));
        break;
      case "tool_usage.remove":
        toolUsages = removeRowById(toolUsages, op.usageID);
        break;
      case "turn_usage.put":
        turnUsages = upsertTurnUsageRow(turnUsages, cloneRow(op.row));
        break;
      case "turn_usage.remove":
        turnUsages = turnUsages.filter((row) => row.turn_id !== op.turnID);
        break;
    }
  }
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

export function applyJournalEntry(
  state: SessionJournalState,
  entry: SessionJournalEntry,
): SessionJournalState {
  return applyJournalOps(state, entry.ops);
}

export function createJournalRecord(input: {
  sessionId: string;
  seq: number;
  time: number;
  ops: SessionJournalOp[];
}): SessionJournalEntry {
  const record: SessionJournalRecord = {
    version: SESSION_JOURNAL_FORMAT_VERSION,
    sessionId: input.sessionId,
    seq: input.seq,
    time: input.time,
    ops: input.ops,
  };
  return { ...record, checksum: checksumOf(record) };
}

export function encodeJournalEntry(entry: SessionJournalEntry): string {
  return JSON.stringify(entry);
}

export function decodeJournalEntryLine(line: string): SessionJournalEntry | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed.version !== SESSION_JOURNAL_FORMAT_VERSION) return null;
  if (typeof parsed.sessionId !== "string" || parsed.sessionId.length === 0) return null;
  if (!Number.isSafeInteger(parsed.seq) || (parsed.seq as number) <= 0) return null;
  if (typeof parsed.time !== "number" || !Number.isFinite(parsed.time)) return null;
  if (!Array.isArray(parsed.ops) || parsed.ops.length === 0) return null;
  if (typeof parsed.checksum !== "string") return null;
  const ops: SessionJournalOp[] = [];
  for (const candidate of parsed.ops) {
    const op = normalizeOp(candidate);
    if (!op) return null;
    ops.push(op);
  }
  const record: SessionJournalRecord = {
    version: SESSION_JOURNAL_FORMAT_VERSION,
    sessionId: parsed.sessionId,
    seq: parsed.seq as number,
    time: parsed.time,
    ops,
  };
  if (checksumOf(record) !== parsed.checksum) return null;
  return { ...record, checksum: parsed.checksum };
}

export function createJournalSnapshot(input: {
  sessionId: string;
  seq: number;
  time: number;
  state: SessionJournalState;
}): SessionJournalSnapshot {
  const data: SessionJournalSnapshotData = {
    version: SESSION_JOURNAL_FORMAT_VERSION,
    sessionId: input.sessionId,
    seq: input.seq,
    time: input.time,
    state: {
      session: input.state.session ? cloneRow(input.state.session) : null,
      messages: input.state.messages.map((row) => cloneRow(row)),
      parts: input.state.parts.map((row) => cloneRow(row)),
      sessionEntries: input.state.sessionEntries.map((row) => cloneRow(row)),
      sessionInputs: input.state.sessionInputs.map((row) => cloneRow(row)),
      todos: input.state.todos.map((row) => cloneRow(row)),
      sessionTarget: input.state.sessionTarget ? cloneRow(input.state.sessionTarget) : null,
      modelUsages: input.state.modelUsages.map((row) => cloneRow(row)),
      toolUsages: input.state.toolUsages.map((row) => cloneRow(row)),
      turnUsages: input.state.turnUsages.map((row) => cloneRow(row)),
    },
  };
  return { ...data, checksum: checksumOf(data) };
}

export function encodeJournalSnapshot(snapshot: SessionJournalSnapshot): string {
  return `${JSON.stringify(snapshot, null, 2)}\n`;
}

export function decodeJournalSnapshotText(text: string): SessionJournalSnapshot | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed.version !== SESSION_JOURNAL_FORMAT_VERSION) return null;
  if (typeof parsed.sessionId !== "string" || parsed.sessionId.length === 0) return null;
  if (!Number.isSafeInteger(parsed.seq) || (parsed.seq as number) < 0) return null;
  if (typeof parsed.time !== "number" || !Number.isFinite(parsed.time)) return null;
  if (typeof parsed.checksum !== "string") return null;
  const state = normalizeJournalState(parsed.state);
  if (!state) return null;
  const checksumData = {
    version: SESSION_JOURNAL_FORMAT_VERSION,
    sessionId: parsed.sessionId as string,
    seq: parsed.seq as number,
    time: parsed.time as number,
    // 校验磁盘上的原始 state（旧版快照没有新增集合字段），内部状态再补齐默认空集合。
    state: parsed.state,
  };
  if (checksumOf(checksumData) !== parsed.checksum) return null;
  return {
    version: SESSION_JOURNAL_FORMAT_VERSION,
    sessionId: parsed.sessionId as string,
    seq: parsed.seq as number,
    time: parsed.time as number,
    state,
    checksum: parsed.checksum,
  };
}

export function emptyState(): SessionJournalState {
  return emptyJournalState();
}

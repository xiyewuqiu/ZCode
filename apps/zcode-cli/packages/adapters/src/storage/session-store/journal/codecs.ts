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
  type SessionJournalBatch,
  type SessionJournalEntry,
  type SessionJournalOp,
  type SessionJournalRecord,
  type SessionJournalSnapshot,
  type SessionJournalSnapshotData,
  type SessionJournalState,
} from "./contract.js";

type StoredValue = string | number | null;
type StoredObject = Record<string, StoredValue>;

export const SESSION_ROW_COLUMNS = [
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

export const MESSAGE_ROW_COLUMNS = [
  "id",
  "session_id",
  "sequence",
  "time_created",
  "time_updated",
  "data",
] as const;

export const PART_ROW_COLUMNS = [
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
    if (!Array.isArray(value.rows)) return null;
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
  if (op.kind === "session.put") return op.row.id === sessionId ? null : `session.put id ${op.row.id} != ${sessionId}`;
  if (op.kind === "todo.replace") {
    return op.rows.every((row) => row.session_id === sessionId) ? null : `todo.replace row owner != ${sessionId}`;
  }
  // 其余整行事实一律以 session_id 为准；不要让新增 put 在写入和回放走不同的归属判断。
  if ("row" in op && op.row.session_id !== sessionId) return `${op.kind} session ${op.row.session_id} != ${sessionId}`;
  return null;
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

function byId(a: { id: string }, b: { id: string }): number {
  return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
}

/** 比较物化事实时只看操作触及的主键；删除消息还会级联删除其分片。 */
function affectedValue(state: SessionJournalState, op: SessionJournalOp): unknown {
  switch (op.kind) {
    case "session.touch": return state.session?.time_updated;
    case "session.put": return state.session;
    case "message.put": return state.messages.find((row) => row.id === op.row.id);
    case "message.remove": {
      const message = state.messages.find((row) => row.id === op.messageID);
      return message && [message, state.parts.filter((row) => row.message_id === op.messageID).sort(byId)];
    }
    case "part.put": return state.parts.find((row) => row.id === op.row.id);
    case "part.remove": return state.parts.find((row) => row.id === op.partID && row.message_id === op.messageID);
    case "session_entry.put": return state.sessionEntries.find((row) => row.id === op.row.id);
    case "session_entry.remove": return state.sessionEntries.find((row) => row.id === op.entryID);
    case "session_input.put": return state.sessionInputs.find((row) => row.id === op.row.id);
    case "session_input.remove": return state.sessionInputs.find((row) => row.id === op.inputID);
    case "session_target.put":
    case "session_target.remove": return state.sessionTarget;
    case "todo.replace": return state.todos;
    case "model_usage.put": return state.modelUsages.find((row) => row.id === op.row.id);
    case "model_usage.remove": return state.modelUsages.find((row) => row.id === op.usageID);
    case "tool_usage.put": return state.toolUsages.find((row) => row.id === op.row.id);
    case "tool_usage.remove": return state.toolUsages.find((row) => row.id === op.usageID);
    case "turn_usage.put": return state.turnUsages.find((row) => row.turn_id === op.row.turn_id);
    case "turn_usage.remove": return state.turnUsages.find((row) => row.turn_id === op.turnID);
  }
}

/** 只在缺失事务水位时全量比对。查询顺序不等于写入顺序；sequence、position 等列仍逐值核对。 */
export function projectionDigest(state: SessionJournalState): string {
  return checksumOf({
    ...state,
    messages: [...state.messages].sort(byId), parts: [...state.parts].sort(byId),
    sessionEntries: [...state.sessionEntries].sort(byId), sessionInputs: [...state.sessionInputs].sort(byId),
    modelUsages: [...state.modelUsages].sort(byId), toolUsages: [...state.toolUsages].sort(byId),
    turnUsages: [...state.turnUsages].sort((a, b) => byId({ id: a.turn_id }, { id: b.turn_id })),
  });
}

export function assertPendingProjection(
  current: SessionJournalState,
  before: SessionJournalState,
  after: SessionJournalState,
  pending: readonly SessionJournalEntry[],
): boolean {
  let alreadyProjected = true;
  for (const entry of pending) {
    for (const op of entry.ops) {
      const value = stableStringify(affectedValue(current, op));
      if (value === stableStringify(affectedValue(after, op))) continue;
      alreadyProjected = false;
      // 回退的游标不能授权旧 put/remove 覆盖第三种状态；时间戳相同也不代表同一个事实。
      if (op.kind !== "session.touch" && value !== stableStringify(affectedValue(before, op))) {
        throw new Error(`Session journal projection conflict for ${op.kind}`);
      }
    }
  }
  return alreadyProjected;
}

/** 只比较本次触及的物化行，不为去重序列化整段会话历史。 */
export function changedJournalOps(state: SessionJournalState, ops: SessionJournalOp[]): SessionJournalOp[] {
  const putsSession = ops.some((op) => op.kind === "session.put");
  return ops.filter((op) => {
    if (op.kind === "session.touch") return !putsSession && !!state.session && op.timeUpdated > state.session.time_updated;
    const before = affectedValue(state, op);
    if ("row" in op) return stableStringify(before) !== stableStringify(op.row);
    if (op.kind === "todo.replace") return stableStringify(before) !== stableStringify(op.rows);
    return before != null;
  });
}

export function applyJournalEntry(
  state: SessionJournalState,
  entry: SessionJournalEntry,
): SessionJournalState {
  return applyJournalOps(state, entry.ops);
}

const MIN_BATCH_SIZE = 2;

function validBatch(batch: unknown): batch is SessionJournalBatch {
  return isRecord(batch) && typeof batch.id === "string" && batch.id.length > 0 &&
    typeof batch.index === "number" && Number.isSafeInteger(batch.index) && batch.index >= 0 &&
    typeof batch.size === "number" && Number.isSafeInteger(batch.size) && batch.size >= MIN_BATCH_SIZE && batch.index < batch.size;
}

export function createJournalRecord(input: Omit<SessionJournalRecord, "version">): SessionJournalEntry {
  if (input.batch !== undefined && !validBatch(input.batch)) throw new Error("Invalid session journal batch");
  if (!Number.isSafeInteger(input.seq) || input.seq <= 0 || !Number.isFinite(input.time)) {
    throw new Error("Invalid session journal sequence or time");
  }
  const record: SessionJournalRecord = {
    version: SESSION_JOURNAL_FORMAT_VERSION,
    sessionId: input.sessionId,
    seq: input.seq,
    time: input.time,
    ...(input.batch ? { batch: { id: input.batch.id, index: input.batch.index, size: input.batch.size } } : {}),
    ops: input.ops.map((op) => {
      const normalized = normalizeOp(op);
      if (!normalized || journalOpOwnershipError(input.sessionId, normalized)) {
        throw new Error("Invalid session journal op or owner");
      }
      return normalized;
    }),
  };
  return { ...record, checksum: checksumOf(record) };
}

export function encodeJournalEntry(entry: SessionJournalEntry): string {
  return JSON.stringify(entry);
}

// 只在无换行尾部走此路径。匹配 v1 写入器实际的字段顺序，而不是把 JSON.parse 的任意异常当成 EOF。
const PUT_COLUMNS = new Map<string, readonly string[]>([
  ["session.put", SESSION_ROW_COLUMNS], ["message.put", MESSAGE_ROW_COLUMNS], ["part.put", PART_ROW_COLUMNS],
  ["session_entry.put", SESSION_ENTRY_COLUMNS], ["session_input.put", SESSION_INPUT_COLUMNS],
  ["session_target.put", SESSION_TARGET_COLUMNS], ["model_usage.put", MODEL_USAGE_COLUMNS],
  ["tool_usage.put", TOOL_USAGE_COLUMNS], ["turn_usage.put", TURN_USAGE_COLUMNS],
]);
const REMOVE_KEYS = new Map<string, readonly string[]>([
  ["message.remove", ["messageID"]], ["part.remove", ["messageID", "partID"]],
  ["session_entry.remove", ["entryID"]], ["session_input.remove", ["inputID"]],
  ["session_target.remove", []], ["model_usage.remove", ["usageID"]],
  ["tool_usage.remove", ["usageID"]], ["turn_usage.remove", ["turnID"]],
]);

export function isInterruptedRecord(tail: Buffer, sessionId: string, seq: number): boolean {
  if (!tail.length || !Number.isSafeInteger(seq)) return false;
  const incomplete = Symbol("incomplete");
  const invalid = Symbol("invalid");
  let offset = 0;
  function take(literal: string): void {
    const expected = Buffer.from(literal);
    const actual = tail.subarray(offset, offset + expected.length);
    if (!actual.equals(expected.subarray(0, actual.length))) throw invalid;
    if (actual.length < expected.length) throw incomplete;
    offset += actual.length;
  }
  function scalar(): StoredValue {
    if (offset === tail.length) throw incomplete;
    const start = offset;
    if (tail[offset] === 0x22) {
      offset++;
      while (offset < tail.length && tail[offset] !== 0x22) {
        if (tail[offset] === 0x5c) offset++;
        offset++;
      }
      if (offset >= tail.length) {
        // stream 只容忍末尾未写完的 UTF-8 码点；中间坏字节、控制字符和非法转义不能被吞掉。
        const part = new TextDecoder("utf-8", { fatal: true }).decode(tail.subarray(start), { stream: true });
        // JSON.parse 也接受写入器不会生成的转义。补齐末尾再回编码；\\ud 只能补成孤立代理项。
        const escape = /\\u[\da-f]{0,3}$/.exec(part)?.[0];
        let suffix = offset > tail.length ? 'n"' : '"';
        if (escape && Buffer.byteLength(part) === tail.length - start) {
          suffix = (escape === "\\ud" ? "800" : "0".repeat(6 - escape.length)) + '"';
        }
        if (JSON.stringify(JSON.parse(part + suffix)) !== part + suffix) throw invalid;
        throw incomplete;
      }
      offset++;
    } else if (tail[offset] === 0x6e) {
      take("null");
      return null;
    } else {
      while (offset < tail.length && /[0-9.e+-]/.test(String.fromCharCode(tail[offset]!))) offset++;
      if (offset === tail.length && /^(?:-|(?:-?(?:0|[1-9]\d*))(?:\.|(?:\.\d+)?e[+-]?))$/.test(tail.toString("utf8", start))) {
        throw incomplete;
      }
    }
    const raw = tail.toString("utf8", start, offset);
    const value: unknown = JSON.parse(raw);
    if (!isStoredValue(value) || !Buffer.from(JSON.stringify(value)).equals(tail.subarray(start, offset))) throw invalid;
    return value;
  }
  function row(columns: readonly string[]): void {
    take("{");
    for (const [i, column] of columns.entries()) {
      take(`${i ? "," : ""}"${column}":`);
      if (column === "session_id" || (column === "id" && columns === SESSION_ROW_COLUMNS)) take(JSON.stringify(sessionId));
      else scalar();
    }
    take("}");
  }
  function numberValue(): number {
    if (offset === tail.length) throw incomplete;
    if (tail[offset] === 0x22 || tail[offset] === 0x6e) throw invalid;
    const value = scalar();
    if (typeof value !== "number") throw invalid;
    return value;
  }
  // 不能等下一个字段或右括号才校验：take 在 EOF 会直接判为中断，scalar 还允许行列中的 null。
  function identifier(): void {
    if (offset === tail.length) throw incomplete;
    if (tail[offset] !== 0x22 || scalar() === "") throw invalid;
  }
  function batchInteger(min: number, max = Number.MAX_SAFE_INTEGER): number {
    if (offset === tail.length) throw incomplete;
    const start = offset;
    while (offset < tail.length && tail[offset]! >= 0x30 && tail[offset]! <= 0x39) offset++;
    const raw = tail.toString("utf8", start, offset);
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || String(value) !== raw || value > max) throw invalid;
    if (value >= min) return value;
    // 仅 EOF 处的非零数字还能延长。逐位检查所有补全区间，不能把 size:1 和 size:1} 混为一谈。
    if (offset === tail.length && value > 0) {
      for (let length = raw.length + 1; length <= String(max).length; length++) {
        if (Number(raw.padEnd(length, "0")) <= max && Number(raw.padEnd(length, "9")) >= min) throw incomplete;
      }
    }
    throw invalid;
  }
  try {
    const header = JSON.stringify({ version: SESSION_JOURNAL_FORMAT_VERSION, sessionId, seq });
    take(`${header.slice(0, -1)},"time":`);
    numberValue();
    if (tail.subarray(offset, offset + 3).toString() === ',"b') {
      take(',"batch":{"id":');
      identifier();
      take(',"index":');
      const index = batchInteger(0, Number.MAX_SAFE_INTEGER - 1);
      take(',"size":');
      batchInteger(Math.max(MIN_BATCH_SIZE, index + 1));
      take("}");
    }
    take(',"ops":[');
    do {
      take('{"kind":');
      const kind = [...PUT_COLUMNS.keys(), ...REMOVE_KEYS.keys(), "session.touch", "todo.replace"].find((name) => {
        const token = Buffer.from(JSON.stringify(name));
        const length = Math.min(token.length, tail.length - offset);
        return tail.subarray(offset, offset + length).equals(token.subarray(0, length));
      });
      if (!kind) return false;
      take(JSON.stringify(kind));
      const columns = PUT_COLUMNS.get(kind);
      const keys = REMOVE_KEYS.get(kind);
      if (columns) {
        take(',"row":');
        row(columns);
      } else if (keys) {
        for (const key of keys) {
          take(`,"${key}":`);
          identifier();
        }
      } else if (kind === "session.touch") {
        take(',"timeUpdated":');
        numberValue();
      } else if (kind === "todo.replace") {
        take(',"rows":[');
        if (tail[offset] !== 0x5d) {
          row(TODO_COLUMNS);
          while (tail[offset] === 0x2c) { take(","); row(TODO_COLUMNS); }
        }
        take("]");
      } else return false;
      take("}");
      if (tail[offset] !== 0x2c) break;
      take(",");
    } while (true);
    take("]");
    const record: unknown = JSON.parse(`${tail.toString("utf8", 0, offset)}}`);
    take(`,"checksum":"${checksumOf(record)}"}`);
    return false; // 已完整，即使只差换行也不能丢弃。
  } catch (error) {
    return error === incomplete;
  }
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
  if (parsed.batch !== undefined) {
    const batch = parsed.batch;
    if (!validBatch(batch)) return null;
    record.batch = { id: batch.id, index: batch.index, size: batch.size };
  }
  if (checksumOf(record) !== parsed.checksum) return null;
  return { ...record, checksum: parsed.checksum };
}

export function createJournalSnapshot(input: Omit<SessionJournalSnapshotData, "version">): SessionJournalSnapshot {
  const state = normalizeJournalState(input.state);
  if (!state || !Number.isSafeInteger(input.seq) || input.seq < 0 || !Number.isFinite(input.time) ||
    (input.seq > 0 && (!state.session || !input.entryChecksum || !/^[a-f0-9]{64}$/.test(input.entryChecksum)))) {
    throw new Error("Invalid session journal snapshot or boundary");
  }
  const data: SessionJournalSnapshotData = {
    version: SESSION_JOURNAL_FORMAT_VERSION,
    sessionId: input.sessionId,
    seq: input.seq,
    time: input.time,
    ...(input.entryChecksum ? { entryChecksum: input.entryChecksum } : {}),
    state,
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
  if (!state || (parsed.seq !== 0 && !state.session)) return null;
  if (parsed.entryChecksum !== undefined &&
    (parsed.seq === 0 || typeof parsed.entryChecksum !== "string" || !/^[a-f0-9]{64}$/.test(parsed.entryChecksum))) return null;
  const checksumData = {
    version: SESSION_JOURNAL_FORMAT_VERSION,
    sessionId: parsed.sessionId,
    seq: parsed.seq as number,
    time: parsed.time,
    ...(parsed.entryChecksum ? { entryChecksum: parsed.entryChecksum } : {}),
    // 校验磁盘上的原始 state（旧版快照没有新增集合字段），内部状态再补齐默认空集合。
    state: parsed.state,
  };
  if (checksumOf(checksumData) !== parsed.checksum) return null;
  return { ...checksumData, state, checksum: parsed.checksum };
}

export function emptyState(): SessionJournalState {
  return emptyJournalState();
}

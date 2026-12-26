import { createHash } from "node:crypto";
import type { MessageRow, PartRow, SessionRow } from "../rows.js";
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

function cloneRow<T extends StoredObject>(row: T): T {
  return { ...row };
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
  return { session, messages, parts };
}

/** 校验 op 是否属于该会话；session.touch 作用于条目的 sessionId，无需 row。 */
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
  }
}

export function applyJournalOps(
  state: SessionJournalState,
  ops: readonly SessionJournalOp[],
): SessionJournalState {
  let session = state.session;
  let messages = state.messages;
  let parts = state.parts;
  for (const op of ops) {
    switch (op.kind) {
      case "session.put":
        session = cloneRow(op.row as unknown as StoredObject) as unknown as SessionRow;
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
        const row = cloneRow(op.row as unknown as StoredObject) as unknown as MessageRow;
        const index = messages.findIndex((message) => message.id === row.id);
        messages =
          index >= 0
            ? messages.map((message, current) => (current === index ? row : message))
            : [...messages, row];
        break;
      }
      case "message.remove":
        messages = messages.filter((message) => message.id !== op.messageID);
        parts = parts.filter((part) => part.message_id !== op.messageID);
        break;
      case "part.put": {
        const row = cloneRow(op.row as unknown as StoredObject) as unknown as PartRow;
        const index = parts.findIndex((part) => part.id === row.id);
        parts =
          index >= 0
            ? parts.map((part, current) => (current === index ? row : part))
            : [...parts, row];
        break;
      }
      case "part.remove":
        parts = parts.filter(
          (part) => !(part.id === op.partID && part.message_id === op.messageID),
        );
        break;
    }
  }
  return { session, messages, parts };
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
      session: input.state.session ? cloneRow(input.state.session as unknown as StoredObject) as unknown as SessionRow : null,
      messages: input.state.messages.map((row) => cloneRow(row as unknown as StoredObject) as unknown as MessageRow),
      parts: input.state.parts.map((row) => cloneRow(row as unknown as StoredObject) as unknown as PartRow),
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
  const data: SessionJournalSnapshotData = {
    version: SESSION_JOURNAL_FORMAT_VERSION,
    sessionId: parsed.sessionId,
    seq: parsed.seq as number,
    time: parsed.time,
    state,
  };
  if (checksumOf(data) !== parsed.checksum) return null;
  return { ...data, checksum: parsed.checksum };
}

export function emptyState(): SessionJournalState {
  return emptyJournalState();
}

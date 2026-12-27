import type {
  MessageRow,
  ModelUsageRow,
  PartRow,
  SessionEntryRow,
  SessionInputRow,
  SessionRow,
  SessionTargetRow,
  TodoRow,
  ToolUsageRow,
  TurnUsageRow,
} from "../rows.js";

/** journal 文件格式版本；任何不兼容变更必须递增并在读取端显式拒绝旧/新版本。 */
export const SESSION_JOURNAL_FORMAT_VERSION = 1 as const;

export type SessionJournalOp =
  | { kind: "session.put"; row: SessionRow }
  | { kind: "session.touch"; timeUpdated: number }
  | { kind: "message.put"; row: MessageRow }
  | { kind: "message.remove"; messageID: string }
  | { kind: "part.put"; row: PartRow }
  | { kind: "part.remove"; messageID: string; partID: string }
  | { kind: "session_entry.put"; row: SessionEntryRow }
  | { kind: "session_entry.remove"; entryID: string }
  | { kind: "session_input.put"; row: SessionInputRow }
  | { kind: "session_input.remove"; inputID: string }
  | { kind: "todo.replace"; rows: TodoRow[] }
  | { kind: "session_target.put"; row: SessionTargetRow }
  | { kind: "session_target.remove" }
  | { kind: "model_usage.put"; row: ModelUsageRow }
  | { kind: "model_usage.remove"; usageID: string }
  | { kind: "tool_usage.put"; row: ToolUsageRow }
  | { kind: "tool_usage.remove"; usageID: string }
  | { kind: "turn_usage.put"; row: TurnUsageRow }
  | { kind: "turn_usage.remove"; turnID: string };

export interface SessionJournalState {
  session: SessionRow | null;
  messages: MessageRow[];
  parts: PartRow[];
  sessionEntries: SessionEntryRow[];
  sessionInputs: SessionInputRow[];
  todos: TodoRow[];
  sessionTarget: SessionTargetRow | null;
  modelUsages: ModelUsageRow[];
  toolUsages: ToolUsageRow[];
  turnUsages: TurnUsageRow[];
}

export interface SessionJournalBatch {
  id: string;
  index: number;
  size: number;
}

export interface SessionJournalWatermark {
  seq: number;
  checksum: string;
}

export interface SessionJournalRecord {
  version: number;
  sessionId: string;
  seq: number;
  time: number;
  batch?: SessionJournalBatch;
  ops: SessionJournalOp[];
}

export interface SessionJournalEntry extends SessionJournalRecord {
  checksum: string;
}

export interface SessionJournalSnapshotData {
  version: number;
  sessionId: string;
  seq: number;
  time: number;
  entryChecksum?: string;
  state: SessionJournalState;
}

export interface SessionJournalSnapshot extends SessionJournalSnapshotData {
  checksum: string;
}

export interface SessionJournalLoaded {
  sessionId: string;
  /** 应用了 snapshot + 全部有效 journal 条目后的状态（用于压缩与新快照）。 */
  state: SessionJournalState;
  /** 仅用于尚无投影的会话，禁止用旧快照补回已确认删除的行。 */
  snapshotState: SessionJournalState;
  snapshotSeq: number;
  /** 仅完整日志可从空态重建；已有 SQL 投影必须与其已提交前缀相符。 */
  missingSnapshot?: boolean;
  /** 已核验的边界。原 v1 压缩快照没有条目摘要，用快照自身的摘要；基线没有水位。 */
  snapshotEntryChecksum?: string;
  lastSeq: number;
  /** seq > snapshotSeq 的有效条目，按 seq 升序。 */
  entries: SessionJournalEntry[];
  journalBytes: number;
  journalEntryCount: number;
  /** 仅供恢复提交后核对，未确认 SQL 结果前不能截除。 */
  interruptedTail?: Buffer;
  truncatedInvalidTail: boolean;
}

export interface SessionJournalPaths {
  journal: string;
  snapshot: string;
  meta: string;
}

/** 仅供崩溃点测试注入；生产不设置。 */
export interface SessionJournalFaultHooks {
  afterAppendSync?: (sessionId: string) => void;
  afterSnapshotWrite?: (sessionId: string) => void;
  beforeJournalReplace?: (sessionId: string) => void;
  afterJournalReplace?: (sessionId: string) => void;
}

export interface SessionJournalOptions {
  rootDir: string;
  /** `:memory:` SQLite 库默认使用进程内 backend，不写文件。 */
  inMemory?: boolean;
  maxJournalBytes?: number;
  maxJournalEntries?: number;
  now?: () => number;
  hooks?: SessionJournalFaultHooks;
}

export const DEFAULT_SESSION_JOURNAL_MAX_BYTES = 1024 * 1024;
export const DEFAULT_SESSION_JOURNAL_MAX_ENTRIES = 256;

export function emptyJournalState(): SessionJournalState {
  return {
    session: null,
    messages: [],
    parts: [],
    sessionEntries: [],
    sessionInputs: [],
    todos: [],
    sessionTarget: null,
    modelUsages: [],
    toolUsages: [],
    turnUsages: [],
  };
}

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

export interface SessionJournalRecord {
  version: number;
  sessionId: string;
  seq: number;
  time: number;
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
  state: SessionJournalState;
}

export interface SessionJournalSnapshot extends SessionJournalSnapshotData {
  checksum: string;
}

export interface SessionJournalMeta {
  version: number;
  sessionId: string;
  ackedSeq: number;
  snapshotSeq: number;
}

export interface SessionJournalLoaded {
  sessionId: string;
  /** 应用了 snapshot + 全部有效 journal 条目后的状态（用于压缩与新快照）。 */
  state: SessionJournalState;
  /** snapshotSeq 时刻的状态（用于恢复时只补缺失快照行）。 */
  snapshotState: SessionJournalState;
  snapshotSeq: number;
  lastSeq: number;
  ackedSeq: number;
  /** seq > snapshotSeq 的有效条目，按 seq 升序。 */
  entries: SessionJournalEntry[];
  journalBytes: number;
  journalEntryCount: number;
  truncatedInvalidTail: boolean;
}

export interface SessionJournalPaths {
  journal: string;
  snapshot: string;
  meta: string;
}

/** 仅供崩溃点测试注入；生产不设置。 */
export interface SessionJournalFaultHooks {
  afterSnapshotWrite?: (sessionId: string) => void;
  beforeJournalReplace?: (sessionId: string) => void;
  afterJournalReplace?: (sessionId: string) => void;
  /** ack/baseline/compaction 写 meta 前调用；抛错模拟 meta 持久化失败。 */
  beforeMetaWrite?: (sessionId: string, meta: SessionJournalMeta) => void;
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

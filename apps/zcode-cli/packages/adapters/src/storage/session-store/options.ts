export type ForkCommitFaultStage =
  | "afterChild"
  | "afterMessages"
  | "afterGoal"
  | "afterEntries"
  | "afterInput"
  | "afterCommandFact"
  | "beforeCommit";

export interface SqliteSessionJournalOptions {
  /** 缺省：dbPath 同目录 `session-journal/`；`:memory:` 缺省为进程内 backend。 */
  rootDir?: string;
  inMemory?: boolean;
  maxJournalBytes?: number;
  maxJournalEntries?: number;
  now?: () => number;
  /** 仅供崩溃点测试注入；生产调用不得设置。 */
  hooks?: import("./journal/contract.js").SessionJournalFaultHooks;
}

export interface SqliteSessionStoreOptions {
  dbPath?: string;
  /** 仅供事务原子性测试；生产调用不得设置。 */
  forkCommitFaultAt?: ForkCommitFaultStage;
  /** 仅供启动锁等待边界测试；生产调用使用默认值。 */
  startupLockTimeoutMs?: number;
  /** journal 化持久化配置；公开入口与 SQLite 投影保持向后兼容。 */
  journal?: SqliteSessionJournalOptions;
}

export interface SessionStoreDebugCounts {
  sessions: number;
  messages: number;
  parts: number;
  todos: number;
  targets: number;
  sessionEntries: number;
  localSettings: number;
  inputHistory: number;
  modelUsage: number;
  toolUsage: number;
  turnUsage: number;
}

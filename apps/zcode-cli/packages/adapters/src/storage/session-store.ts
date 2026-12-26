export {
  createSqliteSessionStore,
  getDefaultSessionDbPath,
  openStartupSqliteSessionStore,
  SqliteSessionStore,
} from "./session-store/sqlite-session-store.js";
export { createDwfJournalStore } from "./session-store/repositories/dwf-journal.js";
// run 内省查询的类型住在 adapters 而不是 contracts：它们说的是 **journal 行**的词汇
// （dwf_run 的列 + 时间戳），不是跨边界的工具载荷；而 bootstrap 已经依赖 @zcode/adapters，
// 能力探测的窄接口因此可以直接复用这份签名，不必在宿主侧再抄一遍（抄一遍就会漂移）。
export type {
  DwfArtifactItem,
  DwfArtifactItemsQuery,
  DwfListRunsQuery,
  DwfNodeStatusCounts,
  DwfRunIntrospectionQueries,
  DwfRunLifeSpan,
} from "./session-store/repositories/dwf-journal.js";
export type { DwfEventPageQuery } from "./session-store/repositories/dwf-journal-pages.js";
export type {
  DwfRunDetailRow,
  DwfRunListItem,
  DwfRunSessionListItem,
  DwfRunSessionRow,
  DwfRunTimestamps,
  DwfWorldNodeRow,
} from "./session-store/repositories/dwf-journal-codecs.js";
export { SqliteSessionStorageError } from "./session-store/errors.js";
export type {
  SqliteSessionStorageErrorKind,
  SqliteSessionStorageErrorOptions,
} from "./session-store/errors.js";
export type {
  SessionStoreDebugCounts,
  SqliteSessionJournalOptions,
  SqliteSessionStoreOptions,
} from "./session-store/options.js";

export type {
  SessionDatabasePreparationOptions,
  SessionDatabasePreparationProgress,
} from "./session-store/schema/index.js";

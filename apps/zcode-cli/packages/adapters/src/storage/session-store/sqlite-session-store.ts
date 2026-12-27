import { randomUUID } from "node:crypto";
import type { SqlitePreparationResult } from "@zcode/shared/sqlite-storage";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import * as permissionFullAccessRepository from "./repositories/permission-full-access.js";
import { DatabaseSync } from "node:sqlite";
import type {
  CollaborationMode,
  ClaimLegacySessionWorkspaceInput,
  RepairLegacyRemoteSessionWorkspaceInput,
  RepairRemoteSessionPathsInput,
  CreateScriptWorkflowActivityInput,
  CreateScriptWorkflowRunInput,
  CreateSessionTaskLinkInput,
  CreateSessionInput,
  FileDiff,
  MessageCommitBundle,
  ForkCommitBundle,
  ForkFromSourceInput,
  ForkChildSessionMetadata,
  GoalStatus,
  InputHistoryAttachment,
  InputHistoryEntry,
  InputHistoryKind,
  InputHistoryStorePort,
  ListSessionsInput,
  AppUsageQueryInput,
  AppUsageQueryResult,
  LocalSettingStorePort,
  MessageId,
  MessageInfo,
  MessagePart,
  MessageWithParts,
  ModelUsageRecord,
  PartId,
  PermissionRuleset,
  ProjectId,
  SessionEntryInfo,
  SessionEntryType,
  ScriptWorkflowActivityRecord,
  ScriptWorkflowDefinitionRecord,
  ScriptWorkflowEventRecord,
  ScriptWorkflowRunRecord,
  ScriptWorkflowRunStatus,
  ScriptWorkflowStorePort,
  SessionDeletionInspectOptions,
  SessionGoal,
  SessionId,
  SessionInfo,
  SessionInputDelivery,
  SessionInputRecord,
  SessionInputStatus,
  SessionTaskLinkRecord,
  SessionRevert,
  SessionStorePort,
  SharedContextImportCommitBundle,
  SharedContextImportTransition,
  TaskUsageQueryInput,
  TaskUsageQueryResult,
  TodoItem,
  ToolUsageRecord,
  TurnUsageRecord,
  UpsertScriptWorkflowDefinitionInput,
  UpdateScriptWorkflowActivityInput,
  UpdateSessionInput,
  UpdateScriptWorkflowRunInput,
  UsageStorePort,
} from "@zcode/contracts";
// 端口留在领域包 @zcode/dynamic-workflow，这里只做类型引用：adapters 运行时不依赖它。
import type { JournalStorePort } from "@zcode/dynamic-workflow";
import {
  accountSessionTargetUsage,
  clearSessionTarget,
  cloneSessionTargetForFork,
  createSessionTarget,
  finishSessionTargetRun,
  heartbeatSessionTargetRun,
  readSessionTarget,
  recoverInterruptedSessionTargetRun,
  setSessionTarget,
  startSessionTargetRun,
  updateSessionTargetSummaryTitle,
  updateSessionTargetStatus,
} from "../session-target.js";
import { SqliteSessionStorageError } from "./errors.js";
import {
  DEFAULT_SQLITE_STARTUP_LOCK_TIMEOUT_MS,
  prepareSessionDatabase,
  type SessionDatabasePreparationOptions,
} from "./schema/index.js";
import type {
  ForkCommitFaultStage,
  SessionStoreDebugCounts,
  SqliteSessionStoreOptions,
} from "./options.js";
import { getDefaultSessionDbPath } from "./paths.js";
import { maybeThrowStorageFsFault } from "../fs-fault-injection.js";
import * as debugRepository from "./repositories/debug.js";
import { createDwfJournalStore } from "./repositories/dwf-journal.js";
import * as inputHistoryRepository from "./repositories/input-history.js";
import * as localSettingsRepository from "./repositories/local-settings.js";
import * as messageRepository from "./repositories/messages.js";
import * as scriptWorkflowActivityRepository from "./repositories/script-workflow-activities.js";
import * as scriptWorkflowRunRepository from "./repositories/script-workflow-runs.js";
import { stageRecoveryCheckpoint } from "./recovery-checkpoint.js";
import * as sessionEntryRepository from "./repositories/session-entries.js";
import * as sessionInputRepository from "./repositories/session-inputs.js";
import * as sessionRepository from "./repositories/sessions.js";
import * as todoRepository from "./repositories/todos.js";
import * as usageRepository from "./repositories/usage.js";
import {
  captureFullSessionJournalOps,
  captureMessageWriteOps,
  captureModelUsagePutOps,
  capturePartWriteOps,
  captureSessionEntryPutOps,
  captureSessionEntryWriteOps,
  captureSessionInputPutOps,
  captureSessionJournalState,
  captureSessionPutOps,
  captureSessionTargetRow,
  captureSessionTouchOps,
  captureTodoReplaceOps,
  captureTouchedJournalOps,
  captureToolUsagePutOps,
  captureTurnUsagePutOps,
  changedJournalOps,
  compactProjectedJournals,
  createSessionJournal,
  readJournalWatermark,
  recoverSessionJournal,
  stageJournalWatermark,
  stableStringify,
  type JournalTouchedRow,
  type SessionJournal,
  type SessionJournalEntry,
  type SessionJournalOp,
  type SessionJournalWatermark,
} from "./journal/index.js";

class JournalAppendRollbackError extends Error {}

interface JournalWriteMarker {
  sessionId: string;
  entry: SessionJournalEntry;
  previous: SessionJournalWatermark | null;
}

function forkChildSessionId(entry: SessionEntryInfo): SessionId | null {
  if (!entry.data || typeof entry.data !== "object" || Array.isArray(entry.data)) return null;
  const ack = (entry.data as Record<string, unknown>).ack;
  if (!ack || typeof ack !== "object" || Array.isArray(ack)) return null;
  const result = (ack as Record<string, unknown>).result;
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  const sessionId = (result as Record<string, unknown>).sessionId;
  return typeof sessionId === "string" && sessionId.length > 0 ? (sessionId as SessionId) : null;
}

function assertForkBundleChildLocal(bundle: ForkCommitBundle): void {
  const childId = String(bundle.child.id);
  const commandResult = bundle.commandFact.ack.result as unknown;
  const result =
    commandResult && typeof commandResult === "object" && !Array.isArray(commandResult)
      ? (commandResult as Record<string, unknown>)
      : null;
  const sessionId = typeof result?.sessionId === "string" ? result.sessionId.trim() : "";
  const isForkResult =
    result?.type === "forkAssistant" ||
    result?.type === "createSelectionSideSession" ||
    (result?.type === "editUserQuery" && result.disposition === "fork");
  if (!isForkResult || !sessionId || sessionId !== childId) {
    // 缺失或非 fork 的 command result 会留下无法重放到 child 的幂等事实。
    throw new Error("Fork bundle command result is missing, invalid, or not child-local");
  }
  const messageIds = new Set(bundle.messages.map((message) => String(message.info.id)));
  const assertMessage = (value: unknown, field: string) => {
    if (typeof value === "string" && !messageIds.has(value)) {
      throw new Error(`Fork bundle ${field} is not child-local: ${value}`);
    }
  };
  const targetIds = new Set<string>();
  if (bundle.goal) targetIds.add(bundle.goal.source.targetID);
  for (const message of bundle.messages) {
    if (String(message.info.sessionID) !== childId) {
      throw new Error("Fork bundle message session is not child-local");
    }
    if (message.info.role === "assistant" && !messageIds.has(String(message.info.parentID))) {
      throw new Error("Fork bundle assistant parent is not child-local");
    }
    const anchor = message.info.anchor;
    for (const id of anchor?.orderedMessageIds ?? []) {
      assertMessage(id, "anchor orderedMessageId");
    }
    assertMessage(anchor?.boundaryMessageId, "anchor boundaryMessageId");
    if (anchor?.goalBoundary?.kind === "snapshot") {
      if (String(anchor.goalBoundary.target.sessionID) !== childId) {
        throw new Error("Fork bundle anchor goal session is not child-local");
      }
      targetIds.add(anchor.goalBoundary.target.targetID);
    }
    for (const part of message.parts) {
      if (
        String(part.sessionID) !== childId ||
        String(part.messageID) !== String(message.info.id)
      ) {
        throw new Error("Fork bundle part owner is not child-local");
      }
      if (part.type === "timeline") {
        assertMessage(part.anchorMessageId, "timeline anchorMessageId");
        if (part.timelineType === "context_compaction") {
          assertMessage(part.summaryMessageId, "timeline summaryMessageId");
        }
        if (part.timelineType === "goal_verification") targetIds.add(part.targetId);
      }
      if (part.type === "compaction") {
        assertMessage(part.tail_start_id, "compaction tail_start_id");
        assertMessage(part.summaryMessageId, "compaction summaryMessageId");
        const boundary = part.compactBoundary;
        assertMessage(boundary?.lastSummarizedMessageId, "compact lastSummarizedMessageId");
        for (const id of boundary?.summaryMessageIds ?? []) {
          assertMessage(id, "compact summaryMessageId");
        }
        for (const id of boundary?.attachmentMessageIds ?? []) {
          assertMessage(id, "compact attachmentMessageId");
        }
        for (const id of boundary?.hookResultMessageIds ?? []) {
          assertMessage(id, "compact hookResultMessageId");
        }
        assertMessage(boundary?.preservedSegment?.headMessageId, "compact preserved head");
        assertMessage(boundary?.preservedSegment?.anchorMessageId, "compact preserved anchor");
        assertMessage(boundary?.preservedSegment?.tailMessageId, "compact preserved tail");
        // metadata 是宽松字段，非数组时与读取方一样忽略。修复原因：字符串会被逐字符校验，
        // 数字会抛 TypeError，fork 因一条读取方本来不用的数据失败。
        const leadingIds = part.metadata?.compactLeadingMessageIds;
        for (const id of Array.isArray(leadingIds) ? leadingIds : []) {
          assertMessage(id, "compact leading announcement");
        }
      }
      if (part.type === "tool" && part.state.status === "completed") {
        for (const attachment of part.state.attachments ?? []) {
          if (
            String(attachment.sessionID) !== childId ||
            String(attachment.messageID) !== String(message.info.id)
          ) {
            throw new Error("Fork bundle tool attachment owner is not child-local");
          }
        }
      }
    }
  }
  if (bundle.goal && String(bundle.goal.source.sessionID) !== childId) {
    throw new Error("Fork bundle goal session is not child-local");
  }
  for (const entry of bundle.entries) {
    if (String(entry.sessionID) !== childId) {
      throw new Error("Fork bundle verifier entry session is not child-local");
    }
    const data =
      entry.data && typeof entry.data === "object" && !Array.isArray(entry.data)
        ? (entry.data as Record<string, unknown>)
        : {};
    const payload =
      data.payload && typeof data.payload === "object" && !Array.isArray(data.payload)
        ? (data.payload as Record<string, unknown>)
        : {};
    assertMessage(payload.anchorAssistantMessageId, "verifier assistant anchor");
    if (typeof payload.targetId === "string" && !targetIds.has(payload.targetId)) {
      throw new Error("Fork bundle verifier target is not child-local");
    }
  }
}

export class SqliteSessionStore
  implements
    SessionStorePort,
    InputHistoryStorePort,
    LocalSettingStorePort,
    ScriptWorkflowStorePort,
    UsageStorePort
{
  private readonly db: DatabaseSync;
  private readonly dbPath: string;
  private readonly forkCommitFaultAt?: ForkCommitFaultStage;
  private readonly journal: SessionJournal;
  private dwfJournalStore?: JournalStorePort;

  private constructor(
    db: DatabaseSync,
    dbPath: string,
    options: SqliteSessionStoreOptions,
    readonly preparationResult: SqlitePreparationResult,
    journal: SessionJournal,
  ) {
    this.db = db;
    this.dbPath = dbPath;
    this.forkCommitFaultAt = options.forkCommitFaultAt;
    this.journal = journal;
  }

  static async open(
    options: SqliteSessionStoreOptions = {},
    preparationOptions?: SessionDatabasePreparationOptions,
  ): Promise<SqliteSessionStore> {
    const dbPath = options.dbPath ?? getDefaultSessionDbPath();
    const startupLockTimeoutMs =
      options.startupLockTimeoutMs ?? DEFAULT_SQLITE_STARTUP_LOCK_TIMEOUT_MS;
    let db: DatabaseSync;
    try {
      if (dbPath !== ":memory:") {
        maybeThrowStorageFsFault({ operation: "mkdir", path: dirname(dbPath) });
        await mkdir(dirname(dbPath), { recursive: true });
      }
      maybeThrowStorageFsFault({ operation: "sqliteOpen", path: dbPath });
      db = new DatabaseSync(dbPath, { timeout: startupLockTimeoutMs });
    } catch (error) {
      throw new SqliteSessionStorageError(`Failed to open SQLite session database at ${dbPath}`, {
        cause: error,
        dbPath,
        kind: "open_failed",
      });
    }
    try {
      const preparation = await prepareSessionDatabase(
        db,
        dbPath,
        preparationOptions ?? { lockWaitTimeoutMs: startupLockTimeoutMs },
      );
      const journalInMemory = options.journal?.inMemory ?? dbPath === ":memory:";
      const journalRootDir =
        options.journal?.rootDir ??
        (dbPath === ":memory:" ? "" : join(dirname(dbPath), "session-journal"));
      const journal = createSessionJournal({
        rootDir: journalRootDir,
        inMemory: journalInMemory,
        maxJournalBytes: options.journal?.maxJournalBytes,
        maxJournalEntries: options.journal?.maxJournalEntries,
        now: options.journal?.now,
        hooks: options.journal?.hooks,
      });
      // 只有本库事务水位可以证明某条 journal 已投影；恢复完成前不发布 store。
      recoverSessionJournal(db, journal, preparationOptions?.signal);
      return new SqliteSessionStore(db, dbPath, options, preparation, journal);
    } catch (error) {
      try {
        db.close();
      } catch {
        /* 关闭失败不能覆盖初始化错误。 */
      }
      throw error;
    }
  }

  static async openStartup(
    options: SqliteSessionStoreOptions = {},
    preparationOptions: SessionDatabasePreparationOptions = {},
  ) {
    return SqliteSessionStore.open(options, preparationOptions);
  }

  // 这里只保存本连接拿到的释放凭据；能否登记始终由 SQLite 写锁内的 presence 决定。
  private readonly runtimeCredentials = new Map<SessionId, string>();

  async assertSessionNotDeleting(id: SessionId): Promise<void> {
    sessionRepository.assertSessionWritable(this.db, id);
  }
  // 仅比较同一连接的版本：自身预留不使首帧失效，其他连接的提交必须让旧帧失效。
  sessionHistoryVersion(): number {
    return Number(this.db.prepare("pragma data_version").get()!.data_version);
  }

  async registerSessionRuntime(id: SessionId): Promise<() => Promise<void>> {
    const token = `${process.pid}:${randomUUID()}`;
    sessionRepository.reserveSessionRuntime(this.db, id, token);
    this.runtimeCredentials.set(id, token);
    return async () => {
      // 旧句柄不能消费后继凭据；只有独立事务提交后才算释放成功，失败可用同一句柄重试。
      if (!this.db.isOpen || this.runtimeCredentials.get(id) !== token) return;
      sessionRepository.releaseSessionRuntimes(this.db, [[id, token]]);
      this.runtimeCredentials.delete(id);
    };
  }
  async inspectSessionDeletion(id: SessionId, options?: SessionDeletionInspectOptions) {
    return sessionRepository.inspectSessionDeletion(this.db, id, this.runtimeCredentials, options);
  }
  async inspectSessionDeletions(
    targets: ReadonlyArray<{ sessionId: SessionId } & SessionDeletionInspectOptions>,
  ) {
    return sessionRepository.inspectSessionDeletions(
      this.db,
      targets.map(({ sessionId, scanArtifactReferences }) => ({
        root: sessionId,
        scanArtifactReferences,
      })),
      this.runtimeCredentials,
    );
  }
  async beginSessionDeletion(
    id: SessionId,
    revision: string,
    operationId: string,
    retained: Array<{ sessionId: SessionId; artifactId: string }>,
    options?: SessionDeletionInspectOptions,
  ): Promise<void> {
    sessionRepository.beginSessionDeletion(
      this.db,
      id,
      this.runtimeCredentials,
      revision,
      operationId,
      retained,
      options,
    );
  }
  async completeSessionDeletion(id: SessionId): Promise<void> {
    const completed: SessionId[] = [];
    sessionRepository.completeSessionDeletion(this.db, id, this.runtimeCredentials, (sessionId) => {
      this.journal.deleteSession(sessionId);
      completed.push(sessionId);
    });
    // SQL 回滚时预留仍有效，不能在文件回调里提前丢弃释放凭据。
    for (const sessionId of completed) this.runtimeCredentials.delete(sessionId);
  }

  getDatabasePath(): string {
    return this.dbPath;
  }

  close(): void {
    if (!this.db.isOpen) return;
    // 关闭不能把外层事务回滚，也不能按 PID 或字符串前缀清掉别的物化实例。
    if (this.db.isTransaction) throw new Error("Cannot close a session store during a transaction");
    if (this.runtimeCredentials.size) {
      sessionRepository.releaseSessionRuntimes(this.db, this.runtimeCredentials);
      this.runtimeCredentials.clear();
    }
    this.db.close();
  }

  private throwBeforeWrite(): void {
    maybeThrowStorageFsFault({ operation: "sqliteRun", path: this.dbPath });
  }

  private maybeThrowForkCommitFault(stage: ForkCommitFaultStage): void {
    if (this.forkCommitFaultAt === stage) {
      throw new Error(`injected fork commit fault: ${stage}`);
    }
  }

  /** 锁内捕获首次写入前的基线；已有水位但丢失日志时不能重置序号。 */
  private ensureJournalBaseline(sessionID: SessionId): void {
    if (!this.db.isTransaction) throw new Error("Session journal baseline requires the write lock");
    // SQLite 回滚不能撤销落盘的基线；写锁内先查墓碑，已有日志也不能跳过删除屏障。
    sessionRepository.assertSessionWritable(this.db, sessionID);
    const sessionId = String(sessionID);
    if (this.journal.hasSession(sessionId)) return;
    if (readJournalWatermark(this.db, sessionId)) throw new Error("Missing session journal for projection");
    this.journal.initializeBaseline(sessionId, captureSessionJournalState(this.db, sessionId));
  }

  /** 文件追加成功立刻登记回滚凭据；写水位也可能抛错，不能在它之后才登记。 */
  private stageJournalWrites(
    appends: JournalWriteMarker[],
    writes: Array<{ sessionId: string; ops: SessionJournalOp[] }>,
    mode: "normal" | "transfer" = "normal",
  ): void {
    if (!this.db.isTransaction) throw new Error("Session journal requires the projection transaction");
    const changes = [];
    for (const { sessionId, ops } of writes) {
      if (!ops.length && mode !== "transfer") continue;
      const watermark = readJournalWatermark(this.db, sessionId);
      const loaded = this.journal.loadForProjection(sessionId, watermark);
      if (loaded.lastSeq !== (watermark?.seq ?? 0)) {
        throw new Error("Session journal contains pending entries; reopen before writing");
      }
      const changed = changedJournalOps(loaded.state, ops);
      // 归属转移不能在去重后退化为单侧写入，单独的 session.touch 也不代表新 owner 已捕获该行。
      if (mode === "transfer" && !changed.some((op) => op.kind !== "session.touch")) {
        throw new Error("Session journal ownership transfer is missing a projected row");
      }
      // 修复原因（2026-12-27）：另起事务会在业务行已提交、检查点尚未提交时留下崩溃缺口。
      const owner = this.runtimeCredentials.get(sessionId as SessionId);
      if (owner && mode === "normal") stageRecoveryCheckpoint(this.db, loaded, changed, owner);
      if (changed.length) changes.push({ sessionId, ops: changed, previous: watermark });
    }
    const batchId = changes.length > 1 ? randomUUID() : undefined;
    for (const [index, { sessionId, ops, previous }] of changes.entries()) {
      const batch = batchId ? { id: batchId, index, size: changes.length } : undefined;
      let entry: SessionJournalEntry;
      try {
        entry = this.journal.appendEntry(sessionId, ops, undefined, batch);
      } catch (error) {
        // 只有追加边界的复合异常才表明本次文件回滚也失败，不能把 fork 规划错误当成提交不明。
        if (!(error instanceof AggregateError)) throw error;
        throw new JournalAppendRollbackError("Session journal append rollback failed", { cause: error });
      }
      appends.push({ sessionId, entry, previous });
      stageJournalWatermark(this.db, sessionId, entry);
    }
  }

  private completeJournalWrites(appends: readonly JournalWriteMarker[]): void {
    compactProjectedJournals(this.db, this.journal, appends.map(({ sessionId }) => sessionId));
  }

  /** COMMIT 抛错时 isTransaction=false 也可能是提交回执丢失，不能据此截掉已提交记录。 */
  private abortJournaledTransaction(error: unknown, appends: readonly JournalWriteMarker[]): never {
    try {
      if (this.db.isTransaction) this.db.exec("rollback");
      // 仓库回滚或 append 内部清尾也可能失败，此时甚至还没有返回可供外层撤销的 marker。
      if (error instanceof JournalAppendRollbackError || (appends.length > 0 && error instanceof AggregateError)) {
        throw new Error("Nested session journal rollback could not be confirmed");
      }
      if (appends.length) {
        this.db.exec("begin immediate");
        try {
          for (const { sessionId, previous } of appends) {
            const position = readJournalWatermark(this.db, sessionId);
            // 必须回到追加前的确切位置。水位消失、倒退、同序换摘要均不足以证明未提交。
            if (position?.seq !== previous?.seq || position?.checksum !== previous?.checksum) {
              throw new Error("Session journal prior watermark not restored; refusing to truncate");
            }
            if (!previous) {
              // 首写前本就没有水位，必须另核对 seq=0 基线；否则会删掉已提交但水位丢失的首条事实。
              const baseline = this.journal.loadSessionState(sessionId)?.snapshotState;
              if (!baseline || stableStringify(baseline) !== stableStringify(captureSessionJournalState(this.db, sessionId))) {
                throw new Error("Session journal prior projection not restored; refusing to truncate");
              }
            }
          }
          for (const { sessionId, entry } of [...appends].reverse()) {
            this.journal.rollbackAppend(sessionId, entry.seq);
          }
        } finally {
          if (this.db.isTransaction) this.db.exec("rollback");
        }
      }
    } catch (rollbackError) {
      for (const { sessionId } of appends) this.journal.release(sessionId);
      // 只清缓存挡不住其他仓库复用同一连接。沿用正常关闭路径回收本连接登记，失败也要尝试断开底层句柄。
      const failures = [error, rollbackError];
      try {
        this.close();
      } catch (closeError) {
        failures.push(closeError);
        try {
          if (this.db.isOpen) this.db.close();
        } catch (disconnectError) {
          failures.push(disconnectError);
        }
      }
      throw new AggregateError(failures, "Session journal commit or rollback outcome uncertain; reopen the store", { cause: error });
    }
    throw error;
  }

  /** 同一同步段内捕获 seq=0 基线、写业务投影、追加事实、推进 SQL 水位，再提交。 */
  private withJournaledWrite<T>(
    sessionID: SessionId,
    apply: () => T,
    captureOps: (result: T) => SessionJournalOp[],
  ): T {
    const sessionId = String(sessionID);
    this.db.exec("begin immediate");
    const appends: JournalWriteMarker[] = [];
    let result!: T;
    try {
      this.ensureJournalBaseline(sessionID);
      result = apply();
      this.stageJournalWrites(appends, [{ sessionId, ops: captureOps(result) }]);
      this.db.exec("commit");
    } catch (error) {
      this.abortJournaledTransaction(error, appends);
    }
    this.completeJournalWrites(appends);
    return result;
  }

  /** 全局主键改绑：新归属的 put 与原归属的 remove 必须同批前滚。 */
  private withJournaledOwnedRowWrite(
    sessionID: SessionId,
    table: "session_entry" | "model_usage" | "tool_usage",
    rowID: string,
    apply: (previousOwner?: SessionId) => void,
    captureOps: (sessionId: string) => SessionJournalOp[],
    buildRemoveOp: () => SessionJournalOp,
  ): void {
    const sessionId = String(sessionID);
    const appends: JournalWriteMarker[] = [];
    this.db.exec("begin immediate");
    try {
      this.ensureJournalBaseline(sessionID);
      const existing = this.db
        .prepare(`select session_id from ${table} where id = ?`)
        .get(rowID) as { session_id: SessionId } | undefined;
      const previousOwner = existing && existing.session_id !== sessionID ? existing.session_id : undefined;
      // 先在同一写锁下校验双方删除屏障并捕获原行。改绑后才建旧侧基线会丢失该行，remove 被误判为空操作。
      if (previousOwner !== undefined) this.ensureJournalBaseline(previousOwner);
      apply(previousOwner);
      const writes = [{ sessionId, ops: captureOps(sessionId) }];
      if (previousOwner !== undefined) writes.push({ sessionId: previousOwner, ops: [buildRemoveOp()] });
      this.stageJournalWrites(appends, writes, previousOwner === undefined ? "normal" : "transfer");
      this.db.exec("commit");
    } catch (error) {
      this.abortJournaledTransaction(error, appends);
    }
    this.completeJournalWrites(appends);
  }

  /** 目标表写方法统一走 journal：先捕获 before，再执行仓库写入，最后按行差异追加 put/remove + touch。 */
  private withJournaledTargetMutation<T>(sessionID: SessionId, apply: () => T): T {
    const sessionId = String(sessionID);
    const outcome = this.withJournaledWrite(
      sessionID,
      () => {
        const before = captureSessionTargetRow(this.db, sessionId) ?? null;
        const result = apply();
        return { before, result };
      },
      ({ before }) => {
        const after = captureSessionTargetRow(this.db, sessionId) ?? null;
        if (stableStringify(before) === stableStringify(after)) return [];
        const ops: SessionJournalOp[] = [
          after
            ? { kind: "session_target.put", row: after }
            : { kind: "session_target.remove" },
          ...captureSessionTouchOps(this.db, sessionId),
        ];
        return ops;
      },
    );
    return outcome.result;
  }

  async createSession(input: CreateSessionInput): Promise<SessionInfo> {
    this.throwBeforeWrite();
    return this.withJournaledWrite(
      input.id,
      () => sessionRepository.createSession(this.db, input),
      () => captureSessionPutOps(this.db, String(input.id)),
    );
  }

  async createForkedSessionWithMetadata(
    input: CreateSessionInput,
    metadata: ForkChildSessionMetadata,
  ): Promise<SessionInfo> {
    this.throwBeforeWrite();
    if (!input.parentID || String(input.parentID) !== metadata.parentSessionId) {
      throw new Error("Fork child metadata parent does not match session parentID");
    }
    const orderedMessageIds = metadata.forkTarget.orderedMessageIds;
    // compact 覆盖首轮 query 时，input 前稳定前缀合法为空；boundaryMessageId 仍记录
    // 被编辑 input，供幂等事实定位，但不会被复制进 child。
    const validBoundary =
      metadata.forkTarget.boundaryMessageId.trim().length > 0 &&
      (orderedMessageIds.length === 0 ||
        orderedMessageIds.at(-1) === metadata.forkTarget.boundaryMessageId);
    if (!metadata.sourceCommandId.trim() || !validBoundary) {
      throw new Error("Fork child metadata is invalid");
    }

    // command key 是 (parentSessionId, sourceCommandId)；session_entry.id 是全库主键，
    // 必须把 parent 纳入 id，避免两个 session 恰好复用 commandId 时互相覆盖事实。
    const entryId = `v4_command_fact:child:${metadata.parentSessionId}:${metadata.sourceCommandId}`;
    const childId = String(input.id);
    const parentId = input.parentID;
    const appends: JournalWriteMarker[] = [];
    let child!: SessionInfo;
    this.db.exec("begin immediate");
    try {
      const existing = sessionEntryRepository
        .sessionEntries(this.db, {
          sessionID: input.parentID,
          type: "v4/command_fact",
        })
        .find((entry) => entry.id === entryId);
      if (existing) {
        const childSessionId = forkChildSessionId(existing);
        if (!childSessionId) {
          throw new Error(`Fork child command fact is corrupt: ${entryId}`);
        }
        const existingChild = sessionRepository.getSession(this.db, childSessionId);
        if (!existingChild) {
          throw new Error(`Fork child session is missing: ${childSessionId}`);
        }
        this.db.exec("commit");
        return existingChild;
      }

      // 只在确认不是幂等重放后建立双方基线。
      this.ensureJournalBaseline(parentId);
      this.ensureJournalBaseline(input.id);
      child = sessionRepository.createSession(this.db, input);
      const now = Date.now();
      sessionEntryRepository.saveSessionEntry(this.db, {
        id: entryId,
        sessionID: input.parentID,
        type: "v4/command_fact",
        time: { created: now, updated: now },
        data: {
          source: "child",
          ack: {
            commandId: metadata.sourceCommandId,
            status: "accepted",
            revisionAtDecision: 0,
            result: { type: "forkAssistant", sessionId: String(child.id) },
          },
          metadata,
        },
      });
      this.stageJournalWrites(appends, [
        { sessionId: parentId, ops: captureSessionEntryWriteOps(this.db, parentId, entryId, true) },
        { sessionId: childId, ops: captureSessionPutOps(this.db, childId) },
      ]);
      this.db.exec("commit");
    } catch (error) {
      this.abortJournaledTransaction(error, appends);
    }
    this.completeJournalWrites(appends);
    return child;
  }

  async commitForkFromSource(input: ForkFromSourceInput): Promise<SessionInfo> {
    this.throwBeforeWrite();
    const appends: JournalWriteMarker[] = [];
    let child!: SessionInfo;
    this.db.exec("begin immediate");
    try {
      const session = sessionRepository.getSession(this.db, input.sessionID);
      if (!session) throw new Error(`Session not found: ${input.sessionID}`);
      const source = messageRepository.forkSourceMetadata(this.db, input.sessionID);
      // 保留比较基准，不能让规划器修改输入后把变更误判成“未改动”。正文不进入此快照。
      const bundle = input.build({ session, messages: structuredClone(source) });
      if (bundle && typeof (bundle as unknown as { then?: unknown }).then === "function") {
        throw new Error("Fork source builder must be synchronous");
      }
      if (bundle.child.parentID !== input.sessionID) throw new Error("Fork source parent mismatch");
      child = this.writeForkBundle(bundle, appends, source);
      this.db.exec("commit");
    } catch (error) {
      this.abortJournaledTransaction(error, appends);
    }
    this.completeJournalWrites(appends);
    return child;
  }

  async commitForkBundle(bundle: ForkCommitBundle): Promise<SessionInfo> {
    // DatabaseSync 事务属于整个连接：BEGIN 到提交/回滚之间不能 await，
    // 否则其他会话的成功写入会被 fork 回滚误删，重启后无法再打开。
    this.throwBeforeWrite();
    const appends: JournalWriteMarker[] = [];
    let child!: SessionInfo;
    this.db.exec("begin immediate");
    try {
      child = this.writeForkBundle(bundle, appends);
      this.db.exec("commit");
    } catch (error) {
      this.abortJournaledTransaction(error, appends);
    }
    this.completeJournalWrites(appends);
    return child;
  }

  private writeForkBundle(
    bundle: ForkCommitBundle,
    journalAppends: JournalWriteMarker[],
    source?: MessageWithParts[],
  ): SessionInfo {
    const { child, commandFact, initialInput } = bundle;
    if (
      !child.parentID ||
      String(child.parentID) !== commandFact.parentSessionId ||
      (initialInput && String(initialInput.sessionID) !== String(child.id)) ||
      commandFact.ack.commandId !== commandFact.sourceCommandId
    ) {
      throw new Error("Fork commit bundle identity is invalid");
    }
    const entryId = `v4_command_fact:child:${commandFact.parentSessionId}:${commandFact.sourceCommandId}`;
    const existing = sessionEntryRepository
      .sessionEntries(this.db, {
        sessionID: child.parentID,
        type: "v4/command_fact",
      })
      .find((entry) => entry.id === entryId);
    if (existing) {
      const existingChildId = forkChildSessionId(existing);
      const existingChild = existingChildId
        ? sessionRepository.getSession(this.db, existingChildId)
        : null;
      if (!existingChild) throw new Error(`Fork bundle command fact is corrupt: ${entryId}`);
      return existingChild;
    }

    assertForkBundleChildLocal(bundle);
    const childId = String(child.id);
    const parentId = String(child.parentID);
    this.ensureJournalBaseline(child.parentID);
    this.ensureJournalBaseline(child.id);
    const persistedChild = sessionRepository.createSession(this.db, child);
    this.maybeThrowForkCommitFault("afterChild");
    if (source) {
      messageRepository.copyForkMessages(this.db, bundle, source);
    } else {
      for (const message of bundle.messages) {
        const messageSource = bundle.copySources?.messages[message.info.id];
        messageRepository.saveMessage(
          this.db,
          message.info,
          messageSource ? { sessionID: child.parentID, id: messageSource } : undefined,
        );
        for (const part of message.parts) {
          const partSource = bundle.copySources?.parts[part.id];
          messageRepository.savePart(
            this.db,
            part,
            partSource ? { sessionID: child.parentID, id: partSource } : undefined,
          );
        }
      }
    }
    this.maybeThrowForkCommitFault("afterMessages");
    if (bundle.goal) {
      cloneSessionTargetForFork(this.db, {
        source: bundle.goal.source,
        sessionID: child.id,
        status: bundle.goal.status,
      });
    }
    this.maybeThrowForkCommitFault("afterGoal");
    for (const entry of bundle.entries) {
      sessionEntryRepository.saveSessionEntry(this.db, entry);
    }
    this.maybeThrowForkCommitFault("afterEntries");
    if (initialInput) {
      sessionInputRepository.saveSessionInput(this.db, initialInput);
    }
    this.maybeThrowForkCommitFault("afterInput");
    const now = Date.now();
    sessionEntryRepository.saveSessionEntry(this.db, {
      id: entryId,
      sessionID: child.parentID,
      type: "v4/command_fact",
      time: { created: now, updated: now },
      data: {
        source: "child",
        ack: commandFact.ack,
        metadata: commandFact.metadata,
      },
    });
    this.maybeThrowForkCommitFault("afterCommandFact");
    this.maybeThrowForkCommitFault("beforeCommit");

    this.stageJournalWrites(journalAppends, [
      { sessionId: parentId, ops: captureSessionEntryWriteOps(this.db, parentId, entryId, true) },
      { sessionId: childId, ops: captureFullSessionJournalOps(this.db, childId) },
    ]);
    return persistedChild;
  }

  async commitMessageBundle(bundle: MessageCommitBundle): Promise<void> {
    this.throwBeforeWrite();
    const sessionID = String(bundle.sessionID);
    for (const message of bundle.messages) {
      if (
        String(message.info.sessionID) !== sessionID ||
        message.parts.some(
          (part) =>
            String(part.sessionID) !== sessionID ||
            String(part.messageID) !== String(message.info.id),
        )
      ) {
        throw new Error("Message bundle record does not belong to the bundle session");
      }
    }
    const touched: JournalTouchedRow[] = bundle.messages.flatMap((message) => [
      { kind: "message", messageID: String(message.info.id) },
      ...message.parts.map(
        (part): JournalTouchedRow => ({
          kind: "part",
          messageID: String(part.messageID),
          partID: String(part.id),
        }),
      ),
    ]);
    this.withJournaledWrite(
      bundle.sessionID,
      () => {
        for (const message of bundle.messages) {
          messageRepository.saveMessage(this.db, message.info);
          for (const part of message.parts) {
            messageRepository.savePart(this.db, part);
          }
        }
      },
      () => captureTouchedJournalOps(this.db, sessionID, touched),
    );
  }

  async commitSharedContextImportBundle(
    bundle: SharedContextImportCommitBundle,
  ): Promise<SessionInfo> {
    this.throwBeforeWrite();
    const { session, contextMessage, provenance } = bundle;
    if (
      String(contextMessage.info.sessionID) !== String(session.id) ||
      String(provenance.sessionID) !== String(session.id) ||
      // provenance id 还要包含 session 命名空间，同一个 share 导入第二个会话时必须有独立的回执。
      // 这里在唯一写入口做守卫，覆盖所有调用方，而不是只修某一个构造点。
      !provenance.id.includes(String(session.id)) ||
      contextMessage.info.role !== "user" ||
      contextMessage.info.visibility !== "model-only" ||
      contextMessage.info.source !== "shared_context"
    ) {
      throw new Error("Shared context import bundle identity is invalid");
    }
    const outcome = this.withJournaledWrite(
      session.id,
      () => {
        const existing = sessionRepository.getSession(this.db, session.id);
        if (existing) {
          const entry = sessionEntryRepository
            .sessionEntries(this.db, { sessionID: session.id, type: provenance.type })
            .find((candidate) => candidate.id === provenance.id);
          if (!entry) throw new Error("Shared context import session is incomplete");
          return { persisted: existing, created: false };
        }
        const persisted = sessionRepository.createSession(this.db, session);
        messageRepository.saveMessage(this.db, contextMessage.info);
        for (const part of contextMessage.parts) {
          messageRepository.savePart(this.db, part);
        }
        sessionEntryRepository.saveSessionEntry(this.db, provenance);
        return { persisted, created: true };
      },
      (result) => {
        if (!result.created) return [];
        const sessionId = String(session.id);
        const touched: JournalTouchedRow[] = [
          { kind: "message", messageID: String(contextMessage.info.id) },
          ...contextMessage.parts.map(
            (part): JournalTouchedRow => ({
              kind: "part",
              messageID: String(part.messageID),
              partID: String(part.id),
            }),
          ),
          { kind: "session_entry", entryID: provenance.id },
        ];
        return [
          ...captureSessionPutOps(this.db, sessionId),
          ...captureTouchedJournalOps(this.db, sessionId, touched),
        ];
      },
    );
    return outcome.persisted;
  }

  async transitionSharedContextImport(input: SharedContextImportTransition): Promise<boolean> {
    this.throwBeforeWrite();
    const sessionId = String(input.sessionID);
    const outcome = this.withJournaledWrite(
      input.sessionID,
      () => {
        const entry = sessionEntryRepository
          .sessionEntries(this.db, { sessionID: input.sessionID, type: "v4/shared_context_import" })
          .find((candidate) => {
            const data = candidate.data;
            return Boolean(
              data &&
              typeof data === "object" &&
              !Array.isArray(data) &&
              (data as Record<string, unknown>).contextId === input.contextId,
            );
          });
        if (!entry) return { applied: false, entryID: undefined, messageID: undefined };
        const data = entry.data as Record<string, unknown>;
        const expected = Array.isArray(input.expectedStatus)
          ? input.expectedStatus
          : [input.expectedStatus];
        if (!expected.includes(data.status as SharedContextImportTransition["status"])) {
          return { applied: false, entryID: undefined, messageID: undefined };
        }
        sessionEntryRepository.saveSessionEntry(this.db, {
          ...entry,
          time: { ...entry.time, updated: Date.now() },
          data: {
            ...data,
            status: input.status,
            ...(input.sourceId ? { sourceId: input.sourceId } : {}),
          },
        });
        const contextMessage = messageRepository
          .messages(this.db, { sessionID: input.sessionID })
          .find((message) => {
            const metadata = message.info.metadata;
            return Boolean(
              metadata &&
              typeof metadata === "object" &&
              (metadata as Record<string, unknown>).contextId === input.contextId,
            );
          });
        if (contextMessage) {
          messageRepository.saveMessage(this.db, {
            ...contextMessage.info,
            metadata: {
              ...(contextMessage.info.metadata ?? {}),
              sharedContextStatus: input.status,
            },
          });
        }
        return {
          applied: true,
          entryID: entry.id,
          messageID: contextMessage ? String(contextMessage.info.id) : undefined,
        };
      },
      (result) => {
        if (!result.applied) return [];
        const ops = [
          ...captureSessionEntryPutOps(this.db, sessionId, result.entryID ?? ""),
        ];
        if (result.messageID) {
          ops.push(...captureMessageWriteOps(this.db, sessionId, result.messageID));
        } else {
          // session_entry 更新仍会 touch session 行；没有 context message 时也要同步 session.touch。
          ops.push(...captureSessionTouchOps(this.db, sessionId));
        }
        return ops;
      },
    );
    return outcome.applied;
  }

  async updateSession(input: UpdateSessionInput): Promise<SessionInfo> {
    this.throwBeforeWrite();
    return this.withJournaledWrite(
      input.id,
      () => sessionRepository.updateSession(this.db, input),
      () => captureSessionPutOps(this.db, String(input.id)),
    );
  }

  async softDeleteSession(sessionID: SessionId, timeDeleted = Date.now()): Promise<void> {
    this.throwBeforeWrite();
    this.withJournaledWrite(
      sessionID,
      () => sessionRepository.softDeleteSession(this.db, sessionID, timeDeleted),
      () => captureSessionPutOps(this.db, String(sessionID)),
    );
  }

  async listOwnedSessionTrees(sessionIDs: SessionId[]): Promise<Map<SessionId, SessionId[]>> {
    return sessionRepository.readInSnapshot(this.db, () => sessionRepository.listOwnedSessionTrees(this.db, sessionIDs));
  }

  async listArtifactReferrers(sessionIDs: SessionId[]): Promise<Map<SessionId, SessionId[]>> {
    return sessionRepository.listArtifactReferrers(this.db, sessionIDs);
  }

  async purgeSessions(sessionIDs: SessionId[]): Promise<void> {
    this.throwBeforeWrite();
    // 只处理同一写锁内确认可删的树；被预留或已进入归档续删的会话不能在锁外先丢日志。
    sessionRepository.purgeSessions(this.db, sessionIDs, (id) => this.journal.deleteSession(id));
  }

  async getSession(sessionID: SessionId): Promise<SessionInfo | null> {
    return sessionRepository.getSession(this.db, sessionID);
  }

  async listSessions(input: ListSessionsInput = {}): Promise<SessionInfo[]> {
    return sessionRepository.listSessions(this.db, input);
  }

  async claimLegacySessionWorkspace(input: ClaimLegacySessionWorkspaceInput): Promise<number> {
    this.throwBeforeWrite();
    const appends: JournalWriteMarker[] = [];
    let changed = 0;
    this.db.exec("begin immediate");
    try {
      // 认领条件是 workspace_id is null：必须在 UPDATE 前确定受影响集合，并为每个
      // 旧库会话先捕获基线；只为已有 journal 建账会让首次认领后的路径状态无法重放。
      const targets = sessionRepository.legacySessionWorkspaceClaimTargets(this.db, input);
      for (const sessionId of targets) this.ensureJournalBaseline(sessionId);
      changed = sessionRepository.claimLegacySessionWorkspace(this.db, input);
      this.stageJournalWrites(appends, targets.map((sessionId) => ({
        sessionId: String(sessionId), ops: captureSessionPutOps(this.db, sessionId),
      })));
      this.db.exec("commit");
    } catch (error) {
      this.abortJournaledTransaction(error, appends);
    }
    this.completeJournalWrites(appends);
    return changed;
  }

  // 维护性 CAS 也会改变会话事实；旧库第一次走修复时必须先捕获 seq=0 基线，不能绕过 journal 留下不可恢复的路径状态。
  async repairLegacyRemoteSessionWorkspace(
    input: RepairLegacyRemoteSessionWorkspaceInput,
  ): Promise<boolean> {
    this.throwBeforeWrite();
    return this.withJournaledWrite(
      input.sessionID,
      () => sessionRepository.repairLegacyRemoteSessionWorkspace(this.db, input),
      (changed) => (changed ? captureSessionPutOps(this.db, String(input.sessionID)) : []),
    );
  }

  async repairRemoteSessionPaths(input: RepairRemoteSessionPathsInput): Promise<boolean> {
    this.throwBeforeWrite();
    return this.withJournaledWrite(
      input.sessionID,
      () => sessionRepository.repairRemoteSessionPaths(this.db, input),
      (changed) => (changed ? captureSessionPutOps(this.db, String(input.sessionID)) : []),
    );
  }

  async saveMessage(
    input: MessageInfo,
    copyFrom?: Parameters<SessionStorePort["saveMessage"]>[1],
  ): Promise<void> {
    this.throwBeforeWrite();
    this.withJournaledWrite(
      input.sessionID,
      () => messageRepository.saveMessage(this.db, input, copyFrom),
      () => captureMessageWriteOps(this.db, String(input.sessionID), String(input.id)),
    );
  }

  async removeMessage(input: { sessionID: SessionId; messageID: MessageId }): Promise<void> {
    this.throwBeforeWrite();
    this.withJournaledWrite(
      input.sessionID,
      () => messageRepository.removeMessage(this.db, input),
      () => [{ kind: "message.remove", messageID: String(input.messageID) }],
    );
  }

  async savePart(
    input: MessagePart,
    copyFrom?: Parameters<SessionStorePort["savePart"]>[1],
  ): Promise<void> {
    this.throwBeforeWrite();
    this.withJournaledWrite(
      input.sessionID,
      () => messageRepository.savePart(this.db, input, copyFrom),
      () =>
        capturePartWriteOps(
          this.db,
          String(input.sessionID),
          String(input.messageID),
          String(input.id),
        ),
    );
  }

  async removePart(input: {
    sessionID: SessionId;
    messageID: MessageId;
    partID: PartId;
  }): Promise<void> {
    this.throwBeforeWrite();
    this.withJournaledWrite(
      input.sessionID,
      () => messageRepository.removePart(this.db, input),
      () => [
        {
          kind: "part.remove",
          messageID: String(input.messageID),
          partID: String(input.partID),
        },
      ],
    );
  }

  async messageWithParts(input: {
    sessionID: SessionId;
    messageID: MessageId;
  }): Promise<MessageWithParts | null> {
    return messageRepository.messageWithParts(this.db, input);
  }

  async messages(input: Parameters<SessionStorePort["messages"]>[0]): Promise<MessageWithParts[]> {
    return messageRepository.messages(this.db, input);
  }

  async saveSessionEntry(input: SessionEntryInfo): Promise<void> {
    this.throwBeforeWrite();
    this.withJournaledOwnedRowWrite(
      input.sessionID,
      "session_entry",
      input.id,
      (previousOwner) => sessionEntryRepository.saveSessionEntry(this.db, input, previousOwner),
      (sessionId) =>
        captureSessionEntryWriteOps(this.db, sessionId, input.id, input.touchSession !== false),
      () => ({ kind: "session_entry.remove", entryID: input.id }),
    );
  }

  async sessionEntries(input: {
    sessionID: SessionId;
    type?: SessionEntryType | string;
  }): Promise<SessionEntryInfo[]> {
    if (input.type !== sessionEntryRepository.RECOVERY_CHECKPOINT_TYPE) {
      return sessionEntryRepository.sessionEntries(this.db, input);
    }
    // 修复原因（2026-12-27）：检查点与 SQL 水位须取自同一快照；超前的序号不是已提交证据。
    return sessionRepository.readInSnapshot(this.db, () => {
      const entries = sessionEntryRepository.sessionEntries(this.db, input);
      if (!entries.length) return entries;
      const watermark = readJournalWatermark(this.db, input.sessionID);
      const loaded = this.journal.loadSessionState(String(input.sessionID));
      return entries.map((entry) => {
        const seq = (entry.data as { journalSeq?: unknown } | null)?.journalSeq;
        const journalRow = loaded?.state.sessionEntries.find((row) =>
          row.id === entry.id && row.type === sessionEntryRepository.RECOVERY_CHECKPOINT_TYPE,
        );
        const journalData = journalRow ? JSON.parse(journalRow.data) as unknown : undefined;
        const verified = watermark && loaded && journalRow && typeof seq === "number" &&
          Number.isSafeInteger(seq) && seq > 0 && seq <= watermark.seq &&
          stableStringify(journalData) === stableStringify(entry.data);
        return verified ? entry : { ...entry, data: null };
      });
    });
  }

  // ── session_input 账本──

  async saveSessionInput(input: {
    id: string;
    sessionID: SessionId;
    kind: string;
    delivery: SessionInputDelivery;
    payload: { text: string; [key: string]: unknown };
  }): Promise<void> {
    this.throwBeforeWrite();
    this.withJournaledWrite(
      input.sessionID,
      () => sessionInputRepository.saveSessionInput(this.db, input),
      (changed) => changed ? captureSessionInputPutOps(this.db, input.sessionID, input.id) : [],
    );
  }

  async commitPermissionFullAccess(
    input: Parameters<NonNullable<SessionStorePort["commitPermissionFullAccess"]>>[0],
  ): Promise<void> {
    this.throwBeforeWrite();
    const sessionId = String(input.sessionID);
    const appends: JournalWriteMarker[] = [];
    try {
      permissionFullAccessRepository.commitPermissionFullAccessSync(this.db, input, {
        onBegin: () => this.ensureJournalBaseline(input.sessionID),
        onBeforeCommit: (db, sessionID) => {
          const touched: JournalTouchedRow[] = [
            ...input.queueItemIds.map(
              (id): JournalTouchedRow => ({ kind: "session_input", inputID: id }),
            ),
            { kind: "session_entry", entryID: input.execution.id },
            { kind: "session_entry", entryID: input.receipt.id },
          ];
          const ops = captureTouchedJournalOps(db, String(sessionID), touched);
          this.stageJournalWrites(appends, [{ sessionId, ops }]);
        },
      });
    } catch (error) {
      this.abortJournaledTransaction(error, appends);
    }
    this.completeJournalWrites(appends);
  }

  async updateSessionInputs(
    input: Parameters<NonNullable<SessionStorePort["updateSessionInputs"]>>[0],
  ): Promise<void> {
    this.throwBeforeWrite();
    if (input.updates.length === 0) return;
    const sessionId = String(input.sessionID);
    const appends: JournalWriteMarker[] = [];
    try {
      sessionInputRepository.updateSessionInputs(this.db, input, {
        onBegin: () => this.ensureJournalBaseline(input.sessionID),
        onBeforeCommit: (db, _sessionID, updatedInputIDs) => {
          const ops = [...new Set(updatedInputIDs)].flatMap((id) =>
            captureSessionInputPutOps(db, sessionId, id),
          );
          this.stageJournalWrites(appends, [{ sessionId, ops }]);
        },
      });
    } catch (error) {
      this.abortJournaledTransaction(error, appends);
    }
    this.completeJournalWrites(appends);
  }

  async promoteSessionInput(input: {
    id: string;
    sessionID: SessionId;
    message: MessageInfo;
    parts: MessagePart[];
  }): Promise<void> {
    this.throwBeforeWrite();
    const sessionId = String(input.sessionID);
    const appends: JournalWriteMarker[] = [];
    try {
      sessionInputRepository.promoteSessionInput(this.db, input, {
        onBegin: () => this.ensureJournalBaseline(input.sessionID),
        onBeforeCommit: (db, touched) => {
          const ops = captureTouchedJournalOps(db, sessionId, touched);
          this.stageJournalWrites(appends, [{ sessionId, ops }]);
        },
      });
    } catch (error) {
      this.abortJournaledTransaction(error, appends);
    }
    this.completeJournalWrites(appends);
  }

  async markSessionInputPromoted(input: {
    id: string;
    sessionID: SessionId;
    promotedMessageID: MessageId;
  }): Promise<void> {
    this.throwBeforeWrite();
    const sessionId = String(input.sessionID);
    this.withJournaledWrite(
      input.sessionID,
      () => sessionInputRepository.markSessionInputPromoted(this.db, input),
      (changed) =>
        changed ? captureSessionInputPutOps(this.db, sessionId, input.id) : [],
    );
  }

  async settleSessionInput(input: {
    id: string;
    sessionID: SessionId;
    status: "cancelled" | "discarded" | "failed";
    reason?: string;
  }): Promise<void> {
    this.throwBeforeWrite();
    const sessionId = String(input.sessionID);
    this.withJournaledWrite(
      input.sessionID,
      () => sessionInputRepository.settleSessionInput(this.db, input),
      (changed) =>
        changed ? captureSessionInputPutOps(this.db, sessionId, input.id) : [],
    );
  }

  async listSessionInputs(input: {
    sessionID: SessionId;
    status?: SessionInputStatus;
  }): Promise<SessionInputRecord[]> {
    return sessionInputRepository.listSessionInputs(this.db, input);
  }

  async getSessionInputById(id: string): Promise<SessionInputRecord | null> {
    return sessionInputRepository.getSessionInputById(this.db, id);
  }

  async readTodos(input: { sessionID: SessionId }): Promise<TodoItem[]> {
    return todoRepository.readTodos(this.db, input);
  }

  async updateTodos(input: { sessionID: SessionId; todos: TodoItem[] }): Promise<void> {
    this.throwBeforeWrite();
    const appends: JournalWriteMarker[] = [];
    try {
      todoRepository.updateTodos(this.db, input, {
        onBegin: () => this.ensureJournalBaseline(input.sessionID),
        onBeforeCommit: (db, sessionID) => {
          const toSessionId = String(sessionID);
          const ops = captureTodoReplaceOps(db, toSessionId);
          this.stageJournalWrites(appends, [{ sessionId: toSessionId, ops }]);
        },
      });
    } catch (error) {
      this.abortJournaledTransaction(error, appends);
    }
    this.completeJournalWrites(appends);
  }

  async readTarget(input: { sessionID: SessionId }): Promise<SessionGoal | null> {
    // deleting 时目标行还没级联删除，墓碑和目标必须按同一版本读取。
    return sessionRepository.readInSnapshot(this.db, () =>
      sessionRepository.isSessionPermanentlyDeleted(this.db, input.sessionID)
        ? null
        : readSessionTarget(this.db, input),
    );
  }

  async setTarget(input: {
    objective: string;
    sessionID: SessionId;
    status?: GoalStatus;
    tokenBudget?: number | null;
  }): Promise<SessionGoal> {
    return this.withJournaledTargetMutation(input.sessionID, () =>
      setSessionTarget(this.db, {
        objective: input.objective,
        sessionID: input.sessionID,
        status: input.status ?? "active",
        tokenBudget: input.tokenBudget,
      }),
    );
  }

  async cloneTargetForFork(input: {
    source: SessionGoal;
    sessionID: SessionId;
    status?: GoalStatus;
  }): Promise<SessionGoal> {
    this.throwBeforeWrite();
    return this.withJournaledTargetMutation(input.sessionID, () =>
      cloneSessionTargetForFork(this.db, {
        source: input.source,
        sessionID: input.sessionID,
        status: input.status ?? input.source.status,
      }),
    );
  }

  async createTarget(input: {
    objective: string;
    sessionID: SessionId;
    tokenBudget?: number | null;
  }): Promise<SessionGoal | null> {
    return this.withJournaledTargetMutation(input.sessionID, () =>
      createSessionTarget(this.db, input),
    );
  }

  async updateTargetStatus(input: {
    sessionID: SessionId;
    status: GoalStatus;
  }): Promise<SessionGoal | null> {
    return this.withJournaledTargetMutation(input.sessionID, () =>
      updateSessionTargetStatus(this.db, input),
    );
  }

  async startTargetRun(input: {
    sessionID: SessionId;
    targetID: string;
    inputID: string;
    startedAtMs: number;
  }): Promise<SessionGoal | null> {
    return this.withJournaledTargetMutation(input.sessionID, () =>
      startSessionTargetRun(this.db, input),
    );
  }

  async heartbeatTargetRun(input: {
    sessionID: SessionId;
    targetID: string;
    inputID: string;
    seenAtMs: number;
  }): Promise<SessionGoal | null> {
    return this.withJournaledTargetMutation(input.sessionID, () =>
      heartbeatSessionTargetRun(this.db, input),
    );
  }

  async finishTargetRun(input: {
    sessionID: SessionId;
    targetID: string;
    inputID: string;
    endedAtMs: number;
    status?: GoalStatus;
    tokensUsedDelta?: number;
  }): Promise<SessionGoal | null> {
    return this.withJournaledTargetMutation(input.sessionID, () =>
      finishSessionTargetRun(this.db, input),
    );
  }

  async recoverInterruptedTargetRun(input: { sessionID: SessionId }): Promise<SessionGoal | null> {
    return this.withJournaledTargetMutation(input.sessionID, () =>
      recoverInterruptedSessionTargetRun(this.db, input),
    );
  }

  async accountTargetUsage(input: {
    sessionID: SessionId;
    targetID: string;
    tokensUsedDelta?: number;
    timeUsedSecondsDelta?: number;
  }): Promise<SessionGoal | null> {
    return this.withJournaledTargetMutation(input.sessionID, () =>
      accountSessionTargetUsage(this.db, input),
    );
  }

  async updateTargetSummaryTitle(input: {
    sessionID: SessionId;
    targetID: string;
    summaryTitle: string;
  }): Promise<SessionGoal | null> {
    return this.withJournaledTargetMutation(input.sessionID, () =>
      updateSessionTargetSummaryTitle(this.db, input),
    );
  }

  async clearTarget(input: { sessionID: SessionId }): Promise<boolean> {
    return this.withJournaledTargetMutation(input.sessionID, () =>
      clearSessionTarget(this.db, input),
    );
  }

  async recordModelUsage(input: ModelUsageRecord): Promise<void> {
    this.throwBeforeWrite();
    this.withJournaledOwnedRowWrite(
      input.sessionID,
      "model_usage",
      input.id,
      () => usageRepository.recordModelUsage(this.db, input),
      (sessionId) => captureModelUsagePutOps(this.db, sessionId, input.id),
      () => ({ kind: "model_usage.remove", usageID: input.id }),
    );
  }

  async upsertTurnUsage(input: TurnUsageRecord): Promise<void> {
    this.throwBeforeWrite();
    this.withJournaledWrite(
      input.sessionID,
      () => usageRepository.upsertTurnUsage(this.db, input),
      () => captureTurnUsagePutOps(this.db, String(input.sessionID), input.turnID),
    );
  }

  async upsertToolUsage(input: ToolUsageRecord): Promise<void> {
    this.throwBeforeWrite();
    this.withJournaledOwnedRowWrite(
      input.sessionID,
      "tool_usage",
      input.id,
      () => usageRepository.upsertToolUsage(this.db, input),
      (sessionId) => captureToolUsagePutOps(this.db, sessionId, input.id),
      () => ({ kind: "tool_usage.remove", usageID: input.id }),
    );
  }

  async queryAppUsage(input: AppUsageQueryInput): Promise<AppUsageQueryResult> {
    return usageRepository.queryAppUsage(this.db, input);
  }

  async queryTaskUsage(input: TaskUsageQueryInput): Promise<TaskUsageQueryResult> {
    return usageRepository.queryTaskUsage(this.db, input);
  }

  async recordInputHistory(input: {
    projectID: ProjectId;
    sessionID?: SessionId;
    text: string;
    attachments?: InputHistoryAttachment[];
    kind: InputHistoryKind;
    time?: { created?: number };
  }): Promise<InputHistoryEntry | null> {
    return inputHistoryRepository.recordInputHistory(this.db, input);
  }

  async recallPreviousInputHistory(input: {
    projectID: ProjectId;
    skip?: number;
  }): Promise<InputHistoryEntry | null> {
    return inputHistoryRepository.recallPreviousInputHistory(this.db, input);
  }

  async getProjectPermission(projectID: ProjectId): Promise<PermissionRuleset | null> {
    return localSettingsRepository.getProjectPermission(this.db, projectID);
  }

  async saveProjectPermission(input: {
    projectID: ProjectId;
    permission: PermissionRuleset;
  }): Promise<PermissionRuleset> {
    return localSettingsRepository.saveProjectPermission(this.db, input);
  }

  getProjectPermissionMode(projectID: ProjectId): CollaborationMode | null {
    return localSettingsRepository.getProjectPermissionMode(this.db, projectID);
  }

  saveProjectPermissionMode(input: {
    mode: CollaborationMode;
    projectID: ProjectId;
  }): CollaborationMode {
    return localSettingsRepository.saveProjectPermissionMode(this.db, input);
  }

  async setRevert(input: {
    sessionID: SessionId;
    revert: SessionRevert;
    summary?: { additions: number; deletions: number; files: number; diffs?: FileDiff[] };
  }): Promise<void> {
    await this.updateSession({
      id: input.sessionID,
      revert: input.revert,
      summary: input.summary
        ? {
            additions: input.summary.additions,
            deletions: input.summary.deletions,
            files: input.summary.files,
            diffs: input.summary.diffs,
          }
        : undefined,
    });
  }

  async commitConversationRewind(input: {
    sessionID: SessionId;
    revert: SessionRevert;
    restoreGoal: SessionGoal | null;
  }): Promise<SessionGoal | null> {
    this.throwBeforeWrite();
    return this.withJournaledWrite(
      input.sessionID,
      () => {
        sessionRepository.updateSession(this.db, { id: input.sessionID, revert: input.revert });
        const source = input.restoreGoal;
        if (source && source.sessionID !== input.sessionID)
          throw new Error("Goal snapshot belongs to another session");
        const target = source
          ? cloneSessionTargetForFork(this.db, {
              sessionID: input.sessionID,
              source,
              status: source.status === "active" ? "paused" : source.status,
            })
          : null;
        if (!source) clearSessionTarget(this.db, { sessionID: input.sessionID });
        return target;
      },
      () => {
        const sessionId = String(input.sessionID);
        const ops = [...captureSessionPutOps(this.db, sessionId)];
        const target = captureSessionTargetRow(this.db, sessionId) ?? null;
        ops.push(
          target
            ? { kind: "session_target.put", row: target }
            : { kind: "session_target.remove" },
        );
        ops.push(...captureSessionTouchOps(this.db, sessionId));
        return ops;
      },
    );
  }

  async clearRevert(sessionID: SessionId): Promise<void> {
    await this.updateSession({ id: sessionID, revert: null, summary: null });
  }

  async upsertScriptWorkflowDefinition(
    input: UpsertScriptWorkflowDefinitionInput,
  ): Promise<ScriptWorkflowDefinitionRecord> {
    return scriptWorkflowRunRepository.upsertScriptWorkflowDefinition(this.db, input);
  }

  async createScriptWorkflowRun(
    input: CreateScriptWorkflowRunInput,
  ): Promise<ScriptWorkflowRunRecord> {
    return scriptWorkflowRunRepository.createScriptWorkflowRun(this.db, input);
  }

  async updateScriptWorkflowRun(
    input: UpdateScriptWorkflowRunInput,
  ): Promise<ScriptWorkflowRunRecord> {
    return scriptWorkflowRunRepository.updateScriptWorkflowRun(this.db, input);
  }

  async getScriptWorkflowRun(runId: string): Promise<ScriptWorkflowRunRecord | null> {
    return scriptWorkflowRunRepository.getScriptWorkflowRun(this.db, runId);
  }

  async listScriptWorkflowRuns(input?: {
    cwd?: string;
    limit?: number;
    statuses?: readonly ScriptWorkflowRunStatus[];
  }): Promise<ScriptWorkflowRunRecord[]> {
    return scriptWorkflowRunRepository.listScriptWorkflowRuns(this.db, input);
  }

  async createScriptWorkflowActivity(
    input: CreateScriptWorkflowActivityInput,
  ): Promise<ScriptWorkflowActivityRecord> {
    return scriptWorkflowActivityRepository.createScriptWorkflowActivity(this.db, input);
  }

  async updateScriptWorkflowActivity(
    input: UpdateScriptWorkflowActivityInput,
  ): Promise<ScriptWorkflowActivityRecord> {
    return scriptWorkflowActivityRepository.updateScriptWorkflowActivity(this.db, input);
  }

  async findCachedScriptWorkflowActivity(input: {
    callPath: string;
    inputHash: string;
    runId: string;
  }): Promise<ScriptWorkflowActivityRecord | null> {
    return scriptWorkflowActivityRepository.findCachedScriptWorkflowActivity(this.db, input);
  }

  async listScriptWorkflowActivities(input: {
    runId: string;
  }): Promise<ScriptWorkflowActivityRecord[]> {
    return scriptWorkflowActivityRepository.listScriptWorkflowActivities(this.db, input);
  }

  async appendScriptWorkflowEvent(input: {
    activityId?: string;
    id: string;
    payload?: unknown;
    phase?: string;
    runId: string;
    type: string;
  }): Promise<ScriptWorkflowEventRecord> {
    return scriptWorkflowActivityRepository.appendScriptWorkflowEvent(this.db, input);
  }

  async listScriptWorkflowEvents(input: {
    limit?: number;
    runId: string;
  }): Promise<ScriptWorkflowEventRecord[]> {
    return scriptWorkflowActivityRepository.listScriptWorkflowEvents(this.db, input);
  }

  async createSessionTaskLink(input: CreateSessionTaskLinkInput): Promise<SessionTaskLinkRecord> {
    return scriptWorkflowActivityRepository.createSessionTaskLink(this.db, input);
  }

  /**
   * dynamic-workflow 执行引擎的 durable journal（dwf_* 表）。端口是同步的，所以这里返回
   * 端口对象本身而不是逐方法转发——引擎持有它、按自己的节奏读写。
   */
  workflowJournalStore(): JournalStorePort {
    this.dwfJournalStore ??= createDwfJournalStore(this.db);
    return this.dwfJournalStore;
  }

  debugCounts(sessionID?: SessionId): SessionStoreDebugCounts {
    return debugRepository.debugCounts(this.db, sessionID);
  }
}

export function createSqliteSessionStore(
  options: SqliteSessionStoreOptions = {},
): Promise<SqliteSessionStore> {
  return SqliteSessionStore.open(options);
}

export function openStartupSqliteSessionStore(
  options: SqliteSessionStoreOptions = {},
): Promise<SqliteSessionStore> {
  return SqliteSessionStore.open(options);
}

export { getDefaultSessionDbPath };

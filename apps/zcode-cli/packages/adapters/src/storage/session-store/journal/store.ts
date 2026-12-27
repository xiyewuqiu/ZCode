import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_SESSION_JOURNAL_MAX_BYTES,
  DEFAULT_SESSION_JOURNAL_MAX_ENTRIES,
  emptyJournalState,
  type SessionJournalBatch,
  type SessionJournalEntry,
  type SessionJournalLoaded,
  type SessionJournalOp,
  type SessionJournalOptions,
  type SessionJournalPaths,
  type SessionJournalState,
  type SessionJournalWatermark,
} from "./contract.js";
import {
  applyJournalOps,
  createJournalRecord,
  createJournalSnapshot,
  decodeJournalEntryLine,
  decodeJournalSnapshotText,
  encodeJournalEntry,
  encodeJournalSnapshot,
  journalOpOwnershipError,
  isInterruptedRecord,
  projectionDigest,
} from "./codecs.js";

/** 建基线、恢复和压缩共用同一投影读取，不能只凭最后一条事件摘要证明整份快照一致。 */
export function captureSessionJournalState(db: DatabaseSync, sessionId: string): SessionJournalState {
  function rows<T>(table: string, order: string): T[] {
    return db.prepare(`select * from ${table} where session_id = ? order by ${order}`)
      .all(sessionId).map((row) => ({ ...row }) as unknown as T);
  }
  const session = db.prepare("select * from session where id = ?").get(sessionId);
  const target = db.prepare("select * from session_target where session_id = ?").get(sessionId);
  return {
    session: session ? { ...session } as unknown as SessionJournalState["session"] : null,
    messages: rows("message", "sequence is null, sequence, time_created, rowid"),
    parts: rows("part", "message_id, sequence is null, sequence, time_created, id"),
    sessionEntries: rows("session_entry", "time_created, rowid"),
    sessionInputs: rows("session_input", "admitted_sequence, rowid"),
    todos: rows("todo", "position"),
    sessionTarget: target ? { ...target } as unknown as SessionJournalState["sessionTarget"] : null,
    modelUsages: rows("model_usage", "started_at, id"),
    toolUsages: rows("tool_usage", "started_at, id"),
    turnUsages: rows("turn_usage", "started_at, turn_id"),
  };
}

const SNAPSHOT_SUFFIX = ".snapshot.json";
const JOURNAL_SUFFIX = ".journal";
const META_SUFFIX = ".meta.json";

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

interface SessionJournalCache extends SessionJournalLoaded {
  lastAppend?: { seq: number; previousBytes: number };
}

export function encodeSessionJournalKey(sessionId: string): string {
  return Buffer.from(sessionId, "utf8").toString("base64url");
}

export function decodeSessionJournalKey(key: string): string | null {
  const sessionId = Buffer.from(key, "base64url").toString("utf8");
  return sessionId && encodeSessionJournalKey(sessionId) === key ? sessionId : null;
}

export function getSessionJournalPaths(rootDir: string, sessionId: string): SessionJournalPaths {
  const key = encodeSessionJournalKey(sessionId);
  if (decodeSessionJournalKey(key) !== sessionId) throw new Error("Invalid session journal key");
  return {
    journal: join(rootDir, `${key}${JOURNAL_SUFFIX}`),
    snapshot: join(rootDir, `${key}${SNAPSHOT_SUFFIX}`),
    // 只为显式永久删除保留旧文件定位；文件 ack 不证明本库已经提交。
    meta: join(rootDir, `${key}${META_SUFFIX}`),
  };
}

function writeAll(handle: number, bytes: Buffer, progress = { written: 0 }): void {
  // writeSync 允许短写；记录每次实际写入字节数，以便 fsync、close 异常时也能核对尾部。
  while (progress.written < bytes.length) {
    const count = writeSync(handle, bytes, progress.written, bytes.length - progress.written);
    if (count <= 0) throw new Error("Session journal write made no progress");
    progress.written += count;
  }
  fsyncSync(handle);
}

function atomicWriteFileSync(path: string, bytes: Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporaryPath = `${path}.tmp-${process.pid}-${randomUUID()}`;
  const handle = openSync(temporaryPath, "wx", 0o600);
  try {
    try {
      writeAll(handle, bytes);
    } finally {
      closeSync(handle);
    }
    renameSync(temporaryPath, path);
  } catch (error) {
    try {
      rmSync(temporaryPath, { force: true });
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Session journal temporary file cleanup failed", { cause: error });
    }
    throw error;
  }
}

function appendLineSync(path: string, line: Buffer, expectedBytes: number, afterSync: () => void): void {
  const progress = { written: 0 };
  const handle = openSync(path, "a", 0o600);
  try {
    try {
      if (fstatSync(handle).size !== expectedBytes) throw new Error("Session journal changed before append");
      writeAll(handle, line, progress);
    } finally {
      closeSync(handle);
    }
    afterSync();
  } catch (error) {
    // append 尚未返回，外层没有 rollbackAppend 凭据。不可直接截到旧长度，否则会删掉别人的尾部。
    if (progress.written) {
      try {
        truncateTail(path, expectedBytes, line.subarray(0, progress.written));
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], "Session journal append rollback failed", { cause: error });
      }
    }
    throw error;
  }
}

function truncateTail(path: string, offset: number, expected: Buffer): void {
  const handle = openSync(path, "r+");
  try {
    const length = expected.length;
    if (fstatSync(handle).size !== offset + length) throw new Error("Session journal tail changed");
    const actual = Buffer.alloc(length);
    if (readSync(handle, actual, 0, length, offset) !== length || !actual.equals(expected)) {
      throw new Error("Session journal rollback tail mismatch");
    }
    ftruncateSync(handle, offset);
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}

function assertStateOwnership(sessionId: string, state: SessionJournalState): void {
  if (state.session && state.session.id !== sessionId) throw new Error("Session journal snapshot session mismatch");
  if (state.sessionTarget && state.sessionTarget.session_id !== sessionId) {
    throw new Error("Session journal snapshot target owner mismatch");
  }
  const collections = [state.messages, state.parts, state.sessionEntries, state.sessionInputs,
    state.todos, state.modelUsages, state.toolUsages, state.turnUsages];
  for (const rows of collections) {
    for (const row of rows) {
      if (row.session_id !== sessionId) throw new Error("Session journal snapshot row owner mismatch");
    }
  }
}

function snapshotCache(sessionId: string, state: SessionJournalState, seq: number, entryChecksum?: string): SessionJournalCache {
  assertStateOwnership(sessionId, state);
  return {
    sessionId, state, snapshotState: state, snapshotSeq: seq, snapshotEntryChecksum: entryChecksum,
    lastSeq: seq, entries: [], journalBytes: 0, journalEntryCount: 0, truncatedInvalidTail: false,
  };
}

function readJournalBytes(cache: SessionJournalCache, bytes: Buffer): void {
  let previous: number | undefined;
  while (cache.journalBytes < bytes.length) {
    const newline = bytes.indexOf(0x0a, cache.journalBytes);
    if (newline < 0) {
      // 完整 JSON 但缺换行不是可安全丢弃的中断写；先做语法探测，避免把完整坏记录当尾片段吞掉。
      const tail = bytes.subarray(cache.journalBytes);
      let completeJson = false;
      try {
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(tail, { stream: true });
        try {
          JSON.parse(text);
          completeJson = true;
        } catch {
          // 语法未闭合时再由严格的写入器前缀解析判断是否可安全截尾。
        }
      } catch {
        throw new Error("Unrecognized or unterminated session journal record");
      }
      if (completeJson || !isInterruptedRecord(tail, cache.sessionId, cache.lastSeq + 1)) {
        throw new Error("Unrecognized or unterminated session journal record");
      }
      cache.interruptedTail = Buffer.from(tail);
      break;
    }
    const line = decoder.decode(bytes.subarray(cache.journalBytes, newline));
    const entry = decodeJournalEntryLine(line);
    if (!entry || entry.sessionId !== cache.sessionId ||
      entry.ops.some((op) => journalOpOwnershipError(cache.sessionId, op) !== null)) {
      throw new Error(`Corrupt or incompatible session journal record at byte ${cache.journalBytes}`);
    }
    if (previous !== undefined && entry.seq !== previous + 1) throw new Error("Session journal sequence gap");
    previous = entry.seq;
    cache.journalBytes = newline + 1;
    cache.journalEntryCount++;
    // 已换快照、还没换日志就崩溃时，旧日志仍含被覆盖的连续前缀。
    if (entry.seq <= cache.snapshotSeq) {
      if (entry.seq === cache.snapshotSeq) {
        if (cache.snapshotEntryChecksum && entry.checksum !== cache.snapshotEntryChecksum) {
          throw new Error("Session journal snapshot boundary mismatch");
        }
        cache.snapshotEntryChecksum = entry.checksum;
      }
      continue;
    }
    if (entry.seq !== cache.lastSeq + 1) throw new Error("Session journal sequence gap after snapshot");
    cache.lastSeq = entry.seq;
    cache.entries.push(entry);
    cache.state = applyJournalOps(cache.state, entry.ops);
  }
  // 两次 rename 之间只可能留下完整旧前缀；旧前缀可以来自更早的快照，不要求从 seq=1 开始，
  // 但必须连续到达当前快照边界，否则继续追加会永久造出序号缺口。
  if (previous !== undefined && previous < cache.snapshotSeq) throw new Error("Missing session journal snapshot boundary");
}

function validatePosition(cache: SessionJournalCache, watermark: SessionJournalWatermark): void {
  const checksum = watermark.seq === cache.snapshotSeq
    ? cache.snapshotEntryChecksum
    : cache.entries[watermark.seq - cache.snapshotSeq - 1]?.checksum;
  if (watermark.seq < cache.snapshotSeq || watermark.seq > cache.lastSeq || checksum !== watermark.checksum) {
    throw new Error("Session journal watermark is outside the verified log or has a different checksum");
  }
}

export class SessionJournal {
  readonly rootDir: string;
  readonly inMemory: boolean;
  private readonly maxJournalBytes: number;
  private readonly maxJournalEntries: number;
  private readonly now: () => number;
  private readonly hooks: NonNullable<SessionJournalOptions["hooks"]>;
  private readonly cache = new Map<string, SessionJournalCache>();

  constructor(options: SessionJournalOptions) {
    this.inMemory = options.inMemory ?? false;
    this.rootDir = options.rootDir;
    if (!this.inMemory && !this.rootDir.trim()) throw new Error("Session journal file backend requires a rootDir");
    this.maxJournalBytes = options.maxJournalBytes ?? DEFAULT_SESSION_JOURNAL_MAX_BYTES;
    this.maxJournalEntries = options.maxJournalEntries ?? DEFAULT_SESSION_JOURNAL_MAX_ENTRIES;
    if (!Number.isSafeInteger(this.maxJournalBytes) || this.maxJournalBytes <= 0) {
      throw new Error("Session journal maxJournalBytes must be a positive integer");
    }
    if (!Number.isSafeInteger(this.maxJournalEntries) || this.maxJournalEntries <= 0) {
      throw new Error("Session journal maxJournalEntries must be a positive integer");
    }
    this.now = options.now ?? Date.now;
    this.hooks = options.hooks ?? {};
  }

  hasSession(sessionId: string): boolean {
    if (this.inMemory) return this.cache.has(sessionId);
    const paths = getSessionJournalPaths(this.rootDir, sessionId);
    return existsSync(paths.snapshot) || existsSync(paths.journal);
  }

  sessionIds(): string[] {
    if (this.inMemory) return [...this.cache.keys()];
    if (!existsSync(this.rootDir)) return [];
    const ids = new Set<string>();
    for (const name of readdirSync(this.rootDir)) {
      const suffix = [SNAPSHOT_SUFFIX, JOURNAL_SUFFIX].find((candidate) => name.endsWith(candidate));
      if (!suffix) continue;
      const sessionId = decodeSessionJournalKey(name.slice(0, -suffix.length));
      if (!sessionId) throw new Error("Invalid session journal filename");
      ids.add(sessionId);
    }
    return [...ids];
  }

  initializeBaseline(sessionId: string, state: SessionJournalState): boolean {
    if (this.hasSession(sessionId)) return false;
    const snapshot = createJournalSnapshot({ sessionId, seq: 0, time: this.now(), state });
    const cache = snapshotCache(sessionId, snapshot.state, 0);
    if (!this.inMemory) {
      const paths = getSessionJournalPaths(this.rootDir, sessionId);
      atomicWriteFileSync(paths.snapshot, Buffer.from(encodeJournalSnapshot(snapshot)));
    }
    this.cache.set(sessionId, cache);
    return true;
  }

  release(sessionId: string): void {
    if (!this.inMemory) this.cache.delete(sessionId);
  }

  private loadCache(sessionId: string, journalBytes?: Buffer): SessionJournalCache {
    const cached = this.cache.get(sessionId);
    if (cached) return cached;
    const paths = getSessionJournalPaths(this.rootDir, sessionId);
    if (this.inMemory) throw new Error("Missing session journal snapshot");
    if (!existsSync(paths.snapshot)) {
      // 压缩后的日志只有后缀，或旧会话首次写入仅有增量；不能默认缺失的快照总是空基线。
      const cache = snapshotCache(sessionId, emptyJournalState(), 0);
      readJournalBytes(cache, journalBytes ?? readFileSync(paths.journal));
      if (cache.entries[0]?.ops[0]?.kind !== "session.put") throw new Error("Missing session journal creation boundary");
      cache.missingSnapshot = true;
      this.cache.set(sessionId, cache);
      return cache;
    }
    const snapshot = decodeJournalSnapshotText(decoder.decode(readFileSync(paths.snapshot)));
    if (!snapshot || snapshot.sessionId !== sessionId) throw new Error("Corrupt or mismatched session journal snapshot");
    const cache = snapshotCache(sessionId, snapshot.state, snapshot.seq, snapshot.entryChecksum);
    if (existsSync(paths.journal)) readJournalBytes(cache, journalBytes ?? readFileSync(paths.journal));
    // 原 v1 压缩后可能只剩快照，此处绑定已校验的内容，不能把旧文件 ack 当成 SQL 提交凭据。
    if (snapshot.seq > 0) cache.snapshotEntryChecksum ??= snapshot.checksum;
    this.cache.set(sessionId, cache);
    return cache;
  }

  loadSessionState(sessionId: string): SessionJournalLoaded | null {
    if (!this.hasSession(sessionId)) return null;
    const cache = this.loadCache(sessionId);
    return { ...cache, entries: [...cache.entries] };
  }

  /** 仅在投影写锁内调用。每次都按磁盘原文重载，等长替换也不能沿用旧缓存。 */
  loadForProjection(sessionId: string, watermark: SessionJournalWatermark | null): SessionJournalLoaded {
    let journalBytes: Buffer | undefined;
    const cached = this.cache.get(sessionId);
    if (cached && !this.inMemory) {
      const paths = getSessionJournalPaths(this.rootDir, sessionId);
      // 修复依据：仅比较长度会把等长损坏/替换文件误当成旧日志；写锁内重读快照和日志才能核对真实前缀。
      journalBytes = existsSync(paths.journal) ? readFileSync(paths.journal) : Buffer.alloc(0);
      this.release(sessionId);
    }
    const cache = this.loadCache(sessionId, journalBytes);
    if (watermark) validatePosition(cache, watermark);
    return cache;
  }

  /** 恢复提交后重新取写锁。若其他连接已经完成修复，不拿旧的字节偏移去截新文件。 */
  repairInterruptedTail(previous: SessionJournalLoaded, watermark: SessionJournalWatermark | null): boolean {
    const { sessionId, journalBytes, interruptedTail } = previous;
    if (!interruptedTail || this.inMemory) return false;
    this.release(sessionId);
    const cache = this.loadForProjection(sessionId, watermark);
    if (!cache.interruptedTail) return false;
    if (cache.lastSeq !== (watermark?.seq ?? 0) || cache.lastSeq !== previous.lastSeq ||
      cache.journalBytes !== journalBytes || !cache.interruptedTail.equals(interruptedTail)) {
      throw new Error("Session journal interrupted tail changed during recovery");
    }
    truncateTail(getSessionJournalPaths(this.rootDir, sessionId).journal, journalBytes, interruptedTail);
    delete cache.interruptedTail;
    cache.truncatedInvalidTail = true;
    return true;
  }

  appendEntry(sessionId: string, ops: SessionJournalOp[], time?: number, batch?: SessionJournalBatch): SessionJournalEntry {
    if (!ops.length) throw new Error("Session journal entry requires at least one op");
    if (!this.hasSession(sessionId)) this.initializeBaseline(sessionId, emptyJournalState());
    const cache = this.loadCache(sessionId);
    if (cache.interruptedTail || cache.missingSnapshot) throw new Error("Session journal requires recovery before append");
    const seq = cache.lastSeq + 1;
    const entry = createJournalRecord({ sessionId, seq, time: time ?? this.now(), ops, batch });
    const line = Buffer.from(`${encodeJournalEntry(entry)}\n`);
    const state = applyJournalOps(cache.state, entry.ops);
    const previousBytes = cache.journalBytes;
    if (!this.inMemory) {
      try {
        appendLineSync(getSessionJournalPaths(this.rootDir, sessionId).journal, line, previousBytes,
          () => this.hooks.afterAppendSync?.(sessionId));
      } catch (error) {
        this.release(sessionId);
        throw error;
      }
    }
    cache.state = state;
    cache.entries.push(entry);
    cache.lastSeq = seq;
    cache.journalEntryCount++;
    cache.journalBytes += line.length;
    cache.lastAppend = { seq, previousBytes };
    return entry;
  }

  /** 必须由调用方先证明 SQL 事务未提交。长度与尾部原文都相同，才有权撤销这次追加。 */
  rollbackAppend(sessionId: string, seq: number): void {
    const cache = this.loadCache(sessionId);
    const last = cache.entries.at(-1);
    if (cache.lastSeq !== seq || cache.lastAppend?.seq !== seq || !last || last.seq !== seq) {
      throw new Error("Session journal rollback cannot identify the last append");
    }
    const { previousBytes } = cache.lastAppend;
    if (!this.inMemory) {
      const line = Buffer.from(`${encodeJournalEntry(last)}\n`);
      try {
        truncateTail(getSessionJournalPaths(this.rootDir, sessionId).journal, previousBytes, line);
      } finally {
        this.release(sessionId);
      }
      return;
    }
    cache.entries.pop();
    cache.state = cache.entries.reduce((state, entry) => applyJournalOps(state, entry.ops), cache.snapshotState);
    cache.lastSeq--;
    cache.journalEntryCount--;
    cache.journalBytes = previousBytes;
    delete cache.lastAppend;
  }

  needsCompaction(sessionId: string): boolean {
    const cache = this.cache.get(sessionId);
    return !!cache && (cache.missingSnapshot === true || cache.journalBytes >= this.maxJournalBytes ||
      cache.journalEntryCount >= this.maxJournalEntries);
  }

  /** 第一把写锁只发布已核实的快照。返回的清理步骤必须在成功释放该锁后重新持锁执行。 */
  prepareCompaction(db: DatabaseSync, sessionId: string): (() => void) | undefined {
    if (!db.isTransaction) throw new Error("Session journal compaction requires the write lock");
    const deleting = db.prepare("select 1 from session_purge where session_id=?");
    if (deleting.get(sessionId)) return;
    const watermark = readJournalWatermark(db, sessionId);
    if (!watermark) return;
    const rebuilding = this.cache.get(sessionId)?.missingSnapshot;
    this.release(sessionId);
    // 解析和清理复核必须使用同一份原文字节，不能在校验之后再读另一份文件作为删除凭据。
    const paths = getSessionJournalPaths(this.rootDir, sessionId);
    const oldLog = this.inMemory ? undefined : readFileSync(paths.journal);
    const cache = this.loadCache(sessionId, oldLog);
    validatePosition(cache, watermark);
    if (cache.missingSnapshot && !rebuilding) throw new Error("Session journal snapshot lost before compaction");
    if (cache.interruptedTail || cache.lastSeq !== watermark.seq) {
      throw new Error("Cannot compact unprojected session journal entries");
    }
    if (!cache.journalEntryCount) return;
    if (projectionDigest(cache.state) !== projectionDigest(captureSessionJournalState(db, sessionId))) {
      throw new Error("Session journal compaction projection mismatch");
    }
    const snapshot = createJournalSnapshot({
      sessionId, seq: cache.lastSeq, entryChecksum: watermark.checksum, time: this.now(), state: cache.state,
    });
    const snapshotBytes = Buffer.from(encodeJournalSnapshot(snapshot));
    if (!this.inMemory) atomicWriteFileSync(paths.snapshot, snapshotBytes);
    this.release(sessionId);
    this.hooks.afterSnapshotWrite?.(sessionId);
    return () => {
      if (!db.isTransaction) throw new Error("Session journal trim requires the write lock");
      this.hooks.beforeJournalReplace?.(sessionId);
      // 两次锁之间可能另有写入或清理。即便长度未变，也不能把另一份日志当成本次快照的前缀。
      const current = readJournalWatermark(db, sessionId);
      if (deleting.get(sessionId) || current?.seq !== watermark.seq || current.checksum !== watermark.checksum) return;
      if (oldLog) {
        if (!readFileSync(paths.snapshot).equals(snapshotBytes) || !readFileSync(paths.journal).equals(oldLog)) {
          throw new Error("Session journal changed before trim");
        }
        atomicWriteFileSync(paths.journal, Buffer.alloc(0));
      }
      this.cache.set(sessionId, snapshotCache(sessionId, snapshot.state, snapshot.seq, snapshot.entryChecksum));
      this.hooks.afterJournalReplace?.(sessionId);
    };
  }

  deleteSession(sessionId: string): void {
    this.cache.delete(sessionId);
    if (this.inMemory) return;
    const paths = getSessionJournalPaths(this.rootDir, sessionId);
    for (const path of [paths.journal, paths.snapshot, paths.meta]) rmSync(path, { force: true });
  }
}

const POSITION_SCOPE = "scope='session' and namespace='session-journal' and key='projection'";

export function projectedSessionIds(db: DatabaseSync): string[] {
  return db.prepare(`select scope_id from local_setting where ${POSITION_SCOPE}`).all()
    .map((row) => String(row.scope_id));
}

export function readJournalWatermark(db: DatabaseSync, sessionId: string): SessionJournalWatermark | null {
  const row = db.prepare(`select schema_version, value from local_setting where ${POSITION_SCOPE} and scope_id=?`)
    .get(sessionId);
  if (!row) return null;
  let value: unknown;
  try {
    value = JSON.parse(String(row.value));
  } catch (error) {
    throw new Error("Invalid session journal watermark", { cause: error });
  }
  if (row.schema_version !== 1 || !value || typeof value !== "object" ||
    !("seq" in value) || typeof value.seq !== "number" || !Number.isSafeInteger(value.seq) || value.seq < 1 ||
    !("checksum" in value) || typeof value.checksum !== "string" || !/^[a-f0-9]{64}$/.test(value.checksum)) {
    throw new Error("Invalid session journal watermark");
  }
  return { seq: value.seq, checksum: value.checksum };
}

export function stageJournalWatermark(db: DatabaseSync, sessionId: string, position: SessionJournalWatermark): void {
  if (!db.isTransaction) throw new Error("Session journal watermark requires a projection transaction");
  const { seq, checksum } = position;
  const now = Date.now();
  // 只保存位置和摘要，不把 entry 的 ops 或正文再次写进水位。恢复和业务提交共用本入口。
  const updated = db.prepare(`insert into local_setting
    (scope,scope_id,namespace,key,value,schema_version,time_created,time_updated)
    values ('session',?,'session-journal','projection',?,1,?,?)
    on conflict(scope,scope_id,namespace,key) do update set
      value=excluded.value,time_updated=excluded.time_updated
    where local_setting.schema_version=1 and json_extract(local_setting.value, '$.seq') < ?`)
    .run(sessionId, JSON.stringify({ seq, checksum }), now, now, seq);
  // changes 只证明外层语句命中，不能证明触发器执行后同事务可见的水位仍对应本次追加。
  const staged = readJournalWatermark(db, sessionId);
  if (updated.changes !== 1 || staged?.seq !== seq || staged.checksum !== checksum) {
    throw new Error("Session journal watermark did not advance to the projected entry");
  }
}

export function repairInterruptedTails(
  db: DatabaseSync,
  journal: SessionJournal,
  tails: readonly SessionJournalLoaded[],
): number {
  if (!tails.length) return 0;
  let repaired = 0;
  db.exec("begin immediate");
  try {
    const deleting = db.prepare("select 1 from session_purge where session_id=?");
    for (const loaded of tails) {
      if (deleting.get(loaded.sessionId)) continue;
      if (journal.repairInterruptedTail(loaded, readJournalWatermark(db, loaded.sessionId))) repaired++;
    }
    db.exec("commit");
    return repaired;
  } catch (error) {
    try {
      if (db.isTransaction) db.exec("rollback");
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], "Session journal tail repair rollback failed", { cause: error });
    }
    throw error;
  }
}

export function compactProjectedJournals(db: DatabaseSync, journal: SessionJournal, sessionIds: readonly string[]): void {
  // 不能从未提交的投影发布快照，也不能回滚调用方的业务事务。
  if (db.isTransaction) throw new Error("Session journal maintenance requires a committed projection");
  for (const id of new Set(sessionIds)) {
    if (!journal.needsCompaction(id)) continue;
    try {
      db.exec("begin immediate");
      const trim = journal.prepareCompaction(db, id);
      db.exec("commit");
      if (!trim) continue;
      db.exec("begin immediate");
      trim();
      db.exec("commit");
    } catch (error) {
      // 维护提交失败只留下快照和完整旧前缀。业务已提交，不诱导调用方重发命令。
      journal.release(id);
      try {
        if (db.isTransaction) db.exec("rollback");
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], "Session journal maintenance rollback failed", { cause: error });
      }
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "IO";
      process.emitWarning(`Session journal compaction deferred after commit (${code})`, { code: "SESSION_JOURNAL_COMPACTION" });
    }
  }
}

export function createSessionJournal(options: SessionJournalOptions): SessionJournal {
  return new SessionJournal(options);
}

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
  readdirSync,
  renameSync,
  rmSync,
  truncateSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  DEFAULT_SESSION_JOURNAL_MAX_BYTES,
  DEFAULT_SESSION_JOURNAL_MAX_ENTRIES,
  SESSION_JOURNAL_FORMAT_VERSION,
  emptyJournalState,
  type SessionJournalEntry,
  type SessionJournalLoaded,
  type SessionJournalMeta,
  type SessionJournalOp,
  type SessionJournalOptions,
  type SessionJournalPaths,
  type SessionJournalSnapshot,
  type SessionJournalState,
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
} from "./codecs.js";

const SNAPSHOT_SUFFIX = ".snapshot.json";
const JOURNAL_SUFFIX = ".journal";
const META_SUFFIX = ".meta.json";

interface SessionJournalCache {
  state: SessionJournalState;
  snapshotState: SessionJournalState;
  snapshotSeq: number;
  lastSeq: number;
  ackedSeq: number;
  entries: SessionJournalEntry[];
  journalBytes: number;
  physicalEntryCount: number;
  truncatedInvalidTail: boolean;
  /** 最近一次 append 的物理信息，用于 SQLite commit 失败时精确回滚该条未 ack 追加。 */
  lastAppend?: { seq: number; previousJournalBytes: number; lineBytes: number };
}

interface MemorySession {
  snapshot: SessionJournalSnapshot;
  entries: SessionJournalEntry[];
  meta: SessionJournalMeta;
}

export function encodeSessionJournalKey(sessionId: string): string {
  return Buffer.from(sessionId, "utf8").toString("base64url");
}

export function decodeSessionJournalKey(key: string): string | null {
  try {
    const sessionId = Buffer.from(key, "base64url").toString("utf8");
    if (!sessionId) return null;
    return encodeSessionJournalKey(sessionId) === key ? sessionId : null;
  } catch {
    return null;
  }
}

export function getSessionJournalPaths(
  rootDir: string,
  sessionId: string,
): SessionJournalPaths {
  const key = encodeSessionJournalKey(sessionId);
  return {
    journal: join(rootDir, `${key}${JOURNAL_SUFFIX}`),
    snapshot: join(rootDir, `${key}${SNAPSHOT_SUFFIX}`),
    meta: join(rootDir, `${key}${META_SUFFIX}`),
  };
}

function atomicWriteFileSync(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporaryPath = `${path}.tmp-${process.pid}-${randomUUID()}`;
  let handle: number | undefined;
  try {
    handle = openSync(temporaryPath, "w");
    writeSync(handle, content, null, "utf8");
    fsyncSync(handle);
    closeSync(handle);
    handle = undefined;
    renameSync(temporaryPath, path);
  } catch (error) {
    if (handle !== undefined) {
      try {
        closeSync(handle);
      } catch {
        /* 关闭失败不能覆盖原始 IO 错误。 */
      }
    }
    try {
      rmSync(temporaryPath, { force: true });
    } catch {
      /* 临时文件清理失败同样不能覆盖原始错误。 */
    }
    throw error;
  }
}

function appendLineSync(path: string, line: string): { previousBytes: number } {
  mkdirSync(dirname(path), { recursive: true });
  const handle = openSync(path, "a");
  const previousBytes = fstatSync(handle).size;
  try {
    writeSync(handle, `${line}\n`, null, "utf8");
    fsyncSync(handle);
  } catch (error) {
    // 半行会让后续有效追加跟在校验失败行之后被读取端丢弃；同进程必须尝试截回旧长度。
    try {
      ftruncateSync(handle, previousBytes);
      fsyncSync(handle);
    } catch {
      /* 截断失败时保留原始写入错误；下次 load 会按损坏尾部截断。 */
    }
    throw error;
  } finally {
    closeSync(handle);
  }
  return { previousBytes };
}

function readMetaFile(path: string, sessionId: string): SessionJournalMeta | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const value = parsed as Record<string, unknown>;
    if (value.version !== SESSION_JOURNAL_FORMAT_VERSION) return null;
    if (value.sessionId !== sessionId) return null;
    if (!Number.isSafeInteger(value.ackedSeq) || (value.ackedSeq as number) < 0) return null;
    if (!Number.isSafeInteger(value.snapshotSeq) || (value.snapshotSeq as number) < 0) return null;
    return {
      version: SESSION_JOURNAL_FORMAT_VERSION,
      sessionId,
      ackedSeq: value.ackedSeq as number,
      snapshotSeq: value.snapshotSeq as number,
    };
  } catch {
    return null;
  }
}

function assertStateOwnership(sessionId: string, state: SessionJournalState, source: string): void {
  if (state.session && state.session.id !== sessionId) {
    throw new Error(`Session journal ${source} session mismatch: ${state.session.id} != ${sessionId}`);
  }
  for (const row of state.messages) {
    if (row.session_id !== sessionId) {
      throw new Error(`Session journal ${source} message owner mismatch: ${row.id}`);
    }
  }
  for (const row of state.parts) {
    if (row.session_id !== sessionId) {
      throw new Error(`Session journal ${source} part owner mismatch: ${row.id}`);
    }
  }
  for (const row of state.sessionEntries) {
    if (row.session_id !== sessionId) {
      throw new Error(`Session journal ${source} session_entry owner mismatch: ${row.id}`);
    }
  }
  for (const row of state.sessionInputs) {
    if (row.session_id !== sessionId) {
      throw new Error(`Session journal ${source} session_input owner mismatch: ${row.id}`);
    }
  }
  for (const row of state.todos) {
    if (row.session_id !== sessionId) {
      throw new Error(`Session journal ${source} todo owner mismatch: ${row.position}`);
    }
  }
  if (state.sessionTarget && state.sessionTarget.session_id !== sessionId) {
    throw new Error(`Session journal ${source} session_target owner mismatch: ${sessionId}`);
  }
  for (const row of state.modelUsages) {
    if (row.session_id !== sessionId) {
      throw new Error(`Session journal ${source} model_usage owner mismatch: ${row.id}`);
    }
  }
  for (const row of state.toolUsages) {
    if (row.session_id !== sessionId) {
      throw new Error(`Session journal ${source} tool_usage owner mismatch: ${row.id}`);
    }
  }
  for (const row of state.turnUsages) {
    if (row.session_id !== sessionId) {
      throw new Error(`Session journal ${source} turn_usage owner mismatch: ${row.turn_id}`);
    }
  }
}

function validateJournalBytes(
  sessionId: string,
  buffer: Buffer,
  snapshotSeq: number,
): {
  entries: SessionJournalEntry[];
  lastSeq: number;
  physicalEntryCount: number;
  validBytes: number;
  invalidTail: boolean;
} {
  const entries: SessionJournalEntry[] = [];
  let lastSeq = snapshotSeq;
  let physicalEntryCount = 0;
  let start = 0;
  let validBytes = 0;
  let invalidTail = false;

  while (start < buffer.length) {
    const newline = buffer.indexOf(0x0a, start);
    if (newline < 0) {
      invalidTail = true;
      break;
    }
    const line = buffer.subarray(start, newline).toString("utf8");
    const endOffset = newline + 1;
    const entry = decodeJournalEntryLine(line);
    if (!entry || entry.sessionId !== sessionId) {
      invalidTail = true;
      break;
    }
    if (entry.ops.some((op) => journalOpOwnershipError(sessionId, op) !== null)) {
      invalidTail = true;
      break;
    }
    physicalEntryCount += 1;
    if (entry.seq <= snapshotSeq) {
      validBytes = endOffset;
      start = endOffset;
      continue;
    }
    if (entry.seq !== lastSeq + 1) {
      invalidTail = true;
      break;
    }
    entries.push(entry);
    lastSeq = entry.seq;
    validBytes = endOffset;
    start = endOffset;
  }

  return { entries, lastSeq, physicalEntryCount, validBytes, invalidTail };
}

export class SessionJournal {
  readonly rootDir: string;
  readonly inMemory: boolean;
  private readonly maxJournalBytes: number;
  private readonly maxJournalEntries: number;
  private readonly now: () => number;
  private readonly hooks: NonNullable<SessionJournalOptions["hooks"]>;
  private readonly cache = new Map<string, SessionJournalCache>();
  private readonly memorySessions = new Map<string, MemorySession>();

  constructor(options: SessionJournalOptions) {
    this.inMemory = options.inMemory ?? false;
    this.rootDir = options.rootDir;
    if (!this.inMemory && this.rootDir.trim().length === 0) {
      throw new Error("Session journal file backend requires a rootDir");
    }
    this.maxJournalBytes = options.maxJournalBytes ?? DEFAULT_SESSION_JOURNAL_MAX_BYTES;
    this.maxJournalEntries = options.maxJournalEntries ?? DEFAULT_SESSION_JOURNAL_MAX_ENTRIES;
    if (!Number.isSafeInteger(this.maxJournalBytes) || this.maxJournalBytes <= 0) {
      throw new Error("Session journal maxJournalBytes must be a positive integer");
    }
    if (!Number.isSafeInteger(this.maxJournalEntries) || this.maxJournalEntries <= 0) {
      throw new Error("Session journal maxJournalEntries must be a positive integer");
    }
    this.now = options.now ?? (() => Date.now());
    this.hooks = options.hooks ?? {};
  }

  hasSession(sessionId: string): boolean {
    if (this.cache.has(sessionId) || this.memorySessions.has(sessionId)) return true;
    if (this.inMemory) return false;
    const paths = getSessionJournalPaths(this.rootDir, sessionId);
    return existsSync(paths.journal) || existsSync(paths.snapshot);
  }

  sessionIds(): string[] {
    if (this.inMemory) return [...new Set([...this.memorySessions.keys(), ...this.cache.keys()])];
    if (!existsSync(this.rootDir)) return [];
    const ids = new Set<string>();
    for (const entry of readdirSync(this.rootDir)) {
      let key: string | null = null;
      if (entry.endsWith(SNAPSHOT_SUFFIX)) key = entry.slice(0, -SNAPSHOT_SUFFIX.length);
      else if (entry.endsWith(JOURNAL_SUFFIX)) key = entry.slice(0, -JOURNAL_SUFFIX.length);
      else if (entry.endsWith(META_SUFFIX)) key = entry.slice(0, -META_SUFFIX.length);
      if (!key) continue;
      const sessionId = decodeSessionJournalKey(key);
      if (sessionId) ids.add(sessionId);
    }
    return [...ids];
  }

  initializeBaseline(sessionId: string, state: SessionJournalState): boolean {
    if (this.hasSession(sessionId)) return false;
    assertStateOwnership(sessionId, state, "baseline");
    const snapshot = createJournalSnapshot({
      sessionId,
      seq: 0,
      time: this.now(),
      state,
    });
    if (this.inMemory) {
      const meta: SessionJournalMeta = {
        version: SESSION_JOURNAL_FORMAT_VERSION,
        sessionId,
        ackedSeq: 0,
        snapshotSeq: 0,
      };
      this.memorySessions.set(sessionId, { snapshot, entries: [], meta });
      this.cache.set(sessionId, {
        state: snapshot.state,
        snapshotState: snapshot.state,
        snapshotSeq: 0,
        lastSeq: 0,
        ackedSeq: 0,
        entries: [],
        journalBytes: 0,
        physicalEntryCount: 0,
        truncatedInvalidTail: false,
      });
      return true;
    }
    const paths = getSessionJournalPaths(this.rootDir, sessionId);
    atomicWriteFileSync(paths.snapshot, encodeJournalSnapshot(snapshot));
    this.writeMetaFile(
      {
        version: SESSION_JOURNAL_FORMAT_VERSION,
        sessionId,
        ackedSeq: 0,
        snapshotSeq: 0,
      },
      paths.meta,
    );
    this.cache.set(sessionId, {
      state: snapshot.state,
      snapshotState: snapshot.state,
      snapshotSeq: 0,
      lastSeq: 0,
      ackedSeq: 0,
      entries: [],
      journalBytes: 0,
      physicalEntryCount: 0,
      truncatedInvalidTail: false,
    });
    return true;
  }

  loadSessionState(sessionId: string): SessionJournalLoaded | null {
    if (!this.hasSession(sessionId)) return null;
    const cache = this.loadCache(sessionId);
    return this.toLoaded(sessionId, cache);
  }

  appendEntry(sessionId: string, ops: SessionJournalOp[], time?: number): SessionJournalEntry {
    if (ops.length === 0) throw new Error("Session journal entry requires at least one op");
    for (const op of ops) {
      const error = journalOpOwnershipError(sessionId, op);
      if (error) throw new Error(`Session journal op ownership error: ${error}`);
    }
    if (!this.hasSession(sessionId)) {
      this.initializeBaseline(sessionId, emptyJournalState());
    }
    const cache = this.loadCache(sessionId);
    const seq = cache.lastSeq + 1;
    const entry = createJournalRecord({
      sessionId,
      seq,
      time: time ?? this.now(),
      ops,
    });
    const line = encodeJournalEntry(entry);
    const lineBytes = Buffer.byteLength(`${line}\n`, "utf8");
    let previousJournalBytes: number;
    if (this.inMemory) {
      previousJournalBytes = cache.journalBytes;
      const memory = this.memorySessions.get(sessionId)!;
      memory.entries.push(entry);
    } else {
      const paths = getSessionJournalPaths(this.rootDir, sessionId);
      previousJournalBytes = appendLineSync(paths.journal, line).previousBytes;
    }
    cache.state = applyJournalOps(cache.state, ops);
    cache.entries.push(entry);
    cache.lastSeq = seq;
    cache.physicalEntryCount += 1;
    cache.journalBytes += lineBytes;
    cache.lastAppend = { seq, previousJournalBytes, lineBytes };
    return entry;
  }

  /**
   * SQLite 明确提交失败且事务已回滚后，撤销刚追加的最后一条未 ack 条目。
   * 只处理同进程内刚 append 的尾部；覆盖不了/已 ack 时显式失败，保留前滚语义。
   */
  rollbackAppend(sessionId: string, seq: number): void {
    const cache = this.loadCache(sessionId);
    if (cache.ackedSeq >= seq) {
      throw new Error(`Cannot roll back acknowledged session journal entry ${sessionId}#${seq}`);
    }
    if (cache.lastSeq !== seq) {
      throw new Error(
        `Cannot roll back session journal entry ${sessionId}#${seq}: latest is ${cache.lastSeq}`,
      );
    }
    const lastAppend = cache.lastAppend;
    if (!lastAppend || lastAppend.seq !== seq) {
      throw new Error(`Cannot roll back session journal entry ${sessionId}#${seq}: append metadata missing`);
    }
    if (this.inMemory) {
      const memory = this.memorySessions.get(sessionId);
      if (!memory || memory.entries.at(-1)?.seq !== seq) {
        throw new Error(`Cannot roll back in-memory session journal entry ${sessionId}#${seq}`);
      }
      memory.entries.pop();
    } else {
      const paths = getSessionJournalPaths(this.rootDir, sessionId);
      truncateSync(paths.journal, lastAppend.previousJournalBytes);
      let handle: number | undefined;
      try {
        handle = openSync(paths.journal, "r+");
        fsyncSync(handle);
      } finally {
        if (handle !== undefined) closeSync(handle);
      }
    }
    const entries = cache.entries.filter((entry) => entry.seq !== seq);
    let state = cache.snapshotState;
    for (const entry of entries) state = applyJournalOps(state, entry.ops);
    cache.entries = entries;
    cache.state = state;
    cache.lastSeq = seq - 1;
    cache.journalBytes = lastAppend.previousJournalBytes;
    cache.physicalEntryCount = Math.max(0, cache.physicalEntryCount - 1);
    delete cache.lastAppend;
  }

  acknowledge(sessionId: string, seq: number): void {
    const cache = this.loadCache(sessionId);
    const next = Math.min(cache.lastSeq, Math.max(cache.ackedSeq, seq));
    if (next === cache.ackedSeq) return;
    const meta: SessionJournalMeta = {
      version: SESSION_JOURNAL_FORMAT_VERSION,
      sessionId,
      ackedSeq: next,
      snapshotSeq: cache.snapshotSeq,
    };
    if (this.inMemory) {
      this.memorySessions.get(sessionId)!.meta = meta;
      cache.ackedSeq = next;
      return;
    }
    const paths = getSessionJournalPaths(this.rootDir, sessionId);
    // ack 是恢复游标：只有 meta 持久化成功后才更新内存，避免内存领先磁盘。
    this.writeMetaFile(meta, paths.meta);
    cache.ackedSeq = next;
  }

  maybeCompact(sessionId: string): boolean {
    const cache = this.loadCache(sessionId);
    if (
      cache.journalBytes < this.maxJournalBytes &&
      cache.physicalEntryCount < this.maxJournalEntries
    ) {
      return false;
    }
    this.compact(sessionId);
    return true;
  }

  compact(sessionId: string): void {
    const cache = this.loadCache(sessionId);
    if (
      cache.snapshotSeq === cache.lastSeq &&
      cache.physicalEntryCount === 0 &&
      cache.journalBytes === 0
    ) {
      return;
    }
    const snapshot = createJournalSnapshot({
      sessionId,
      seq: cache.lastSeq,
      time: this.now(),
      state: cache.state,
    });
    if (this.inMemory) {
      const memory = this.memorySessions.get(sessionId)!;
      memory.snapshot = snapshot;
      memory.entries = [];
      memory.meta = {
        ...memory.meta,
        snapshotSeq: cache.lastSeq,
      };
      this.hooks.afterSnapshotWrite?.(sessionId);
      this.hooks.beforeJournalReplace?.(sessionId);
      this.hooks.afterJournalReplace?.(sessionId);
    } else {
      const paths = getSessionJournalPaths(this.rootDir, sessionId);
      atomicWriteFileSync(paths.snapshot, encodeJournalSnapshot(snapshot));
      this.hooks.afterSnapshotWrite?.(sessionId);
      this.hooks.beforeJournalReplace?.(sessionId);
      // 先持久化新快照，再用原子替换把旧日志截断为空；中间崩溃由 snapshotSeq 跳过旧条目。
      atomicWriteFileSync(paths.journal, "");
      this.hooks.afterJournalReplace?.(sessionId);
      this.writeMetaFile(
        {
          version: SESSION_JOURNAL_FORMAT_VERSION,
          sessionId,
          ackedSeq: cache.ackedSeq,
          snapshotSeq: cache.lastSeq,
        },
        paths.meta,
      );
    }
    cache.snapshotSeq = cache.lastSeq;
    cache.snapshotState = cache.state;
    cache.entries = [];
    cache.journalBytes = 0;
    cache.physicalEntryCount = 0;
  }

  deleteSession(sessionId: string): void {
    this.cache.delete(sessionId);
    if (this.inMemory) {
      this.memorySessions.delete(sessionId);
      return;
    }
    const paths = getSessionJournalPaths(this.rootDir, sessionId);
    for (const path of [paths.journal, paths.snapshot, paths.meta]) {
      rmSync(path, { force: true });
    }
  }

  /**
   * 快路径：仅在 journal 中存在未 ack 的有效条目时才完整加载快照。
   * 返回 null 表示该会话无需恢复。
   */
  loadPendingRecovery(sessionId: string): SessionJournalLoaded | null {
    if (!this.hasSession(sessionId)) return null;
    if (this.inMemory) {
      const memory = this.memorySessions.get(sessionId);
      if (!memory) return null;
      const pending = memory.entries.some(
        (entry) => entry.seq > memory.snapshot.seq && entry.seq > memory.meta.ackedSeq,
      );
      return pending ? this.loadSessionState(sessionId) : null;
    }
    const paths = getSessionJournalPaths(this.rootDir, sessionId);
    if (!existsSync(paths.journal)) return null;
    const buffer = readFileSync(paths.journal);
    if (buffer.length === 0) return null;
    const meta = readMetaFile(paths.meta, sessionId);
    if (!meta) {
      const loaded = this.loadSessionState(sessionId);
      if (!loaded) return null;
      const pending = loaded.entries.some(
        (entry) => entry.seq > loaded.snapshotSeq && entry.seq > loaded.ackedSeq,
      );
      return pending ? loaded : null;
    }
    const validation = validateJournalBytes(sessionId, buffer, meta.snapshotSeq);
    if (validation.invalidTail) {
      // 让完整加载负责截断损坏尾部并计算真实 state。
      const loaded = this.loadSessionState(sessionId);
      if (!loaded) return null;
      const pending = loaded.entries.some(
        (entry) => entry.seq > loaded.snapshotSeq && entry.seq > loaded.ackedSeq,
      );
      return pending ? loaded : null;
    }
    const pending = validation.entries.some(
      (entry) => entry.seq > meta.snapshotSeq && entry.seq > meta.ackedSeq,
    );
    return pending ? this.loadSessionState(sessionId) : null;
  }

  private loadCache(sessionId: string): SessionJournalCache {
    const cached = this.cache.get(sessionId);
    if (cached) return cached;
    return this.inMemory ? this.loadMemoryCache(sessionId) : this.loadFileCache(sessionId);
  }

  private loadMemoryCache(sessionId: string): SessionJournalCache {
    let memory = this.memorySessions.get(sessionId);
    if (!memory) {
      const snapshot = createJournalSnapshot({
        sessionId,
        seq: 0,
        time: this.now(),
        state: emptyJournalState(),
      });
      memory = {
        snapshot,
        entries: [],
        meta: {
          version: SESSION_JOURNAL_FORMAT_VERSION,
          sessionId,
          ackedSeq: 0,
          snapshotSeq: 0,
        },
      };
      this.memorySessions.set(sessionId, memory);
    }
    const snapshotState = memory.snapshot.state;
    assertStateOwnership(sessionId, snapshotState, "snapshot");
    let state = snapshotState;
    let lastSeq = memory.snapshot.seq;
    let physicalEntryCount = 0;
    const entries: SessionJournalEntry[] = [];
    for (const entry of memory.entries) {
      physicalEntryCount += 1;
      if (entry.sessionId !== sessionId) {
        throw new Error(`Session journal entry session mismatch: ${entry.sessionId} != ${sessionId}`);
      }
      if (entry.seq <= memory.snapshot.seq) continue;
      if (entry.seq !== lastSeq + 1) {
        throw new Error(`Session journal sequence gap: expected ${lastSeq + 1}, got ${entry.seq}`);
      }
      state = applyJournalOps(state, entry.ops);
      entries.push(entry);
      lastSeq = entry.seq;
    }
    const cache: SessionJournalCache = {
      state,
      snapshotState,
      snapshotSeq: memory.snapshot.seq,
      lastSeq,
      ackedSeq: Math.min(lastSeq, Math.max(0, memory.meta.ackedSeq)),
      entries,
      journalBytes: entries.reduce(
        (total, entry) => total + Buffer.byteLength(`${encodeJournalEntry(entry)}\n`, "utf8"),
        0,
      ),
      physicalEntryCount,
      truncatedInvalidTail: false,
    };
    this.cache.set(sessionId, cache);
    return cache;
  }

  private loadFileCache(sessionId: string): SessionJournalCache {
    const paths = getSessionJournalPaths(this.rootDir, sessionId);
    const snapshotState = emptyJournalState();
    let snapshotSeq = 0;
    if (existsSync(paths.snapshot)) {
      const snapshot = decodeJournalSnapshotText(readFileSync(paths.snapshot, "utf8"));
      if (!snapshot || snapshot.sessionId !== sessionId) {
        throw new Error(`Session journal snapshot is corrupt or mismatched: ${paths.snapshot}`);
      }
      assertStateOwnership(sessionId, snapshot.state, "snapshot");
      snapshotSeq = snapshot.seq;
      snapshotState.session = snapshot.state.session;
      snapshotState.messages = snapshot.state.messages;
      snapshotState.parts = snapshot.state.parts;
      snapshotState.sessionEntries = snapshot.state.sessionEntries;
      snapshotState.sessionInputs = snapshot.state.sessionInputs;
      snapshotState.todos = snapshot.state.todos;
      snapshotState.sessionTarget = snapshot.state.sessionTarget;
      snapshotState.modelUsages = snapshot.state.modelUsages;
      snapshotState.toolUsages = snapshot.state.toolUsages;
      snapshotState.turnUsages = snapshot.state.turnUsages;
    }
    let state: SessionJournalState = snapshotState;
    let lastSeq = snapshotSeq;
    let physicalEntryCount = 0;
    let journalBytes = 0;
    let truncatedInvalidTail = false;
    const entries: SessionJournalEntry[] = [];
    if (existsSync(paths.journal)) {
      const buffer = readFileSync(paths.journal);
      journalBytes = buffer.length;
      const validation = validateJournalBytes(sessionId, buffer, snapshotSeq);
      entries.push(...validation.entries);
      for (const entry of validation.entries) state = applyJournalOps(state, entry.ops);
      lastSeq = validation.lastSeq;
      physicalEntryCount = validation.physicalEntryCount;
      if (validation.invalidTail || validation.validBytes < buffer.length) {
        truncatedInvalidTail = true;
        try {
          truncateSync(paths.journal, validation.validBytes);
        } catch (error) {
          // 尾部损坏无法截断时不能继续追加，否则后续有效行会跟在损坏半行后面。
          throw new Error(`Failed to truncate corrupt session journal tail: ${paths.journal}`, {
            cause: error,
          });
        }
        journalBytes = validation.validBytes;
      }
    }
    const meta = readMetaFile(paths.meta, sessionId);
    const ackedSeq = Math.min(lastSeq, Math.max(0, meta?.ackedSeq ?? 0));
    const cache: SessionJournalCache = {
      state,
      snapshotState,
      snapshotSeq,
      lastSeq,
      ackedSeq,
      entries,
      journalBytes,
      physicalEntryCount,
      truncatedInvalidTail,
    };
    this.cache.set(sessionId, cache);
    return cache;
  }

  private toLoaded(sessionId: string, cache: SessionJournalCache): SessionJournalLoaded {
    return {
      sessionId,
      state: cache.state,
      snapshotState: cache.snapshotState,
      snapshotSeq: cache.snapshotSeq,
      lastSeq: cache.lastSeq,
      ackedSeq: cache.ackedSeq,
      entries: [...cache.entries],
      journalBytes: cache.journalBytes,
      journalEntryCount: cache.physicalEntryCount,
      truncatedInvalidTail: cache.truncatedInvalidTail,
    };
  }

  private writeMetaFile(meta: SessionJournalMeta, path: string): void {
    this.hooks.beforeMetaWrite?.(meta.sessionId, meta);
    atomicWriteFileSync(path, `${JSON.stringify(meta, null, 2)}\n`);
  }
}

export function createSessionJournal(options: SessionJournalOptions): SessionJournal {
  return new SessionJournal(options);
}

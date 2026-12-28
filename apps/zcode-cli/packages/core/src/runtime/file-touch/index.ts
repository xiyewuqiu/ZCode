import type { SessionId, TurnId } from "@zcode/contracts";
import type {
  FileTouchConflict,
  FileTouchIndex as FileTouchIndexContract,
  FileTouchIndexOptions,
  FileTouchInput as TouchInput,
  FileTouchLineRange,
  FileTouchMutation,
  FileTouchTarget,
  FileTouchWorkspace,
} from "./contract.types.js";
import {
  FILE_TOUCH_TTL_MS,
  FileTouchExchange,
  type FileTouchSignal,
} from "./exchange.js";
import { formatFileConflictNotice, MAX_CONFLICTS_PER_NOTICE } from "./notice.js";
import { intersectRanges, mergeRanges, validRanges } from "./ranges.js";
import { authorizePath, pathKey } from "./workspace.js";

/** 编辑代由对象身份区分。重写直接换代，不允许旧 steer 的迟到回执写入新代。 */
interface Touch {
  at: number;
  order: number;
  path: string;
  requestedPath: string;
  ranges: FileTouchLineRange[];
  turnId?: TurnId;
  warned: Set<string>;
  pending: Map<string, FileTouchConflict>;
  inFlight: Set<string>;
}

interface ReadEvidence {
  at: number;
  order: number;
  invalidate(): void;
}

interface Session {
  handle: FileTouchTarget;
  author: Pick<FileTouchTarget, "sessionId" | "parentSessionId"> & { origin: string };
  touches: Map<string, Touch>;
  // 物理路径用于比较，readFileState 却按工具路径存储；别名不能互相覆盖失效回调。
  reads: Map<string, Map<string, ReadEvidence>>;
}

type Change = Pick<FileTouchMutation, "ranges" | "intent" | "toolName"> &
  Pick<FileTouchSignal, "origin" | "sessionId" | "parentSessionId" | "at"> & { order?: number };

type VerifiedMutation = FileTouchMutation & { key: string; requestedPath: string };

function follows(change: Change, target: Session, generation: ReadEvidence | Touch): boolean {
  // 本机授权完成顺序不是结算顺序。仅跨进程使用信号时间和实例号打破平局。
  if (change.order !== undefined) return change.order > generation.order;
  return change.at > generation.at || (change.at === generation.at && change.origin > target.author.origin);
}

function addMutation(batch: Map<string, VerifiedMutation>, mutation: VerifiedMutation): void {
  const previous = batch.get(mutation.key);
  // 同批多工具、同文件多个 patch 都属于同一编辑代。必须先取并集再做发布限额判断。
  const ranges = previous && (!previous.ranges.length || !mutation.ranges.length)
    ? [] : mergeRanges([...(previous?.ranges ?? []), ...mutation.ranges]);
  batch.set(mutation.key, { ...mutation, ranges });
}

interface BatchItem {
  conflict: FileTouchConflict;
  key: string;
  source: string;
  touch: Touch;
}

const MAX_TOUCHES_PER_SESSION = 2_048;
const MAX_SOURCES_PER_TOUCH = 256;
const MAX_ALIASES_PER_FILE = 32;
const MAX_CONCURRENT_CHANGES = 4_096;
const DEFAULT_COALESCE_MS = 200;

/** 只持有本 CLI 的入口；远端信号只能与目标自己登记的摘要相交，不能创建会话或本地触碰。 */
export class FileTouchIndex implements FileTouchIndexContract {
  private readonly sessions = new Map<SessionId, Session>();
  private exchange?: FileTouchExchange;
  private readonly now: () => number;
  private timer?: ReturnType<typeof setTimeout>;
  private order = 0;
  private readonly admitting = new Map<number, { session: Session; at: number }>();
  private readonly concurrent: Array<{ key: string; change: Change }> = [];

  constructor(private readonly options: FileTouchIndexOptions) {
    this.now = options.now ?? (() => performance.timeOrigin + performance.now());
  }

  private openExchange(workspace: FileTouchWorkspace): FileTouchExchange {
    this.exchange ??= new FileTouchExchange(workspace, {
      now: this.now,
      admitting: () => this.admitting.size > 0,
      interested: (key) => {
        for (const session of this.sessions.values()) {
          if (session.touches.has(key) || session.reads.has(key)) return true;
        }
        return false;
      },
      receive: (event) => { this.receive(event.pathKey, event); },
      expire: () => {
        this.expire();
        this.releaseIdleExchange();
      },
      failure: (error) => {
        const first = this.sessions.values().next().value;
        if (first) this.failure(first, error);
      },
    });
    return this.exchange;
  }

  private releaseIdleExchange(): void {
    if (this.admitting.size) return;
    for (const session of this.sessions.values()) {
      if (session.touches.size || session.reads.size) return;
    }
    // 常驻窗口未关闭 runtime 时也要退订；后续合法结算会按需打开新监听。
    this.exchange?.dispose();
    this.exchange = undefined;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  registerSession(handle: FileTouchTarget): () => void {
    // 同 ID 直接换代，不短暂清空索引；旧 disposer 只认原来的 session 对象。
    const session: Session = {
      handle,
      author: { sessionId: handle.sessionId, parentSessionId: handle.parentSessionId, origin: crypto.randomUUID() },
      touches: new Map(),
      reads: new Map(),
    };
    const replaced = this.sessions.has(handle.sessionId);
    this.sessions.set(handle.sessionId, session);
    if (replaced) {
      this.expire();
      this.releaseIdleExchange();
    }
    return () => {
      if (this.sessions.get(handle.sessionId) === session) this.unregisterSession(handle.sessionId);
    };
  }

  unregisterSession(sessionId: SessionId): void {
    // 快速退出的写入方不能撤销已提交的写入；替代注册使用新 origin，旧确认不会抑制新代。
    if (!this.sessions.delete(sessionId)) return;
    if (!this.sessions.size) this.dispose();
    else {
      this.expire();
      this.releaseIdleExchange();
    }
  }

  /** 在发起任何路径授权之前捕获本批已有的快照代，不复制文件内容。 */
  private captureReadCandidates(
    source: Session,
    input: TouchInput,
    mutations: ReadonlyMap<string, FileTouchMutation[]>,
    at: number,
    order: number,
  ): Map<string, ReadEvidence | undefined> {
    const candidates = new Map<string, ReadEvidence | undefined>();
    for (const path of new Set([...mutations.keys(), ...(input.readPaths ?? [])])) {
      let invalidate: (() => void) | undefined;
      try {
        invalidate = source.handle.captureReadEvidence?.(path);
      } catch (error) {
        this.failure(source, error);
      }
      if (invalidate || mutations.has(path)) {
        candidates.set(path, invalidate ? { at, order, invalidate } : undefined);
      }
    }
    return candidates;
  }

  /** 结算入口。权限/IO 失败只降级当前路径，不能把其余已落盘的真实修改一起丢掉。 */
  async record(input: TouchInput, expectedTarget?: FileTouchTarget): Promise<void> {
    const workspace = this.options.workspace;
    if (!workspace) {
      this.noteTouches(input);
      return;
    }
    const source = this.sessions.get(input.sessionId);
    if (!source?.handle.canRead || (expectedTarget && source.handle !== expectedTarget)) return;
    const turnId = source.handle.currentTurn?.();
    if (source.handle.currentTurn && !turnId) return;
    this.expire();
    const order = ++this.order;
    const at = this.now();
    const canRead = source.handle.canRead;
    const current = () => this.current(source) && source.handle.currentTurn?.() === turnId &&
      at > this.now() - FILE_TOUCH_TTL_MS;
    const writable = () => current() && (source.handle.canEdit?.() ?? true);
    if (!current()) return;
    const batch = new Map<string, VerifiedMutation>();
    const mutations = new Map<string, FileTouchMutation[]>();
    if (writable()) {
      for (const mutation of input.mutations) {
        if (!validRanges(mutation.ranges)) continue;
        const group = mutations.get(mutation.path) ?? [];
        group.push(mutation);
        mutations.set(mutation.path, group);
      }
    }
    // 所有路径先取代，再让出执行权。上一条文件的权限或磁盘等待期间，下一条可能已被重读。
    const candidates = this.captureReadCandidates(source, input, mutations, at, order);
    if (!candidates.size) return;
    this.admitting.set(order, { session: source, at });
    let subscribed = false;
    try {
      for (const [requestedPath, evidence] of candidates) {
        if (!current()) return;
        try {
          const location = await authorizePath(workspace, requestedPath, canRead, source.handle.executionRoot);
          if (!location || !current()) continue;
          const { key } = location;
          if ((source.touches.get(key)?.order ?? 0) > order) continue;
          if (evidence) {
            this.trackRead(source, key, requestedPath, evidence);
            subscribed = true;
          }
          for (const mutation of mutations.get(requestedPath) ?? []) {
            addMutation(batch, { ...mutation, ...location, requestedPath });
          }
        } catch (error) {
          if (current()) this.failure(source, error);
        }
      }
      if (!current()) return;
      for (const [key, mutation] of batch) {
        if (!writable() || (source.touches.get(key)?.order ?? 0) > order) {
          batch.delete(key);
          continue;
        }
        this.note(source, mutation, at, order);
      }
      // 慢授权期间，本机写入不会再从监听回声到达，已消费的远端信号也不会重放。
      // 只补给本次刚落位的代，不能再投递到其它目标或旧代。
      for (const { key, change } of this.concurrent) this.compare(key, change, { session: source, order });
    } finally {
      this.admitting.delete(order);
      if (!this.admitting.size) this.concurrent.length = 0;
    }
    if ((!subscribed && !batch.size) || !current()) return;
    const exchange = this.openExchange(workspace);
    try {
      await exchange.observe();
    } catch (error) {
      if (current()) this.failure(source, error);
      return;
    }
    for (const mutation of batch.values()) {
      if (!writable()) return;
      try {
        await exchange.publish(source.author, mutation, at, writable);
      } catch (error) {
        if (current()) this.failure(source, error);
      }
    }
  }

  private trackRead(session: Session, key: string, path: string, evidence: ReadEvidence): void {
    const aliases = session.reads.get(key) ?? new Map<string, ReadEvidence>();
    if ((aliases.get(path)?.order ?? 0) > evidence.order) return;
    aliases.delete(path);
    if (aliases.size >= MAX_ALIASES_PER_FILE) aliases.delete(aliases.keys().next().value!);
    aliases.set(path, evidence);
    session.reads.delete(key);
    if (session.reads.size >= MAX_TOUCHES_PER_SESSION) {
      const oldest = session.reads.keys().next().value;
      if (oldest !== undefined) session.reads.delete(oldest);
    }
    session.reads.set(key, aliases);
  }

  /** 不连接工作区的内存索引只消费显式登记的本地事实。 */
  noteTouches(input: TouchInput): FileTouchConflict[] {
    this.expire();
    const source = this.sessions.get(input.sessionId);
    if (!source || this.options.workspace || !this.current(source) || source.handle.canEdit?.() === false) return [];
    const order = ++this.order;
    const at = this.now();
    const batch = new Map<string, VerifiedMutation>();
    for (const mutation of input.mutations) {
      if (!validRanges(mutation.ranges)) continue;
      addMutation(batch, { ...mutation, requestedPath: mutation.path, key: pathKey(mutation.path) });
    }
    return [...batch.values()].flatMap((mutation) => this.note(source, mutation, at, order));
  }

  private note(source: Session, mutation: VerifiedMutation, at: number, order: number): FileTouchConflict[] {
    // 广播限额不能吞掉本地写入，否则其它会话的旧读证据和本次编辑代都会失真。
    const { key, requestedPath, path, ranges, intent, toolName } = mutation;
    source.touches.delete(key);
    const conflicts = this.receive(key, { ranges, intent, toolName, at, order, ...source.author });
    if (source.touches.size >= MAX_TOUCHES_PER_SESSION) {
      const oldest = source.touches.keys().next().value;
      if (oldest !== undefined) source.touches.delete(oldest);
    }
    source.touches.set(key, {
      at, order, path, requestedPath, ranges,
      turnId: source.handle.currentTurn?.(),
      warned: new Set(), pending: new Map(), inFlight: new Set(),
    });
    return conflicts;
  }

  private receive(key: string, change: Change): FileTouchConflict[] {
    // 只在存在更早、尚未授权完成的结算时短暂保留已准入的元数据，不重放给新加入者。
    for (const [order, { session }] of this.admitting) {
      if (change.sessionId === session.handle.sessionId || (change.order !== undefined && change.order <= order)) continue;
      if (this.concurrent.length >= MAX_CONCURRENT_CHANGES) this.concurrent.shift();
      this.concurrent.push({ key, change });
      break;
    }
    return this.compare(key, change);
  }

  private invalidateReads(
    target: Session,
    key: string,
    change: Change,
    cutoff: number,
    replayOrder?: number,
  ): void {
    const aliases = target.reads.get(key);
    if (!aliases || !this.current(target)) return;
    for (const [path, read] of aliases) {
      if (replayOrder !== undefined && read.order !== replayOrder) continue;
      if (read.at <= cutoff || !follows(change, target, read)) continue;
      aliases.delete(path);
      try {
        read.invalidate();
      } catch (error) {
        this.failure(target, error);
      }
    }
    if (!aliases.size) target.reads.delete(key);
  }

  private compare(key: string, change: Change, replay?: { session: Session; order: number }): FileTouchConflict[] {
    const conflicts: FileTouchConflict[] = [];
    const cutoff = this.now() - FILE_TOUCH_TTL_MS;
    if (change.at <= cutoff) return conflicts;
    // 兼容同一个老版本 CLI 的多个会话共用 origin，不能只按进程号或会话名确认。
    const source = `${change.origin}:${change.sessionId}`;
    for (const target of replay ? [replay.session] : this.sessions.values()) {
      const { sessionId, parentSessionId } = target.handle;
      if (change.sessionId === sessionId) continue;
      // 读取是文件级事实，和行交集、亲缘免提示、投递成功与否无关；只撤销本地已登记的那一代。
      this.invalidateReads(target, key, change, cutoff, replay?.order);
      if (change.parentSessionId === sessionId || change.sessionId === parentSessionId) continue;
      const touch = target.touches.get(key);
      if (!touch || (replay && touch.order !== replay.order) || !this.valid(target, key, touch) ||
          touch.warned.has(source) || !follows(change, target, touch)) continue;
      const overlaps = intersectRanges(change.ranges, touch.ranges);
      if (!overlaps) continue;
      const conflict: FileTouchConflict = {
        ...(change.intent ? { intent: change.intent } : {}),
        overlaps, path: touch.path, sessionId: change.sessionId as SessionId, toolName: change.toolName,
      };
      const previous = touch.pending.get(source);
      if (!previous && !touch.inFlight.has(source)) {
        if (touch.pending.size + touch.warned.size + touch.inFlight.size >= MAX_SOURCES_PER_TOUCH) continue;
        conflicts.push(conflict);
      }
      // 分片交集取并集；空数组意味着整文件，不能被同窗口里的局部修改缩窄。
      if (previous) {
        conflict.overlaps = previous.overlaps.length && overlaps.length
          ? mergeRanges([...previous.overlaps, ...overlaps]) : [];
      }
      touch.pending.set(source, conflict);
      if (!touch.inFlight.has(source)) this.schedule();
    }
    return conflicts;
  }

  async synchronize(): Promise<void> {
    this.expire();
    try {
      await this.exchange?.synchronize();
    } finally {
      this.releaseIdleExchange();
    }
  }

  private expire(): void {
    const cutoff = this.now() - FILE_TOUCH_TTL_MS;
    for (const [order, { session, at }] of this.admitting) {
      if (at <= cutoff || this.sessions.get(session.handle.sessionId) !== session) this.admitting.delete(order);
    }
    if (!this.admitting.size) this.concurrent.length = 0;
    for (const session of this.sessions.values()) {
      for (const [key, touch] of session.touches) if (touch.at <= cutoff) session.touches.delete(key);
      for (const [key, aliases] of session.reads) {
        for (const [path, read] of aliases) if (read.at <= cutoff) aliases.delete(path);
        if (!aliases.size) session.reads.delete(key);
      }
    }
  }

  private current(session: Session): boolean {
    return this.sessions.get(session.handle.sessionId) === session && (session.handle.isCurrent?.() ?? true);
  }

  private valid(session: Session, key: string, touch: Touch): boolean {
    return this.current(session) && session.handle.canEdit?.() !== false && session.touches.get(key) === touch &&
      touch.at > this.now() - FILE_TOUCH_TTL_MS &&
      (!session.handle.currentTurn || (touch.turnId !== undefined && touch.turnId === session.handle.currentTurn()));
  }

  /** 立即冲刷；只计 steer 明确接受的批次，不计发现的冲突数。 */
  async flush(): Promise<number> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const flights: Promise<number>[] = [];
    for (const session of this.sessions.values()) {
      const batch: BatchItem[] = [];
      for (const [key, touch] of session.touches) {
        for (const [source, entry] of touch.pending) {
          if (touch.inFlight.has(source)) continue;
          touch.pending.delete(source);
          touch.inFlight.add(source);
          batch.push({ conflict: entry, key, source, touch });
        }
      }
      if (batch.length) flights.push(this.deliver(session, batch));
    }
    const counts = await Promise.all(flights);
    return counts.reduce((sum, count) => sum + count, 0);
  }

  /** 发送前和同轮回执后共用；异步授权完成后调用方仍需核对编辑代。 */
  private async eligibleForDelivery(session: Session, items: BatchItem[]): Promise<BatchItem[]> {
    const allowed = await Promise.all(
      items.map(async (item) => {
        if (!this.valid(session, item.key, item.touch)) return false;
        if (!this.options.workspace) return true;
        const canRead = session.handle.canRead;
        if (!canRead) return false;
        try {
          const location = await authorizePath(
            this.options.workspace, item.touch.requestedPath, canRead, session.handle.executionRoot,
          );
          return location?.key === item.key && location.path === item.touch.path;
        } catch (error) {
          this.failure(session, error);
          return false;
        }
      }),
    );
    return items.filter((_, i) => allowed[i]);
  }

  private async deliver(session: Session, items: BatchItem[]): Promise<number> {
    let delivered = 0;
    const current = (item: BatchItem) => this.valid(session, item.key, item.touch);
    for (let offset = 0; offset < items.length; offset += MAX_CONFLICTS_PER_NOTICE) {
      const batch = items.slice(offset, offset + MAX_CONFLICTS_PER_NOTICE);
      try {
        const ready = (await this.eligibleForDelivery(session, batch)).filter(current);
        if (!ready.length) continue;
        const text = formatFileConflictNotice(ready.map((item) => item.conflict));
        const expectedTurnId = ready[0]!.touch.turnId;
        const result = await session.handle.steer(text, expectedTurnId);
        // 发现冲突、在途或错轮 queued 都不是确认，否则下一次真实修改再也报不出来。
        if (result.kind !== "queued" || (expectedTurnId !== undefined && result.turnId !== expectedTurnId)) continue;
        // steer 等待事件写入时可能撤权、链接改指或只重写部分路径；同一轮也须逐项复核，不能整批占用确认。
        const confirmed = (await this.eligibleForDelivery(session, ready)).filter(current);
        if (!confirmed.length) continue;
        delivered++;
        for (const item of confirmed) {
          item.touch.warned.add(item.source);
          item.touch.pending.delete(item.source);
        }
      } catch (error) {
        this.failure(session, error);
      } finally {
        for (const { touch, source } of batch) {
          touch.inFlight.delete(source);
          // 仅在途期间发生的新改动可再触发；绝不靠定时器重试被拒绝的同一条。
          if (touch.pending.has(source) && this.current(session)) this.schedule();
        }
      }
    }
    return delivered;
  }

  private failure(session: Session, error: unknown): void {
    session.handle.onFailure?.(error);
    this.options.onDeliveryError?.(error, session.handle.sessionId);
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => { void this.flush(); }, this.options.coalesceMs ?? DEFAULT_COALESCE_MS);
    this.timer.unref?.();
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.exchange?.dispose();
    this.exchange = undefined;
    this.admitting.clear();
    this.concurrent.length = 0;
    this.sessions.clear();
  }

  sessionCount(): number {
    return this.sessions.size;
  }
}

// CLI session 常驻池。
//
// 这是容量与生命周期控制器，不拥有 session 内容。宿主提供当前 resident registry、同步
// 安全事实和去激活执行面；pool 只维护 idle TTL、LRU touch、operation lease 与
// deactivation gate。

export const DEFAULT_SESSION_RESIDENT_TARGET_COUNT = 8;
export const DEFAULT_SESSION_RESIDENT_HIGH_WATER_COUNT = 16;
export const DEFAULT_SESSION_RESIDENT_IDLE_TIMEOUT_MS = 10 * 60 * 1_000;

export type SessionDeactivationReason = "high_water_lru" | "idle_timeout";

export interface SessionDeactivationDecision {
  highWaterCount: number;
  idleMs: number;
  idleTimeoutMs: number;
  reason: SessionDeactivationReason;
  residentCountBefore: number;
  targetCount: number;
}

export interface SessionResidencyFacts {
  /**
   * runtime-owned work 的单调观察代次。它不是生命周期状态，只用于让旧 idle 证明失效。
   * 未提供时仍按兼容 fake host 规则比较其它严格事实。
   */
  residencyRevision?: number;
  /** 只在本进程比较 record 引用，不把 sessionId 当作一次加载的身份。 */
  runtimeToken?: object;
  persisted: boolean;
  hasResidencyBlockingWork: boolean;
  hasPendingInteractions: boolean;
  hasQueuedCommands: boolean;
  hasSubscribers: boolean;
  hasLegacySubscriber: boolean;
  lastActivityAt: number;
}

export interface SessionResidentPoolHost {
  listSessionIds(): string[];
  /** 同步摘除可重入释放其他实例；真实宿主直接读取 Map.size，不为每个候选重建数组。 */
  residentCount?(): number;
  /** 只读 registry；touch 和摘除确认不应为此订阅 runtime 或重新采集整套工作事实。 */
  runtimeToken?(sessionId: string): object | undefined;
  onOperationsReleased?(sessionId: string): void;
  readResidencyFacts(sessionId: string): SessionResidencyFacts | null;
  /**
   * 首个同步执行片必须把 session 从 resident registry 摘除；返回 Promise 只等待
   * app.close 等异步收尾。若纯预检可同步重入，在进入生命周期之前调用 stillEligible。
   */
  deactivate(sessionId: string, stillEligible: () => boolean): Promise<void>;
  onDeactivated?(sessionId: string, decision: SessionDeactivationDecision): void;
  onError?(sessionId: string, error: unknown, decision: SessionDeactivationDecision): void;
}

export interface SessionResidentPoolOptions {
  highWaterCount?: number;
  idleTimeoutMs?: number;
  now?: () => number;
  targetCount?: number;
}

interface IdleWindow {
  eligibleSinceAt: number;
  lastActivityAt: number;
  residencyRevision?: number;
  runtime?: WeakRef<object>;
}

interface ResidencyCandidate {
  idle: IdleWindow;
  lastUsedAt: number;
  sessionId: string;
}

function sameActivity(idle: IdleWindow, facts: SessionResidencyFacts): boolean {
  return (
    idle.lastActivityAt === facts.lastActivityAt &&
    idle.residencyRevision === facts.residencyRevision &&
    (idle.runtime
      ? facts.runtimeToken !== undefined && idle.runtime.deref() === facts.runtimeToken
      : facts.runtimeToken === undefined)
  );
}

export class SessionResidentPool {
  private readonly highWaterCount: number;
  private readonly idleTimeoutMs: number;
  private readonly now: () => number;
  private readonly targetCount: number;
  private readonly idleWindows = new Map<string, IdleWindow>();
  private readonly lastTouchedAt = new Map<string, { at: number; runtime?: WeakRef<object> }>();
  private readonly operationLeaseCounts = new Map<string, number>();
  private readonly inFlightDeactivations = new Map<string, Promise<void>>();
  private shutdownGate?: ReturnType<typeof Promise.withResolvers<void>>;
  private activeOperationCount = 0;
  private rebalancing = false;

  constructor(
    private readonly host: SessionResidentPoolHost,
    options: SessionResidentPoolOptions = {},
  ) {
    const targetCount = options.targetCount ?? DEFAULT_SESSION_RESIDENT_TARGET_COUNT;
    const highWaterCount = options.highWaterCount ?? DEFAULT_SESSION_RESIDENT_HIGH_WATER_COUNT;
    const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_SESSION_RESIDENT_IDLE_TIMEOUT_MS;
    if (!Number.isInteger(targetCount) || targetCount < 0) {
      throw new RangeError("session resident targetCount must be a non-negative integer");
    }
    if (!Number.isInteger(highWaterCount) || highWaterCount < targetCount) {
      throw new RangeError(
        "session resident highWaterCount must be an integer greater than or equal to targetCount",
      );
    }
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs < 0) {
      throw new RangeError("session resident idleTimeoutMs must be a non-negative number");
    }
    this.targetCount = targetCount;
    this.highWaterCount = highWaterCount;
    this.idleTimeoutMs = idleTimeoutMs;
    this.now = options.now ?? Date.now;
  }

  /** 和 lifecycle 关闭并行：禁止补发旧租约，等实际借用与摘除完成，不重放失败的 close。 */
  shutdown(): Promise<void> {
    if (!this.shutdownGate) {
      this.shutdownGate = Promise.withResolvers<void>();
      this.finishShutdownIfDrained();
    }
    return this.shutdownGate.promise;
  }

  private finishShutdownIfDrained(): void {
    if (this.shutdownGate && !this.hasPendingOperations()) {
      this.idleWindows.clear();
      this.lastTouchedAt.clear();
      this.shutdownGate.resolve();
    }
  }

  private assertServing(): void {
    if (this.shutdownGate) throw new Error("Session resident pool is stopping");
  }

  /**
   * 获取协议请求租约。全进程计数防跨 session 的 async workspace 操作与 sampler
   * 回收并发；按 session 计数表达精确所有权并参与该 session 的 eligibility。
   */
  async acquireOperation(
    sessionIdsInput?: string | readonly string[],
    options: { rebalanceOnRelease?: boolean } = {},
  ): Promise<() => void> {
    this.assertServing();
    const sessionIds = [
      ...new Set(
        (typeof sessionIdsInput === "string" ? [sessionIdsInput] : (sessionIdsInput ?? [])).filter(
          (sessionId) => sessionId.length > 0,
        ),
      ),
    ];
    this.activeOperationCount += 1;
    for (const sessionId of sessionIds) {
      this.operationLeaseCounts.set(sessionId, (this.operationLeaseCounts.get(sessionId) ?? 0) + 1);
    }

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const settled: string[] = [];
      for (const sessionId of sessionIds) {
        const next = (this.operationLeaseCounts.get(sessionId) ?? 1) - 1;
        if (next <= 0) {
          this.operationLeaseCounts.delete(sessionId);
          settled.push(sessionId);
        } else this.operationLeaseCounts.set(sessionId, next);
      }
      // 先归还整组计数，再做通知。最后一个回调不应把自己的请求继续判为进程占用；
      // 前一个回调也可能同步借用后一目标，不能按旧快照触发重载。
      this.activeOperationCount -= 1;
      const errors: unknown[] = [];
      try {
        for (const sessionId of sessionIds) {
          if (this.shutdownGate) break;
          this.touch(sessionId);
        }
        for (const sessionId of settled) {
          if (this.shutdownGate) break;
          if (this.operationLeaseCounts.has(sessionId)) continue;
          try {
            this.host.onOperationsReleased?.(sessionId);
          } catch (error) {
            errors.push(error);
          }
        }
      } finally {
        if (this.shutdownGate) this.finishShutdownIfDrained();
        // 交接撤退不等于普通业务操作结束。否则换代后拒绝的目标会被同栈 TTL/LRU 再关一次。
        else if (options.rebalanceOnRelease !== false) this.rebalance();
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw new AggregateError(errors, "Session release observers failed");
    };

    try {
      for (const sessionId of sessionIds) {
        await this.waitForDeactivation(sessionId);
        // 等旧代关闭期间进程可能已经封写。拒绝这次申请并由 catch 归还整组计数。
        this.assertServing();
        this.touch(sessionId);
      }
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }

  touch(sessionId: string, usedAt = this.now()): void {
    if (this.shutdownGate || !Number.isFinite(usedAt)) return;
    // 冷读未命中、显式关闭后归还租约都不能留下幽灵 LRU。另一个长请求可能一直
    // 阻止 rebalance，不能把清理推迟到下一次全局空闲。
    this.idleWindows.delete(sessionId);
    const runtime = this.host.runtimeToken?.(sessionId);
    if (this.host.runtimeToken && !runtime) {
      this.lastTouchedAt.delete(sessionId);
      return;
    }
    const previous = this.lastTouchedAt.get(sessionId);
    if (!previous || previous.runtime?.deref() !== runtime || usedAt > previous.at) {
      this.lastTouchedAt.set(sessionId, { at: usedAt, runtime: runtime && new WeakRef(runtime) });
    }
  }

  /** 只读快照，不续期、不触发回收。交接只看目标，不能反等自己持有的进程租约。 */
  hasPendingOperations(sessionId?: string): boolean {
    if (sessionId !== undefined) {
      return this.operationLeaseCounts.has(sessionId) || this.inFlightDeactivations.has(sessionId);
    }
    return this.activeOperationCount > 0 || this.inFlightDeactivations.size > 0;
  }

  private residentCount(): number {
    return this.host.residentCount?.() ?? this.host.listSessionIds().length;
  }

  /** sampler 与 request-release 共用的 TTL / 高低水位收敛入口。 */
  rebalance(): void {
    if (this.shutdownGate || this.activeOperationCount > 0 || this.rebalancing) return;
    this.rebalancing = true;
    try {
      const observedAt = this.now();
      const initialResidentIds = this.host.listSessionIds();
      this.pruneMetadata(new Set(initialResidentIds));
      // 一轮只有一个候选快照。TTL 预检被拒绝后不能用同一轮的 LRU 再关一次，
      // 也不能把同步回调刚换入的新实例当作上一代的候选。
      const expired: ResidencyCandidate[] = [];
      const warm: ResidencyCandidate[] = [];
      for (const candidate of this.readCandidates(initialResidentIds, observedAt)) {
        if (observedAt - candidate.idle.eligibleSinceAt >= this.idleTimeoutMs) {
          expired.push(candidate);
        } else warm.push(candidate);
      }
      const byLru = (left: ResidencyCandidate, right: ResidencyCandidate) =>
        left.lastUsedAt - right.lastUsedAt || left.sessionId.localeCompare(right.sessionId);
      expired.sort(
        (left, right) => left.idle.eligibleSinceAt - right.idle.eligibleSinceAt || byLru(left, right),
      );
      for (const candidate of expired) {
        if (this.shutdownGate || this.activeOperationCount > 0) return;
        this.tryDeactivate(candidate, "idle_timeout", observedAt);
      }

      if (this.shutdownGate || this.activeOperationCount > 0 || this.residentCount() <= this.highWaterCount) return;
      for (const candidate of warm.sort(byLru)) {
        // unsubscribe 可能同步摘除同批的其他 record，不能靠每次成功减一推算剩余容量。
        if (this.shutdownGate || this.activeOperationCount > 0 || this.residentCount() <= this.targetCount) break;
        this.tryDeactivate(candidate, "high_water_lru", observedAt);
      }
    } finally {
      this.rebalancing = false;
    }
  }

  waitForDeactivation(sessionId: string): Promise<void> {
    return this.inFlightDeactivations.get(sessionId) ?? Promise.resolve();
  }

  operationCount(sessionId: string): number {
    return this.operationLeaseCounts.get(sessionId) ?? 0;
  }

  /** 显式生命周期释放后立即丢弃旧代 metadata；在途 lease/deactivation 仍由 owner 保留。 */
  forget(sessionId: string): void {
    // 租约和关闭闸门有各自的计数；不能因它们在途而把旧实例的热度留给下一代。
    this.idleWindows.delete(sessionId);
    this.lastTouchedAt.delete(sessionId);
  }

  private isEligible(sessionId: string, facts: SessionResidencyFacts): boolean {
    return (
      !this.shutdownGate &&
      this.activeOperationCount === 0 &&
      facts.persisted === true &&
      Number.isFinite(facts.lastActivityAt) &&
      (facts.residencyRevision === undefined || Number.isInteger(facts.residencyRevision)) &&
      facts.hasResidencyBlockingWork === false &&
      facts.hasPendingInteractions === false &&
      facts.hasQueuedCommands === false &&
      facts.hasSubscribers === false &&
      facts.hasLegacySubscriber === false &&
      (this.operationLeaseCounts.get(sessionId) ?? 0) === 0 &&
      !this.inFlightDeactivations.has(sessionId)
    );
  }

  private readCandidates(sessionIds: readonly string[], observedAt: number): ResidencyCandidate[] {
    const candidates: ResidencyCandidate[] = [];
    for (const sessionId of sessionIds) {
      const facts = this.host.readResidencyFacts(sessionId);
      if (!facts || !this.isEligible(sessionId, facts)) {
        this.idleWindows.delete(sessionId);
        continue;
      }
      let idle = this.idleWindows.get(sessionId);
      if (!idle || !sameActivity(idle, facts)) {
        // 活动可能在两次采样之间完成；旧时间戳不能替新实例或刚完成的工作抵扣 TTL。
        idle = {
          eligibleSinceAt: observedAt,
          lastActivityAt: facts.lastActivityAt,
          ...(facts.residencyRevision === undefined
            ? {}
            : { residencyRevision: facts.residencyRevision }),
          ...(facts.runtimeToken ? { runtime: new WeakRef(facts.runtimeToken) } : {}),
        };
        this.idleWindows.set(sessionId, idle);
      }
      const touch = this.lastTouchedAt.get(sessionId);
      // 即使两次采样之间没有见到空 registry，也不能把上一次加载的热度传给同 ID 新实例。
      const touchedAt = touch && (!touch.runtime || touch.runtime.deref() === this.host.runtimeToken?.(sessionId))
        ? touch.at
        : Number.NEGATIVE_INFINITY;
      candidates.push({ idle, lastUsedAt: Math.max(facts.lastActivityAt, touchedAt), sessionId });
    }
    return candidates;
  }

  private tryDeactivate(
    { sessionId, idle }: ResidencyCandidate,
    reason: SessionDeactivationReason,
    residentCountBefore: number,
    observedAt: number,
  ): boolean {
    const facts = this.host.readResidencyFacts(sessionId);
    // TTL 和 LRU 必须使用同一套 fresh facts；同步重入的 touch / 全局操作也可否决。
    if (this.idleWindows.get(sessionId) !== idle) return false;
    this.idleWindows.delete(sessionId);
    if (!facts || !this.isEligible(sessionId, facts) || !sameActivity(idle, facts)) return false;
    const decision: SessionDeactivationDecision = {
      highWaterCount: this.highWaterCount,
      idleMs: Math.max(0, observedAt - idle.eligibleSinceAt),
      idleTimeoutMs: this.idleTimeoutMs,
      reason,
      residentCountBefore,
      targetCount: this.targetCount,
    };

    // 必须先挂闸门，再同步调用宿主摘除。unsubscribe 会同步分发事件，新请求若在
    // deactivate 返回后才看到 Promise，就会穿透正在关闭的旧 runtime。
    const gate = Promise.withResolvers<void>();
    this.inFlightDeactivations.set(sessionId, gate.promise);
    const finish = () => {
      if (this.inFlightDeactivations.get(sessionId) === gate.promise) {
        this.inFlightDeactivations.delete(sessionId);
      }
      gate.resolve();
      this.finishShutdownIfDrained();
    };
    // async 宿主在同步预检中 throw 也会返回 Promise。只有 registry 已摘除才算腾出容量，
    // 拒绝且原实例仍在时保留旧热度；同 ID 的重入 touch 则只属于后来者。
    const previousTouch = this.lastTouchedAt.get(sessionId);
    this.lastTouchedAt.delete(sessionId);
    const confirmRemoval = () => {
      const current = this.host.runtimeToken?.(sessionId);
      if (this.host.runtimeToken ? !current : !this.host.listSessionIds().includes(sessionId)) return true;
      if (previousTouch && previousTouch.runtime?.deref() === current && !this.lastTouchedAt.has(sessionId)) {
        this.lastTouchedAt.set(sessionId, previousTouch);
      }
      return false;
    };
    let pending: Promise<void>;
    try {
      pending = this.host.deactivate(sessionId);
    } catch (error) {
      finish();
      const removed = confirmRemoval();
      this.host.onError?.(sessionId, error, decision);
      return removed;
    }
    void pending
      .then(() => this.host.onDeactivated?.(sessionId, decision))
      .catch((error: unknown) => this.host.onError?.(sessionId, error, decision))
      .finally(finish);
    return confirmRemoval();
  }

  private pruneMetadata(residentIds: ReadonlySet<string>): void {
    for (const sessionId of this.lastTouchedAt.keys()) {
      if (
        !residentIds.has(sessionId) &&
        !this.inFlightDeactivations.has(sessionId) &&
        !this.operationLeaseCounts.has(sessionId)
      ) {
        this.lastTouchedAt.delete(sessionId);
      }
    }
    for (const sessionId of this.idleWindows.keys()) {
      if (!residentIds.has(sessionId)) this.idleWindows.delete(sessionId);
    }
  }
}

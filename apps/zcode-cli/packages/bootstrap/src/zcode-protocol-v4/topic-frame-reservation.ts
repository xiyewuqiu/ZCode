import {
  PROTOCOL_V4_LIMITS,
  TopicWireFrameEncodingError,
  utf8JsonByteLength,
  type TopicFrame,
  type TopicFrameDeliveryKind,
} from "@zcode/shared/zcode-protocol-v4";

/** publisher 水位的两阶段提交句柄。 */
export interface TopicFrameReservation<F> {
  /** 由 publisher admission 权威赋值，物理分片与 consumer 不得按时序猜测。 */
  readonly deliveryKind: TopicFrameDeliveryKind;
  readonly logicalFrameId: string;
  /** 同一 subscription 内单调递增；用于拒绝 PersistentProtocol 旧帧 replay。 */
  readonly logicalFrameOrdinal: number;
  readonly frame: F;
  /** 只有当前 subscription generation 仍有效时推进水位。 */
  commit(): boolean;
}

export interface TopicSubscription<F> {
  subscriptionId: string;
  connectionId: string;
  /** 回入替换失败时，只能归还给仍在构造或已经就绪的 owner，不能复活已退出的构造。 */
  bootstrapState?: "building" | "ready" | "failed";
  /** 已进入本连接 transport 的水位，不推断客户端是否收到或应用。 */
  sentSeq: number;
  inFlight: TopicFrameReservation<F> | null;
  nextLogicalFrameOrdinal: number;
  resyncRequired?: boolean;
}

/** 三种 topic 共用订阅代际与本地投递事务；投影、保留窗和补缺裁决仍归各 publisher。 */
export abstract class TopicPublisherSubscriptions<
  F extends { toSeq: number; payload: { kind: string } },
  S extends TopicSubscription<F> = TopicSubscription<F>,
> {
  protected abstract get seq(): number;
  protected abstract readonly now: () => number;
  protected abstract reserveOnline(subscription: S, sentAt: number): TopicFrameReservation<F>;
  protected readonly subscriptions = new Map<string, S>();
  private readonly subscriptionIdByConnection = new Map<string, string>();
  private nextLogicalFrameSerial = 1;
  private disposed = false;

  protected ensureActive(): void {
    if (this.disposed) throw new Error("fault.gateway.disposed");
  }

  protected subscriptionForConnection(connectionId: string): S | undefined {
    const id = this.subscriptionIdByConnection.get(connectionId);
    return id === undefined ? undefined : this.subscriptions.get(id);
  }

  private readClock(): number {
    const sentAt = this.now();
    // NaN/Infinity 被 JSON 编成 null 后客户端会拒整帧，重发同一预留永远无法排空。
    if (!Number.isFinite(sentAt)) throw new RangeError("Invalid topic frame timestamp");
    return sentAt;
  }

  /** 同一订阅内后创建的修复也能取代前一笔；仅比 subscriptionId 拦不住这种回入。 */
  protected beginRecovery(subscriptionId: string): { subscription: S; sentAt: number } | null {
    const subscription = this.subscriptions.get(subscriptionId);
    if (subscription?.bootstrapState !== "ready") return null;
    const ordinal = subscription.nextLogicalFrameOrdinal;
    const sentAt = this.readClock();
    // 新 repair 可能已 commit，inFlight 又变回 null；必须比对单调 ordinal。
    if (this.subscriptions.get(subscriptionId) !== subscription || subscription.nextLogicalFrameOrdinal !== ordinal) {
      return null;
    }
    return { subscription, sentAt };
  }

  /** 先占代际再调用宿主时钟；否则构帧中断线或重挂，迟到的外层 subscribe 会复活旧连接。 */
  protected bootstrapSubscription<R extends { reservation: TopicFrameReservation<F> | null }>(
    subscription: S,
    build: (sentAt: number, previous: S | undefined) => R,
    onMissedDelivery?: (previous: S) => void,
  ): R & { rollback(): boolean } {
    this.ensureActive();
    const { connectionId, subscriptionId } = subscription;
    const previous = this.subscriptionForConnection(connectionId);
    const startSeq = this.seq;
    if (previous) this.subscriptions.delete(previous.subscriptionId);
    subscription.bootstrapState = "building";
    this.subscriptions.set(subscriptionId, subscription);
    this.subscriptionIdByConnection.set(connectionId, subscriptionId);
    const assertOwner = () => {
      this.ensureActive();
      if (this.subscriptions.get(subscriptionId) !== subscription) throw new Error("fault.subscription.notOwned");
    };
    const restore = () => {
      if (this.subscriptions.get(subscriptionId) !== subscription) return false;
      this.unsubscribe(subscriptionId);
      if (previous && previous.bootstrapState !== "failed") {
        // 构造中的外层还会从日志/快照取最新水位。已就绪的旧端才需要补占位期间漏掉的事实。
        if (previous.bootstrapState === "ready" && startSeq !== this.seq) onMissedDelivery?.(previous);
        this.subscriptions.set(previous.subscriptionId, previous);
        this.subscriptionIdByConnection.set(connectionId, previous.subscriptionId);
      }
      return true;
    };
    try {
      const sentAt = this.readClock();
      assertOwner();
      const result = build(sentAt, previous);
      assertOwner();
      subscription.bootstrapState = "ready";
      const initial = result.reservation;
      return {
        ...result,
        // 只有当前 initial 的编码失败可以撤销替换，不能借下一笔 online/recovery 回滚。
        rollback: () => initial !== null && subscription.inFlight === initial && restore(),
      };
    } catch (error) {
      subscription.bootstrapState = "failed";
      restore();
      throw error;
    }
  }

  /** 同一时刻只允许一个在途批次；重试不读时钟，也不重建内容。 */
  reserveFlush(subscriptionId: string): TopicFrameReservation<F> | null {
    const subscription = this.subscriptions.get(subscriptionId);
    if (subscription?.bootstrapState !== "ready") return null;
    if (subscription.inFlight) return subscription.inFlight;
    if (!this.hasPendingDelivery(subscriptionId)) return null;
    // 时钟来自宿主，可能同步回入投递或摘除连接。水位和内容必须在它返回后一起取。
    const sentAt = this.readClock();
    if (this.subscriptions.get(subscriptionId) !== subscription || !this.hasPendingDelivery(subscriptionId)) {
      return null;
    }
    return subscription.inFlight ?? this.reserveOnline(subscription, sentAt);
  }

  protected reserveFrame(
    subscription: S,
    frame: F,
    deliveryKind: TopicFrameDeliveryKind,
  ): TopicFrameReservation<F> {
    // online 没有控制帧的 rollback 句柄。确定无法编码的快照不能占住入队槽，
    // 否则即使后续权威数据缩小，也只能无限重试同一个过大的 logical frame。
    if (
      deliveryKind === "online" && frame.payload.kind === "snapshot" &&
      utf8JsonByteLength(frame) > PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxBytes
    ) {
      throw new TopicWireFrameEncodingError("proto.frameAssemblyTooLarge");
    }
    let committed = false;
    const reservation: TopicFrameReservation<F> = {
      deliveryKind,
      logicalFrameId: `${subscription.subscriptionId}-lf-${this.nextLogicalFrameSerial++}`,
      logicalFrameOrdinal: subscription.nextLogicalFrameOrdinal++,
      frame,
      commit: () => {
        if (this.subscriptions.get(subscription.subscriptionId) !== subscription) return false;
        if (committed) return true;
        if (subscription.inFlight !== reservation) return false;
        subscription.sentSeq = frame.toSeq;
        subscription.inFlight = null;
        committed = true;
        return true;
      },
    };
    subscription.inFlight = reservation;
    return reservation;
  }

  private someSubscription(id: string | undefined, matches: (subscription: S) => boolean): boolean {
    if (id !== undefined) {
      const subscription = this.subscriptions.get(id);
      return subscription !== undefined && matches(subscription);
    }
    for (const subscription of this.subscriptions.values()) {
      if (matches(subscription)) return true;
    }
    return false;
  }

  /** 只看本地整批入队事务，不等客户端 ACK，也不把观察者落后算成执行未结束。 */
  hasPendingAdmission(subscriptionId?: string): boolean {
    return this.someSubscription(subscriptionId, (sub) => sub.inFlight !== null);
  }

  /** 调度用：包括过滤后只差水位、待快照及慢端积压，不能用作执行租约释放条件。 */
  hasPendingDelivery(subscriptionId?: string): boolean {
    return this.someSubscription(
      subscriptionId,
      (sub) => sub.inFlight !== null || sub.resyncRequired === true || sub.sentSeq !== this.seq,
    );
  }

  unsubscribe(subscriptionId: string, connectionId?: string): void {
    const subscription = this.subscriptions.get(subscriptionId);
    if (!subscription || (connectionId !== undefined && subscription.connectionId !== connectionId)) return;
    this.subscriptions.delete(subscriptionId);
    // 只清当前 owner 的反向索引；迟到的旧句柄绝不能摘掉同连接的新代际。
    if (this.subscriptionIdByConnection.get(subscription.connectionId) === subscriptionId) {
      this.subscriptionIdByConnection.delete(subscription.connectionId);
    }
  }

  unsubscribeConnection(connectionId: string): void {
    const id = this.subscriptionIdByConnection.get(connectionId);
    if (id !== undefined) this.unsubscribe(id, connectionId);
  }

  hasSubscription(subscriptionId: string, connectionId?: string): boolean {
    const subscription = this.subscriptions.get(subscriptionId);
    return subscription !== undefined && (connectionId === undefined || subscription.connectionId === connectionId);
  }

  hasSubscribers(): boolean {
    return this.subscriptions.size > 0;
  }

  subscriptionIds(): string[] {
    return [...this.subscriptions.keys()];
  }

  connectionIdForSubscription(subscriptionId: string): string | null {
    return this.subscriptions.get(subscriptionId)?.connectionId ?? null;
  }

  dispose(): void {
    this.disposed = true;
    this.subscriptions.clear();
    this.subscriptionIdByConnection.clear();
  }
}

/** 只记一次原生增量。条数本身挡不住大行反复 upsert，故再按序列化字节淘汰。 */
export class RetainedTopicLog<T> {
  private readonly entries: Array<{ seq: number; value: T; bytes: number }> = [];
  private retainedBytes = 0;
  private floorSeq = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly maxBytes: number,
  ) {
    if (![maxEntries, maxBytes].every((limit) => Number.isSafeInteger(limit) && limit >= 0)) {
      throw new RangeError("Topic log limits must be non-negative safe integers");
    }
  }

  reset(seq: number): void {
    this.entries.length = 0;
    this.retainedBytes = 0;
    this.floorSeq = seq;
  }

  /** false 表示连当前增量也无法从上一次提交连续应用，在线订阅同样必须重取快照。 */
  append(seq: number, value: T): boolean {
    return this.appendMeasured(seq, value, utf8JsonByteLength(value));
  }

  /**
   * 记录已完成的字节计量，避免 publisher 在水位写入一半后才因序列化失败抛错。
   * 这是发布事务的最后一道本地闸门；调用方先完成整批计量，再逐条提交。
   */
  appendMeasured(seq: number, value: T, bytes: number): boolean {
    if (seq !== (this.entries.at(-1)?.seq ?? this.floorSeq) + 1) {
      this.reset(seq);
      return false;
    }
    this.entries.push({ seq, value, bytes });
    this.retainedBytes += bytes;
    while (this.entries.length > this.maxEntries || this.retainedBytes > this.maxBytes) {
      const evicted = this.entries.shift()!;
      this.floorSeq = evicted.seq;
      this.retainedBytes -= evicted.bytes;
    }
    return true;
  }

  /** null 与 [] 有意分离：前者缺口不能修，后者为已对齐的合法水位。 */
  since(seq: number, current: number): T[] | null {
    if (!Number.isSafeInteger(seq) || seq < this.floorSeq || seq > current) return null;
    if (current !== (this.entries.at(-1)?.seq ?? this.floorSeq)) return null;
    return this.entries.slice(seq - this.floorSeq).map((entry) => entry.value);
  }
}

type Cursor = { logEpoch: string; seq: number };

export interface StateTopicSubscribeResult<F> {
  subscriptionId: string;
  mode: "snapshot" | "resume";
  /** 读取不是本地入队凭据，Reserved 调用方必须显式 commit。 */
  readonly frame: F | null;
  reservation: TopicFrameReservation<F> | null;
  rollback(): boolean;
}

/** index/config 不做 profile 编码，只需按同一有界日志和订阅水位打帧。 */
export abstract class StateTopicPublisher<S, D> extends TopicPublisherSubscriptions<TopicFrame<S, D>> {
  private readonly log: RetainedTopicLog<D>;
  private currentSeq = 0;
  private nextSubscriptionSerial = 1;

  protected constructor(
    readonly workspaceId: string,
    readonly logEpoch: string,
    protected readonly now: () => number,
    private readonly topic: string,
    private readonly prefix: string,
    maxEntries: number,
  ) {
    super();
    this.log = new RetainedTopicLog(maxEntries, PROTOCOL_V4_LIMITS.subscriberBufferMaxBytes);
  }

  protected abstract snapshot(): S;
  protected abstract conflate(deltas: D[]): D[];

  /** 日志按原生增量保留，发送按本次游标之后的最终值裁决；不能为慢端截短 toSeq。 */
  private deltasSince(seq: number): D[] | null {
    const entries = this.log.since(seq, this.seq);
    if (!entries || entries.length === 0) return entries;
    const deltas = this.conflate(entries);
    if (deltas.length > PROTOCOL_V4_LIMITS.subscriberBufferMaxOps) return null;
    const bytes = utf8JsonByteLength({ kind: "deltas", deltas });
    return bytes <= PROTOCOL_V4_LIMITS.subscriberBufferMaxBytes ? deltas : null;
  }

  get seq(): number {
    return this.currentSeq;
  }

  protected record(deltas: readonly D[]): boolean {
    if (deltas.length === 0) return false;
    // 先完成整批计量，再动日志和 publisher 水位。否则第二条 delta 序列化失败时，
    // 前一条已经推进的 currentSeq 会把失败发布伪装成已提交，后续 resume 必然跳号。
    const measured = deltas.map((delta) => ({
      delta,
      bytes: utf8JsonByteLength(delta),
    }));
    for (const { delta, bytes } of measured) {
      this.log.appendMeasured(this.currentSeq + 1, delta, bytes);
      this.currentSeq += 1;
    }
    return true;
  }

  subscribe(connectionId: string, base?: Cursor): StateTopicSubscribeResult<TopicFrame<S, D>> {
    const result = this.subscribeReserved(connectionId, base);
    result.reservation?.commit();
    return result;
  }

  subscribeReserved(connectionId: string, base?: Cursor): StateTopicSubscribeResult<TopicFrame<S, D>> {
    this.ensureActive();
    const subscription: TopicSubscription<TopicFrame<S, D>> = {
      connectionId,
      subscriptionId: `${this.prefix}-${this.logEpoch}-${this.nextSubscriptionSerial++}`,
      sentSeq: 0,
      inFlight: null,
      nextLogicalFrameOrdinal: 1,
    };
    return this.bootstrapSubscription(subscription, (sentAt) =>
      this.subscribeFrom(subscription, base, "initial", sentAt),
    );
  }

  resyncReserved(
    subscriptionId: string,
    request: { base: Cursor | null; forceSnapshot?: boolean },
  ): StateTopicSubscribeResult<TopicFrame<S, D>> | null {
    const attempt = this.beginRecovery(subscriptionId);
    if (!attempt) return null;
    const { subscription, sentAt } = attempt;
    const { inFlight, resyncRequired } = subscription;
    const result = this.subscribeFrom(subscription, request.forceSnapshot ? null : request.base, "recovery", sentAt);
    return {
      ...result,
      rollback: () => {
        if (this.subscriptions.get(subscriptionId) !== subscription || subscription.inFlight !== result.reservation) {
          return false;
        }
        subscription.inFlight = inFlight;
        subscription.resyncRequired = resyncRequired === true;
        return true;
      },
    };
  }

  private subscribeFrom(
    subscription: TopicSubscription<TopicFrame<S, D>>,
    base: Cursor | null | undefined,
    kind: "initial" | "recovery",
    sentAt: number,
  ): Omit<StateTopicSubscribeResult<TopicFrame<S, D>>, "rollback"> {
    const deltas = base?.logEpoch === this.logEpoch ? this.deltasSince(base.seq) : null;
    // 同步到当前水位时仅初订可省略空帧；显式 repair 仍需 recovery 帧收口。
    const reservation = kind === "initial" && deltas?.length === 0
      ? null
      : this.reserveUpdate(subscription, base?.seq ?? 0, deltas, kind, sentAt);
    if (!reservation) subscription.sentSeq = this.seq;
    return {
      subscriptionId: subscription.subscriptionId,
      mode: deltas === null ? "snapshot" : "resume",
      reservation,
      frame: reservation?.frame ?? null,
    };
  }

  flush(subscriptionId: string): TopicFrame<S, D> | null {
    const reservation = this.reserveFlush(subscriptionId);
    return reservation?.commit() ? reservation.frame : null;
  }

  protected reserveOnline(
    subscription: TopicSubscription<TopicFrame<S, D>>,
    sentAt: number,
  ): TopicFrameReservation<TopicFrame<S, D>> {
    const { sentSeq } = subscription;
    const deltas = subscription.resyncRequired ? null : this.deltasSince(sentSeq);
    // 保留窗/字节裁决失败就是恢复意图，不是可发送的空 delta；在 snapshot
    // 成功 reserve 前持续保留该标记，避免临时编码失败后退回旧的 delta 路径。
    if (deltas === null) subscription.resyncRequired = true;
    return this.reserveUpdate(subscription, sentSeq, deltas, "online", sentAt);
  }

  private reserveUpdate(
    subscription: TopicSubscription<TopicFrame<S, D>>,
    fromSeq: number,
    deltas: D[] | null,
    kind: TopicFrameDeliveryKind,
    sentAt: number,
  ): TopicFrameReservation<TopicFrame<S, D>> {
    const reservation = this.reserveFrame(subscription, {
      topic: this.topic,
      subscriptionId: subscription.subscriptionId,
      fromSeq: deltas === null ? 0 : fromSeq,
      toSeq: this.seq,
      sentAt,
      payload: deltas === null ? { kind: "snapshot", snapshot: this.snapshot() } : { kind: "deltas", deltas },
    }, kind);
    // 成功预留的 recovery 即便按客户端水位续传，也已覆盖旧修复意图；构帧失败则保留原状。
    subscription.resyncRequired = false;
    return reservation;
  }

  override dispose(): void {
    super.dispose();
    this.log.reset(this.seq);
  }
}

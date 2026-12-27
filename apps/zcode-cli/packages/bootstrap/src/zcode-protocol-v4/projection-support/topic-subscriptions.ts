import {
  PROTOCOL_V4_LIMITS,
  TopicWireFrameEncodingError,
  utf8JsonByteLength,
  type TopicFrameDeliveryKind,
} from "@zcode/shared/zcode-protocol-v4";
import type { TopicFrameReservation, TopicSubscription } from "./contract.js";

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

  /** 外部 outbox 还可能持有迟到句柄；只删 Map 会让该句柄继续引用订阅的整个后继批次。 */
  protected releaseSubscription(subscription: S): void {
    subscription.inFlight = null;
    subscription.resyncRequired = false;
  }

  unsubscribe(subscriptionId: string, connectionId?: string): void {
    const subscription = this.subscriptions.get(subscriptionId);
    if (!subscription || (connectionId !== undefined && subscription.connectionId !== connectionId)) return;
    this.subscriptions.delete(subscriptionId);
    this.releaseSubscription(subscription);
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
    for (const subscription of this.subscriptions.values()) this.releaseSubscription(subscription);
    this.subscriptions.clear();
    this.subscriptionIdByConnection.clear();
  }
}

import {
  PROTOCOL_V4_LIMITS,
  utf8JsonByteLength,
  type TopicFrame,
  type TopicFrameDeliveryKind,
} from "@zcode/shared/zcode-protocol-v4";
import type {
  StateTopicCursor,
  StateTopicSubscribeResult,
  TopicFrameReservation,
  TopicSubscription,
} from "./projection-support/index.js";
import { RetainedTopicLog, TopicPublisherSubscriptions } from "./projection-support/index.js";

// conversation 复用订阅和保留窗，index/config 另共用下方的状态打帧逻辑。
export {
  RetainedTopicLog,
  TopicPublisherSubscriptions,
  type StateTopicSubscribeResult,
  type TopicFrameReservation,
  type TopicSubscription,
};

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

  subscribe(
    connectionId: string,
    base?: StateTopicCursor,
  ): StateTopicSubscribeResult<TopicFrame<S, D>> {
    const result = this.subscribeReserved(connectionId, base);
    result.reservation?.commit();
    return result;
  }

  subscribeReserved(
    connectionId: string,
    base?: StateTopicCursor,
  ): StateTopicSubscribeResult<TopicFrame<S, D>> {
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
    request: { base: StateTopicCursor | null; forceSnapshot?: boolean },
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
    base: StateTopicCursor | null | undefined,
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

import type { TopicFrameDeliveryKind } from "@zcode/shared/zcode-protocol-v4";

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

export type StateTopicCursor = { logEpoch: string; seq: number };

export interface StateTopicSubscribeResult<F> {
  subscriptionId: string;
  mode: "snapshot" | "resume";
  /** 读取不是本地入队凭据，Reserved 调用方必须显式 commit。 */
  readonly frame: F | null;
  reservation: TopicFrameReservation<F> | null;
  rollback(): boolean;
}

// Conversation topic 发布器（传输外壳）。
// CLI 侧权威运行时：内存有界 delta 日志（logEpoch + 保留窗）+ subscribe(base)
// 裁决（resume/snapshot）+ 每订阅者 flush 管线（filter → coalesce → 打帧）。
//
// 职责边界：
// - 本类只做「事件 → 帧」的权威记账，不做网络 IO / 定时器——flush 时机由宿主驱动
//   （host 通道层按 profile.flushWindowMs 调度；测试里手动调用），保持可测的纯推进。
// - 恢复与续流共用一条管线：resume 的初始帧 = 保留窗内 (base.seq, current] 的 delta
//   过该订阅者 profile 过滤再 coalesce，
//   因此「snapshot(W)+续流 ≡ 全量重放」黄金测试可直接覆盖恢复路径。
// - 重订阅 = 替换：同 connectionId 重复 subscribe 即作废旧订阅并清其
//   flush buffer，旧 subscriptionId 不再产帧，客户端按 subId 丢弃旧代际帧。
import {
  pluginInstallDeltasForConnection,
  pluginInstallSnapshotForConnection,
} from "../plugin-discovery/subscription.js";
import { SessionEventType, type SessionEvent } from "@zcode/contracts";
import type {
  CommandEnvelope,
  ConversationDelta,
  ConversationRowTarget,
  ConversationSnapshot,
  ConversationTopicFrame,
  DeliveryProfile,
  DeliveryProfileName,
  SubscribeAck,
  TopicFrameDeliveryKind,
  V4ConversationPlansResult,
  V4ConversationRowsRangeResult,
} from "@zcode/shared/zcode-protocol-v4";
import {
  isWireConversationRow,
  DELIVERY_PROFILES,
  statePatchSchema,
  PROTOCOL_V4_LIMITS,
  clampWorkflowRunsForLegacy,
  coalesceConversationDeltas,
  filterConversationDeltasForProfile,
  utf8JsonByteLength,
} from "@zcode/shared/zcode-protocol-v4";
import { encodeConversationDeltasForLegacy } from "./conversation-workflow-run-deltas.js";
import {
  ProductProjection,
  type ConversationRowTargetAction,
  type ConversationRowTargetResolution,
  type SessionConfigSeed,
  type SessionSubagentsSeed,
  type SessionUsageSeed,
  type StableForkCandidateResolution,
} from "./product-projection.js";
import {
  RetainedTopicLog,
  TopicPublisherSubscriptions,
  type TopicFrameReservation,
  type TopicSubscription,
} from "./topic-frame-reservation.js";

import {
  applyConversationEvent,
  conversationPlans,
  conversationRowsRange,
  conversationWireSnapshot,
  hydrateConversationCandidate,
  measureConversationSnapshotBytes,
  measureInputAdmissionBytes,
  ProjectionPayloadTooLargeError,
  PROJECTION_TERMINAL_RESERVE_BYTES,
} from "./materialization/index.js";
export {
  coldHydrationJsonByteLength,
  ProjectionPayloadTooLargeError,
  PROJECTION_TERMINAL_RESERVE_BYTES,
} from "./materialization/index.js";

interface Subscription extends TopicSubscription<ConversationTopicFrame> {
  profile: DeliveryProfile;
  /**
   * 这条订阅认不认得 `workflowRun.*` 键级增量（握手能力位，由可信 host 注入）。
   * false = 旧消费者：增量折成整键 patch、快照裁到旧界（conversation-workflow-run-deltas.ts）。
   */
  workflowRunDeltas: boolean;
  pluginDiscoveryUi: boolean;
  /** 同一投影编码的空窗口可共用本次扇出结果；非空窗口按只读数组身份共享。 */
  readonly encodingKey: string;
  buffer: readonly ConversationDelta[];
  /** buffer 超限后只保留恢复意图，不继续为慢订阅者积压 delta。 */
  resyncRequired: boolean;
}

export interface ConversationSubscribeParams {
  connectionId: string;
  base?: { logEpoch: string; seq: number };
  /** 缺省 replayable（ws 默认；MessagePort 宿主显式传 continuous）。 */
  deliveryProfile?: DeliveryProfileName;
  /**
   * 该连接的 clientHello 声明过认得 `workflowRun.*` 增量。与 deliveryProfile 同族：可信 host
   * 注入，面向 UI 的 subscribe 选不了。缺省 false——能力位缺席一律按旧消费者办。
   */
  workflowRunDeltas?: boolean;
  pluginDiscoveryUi?: boolean;
}

export interface ConversationSubscribeResult {
  ack: SubscribeAck;
  reservation: TopicFrameReservation<ConversationTopicFrame> | null;
  /** initial encode 失败且 ACK 未 admission 时，原子恢复被替换的旧 subscription。 */
  rollback(): boolean;
  /** snapshot 帧或 resume 的续传帧；resume 且无新增时为 null（客户端水位已对齐）。 */
  readonly frame: ConversationTopicFrame | null;
}

export interface ConversationResyncRequest {
  base: { logEpoch: string; seq: number } | null;
  forceSnapshot?: boolean;
}

export interface ConversationTopicPublisherOptions {
  /** CLI 时钟（frame.sentAt / clockOffset 估计源）。 */
  now?: () => number;
  /** 事件保留窗（条），默认 PROTOCOL_V4_LIMITS.eventRetentionPerSession。 */
  retention?: number;
  /** 按保留的原生增量 JSON 计，不随订阅数放大。 */
  retentionBytes?: number;
  /** 每订阅者 coalesce 后 op 上限；主要用于协议配置与边界测试。 */
  subscriberBufferMaxOps?: number;
  /** 每订阅者 logical deltas payload 的 UTF-8 byte 上限。 */
  subscriberBufferMaxBytes?: number;
}

export interface ConversationSubscriberBufferLimits {
  maxOps?: number;
  /** 字节下限（默认 1MiB）；实际上限见 conversationSubscriberBufferByteLimit。 */
  maxBytes?: number;
  /** 当前 wire snapshot logical frame 的保守上界；缺省 0 = 只按下限裁决。 */
  snapshotBytesUpperBound?: number;
}

export type ConversationSubscriberBufferResult =
  | {
      kind: "buffered";
      deltas: ConversationDelta[];
      encodedBytes: number;
    }
  | { kind: "overflow" };

function assertProjectionSequence(seq: number): void {
  if (!Number.isSafeInteger(seq) || seq < 0) throw new RangeError("Invalid projection sequence");
}

/** 这些通知不进快照，投影的快照计量不会发现环引用。先固定 wire 值，避免日志抛错时 seq 已提交，
 * 也避免宿主复用 subscribers / arguments 改写在途帧。流式正文不走这次额外复制。 */
function ownLiveNotification(event: SessionEvent): SessionEvent {
  switch (event.type) {
    case SessionEventType.PluginUiResourceUpdated:
    case SessionEventType.PluginUiResourceListChanged:
    case SessionEventType.PluginUiInstanceClosed:
    case SessionEventType.PluginUiAppToolCallRequested: {
      const payload = structuredClone(event.payload);
      utf8JsonByteLength(payload);
      return { ...event, payload };
    }
    default:
      return event;
  }
}

function nonNegativeHardBound(value: number | undefined, maximum: number, name: string): number {
  const resolved = value ?? maximum;
  if (!Number.isFinite(resolved) || resolved < 0) {
    throw new RangeError(`${name} must be a non-negative finite number`);
  }
  return Math.min(Math.floor(resolved), maximum);
}

/**
 * subscriber buffer 的实际字节上限 = min(max(下限, snapshot 上界), 16MiB - 64KiB)（05 §3）。
 * 修复原因：overflow 的意义是用更小的 snapshot 换掉积压 delta；旧实现固定 1MiB，单条大
 * delta（如 3MiB bash 输出的 tool row upsert）就会降级为 snapshot，而 snapshot 因同一行仍在
 * 尾部窗口只会更大，还让客户端整份替换、丢掉已分页的历史行，turn navigator 随即全量重新
 * 分页——长 session 中每轮循环一次。外层钳位给帧外壳留出 assembly 余量，deltas 帧仍 <=16MiB。
 */
export function conversationSubscriberBufferByteLimit(
  floorBytes: number,
  snapshotBytesUpperBound: number,
): number {
  return Math.min(
    Math.max(floorBytes, snapshotBytesUpperBound),
    PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxBytes - PROJECTION_TERMINAL_RESERVE_BYTES,
  );
}

/**
 * profile filter 后的 delta 进入此纯函数；先与现有 buffer 合并并 coalesce，
 * 再按 op/UTF-8 bytes 双限额裁决——限额必须真正执行，只存裸 delta[] 不裁决的话，
 * 慢订阅者会持续堆积并最终生成不可控的大帧。
 */
export function appendConversationSubscriberBuffer(
  current: readonly ConversationDelta[],
  incoming: readonly ConversationDelta[],
  limits: ConversationSubscriberBufferLimits = {},
): ConversationSubscriberBufferResult {
  const maxOps = nonNegativeHardBound(
    limits.maxOps,
    PROTOCOL_V4_LIMITS.subscriberBufferMaxOps,
    "maxOps",
  );
  const maxBytes = nonNegativeHardBound(
    limits.maxBytes,
    PROTOCOL_V4_LIMITS.subscriberBufferMaxBytes,
    "maxBytes",
  );
  const byteLimit = conversationSubscriberBufferByteLimit(
    maxBytes,
    limits.snapshotBytesUpperBound ?? 0,
  );
  const deltas = coalesceConversationDeltas([...current, ...incoming]);
  if (deltas.length > maxOps) return { kind: "overflow" };
  const encodedBytes = utf8JsonByteLength({ kind: "deltas", deltas });
  if (encodedBytes > byteLimit) return { kind: "overflow" };
  return { kind: "buffered", deltas, encodedBytes };
}

export class ConversationTopicPublisher extends TopicPublisherSubscriptions<
  ConversationTopicFrame,
  Subscription
> {
  readonly topic: string;
  private projection: ProductProjection;
  protected readonly now: () => number;
  private readonly retention: number;
  private readonly retentionBytes: number;
  private readonly subscriberBufferMaxOps: number;
  private readonly subscriberBufferMaxBytes: number;
  private log: RetainedTopicLog<ConversationDelta[]>;
  private nextSubscriptionSerial = 1;
  /** 当前 snapshot logical frame 的保守上界；流式追加只累计增量，逼近上限才精确序列化。 */
  private wireSnapshotBytesUpperBound: number;

  constructor(
    private readonly sessionId: string,
    private readonly logEpoch: string,
    options: ConversationTopicPublisherOptions = {},
  ) {
    super();
    this.topic = `conversation/${sessionId}`;
    this.projection = new ProductProjection(sessionId, logEpoch);
    this.now = options.now ?? Date.now;
    this.retention = nonNegativeHardBound(options.retention, PROTOCOL_V4_LIMITS.eventRetentionPerSession, "retention");
    this.retentionBytes = nonNegativeHardBound(
      options.retentionBytes,
      PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxBytes,
      "retentionBytes",
    );
    this.log = new RetainedTopicLog(this.retention, this.retentionBytes);
    this.subscriberBufferMaxOps = nonNegativeHardBound(
      options.subscriberBufferMaxOps,
      PROTOCOL_V4_LIMITS.subscriberBufferMaxOps,
      "subscriberBufferMaxOps",
    );
    this.subscriberBufferMaxBytes = nonNegativeHardBound(
      options.subscriberBufferMaxBytes,
      PROTOCOL_V4_LIMITS.subscriberBufferMaxBytes,
      "subscriberBufferMaxBytes",
    );
    this.wireSnapshotBytesUpperBound = this.measureWireSnapshotBytes(this.getWireSnapshot());
  }

  getSnapshot(): ConversationSnapshot {
    return this.projection.getSnapshot();
  }

  /** 初始化只变化几次，沿既有 snapshot 恢复边界发布，不引入第二份事件流。 */
  setRuntimeInitialization(
    state: NonNullable<ConversationSnapshot["runtimeInitialization"]>,
  ): void {
    this.ensureActive();
    const current = this.getSnapshot();
    const active = current.runtimeInitialization;
    // 重试会换 attempt；旧异步结果和已结算的重复通知不能重开门禁或占用另一个水位。
    if (active) {
      const sameAttempt = active.attemptId === state.attemptId;
      if (state.status === "initializing") {
        if (sameAttempt) return;
      } else if (!sameAttempt || active.status !== "initializing") {
        return;
      }
    }

    // 先按实际要发布的完整控制 patch 校验、计量。先写投影再 parse 失败会留下无日志的 seq。
    const candidate = {
      ...current,
      runtimeInitialization: state,
      seq: current.seq + 1,
      revision: current.revision + 1,
    };
    const patch = statePatchSchema.parse(candidate);
    const bytes = this.measureWireSnapshotBytes(this.getWireSnapshot(candidate));
    if (bytes > PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxBytes) throw new ProjectionPayloadTooLargeError(bytes);
    this.projection.setRuntimeInitialization(patch.runtimeInitialization!, candidate.seq, candidate.revision);
    this.wireSnapshotBytesUpperBound = bytes;
    this.appendDeltas(this.seq, [{ op: "state.updated", patch }]);
  }

  setPendingCommands(
    pendingCommands: ConversationSnapshot["pendingCommands"],
    minimumSeq = 0,
  ): void {
    this.ensureActive();
    // 生产准入和事件共用投影水位。先校验并复制命令摘要，不能让宿主复用的数组改写已预留帧。
    // 先校验入参，不能让 Math.max 用较大的当前水位掩盖负数或小数。
    assertProjectionSequence(minimumSeq);
    const seq = Math.max(this.seq + 1, minimumSeq);
    assertProjectionSequence(seq);
    const commands = statePatchSchema.parse({ pendingCommands }).pendingCommands!;
    const candidate = { ...this.getSnapshot(), pendingCommands: commands, seq };
    const bytes = this.measureWireSnapshotBytes(this.getWireSnapshot(candidate));
    if (bytes > PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxBytes - PROJECTION_TERMINAL_RESERVE_BYTES)
      throw new ProjectionPayloadTooLargeError(bytes);
    const deltas = this.projection.setPendingCommands(commands, seq);
    this.wireSnapshotBytesUpperBound = bytes;
    this.appendDeltas(this.seq, deltas);
  }

  /** 测试/闸门共用的 logical TopicFrame 字节口径（不是裸 snapshot 大小）。 */
  getWireSnapshotLogicalBytes(): number {
    return this.measureWireSnapshotBytes(this.getWireSnapshot());
  }

  resolveStableForkCandidate(rowId: number): StableForkCandidateResolution {
    return this.projection.resolveStableForkCandidate(rowId);
  }

  /** config 种子注入：直改投影初值，不产 delta / 不进事件日志。语义见 ProductProjection.seedConfig。 */
  seedConfig(seed: SessionConfigSeed): void {
    this.ensureActive();
    this.projection.seedConfig(seed);
    this.wireSnapshotBytesUpperBound = this.measureWireSnapshotBytes(this.getWireSnapshot());
  }

  /** 分享导入提示是静态只读元数据，不进入 delta/revision；可在 hydration 后幂等补种。 */
  seedSharedContextImport(
    source: ConversationSnapshot["sharedContextImport"] | null | undefined,
  ): void {
    this.ensureActive();
    this.projection.seedSharedContextImport(source);
    this.wireSnapshotBytesUpperBound = this.measureWireSnapshotBytes(this.getWireSnapshot());
  }

  /** usage 种子注入：冷恢复用持久化 token 水位覆盖 transcript 合成的 0 占位。 */
  seedUsage(seed: SessionUsageSeed): void {
    this.ensureActive();
    this.projection.seedUsage(seed);
    this.wireSnapshotBytesUpperBound = this.measureWireSnapshotBytes(this.getWireSnapshot());
  }

  /** cold hydration 的 store-verified subagent manifest，不产 delta。 */
  seedSubagents(
    seed?: SessionSubagentsSeed,
    workflows?: import("@zcode/contracts").DynamicWorkflowActivityHistory | null,
  ): void {
    this.ensureActive();
    if (workflows !== undefined) this.projection.seedWorkflowActivityHistory(workflows);
    if (seed) this.projection.seedSubagents(seed);
    this.wireSnapshotBytesUpperBound = this.measureWireSnapshotBytes(this.getWireSnapshot());
  }

  /**
   * 下发用快照：rows 只带尾部窗口（snapshotTailWindowRows），
   * totalCount/firstRowId 保留全序口径——客户端以 `window[0].rowId === firstRowId`
   * 判定已到顶，更早历史经 rows/range 游标拉取。投影内部快照保持全量
   * （rows/range 数据源 + findRow/messageId 锚点都依赖它），只在打帧边界截断。
   */
  private getWireSnapshot(snapshot = this.projection.getSnapshot()): ConversationSnapshot {
    return this.getWireSnapshotForProfile(DELIVERY_PROFILES.continuous, snapshot);
  }

  private getWireSnapshotForProfile(
    profile: DeliveryProfile,
    snapshot = this.getSnapshot(),
  ): ConversationSnapshot {
    return conversationWireSnapshot(snapshot, profile);
  }

  /**
   * 一个订阅者的快照帧：profile 决定行可见性，能力位决定 `workflowRuns` 发全量还是旧界。
   *
   * 快照与增量必须同一档：一个收着旧界整键 patch 的客户端，如果快照里突然来了 512 个节点，
   * 它的 `.max(256)` 会让**整帧**解析失败（已知键上的解析错误不会只剥掉一个键）。
   */
  private getWireSnapshotForSubscription(subscription: Subscription): ConversationSnapshot {
    const snapshot = pluginInstallSnapshotForConnection(
      this.getWireSnapshotForProfile(subscription.profile),
      subscription.pluginDiscoveryUi,
    );
    if (subscription.workflowRunDeltas || snapshot.workflowRuns === undefined) return snapshot;
    const workflowRuns = clampWorkflowRunsForLegacy(snapshot.workflowRuns);
    return workflowRuns === snapshot.workflowRuns ? snapshot : { ...snapshot, workflowRuns };
  }

  /**
   * 一批 delta 的**每订阅者**编码：profile 过滤 + 旧消费者的整键折叠。
   *
   * 折叠取的是**当前**投影状态，所以恢复回放上历史增量会折成终态——中间态被跳过，终态一致，
   * 与 coalesce 的既有行为同规（conversation-workflow-run-deltas.ts 的文件头）。
   */
  private encodeDeltasForSubscription(
    deltas: readonly ConversationDelta[],
    subscription: Subscription,
  ): readonly ConversationDelta[] {
    const filtered = pluginInstallDeltasForConnection(
      filterConversationDeltasForProfile(deltas, subscription.profile),
      subscription.pluginDiscoveryUi,
    );
    if (subscription.workflowRunDeltas) return filtered;
    return encodeConversationDeltasForLegacy(filtered, this.projection.getSnapshot().workflowRuns);
  }

  /**
   * 输入 admission 的候选 projection：用完整 QueueItem 表达同一份 intent，覆盖文本与附件引用。
   * QueueItem 元数据不小于立即启动后的 user row，因此通过此闸门的输入不会在后续首次
   * snapshot 才变成不可传输。此方法只读，不写 admission / event log。
   */
  measureInputAdmissionProjectionBytes(
    envelope: CommandEnvelope,
    admission: { admissionSeq: number; admittedAt: number; queueItemId: string },
  ): number | null {
    return measureInputAdmissionBytes(this.getSnapshot(), envelope, admission, (snapshot) =>
      this.measureWireSnapshotBytes(snapshot),
    );
  }

  private measureWireSnapshotBytes(snapshot: ConversationSnapshot): number {
    // 初始化、重物化也会在事件水位之上加一；越过安全整数后相邻提交会映射到同一 seq。
    assertProjectionSequence(snapshot.seq);
    return measureConversationSnapshotBytes(snapshot, {
      topic: this.topic,
      logEpoch: this.logEpoch,
    });
  }

  /**
   * rows/range（游标制）：取 rowId < beforeRowId 的最后 limit 行
   * （rowId 升序返回）。数据源 = 投影全量行（事件重放/transcript hydration 已灌入），
   * 与订阅流出自同一归约，天然满足「与全量重放前缀逐字节一致」。
   * 只读、无状态、超时重发安全；atLogEpoch 供客户端陈旧读整体丢弃。
   */
  getRowsRange(
    params: { beforeRowId?: number; limit: number },
    deliveryProfile: DeliveryProfileName = "replayable",
  ): V4ConversationRowsRangeResult {
    return conversationRowsRange(this.getSnapshot(), params, deliveryProfile);
  }

  getPlans(): V4ConversationPlansResult {
    return conversationPlans(this.getSnapshot());
  }

  /** rowId → 权威 messageId（forkAssistant/editUserQuery 桥接翻译）。 */
  getMessageIdForRow(rowId: number): string | null {
    return this.projection.getMessageIdForRow(rowId);
  }

  resolveRowActionTarget(
    target: ConversationRowTarget,
    action: ConversationRowTargetAction,
  ): ConversationRowTargetResolution {
    return this.projection.resolveRowActionTarget(target, action);
  }

  /** rowId → 同一 product turn 内所有 transcript messageId。 */
  getMessageIdsForTurnRow(rowId: number): string[] {
    return this.projection.getMessageIdsForTurnRow(rowId);
  }

  /** fork 目标必须是所属轮最后一段 assistantText。 */
  isLatestAssistantSegmentRow(rowId: number): boolean {
    return this.projection.isLatestAssistantSegmentRow(rowId);
  }

  /** latestAssistantRetryOnly：retry 目标必须是全时间线最新且有 realUser cause 的 assistantText。 */
  isLatestRetryAssistantRow(rowId: number): boolean {
    return this.projection.isLatestRetryAssistantRow(rowId);
  }

  /** latestQueryEditOnly：只有最后一轮 realUser userInput row 可 edit。 */
  isLatestEditableUserRow(rowId: number): boolean {
    return this.projection.isLatestEditableUserRow(rowId);
  }

  /** rowId → product turnId（editUserQuery 无 assistant anchor 时回查 user messageId）。 */
  getTurnIdForRow(rowId: number): string | null {
    return this.projection.getTurnIdForRow(rowId);
  }

  /** assistant 守恒：被拒收的正文流事件数（>0 = 投影可能缺段）。 */
  getDroppedContentStreamEventCount(): number {
    return this.projection.getDroppedContentStreamEventCount();
  }

  /** rowId → 其 turn 的 rewind 锚点 messageId（editUserQuery user 行定位）。 */
  getTurnRewindAnchor(rowId: number): string | null {
    return this.projection.getTurnRewindAnchor(rowId);
  }

  protected get seq(): number {
    return this.projection.getSnapshot().seq;
  }

  protected override releaseSubscription(subscription: Subscription): void {
    super.releaseSubscription(subscription);
    subscription.buffer = [];
  }

  override dispose(): void {
    super.dispose();
    this.log.reset(this.seq);
  }

  private assertEventOwner(event: SessionEvent): void {
    // 序号只在同一会话可比较；错投的高序号会让本会话后继全部被当作旧事件。
    if (event.sessionId !== this.sessionId) throw new Error("Conversation event session mismatch");
    assertProjectionSequence(event.sequenceNumber);
  }

  /** 应用权威事件：投影推进 + 日志记账 + 扇出到各订阅者 flush buffer。 */
  ingest(event: SessionEvent): void {
    this.ensureActive();
    // gateway 已按原始事件 ID 去重并排好 raw gap。这里的序号是投影提交水位，
    // 同序重试和迟到事件若再次进 reducer，会重复追加正文，甚至把快照水位写回过去。
    this.assertEventOwner(event);
    if (event.sequenceNumber <= this.seq) return;
    const applied = applyConversationEvent(
      this.projection,
      ownLiveNotification(event),
      this.wireSnapshotBytesUpperBound,
      (snapshot) => this.measureWireSnapshotBytes(snapshot),
    );
    this.wireSnapshotBytesUpperBound = applied.bytesUpperBound;
    this.appendDeltas(this.seq, applied.deltas);
  }

  private appendDeltas(seq: number, deltas: ConversationDelta[]): void {
    const contiguous = this.log.append(seq, deltas);
    // 只在本次扇出共享纯函数结果，不把已退订的观察者或旧窗口挂在 publisher 上。
    // 空窗口按编码分组；非空窗口只会由同编码的同一批次产生，回滚合并则自然分离。
    const shared = this.subscriptions.size > 1 && contiguous && deltas.length > 0
      ? new Map<string | readonly ConversationDelta[], ConversationDelta[] | null>()
      : undefined;
    for (const subscription of this.subscriptions.values()) {
      // 初始水位还未裁决，回入的事实会由快照或保留窗一并读取，不应再入后继 buffer。
      if (subscription.bootstrapState !== "ready" || subscription.resyncRequired) continue;
      // 即便 reducer 没产 op，序号也会推进并淘汰旧日志；必须先判缺口，再跳过空增量。
      if (!contiguous || !this.canContinue(subscription, subscription.inFlight)) {
        this.requireSnapshot(subscription);
        continue;
      }
      if (!deltas.length) continue;
      const key = subscription.buffer.length ? subscription.buffer : subscription.encodingKey;
      let next = shared?.get(key);
      if (next === undefined) {
        next = this.bufferDeltas(subscription, subscription.buffer, deltas);
        shared?.set(key, next);
      }
      if (next === null) this.requireSnapshot(subscription);
      else subscription.buffer = next;
    }
  }

  private canContinue(subscription: Subscription, inFlight: Subscription["inFlight"]): boolean {
    // 直出不依赖历史；手机后继从已锁定的 W 开始，不能因初帧未 commit 而多算一段积压。
    return subscription.profile === DELIVERY_PROFILES.continuous ||
      this.log.covers(inFlight?.frame.toSeq ?? subscription.sentSeq, this.seq);
  }

  private requireSnapshot(subscription: Subscription): void {
    subscription.buffer = [];
    subscription.resyncRequired = true;
  }

  /** 在线推送与恢复共用编码、合并和预算，保留窗内不代表一定能组装为一个 delta 帧。 */
  private bufferDeltas(
    subscription: Subscription,
    current: readonly ConversationDelta[],
    incoming: readonly ConversationDelta[],
  ): ConversationDelta[] | null {
    const result = appendConversationSubscriberBuffer(
      current,
      this.encodeDeltasForSubscription(incoming, subscription),
      this.subscriberBufferLimits(),
    );
    return result.kind === "buffered" ? result.deltas : null;
  }

  private replayFrom(
    subscription: Subscription,
    base: ConversationResyncRequest["base"] | undefined,
  ): ConversationDelta[] | null {
    if (!base || base.logEpoch !== this.logEpoch) return null;
    const entries = this.log.since(base.seq, this.seq);
    if (!entries) return null;
    if (entries.length === 0) return [];
    return this.bufferDeltas(subscription, [], entries.flat());
  }

  /**
   * 在现有 publisher 内重物化 projection，保留 connection-owned subscriptions。
   *
   * gateway 过去 delete publisher 后新建实例，projection 虽恢复了，旧实例
   * 的 subscription registry / ownership / in-flight reservation 却一起丢失。重物化属于
   * 同一 topic authority 的状态替换，只应让既有订阅 resync，不应换 publisher 身份。
   */
  rehydrate(
    events: readonly SessionEvent[],
    options: { onPayloadTooLarge?: (error: ProjectionPayloadTooLargeError) => void } = {},
  ): void {
    this.ensureActive();
    // 重放不能先清空当前 projection/log/subscription delivery，再逐条 replay：
    // 任一普通 reducer 异常都会把 topic 留在半重放状态。候选 publisher 不承接订阅，
    // 完整 replay（含 logical size 校验）成功后才一次 adopt 权威数据面。
    const newCandidate = () => new ConversationTopicPublisher(this.sessionId, this.logEpoch, {
      now: this.now,
      retention: this.retention,
      retentionBytes: this.retentionBytes,
      subscriberBufferMaxOps: this.subscriberBufferMaxOps,
      subscriberBufferMaxBytes: this.subscriberBufferMaxBytes,
    });
    const previous = this.getSnapshot();
    let candidate = newCandidate();
    // 在线由 gateway 排 raw gap；冷批次已完整，不能按到达顺序逐条 ingest，否则先到的 N+1
    // 会让 N 被当成旧事件丢掉。只在乱序时复制排序，同序重试沿用 ingest 的去重门禁。
    // 批量快路径不调用 ingest；即使发现乱序也要继续验完 owner，避免坏批次先触发外部回调。
    let ordered = true;
    let lastSeq = 0;
    for (const event of events) {
      this.assertEventOwner(event);
      if (event.sequenceNumber <= lastSeq) ordered = false;
      lastSeq = event.sequenceNumber;
    }
    const usedBatchHydration = ordered && candidate.tryBatchHydration(events);
    if (!usedBatchHydration) {
      // 保守上界超限不代表权威 projection 一定超限；重新从空候选走原逐事件原子
      // admission，保留 16MiB fail-closed 与“拒绝单个 oversize 后继续终态”的旧语义。
      if (ordered) candidate = newCandidate();
      const history = ordered ? events : events.toSorted((a, b) => a.sequenceNumber - b.sequenceNumber);
      for (const event of history) {
        try {
          candidate.ingest(event);
        } catch (error) {
          if (!(error instanceof ProjectionPayloadTooLargeError)) throw error;
          if (!options.onPayloadTooLarge) throw error;
          options.onPayloadTooLarge(error);
        }
      }
    }

    // onPayloadTooLarge 是外部回调，回入时可能已经提交新事件或销毁了 owner。
    this.ensureActive();
    if (previous !== this.getSnapshot()) throw new Error("Conversation changed during hydration");
    // 同进程订阅 hydration 不能抹掉 durable admission 的启动窗口；新 publisher 冷启动仍为空。
    const pendingCommands = previous.pendingCommands.filter((command) => {
      const snapshot = candidate.getSnapshot();
      return (
        !snapshot.queue.items.some((item) => item.sourceCommandId === command.commandId) &&
        !snapshot.rows.window.some(
          (row) => row.kind === "turnHeader" && row.sourceCommandId === command.commandId,
        )
      );
    });
    if (pendingCommands.length) candidate.setPendingCommands(pendingCommands, previous.seq + 1);
    if (previous.runtimeInitialization) {
      // 首帧已对外发布，最终恢复不得让同一 epoch 的 seq/revision 倒退。
      candidate.projection.setRuntimeInitialization(
        previous.runtimeInitialization,
        previous.seq + 1,
        previous.revision + 1,
      );
      candidate.wireSnapshotBytesUpperBound = candidate.getWireSnapshotLogicalBytes();
    } else if (previous.seq > 0 && candidate.seq <= previous.seq) {
      // 精简/合成历史可能更短。同 epoch 复用旧 seq 会让离线端误判已对齐，永远漏掉替换。
      // 复用投影现有的水位推进接口，不改变 pending 事实，也不伪造一次用户操作或 CAS 变更。
      // 候选尚未发布，不能借 pending admission 的非终态限额拒绝已合法使用终态预留区的快照。
      candidate.projection.setPendingCommands(candidate.getSnapshot().pendingCommands, previous.seq + 1);
      candidate.wireSnapshotBytesUpperBound = candidate.getWireSnapshotLogicalBytes();
    }
    if (candidate.wireSnapshotBytesUpperBound > PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxBytes) {
      throw new ProjectionPayloadTooLargeError(candidate.wireSnapshotBytesUpperBound);
    }
    const current = candidate.getSnapshot();
    let revisions: ConversationDelta[] | undefined;
    if (
      previous.runtimeInitialization &&
      previous.rows.window.length === current.rows.window.length &&
      previous.rows.window.every(
        (row, index) =>
          row.rowId === current.rows.window[index]?.rowId &&
          row.kind === current.rows.window[index]?.kind,
      )
    ) {
      // 正常初始化只补控制/摘要，不能用尾窗 snapshot 丢掉用户已分页读出的历史与滚动锚点。
      // 真正改变历史结构（如 compact 修复）仍走既有完整 snapshot 边界。
      const deltas: ConversationDelta[] = [
        { op: "state.updated", patch: statePatchSchema.parse(current) },
      ];
      current.rows.window.forEach((row, index) => {
        // rows.window 的**消费端**类型含 unreadable 占位行（封闭规则 13 的逐行降级）。发送端
        // 自产的快照不可能有它，这里只是把类型窄回 wire 行；真出现了也不能往 wire 上发。
        if (!isWireConversationRow(row)) return;
        if (JSON.stringify(row) !== JSON.stringify(previous.rows.window[index]))
          deltas.push({ op: "row.upserted", row });
      });
      revisions = deltas;
    }

    // 生成修订 patch 也会校验 schema，必须在换掉旧投影之前完成，否则失败时水位和日志分叉。
    this.projection = candidate.projection;
    this.wireSnapshotBytesUpperBound = candidate.wireSnapshotBytesUpperBound;
    if (revisions) {
      this.appendDeltas(current.seq, revisions);
      return;
    }

    // 批量恢复缺少中间 materialization；已发布的历史也不能与候选旧日志拼接。
    // 仅冷启动的逐条路径具备一份从未对外替换过、可从中间续传的完整日志。
    this.log = candidate.log;
    if (usedBatchHydration || previous.seq > 0 || previous.runtimeInitialization) {
      this.log.reset(current.seq);
    }
    for (const subscription of this.subscriptions.values()) {
      // 初订尚未锁定 W，会直接从新基线裁决；否则已对齐的空 resume 也会多挂一次修复。
      if (subscription.bootstrapState !== "ready") continue;
      this.requireSnapshot(subscription);
      // adopt 后旧 projection 上预留的帧不可再 commit；失败 replay 从未触碰该 reservation。
      subscription.inFlight = null;
    }
  }

  /**
   * 冷恢复快路径：只修改尚未发布的 candidate。协议 wire snapshot 固定只含末尾 60 行，
   * 因此 row 更新只累计仍在 tail 的 delta，再给尚未 materialize 的 actions 按行预留
   * 完整 schema 上界；已滑出 tail 的保守增长在触及 payload limit 时通过精确测量消除。
   * 最终只做一次全行 actions 收敛，整体成本随事件/行数线性增长。
   */
  private tryBatchHydration(events: readonly SessionEvent[]): boolean {
    const bytes = hydrateConversationCandidate({
      projection: this.projection,
      events,
      initialBytesUpperBound: this.wireSnapshotBytesUpperBound,
      measureWireSnapshot: (snapshot) => this.measureWireSnapshotBytes(snapshot),
    });
    if (bytes === null) return false;
    this.wireSnapshotBytesUpperBound = bytes;
    return true;
  }

  /**
   * 订阅裁决：base.logEpoch 匹配且 base.seq 在保留窗内 → resume，
   * 否则 snapshot。同 connectionId 重订阅 = 替换旧订阅并清其 flush buffer。
   */
  subscribe(params: ConversationSubscribeParams): ConversationSubscribeResult {
    const result = this.subscribeReserved(params);
    result.reservation?.commit();
    return result;
  }

  /** 生产 gateway 入口：初始帧也必须等 physical batch 全接受才 commit。 */
  subscribeReserved(params: ConversationSubscribeParams): ConversationSubscribeResult {
    this.ensureActive();
    const profile = params.deliveryProfile ?? "replayable";
    const workflowRunDeltas = params.workflowRunDeltas === true;
    const pluginDiscoveryUi = params.pluginDiscoveryUi === true;
    const subscription: Subscription = {
      subscriptionId: `sub-${this.logEpoch}-${this.nextSubscriptionSerial++}`,
      connectionId: params.connectionId,
      profile: DELIVERY_PROFILES[profile],
      workflowRunDeltas,
      pluginDiscoveryUi,
      encodingKey: `${profile}:${workflowRunDeltas}:${pluginDiscoveryUi}`,
      buffer: [],
      resyncRequired: false,
      sentSeq: 0,
      inFlight: null,
      nextLogicalFrameOrdinal: 1,
    };
    return this.bootstrapSubscription(
      subscription,
      (sentAt, previous) => {
        // 不同能力/profile 在同一 seq 上可能缺少流式字段、工作流节点或挂起卡片。
        const sameProjection = previous
          ? previous.encodingKey === subscription.encodingKey
          : !this.getSnapshot().pendingInteractions.some((item) => item.kind === "pluginInstall");
        const base = sameProjection ? params.base : undefined;
        const replay = this.replayFrom(subscription, base);
        const reservation = replay !== null && base?.seq === this.seq
          ? null
          : this.reserveUpdate(subscription, base?.seq ?? 0, replay, "initial", sentAt);
        if (!reservation) subscription.sentSeq = this.seq;
        return {
          ack: this.ackFor(subscription, replay === null ? "snapshot" : "resume"),
          reservation,
          frame: reservation?.frame ?? null,
        };
      },
      // replacement 期间的事件只按新能力编码，回滚不能把新端的 buffer 搬给旧端。
      (old) => this.requireSnapshot(old),
    );
  }

  /** 区间 (sentSeq, currentSeq] 覆盖中途被 profile 过滤的 seq，包括空增量。 */
  protected reserveOnline(subscription: Subscription, sentAt: number): TopicFrameReservation<ConversationTopicFrame> {
    return this.reserveUpdate(
      subscription,
      subscription.sentSeq,
      // 交给 transport 的数组与其他订阅仍在使用的只读窗口分离。
      subscription.resyncRequired ? null : subscription.buffer.slice(),
      "online",
      sentAt,
    );
  }

  /** 旧单测便利面；生产 gateway 必须 reserve 后在 emit-all 成功才 commit。 */
  flush(subscriptionId: string, connectionId?: string): ConversationTopicFrame | null {
    if (!this.hasSubscription(subscriptionId, connectionId)) return null;
    const reservation = this.reserveFlush(subscriptionId);
    if (!reservation || !reservation.commit()) return null;
    return reservation.frame;
  }

  /**
   * 活跃订阅 same-sub 恢复：客户端 base 是唯一恢复起点，不能拿 sentSeq
   * 猜客户端已应用到哪里。新 recovery admission 会作废旧 reservation；迟到 commit
   * 因 inFlight 身份不再匹配而返回 false。
   */
  resyncReserved(
    subscriptionId: string,
    request: ConversationResyncRequest,
  ): ConversationSubscribeResult | null {
    const attempt = this.beginRecovery(subscriptionId);
    if (!attempt) return null;
    const { subscription, sentAt } = attempt;
    const { buffer, resyncRequired, inFlight } = subscription;
    const base = request.forceSnapshot ? null : request.base;
    const replay = this.replayFrom(subscription, base);
    // 恢复从客户端水位重建，不能先提交旧 reservation，也不能在编码前破坏旧 buffer。
    const reservation = this.reserveUpdate(subscription, base?.seq ?? 0, replay, "recovery", sentAt);
    return this.subscribeResult(
      this.ackFor(subscription, replay === null ? "snapshot" : "resume"),
      reservation,
      () => {
        if (this.subscriptions.get(subscriptionId) !== subscription || subscription.inFlight !== reservation) {
          return false;
        }
        // 两个 buffer 都已按同一个订阅编码；恢复期间的新事件必须保留，合并后再裁决上限。
        // repair 期间可能正好淘汰旧基线；必须按回滚后那一笔的水位判窗。
        const merged = resyncRequired || subscription.resyncRequired || !this.canContinue(subscription, inFlight)
          ? null
          : appendConversationSubscriberBuffer(buffer, subscription.buffer, this.subscriberBufferLimits());
        if (merged?.kind === "buffered") subscription.buffer = merged.deltas;
        else this.requireSnapshot(subscription);
        subscription.inFlight = inFlight;
        return true;
      },
    );
  }

  private subscriberBufferLimits(): ConversationSubscriberBufferLimits {
    return {
      maxOps: this.subscriberBufferMaxOps,
      maxBytes: this.subscriberBufferMaxBytes,
      snapshotBytesUpperBound: this.wireSnapshotBytesUpperBound,
    };
  }

  /** 溢出降级（05 §两级背压）：清缓冲、回发 snapshot 帧重对齐。 */
  resync(subscriptionId: string): ConversationTopicFrame | null {
    const reservation = this.resyncReserved(subscriptionId, {
      base: null,
      forceSnapshot: true,
    })?.reservation;
    if (!reservation || !reservation.commit()) return null;
    return reservation.frame;
  }

  private reserveUpdate(
    subscription: Subscription,
    fromSeq: number,
    deltas: ConversationDelta[] | null,
    deliveryKind: TopicFrameDeliveryKind,
    sentAt: number,
  ): TopicFrameReservation<ConversationTopicFrame> {
    const frame: ConversationTopicFrame = {
      topic: this.topic,
      subscriptionId: subscription.subscriptionId,
      sentAt,
      fromSeq: deltas === null ? 0 : fromSeq,
      toSeq: this.seq,
      payload: deltas === null
        ? { kind: "snapshot", snapshot: this.getWireSnapshotForSubscription(subscription) }
        : { kind: "deltas", deltas },
    };
    // 快照锁定 W 就应接收 (W, N]；若等 commit 才开缓冲，慢连接在持续写入时将永远重发快照。
    // 新 buffer 再次越界产生的新 resyncRequired 也绝不能被上一笔 commit 复位。
    const reservation = this.reserveFrame(subscription, frame, deliveryKind);
    subscription.buffer = [];
    subscription.resyncRequired = false;
    return reservation;
  }

  private subscribeResult(
    ack: SubscribeAck,
    reservation: TopicFrameReservation<ConversationTopicFrame> | null,
    rollback: () => boolean,
  ): ConversationSubscribeResult {
    // 读取结果不代表 transport 接管；只有显式 commit 能关闭本地入队事务。
    return { ack, reservation, rollback, frame: reservation?.frame ?? null };
  }

  private ackFor(subscription: Subscription, mode: SubscribeAck["mode"]): SubscribeAck {
    return {
      subscriptionId: subscription.subscriptionId,
      mode,
      logEpoch: this.logEpoch,
    };
  }
}

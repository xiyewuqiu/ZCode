import type { SessionLifecycleSnapshot } from "@zcode/shared";
import { SESSION_RESIDENT_OWNER_UNAVAILABLE_FAULT } from "@zcode/shared/session-resident";
/* eslint-disable max-lines -- projection/base/recovery/optimistic 必须共享一个原子 store 状态机，拆分会重新引入跨对象竞态。 */
// Per-session projection store（只读 projection store）。
// 唯一写入方是订阅推送；UI 只读。客户端遵守三条规则：
//   1. snapshot → 整体替换，绝不 merge；
//   2. delta 帧仅在区间衔接（frame.fromSeq === snapshot.seq）时 apply，断档不猜、不缓存补偿；
//   3. base 与状态同生共死——断档时状态未被污染，携当前水位重订阅，由服务端裁决 resume/snapshot。
// 除 optimistic overlay（pending 命令展示）外，本 store 不产生任何 conversation 事实。
import {
  applyConversationDeltas,
  applyConversationDeltasBatched,
  isDeterministicContentFault,
  parseConversationTopic,
  PROTOCOL_V4_LIMITS,
  type ConversationDelta,
  SUBSCRIPTION_CONTENT_REJECTED,
  type ConversationRow,
  type ConversationRowsPartition,
  type ConversationSnapshot,
  type ConversationOpenTiming,
  type ConversationTopicFrame,
  type SessionModelTransition,
  type ToolCallRow,
  type TopicFrameDeliveryKind,
} from "@zcode/shared/zcode-protocol-v4";
import { logger } from "@/logger.js";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import type { ConversationTurnNavigatorHydrationResult } from "@/v4/conversationTurnNavigatorHelpers.js";
import type { ConversationTransport } from "@/v4/transport.js";
import { ConversationRowPool } from "@/v4/conversationRowSharing.js";
import { uiMemoryDiagnosticsRegistry } from "@/lib/memoryDiagnostics.js";

/**
 * runtime 换代打断 subscribe 后的退避节奏。
 *
 * CUA Helper 冷启动就绪会 recycleUntilStable → disposeWorkspace 回收 agent
 * runtime，在途 subscribe 被 rejectAll 打断。若把这次瞬态失败定格成 status="error"，
 * 懒启动的 agent 在 dispose 后可能无人拉起，onRuntimeRestart 就不会到达，面板只能靠用户
 * 手点「重新连接」。subscribeConversationV4 走 start-if-needed，重订阅自身会拉起 runtime，
 * 所以这里按 sessionsIndexStore 的既定模式做有界退避。
 */
const RUNTIME_RECYCLE_RETRY_DELAYS_MS = [250, 1_000, 3_000] as const;

/**
 * 「完整问题目录」补拉历史时的页数上限。
 *
 * 原实现是无条件 `while (true)` 拉到底：1000 轮会话按每页 200 行算会有几十页、
 * 上万行全部驻留 renderer 内存，而问题目录只需要能定位到每一轮。
 *
 * 25 页 = 5000 行，按每轮约 20 行算覆盖 250 轮；超出部分用户滚到顶部时
 * 由 `loadOlder` 按需继续补，不会丢内容。
 */
const LOAD_ALL_OLDER_MAX_PAGES = 25;

/**
 * runtime 反复回收、退避重连额度耗尽时写入 `lastError` 的终态 code（`fault.subscription.*` 词表）。
 *
 * Bug 原因：这里原来直接存中文句子「ZCode agent runtime 已被回收，重连未成功」，会话错误面板和
 * 子代理输出区都原样显示，英文等界面也看到中文；遥测按 code 聚合时还只能归到
 * `fault.subscribe.unknown`。现在 store 只存 code，文案在显示层用下面的 formatConversationSubscriptionError 按当前 locale 翻译。
 */
export const SUBSCRIPTION_RUNTIME_RECYCLED = "fault.subscription.runtimeRecycledReconnectFailed";

/**
 * 把订阅终态 `lastError` 转成给用户看的文字。认得的 code 翻译成当前语言；
 * 其余（底层错误原文、其它 fault code）保持原样，便于反馈和排查时对上日志。
 */
export function formatConversationSubscriptionError(
  intl: Pick<IntlInstance, "formatMessage">,
  lastError: string,
): string {
  if (lastError === SUBSCRIPTION_RUNTIME_RECYCLED) {
    return intl.formatMessage({ id: "chat.error.runtimeRecycledReconnectFailed" });
  }
  return lastError;
}

/**
 * accepted ACK 后等待权威输入投影的宽限期。
 *
 * Core admission 的 ACK 不等待 TurnStarted/QueueItem/userInput 投影；正常情况下这两条
 * 路径只相差一个 renderer/network round-trip。把窗口设为 2s 可以覆盖正常 desktop/mobile
 * 延迟，又能尽快从“CLI 继续工作、订阅完全静默”的半开通道自愈。超时只恢复订阅，不重放命令。
 */
export const ACCEPTED_INPUT_PROJECTION_GRACE_MS = 2_000;
const ACCEPTED_INPUT_COMMAND_TYPES = new Set(["sendText", "editUserQuery"]);

export function requiresAcceptedInputProjection(type: string): boolean {
  return ACCEPTED_INPUT_COMMAND_TYPES.has(type);
}

/** recovery flight 的起因。只由调用点显式给出，不从状态反推，否则日志会把两种原因混成一个。 */
type RecoveryReason =
  | "staleAuthority"
  | "deltasWithoutBase"
  | "applyGap"
  | "contentFault"
  | "assemblyFault"
  | "snapshotInvalid"
  | "acceptedInputSilent";

interface RecoveryFlight {
  subscriptionId: string;
  /** null 即 ACK 尚未到达；只暂存对应的一份逻辑帧，不缓存在线增量。 */
  ackMode: "snapshot" | "resume" | null;
  earlyFrame: ConversationTopicFrame | null;
  onlineSnapshotSeen: boolean;
  upgradePending: boolean;
  forceSnapshot: boolean;
  postRecoveryGapPending: boolean;
  /** 请求前已知的缺口必须补足，在途新到的水位可交给后继请求。 */
  requestedWatermark: number | null;
  onlineWatermark: number | null;
  frameDeadline: ReturnType<typeof setTimeout> | null;
  contentFault: boolean;
}

function monotonicNow(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function roundedDuration(startedAt: number, endedAt: number): number {
  return Math.max(0, Math.round(endedAt - startedAt));
}

/**
 * 是否为 runtime 换代/回收导致的瞬态 subscribe 失败。
 *
 * 已知文案都来自同一次回收：transport 关闭时 ZCodeProtocolClient.rejectAll 打断在途请求
 * （transport closed），复用已回收 client 时 assertNotDisposed 早退（client disposed），
 * 以及 runtime 尚未重新拉起时的 fail-fast（runtime is not running）。
 */
function isRuntimeRecycleError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    // 冷订阅可能亲自拉起新 runtime；restart 令在途 ACK 失效后仍须有界重订，不能停在 error。
    message.includes("fault.subscription.runtimeRestarted") ||
    message.includes("ZCode agent transport closed") ||
    message.includes("ZCode Protocol client disposed") ||
    message.includes("ZCode Protocol client is disposed") ||
    message.includes("ZCode Agent runtime is not running")
  );
}

function acceptedInputProjectionId(
  row: ConversationSnapshot["rows"]["window"][number],
): string | undefined {
  if (
    (row.kind === "userInput" && row.origin === "realUser") ||
    (row.kind === "timelineMarker" && row.marker.type === "compact") ||
    (row.kind === "turnHeader" && (row.state === "failed" || row.state === "completedInterrupted"))
  ) {
    return row.sourceCommandId;
  }
  return undefined;
}

function hasAcceptedInputProjection(
  snapshot: ConversationSnapshot | null,
  commandId: string,
): boolean {
  if (!snapshot) return false;
  if (snapshot.queue.items.some((item) => item.sourceCommandId === commandId)) return true;
  return snapshot.rows.window.some((row) => acceptedInputProjectionId(row) === commandId);
}

export type ConversationStoreStatus =
  // subscribe 在途（首连或断档重订阅）。
  | "connecting"
  // 已订阅且帧连续。
  | "live"
  // subscribe 失败，等待 retry()。
  | "error"
  // 已释放（SessionDataLayer 退订后），不再接受任何操作。
  | "closed";

/** optimistic overlay 条目：命令已上行、服务端尚未在投影中确认。 */
export interface OptimisticCommand {
  commandId: string;
  type: string;
  issuedAt: number;
}

export interface ConversationStoreState {
  status: ConversationStoreStatus;
  lifecycle?: SessionLifecycleSnapshot;
  projectionReady?: boolean;
  snapshot: ConversationSnapshot | null;
  subscriptionId: string | null;
  lastError: string | null;
  /** 首次 conversation subscribe 的低频 Host/CLI timing；不进入 snapshot 事实。 */
  openTiming?: ConversationOpenTiming;
  /** Renderer 首帧 timing；与 snapshot 一起通知，避免 UI 读取到半更新的诊断状态。 */
  rendererTiming?: SessionOpenRendererTiming;
  optimisticCommands: readonly OptimisticCommand[];
  /** 编辑重发期间仅供显示的旧 rows；不参与权威 snapshot、命令或恢复裁决。 */
  editPresentation: {
    commandId: string;
    logEpoch: string;
    rows: ConversationSnapshot["rows"];
    errorAt: number | null;
  } | null;
  /** loadOlder 在途标记（自动预取防重入）。 */
  loadingOlder: boolean;
  /** CLI 完整有效 projection 返回的终态计划目录。 */
  sessionPlans: readonly ToolCallRow[];
  /** 只用于触发计划目录只读 query，不属于 conversation 协议事实。 */
  planDirectoryRevision: number;
  plansLoading: boolean;
  /**
   * 问题导航目录（turn navigator）的失效代际。
   * not-enough-queries 终态过去只以 logEpoch 判定有效，但
   * "是否已有 ≥2 条可导航 query"是随增量变化的派生条件，logEpoch 表示日志代际而非
   * 内容静止。real-user query 增删（row.appended/row.upserted 命中 realUser userInput，
   * 或 row.removed 截断分支）与 snapshot 整体替换时递增此 revision，使终态缓存失效。
   */
  turnNavigatorDirectoryRevision: number;
}

interface ConnectOptions {
  forceSnapshot?: boolean;
  retryInitialization?: string;
  initialOverflowRetry?: boolean;
  rendererPrepareStartedAt?: number;
  /** 显式重连/接管时清掉旧 owner lifecycle，允许新实例从 revision=0 重新建立状态。 */
  resetLifecycle?: boolean;
}

export interface SessionOpenRendererTiming {
  rendererPrepareMs?: number;
  initialFrameTransportMs?: number;
  rendererSnapshotApplyMs?: number;
  snapshotAppliedAt?: number;
}

const INITIAL_STATE: ConversationStoreState = {
  status: "connecting",
  snapshot: null,
  subscriptionId: null,
  lastError: null,
  rendererTiming: undefined,
  optimisticCommands: [],
  editPresentation: null,
  loadingOlder: false,
  sessionPlans: [],
  planDirectoryRevision: 0,
  plansLoading: false,
  turnNavigatorDirectoryRevision: 0,
};

const TERMINAL_PLAN_STATUSES: ReadonlySet<ToolCallRow["status"]> = new Set([
  "success",
  "error",
  "cancelled",
]);

function shouldInvalidatePlanDirectory(frame: ConversationTopicFrame): boolean {
  if (frame.payload.kind === "snapshot") return true;
  return frame.payload.deltas.some((delta) => {
    if (delta.op === "row.removed") return true;
    if (delta.op !== "row.appended" && delta.op !== "row.upserted") return false;
    const row = delta.row;
    return (
      row.kind === "toolCall" &&
      row.toolName === "ExitPlanMode" &&
      TERMINAL_PLAN_STATUSES.has(row.status)
    );
  });
}

/**
 * 问题导航目录是否需要失效。
 * not-enough-queries 终态曾只以 logEpoch 判定，导致同一 epoch
 * 内追加 real-user query 后永久命中缓存。判定条件：
 * - snapshot 整体替换 → true（全新状态，终态作废）；
 * - row.removed → true（rewind/分支裁剪改变可导航 query 集合）；
 * - row.appended/row.upserted 命中 realUser userInput → true（新增/变更用户问题）；
 * - 其余 delta（assistant text、tool、reasoning 流式）→ false，不触发重探测。
 */
function shouldInvalidateTurnNavigatorDirectory(frame: ConversationTopicFrame): boolean {
  if (frame.payload.kind === "snapshot") return true;
  return frame.payload.deltas.some((delta) => {
    if (delta.op === "row.removed") return true;
    if (delta.op !== "row.appended" && delta.op !== "row.upserted") return false;
    const row = delta.row;
    return row.kind === "userInput" && row.origin === "realUser";
  });
}

function logSubagentProjectionTransition(
  topic: string,
  previous: ConversationSnapshot | null,
  next: ConversationSnapshot,
  delivery: "snapshot" | "deltas",
): void {
  const previousIds = previous?.subagents?.running.map((item) => item.childSessionId) ?? [];
  const nextIds = next.subagents?.running.map((item) => item.childSessionId) ?? [];
  if (
    previousIds.length === nextIds.length &&
    previousIds.every((childSessionId, index) => childSessionId === nextIds[index])
  ) {
    return;
  }
  // 交互 bug 的根因位于订阅快照交接，不在 React DOM；仅在 Agent 运行集变化时
  // 记录轻量身份与水位，使本地复现能区分合法终态和迟到快照覆盖。
  logger.info("[v4-store] running subagent projection changed", {
    delivery,
    nextBackgroundWorkIds: next.backgroundWorks
      .filter((work) => work.kind === "subagent" && work.status === "running")
      .map((work) => work.childSessionId ?? work.workId),
    nextIds,
    nextSeq: next.seq,
    previousIds,
    previousSeq: previous?.seq ?? null,
    topic,
  });
}

/**
 * 还有更早历史可拉 ⇔ 窗口首行不是全序首行（firstRowId 判定）。
 * 纯函数供 store/组件共用；快照缺失/空窗口/未知 firstRowId 一律 false。
 */
export function hasOlderRows(snapshot: ConversationSnapshot | null): boolean {
  if (!snapshot) return false;
  const first = snapshot.rows.window[0];
  if (!first || snapshot.rows.firstRowId === null) return false;
  return first.rowId > snapshot.rows.firstRowId;
}

/**
 * 冷快照尾窗是否从一个 turn 的中间截断。turnHeader 是完整 turn 的权威起点；首行允许是
 * lightBoundary，因此不能只判断首行 kind，必须检查首个 turn 在当前窗口里是否已有 header。
 */
export function shouldAutoLoadIncompleteLeadingTurn(
  snapshot: ConversationSnapshot | null,
  loadingOlder: boolean,
): boolean {
  if (loadingOlder || !hasOlderRows(snapshot) || !snapshot) return false;
  const leadingTurnId = snapshot.rows.window[0]?.turnId;
  if (!leadingTurnId) return false;
  return !snapshot.rows.window.some(
    (row) => row.turnId === leadingTurnId && row.kind === "turnHeader",
  );
}

/**
 * rows/range 结果并入本地窗口（合并规范）：按 rowId 键控、只收
 * 窗口首行之前的行、去重后前插；顺序键 = rowId 升序（全序保证）。
 * 返回 null 表示无可并入行（窗口无变化，调用方不换引用）。
 */
export function mergeOlderRows(
  window: readonly ConversationRow[],
  fetched: readonly ConversationRow[],
): ConversationRow[] | null {
  const older = orderedOlderPage(fetched, window[0]?.rowId ?? Number.POSITIVE_INFINITY);
  return older.length ? [...older, ...window] : null;
}

/** 协议页已经升序且不含游标，正常路径只借用原数组；重叠/重复行不能把游标推回去。 */
function orderedOlderPage(
  rows: readonly ConversationRow[],
  beforeRowId: number,
): readonly ConversationRow[] {
  let previous = -1;
  for (const row of rows) {
    if (!Number.isSafeInteger(row.rowId) || row.rowId <= previous || row.rowId >= beforeRowId) {
      const unique = new Map<number, ConversationRow>();
      for (const item of rows) {
        if (Number.isSafeInteger(item.rowId) && item.rowId >= 0 && item.rowId < beforeRowId) {
          unique.set(item.rowId, item);
        }
      }
      return [...unique.values()].sort((left, right) => left.rowId - right.rowId);
    }
    previous = row.rowId;
  }
  return rows;
}

type HistoryPages = (readonly ConversationRow[])[];

/**
 * rows.window 的「冻结历史 + 尾轮」分区缓存（类型见 ConversationRowsPartition，
 * spec：docs/ui/chat-virtual-scroll.md「每帧派生成本」）。
 *
 * 为什么需要它：流式帧只改最后一轮，但 rows 每帧都是新数组，消费方只能逐行比较才知道历史没变，
 * 每帧成本随历史长度线性增长。分区让历史段在只改尾轮的帧之间保持同一个数组引用，
 * 消费方按引用缓存历史派生，每帧只算尾轮。
 *
 * 分区是 rows 的纯派生缓存，以 window 数组身份为键：读取方拿到的永远是与当前 rows 对应的分区，
 * 不是第二份消息状态。
 */
const EMPTY_ROWS_PARTITION: ConversationRowsPartition = { history: [], tail: [] };
const rowsPartitions = new WeakMap<readonly ConversationRow[], ConversationRowsPartition>();

export function getConversationRowsPartition(
  rows: readonly ConversationRow[],
): ConversationRowsPartition {
  let partition = rowsPartitions.get(rows);
  if (!partition) {
    partition = splitConversationRows(rows);
    rowsPartitions.set(rows, partition);
  }
  return partition;
}

/**
 * 按行扫描的派生在分区上的通用缓存（spec：docs/ui/chat-virtual-scroll.md「每帧派生成本」）。
 *
 * 为什么需要它：按行扫描的派生要做到流式帧常数开销，都要把历史段结果按 history 数组引用缓存、
 * 每帧只算尾段，再由消费方合并两段。这里只收拢“按行数组缓存”的 get/compute/set 样板；
 * 合并方式（求或、取最新、排序二分、建索引）各不相同，留在各自的消费方。
 * 它只用于去重，不能阻止新增的派生直接遍历整窗而退回 O(N)。
 *
 * `fn` 必须只依赖传入的行（协议行不可变），结果按数组引用缓存：history 在流式帧之间引用不变，
 * 因此只在历史变化时重算；同一帧内多次读取同一个尾段也只算一次。WeakMap 不延长数组寿命。
 */
export function memoizeByRows<T>(
  fn: (rows: readonly ConversationRow[]) => T,
): (rows: readonly ConversationRow[]) => T {
  const results = new WeakMap<readonly ConversationRow[], T>();
  return (rows) => {
    if (!results.has(rows)) results.set(rows, fn(rows));
    return results.get(rows) as T;
  };
}

/**
 * 应用 delta 帧后调用。帧只改尾轮时沿用上一份 history 数组，成本 O(delta + 尾轮)；
 * 其余情况（新轮开始、旧行更新、rewind 到历史）不登记，由首次读取时整窗重建。
 * 判定依赖 window 按 rowId 升序：rowId ≥ 尾轮首行即在尾轮内。
 */
export function advanceConversationRowsPartition(
  previousRows: readonly ConversationRow[],
  nextRows: readonly ConversationRow[],
  deltas: readonly ConversationDelta[],
): void {
  if (nextRows === previousRows) return;
  const previous = rowsPartitions.get(previousRows);
  const tailStartRowId = previous?.tail[0]?.rowId;
  if (!previous || tailStartRowId === undefined) return;
  // 这里刻意保留线性 some()：实测把 tail 预建成 Set 反而更慢。
  // 建表要 O(M) 遍历整个尾段，而 some() 在命中时提前返回——正常帧的目标行几乎都在尾段前部，
  // 实测量级是 tail=800 / 60 deltas 时 Set 方案只有 0.7x（更慢）。
  const isTailTurn = (turnId: string) => previous.tail.some((row) => row.turnId === turnId);
  for (const delta of deltas) {
    switch (delta.op) {
      case "row.appended":
        if (!isTailTurn(delta.row.turnId)) return;
        break;
      case "row.upserted":
        // rowId 比较比 turnId 查找更廉价，先做边界判断可以短路掉大部分历史行 upsert。
        if (delta.row.rowId < tailStartRowId || !isTailTurn(delta.row.turnId)) return;
        break;
      case "row.delta":
        if (delta.rowId < tailStartRowId) return;
        break;
      case "row.removed":
        if (delta.fromRowId <= tailStartRowId) return;
        break;
      default:
        // state / pluginUi / workflowRun delta 不改 rows。
        break;
    }
  }
  rowsPartitions.set(nextRows, {
    history: previous.history,
    tail: nextRows.slice(previous.history.length),
  });
}

/**
 * 尾轮起点 = 最后一行所在轮的首行。若尾段内某一轮在更早位置也出现过，起点前移到那里，
 * 直到两段轮次不相交；按轮分组的派生因此可以分段计算再拼接。O(N)，只在历史变化时执行。
 */
function splitConversationRows(rows: readonly ConversationRow[]): ConversationRowsPartition {
  const last = rows.at(-1);
  if (!last) return EMPTY_ROWS_PARTITION;
  const firstIndexByTurnId = new Map<string, number>();
  rows.forEach((row, index) => {
    if (!firstIndexByTurnId.has(row.turnId)) firstIndexByTurnId.set(row.turnId, index);
  });
  let start = firstIndexByTurnId.get(last.turnId)!;
  let checkedFrom = rows.length;
  while (start < checkedFrom) {
    let nextStart = start;
    for (let index = start; index < checkedFrom; index += 1) {
      nextStart = Math.min(nextStart, firstIndexByTurnId.get(rows[index]!.turnId)!);
    }
    checkedFrom = start;
    start = nextStart;
  }
  return { history: rows.slice(0, start), tail: rows.slice(start) };
}

/**
 * 外部 store（useSyncExternalStore 兼容：subscribe + getState 返回稳定引用）。
 * 生命周期由 SessionDataLayer 管（引用计数 + keep-warm），组件不直接 new。
 */
// 内存诊断计数器：统计存活 store 数与其 rows.window 行数之和，
// 用于观察窗口数据的内存增长。构造时加入、close() 时移除。
const liveProjectionStores = new Set<ConversationProjectionStore>();
uiMemoryDiagnosticsRegistry.register("projection", () => {
  let rows = 0;
  for (const store of liveProjectionStores) {
    rows += store.countProjectionRows();
  }
  return { stores: liveProjectionStores.size, rows };
});

export class ConversationProjectionStore {
  private state: ConversationStoreState = INITIAL_STATE;
  private readonly listeners = new Set<() => void>();
  private readonly modelTransitionListeners = new Set<
    (transition: SessionModelTransition) => void
  >();
  /** live-only 增量（插件资源通知）的旁路监听；只在 delta 帧应用后触发，快照帧不触发。 */
  private readonly liveDeltaListeners = new Set<(deltas: readonly ConversationDelta[]) => void>();
  private observedModelTransitionEventId: string | null = null;
  // 订阅代际：并发 connect 只认最新一代，过期结果立即退订防服务端悬挂。
  private generation = 0;
  // 旧代 Promise 可能迟迟不返回，不能用所有代的在途计数挡住新 runtime 的 available。
  private connectingGeneration: number | null = null;
  /**
   * subscribe ACK mode 持久到该代首个 logical frame；不能只依赖同步 activate 栈，
   * 因为 notification 可在 ACK Promise resolve 后异步到达。
   */
  private awaitingInitial: "snapshot" | "resume" | null = null;
  /** 只有 fresh subscribe 的 ACK 能绑定代际。保留在屏幕上的旧 snapshot 本身不是 base。 */
  private activeSubscription: { logEpoch: string } | null = null;
  private get subscriptionHasAppliedBase(): boolean {
    return this.state.projectionReady === true && this.activeSubscription !== null &&
      this.state.snapshot?.logEpoch === this.activeSubscription.logEpoch;
  }

  /** 只暴露轻量身份，不持有 store 或历史。相同 subId / epoch 的重新挂接也产生新引用。 */
  get projectionOwner(): object | null {
    return !this.closed && this.state.status === "live" && this.subscriptionHasAppliedBase
      ? this.activeSubscription : null;
  }
  // 同 epoch、同首行也会重物化；用读取身份阻止旧结果和旧 finally 覆盖新请求。
  private historyRead: {
    pages: HistoryPages;
    pending: Promise<ConversationTurnNavigatorHydrationResult>;
  } | null = null;
  private recovery: RecoveryFlight | null = null;
  private readonly offSessionLifecycle: (() => void) | undefined;
  private readonly offAssemblyFault: () => void;
  private readonly offRuntimeRestart: (() => void) | null = null;
  private readonly offRuntimeLifecycle: (() => void) | null = null;
  private runtimeRecycleRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private runtimeRecycleRetryAttempt = 0;
  private sessionOpenRendererTiming: SessionOpenRendererTiming = {};
  private initialSubscribeAckAt: number | null = null;
  private planQueryInFlight: { revision: number; pending: Promise<void> } | null = null;
  /** accepted input 的 projection confirmation watchdog；不承载命令，也不生成本地事实。 */
  private readonly acceptedInputProjectionTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // hydrated/not-enough-queries 终态缓存。过去仅以
  // logEpoch 判定有效，同一 epoch 内追加 real-user query 后仍永久命中。现追加
  // directoryRevision——real-user query 增删会递增该 revision，使终态失效重探测。
  private turnNavigatorHydrationTerminal:
    | (Extract<
        ConversationTurnNavigatorHydrationResult,
        { status: "hydrated" | "not-enough-queries" }
      > & { directoryRevision: number })
    | null = null;
  private closed = false;

  constructor(
    readonly topic: string,
    private readonly transport: ConversationTransport,
    // 行结构共享池（docs/performance/conversation-row-structural-sharing.md）；
    // SessionDataLayer 注入跨 store 共享的池，独立构造时退化为 store 内共享。
    private readonly rowPool: ConversationRowPool = new ConversationRowPool(),
  ) {
    liveProjectionStores.add(this);
    this.offSessionLifecycle = transport.onSessionLifecycle?.((snapshot) =>
      this.handleSessionLifecycle(snapshot),
    );
    this.offAssemblyFault = transport.onAssemblyFault((fault) => {
      if (fault.topic === this.topic) {
        this.handleAssemblyFault(fault.subscriptionId, fault.deliveryKind, fault.reasonCode);
      }
    });
    // runtime 换代（CLI 进程换代）按 sessionsIndexStore 的约定优先走 lifecycle：dispose
    // 当场只有 unavailable 可观测，onRuntimeRestart 要等新进程 spawn——懒启动下可能永不到达。
    if (transport.onRuntimeLifecycle) {
      this.offRuntimeLifecycle = transport.onRuntimeLifecycle((state) => {
        if (state === "available") this.handleRuntimeAvailable();
        else this.handleRuntimeUnavailable();
      });
      // proxy handoff 不是 runtime 换代，只有 restart 通道携带该语义——
      // ReplaceableConversationTransport.replace() 只广播 runtimeRestartListeners，不发任何
      // lifecycle 事件。若这里因"二选一"完全放弃 restart 通道，远程 workspace 的 proxy 换代
      // 就无人接收：replace() 已 best-effort 退订旧 proxy 的订阅，store 却停在 live + 旧
      // subscriptionId，帧流静默中断且不自愈。
      // 只认 transportReplaced 即可两不重叠：底层 runtime restart 经 bindRuntimeRestartListener
      // 转发时调的是 listener()（reason 为 undefined），已由 lifecycle 的 available 接管。
      this.offRuntimeRestart = transport.onRuntimeRestart((reason) => {
        if (reason !== "transportReplaced") return;
        this.handleRuntimeRestart(reason);
      });
    } else {
      this.offRuntimeRestart = transport.onRuntimeRestart((reason) =>
        this.handleRuntimeRestart(reason),
      );
    }
  }

  getState(): ConversationStoreState {
    return this.state;
  }

  getSessionOpenRendererTiming(): SessionOpenRendererTiming {
    return { ...this.sessionOpenRendererTiming };
  }

  subscribe(listener: () => void): () => void {
    if (this.closed) return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * 订阅每一帧应用后的增量列表。用途是 live-only 的 `pluginUi.*` 增量（它们不改行、不进快照），
   * 常规行状态仍以 subscribe + getState 为准。
   */
  onLiveDeltas(listener: (deltas: readonly ConversationDelta[]) => void): () => void {
    if (this.closed) return () => {};
    this.liveDeltaListeners.add(listener);
    return () => this.liveDeltaListeners.delete(listener);
  }

  onOnlineModelTransition(listener: (transition: SessionModelTransition) => void): () => void {
    if (this.closed) return () => {};
    this.modelTransitionListeners.add(listener);
    return () => this.modelTransitionListeners.delete(listener);
  }

  /** 同一 transport 上的重挂也会换代，供 SessionDataLayer 在只读查询返回时复核。 */
  get subscriptionGeneration(): number {
    return this.generation;
  }

  private setState(patch: Partial<ConversationStoreState>, changedRows?: readonly ConversationRow[]): void {
    const next = { ...this.state, ...patch };
    // 旧请求不能占住新代的单飞槽；RPC 不可取消，撤销写回权与 loading 同步发布。
    if (patch.projectionReady === false || patch.loadingOlder === false) {
      if (this.historyRead) this.historyRead.pages.length = 0;
      this.historyRead = null;
      next.loadingOlder = false;
    }
    if (patch.projectionReady === false || (patch.projectionReady === true && patch.snapshot)) {
      this.planQueryInFlight = null;
      next.plansLoading = false;
    }
    if (patch.subscriptionId === null || next.status === "error" || next.status === "closed") {
      // 撤销的是旧视图的展示和观察权，不是 CLI 的 admission，也不结算持久恢复线索。
      for (const timer of this.acceptedInputProjectionTimers.values()) clearTimeout(timer);
      this.acceptedInputProjectionTimers.clear();
      next.optimisticCommands = INITIAL_STATE.optimisticCommands;
      next.editPresentation = null;
    } else if (patch.snapshot && next.projectionReady && next.optimisticCommands.length) {
      // 权威行、队列与 overlay 必须在一次通知中交接。分页补回的旧行也可能是唯一锚点。
      next.optimisticCommands = this.reconcileOptimistic(patch.snapshot, next.optimisticCommands, changedRows);
    }
    const edit = next.editPresentation;
    const editFailed =
      edit &&
      next.snapshot?.control.lastError !== null &&
      next.snapshot?.control.lastError !== undefined &&
      next.snapshot.control.lastError.at !== edit.errorAt;
    if (editFailed) {
      next.optimisticCommands = next.optimisticCommands.filter(
        (command) => command.commandId !== edit.commandId,
      );
      this.clearAcceptedInputProjectionWatch(edit.commandId);
    }
    // 同次发布中 reconcileOptimistic 已检查最终可见行，编辑等待只跟随原 overlay。
    if (edit && (next.snapshot?.logEpoch !== edit.logEpoch ||
        !next.optimisticCommands.some((command) => command.commandId === edit.commandId))) {
      // Bug 根因：branch cut 和 replacement 分帧到达时，立即显示截断会先缩再撑。
      // 权威 snapshot 仍即时推进；只在同 commandId 输入或明确失败/换代时交接显示，
      // 并在同一次通知中释放旧 rows，不能靠 ACK 或定时器猜测 replacement 已到达。
      next.editPresentation = null;
    }
    this.state = next;
    for (const listener of this.listeners) listener();
  }

  private resetSubscription(): void {
    this.clearRuntimeRecycleRetry();
    this.discardRecovery();
    this.awaitingInitial = null;
    this.activeSubscription = null;
  }

  private async unsubscribe(subscriptionId: string): Promise<void> {
    try {
      await this.transport.unsubscribe(subscriptionId);
    } catch (error) {
      // 本地 ownership 已撤销；断线 proxy 无法完成 RPC 也不能阻塞接管或产生未处理拒绝。
      logger.lifecycle.warn("v4 conversation store unsubscribe failed", {
        errorMessage: error instanceof Error ? error.message : String(error),
        event: "v4.conversation.store.close.unsubscribe_failed",
        module: "ui.v4.conversation_projection_store",
        status: "failed",
        subscriptionId,
        topic: this.topic,
      });
    }
  }

  private handleSessionLifecycle(snapshot: SessionLifecycleSnapshot, queried = false): void {
    if (this.closed || snapshot.sessionId !== parseConversationTopic(this.topic)) return;
    const previous = this.state.lifecycle;
    // 别的视图拉起了执行者，不代表当前只读 attachment 已重新挂接。显式重挂会先清空 lifecycle。
    if (this.unavailableOwner || (previous && snapshot.revision <= previous.revision)) return;
    if (snapshot.state === "stopping" || snapshot.state === "faulted") {
      const { subscriptionId } = this.state;
      this.generation += 1;
      this.resetSubscription();
      // stopping 已由 transport 先撤掉 publisher；直接 faulted 时仍需释放活跃订阅。
      if (subscriptionId && snapshot.state === "faulted") void this.unsubscribe(subscriptionId);
      this.setState({
        lifecycle: snapshot,
        subscriptionId: null,
        editPresentation: null,
        projectionReady: false,
        status: snapshot.state === "faulted" ? "error" : "connecting",
        lastError: snapshot.lastError?.message ?? null,
      });
      return;
    }
    this.setState({ lifecycle: snapshot });
    if (snapshot.state === "unloaded" && snapshot.lastError) {
      this.setState({ status: "error", lastError: snapshot.lastError.message });
      return;
    }
    if (
      !queried &&
      (snapshot.state === "starting" || snapshot.state === "ready") &&
      !this.state.subscriptionId &&
      this.connectingGeneration !== this.generation
    ) {
      void this.connect({ forceSnapshot: true });
    }
  }

  private get unavailableOwner(): SessionLifecycleSnapshot | undefined {
    const { lifecycle } = this.state;
    return lifecycle?.state === "faulted" &&
      lifecycle.lastError?.code === SESSION_RESIDENT_OWNER_UNAVAILABLE_FAULT
      ? lifecycle
      : undefined;
  }

  connect(options: ConnectOptions = {}): Promise<void> {
    return this.startConnection(options);
  }

  private async startConnection(options: ConnectOptions, transportReset = false): Promise<void> {
    if (this.closed) return;
    const previousSubscriptionId = transportReset ? null : this.state.subscriptionId;
    const unavailable = this.unavailableOwner;
    // 普通自动重连不能替用户重新申请执行归属。
    if (unavailable && !options.resetLifecycle) return;
    // 先取已应用的水位再一次性撤销旧代，避免换代理时发布 subId=null 却 ready 的中间态。
    // 在途请求只持水位，不让长期未返回的旧 Promise 额外钉住历史窗口。
    const base = !options.forceSnapshot && !options.resetLifecycle && this.subscriptionHasAppliedBase && this.state.snapshot
      ? { logEpoch: this.state.snapshot.logEpoch, seq: this.state.snapshot.seq }
      : undefined;
    const generation = ++this.generation;
    this.connectingGeneration = generation;
    this.resetSubscription();
    // 先封旧 ownership，再开始异步查询。旧 proxy 的退订不能阻塞新连接。
    if (previousSubscriptionId) void this.unsubscribe(previousSubscriptionId);
    const connectStartedAt = options.rendererPrepareStartedAt ?? monotonicNow();
    const subscribeStartedAt = monotonicNow();
    logger.lifecycle.info("v4 conversation store connect started", {
      event: "v4.conversation.store.connect.started",
      generation,
      hasBase: Boolean(base),
      module: "ui.v4.conversation_projection_store",
      status: "started",
      topic: this.topic,
    });
    this.sessionOpenRendererTiming = {
      rendererPrepareMs: roundedDuration(connectStartedAt, subscribeStartedAt),
    };
    this.initialSubscribeAckAt = null;
    this.setState({
      // 新 owner 的 lifecycle 可从低 revision 开始，不能继续套用旧 owner 的 guard。
      ...(options.resetLifecycle || transportReset ? { lifecycle: undefined, lastError: null } : {}),
      status: "connecting",
      subscriptionId: null,
      projectionReady: false,
      rendererTiming: this.sessionOpenRendererTiming,
    });
    try {
      if (generation !== this.generation || this.closed) return;
      const sessionId = parseConversationTopic(this.topic);
      if (sessionId && this.transport.getSessionLifecycle) {
        const lifecycle = await this.transport.getSessionLifecycle(sessionId);
        if (generation !== this.generation || this.closed) return;
        // 失联缓存只能由下一次成功 acquire 清掉。显式重挂若再次应用这条预查结果，
        // 会在 subscribe 前直接返回。实时通知仍由上面的 generation 校验拦截。
        const staleOwnerFault = options.resetLifecycle && lifecycle?.state === "faulted" &&
          lifecycle.lastError?.code === SESSION_RESIDENT_OWNER_UNAVAILABLE_FAULT;
        if (lifecycle && !staleOwnerFault) this.handleSessionLifecycle(lifecycle, true);
        if (generation !== this.generation || this.closed) return;
        if (this.state.lifecycle?.state === "stopping" || this.state.lifecycle?.state === "faulted")
          return;
      }
      const result = await this.transport.subscribe({
        topic: this.topic,
        base,
        ...(options.retryInitialization
          ? { retryInitialization: options.retryInitialization }
          : {}),
      });
      if (generation !== this.generation || this.closed) {
        // 过期代际：这份订阅已无人消费，立即退订。
        logger.lifecycle.warn("v4 conversation store connect ACK became stale", {
          event: "v4.conversation.store.connect.stale_ack",
          generation,
          currentGeneration: this.generation,
          module: "ui.v4.conversation_projection_store",
          status: "failed",
          subscriptionId: result.ack.subscriptionId,
          topic: this.topic,
        });
        // runtime 可能复用 id；不能通过稳定 proxy 误退当前已绑定的新订阅。
        if (result.ack.subscriptionId !== this.state.subscriptionId) {
          void this.unsubscribe(result.ack.subscriptionId);
        }
        return;
      }
      const { subscriptionId, logEpoch, mode, openTiming } = result.ack;
      this.runtimeRecycleRetryAttempt = 0;
      this.initialSubscribeAckAt = monotonicNow();
      this.activeSubscription = { logEpoch };
      const projectionReady = mode === "resume" && base?.logEpoch === logEpoch;
      // 先原子发布 ACK 及基线资格，再放行同一 read 中暂存的 initial。
      this.awaitingInitial = mode;
      this.setState({
        status: "live",
        subscriptionId,
        projectionReady,
        lastError: null,
        openTiming,
        ...(projectionReady ? { planDirectoryRevision: this.state.planDirectoryRevision + 1 } : {}),
      });
      if (generation !== this.generation || this.closed) return;
      this.transport.activate(subscriptionId);
      // aligned resume 可以没有 initial；无 base 的非法 resume 不能一直等待下一帧。
      if (generation === this.generation && mode === "resume" && !projectionReady &&
          !this.subscriptionHasAppliedBase && !this.recovery) {
        this.requestRecovery(false, { reason: "deltasWithoutBase" });
      }
      logger.lifecycle.info("v4 conversation store connect completed", {
        durationMs: roundedDuration(subscribeStartedAt, monotonicNow()),
        event: "v4.conversation.store.connect.completed",
        generation,
        logEpoch: result.ack.logEpoch,
        mode: result.ack.mode,
        module: "ui.v4.conversation_projection_store",
        status: "completed",
        subscriptionId: result.ack.subscriptionId,
        topic: this.topic,
      });
    } catch (error) {
      if (generation !== this.generation || this.closed) return;
      const message = error instanceof Error ? error.message : String(error);
      const failedSubscriptionId = this.state.subscriptionId;
      this.resetSubscription();
      if (failedSubscriptionId) {
        this.setState({ subscriptionId: null, projectionReady: false });
        void this.unsubscribe(failedSubscriptionId);
      }
      if (
        message.includes("fault.subscription.initialFrameStagingOverflow") &&
        !options.initialOverflowRetry
      ) {
        // ACK 前 physical batch 已残缺，active same-sub 尚不存在；只能 fresh
        // subscribe 强制 snapshot。最多自动一次，避免异常 peer 造成重试风暴。
        await this.connect({
          forceSnapshot: true,
          initialOverflowRetry: true,
          resetLifecycle: options.resetLifecycle,
        });
        return;
      }
      if (!unavailable && this.scheduleRuntimeRecycleRetry(error, generation)) {
        logger.lifecycle.warn("v4 conversation store connect retry scheduled", {
          durationMs: roundedDuration(subscribeStartedAt, monotonicNow()),
          errorMessage: message,
          event: "v4.conversation.store.connect.retry_scheduled",
          generation,
          module: "ui.v4.conversation_projection_store",
          status: "retrying",
          topic: this.topic,
        });
        logger.warn(`[v4-store] subscribe ${this.topic} 被 runtime 换代打断，退避重连: ${message}`);
        return;
      }
      logger.lifecycle.warn("v4 conversation store connect failed", {
        durationMs: roundedDuration(subscribeStartedAt, monotonicNow()),
        errorMessage: message,
        event: "v4.conversation.store.connect.failed",
        generation,
        module: "ui.v4.conversation_projection_store",
        status: "failed",
        topic: this.topic,
      });
      logger.warn(`[v4-store] subscribe ${this.topic} 失败: ${message}`);
      this.setState({
        status: "error",
        lastError: message,
        // 预查 ready 只表示执行端就绪。新订阅失败仍须手动重挂，不能让后续广播解除失联门禁。
        ...(unavailable ? { lifecycle: unavailable } : {}),
      });
    } finally {
      if (this.connectingGeneration === generation) this.connectingGeneration = null;
    }
  }

  private clearRuntimeRecycleRetry(): void {
    if (this.runtimeRecycleRetryTimer === null) return;
    clearTimeout(this.runtimeRecycleRetryTimer);
    this.runtimeRecycleRetryTimer = null;
  }

  /**
   * runtime 换代导致的 subscribe 失败：保持 connecting 并有界退避重连。
   * 返回 true 表示已接管本次失败，调用方不应再落 error。
   */
  private scheduleRuntimeRecycleRetry(error: unknown, generation: number): boolean {
    if (!isRuntimeRecycleError(error)) return false;
    return this.scheduleRuntimeRecycleReconnect(generation);
  }

  /**
   * 有界退避重连。重订阅走 start-if-needed（zcodeAgentService.subscribeConversationV4），
   * 自身即可把懒启动的 runtime 拉起来——这是 available 永不到达时唯一的自愈路径。
   * 返回 true 表示已接管，调用方不应再落 error。
   */
  private scheduleRuntimeRecycleReconnect(generation: number): boolean {
    if (this.closed) return false;
    const delayMs = RUNTIME_RECYCLE_RETRY_DELAYS_MS[this.runtimeRecycleRetryAttempt];
    if (delayMs === undefined) return false;
    this.runtimeRecycleRetryAttempt += 1;
    this.clearRuntimeRecycleRetry();
    // 保留旧 snapshot：换代期间投影未被污染，重连成功会原子替换。
    const timer = setTimeout(() => {
      // 旧 timer 可能已经进入事件队列，不能清掉新代的退避并重复重挂。
      if (this.runtimeRecycleRetryTimer !== timer || this.closed || generation !== this.generation) return;
      this.runtimeRecycleRetryTimer = null;
      void this.connect();
    }, delayMs);
    this.runtimeRecycleRetryTimer = timer;
    // 先登记再通知，避免同步重挂后原定时器逃过 resetSubscription。
    this.setState({ status: "connecting" });
    return true;
  }

  /** workspace-dispose 当场：旧 runtime 已死，新的尚不存在，不可重订阅。 */
  private handleRuntimeUnavailable(): void {
    // 连接变化不能抹掉等待用户接管的 owner 故障，否则退避会绕过显式重试。
    if (this.closed || this.unavailableOwner) return;
    this.resetSubscription();
    this.generation += 1;
    // 旧 subscriptionId 属于已死 runtime，不得再 unsubscribe（host 侧 owner 已失效）。
    this.setState({
      status: "connecting",
      subscriptionId: null,
      editPresentation: null,
      lifecycle: undefined,
      projectionReady: false,
    });
    // 不能只 dormant 等 available：agent 懒启动，dispose 后无人拉起时该信号永不到达，
    // 面板会永久转圈。退避重连自身会拉起 runtime；available 先到则复位计数并即时重连。
    if (this.scheduleRuntimeRecycleReconnect(this.generation)) return;
    // 退避额度耗尽（runtime 反复回收）：必须落 error 暴露「重新连接」入口，
    // 否则 connecting 无 timer 就是永久转圈，连手动重试都没有。
    // 只存 code，文案由显示层翻译（见 formatConversationSubscriptionError）。
    this.setState({ status: "error", lastError: SUBSCRIPTION_RUNTIME_RECYCLED });
  }

  /** 新 runtime 就绪：与 onRuntimeRestart 同义，携原水位重订阅。 */
  private handleRuntimeAvailable(): void {
    if (this.closed) return;
    this.clearRuntimeRecycleRetry();
    this.runtimeRecycleRetryAttempt = 0;
    if (this.connectingGeneration === this.generation) {
      // 冷启动 spawn 会在首次 subscribe ACK
      // 返回前广播 available。若这里立即再 connect，服务端会按同一 connection/topic
      // 替换旧订阅；旧 ACK 随即被本地代际防护退订，首帧交接存在竞态，面板可能永久无快照。
      // 当前在途 connect 已经负责完成这次启动，不需要重复重订阅。
      return;
    }
    this.handleRuntimeRestart("runtimeRestart");
  }

  /** 订阅失败后的手动重试入口（pane 层「重新连接」按钮落点）。 */
  retry(options: { resetLifecycle?: boolean } = {}): Promise<void> {
    this.clearRuntimeRecycleRetry();
    this.runtimeRecycleRetryAttempt = 0;
    const initialization = this.state.snapshot?.runtimeInitialization;
    return this.connect({
      // 显式重挂只重新取得订阅，不能把失联前的初始化失败变成新的执行请求。
      ...(!options.resetLifecycle && initialization?.status === "failed"
        ? { retryInitialization: initialization.attemptId }
        : {}),
      ...(options.resetLifecycle ? { resetLifecycle: true } : {}),
    });
  }

  /** row command/query 的 epoch/entity authority 失效，复用 same-sub recovery 收敛。 */
  recoverFromStaleAuthority(): void {
    this.requestRecovery(false, { reason: "staleAuthority" });
  }

  /** SessionDataLayer 帧路由入口。 */
  handleFrame(
    frame: ConversationTopicFrame,
    delivery?: { deliveryKind: TopicFrameDeliveryKind },
  ): void {
    if (
      this.closed ||
      this.activeSubscription === null ||
      frame.topic !== this.topic ||
      frame.subscriptionId !== this.state.subscriptionId
    ) return;
    const deliveryKind = delivery?.deliveryKind ?? "online";
    const recovery = this.recovery;
    if (deliveryKind === "initial" && !this.awaitingInitial) return;
    if (deliveryKind === "recovery") {
      if (!recovery || recovery.upgradePending) return;
      if (recovery.ackMode === null) {
        recovery.earlyFrame ??= frame;
        return;
      }
    }
    const initial = deliveryKind === "initial" ? this.awaitingInitial : null;
    if (initial) this.awaitingInitial = null;
    const mode = deliveryKind === "recovery" ? recovery?.ackMode : initial;
    const snapshotFrame = frame.payload.kind === "snapshot";
    // schema 只保证 number。反向、非整数和有内容的空区间不能冒充重复包收口 recovery；
    // profile 过滤掉全部操作的正长区间仍需推进 seq，不能用 deltas.length 猜水位。
    if (
      !Number.isSafeInteger(frame.fromSeq) || frame.fromSeq < 0 ||
      !Number.isSafeInteger(frame.toSeq) || frame.toSeq < frame.fromSeq ||
      (frame.payload.kind === "deltas" && frame.fromSeq === frame.toSeq && frame.payload.deltas.length !== 0) ||
      (mode && (mode === "snapshot") !== snapshotFrame)
    ) {
      this.requestRecovery(deliveryKind === "recovery", {
        reason: snapshotFrame ? "snapshotInvalid" : "applyGap",
        forceSnapshot: true,
      });
      return;
    }
    if (deliveryKind === "online" && recovery && !snapshotFrame) {
      // 恢复期间不积压增量。快照必须先核对会话、epoch 和信封，不能用它未经校验的
      // toSeq 污染补缺目标，也不能在新在线快照已覆盖这批增量后仍强制再补一次。
      recovery.onlineWatermark = Math.max(recovery.onlineWatermark ?? 0, frame.toSeq);
      return;
    }
    if (!snapshotFrame && !this.subscriptionHasAppliedBase) {
      // 新订阅 ACK 与首快照之间即便恰好衔接旧画面，也只能记下目标水位请求全量。
      this.requestRecovery(deliveryKind === "recovery", {
        reason: "deltasWithoutBase",
        watermark: frame.toSeq,
      });
      return;
    }
    this.applyFrame(frame, {
      subscribeMode: initial,
      recovery: deliveryKind === "recovery" ? recovery : null,
      online: deliveryKind === "online",
      frameReceivedAt: monotonicNow(),
    });
  }

  private applyFrame(
    frame: ConversationTopicFrame,
    context: {
      subscribeMode: "snapshot" | "resume" | null;
      recovery: RecoveryFlight | null;
      online: boolean;
      frameReceivedAt?: number;
    },
  ): void {
    const generation = this.generation;
    if (frame.payload.kind === "snapshot") {
      const incoming = frame.payload.snapshot;
      const current = this.state.snapshot;
      const expectedLogEpoch = this.activeSubscription?.logEpoch;
      const sameEpoch = current !== null && incoming.logEpoch === current.logEpoch;
      const invalidEnvelope =
        !Number.isSafeInteger(incoming.seq) || incoming.seq < 0 ||
        !Number.isSafeInteger(incoming.revision) || incoming.revision < 0 ||
        (sameEpoch && incoming.seq > current.seq && incoming.revision < current.revision) ||
        frame.fromSeq !== 0 || incoming.seq !== frame.toSeq ||
        incoming.sessionId !== parseConversationTopic(this.topic);
      const wrongLogEpoch = incoming.logEpoch !== expectedLogEpoch;
      // ACK 与逻辑帧可任意交错。只要本次请求期间已落地同水位在线快照，旧回放就只能收口，
      // 否则不仅会倒灌旧状态，还会把各视图已经共同补齐的历史截回尾窗。
      const staleSnapshot = sameEpoch && (incoming.seq < current.seq ||
        (incoming.seq === current.seq && (incoming.revision < current.revision ||
          (context.recovery?.onlineSnapshotSeen && incoming.revision === current.revision))));
      if (invalidEnvelope || wrongLogEpoch) {
        // Bug 根因：协议旧 schema 只校验了帧形状，没有在 renderer 侧核对 snapshot.seq、
        // frame.toSeq 和当前订阅 ACK 的 logEpoch。直接替换会把坏帧或旧 epoch 写进权威投影；
        // 丢弃后让同 sub recovery/新订阅重新由服务端裁决，不猜测内容。
        logger.warn(
          `[v4-store] ${this.topic} snapshot 水位/纪元不一致` +
            ` from=${frame.fromSeq} frameTo=${frame.toSeq}` +
            ` snapshotSeq=${incoming.seq} snapshotEpoch=${incoming.logEpoch}` +
            ` expectedEpoch=${expectedLogEpoch ?? "none"}`,
        );
        this.requestRecovery(context.recovery !== null, { reason: "snapshotInvalid", forceSnapshot: true });
        return;
      }
      if (staleSnapshot) {
        // 新 online snapshot 已覆盖 recovery 时仍要收口；只有旧画面时不能伪造恢复成功。
        if (!this.subscriptionHasAppliedBase) {
          this.requestRecovery(context.recovery !== null, { reason: "snapshotInvalid", forceSnapshot: true });
        } else if (context.recovery) {
          this.markRecoveryFrameSeen(context.recovery);
        }
        return;
      }
      const hadAppliedBase = this.subscriptionHasAppliedBase;
      if (context.online && this.recovery) this.recovery.onlineSnapshotSeen = true;
      this.awaitingInitial = null;
      const snapshot = this.shareSnapshotRows(incoming);
      logSubagentProjectionTransition(this.topic, this.state.snapshot, snapshot, "snapshot");
      if (context.subscribeMode !== null && context.frameReceivedAt !== undefined) {
        const snapshotAppliedAt = monotonicNow();
        this.sessionOpenRendererTiming = {
          ...this.sessionOpenRendererTiming,
          ...(this.initialSubscribeAckAt === null
            ? {}
            : {
                initialFrameTransportMs: roundedDuration(
                  this.initialSubscribeAckAt,
                  context.frameReceivedAt,
                ),
              }),
          rendererSnapshotApplyMs: roundedDuration(context.frameReceivedAt, snapshotAppliedAt),
          snapshotAppliedAt,
        };
      }
      // 整体替换会废弃同游标的在途历史，先建立 base 再一次性唤醒订阅方。
      this.setState({
        snapshot,
        projectionReady: true,
        loadingOlder: false,
        rendererTiming: this.sessionOpenRendererTiming,
        sessionPlans: [],
        planDirectoryRevision: this.state.planDirectoryRevision + 1,
        turnNavigatorDirectoryRevision: this.state.turnNavigatorDirectoryRevision + 1,
      });
      if (this.closed || generation !== this.generation) return;
      // 订阅者可同步触发更新的在线快照；它已接管观察基线，但不能吞掉本次恢复交付。
      if (this.state.snapshot === snapshot) {
        this.observeModelTransition(snapshot, context.online && hadAppliedBase);
      }
      if (context.recovery && generation === this.generation) this.markRecoveryFrameSeen(context.recovery);
      return;
    }
    const current = this.state.snapshot;
    // 规则 2a：迟到/重复 logical frame 永远静默丢弃。若它是 ACK 后的 aligned
    // recovery `(N,N]`，则只收口 flight，不重复 apply。
    if (current && frame.toSeq <= current.seq) {
      if (context.recovery) this.markRecoveryFrameSeen(context.recovery);
      return;
    }
    if (!current || frame.fromSeq !== current.seq) {
      // 规则 2：断档不猜。触发恢复的第一帧也必须计入缺口，不能只统计 RPC 在途时到达的帧。
      logger.warn(
        `[v4-store] ${this.topic} 帧断档 fromSeq=${frame.fromSeq} local=${current?.seq ?? "none"}，重订阅`,
      );
      this.requestRecovery(context.recovery !== null, {
        reason: "applyGap",
        watermark: frame.toSeq,
        forceSnapshot: context.subscribeMode === "resume",
      });
      return;
    }
    // 批量 reducer 为行写入预建整窗索引。仅状态更新或只有一项行写入时走同协议的
    // 不可变路径，避免每帧为历史建表；多项行写入仍只复制一次窗口。
    const { deltas } = frame.payload;
    let rowWrites = 0;
    let removedFromRowId: number | null = null;
    let invalidatesHistory = false;
    const firstRowId = current.rows.window[0]?.rowId;
    for (const delta of deltas) {
      if (delta.op === "row.appended") rowWrites++;
      if (delta.op === "row.removed") {
        rowWrites++;
        removedFromRowId = Math.min(removedFromRowId ?? delta.fromRowId, delta.fromRowId);
        invalidatesHistory = true;
      }
      if (delta.op === "row.upserted" || delta.op === "row.delta") {
        rowWrites++;
        const rowId = delta.op === "row.delta" ? delta.rowId : delta.row.rowId;
        if (firstRowId !== undefined && rowId < firstRowId) invalidatesHistory = true;
      }
    }
    const applied = rowWrites > 1
      ? applyConversationDeltasBatched(current, deltas)
      : applyConversationDeltas(current, deltas);
    // 尾窗以外的旧分支没有行号连续性，不能按 rowId 差推算 totalCount。裁到空窗时
    // 也没有下一次 rows/range 的游标。保留旧投影等权威全量，不能先发布残缺分支。
    const cut = removedFromRowId;
    const crossesWindow = cut !== null && firstRowId !== undefined && cut <= firstRowId &&
      current.rows.firstRowId !== null && cut > current.rows.firstRowId &&
      (cut < firstRowId || applied.rows.window.length === 0);
    if (crossesWindow || !Number.isSafeInteger(applied.revision) || applied.revision < current.revision) {
      this.requestRecovery(context.recovery !== null, {
        reason: "applyGap", watermark: frame.toSeq, forceSnapshot: true,
      });
      return;
    }
    const next = { ...applied, seq: frame.toSeq };
    // 同帧内 upsert 可能又被裁掉；只收集最终窗口中确实存在的候选行，不扫描整段历史。
    const changedRows: ConversationRow[] | undefined = this.state.optimisticCommands.length ? [] : undefined;
    if (next.rows.window !== current.rows.window) this.shareDeltaRows(next.rows.window, deltas, changedRows);
    // 先于 setState 登记分区：订阅方在同一次通知里读取新 rows 时，分区已就绪。
    advanceConversationRowsPartition(current.rows.window, next.rows.window, frame.payload.deltas);
    logSubagentProjectionTransition(this.topic, current, next, "deltas");
    this.setState({
      snapshot: next,
      ...(invalidatesHistory ? { loadingOlder: false } : {}),
      // row.removed 已给出权威裁剪边界，可以同步删掉缓存目录中的旧分支计划；
      // 完整 query 继续负责补回 wire tail 之外、但仍属于当前分支的早期计划。
      ...(cut === null
        ? {}
        : { sessionPlans: this.state.sessionPlans.filter((row) => row.rowId < cut) }),
      ...(shouldInvalidatePlanDirectory(frame)
        ? { planDirectoryRevision: this.state.planDirectoryRevision + 1 }
        : {}),
      // real-user query 增删（row.appended/row.upserted 命中 realUser userInput，
      // 或 row.removed 截断分支）递增导航目录 revision，使终态缓存失效允许重新探测。
      ...(shouldInvalidateTurnNavigatorDirectory(frame)
        ? {
            turnNavigatorDirectoryRevision: this.state.turnNavigatorDirectoryRevision + 1,
          }
        : {}),
    }, changedRows);
    if (this.closed || generation !== this.generation) return;
    if (this.state.snapshot === next) this.observeModelTransition(next, context.online);
    if (generation !== this.generation) return;
    if (context.recovery) this.markRecoveryFrameSeen(context.recovery);
    // pluginUi 的实例信箱只接受实时投递；resume 重放不能再次触发实例副作用。
    if (!context.online || this.state.snapshot !== next || generation !== this.generation) return;
    for (const listener of this.liveDeltaListeners) listener(deltas);
  }

  /**
   * Bug 原因：整份 snapshot 的行全是新反序列化对象，历史 snapshot 被闭包链留住时每份各持
   * 一套大字符串（同一 inputText 上百份）。这里把值相等的行 / 子值换回池中旧引用。
   */
  private shareSnapshotRows(snapshot: ConversationSnapshot): ConversationSnapshot {
    const window = this.rowPool.shareWindow(
      this.topic,
      snapshot.rows.window,
      this.state.snapshot?.rows.window,
    );
    return window === snapshot.rows.window
      ? snapshot
      : { ...snapshot, rows: { ...snapshot.rows, window } };
  }

  /** 只接收 reducer 新建、尚未发布的窗口。未改行时调用方直接沿用原窗口。 */
  private shareDeltaRows(
    rows: ConversationRow[],
    deltas: readonly ConversationDelta[],
    changedRows?: ConversationRow[],
  ): void {
    // 单行流式写是热路径，不为每个字块分配两张 Set。
    const only = deltas.length === 1 ? deltas[0] : undefined;
    if (only?.op === "row.delta") {
      const row = rows.findLast((item) => item.rowId === only.rowId);
      if (row) this.rowPool.remember(this.topic, row);
      return;
    }
    const shareIds = new Set<number>();
    const rememberIds = new Set<number>();
    for (const delta of deltas) {
      if (delta.op === "row.upserted" || delta.op === "row.appended") shareIds.add(delta.row.rowId);
      else if (delta.op === "row.delta") rememberIds.add(delta.rowId);
    }
    if (shareIds.size === 0 && rememberIds.size === 0) return;
    // 同一 rowId 同时被 upsert 和 delta 时以共享为准（与原先 if / else if 的优先级一致）。
    for (const rowId of shareIds) rememberIds.delete(rowId);
    // Bug 根因：原先每帧 forEach 整个 window 才找到 delta 命中的几行，长会话里每帧要扫描全部历史。
    // 行之间的共享互不影响（池按 topic + rowId 分键），窗口内 rowId 唯一，所以从尾部扫描一次、
    // 找齐全部目标即停；流式命中的行几乎都在尾部。目标不在窗口时退化为整窗扫描，与原先相同。
    let remaining = shareIds.size + rememberIds.size;
    for (let index = rows.length - 1; index >= 0 && remaining > 0; index -= 1) {
      const row = rows[index]!;
      if (shareIds.has(row.rowId)) {
        remaining -= 1;
        rows[index] = this.rowPool.shareRow(this.topic, row);
        // 只交接 reducer 最终保留的行；同帧被裁掉的输入和纯文本追加都不提供新锚点。
        changedRows?.push(row);
      } else if (rememberIds.has(row.rowId)) {
        remaining -= 1;
        this.rowPool.remember(this.topic, row);
      }
    }
  }

  private observeModelTransition(snapshot: ConversationSnapshot, online: boolean): void {
    const transition = snapshot.modelTransition;
    const eventId = transition?.eventId ?? null;
    if (eventId === this.observedModelTransitionEventId) return;
    // 持久 transition 会随 initial/recovery snapshot 重放；若只在 toast 时记 ID，
    // 后续普通 online snapshot 会把旧 fallback 误当新事件。所有合法帧都更新观察基线，
    // 只有首次实时 online 跃迁才通知当前客户端。
    this.observedModelTransitionEventId = eventId;
    if (!online || !transition) return;
    for (const listener of this.modelTransitionListeners) listener(transition);
  }

  /** physical assembly fault：旧 projection 保持可见，active sub 上 single-flight 恢复。 */
  handleAssemblyFault(
    subscriptionId: string,
    deliveryKind?: TopicFrameDeliveryKind,
    reasonCode?: string,
  ): void {
    if (this.closed || this.activeSubscription === null || subscriptionId !== this.state.subscriptionId) return;
    if (deliveryKind === "initial" && !this.awaitingInitial) return;
    if (deliveryKind === "recovery" && !this.recovery) return;
    // requestRecovery 统一撤销 initial；同代的普通在线缺片不消费 recovery。
    // 内容确定性失败不进瞬态阶梯（04-sync 封闭规则 11）：resume 只会把同一批 delta 再投一遍，
    // 必然再被拒；deliveryKind 也不改变结论——本端读不懂这份内容。唯一可能产出不同字节的是
    // 强制 snapshot，所以直接跳到它，它再被内容拒绝就停手，不把订阅烧在必然失败的重试上。
    if (isDeterministicContentFault(reasonCode)) {
      this.requestRecovery(true, { contentFault: true, reason: "contentFault" });
      return;
    }
    // 缺失/伪 deliveryKind 会以 undefined typed fault 到达；若 recovery 已在途，
    // 必须 fail closed/升级，不能把坏 recovery 当普通 burst 后永远等待。
    const recoveryFault =
      deliveryKind === "recovery" || (deliveryKind === undefined && this.recovery !== null);
    if (deliveryKind === "online" && this.recovery) {
      // online physical fault 没有可依赖的 toSeq；不要把缺片当成 recovery 已覆盖，
      // 先让当前 recovery 收口，再从新 base 做一次 successor resync（仍不缓存坏帧）。
      this.recovery.postRecoveryGapPending = true;
      return;
    }
    this.requestRecovery(recoveryFault, { reason: "assemblyFault" });
  }

  private requestRecovery(
    recoveryEvent: boolean,
    options: { contentFault?: boolean; reason: RecoveryReason; forceSnapshot?: boolean; watermark?: number },
  ): void {
    const subscriptionId = this.state.subscriptionId;
    // 旧命令的迟到 watchdog 不能抢占正在建立的新订阅或绕过已终止的恢复阶梯。
    if (this.closed || !subscriptionId || this.state.status !== "live") return;
    this.awaitingInitial = null;
    const contentFault = options.contentFault === true;
    const existing = this.recovery;
    if (existing) {
      if (options.watermark !== undefined) {
        existing.onlineWatermark = Math.max(existing.onlineWatermark ?? 0, options.watermark);
      }
      // 一旦本次 flight 里出现过内容失败，终态就归内容失败：后续瞬态 fault 不该把它洗白。
      if (contentFault) existing.contentFault = true;
      if (!recoveryEvent) return;
      if (existing.forceSnapshot) {
        this.failRecovery("fault.subscription.recoveryFailed");
        return;
      }
      // recovery logical/fault 可早于 ACK Promise continuation；记住升级意图，
      // ACK=resume 后立即 force snapshot。普通 burst gap 不设置此标记。
      if (existing.ackMode === null) {
        existing.upgradePending = true;
        existing.earlyFrame = null;
        return;
      }
      if (existing.ackMode === "resume") this.issueRecovery(existing, true);
      else this.failRecovery("fault.subscription.recoveryFailed");
      return;
    }
    // 每次 recovery flight 的起因都要可归因。此前六个入口都不记录，排查时只能看到一次
    // resync，分不清是内容拒收、authority 失效还是 apply 断档——2026-11-03 查
    // contentRejected 时正是卡在这一步。reason 来自调用点，不从状态反推。
    logger.lifecycle.warn("v4 conversation store recovery started", {
      contentFault,
      event: "v4.conversation.store.recovery.started",
      generation: this.generation,
      module: "ui.v4.conversation_projection_store",
      reason: options.reason,
      status: "recovering",
      topic: this.topic,
    });
    // 内容失败跳过 resume 档直接强制 snapshot；瞬态失败仍按原阶梯先试 resume。
    this.issueRecovery(
      { subscriptionId, contentFault, onlineWatermark: options.watermark ?? null },
      contentFault || options.forceSnapshot === true,
    );
  }

  private issueRecovery(
    previous: Pick<RecoveryFlight, "subscriptionId" | "onlineWatermark" | "contentFault">,
    forceSnapshot: boolean,
  ): void {
    this.discardRecovery();
    const snapshot = this.state.snapshot;
    const effectiveForceSnapshot = forceSnapshot || !this.subscriptionHasAppliedBase;
    // 同一 subId 的升级和后继请求也各有身份。只继承补缺目标及故障归因，旧 ACK、
    // deadline 和同步通知中的重入不能结算下一次 resync。
    const recovery: RecoveryFlight = {
      subscriptionId: previous.subscriptionId,
      contentFault: previous.contentFault,
      requestedWatermark: previous.onlineWatermark,
      onlineWatermark: previous.onlineWatermark,
      forceSnapshot: effectiveForceSnapshot,
      ackMode: null,
      upgradePending: false,
      earlyFrame: null,
      onlineSnapshotSeen: false,
      postRecoveryGapPending: false,
      frameDeadline: null,
    };
    this.recovery = recovery;
    void this.transport
      .resync({
        subscriptionId: recovery.subscriptionId,
        base:
          this.subscriptionHasAppliedBase && snapshot
            ? { logEpoch: snapshot.logEpoch, seq: snapshot.seq }
            : null,
        ...(effectiveForceSnapshot ? { forceSnapshot: true } : {}),
      })
      .then((result) => {
        if (this.closed || this.recovery !== recovery) return;
        const { subscriptionId, logEpoch, mode } = result.ack;
        if (
          subscriptionId !== recovery.subscriptionId ||
          logEpoch !== this.activeSubscription?.logEpoch ||
          (effectiveForceSnapshot && mode !== "snapshot")
        ) {
          this.failRecovery("fault.subscription.resyncGenerationMismatch");
          return;
        }
        recovery.ackMode = mode;
        if (recovery.upgradePending) {
          if (mode === "resume") this.issueRecovery(recovery, true);
          else this.failRecovery("fault.subscription.recoveryFailed");
          return;
        }
        const earlyFrame = recovery.earlyFrame;
        recovery.earlyFrame = null;
        // ACK(snapshot) 废弃旧 base，但不能撤销同批已原子落地的 online 快照。
        if (mode === "snapshot" && !recovery.onlineSnapshotSeen && this.subscriptionHasAppliedBase) {
          this.setState({ projectionReady: false });
          if (this.recovery !== recovery) return;
        }
        if (earlyFrame) {
          this.handleFrame(earlyFrame, { deliveryKind: "recovery" });
          return;
        }
        // 只在 ACK 后尚未收到完整帧时沿用协议的单次交付期限，不做轮询刷新。
        recovery.frameDeadline = setTimeout(() => {
          if (this.closed || this.recovery !== recovery) return;
          if (!recovery.forceSnapshot) this.issueRecovery(recovery, true);
          else this.failRecovery("fault.subscription.recoveryFrameTimedOut", { contentEligible: false });
        }, PROTOCOL_V4_LIMITS.logicalFrameAssemblyTimeoutMs);
      })
      .catch((error) => {
        if (this.closed || this.recovery !== recovery) return;
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(`[v4-store] resync ${this.topic} 失败: ${message}`);
        if (message.includes("fault.subscription.notOwned")) {
          // 线上事件：notOwned 表示某一层已不认这份 subscription
          // ownership（scope 换代静默驱逐、错位 unsubscribe 等状态分歧），是确定性失效
          // 而非瞬态故障；停在 error 等手动重连会让会话永久卡死。本地 snapshot 仍是一致
          // 投影，携当前水位 fresh subscribe 由服务端裁决 resume/snapshot（04-sync 规则 3），
          // 完成自愈。仅对 notOwned 特判，避免瞬态错误引发重连风暴。
          void this.connect();
          return;
        }
        this.failRecovery(message, { contentEligible: false });
      });
  }

  private markRecoveryFrameSeen(recovery: RecoveryFlight): void {
    if (this.recovery !== recovery || recovery.ackMode === null) return;
    const seq = this.state.snapshot?.seq;
    if (seq === undefined || !this.subscriptionHasAppliedBase) return;
    // 发请求前已经观察到的缺口必须由本次结果覆盖。对齐空帧只证明旧 base 没变，
    // 不能抹掉确定存在的尾部；强制全量仍不足就明确失败，不能无限续传旧水位。
    if (recovery.requestedWatermark !== null && recovery.requestedWatermark > seq) {
      if (recovery.forceSnapshot) this.failRecovery("fault.subscription.recoveryFailed");
      else this.issueRecovery(recovery, true);
      return;
    }
    // 只有 ACK 核对完才进入 applyFrame，无需再维护一套交付布尔状态。
    if (recovery.postRecoveryGapPending ||
        (recovery.onlineWatermark !== null && recovery.onlineWatermark > seq)) {
      this.issueRecovery(recovery, false);
    } else {
      this.discardRecovery();
    }
  }

  private discardRecovery(): void {
    if (this.recovery) {
      if (this.recovery.frameDeadline !== null) clearTimeout(this.recovery.frameDeadline);
      this.recovery.earlyFrame = null;
    }
    this.recovery = null;
  }

  /**
   * `contentEligible: false` 给**超时**终态用：deadline 没等到 recovery 帧是传输症状，即使本次
   * flight 起因是内容失败，也不该被重标成 contentRejected——那会连带取消一次仍然有意义的重试。
   */
  private failRecovery(reasonCode: string, options: { contentEligible?: boolean } = {}): void {
    if (!this.recovery) return;
    // 内容确定性失败与传输失败必须可区分：前者重连不会变好，遥测按 code 聚合时也不该把一次
    // 版本失配读成网络抖动（reasonCode 词表见 wire-fault.ts）。
    const contentFault = this.recovery.contentFault && options.contentEligible !== false;
    const code = contentFault ? SUBSCRIPTION_CONTENT_REJECTED : reasonCode;
    const { subscriptionId } = this.recovery;
    this.generation += 1;
    this.resetSubscription();
    // 这条是订阅走到终态的唯一记录，用户此时看到的是整块错误面板而不是正文。原来用
    // logger.warn，生产构建下是 no-op，因此打包版出事时日志里既没有拒收也没有终态。
    // 走 lifecycle 通道保留它；字段与同文件其他 lifecycle 日志同构，便于按 event 聚合。
    logger.lifecycle.warn("v4 conversation store recovery fail-closed", {
      contentFault,
      event: "v4.conversation.store.recovery.fail_closed",
      generation: this.generation,
      module: "ui.v4.conversation_projection_store",
      reasonCode: code,
      status: "error",
      topic: this.topic,
    });
    this.setState({ status: "error", lastError: code, subscriptionId: null, projectionReady: false });
    void this.unsubscribe(subscriptionId);
  }

  private handleRuntimeRestart(reason?: "runtimeRestart" | "transportReplaced"): void {
    if (this.closed || this.unavailableOwner) return;
    // transport 已先失效旧 ownership/assembler；旧 transport/runtime subId 不得再 unsubscribe，
    // 直接 fresh subscribe，保留旧 snapshot 直到新 snapshot 原子替换。
    // 仅 proxy handoff 可携带已证明的内存水位；真正换代必须等新 epoch 的全量快照。
    void this.startConnection({ forceSnapshot: reason !== "transportReplaced" }, true);
  }

  /** 上翻单页与目录批次共用同一个读取身份；两者都只从最新窗口首行往前读。 */
  async loadOlder(limit: number = PROTOCOL_V4_LIMITS.snapshotTailWindowRows): Promise<void> {
    if (!Number.isSafeInteger(limit) || limit < 1) return;
    await this.loadHistory(Math.min(limit, PROTOCOL_V4_LIMITS.rowsRangeMaxLimit));
  }

  loadAllOlder(): Promise<ConversationTurnNavigatorHydrationResult> {
    return this.loadHistory();
  }

  private loadHistory(singlePageLimit?: number): Promise<ConversationTurnNavigatorHydrationResult> {
    // 同一目录的并发调用共享结果；单页若先占槽，目录不能把单页成功当作已遍历全分支。
    if (this.historyRead) return this.historyRead.pending;
    const pages: HistoryPages = [];
    const pending = Promise.resolve()
      .then(() => this.readHistory(pages, singlePageLimit))
      .finally(() => {
        if (this.historyRead?.pages === pages) this.historyRead = null;
      });
    this.historyRead = { pages, pending };
    return pending;
  }

  private async readHistory(
    pages: HistoryPages,
    singlePageLimit?: number,
  ): Promise<ConversationTurnNavigatorHydrationResult> {
    const directory = singlePageLimit === undefined;
    const stale = (logEpoch = this.state.snapshot?.logEpoch ?? "unknown") => ({
      status: "stale" as const,
      logEpoch,
    });
    if (this.closed || this.historyRead?.pages !== pages || !this.projectionOwner || !this.state.subscriptionId) {
      return stale();
    }
    const snapshot = this.state.snapshot;
    if (!snapshot) return stale();
    if (
      directory &&
      this.turnNavigatorHydrationTerminal?.logEpoch === snapshot.logEpoch &&
      this.turnNavigatorHydrationTerminal.directoryRevision === this.state.turnNavigatorDirectoryRevision
    ) {
      return this.turnNavigatorHydrationTerminal;
    }
    if (!hasOlderRows(snapshot)) return stale(snapshot.logEpoch);
    const sessionId = parseConversationTopic(this.topic);
    const initialBeforeRowId = snapshot.rows.window[0]?.rowId;
    if (!sessionId || initialBeforeRowId === undefined) return stale(snapshot.logEpoch);

    const initialLogEpoch = snapshot.logEpoch;
    const initialSubscriptionId = this.state.subscriptionId;
    const firstRowId = snapshot.rows.firstRowId;
    if (firstRowId === null) return stale(initialLogEpoch);
    const limit = singlePageLimit ?? PROTOCOL_V4_LIMITS.rowsRangeMaxLimit;
    const pageBudget = directory ? LOAD_ALL_OLDER_MAX_PAGES : 1;
    let beforeRowId = initialBeforeRowId;
    let minSeq = snapshot.seq;
    let minRevision = snapshot.revision;
    let olderRowCount = 0;
    let realUserQueryCount = 0;
    let stalled = false;
    // 除了读取身份还要核对当前窗口边界。尾部流式增长不改变游标，不能拿当前
    // seq/revision 去拒绝请求发起时仍合法的历史；整窗替换和分支裁剪则由 setState 作废。
    const ownsWindow = () => this.historyRead?.pages === pages && this.subscriptionHasAppliedBase &&
      this.state.subscriptionId === initialSubscriptionId && this.state.snapshot?.logEpoch === initialLogEpoch &&
      this.state.snapshot.rows.firstRowId === firstRowId &&
      this.state.snapshot.rows.window[0]?.rowId === initialBeforeRowId;
    this.setState({ loadingOlder: true });
    try {
      while (pages.length < pageBudget) {
        if (!ownsWindow()) return stale(initialLogEpoch);
        const result = await this.transport.rowsRange({ sessionId, beforeRowId, limit });
        if (!ownsWindow() || result.atLogEpoch !== initialLogEpoch) return stale(initialLogEpoch);
        const older = orderedOlderPage(result.rows, beforeRowId);
        const nextBeforeRowId = older[0]?.rowId;
        if (
          !Number.isSafeInteger(result.atSeq) || result.atSeq < minSeq ||
          !Number.isSafeInteger(result.atRevision) || result.atRevision < minRevision ||
          older.length > limit ||
          (nextBeforeRowId !== undefined &&
            (nextBeforeRowId < firstRowId || result.hasMore !== (nextBeforeRowId > firstRowId)))
        ) {
          logger.warn("[v4-store] rows/range 水位或游标不一致，丢弃未提交页", {
            beforeRowId, nextBeforeRowId, minSeq, atSeq: result.atSeq, sessionId,
          });
          return { status: "retryable-failure", logEpoch: initialLogEpoch };
        }
        // 尚未到 firstRowId 却只返回游标或重复页。保留已取得的前缀，但不能把空页
        // 当成 hydrated 或用同样的窗口再通知一次，否则目录/自动预取会误判已推进。
        if (nextBeforeRowId === undefined || nextBeforeRowId >= beforeRowId) {
          stalled = true;
          break;
        }
        // 每页内部已升序去重，下一页严格小于本页最小 rowId，跨页天然不相交。
        pages.push(older);
        olderRowCount += older.length;
        if (directory && realUserQueryCount < 2) {
          for (const row of older) {
            if (row.kind === "userInput" && row.origin === "realUser") realUserQueryCount++;
            if (realUserQueryCount >= 2) break;
          }
        }
        beforeRowId = nextBeforeRowId;
        minSeq = result.atSeq;
        minRevision = result.atRevision;
        if (!result.hasMore) break;
      }

      const current = this.state.snapshot;
      if (!current || !ownsWindow()) return stale(initialLogEpoch);
      if (!olderRowCount) return { status: "retryable-failure", logEpoch: initialLogEpoch };
      if (directory && realUserQueryCount < 2) {
        for (const row of current.rows.window) {
          if (row.kind === "userInput" && row.origin === "realUser") realUserQueryCount++;
          if (realUserQueryCount >= 2) break;
        }
      }
      // 触及页预算不等于到达分支起点，不能把未探测的更早历史判定为单问题。
      const insufficient = directory && beforeRowId === firstRowId && realUserQueryCount < 2;
      const terminal: NonNullable<ConversationProjectionStore["turnNavigatorHydrationTerminal"]> = {
        status: insufficient ? "not-enough-queries" : "hydrated",
        logEpoch: initialLogEpoch,
        directoryRevision: this.state.turnNavigatorDirectoryRevision,
      };
      if (insufficient && !shouldAutoLoadIncompleteLeadingTurn(current, false)) {
        this.turnNavigatorHydrationTerminal = terminal;
        return terminal;
      }

      // 只在提交时做一次结构共享，直接反向逐页填入最终数组；不 flatten、不二次 map，
      // 也不为每页拷贝一次已加载的窗口。尾部一定取回包时的最新引用。
      const window = new Array<ConversationRow>(olderRowCount + current.rows.window.length);
      let writeIndex = 0;
      for (let pageIndex = pages.length - 1; pageIndex >= 0; pageIndex--) {
        for (const row of pages[pageIndex]!) {
          window[writeIndex++] = this.rowPool.shareRow(this.topic, row);
        }
      }
      for (const row of current.rows.window) window[writeIndex++] = row;
      if (directory && beforeRowId === firstRowId) this.turnNavigatorHydrationTerminal = terminal;
      this.setState({
        loadingOlder: false,
        snapshot: { ...current, rows: { ...current.rows, window } },
      });
      if (stalled) return { status: "retryable-failure", logEpoch: initialLogEpoch };
      // 首行尚未抵达时已提交的前缀仍可展示；不能让目录组件把 25 页预算当作终态。
      return directory && beforeRowId === firstRowId ? terminal : stale(initialLogEpoch);
    } catch (error) {
      if (this.historyRead?.pages !== pages) return stale(initialLogEpoch);
      logger.warn(`[v4-store] rowsRange ${this.topic} 失败: ${String(error)}`);
      return { status: "retryable-failure", logEpoch: initialLogEpoch };
    } finally {
      if (this.historyRead?.pages === pages) this.setState({ loadingOlder: false });
    }
  }

  /**
   * 按本地失效 revision 合并并发的计划目录查询。
   * 旧计划可能早于 snapshot tail；同时 edit/retry 的 row.removed 会让在途
   * query 立刻过期，必须以 revision + epoch 双重校验，不能把旧分支计划重新写回 UI。
   */
  refreshPlans(): Promise<void> {
    const snapshot = this.state.snapshot;
    if (!this.projectionOwner || !snapshot) return Promise.resolve();
    // 两个 pane 同时观察同一个 revision 不代表目录发生变化。仅实际失效才再查一次。
    if (this.planQueryInFlight) return this.planQueryInFlight.pending;
    const { sessionId, logEpoch, seq } = snapshot;
    const revision = this.state.planDirectoryRevision;
    const pending: Promise<void> = Promise.resolve()
      .then(async () => {
        if (this.planQueryInFlight?.pending !== pending || this.state.planDirectoryRevision !== revision) return;
        const result = await this.transport.plans({ sessionId });
        if (this.planQueryInFlight?.pending !== pending || this.state.planDirectoryRevision !== revision ||
            result.atLogEpoch !== logEpoch || !Number.isSafeInteger(result.atSeq) || result.atSeq < seq) return;
        this.setState({ sessionPlans: result.plans });
      })
      .catch((error) => {
        if (this.planQueryInFlight?.pending === pending) {
          logger.warn(`[v4-store] plans ${this.topic} 失败: ${String(error)}`);
        }
      })
      .finally(() => {
        const request = this.planQueryInFlight;
        if (request?.pending !== pending) return;
        this.planQueryInFlight = null;
        if (request.revision !== this.state.planDirectoryRevision) return this.refreshPlans();
        this.setState({ plansLoading: false });
      });
    this.planQueryInFlight = { revision, pending };
    this.setState({ plansLoading: true });
    return pending;
  }

  /** 命令上行前登记 overlay（pending/stopping 展示用）。 */
  markCommandPending(command: OptimisticCommand): void {
    if (this.closed) return;
    // commandId 是一次提交的幂等身份；重复的发送回调只能复用现有 overlay，不能在
    // renderer 里偷偷长出第二份可执行队列或重复 pending 行。
    if (this.state.optimisticCommands.some((item) => item.commandId === command.commandId)) return;
    const snapshot = this.subscriptionHasAppliedBase ? this.state.snapshot : null;
    // 旧提交回调可能晚于权威行到达，不能在已交接后重新挂起同一个 commandId。
    if (snapshot && !this.reconcileOptimistic(snapshot, [command]).length) return;
    this.setState({
      optimisticCommands: [...this.state.optimisticCommands, command],
      ...(command.type === "editUserQuery" && snapshot
        ? {
            editPresentation: {
              commandId: command.commandId,
              logEpoch: snapshot.logEpoch,
              rows: snapshot.rows,
              errorAt: snapshot.control.lastError?.at ?? null,
            },
          }
        : {}),
    });
  }

  /** ACK 不结束行内提交态；由权威输入交接、失败或 store 关闭唤醒，无时间兜底。 */
  waitForEditPresentation(commandId: string): Promise<void> {
    if (this.state.editPresentation?.commandId !== commandId) return Promise.resolve();
    return new Promise((resolve) => {
      const unsubscribe = this.subscribe(() => {
        if (this.state.editPresentation?.commandId === commandId) return;
        unsubscribe();
        resolve();
      });
    });
  }

  /**
   * ACK accepted/duplicate 后登记“必须能在权威投影中看见”的输入命令。
   *
   * command RPC 与 conversation topic 是两条独立通路；只有收到后续
   * delta 才能发现 gap，若 topic 在 ACK 后完全静默，CLI 继续工作但 UI 永远等不到 user row。
   * 这里只复用已有 same-sub recovery，不伪造消息、不重放输入。
   */
  expectAcceptedInputProjection(commandId: string): void {
    if (this.closed || this.acceptedInputProjectionTimers.has(commandId)) return;
    const command = this.state.optimisticCommands.find((item) => item.commandId === commandId);
    if (!command || !requiresAcceptedInputProjection(command.type)) return;
    if (this.subscriptionHasAppliedBase && hasAcceptedInputProjection(this.state.snapshot, commandId)) {
      this.settleCommand(commandId);
      return;
    }
    const timer = setTimeout(() => {
      // 即使旧回调已排入事件循环，也不能删除新代重新登记的观察器。
      if (this.acceptedInputProjectionTimers.get(commandId) !== timer) return;
      this.acceptedInputProjectionTimers.delete(commandId);
      if (this.closed || !this.state.optimisticCommands.includes(command)) return;
      logger.lifecycle.warn("v4 conversation store accepted input projection silent", {
        commandId,
        event: "v4.conversation.store.accepted_input.silent",
        module: "ui.v4.conversation_projection_store",
        topic: this.topic,
      });
      this.requestRecovery(false, { reason: "acceptedInputSilent" });
    }, ACCEPTED_INPUT_PROJECTION_GRACE_MS);
    this.acceptedInputProjectionTimers.set(commandId, timer);
  }

  private clearAcceptedInputProjectionWatch(commandId: string): void {
    const timer = this.acceptedInputProjectionTimers.get(commandId);
    if (timer !== undefined) clearTimeout(timer);
    this.acceptedInputProjectionTimers.delete(commandId);
  }

  /** 命令被拒/失败等本地收口时移除 overlay。 */
  settleCommand(commandId: string): void {
    if (this.closed) return;
    this.clearAcceptedInputProjectionWatch(commandId);
    const remaining = this.state.optimisticCommands.filter(
      (command) => command.commandId !== commandId,
    );
    if (remaining.length !== this.state.optimisticCommands.length) {
      this.setState({ optimisticCommands: remaining });
    }
  }

  /** 仅按本次投影中的权威锚点消除展示；没有锚点不等于输入失败。 */
  private reconcileOptimistic(
    snapshot: ConversationSnapshot,
    commands: readonly OptimisticCommand[],
    rows: readonly ConversationRow[] = snapshot.rows.window,
  ): readonly OptimisticCommand[] {
    const pending = new Set(commands.map((command) => command.commandId));
    // sendText / editUserQuery 的 pending 摘要不等于队列或正文已经可见。
    for (const summary of snapshot.pendingCommands) {
      if (!requiresAcceptedInputProjection(summary.type)) pending.delete(summary.commandId);
    }
    for (const item of snapshot.queue.items) pending.delete(item.sourceCommandId);
    // 完整快照和分页核对全窗；增量只查最终可见的候选行，空数组不回退全窗扫描。
    for (let index = rows.length - 1; index >= 0 && pending.size; index--) {
      const row = rows[index]!;
      const commandId = acceptedInputProjectionId(row);
      if (commandId) pending.delete(commandId);
    }
    if (pending.size === commands.length) return commands;
    return commands.filter(({ commandId }) => {
      if (pending.has(commandId)) return true;
      this.clearAcceptedInputProjectionWatch(commandId);
      return false;
    });
  }

  /** 内存诊断：当前 rows.window 行数；只读。 */
  countProjectionRows(): number {
    return this.state.snapshot?.rows.window.length ?? 0;
  }

  /** 退订并终结本 store（仅 SessionDataLayer 调用）。 */
  async close(options?: { forget?: boolean }): Promise<void> {
    if (this.closed) return;
    liveProjectionStores.delete(this);
    const closeStartedAt = monotonicNow();
    logger.lifecycle.info("v4 conversation store close started", {
      event: "v4.conversation.store.close.started",
      generation: this.generation,
      module: "ui.v4.conversation_projection_store",
      status: "started",
      subscriptionId: this.state.subscriptionId,
      topic: this.topic,
    });
    this.closed = true;
    this.offSessionLifecycle?.();
    this.offAssemblyFault();
    this.offRuntimeRestart?.();
    this.offRuntimeLifecycle?.();
    this.resetSubscription();
    for (const timer of this.acceptedInputProjectionTimers.values()) clearTimeout(timer);
    this.acceptedInputProjectionTimers.clear();
    this.modelTransitionListeners.clear();
    this.liveDeltaListeners.clear();
    this.turnNavigatorHydrationTerminal = null;
    this.generation++;
    const { subscriptionId } = this.state;
    try {
      // 普通 close 保留最后一帧的只读语义；永久删除才清历史。先通知 edit 等待者，再断开引用。
      this.setState({
        ...(options?.forget ? { ...INITIAL_STATE, lifecycle: undefined, openTiming: undefined } : {}),
        status: "closed",
        projectionReady: false,
        subscriptionId: null,
      });
    } finally {
      this.listeners.clear();
      if (subscriptionId) await this.unsubscribe(subscriptionId);
    }
    logger.lifecycle.info("v4 conversation store close completed", {
      durationMs: roundedDuration(closeStartedAt, monotonicNow()),
      event: "v4.conversation.store.close.completed",
      module: "ui.v4.conversation_projection_store",
      status: "completed",
      topic: this.topic,
    });
  }
}

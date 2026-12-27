import type { ModelRequestPayload, SessionEvent, WorktreeCreatedPayload } from "@zcode/contracts";
import type {
  ApiRetryState,
  AssistantTextRow,
  ConversationDelta,
  ConversationRow,
  ConversationSnapshot,
  CuaAppIdentity,
  GoalState,
  HookInvocationRow,
  MutableConversationSnapshotAccumulator,
  SessionControl,
  StatePatch,
  SubagentRow,
  ToolCallRow,
  TurnHeaderRow,
} from "@zcode/shared/zcode-protocol-v4";
import type {
  CanonicalOpenSegmentIdentity,
  ConversationNormalizationDiagnostic,
} from "../event-normalizer.js";
import {
  availabilityContextOf,
  computeInputRouting,
  createInitialConversationSnapshot,
} from "../projection-state.js";
import { TransactionalMap } from "./transactional-map.js";
import type { ConversationEditTarget } from "./types.js";

export type HookInvocationRowContent = Omit<
  HookInvocationRow,
  | "actions"
  | "createdAt"
  | "createdAtSeq"
  | "entityId"
  | "productTurnId"
  | "rowId"
  | "turnId"
  | "visibility"
>;

interface PendingSessionHookInvocation {
  firstEvent: SessionEvent;
  content: HookInvocationRowContent;
}

export type RequestModel = Pick<ModelRequestPayload, "providerId" | "modelId">;

interface ContextWindowProjectionState {
  // 主请求串行；只记当前执行身份，不保留请求正文。原子投影浅拷贝此状态，嵌套值只替换不修改。
  pendingRequest?: Readonly<RequestModel & { turnId: string | null; superseded?: boolean }>;
  maxTokens: number | null;
  touchedByEvent: boolean;
  // 水位为零也可能是最新主请求的真实结果，不能用 usedTokens 判断种子是否有权回填。
  hasUsageEvent: boolean;
  usedTokens: number;
}

interface FileToolInputPreviewState {
  lastPublishedAt: number | null;
  pendingAppend: string;
}

interface HighspeedToolInterval {
  startedAt: number;
  endedAt?: number;
}

type TurnModelBaseline =
  | { kind: "silentInitial" }
  | { kind: "sourceLess" }
  | { kind: "known"; provider: string; model: string; thought: string };

/**
 * 归约函数直接接收当前投影（原子路径上是候选），没有独立的状态容器。
 * 这里集中定义快照、侧表和跨领域索引操作；字段的复制与采纳由 owner 的同一事务负责。
 */
export abstract class ProjectionContext {
  snapshot: ConversationSnapshot;
  // reducer 内部的 rowId 查找必须与 rows.window 同步；冷恢复过去每次 find 都扫描全表，
  // tool/turn 终态越多退化越明显。普通归约增量维护，rewind 才重建。
  rowIndexById: Map<number, number> = new TransactionalMap<number, number>();
  hydrationAccumulator: MutableConversationSnapshotAccumulator | null = null;
  nextRowId = 1;
  streamingTextRowId: number | null = null;
  streamingReasoningRowId: number | null = null;
  // output-token Continue 是同一 product turn 内的请求级恢复，不应泄漏成新的正文行。
  // 这里只保留上一条满足 length/zero-tool/视觉紧邻条件的 text row，任何真实边界都会清空。
  outputContinuationTextRowId: number | null = null;
  // 上一条取出的 guide 之后还没有出现主模型 step：同一次取出的后续 guide 并入它开启的工作段。
  guideDrainOpen = false;
  toolRowIdByCallId: Map<string, number> = new TransactionalMap<string, number>();
  latestListAppsSnapshot = new Map<number, CuaAppIdentity>();
  // snapshot 是权威状态；该 Set 只是 TurnComplete 缺终态兜底的派生索引，避免每轮扫描全表。
  openForegroundToolCallIds = new Set<string>();
  fileToolInputPreviewByCallId = new Map<string, FileToolInputPreviewState>();
  liveSubagentStopControlByChildId = new Map<
    string,
    { taskId: string; executionId: string }
  >();
  subagentRowIdByAgentId = new Map<string, number>();
  // 完成数不能取有界预览；保留身份、终态、水位及持久来源，随投影事务提交并从权威事实重建。
  subagentOutcomeByChildId: Map<
    string,
    { status: string; endedAt: number; parentMessageIds?: readonly string[] }
  > = new TransactionalMap();
  workflowOutcomeByRunId: Map<
    string,
    { status: string; sequence: number; replayedSequence?: number }
  > = new TransactionalMap();
  workflowChildSessionIds: Map<string, true> = new TransactionalMap();
  completedActivityTotal = 0;

  hookRowIdByInvocationId = new Map<string, number>();
  // resume SessionStart 没有 turnId；先保留在 CLI projection，下一条真实 user-intent
  // TurnStarted 到达后再分配 rowId/turnId。不得构造 session-hooks:* synthetic turn。
  pendingSessionHookInvocations = new Map<string, PendingSessionHookInvocation>();
  // rewind 后 async Hook 的 terminal 仍可能迟到；保留 invocation 墓碑，避免被删旧分支
  // 因找不到原 row 而被 terminal-only 兼容路径重新 append。
  rewoundHookInvocationIds = new Set<string>();
  // 冷恢复 transcript 可能含旧版本先发布、后持久化失败的 ghost child。store seed 后
  // 必须持续排除，而不是只覆盖一次 snapshot；否则下一条无关事件会从历史 row 再物化它。
  invalidSubagentChildSessionIds = new Set<string>();
  // rowId → 权威 messageId 侧表。forkAssistant/editUserQuery 的命令载荷用 rowId
  // 定位，但旧 fork/rewind operations 用 messageId（history target）——桥接层经本表翻译。
  // 不进 row schema（客户端只发 rowId，messageId 是服务端内部锚点，避免污染冻结的行结构）。
  messageIdByRowId: Map<number, string> = new TransactionalMap<number, string>();
  // Continue 复用 rowId 后，动作锚点推进到最后一条 assistant message；旧 partial messageId
  // 仍需能命中同一 row，供 compact coverage、rewind 和整轮文件事实恢复使用。
  outputContinuationRowIdByMessageId = new Map<string, number>();
  entityIdByRowId: Map<number, string> = new TransactionalMap<number, string>();
  // canonical command target 只按稳定实体身份寻址；rowId 仅是本次 materialization 的
  // transient lookup，刷新/replay 后变化也不会改变 target identity。
  editTargetByEntityId: Map<string, ConversationEditTarget> = new TransactionalMap<
    string,
    ConversationEditTarget
  >();
  currentEditableEntityId: string | null = null;
  stableCompactCoverageBoundaryRowId: number | null = null;
  turnHeaderRowIdByTurnId: Map<string, number> = new TransactionalMap<string, number>();
  compactMarkerRowIdByOperationId = new Map<string, number>();
  // goal verify boundary 身份 = targetId_goalIteration
  // （verificationId 仅 attempt alias——同 iteration 重试携带新 verificationId，
  // 旧实现按 verificationId keying 会长出第二个 marker）。
  goalVerifyMarkerRowIdByLifecycleKey = new Map<string, number>();
  // queue drain 在同一 runtimeTurn 内切出新的
  // product turn。runtimeTurnId → 当前 productTurnId 映射；后续事件行经 turnIdOf
  // 归入最新 productTurn。steer（guide）不切轮，内联当前轮。
  productTurnIdByRuntimeTurnId: Map<string, string> = new TransactionalMap<
    string,
    string
  >();
  runtimeTurnIdByProductTurnId: Map<string, string> = new TransactionalMap<
    string,
    string
  >();
  productTurnSplitOrdinalByRuntimeTurnId = new Map<string, number>();
  currentProductTurnStartedAtMs: number | null = null;
  // Highspeed 分享需要的真实耗时由 CLI 事件聚合，避免 renderer 离场后丢失拆分数据。
  highspeedModelDurationByTurnId = new Map<string, number>();
  highspeedToolIntervalsByTurnId = new Map<string, Map<string, HighspeedToolInterval>>();
  // 投递语义侧表：TurnSteerQueued 时按事件 payload（或 followupMode 兜底）记录，
  // drain 时决定切轮 vs 内联；账本落地后以账本为准。
  deliveryByPendingInputId = new Map<string, "guide" | "queue">();
  currentTurnId: string | null = null;
  // 当前 runtime turn 是否由 model-only TurnStarted 建立（manual /compact、
  // goal continuation 等维护 turn）。SessionStart 摘要的 pending 归位不得以维护
  // turn 为收口目标，必须等下一条 user-visible 真实 turn。
  currentTurnStartedModelOnly = false;
  // contextWindow=null 时协议不暴露分母与已用量，但 reducer 仍需保留最新 context 用量，
  // 以便 registry 后续恢复已知容量时原子重建 usage，而不是错误归零。
  contextWindowState: ContextWindowProjectionState = {
    maxTokens: null,
    touchedByEvent: false,
    hasUsageEvent: false,
    usedTokens: 0,
  };
  // modelChange marker 在「下一个 turn 开始时」生成。
  // silentInitial 保持普通 Main 首轮静默；sourceLess 表示显式 ∅→X；known 保存上一轮
  // 实际使用的 provider/model。thought 只随基线记录，不触发模型身份变化。
  lastTurnModel: TurnModelBaseline = { kind: "silentInitial" };
  // 新建 worktree 会话：WorktreeCreated 先于首轮到达，暂存到首个 TurnStarted 时在轮顶落行
  // （docs/git/worktree.md §6.6.4）。已有轮次（fork 子会话）时直接落在当前轮尾。
  pendingWorktreeCreated: { event: SessionEvent; payload: WorktreeCreatedPayload } | null =
    null;
  // 种子守卫：事件（权威日志）触碰过的 config 区块不再接受种子覆盖。
  configModelTouchedByEvent = false;
  // 旧 ModelSelected 不含能力集合；独立守卫允许 runtime seed 补齐旧日志，
  // 又避免后续种子覆盖新事件已原子发布的模型能力。
  configThoughtLevelsTouchedByEvent = false;
  configModeTouchedByEvent = false;
  // assistant 守恒：非运行期拒收的正文流计数（gateway 据此置 stale）。
  droppedContentStreamEventCount = 0;
  // 读取期 legacy fallback 必须可观测；否则 normalizer 缺字段后仍会退化为“可见但不可寻址”。
  normalizationDiagnostics: ConversationNormalizationDiagnostic[] = [];

  constructor(sessionId: string, logEpoch: string) {
    this.snapshot = {
      ...createInitialConversationSnapshot(sessionId, logEpoch),
      completedActivityCount: 0,
      latestFileChanges: null,
    };
  }

  /** messageId → rowId 反查（messageIdByRowId 的逆向线性扫描；行数有界，无需额外索引）。 */
  rowIdForMessageId(messageId: string): number | null {
    const continuationRowId = this.outputContinuationRowIdByMessageId.get(messageId);
    if (continuationRowId !== undefined) return continuationRowId;
    for (const [rowId, mid] of this.messageIdByRowId) {
      if (mid === messageId) return rowId;
    }
    return null;
  }

  /**
   * real-user row 的展示身份与命令身份必须原子登记。
   * TurnSteerDrained 曾只写 messageId/entityId，漏写 edit target，
   * 导致 UI action 与 editUserQuery resolver 对同一行得出相反结论。
   */
  registerCanonicalUserRowTarget(
    rowId: number,
    entityId: string,
    editTarget?: ConversationEditTarget,
  ): void {
    this.entityIdByRowId.set(rowId, entityId);
    if (!editTarget) return;
    this.messageIdByRowId.set(rowId, editTarget.transcriptMessageId);
    this.editTargetByEntityId.set(entityId, editTarget);
  }

  setApiRetry(apiRetry: ApiRetryState | null): ConversationDelta[] {
    const current = this.snapshot.control.apiRetry;
    if (
      current === apiRetry ||
      (current !== null &&
        apiRetry !== null &&
        current.attempt === apiRetry.attempt &&
        current.maxAttempts === apiRetry.maxAttempts &&
        current.nextRetryAt === apiRetry.nextRetryAt &&
        current.reasonCode === apiRetry.reasonCode)
    ) {
      return [];
    }
    return [
      {
        op: "state.updated",
        patch: this.controlPatch({ apiRetry }),
      },
    ];
  }

  acceptsActiveModelEvent(event: SessionEvent): boolean {
    return this.isRunning() && this.matchesCurrentModelTurn(event);
  }

  matchesCurrentModelTurn(event: SessionEvent): boolean {
    // stop/新一轮后旧请求可能迟到；仅凭 session 级状态会让旧 turn 的
    // retry/progress 或缓存观测覆盖当前输入栏。当前 runtime turn 已知时必须按 turnId 隔离。
    return (
      this.currentTurnId === null ||
      event.turnId === undefined ||
      String(event.turnId) === this.currentTurnId
    );
  }

  // turn 终态收口所有 foreground 未终态 tool row（迟到终态不复活由 isRunning 闸保证）；
  // `only` 让 stream recovery 只收口未定稿的那一部分。
  closeOpenToolRows(
    event: SessionEvent,
    status: "cancelled" | "error",
    only?: (row: ToolCallRow) => boolean,
  ): ConversationDelta[] {
    if (this.openForegroundToolCallIds.size === 0) return [];
    const openRows: ToolCallRow[] = [];
    for (const toolCallId of this.openForegroundToolCallIds) {
      const row = this.findToolRow(toolCallId);
      // 派生索引不能成为第二份权威状态；收口前始终以当前 snapshot row 复核。
      if (!row || !this.isOpenForegroundToolRow(row)) continue;
      if (only && !only(row)) continue;
      openRows.push(row);
    }
    if (openRows.length === 0) return [];
    // Set 可能因迟到 reopen 改变插入顺序；rowId 单调递增，排序后保持旧 timeline delta 顺序。
    if (openRows.length > 1) {
      openRows.sort((left, right) => left.rowId - right.rowId);
    }
    const deltas: ConversationDelta[] = [];
    const closedToolCallIds = new Set<string>();
    for (const row of openRows) {
      const next: ToolCallRow = {
        ...row,
        status,
        inputText: `${row.inputText ?? ""}${this.takePendingStreamingToolInput(row.toolCallId)}`,
        endedAt: this.ms(event),
      };
      delete next.approvalInteractionId;
      if (status === "error") {
        // executor 早退或事件缺失时，旧投影只在 stop 路径收口工具；
        // success/error turn 会留下运行态行，cold snapshot 缺 header 后被 UI 误判为 thinking。
        next.error = {
          code: "fault.runtime.toolLifecycleIncomplete",
          message: "Tool call ended without a terminal event.",
        };
      } else {
        delete next.error;
      }
      closedToolCallIds.add(row.toolCallId);
      deltas.push({ op: "row.upserted", row: next });
    }

    const pendingInteractions = this.snapshot.pendingInteractions.filter(
      (interaction) =>
        !(
          (interaction.payload.kind === "permission" ||
            interaction.payload.kind === "userInput" ||
            interaction.payload.kind === "pluginInstall") &&
          typeof interaction.payload.toolCallId === "string" &&
          closedToolCallIds.has(interaction.payload.toolCallId)
        ),
    );
    if (pendingInteractions.length !== this.snapshot.pendingInteractions.length) {
      deltas.push({ op: "state.updated", patch: { pendingInteractions } });
    }
    return deltas;
  }

  isOpenForegroundToolRow(row: ToolCallRow): boolean {
    return (
      row.backgrounded !== true &&
      (row.status === "inputStreaming" ||
        row.status === "pendingApproval" ||
        row.status === "running")
    );
  }

  takePendingStreamingToolInput(toolCallId: string): string {
    const state = this.fileToolInputPreviewByCallId.get(toolCallId);
    this.fileToolInputPreviewByCallId.delete(toolCallId);
    return state?.pendingAppend ?? "";
  }

  prospectiveSubagentRow(
    row: ConversationRow,
    reduced: readonly ConversationDelta[],
    startIndex: number,
  ): SubagentRow | null {
    let prospective: ConversationRow | null = row;
    for (let index = startIndex; index < reduced.length && prospective; index += 1) {
      const delta = reduced[index]!;
      switch (delta.op) {
        case "row.appended":
        case "state.updated":
        case "pluginUi.resourceUpdated":
        case "pluginUi.resourceListChanged":
        case "pluginUi.instanceClosed":
        case "pluginUi.appToolCall":
        // 非行 op：改不了这一行的 prospective 形态。
        case "workflowRun.updated":
        case "workflowRun.removed":
          break;
        case "row.upserted":
          if (delta.row.rowId === prospective.rowId) prospective = delta.row;
          break;
        case "row.delta":
          if (
            delta.rowId === prospective.rowId &&
            delta.path === "summaryText" &&
            prospective.kind === "subagent"
          ) {
            prospective = {
              ...prospective,
              summaryText: prospective.summaryText + delta.append,
            };
          }
          break;
        case "row.removed":
          if (prospective.rowId >= delta.fromRowId) prospective = null;
          break;
        default: {
          const exhaustiveDelta: never = delta;
          return exhaustiveDelta;
        }
      }
    }
    return prospective?.kind === "subagent" ? prospective : null;
  }

  // ── 内部工具 ──

  // goal 传 undefined = 不动 goal；传 null/对象 = 随本 patch 一并替换。
  // queue 传 undefined = 不动 queue；held 派生（heldQueueInputRequiresChoice）依赖
  // queue.items.length + autoDrain，所以 control/queue 变化时同步重算 inputRouting。
  // availability 不在这里算：它在物化时从本事件归约后的完整状态派生（materializeCommandRowActions）。
  controlPatch(
    control: Partial<SessionControl>,
    goal?: GoalState | null,
    queue?: ConversationSnapshot["queue"],
  ): StatePatch {
    const next: SessionControl = { ...this.snapshot.control, ...control };
    const context = availabilityContextOf({
      control: next,
      goal: goal === undefined ? this.snapshot.goal : goal,
      queue: queue ?? this.snapshot.queue,
      pendingInteractions: this.snapshot.pendingInteractions,
    });
    return {
      control: next,
      ...(goal === undefined ? {} : { goal }),
      ...(queue === undefined ? {} : { queue }),
      inputRouting: computeInputRouting(context, this.snapshot.config.followupMode),
    };
  }

  // queue 单独变化时的 patch：queue 长度/autoDrain 影响 held 派生 → 同步重算 inputRouting。
  queuePatch(queue: ConversationSnapshot["queue"]): StatePatch {
    const context = availabilityContextOf({ ...this.snapshot, queue });
    return {
      queue,
      inputRouting: computeInputRouting(context, this.snapshot.config.followupMode),
    };
  }

  turnHeaderForEvent(event: SessionEvent): TurnHeaderRow | undefined {
    const rowId = this.turnHeaderRowIdByTurnId.get(this.turnIdOf(event));
    if (rowId === undefined) return undefined;
    const row = this.findRow(rowId);
    return row?.kind === "turnHeader" ? row : undefined;
  }

  markStableForkAssistant(event: SessionEvent): ConversationDelta[] {
    const turnId = this.turnIdOf(event);
    const rows = this.snapshot.rows.window;
    const headerRowId = this.turnHeaderRowIdByTurnId.get(turnId);
    const headerIndex = headerRowId === undefined ? undefined : this.rowIndexById.get(headerRowId);
    const startIndex = headerIndex === undefined ? 0 : headerIndex + 1;
    let row: AssistantTextRow | undefined;
    // 性能问题根因：旧实现每个成功 turn 都复制并反转完整历史 rows，冷恢复会累积为
    // 近似 O(turns * rows) 的分配与扫描。当前 turn 的行只会出现在自身 header 之后。
    for (let index = rows.length - 1; index >= startIndex; index -= 1) {
      const candidate = rows[index];
      if (candidate?.kind !== "assistantText" || candidate.turnId !== turnId) continue;
      row = candidate;
      break;
    }
    if (!row || !this.messageIdByRowId.has(row.rowId)) return [];
    return [
      {
        op: "row.upserted",
        row: {
          ...row,
          state: "complete",
          actions: { ...row.actions, canFork: true },
        },
      },
    ];
  }

  isRunning(): boolean {
    const phase = this.snapshot.control.phase;
    return phase === "running" || phase === "prewarming";
  }

  openAssistantSegments(): Partial<
    Record<"text" | "reasoning", CanonicalOpenSegmentIdentity>
  > {
    const segments: Partial<Record<"text" | "reasoning", CanonicalOpenSegmentIdentity>> = {};
    const text = this.openSegmentIdentity(this.streamingTextRowId);
    const reasoning = this.openSegmentIdentity(this.streamingReasoningRowId);
    if (text) segments.text = text;
    if (reasoning) segments.reasoning = reasoning;
    return segments;
  }

  openSegmentIdentity(rowId: number | null): CanonicalOpenSegmentIdentity | null {
    if (rowId === null) return null;
    const entityId = this.entityIdByRowId.get(rowId);
    if (!entityId) return null;
    return {
      entityId,
      transcriptMessageId: this.messageIdByRowId.get(rowId) ?? null,
    };
  }

  rowBase(event: SessionEvent, turnId: string, entityId = String(event.id)) {
    const rowId = this.nextRowId++;
    this.entityIdByRowId.set(rowId, entityId);
    return {
      rowId,
      turnId,
      entityId,
      productTurnId: turnId,
      visibility: "visible" as const,
      createdAt: this.ms(event),
      createdAtSeq: event.sequenceNumber,
    };
  }

  turnIdOf(event: SessionEvent): string {
    const runtimeTurnId = String(event.turnId ?? this.currentTurnId ?? "turn-unknown");
    // queue drain 切轮后，同一 runtimeTurn 的后续事件行归入最新 productTurn。
    return this.productTurnIdByRuntimeTurnId.get(runtimeTurnId) ?? runtimeTurnId;
  }

  ms(event: SessionEvent): number {
    return event.timestamp.getTime();
  }

  findRow(rowId: number): ConversationRow | undefined {
    const index = this.rowIndexById.get(rowId);
    return index === undefined ? undefined : this.snapshot.rows.window[index];
  }

  updateRowIndexAfterImmutableApply(
    previousRowsLength: number,
    deltas: readonly ConversationDelta[],
  ): void {
    if (deltas.some((delta) => delta.op === "row.removed")) {
      // 重建的索引直接用 TransactionalMap：之后的原子事件共享它，而不是先退回普通 Map 再复制一次。
      this.rowIndexById = new TransactionalMap<number, number>(
        this.snapshot.rows.window.map((row, index) => [row.rowId, index]),
      );
      return;
    }
    let nextIndex = previousRowsLength;
    for (const delta of deltas) {
      if (delta.op !== "row.appended") continue;
      this.rowIndexById.set(delta.row.rowId, nextIndex);
      nextIndex += 1;
    }
  }

  findToolRow(toolCallId: string): ToolCallRow | undefined {
    const rowId = this.toolRowIdByCallId.get(toolCallId);
    if (rowId === undefined) return undefined;
    const row = this.findRow(rowId);
    return row?.kind === "toolCall" ? row : undefined;
  }

  stringPayload(payload: Record<string, unknown>, key: string): string | undefined {
    const value = payload[key];
    return typeof value === "string" && value.length > 0 ? value : undefined;
  }
}

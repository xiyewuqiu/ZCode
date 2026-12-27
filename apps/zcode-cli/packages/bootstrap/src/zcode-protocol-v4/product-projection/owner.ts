import { SessionEventType, type ModelStreamingPayload, type SessionEvent } from "@zcode/contracts";
import { readAgentTeamEventFact, type AgentTeamMemberFact } from "@zcode/core";
import { ZCODE_FILE_STREAMING_TOOL_INPUT_PREVIEW_MIN_INTERVAL_MS } from "@zcode/shared";
import {
  applyConversationDeltas,
  applyConversationDeltasMutable,
  createMutableConversationSnapshotAccumulator,
  type ConversationDelta,
  type ConversationRow,
  type ConversationRowTarget,
  type ConversationSnapshot,
  type TurnHeaderRow,
} from "@zcode/shared/zcode-protocol-v4";
import {
  normalizeConversationEvent,
  type ConversationNormalizationDiagnostic,
} from "../event-normalizer.js";
import { clearSettledOutputPreviews } from "../product-projection-bash-progress.js";
import { deltaBumpsRevision } from "../projection-state.js";
import { appendActivityDeltas } from "./activity.js";
import { materializeCommandRowActions } from "./command-actions.js";
import { resolveRowActionTarget, resolveStableForkCandidate } from "./command-targets.js";
import { ProjectionContext } from "./context.js";
import { onFileChanges } from "./history.js";
import { reduce } from "./reduce.js";
import {
  seedConfig,
  seedSharedContextImport,
  seedSubagents,
  seedUsage,
  seedWorkflowActivityHistory,
} from "./seeds.js";
import {
  onAssistantFeedbackUpdated,
  onHighspeedMetricsUpdated,
  onTurnExecutionModelFallback,
} from "./streaming.js";
import {
  materializeSubagentProjection,
  shouldMaterializeSubagentProjection,
} from "./subagent-summary.js";
import { TransactionalMap, settleTransactions, shareForTransaction } from "./transactional-map.js";
import type {
  ConversationEditTarget,
  ConversationRowTargetAction,
  ConversationRowTargetResolution,
  SessionConfigSeed,
  SessionSubagentsSeed,
  SessionUsageSeed,
  StableForkCandidateResolution,
} from "./types.js";

export class ProductProjection extends ProjectionContext {
  constructor(sessionId: string, logEpoch: string) {
    super(sessionId, logEpoch);
  }

  getSnapshot(): ConversationSnapshot {
    return this.snapshot;
  }

  /** 生命周期状态独立于 run phase；更新必须推进水位，避免旧 base 漏掉门禁。 */
  setRuntimeInitialization(
    state: NonNullable<ConversationSnapshot["runtimeInitialization"]>,
    minimumSeq = this.snapshot.seq + 1,
    minimumRevision = this.snapshot.revision + 1,
  ): void {
    this.snapshot = {
      ...this.snapshot,
      runtimeInitialization: state,
      seq: Math.max(this.snapshot.seq, minimumSeq),
      revision: Math.max(this.snapshot.revision, minimumRevision),
    };
  }

  /** 原 admission owner 的当前事实；不改变 CAS revision，也不作为冷启动恢复队列。 */
  setPendingCommands(
    pendingCommands: ConversationSnapshot["pendingCommands"],
    minimumSeq = 0,
  ): ConversationDelta[] {
    this.snapshot = {
      ...this.snapshot,
      pendingCommands,
      seq: Math.max(this.snapshot.seq + 1, minimumSeq),
    };
    return [{ op: "state.updated", patch: { pendingCommands } }];
  }

  /** assistant 守恒：被拒收的正文流事件数（>0 = 投影可能缺段，需重 hydration）。 */
  getDroppedContentStreamEventCount(): number {
    return this.droppedContentStreamEventCount;
  }

  getNormalizationDiagnostics(): readonly ConversationNormalizationDiagnostic[] {
    return this.normalizationDiagnostics;
  }

  /**
   * 是否为对已打开流式行的追加：是则返回用于估算增量的追加文本（文件工具节流期间为空串），否则返回
   * null。有两个使用方：publisher 的有界增量估算（null 时走候选快照精确校验），以及
   * applyEventInternal 的 actions 物化准入（docs/v4-refactor/02-projection.md「命令 actions 的物化
   * 时机」）。放宽这里的判定时，必须同时满足后者的约束。
   */
  establishedStreamingAppend(event: SessionEvent): string | null {
    if (event.type !== SessionEventType.ModelStreaming || !this.isRunning()) return null;
    const payload = event.payload as ModelStreamingPayload;
    if (payload.kind === "text_delta" && this.streamingTextRowId !== null) return payload.delta;
    if (payload.kind === "reasoning_delta" && this.streamingReasoningRowId !== null) {
      return payload.delta;
    }
    if (
      payload.kind === "tool_input_delta" &&
      this.toolRowIdByCallId.has(String(payload.toolCallId))
    ) {
      const state = this.fileToolInputPreviewByCallId.get(String(payload.toolCallId));
      if (state) {
        if (
          state.lastPublishedAt !== null &&
          this.ms(event) - state.lastPublishedAt <
            ZCODE_FILE_STREAMING_TOOL_INPUT_PREVIEW_MIN_INTERVAL_MS
        ) {
          return "";
        }
        // 上界估算必须包含窗口内累计 suffix；只算当前 delta 会低估下一份 wire snapshot。
        return `${state.pendingAppend}${payload.delta}`;
      }
      return payload.delta;
    }
    return null;
  }

  seedConfig(seed: SessionConfigSeed): void {
    seedConfig(this, seed);
  }

  seedSharedContextImport(
    source: ConversationSnapshot["sharedContextImport"] | null | undefined,
  ): void {
    seedSharedContextImport(this, source);
  }

  seedUsage(seed: SessionUsageSeed): void {
    seedUsage(this, seed);
  }

  seedWorkflowActivityHistory(
    seed: import("@zcode/contracts").DynamicWorkflowActivityHistory | null,
  ): void {
    seedWorkflowActivityHistory(this, seed);
  }

  seedSubagents(seed: SessionSubagentsSeed): void {
    seedSubagents(this, seed);
  }

  /**
   * rowId → 权威 messageId。桥接层执行 forkAssistant/editUserQuery 时把命令载荷的
   * 内部 rowId 翻译成 core 需要的 messageId。未知 rowId（非 assistant/user 行、
   * 或迟到）返回 null，桥接层据此回 rejected。
   */
  getMessageIdForRow(rowId: number): string | null {
    return this.messageIdByRowId.get(rowId) ?? null;
  }

  getEntityIdForRow(rowId: number): string | null {
    return this.entityIdByRowId.get(rowId) ?? null;
  }

  resolveEditTarget(rowId: number): ConversationEditTarget | null {
    if (!this.isLatestEditableUserRow(rowId)) return null;
    const entityId = this.entityIdByRowId.get(rowId);
    return entityId ? this.resolveEditTargetByEntityId(entityId) : null;
  }

  resolveEditTargetByEntityId(entityId: string): ConversationEditTarget | null {
    if (entityId !== this.currentEditableEntityId) return null;
    const target = this.editTargetByEntityId.get(entityId);
    return target ? { ...target, intent: { ...target.intent } } : null;
  }

  /**
   * V3 行动作的唯一解析器。展示 rowId 与稳定 entityId 必须同时命中当前 projection；
   * action 可用性直接读取同一次 materialization 生成的 row.actions，handler/preview
   * 不得再各自按位置、phase 或文本重算。
   */
  resolveRowActionTarget(
    target: ConversationRowTarget,
    action: ConversationRowTargetAction,
  ): ConversationRowTargetResolution {
    return resolveRowActionTarget(this, target, action);
  }

  /**
   * 文件摘要撤销以 turn rowId 为入口，服务端解析同一 product turn 内所有
   * messageId，覆盖多段 assistant / 多个 checkpoint；UI 不暴露内部 messageId。
   */
  getMessageIdsForTurnRow(rowId: number): string[] {
    const row = this.findRow(rowId);
    if (!row) return [];
    const messageIds = new Set<string>();
    const runtimeTurnId = this.runtimeTurnIdByProductTurnId.get(row.turnId);
    // Bug 原因：model-only turn 不生成可见 userInput row，过去只扫描 row 会漏掉
    // checkpoint 使用的隐藏 user messageId。新 turn 有持久消息时 productTurnId
    // 就是该 messageId；把它作为精确锚点后无需扩大 runtime turn 的兜底范围。
    if (runtimeTurnId && runtimeTurnId !== row.turnId) {
      messageIds.add(row.turnId);
    }
    for (const candidate of this.snapshot.rows.window) {
      if (candidate.turnId !== row.turnId) continue;
      const messageId = this.messageIdByRowId.get(candidate.rowId);
      if (messageId) messageIds.add(messageId);
    }
    for (const [messageId, continuationRowId] of this.outputContinuationRowIdByMessageId) {
      const continuationRow = this.findRow(continuationRowId);
      if (continuationRow?.turnId === row.turnId) messageIds.add(messageId);
    }
    return [...messageIds];
  }

  /**
   * core 侧强校验：
   * rowId 是否为其所属 productTurn 的最后一段 assistantText。UI（平铺后）已只在
   * 最后段暴露 fork 入口，这里是防御闸——直接命令面/旧客户端不得 fork 中间段。
   */
  isLatestAssistantSegmentRow(rowId: number): boolean {
    const row = this.findRow(rowId);
    if (row?.kind !== "assistantText") return false;
    for (let index = this.snapshot.rows.window.length - 1; index >= 0; index -= 1) {
      const candidate = this.snapshot.rows.window[index]!;
      if (candidate.kind === "assistantText" && candidate.turnId === row.turnId) {
        return candidate.rowId === rowId;
      }
    }
    return false;
  }

  /**
   * running fork 的同步投影闸门：这里只解析 row/product-turn 与 message 边界；完整
   * orderedMessageIds 由 host 再用 session store 权威顺序补齐并持久化 anchor。
   */
  resolveStableForkCandidate(rowId: number): StableForkCandidateResolution {
    return resolveStableForkCandidate(this, rowId);
  }

  /** latestAssistantRetryOnly：retry 只能指向全时间线最新且有 realUser cause 的 assistantText。 */
  isLatestRetryAssistantRow(rowId: number): boolean {
    const row = this.findRow(rowId);
    return Boolean(
      row?.kind === "assistantText" &&
      row.actions?.canRetry === true &&
      this.messageIdByRowId.has(rowId),
    );
  }

  /** latestQueryEditOnly：只有当前投影里的最后一条 realUser userInput row 可 edit。 */
  isLatestEditableUserRow(rowId: number): boolean {
    const row = this.findRow(rowId);
    return Boolean(
      row?.kind === "userInput" &&
      row.origin === "realUser" &&
      row.actions?.canEdit === true &&
      this.messageIdByRowId.has(rowId),
    );
  }

  /** rowId → product turnId（命令层 running edit 在无 assistant anchor 时回查 store 用）。 */
  getTurnIdForRow(rowId: number): string | null {
    return this.findRow(rowId)?.turnId ?? null;
  }

  /** 应用一个权威事件，返回该事件产生的 delta 序列（可能为空）。 */
  applyEvent(event: SessionEvent): ConversationDelta[] {
    return this.applyEventInternal(event, true);
  }

  /**
   * 冷恢复批量路径只允许在尚未发布的候选 projection 上使用。begin 后 rows.window
   * 原地推进，避免每个事件复制增长数组；publisher 在完整校验通过前不会 adopt 候选。
   */
  beginHydrationReplay(): void {
    if (this.hydrationAccumulator) throw new Error("hydration replay already active");
    // 冷恢复只能重建展示，历史 spawn 不能重新授予内存执行的停止能力。
    this.liveSubagentStopControlByChildId.clear();
    this.hydrationAccumulator = createMutableConversationSnapshotAccumulator(this.snapshot);
    this.snapshot = this.hydrationAccumulator.snapshot;
    this.rowIndexById = this.hydrationAccumulator.rowIndexById;
  }

  applyHydrationEvent(event: SessionEvent): ConversationDelta[] {
    if (!this.hydrationAccumulator) throw new Error("hydration replay is not active");
    return this.applyEventInternal(event, false);
  }

  /**
   * 把批量期间延迟的 command actions 收敛到当前快照。actions 是同一 reducer 的派生
   * materialization，不单独递增 revision；触发它变化的结构/guard 事件已经记账。
   */
  completeHydrationReplay(): ConversationDelta[] {
    if (!this.hydrationAccumulator) throw new Error("hydration replay is not active");
    const deltas = this.materializeCommandRowActions([]);
    applyConversationDeltasMutable(this.hydrationAccumulator, deltas);
    this.hydrationAccumulator = null;
    // 批量回放期间 rowIndexById 与 accumulator 共用同一个普通 Map（mutable apply 直接改它）。结束后换成
    // TransactionalMap，保持“hydration 之外共享表始终是 TransactionalMap”（02-projection「原子事件事务」）。
    this.rowIndexById = new TransactionalMap(this.rowIndexById);
    return deltas;
  }

  /**
   * 任意 rowId → 其所属 turn 的 rewind 锚点 messageId。新 live/cold user row 都应
   * 直接携持久 user messageId；同 turn assistant 只保留为旧事件兼容 fallback。
   * `canEdit` 不允许依赖该 fallback，必须由 user row 自身的 exact target 驱动。
   */
  getTurnRewindAnchor(rowId: number): string | null {
    return this.rewindAnchorForRows(this.snapshot.rows.window, rowId);
  }

  private rewindAnchorForRows(rows: readonly ConversationRow[], rowId: number): string | null {
    const row = rows.find((candidate) => candidate.rowId === rowId);
    if (!row) return null;
    const turnId = row.turnId;
    for (const [candidateRowId, messageId] of this.messageIdByRowId) {
      const candidate = rows.find((item) => item.rowId === candidateRowId);
      if (candidate && candidate.turnId === turnId) return messageId;
    }
    return null;
  }

  private applyEventInternal(
    event: SessionEvent,
    materializeActions: boolean,
  ): ConversationDelta[] {
    // 在归约及侧表写入之前隔离迟到的其他会话结果，不能只过滤最终的 usage/team 字段。
    if (
      String(event.sessionId) !== this.snapshot.sessionId &&
      (event.type === SessionEventType.ModelRequest ||
        event.type === SessionEventType.ModelSelected ||
        event.type === SessionEventType.ModelComplete ||
        event.type === SessionEventType.CompactStarted ||
        event.type === SessionEventType.CompactCompleted ||
        event.type === SessionEventType.CompactFailed ||
        event.type === SessionEventType.SubagentSpawned ||
        event.type === SessionEventType.SubagentMessage ||
        event.type === SessionEventType.SubagentStopped)
    ) return [];
    if (event.type === SessionEventType.SubagentSpawned) {
      const childSessionId = this.stringPayload(
        event.payload as Record<string, unknown>,
        "childSessionId",
      );
      // live spawn 已经过 core persist-before-publish 闸门；若它是旧 ghost 的合法 resume，
      // 以新事件恢复资格。hydration 期间 seed 尚未建立排除集合，不会误放历史引用。
      if (childSessionId) this.invalidSubagentChildSessionIds.delete(childSessionId);
    }
    const runtimeTurnId = String(event.turnId ?? this.currentTurnId ?? "turn-unknown");
    const productTurnId =
      event.type === SessionEventType.TurnStarted
        ? undefined
        : (this.productTurnIdByRuntimeTurnId.get(runtimeTurnId) ?? runtimeTurnId);
    // 在归约前取，与 publisher 快路径（ingest）对同一状态判定“是否为已打开流式行的追加”。
    const streamingAppend = materializeActions && this.establishedStreamingAppend(event) !== null;
    const firstNewRowId = this.nextRowId;
    const reduced =
      event.type === SessionEventType.CheckpointCreated ||
      event.type === SessionEventType.WorkspaceFileChangeSummary
        ? onFileChanges(this, event)
        : event.type === SessionEventType.AssistantFeedbackUpdated
          ? onAssistantFeedbackUpdated(this, event)
          : event.type === SessionEventType.HighspeedMetricsUpdated
            ? onHighspeedMetricsUpdated(this, event)
            : event.type === SessionEventType.TurnExecutionModelFallback
              ? onTurnExecutionModelFallback(this, event)
              : (() => {
                  const fact = normalizeConversationEvent(event, {
                    productTurnId,
                    openAssistantSegments: this.openAssistantSegments(),
                  });
                  this.normalizationDiagnostics.push(...fact.diagnostics);
                  return reduce(this, fact);
                })();
    // 只有真实输入已接纳才收起上一轮结束明细；保留权威记录和运行项，供目录与冷恢复使用。
    // Goal/Todo 属于会话常驻状态，不随 Activity 的展示阶段变化。
    const hasNewUserInput = reduced.some(
      (delta) =>
        (delta.op === "row.upserted" || delta.op === "row.appended") &&
        delta.row.kind === "userInput" &&
        delta.row.origin === "realUser" &&
        delta.row.rowId >= firstNewRowId,
    );
    if (hasNewUserInput) {
      const runningChildren = new Set(
        this.snapshot.subagents?.running.map((item) => item.childSessionId),
      );
      reduced.push({
        op: "state.updated",
        patch: {
          activitySummaryDismissed: {
            at: this.ms(event),
            workIds: this.snapshot.backgroundWorks
              .filter((work) => work.status !== "running")
              .map((work) => work.workId),
            subagentIds: (this.snapshot.subagents?.childSessionIds ?? []).filter(
              (id) => !runningChildren.has(id),
            ),
            workflowRunIds: [...this.workflowOutcomeByRunId]
              .filter(([, run]) => run.status !== "running" && run.status !== "pending")
              .map(([runId]) => runId),
          },
        },
      });
    }
    // child 生命周期还会修改持久身份校验/停止控制侧表；重复行可无 delta，但合法 spawn
    // 仍须解除 cold seed 的幽灵排除，不能仅按可见行变化判断。
    const rewind = event.payload as {
      scope?: string;
      branchGeneration?: number;
      branchCutAfterMessageId?: string;
      removedMessageIds?: string[];
    };
    const removedMessageIds =
      event.type === SessionEventType.RewindTriggered &&
      (rewind.scope === "conversation" || rewind.scope === "both") &&
      rewind.branchGeneration !== undefined &&
      rewind.branchCutAfterMessageId !== undefined
        ? rewind.removedMessageIds
        : undefined;
    const teamFact = event.type === SessionEventType.SubagentSpawned ||
      event.type === SessionEventType.SubagentStopped || event.type === SessionEventType.SubagentMessage
      ? readAgentTeamEventFact(event) : undefined;
    const subagentDeltas =
      removedMessageIds !== undefined ||
      teamFact !== undefined ||
      event.type === SessionEventType.SubagentSpawned ||
      event.type === SessionEventType.SubagentStopped ||
      shouldMaterializeSubagentProjection(this, reduced)
        ? this.materializeSubagentProjection(reduced, removedMessageIds, teamFact,
            event.type === SessionEventType.SubagentSpawned
              ? this.stringPayload(event.payload as Record<string, unknown>, "childSessionId") : undefined)
        : [];
    // 接纳先于 TurnStarted；只在同一归约事务已有执行/队列事实或明确失败时移除，
    // 不能在 ACK 后补 pending，否则快速完成会留下永久幽灵条目。
    const payload = event.payload as {
      inputId?: string;
      sourceCommandId?: string;
      intent?: { sourceCommandId?: string };
    };
    const pendingCommandId =
      payload.inputId ?? payload.sourceCommandId ?? payload.intent?.sourceCommandId;
    const resolvesPending =
      event.type === SessionEventType.TurnStarted ||
      event.type === SessionEventType.TurnSteerQueued ||
      event.type === SessionEventType.TurnError ||
      event.type === SessionEventType.TurnComplete ||
      event.type === SessionEventType.CompactStarted ||
      event.type === SessionEventType.CompactCompleted ||
      event.type === SessionEventType.CompactFailed;
    const pendingCommands =
      resolvesPending && pendingCommandId
        ? this.snapshot.pendingCommands.filter((command) => command.commandId !== pendingCommandId)
        : this.snapshot.pendingCommands;
    const pendingDeltas: ConversationDelta[] =
      pendingCommands.length !== this.snapshot.pendingCommands.length
        ? [{ op: "state.updated", patch: { pendingCommands } }]
        : [];
    const reducedWithSubagents = [...reduced, ...subagentDeltas, ...pendingDeltas];
    // row、命令 target 与 actions 必须属于同一个 materialization transaction。
    // 旧实现只维护 side-map/最新行判断，UI action 由别处推断，cold/tool-only/failed
    // 轮会出现“入口可见但 target 不可解析”，新目标出现后旧入口也不会撤销。
    const deltas =
      materializeActions &&
      this.shouldMaterializeCommandRowActions(streamingAppend, reducedWithSubagents)
        ? [...reducedWithSubagents, ...this.materializeCommandRowActions(reducedWithSubagents)]
        : reducedWithSubagents;
    // 最近记录属于完整会话投影；前端尾部窗口和虚拟行卸载不能改变它。
    let latest = this.snapshot.latestFileChanges ?? null;
    if (deltas.some((delta) => delta.op === "row.removed")) {
      latest =
        applyConversationDeltas(this.snapshot, deltas).rows.window.findLast(
          (row): row is TurnHeaderRow =>
            row.kind === "turnHeader" && (row.fileChanges?.files ?? 0) > 0,
        ) ?? null;
    } else {
      for (const delta of deltas) {
        if (
          (delta.op === "row.upserted" || delta.op === "row.appended") &&
          delta.row.kind === "turnHeader" &&
          (delta.row.fileChanges?.files ?? 0) > 0 &&
          (!latest || delta.row.rowId >= latest.rowId)
        )
          latest = delta.row;
      }
    }
    if (latest !== (this.snapshot.latestFileChanges ?? null)) {
      deltas.push({ op: "state.updated", patch: { latestFileChanges: latest } });
    }
    appendActivityDeltas(this, deltas);
    const finalDeltas = this.attachRevision(clearSettledOutputPreviews(deltas));
    if (this.hydrationAccumulator) {
      applyConversationDeltasMutable(this.hydrationAccumulator, finalDeltas);
      this.snapshot.seq = event.sequenceNumber;
    } else {
      const previousRowsLength = this.snapshot.rows.window.length;
      this.snapshot = {
        ...applyConversationDeltas(this.snapshot, finalDeltas),
        seq: event.sequenceNumber,
      };
      this.updateRowIndexAfterImmutableApply(previousRowsLength, finalDeltas);
    }
    this.updateToolIndexesAfterDeltas(finalDeltas);
    return finalDeltas;
  }

  /**
   * 在独立候选投影上归约事件，校验通过后才原子提交。
   *
   * projection 超过 logical frame assembly 上限时，如果先修改当前实例再等
   * wire encoder 报错，权威内存态会永久停在“无法发 snapshot”的状态。拒绝、accept 抛错或
   * 归约抛错时，当前实例的所有状态（含与候选共享的大侧表）都不变，客户端仍可从最后一个
   * 可传输 snapshot 恢复。
   *
   * `accept` 同时拿到这条事件**实际产出**的 delta：有些事件类别可以只按 delta 的字节数给出
   * 一个可靠上界，不必把整份候选快照再序列化一遍（publisher 的 ingest 快路径）。传的是实际
   * 产出而不是预演，正是因为预演算不准——投影在 reducer 之上还叠了 subagent 镜像与命令
   * actions 的 materialization，少算一条就把 16MiB 闸门算松了。
   *
   * 按行/轮增长的八张侧表及三张完整活动索引不再复制，由候选与当前实例共享，在共享实例上开事务
   * （TransactionalMap）：拒绝、accept 抛错或归约抛错时回滚，接受时提交，逐张处理见
   * settleTransactions。效果与复制相同：拒绝后当前实例的这些表内容与迭代顺序都不变。其余字段照旧
   * 复制，其中 hook 调用、subagent、compact/goal 标记与诊断数组也随历史增长，但通常很小。
   *
   * 约束：accept 只能读传入的 snapshot 与 deltas，不能调用本投影的查询方法（findRow、
   * resolveRowActionTarget 等）。accept 执行时共享大侧表已带上候选的写入，当前实例的 snapshot 却仍是
   * 旧的，二者不一致。accept 若读投影，判断依据就是新旧混合的状态，不论最终返回 true 还是 false
   * 都可能判错。
   */
  applyEventAtomically(
    event: SessionEvent,
    accept: (snapshot: ConversationSnapshot, deltas: readonly ConversationDelta[]) => boolean,
  ): ConversationDelta[] | null {
    const transactions: TransactionalMap<unknown, unknown>[] = [];
    let accepted = false;
    let failure: { error: unknown } | null = null;
    try {
      const candidate = this.cloneProjection(transactions);
      const deltas = candidate.applyEvent(event);
      if (!accept(candidate.snapshot, deltas)) return null;
      this.adoptProjection(candidate);
      accepted = true;
      return deltas;
    } catch (error) {
      failure = { error };
      throw error;
    } finally {
      settleTransactions(transactions, accepted, failure);
    }
  }

  private cloneProjection(transactions: TransactionalMap<unknown, unknown>[]): ProductProjection {
    const share = <K, V>(map: Map<K, V>): Map<K, V> => shareForTransaction(map, transactions);
    const clone = Object.create(ProductProjection.prototype) as ProductProjection;
    clone.snapshot = this.snapshot;
    clone.rowIndexById = share(this.rowIndexById);
    clone.hydrationAccumulator = null;
    clone.nextRowId = this.nextRowId;
    clone.streamingTextRowId = this.streamingTextRowId;
    clone.streamingReasoningRowId = this.streamingReasoningRowId;
    clone.outputContinuationTextRowId = this.outputContinuationTextRowId;
    clone.guideDrainOpen = this.guideDrainOpen;
    clone.toolRowIdByCallId = share(this.toolRowIdByCallId);
    // 实时发布逐事件走原子 clone；遗漏该侧表会让成功的 list_apps 快照在提交时丢失。
    clone.latestListAppsSnapshot = new Map(this.latestListAppsSnapshot);
    clone.openForegroundToolCallIds = new Set(this.openForegroundToolCallIds);
    clone.fileToolInputPreviewByCallId = new Map(
      [...this.fileToolInputPreviewByCallId].map(([toolCallId, state]) => [
        toolCallId,
        { ...state },
      ]),
    );
    clone.subagentRowIdByAgentId = new Map(this.subagentRowIdByAgentId);
    clone.subagentOutcomeByChildId = share(this.subagentOutcomeByChildId);
    clone.workflowOutcomeByRunId = share(this.workflowOutcomeByRunId);
    clone.workflowChildSessionIds = share(this.workflowChildSessionIds);
    clone.completedActivityTotal = this.completedActivityTotal;
    clone.liveSubagentStopControlByChildId = new Map(this.liveSubagentStopControlByChildId);
    clone.hookRowIdByInvocationId = new Map(this.hookRowIdByInvocationId);
    clone.pendingSessionHookInvocations = new Map(
      [...this.pendingSessionHookInvocations].map(([invocationId, pending]) => [
        invocationId,
        {
          firstEvent: pending.firstEvent,
          content: {
            ...pending.content,
            executions: pending.content.executions.map((execution) => ({ ...execution })),
          },
        },
      ]),
    );
    clone.rewoundHookInvocationIds = new Set(this.rewoundHookInvocationIds);
    clone.invalidSubagentChildSessionIds = new Set(this.invalidSubagentChildSessionIds);
    clone.messageIdByRowId = share(this.messageIdByRowId);
    clone.outputContinuationRowIdByMessageId = new Map(this.outputContinuationRowIdByMessageId);
    clone.entityIdByRowId = share(this.entityIdByRowId);
    clone.editTargetByEntityId = share(this.editTargetByEntityId);
    clone.currentEditableEntityId = this.currentEditableEntityId;
    clone.stableCompactCoverageBoundaryRowId = this.stableCompactCoverageBoundaryRowId;
    clone.turnHeaderRowIdByTurnId = share(this.turnHeaderRowIdByTurnId);
    clone.compactMarkerRowIdByOperationId = new Map(this.compactMarkerRowIdByOperationId);
    clone.goalVerifyMarkerRowIdByLifecycleKey = new Map(this.goalVerifyMarkerRowIdByLifecycleKey);
    clone.productTurnIdByRuntimeTurnId = share(this.productTurnIdByRuntimeTurnId);
    clone.runtimeTurnIdByProductTurnId = share(this.runtimeTurnIdByProductTurnId);
    clone.productTurnSplitOrdinalByRuntimeTurnId = new Map(
      this.productTurnSplitOrdinalByRuntimeTurnId,
    );
    clone.currentProductTurnStartedAtMs = this.currentProductTurnStartedAtMs;
    clone.highspeedModelDurationByTurnId = new Map(this.highspeedModelDurationByTurnId);
    clone.highspeedToolIntervalsByTurnId = new Map(
      [...this.highspeedToolIntervalsByTurnId].map(([turnId, intervals]) => [
        turnId,
        new Map([...intervals].map(([toolCallId, interval]) => [toolCallId, { ...interval }])),
      ]),
    );
    clone.deliveryByPendingInputId = new Map(this.deliveryByPendingInputId);
    clone.currentTurnId = this.currentTurnId;
    clone.currentTurnStartedModelOnly = this.currentTurnStartedModelOnly;
    clone.contextWindowState = { ...this.contextWindowState };
    clone.lastTurnModel = { ...this.lastTurnModel };
    clone.pendingWorktreeCreated = this.pendingWorktreeCreated;
    clone.configModelTouchedByEvent = this.configModelTouchedByEvent;
    clone.configThoughtLevelsTouchedByEvent = this.configThoughtLevelsTouchedByEvent;
    clone.configModeTouchedByEvent = this.configModeTouchedByEvent;
    clone.droppedContentStreamEventCount = this.droppedContentStreamEventCount;
    clone.normalizationDiagnostics = [...this.normalizationDiagnostics];
    return clone;
  }

  private adoptProjection(candidate: ProductProjection): void {
    this.snapshot = candidate.snapshot;
    this.rowIndexById = candidate.rowIndexById;
    this.hydrationAccumulator = null;
    this.nextRowId = candidate.nextRowId;
    this.streamingTextRowId = candidate.streamingTextRowId;
    this.streamingReasoningRowId = candidate.streamingReasoningRowId;
    this.outputContinuationTextRowId = candidate.outputContinuationTextRowId;
    this.guideDrainOpen = candidate.guideDrainOpen;
    this.toolRowIdByCallId = candidate.toolRowIdByCallId;
    this.latestListAppsSnapshot = candidate.latestListAppsSnapshot;
    this.openForegroundToolCallIds = candidate.openForegroundToolCallIds;
    this.fileToolInputPreviewByCallId = candidate.fileToolInputPreviewByCallId;
    this.subagentRowIdByAgentId = candidate.subagentRowIdByAgentId;
    this.subagentOutcomeByChildId = candidate.subagentOutcomeByChildId;
    this.workflowOutcomeByRunId = candidate.workflowOutcomeByRunId;
    this.workflowChildSessionIds = candidate.workflowChildSessionIds;
    this.completedActivityTotal = candidate.completedActivityTotal;
    this.liveSubagentStopControlByChildId = candidate.liveSubagentStopControlByChildId;
    this.hookRowIdByInvocationId = candidate.hookRowIdByInvocationId;
    this.pendingSessionHookInvocations = candidate.pendingSessionHookInvocations;
    this.rewoundHookInvocationIds = candidate.rewoundHookInvocationIds;
    this.invalidSubagentChildSessionIds = candidate.invalidSubagentChildSessionIds;
    this.messageIdByRowId = candidate.messageIdByRowId;
    this.outputContinuationRowIdByMessageId = candidate.outputContinuationRowIdByMessageId;
    this.entityIdByRowId = candidate.entityIdByRowId;
    this.editTargetByEntityId = candidate.editTargetByEntityId;
    this.currentEditableEntityId = candidate.currentEditableEntityId;
    this.stableCompactCoverageBoundaryRowId = candidate.stableCompactCoverageBoundaryRowId;
    this.turnHeaderRowIdByTurnId = candidate.turnHeaderRowIdByTurnId;
    this.compactMarkerRowIdByOperationId = candidate.compactMarkerRowIdByOperationId;
    this.goalVerifyMarkerRowIdByLifecycleKey = candidate.goalVerifyMarkerRowIdByLifecycleKey;
    this.productTurnIdByRuntimeTurnId = candidate.productTurnIdByRuntimeTurnId;
    this.runtimeTurnIdByProductTurnId = candidate.runtimeTurnIdByProductTurnId;
    this.productTurnSplitOrdinalByRuntimeTurnId = candidate.productTurnSplitOrdinalByRuntimeTurnId;
    this.currentProductTurnStartedAtMs = candidate.currentProductTurnStartedAtMs;
    this.highspeedModelDurationByTurnId = candidate.highspeedModelDurationByTurnId;
    this.highspeedToolIntervalsByTurnId = candidate.highspeedToolIntervalsByTurnId;
    this.deliveryByPendingInputId = candidate.deliveryByPendingInputId;
    this.currentTurnId = candidate.currentTurnId;
    this.currentTurnStartedModelOnly = candidate.currentTurnStartedModelOnly;
    this.contextWindowState = candidate.contextWindowState;
    this.lastTurnModel = candidate.lastTurnModel;
    this.pendingWorktreeCreated = candidate.pendingWorktreeCreated;
    this.configModelTouchedByEvent = candidate.configModelTouchedByEvent;
    this.configThoughtLevelsTouchedByEvent = candidate.configThoughtLevelsTouchedByEvent;
    this.configModeTouchedByEvent = candidate.configModeTouchedByEvent;
    this.droppedContentStreamEventCount = candidate.droppedContentStreamEventCount;
    this.normalizationDiagnostics = candidate.normalizationDiagnostics;
  }

  /**
   * live 事件的 actions 物化准入（docs/v4-refactor/02-projection.md「命令 actions 的物化时机」）。
   *
   * 性能问题根因：每个 token 都整窗物化 actions（建全行 Map、倒序扫描、逐行 JSON 比较），长会话
   * 流式输出时 CLI 每个事件的成本随历史线性增长（8000 行时每个事件超过 1ms）。
   *
   * 物化读取：prospective 行的种类、状态、轮次、userInput.origin、rowId 顺序与现有 actions，
   * turnHeader 的 fileChanges.state，control 的 phase 与 activeWorks，goal.status、queue 与
   * pendingInteractions，以及 messageIdByRowId / entityIdByRowId / editTargetByEntityId /
   * turnHeaderRowIdByTurnId 侧表；输出行 actions、availability 并写 currentEditableEntityId。
   * row.delta 只追加文本字段，流式追加路径也不写这些侧表，所以当本事件归约结果全是 row.delta
   * （或为空）时，物化结果必为空、可编辑目标不变。
   * 流式追加也可能附带其他增量（清除 apiRetry 的 state.updated、subagent 增量），这时照常物化。
   *
   * 前提：事件到达前 actions 已与当前状态一致。其他 live 事件都会物化，cold batch 结束时收敛一次；
   * 新增只产生 row.delta 却改写上述输入的 reducer，或在事件之外改写这些输入的写入方，必须自己物化。
   */
  private shouldMaterializeCommandRowActions(
    streamingAppend: boolean,
    reduced: readonly ConversationDelta[],
  ): boolean {
    return !streamingAppend || reduced.some((delta) => delta.op !== "row.delta");
  }

  private materializeCommandRowActions(reduced: ConversationDelta[]): ConversationDelta[] {
    return materializeCommandRowActions(this, reduced);
  }

  private materializeSubagentProjection(
    reduced: readonly ConversationDelta[],
    removedMessageIds?: readonly string[],
    teamFact?: AgentTeamMemberFact,
    spawnedChildId?: string,
  ): ConversationDelta[] {
    return materializeSubagentProjection(this, reduced, removedMessageIds, teamFact, spawnedChildId);
  }

  private updateToolIndexesAfterDeltas(deltas: readonly ConversationDelta[]): void {
    for (const delta of deltas) {
      if (delta.op === "row.appended" || delta.op === "row.upserted") {
        if (delta.row.kind !== "toolCall") continue;
        if (this.isOpenForegroundToolRow(delta.row)) {
          this.openForegroundToolCallIds.add(delta.row.toolCallId);
        } else {
          this.openForegroundToolCallIds.delete(delta.row.toolCallId);
        }
        continue;
      }
      if (delta.op !== "row.removed") continue;
      for (const [toolCallId, rowId] of this.toolRowIdByCallId) {
        if (rowId < delta.fromRowId) continue;
        // Bug 原因：rewind 过去只删 rows/message 索引，旧 toolCallId 仍会阻止新分支
        // 重新打开同 id 的流式工具；open tracker 也会留下已经不存在的 row。
        this.toolRowIdByCallId.delete(toolCallId);
        this.openForegroundToolCallIds.delete(toolCallId);
        this.fileToolInputPreviewByCallId.delete(toolCallId);
      }
      this.pruneRemovedSubagentIndexes();
    }
  }

  private pruneRemovedSubagentIndexes(): void {
    for (const [agentId, rowId] of this.subagentRowIdByAgentId) {
      if (this.findRow(rowId)?.kind === "subagent") continue;
      // Bug 原因：rewind 只重建 rowIndex，旧 agent alias 仍会被后续每次 subagent
      // materialization 枚举。仅在 row.removed 已应用后按权威 snapshot 清理一次，
      // 避免长会话随已删除历史持续增长；普通事件不会扫描该索引。
      this.subagentRowIdByAgentId.delete(agentId);
    }
  }

  // revision 递进：本事件含任一结构性 delta → revision +1，
  // 且携带规则要求 deltas 中必含 state.updated.revision。
  private attachRevision(deltas: ConversationDelta[]): ConversationDelta[] {
    if (!deltas.some(deltaBumpsRevision)) return deltas;
    const revision = this.snapshot.revision + 1;
    const last = deltas[deltas.length - 1];
    if (last?.op === "state.updated") {
      return [...deltas.slice(0, -1), { op: "state.updated", patch: { ...last.patch, revision } }];
    }
    return [...deltas, { op: "state.updated", patch: { revision } }];
  }
}

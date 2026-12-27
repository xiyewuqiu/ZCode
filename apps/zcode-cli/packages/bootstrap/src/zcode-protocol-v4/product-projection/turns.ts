import type {
  SessionEvent,
  SessionForkedPayload,
  TurnCompletePayload,
  TurnErrorPayload,
  WorktreeCreatedPayload,
} from "@zcode/contracts";
import {
  parseZCodeBackgroundTaskNotifications,
  zcodeBackgroundTaskNotificationToolUpdateStatus,
  type ZCodeParsedBackgroundTaskNotification,
} from "@zcode/shared";
import type {
  ConversationDelta,
  GoalState,
  SessionControl,
  TimelineMarkerRow,
  ToolCallRow,
  TurnHeaderRow,
  UserInputRow,
} from "@zcode/shared/zcode-protocol-v4";
import type { CanonicalUserIntentFact } from "../event-normalizer.js";
import {
  buildToolOutput,
  mapTurnResultToHeaderState,
  userInputSubmittedConfig,
} from "../projection-rows.js";
import type { ProjectionContext } from "./context.js";
import { closeStreamingRows } from "./streaming.js";
import { activeMsForCompletion, highspeedTimingForTurn, upsertTurnHeader } from "./turn-timing.js";

// 旧事件没有 retryable 字段；保持历史 UI 的可重试语义，但新事件必须尊重显式 false。
const LEGACY_TURN_ERROR_RECOVERABLE_FALLBACK = true;

// ── 生命周期 ──

export function onSessionCreated(ctx: ProjectionContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as { contextWindow?: number };
  ctx.contextWindowState.maxTokens = payload.contextWindow ?? null;
  // draft 语义：会话实体已存在、无 row；phase 保持 draft，无可见 delta。
  return [];
}

// renameSession / 自动标题：SessionTitleUpdated(title, source) → 更新 meta。
// custom（用户重命名）优先级最高，已 custom 后不再被 generated 覆盖（与 core titleSource 一致）。
export function onSessionTitleUpdated(ctx: ProjectionContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as {
    title?: string;
    source?: string;
  };
  const title = payload.title ?? "";
  // core 的 titleSource 有 4 值（default/first_input/generated/custom）；投影 meta 归一为
  // default/generated/custom（first_input 归入 generated：都属"非用户显式"）。
  const source: "default" | "generated" | "custom" =
    payload.source === "custom"
      ? "custom"
      : payload.source === "default"
        ? "default"
        : "generated";
  const prev = ctx.snapshot.meta;
  if (prev.titleSource === "custom" && source === "generated") return [];
  if (prev.title === title && prev.titleSource === source) return [];
  return [
    {
      op: "state.updated",
      patch: { meta: { title, titleSource: source } },
    },
  ];
}

export function onTurnStarted(ctx: ProjectionContext, fact: CanonicalUserIntentFact): ConversationDelta[] {
  const event = fact.event;
  const runtimeTurnId = fact.runtimeTurnId;
  const turnId = fact.productTurnId;
  ctx.currentTurnId = runtimeTurnId;
  // 上轮取消或失败时可能没有 ModelComplete，不能用残留的请求校验新轮或旧日志。
  delete ctx.contextWindowState.pendingRequest;
  ctx.currentTurnStartedModelOnly = fact.visibility === "modelOnly";
  // 新 runtimeTurn：product turn 映射归零（1:1），工时基准 = 本轮起点。
  ctx.productTurnIdByRuntimeTurnId.delete(runtimeTurnId);
  if (turnId !== runtimeTurnId) ctx.productTurnIdByRuntimeTurnId.set(runtimeTurnId, turnId);
  ctx.runtimeTurnIdByProductTurnId.set(turnId, runtimeTurnId);
  ctx.productTurnSplitOrdinalByRuntimeTurnId.delete(runtimeTurnId);
  ctx.currentProductTurnStartedAtMs = ctx.ms(event);
  ctx.streamingTextRowId = null;
  ctx.streamingReasoningRowId = null;
  ctx.outputContinuationTextRowId = null;
  ctx.guideDrainOpen = false;

  // background Agent 的 ToolCallResult 只是 launch ACK，先把工具行收口成
  // success；子 Agent 的真实终态随后只作为 model-only task-notification 开新轮。
  // V4 过去没有按 tool-use-id 消费这条权威事实，因此 429 后卡片会永久停在 completed。
  const deltas: ConversationDelta[] = applyBackgroundTaskNotification(ctx, fact);
  const sharedContextRef = fact.sharedContextRefs?.[0];
  if (
    sharedContextRef &&
    ctx.snapshot.sharedContextImport &&
    "contextId" in ctx.snapshot.sharedContextImport &&
    ctx.snapshot.sharedContextImport.contextId === sharedContextRef.context_id &&
    (ctx.snapshot.sharedContextImport.status === "pending" ||
      ctx.snapshot.sharedContextImport.status === "reserved")
  ) {
    const sharedContextImport = {
      ...ctx.snapshot.sharedContextImport,
      status: "attached" as const,
    };
    ctx.snapshot = { ...ctx.snapshot, sharedContextImport };
    deltas.push({ op: "state.updated", patch: { sharedContextImport } });
  }
  // marker 时机：只有当
  // 本轮实际使用的 provider/model 身份与上一轮不同时，才在 turnHeader 之前落
  // modelChange marker。普通首轮 silentInitial 不产 marker；显式 sourceLess 边界
  // 生成“正在使用”marker。思考深度变化只更新 config.thought，不是模型身份变化。
  // Bug 背景：旧实现在 onModelSelected（切换动作时）即落 marker，草稿态预热会话
  // 切一次模型就会在首条消息上方挂出 [modelChange]。
  if (ctx.pendingWorktreeCreated) {
    const pending = ctx.pendingWorktreeCreated;
    ctx.pendingWorktreeCreated = null;
    deltas.push({
      op: "row.appended",
      row: worktreeCreatedRow(ctx, pending.event, turnId, pending.payload, "lightBoundary"),
    });
  }
  const config = ctx.snapshot.config;
  const hasModel = config.provider !== "" && config.model !== "";
  if (hasModel && ctx.lastTurnModel.kind === "sourceLess") {
    deltas.push({
      op: "row.appended",
      row: {
        ...ctx.rowBase(
          event,
          turnId,
          `model-initial:${turnId}:${config.provider}/${config.model}`,
        ),
        kind: "timelineMarker",
        lane: "lightBoundary",
        marker: {
          type: "modelChange",
          toProvider: config.provider,
          toModel: config.model,
          toThought: config.thought,
        },
      },
    });
  } else if (
    hasModel &&
    ctx.lastTurnModel.kind === "known" &&
    (ctx.lastTurnModel.provider !== config.provider || ctx.lastTurnModel.model !== config.model)
  ) {
    deltas.push({
      op: "row.appended",
      row: {
        ...ctx.rowBase(
          event,
          turnId,
          `model-change:${turnId}:${ctx.lastTurnModel.provider}/${ctx.lastTurnModel.model}->${config.provider}/${config.model}`,
        ),
        kind: "timelineMarker",
        // lane 由投影裁决（UI 不得按 marker type 自行推断落位语义）。
        lane: "lightBoundary",
        marker: {
          type: "modelChange",
          fromProvider: ctx.lastTurnModel.provider,
          fromModel: ctx.lastTurnModel.model,
          toProvider: config.provider,
          toModel: config.model,
          toThought: config.thought,
        },
      },
    });
  }
  if (hasModel) {
    ctx.lastTurnModel = {
      kind: "known",
      provider: config.provider,
      model: config.model,
      thought: config.thought,
    };
  }
  const headerBase = ctx.rowBase(event, turnId, turnId);
  const header: TurnHeaderRow = {
    ...headerBase,
    kind: "turnHeader",
    origin: fact.turnHeaderOrigin,
    executionKind: fact.executionKind,
    ...(fact.sourceCommandId ? { sourceCommandId: fact.sourceCommandId } : {}),
    ...(fact.originMeta ? { originMeta: fact.originMeta } : {}),
    ...(fact.workflowLaunch ? { workflowLaunch: fact.workflowLaunch } : {}),
    state: "running",
    startedAt: headerBase.createdAt,
  };
  ctx.turnHeaderRowIdByTurnId.set(turnId, header.rowId);
  deltas.push({ op: "row.appended", row: header });

  // model-only 输入（goal continuation 等）不产生可见 userInput row。
  if (fact.visibility === "visible") {
    const rowBase = ctx.rowBase(event, turnId, fact.entityId);
    const rootSourceCommandId = fact.provenance?.sourceCommandId ?? fact.sourceCommandId;
    const attachments = fact.attachments?.map((attachment, index) => ({
      ...attachment,
      ref: attachment.ref ?? `turn-attachment/${rowBase.rowId}/${index}`,
    }));
    const row: UserInputRow = {
      ...rowBase,
      kind: "userInput",
      ...(fact.intentKind === "sendGoalCommand" ? { inputKind: "sendGoalCommand" as const } : {}),
      text:
        fact.conversationQuotes || fact.botGroupSource
          ? (fact.intentText ?? fact.input)
          : fact.input,
      origin: fact.origin,
      ...(fact.sourceCommandId ? { sourceCommandId: fact.sourceCommandId } : {}),
      ...(rootSourceCommandId ? { rootSourceCommandId } : {}),
      ...(fact.inputOrigin ? { inputOrigin: fact.inputOrigin } : {}),
      ...(fact.conversationQuotes ? { conversationQuotes: fact.conversationQuotes } : {}),
      ...userInputSubmittedConfig(fact),
      ...(fact.botGroupSource ? { botGroupSource: fact.botGroupSource } : {}),
      ...(fact.clientId ? { clientId: fact.clientId } : {}),
      ...(fact.highspeed ? { highspeed: fact.highspeed } : {}),
      ...(fact.workflowLaunch ? { workflowLaunch: fact.workflowLaunch } : {}),
      ...(fact.epilogueStart === undefined ? {} : { epilogueStart: fact.epilogueStart }),
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      ...(fact.source ? { source: fact.source } : {}),
    };
    // workspace checkpoint 以 user messageId 为 targetMessageId。
    // 普通 TurnStarted 也要登记 userInput row 的内部锚点，否则文件摘要 query
    // 只能找到 assistant messageId，展开列表会查不到该轮 checkpoint。
    ctx.registerCanonicalUserRowTarget(
      row.rowId,
      fact.entityId,
      fact.transcriptMessageId
        ? {
            entityId: fact.entityId,
            productTurnId: fact.productTurnId,
            transcriptMessageId: fact.transcriptMessageId,
            coveredByStableCompact: false,
            intent: {
              kind: fact.intentKind,
              text: fact.intentText,
              genUiContext: fact.genUiContext,
              sharedContextRefs: fact.sharedContextRefs ? [...fact.sharedContextRefs] : undefined,
              source: fact.source,
              ...(fact.sourceCommandId ? { sourceCommandId: fact.sourceCommandId } : {}),
              ...(fact.inputOrigin ? { inputOrigin: fact.inputOrigin } : {}),
              ...(fact.conversationQuotes ? { conversationQuotes: fact.conversationQuotes } : {}),
              ...(fact.botGroupSource ? { botGroupSource: fact.botGroupSource } : {}),
              ...(fact.clientId ? { clientId: fact.clientId } : {}),
              ...(fact.attachments ? { attachments: fact.attachments } : {}),
              ...(fact.queueItemId ? { queueItemId: fact.queueItemId } : {}),
              ...(fact.admissionSeq !== undefined ? { admissionSeq: fact.admissionSeq } : {}),
              ...(fact.admittedAt !== undefined ? { admittedAt: fact.admittedAt } : {}),
              ...(fact.requestedDelivery ? { requestedDelivery: fact.requestedDelivery } : {}),
              ...(fact.admittedDelivery ? { admittedDelivery: fact.admittedDelivery } : {}),
              ...(fact.fallbackReasonCode ? { fallbackReasonCode: fact.fallbackReasonCode } : {}),
              ...(fact.modelSelection ? { modelSelection: fact.modelSelection } : {}),
              ...(fact.mode ? { mode: fact.mode } : {}),
              ...(fact.planEnabled !== undefined ? { planEnabled: fact.planEnabled } : {}),
              ...(fact.provenance ? { provenance: fact.provenance } : {}),
            },
          }
        : undefined,
    );
    deltas.push({
      op: "row.appended",
      row,
    });
  }

  if (fact.executionKind === "agent") {
    const workKind = fact.origin === "goalContinuation" ? "goalContinuation" : "primaryTurn";
    deltas.push({
      op: "state.updated",
      patch: ctx.controlPatch({
        phase: "running",
        sessionEnded: false,
        canStop: true,
        stopState: "stoppable",
        stopTargetKind: "assistant",
        activeWorks: [
          {
            kind: workKind,
            ...(fact.foregroundExecutionId
              ? { foregroundExecutionId: fact.foregroundExecutionId }
              : {}),
            // 自动中断必须关联实际执行输入，不能由客户端按最后一条消息猜测。
            ...(fact.sourceCommandId ? { sourceCommandId: fact.sourceCommandId } : {}),
            // 发起方只认启动本轮的输入事实，供 sessions-index 派生 activeInputClientId。
            ...(workKind === "primaryTurn" && fact.clientId ? { clientId: fact.clientId } : {}),
            startedAt: ctx.ms(event),
          },
        ],
        // 新一轮被接受后，旧错误不再是当前事实（与旧 reducer 同一裁决）。
        lastError: null,
        apiRetry: null,
      }),
    });
  }
  // /goal 的可见 query 用 controlOnly turn 建立 live 时间线身份，
  // 但真实执行属于紧随其后的 goalContinuation。若控制轮也推进 running，连续链路
  // 会短暂生成第二份 activeWorks，恢复投影也会出现伪造的工作生命周期。
  return deltas;
}

function applyBackgroundTaskNotification(ctx: ProjectionContext, fact: CanonicalUserIntentFact): ConversationDelta[] {
  // 终态与失败原文优先取本轮 originMeta 的结构化结果，不解析 summary 文本。
  // 合并轮的每条通知各自更新自己的工具行。
  return parseZCodeBackgroundTaskNotifications(fact.input, fact.originMeta).flatMap((parsed) =>
    applyBackgroundTaskNotificationBlock(ctx, fact, parsed),
  );
}

function applyBackgroundTaskNotificationBlock(
  ctx: ProjectionContext,
  fact: CanonicalUserIntentFact,
  parsed: ZCodeParsedBackgroundTaskNotification,
): ConversationDelta[] {
  const row = ctx.findToolRow(parsed.toolUseId);
  if (!row) return [];

  const notificationStatus = zcodeBackgroundTaskNotificationToolUpdateStatus(
    parsed.notification.status,
  );
  const status: ToolCallRow["status"] =
    notificationStatus === "failed"
      ? "error"
      : notificationStatus === "stopped"
        ? "cancelled"
        : "success";
  const content =
    parsed.notification.result ?? parsed.notification.summary ?? parsed.notification.error;
  const next: ToolCallRow = {
    ...row,
    status,
    ...(content
      ? {
          output: buildToolOutput({ success: status === "success", content }, parsed.toolUseId),
        }
      : {}),
    endedAt: ctx.ms(fact.event),
  };
  if (status === "error") {
    next.error = {
      code: "fault.runtime.backgroundTaskFailed",
      message: parsed.notification.error ?? content ?? "Background task failed.",
    };
  } else {
    delete next.error;
  }
  return [{ op: "row.upserted", row: next }];
}

export function onTurnComplete(ctx: ProjectionContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as TurnCompletePayload;
  ctx.outputContinuationTextRowId = null;
  const headerState = mapTurnResultToHeaderState(payload.resultType);
  const header = ctx.turnHeaderForEvent(event);
  if (header?.executionKind === "controlOnly") {
    // controlOnly 没有 Agent 工时；尤其不能把 duration=0 下发给旧 UI，后者会为了
    // 可读性把 0 秒格式化成“已工作 1 秒”。这里只收口可见轮次，不碰 session control——
    // 除了 draft 的离场（见 leaveDraftAfterControlOnlyTurn）。
    const deltas = [
      ...upsertTurnHeader(ctx, event, headerState, undefined, payload.historyRoundCount),
      ...leaveDraftAfterControlOnlyTurn(
        ctx,
        payload.resultType === "success" ? "completedSuccess" : "completedInterrupted",
      ),
    ];
    ctx.currentTurnId = null;
    // turn 收口后 model-only 标记随之失效，避免影响下一次归属判断。
    ctx.currentTurnStartedModelOnly = false;
    return deltas;
  }
  const phase: SessionControl["phase"] =
    payload.resultType === "success"
      ? "completedSuccess"
      : payload.resultType === "cancelled"
        ? "completedInterrupted"
        : "error";
  const streamClose = payload.resultType === "success" ? "complete" : "interrupted";
  const activeMs = activeMsForCompletion(ctx, event, payload.duration);

  // stopPausesActiveGoalTarget：stop 作用于任何 foreground work 时，
  // active/verifying 的 goal 强制进入 paused，等待显式 resumeGoal。
  const goal = ctx.snapshot.goal;
  const pausedGoal: GoalState | undefined =
    payload.resultType === "cancelled" &&
    (goal?.status === "active" || goal?.status === "verifying")
      ? { ...goal, status: "paused" }
      : undefined;

  // stopKeepsQueueAndDisablesAutoDrain（stop 效果）：中断后 queue 原样保留
  // 且不自动消费 → 形成暂停队列；pauseReason 只用于 UI 解释原因，不参与路由裁决。
  const heldQueue =
    payload.resultType === "cancelled" &&
    payload.preserveQueueAutoDrainOnCancel !== true &&
    ctx.snapshot.queue.items.length > 0 &&
    (ctx.snapshot.queue.autoDrain || ctx.snapshot.queue.pauseReason !== "stopped")
      ? {
          ...ctx.snapshot.queue,
          autoDrain: false,
          pauseReason: "stopped" as const,
        }
      : undefined;

  const deltas: ConversationDelta[] = [
    ...closeStreamingRows(ctx, streamClose),
    // turn 终态一并收口在飞的 foreground tool row（收口不变量：被 profile
    // 过滤的 inputText 流必须被不可过滤的 row.upserted 蕴含，见 profiles.ts）。
    ...ctx.closeOpenToolRows(event, payload.resultType === "cancelled" ? "cancelled" : "error"),
    ...upsertTurnHeader(
      ctx,
      event,
      headerState,
      activeMs,
      payload.historyRoundCount,
      highspeedTimingForTurn(ctx, ctx.turnIdOf(event), activeMs),
    ),
    ...(payload.resultType === "success" ? ctx.markStableForkAssistant(event) : []),
    {
      op: "state.updated",
      patch: ctx.controlPatch(
        {
          phase,
          sessionEnded: phase !== "error",
          canStop: false,
          stopState: "idle",
          stopTargetKind: "unknown",
          activeWorks: [],
          // 旧 V4 reducer 没有消费 ModelNetworkStatus，补投影后若 turn
          // 直接进入终态仍不清理，会让“重新连接中”残留到下一轮。
          apiRetry: null,
        },
        pausedGoal,
        heldQueue,
      ),
    },
  ];
  ctx.currentTurnId = null;
  // turn 收口后 model-only 标记随之失效，避免影响下一次归属判断。
  ctx.currentTurnStartedModelOnly = false;
  return deltas;
}

/**
 * draft 只有一种离场方式：第一轮收口。phase `draft` 的定义是「纯内存、从未有过真实内容、CLI 重启即
 * 消失」；一条 controlOnly 轮一旦收口，会话已有一段持久化的可见历史，再叫 draft 就与
 * 冷恢复矛盾——store 种子会给它一个终态 phase，而活投影却停在 draft。中枢直接启动
 * 的会话只有一条 controlOnly 启动轮，活投影 phase 恒为 draft，sessions-index 摘要因此被 task-index
 * syncer 当 draft 丢弃，侧栏要等重启才出现。所以 controlOnly 收口只在**会话仍是 draft**时推进 phase
 * （成功 → completedSuccess，取消 → completedInterrupted，失败 → error）；非 draft 会话上的控制轮
 * 照旧不碰 session control（goal 的可见 query 轮不得伪造 running / 工时，见 onTurnStarted）。
 */
function leaveDraftAfterControlOnlyTurn(
  ctx: ProjectionContext,
  phase: Exclude<SessionControl["phase"], "draft" | "prewarming" | "running">,
): ConversationDelta[] {
  if (ctx.snapshot.control.phase !== "draft") return [];
  return [
    {
      op: "state.updated",
      patch: ctx.controlPatch({
        phase,
        sessionEnded: phase !== "error",
        canStop: false,
        stopState: "idle",
        stopTargetKind: "unknown",
        activeWorks: [],
      }),
    },
  ];
}

export function onTurnError(ctx: ProjectionContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as TurnErrorPayload;
  ctx.outputContinuationTextRowId = null;
  if (ctx.turnHeaderForEvent(event)?.executionKind === "controlOnly") {
    const deltas = [
      ...upsertTurnHeader(ctx, event, "failed"),
      ...leaveDraftAfterControlOnlyTurn(ctx, "error"),
    ];
    ctx.currentTurnId = null;
    // turn 收口后 model-only 标记随之失效，避免影响下一次归属判断。
    ctx.currentTurnStartedModelOnly = false;
    return deltas;
  }
  // TurnError 结束的是当前 turn，
  // 不是已经 accepted 的 future input。旧 reducer 没有 terminal queue patch，core 为了
  // 防止 error 后悬挂只能先发 TurnSteerDiscarded，造成用户消息丢失；现在把现有 queue
  // 原样转成 error-paused，等待显式 setAutoDrain(true) 恢复 FIFO。
  const heldQueue =
    ctx.snapshot.queue.items.length > 0
      ? {
          ...ctx.snapshot.queue,
          autoDrain: false,
          pauseReason: "error" as const,
        }
      : undefined;
  return [
    ...closeStreamingRows(ctx, "interrupted"),
    ...ctx.closeOpenToolRows(event, "error"),
    ...upsertTurnHeader(
      ctx,
      event,
      "failed",
      undefined,
      undefined,
      highspeedTimingForTurn(ctx, ctx.turnIdOf(event)),
    ),
    {
      op: "state.updated",
      patch: ctx.controlPatch(
        {
          phase: "error",
          sessionEnded: false,
          canStop: false,
          stopState: "idle",
          stopTargetKind: "unknown",
          activeWorks: [],
          // 事件侧尚未携带 fault.* 分类，先透传错误类型，待补齐分类后再细化映射。
          lastError: {
            code: payload.error.code ?? payload.error.type ?? "fault.runtime.unknown",
            message: payload.error.message,
            recoverable: payload.error.retryable ?? LEGACY_TURN_ERROR_RECOVERABLE_FALLBACK,
            at: ctx.ms(event),
            // 旧投影把所有 TurnError 都写成 runtime，丢失 adapter 已识别的 provider/network 事实。
            source: payload.error.attribution?.source ?? "runtime",
            traceId: String(event.traceId),
            ...(payload.error.detail ? { detail: payload.error.detail } : {}),
            ...(payload.error.underlyingErrorMessage
              ? { underlyingErrorMessage: payload.error.underlyingErrorMessage }
              : {}),
            ...(payload.error.underlyingErrorDetail
              ? { underlyingErrorDetail: payload.error.underlyingErrorDetail }
              : {}),
            ...(payload.error.attribution ? { attribution: payload.error.attribution } : {}),
          },
          // 同 onTurnComplete：终态是重试生命周期的兜底清理边界。
          apiRetry: null,
        },
        undefined,
        heldQueue,
      ),
    },
  ];
}

// ── fork marker（forkAssistant 命令效果）──

export function onSessionForked(ctx: ProjectionContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as SessionForkedPayload;
  const isParent = String(payload.originalSessionId) === ctx.snapshot.sessionId;
  if (isParent) {
    // 父时间线不显示 forkCreated——fork 关系只在 sessions
    // 树/列表体现。旧实现以 nextRowId-1 近似锚点产 row，且 UI 渲染为 null
    // （隐形行污染 turn 分组）；child 首部 forkNotice 保留不变。
    return [];
  }
  // child 首部 forkNotice（forkTimelineIsBoundary）：事件 payload 不携带
  // parent 侧 rowId，先以 0 占位；transcript 锚点 → rowId 映射随传输外壳补齐。
  const row: TimelineMarkerRow = {
    ...ctx.rowBase(
      event,
      ctx.turnIdOf(event),
      `fork:${String(payload.originalSessionId)}:${String(payload.targetMessageId ?? "unknown")}`,
    ),
    kind: "timelineMarker",
    lane: "turnTailBoundary",
    marker: {
      type: "forkNotice",
      parentSessionId: String(payload.originalSessionId),
      parentRowId: 0,
    },
  };
  return [{ op: "row.appended", row }];
}

// ── worktree marker（受管 worktree 创建结果，docs/git/worktree.md §6.6.4）──

export function onWorktreeCreated(ctx: ProjectionContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as WorktreeCreatedPayload;
  if (ctx.turnHeaderRowIdByTurnId.size === 0) {
    ctx.pendingWorktreeCreated = { event, payload };
    return [];
  }
  return [
    {
      op: "row.appended",
      row: worktreeCreatedRow(ctx, event, ctx.turnIdOf(event), payload, "turnTailBoundary"),
    },
  ];
}

function worktreeCreatedRow(
  ctx: ProjectionContext,
  event: SessionEvent,
  turnId: string,
  payload: WorktreeCreatedPayload,
  lane: "lightBoundary" | "turnTailBoundary",
): TimelineMarkerRow {
  return {
    ...ctx.rowBase(event, turnId, `worktree-created:${payload.path}`),
    kind: "timelineMarker",
    lane,
    marker: {
      type: "worktreeCreated",
      path: payload.path,
      sha: payload.sha,
      ref: payload.ref,
      output: payload.output,
    },
  };
}

import type {
  SessionEvent,
  SessionInputPromotedPayload,
  TurnInputIntentMetadata,
  TurnSteerDeliveryChangedPayload,
  TurnSteerDiscardedPayload,
  TurnSteerDispatchChangedPayload,
  TurnSteerDrainedPayload,
  TurnSteerEditLockChangedPayload,
  TurnSteerQueuedPayload,
} from "@zcode/contracts";
import { normalizeGenUiInput } from "@zcode/core";
import type {
  ConversationDelta,
  ConversationSnapshot,
  QueueItem,
} from "@zcode/shared/zcode-protocol-v4";
import { buildTurnHeaderRow, userInputSubmittedConfig } from "../projection-rows.js";
import { availabilityContextOf, computeInputRouting } from "../projection-state.js";
import type { ProjectionContext } from "./context.js";
import { completeWorkSegments, openGuidedWorkSegment } from "./turn-timing.js";

type QueueContext = Pick<
  ProjectionContext,
  | "configModeTouchedByEvent"
  | "currentProductTurnStartedAtMs"
  | "currentTurnId"
  | "deliveryByPendingInputId"
  | "findRow"
  | "guideDrainOpen"
  | "highspeedModelDurationByTurnId"
  | "highspeedToolIntervalsByTurnId"
  | "ms"
  | "productTurnIdByRuntimeTurnId"
  | "productTurnSplitOrdinalByRuntimeTurnId"
  | "queuePatch"
  | "registerCanonicalUserRowTarget"
  | "rowBase"
  | "runtimeTurnIdByProductTurnId"
  | "snapshot"
  | "turnHeaderForEvent"
  | "turnHeaderRowIdByTurnId"
  | "turnIdOf"
>;

// ── turn-steer 队列──

export function onTurnSteerQueued(ctx: QueueContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as TurnSteerQueuedPayload;
  const queueItemId = payload.intent?.queueItemId ?? payload.pendingInputId;
  const existingIndex = ctx.snapshot.queue.items.findIndex(
    (item) => item.queueItemId === queueItemId,
  );
  const existing = existingIndex >= 0 ? ctx.snapshot.queue.items[existingIndex] : undefined;
  // queued 事件的 admittedDelivery 只能是 queue/guide。若读到早期或损坏事件里的
  // startNow，必须以实际 queue delivery 为准，不能让投影声称输入已立即启动。
  const admittedDelivery: "queue" | "guide" =
    payload.intent?.admittedDelivery === "queue" || payload.intent?.admittedDelivery === "guide"
      ? payload.intent.admittedDelivery
      : (payload.delivery ??
        (existing?.delivery.admitted === "queue" || existing?.delivery.admitted === "guide"
          ? existing.delivery.admitted
          : ctx.snapshot.config.followupMode === "guide"
            ? "guide"
            : "queue"));
  const requestedDelivery =
    payload.intent?.requestedDelivery ?? existing?.delivery.requested ?? admittedDelivery;
  const fallbackReasonCode =
    payload.intent?.fallbackReasonCode ?? existing?.delivery.fallbackReasonCode;
  // Bug 根因：队列投影曾漏掉 intent.highspeed，自动和手动提升都因此把有效卡误判为不存在。
  const highspeed = payload.intent?.highspeed ?? existing?.highspeed;
  const nextItem: QueueItem = {
    queueItemId,
    kind:
      payload.intent?.kind === "compact" || payload.commandKind === "compact"
        ? ("compact" as const)
        : payload.intent?.kind === "sendGoalCommand" || payload.commandKind === "sendGoalCommand"
          ? ("sendGoalCommand" as const)
          : (existing?.kind ?? ("sendText" as const)),
    ...normalizeGenUiInput(payload.input, payload.intent?.genUiContext ?? existing?.genUiContext),
    sourceCommandId:
      payload.intent?.sourceCommandId ??
      existing?.sourceCommandId ??
      payload.inputId ??
      payload.pendingInputId,
    clientId: payload.intent?.clientId ?? existing?.clientId ?? "cli",
    attachments: payload.intent?.attachmentRefs ?? existing?.attachments ?? [],
    ...((payload.intent?.source ?? existing?.source)
      ? { source: payload.intent?.source ?? existing?.source }
      : {}),
    // QueueItem 同时是提升执行的输入，不只是 UI 展示；漏字段会让新 Turn 沿用旧权限／模型。
    // 旧的正文编辑事件可能没有 intent，只能保留同项原事实，不能读取当前 Session 补值。
    modelSelection: payload.intent?.modelSelection ?? existing?.modelSelection,
    mode: payload.intent?.mode ?? existing?.mode,
    planEnabled: payload.intent?.planEnabled ?? existing?.planEnabled,
    sharedContextRefs: payload.intent?.sharedContextRefs ?? existing?.sharedContextRefs,
    provenance: payload.intent?.provenance ?? existing?.provenance,
    // 排队事件和原地编辑都必须保留可信接入来源，不能在 UI 投影时丢掉发送者。
    ...((payload.intent?.inputOrigin ?? existing?.inputOrigin)
      ? { inputOrigin: payload.intent?.inputOrigin ?? existing?.inputOrigin }
      : {}),
    ...((payload.intent?.conversationQuotes ?? existing?.conversationQuotes)
      ? { conversationQuotes: payload.intent?.conversationQuotes ?? existing?.conversationQuotes }
      : {}),
    ...((payload.intent?.botGroupSource ?? existing?.botGroupSource)
      ? { botGroupSource: payload.intent?.botGroupSource ?? existing?.botGroupSource }
      : {}),
    delivery: {
      requested: requestedDelivery,
      admitted: admittedDelivery,
      ...(fallbackReasonCode ? { fallbackReasonCode } : {}),
    },
    order: {
      admissionSeq:
        payload.intent?.admissionSeq ?? existing?.order.admissionSeq ?? event.sequenceNumber,
      queuePosition:
        payload.intent?.queuePosition ??
        existing?.order.queuePosition ??
        Math.max(0, (payload.queueLength ?? 1) - 1),
    },
    steer:
      !payload.intent && !payload.delivery && existing
        ? existing.steer
        : fallbackReasonCode
          ? { state: "fellBack", reasonCode: fallbackReasonCode }
          : admittedDelivery === "guide"
            ? { state: "steering" }
            : { state: "notRequested" },
    dispatch: { state: "queued" },
    ...(highspeed ? { highspeed } : {}),
    // 编辑锁由独立事件裁决；同 id 重发 queued（例如权限批量改写）不能顺带解锁。
    ...(existing?.editLock ? { editLock: existing.editLock } : {}),
    automationId: payload.automationId ?? existing?.automationId,
    ...(payload.toolDisallowlist ? { toolDisallowlist: [...payload.toolDisallowlist] } : {}),
    admittedAt: payload.intent?.admittedAt ?? existing?.admittedAt ?? ctx.ms(event),
  };
  // 投递语义侧表：payload 未带（旧 runtime 事件）时按当前 followupMode 兜底。
  ctx.deliveryByPendingInputId.set(payload.pendingInputId, admittedDelivery);
  // 同 id 编辑原地保位；filter+append 会把它移到队尾，破坏 queueContentIndependence。
  const items =
    existingIndex >= 0
      ? ctx.snapshot.queue.items.map((item, index) =>
          index === existingIndex ? nextItem : item,
        )
      : [...ctx.snapshot.queue.items, nextItem];
  return [
    {
      op: "state.updated",
      patch: ctx.queuePatch({ ...ctx.snapshot.queue, items }),
    },
  ];
}

export function onTurnSteerDispatchChanged(ctx: QueueContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as TurnSteerDispatchChangedPayload;
  if (
    !ctx.snapshot.queue.items.some(
      (candidate) => candidate.queueItemId === payload.pendingInputId,
    )
  ) {
    return [];
  }
  const dispatch =
    payload.state === "queued"
      ? ({ state: "queued" } as const)
      : ({
          state: payload.state,
          reservationId: payload.reservationId,
        } as const);
  return [
    {
      op: "state.updated",
      patch: ctx.queuePatch({
        ...ctx.snapshot.queue,
        items: ctx.snapshot.queue.items.map((candidate) =>
          candidate.queueItemId === payload.pendingInputId
            ? { ...candidate, dispatch }
            : candidate,
        ),
      }),
    },
  ];
}

export function onTurnSteerEditLockChanged(ctx: QueueContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as TurnSteerEditLockChangedPayload;
  if (!ctx.snapshot.queue.items.some((item) => item.queueItemId === payload.pendingInputId)) {
    return [];
  }
  return [
    {
      op: "state.updated",
      patch: ctx.queuePatch({
        ...ctx.snapshot.queue,
        items: ctx.snapshot.queue.items.map((item) => {
          if (item.queueItemId !== payload.pendingInputId) return item;
          const { editLock: _released, ...unlocked } = item;
          return payload.editLock ? { ...unlocked, editLock: { ...payload.editLock } } : unlocked;
        }),
      }),
    },
  ];
}

export function onTurnSteerDeliveryChanged(ctx: QueueContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as TurnSteerDeliveryChangedPayload;
  const queueItemId = payload.intent?.queueItemId ?? payload.pendingInputId;
  if (!ctx.snapshot.queue.items.some((item) => item.queueItemId === queueItemId)) {
    return [];
  }
  ctx.deliveryByPendingInputId.set(payload.pendingInputId, payload.admittedDelivery);
  return [
    {
      op: "state.updated",
      patch: ctx.queuePatch({
        ...ctx.snapshot.queue,
        items: ctx.snapshot.queue.items.map((item) =>
          item.queueItemId === queueItemId
            ? {
                ...item,
                delivery: {
                  requested: payload.requestedDelivery,
                  admitted: payload.admittedDelivery,
                  fallbackReasonCode: payload.fallbackReasonCode,
                },
                steer: {
                  state: "fellBack",
                  reasonCode: payload.fallbackReasonCode,
                },
              }
            : item,
        ),
      }),
    },
  ];
}

export function onTurnSteerDrained(ctx: QueueContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as TurnSteerDrainedPayload;
  const runtimeTurnId = String(
    payload.targetTurnId ?? event.turnId ?? ctx.currentTurnId ?? "turn-unknown",
  );
  // drain 事实优先自带文本/messageId（drainedInputs），
  // 投影不再依赖内存 queue 状态取文本——旧实现查不到 queue item 就静默 continue，
  // 用户输入从 queue 消失后也不进 history。旧事件（无 drainedInputs）回退查表。
  const items =
    payload.drainedInputs ??
    payload.pendingInputIds.flatMap((pendingInputId, index) => {
      const queueItem = ctx.snapshot.queue.items.find(
        (candidate) => candidate.queueItemId === pendingInputId,
      );
      if (!queueItem) return [];
      const intent: TurnInputIntentMetadata = {
        sourceCommandId: queueItem.sourceCommandId,
        queueItemId: queueItem.queueItemId,
        clientId: queueItem.clientId,
        kind: queueItem.kind,
        text: queueItem.text,
        ...(queueItem.modelSelection ? { modelSelection: queueItem.modelSelection } : {}),
        ...(queueItem.mode ? { mode: queueItem.mode } : {}),
        ...(queueItem.planEnabled !== undefined ? { planEnabled: queueItem.planEnabled } : {}),
        admissionSeq: queueItem.order.admissionSeq,
        admittedAt: queueItem.admittedAt,
        requestedDelivery: queueItem.delivery.requested,
        admittedDelivery: queueItem.delivery.admitted,
        queuePosition: queueItem.order.queuePosition,
        ...(queueItem.delivery.fallbackReasonCode
          ? { fallbackReasonCode: queueItem.delivery.fallbackReasonCode }
          : {}),
        attachmentRefs: queueItem.attachments,
        genUiContext: queueItem.genUiContext,
      };
      return [
        {
          pendingInputId,
          messageId: payload.injectedMessageIds?.[index],
          text: queueItem.text,
          delivery: ctx.deliveryByPendingInputId.get(pendingInputId),
          intent,
        },
      ];
    });

  const deltas: ConversationDelta[] = [];
  // 同一次取出的多条 guide（中间没有主模型 step）只由第一条开启工作段，后续并入。
  // 修复原因：原来每条取出的 guide 都开启一个工作段。runtime 现在在一个边界按 FIFO 取出全部
  // 已等待的 guide，逐条开段会把一次取出拆成多段。改为按模型 step 判定边界：live 由主模型流事件和
  // ModelComplete 关闭，cold 由每条 assistant 消息合成的 start 事件关闭，两边得到同一份工作段。
  for (const item of items) {
    const normalizedInput = normalizeGenUiInput(item.text, item.intent?.genUiContext);
    const delivery =
      item.delivery ?? ctx.deliveryByPendingInputId.get(item.pendingInputId) ?? "queue";
    // queue 消费 = product turn 边界（每条一轮：收口上一段
    // header、开新 turnHeader、后续 assistant 归新轮）；guide steer 内联当前轮。
    if (delivery === "queue") {
      deltas.push(
        ...splitProductTurn(
          ctx,
          event,
          runtimeTurnId,
          item.messageId ? String(item.messageId) : undefined,
        ),
      );
    }
    const messageId = item.messageId ? String(item.messageId) : null;
    const entityId = messageId ?? item.pendingInputId;
    const productTurnId = ctx.turnIdOf(event);
    const rootSourceCommandId =
      item.intent?.provenance?.sourceCommandId ?? item.intent?.sourceCommandId;
    const row = {
      ...ctx.rowBase(event, productTurnId, entityId),
      kind: "userInput" as const,
      text:
        item.intent?.conversationQuotes || item.intent?.botGroupSource
          ? normalizeGenUiInput(item.intent.text ?? item.text, item.intent.genUiContext).text
          : normalizedInput.text,
      origin: "realUser" as const,
      ...(delivery === "guide" ? { guided: true as const } : {}),
      ...(item.intent?.sourceCommandId ? { sourceCommandId: item.intent.sourceCommandId } : {}),
      ...(rootSourceCommandId ? { rootSourceCommandId } : {}),
      ...(item.intent?.inputOrigin ? { inputOrigin: item.intent.inputOrigin } : {}),
      ...(item.intent?.conversationQuotes
        ? { conversationQuotes: item.intent.conversationQuotes }
        : {}),
      ...(item.intent?.botGroupSource ? { botGroupSource: item.intent.botGroupSource } : {}),
      // Bug 根因：queue/guide drain 的 real-user 行同样可编辑，曾漏投影提交配置，编辑时被当作
      // 旧消息沿用当前工具栏，重跑会静默换模型/权限（MR 3454 评审 CR-01）。与 TurnStarted 共用投影。
      ...userInputSubmittedConfig(item.intent),
      ...(item.intent?.clientId ? { clientId: item.intent.clientId } : {}),
      ...(item.intent?.highspeed ? { highspeed: item.intent.highspeed } : {}),
      ...(item.intent?.attachmentRefs?.length ? { attachments: item.intent.attachmentRefs } : {}),
      ...(item.intent?.source ? { source: item.intent.source } : {}),
    };
    // queue/guide 消费后的 real-user row 与普通 TurnStarted 共用完整 canonical target；
    // 缺 messageId 的旧事件仍只可展示，不暴露无法执行的 edit action。
    ctx.registerCanonicalUserRowTarget(
      row.rowId,
      entityId,
      messageId && item.intent?.kind !== "compact"
        ? {
            entityId,
            productTurnId,
            transcriptMessageId: messageId,
            coveredByStableCompact: false,
            intent: {
              kind: item.intent?.kind === "sendGoalCommand" ? "sendGoalCommand" : "sendText",
              text: normalizeGenUiInput(item.intent?.text ?? item.text, item.intent?.genUiContext)
                .text,
              genUiContext: normalizedInput.genUiContext,
              sharedContextRefs: item.intent?.sharedContextRefs,
              source: item.intent?.source,
              ...(item.intent?.sourceCommandId
                ? { sourceCommandId: item.intent.sourceCommandId }
                : {}),
              ...(item.intent?.inputOrigin ? { inputOrigin: item.intent.inputOrigin } : {}),
              ...(item.intent?.conversationQuotes
                ? { conversationQuotes: item.intent.conversationQuotes }
                : {}),
              ...(item.intent?.botGroupSource
                ? { botGroupSource: item.intent.botGroupSource }
                : {}),
              ...(item.intent?.clientId ? { clientId: item.intent.clientId } : {}),
              ...(item.intent?.attachmentRefs ? { attachments: item.intent.attachmentRefs } : {}),
              ...(item.intent?.queueItemId ? { queueItemId: item.intent.queueItemId } : {}),
              ...(item.intent?.admissionSeq !== undefined
                ? { admissionSeq: item.intent.admissionSeq }
                : {}),
              ...(item.intent?.admittedAt !== undefined
                ? { admittedAt: item.intent.admittedAt }
                : {}),
              ...(item.intent?.requestedDelivery
                ? { requestedDelivery: item.intent.requestedDelivery }
                : {}),
              ...(item.intent?.admittedDelivery
                ? { admittedDelivery: item.intent.admittedDelivery }
                : {}),
              ...(item.intent?.fallbackReasonCode
                ? { fallbackReasonCode: item.intent.fallbackReasonCode }
                : {}),
              ...(item.intent?.modelSelection
                ? { modelSelection: item.intent.modelSelection }
                : {}),
              ...(item.intent?.mode ? { mode: item.intent.mode } : {}),
              ...(item.intent?.planEnabled !== undefined
                ? { planEnabled: item.intent.planEnabled }
                : {}),
              ...(item.intent?.provenance ? { provenance: item.intent.provenance } : {}),
            },
          }
        : undefined,
    );
    if (delivery === "guide" && !ctx.guideDrainOpen) {
      deltas.push(...openGuidedWorkSegment(ctx, event, row.entityId ?? item.pendingInputId));
    }
    deltas.push({ op: "row.appended", row });
    ctx.guideDrainOpen = delivery === "guide";
    ctx.deliveryByPendingInputId.delete(item.pendingInputId);
  }
  return [...deltas, ...removeQueueItems(ctx, payload.pendingInputIds)];
}

/**
 * queue drain 边界 = product turn 边界（同一 runtimeTurn 内）。
 * 收口上一段 productTurn 的 header（工时按边界拆分，加和 = 总工时），
 * 映射 runtimeTurnId → 新 productTurnId，开新 turnHeader。
 */
function splitProductTurn(
  ctx: QueueContext,
  event: SessionEvent,
  runtimeTurnId: string,
  promotedUserMessageId?: string,
): ConversationDelta[] {
  const deltas: ConversationDelta[] = [];
  const previousProductTurnId =
    ctx.productTurnIdByRuntimeTurnId.get(runtimeTurnId) ?? runtimeTurnId;
  const headerRowId = ctx.turnHeaderRowIdByTurnId.get(previousProductTurnId);
  const headerRow = headerRowId !== undefined ? ctx.findRow(headerRowId) : undefined;
  if (headerRow?.kind === "turnHeader") {
    const endedAt = ctx.ms(event);
    deltas.push({
      op: "row.upserted",
      row: {
        ...headerRow,
        state: "completedSuccess",
        endedAt,
        activeMs: Math.max(
          0,
          endedAt - (ctx.currentProductTurnStartedAtMs ?? headerRow.startedAt),
        ),
        ...(headerRow.workSegments
          ? {
              workSegments: completeWorkSegments(headerRow.workSegments, endedAt),
            }
          : {}),
      },
    });
  }
  const ordinal = (ctx.productTurnSplitOrdinalByRuntimeTurnId.get(runtimeTurnId) ?? 0) + 1;
  ctx.productTurnSplitOrdinalByRuntimeTurnId.set(runtimeTurnId, ordinal);
  // 旧实现用 runtimeTurnId + 本次进程内 ordinal 造 productTurnId；
  // cold hydration 会改用 hydrate-turn-N，同一条 queue 输入恢复前后无法保持身份。
  // promotion 已产生持久 user messageId，新 product turn 必须直接使用该权威身份；
  // 只有 legacy drain 缺 messageId 时才保留 ordinal fallback。
  const productTurnId = promotedUserMessageId ?? `${runtimeTurnId}~q${ordinal}`;
  ctx.productTurnIdByRuntimeTurnId.set(runtimeTurnId, productTurnId);
  ctx.runtimeTurnIdByProductTurnId.set(productTurnId, runtimeTurnId);
  ctx.currentProductTurnStartedAtMs = ctx.ms(event);
  const header = buildTurnHeaderRow(ctx.rowBase(event, productTurnId, productTurnId), {
    turnNumber: 0,
    input: "",
  });
  ctx.turnHeaderRowIdByTurnId.set(productTurnId, header.rowId);
  deltas.push({ op: "row.appended", row: header });
  return deltas;
}

export function onTurnSteerDiscarded(ctx: QueueContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as TurnSteerDiscardedPayload;
  return removeQueueItems(ctx, payload.pendingInputIds);
}

export function onSessionInputPromoted(ctx: QueueContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as SessionInputPromotedPayload;
  // sendQueuedNow 启动成功后，显式 TurnSteerDiscarded(promoted)
  // 可能在进程/链路边界丢失，使 UI 永久留下 promoting 幽灵项。
  // SessionInputPromoted 只在 user message + session_input 同事务提交后产生，
  // 因此它才是可以安全移除 queue 投影的 durable commit signal。
  return removeQueueItems(ctx, [payload.pendingInputId]);
}

/** v4 queue 重排：按 orderedPendingInputIds 重排 queue rows（未列出的项保持相对顺序追加）。 */
export function onTurnSteerReordered(ctx: QueueContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as { orderedPendingInputIds?: string[] };
  const order = payload.orderedPendingInputIds ?? [];
  const byId = new Map(ctx.snapshot.queue.items.map((item) => [item.queueItemId, item]));
  const ordered = order
    .map((id) => byId.get(id))
    .filter((item): item is (typeof ctx.snapshot.queue.items)[number] => item !== undefined);
  // 未在 order 里出现的项（防丢）追加保持原相对序。
  const orderedIds = new Set(order);
  const rest = ctx.snapshot.queue.items.filter((item) => !orderedIds.has(item.queueItemId));
  const reordered = [...ordered, ...rest];
  const items = reordered.map((item, index) =>
    item.order.queuePosition === index
      ? item
      : { ...item, order: { ...item.order, queuePosition: index } },
  );
  // 顺序无变化则不产 delta（幂等）。
  if (
    items.length === ctx.snapshot.queue.items.length &&
    items.every((item, index) => item === ctx.snapshot.queue.items[index])
  ) {
    return [];
  }
  return [
    {
      op: "state.updated",
      patch: ctx.queuePatch({ ...ctx.snapshot.queue, items }),
    },
  ];
}

// setAutoDrain：queue.autoDrain 授权位翻转。autoDrain 影响 held 派生
// （heldQueueInputRequiresChoice）与 A 区可用性 → 走 queuePatch 统一重算。
export function onQueueAutoDrainChanged(ctx: QueueContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as { autoDrain?: boolean };
  const autoDrain = payload.autoDrain ?? true;
  if (
    ctx.snapshot.queue.autoDrain === autoDrain &&
    (autoDrain || ctx.snapshot.queue.pauseReason === "manual")
  ) {
    return [];
  }
  const queue = { ...ctx.snapshot.queue, autoDrain };
  if (autoDrain) {
    delete queue.pauseReason;
  } else {
    queue.pauseReason = "manual";
  }
  return [
    {
      op: "state.updated",
      patch: ctx.queuePatch(queue),
    },
  ];
}

// setFollowupMode：config.followupMode 翻转。followupMode 是 running 时
// enqueue vs guide 的路由授权位（computeInputRouting）→ 改 config 后同步重算 inputRouting。
export function onFollowupModeChanged(ctx: QueueContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as { mode?: "queue" | "guide" };
  const mode: "queue" | "guide" = payload.mode === "guide" ? "guide" : "queue";
  if (ctx.snapshot.config.followupMode === mode) return [];
  const nextConfig: ConversationSnapshot["config"] = {
    ...ctx.snapshot.config,
    followupMode: mode,
  };
  const context = availabilityContextOf(ctx.snapshot);
  return [
    {
      op: "state.updated",
      patch: {
        config: nextConfig,
        inputRouting: computeInputRouting(context, mode),
      },
    },
  ];
}

/**
 * switchCollaborationMode：SessionModeChanged → config.mode。
 * 事件来源覆盖命令面（source=command）与 plan 工具路径（enterPlanMode/exitPlanMode，
 * source=tool）——两条路径共用这条投影，UI 的模式选择器因此也能跟随工具驱动的模式切换。
 */
export function onSessionModeChanged(ctx: QueueContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as {
    mode?: string;
    planEnabled?: boolean;
    source?: string;
    toolCallId?: string;
    permissionGrant?: { interactionId: string; queueItemIds: string[] };
  };
  const mode = typeof payload.mode === "string" ? payload.mode : "";
  // 日志事件触碰过 mode 后，种子不再覆盖（同值 return 也算触碰——日志有权威值）。
  if (mode) ctx.configModeTouchedByEvent = true;
  if (!mode) return [];
  const planEnabled = payload.planEnabled ?? mode === "plan";
  const planTransition =
    payload.source === "tool" && payload.toolCallId
      ? { toolCallId: payload.toolCallId, planEnabled }
      : ctx.snapshot.config.planTransition;
  if (
    ctx.snapshot.config.mode === mode &&
    ctx.snapshot.config.planEnabled === planEnabled &&
    planTransition === ctx.snapshot.config.planTransition &&
    !payload.permissionGrant
  )
    return [];
  return [
    {
      op: "state.updated",
      patch: {
        ...(payload.permissionGrant && (mode === "guarded" || mode === "yolo")
          ? ctx.queuePatch({
              ...ctx.snapshot.queue,
              items: ctx.snapshot.queue.items.map((item) =>
                payload.permissionGrant!.queueItemIds.includes(item.queueItemId)
                  ? { ...item, mode }
                  : item,
              ),
            })
          : {}),
        config: {
          ...ctx.snapshot.config,
          mode,
          planEnabled,
          planTransition,
          ...(payload.permissionGrant
            ? { permissionGrant: { interactionId: payload.permissionGrant.interactionId } }
            : {}),
        },
      },
    },
  ];
}

function removeQueueItems(ctx: QueueContext, ids: readonly string[]): ConversationDelta[] {
  const idSet = new Set(ids);
  for (const id of ids) ctx.deliveryByPendingInputId.delete(id);
  const items = ctx.snapshot.queue.items
    .filter((item) => !idSet.has(item.queueItemId))
    .map((item, index) =>
      item.order.queuePosition === index
        ? item
        : { ...item, order: { ...item.order, queuePosition: index } },
    );
  if (items.length === ctx.snapshot.queue.items.length) return [];
  return [
    {
      op: "state.updated",
      patch: ctx.queuePatch({ ...ctx.snapshot.queue, items }),
    },
  ];
}

import {
  ModelErrorCode,
  type AssistantFeedbackUpdatedPayload,
  type HighspeedMetricsUpdatedPayload,
  type ModelNetworkStatusPayload,
  type SessionEvent,
  type StreamRecoveryRetryStartedPayload,
  type StreamRecoveryStartedPayload,
  type TurnExecutionModelFallbackPayload,
} from "@zcode/contracts";
import { isHighspeedProviderId } from "@zcode/shared";
import type {
  ApiRetryState,
  AssistantTextRow,
  ConversationDelta,
  ReasoningRow,
  UserInputRow,
} from "@zcode/shared/zcode-protocol-v4";
import type { CanonicalAssistantSegmentFact } from "../event-normalizer.js";
import type { ProjectionContext } from "./context.js";
import { nonNegativeInteger, positiveInteger } from "./model.js";
import {
  appendStreamingToolInput,
  finalizeStreamingToolInput,
  flushStreamingToolInput,
  openToolRow,
} from "./tools.js";

function modelRetryReasonCode(
  reason: Extract<ModelNetworkStatusPayload, { type: "model_retry_scheduled" }>["reason"],
): string {
  switch (reason) {
    case "rate_limited":
      return "fault.provider.rateLimited";
    // off-peak 排队（429/3105）语义上就是"上游让我们等"，UI 归入限流可恢复形态。
    case "offpeak_queued":
      return "fault.provider.rateLimited";
    case "provider_overloaded":
    case "server_error":
      return "fault.provider.serverError";
    case "timeout":
      return "fault.network.timeout";
    case "stream_idle_timeout":
      return "fault.network.sseStalled";
    case "stale_connection":
      return "fault.network.sseDisconnected";
    case "network_error":
      return "fault.network.unreachable";
    case "auth_refresh":
    case "reasoning_signature_repair":
      return "fault.provider.requestFailed";
  }
}

function streamRecoveryReasonCode(
  failureKind: StreamRecoveryStartedPayload["failureKind"],
): string {
  switch (failureKind) {
    case "provider_timeout":
      return "fault.network.timeout";
    case "provider_network_error":
      return "fault.network.unreachable";
    case "provider_stream_error":
      return "fault.network.sseDisconnected";
    case "provider_turn_failed":
    case "unknown":
      return "fault.provider.requestFailed";
  }
}

// ── 流式输出 ──

export function onModelNetworkStatus(ctx: ProjectionContext, event: SessionEvent): ConversationDelta[] {
  if (!ctx.acceptsActiveModelEvent(event)) return [];
  const payload = event.payload as ModelNetworkStatusPayload;
  if (
    (payload.querySource === undefined || payload.querySource === "main_turn") &&
    (payload.type === "model_request_completed" || payload.type === "model_request_failed") &&
    // 加速卡按 family 拆成了多个隐藏 Provider（zai/bigmodel），不能再和单个常量比较，
    // 否则 BigModel 账号的加速轮会被判成普通轮、节省时间恒为 0。
    isHighspeedProviderId(payload.providerId) &&
    payload.durationMs !== undefined
  ) {
    // Bug 根因：混合 Turn 卡过期后会切到普通 provider，旧逻辑把普通模型的重试/超时
    // 也累计进 Highspeed modelDurationMs，导致节省时间按高速倍率放大数小时。
    const turnId = ctx.turnIdOf(event);
    ctx.highspeedModelDurationByTurnId.set(
      turnId,
      (ctx.highspeedModelDurationByTurnId.get(turnId) ?? 0) + Math.max(0, payload.durationMs),
    );
  }
  switch (payload.type) {
    case "model_retry_scheduled": {
      const attempt = positiveInteger(payload.attempt, 1);
      const maxAttempts = Math.max(
        positiveInteger(payload.maxAttempts, attempt + 1),
        attempt + 1,
      );
      return ctx.setApiRetry({
        attempt,
        maxAttempts,
        nextRetryAt: ctx.ms(event) + nonNegativeInteger(payload.delayMs, 0),
        reasonCode:
          payload.errorCode === ModelErrorCode.ModelRequestVerificationConfigNetwork
            ? ModelErrorCode.ModelRequestVerificationConfigNetwork
            : modelRetryReasonCode(payload.reason),
      });
    }
    case "model_request_started":
      if (payload.streamRecovery) {
        return ctx.setApiRetry(
          streamRecoveryApiRetry(
            payload.streamRecovery.retryNumber,
            payload.streamRecovery.maxRetries,
            ctx.ms(event),
            ctx.snapshot.control.apiRetry?.reasonCode ?? "fault.network.sseDisconnected",
          ),
        );
      }
      // adapter attempt=2+ 只说明重试请求已发出，不代表连接恢复；
      // 保持当前状态，等首个有效 text/reasoning/tool 进展再清理，避免标签闪退。
      return positiveInteger(payload.attempt, 1) <= 1 ? ctx.setApiRetry(null) : [];
    case "model_request_completed":
      return ctx.setApiRetry(null);
    case "model_request_failed":
      return payload.retryable ? [] : ctx.setApiRetry(null);
    case "model_stream_stalled":
    case "model_first_provider_event":
    case "model_first_content":
    case "model_first_text":
    // 准入等待的两端是 runtime 观测，不是 UI 状态：
    // 不映射成重试/等待标签。
    case "model_request_queued":
    case "model_request_admitted":
    case "model_request_observation":
      return [];
  }
}

export function onStreamRecoveryStarted(ctx: ProjectionContext, event: SessionEvent): ConversationDelta[] {
  if (!ctx.acceptsActiveModelEvent(event)) return [];
  const payload = event.payload as StreamRecoveryStartedPayload;
  return ctx.setApiRetry(
    streamRecoveryApiRetry(
      payload.retryNumber,
      payload.maxRetries,
      ctx.ms(event),
      streamRecoveryReasonCode(payload.failureKind),
    ),
  );
}

export function onStreamRecoveryTailDiscarded(ctx: ProjectionContext, event: SessionEvent): ConversationDelta[] {
  if (!ctx.acceptsActiveModelEvent(event)) return [];
  // Bug 原因：Core 已用 tail_discarded 切断失败 assistant attempt，但旧 V4 投影忽略该事件，
  // 下一次 reasoning/text 到达时会把旧行误收口为 complete。这里必须先标 interrupted，
  // 让恢复流用新 assistant identity 打开新行，避免 UI 看起来像一次连续完整输出。
  // Bug 原因：断流时已由 tool_input_start 打开、但还没等到 tool_call 定稿的工具行也属于
  // 被作废的 tail——core 只为已提交的工具合成终态，这些行没人收口；恢复请求会用新的
  // toolCallId 再开一行，UI 于是并排出现两张「正在编写工作流」。已提交（running /
  // pendingApproval）的行不在此列，它们的终态由 executor 自己发布。
  return [
    ...closeStreamingRows(ctx, "interrupted"),
    ...ctx.closeOpenToolRows(event, "cancelled", (row) => row.status === "inputStreaming"),
  ];
}

export function onStreamRecoveryRetryStarted(ctx: ProjectionContext, event: SessionEvent): ConversationDelta[] {
  if (!ctx.acceptsActiveModelEvent(event)) return [];
  const payload = event.payload as StreamRecoveryRetryStartedPayload;
  return ctx.setApiRetry(
    streamRecoveryApiRetry(
      payload.retryNumber,
      payload.maxRetries,
      ctx.ms(event),
      ctx.snapshot.control.apiRetry?.reasonCode ?? "fault.network.sseDisconnected",
    ),
  );
}

function streamRecoveryApiRetry(
  retryNumber: number,
  maxRetriesValue: number,
  nextRetryAt: number,
  reasonCode: string,
): ApiRetryState {
  const attempt = positiveInteger(retryNumber, 1);
  const maxRetries = Math.max(positiveInteger(maxRetriesValue, attempt), attempt);
  return {
    attempt,
    maxAttempts: maxRetries + 1,
    nextRetryAt,
    reasonCode,
  };
}

export function onModelStreaming(ctx: ProjectionContext, fact: CanonicalAssistantSegmentFact): ConversationDelta[] {
  const event = fact.event;
  // 迟到终态不复活：非运行期到达的流式事件一律拒收。
  // assistant 守恒：正文类拒收不是无害丢弃——投影建立晚于
  // TurnStarted（订阅中途建 publisher）时，整段回复会静默消失直到刷新
  // （「回复整段消失」的 live 向量）。计数暴露给 gateway：置 stale 标记，
  // 下次订阅强制重新 hydration 从持久事实补齐。
  if (!ctx.isRunning()) {
    const dropped = fact.stream;
    if (
      dropped.kind === "text_start" ||
      dropped.kind === "text_delta" ||
      dropped.kind === "reasoning_start" ||
      dropped.kind === "reasoning_delta"
    ) {
      ctx.droppedContentStreamEventCount += 1;
    }
    return [];
  }
  const payload = fact.stream;
  switch (payload.kind) {
    case "text_start":
      return openTextRow(ctx, event, fact);
    case "text_delta": {
      const open = ctx.streamingTextRowId === null ? openTextRow(ctx, event, fact) : [];
      return [
        ...open,
        {
          op: "row.delta",
          rowId: ctx.streamingTextRowId as number,
          path: "text",
          append: payload.delta,
        },
      ];
    }
    case "text_end":
      return closeTextRow(ctx, "complete");
    case "reasoning_start":
      return openReasoningRow(ctx, event, fact);
    case "reasoning_delta": {
      const open =
        ctx.streamingReasoningRowId === null ? openReasoningRow(ctx, event, fact) : [];
      return [
        ...open,
        {
          op: "row.delta",
          rowId: ctx.streamingReasoningRowId as number,
          path: "text",
          append: payload.delta,
        },
      ];
    }
    case "reasoning_end":
      return closeReasoningRow(ctx);
    case "tool_input_start":
      return openToolRow(ctx, event, payload, fact.entityId);
    case "tool_input_delta": {
      return appendStreamingToolInput(ctx, event, payload);
    }
    case "tool_input_end":
      return flushStreamingToolInput(ctx, String(payload.toolCallId ?? ""));
    case "tool_call":
      return finalizeStreamingToolInput(ctx, event, payload);
    default:
      return [];
  }
}

function openTextRow(
  ctx: ProjectionContext,
  event: SessionEvent,
  fact: CanonicalAssistantSegmentFact,
): ConversationDelta[] {
  const close = closeTextRow(ctx, "complete");
  const continuationRowId = ctx.outputContinuationTextRowId;
  ctx.outputContinuationTextRowId = null;
  const continuationRow =
    continuationRowId === null ? undefined : ctx.findRow(continuationRowId);
  const currentTurnId = ctx.turnIdOf(event);
  const lastVisibleRow = ctx.snapshot.rows.window.at(-1);
  if (
    continuationRow?.kind === "assistantText" &&
    continuationRow.turnId === currentTurnId &&
    lastVisibleRow?.rowId === continuationRow.rowId
  ) {
    // runtime 的 output-token Continue 会为每次 provider 请求创建新的
    // assistantMessageId；旧投影因此把一句话拆成 history partial + 轮尾正文。length
    // 已经在 ModelComplete 上提供精确资格，这里只重新打开紧邻的同 turn text row，
    // 让外部 continuous/replayable 客户端都只观察到一条持续增长的 assistant。
    const {
      actions: _actions,
      assistantResponseId: _assistantResponseId,
      feedback: _feedback,
      ...continuedBase
    } = continuationRow;
    const row: AssistantTextRow = {
      ...continuedBase,
      entityId: fact.entityId,
      ...(fact.stream.assistantResponseId
        ? { assistantResponseId: fact.stream.assistantResponseId }
        : {}),
      state: "streaming",
    };
    ctx.streamingTextRowId = row.rowId;
    ctx.entityIdByRowId.set(row.rowId, fact.entityId);
    const previousMessageId = ctx.messageIdByRowId.get(row.rowId);
    if (previousMessageId) {
      ctx.outputContinuationRowIdByMessageId.set(previousMessageId, row.rowId);
    }
    if (fact.transcriptMessageId) {
      ctx.messageIdByRowId.set(row.rowId, fact.transcriptMessageId);
    }
    return [...close, { op: "row.upserted", row }];
  }

  // 不变量：非 output-token Continue 的新段必然新 rowId；已有 streaming 行先收口。
  const row: AssistantTextRow = {
    ...ctx.rowBase(event, ctx.turnIdOf(event), fact.entityId),
    kind: "assistantText",
    ...(fact.stream.assistantResponseId
      ? { assistantResponseId: fact.stream.assistantResponseId }
      : {}),
    text: "",
    state: "streaming",
  };
  ctx.streamingTextRowId = row.rowId;
  ctx.entityIdByRowId.set(row.rowId, fact.entityId);
  // forkAssistant 锚点：assistant 行 → 权威 messageId（provider 流首帧即带）。
  if (fact.transcriptMessageId) {
    ctx.messageIdByRowId.set(row.rowId, fact.transcriptMessageId);
  }
  return [...close, { op: "row.appended", row }];
}

function closeTextRow(ctx: ProjectionContext, state: "complete" | "interrupted"): ConversationDelta[] {
  if (ctx.streamingTextRowId === null) return [];
  const row = ctx.findRow(ctx.streamingTextRowId);
  ctx.streamingTextRowId = null;
  if (row?.kind !== "assistantText") return [];
  return [{ op: "row.upserted", row: { ...row, state } }];
}

export function onAssistantFeedbackUpdated(ctx: ProjectionContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as AssistantFeedbackUpdatedPayload;
  // 一条消息有多个文字块时，live 与冷恢复都是一块一行；UI 从最后一个文字行读反馈，
  // 写到第一行会让反馈在多行时不显示（docs/chat/assistant-latest-part-actions.md）。
  const row = ctx.snapshot.rows.window.findLast(
    (candidate): candidate is AssistantTextRow =>
      candidate.kind === "assistantText" && candidate.entityId === payload.entityId,
  );
  if (!row) return [];
  if (payload.feedback === null) {
    if (row.feedback === undefined) return [];
    const { feedback: _removedFeedback, ...withoutFeedback } = row;
    return [{ op: "row.upserted", row: withoutFeedback }];
  }
  if (row.feedback === payload.feedback) return [];
  return [{ op: "row.upserted", row: { ...row, feedback: payload.feedback } }];
}

export function onHighspeedMetricsUpdated(ctx: ProjectionContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as HighspeedMetricsUpdatedPayload;
  const row = ctx.snapshot.rows.window.find(
    (candidate): candidate is UserInputRow =>
      candidate.kind === "userInput" && candidate.entityId === payload.entityId,
  );
  if (!row) return [];
  // Bug 根因：终态指标更新曾整体替换 row.highspeed。payload 来自 transcript 原始 metadata + 耗时字段，
  // 不含 live 投影刚由 TurnExecutionModelFallback 写入的 fallbackAt；降级 Toast 依赖的字段被清空，
  // live 与 cold/replay 的结果也不一致。指标更新是增量补充：字段级合并、只增不删（spec §5）。
  return [
    {
      op: "row.upserted",
      row: { ...row, highspeed: { ...row.highspeed, ...payload.highspeed } },
    },
  ];
}

export function onTurnExecutionModelFallback(ctx: ProjectionContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as TurnExecutionModelFallbackPayload;
  // Bug 根因：fallback 会作废当前 assistant attempt，但旧投影只更新输入行元数据，仍把旧模型的
  // text/reasoning row 留在 streaming；原模型续流时这些内容会被误标 complete，缺少 text_start 时
  // 甚至直接拼到同一行。未定稿的 tool input 同样不会收到 tool_call，必须随废弃 attempt 一起收口。
  // 已提交执行的工具不在这里处理，它们由 core 的 tool_abandoned 事件收口。
  const discardedStreamDeltas = ctx.acceptsActiveModelEvent(event)
    ? [
        ...closeStreamingRows(ctx, "interrupted"),
        ...ctx.closeOpenToolRows(event, "cancelled", (row) => row.status === "inputStreaming"),
      ]
    : [];
  // 卡过期与其他加速请求失败都投影到同一张加速输入行：fallbackAt 触发一次性提示，
  // fallbackReason 让 Renderer 区分“卡已到期”与“加速服务不可用”两种文案。
  const turnId = ctx.turnIdOf(event);
  const row = ctx.snapshot.rows.window.find(
    (candidate): candidate is UserInputRow =>
      candidate.kind === "userInput" &&
      // Bug 根因：cold hydration 会重建 product turnId，不能再拿 runtime turnId
      // 关联已持久化的输入；inputId/sourceCommandId 才是跨恢复稳定身份。
      (candidate.turnId === turnId ||
        (payload.inputId !== undefined && candidate.sourceCommandId === payload.inputId)) &&
      candidate.highspeed !== undefined,
  );
  if (!row?.highspeed) return discardedStreamDeltas;
  return [
    ...discardedStreamDeltas,
    {
      op: "row.upserted",
      row: {
        ...row,
        highspeed: {
          ...row.highspeed,
          fallbackAt: event.timestamp.getTime(),
          fallbackReason: payload.reason,
        },
      },
    },
  ];
}

function openReasoningRow(
  ctx: ProjectionContext,
  event: SessionEvent,
  fact: CanonicalAssistantSegmentFact,
): ConversationDelta[] {
  const close = closeReasoningRow(ctx);
  const row: ReasoningRow = {
    ...ctx.rowBase(event, ctx.turnIdOf(event), fact.entityId),
    kind: "reasoning",
    // Bug 原因：canonical stream 已携带 assistant response 身份，但旧投影只在正文与工具行
    // 保存它，UI 因而无法把同 response 的 reasoning 确定性归入 CUA Group。
    ...(fact.stream.assistantResponseId
      ? { assistantResponseId: fact.stream.assistantResponseId }
      : {}),
    text: "",
    state: "streaming",
  };
  ctx.streamingReasoningRowId = row.rowId;
  ctx.entityIdByRowId.set(row.rowId, fact.entityId);
  return [...close, { op: "row.appended", row }];
}

function closeReasoningRow(ctx: ProjectionContext, state: "complete" | "interrupted" = "complete"): ConversationDelta[] {
  if (ctx.streamingReasoningRowId === null) return [];
  const row = ctx.findRow(ctx.streamingReasoningRowId);
  ctx.streamingReasoningRowId = null;
  if (row?.kind !== "reasoning") return [];
  return [{ op: "row.upserted", row: { ...row, state } }];
}

export function closeStreamingRows(ctx: ProjectionContext, state: "complete" | "interrupted"): ConversationDelta[] {
  return [...closeTextRow(ctx, state), ...closeReasoningRow(ctx, state)];
}

import {
  SessionEventType,
  parseCheckpointCreatedPayload,
  turnFileChangeSummarySchema,
  type CompactLifecyclePayload,
  type SessionEvent,
} from "@zcode/contracts";
import type {
  ConversationDelta,
  TimelineMarkerPayload,
  TimelineMarkerRow,
} from "@zcode/shared/zcode-protocol-v4";
import { mapCompactMarkerOrigin, mapCompactMarkerStatus } from "../projection-rows.js";
import type { ProjectionContext } from "./context.js";
import { reportedUsageCount } from "./model.js";

type HistoryContext = Pick<
  ProjectionContext,
  | "compactMarkerRowIdByOperationId"
  | "contextWindowState"
  | "controlPatch"
  | "editTargetByEntityId"
  | "entityIdByRowId"
  | "findRow"
  | "hookRowIdByInvocationId"
  | "matchesCurrentModelTurn"
  | "messageIdByRowId"
  | "ms"
  | "outputContinuationRowIdByMessageId"
  | "rewoundHookInvocationIds"
  | "rowBase"
  | "rowIdForMessageId"
  | "snapshot"
  | "stableCompactCoverageBoundaryRowId"
  | "turnHeaderRowIdByTurnId"
  | "turnIdOf"
>;

export function onFileChanges(ctx: HistoryContext, event: SessionEvent): ConversationDelta[] {
  if (String(event.sessionId) !== ctx.snapshot.sessionId) return [];
  const checkpoint =
    event.type === SessionEventType.CheckpointCreated
      ? parseCheckpointCreatedPayload(event.payload)
      : undefined;
  const summary = checkpoint
    ? checkpoint.fileChanges
    : turnFileChangeSummarySchema.parse(event.payload);
  if (!summary || summary.files === 0) return [];
  const messageId = checkpoint
    ? String(checkpoint.targetMessageId ?? checkpoint.messageId)
    : (summary as { messageId?: string }).messageId;
  if (!messageId) return [];
  // 按稳定消息归属，不能把迟到 checkpoint 归到当前 runtime 的新 queue 轮。
  const target = [...ctx.messageIdByRowId].find(([, id]) => id === messageId);
  const turnId = target ? ctx.findRow(target[0])?.turnId : undefined;
  const rowId = turnId ? ctx.turnHeaderRowIdByTurnId.get(turnId) : undefined;
  const row = rowId === undefined ? undefined : ctx.findRow(rowId);
  if (row?.kind !== "turnHeader") return [];
  if ((row.fileChanges?.version ?? 0) >= (summary.version ?? 0)) return [];
  return [
    {
      op: "row.upserted",
      // 收尾可能晚于 Stop/TurnError，不重开结束行，也不清除已撤销状态。
      row: {
        ...row,
        fileChanges: {
          files: summary.files,
          additions: summary.additions,
          deletions: summary.deletions,
          version: summary.version,
          ...(summary.discontinuous ? { discontinuous: true } : {}),
          state: row.fileChanges?.state ?? "active",
        },
      },
    },
  ];
}

/**
 * rewind/edit/retry 的 live 投影截断（editUserQuery/retryTurn 的
 * `row.removed(target 起)`）。RewindTriggered 带 targetMessageId → 反查 rowId →
 * 从该行所属 turn 的首行（turnHeader）起整段移除，让 live 订阅者即时看到截断，
 * 后续 editRerun 新 turn 走既有事件路径追加。冷订阅/刷新的 truncated transcript
 * 由 transcript 合成 hydration 兜底重建。
 * messageId 反查不到（user 行暂无 messageId、或迟到）时返回空，不误删。
 */
export function onRewindTriggered(ctx: HistoryContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as {
    targetMessageId?: string;
    scope?: string;
    branchCutAfterMessageId?: string;
    branchGeneration?: number;
    createdMessageId?: string;
    reason?: string;
  };
  if (payload.scope === "workspace" && payload.reason === "file_summary_rewind") {
    const targetMessageId = payload.targetMessageId;
    if (!targetMessageId) return [];
    const targetRowId = ctx.rowIdForMessageId(targetMessageId);
    if (targetRowId === null) return [];
    const targetRow = ctx.findRow(targetRowId);
    if (!targetRow) return [];
    const headerRowId = ctx.turnHeaderRowIdByTurnId.get(targetRow.turnId);
    const headerRow = headerRowId !== undefined ? ctx.findRow(headerRowId) : undefined;
    if (headerRow?.kind !== "turnHeader" || !headerRow.fileChanges) return [];
    return [
      {
        op: "row.upserted",
        row: {
          ...headerRow,
          fileChanges: {
            ...headerRow.fileChanges,
            state: "reverted",
          },
        },
      },
    ];
  }
  // 新语义只消费带 branchGeneration/cut 的已提交 conversation rewind；createdMessageId
  // 仅兼容旧 transcript。失败/冲突不发事件，因此不会制造 UI 假截断。
  const applied =
    (payload.branchGeneration !== undefined && payload.branchCutAfterMessageId !== undefined) ||
    payload.createdMessageId !== undefined;
  if ((payload.scope !== "conversation" && payload.scope !== "both") || !applied) return [];
  const targetMessageId = payload.targetMessageId;
  if (!targetMessageId) return [];
  const targetRowId = ctx.rowIdForMessageId(targetMessageId);
  if (targetRowId === null) return [];
  const targetRow = ctx.findRow(targetRowId);
  if (!targetRow) return [];
  // 从该行所属 turn 的首行起移除（整段 turn 被 rewind/edit/retry 替换）。
  const turnHeaderRowId = ctx.turnHeaderRowIdByTurnId.get(targetRow.turnId) ?? targetRowId;
  const fromRowId = Math.min(turnHeaderRowId, targetRowId);
  // 清理被移除行的 messageId/tool 索引，避免悬挂映射。
  for (const [rowId] of ctx.messageIdByRowId) {
    if (rowId >= fromRowId) ctx.messageIdByRowId.delete(rowId);
  }
  for (const [messageId, rowId] of ctx.outputContinuationRowIdByMessageId) {
    if (rowId >= fromRowId) ctx.outputContinuationRowIdByMessageId.delete(messageId);
  }
  for (const [rowId, entityId] of ctx.entityIdByRowId) {
    if (rowId >= fromRowId) {
      ctx.entityIdByRowId.delete(rowId);
      ctx.editTargetByEntityId.delete(entityId);
    }
  }
  for (const [hookInvocationId, rowId] of ctx.hookRowIdByInvocationId) {
    if (rowId >= fromRowId) {
      ctx.rewoundHookInvocationIds.add(hookInvocationId);
      ctx.hookRowIdByInvocationId.delete(hookInvocationId);
    }
  }
  return [{ op: "row.removed", fromRowId }];
}

// ── compact marker（compact 命令效果）──
// 同一 operationId 全生命周期占同一 marker row：running → success/failed/noop/cancelled。
// 归属：marker 落在事件到达时的行尾，客户端零归属逻辑。

export function onCompactLifecycle(ctx: HistoryContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as CompactLifecyclePayload & {
    anchorMessageId?: string;
    tailStartMessageId?: string;
  };
  // 旧轮次的压缩完成不能清掉当前主请求观测或结束当前压缩。无活动轮次的历史回放仍可恢复标记。
  if (!ctx.matchesCurrentModelTurn(event)) return [];
  const existingRowId = ctx.compactMarkerRowIdByOperationId.get(payload.operationId);
  const existingRow = existingRowId !== undefined ? ctx.findRow(existingRowId) : undefined;
  const prev =
    existingRow?.kind === "timelineMarker" && existingRow.marker.type === "compact"
      ? existingRow.marker
      : undefined;

  const status = mapCompactMarkerStatus(payload.status);
  // 同一 operation 已提交后重投不能再次覆盖水位、清除新请求诊断或终止下一次压缩。
  if (prev?.status === "success") return [];
  if (status === "success") {
    const coverageMessageId = payload.tailStartMessageId ?? payload.anchorMessageId;
    const coverageRowId = coverageMessageId ? ctx.rowIdForMessageId(coverageMessageId) : null;
    if (coverageRowId !== null) {
      ctx.stableCompactCoverageBoundaryRowId = Math.max(
        ctx.stableCompactCoverageBoundaryRowId ?? 0,
        coverageRowId,
      );
      for (const [rowId, entityId] of ctx.entityIdByRowId) {
        if (rowId > ctx.stableCompactCoverageBoundaryRowId) continue;
        const target = ctx.editTargetByEntityId.get(entityId);
        if (target && !target.coveredByStableCompact) {
          ctx.editTargetByEntityId.set(entityId, {
            ...target,
            coveredByStableCompact: true,
          });
        }
      }
    }
  }
  // 损坏的压缩计数和缺报一样不能覆盖有效水位；成功提交仍须清空旧诊断，显式零则保留。
  const tokensAfter =
    reportedUsageCount(payload.truePostCompactTokenCount) ??
    reportedUsageCount(payload.postCompactTokenCount) ??
    // 重试阶段的计数不代表最终提交结果；成功事件缺报时保留原水位。
    (status === "success" ? undefined : prev?.tokensAfter);
  const marker: TimelineMarkerPayload = {
    type: "compact",
    origin: prev?.origin ?? mapCompactMarkerOrigin(payload.trigger),
    status,
    // 终态事件才带 token 计数；upsert 时保留已知值（retry 不清零）。
    ...(payload.preCompactTokenCount !== undefined || prev?.tokensBefore !== undefined
      ? { tokensBefore: payload.preCompactTokenCount ?? prev?.tokensBefore }
      : {}),
    ...(tokensAfter !== undefined ? { tokensAfter } : {}),
    // summary 全文按 ref 拉（同 toolOutput/get）；以 summaryMessageId 占位。
    ...(payload.summaryMessageId !== undefined || prev?.summaryRef
      ? {
          summaryRef:
            payload.summaryMessageId !== undefined
              ? String(payload.summaryMessageId)
              : prev?.summaryRef,
        }
      : {}),
  };

  const deltas: ConversationDelta[] = [];
  if (existingRow?.kind === "timelineMarker") {
    deltas.push({
      op: "row.upserted",
      row: {
        ...existingRow,
        marker,
        ...(payload.sourceCommandId ? { sourceCommandId: payload.sourceCommandId } : {}),
      },
    });
  } else {
    const row: TimelineMarkerRow = {
      ...ctx.rowBase(event, ctx.turnIdOf(event), String(payload.operationId)),
      kind: "timelineMarker",
      lane: "assistantWork",
      marker,
      ...(payload.sourceCommandId ? { sourceCommandId: payload.sourceCommandId } : {}),
    };
    ctx.compactMarkerRowIdByOperationId.set(payload.operationId, row.rowId);
    deltas.push({ op: "row.appended", row });
  }

  // compacting 进出 activeWorks（guard 同源派生：compactOperationLock /
  // compactingAcceptsFutureInput 由此驱动，与 formal-proof evaluateCompacting 对齐）。
  const otherWorks = ctx.snapshot.control.activeWorks.filter((work) => work.kind !== "compact");
  if (status === "running") {
    deltas.push({
      op: "state.updated",
      patch: ctx.controlPatch({
        activeWorks: [...otherWorks, { kind: "compact", startedAt: ctx.ms(event) }],
        canStop: true,
        stopState: "stoppable",
        stopTargetKind: otherWorks.length > 0 ? "mixed" : "compact",
      }),
    });
  } else {
    deltas.push({
      op: "state.updated",
      patch: ctx.controlPatch({
        activeWorks: otherWorks,
        ...(otherWorks.length === 0
          ? {
              canStop: false,
              stopState: "idle" as const,
              stopTargetKind: "unknown" as const,
            }
          : {}),
      }),
    });
  }

  // 成功替换历史后旧缓存和来源拆分均已失效。旧事件可能没有压缩后计数，
  // 此时只保留已知水位，不能因为没有新计数就让上个窗口的观测继续显示。
  const currentWindow = ctx.snapshot.usage.contextWindow;
  if (status === "success") {
    const usedTokens = tokensAfter ?? currentWindow?.usedTokens ?? ctx.contextWindowState.usedTokens;
    ctx.contextWindowState.hasUsageEvent = true;
    ctx.contextWindowState.usedTokens = usedTokens;
    const maxTokens = currentWindow?.maxTokens ?? ctx.contextWindowState.maxTokens;
    deltas.push({
      op: "state.updated",
      patch: {
        usage: {
          ...ctx.snapshot.usage,
          contextWindow:
            maxTokens === null
              ? null
              : {
                  usedTokens,
                  maxTokens,
                  autoCompactThresholdTokens: currentWindow?.autoCompactThresholdTokens ?? null,
                },
        },
      },
    });
  }
  return deltas;
}

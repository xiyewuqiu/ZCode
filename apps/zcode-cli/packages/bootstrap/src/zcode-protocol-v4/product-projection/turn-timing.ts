import type { SessionEvent } from "@zcode/contracts";
import type { ConversationDelta, TurnWorkSegment } from "@zcode/shared/zcode-protocol-v4";
import type { ProjectionContext } from "./context.js";

type TurnTimingContext = Pick<
  ProjectionContext,
  | "currentProductTurnStartedAtMs"
  | "currentTurnId"
  | "highspeedModelDurationByTurnId"
  | "highspeedToolIntervalsByTurnId"
  | "ms"
  | "productTurnSplitOrdinalByRuntimeTurnId"
  | "turnHeaderForEvent"
>;

// 工时按边界拆分：drain 切过轮的 runtimeTurn，最后一段 productTurn 的工时
// = 最后一次边界到完成，不再用整段 runtime duration（否则两段加和超真实时长）。
export function activeMsForCompletion(ctx: TurnTimingContext, event: SessionEvent, runtimeDuration?: number): number | undefined {
  const runtimeTurnId = String(event.turnId ?? ctx.currentTurnId ?? "turn-unknown");
  // 稳定 user messageId 映射并不代表发生过 queue drain 切段；只有 split ordinal
  // 存在时才按边界时间计算最后一段工时。否则 cold 合成事件的展示时间戳跨度很小，
  // 会错误覆盖 transcript 已计算好的整轮 duration。
  if (!ctx.productTurnSplitOrdinalByRuntimeTurnId.has(runtimeTurnId)) return runtimeDuration;
  if (ctx.currentProductTurnStartedAtMs === null) return runtimeDuration;
  return Math.max(0, ctx.ms(event) - ctx.currentProductTurnStartedAtMs);
}

export function upsertTurnHeader(
  ctx: TurnTimingContext,
  event: SessionEvent,
  state: "completedSuccess" | "completedInterrupted" | "failed",
  activeMs?: number,
  historyRoundCount?: number,
  highspeedTiming?: {
    modelDurationMs: number;
    toolDurationMs: number;
    otherDurationMs: number;
  },
): ConversationDelta[] {
  const row = ctx.turnHeaderForEvent(event);
  if (!row) return [];
  const endedAt = ctx.ms(event);
  return [
    {
      op: "row.upserted",
      row: {
        ...row,
        state,
        endedAt,
        ...(activeMs !== undefined ? { activeMs } : {}),
        ...highspeedTiming,
        ...(historyRoundCount !== undefined ? { historyRoundCount } : {}),
        ...(row.workSegments
          ? {
              workSegments: completeWorkSegments(row.workSegments, endedAt),
            }
          : {}),
      },
    },
  ];
}

export function recordHighspeedToolStarted(ctx: TurnTimingContext, turnId: string, toolCallId: string, startedAt: number): void {
  const intervals = ctx.highspeedToolIntervalsByTurnId.get(turnId) ?? new Map();
  intervals.set(toolCallId, { startedAt });
  ctx.highspeedToolIntervalsByTurnId.set(turnId, intervals);
}

export function recordHighspeedToolEnded(
  ctx: TurnTimingContext,
  turnId: string,
  toolCallId: string,
  endedAt: number,
  durationMs?: number,
): void {
  const intervals = ctx.highspeedToolIntervalsByTurnId.get(turnId) ?? new Map();
  const existing = intervals.get(toolCallId);
  const startedAt = existing?.startedAt ?? Math.max(0, endedAt - Math.max(0, durationMs ?? 0));
  intervals.set(toolCallId, {
    startedAt,
    endedAt: Math.max(
      startedAt,
      existing && durationMs !== undefined ? startedAt + durationMs : endedAt,
    ),
  });
  ctx.highspeedToolIntervalsByTurnId.set(turnId, intervals);
}

export function highspeedTimingForTurn(
  ctx: TurnTimingContext,
  turnId: string,
  activeMs?: number,
): { modelDurationMs: number; toolDurationMs: number; otherDurationMs: number } | undefined {
  const modelDurationMs = ctx.highspeedModelDurationByTurnId.get(turnId);
  const intervals = ctx.highspeedToolIntervalsByTurnId.get(turnId);
  if (modelDurationMs === undefined && intervals === undefined) return undefined;
  const sorted = [...(intervals?.values() ?? [])]
    .filter((interval) => interval.endedAt !== undefined)
    .sort((left, right) => left.startedAt - right.startedAt);
  let toolDurationMs = 0;
  let unionEnd = -1;
  for (const interval of sorted) {
    const start = Math.max(0, interval.startedAt);
    const end = Math.max(start, interval.endedAt ?? start);
    if (start > unionEnd) toolDurationMs += end - start;
    else if (end > unionEnd) toolDurationMs += end - unionEnd;
    unionEnd = Math.max(unionEnd, end);
  }
  const model = Math.max(0, modelDurationMs ?? 0);
  const otherDurationMs = Math.max(
    0,
    (activeMs ?? model + toolDurationMs) - model - toolDurationMs,
  );
  ctx.highspeedModelDurationByTurnId.delete(turnId);
  ctx.highspeedToolIntervalsByTurnId.delete(turnId);
  return { modelDurationMs: model, toolDurationMs, otherDurationMs };
}

export function openGuidedWorkSegment(ctx: TurnTimingContext, event: SessionEvent, triggerEntityId: string): ConversationDelta[] {
  const row = ctx.turnHeaderForEvent(event);
  if (!row || row.executionKind === "controlOnly") return [];
  const startedAt = ctx.ms(event);
  const existingSegments: TurnWorkSegment[] = row.workSegments ?? [
    {
      segmentId: `${row.turnId}:initial`,
      startedAt: row.startedAt,
    },
  ];
  // 旧 UI 为整个 product turn 只维护一个折叠状态，accepted guide 只能
  // 作为普通行插入，无法恢复独立工作区。分段边界必须由 CLI 记录，React 不能按邻接行猜。
  const workSegments = [
    ...completeWorkSegments(existingSegments, startedAt),
    {
      segmentId: triggerEntityId,
      triggerEntityId,
      startedAt,
    },
  ];
  return [{ op: "row.upserted", row: { ...row, workSegments } }];
}

export function completeWorkSegments(
  segments: readonly TurnWorkSegment[],
  endedAt: number,
): TurnWorkSegment[] {
  return segments.map((segment, index) =>
    index === segments.length - 1 && segment.endedAt === undefined
      ? {
          ...segment,
          endedAt,
          activeMs: Math.max(0, endedAt - segment.startedAt),
        }
      : segment,
  );
}

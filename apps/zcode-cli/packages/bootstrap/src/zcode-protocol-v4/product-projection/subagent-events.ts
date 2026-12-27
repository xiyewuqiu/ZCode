import type { SessionEvent } from "@zcode/contracts";
import { resolveZCodeBackgroundTaskControlKind } from "@zcode/shared";
import type {
  BackgroundWorkSummary,
  ConversationDelta,
  SubagentRow,
} from "@zcode/shared/zcode-protocol-v4";
import type { ProjectionContext } from "./context.js";

type SubagentEventsContext = Pick<
  ProjectionContext,
  | "findRow"
  | "hydrationAccumulator"
  | "liveSubagentStopControlByChildId"
  | "ms"
  | "rowBase"
  | "snapshot"
  | "stringPayload"
  | "subagentRowIdByAgentId"
  | "turnIdOf"
>;

// ── subagent 行镜像──
// schema/UI 已有 subagent row，但旧 reducer 未消费 Subagent* 事件；
// cold hydration 即使合成事件也无法恢复下钻行。这里让 live/cold 共用同一状态机。

export function onSubagentSpawned(ctx: SubagentEventsContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as Record<string, unknown>;
  const agentId = subagentAgentId(ctx, payload, event);
  const existing = findSubagentLifecycleRow(ctx, agentId, payload, event);
  if (existing) ctx.subagentRowIdByAgentId.set(agentId, existing.rowId);
  const childSessionId = ctx.stringPayload(payload, "childSessionId");
  const taskId = ctx.stringPayload(payload, "taskId");
  const executionId = ctx.stringPayload(payload, "executionId");
  if (childSessionId) {
    if (!ctx.hydrationAccumulator && taskId && executionId) {
      ctx.liveSubagentStopControlByChildId.set(childSessionId, { taskId, executionId });
    } else {
      ctx.liveSubagentStopControlByChildId.delete(childSessionId);
    }
  }
  const parentToolCallId = ctx.stringPayload(payload, "parentToolCallId");
  const resumedBackgroundWork = resumedSubagentBackgroundWorkDelta(
    ctx,
    event,
    payload,
    agentId,
    childSessionId,
  );
  if (
    existing?.status === "running" &&
    (!childSessionId || childSessionId === existing.childSessionId) &&
    (!parentToolCallId || parentToolCallId === existing.parentToolCallId) &&
    (payload.background !== true || existing.backgrounded === true)
  ) {
    return resumedBackgroundWork ? [resumedBackgroundWork] : [];
  }
  if (existing) {
    const row: SubagentRow = {
      ...existing,
      status: "running",
      summaryText:
        ctx.stringPayload(payload, "description") ??
        ctx.stringPayload(payload, "prompt") ??
        existing.summaryText,
      // resume 事件携带的是 SendMessage call id，但 parentToolCallId 是 row 的创建锚点；
      // 已存在的锚点不能作为生命周期字段被覆盖，否则 UI 无法再关联原 Agent 行。
      ...(!existing.parentToolCallId && parentToolCallId ? { parentToolCallId } : {}),
      ...(childSessionId ? { childSessionId } : {}),
      ...(payload.background === true ? { backgrounded: true as const } : {}),
      ...(payload.background === true ? { workId: agentId } : {}),
      startedAt: ctx.ms(event),
    };
    delete row.endedAt;
    return [
      { op: "row.upserted", row },
      ...(resumedBackgroundWork ? [resumedBackgroundWork] : []),
    ];
  }
  const row: SubagentRow = {
    ...ctx.rowBase(event, ctx.turnIdOf(event), agentId),
    kind: "subagent",
    ...(ctx.stringPayload(payload, "parentToolCallId")
      ? { parentToolCallId: ctx.stringPayload(payload, "parentToolCallId") }
      : {}),
    subagentType: ctx.stringPayload(payload, "agentType") ?? "subagent",
    status: "running",
    summaryText:
      ctx.stringPayload(payload, "description") ??
      ctx.stringPayload(payload, "summaryText") ??
      ctx.stringPayload(payload, "prompt") ??
      "",
    ...(ctx.stringPayload(payload, "childSessionId")
      ? { childSessionId: ctx.stringPayload(payload, "childSessionId") }
      : {}),
    ...(payload.background === true ? { backgrounded: true as const } : {}),
    ...(payload.background === true ? { workId: agentId } : {}),
    startedAt: ctx.ms(event),
  };
  ctx.subagentRowIdByAgentId.set(agentId, row.rowId);
  return [{ op: "row.appended", row }, ...(resumedBackgroundWork ? [resumedBackgroundWork] : [])];
}

function resumedSubagentBackgroundWorkDelta(
  ctx: SubagentEventsContext,
  event: SessionEvent,
  payload: Record<string, unknown>,
  agentId: string,
  childSessionId: string | undefined,
): ConversationDelta | undefined {
  if (payload.background !== true || payload.resumed !== true || !childSessionId) {
    return undefined;
  }

  // SendMessage resume 直接进入 subagent port，不经过 Agent tool executor，
  // 因而不会产生 tracker 的 BackgroundTaskStarted。SubagentSpawned 已是单一启动事实，
  // 这里在同一次 V4 transaction 内补齐可取消 work，避免再引入第二个可失败事件。
  const previous = ctx.snapshot.backgroundWorks;
  const existing = previous.find((work) => work.workId === agentId);
  const title =
    ctx.stringPayload(payload, "description") ??
    ctx.stringPayload(payload, "prompt") ??
    existing?.title ??
    agentId;
  if (
    existing?.status === "running" &&
    existing.kind === "subagent" &&
    existing.title === title &&
    existing.childSessionId === childSessionId &&
    existing.cancellable === true
  ) {
    return undefined;
  }
  const next: BackgroundWorkSummary = {
    workId: agentId,
    kind: "subagent",
    title,
    status: "running",
    startedAt: ctx.ms(event),
    cancellable: true,
    anchorRowId: existing?.anchorRowId ?? null,
    childSessionId,
  };
  const backgroundWorks = existing
    ? previous.map((work) => (work.workId === agentId ? next : work))
    : [...previous, next];
  return { op: "state.updated", patch: { backgroundWorks } };
}

export function onSubagentMessage(ctx: SubagentEventsContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as Record<string, unknown>;
  const row = findSubagentRow(ctx, subagentAgentId(ctx, payload, event));
  const append =
    ctx.stringPayload(payload, "summaryText") ??
    ctx.stringPayload(payload, "text") ??
    ctx.stringPayload(payload, "message");
  if (!row || !append) return [];
  return [{ op: "row.delta", rowId: row.rowId, path: "summaryText", append }];
}

export function onSubagentStopped(ctx: SubagentEventsContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as Record<string, unknown>;
  const agentId = subagentAgentId(ctx, payload, event);
  const existing = findSubagentLifecycleRow(ctx, agentId, payload, event);
  const stoppedChildSessionId =
    ctx.stringPayload(payload, "childSessionId") ?? existing?.childSessionId;
  const executionId = ctx.stringPayload(payload, "executionId");
  const liveControl = stoppedChildSessionId
    ? ctx.liveSubagentStopControlByChildId.get(stoppedChildSessionId)
    : undefined;
  // 同一 child 恢复后会复用 row；旧执行的迟到终态不能清除新执行的控制能力。
  if (executionId && liveControl && executionId !== liveControl.executionId) return [];
  if (stoppedChildSessionId) ctx.liveSubagentStopControlByChildId.delete(stoppedChildSessionId);
  const parentToolCallId = ctx.stringPayload(payload, "parentToolCallId");
  const status = mapSubagentStatus(ctx.stringPayload(payload, "status"));
  const summaryText =
    ctx.stringPayload(payload, "summaryText") ??
    ctx.stringPayload(payload, "result") ??
    ctx.stringPayload(payload, "error") ??
    ctx.stringPayload(payload, "description") ??
    existing?.summaryText ??
    "";
  const row: SubagentRow = existing
    ? {
        ...existing,
        status,
        summaryText,
        endedAt: ctx.ms(event),
        // resumed child 的终态同样属于原 Agent row，只在旧 row 缺失锚点时补齐。
        ...(!existing.parentToolCallId && parentToolCallId ? { parentToolCallId } : {}),
        ...(ctx.stringPayload(payload, "childSessionId")
          ? { childSessionId: ctx.stringPayload(payload, "childSessionId") }
          : {}),
      }
    : {
        ...ctx.rowBase(event, ctx.turnIdOf(event), agentId),
        kind: "subagent",
        ...(ctx.stringPayload(payload, "parentToolCallId")
          ? {
              parentToolCallId: ctx.stringPayload(payload, "parentToolCallId"),
            }
          : {}),
        subagentType: ctx.stringPayload(payload, "agentType") ?? "subagent",
        status,
        summaryText,
        ...(ctx.stringPayload(payload, "childSessionId")
          ? { childSessionId: ctx.stringPayload(payload, "childSessionId") }
          : {}),
        ...(payload.background === true ? { backgrounded: true as const } : {}),
        ...(payload.background === true ? { workId: agentId } : {}),
        endedAt: ctx.ms(event),
      };
  ctx.subagentRowIdByAgentId.set(agentId, row.rowId);
  return [{ op: existing ? "row.upserted" : "row.appended", row }];
}

// cancelBackgroundWork：后台任务生命周期（BackgroundTaskStarted/Updated/Completed）
// → 维护 snapshot.backgroundWorks（后台工作面读它渲染 + cancel 入口）。
// taskId≡workId 无需翻译；status 归一到 summary 的 4 值封闭枚举。
export function onBackgroundTaskLifecycle(ctx: SubagentEventsContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as {
    taskId?: string;
    toolName?: string;
    taskKind?: string;
    command?: string;
    description?: string;
    status?: string;
    cancellable?: boolean;
    blocked?: boolean;
    parked?: boolean;
    childSessionId?: string;
    outputTail?: string;
    stderrTail?: string;
  };
  const workId = payload.taskId;
  if (!workId) return [];
  const prev = ctx.snapshot.backgroundWorks;
  const existing = prev.find((work) => work.workId === workId);
  const legacyKind = resolveZCodeBackgroundTaskControlKind(payload);
  // 新事件使用 runtime 的显式 taskKind；旧事件统一走 shared resolver，
  // 不能再在 reducer 内散落 Agent/Task/subagent 字符串分支。
  // "workflow" 是 workflow run（此前错标成 bash）；legacy resolver 里没有对应值，因为
  // legacy `Workflow` 工具刻意仍归 bash——两者是不同的东西，共用类别会让面板混在一起。
  const kind: BackgroundWorkSummary["kind"] =
    payload.taskKind === "subagent"
      ? "subagent"
      : payload.taskKind === "bash"
        ? "bash"
        : payload.taskKind === "workflow"
          ? "workflow"
          : legacyKind === "agent"
            ? "subagent"
            : legacyKind === "bash"
              ? "bash"
              : (existing?.kind ?? "bash");
  // 事件 status（running/completed/failed/timed_out/cancelled/spawn_error/lost）
  // → summary status（running/resultPending/failed/cancelled）。
  const rawStatus = payload.status ?? "running";
  const status: "running" | "resultPending" | "failed" | "cancelled" =
    rawStatus === "running"
      ? "running"
      : rawStatus === "cancelled"
        ? "cancelled"
        : rawStatus === "completed"
          ? "resultPending"
          : "failed";
  const title =
    payload.description?.trim() ||
    payload.command?.trim() ||
    existing?.title ||
    payload.toolName ||
    workId;
  const next: BackgroundWorkSummary = {
    ...(status !== "running" && (payload.stderrTail || payload.outputTail)
      ? { resultSummary: (payload.stderrTail || payload.outputTail)!.slice(-4096) }
      : {}),
    workId,
    kind,
    title,
    status,
    startedAt: existing?.startedAt ?? ctx.ms(event),
    ...(status === "running" ? {} : { endedAt: ctx.ms(event) }),
    ...(typeof payload.cancellable === "boolean"
      ? { cancellable: payload.cancellable }
      : existing?.cancellable !== undefined
        ? { cancellable: existing.cancellable }
        : {}),
    ...(typeof payload.blocked === "boolean"
      ? { blocked: payload.blocked }
      : existing?.blocked !== undefined
        ? { blocked: existing.blocked }
        : {}),
    // 只在 running 时保留：parked 是运行中的状态，进入终态后不再有意义。
    ...(status === "running" &&
    (typeof payload.parked === "boolean" ? payload.parked : existing?.parked) === true
      ? { parked: true }
      : {}),
    anchorRowId: existing?.anchorRowId ?? null,
    ...(payload.childSessionId
      ? { childSessionId: payload.childSessionId }
      : existing?.childSessionId
        ? { childSessionId: existing.childSessionId }
        : {}),
  };
  // 幂等：内容无变化不产 delta。
  if (
    existing &&
    existing.status === next.status &&
    existing.title === next.title &&
    existing.kind === next.kind &&
    existing.cancellable === next.cancellable &&
    existing.blocked === next.blocked &&
    existing.parked === next.parked &&
    existing.childSessionId === next.childSessionId &&
    existing.resultSummary === next.resultSummary
  ) {
    return [];
  }
  const backgroundWorks = existing
    ? prev.map((work) => (work.workId === workId ? next : work))
    : [...prev, next];
  return [
    {
      op: "state.updated",
      patch: {
        backgroundWorks,
        ...(status === "running" &&
        ctx.snapshot.activitySummaryDismissed?.workIds.includes(workId)
          ? {
              activitySummaryDismissed: {
                ...ctx.snapshot.activitySummaryDismissed,
                workIds: ctx.snapshot.activitySummaryDismissed.workIds.filter(
                  (id) => id !== workId,
                ),
              },
            }
          : {}),
      },
    },
  ];
}

function findSubagentRow(ctx: SubagentEventsContext, agentId: string): SubagentRow | undefined {
  const rowId = ctx.subagentRowIdByAgentId.get(agentId);
  if (rowId === undefined) return undefined;
  const row = ctx.findRow(rowId);
  return row?.kind === "subagent" ? row : undefined;
}

function findSubagentLifecycleRow(
  ctx: SubagentEventsContext,
  agentId: string,
  payload: Record<string, unknown>,
  event: SessionEvent,
): SubagentRow | undefined {
  const exact = findSubagentRow(ctx, agentId);
  if (exact) return exact;

  const parentToolCallId = ctx.stringPayload(payload, "parentToolCallId");
  if (!parentToolCallId) return undefined;
  const turnId = ctx.turnIdOf(event);
  // 晚订阅 hydration 无法从后台 Agent 的文本 tool output 恢复真实 agentId，
  // 会先用 toolCallId 合成一条 SubagentRow。后到的 live lifecycle 携带真实 agentId，
  // 旧逻辑因此追加第二行，UI 又会让无 childSessionId 的合成行抢占配对。父 tool call
  // 在同一 turn 内是稳定唯一身份，这里将真实事件归并回合成行并补齐 childSessionId。
  return ctx.snapshot.rows.window.find(
    (row): row is SubagentRow =>
      row.kind === "subagent" &&
      row.turnId === turnId &&
      row.parentToolCallId === parentToolCallId,
  );
}

function subagentAgentId(ctx: SubagentEventsContext, payload: Record<string, unknown>, event: SessionEvent): string {
  return (
    ctx.stringPayload(payload, "agentId") ??
    ctx.stringPayload(payload, "childSessionId") ??
    ctx.stringPayload(payload, "parentToolCallId") ??
    `subagent-${event.sequenceNumber}`
  );
}

function mapSubagentStatus(status: string | undefined): SubagentRow["status"] {
  switch (status) {
    case "completed":
    case "success":
      return "success";
    case "cancelled":
    case "stopped":
      return "cancelled";
    default:
      return "failed";
  }
}

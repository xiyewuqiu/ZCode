import type { AgentTeamMemberFact } from "@zcode/core";
import type {
  BackgroundWorkSummary,
  ConversationDelta,
  ConversationRow,
  PendingInteraction,
  RunningSubagentSummary,
  SubagentProjectionState,
  SubagentRow,
} from "@zcode/shared/zcode-protocol-v4";
import { setSubagentOutcome } from "./activity.js";
import type { ProjectionContext } from "./context.js";

type SubagentSummaryContext = Pick<
  ProjectionContext,
  | "completedActivityTotal"
  | "findRow"
  | "invalidSubagentChildSessionIds"
  | "liveSubagentStopControlByChildId"
  | "prospectiveSubagentRow"
  | "rowIndexById"
  | "snapshot"
  | "subagentOutcomeByChildId"
  | "subagentRowIdByAgentId"
  | "workflowChildSessionIds"
  | "workflowOutcomeByRunId"
>;

const SUBAGENT_ENDED_PREVIEW_LIMIT = 100;
const SUBAGENT_SUMMARY_PREVIEW_CHARS = 4096;
const SUBAGENT_TITLE_PREVIEW_CHARS = 256;
const SUBAGENT_TYPE_PREVIEW_CHARS = 128;

function sameChildIds(before: ReadonlySet<string>, after: ReadonlySet<string>): boolean {
  return before.size === after.size && [...before].every((id) => after.has(id));
}

// 结束结果是展示预览，不是历史目录；旧会话全量长结果曾撑爆 16 MiB 逻辑帧。
// live 和 cold seed 共用容量边界，完整结果仍保存在 child session 中。
export function boundEndedSubagentPreviews(
  items: NonNullable<SubagentProjectionState["ended"]>,
): NonNullable<SubagentProjectionState["ended"]> {
  return items
    .sort(
      (left, right) =>
        (right.endedAt ?? 0) - (left.endedAt ?? 0) ||
        right.childSessionId.localeCompare(left.childSessionId),
    )
    .slice(0, SUBAGENT_ENDED_PREVIEW_LIMIT)
    .map((item) => ({
      ...item,
      title: item.title.slice(0, SUBAGENT_TITLE_PREVIEW_CHARS),
      subagentType: item.subagentType.slice(0, SUBAGENT_TYPE_PREVIEW_CHARS),
      ...(item.summary === undefined
        ? {}
        : { summary: item.summary.slice(0, SUBAGENT_SUMMARY_PREVIEW_CHARS) }),
    }));
}

/**
 * Subagent row 与摘要投影在同一个 event transaction 内 materialize。
 * 旧 UI 在 spawn 后另查 session/subagents；7 个并发 child 中查询若恰好落在
 * 最后一个 session 持久化前，就会永久缓存 6，直到切换 Session 才重查。现在 renderer
 * 只消费这里随 row 一起提交的完整态，不再存在事件/查询双时钟。
 */
export function shouldMaterializeSubagentProjection(ctx: SubagentSummaryContext, reduced: readonly ConversationDelta[]): boolean {
  // Bug 原因：仅 batch 按真实输入筛选，live 文本/工具流也反复物化全部 child 历史。
  // 三条路径共用同一依赖判定；无关行和 Workflow 进度不改变 child 行或执行/权限状态。
  let backgroundWorks = ctx.snapshot.backgroundWorks;
  let pendingInteractions = ctx.snapshot.pendingInteractions;
  for (const delta of reduced) {
    switch (delta.op) {
      case "row.appended":
      case "row.upserted":
        if (delta.row.kind === "subagent" || ctx.findRow(delta.row.rowId)?.kind === "subagent") {
          return true;
        }
        break;
      case "row.delta":
        if (ctx.findRow(delta.rowId)?.kind === "subagent") return true;
        break;
      case "row.removed":
        // 后缀删除可能同时移除 subagent row；不为判定再预扫描一次 rows。
        return true;
      case "state.updated":
        if (delta.patch.pendingInteractions !== undefined)
          pendingInteractions = delta.patch.pendingInteractions;
        if (delta.patch.backgroundWorks !== undefined)
          backgroundWorks = delta.patch.backgroundWorks;
        break;
      case "pluginUi.resourceUpdated":
      case "pluginUi.resourceListChanged":
      case "pluginUi.instanceClosed":
      case "pluginUi.appToolCall":
      // 非行 op：只动 workflowRuns 状态键，与 subagent 行投影的输入没有交集。
      case "workflowRun.updated":
      case "workflowRun.removed":
        break;
      default: {
        const exhaustiveDelta: never = delta;
        return exhaustiveDelta;
      }
    }
  }
  // 普通审批不改变 child 等待状态；不能因为主代理审批扫描完整历史索引。
  if (pendingInteractions !== ctx.snapshot.pendingInteractions) {
    const before = waitingSubagentChildIds(ctx.snapshot.pendingInteractions);
    const after = waitingSubagentChildIds(pendingInteractions);
    if (before.size !== after.size || [...before].some((id) => !after.has(id))) return true;
  }
  if (backgroundWorks === ctx.snapshot.backgroundWorks) return false;
  // Bash 也更新后台列表，但 child 摘要只依赖受阻与 parked 的身份集合；列表变化不等于依赖变化。
  // parked（07-subagent.md「子代理自己的后台工作」）只改后台列表，不比较它，等待后台任务的显示就不会更新。
  return (
    !sameChildIds(
      blockedSubagentChildIds(ctx.snapshot.backgroundWorks),
      blockedSubagentChildIds(backgroundWorks),
    ) ||
    !sameChildIds(
      parkedSubagentChildIds(ctx.snapshot.backgroundWorks),
      parkedSubagentChildIds(backgroundWorks),
    )
  );
}

function waitingSubagentChildIds(interactions: readonly PendingInteraction[]): Set<string> {
  return new Set(
    interactions.flatMap((interaction) => {
      // hook review 等交互没有 origin，不能将其误判为 child 审批。
      const origin = "origin" in interaction.payload ? interaction.payload.origin : undefined;
      return origin?.kind === "subagent" ? [origin.childSessionId] : [];
    }),
  );
}

function blockedSubagentChildIds(works: readonly BackgroundWorkSummary[]): Set<string> {
  return new Set(
    works.flatMap((work) =>
      work.kind === "subagent" && work.status === "running" && work.blocked && work.childSessionId
        ? [work.childSessionId]
        : [],
    ),
  );
}

// 后台子代理 parked：这一轮已结束，在等它自己的后台工作（07-subagent.md「子代理自己的后台工作」）。
// subagents.running 的 parked 只从 backgroundWorks 推出；live、重新计算的判断和 cold seed 共用这一个判断，调用方
// 只给 status 为 running 的项加 parked（waiting、blocked 不显示 parked）。
export function parkedSubagentChildIds(works: readonly BackgroundWorkSummary[]): Set<string> {
  return new Set(
    works.flatMap((work) =>
      work.kind === "subagent" && work.status === "running" && work.parked && work.childSessionId
        ? [work.childSessionId]
        : [],
    ),
  );
}

export function materializeSubagentProjection(
  ctx: SubagentSummaryContext,
  reduced: readonly ConversationDelta[],
  removedMessageIds?: readonly string[],
  teamFact?: AgentTeamMemberFact,
  spawnedChildId?: string,
): ConversationDelta[] {
  // 只接受 Core 当前执行附带的事实。parked/等待态的重算复用原展示，resume 则不能继承旧执行。
  const teamFields = (childId: string, prior?: RunningSubagentSummary["team"]) => {
    const control = ctx.liveSubagentStopControlByChildId.get(childId);
    if (teamFact?.childSessionId === childId &&
        teamFact.summary.coordinatorSessionId === ctx.snapshot.sessionId &&
        (!control || (control.executionId === teamFact.executionId && control.taskId === teamFact.summary.taskId)) &&
        (!prior || teamFact.summary.branchGeneration >= prior.branchGeneration)) {
      return { team: teamFact.summary };
    }
    return prior && childId !== spawnedChildId && removedMessageIds === undefined ? { team: prior } : {};
  };
  let previous: SubagentProjectionState = ctx.snapshot.subagents ?? {
    revision: 0,
    childSessionIds: [],
    running: [],
    endedTotal: 0,
  };
  // 读取本事务的权威子会话状态。
  for (const delta of reduced) {
    if (delta.op !== "state.updated") continue;
    if (delta.patch.subagents !== undefined) previous = delta.patch.subagents;
  }
  const previousRunningById = new Map(
    previous.running.map((item) => [item.childSessionId, item]),
  );
  // 按身份索引上一版摘要，避免每个 child 都扫描 ended 列表。
  const previousEndedById = new Map(
    (previous.ended ?? []).map((item) => [item.childSessionId, item]),
  );
  const latestRowByChildId = new Map<string, SubagentRow>();
  const collectSubagentRow = (row: SubagentRow | null): void => {
    if (row?.childSessionId && !ctx.invalidSubagentChildSessionIds.has(row.childSessionId)) {
      latestRowByChildId.set(row.childSessionId, row);
    }
  };
  // 性能问题根因：旧实现先复制完整 rows 数组，再扫描所有普通 conversation rows。
  // subagentRowIdByAgentId 已是 reducer 查找用的派生索引；这里按 rowId 去重，并通过
  // rowIndexById 恢复当前时间线顺序；row.removed 应用后会清理已失效的 alias。
  const currentRowIds = new Set(ctx.subagentRowIdByAgentId.values());
  for (const delta of reduced) {
    if (delta.op === "row.upserted") {
      if (delta.row.kind === "subagent" || ctx.findRow(delta.row.rowId)?.kind === "subagent") {
        currentRowIds.add(delta.row.rowId);
      }
    } else if (delta.op === "row.delta" && ctx.findRow(delta.rowId)?.kind === "subagent") {
      currentRowIds.add(delta.rowId);
    }
  }
  const currentRows: Array<{ rowIndex: number; row: ConversationRow }> = [];
  for (const rowId of currentRowIds) {
    const rowIndex = ctx.rowIndexById.get(rowId);
    const row = rowIndex === undefined ? undefined : ctx.snapshot.rows.window[rowIndex];
    if (rowIndex !== undefined && row !== undefined) currentRows.push({ rowIndex, row });
  }
  currentRows.sort((left, right) => left.rowIndex - right.rowIndex);
  for (const { row } of currentRows) {
    collectSubagentRow(ctx.prospectiveSubagentRow(row, reduced, 0));
  }
  for (let index = 0; index < reduced.length; index += 1) {
    const delta = reduced[index]!;
    if (delta.op !== "row.appended") continue;
    collectSubagentRow(ctx.prospectiveSubagentRow(delta.row, reduced, index + 1));
  }

  let pendingInteractions = ctx.snapshot.pendingInteractions;
  let backgroundWorks = ctx.snapshot.backgroundWorks;
  for (const delta of reduced) {
    if (delta.op !== "state.updated") continue;
    if (delta.patch.pendingInteractions !== undefined) {
      pendingInteractions = delta.patch.pendingInteractions;
    }
    if (delta.patch.backgroundWorks !== undefined) {
      backgroundWorks = delta.patch.backgroundWorks;
    }
  }
  const waitingChildIds = waitingSubagentChildIds(pendingInteractions);
  const blockedChildIds = blockedSubagentChildIds(backgroundWorks);
  const parkedChildIds = parkedSubagentChildIds(backgroundWorks);

  // 回退旧逻辑把“无投影行”当成身份已撤销，误删较早的持久化成功项。
  // 只撤销明确移除的行／来源；同一 child 还有保留来源时继续计数。
  const removedFrom = reduced.reduce(
    (from, delta) => (delta.op === "row.removed" ? Math.min(from, delta.fromRowId) : from),
    Infinity,
  );
  const revokedChildIds = new Set(
    removedFrom === Infinity
      ? []
      : ctx.snapshot.rows.window.flatMap((row) =>
          row.rowId >= removedFrom && row.kind === "subagent" && row.childSessionId
            ? [row.childSessionId]
            : [],
        ),
  );
  const removedMessages = new Set(removedMessageIds);
  if (removedFrom !== Infinity || removedMessageIds !== undefined) {
    for (const [childId, outcome] of ctx.subagentOutcomeByChildId) {
      if (!outcome.parentMessageIds?.length) continue;
      const remaining = outcome.parentMessageIds.filter((id) => !removedMessages.has(id));
      if (remaining.length !== outcome.parentMessageIds.length) {
        ctx.subagentOutcomeByChildId.set(childId, { ...outcome, parentMessageIds: remaining });
      }
      if (remaining.length > 0) revokedChildIds.delete(childId);
      else revokedChildIds.add(childId);
    }
  }
  for (const childId of latestRowByChildId.keys()) revokedChildIds.delete(childId);
  const retainedEnded = (previous.ended ?? []).filter(
    (item) =>
      !latestRowByChildId.has(item.childSessionId) &&
      !revokedChildIds.has(item.childSessionId) &&
      !ctx.invalidSubagentChildSessionIds.has(item.childSessionId),
  );
  const childSessionIds = [
    ...new Set([
      ...latestRowByChildId.keys(),
      ...previous.childSessionIds.filter(
        (id) => !revokedChildIds.has(id) && !ctx.invalidSubagentChildSessionIds.has(id),
      ),
    ]),
  ];
  for (const childId of ctx.liveSubagentStopControlByChildId.keys()) {
    if (
      !latestRowByChildId.has(childId) ||
      latestRowByChildId.get(childId)?.status !== "running"
    ) {
      ctx.liveSubagentStopControlByChildId.delete(childId);
    }
  }
  const running: RunningSubagentSummary[] = [];
  for (const [childSessionId, row] of latestRowByChildId) {
    if (row.status !== "running") continue;
    const previousItem = previousRunningById.get(childSessionId);
    const title = previousItem?.title || row.summaryText.trim() || row.subagentType;
    const status: RunningSubagentSummary["status"] = waitingChildIds.has(childSessionId)
      ? "waiting"
      : blockedChildIds.has(childSessionId)
        ? "blocked"
        : "running";
    running.push({
      childSessionId,
      ...teamFields(childSessionId, previousItem?.team),
      ...(ctx.liveSubagentStopControlByChildId.get(childSessionId)
        ? { stopControl: ctx.liveSubagentStopControlByChildId.get(childSessionId) }
        : {}),
      agentId: row.entityId,
      ...(row.parentToolCallId ? { toolCallId: row.parentToolCallId } : {}),
      subagentType: row.subagentType,
      title,
      status,
      // parked 是可选字段，不是 status 新值：旧桌面拒收不认识的 status，丢掉不认识的字段。
      ...(status === "running" && parkedChildIds.has(childSessionId) ? { parked: true } : {}),
      ...(row.startedAt !== undefined ? { startedAt: row.startedAt } : {}),
    });
  }
  running.sort(
    (left, right) =>
      (right.startedAt ?? 0) - (left.startedAt ?? 0) ||
      right.childSessionId.localeCompare(left.childSessionId),
  );
  const endedTotal = childSessionIds.length - running.length;
  const ended = [...latestRowByChildId.entries()].flatMap(([childSessionId, row]) => {
    if (row.status === "running") return [];
    const prior =
      previousRunningById.get(childSessionId) ?? previousEndedById.get(childSessionId);
    // 冷恢复的持久化 child 结果可能晚于父会话首次 Agent 行；无关事件不能降级它。
    const priorEnded = previousEndedById.get(childSessionId);
    if (priorEnded && (priorEnded.endedAt ?? 0) > (row.endedAt ?? 0)) return [priorEnded];
    return [
      {
        childSessionId,
        ...teamFields(childSessionId, prior?.team),
        agentId: row.entityId,
        subagentType: row.subagentType,
        title: prior?.title || row.subagentType,
        summary: row.summaryText,
        status: row.status,
        ...(row.startedAt !== undefined ? { startedAt: row.startedAt } : {}),
        ...(row.endedAt !== undefined ? { endedAt: row.endedAt } : {}),
      },
    ];
  });
  const allowedChildIds = new Set(childSessionIds);
  for (const childId of ctx.subagentOutcomeByChildId.keys()) {
    if (!allowedChildIds.has(childId)) setSubagentOutcome(ctx, childId, undefined);
  }
  // 恢复只是改变结果，不是移除身份；删除已有键会触发事务 Map 的整表顺序备份。
  // 用非终态点更新撤销成功贡献，真实回退的身份清理仍走上面的删除路径。
  for (const item of running)
    setSubagentOutcome(ctx, item.childSessionId, { status: "running", endedAt: 0 });
  for (const item of ended) {
    const prior = ctx.subagentOutcomeByChildId.get(item.childSessionId);
    if (!prior || (item.endedAt ?? 0) >= prior.endedAt) {
      setSubagentOutcome(ctx, item.childSessionId, {
        status: item.status,
        endedAt: item.endedAt ?? 0,
      });
    }
  }
  const semanticState = {
    childSessionIds,
    running,
    endedTotal,
    ended: boundEndedSubagentPreviews([...ended, ...retainedEnded]),
  };
  const dismissed = ctx.snapshot.activitySummaryDismissed;
  const resumedIds = new Set(running.map((item) => item.childSessionId));
  const visibilityDeltas: ConversationDelta[] = dismissed?.subagentIds.some((id) =>
    resumedIds.has(id),
  )
    ? [
        {
          op: "state.updated",
          patch: {
            activitySummaryDismissed: {
              ...dismissed,
              subagentIds: dismissed.subagentIds.filter((id) => !resumedIds.has(id)),
            },
          },
        },
      ]
    : [];
  if (
    JSON.stringify(semanticState) ===
    JSON.stringify({
      childSessionIds: previous.childSessionIds,
      running: previous.running,
      endedTotal: previous.endedTotal,
      ended: previous.ended ?? [],
    })
  ) {
    return visibilityDeltas;
  }
  return [
    ...visibilityDeltas,
    {
      op: "state.updated",
      patch: {
        subagents: {
          revision: previous.revision + 1,
          ...semanticState,
        },
      },
    },
  ];
}

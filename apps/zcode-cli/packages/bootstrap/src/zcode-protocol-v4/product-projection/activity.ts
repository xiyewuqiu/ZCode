import {
  createSessionId,
  type DynamicWorkflowRunProgressPayload,
  type SessionEvent,
} from "@zcode/contracts";
import {
  diffWorkflowRunsState,
  reduceWorkflowRunsState,
  type ConversationDelta,
  type WorkflowRunProgressEnvelope,
} from "@zcode/shared/zcode-protocol-v4";
import type { ProjectionContext } from "./context.js";

type ActivityContext = Pick<
  ProjectionContext,
  | "completedActivityTotal"
  | "snapshot"
  | "subagentOutcomeByChildId"
  | "workflowChildSessionIds"
  | "workflowOutcomeByRunId"
>;

// Bug 原因：每条原子进度都复制并重数完整历史，长会话成本随历史线性增长。
// 复用事务索引，只按身份贡献变化更新标量；拒绝候选时标量不被采用，索引按原事务回滚。
export function setSubagentOutcome(
  ctx: ActivityContext,
  childId: string,
  outcome: { status: string; endedAt: number } | undefined,
): void {
  const prior = ctx.subagentOutcomeByChildId.get(childId);
  // 相关权限/执行状态可能要求重建摘要，但未变的 outcome 不应再创建事务写入。
  if (prior?.status === outcome?.status && prior?.endedAt === outcome?.endedAt) return;
  if (!ctx.workflowChildSessionIds.has(childId)) {
    ctx.completedActivityTotal +=
      Number(isCurrentSubagentSuccess(ctx, childId, outcome)) -
      Number(isCurrentSubagentSuccess(ctx, childId, prior));
  }
  if (outcome) ctx.subagentOutcomeByChildId.set(childId, { ...prior, ...outcome });
  else ctx.subagentOutcomeByChildId.delete(childId);
}

export function setWorkflowOutcome(
  ctx: ActivityContext,
  runId: string,
  outcome: { status: string; sequence: number; replayedSequence?: number },
): void {
  ctx.completedActivityTotal +=
    Number(isCurrentWorkflowSuccess(ctx, runId, outcome)) -
    Number(isCurrentWorkflowSuccess(ctx, runId, ctx.workflowOutcomeByRunId.get(runId)));
  ctx.workflowOutcomeByRunId.set(runId, outcome);
}

export function markWorkflowChild(ctx: ActivityContext, childId: string): void {
  if (ctx.workflowChildSessionIds.has(childId)) return;
  if (isCurrentSubagentSuccess(ctx, childId, ctx.subagentOutcomeByChildId.get(childId)))
    ctx.completedActivityTotal--;
  ctx.workflowChildSessionIds.set(childId, true);
}

export function countCompletedActivities(ctx: ActivityContext): number | null {
  return ctx.snapshot.completedActivityCount === null ? null : ctx.completedActivityTotal;
}

function isCurrentSubagentSuccess(
  ctx: ActivityContext,
  childId: string,
  outcome: { status: string; endedAt: number } | undefined,
  boundary = ctx.snapshot.activityAvatarDismissed,
): boolean {
  return (
    outcome?.status === "success" &&
    (!boundary?.subagentIds.includes(childId) || outcome.endedAt > boundary.at)
  );
}

function isCurrentWorkflowSuccess(
  ctx: ActivityContext,
  runId: string,
  outcome: { status: string } | undefined,
  boundary = ctx.snapshot.activityAvatarDismissed,
): boolean {
  return outcome?.status === "completed" && !boundary?.workflowRunIds.includes(runId);
}

/** 仅完整种子替换或批次边界改变时重建；流式文本和普通 Bash 不扫描历史。 */
export function recountCompletedActivities(ctx: ActivityContext, boundary = ctx.snapshot.activityAvatarDismissed): number {
  let count = 0;
  for (const [childId, outcome] of ctx.subagentOutcomeByChildId) {
    if (
      isCurrentSubagentSuccess(ctx, childId, outcome, boundary) &&
      !ctx.workflowChildSessionIds.has(childId)
    )
      count++;
  }
  for (const [runId, outcome] of ctx.workflowOutcomeByRunId) {
    if (isCurrentWorkflowSuccess(ctx, runId, outcome, boundary)) count++;
  }
  return count;
}

// ── dwf 实时运行态：DynamicWorkflowRunProgress → workflowRuns 状态键 ──
// 一条引擎 RunEvent 一条会话事件，归约成键级整体替换的权威态。走 reducer 而不是侧通道，
// 所以持久、可回放、冷恢复免费（先例：subagents 键）。
//
// 归约本体在 @zcode/shared 的 workflow-runs-reducer（与状态 schema 同居）：TUI 镜像要用
// 同一份归约，两处各写一份就是两个时钟（docs/dynamic-workflow/launch.md「The inline card」）。
// 留在这里的只有投影的非纯部分——从事件信封取载荷、把新旧状态之差发成键级增量。
export function onDynamicWorkflowRunProgress(ctx: ActivityContext, event: SessionEvent): ConversationDelta[] {
  // 先转 contracts 的有界 payload、再赋给 shared 的结构化入参：这行赋值就是"两边形状不漂移"
  // 的编译期闸（shared 不得反向依赖 contracts，所以入参类型只能结构化定义）。
  const envelope: WorkflowRunProgressEnvelope =
    event.payload as DynamicWorkflowRunProgressPayload;
  const synthetic =
    (event.payload as DynamicWorkflowRunProgressPayload).syntheticSettlement === true;
  const known = envelope.runId ? ctx.workflowOutcomeByRunId.get(envelope.runId) : undefined;
  const prior = ctx.snapshot.workflowRuns;
  // journal 摘要水位只保护计数；只有实际消费过的事件水位才可拒绝 buffer 重放。
  if (
    known?.replayedSequence !== undefined &&
    (synthetic
      ? (envelope.sequence ?? 0) < known.replayedSequence
      : (envelope.sequence ?? 0) <= known.replayedSequence)
  )
    return [];
  const workflowRuns = reduceWorkflowRunsState(prior, envelope);
  // null = 语义无变化（无效事件或同一条事件重放）：不产 delta，revision 不抬。
  if (workflowRuns === null) return [];
  // 发**差**而不是整键：一条引擎事件只动一个节点，整键重发是每事件 O(N) 字节、一条 run
  // 全程 O(N²)（workflow-runs-delta.ts 的文件头讲了这笔账怎么变成节点上界和 UI 卡死的）。
  // `applyAll(prior, diff(prior, next))` 与 next **逐字节**一致是被 property 测试钉住的契约，
  // 所以 applyEventInternal 把这串 delta 应用回去之后，ctx.snapshot.workflowRuns 仍是 next。
  const deltas = diffWorkflowRunsState(prior, workflowRuns);
  const dismissed = ctx.snapshot.activitySummaryDismissed;
  const run = workflowRuns.runs.find((item) => item.runId === envelope.runId);
  if (run) {
    const advancesOutcome =
      !known ||
      (envelope.sequence ?? 0) > known.sequence ||
      (synthetic && (envelope.sequence ?? 0) === known.sequence);
    setWorkflowOutcome(ctx, run.runId, {
      // 预览淘汰后的辅助事件不能把已有成功改回 pending；只认生命周期事件。
      status:
        advancesOutcome &&
        (!known || envelope.eventType === "run-started" || envelope.eventType === "run-settled")
          ? run.status
          : known!.status,
      sequence: synthetic
        ? (known?.sequence ?? -1)
        : Math.max(known?.sequence ?? -1, envelope.sequence ?? 0),
      replayedSequence: synthetic ? known?.replayedSequence : (envelope.sequence ?? 0),
    });
    for (const actor of run.actors) {
      if (actor.sessionId) markWorkflowChild(ctx, actor.sessionId);
    }
    if (envelope.actorSessionId) markWorkflowChild(ctx, envelope.actorSessionId);
  }
  // 恢复沿用 runId：不撤销旧清除标记会让新一轮结束结果也被隐藏。
  // 仅处理有效运行更新，避免重复旧事件复活历史结果，并保留其他活动的边界。
  if (
    (run?.status === "running" || run?.status === "pending") &&
    dismissed?.workflowRunIds.includes(run.runId)
  ) {
    deltas.push({
      op: "state.updated",
      patch: {
        activitySummaryDismissed: {
          ...dismissed,
          workflowRunIds: dismissed.workflowRunIds.filter((id) => id !== run.runId),
        },
      },
    });
  }
  return deltas;
}

export function appendActivityDeltas(ctx: ActivityContext, deltas: ConversationDelta[]): void {
  // 发送空轮不能清头像；只有真实新活动/恢复开始，才把输入边界升级为头像边界。
  // 从同一事务的投影 delta 识别启动，重放和双端无需另存 UI 轮次状态。
  // BackgroundTask* 仅在内存，冷恢复需读取持久化工具启动；不能把排队/待审批算作启动。
  const startsBackgroundBash = deltas.some(
    (delta) =>
      (delta.op === "row.upserted" || delta.op === "row.appended") &&
      delta.row.kind === "toolCall" &&
      delta.row.toolName === "Bash" &&
      delta.row.status === "running" &&
      typeof delta.row.input === "object" &&
      delta.row.input !== null &&
      "run_in_background" in delta.row.input &&
      delta.row.input.run_in_background === true,
  );
  // SubagentSpawned 仅在内存；成功恢复回执持久化，冷重放据此还原批次。
  // 只认工具固定回执，不把 queued/steered、待审批或失败误判为恢复启动。
  const resumedChildren = deltas.flatMap((delta) => {
    if (
      (delta.op !== "row.upserted" && delta.op !== "row.appended") ||
      delta.row.kind !== "toolCall" ||
      delta.row.toolName !== "SendMessage" ||
      delta.row.status !== "success"
    )
      return [];
    const receipt =
      /^Agent "([^"]+)" was stopped \([^)]+\); resumed it in the background with your message\./.exec(
        delta.row.output?.text ?? "",
      );
    return receipt ? [createSessionId(`subagent_${receipt[1]}`)] : [];
  });
  if (
    resumedChildren.length > 0 ||
    startsBackgroundBash ||
    deltas.some(
      (delta) =>
        delta.op === "workflowRun.updated" ||
        (delta.op === "state.updated" && (delta.patch.backgroundWorks || delta.patch.subagents)),
    )
  ) {
    let avatarBoundary = ctx.snapshot.activitySummaryDismissed;
    let newActivity = startsBackgroundBash || resumedChildren.length > 0;
    const activeChildren = new Set([
      ...(ctx.snapshot.subagents?.running.map((item) => item.childSessionId) ?? []),
      ...resumedChildren,
    ]);
    const activeRuns = new Set(
      (ctx.snapshot.workflowRuns?.runs ?? [])
        .filter((run) => run.status === "running" || run.status === "pending")
        .map((run) => run.runId),
    );
    for (const delta of deltas) {
      if (delta.op === "state.updated") {
        if (delta.patch.activitySummaryDismissed)
          avatarBoundary = delta.patch.activitySummaryDismissed;
        if (
          delta.patch.backgroundWorks?.some(
            (work) =>
              work.status === "running" &&
              !ctx.snapshot.backgroundWorks.some(
                (old) => old.workId === work.workId && old.status === "running",
              ),
          )
        )
          newActivity = true;
        if (delta.patch.subagents) {
          for (const child of delta.patch.subagents.running) {
            if (!activeChildren.has(child.childSessionId)) newActivity = true;
            activeChildren.add(child.childSessionId);
          }
        }
      } else if (
        delta.op === "workflowRun.updated" &&
        (delta.run?.status === "running" || delta.run?.status === "pending")
      ) {
        if (!activeRuns.has(delta.runId)) newActivity = true;
        activeRuns.add(delta.runId);
      }
    }
    if (newActivity && avatarBoundary) {
      const next = {
        ...avatarBoundary,
        subagentIds: avatarBoundary.subagentIds.filter((id) => !activeChildren.has(id)),
        workflowRunIds: avatarBoundary.workflowRunIds.filter((id) => !activeRuns.has(id)),
      };
      if (JSON.stringify(next) !== JSON.stringify(ctx.snapshot.activityAvatarDismissed)) {
        deltas.push({ op: "state.updated", patch: { activityAvatarDismissed: next } });
      }
    }
  }
  // 旧计数跨批累计；只在新活动推进头像边界时重建，空轮不清除数字。
  const batchBoundary = deltas.findLast(
    (delta) => delta.op === "state.updated" && delta.patch.activityAvatarDismissed,
  );
  if (batchBoundary?.op === "state.updated") {
    ctx.completedActivityTotal = recountCompletedActivities(
      ctx,
      batchBoundary.patch.activityAvatarDismissed,
    );
  }
  // 预览外 child 的结果也会改变完整数，不能用有界预览是否变化决定是否发布。
  // 派生标量读取为常数成本，并与索引一起在当前候选事务中提交或回滚。
  const completedActivityCount = countCompletedActivities(ctx);
  if (completedActivityCount !== ctx.snapshot.completedActivityCount) {
    deltas.push({ op: "state.updated", patch: { completedActivityCount } });
  }
}

import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import {
  countCompletedActivities,
  markWorkflowChild,
  recountCompletedActivities,
  setWorkflowOutcome,
} from "./activity.js";
import type { ProjectionContext } from "./context.js";
import { cloneSparseModelSelection, sameSparseModelSelection, validContextCache } from "./model.js";
import { boundEndedSubagentPreviews, parkedSubagentChildIds } from "./subagent-summary.js";
import { TransactionalMap } from "./transactional-map.js";
import type { SessionConfigSeed, SessionSubagentsSeed, SessionUsageSeed } from "./types.js";

type SeedsContext = Pick<
  ProjectionContext,
  | "completedActivityTotal"
  | "configModeTouchedByEvent"
  | "configModelTouchedByEvent"
  | "configThoughtLevelsTouchedByEvent"
  | "contextWindowState"
  | "invalidSubagentChildSessionIds"
  | "snapshot"
  | "subagentOutcomeByChildId"
  | "workflowChildSessionIds"
  | "workflowOutcomeByRunId"
>;

/**
 * config 种子注入。
 *
 * 初始快照 config 曾写死空 provider/model +
 * mode="build"，而 ModelSelected 只在 switchModelConfig 后补发、SessionCreated 刻意
 * 不产 delta——runtime 真值（启动默认模型/项目持久化 mode/历史会话上次选型）从头到尾
 * 进不了投影。后果：① 新会话模型选择器显示空；② 项目持久化 mode=yolo 时 UI 显示
 * build，点 yolo 命中 handler 同值 no-op（判的是 runtime 真值），UI 永远无法收敛——
 * 打破了「revision 不变 ⇔ 无状态变化」的 CAS 不变量。
 *
 * 为什么这么修：种子直改 snapshot.config，不产 delta、不递增 revision/seq——
 * draft「无可见 delta」裁决不被破坏；事件触碰过的区块跳过（重放序
 * 在种子之后时日志值优先）。幂等：可在 ensurePublisher / hydration 后重复调用。
 */
export function seedConfig(ctx: SeedsContext, seed: SessionConfigSeed): void {
  const config = { ...ctx.snapshot.config };
  let changed = false;
  if (!config.permissionGrant && seed.permissionGrant) {
    config.permissionGrant = seed.permissionGrant;
    changed = true;
  }
  if (!ctx.configModelTouchedByEvent) {
    if (
      Object.hasOwn(seed, "modelSelection") &&
      !sameSparseModelSelection(config.modelSelection, seed.modelSelection)
    ) {
      // 恢复的空选择也有明确语义，不能因为 falsy 而保留历史事件里的旧选型。
      config.modelSelection = seed.modelSelection
        ? cloneSparseModelSelection(seed.modelSelection)
        : undefined;
      changed = true;
    }
    if (seed.provider !== undefined && config.provider !== seed.provider) {
      config.provider = seed.provider;
      changed = true;
    }
    if (seed.model !== undefined && config.model !== seed.model) {
      config.model = seed.model;
      changed = true;
    }
    if (seed.thought !== undefined && config.thought !== seed.thought) {
      config.thought = seed.thought;
      changed = true;
    }
  }
  const seedThoughtLevels = seed.thoughtLevels;
  if (
    !ctx.configThoughtLevelsTouchedByEvent &&
    seedThoughtLevels !== undefined &&
    (config.thoughtLevels.length !== seedThoughtLevels.length ||
      config.thoughtLevels.some((value, index) => value !== seedThoughtLevels[index]))
  ) {
    config.thoughtLevels = [...seedThoughtLevels];
    changed = true;
  }
  if (!ctx.configModeTouchedByEvent && seed.mode && config.mode !== seed.mode) {
    config.mode = seed.mode;
    changed = true;
  }
  if (
    !ctx.configModeTouchedByEvent &&
    seed.planEnabled !== undefined &&
    config.planEnabled !== seed.planEnabled
  ) {
    config.planEnabled = seed.planEnabled;
    changed = true;
  }
  if (changed) {
    ctx.snapshot = { ...ctx.snapshot, config };
  }
}

/**
 * 导入分享上下文的来源只读种子。
 *
 * shared_context 是 provider-only message，不应物化为用户气泡；来源标记通过
 * snapshot additive 字段下发，供 Desktop 在打开新会话后显示持久提示。该字段
 * 不属于 conversation rows，也不递增 revision/seq，避免伪造一轮对话。
 */
export function seedSharedContextImport(
  ctx: SeedsContext,
  source: ConversationSnapshot["sharedContextImport"] | null | undefined,
): void {
  const title = source?.title.trim();
  if (!title) return;
  if (
    ctx.snapshot.sharedContextImport?.title === title &&
    (source as { contextId?: string }).contextId ===
      (ctx.snapshot.sharedContextImport as { contextId?: string }).contextId &&
    (source as { status?: string }).status ===
      (ctx.snapshot.sharedContextImport as { status?: string }).status
  ) {
    return;
  }
  ctx.snapshot = {
    ...ctx.snapshot,
    sharedContextImport: {
      ...source,
      title,
    },
  };
}

export function seedUsage(ctx: SeedsContext, seed: SessionUsageSeed): void {
  const current = ctx.snapshot.usage;
  const currentContextWindow = current.contextWindow;
  if (currentContextWindow) {
    ctx.contextWindowState.usedTokens = currentContextWindow.usedTokens;
  }
  // 未知容量也有内部用量事实；迟到的恢复种子不能覆盖真实 ModelComplete/Compact 水位。
  if (ctx.contextWindowState.hasUsageEvent || ctx.contextWindowState.usedTokens > 0) {
    return;
  }
  // 历史种子只携带水位和可恢复累计，不能重建某一次请求的前缀比较。
  const { cacheObservation: _observation, cache: seedCache, ...seededContextWindow } = seed.contextWindow;
  const cache = seedCache && validContextCache(seedCache);
  if (!Number.isFinite(seededContextWindow.usedTokens) || seededContextWindow.usedTokens <= 0) {
    return;
  }
  const cumulative = {
    inputTokens: seed.cumulative?.inputTokens ?? current.cumulative.inputTokens,
    outputTokens: seed.cumulative?.outputTokens ?? current.cumulative.outputTokens,
    cacheReadTokens: seed.cumulative?.cacheReadTokens ?? current.cumulative.cacheReadTokens,
    cacheWriteTokens: seed.cumulative?.cacheWriteTokens ?? current.cumulative.cacheWriteTokens,
  };
  // 显式选模（含 null）只决定容量。已验证的聚合仍随真实水位恢复，不能因先有选模事件而丢失。
  const maxTokens = ctx.contextWindowState.touchedByEvent
    ? ctx.contextWindowState.maxTokens
    : seededContextWindow.maxTokens;
  if (maxTokens !== null && (!Number.isFinite(maxTokens) || maxTokens <= 0)) return;
  ctx.contextWindowState.usedTokens = seededContextWindow.usedTokens;
  ctx.contextWindowState.maxTokens = maxTokens;
  ctx.snapshot = {
    ...ctx.snapshot,
    usage: {
      contextWindow: maxTokens === null ? null : { ...seededContextWindow, maxTokens, ...(cache ? { cache } : {}) },
      cumulative,
    },
  };
}

/** 完整 journal 摘要只补缺失／更新水位，不覆盖较新的 live 事实。 */
export function seedWorkflowActivityHistory(
  ctx: SeedsContext,
  seed: import("@zcode/contracts").DynamicWorkflowActivityHistory | null,
): void {
  // 读取失败不能把有界回放伪装成完整历史；新种子可解除未知状态。
  ctx.snapshot = { ...ctx.snapshot, completedActivityCount: seed === null ? null : 0 };
  if (seed === null) return;
  // 详细回放只有八条 run；晚补完整种子时按持久化结算时间归档预览外历史。
  // 不能用目录加载时刻，也不能让旧种子覆盖更新的 live 执行。
  for (const key of ["activitySummaryDismissed", "activityAvatarDismissed"] as const) {
    const boundary = ctx.snapshot[key];
    if (!boundary) continue;
    const archived = seed.runs
      .filter(
        (item) =>
          item.status !== "running" &&
          item.status !== "pending" &&
          item.settledAt != null &&
          item.settledAt <= boundary.at &&
          item.sequence >= (ctx.workflowOutcomeByRunId.get(item.runId)?.sequence ?? -1),
      )
      .map((item) => item.runId);
    ctx.snapshot = {
      ...ctx.snapshot,
      [key]: {
        ...boundary,
        workflowRunIds: [...new Set([...boundary.workflowRunIds, ...archived])],
      },
    };
  }
  for (const item of seed.runs) {
    const prior = ctx.workflowOutcomeByRunId.get(item.runId);
    if (!prior || item.sequence > prior.sequence) {
      setWorkflowOutcome(ctx, item.runId, {
        ...prior,
        status: item.status,
        sequence: item.sequence,
      });
    }
  }
  for (const childId of seed.childSessionIds) markWorkflowChild(ctx, childId);
  ctx.completedActivityTotal = recountCompletedActivities(ctx);
  ctx.snapshot = { ...ctx.snapshot, completedActivityCount: countCompletedActivities(ctx) };
}

/**
 * 冷恢复的 subagent store 校验种子。transcript 可以恢复可见 row，但只有 session
 * store 能证明 child 已持久化为 subagent_child；因此在 candidate publisher 发布前
 * 用该种子整体替换 manifest，旧版本遗留的幽灵 child 不得进入 UI 权威态。
 */
export function seedSubagents(ctx: SeedsContext, seed: SessionSubagentsSeed): void {
  const childSessionIds = [...new Set(seed.childSessionIds)];
  const allowed = new Set(childSessionIds);
  ctx.invalidSubagentChildSessionIds = new Set(
    ctx.snapshot.rows.window.flatMap((row) =>
      row.kind === "subagent" && row.childSessionId && !allowed.has(row.childSessionId)
        ? [row.childSessionId]
        : [],
    ),
  );
  // 种子来自 strict 的旧版子代理查询，没有 parked：按 backgroundWorks 补上，与 materialize 同一个判断。
  const parkedChildIds = parkedSubagentChildIds(ctx.snapshot.backgroundWorks);
  const running = seed.running
    .filter((item) => allowed.has(item.childSessionId))
    .map((item) => {
      const { stopControl: _stopControl, parked: _parked, ...display } = item;
      return display.status === "running" && parkedChildIds.has(display.childSessionId)
        ? { ...display, parked: true }
        : display;
    });
  const runningIds = new Set(running.map((item) => item.childSessionId));
  const endedById = new Map(
    (ctx.snapshot.subagents?.ended ?? []).map((item) => [item.childSessionId, item]),
  );
  // SendMessage 的新终态不在父会话 Agent tool part 内；用同一持久化 child 查询补齐。
  for (const item of seed.ended ?? []) {
    const prior = endedById.get(item.childSessionId);
    if (!prior || (item.endedAt ?? 0) > (prior.endedAt ?? 0)) {
      endedById.set(item.childSessionId, item);
    } else if (item.team && item.endedAt === prior.endedAt && item.agentId === prior.agentId) {
      // 同一终态先由 transcript 生成时没有团队字段，补归属但不覆盖已归约的结果。
      endedById.set(item.childSessionId, { ...prior, team: item.team });
    }
  }
  ctx.subagentOutcomeByChildId = new TransactionalMap(
    childSessionIds.map((childSessionId) => {
      const item = endedById.get(childSessionId);
      return [
        childSessionId,
        {
          status: runningIds.has(childSessionId) ? "running" : (item?.status ?? "lost"),
          endedAt: runningIds.has(childSessionId) ? 0 : (item?.endedAt ?? 0),
          ...(seed.parentMessageIdsByChildId?.[childSessionId]
            ? { parentMessageIds: [...seed.parentMessageIdsByChildId[childSessionId]] }
            : {}),
        },
      ];
    }),
  );
  const dismissed = ctx.snapshot.activitySummaryDismissed;
  // 冷恢复先回放输入，再补目录；旧 child 未出现在回放中时也必须归入历史，不能复活本轮结果。
  const archivedSeedIds = (seed.ended ?? [])
    .filter(
      (item) =>
        dismissed &&
        allowed.has(item.childSessionId) &&
        !runningIds.has(item.childSessionId) &&
        (item.endedAt ?? 0) <= dismissed.at,
    )
    .map((item) => item.childSessionId);
  ctx.snapshot = {
    ...ctx.snapshot,
    ...(dismissed && archivedSeedIds.length > 0
      ? {
          activitySummaryDismissed: {
            ...dismissed,
            subagentIds: [...new Set([...dismissed.subagentIds, ...archivedSeedIds])],
          },
        }
      : {}),
    ...(ctx.snapshot.activityAvatarDismissed
      ? {
          activityAvatarDismissed: {
            ...ctx.snapshot.activityAvatarDismissed,
            subagentIds: [
              ...new Set([
                ...ctx.snapshot.activityAvatarDismissed.subagentIds,
                ...(seed.ended ?? [])
                  .filter(
                    (item) =>
                      allowed.has(item.childSessionId) &&
                      !runningIds.has(item.childSessionId) &&
                      (item.endedAt ?? 0) <= ctx.snapshot.activityAvatarDismissed!.at,
                  )
                  .map((item) => item.childSessionId),
              ]),
            ],
          },
        }
      : {}),
    subagents: {
      // 非空 cold manifest 必须至少从 1 开始；renderer 用 0 区分尚未建立权威态，
      // 否则旧 session 的 stateRevision=0 会让 child tab 失效同步被永久跳过。
      revision: Math.max(childSessionIds.length > 0 ? 1 : 0, Math.floor(seed.revision)),
      childSessionIds,
      running,
      endedTotal: Math.max(0, childSessionIds.length - running.length),
      // 冷恢复先回放结束事件，再校验持久化目录；整体替换曾丢掉有效的 ended 摘要。
      // 只保留合法且未重新运行的 child，会话内结束记录继续可见。
      ended: boundEndedSubagentPreviews(
        [...endedById.values()].filter(
          (item) => allowed.has(item.childSessionId) && !runningIds.has(item.childSessionId),
        ),
      ),
    },
  };
  ctx.completedActivityTotal = recountCompletedActivities(ctx);
  ctx.snapshot = { ...ctx.snapshot, completedActivityCount: countCompletedActivities(ctx) };
}

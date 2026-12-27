// sessions-index topic 的 CLI 侧归约：把一个 workspace 名下各会话的
// ConversationSnapshot 派生为 SessionSummary，并维护 conflated 最新态 + 产出 upsert/remove delta。
// 纯归约、无 IO；publisher（sessions-index-publisher）负责 seq 记账与帧构造，
// 事件订阅与 flush 调度归 gateway（v4-gateway）。
import {
  deriveSessionWorkflowActivity,
  type ConversationSnapshot,
  type SessionSummary,
  type SessionsIndexDelta,
  type SessionsIndexSnapshot,
} from "@zcode/shared/zcode-protocol-v4";

/** 派生一条 summary 需要的、快照之外的会话级元信息（来自 session-store record / 事件时刻）。 */
export interface SessionSummaryDeriveExtra {
  workspaceId: string;
  createdAt: number;
  lastActivityAt: number;
  lastOutcome?: SessionSummary["lastOutcome"];
  parentSessionId?: string;
}

const MAX_PREVIEW_CHARS = 120;

function latestAssistantPreview(rows: ConversationSnapshot["rows"]["window"]): string | undefined {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (row?.kind === "assistantText" && row.text.trim().length > 0) {
      return row.text.slice(0, MAX_PREVIEW_CHARS);
    }
  }
  return undefined;
}

function derivePendingInteractions(
  interactions: ConversationSnapshot["pendingInteractions"],
): Pick<SessionSummary, "pendingInteraction" | "pendingInteractionSummary"> {
  // 徽标以首个可展示的交互为准，计数覆盖全部；workspaceHookReview 由 Hooks Settings 呈现。
  let pending: (typeof interactions)[number] | undefined;
  let permissionCount = 0;
  let userInputCount = 0;
  for (const interaction of interactions) {
    if (interaction.kind === "permission") {
      permissionCount += 1;
    } else if (interaction.kind === "userInput" || interaction.kind === "pluginInstall") {
      userInputCount += 1;
    } else {
      continue;
    }
    pending ??= interaction;
  }
  // 兼容恢复迁移或归约测试构造的裁剪快照：不能因新增轻量 toolName 投影，
  // 在旧 pending interaction 暂缺 payload 时阻断整个任务列表。
  const pendingPayload = pending?.payload;
  const pendingToolName =
    pendingPayload?.kind === "pluginInstall"
      ? "SuggestPluginInstall"
      : pendingPayload && "toolName" in pendingPayload
        ? pendingPayload.toolName
        : undefined;
  const pendingInteraction =
    pending &&
    pendingPayload &&
    (pendingPayload.kind === "permission" ||
      pendingPayload.kind === "userInput" ||
      pendingPayload.kind === "pluginInstall")
      ? {
          interactionId: pending.interactionId,
          kind:
            pendingPayload.kind === "pluginInstall" ? ("userInput" as const) : pendingPayload.kind,
          ...(pendingToolName ? { toolName: pendingToolName } : {}),
          ...(pending.autoResolution ? { autoResolution: pending.autoResolution } : {}),
        }
      : undefined;
  return {
    ...(pendingInteraction ? { pendingInteraction } : {}),
    ...(permissionCount > 0 || userInputCount > 0
      ? { pendingInteractionSummary: { permissionCount, userInputCount } }
      : {}),
  };
}

/** 从 ConversationSnapshot + 会话元信息派生 SessionSummary（纯函数，golden 可测）。 */
export function deriveSessionSummary(
  snapshot: ConversationSnapshot,
  extra: SessionSummaryDeriveExtra,
): SessionSummary {
  const lastOutcome = extra.lastOutcome;
  const lastAssistantPreview = latestAssistantPreview(snapshot.rows.window);
  const hasBackgroundWork = snapshot.backgroundWorks.some((work) => work.status === "running");
  // 启动当前执行的输入的 clientId；CLI 只透传，产品规则（如 ZBot 派发不推送）由 Host 判断。
  const activeInputClientId = snapshot.control.activeWorks.find(
    (work) => work.kind === "primaryTurn",
  )?.clientId;
  // 侧栏工作流运行行的数据：
  // 同一 snapshot 的 workflowRuns + backgroundWorks 派生，侧栏不必订阅 run 进度。
  const workflowActivity = deriveSessionWorkflowActivity({
    workflowRuns: snapshot.workflowRuns,
    backgroundWorks: snapshot.backgroundWorks,
  });
  const interactionFields = derivePendingInteractions(snapshot.pendingInteractions);
  return {
    sessionId: snapshot.sessionId,
    workspaceId: extra.workspaceId,
    ...(extra.parentSessionId ? { parentSessionId: extra.parentSessionId } : {}),
    title: snapshot.meta.title,
    titleSource: snapshot.meta.titleSource,
    ...(lastOutcome ? { lastOutcome } : {}),
    phase: snapshot.control.phase,
    // 忠实透传 control.sessionEnded（语义：成功轮收口后即 true，不代表已删除）。
    sessionEnded: snapshot.control.sessionEnded,
    hasBackgroundWork,
    hasCompactWork: snapshot.control.activeWorks.some((work) => work.kind === "compact"),
    ...(workflowActivity === undefined ? {} : { workflowActivity }),
    ...interactionFields,
    ...(snapshot.goal ? { goalStatus: snapshot.goal.status } : {}),
    ...(activeInputClientId ? { activeInputClientId } : {}),
    lastActivityAt: extra.lastActivityAt,
    ...(lastAssistantPreview ? { lastAssistantPreview } : {}),
    createdAt: extra.createdAt,
  };
}

/** 冷恢复期间只修整本次新派生的摘要，不改写已发布或已预留的旧对象。 */
function preserveSummaryBaseline(summary: SessionSummary, previous: SessionSummary): void {
  // 自动标题不能覆盖手动命名；沿用旧标题时也保留旧帧 titleSource 缺席的语义。
  if (previous.titleSource === "custom" && summary.titleSource !== "custom") {
    summary.title = previous.title;
    summary.titleSource = previous.titleSource;
  } else if (!summary.title && previous.title) {
    summary.title = previous.title;
    if (previous.titleSource === undefined) delete summary.titleSource;
    else summary.titleSource = previous.titleSource;
  }
  if (previous.createdAt > 0 && summary.createdAt > previous.createdAt) {
    summary.createdAt = previous.createdAt;
  }
  if (!summary.lastAssistantPreview && previous.lastAssistantPreview) {
    summary.lastAssistantPreview = previous.lastAssistantPreview;
  }
  // 历史尚未水合时的 draft 不能把已有会话变回草稿，三个同源字段一起沿用基线。
  if (summary.phase === "draft" && previous.phase !== "draft") {
    summary.phase = previous.phase;
    summary.sessionEnded = previous.sessionEnded;
    if (summary.goalStatus === undefined && previous.goalStatus !== undefined) {
      summary.goalStatus = previous.goalStatus;
    }
  }
}

/** 两条 summary 是否等价（conflation：等价则不产 delta）。 */
function summariesEqual(a: SessionSummary, b: SessionSummary): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.workspaceId === b.workspaceId &&
    a.parentSessionId === b.parentSessionId &&
    a.title === b.title &&
    a.titleSource === b.titleSource &&
    a.lastOutcome === b.lastOutcome &&
    a.phase === b.phase &&
    a.sessionEnded === b.sessionEnded &&
    a.hasBackgroundWork === b.hasBackgroundWork &&
    // compact 不翻转 phase，必须单独判等，避免开始或结束被合流丢弃；旧帧缺失等同 false。
    Boolean(a.hasCompactWork) === Boolean(b.hasCompactWork) &&
    // phase 翻转 / 结算 / 在跑子代理数变化永不被 conflation 吃掉；反之只改 node 的事件在这里判等
    // （真实系统里它仍会因 lastActivityAt 推进而产帧——那是活动事实，语义不变）。
    JSON.stringify(a.workflowActivity ?? null) === JSON.stringify(b.workflowActivity ?? null) &&
    JSON.stringify(a.pendingInteraction ?? null) === JSON.stringify(b.pendingInteraction ?? null) &&
    a.pendingInteractionSummary?.permissionCount === b.pendingInteractionSummary?.permissionCount &&
    a.pendingInteractionSummary?.userInputCount === b.pendingInteractionSummary?.userInputCount &&
    a.goalStatus === b.goalStatus &&
    a.activeInputClientId === b.activeInputClientId &&
    a.lastActivityAt === b.lastActivityAt &&
    a.lastAssistantPreview === b.lastAssistantPreview &&
    a.createdAt === b.createdAt
  );
}

/**
 * 一个 workspace 的 sessions-index 归约态：Map<sessionId, SessionSummary> +
 * upsert/remove delta 生成（conflation key = sessionId）。
 */
export class SessionsIndexProjection {
  private readonly summaries = new Map<string, SessionSummary>();

  constructor(
    readonly workspaceId: string,
    readonly logEpoch: string,
  ) {}

  /** 用某会话的最新 snapshot 更新其 summary；变化则返回 upsert delta，否则空。 */
  upsertFromConversation(
    snapshot: ConversationSnapshot,
    extra: Omit<SessionSummaryDeriveExtra, "workspaceId">,
  ): SessionsIndexDelta[] {
    const summary = deriveSessionSummary(snapshot, {
      workspaceId: this.workspaceId,
      ...extra,
    });
    const previous = this.summaries.get(summary.sessionId);
    if (previous) {
      preserveSummaryBaseline(summary, previous);
      if (summariesEqual(previous, summary)) return [];
    }
    return this.commitUpsert(summary);
  }

  /** 直接放入一条 summary（冷启动/无 live projection 的 store 会话）。 */
  seed(summary: SessionSummary): void {
    this.summaries.set(summary.sessionId, summary);
  }

  /**
   * 兼容迁移后的 store 重读只补齐缺失摘要；已有 live/seed 状态不能被冷存储默认态覆盖。
   * 返回 delta 供 publisher 推进 seq，并通知已经在线的列表订阅者。
   */
  insertSeedIfMissing(summary: SessionSummary): SessionsIndexDelta[] {
    return this.summaries.has(summary.sessionId) ? [] : this.commitUpsert(summary);
  }

  private commitUpsert(summary: SessionSummary): SessionsIndexDelta[] {
    this.summaries.set(summary.sessionId, summary);
    return [{ op: "session.upserted", session: summary }];
  }

  /** 移除某会话；命中则返回 remove delta。 */
  remove(sessionId: string): SessionsIndexDelta[] {
    if (!this.summaries.has(sessionId)) return [];
    this.summaries.delete(sessionId);
    return [{ op: "session.removed", sessionId }];
  }

  has(sessionId: string): boolean {
    return this.summaries.has(sessionId);
  }

  /** 当前全量快照（sessions 无序，排序是客户端逻辑）。 */
  getSnapshot(): SessionsIndexSnapshot {
    return {
      protocolVersion: 1,
      workspaceId: this.workspaceId,
      logEpoch: this.logEpoch,
      sessions: [...this.summaries.values()],
    };
  }
}

import {
  getModelUsageContextTokens,
  type ModelCompletePayload,
  type ModelSelectedPayload,
  type ModelUsage,
  type SessionEvent,
} from "@zcode/contracts";
import {
  zcodeModelCacheObservationSchema,
  zcodeSessionContextCacheUsageSchema,
} from "@zcode/shared";
import type { ConversationDelta, SessionUsageState } from "@zcode/shared/zcode-protocol-v4";
import { HYDRATION_TRACE_ID } from "../projection-state.js";
import type { ProjectionContext, RequestModel } from "./context.js";

type ModelContext = Pick<
  ProjectionContext,
  | "acceptsActiveModelEvent"
  | "configModelTouchedByEvent"
  | "configThoughtLevelsTouchedByEvent"
  | "contextWindowState"
  | "currentTurnId"
  | "guideDrainOpen"
  | "hydrationAccumulator"
  | "lastTurnModel"
  | "matchesCurrentModelTurn"
  | "outputContinuationTextRowId"
  | "setApiRetry"
  | "snapshot"
  | "turnHeaderForEvent"
  | "turnIdOf"
>;

export function cloneSparseModelSelection(
  selection: ModelSelectedPayload["modelSelection"],
): ModelSelectedPayload["modelSelection"] {
  return {
    providerId: selection.providerId,
    modelId: selection.modelId,
    ...(selection.options ? { options: { ...selection.options } } : {}),
  };
}

export function sameSparseModelSelection(
  left: ModelSelectedPayload["modelSelection"] | undefined,
  right: ModelSelectedPayload["modelSelection"] | undefined,
): boolean {
  if (!left || !right) return left === right;
  return (
    left.providerId === right.providerId &&
    left.modelId === right.modelId &&
    left.options?.reasoningLevel === right.options?.reasoningLevel
  );
}

// 非法 provider 数值不能让一次事件污染后续所有累计，也不能向下取整制造实测。
export function reportedUsageCount(value: number | undefined): number | undefined {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function usageIncrement(value: number | undefined): number {
  return reportedUsageCount(value) ?? 0;
}

export function validContextCache(value: unknown) {
  // 旧快照没有累计明细，仍可使用原有命中率；strict schema 只限制下界，不能放行超出实测输入的计数或百分比。
  const parsed = zcodeSessionContextCacheUsageSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const cache = parsed.data;
  if (
    cache.inputTokens <= 0 ||
    cache.cacheReadTokens + cache.cacheWriteTokens > cache.inputTokens ||
    (cache.hitRate != null && cache.hitRate > 1) ||
    (cache.latestHitRate != null && cache.latestHitRate > 1)
  ) return undefined;
  return cache;
}

function requestCacheDiagnostics(payload: ModelCompletePayload, usage: ModelUsage, request?: RequestModel) {
  // 回放的事件可能夹带上一请求的诊断。先校验契约，再与本次实测逐项比对；
  // 单侧缺报不能按零匹配，损坏的可选字段也不能导致整帧 usage 校验失败。
  const read = reportedUsageCount(usage.cacheReadTokens);
  const write = reportedUsageCount(usage.cacheWriteTokens);
  const input = reportedUsageCount(usage.inputTokens);
  const diagnostics: Pick<
    NonNullable<SessionUsageState["contextWindow"]>,
    "cacheObservation" | "cache"
  > = {};
  if (payload.cacheObservation) {
    const observation = zcodeModelCacheObservationSchema.safeParse(payload.cacheObservation);
    if (
      observation.success &&
      // 相同的读写值不代表同一模型。旧日志可能缺 ModelRequest，不能拿当前选型替代执行身份。
      (!request || (
        observation.data.providerId === request.providerId &&
        observation.data.modelId === request.modelId
      )) &&
      observation.data.cacheReadTokens === read &&
      observation.data.cacheWriteTokens === write
    ) {
      diagnostics.cacheObservation = observation.data;
    }
  }
  const aggregate = payload.cacheHit && validContextCache(payload.cacheHit);
  if (
    aggregate && aggregate.inputTokens === input &&
    aggregate.cacheReadTokens === read && aggregate.cacheWriteTokens === write
  ) {
    diagnostics.cache = aggregate;
  }
  return diagnostics;
}

export function positiveInteger(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export function nonNegativeInteger(value: number, fallback: number): number {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

// ── config / usage ──

export function onModelSelected(ctx: ModelContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as ModelSelectedPayload;
  // Bug 原因：把 fresh child 身份另存为 pending side state 后，原子投影 clone/adopt
  // 漏复制该字段，实时 marker 会消失。显式 null 直接复用模型基线表达 ∅→X，
  // 公共投影不再识别 Subagent 身份；后续选型只更新 config，不覆盖上一轮实际模型。
  if (payload.previousModelSelection === null) {
    ctx.lastTurnModel = { kind: "sourceLess" };
  }
  const prev = ctx.snapshot.config;
  const provider = payload.modelSelection.providerId;
  const model = payload.modelSelection.modelId;
  const thought =
    payload.effectiveReasoningLevel ?? payload.modelSelection.options?.reasoningLevel ?? "";
  const modelSelection = cloneSparseModelSelection(payload.modelSelection);
  const thoughtLevels = payload.supportedThoughtLevels
    ? [...payload.supportedThoughtLevels]
    : prev.thoughtLevels;
  const contextWindow =
    payload.contextWindow === null
      ? null
      : payload.contextWindow !== undefined
        ? positiveInteger(payload.contextWindow, 0) || undefined
        : undefined;
  // Bug 原因：旧事件只更新 config，runtime 虽已切到新模型，历史 usage 的 maxTokens
  // 仍停在源模型，直到下一次 ModelComplete 才偶然校准。窗口属于已应用模型能力，
  // 必须在同一个 ModelSelected 中提交；usedTokens 仍保留历史上下文事实。
  if (contextWindow !== undefined) {
    ctx.contextWindowState.touchedByEvent = true;
    ctx.contextWindowState.maxTokens =
      contextWindow !== null && contextWindow > 0 ? contextWindow : null;
  }
  const previousContextWindow = ctx.snapshot.usage.contextWindow;
  if (previousContextWindow) {
    ctx.contextWindowState.usedTokens = previousContextWindow.usedTokens;
  }
  const contextWindowChanged =
    contextWindow !== undefined &&
    (contextWindow === null
      ? previousContextWindow !== null
      : previousContextWindow === null || previousContextWindow.maxTokens !== contextWindow);
  // 窗口大小相同也可能换了模型；按身份清理，不能把旧请求的缓存明细随分母一起复制。
  // 初始 config 可能尚未注入，先用事件明确的来源，再用当前请求或观测补足身份。
  const pending = ctx.contextWindowState.pendingRequest;
  const previousModel = prev.provider && prev.model
    ? { providerId: prev.provider, modelId: prev.model }
    : payload.previousModelSelection ?? pending ?? previousContextWindow?.cacheObservation;
  const modelChanged = previousModel != null &&
    (previousModel.providerId !== provider || previousModel.modelId !== model);
  if (modelChanged && pending) {
    ctx.contextWindowState.pendingRequest = { ...pending, superseded: true };
  }
  // 显式 null 清空窗口；旧事件没有分母时保留容量。身份变更独立于容量变更。
  let nextWindow = previousContextWindow;
  if (contextWindowChanged) {
    nextWindow = contextWindow === null
      ? null
      : {
          ...(previousContextWindow ?? {
            usedTokens: ctx.contextWindowState.usedTokens,
            autoCompactThresholdTokens: null,
          }),
          maxTokens: contextWindow,
        };
  }
  if (modelChanged && nextWindow && (nextWindow.cache || nextWindow.cacheObservation)) {
    const { cache: _cache, cacheObservation: _observation, ...capacity } = nextWindow;
    nextWindow = capacity;
  }
  // 日志事件触碰过模型选型后，种子不再覆盖（同值 return 也算触碰）。
  // 冷恢复合成的 ModelSelected（HYDRATION_TRACE_ID）例外：它只是从 message 事实
  // 重建历史选型供 modelChange marker 使用，不是权威选型动作；重放后 seedConfig
  // 仍以 runtime 真值（resume 已回写的上次/草稿选型）收口。
  if (String(event.traceId) !== HYDRATION_TRACE_ID) {
    ctx.configModelTouchedByEvent = true;
    if (payload.supportedThoughtLevels !== undefined) {
      ctx.configThoughtLevelsTouchedByEvent = true;
    }
  }
  // 选型事件只更新 config，不在选型时落 modelChange
  // marker——切换动作是意向，marker 归 onTurnStarted 按「与上一轮实际选型不同」
  // 裁决（见彼处注释与 Bug 背景）。
  const configChanged = !(
    prev.provider === provider &&
    prev.model === model &&
    sameSparseModelSelection(prev.modelSelection, modelSelection) &&
    prev.thought === thought &&
    prev.thoughtLevels.length === thoughtLevels.length &&
    prev.thoughtLevels.every((value, index) => value === thoughtLevels[index])
  );
  const modelTransition =
    payload.origin === "registryFallback" &&
    payload.previousModelSelection != null &&
    (payload.previousModelSelection.providerId !== provider ||
      payload.previousModelSelection.modelId !== model)
      ? {
          eventId: String(event.id),
          origin: payload.origin,
          from: {
            provider: payload.previousModelSelection.providerId,
            model: payload.previousModelSelection.modelId,
          },
          to: { provider, model },
        }
      : undefined;
  if (!configChanged && nextWindow === previousContextWindow && modelTransition === undefined) {
    return [];
  }
  return [
    {
      op: "state.updated",
      patch: {
        ...(configChanged
          ? { config: { ...prev, modelSelection, provider, model, thought, thoughtLevels } }
          : {}),
        // Bug 原因：仅投影 config 会丢失“由 registry fallback 触发”的来源，
        // renderer 无法安全地区分自动恢复和显式/历史切换。保留事件 ID 与起止身份，
        // 具体 toast 仍只由客户端在实时 online delivery 边界触发。
        ...(modelTransition ? { modelTransition } : {}),
        ...(nextWindow !== previousContextWindow
          ? { usage: { ...ctx.snapshot.usage, contextWindow: nextWindow } }
          : {}),
      },
    },
  ];
}

export function onModelComplete(ctx: ModelContext, event: SessionEvent): ConversationDelta[] {
  const payload = event.payload as ModelCompletePayload;
  // 与旧 reducer 同一裁决：只有主会话往返才能覆盖 context 水位。
  const isMainTurn =
    payload.querySource !== undefined
      ? payload.querySource === "main_turn"
      : payload.stopReason !== "tool_internal";
  const headerRow = ctx.turnHeaderForEvent(event);
  // 冷恢复可能没有轮次头；已知关闭轮次即使 currentTurnId 已清空也不能再结算。
  if (isMainTurn && (!ctx.matchesCurrentModelTurn(event) || (headerRow && headerRow.state !== "running"))) {
    return [];
  }
  const retryClearDeltas = ctx.acceptsActiveModelEvent(event) ? ctx.setApiRetry(null) : [];
  if (isMainTurn) {
    ctx.outputContinuationTextRowId = null;
    ctx.guideDrainOpen = false;
  }
  if (
    isMainTurn &&
    payload.stopReason?.trim().toLowerCase() === "length" &&
    payload.toolCallCount === 0
  ) {
    const lastVisibleRow = ctx.snapshot.rows.window.at(-1);
    if (
      lastVisibleRow?.kind === "assistantText" &&
      lastVisibleRow.turnId === ctx.turnIdOf(event) &&
      lastVisibleRow.state === "complete"
    ) {
      ctx.outputContinuationTextRowId = lastVisibleRow.rowId;
    }
  }
  // subagent ModelComplete 的 usage 仍不是主会话水位，但它携带的
  // fileChanges 是 child session 自己的 workspace 事实，必须独立投影到 child turn header。
  const supportsFileChangeSummary = isMainTurn || payload.querySource === "subagent";
  const usage = (payload.usage ?? {}) as ModelUsage;
  const deltas: ConversationDelta[] = [];
  if (headerRow) {
    const fileChanges =
      supportsFileChangeSummary &&
      payload.fileChanges &&
      payload.fileChanges.files > 0 &&
      (!headerRow.fileChanges?.version ||
        (payload.fileChanges.version ?? 0) > headerRow.fileChanges.version)
        ? {
            fileChanges: {
              version: payload.fileChanges.version,
              ...(payload.fileChanges.discontinuous ? { discontinuous: true } : {}),
              additions: payload.fileChanges.additions,
              deletions: payload.fileChanges.deletions,
              files: payload.fileChanges.files,
              // Bug 根因：该条件对象随后与 headerRow 展开合并，TS 会把字面量扩宽为
              // string，导致 CLI 启动前构建无法满足 TurnFileChangeSummary 契约。
              state: "active" as const,
            },
          }
        : {};
    if (isMainTurn || "fileChanges" in fileChanges) {
      deltas.push({
        op: "row.upserted",
        row: {
          ...headerRow,
          ...fileChanges,
          // Bug 根因：Renderer 观察 running 快照的时机不可靠，continuous 可合并更新，
          // replayable 也可能首次恢复即终态。单 Turn token 必须在权威事件投影中累计。
          ...(isMainTurn
            ? { outputTokens: (headerRow.outputTokens ?? 0) + usageIncrement(usage.outputTokens) }
            : {}),
        },
      });
    }
  }
  if (!isMainTurn) return [...deltas, ...retryClearDeltas];
  // 旧事件可能仍带非法读写；水位兜底会向下取整，不能让无效值把仅有实测零的缓存入口变成容量环。
  const usedTokens = getModelUsageContextTokens({
    ...usage,
    cacheReadTokens: reportedUsageCount(usage.cacheReadTokens),
    cacheWriteTokens: reportedUsageCount(usage.cacheWriteTokens),
  }) ?? 0;
  const hasCacheSource = payload.querySource === "main_turn" && payload.usage != null;
  // 到这里已排除旁路和已关闭轮次。旧日志没有 ModelRequest 时，只核对本次 usage，不借用其它轮次的身份。
  const pending = ctx.contextWindowState.pendingRequest;
  const request = pending?.turnId === (event.turnId ?? ctx.currentTurnId) ? pending : undefined;
  if (request) delete ctx.contextWindowState.pendingRequest;
  const diagnostics = hasCacheSource && !request?.superseded
    ? requestCacheDiagnostics(payload, usage, request)
    : {};
  // transcript 合成事件是四个全零字段的占位；实时缺报或单侧实测零则是新请求，禁止旧种子回填。
  const placeholder =
    (ctx.hydrationAccumulator !== null || String(event.traceId) === HYDRATION_TRACE_ID) &&
    usage.inputTokens === 0 && usage.outputTokens === 0 &&
    usage.cacheReadTokens === 0 && usage.cacheWriteTokens === 0 &&
    !payload.cacheObservation && !payload.cacheHit;
  ctx.contextWindowState.hasUsageEvent = !placeholder;
  ctx.contextWindowState.usedTokens = usedTokens;
  // 在途旧模型仍须结算，但不能把已选新模型的容量（包括显式 null）改回去。
  const maxTokens = request?.superseded
    ? ctx.contextWindowState.maxTokens
    : payload.contextWindow ?? ctx.contextWindowState.maxTokens;
  ctx.contextWindowState.maxTokens = maxTokens;
  const cumulative = ctx.snapshot.usage.cumulative;
  deltas.push({
    op: "state.updated",
    patch: {
      usage: {
        // Bug 原因：registry 已显式清除窗口时，缺少 contextWindow 的 ModelComplete
        // 过去会用 0 重建对象，破坏未知容量语义。token 继续在侧状态和累计值中更新。
        contextWindow:
          maxTokens === null
            ? null
            : {
                usedTokens,
                maxTokens,
                autoCompactThresholdTokens:
                  ctx.snapshot.usage.contextWindow?.autoCompactThresholdTokens ?? null,
                // 每次主请求整体替换：单次观测与严格的聚合 cache 平级，缺失时不沿用旧值。
                ...diagnostics,
                ...(payload.contextUsageBreakdown && payload.contextUsageBreakdown.length > 0
                  ? { breakdown: payload.contextUsageBreakdown }
                  : {}),
              },
        cumulative: {
          inputTokens: cumulative.inputTokens + usageIncrement(usage.inputTokens),
          outputTokens: cumulative.outputTokens + usageIncrement(usage.outputTokens),
          cacheReadTokens:
            cumulative.cacheReadTokens + (hasCacheSource ? usageIncrement(usage.cacheReadTokens) : 0),
          cacheWriteTokens:
            cumulative.cacheWriteTokens + (hasCacheSource ? usageIncrement(usage.cacheWriteTokens) : 0),
        },
      },
    },
  });
  // ModelComplete 是缺少 network completed 事件时的成功兜底，不能让重试提示悬挂。
  deltas.push(...retryClearDeltas);
  return deltas;
}

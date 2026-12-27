import { measuredCacheSample } from "@zcode/contracts";
import { toTokenUsageInfo } from "../helpers/tool-result.js";
import { createModelUsageSummaryFromEvents, traceContextToLogContext } from "../deps.js";
import type { MessageId, MessageWithParts, Model, ModelUsage, TraceContext } from "../deps.js";
import type { MainTurnCacheHitAggregate, RuntimeModelTextResult } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";
import type { CachePrefixFingerprint } from "../../context/builder.js";
import type { ZCodeModelCacheObservation } from "@zcode/shared";
import type { RuntimeMessageEntry } from "../../agent/message-history.js";
import {
  ModelCacheObservationTracker,
  persistedTokenUsageBaseline,
  reportedTokenCount,
  type PersistedTokenUsageBaseline,
} from "../../agent/message-history-usage.js";
import { SUBAGENT_QUERY_SOURCE } from "../../subagent/runner.js";
import { recordModelUsageFact } from "./usage-observability.js";

/** 只过滤异常缓存计数，保留独立上报的另一侧及所有非缓存用量。 */
export function withReportedCacheCounts(usage: ModelUsage): ModelUsage {
  const { cacheReadTokens, cacheWriteTokens, ...rest } = usage;
  const read = reportedTokenCount(cacheReadTokens);
  const write = reportedTokenCount(cacheWriteTokens);
  return {
    ...rest,
    ...(read !== undefined ? { cacheReadTokens: read } : {}),
    ...(write !== undefined ? { cacheWriteTokens: write } : {}),
  };
}

interface RecordMainTurnModelUsageInput {
  assistantMessageId: MessageId;
  error?: unknown;
  model: Model;
  modelTraceContext: TraceContext;
  networkEventStartIndex: number;
  result?: RuntimeModelTextResult;
  startedAt: number;
  status: "completed" | "error" | "cancelled";
  toolCallCount?: number;
}

// 每个 Runtime 只保留最近一个执行身份的比较器；不按模型保留多份旧窗口。
const cacheObservationTrackers = new WeakMap<AgentRuntimeInternal, {
  providerId: string;
  modelId: string;
  tracker: ModelCacheObservationTracker;
}>();

/** 仅在成功压缩替换历史后调用；普通轮次也会重建上下文，不能按数组身份重置。 */
export function resetModelCacheObservation(runtime: AgentRuntimeInternal): void {
  // 清掉本窗口的观测及比较基线，不影响会话级命中率累计。
  cacheObservationTrackers.delete(runtime);
}

/** 最近一次主 turn 请求的缓存观测（只读）；provider 未上报 cache 字段时缺席。 */
export function lastModelCacheObservation(
  runtime: AgentRuntimeInternal,
): Readonly<ZCodeModelCacheObservation> | undefined {
  return cacheObservationTrackers.get(runtime)?.tracker.last;
}

/**
 * 记录一次已完成主 turn 请求的缓存观测：一条结构化日志 + 一份只读状态，没有轮询。
 * 返回 undefined 表示 provider 这次完全没上报 cache 字段（unknown，不是 0 命中）。
 */
export function recordModelCacheObservation(
  runtime: AgentRuntimeInternal,
  input: {
    cachePrefix: CachePrefixFingerprint;
    traceContext: TraceContext;
    usage: ModelUsage | undefined;
  },
): Readonly<ZCodeModelCacheObservation> | undefined {
  const { providerId, modelId } = input.cachePrefix;
  let scope = cacheObservationTrackers.get(runtime);
  // 指纹包含模型，但缺报时不会推进指纹。若先按缺报返回，A → B（缺报）→ A 会误报同前缀 miss。
  // 只按请求发起时的执行身份换代，不能用等待响应期间已改变的会话选型。
  if (!scope || scope.providerId !== providerId || scope.modelId !== modelId) {
    scope = { providerId, modelId, tracker: new ModelCacheObservationTracker() };
    cacheObservationTrackers.set(runtime, scope);
  }
  const observation = scope.tracker.observe(input.cachePrefix, input.usage);
  if (!observation) return undefined;

  runtime.logger?.info("Model prompt cache observed", {
    ...traceContextToLogContext(input.traceContext),
    cacheMiss: observation.cacheMiss,
    cacheReadTokens: observation.cacheReadTokens,
    cacheWriteTokens: observation.cacheWriteTokens,
    coldSinceLastTurn: observation.coldSinceLastTurn,
    event: "model.cache.observation",
    expectedCacheableTokens: observation.expectedCacheableTokens,
    fingerprint: observation.fingerprint,
    fingerprintChanged: observation.fingerprintChanged,
    modelId: observation.modelId,
    module: "core.runtime",
    prefixMessageCount: observation.prefixMessageCount,
    prefixMessageTokens: observation.prefixMessageTokens,
    previousFingerprint: observation.previousFingerprint,
    providerId: observation.providerId,
    stableSystemTokens: observation.stableSystemTokens,
    toolCount: observation.toolCount,
    toolTokens: observation.toolTokens,
  });
  return observation;
}

export async function recordMainTurnModelUsage(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  input: RecordMainTurnModelUsageInput,
): Promise<void> {
  // 失败请求的已报告消耗在恢复前结算，成功路径仍使用原有计数。
  if (!input.result) {
    state.tokenCount +=
      createModelUsageSummaryFromEvents(state.events.slice(input.networkEventStartIndex))
        ?.totalTokens ?? 0;
  }
  await recordModelUsageFact(runtime, {
    assistantMessageId: input.assistantMessageId,
    error: input.error,
    events: state.events,
    // 运行中切模会立即更新 Session Selection；usage 若在 await 后重新读取它，
    // 就会把旧请求的 token 归到新模型。这里只消费 model step 开始时的不可变快照。
    model: input.model,
    networkEventStartIndex: input.networkEventStartIndex,
    parentUserMessageId: state.currentUserMessageId,
    querySource: querySourceForTask(runtime.config.taskType),
    result: input.result,
    startedAt: input.startedAt,
    status: input.status,
    toolCallCount: input.toolCallCount,
    traceContext: input.modelTraceContext,
  });
}

export function querySourceForTask(taskType: AgentRuntimeInternal["config"]["taskType"]): string {
  if (taskType === "subagent_child") return SUBAGENT_QUERY_SOURCE;
  if (taskType === "workflow_child" || taskType === "nested_workflow_child")
    return "workflow_child";
  return "main_turn";
}

type WindowUsageAnchor = Pick<PersistedTokenUsageBaseline, "inputTokens" | "contextUsageTokens"> &
  Pick<ModelUsage, "cacheReadTokens" | "cacheWriteTokens" | "outputTokens">;

export function findLatestCommittedAssistantUsage(
  sourceEntries: readonly (RuntimeMessageEntry | undefined)[],
): { messageIndex: number; baseline: WindowUsageAnchor } | undefined {
  for (let messageIndex = sourceEntries.length - 1; messageIndex >= 0; messageIndex--) {
    const entry = sourceEntries[messageIndex];
    if (!entry || entry.kind === "attachment" || entry.message.role !== "assistant") continue;
    const { tokens } = entry;
    // 修复原因（2026-12-27）：旧兼容函数会从缓存子集推窗口，并向下取整。只有真实输入
    // 或可用总量能覆盖之前的消息；否则继续找更早的锚点，后缀交给本地估算。
    if (!tokens || (!reportedTokenCount(tokens.input) && !reportedTokenCount(tokens.total))) continue;
    const baseline = persistedTokenUsageBaseline({
      ...tokens,
      input: reportedTokenCount(tokens.input) ?? 0,
      output: reportedTokenCount(tokens.output) ?? 0,
      total: reportedTokenCount(tokens.total),
    });
    if (!baseline || !Number.isSafeInteger(baseline.contextUsageTokens ?? baseline.inputTokens)) continue;
    // 只读这条 assistant 的原始报告。兼容占位的零不是实测，旧记录的正值仍可独立证明一侧。
    const { read, write, reported } = tokens.cache;
    const hasRead = reported === undefined ? read > 0 : reported === "both" || reported === "read";
    const hasWrite = reported === undefined ? write > 0 : reported === "both" || reported === "write";
    return {
      messageIndex,
      baseline: {
        ...baseline,
        cacheReadTokens: hasRead ? reportedTokenCount(read) : undefined,
        cacheWriteTokens: hasWrite ? reportedTokenCount(write) : undefined,
        outputTokens: baseline.outputTokens || undefined,
      },
    };
  }
  return undefined;
}

/** 当前窗口的上下文量：最近一条带 usage 的 assistant 的 input + output；没有时为 0。 */
export function latestContextTokens(entries: readonly (RuntimeMessageEntry | undefined)[]): number {
  const baseline = findLatestCommittedAssistantUsage(entries)?.baseline;
  return baseline ? (baseline.contextUsageTokens ?? baseline.inputTokens) : 0;
}

export function mainTurnCacheHitAggregateFromMessages(input: {
  activeMessages: readonly MessageWithParts[];
  persistedMessages: readonly MessageWithParts[];
}): MainTurnCacheHitAggregate {
  const activeMessageIds = new Set(input.activeMessages.map((message) => message.info.id));

  return input.persistedMessages.reduce<MainTurnCacheHitAggregate>(
    (aggregate, message) => {
      if (
        !activeMessageIds.has(message.info.id) ||
        message.info.role !== "assistant" ||
        message.info.summary
      ) {
        return aggregate;
      }

      // activeMessages 是 provider/context projection，Compact preserved usage
      // 可能已被清零。active IDs 只决定分支成员，cache aggregate 必须读取持久化原始 tokens。
      const sample = measuredCacheSample(message.info.tokens);
      if (!sample) return aggregate;
      const { inputTokens, cacheReadTokens, cacheWriteTokens } = sample;

      return {
        requestCount: aggregate.requestCount + 1,
        totalInputTokens: aggregate.totalInputTokens + inputTokens,
        totalCacheReadTokens: aggregate.totalCacheReadTokens + cacheReadTokens,
        totalCacheWriteTokens: aggregate.totalCacheWriteTokens + cacheWriteTokens,
      };
    },
    {
      requestCount: 0,
      totalInputTokens: 0,
      totalCacheReadTokens: 0,
      totalCacheWriteTokens: 0,
    },
  );
}

export function recordMainTurnCacheHitUsage(
  runtime: AgentRuntimeInternal,
  usage: ModelUsage | undefined,
):
  | {
      cacheReadTokens: number;
      cacheWriteTokens: number;
      hitRate: number | null;
      hitRateRequestCount: number;
      inputTokens: number;
      latestHitRate: number | null;
      totalCacheReadTokens: number;
      totalCacheWriteTokens: number;
      totalInputTokens: number;
    }
  | undefined {
  // 旧 cacheHit 契约要求完整读写值。缺项补零会制造 0% 命中率并污染后续累计；
  // 只上报一侧时仍由独立的 cacheObservation 传递，不能按上下文估算规则推断分母。
  const sample = measuredCacheSample(toTokenUsageInfo(usage));
  if (!sample) return undefined;
  const { inputTokens, cacheReadTokens, cacheWriteTokens } = sample;

  runtime.mainTurnCacheHitAggregate = {
    requestCount: runtime.mainTurnCacheHitAggregate.requestCount + 1,
    totalInputTokens: runtime.mainTurnCacheHitAggregate.totalInputTokens + inputTokens,
    totalCacheReadTokens: runtime.mainTurnCacheHitAggregate.totalCacheReadTokens + cacheReadTokens,
    totalCacheWriteTokens:
      runtime.mainTurnCacheHitAggregate.totalCacheWriteTokens + cacheWriteTokens,
  };

  const aggregate = runtime.mainTurnCacheHitAggregate;
  return {
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    // AI SDK v6 的 inputTokens 已含 cache read/write，不重复相加。
    latestHitRate: cacheReadTokens / inputTokens,
    hitRate: aggregate.totalCacheReadTokens / aggregate.totalInputTokens,
    hitRateRequestCount: aggregate.requestCount,
    totalInputTokens: aggregate.totalInputTokens,
    totalCacheReadTokens: aggregate.totalCacheReadTokens,
    totalCacheWriteTokens: aggregate.totalCacheWriteTokens,
  };
}

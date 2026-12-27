import {
  CompactPhase,
  SessionEventType,
  buildDefaultMicrocompactThreshold,
  getAutoCompactThreshold,
  traceContextToLogContext,
} from "../deps.js";
import type {
  AutoCompactPolicyConfig,
  LocalMicrocompactPolicyConfig,
  Model,
  SessionEvent,
  TraceContext,
} from "../deps.js";
import { invalidateClearedReadViews } from "../helpers/compact-post-reminders.js";
import { maybeLocalMicrocompactRuntimeEntries, throwIfTurnAborted } from "../helpers/index.js";
import { shouldUseMidConversationSystem } from "../helpers/runtime-provider-request-messages.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { resolveAutoCompactPolicyConfig } from "./model-token-limits.js";
import type { TurnRequestState } from "./turn-loop-state.js";
import { preserveCanonicalContextPrefix } from "./turn-output-token-continuation.js";

export async function microcompactIfNeeded(
  this: AgentRuntimeInternal,
  turnTraceContext: TraceContext,
  events: SessionEvent[],
  abortSignal: AbortSignal | undefined,
  context: {
    model: Model;
    modelStepIndex: number;
    phase: CompactPhase;
    turnRequestState: TurnRequestState;
  },
): Promise<void> {
  if (this.config.compact?.enabled === false) return;
  throwIfTurnAborted(abortSignal);

  const autoConfig = resolveAutoCompactPolicyConfig(this, context.model);
  const microcompactConfig = resolveLocalMicrocompactConfig(autoConfig);
  // 没有可比较的旧批次时不再为每步做一份全历史 provider 投影，尤其是纯文本长会话。
  if (!microcompactConfig.enabled || !hasMultipleToolResults(context.turnRequestState.entries)) {
    this.logger?.debug("Microcompact skipped", {
      ...traceContextToLogContext(turnTraceContext),
      event: "compact.micro.skipped",
      modelStepIndex: context.modelStepIndex,
      module: "core.runtime",
      phase: context.phase,
      reason: microcompactConfig.enabled ? "nothing_to_clear" : "disabled",
      thresholdTokens: microcompactConfig.thresholdTokens,
    });
    return;
  }
  const useMidConversationSystem = shouldUseMidConversationSystem(this.config, context.model);
  const result = maybeLocalMicrocompactRuntimeEntries({
    config: microcompactConfig,
    entries: context.turnRequestState.entries,
    lastAssistantCompletedAtMs: this.lastAssistantCompletedAtMs,
    useMidConversationSystem,
  });

  if (!result.payload) {
    this.logger?.debug("Microcompact skipped", {
      ...traceContextToLogContext(turnTraceContext),
      event: "compact.micro.skipped",
      estimatedTokenCount: result.decision.estimatedTokenCount,
      modelStepIndex: context.modelStepIndex,
      module: "core.runtime",
      phase: context.phase,
      reason: result.decision.reason,
      thresholdTokens: result.decision.thresholdTokens,
      trigger: result.decision.trigger,
    });
    return;
  }

  const payload = {
    ...result.payload,
    traceId: turnTraceContext.traceId,
    turnId: turnTraceContext.turnId,
  };
  const event = this.createEvent(SessionEventType.MicrocompactBoundary, payload, turnTraceContext);
  // 事件追加失败时不应留下半次压缩。成功后同步切换两份投影与执行器共享的读取视图；
  // canonical 前缀在 await 期间可能刷新，只在真正提交时取用。
  await this.appendEvent(event, turnTraceContext);
  this.messageHistory.replaceMessages(
    preserveCanonicalContextPrefix(
      this.messageHistory.borrowReadOnlyRuntimeEntries(),
      result.entries,
    ),
  );
  invalidateClearedReadViews(
    this.readFileState,
    result.entries,
    this.workingDirectory,
    context.turnRequestState.entries,
  );
  context.turnRequestState.entries = result.entries;
  events.push(event);

  this.logger?.info("Microcompact applied", {
    ...traceContextToLogContext(turnTraceContext),
    clearedMessageCount: payload.clearedMessageCount,
    event: "compact.micro.applied",
    modelStepIndex: context.modelStepIndex,
    module: "core.runtime",
    phase: context.phase,
    postMicrocompactTokenCount: payload.postMicrocompactTokenCount,
    preMicrocompactTokenCount: payload.preMicrocompactTokenCount,
    tokensSaved: payload.tokensSaved,
    trigger: payload.trigger,
  });
}

function hasMultipleToolResults(entries: TurnRequestState["entries"]): boolean {
  let found = false;
  for (const entry of entries) {
    if (entry.kind === "attachment") continue;
    const { role, toolCallId } = entry.message;
    // 与配对扫描保持同一入口，旧历史中的 user 回执也算一条，普通用户输入不算。
    if (role !== "tool" && !(role === "user" && toolCallId)) continue;
    if (found) return true;
    found = true;
  }
  return false;
}

function resolveLocalMicrocompactConfig(
  config: AutoCompactPolicyConfig,
): LocalMicrocompactPolicyConfig {
  const fullCompactThreshold = getAutoCompactThreshold(config);
  return {
    ...config.microcompact,
    // 纯策略默认启用，原装配却把未配置当 false，长历史每次直接进 full compact。
    enabled: config.microcompact?.enabled !== false,
    thresholdTokens:
      config.microcompact?.thresholdTokens ??
      buildDefaultMicrocompactThreshold(fullCompactThreshold),
  };
}

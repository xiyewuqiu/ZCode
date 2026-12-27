import { autoCompactIfNeeded, executeManualCompact, reactiveCompactAfterContextExceeded } from "../compact.js";
import { microcompactIfNeeded } from "../microcompact.js";
import { compactActiveConversation } from "../compact-active.js";
import {
  buildCompactTimelinePayload,
  persistCompactTimeline,
  finishCompactTimelineFailure,
  recoverInterruptedCompactTimelines,
  persistCompactSummary,
} from "../compact-persistence.js";

// 原型上执行与持久化方法各有固定位置；这里只安装方法，不持有运行状态。
export function installCompactExecution(proto: Record<string, unknown>): void {
  proto.executeManualCompact = executeManualCompact;
  proto.autoCompactIfNeeded = autoCompactIfNeeded;
  proto.microcompactIfNeeded = microcompactIfNeeded;
  proto.reactiveCompactAfterContextExceeded = reactiveCompactAfterContextExceeded;
  proto.compactActiveConversation = compactActiveConversation;
}

export function installCompactPersistence(proto: Record<string, unknown>): void {
  proto.buildCompactTimelinePayload = buildCompactTimelinePayload;
  proto.persistCompactTimeline = persistCompactTimeline;
  proto.finishCompactTimelineFailure = finishCompactTimelineFailure;
  proto.recoverInterruptedCompactTimelines = recoverInterruptedCompactTimelines;
  proto.persistCompactSummary = persistCompactSummary;
}

// 会话查找共用件（各命令组 handler 复用）。
import {
  captureSessionExecutionTarget,
  type SessionExecutionTarget,
} from "../../session-execution/index.js";
import { V4CommandNoopError } from "../v4-gateway.js";
import type { V4CommandCoreHost, V4SessionRecordView } from "./types.js";

/** 普通追加、配置和清理只绑定实例，不应因同一实例正常换轮而丢失。 */
export function captureRecordOwner(host: V4CommandCoreHost, record: V4SessionRecordView) {
  const { app } = record;
  const { sessionId, runtime } = app;
  const isCurrent = () => host.getRecord(sessionId) === record && record.app === app &&
    app.sessionId === sessionId && app.runtime === runtime;
  return { app, runtime, sessionId, isCurrent, assertCurrent: () => assertCurrent({ isCurrent }) };
}

export function assertCurrent(target: Pick<SessionExecutionTarget, "isCurrent">): void {
  if (!target.isCurrent()) throw new V4CommandNoopError("guard.stopTargetChanged");
}

export function hasActiveExecution(record: V4SessionRecordView): boolean {
  return record.activeAbortController !== undefined ||
    record.app.runtime?.getActiveForegroundExecutionId?.() !== undefined ||
    record.app.runtime?.getActiveTurnInfo?.() !== undefined;
}

/** 抢占结束后原令牌自然失效；固定新的空闲边界，不能只看下一次读取时是否又空闲。 */
export function captureIdleExecution(host: V4CommandCoreHost, record: V4SessionRecordView) {
  const idle = captureExecutionTarget(host, record);
  if (hasActiveExecution(record)) throw new V4CommandNoopError("guard.stopTargetChanged");
  assertCurrent(idle);
  return idle;
}

/** Stop / preempt 必须在第一次 await 前调用；不能在恢复后重新挑选取消目标。 */
export function captureExecutionTarget(
  host: V4CommandCoreHost,
  record: V4SessionRecordView,
): SessionExecutionTarget {
  const { sessionId } = record.app;
  return captureSessionExecutionTarget(record, () => host.getRecord(sessionId) === record);
}

export class V4SessionNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`v4 command session not found: ${sessionId}`);
    this.name = "V4SessionNotFoundError";
  }
}

export function requireRecord(
  host: V4CommandCoreHost,
  sessionId: string | null,
): V4SessionRecordView {
  if (sessionId === null) {
    throw new V4SessionNotFoundError("(null)");
  }
  const record = host.getRecord(sessionId);
  if (!record) {
    throw new V4SessionNotFoundError(sessionId);
  }
  return record;
}

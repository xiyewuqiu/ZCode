import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { isBrowserTurnScreenshotPart, type MessageInfo, type SessionId } from "@zcode/contracts";
import { decodeMessageRow, decodePartRow, decodeSessionRow } from "./codecs.js";
import {
  applyJournalOps, captureSessionEntryRow, type SessionJournalLoaded, type SessionJournalOp,
  type SessionJournalState,
} from "./journal/index.js";
import { RECOVERY_CHECKPOINT_TYPE, saveRecoveryCheckpoint } from "./repositories/session-entries.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCheckpointData(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error("Recovery checkpoint data is not valid JSON", { cause: error });
  }
  if (!isRecord(parsed)) throw new Error("Recovery checkpoint data must be an object");
  return parsed;
}

function isOriginalPrompt(info: MessageInfo): boolean {
  return info.role === "user" && !info.synthetic && !info.summary && info.metadata?.forkOrigin === undefined &&
    info.anchor?.origin === "realUser" && (!info.semantics || info.semantics.origin === "real_user");
}

/** 只解码最后一条真实输入以后的步骤，不用时钟判断新旧，更不扫描或复制整段工具输出。 */
function latestBoundary(state: SessionJournalState) {
  let assistant: MessageInfo | undefined;
  for (let i = state.messages.length - 1; i >= 0; i--) {
    const info = decodeMessageRow(state.messages[i]!);
    if (info.summary || info.metadata?.forkOrigin !== undefined) continue;
    if (info.role === "assistant" && info.semantics?.kind !== "timeline_event") {
      assistant ??= info;
    } else if (isOriginalPrompt(info)) {
      const turnId = info.anchor?.turnId;
      if (!turnId?.trim()) return;
      if (assistant && (assistant.role !== "assistant" || assistant.parentID !== info.id ||
          assistant.anchor?.turnId !== turnId)) return;
      return { userMessageId: info.id, turnId, assistant };
    }
  }
}

function toolEvidence(state: SessionJournalState, turnId: string, assistantId?: string) {
  const parts = state.parts.flatMap((row) => {
    if (row.message_id !== assistantId) return [];
    const part = decodePartRow(row);
    if (part.type !== "tool" || isBrowserTurnScreenshotPart(part)) return [];
    return [{ partId: part.id, toolCallId: part.callID, tool: part.tool, status: part.state.status }];
  });
  // 用量可能在 part 前提交。保留相同轮次中的独立调用，不能凭缺失分片认定没有外部效果。
  const usage = state.toolUsages.filter((row) => row.turn_id === turnId).map((row) => ({
    toolCallId: row.tool_call_id,
    tool: row.tool_name,
    status: row.status,
    approval: row.approval_status ?? "unknown",
    readOnly: row.read_only === 1 && row.destructive === 0 && row.side_effect_scope === "none" &&
      row.cancelled_by_user !== 1 && row.id === `usage_tool_${row.session_id}_${row.tool_call_id}`,
  }));
  return { parts, usage };
}

function checkpointData(
  loaded: SessionJournalLoaded,
  changed: readonly SessionJournalOp[],
  previous: Record<string, unknown> | undefined,
) {
  const state = applyJournalOps(loaded.state, changed);
  if (!state.session || state.session.time_deleted !== null) return;
  const branchGeneration = decodeSessionRow(state.session).revert?.branchGeneration ?? 0;
  const boundary = latestBoundary(state);
  if (!boundary) return;
  const { userMessageId, turnId, assistant } = boundary;
  const startsTurn = changed.some((op) => op.kind === "message.put" && op.row.id === userMessageId) &&
    !loaded.state.messages.some((row) => row.id === userMessageId) && state.parts.some((row) => {
      if (row.message_id !== userMessageId) return false;
      const part = decodePartRow(row);
      return (part.type === "text" && !part.ignored && !part.synthetic && !!part.text.trim()) ||
        (part.type === "file" && !!part.url.trim());
    });
  // 修复原因（2026-12-27）：重开、历史维护或 rewind 后迟到的 usage 都不能为旧执行补签新分支凭据。
  if (!startsTurn && (previous?.version !== 1 || previous.sessionId !== loaded.sessionId ||
      previous.branchGeneration !== branchGeneration || previous.turnId !== turnId ||
      previous.userMessageId !== userMessageId)) return;
  const turn = state.turnUsages.find((row) => row.turn_id === turnId && row.user_message_id === userMessageId);
  const turnStatus = turn?.completed_at != null && turn.status !== "running"
    ? turn.cancelled_by_user === 1 ? "cancelled" : turn.status
    : "open";
  return {
    version: 1, sessionId: loaded.sessionId, branchGeneration, turnId, userMessageId, turnStatus,
    ...(assistant?.role === "assistant" ? {
      assistantMessageId: assistant.id,
      assistantStatus: assistant.error ? "failed" : Number.isFinite(assistant.time.completed) ? "completed" : "open",
    } : {}),
    ...toolEvidence(state, turnId, assistant?.id),
  };
}

/** 同一 BEGIN IMMEDIATE 内派生、物化并捕获；不再调用 store 写入口或另开一次事务。 */
export function stageRecoveryCheckpoint(
  db: DatabaseSync,
  loaded: SessionJournalLoaded,
  changed: SessionJournalOp[],
  owner: string,
): void {
  if (!changed.some((op) => op.kind === "message.put" || op.kind === "tool_usage.put" ||
      op.kind === "turn_usage.put" || (op.kind === "part.put" && decodePartRow(op.row).type === "tool"))) return;
  const sessionId = loaded.sessionId as SessionId;
  if (!db.prepare("select 1 from session_runtime_presence where session_id=? and owner_id=? and process_id=?")
    .get(sessionId, owner, process.pid)) {
    throw new Error("Runtime reservation changed before checkpoint commit");
  }
  const prior = loaded.state.sessionEntries.find((row) => row.id === `${RECOVERY_CHECKPOINT_TYPE}:${sessionId}`);
  if (prior && prior.type !== RECOVERY_CHECKPOINT_TYPE) throw new Error("Recovery checkpoint entry ID collision");
  const previous = prior ? parseCheckpointData(prior.data) : undefined;
  const data = checkpointData(loaded, changed, previous);
  // 进度字节、时间和 token 变化不是新执行边界；只有证据改变才随本批次推进序号。
  if (!data || (previous && isDeepStrictEqual(previous, { ...data, journalSeq: previous.journalSeq }))) return;
  const checkpoint = { ...data, journalSeq: loaded.lastSeq + 1 };
  const id = saveRecoveryCheckpoint(db, sessionId, checkpoint);
  const row = captureSessionEntryRow(db, sessionId, id);
  if (!row || row.type !== RECOVERY_CHECKPOINT_TYPE ||
      !isDeepStrictEqual(parseCheckpointData(row.data), checkpoint)) {
    throw new Error("Recovery checkpoint was not persisted with the execution facts");
  }
  changed.push({ kind: "session_entry.put", row });
}

// session_input 账本仓库。
// 语义：admitted（已接受）→ promoted（与 user message/parts 同事务落 transcript）
// / cancelled / discarded / failed。promotion 的原子性是硬要求：杜绝
// 「queue 已消费但 transcript 无 user message」的孤儿窗口（旧 drain 跨 store 无事务）。
import type { DatabaseSync } from "node:sqlite";
import type {
  MessageInfo,
  MessagePart,
  SessionId,
  SessionInputDelivery,
  SessionInputRecord,
  SessionInputStatus,
  TurnInputIntentMetadata,
} from "@zcode/contracts";
import { encodeJson } from "../json.js";
import { stableStringify } from "../journal/codecs.js";
import type { JournalTouchedRow } from "../journal/recovery.js";
import type { SessionInputRow } from "../rows.js";
import { messages as readMessages, saveMessage, savePart } from "./messages.js";
import {
  assertSessionWritable,
  isSessionPermanentlyDeleted,
} from "./sessions.js";
import * as sessionEntryRepository from "./session-entries.js";

export function saveSessionInput(
  db: DatabaseSync,
  input: {
    id: string;
    sessionID: SessionId;
    kind: string;
    delivery: SessionInputDelivery;
    payload: { text: string; [key: string]: unknown };
  },
): boolean {
  assertSessionWritable(db, input.sessionID);
  const now = Date.now();
  // id 是全库主键，不能沿冲突行的 session_id 把新请求写回另一个会话。
  // 同事务先核实归属；预准入携带的原命令身份不能被后续 runtime payload 冲掉。
  const existing = db.prepare("select session_id, status, payload, kind, delivery from session_input where id=?")
    .get(input.id) as Pick<SessionInputRow, "session_id" | "status" | "payload" | "kind" | "delivery"> | undefined;
  const payload = { ...input.payload };
  if (existing) {
    if (existing.session_id !== input.sessionID) throw new Error("Session input owner mismatch");
    const previous = decodePayload(existing.payload);
    for (const key of ["requestIdentity", "sourceCommandType"] as const) {
      if (previous[key] === undefined) continue;
      if (payload[key] !== undefined && stableStringify(payload[key]) !== stableStringify(previous[key])) {
        throw new Error("Session input request identity mismatch");
      }
      payload[key] = previous[key];
    }
    if (existing.status !== "admitted" || (existing.kind === input.kind && existing.delivery === input.delivery &&
      stableStringify(previous) === stableStringify(payload))) return false;
  }
  const result = db.prepare(
    `
      insert into session_input (
        id, session_id, kind, delivery, payload,
        admitted_sequence, status, time_created, time_updated
      )
      values (
        ?, ?, ?, ?, ?,
        (
          select coalesce(max(admitted_sequence), -1) + 1
          from session_input
          where session_id = ?
        ),
        'admitted', ?, ?
      )
      on conflict(id) do update set
        kind = excluded.kind,
        delivery = excluded.delivery,
        payload = excluded.payload,
        time_updated = excluded.time_updated
      where session_input.session_id = excluded.session_id and session_input.status = 'admitted'
      `,
  ).run(
    input.id,
    input.sessionID,
    input.kind,
    input.delivery,
    encodeJson(payload) ?? "{}",
    input.sessionID,
    now,
    now,
  );
  if (result.changes !== 1) throw new Error("Session input ownership or admission changed");
  return true;
}

function decodePayload(raw: string): { text: string; [key: string]: unknown } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error("Invalid session input payload JSON", { cause: error });
  }
  // 把损坏记录解成空输入后再编辑会抹掉原有命令凭据。
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid session input payload");
  return { text: "", ...(parsed as Record<string, unknown>) };
}

interface SessionInputPatch {
  delivery?: SessionInputDelivery;
  id: string;
  intent?: TurnInputIntentMetadata;
  text?: string;
  queuePosition?: number;
}

function patchObject(value: unknown, patch: SessionInputPatch): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const current = value as Record<string, unknown>;
  const order = current.order;
  const intent = patch.intent;
  return {
    ...current,
    ...(patch.text !== undefined ? { text: patch.text } : {}),
    ...(patch.queuePosition !== undefined || intent?.queuePosition !== undefined
      ? {
          order:
            order && typeof order === "object" && !Array.isArray(order)
              ? {
                  ...(order as Record<string, unknown>),
                  queuePosition: patch.queuePosition ?? intent?.queuePosition,
                }
              : { queuePosition: patch.queuePosition ?? intent?.queuePosition },
        }
      : {}),
    ...(intent
      ? {
          delivery: {
            requested: intent.requestedDelivery,
            admitted: intent.admittedDelivery,
            ...(intent.fallbackReasonCode ? { fallbackReasonCode: intent.fallbackReasonCode } : {}),
          },
          steer: intent.fallbackReasonCode
            ? { state: "fellBack", reasonCode: intent.fallbackReasonCode }
            : current.steer,
        }
      : {}),
  };
}

export interface UpdateSessionInputsJournalHook {
  /** 事务提交前在锁内调用：调用方据此追加同事务的 session_input.put + session.touch。 */
  onBegin(): void;
  onBeforeCommit(db: DatabaseSync, sessionID: SessionId, updatedInputIDs: string[]): void;
}

/** queue edit/reorder 必须同步更新 durable intent，避免 CLI restart 后恢复旧 payload。 */
export function updateSessionInputs(
  db: DatabaseSync,
  input: {
    sessionID: SessionId;
    updates: SessionInputPatch[];
  },
  journalHook?: UpdateSessionInputsJournalHook,
): void {
  if (input.updates.length === 0) return;
  assertSessionWritable(db, input.sessionID);
  const read = db.prepare(
    "select delivery, payload from session_input where id = ? and session_id = ? and status = 'admitted'",
  );
  const write = db.prepare(
    "update session_input set delivery = ?, payload = ?, time_updated = ? where id = ? and session_id = ? and status = 'admitted'",
  );
  db.exec("begin immediate");
  try {
    journalHook?.onBegin();
    const now = Date.now();
    const updatedInputIDs: string[] = [];
    for (const update of input.updates) {
      const row = read.get(update.id, input.sessionID) as
        | { delivery: SessionInputDelivery; payload: string }
        | undefined;
      if (!row) continue;
      const payload = decodePayload(row.payload);
      if (update.text !== undefined) payload.text = update.text;
      if ("conversationInputIntent" in payload) {
        payload.conversationInputIntent = patchObject(payload.conversationInputIntent, update);
      }
      // 兼容当前 runtime metadata；新写入权威格式仍是 conversationInputIntent。
      if (update.intent) {
        payload.intent = update.intent;
      } else if ("intent" in payload && update.queuePosition !== undefined) {
        const intent = payload.intent;
        if (intent && typeof intent === "object" && !Array.isArray(intent)) {
          payload.intent = {
            ...(intent as Record<string, unknown>),
            queuePosition: update.queuePosition,
          };
        }
      }
      write.run(
        update.delivery ?? row.delivery,
        encodeJson(payload) ?? "{}",
        now,
        update.id,
        input.sessionID,
      );
      updatedInputIDs.push(update.id);
    }
    journalHook?.onBeforeCommit(db, input.sessionID, updatedInputIDs);
    db.exec("commit");
  } catch (error) {
    // COMMIT 可能已经完成但回执丢失；二次 rollback 会覆盖原始错误，日志去留由外层按水位判定。
    try {
      if (db.isTransaction) db.exec("rollback");
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], "Session input update rollback failed", { cause: error });
    }
    throw error;
  }
}

export interface PromoteSessionInputJournalHook {
  /** 事务提交前在锁内调用：调用方据此追加同事务 journal 条目。 */
  onBegin(): void;
  onBeforeCommit(db: DatabaseSync, touched: JournalTouchedRow[]): void;
}

export function promoteSessionInput(
  db: DatabaseSync,
  input: {
    id: string;
    sessionID: SessionId;
    message: MessageInfo;
    parts: MessagePart[];
  },
  journalHook?: PromoteSessionInputJournalHook,
): void {
  assertSessionWritable(db, input.sessionID);
  const now = Date.now();
  // 事务属于共享连接，必须同步完成；中途 await 会把其他会话已成功的写入一起回滚。
  db.exec("begin immediate");
  try {
    if (input.message.sessionID !== input.sessionID || input.parts.some((part) =>
      part.sessionID !== input.sessionID || part.messageID !== input.message.id)) {
      throw new Error("Session input promotion message or part owner mismatch");
    }
    const existing = db.prepare("select session_id, status, promoted_message_id from session_input where id=?")
      .get(input.id);
    if (existing && existing.session_id !== input.sessionID) throw new Error("Session input promotion owner mismatch");
    if (existing?.status === "promoted" && existing.promoted_message_id === input.message.id) {
      db.exec("commit");
      return;
    }
    if (existing && existing.status !== "admitted") throw new Error("Session input is no longer admitted");
    journalHook?.onBegin();
    const touched: JournalTouchedRow[] = [
      { kind: "message", messageID: String(input.message.id) },
      ...input.parts.map(
        (part): JournalTouchedRow => ({
          kind: "part",
          messageID: String(part.messageID),
          partID: String(part.id),
        }),
      ),
    ];
    saveMessage(db, input.message);
    for (const part of input.parts) {
      savePart(db, part);
    }
    const refs =
      input.message.metadata && typeof input.message.metadata === "object"
        ? (input.message.metadata as Record<string, unknown>).inputIntent &&
          typeof (input.message.metadata as Record<string, unknown>).inputIntent === "object"
          ? (
              (input.message.metadata as Record<string, unknown>).inputIntent as Record<
                string,
                unknown
              >
            ).sharedContextRefs
          : undefined
        : undefined;
    if (Array.isArray(refs)) {
      for (const ref of refs) {
        if (
          !ref ||
          typeof ref !== "object" ||
          (ref as Record<string, unknown>).kind !== "shared_context_import"
        )
          continue;
        const contextId = (ref as Record<string, unknown>).context_id;
        if (typeof contextId !== "string") continue;
        const entry = sessionEntryRepository
          .sessionEntries(db, { sessionID: input.sessionID, type: "v4/shared_context_import" })
          .find((candidate) => {
            const data = candidate.data;
            return Boolean(
              data &&
              typeof data === "object" &&
              !Array.isArray(data) &&
              (data as Record<string, unknown>).contextId === contextId,
            );
          });
        if (!entry) throw new Error("shared context import is missing");
        const data = entry.data as Record<string, unknown>;
        if (!["pending", "reserved"].includes(String(data.status))) {
          throw new Error("shared context import is no longer attachable");
        }
        sessionEntryRepository.saveSessionEntry(db, {
          ...entry,
          time: { ...entry.time, updated: now },
          data: { ...data, status: "attached", attachedMessageId: String(input.message.id) },
        });
        touched.push({ kind: "session_entry", entryID: entry.id });
        const contextMessage = readMessages(db, {
          sessionID: input.sessionID,
        }).find((candidate) => {
          const metadata = candidate.info.metadata;
          return Boolean(
            metadata &&
            typeof metadata === "object" &&
            (metadata as Record<string, unknown>).contextId === contextId,
          );
        });
        if (contextMessage) {
          saveMessage(db, {
            ...contextMessage.info,
            metadata: {
              ...(contextMessage.info.metadata ?? {}),
              sharedContextStatus: "attached",
            },
          });
          touched.push({ kind: "message", messageID: String(contextMessage.info.id) });
        }
      }
    }
    const promoted = db.prepare(
      `
        update session_input
        set status = 'promoted',
            promoted_message_id = ?,
            promoted_sequence = (
              select coalesce(max(promoted_sequence), -1) + 1
              from session_input
              where session_id = ?
            ),
            time_updated = ?
        where id = ? and session_id = ? and status = 'admitted'
        `,
    ).run(String(input.message.id), input.sessionID, now, input.id, input.sessionID);
    if (promoted.changes !== 1) throw new Error("Session input admission missing at promotion");
    touched.push({ kind: "session_input", inputID: input.id });
    journalHook?.onBeforeCommit(db, touched);
    db.exec("commit");
  } catch (error) {
    try {
      if (db.isTransaction) db.exec("rollback");
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], "Session input promote rollback failed", {
        cause: error,
      });
    }
    throw error;
  }
}

export function markSessionInputPromoted(
  db: DatabaseSync,
  input: { id: string; sessionID: SessionId; promotedMessageID: string },
): boolean {
  assertSessionWritable(db, input.sessionID);
  const result = db
    .prepare(
    `
      update session_input
      set status = 'promoted',
          promoted_message_id = ?,
          promoted_sequence = (
            select coalesce(max(promoted_sequence), -1) + 1
            from session_input
            where session_id = ?
          ),
          time_updated = ?
      where id = ? and session_id = ? and status = 'admitted'
      `,
  ).run(input.promotedMessageID, input.sessionID, Date.now(), input.id, input.sessionID);
  return Number(result.changes) > 0;
}

export function settleSessionInput(
  db: DatabaseSync,
  input: {
    id: string;
    sessionID: SessionId;
    status: "cancelled" | "discarded" | "failed";
    reason?: string;
  },
): boolean {
  assertSessionWritable(db, input.sessionID);
  // 只收口未终态的记录：promoted 后到达的迟到 discard 不得回退状态。
  const result = db
    .prepare(
    `
      update session_input
      set status = ?, status_reason = ?, time_updated = ?
      where id = ? and session_id = ? and status = 'admitted'
      `,
  ).run(input.status, input.reason ?? null, Date.now(), input.id, input.sessionID);
  return Number(result.changes) > 0;
}

export async function listSessionInputs(
  db: DatabaseSync,
  input: { sessionID: SessionId; status?: SessionInputStatus },
): Promise<SessionInputRecord[]> {
  if (isSessionPermanentlyDeleted(db, input.sessionID)) return [];
  const rows = (input.status
    ? db
        .prepare(
          `
            select * from session_input
            where session_id = ? and status = ?
            order by admitted_sequence
            `,
        )
        .all(input.sessionID, input.status)
    : db
        .prepare(
          `
            select * from session_input
            where session_id = ?
            order by admitted_sequence
            `,
        )
        .all(input.sessionID)) as unknown as SessionInputRow[];
  return rows.map(decodeSessionInputRow);
}

export async function getSessionInputById(
  db: DatabaseSync,
  id: string,
): Promise<SessionInputRecord | null> {
  const row = db.prepare("select * from session_input where id = ?").get(id) as
    | SessionInputRow
    | undefined;
  return row && !isSessionPermanentlyDeleted(db, row.session_id as SessionId)
    ? decodeSessionInputRow(row)
    : null;
}

function decodeSessionInputRow(row: SessionInputRow): SessionInputRecord {
  const payload = decodePayload(row.payload);
  return {
    id: row.id,
    sessionID: row.session_id as SessionId,
    kind: row.kind,
    delivery:
      row.delivery === "startNow" || row.delivery === "guide" || row.delivery === "queue"
        ? row.delivery
        : "queue",
    payload,
    admittedSequence: row.admitted_sequence,
    ...(row.promoted_sequence !== null ? { promotedSequence: row.promoted_sequence } : {}),
    ...(row.promoted_message_id !== null
      ? { promotedMessageID: row.promoted_message_id as SessionInputRecord["promotedMessageID"] }
      : {}),
    status: (["admitted", "promoted", "cancelled", "discarded", "failed"].includes(row.status)
      ? row.status
      : "admitted") as SessionInputStatus,
    ...(row.status_reason !== null ? { statusReason: row.status_reason } : {}),
    time: { created: row.time_created, updated: row.time_updated },
  };
}

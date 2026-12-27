import type { DatabaseSync } from "node:sqlite";
import {
  SESSION_ENTRY_MODEL_SELECTION,
  type SessionEntryInfo,
  type SessionEntryType,
  type SessionId,
} from "@zcode/contracts";
import { decodeSessionEntryRow } from "../codecs.js";
import { encodeJson } from "../json.js";
import type { SessionEntryRow } from "../rows.js";
import { assertSessionWritable, touchSession } from "./sessions.js";

export const RECOVERY_CHECKPOINT_TYPE = "runtime/recovery_checkpoint";

export function saveSessionEntry(db: DatabaseSync, input: SessionEntryInfo, previousOwner?: SessionId): void {
  // 修复原因（2026-12-27）：通用 entry 支持改绑主键，不能让 fork 或普通写入替换运行者的检查点。
  if (input.type === RECOVERY_CHECKPOINT_TYPE || input.id.startsWith(`${RECOVERY_CHECKPOINT_TYPE}:`)) {
    throw new Error("Recovery checkpoints are owned by the runtime journal transaction");
  }
  putEntry(db, input, previousOwner);
}

export function saveRecoveryCheckpoint(db: DatabaseSync, sessionID: SessionId, data: unknown): string {
  const id = `${RECOVERY_CHECKPOINT_TYPE}:${sessionID}`;
  const now = Date.now();
  putEntry(db, { id, sessionID, type: RECOVERY_CHECKPOINT_TYPE, time: { created: now, updated: now }, data, touchSession: false });
  return id;
}

function putEntry(db: DatabaseSync, input: SessionEntryInfo, previousOwner?: SessionId): void {
  assertSessionWritable(db, input.sessionID);
  const isModelSelection = input.type === SESSION_ENTRY_MODEL_SELECTION;
  // 存储包装属于 adapter；明确空值使清空选择在重启后仍保持已清空。
  const encoded = encodeJson(
    isModelSelection ? { modelSelection: input.data ?? null } : input.data,
  );
  if (!encoded) {
    throw new Error("Session entry data must be JSON-serializable");
  }

  // 组合事务只捕获自己的条目，不能静默夺取其他会话主键；仅双侧记账的改绑路径传原归属。
  const result = db.prepare(
    `
      insert into session_entry (id, session_id, type, time_created, time_updated, data)
      values (?, ?, ?, ?, ?, ?)
      on conflict(id) do update set
        session_id = excluded.session_id,
        type = excluded.type,
        time_updated = excluded.time_updated,
        data = excluded.data
      where session_entry.session_id = ?
      `,
  ).run(
    input.id,
    input.sessionID,
    input.type,
    input.time.created,
    input.time.updated,
    encoded,
    previousOwner ?? input.sessionID,
  );
  if (result.changes !== 1) throw new Error("Session entry owner mismatch");
  if (input.touchSession !== false) {
    touchSession(db, input.sessionID, input.time.updated);
  }
}

export function sessionEntries(
  db: DatabaseSync,
  input: { sessionID: SessionId; type?: SessionEntryType | string },
): SessionEntryInfo[] {
  const rows = db.prepare(`select * from session_entry
    where session_id = ? ${input.type ? "and type = ?" : ""}
      and not exists(select 1 from session_purge where session_id=session_entry.session_id)
    order by time_created, rowid`)
    .all(input.sessionID, ...(input.type ? [input.type] : []));

  return (rows as unknown as SessionEntryRow[]).map(decodeSessionEntryRow);
}

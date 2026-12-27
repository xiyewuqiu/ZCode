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
import { assertSessionWritable, isSessionPermanentlyDeleted, touchSession } from "./sessions.js";

export function saveSessionEntry(db: DatabaseSync, input: SessionEntryInfo): void {
  assertSessionWritable(db, input.sessionID);
  const isModelSelection = input.type === SESSION_ENTRY_MODEL_SELECTION;
  // 存储包装属于 adapter；明确空值使清空选择在重启后仍保持已清空。
  const encoded = encodeJson(
    isModelSelection ? { modelSelection: input.data ?? null } : input.data,
  );
  if (!encoded) {
    throw new Error("Session entry data must be JSON-serializable");
  }

  db.prepare(
    `
      insert into session_entry (id, session_id, type, time_created, time_updated, data)
      values (?, ?, ?, ?, ?, ?)
      on conflict(id) do update set
        session_id = excluded.session_id,
        type = excluded.type,
        time_updated = excluded.time_updated,
        data = excluded.data
      `,
  ).run(
    input.id,
    input.sessionID,
    input.type,
    input.time.created,
    input.time.updated,
    encoded,
  );
  if (input.touchSession !== false) {
    touchSession(db, input.sessionID, input.time.updated);
  }
}

export function sessionEntries(
  db: DatabaseSync,
  input: { sessionID: SessionId; type?: SessionEntryType | string },
): SessionEntryInfo[] {
  if (isSessionPermanentlyDeleted(db, input.sessionID)) return [];
  const rows = input.type
    ? db
        .prepare(
          `
          select * from session_entry
          where session_id = ? and type = ?
          order by time_created, rowid
          `,
        )
        .all(input.sessionID, input.type)
    : db
        .prepare(
          `
          select * from session_entry
          where session_id = ?
          order by time_created, rowid
          `,
        )
        .all(input.sessionID);

  return (rows as unknown as SessionEntryRow[]).map(decodeSessionEntryRow);
}

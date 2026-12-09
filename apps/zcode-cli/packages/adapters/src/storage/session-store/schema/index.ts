import type { DatabaseSync } from "node:sqlite";
import { sqliteStorage } from "@zcode/shared/sqlite-storage";
import { classifyDatabaseStartupError } from "@zcode/shared";
import { SqliteSessionStorageError } from "../errors.js";
import { SESSION_DATABASE_SCHEMA } from "./definition.js";
import type { SessionDatabasePreparationOptions } from "./contract.js";

export * from "./contract.js";
export { DEFAULT_SQLITE_STARTUP_LOCK_TIMEOUT_MS } from "@zcode/shared/sqlite-storage";
export { SESSION_DATABASE_SCHEMA } from "./definition.js";

export async function prepareSessionDatabase(
  db: DatabaseSync,
  dbPath: string,
  options: SessionDatabasePreparationOptions = {},
) {
  try {
    return await sqliteStorage.prepare(db, SESSION_DATABASE_SCHEMA, options);
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new SqliteSessionStorageError(`Failed to prepare session database at ${dbPath}`, {
      cause: error,
      dbPath,
      kind: classifyDatabaseStartupError(error),
    });
  }
}

import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import {
  SqliteSchemaMismatchError,
  type SqliteDatabaseSchema,
  type SqlitePreparationOptions,
  type SqlitePreparationPhase,
  type SqlitePreparationResult,
  type SqliteStorageContract,
} from "./contract.js";

export * from "./contract.js";

export const DEFAULT_SQLITE_STARTUP_LOCK_TIMEOUT_MS = 5_000;
const NATIVE_BUSY_TIMEOUT_MS = 25;
const RETRY_DELAY_MS = 50;
const METADATA_TABLE = "zcode_schema";
const METADATA_SQL = `CREATE TABLE zcode_schema (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  schema_id TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  schema_checksum TEXT NOT NULL,
  structure_checksum TEXT NOT NULL
)`;

function checksum(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function declarationSql(schema: SqliteDatabaseSchema): string {
  return schema.sql.replace(/\r\n?/g, "\n").trim();
}

function structureChecksum(db: DatabaseSync): string {
  const objects = db
    .prepare(`SELECT type,name,tbl_name,sql FROM sqlite_schema
      WHERE name NOT LIKE 'sqlite_%' AND name<>? ORDER BY type,name`)
    .all(METADATA_TABLE);
  return checksum(JSON.stringify(objects));
}

function inspectSchema(db: DatabaseSync, schema: SqliteDatabaseSchema): boolean {
  const metadata = db
    .prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?")
    .get(METADATA_TABLE);
  if (!metadata) {
    const existing = db
      .prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1")
      .get();
    if (existing)
      throw new SqliteSchemaMismatchError("Existing database has no supported ZCode baseline");
    return false;
  }
  if (metadata.sql !== METADATA_SQL)
    throw new SqliteSchemaMismatchError("Invalid database baseline metadata definition");
  const columns = db.prepare("PRAGMA table_info(zcode_schema)").all();
  const expected = [
    "singleton",
    "schema_id",
    "schema_version",
    "schema_checksum",
    "structure_checksum",
  ];
  if (
    columns.length !== expected.length ||
    columns.some((column, index) => column.name !== expected[index])
  )
    throw new SqliteSchemaMismatchError("Invalid database baseline metadata structure");
  const rows = db.prepare("SELECT * FROM zcode_schema").all();
  const row = rows[0];
  if (
    rows.length !== 1 ||
    row?.singleton !== 1 ||
    row.schema_id !== schema.id ||
    row.schema_version !== schema.version ||
    row.schema_checksum !== checksum(declarationSql(schema)) ||
    row.structure_checksum !== structureChecksum(db)
  )
    throw new SqliteSchemaMismatchError("Database baseline or structure does not match this build");
  return true;
}

function isBusy(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "errcode" in error &&
    typeof error.errcode === "number" &&
    (error.errcode & 0xff) === 5
  );
}

async function prepare(
  db: DatabaseSync,
  schema: SqliteDatabaseSchema,
  options: SqlitePreparationOptions = {},
): Promise<SqlitePreparationResult> {
  if (db.isTransaction) throw new Error("Database preparation requires an unowned connection");
  if (
    !schema.id.trim() ||
    !Number.isSafeInteger(schema.version) ||
    schema.version < 1 ||
    !schema.sql.trim()
  )
    throw new Error("Database preparation requires a complete schema definition");
  const timeout = options.lockWaitTimeoutMs ?? DEFAULT_SQLITE_STARTUP_LOCK_TIMEOUT_MS;
  if (!Number.isFinite(timeout) || timeout < 0) throw new Error("Invalid database lock timeout");
  const startedAt = performance.now();
  const deadline = startedAt + timeout;
  const report = async (phase: SqlitePreparationPhase, initialized?: boolean) => {
    options.signal?.throwIfAborted();
    await options.onProgress?.({
      phase,
      elapsedMs: performance.now() - startedAt,
      ...(initialized === undefined ? {} : { initialized }),
    });
    options.signal?.throwIfAborted();
  };
  const acquire = async (operation: () => void) => {
    let waiting = false;
    for (;;) {
      options.signal?.throwIfAborted();
      try {
        operation();
        return;
      } catch (error) {
        if (!isBusy(error)) throw error;
        const remaining = deadline - performance.now();
        if (remaining <= 0)
          throw Object.assign(new Error("Database startup lock wait expired", { cause: error }), {
            kind: "lock_timeout",
          });
        if (!waiting) {
          waiting = true;
          await report("waiting_for_lock");
        }
        await delay(Math.min(RETRY_DELAY_MS, remaining), undefined, { signal: options.signal });
      }
    }
  };
  const previousTimeout = db.prepare("PRAGMA busy_timeout").get()?.timeout;
  db.exec(`PRAGMA busy_timeout=${NATIVE_BUSY_TIMEOUT_MS}`);
  let initialized = false;
  let failure: { error: unknown } | undefined;
  try {
    await report("checking");
    // 旧库在任何持久化设置或建表前拒绝，不能把上游库悄悄接管为独立版。
    let exists = false;
    await acquire(() => {
      exists = inspectSchema(db, schema);
    });
    db.exec("PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF");
    await acquire(() => {
      const mode = db.prepare("PRAGMA journal_mode=WAL").get()?.journal_mode;
      if (mode !== "wal" && mode !== "memory")
        throw new Error("SQLite refused the required journal mode");
    });
    db.exec("PRAGMA synchronous=NORMAL");
    if (!exists) {
      await acquire(() => db.exec("BEGIN IMMEDIATE"));
      try {
        // 另一进程可能已在等待期间完成初始化，锁内重新核对，禁止重复建表。
        if (!inspectSchema(db, schema)) {
          await report("initializing");
          db.exec(declarationSql(schema));
          db.exec(METADATA_SQL);
          db.prepare("INSERT INTO zcode_schema VALUES(1,?,?,?,?)").run(
            schema.id,
            schema.version,
            checksum(declarationSql(schema)),
            structureChecksum(db),
          );
          initialized = true;
        }
        await report("committing");
        db.exec("COMMIT");
      } catch (error) {
        // 回滚失败不能覆盖初始化的原始错误，调用方需要完整原因判断启动失败。
        try {
          if (db.isTransaction) db.exec("ROLLBACK");
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], "Database initialization rollback failed", {
            cause: error,
          });
        }
        throw error;
      }
    }
  } catch (error) {
    failure = { error };
  }
  try {
    if (db.isOpen && typeof previousTimeout === "number")
      db.exec(`PRAGMA busy_timeout=${previousTimeout}`);
  } catch (error) {
    // 连接设置恢复失败同样显式上报，并保留先前的初始化失败。
    failure = {
      error: failure
        ? new AggregateError([failure.error, error], "Database preparation cleanup failed", {
            cause: failure.error,
          })
        : error,
    };
  }
  if (failure) throw failure.error;
  await report("ready", initialized);
  return { initialized, schemaId: schema.id, schemaVersion: schema.version };
}

export const sqliteStorage: SqliteStorageContract = { prepare };

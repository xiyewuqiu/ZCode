import type { DatabaseSync } from "node:sqlite";

export interface SqliteDatabaseSchema {
  id: string;
  version: number;
  sql: string;
}

export type SqlitePreparationPhase =
  | "checking"
  | "waiting_for_lock"
  | "initializing"
  | "committing"
  | "ready";

export interface SqlitePreparationProgress {
  phase: SqlitePreparationPhase;
  elapsedMs: number;
  initialized?: boolean;
}

export interface SqlitePreparationOptions {
  signal?: AbortSignal;
  lockWaitTimeoutMs?: number;
  onProgress?: (progress: SqlitePreparationProgress) => void | Promise<void>;
}

export interface SqlitePreparationResult {
  initialized: boolean;
  schemaId: string;
  schemaVersion: number;
}

export class SqliteSchemaMismatchError extends Error {
  readonly kind = "schema_mismatch";

  constructor(message: string) {
    super(message);
    this.name = "SqliteSchemaMismatchError";
  }
}

export interface SqliteStorageContract {
  prepare(
    db: DatabaseSync,
    schema: SqliteDatabaseSchema,
    options?: SqlitePreparationOptions,
  ): Promise<SqlitePreparationResult>;
}

import type { DatabaseStartupErrorCode } from "@zcode/shared";
export type SqliteSessionStorageErrorKind = DatabaseStartupErrorCode;

export interface SqliteSessionStorageErrorOptions {
  cause?: unknown;
  dbPath: string;
  kind: SqliteSessionStorageErrorKind;
}

export class SqliteSessionStorageError extends Error {
  readonly dbPath: string;
  readonly kind: SqliteSessionStorageErrorKind;

  constructor(message: string, options: SqliteSessionStorageErrorOptions) {
    super(message, { cause: options.cause });
    this.name = "SqliteSessionStorageError";
    this.dbPath = options.dbPath;
    this.kind = options.kind;
  }
}

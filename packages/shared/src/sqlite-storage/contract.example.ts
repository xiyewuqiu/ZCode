import type { DatabaseSync } from "node:sqlite";
import type { SqliteStorageContract } from "./contract.js";

export function prepareExample(storage: SqliteStorageContract, db: DatabaseSync) {
  return storage.prepare(db, {
    id: "example",
    version: 1,
    sql: "CREATE TABLE items (id TEXT PRIMARY KEY)",
  });
}

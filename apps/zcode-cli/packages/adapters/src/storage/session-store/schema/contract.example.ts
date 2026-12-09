import type { DatabaseSync } from "node:sqlite";
import { prepareSessionDatabase } from "./index.js";

export function prepareExample(db: DatabaseSync, signal: AbortSignal) {
  return prepareSessionDatabase(db, ":memory:", { signal });
}

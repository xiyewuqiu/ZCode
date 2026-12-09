import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { createRequire } from "node:module";
import type { SqlitePreparationProgress } from "@zcode/shared/sqlite-storage";
import { prepareTasksDatabase } from "#src/session/tasksDatabase/schema.js";

const { DatabaseSync } = createRequire(import.meta.url)(
  "node:sqlite",
) as typeof import("node:sqlite");
export type TasksStorageProgress = (progress: SqlitePreparationProgress) => void | Promise<void>;

export async function prepareTasksIndexStorage(
  path: string,
  onProgress: TasksStorageProgress,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  await mkdir(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  let failure: { error: unknown } | undefined;
  try {
    await prepareTasksDatabase(db, { onProgress, signal });
  } catch (error) {
    failure = { error };
  }
  try {
    db.close();
  } catch (error) {
    failure = {
      error: failure
        ? new AggregateError(
            [failure.error, error],
            "Task database preparation and closing failed",
            { cause: failure.error },
          )
        : error,
    };
  }
  if (failure) throw failure.error;
}

import {
  prepareTasksIndexStorage,
  verifyConfiguredDataDirectoryMigrationOnStartup,
} from "@zcode/services/storage-startup";
import { tasksStorageInputSchema } from "./contract.js";

export type TasksStorageProgress = Parameters<typeof prepareTasksIndexStorage>[1];

export async function prepareTasksStorage(
  input: unknown,
  onProgress: TasksStorageProgress,
  signal?: AbortSignal,
): Promise<void> {
  const data = tasksStorageInputSchema.parse(input);
  signal?.throwIfAborted();
  await onProgress({ phase: "checking", elapsedMs: 0 });
  await verifyConfiguredDataDirectoryMigrationOnStartup();
  signal?.throwIfAborted();
  await prepareTasksIndexStorage(data.path, onProgress, signal);
}

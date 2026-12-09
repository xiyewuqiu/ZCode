import { realpath } from "node:fs/promises";
import {
  classifyDatabaseStartupError,
  databaseStartupErrorDetails,
  databaseMigrationFactsSchema,
} from "@zcode/shared";
import {
  createSettingService,
  hasTasksIndexWalFrames,
  prepareTasksIndexStorage,
  verifyConfiguredDataDirectoryMigrationOnStartup,
  verifyTasksIndexStorageIntegrity,
} from "@zcode/services/storage-startup";
import { tasksStorageWorkerDataSchema } from "./contract.js";

export type TasksStorageProgress = Parameters<typeof prepareTasksIndexStorage>[1];

/**
 * 任务库启动准备的唯一执行顺序。Worker 入口与宿主内联兜底都调用这里，
 * 避免两条执行路径在迁移、WAL 证据和完整性校验上漂移。
 */
export async function prepareTasksStorage(
  workerData: unknown,
  onProgress: TasksStorageProgress,
): Promise<void> {
  const data = tasksStorageWorkerDataSchema.parse(workerData);
  // 校验迁移记录也会开库；必须更早读取 WAL 证据，避免 SQLite 先恢复并回收它。
  const hasWalFrames = await hasTasksIndexWalFrames(data.path);
  let checked = false;
  // 记录可能落后于启动路径；只在迁移验证方确认选中目录和主库身份后修复。
  await verifyConfiguredDataDirectoryMigrationOnStartup(
    () => onProgress("checking"),
    async (path) => {
      const [selectedPath, workerPath] = await Promise.all([realpath(path), realpath(data.path)]);
      const matches =
        process.platform === "win32"
          ? selectedPath.toLowerCase() === workerPath.toLowerCase()
          : selectedPath === workerPath;
      if (!matches) {
        throw Object.assign(new Error("Verified task storage does not match the worker database"), {
          kind: "open_failed",
        });
      }
      await verifyTasksIndexStorageIntegrity(path, onProgress, { waitForLock: false });
      checked = true;
    },
  );
  // 必须携带旧设置完成项目迁移，否则后续 Host 只能看到已记账的空项目种子。
  const settings = await createSettingService().get();
  await prepareTasksIndexStorage(
    data.path,
    onProgress,
    settings,
    checked ? "checked" : hasWalFrames ? "wal" : "unchecked",
  );
}

/** 失败帧是宿主与 Worker 之间唯一的结构化错误契约，两条路径必须产出同一形状。 */
export function tasksStorageFailureFrame(error: unknown): {
  type: "failed";
  migration: unknown;
  errorCode: ReturnType<typeof classifyDatabaseStartupError>;
} {
  const migration = databaseMigrationFactsSchema.safeParse(
    error && typeof error === "object"
      ? (error as { startupMigration?: unknown }).startupMigration
      : undefined,
  );
  return {
    type: "failed",
    migration: migration.success ? migration.data : undefined,
    errorCode: classifyDatabaseStartupError(error),
    ...databaseStartupErrorDetails(error),
  };
}

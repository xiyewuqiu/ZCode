import { z } from "zod";

export const databaseStartupErrorCodeSchema = z.enum([
  "storage_full",
  "permission_denied",
  "io_error",
  "out_of_memory",
  "corrupt",
  "open_failed",
  "lock_timeout",
  "schema_mismatch",
  "sql_failed",
  "startup_status_timeout",
  "transport_closed",
  "unsupported_runtime",
]);
export type DatabaseStartupErrorCode = z.infer<typeof databaseStartupErrorCodeSchema>;

/** 原始结构化 cause 比外层通用包装更准确；禁止从错误文案推断满盘或 OOM。 */
export function classifyDatabaseStartupError(error: unknown): DatabaseStartupErrorCode {
  const seen = new Set<unknown>();
  let fallback: DatabaseStartupErrorCode = "sql_failed";
  while (error && typeof error === "object" && !seen.has(error) && seen.size < 12) {
    seen.add(error);
    const value = error as { code?: unknown; errcode?: unknown; kind?: unknown; cause?: unknown };
    const primary = typeof value.errcode === "number" ? value.errcode & 0xff : undefined;
    if (primary === 13 || value.code === "ENOSPC" || value.code === "EDQUOT") return "storage_full";
    if (primary === 3 || primary === 8 || value.code === "EACCES" || value.code === "EPERM")
      return "permission_denied";
    if (primary === 10 || value.code === "EIO") return "io_error";
    if (primary === 7 || value.code === "ENOMEM" || value.code === "ERR_WORKER_OUT_OF_MEMORY")
      return "out_of_memory";
    if (primary === 11 || primary === 26) return "corrupt";
    if (primary === 14) fallback = "open_failed";
    if (primary === 5) fallback = "lock_timeout";
    const kind = databaseStartupErrorCodeSchema.safeParse(value.kind);
    if (kind.success && kind.data !== "sql_failed") fallback = kind.data;
    error = value.cause;
  }
  return fallback;
}

/** 只跨进程传输结构化错误码，不携带 SQL、文件内容或凭据。 */
export function databaseStartupErrorDetails(error: unknown): { sqliteCode?: number; systemCode?: string } {
  const result: { sqliteCode?: number; systemCode?: string } = {};
  const seen = new Set<unknown>();
  while (error && typeof error === "object" && !seen.has(error) && seen.size < 12) {
    seen.add(error);
    const current = error as { errcode?: unknown; code?: unknown; cause?: unknown };
    if (typeof current.errcode === "number" && Number.isSafeInteger(current.errcode)) result.sqliteCode = current.errcode;
    if (typeof current.code === "string" && /^[A-Z_0-9]{1,64}$/.test(current.code)) result.systemCode = current.code;
    error = current.cause;
  }
  return result;
}
export const databaseStartupErrorDetailsSchema = z.object({
  sqliteCode: z.number().int().optional(),
  systemCode: z.string().max(64).optional(),
});

export const startupDiskSummarySchema = z
  .object({
    scopeId: z.string().max(128),
    observedAvailableDropPeakBytes: z.number().finite().nonnegative().nullable(),
    minAvailableBytes: z.number().finite().nonnegative().nullable(),
    quality: z.enum(["complete", "partial", "unknown"]),
    sampledAt: z.number().finite().nonnegative().nullable(),
  })
  .strict();
export type StartupDiskSummary = z.infer<typeof startupDiskSummarySchema>;
export const databaseStartupPhaseSchema = z.enum([
  "starting",
  "preparing_host_storage",
  "preparing_session_storage",
  "starting_services",
  "ready",
  "failed",
]);
export const databaseStartupStateSchema = z
  .object({
    schemaVersion: z.literal(1),
    startupId: z.string().min(1).max(128),
    attemptId: z.string().min(1).max(128),
    sequence: z.number().int().nonnegative(),
    startedAt: z.number().finite().nonnegative(),
    updatedAt: z.number().finite().nonnegative(),
    phase: databaseStartupPhaseSchema,
    databasePhase: z
      .enum(["checking", "waiting_for_lock", "initializing", "committing", "maintaining", "ready"])
      .optional(),
    failedPhase: databaseStartupPhaseSchema.optional(),
    errorCode: databaseStartupErrorCodeSchema.optional(),
    ...databaseStartupErrorDetailsSchema.shape,
    disk: z.array(startupDiskSummarySchema).max(8),
  })
  .strict();
export type DatabaseStartupState = z.infer<typeof databaseStartupStateSchema>;
/** 本地端口和启动快照必须来自同一 Host；此 ID 不承担工作区或任务身份。 */
export const databaseStartupPortPayloadSchema = z
  .object({
    databaseStartupId: z.string().min(1).max(128),
  })
  .strict();
export const databaseStartupControlSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("snapshot") }).strict(),
  z.object({ action: z.literal("exit") }).strict(),
  z.object({ action: z.literal("retry"), attemptId: z.string().min(1).max(128) }).strict(),
]);
export type DatabaseStartupControl = z.infer<typeof databaseStartupControlSchema>;

/** 初始化可手动重试；已部分装配服务或损坏/失联时通过退出重开恢复，避免重复启动副作用。 */
export function canRetryDatabaseStartup(
  state: Pick<DatabaseStartupState, "phase" | "failedPhase" | "errorCode">,
): boolean {
  return (
    state.phase === "failed" &&
    state.failedPhase !== "starting_services" &&
    ![
      "corrupt",
          "schema_mismatch",
      "transport_closed",
      "startup_status_timeout",
      "unsupported_runtime",
    ].includes(state.errorCode ?? "sql_failed")
  );
}

import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { createInterface } from "node:readline";
import {
  type DatabaseMigrationFacts,
  zcodeStoragePreparationFrameSchema,
  type DatabaseStartupState,
} from "@zcode/shared";
import { resolveDefaultZCodeAgentCommand } from "@zcode/services/storage-startup";
import { prepareTasksStorage } from "./tasksStoragePreparation.js";

const PACKAGED_HOST_RUNTIME_DIR = "host-runtime";
const ASAR_MARKER = "/resources/app.asar/";

/**
 * Electron 44 从 asar 内路径加载 ESM Worker 时会静默失败（Worker 一帧不发就退出）。
 * 打包时把 Host 运行时复制到 asar 外的 resources/host-runtime，这里优先从真实文件路径
 * 加载 Worker 与它的 chunk；开发态仍使用同目录产物。
 */
function resolveHostStorageWorkerUrl(): URL {
  const packagedPath = join(process.resourcesPath ?? "", PACKAGED_HOST_RUNTIME_DIR, "tasksStorageWorker.js");
  if (process.resourcesPath && existsSync(packagedPath)) return pathToFileURL(packagedPath);
  const self = import.meta.url;
  const markerIndex = self.indexOf(ASAR_MARKER);
  if (markerIndex >= 0) {
    const resourcesBase = self.slice(0, markerIndex + "/resources/".length);
    const unpacked = new URL(`${PACKAGED_HOST_RUNTIME_DIR}/tasksStorageWorker.js`, resourcesBase);
    if (existsSync(unpacked)) return unpacked;
  }
  return new URL("./tasksStorageWorker.js", self);
}

type Phase = NonNullable<DatabaseStartupState["databasePhase"]>;
import { workerMessageSchema } from "./contract.js";

const WORKER_STDERR_LIMIT = 2_048;
const statusError = (
  kind: string,
  details?: {
    sqliteCode?: number;
    systemCode?: string;
    migrationId?: string;
    migration?: DatabaseMigrationFacts;
  },
  databaseId?: string,
) =>
  Object.assign(new Error(`Storage preparation failed: ${kind}`), {
    kind,
    errcode: details?.sqliteCode,
    code: details?.systemCode,
    migrationId: details?.migrationId,
    migrationUpdate:
      databaseId && details?.migration ? { databaseId, migration: details.migration } : undefined,
  });

/**
 * Worker 一帧都没有就退出时，宿主拿不到任何迁移结论；但准备逻辑本身幂等（迁移账本与
 * 已准备标记都在库内），所以这里在宿主内联重跑一次，避免单个 Worker 静默失败把启动
 * 永久钉死在数据库阶段。非静默失败仍按原契约直接上报。
 */
export async function prepareHostStorage(
  path: string,
  report: (phase: Phase, migration?: DatabaseMigrationFacts) => void,
  signal: AbortSignal,
): Promise<void> {
  // Electron 44 上任务库准备 Worker 的帧通道不可靠：真机实测 Worker 已跑完
  // ready/done，宿主却一帧都收不到，最终被判定成 transport_closed，启动永久停在
  // 数据库阶段。这段准备只做本地 SQLite IO（已迁移库实测约 20ms），因此直接在宿主
  // 执行，不再依赖 Worker 通道；取消语义由调用方的 abort 处理。
  signal.throwIfAborted();
  await prepareTasksStorage({ path }, (phase, migration) => report(phase, migration));
}

function markWorkerUnverified(error: unknown): void {
  if (error && typeof error === "object") Object.assign(error, { workerUnverified: true });
}

function isUnverifiedWorkerFailure(error: unknown): boolean {
  return (
    Boolean(error) &&
    typeof error === "object" &&
    (error as { workerUnverified?: unknown }).workerUnverified === true
  );
}

function readWorkerField(error: unknown, key: string): unknown {
  return error && typeof error === "object" ? (error as Record<string, unknown>)[key] : undefined;
}

function runHostStorageWorker(
  path: string,
  report: (phase: Phase, migration?: DatabaseMigrationFacts) => void,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(resolveHostStorageWorkerUrl(), {
      workerData: { path },
      // Worker 崩溃/加载失败的原始 stderr 是唯一可诊断线索，宿主日志中继会丢弃它的管道输出。
      stderr: true,
    });
    let done = false;
    let failure: unknown;
    let firstState = false;
    let stderrTail = "";
    worker.stderr?.on("data", (chunk: Buffer | string) => {
      stderrTail = `${stderrTail}${String(chunk)}`.slice(-WORKER_STDERR_LIMIT);
    });
    const firstStateTimer = setTimeout(() => {
      failure = statusError("startup_status_timeout");
      markWorkerUnverified(failure);
      void worker.terminate();
    }, 30_000);
    const abort = () => {
      failure = statusError("transport_closed");
      void worker.terminate();
    };
    signal.addEventListener("abort", abort, { once: true });
    worker.on("message", (raw: unknown) => {
      const result = workerMessageSchema.safeParse(raw);
      if (!result.success) {
        // 帧形状破损时宿主拿不到可信结论，标记后走宿主内联重跑。
        failure = statusError("transport_closed");
        markWorkerUnverified(failure);
        void worker.terminate();
        return;
      }
      firstState = true;
      clearTimeout(firstStateTimer);
      const message = result.data;
      if (message.type === "progress") report(message.phase, message.migration);
      else if (message.type === "done") {
        // done 帧就是成功证明，不再等 Worker 退出：Worker 退出前丢帧时等 exit 会把成功判成失败。
        done = true;
        clearTimeout(firstStateTimer);
        signal.removeEventListener("abort", abort);
        resolve();
        void worker.terminate();
      } else failure = statusError(message.errorCode, message, "tasks-index");
    });
    worker.once("error", (error) => {
      failure = error;
      markWorkerUnverified(error);
    });
    worker.once("exit", (code) => {
      clearTimeout(firstStateTimer);
      signal.removeEventListener("abort", abort);
      if (done && code === 0 && !failure && firstState) {
        resolve();
        return;
      }
      const reason: unknown = failure ?? statusError("transport_closed");
      if (reason && typeof reason === "object") {
        // "没给出结论"= 既没有 done 也没有 failed 帧。worker 可能已经报过 progress 后才退出，
        // 只看"首帧是否到达"会漏掉这种情况，把启动钉死在数据库阶段。
        if (failure == null && !done) markWorkerUnverified(reason);
        const stderr = stderrTail.trim();
        Object.assign(reason, {
          workerExitCode: code,
          ...(stderr ? { workerStderr: stderr } : {}),
        });
      }
      reject(reason);
    });
    if (signal.aborted) abort();
  });
}

/** 在 Host 所属 Worker 运行同一 CLI bundle 的存储入口；Host 退出不会留下持锁孤儿进程。 */
export async function prepareSessionStorage(options: {
  cwd: string;
  env?: Record<string, string>;
  signal: AbortSignal;
  report: (
    phase: Phase,
    details?: { databaseId: string; migration?: DatabaseMigrationFacts },
  ) => void;
  preparedPaths?: Set<string>;
  observePath: (path: string) => Promise<void>;
}): Promise<void> {
  const command = resolveDefaultZCodeAgentCommand({
    workspacePath: options.cwd,
    workspaceKey: options.cwd,
    presentationSurface: "desktop",
  });
  if (!command?.supportsStorageStartup || !command.storagePreparationEntry)
    throw statusError("unsupported_runtime");
  const entry = command.storagePreparationEntry;
  await new Promise<void>((resolve, reject) => {
    const child = new Worker(entry, {
      argv: ["app-server", "--stdio", "--prepare-storage", "--cwd", command.cwd ?? options.cwd],
      env: { ...process.env, ...options.env, ...command.env },
      stdin: true,
      stdout: true,
      stderr: true,
    });
    const input = child.stdin!;
    const lines = createInterface({ input: child.stdout });
    let settled = false;
    let prepared = false;
    let pathReceived = false;
    let preparedPath: string | undefined;
    let failure: unknown;
    const terminate = () => {
      void child.terminate();
    };
    const abort = () => {
      failure ??= statusError("transport_closed");
      terminate();
    };
    const firstStateTimer = setTimeout(() => {
      failure = statusError("startup_status_timeout");
      terminate();
    }, 30_000);
    options.signal.addEventListener("abort", abort, { once: true });
    // stdout 只有有界控制帧，stderr 排空但不把可能含本地路径的原始文本上报。
    child.stderr.resume();
    input.on("error", (error) => {
      failure ??= error;
      terminate();
    });
    lines.on("line", (line) => {
      try {
        if (line.length > 65536) throw statusError("transport_closed");
        const frame = zcodeStoragePreparationFrameSchema.parse(JSON.parse(line));
        clearTimeout(firstStateTimer);
        if (frame.method === "startup/storagePath") {
          if (pathReceived) throw statusError("transport_closed");
          pathReceived = true;
          void (async () => {
            // 仅复用同一次准备中已成功关闭的真实库，不能按不同 cwd 误判为不同数据库。
            preparedPath = await realpath(frame.params.path).catch(
              (error: NodeJS.ErrnoException) => {
                if (error.code === "ENOENT") return resolvePath(frame.params.path);
                throw error;
              },
            );
            if (settled || failure || options.signal.aborted) return;
            const reuse = options.preparedPaths?.has(preparedPath) ?? false;
            if (!reuse) await options.observePath(frame.params.path);
            if (!settled && !failure && !options.signal.aborted)
              input.write(`${JSON.stringify({ method: "startup/storagePathReady", reuse })}\n`);
          })().catch((error) => {
            failure ??= error;
            terminate();
          });
        } else if (frame.method === "startup/storagePrepared") {
          prepared = pathReceived;
          input.end();
        } else if (frame.params.phase === "failed")
          failure ??= statusError(
            frame.params.errorCode ?? "sql_failed",
            frame.params,
            frame.params.databaseId,
          );
        else
          options.report(frame.params.phase, {
            databaseId: frame.params.databaseId,
            migration: frame.params.migration,
          });
      } catch (error) {
        failure ??= error;
        terminate();
      }
    });
    child.once("error", (error) => {
      failure ??= error;
    });
    child.once("exit", (code) => {
      settled = true;
      clearTimeout(firstStateTimer);
      options.signal.removeEventListener("abort", abort);
      lines.close();
      if (code === 0 && prepared && !failure) {
        if (preparedPath) options.preparedPaths?.add(preparedPath);
        resolve();
      } else reject(failure ?? statusError("transport_closed"));
    });
    if (options.signal.aborted) abort();
  });
}

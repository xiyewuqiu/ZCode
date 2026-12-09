import { realpath } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import { Worker } from "node:worker_threads";
import { createInterface } from "node:readline";
import {
  appendBoundedDiagnosticTail,
  classifyUnexpectedProcessExit,
  extractProcessSystemCode,
  zcodeStoragePreparationFrameSchema,
  type DatabaseStartupState,
} from "@zcode/shared";
import { resolveDefaultZCodeAgentCommand } from "@zcode/services/storage-startup";
import { prepareTasksStorage } from "./tasksStoragePreparation.js";

type Phase = NonNullable<DatabaseStartupState["databasePhase"]>;

const statusError = (
  kind: string,
  details?: {
    sqliteCode?: number;
    systemCode?: string;
    cause?: unknown;
    workerExitCode?: number | null;
    workerStderr?: string;
    handshakeReceived?: boolean;
  },
) =>
  Object.assign(
    new Error(
      `Storage preparation failed: ${kind}`,
      details?.cause !== undefined ? { cause: details.cause } : undefined,
    ),
    {
      kind,
      errcode: details?.sqliteCode,
      code: details?.systemCode,
      workerExitCode: details?.workerExitCode,
      workerStderr: details?.workerStderr,
      handshakeReceived: details?.handshakeReceived,
    },
  );

/**
 * Host 直接调用统一基线入口；取消和有界等锁由初始化所有者处理。
 */
export async function prepareHostStorage(
  path: string,
  report: (phase: Phase) => void,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  await prepareTasksStorage({ path }, (progress) => report(progress.phase), signal);
}

/** 在 Host 所属 Worker 运行同一 CLI bundle 的存储入口；Host 退出不会留下持锁孤儿进程。 */
export async function prepareSessionStorage(options: {
  cwd: string;
  env?: Record<string, string>;
  signal: AbortSignal;
  report: (phase: Phase) => void;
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
    let handshakeReceived = false;
    let preparedPath: string | undefined;
    let failure: unknown;
    let workerError: unknown;
    let stderrTail = "";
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
    // Keep bounded stderr tail for crash attribution instead of draining to /dev/null.
    child.stderr.on("data", (chunk: unknown) => {
      stderrTail = appendBoundedDiagnosticTail(stderrTail, chunk);
    });
    input.on("error", (error) => {
      failure ??= error;
      terminate();
    });
    lines.on("line", (line) => {
      try {
        if (line.length > 65536) throw statusError("transport_closed");
        const frame = zcodeStoragePreparationFrameSchema.parse(JSON.parse(line));
        handshakeReceived = true;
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
          );
        else
          options.report(frame.params.phase);
      } catch (error) {
        failure ??= error;
        terminate();
      }
    });
    child.once("error", (error) => {
      workerError ??= error;
      failure ??= statusError(
        classifyUnexpectedProcessExit({ handshakeReceived, spawnError: error }),
        {
          cause: error,
          systemCode: extractProcessSystemCode({ error, stderrTail }),
          handshakeReceived,
        },
      );
    });
    child.once("exit", (code) => {
      settled = true;
      clearTimeout(firstStateTimer);
      options.signal.removeEventListener("abort", abort);
      lines.close();
      if (code === 0 && prepared && !failure) {
        if (preparedPath) options.preparedPaths?.add(preparedPath);
        resolve();
        return;
      }
      const trimmedStderr = stderrTail.trim();
      const attributedError =
        failure ??
        statusError(
          classifyUnexpectedProcessExit({ handshakeReceived, code, spawnError: workerError }),
          {
            systemCode: extractProcessSystemCode({ code, stderrTail: trimmedStderr, error: workerError }),
            workerExitCode: code,
            workerStderr: trimmedStderr || undefined,
            handshakeReceived,
          },
        );
      if (attributedError && typeof attributedError === "object") {
        Object.assign(attributedError, {
          workerExitCode: code,
          workerStderr: trimmedStderr || undefined,
          handshakeReceived,
        });
      }
      reject(attributedError);
    });
    if (options.signal.aborted) abort();
  });
}

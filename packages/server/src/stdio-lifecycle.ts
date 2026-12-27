import type { Readable } from "node:stream";

const TERMINATION_SIGNALS = ["SIGHUP", "SIGTERM", "SIGINT"] as const;
const DEFAULT_RPC_STOP_TIMEOUT_MS = 1_000;
const DEFAULT_SERVICE_DISPOSE_TIMEOUT_MS = 3_500;

type StdioShutdownPhase = "rpc-stop" | "service-dispose";

interface StdioProcessSignalSource {
  on(signal: (typeof TERMINATION_SIGNALS)[number], listener: () => void): unknown;
}

interface StdioProcessLifecycleOptions {
  stdin: Readable;
  signalSource: StdioProcessSignalSource;
  log: (...args: unknown[]) => void;
  stopRpc: () => Promise<void>;
  dispose: () => Promise<void>;
  exit: (code: number) => never | void;
  shutdownTimeoutMs?: number;
  rpcStopTimeoutMs?: number;
  serviceDisposeTimeoutMs?: number;
}

async function runShutdownPhase(
  log: StdioProcessLifecycleOptions["log"],
  phase: StdioShutdownPhase,
  operation: () => Promise<void>,
  failureMessage: string,
  timeoutMs: number,
): Promise<boolean> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const operationResult = operation().then(
    () => ({ kind: "completed" as const }),
    (error: unknown) => ({ kind: "failed" as const, error }),
  );
  const timedOut = new Promise<{ kind: "timed-out" }>((resolve) => {
    // timer 不能 unref，否则外部 Promise 永久 pending 时它无法独立保证收口。
    timeout = setTimeout(() => resolve({ kind: "timed-out" }), timeoutMs);
  });
  const result = await Promise.race([operationResult, timedOut]);
  if (timeout) {
    clearTimeout(timeout);
  }
  if (result.kind === "timed-out") {
    log("stdio shutdown timed out", { phase, timeoutMs });
    return false;
  }
  if (result.kind === "failed") {
    log(failureMessage, result.error);
    return false;
  }
  return true;
}

export function registerStdioProcessLifecycle(options: StdioProcessLifecycleOptions): void {
  const { stdin, signalSource, log, stopRpc, dispose, exit } = options;
  const rpcStopTimeoutMs = Math.max(
    options.rpcStopTimeoutMs ?? options.shutdownTimeoutMs ?? DEFAULT_RPC_STOP_TIMEOUT_MS,
    0,
  );
  const serviceDisposeTimeoutMs = Math.max(
    options.serviceDisposeTimeoutMs ??
      options.shutdownTimeoutMs ??
      DEFAULT_SERVICE_DISPOSE_TIMEOUT_MS,
    0,
  );
  let shutdownStarted = false;
  let requestedExitCode = 0;

  // RPC 超时也要给服务释放单独的机会；两个阶段不能共享一次超时竞速。
  const shutdown = async (): Promise<void> => {
    const rpcStopped = await runShutdownPhase(
      log,
      "rpc-stop",
      stopRpc,
      "stdio shutdown RPC stop failed",
      rpcStopTimeoutMs,
    );
    if (!rpcStopped) requestedExitCode = 1;

    const disposed = await runShutdownPhase(
      log,
      "service-dispose",
      dispose,
      "stdio shutdown cleanup failed",
      serviceDisposeTimeoutMs,
    );
    if (!disposed) requestedExitCode = 1;
    log("stdio shutdown completed", { exitCode: requestedExitCode });
    exit(requestedExitCode);
  };

  const requestShutdown = (exitCode: number): void => {
    requestedExitCode = Math.max(requestedExitCode, exitCode);
    if (shutdownStarted) {
      return;
    }
    shutdownStarted = true;
    void shutdown();
  };

  // 远程项目静置时可能长时间没有 client->server RPC 输入，但窗口仍然打开。
  // 不能再按空闲时间主动退出；只在 stdio 明确关闭或报错时结束远端 server，
  // 让远程连接生命周期跟随用户关闭项目/应用或底层 SSH 断连。
  stdin.on("end", () => {
    log("stdin closed, shutting down");
    requestShutdown(0);
  });
  stdin.on("error", (error) => {
    log("stdin error, shutting down", error);
    requestShutdown(1);
  });
  for (const signal of TERMINATION_SIGNALS) {
    signalSource.on(signal, () => {
      // SSH 断连在不同 sshd/shell 上可能表现为 stdin EOF，也可能先向前台进程发送信号。
      // 两类入口必须进入同一个幂等清理链路，否则 detached Agent 会绕过父进程退出而成为孤儿。
      log("termination signal received, shutting down", signal);
      requestShutdown(1);
    });
  }
}

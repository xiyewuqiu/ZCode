import { createReadStream } from "node:fs";
import type { IDisposable, Event } from "@zcode/rpc";

export interface RemoteEnvironment {
  platform: string; // "linux" | "darwin"
  arch: string; // "x64" | "arm64"
}

export interface StdioStream {
  stdin: NodeJS.WritableStream;
  stdout: NodeJS.ReadableStream;
  stderr: NodeJS.ReadableStream;
  onClose: Event<number>; // exit code
}

export type RemoteDisconnectReason = "error" | "close" | "end";

export interface RemoteDisconnectEvent {
  reason: RemoteDisconnectReason;
  error?: Error;
}

export interface RemoteUploadProgress {
  uploadedBytes: number;
  totalBytes: number;
}

export interface RemoteUploadOptions {
  onProgress?: (progress: RemoteUploadProgress) => void;
  signal?: AbortSignal;
}

export interface IRemoteBackend extends IDisposable {
  /** WSL 可选的运行时网络解析；其它远端类型保持未注入。 */
  resolveRuntimeProxy?(proxyUrl: string): Promise<string>;
  /** 等待当前 backend 自己创建的底层进程/连接完成回收；不允许扩大到共享运行时。 */
  disposeAndWait?(options?: { graceTimeoutMs?: number; killWaitTimeoutMs?: number }): Promise<void>;
  /** 远端底层连接断开事件；用于补偿 stdio channel 没有及时 close 的半开连接。 */
  onDidDisconnect?: Event<RemoteDisconnectEvent>;
  /** Detect remote environment (no Node.js required) */
  detect(): Promise<RemoteEnvironment>;
  /** Upload a file to the remote machine */
  upload(localPath: string, remotePath: string, options?: RemoteUploadOptions): Promise<void>;
  /** 开流前复核发起代；移交后的 stream 生命周期由调用方负责。 */
  exec(command: string, signal?: AbortSignal): Promise<StdioStream>;
  /**
   * exec 的命令非零退出后调用：失败来自 backend 自身的传输（如 Docker daemon 不可用），
   * 或远端无法进入 POSIX shell（如 SSH 远端是 Windows 原生 shell）时，抛出带公开码的错误；
   * 否则直接返回，由调用方按命令失败处理。
   */
  diagnoseExecFailure?(): Promise<void>;
  /** Check if a remote file exists */
  exists(remotePath: string): Promise<boolean>;
  /** Read a small remote file (e.g. version string) */
  readFile(remotePath: string): Promise<string>;
}

/** SSH 的 stdin/stdout 可为同一条 channel；WSL/Docker 的三条管道则都需要关闭。 */
export function destroyStdioStream(stream: StdioStream): void {
  for (const pipe of new Set([stream.stdin, stream.stdout, stream.stderr])) {
    const destroyable = pipe as typeof pipe & { destroy?: () => void };
    try {
      if (destroyable.destroy) destroyable.destroy();
      else if (pipe === stream.stdin) stream.stdin.end();
    } catch {
      // 释放路径必须继续尝试其余管道；底层 close/error 仍由原 owner 记录。
    }
  }
}

const UPLOAD_STDERR_LIMIT = 2_048;

/** 只拥有本次 exec 的流，不释放可供同一 Source 继续使用的 backend。 */
export async function pipeRemoteUpload(
  stream: StdioStream,
  localPath: string,
  transport: "SSH exec" | "WSL" | "Docker",
  signal: AbortSignal | undefined,
  onProgress: (bytes: number, final: boolean) => void,
): Promise<void> {
  // 修复原因（2026-12-27）：exec 等待期间错过的 abort 不会补发。旧代拿到管道后必须先拒绝，
  // 既不能开始读取本地文件，也不能把取消错误再次注入尚未安装错误监听的 stdin。
  if (signal?.aborted) {
    destroyStdioStream(stream);
    signal.throwIfAborted();
  }
  let source: ReturnType<typeof createReadStream>;
  try {
    source = createReadStream(localPath);
  } catch (error) {
    destroyStdioStream(stream);
    throw error;
  }
  let subscription: IDisposable | undefined;
  let bytes = 0;
  let stderr = "";
  let settled = false;
  // 修复原因（2026-12-27）：Promise.withResolvers 需要 ES2024 lib；标准 Promise 捕获器可保留
  // 上传完成/失败的单次结算语义，不必为一个 API 提升服务端目标库。
  let resolveCompletion!: () => void;
  let rejectCompletion!: (error: unknown) => void;
  const completion = new Promise<void>((resolve, reject) => {
    resolveCompletion = resolve;
    rejectCompletion = reject;
  });
  const fail = (error: unknown) => {
    if (settled) return;
    settled = true;
    source.unpipe(stream.stdin);
    source.destroy();
    destroyStdioStream(stream);
    rejectCompletion(error);
  };
  const abort = () => fail(signal?.reason ?? new Error("Remote upload canceled"));
  const report = (final: boolean) => {
    if (settled || signal?.aborted) return;
    try {
      onProgress(bytes, final);
    } catch (error) {
      fail(error);
    }
  };
  try {
    signal?.addEventListener("abort", abort, { once: true });
    source.on("error", fail);
    for (const pipe of new Set([stream.stdin, stream.stdout, stream.stderr])) pipe.on("error", fail);
    stream.stdout.resume();
    stream.stderr.on("data", (chunk: Buffer | string) => {
      stderr = `${stderr}${chunk.toString()}`.slice(-UPLOAD_STDERR_LIMIT);
    });
    subscription = stream.onClose((code) => {
      if (settled) return;
      if (code !== 0 || !source.readableEnded) {
        const detail = stderr.replace(/\r/g, "").trim();
        const reason = code !== 0 ? `failed with exit code ${code}` : "closed before EOF";
        fail(new Error(`${transport} upload ${reason}${detail ? `: ${detail}` : ""}`));
        return;
      }
      report(true);
      if (settled) return;
      settled = true;
      resolveCompletion();
    });
    if (!settled) {
      // 修复原因（2026-12-27）：进度可同步撤销上传，unpipe 不能移除本次 data 分发已取出的写回调；先写本块再报进度。
      source.pipe(stream.stdin);
      source.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        report(false);
      });
    }
  } catch (error) {
    fail(error);
  }
  try {
    await completion;
    signal?.throwIfAborted();
  } finally {
    signal?.removeEventListener("abort", abort);
    subscription?.dispose();
  }
}

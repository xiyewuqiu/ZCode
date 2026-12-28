import { Duplex, finished as watchStreamEnd } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { destroyStdioStream, type StdioStream } from "@zcode/server/remote/backend.js";
import { createCloseEventController, resolveRemoteExitCode } from "@zcode/server/remote/closeEvent.js";
import { quotePosixShellArg } from "@zcode/server/remote/posixShell.js";

export interface RemoteExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

// 修复原因（2026-12-29）：保留传输入口，命令参数与各后端共用同一套 POSIX 单引号转义规则。
export function quoteShellArg(value: string): string {
  return quotePosixShellArg(value);
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  const error = new Error("Source Server transport operation was canceled");
  error.name = "AbortError";
  throw error;
}

export function readLastJsonLine(value: string): Record<string, unknown> {
  // Bug 原因：部分 SSH 堡垒机把远端 stderr 合并进 stdout，并在 stdout 结束后才投递。
  // Server CLI 每次启动都会输出 Node SQLite ExperimentalWarning，旧逻辑只解析最后一个非空行，
  // 远端安装和 daemon 启动已成功时仍报 JSON 解析错误。CLI --json 结果固定是单行 JSON 对象，
  // 所以从后往前取最后一个 JSON 对象行，跳过纯文本行。
  const lines = value.split(/\r?\n/u);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]!.trim();
    if (!line.startsWith("{")) continue;
    try {
      return JSON.parse(line) as Record<string, unknown>;
    } catch {
      // 以 { 开头但不是 JSON 的纯文本行同样是噪音。
    }
  }
  throw new Error("Remote command returned no JSON result");
}

export function readUniqueVersion(value: string): string | undefined {
  const semver = "(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?)";
  const trimmed = value.trim();
  const exact = new RegExp(`^v?${semver}$`, "u").exec(trimmed)?.[1];
  if (exact) return exact;
  const versions = new Set<string>();
  const exactLine = new RegExp(`^v?${semver}$`, "u");
  for (const line of value.split(/\r?\n/u)) {
    const version = exactLine.exec(line.trim())?.[1];
    if (version) versions.add(version);
  }
  const labelled = new RegExp(
    `\\b(?:zcode|source[ -]server)\\b[^\\n]*?\\bversion\\s*[:=]?\\s*v?${semver}\\b`,
    "giu",
  );
  for (const match of value.matchAll(labelled)) {
    const version = match[1];
    if (version) versions.add(version);
  }
  return versions.size === 1 ? versions.values().next().value : undefined;
}

// 附件调用方拿到流后只等 onClose。失联时底层未必再发 exit，必须让当前代的等待者
// 收到一次失败（包括稍后才订阅的调用方），不能让迟到的成功替代撤销。
export function bindCommandLifetime(stream: StdioStream, signal: AbortSignal): StdioStream {
  if (signal.aborted) {
    destroyStdioStream(stream);
    signal.throwIfAborted();
  }
  const close = createCloseEventController();
  let subscription: { dispose(): void } | undefined;
  // 修复原因（2026-12-28）：SSH exit 和子进程 exit 都可早于 HOME 尾块。只有退出成功且
  // 两路输出正常 EOF 才能交付成功；期间断线、管道早关和迟到 exit 必须走同一个结算点。
  const outputs = new Set([stream.stdout, stream.stderr]);
  const failureCode = resolveRemoteExitCode(undefined, undefined);
  let pendingOutputs = outputs.size;
  let exited = false;
  let finished = false;
  const finish = (code: number, destroy = false) => {
    if (finished) return;
    finished = true;
    signal.removeEventListener("abort", cancel);
    subscription?.dispose();
    // destroy 可能同步重入 close；先封口再回收，最后通知等待者。
    if (destroy) destroyStdioStream(stream);
    close.fire(code);
  };
  const cancel = () => finish(failureCode, true);
  const complete = () => {
    if (exited && pendingOutputs === 0) finish(0);
  };
  signal.addEventListener("abort", cancel, { once: true });
  stream.stdin.on("error", cancel);
  for (const output of outputs) {
    // SSH 的 stdin/stdout 可为同一 Duplex，不能等本地可写端 finish。
    watchStreamEnd(output, { writable: false }, (error) => {
      if (error) return cancel();
      pendingOutputs -= 1;
      complete();
    });
  }
  subscription = stream.onClose((code) => {
    if (code !== 0) return finish(code);
    exited = true;
    complete();
  });
  if (finished) subscription.dispose();
  return {
    ...stream,
    onClose: (listener) => {
      const waiter = close.event((code) => listener(code === 0 && signal.aborted ? failureCode : code));
      // 目录解析先订阅 data；mkdir/chmod 只等退出。不能在交付前吞掉 HOME，也不能让空管道等不到 EOF。
      if (!finished) for (const output of outputs) output.resume();
      return waiter;
    },
  };
}

export { destroyStdioStream };

async function readText(stream: NodeJS.ReadableStream, onLine?: (line: string) => void): Promise<string> {
  const chunks: Buffer[] = [];
  const decoder = new StringDecoder("utf8");
  let pending = "";
  for await (const chunk of stream as AsyncIterable<Buffer | Uint8Array | string>) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    chunks.push(buffer);
    if (onLine) {
      pending += decoder.write(buffer);
      let newline: number;
      while ((newline = pending.indexOf("\n")) >= 0) {
        onLine(pending.slice(0, newline).replace(/\r$/u, ""));
        pending = pending.slice(newline + 1);
      }
    }
  }
  if (onLine && (pending += decoder.end())) onLine(pending);
  return Buffer.concat(chunks).toString("utf8");
}

export async function collectCommand(
  stream: StdioStream,
  onStdoutLine?: (line: string) => void,
  signal?: AbortSignal,
): Promise<RemoteExecResult> {
  // 修复原因（2026-12-27）：Promise.withResolvers 需要 ES2024 lib；用标准 Promise 捕获器
  // 保持退出/失败竞速，不扩大 server tsconfig 的运行库目标。
  let resolveExit!: (code: number) => void;
  const exit = new Promise<number>((resolve) => { resolveExit = resolve; });
  let rejectFailure!: (error: unknown) => void;
  const failure = new Promise<never>((_, reject) => { rejectFailure = reject; });
  const abort = () => rejectFailure(signal?.reason ?? new Error("Source Server command canceled"));
  let subscription: { dispose(): void } | undefined;
  let settled = false;
  try {
    throwIfAborted(signal);
    // SSH exit 可能比 stdout 早到：成功需等三者，取消/读失败则不能继续挂着退出监听。
    subscription = stream.onClose(resolveExit);
    throwIfAborted(signal);
    signal?.addEventListener("abort", abort, { once: true });
    stream.stdin.once("error", rejectFailure);
    const collected = Promise.all([
      readText(stream.stdout, onStdoutLine && ((line) => {
        if (!settled && !signal?.aborted) onStdoutLine(line);
      })),
      readText(stream.stderr),
      exit,
    ]);
    const [stdout, stderr, exitCode] = await Promise.race([collected, failure]);
    throwIfAborted(signal);
    return { stdout, stderr, exitCode };
  } catch (error) {
    destroyStdioStream(stream);
    throw error;
  } finally {
    settled = true;
    signal?.removeEventListener("abort", abort);
    stream.stdin.removeListener("error", rejectFailure);
    subscription?.dispose();
  }
}

export function duplexFromStdio(stream: StdioStream): Duplex {
  const input = stream.stdin;
  const output = stream.stdout;
  let closeSubscription: { dispose(): void } | undefined;
  const duplex = new Duplex({
    // proxy 退出后不允许保留可写半边；否则 ws 等不到 close，Manager 不会开始恢复。
    allowHalfOpen: false,
    read() {
      output.resume();
    },
    write(chunk, encoding, callback) {
      // 写回调由底层流结算，失联时无需继续等待永远不会出现的 drain。
      input.write(chunk, encoding, callback);
    },
    final(callback) {
      input.end(callback);
    },
    destroy(error, callback) {
      closeSubscription?.dispose();
      output.removeListener("data", receive);
      output.removeListener("end", end);
      output.removeListener("close", end);
      // 错误只由外层 Duplex 上报，不能再向各子流注入一次相同的 error。
      destroyStdioStream(stream);
      callback(error);
    },
  });
  let ended = false;
  const end = () => {
    if (ended || duplex.destroyed) return;
    ended = true;
    duplex.push(null);
  };
  const receive = (chunk: Buffer | string) => {
    if (!ended && !duplex.destroyed && !duplex.push(chunk)) output.pause();
  };
  // proxy 可以在开流 Promise 交接前退出。调用方会拒绝已销毁的流，此处先接住早到 error。
  duplex.once("error", () => {});
  output.pause();
  output.on("data", receive);
  output.once("end", end);
  output.once("close", end);
  output.once("error", (error) => duplex.destroy(error));
  input.once("error", (error) => duplex.destroy(error));
  // WSL/Docker 的诊断输出走独立管道；不消费会让代理阻塞，且不能混入 HTTP/WS 字节流。
  stream.stderr.once("error", (error) => duplex.destroy(error));
  stream.stderr.resume();
  closeSubscription = stream.onClose((code) => {
    if (code !== 0) duplex.destroy(new Error(`proxy-stdio exited with code ${code}`));
    else end();
  });
  if (duplex.destroyed) closeSubscription.dispose();
  return duplex;
}

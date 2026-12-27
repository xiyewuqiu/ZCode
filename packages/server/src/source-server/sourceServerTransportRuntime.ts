import { Duplex } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { isPublicZCodeErrorCode, type PublicZCodeErrorCode } from "@zcode/shared";
import type { StdioStream } from "@zcode/server/remote/backend.js";

export interface RemoteExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export function quoteShellArg(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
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

export function readStructuredCommandError(value: string): string | null {
  try {
    const response = readLastJsonLine(value);
    return typeof response.error === "string" && response.error.trim()
      ? response.error.trim()
      : null;
  } catch {
    return null;
  }
}

/** 读取 Server CLI --json 失败结果里的公开错误码；没有或不是公开码时返回 null。 */
export function readStructuredCommandCode(value: string): PublicZCodeErrorCode | null {
  try {
    const code = readLastJsonLine(value).code;
    return isPublicZCodeErrorCode(code) ? code : null;
  } catch {
    return null;
  }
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

function waitForClose(stream: StdioStream): Promise<number> {
  return new Promise((resolve) => {
    const subscription = stream.onClose((code) => {
      subscription.dispose();
      resolve(code);
    });
  });
}

/**
 * 收口一个 backend exec 返回的整组 stdio。不能只销毁 stdout：WSL/Docker 的 proxy
 * 可能仍卡在 stdin 或 stderr，旧代因此继续占着进程与管道。
 */
export function destroyStdioStream(stream: StdioStream): void {
  for (const candidate of [stream.stdin, stream.stdout, stream.stderr]) {
    const destroyable = candidate as NodeJS.ReadableStream & NodeJS.WritableStream & {
      destroy?: () => void;
    };
    try {
      destroyable.destroy?.();
    } catch {
      // 释放路径必须继续尝试其余管道；底层 close/error 仍由原 owner 记录。
    }
  }
}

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
  const abort = () => {
    const error = new Error("Source Server transport operation was canceled");
    error.name = "AbortError";
    return error;
  };
  if (signal?.aborted) {
    destroyStdioStream(stream);
    throw abort();
  }
  let rejectAbort!: (error: Error) => void;
  const aborted = signal
    ? new Promise<never>((_, reject) => {
        rejectAbort = (error) => reject(error);
      })
    : undefined;
  const destroyOnAbort = () => {
    destroyStdioStream(stream);
    rejectAbort?.(abort());
  };
  signal?.addEventListener("abort", destroyOnAbort, { once: true });
  try {
    const collected = Promise.all([
      readText(stream.stdout, onStdoutLine),
      readText(stream.stderr),
      waitForClose(stream),
    ]).then(([stdout, stderr, exitCode]) => ({ exitCode, stdout, stderr }));
    return await (aborted ? Promise.race([collected, aborted]) : collected);
  } finally {
    signal?.removeEventListener("abort", destroyOnAbort);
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
  output.pause();
  output.on("data", (chunk) => {
    if (!ended && !duplex.destroyed && !duplex.push(chunk)) output.pause();
  });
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
  return duplex;
}

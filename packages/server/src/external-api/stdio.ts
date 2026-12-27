import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import type { Readable, Writable } from "node:stream";
import {
  EXTERNAL_API_ERROR_CODES,
  ZCODE_VERSION,
  type ExternalApiError,
} from "@zcode/shared";
import {
  createExternalApiError,
  createExternalApiErrorResponse,
  dispatchExternalApiRequest,
  establishExternalApiConnection,
} from "./dispatcher.js";
import { bindExternalApiConnectionLifetime } from "./connections.js";
import type { ExternalApiConnection, ExternalApiHandlers } from "./types.js";

export const EXTERNAL_API_STDIO_MAX_LINE_BYTES = 1024 * 1024;

export interface CreateExternalApiStdioServerOptions {
  input: Readable;
  output: Writable;
  handlers: ExternalApiHandlers;
  serverVersion?: string;
  connectionId?: string;
  minProtocolVersion?: number;
  maxProtocolVersion?: number;
  supportedCapabilities?: readonly string[];
  maxLineBytes?: number;
  now?: () => number;
  /** 协议或输出致命错误也必须通知入口，不能等仍然打开的 stdin 自行结束。 */
  onFatalError?: () => void;
}

export interface ExternalApiStdioServer {
  readonly closed: Promise<void>;
  getConnection(): ExternalApiConnection | undefined;
  dispose(): void;
}

/** 独立 NDJSON 入口；握手和业务分派与 HTTP 共用，协议帧共用一条串行写队列。 */
export function createExternalApiStdioServer(
  options: CreateExternalApiStdioServerOptions,
): ExternalApiStdioServer {
  const { input, output, handlers } = options;
  const decoder = new StringDecoder("utf8");
  const maxLineBytes = options.maxLineBytes ?? EXTERNAL_API_STDIO_MAX_LINE_BYTES;
  // 修复原因（2026-12-27）：无效行上限会破坏 NDJSON 边界判定；入口必须拒绝非正安全整数配置。
  if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes <= 0) {
    throw new RangeError("Invalid external API stdio max line bytes");
  }
  const serverVersion = options.serverVersion ?? ZCODE_VERSION;
  // 管道只握手一次。重新赋值不仅会抛错，也会令旧订阅逃逸连接级取消。
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let connection: ExternalApiConnection | undefined;
  let lineBuffer = "";
  let accepting = true;
  let queue = Promise.resolve();
  let writeChain = Promise.resolve();
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => { resolveClosed = resolve; });

  function stop(endOutput: boolean, fatal = false): void {
    if (signal.aborted) return;
    accepting = false;
    connection = undefined;
    lineBuffer = "";
    lifetime.abort();
    input.off("data", onData);
    input.off("end", onInputEnd);
    input.off("close", onInputEnd);
    input.off("error", onInputError);
    output.off("error", onOutputFailure);
    output.off("close", onOutputFailure);
    output.off("finish", onOutputFailure);
    if (endOutput && !output.destroyed && !output.writableEnded) output.end();
    resolveClosed();
    if (fatal) options.onFatalError?.();
  }

  function onInputEnd(): void {
    // 队列头可能正在等 Host ACK 或 stdout drain，不能等队列结束才取消它自己。
    stop(true);
  }
  function onInputError(): void {
    stop(true, true);
  }
  function onOutputFailure(): void {
    stop(false, true);
  }

  function writeLine(message: unknown): Promise<void> {
    const line = JSON.stringify(message) + "\n";
    const task = writeChain.then(() => {
      if (signal.aborted) return;
      if (output.destroyed || output.writableEnded) return onOutputFailure();
      if (output.write(line) || signal.aborted) return;
      return new Promise<void>((resolve) => {
        const done = () => {
          output.off("drain", done);
          signal.removeEventListener("abort", done);
          resolve();
        };
        output.once("drain", done);
        signal.addEventListener("abort", done, { once: true });
      });
    });
    // 同步 write 抛错与异步 EPIPE 走同一关闭路径，绝不向坏管道再写错误帧。
    writeChain = task.catch(onOutputFailure);
    return writeChain;
  }

  async function failAndStop(error: ExternalApiError): Promise<void> {
    accepting = false;
    await writeLine(createExternalApiErrorResponse(error));
    stop(true, true);
  }

  async function processLine(line: string): Promise<void> {
    // 握手失败或 dispose 后，同一数据块已排队的行也不能再调用服务。
    if (signal.aborted) return;
    if (!line.trim()) {
      // 修复原因（2026-12-27）：空行也是首帧边界的一部分，跳过它会让非 hello 数据绕过握手门禁。
      if (!connection) {
        return failAndStop(createExternalApiError(
          EXTERNAL_API_ERROR_CODES.invalidRequest,
          "First line must be a valid external-hello JSON message",
        ));
      }
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(line) as unknown;
    } catch {
      const error = createExternalApiError(
        EXTERNAL_API_ERROR_CODES.invalidRequest,
        connection ? "Request line is not valid JSON" : "First line must be a valid external-hello JSON message",
      );
      if (!connection) return failAndStop(error);
      return writeLine(createExternalApiErrorResponse(error));
    }
    if (!connection) {
      const established = establishExternalApiConnection(raw, {
        serverVersion,
        handlers,
        connectionId: options.connectionId ?? `ext_${randomUUID()}`,
        ...(options.minProtocolVersion !== undefined ? { minProtocolVersion: options.minProtocolVersion } : {}),
        ...(options.maxProtocolVersion !== undefined ? { maxProtocolVersion: options.maxProtocolVersion } : {}),
        ...(options.supportedCapabilities !== undefined ? { supportedCapabilities: options.supportedCapabilities } : {}),
        ...(options.now !== undefined ? { now: options.now } : {}),
      });
      if (!established.ok) return failAndStop(established.error);
      // 不能传观察者的组合 signal：读完一次快照就会 abort，导致同一握手提前丢写权。
      connection = bindExternalApiConnectionLifetime(established.connection, signal);
      return writeLine(established.ack);
    }

    // 每个请求单独的写回屏障；共享连接不能用上一次订阅的 ready 提前放行本次推送。
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => { markReady = resolve; });
    try {
      const response = await dispatchExternalApiRequest(connection, raw, handlers, {
        eventSink: { ownerId: `stdio:${connection.connectionId}`, signal, ready, emit: writeLine },
      });
      if (!signal.aborted) await writeLine(response);
    } finally {
      markReady();
    }
  }

  function tooLarge(): void {
    accepting = false;
    lineBuffer = "";
    queue = queue.then(() => failAndStop(createExternalApiError(
      EXTERNAL_API_ERROR_CODES.payloadTooLarge,
      `Request line exceeds ${maxLineBytes} bytes`,
      { limitBytes: maxLineBytes },
    )));
  }

  function onData(chunk: Buffer | string): void {
    if (!accepting) return;
    lineBuffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    while (true) {
      const newlineIndex = lineBuffer.indexOf("\n");
      if (newlineIndex === -1) break;
      const line = lineBuffer.slice(0, newlineIndex);
      lineBuffer = lineBuffer.slice(newlineIndex + 1);
      if (Buffer.byteLength(line, "utf8") > maxLineBytes) return tooLarge();
      queue = queue.then(() => processLine(line)).catch(() => failAndStop(
        createExternalApiError(EXTERNAL_API_ERROR_CODES.internalError, "External API internal error"),
      ));
    }
    if (Buffer.byteLength(lineBuffer, "utf8") > maxLineBytes) tooLarge();
  }

  input.on("end", onInputEnd);
  input.on("close", onInputEnd);
  input.on("error", onInputError);
  output.on("error", onOutputFailure);
  output.on("close", onOutputFailure);
  output.on("finish", onOutputFailure);
  input.on("data", onData);
  if (output.destroyed || output.writableEnded) onOutputFailure();
  else if (input.destroyed || input.readableEnded) onInputEnd();

  return { closed, getConnection: () => connection, dispose: () => stop(false) };
}

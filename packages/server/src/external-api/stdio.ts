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
import type {
  ExternalApiConnection,
  ExternalApiEventSink,
  ExternalApiHandlers,
} from "./types.js";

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
}

export interface ExternalApiStdioServer {
  readonly closed: Promise<void>;
  getConnection(): ExternalApiConnection | undefined;
  dispose(): void;
}

/**
 * 独立外部 API stdio transport（NDJSON）。
 * - 首条消息必须是 external-hello；成功后才接受 external-request；
 * - 与 HTTP transport 复用同一 establish/dispatch/handlers，不解析业务参数；
 * - stdout 只写协议帧；入口负责把日志重定向到 stderr。
 */
export function createExternalApiStdioServer(
  options: CreateExternalApiStdioServerOptions,
): ExternalApiStdioServer {
  const { input, output, handlers } = options;
  const decoder = new StringDecoder("utf8");
  const maxLineBytes = options.maxLineBytes ?? EXTERNAL_API_STDIO_MAX_LINE_BYTES;
  const serverVersion = options.serverVersion ?? ZCODE_VERSION;

  let phase: "awaiting-hello" | "connected" = "awaiting-hello";
  let connection: ExternalApiConnection | undefined;
  let lineBuffer = "";
  let accepting = true;
  let stopped = false;
  let outputEnded = false;
  let queue: Promise<void> = Promise.resolve();
  /** 所有协议帧（响应 + 订阅推送）串行写回，避免并发写坏 NDJSON。 */
  let writeChain: Promise<void> = Promise.resolve();
  let subscriptionAbort: AbortController | undefined;
  let eventSink: ExternalApiEventSink | undefined;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const writeLine = (message: unknown): Promise<void> => {
    const line = JSON.stringify(message) + "\n";
    const task = writeChain.then(() => {
      if (stopped || outputEnded || output.destroyed || output.writableEnded) return;
      if (output.write(line)) return;
      return new Promise<void>((resolve) => {
        const onDrain = () => {
          output.off("close", onClose);
          resolve();
        };
        const onClose = () => {
          output.off("drain", onDrain);
          resolve();
        };
        output.once("drain", onDrain);
        output.once("close", onClose);
      });
    });
    writeChain = task.catch(() => undefined);
    return task;
  };

  const stop = (endOutput: boolean): void => {
    if (stopped) return;
    stopped = true;
    // 先 abort 订阅作用域：管理器静默清理轮询，不尝试往已关闭的 stdout 写引用帧。
    subscriptionAbort?.abort();
    subscriptionAbort = undefined;
    eventSink = undefined;
    accepting = false;
    input.off("data", onData);
    input.off("end", onInputEnd);
    input.off("close", onInputEnd);
    input.off("error", onInputError);
    if (endOutput && !outputEnded) {
      outputEnded = true;
      output.end();
    }
    resolveClosed();
  };

  const failAndStop = async (error: ExternalApiError): Promise<void> => {
    await writeLine(createExternalApiErrorResponse(error));
    stop(true);
  };

  const processLine = async (line: string): Promise<void> => {
    const trimmed = line.trim();
    if (!trimmed) return;

    if (phase === "awaiting-hello") {
      let raw: unknown;
      try {
        raw = JSON.parse(trimmed) as unknown;
      } catch {
        await failAndStop(
          createExternalApiError(
            EXTERNAL_API_ERROR_CODES.invalidRequest,
            "First line must be a valid external-hello JSON message",
          ),
        );
        return;
      }
      const established = establishExternalApiConnection(raw, {
        serverVersion,
        connectionId: options.connectionId ?? `ext_${randomUUID()}`,
        ...(options.minProtocolVersion !== undefined
          ? { minProtocolVersion: options.minProtocolVersion }
          : {}),
        ...(options.maxProtocolVersion !== undefined
          ? { maxProtocolVersion: options.maxProtocolVersion }
          : {}),
        ...(options.supportedCapabilities !== undefined
          ? { supportedCapabilities: options.supportedCapabilities }
          : {}),
        ...(options.now !== undefined ? { now: options.now } : {}),
      });
      if (!established.ok) {
        await failAndStop(established.error);
        return;
      }
      connection = established.connection;
      phase = "connected";
      subscriptionAbort = new AbortController();
      eventSink = {
        ownerId: `stdio:${connection.connectionId}`,
        signal: subscriptionAbort.signal,
        emit: (frame) => writeLine(frame),
      };
      await writeLine(established.ack);
      return;
    }

    if (!connection) return;
    let raw: unknown;
    try {
      raw = JSON.parse(trimmed) as unknown;
    } catch {
      await writeLine(
        createExternalApiErrorResponse(
          createExternalApiError(
            EXTERNAL_API_ERROR_CODES.invalidRequest,
            "Request line is not valid JSON",
          ),
        ),
      );
      return;
    }
    const response = await dispatchExternalApiRequest(
      connection,
      raw,
      handlers,
      eventSink !== undefined ? { eventSink } : {},
    );
    await writeLine(response);
  };

  const enqueueLine = (line: string): void => {
    if (!accepting) return;
    queue = queue
      .then(() => processLine(line))
      .catch(async () => {
        await writeLine(
          createExternalApiErrorResponse(
            createExternalApiError(
              EXTERNAL_API_ERROR_CODES.internalError,
              "External API internal error",
            ),
          ),
        );
      });
  };

  const onData = (chunk: Buffer | string): void => {
    if (!accepting) return;
    const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
    lineBuffer += text;
    while (true) {
      const newlineIndex = lineBuffer.indexOf("\n");
      if (newlineIndex === -1) break;
      const line = lineBuffer.slice(0, newlineIndex);
      lineBuffer = lineBuffer.slice(newlineIndex + 1);
      if (Buffer.byteLength(line, "utf8") > maxLineBytes) {
        accepting = false;
        lineBuffer = "";
        queue = queue.then(() =>
          failAndStop(
            createExternalApiError(
              EXTERNAL_API_ERROR_CODES.payloadTooLarge,
              `Request line exceeds ${maxLineBytes} bytes`,
              { limitBytes: maxLineBytes },
            ),
          ),
        );
        return;
      }
      enqueueLine(line);
    }
    if (accepting && Buffer.byteLength(lineBuffer, "utf8") > maxLineBytes) {
      accepting = false;
      lineBuffer = "";
      queue = queue.then(() =>
        failAndStop(
          createExternalApiError(
            EXTERNAL_API_ERROR_CODES.payloadTooLarge,
            `Request line exceeds ${maxLineBytes} bytes`,
            { limitBytes: maxLineBytes },
          ),
        ),
      );
    }
  };

  const onInputEnd = (): void => {
    if (stopped) return;
    accepting = false;
    void queue.finally(() => stop(true));
  };

  const onInputError = (): void => {
    if (stopped) return;
    accepting = false;
    void queue.finally(() => stop(true));
  };

  input.on("data", onData);
  input.on("end", onInputEnd);
  input.on("close", onInputEnd);
  input.on("error", onInputError);

  return {
    closed,
    getConnection() {
      return connection;
    },
    dispose() {
      accepting = false;
      stop(false);
    },
  };
}

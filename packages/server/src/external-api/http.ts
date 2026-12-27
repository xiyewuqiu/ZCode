import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  EXTERNAL_API_ERROR_CODES,
  EXTERNAL_API_METHODS,
  externalApiRequestMessageSchema,
  ZCODE_VERSION,
  type ExternalApiError,
  type ExternalApiErrorMessage,
} from "@zcode/shared";
import { verifyExternalApiBearerToken } from "./auth.js";
import {
  createExternalApiConnectionRegistry,
  type ExternalApiConnectionRegistry,
} from "./connections.js";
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
  ExternalApiSubscriptionFrame,
} from "./types.js";

export const EXTERNAL_API_HTTP_DEFAULT_PORT = 3031;
export const EXTERNAL_API_HTTP_EVENTS_PATH = "/v1/events";
export const EXTERNAL_API_HTTP_PORT_ENV = "ZCODE_EXTERNAL_API_PORT";
export const EXTERNAL_API_HTTP_HOST_ENV = "ZCODE_EXTERNAL_API_HOST";
export const EXTERNAL_API_CONNECTION_HEADER = "x-zcode-external-connection-id";
export const EXTERNAL_API_HTTP_DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

// 个人构建没有账号认证，外部 API 只能监听回环地址；与内部 HTTP server 同一安全边界，
// 但保持独立入口、不依赖内部 http server 模块。
const LOOPBACK_HOST_NAMES = new Set(["127.0.0.1", "::1", "localhost"]);

export function isExternalApiLoopbackHost(host: string): boolean {
  return LOOPBACK_HOST_NAMES.has(host.trim().toLowerCase());
}

export function resolveExternalApiListenHost(host: string | undefined): string {
  const listenHost = host?.trim() || "127.0.0.1";
  if (!isExternalApiLoopbackHost(listenHost)) {
    throw new Error(
      `ZCode external API only listens on loopback addresses; refusing non-loopback host: ${listenHost}`,
    );
  }
  return listenHost;
}

export function resolveExternalApiHttpPort(raw: string | undefined): number {
  const trimmed = raw?.trim();
  if (!trimmed) return EXTERNAL_API_HTTP_DEFAULT_PORT;
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`Invalid ${EXTERNAL_API_HTTP_PORT_ENV}: ${raw}`);
  }
  return port;
}

export interface CreateExternalApiHttpServerOptions {
  handlers: ExternalApiHandlers;
  authToken: string;
  host?: string;
  port?: number;
  serverVersion?: string;
  minProtocolVersion?: number;
  maxProtocolVersion?: number;
  supportedCapabilities?: readonly string[];
  connectionTtlMs?: number;
  maxBodyBytes?: number;
  now?: () => number;
  logger?: (...args: unknown[]) => void;
}

export interface ExternalApiHttpServer {
  readonly server: Server;
  readonly registry: ExternalApiConnectionRegistry;
  listen(): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
}

function responseStatusForError(error: ExternalApiError): number {
  switch (error.code) {
    case EXTERNAL_API_ERROR_CODES.unauthorized:
      return 401;
    case "fault.sessionResident.readonly":
    case EXTERNAL_API_ERROR_CODES.capabilityUnavailable:
    case EXTERNAL_API_ERROR_CODES.workspaceForbidden:
      return 403;
    case EXTERNAL_API_ERROR_CODES.methodNotFound:
      return 404;
    case EXTERNAL_API_ERROR_CODES.payloadTooLarge:
      return 413;
    case "event_gap":
    case "command_outcome_unknown":
      // 写入已尝试，不用通用 5xx 诱发中间件重放；调用方只能用原键对账。
      return 409;
    case EXTERNAL_API_ERROR_CODES.handlerFailed:
    case EXTERNAL_API_ERROR_CODES.invalidResponse:
    case EXTERNAL_API_ERROR_CODES.internalError:
      return 500;
    default:
      return 400;
  }
}

function setJsonResponse(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

type ReadJsonBodyResult =
  | { ok: true; value: unknown }
  | { ok: false; status: number; error: ExternalApiError };

async function readJsonBody(
  req: IncomingMessage,
  maxBodyBytes: number,
): Promise<ReadJsonBodyResult> {
  const declaredLength = Number(req.headers["content-length"]);
  if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
    return {
      ok: false,
      status: 413,
      error: createExternalApiError(
        EXTERNAL_API_ERROR_CODES.payloadTooLarge,
        `Request body exceeds ${maxBodyBytes} bytes`,
        { limitBytes: maxBodyBytes },
      ),
    };
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    totalBytes += buffer.byteLength;
    if (totalBytes > maxBodyBytes) {
      tooLarge = true;
      chunks.length = 0;
      continue;
    }
    if (!tooLarge) chunks.push(buffer);
  }
  if (tooLarge) {
    return {
      ok: false,
      status: 413,
      error: createExternalApiError(
        EXTERNAL_API_ERROR_CODES.payloadTooLarge,
        `Request body exceeds ${maxBodyBytes} bytes`,
        { limitBytes: maxBodyBytes },
      ),
    };
  }
  const rawText = Buffer.concat(chunks).toString("utf8").trim();
  if (!rawText) {
    return {
      ok: false,
      status: 400,
      error: createExternalApiError(
        EXTERNAL_API_ERROR_CODES.invalidRequest,
        "Request body must be a JSON object",
      ),
    };
  }
  try {
    return { ok: true, value: JSON.parse(rawText) as unknown };
  } catch {
    return {
      ok: false,
      status: 400,
      error: createExternalApiError(
        EXTERNAL_API_ERROR_CODES.invalidRequest,
        "Request body is not valid JSON",
      ),
    };
  }
}

function readConnectionHeader(req: IncomingMessage): string | undefined {
  const raw = req.headers[EXTERNAL_API_CONNECTION_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** SSE 写回遇到背压时等待 drain/close；不积攒无限待写队列。 */
function waitDrainOrClose(res: ServerResponse): Promise<void> {
  if (res.destroyed || res.writableEnded) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      res.off("drain", done);
      res.off("close", done);
      resolve();
    };
    res.once("drain", done);
    res.once("close", done);
  });
}

/** 订阅帧先于 SSE 响应初始化时的有界暂存上限（正常时序下用不到，防异常竞态）。 */
const EXTERNAL_API_SSE_MAX_PENDING_FRAMES = 16;

/**
 * 独立外部 HTTP 入口（node:http，不挂载 Web/内部 RPC/静态资源）。
 * 与 stdio transport 复用同一 dispatcher/handlers/握手协商；这里只做鉴权、连接头、帧读写。
 */
export function createExternalApiHttpServer(
  options: CreateExternalApiHttpServerOptions,
): ExternalApiHttpServer {
  const listenHost = resolveExternalApiListenHost(options.host);
  const listenPort = options.port ?? EXTERNAL_API_HTTP_DEFAULT_PORT;
  if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65_535) {
    throw new Error(`Invalid external API HTTP port: ${options.port}`);
  }
  if (!options.authToken.trim()) {
    throw new Error("External API HTTP server requires a non-empty auth token");
  }
  const serverVersion = options.serverVersion ?? ZCODE_VERSION;
  const maxBodyBytes = options.maxBodyBytes ?? EXTERNAL_API_HTTP_DEFAULT_MAX_BODY_BYTES;
  // 修复原因（2026-12-27）：NaN 或非正 body 上限会让读取边界失效或把所有请求误判超限，必须启动时拒绝。
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new RangeError("Invalid external API HTTP body limit");
  }
  const registry = createExternalApiConnectionRegistry({
    ...(options.connectionTtlMs !== undefined ? { ttlMs: options.connectionTtlMs } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  const log = options.logger ?? (() => undefined);

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!verifyExternalApiBearerToken(req.headers.authorization, options.authToken)) {
      setJsonResponse(
        res,
        401,
        createExternalApiErrorResponse(
          createExternalApiError(
            EXTERNAL_API_ERROR_CODES.unauthorized,
            "Missing or invalid external API bearer token",
          ),
        ),
        { "www-authenticate": "Bearer" },
      );
      return;
    }

    const method = req.method ?? "GET";
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (
      method !== "POST" ||
      (pathname !== "/v1/hello" &&
        pathname !== "/v1/rpc" &&
        pathname !== EXTERNAL_API_HTTP_EVENTS_PATH)
    ) {
      setJsonResponse(
        res,
        404,
        createExternalApiErrorResponse(
          createExternalApiError(
            EXTERNAL_API_ERROR_CODES.methodNotFound,
            `Unknown external API route: ${method} ${pathname}`,
          ),
        ),
      );
      return;
    }

    const body = await readJsonBody(req, maxBodyBytes);
    // 读取 body 跨过关闭边界后不能再登记握手或调用业务 handler。
    if (closing || res.destroyed || res.writableEnded) return;
    if (!body.ok) {
      setJsonResponse(
        res,
        body.status,
        createExternalApiErrorResponse(body.error),
        body.status === 413 ? { connection: "close" } : {},
      );
      return;
    }

    if (pathname === "/v1/hello") {
      const established = establishExternalApiConnection(body.value, {
        serverVersion,
        handlers: options.handlers,
        ...(options.now !== undefined ? { now: options.now } : {}),
        ...(options.minProtocolVersion !== undefined
          ? { minProtocolVersion: options.minProtocolVersion }
          : {}),
        ...(options.maxProtocolVersion !== undefined
          ? { maxProtocolVersion: options.maxProtocolVersion }
          : {}),
        ...(options.supportedCapabilities !== undefined
          ? { supportedCapabilities: options.supportedCapabilities }
          : {}),
      });
      if (!established.ok) {
        setJsonResponse(res, responseStatusForError(established.error), createExternalApiErrorResponse(established.error));
        return;
      }
      registry.register(established.connection);
      setJsonResponse(res, 200, established.ack);
      return;
    }

    const resolveConnection = (): { connection: ExternalApiConnection; signal: AbortSignal } | undefined => {
      const connectionId = readConnectionHeader(req);
      if (!connectionId) {
        setJsonResponse(
          res,
          400,
          createExternalApiErrorResponse(
            createExternalApiError(
              EXTERNAL_API_ERROR_CODES.connectionNotFound,
              `Missing ${EXTERNAL_API_CONNECTION_HEADER} header`,
            ),
          ),
        );
        return undefined;
      }
      const found = registry.get(connectionId);
      if (found.expired) {
        setJsonResponse(
          res,
          400,
          createExternalApiErrorResponse(
            createExternalApiError(
              EXTERNAL_API_ERROR_CODES.connectionExpired,
              "External API connection has expired; handshake again",
              { connectionId },
            ),
          ),
        );
        return undefined;
      }
      if (!found.connection || !found.signal) {
        setJsonResponse(
          res,
          400,
          createExternalApiErrorResponse(
            createExternalApiError(
              EXTERNAL_API_ERROR_CODES.connectionNotFound,
              "External API connection not found; handshake first",
              { connectionId },
            ),
          ),
        );
        return undefined;
      }
      return { connection: found.connection, signal: found.signal };
    };

    const binding = resolveConnection();
    if (!binding || res.destroyed || res.writableEnded) return;
    const { connection } = binding;
    const stream = new AbortController();
    const signal = AbortSignal.any([binding.signal, stream.signal]);
    // 绝对 TTL、删除凭据与客户端消失都中断同一请求；只释放观察者，不中断已受理的会话命令。
    const expire = () => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent || closing) {
        res.end();
        return;
      }
      // 超时发生在 Host 挂接时还没有 SSE 头，直接 end() 会制造空的 HTTP 200。
      const request = externalApiRequestMessageSchema.safeParse(body.value);
      const error = createExternalApiError(EXTERNAL_API_ERROR_CODES.connectionExpired,
        "External API connection has expired; handshake again", { connectionId: connection.connectionId });
      setJsonResponse(res, responseStatusForError(error), createExternalApiErrorResponse(
        error, request.success ? request.data.id : undefined,
      ));
    };
    binding.signal.addEventListener("abort", expire, { once: true });
    res.once("close", () => {
      binding.signal.removeEventListener("abort", expire);
      stream.abort();
    });

    if (pathname === EXTERNAL_API_HTTP_EVENTS_PATH) {
      // 修复原因（2026-12-27）：SSE 不能用手写 method 检查替代 shared 的信封解析；坏信封由 dispatcher 统一报错。
      const candidate = externalApiRequestMessageSchema.safeParse(body.value);
      if (candidate.success && candidate.data.method !== EXTERNAL_API_METHODS.eventsSubscribe) {
        setJsonResponse(
          res,
          400,
          createExternalApiErrorResponse(
            createExternalApiError(
              EXTERNAL_API_ERROR_CODES.invalidRequest,
              `POST ${EXTERNAL_API_HTTP_EVENTS_PATH} requires an external-request with method ${EXTERNAL_API_METHODS.eventsSubscribe}`,
              { method: EXTERNAL_API_METHODS.eventsSubscribe },
            ),
            candidate.data.id,
          ),
        );
        return;
      }

      // 一次 SSE 流 = 一个订阅推送作用域；流关闭/连接断开时 abort 清理该作用域。
      let markReady!: () => void;
      const ready = new Promise<void>((resolve) => { markReady = resolve; });
      const ownerId = `http-sse:${connection.connectionId}:${randomUUID()}`;
      let streamOpen = false;
      let streamClosed = false;
      let pendingFrames: ExternalApiSubscriptionFrame[] = [];
      let writeChain: Promise<void> = Promise.resolve();

      const enqueueWrite = (task: () => Promise<void> | void): Promise<void> => {
        const next = writeChain.then(task);
        writeChain = next.catch(() => undefined);
        return next;
      };
      const endStream = (): void => {
        if (streamClosed) return;
        streamClosed = true;
        pendingFrames = [];
        if (!res.destroyed && !res.writableEnded) res.end();
      };
      const abortStream = (): void => {
        if (streamClosed) return;
        streamClosed = true;
        pendingFrames = [];
        stream.abort();
        markReady();
      };
      const onResponseClose = (): void => abortStream();
      res.on("close", onResponseClose);

      const writeSseFrame = async (frame: ExternalApiSubscriptionFrame): Promise<void> => {
        if (streamClosed || res.destroyed || res.writableEnded) return;
        const chunk = `event: ${frame.type}
data: ${JSON.stringify(frame)}

`;
        if (!res.write(chunk)) await waitDrainOrClose(res);
        if (frame.type === "external-subscription-closed") {
          // 订阅已自行清理；关闭帧写完后流水线自然结束，避免连接悬挂。
          endStream();
        }
      };
      const eventSink: ExternalApiEventSink = {
        ownerId,
        signal,
        ready,
        close: endStream,
        emit(frame) {
          return enqueueWrite(async () => {
            if (streamClosed) return;
            if (!streamOpen) {
              if (pendingFrames.length >= EXTERNAL_API_SSE_MAX_PENDING_FRAMES) {
                // 极端背压：响应头尚未写出就塞满暂存，直接中止流与订阅，不扩张队列。
                abortStream();
                res.destroy();
                return;
              }
              pendingFrames.push(frame);
              return;
            }
            await writeSseFrame(frame);
          });
        },
      };

      const response = await dispatchExternalApiRequest(
        connection,
        body.value,
        options.handlers,
        { eventSink },
      );
      if (response.type === "external-error") {
        res.off("close", onResponseClose);
        // 客户端在订阅创建期间已断开：清理已完成，不再往已关闭响应写错误体。
        if (streamClosed || res.destroyed || res.writableEnded) return;
        abortStream();
        setJsonResponse(res, responseStatusForError(response.error), response);
        return;
      }

      await enqueueWrite(async () => {
        if (streamClosed || signal.aborted || res.destroyed || res.writableEnded) return;
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-store",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        streamOpen = true;
        const initial = `event: ${response.type}
data: ${JSON.stringify(response)}

`;
        if (!res.write(initial)) await waitDrainOrClose(res);
        const queued = pendingFrames.splice(0);
        for (const frame of queued) {
          if (streamClosed) return;
          await writeSseFrame(frame);
        }
      }).finally(markReady);
      return;
    }

    const response = await dispatchExternalApiRequest(
      connection,
      body.value,
      options.handlers,
      { signal },
    );
    if (signal.aborted || res.destroyed || res.writableEnded) return;
    if (response.type === "external-response") {
      setJsonResponse(res, 200, response);
      return;
    }
    setJsonResponse(res, responseStatusForError(response.error), response);
  };

  const server = createServer((req, res) => {
    // 写回故障同样结束当前作用域；不能让未处理的流错误打掉其他连接。
    res.once("error", () => res.destroy());
    handle(req, res).catch((error: unknown) => {
      if (closing || res.destroyed || res.writableEnded) return;
      log("external-api HTTP request failed", error);
      if (res.headersSent) {
        res.end();
        return;
      }
      const errorResponse: ExternalApiErrorMessage = createExternalApiErrorResponse(
        createExternalApiError(
          EXTERNAL_API_ERROR_CODES.internalError,
          "External API internal error",
        ),
      );
      setJsonResponse(res, 500, errorResponse);
    });
  });

  let starting: Promise<{ host: string; port: number }> | undefined;
  let closing: Promise<void> | undefined;
  return {
    server,
    registry,
    listen() {
      if (closing) return Promise.reject(new Error("External API HTTP server is closed"));
      if (starting) return starting;
      starting = new Promise<{ host: string; port: number }>((resolvePort, reject) => {
        const onError = (error: Error) => {
          server.off("listening", onListening);
          starting = undefined;
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          const address = server.address();
          const port = typeof address === "object" && address ? address.port : listenPort;
          resolvePort({ host: listenHost, port });
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(listenPort, listenHost);
      });
      return starting;
    },
    close() {
      if (closing) return closing;
      // listen(host) 在名称解析期间 listening 仍是 false，提前返回会遗留一个活端口。
      // 先固定关闭 Promise，避免 abort 回调重入时重复关闭。
      closing = (async () => {
        await starting?.catch(() => undefined); // 启动失败已由 listen 的调用者接收。
        if (!server.listening) return;
        await new Promise<void>((resolveClose, rejectClose) => {
          server.close((error) => {
            if (error) rejectClose(error);
            else resolveClose();
          });
          server.closeAllConnections();
        });
      })();
      registry.dispose();
      return closing;
    },
  };
}

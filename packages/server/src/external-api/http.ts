import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  EXTERNAL_API_ERROR_CODES,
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
import type { ExternalApiHandlers } from "./types.js";

export const EXTERNAL_API_HTTP_DEFAULT_PORT = 3031;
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
    case EXTERNAL_API_ERROR_CODES.capabilityUnavailable:
    case EXTERNAL_API_ERROR_CODES.workspaceForbidden:
      return 403;
    case EXTERNAL_API_ERROR_CODES.methodNotFound:
      return 404;
    case EXTERNAL_API_ERROR_CODES.payloadTooLarge:
      return 413;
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
    if (method !== "POST" || (pathname !== "/v1/hello" && pathname !== "/v1/rpc")) {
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
      return;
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
      return;
    }
    if (!found.connection) {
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
      return;
    }

    const response = await dispatchExternalApiRequest(
      found.connection,
      body.value,
      options.handlers,
    );
    if (response.type === "external-response") {
      setJsonResponse(res, 200, response);
      return;
    }
    setJsonResponse(res, responseStatusForError(response.error), response);
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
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

  let closing: Promise<void> | undefined;
  return {
    server,
    registry,
    listen() {
      return new Promise((resolvePort, reject) => {
        const onError = (error: Error) => {
          server.off("listening", onListening);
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
    },
    close() {
      if (closing) return closing;
      registry.dispose();
      closing = new Promise<void>((resolveClose, rejectClose) => {
        if (!server.listening) {
          resolveClose();
          return;
        }
        server.close((error) => {
          if (error) rejectClose(error);
          else resolveClose();
        });
        server.closeAllConnections?.();
      });
      return closing;
    },
  };
}

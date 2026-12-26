import { randomUUID } from "node:crypto";
import {
  EXTERNAL_API_ERROR_CODES,
  externalApiHelloMessageSchema,
  externalApiRequestMessageSchema,
  externalApiZodIssues,
  negotiateExternalApiHello,
  type ExternalApiError,
  type ExternalApiErrorMessage,
  type ExternalApiHelloAckMessage,
  type ExternalApiRequestId,
  type ExternalApiResponseMessage,
} from "@zcode/shared";
import { ExternalApiRequestError } from "./errors.js";
import type {
  ExternalApiConnection,
  ExternalApiEventSink,
  ExternalApiHandlers,
} from "./types.js";

export interface EstablishExternalApiConnectionOptions {
  serverVersion: string;
  connectionId?: string;
  minProtocolVersion?: number;
  maxProtocolVersion?: number;
  supportedCapabilities?: readonly string[];
  now?: () => number;
}

export type EstablishExternalApiConnectionResult =
  | {
      ok: true;
      connection: ExternalApiConnection;
      ack: ExternalApiHelloAckMessage;
    }
  | { ok: false; error: ExternalApiError };

export function createExternalApiError(
  code: string,
  message: string,
  details?: Record<string, unknown>,
): ExternalApiError {
  return details === undefined ? { code, message } : { code, message, details };
}

export function createExternalApiErrorResponse(
  error: ExternalApiError,
  id?: ExternalApiRequestId,
): ExternalApiErrorMessage {
  return id === undefined
    ? { type: "external-error", error }
    : { type: "external-error", id, error };
}

/** 共享握手机制：stdio 与 HTTP 都走这一个入口，避免握手规则分叉。 */
export function establishExternalApiConnection(
  rawHello: unknown,
  options: EstablishExternalApiConnectionOptions,
): EstablishExternalApiConnectionResult {
  const parsedHello = externalApiHelloMessageSchema.safeParse(rawHello);
  if (!parsedHello.success) {
    const looksLikeHello =
      typeof rawHello === "object" &&
      rawHello !== null &&
      (rawHello as { type?: unknown }).type === "external-hello";
    return {
      ok: false,
      error: createExternalApiError(
        EXTERNAL_API_ERROR_CODES.invalidRequest,
        looksLikeHello ? "Invalid external-hello message" : "Expected external-hello message first",
        { issues: externalApiZodIssues(parsedHello.error) },
      ),
    };
  }

  const connectionId = options.connectionId ?? `ext_${randomUUID()}`;
  const negotiation = negotiateExternalApiHello(parsedHello.data, {
    serverVersion: options.serverVersion,
    connectionId,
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
  if (!negotiation.ok) return negotiation;

  const { ack } = negotiation;
  const connection: ExternalApiConnection = {
    connectionId,
    clientId: parsedHello.data.clientId,
    ...(parsedHello.data.clientVersion !== undefined
      ? { clientVersion: parsedHello.data.clientVersion }
      : {}),
    protocolVersion: ack.protocolVersion,
    capabilities: ack.capabilities,
    enabledCapabilities: ack.enabledCapabilities,
    createdAt: options.now?.() ?? Date.now(),
  };
  return { ok: true, connection, ack };
}

export interface DispatchExternalApiRequestOptions {
  /** 可推送 transport 提供的事件帧出口；events/subscribe 依赖它，不复制 dispatcher。 */
  eventSink?: ExternalApiEventSink;
}

/**
 * 传输无关请求分派：参数/能力/结果校验与结构化错误只在这里实现一次。
 * 传输层只负责传入已经握手固定的 connection 与可选的推送出口。
 */
export async function dispatchExternalApiRequest(
  connection: ExternalApiConnection,
  rawRequest: unknown,
  handlers: ExternalApiHandlers,
  options: DispatchExternalApiRequestOptions = {},
): Promise<ExternalApiResponseMessage | ExternalApiErrorMessage> {
  const parsedRequest = externalApiRequestMessageSchema.safeParse(rawRequest);
  if (!parsedRequest.success) {
    return createExternalApiErrorResponse(
      createExternalApiError(
        EXTERNAL_API_ERROR_CODES.invalidRequest,
        "Invalid external-request message",
        { issues: externalApiZodIssues(parsedRequest.error) },
      ),
    );
  }

  const { id, method, params } = parsedRequest.data;
  const handler = handlers[method];
  if (!handler) {
    return createExternalApiErrorResponse(
      createExternalApiError(
        EXTERNAL_API_ERROR_CODES.methodNotFound,
        `Unknown external API method: ${method}`,
        { method },
      ),
      id,
    );
  }

  if (
    handler.requiredCapability !== undefined &&
    !connection.enabledCapabilities.includes(handler.requiredCapability)
  ) {
    return createExternalApiErrorResponse(
      createExternalApiError(
        EXTERNAL_API_ERROR_CODES.capabilityUnavailable,
        `Capability is not enabled on this connection: ${handler.requiredCapability}`,
        {
          method,
          requiredCapability: handler.requiredCapability,
          enabledCapabilities: [...connection.enabledCapabilities],
        },
      ),
      id,
    );
  }

  let parsedParams: unknown = params ?? {};
  if (handler.paramsSchema) {
    const result = handler.paramsSchema.safeParse(params ?? {});
    if (!result.success) {
      return createExternalApiErrorResponse(
        createExternalApiError(
          EXTERNAL_API_ERROR_CODES.invalidRequest,
          `Invalid params for ${method}`,
          { method, issues: externalApiZodIssues(result.error) },
        ),
        id,
      );
    }
    parsedParams = result.data;
  }

  try {
    const result = await handler.handle(parsedParams, {
      connection,
      ...(options.eventSink !== undefined ? { eventSink: options.eventSink } : {}),
    });
    if (!handler.resultSchema) {
      return { type: "external-response", id, result };
    }
    const parsedResult = handler.resultSchema.safeParse(result);
    if (!parsedResult.success) {
      return createExternalApiErrorResponse(
        createExternalApiError(
          EXTERNAL_API_ERROR_CODES.invalidResponse,
          `Handler returned an invalid result for ${method}`,
          { method, issues: externalApiZodIssues(parsedResult.error) },
        ),
        id,
      );
    }
    return { type: "external-response", id, result: parsedResult.data };
  } catch (error) {
    if (error instanceof ExternalApiRequestError) {
      return createExternalApiErrorResponse(
        createExternalApiError(error.code, error.message.slice(0, 4096), error.details),
        id,
      );
    }
    const message =
      error instanceof Error && error.message.length > 0
        ? error.message.slice(0, 2000)
        : "External API handler failed";
    return createExternalApiErrorResponse(
      createExternalApiError(EXTERNAL_API_ERROR_CODES.handlerFailed, message, { method }),
      id,
    );
  }
}

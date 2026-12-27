import { randomUUID } from "node:crypto";
import {
  EXTERNAL_API_ERROR_CODES,
  externalApiHelloAckMessageSchema,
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
import {
  EXTERNAL_API_SERVER_CAPABILITIES as caps,
  EXTERNAL_API_SERVER_METHODS as methods,
  type ExternalApiConnection,
  type ExternalApiEventSink,
  type ExternalApiHandlers,
} from "./types.js";

// 路由和能力共用白名单：不能把 handler 对象上的内部方法或原型属性当作 RPC。
const capabilityGroups = new Map<string, readonly string[]>([
  [caps.sessionsRead, [methods.sessionsList, methods.sessionsRead]],
  [caps.sessionsWrite, [methods.sessionsCreate, methods.sessionsStop, methods.sessionsCompact]],
  [caps.sessionsRename, [methods.sessionsRename]],
  [caps.sessionsResume, [methods.sessionsResume]],
  [caps.commandsRead, [methods.commandsRead]],
  [caps.queueRead, [methods.queueRead]],
  [caps.queueWrite, [methods.queueEdit, methods.queueReorder, methods.queueDelete, methods.queueSendNow, methods.queueSetAutoDrain]],
  [caps.interactionsRead, [methods.interactionsRead]],
  [caps.interactionsRespond, [methods.interactionsRespond]],
  [caps.eventsRead, [methods.eventsRead]],
  [caps.eventsSubscribe, [methods.eventsSubscribe, methods.eventsUnsubscribe]],
  [caps.inputWrite, [methods.inputSend]],
  [caps.approvalsRespond, [methods.approvalsRespond]],
]);
const methodCapabilities = new Map(
  [...capabilityGroups].flatMap(([capability, names]) => names.map((name) => [name, capability] as const)),
);

function supportedCapabilities(options: EstablishExternalApiConnectionOptions): string[] {
  const { handlers } = options;
  // shared 支持列表不是宿主接线证据，尤其不能让裸握手凭配置获得写权限。
  if (!handlers) return [];
  return [...capabilityGroups.keys()].filter((capability) => {
    if (options.supportedCapabilities && !options.supportedCapabilities.includes(capability)) return false;
    return capabilityGroups.get(capability)?.every((name) => {
      const handler = Object.hasOwn(handlers, name) ? handlers[name] : undefined;
      return typeof handler?.handle === "function" && handler.available !== false &&
        handler.requiredCapability === capability && handler.paramsSchema && handler.resultSchema;
    });
  });
}

export interface EstablishExternalApiConnectionOptions {
  handlers?: ExternalApiHandlers;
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
    supportedCapabilities: supportedCapabilities(options),
  });
  if (!negotiation.ok) return negotiation;

  const parsedAck = externalApiHelloAckMessageSchema.safeParse(negotiation.ack);
  if (!parsedAck.success) return { ok: false, error: createExternalApiError(
    EXTERNAL_API_ERROR_CODES.invalidResponse, "Invalid external API handshake result",
  ) };
  const ack = parsedAck.data;
  const connection: ExternalApiConnection = {
    connectionId,
    clientId: parsedHello.data.clientId,
    ...(parsedHello.data.clientVersion !== undefined
      ? { clientVersion: parsedHello.data.clientVersion }
      : {}),
    protocolVersion: ack.protocolVersion,
    serverVersion: ack.serverVersion,
    // 不能让可变的回执数组成为连接中途提权的写入口。
    capabilities: Object.freeze([...ack.capabilities]),
    enabledCapabilities: Object.freeze([...ack.enabledCapabilities]),
    createdAt: options.now?.() ?? Date.now(),
  };
  return { ok: true, connection: Object.freeze(connection), ack };
}

export interface DispatchExternalApiRequestOptions {
  signal?: AbortSignal;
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
  const capability = methodCapabilities.get(method);
  const handler = Object.hasOwn(handlers, method) ? handlers[method] : undefined;
  if (
    (!capability && method !== methods.serverInfo) ||
    typeof handler?.handle !== "function" ||
    handler.requiredCapability !== capability
  ) {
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
    (handler.available === false || !connection.enabledCapabilities.includes(handler.requiredCapability))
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

  let parsedParams: unknown = params === undefined ? {} : params;
  if (handler.paramsSchema) {
    const result = handler.paramsSchema.safeParse(parsedParams);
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
    const sink = options.eventSink;
    // 嵌入端也可同时提供请求和流信号；任一关闭都要覆盖挂接阶段和已注册的订阅。
    const signal = options.signal && sink?.signal && options.signal !== sink.signal
      ? AbortSignal.any([options.signal, sink.signal])
      : options.signal ?? sink?.signal;
    signal?.throwIfAborted();
    const eventSink: ExternalApiEventSink | undefined = sink && signal !== sink.signal
      ? { ownerId: sink.ownerId, signal, ready: sink.ready, emit: (frame) => sink.emit(frame), close: () => sink.close?.() }
      : sink;
    const result = await handler.handle(parsedParams, { connection, signal, eventSink });
    signal?.throwIfAborted();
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
    // 内部 RPC 异常可能携带参数、路径和诊断栈，不能拼入外部信封。
    return createExternalApiErrorResponse(
      createExternalApiError(EXTERNAL_API_ERROR_CODES.handlerFailed, "External API handler failed", { method }),
      id,
    );
  }
}

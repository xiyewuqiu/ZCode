import { randomUUID } from "node:crypto";
import {
  EXTERNAL_API_ERROR_CODES,
  EXTERNAL_API_SESSIONS_WRITE_MIN_VERSION,
  externalApiHelloAckMessageSchema,
  externalApiHelloMessageSchema,
  externalApiRequestIdSchema,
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

function groupAvailable(handlers: ExternalApiHandlers, capability: string, negotiating = false): boolean {
  return capabilityGroups.get(capability)?.every((name) => {
    const handler = Object.hasOwn(handlers, name) ? handlers[name] : undefined;
    return typeof handler?.handle === "function" && handler.available !== false &&
      handler.requiredCapability === capability && (!negotiating || Boolean(handler.paramsSchema && handler.resultSchema));
  }) === true;
}

function supportedCapabilities(options: EstablishExternalApiConnectionOptions): string[] {
  const { handlers, supportedCapabilities: allowed } = options;
  // shared 支持列表不是宿主接线证据，尤其不能让裸握手凭配置获得写权限。
  if (!handlers) return [];
  return [...capabilityGroups.keys()].filter((capability) =>
    (!allowed || allowed.includes(capability)) && groupAvailable(handlers, capability, true));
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

// shared workspace schema 会 trim identity；这里必须在 schema parse 前先拒绝被改写的原始目标。
// 修复原因（2026-12-27）：适配层若先 safeParse 再比较，会把带首尾空白的目标改投到另一条有效 route。
function hasInvalidRawWorkspaceTarget(params: unknown): boolean {
  if (typeof params !== "object" || params === null || !("workspace" in params)) return false;
  const workspace = (params as { workspace?: unknown }).workspace;
  if (typeof workspace !== "object" || workspace === null || Array.isArray(workspace)) return true;
  const target = workspace as Record<string, unknown>;
  const path = target.workspacePath;
  if (typeof path !== "string" || !path || path !== path.trim() || path.includes("\0") || path.length > 4096) {
    return true;
  }
  const identity = target.workspaceIdentity;
  if (identity !== undefined &&
      (typeof identity !== "string" || !identity || identity !== identity.trim() ||
        identity.includes("\0") || identity.length > 4096)) {
    return true;
  }
  const remoteSessionId = target.remoteSessionId;
  if (remoteSessionId !== undefined &&
      (typeof remoteSessionId !== "string" || !remoteSessionId || remoteSessionId !== remoteSessionId.trim() ||
        remoteSessionId.includes("\0") || remoteSessionId.length > 256 || identity === undefined)) {
    return true;
  }
  return false;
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
    // 修复原因（2026-12-27）：信封其他字段有误时仍须关联原请求，不能回显未经校验的任意值。
    const id = externalApiRequestIdSchema.safeParse(
      rawRequest && typeof rawRequest === "object" && "id" in rawRequest ? rawRequest.id : undefined,
    );
    return createExternalApiErrorResponse(
      createExternalApiError(
        EXTERNAL_API_ERROR_CODES.invalidRequest,
        "Invalid external-request message",
        { issues: externalApiZodIssues(parsedRequest.error) },
      ),
      id.success ? id.data : undefined,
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

  // 修复原因（2026-12-27）：握手固定的是授权上限；组内任一端口撤下后，不能只靠旧快照继续写。
  const unavailable = (requiredCapability: string): ExternalApiErrorMessage | undefined => {
    const requiresUpgrade = requiredCapability === caps.sessionsWrite &&
      connection.protocolVersion < EXTERNAL_API_SESSIONS_WRITE_MIN_VERSION;
    if (!requiresUpgrade && connection.capabilities.includes(requiredCapability) &&
        connection.enabledCapabilities.includes(requiredCapability) && groupAvailable(handlers, requiredCapability)) {
      return undefined;
    }
    return createExternalApiErrorResponse(
      createExternalApiError(
        EXTERNAL_API_ERROR_CODES.capabilityUnavailable,
        requiresUpgrade ? "sessions.write requires protocol v2; reconnect with a targeted-stop capable client"
          : `Capability is not enabled on this connection: ${requiredCapability}`,
        {
          method, requiredCapability,
          ...(requiresUpgrade ? { minProtocolVersion: EXTERNAL_API_SESSIONS_WRITE_MIN_VERSION } : {}),
          enabledCapabilities: [...connection.enabledCapabilities],
        },
      ),
      id,
    );
  };
  const denied = capability && unavailable(capability);
  if (denied) return denied;

  let parsedParams: unknown = params === undefined ? {} : params;
  if (hasInvalidRawWorkspaceTarget(parsedParams)) {
    return createExternalApiErrorResponse(
      createExternalApiError(
        EXTERNAL_API_ERROR_CODES.invalidRequest,
        `Invalid params for ${method}`,
        { method, issues: ["workspace: target values must preserve their original form"] },
      ),
      id,
    );
  }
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
  // 修复原因（2026-12-27）：首输入和有代际的续读复用另一组能力，必须在创建 Host scope 前同时校验。
  if (parsedParams && typeof parsedParams === "object") {
    if (method === methods.sessionsCreate && "firstInput" in parsedParams && parsedParams.firstInput !== undefined) {
      const missing = unavailable(caps.inputWrite);
      if (missing) return missing;
    }
    if ((method === methods.eventsRead || method === methods.eventsSubscribe) &&
        "eventEpoch" in parsedParams && parsedParams.eventEpoch !== undefined) {
      const missing = unavailable(caps.sessionsResume);
      if (missing) return missing;
    }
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

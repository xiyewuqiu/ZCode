/* eslint-disable max-lines -- 外部 API 信封、握手协商、错误与全部操作 schema 是客户端共享的单一契约来源，拆分会造成形状分叉。 */
// 稳定外部 API 契约（docs/specs/stable-external-api.md）。
// 单一事实源：第三方客户端与服务端（stdio/HTTP 双 transport）共享同一份 schema / 能力 / 协商规则。
// 注意：这里刻意不复用旧 zcode-hello 或 v4 hello/clientHello 信封，避免内部协议演进污染外部契约。
import { z } from "zod";
import { opaqueProtocolIdSchema } from "../zcode-protocol-v4/core.js";

export const EXTERNAL_API_PROTOCOL_VERSION = 2 as const;
export const EXTERNAL_API_MIN_PROTOCOL_VERSION = 1 as const;
export const EXTERNAL_API_MAX_PROTOCOL_VERSION = EXTERNAL_API_PROTOCOL_VERSION;
/** v1 的 sessions.write 包含无目标 stop；不可拆分授权，更不能把旧请求改投当前轮。 */
export const EXTERNAL_API_SESSIONS_WRITE_MIN_VERSION = 2 as const;

export const EXTERNAL_API_METHODS = {
  serverInfo: "server/info",
  sessionsList: "sessions/list",
  sessionsRead: "sessions/read",
  sessionsCreate: "sessions/create",
  sessionsStop: "sessions/stop",
  sessionsCompact: "sessions/compact",
  eventsRead: "events/read",
  eventsSubscribe: "events/subscribe",
  eventsUnsubscribe: "events/unsubscribe",
  inputSend: "input/send",
  approvalsRespond: "approvals/respond",
} as const;
export type ExternalApiMethod = (typeof EXTERNAL_API_METHODS)[keyof typeof EXTERNAL_API_METHODS];

/** 已实现并通过握手公布的能力名；未实现的域不得提前声明（见规格 §5）。 */
export const EXTERNAL_API_CAPABILITIES = {
  sessionsRead: "sessions.read",
  sessionsWrite: "sessions.write",
  eventsRead: "events.read",
  eventsSubscribe: "events.subscribe",
  inputWrite: "input.write",
  approvalsRespond: "approvals.respond",
} as const;
export type ExternalApiCapability =
  (typeof EXTERNAL_API_CAPABILITIES)[keyof typeof EXTERNAL_API_CAPABILITIES];

export const EXTERNAL_API_SUPPORTED_CAPABILITIES = [
  EXTERNAL_API_CAPABILITIES.sessionsRead,
  EXTERNAL_API_CAPABILITIES.sessionsWrite,
  EXTERNAL_API_CAPABILITIES.eventsRead,
  EXTERNAL_API_CAPABILITIES.eventsSubscribe,
  EXTERNAL_API_CAPABILITIES.inputWrite,
  EXTERNAL_API_CAPABILITIES.approvalsRespond,
] as const;

export const EXTERNAL_API_ERROR_CODES = {
  incompatibleProtocol: "incompatible_protocol",
  invalidRequest: "invalid_request",
  methodNotFound: "method_not_found",
  capabilityUnavailable: "capability_unavailable",
  unauthorized: "unauthorized",
  connectionNotFound: "connection_not_found",
  connectionExpired: "connection_expired",
  workspaceForbidden: "workspace_forbidden",
  payloadTooLarge: "payload_too_large",
  handlerFailed: "handler_failed",
  invalidResponse: "invalid_response",
  internalError: "internal_error",
} as const;
export type ExternalApiErrorCode =
  (typeof EXTERNAL_API_ERROR_CODES)[keyof typeof EXTERNAL_API_ERROR_CODES];

export const externalApiErrorSchema = z
  .object({
    code: z.string().trim().min(1).max(128),
    message: z.string().min(1).max(4096),
    details: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type ExternalApiError = z.infer<typeof externalApiErrorSchema>;

// 修复原因（2026-12-27）：trim 会把旧目标或幂等键改写成另一条有效操作。请求保留原上限，
// 响应里原本无长度上限的历史标识只校验原串，不能用新请求的限制截断旧记录。
const externalId = opaqueProtocolIdSchema.max(256);
export const externalApiRequestIdSchema = z.union([
  opaqueProtocolIdSchema.max(128),
  z.number().int(),
]);
export type ExternalApiRequestId = z.infer<typeof externalApiRequestIdSchema>;

const externalApiCapabilityNameSchema = z.string().trim().min(1).max(128);

export const externalApiHelloMessageSchema = z
  .object({
    type: z.literal("external-hello"),
    // 客户端支持的最高协议版本；服务端按 min/max 区间做协商。
    protocolVersion: z.number().int().positive().max(1_000_000),
    // 缺省 = protocolVersion；仅当客户端允许降级时显式给小值。
    minProtocolVersion: z.number().int().positive().max(1_000_000).optional(),
    clientId: externalId,
    clientVersion: z.string().trim().min(1).max(256).optional(),
    // 可选能力声明的未知名字必须被忽略而不是解析失败（前向兼容）。
    capabilities: z.array(externalApiCapabilityNameSchema).max(64).optional(),
  })
  .strict();
export type ExternalApiHelloMessage = z.infer<typeof externalApiHelloMessageSchema>;

const capabilityList = z.array(externalApiCapabilityNameSchema);
const capabilitySnapshot = z.strictObject({
  connectionId: externalId,
  protocolVersion: z.number().int().positive(),
  serverVersion: z.string().min(1),
  capabilities: capabilityList,
  enabledCapabilities: capabilityList,
});

function availableInVersion(name: string, version: number): boolean {
  return name !== EXTERNAL_API_CAPABILITIES.sessionsWrite ||
    version >= EXTERNAL_API_SESSIONS_WRITE_MIN_VERSION;
}

// 修复原因（2026-12-27）：只验数组会接受 v1 写能力或启用未公布的能力。这里只核对单帧，
// 服务端扩展名不设静态白名单，客户端仍须结合原 hello 复核协商交集。
function checkCapabilitySnapshot(
  value: z.infer<typeof capabilitySnapshot> & { unsupportedCapabilities?: string[] },
  ctx: z.RefinementCtx,
): void {
  const advertised = new Set(value.capabilities);
  if (value.capabilities.some((name) => !availableInVersion(name, value.protocolVersion))) {
    ctx.addIssue({ code: "custom", path: ["capabilities"], message: "Capability unavailable in this version" });
  }
  if (value.enabledCapabilities.some((name) => !advertised.has(name))) {
    ctx.addIssue({ code: "custom", path: ["enabledCapabilities"], message: "Capability not advertised" });
  }
  if (value.unsupportedCapabilities?.some((name) => advertised.has(name))) {
    ctx.addIssue({ code: "custom", path: ["unsupportedCapabilities"], message: "Capability already advertised" });
  }
}

export const externalApiHelloAckMessageSchema = capabilitySnapshot
  .extend({ type: z.literal("external-hello-ack"), unsupportedCapabilities: capabilityList })
  .superRefine(checkCapabilitySnapshot);
export type ExternalApiHelloAckMessage = z.infer<typeof externalApiHelloAckMessageSchema>;

export const externalApiRequestMessageSchema = z
  .object({
    type: z.literal("external-request"),
    id: externalApiRequestIdSchema,
    method: z.string().trim().min(1).max(128),
    params: z.unknown().optional(),
  })
  .strict();
export type ExternalApiRequestMessage = z.infer<typeof externalApiRequestMessageSchema>;

export const externalApiResponseMessageSchema = z
  .object({
    type: z.literal("external-response"),
    id: externalApiRequestIdSchema,
    result: z.unknown(),
  })
  .strict();
export type ExternalApiResponseMessage = z.infer<typeof externalApiResponseMessageSchema>;

export const externalApiErrorMessageSchema = z
  .object({
    type: z.literal("external-error"),
    id: externalApiRequestIdSchema.optional(),
    error: externalApiErrorSchema,
  })
  .strict();
export type ExternalApiErrorMessage = z.infer<typeof externalApiErrorMessageSchema>;

export function externalApiZodIssues(error: z.ZodError, limit = 20): string[] {
  return error.issues
    .slice(0, limit)
    .map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message));
}

function uniqueSortedCapabilityNames(values: readonly string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter((value) => value.length > 0))].sort();
}

export interface NegotiateExternalApiHelloOptions {
  serverVersion: string;
  connectionId: string;
  minProtocolVersion?: number;
  maxProtocolVersion?: number;
  supportedCapabilities?: readonly string[];
}

export type NegotiateExternalApiHelloResult =
  | { ok: true; ack: ExternalApiHelloAckMessage }
  | { ok: false; error: ExternalApiError };

/**
 * 握手协商纯函数：版本区间协商 + 能力交集。
 * 语义：
 * - 客户端 protocolVersion = 最高支持版本，minProtocolVersion = 可接受最低版本；
 * - 服务端取 [min, max]，协商结果 = min(client.max, server.max)，低于双方下限则结构化不兼容；
 * - 未知能力只进入 unsupportedCapabilities，不报错、不崩溃；
 * - 未声明的能力不启用（最小客户端只拿核心方法）。
 */
export function negotiateExternalApiHello(
  hello: ExternalApiHelloMessage,
  options: NegotiateExternalApiHelloOptions,
): NegotiateExternalApiHelloResult {
  const clientMin = hello.minProtocolVersion ?? hello.protocolVersion;
  if (clientMin > hello.protocolVersion) {
    return {
      ok: false,
      error: {
        code: EXTERNAL_API_ERROR_CODES.invalidRequest,
        message: "minProtocolVersion must not exceed protocolVersion",
        details: {
          clientProtocolVersion: hello.protocolVersion,
          clientMinProtocolVersion: clientMin,
        },
      },
    };
  }

  // 宿主配置只能收窄实际实现的区间，不得把未来协议伪装成已支持。
  const serverMin = Math.max(EXTERNAL_API_MIN_PROTOCOL_VERSION, options.minProtocolVersion ?? EXTERNAL_API_MIN_PROTOCOL_VERSION);
  const serverMax = Math.min(EXTERNAL_API_MAX_PROTOCOL_VERSION, options.maxProtocolVersion ?? EXTERNAL_API_MAX_PROTOCOL_VERSION);
  if (!Number.isSafeInteger(serverMin) || !Number.isSafeInteger(serverMax) || serverMin > serverMax) {
    return { ok: false, error: { code: EXTERNAL_API_ERROR_CODES.invalidRequest, message: "Invalid server protocol range" } };
  }
  const negotiatedProtocolVersion = Math.min(hello.protocolVersion, serverMax);
  if (negotiatedProtocolVersion < Math.max(clientMin, serverMin)) {
    const reason = hello.protocolVersion < serverMin ? "client_too_old" : "client_too_new";
    return {
      ok: false,
      error: {
        code: EXTERNAL_API_ERROR_CODES.incompatibleProtocol,
        message:
          reason === "client_too_old"
            ? `External API requires protocol version >= ${serverMin}; client highest is ${hello.protocolVersion}`
            : `External API supports protocol version <= ${serverMax}; client requires >= ${clientMin}`,
        details: {
          reason,
          clientProtocolVersion: hello.protocolVersion,
          clientMinProtocolVersion: clientMin,
          serverMinProtocolVersion: serverMin,
          serverMaxProtocolVersion: serverMax,
        },
      },
    };
  }

  const supported = uniqueSortedCapabilityNames(
    options.supportedCapabilities ?? EXTERNAL_API_SUPPORTED_CAPABILITIES,
  ).filter((name) => availableInVersion(name, negotiatedProtocolVersion));
  const supportedSet = new Set(supported);
  const declared = uniqueSortedCapabilityNames(hello.capabilities ?? []);
  const declaredSet = new Set(declared);
  const enabledCapabilities = supported.filter((capability) => declaredSet.has(capability));
  const unsupportedCapabilities = declared.filter((capability) => !supportedSet.has(capability));

  return {
    ok: true,
    ack: {
      type: "external-hello-ack",
      connectionId: options.connectionId,
      protocolVersion: negotiatedProtocolVersion,
      serverVersion: options.serverVersion,
      capabilities: supported,
      enabledCapabilities,
      unsupportedCapabilities,
    },
  };
}

// ── 稳定操作 schema（对外投影，不直接透传内部快照字段）──

export const externalApiWorkspaceTargetSchema = z
  .object({
    // 修复原因（2026-12-27）：路径也是本地身份回落键，不能先 trim 再匹配其他工作区。
    workspacePath: opaqueProtocolIdSchema.max(4096),
    workspaceIdentity: z.string().trim().min(1).max(4096).refine((value) => !value.includes("\0")).optional(),
    remoteSessionId: externalId.optional(),
  })
  .strict();
export type ExternalApiWorkspaceTarget = z.infer<typeof externalApiWorkspaceTargetSchema>;

const sessionTarget = { workspace: externalApiWorkspaceTargetSchema, sessionId: externalId };

export const externalApiServerInfoParamsSchema = z.object({}).strict();
export type ExternalApiServerInfoParams = z.infer<typeof externalApiServerInfoParamsSchema>;

export const externalApiServerInfoResultSchema = capabilitySnapshot.superRefine(checkCapabilitySnapshot);
export type ExternalApiServerInfoResult = z.infer<typeof externalApiServerInfoResultSchema>;

export const externalApiSessionSummarySchema = z
  .object({
    sessionId: opaqueProtocolIdSchema,
    title: z.string(),
    sessionKind: z.string().trim().min(1),
    mode: z.string().trim().min(1),
    status: z.string().trim().min(1),
    parentSessionId: opaqueProtocolIdSchema.optional(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type ExternalApiSessionSummary = z.infer<typeof externalApiSessionSummarySchema>;

export const externalApiSessionsListParamsSchema = z
  .object({
    workspace: externalApiWorkspaceTargetSchema,
    limit: z.number().int().positive().max(200).optional(),
    sessionIds: z.array(externalId).max(64).optional(),
  })
  .strict();
export type ExternalApiSessionsListParams = z.infer<typeof externalApiSessionsListParamsSchema>;

export const externalApiSessionsListResultSchema = z
  .object({
    sessions: z.array(externalApiSessionSummarySchema),
  })
  .strict();
export type ExternalApiSessionsListResult = z.infer<typeof externalApiSessionsListResultSchema>;

export const externalApiApprovalOptionSchema = z
  .object({
    optionId: opaqueProtocolIdSchema,
    kind: z.string().trim().min(1),
    name: z.string().trim().min(1),
    description: z.string().optional(),
  })
  .strict();
export type ExternalApiApprovalOption = z.infer<typeof externalApiApprovalOptionSchema>;

export const externalApiPendingApprovalSchema = z
  .object({
    interactionId: opaqueProtocolIdSchema,
    toolCallId: opaqueProtocolIdSchema,
    toolName: z.string().trim().min(1),
    reason: z.string(),
    riskLevel: z.string().trim().min(1),
    options: z.array(externalApiApprovalOptionSchema).min(1),
  })
  .strict();
export type ExternalApiPendingApproval = z.infer<typeof externalApiPendingApprovalSchema>;

export const externalApiSessionsReadParamsSchema = z
  .object({
    ...sessionTarget,
    messageLimit: z.number().int().positive().max(200).optional(),
  })
  .strict();
export type ExternalApiSessionsReadParams = z.infer<typeof externalApiSessionsReadParamsSchema>;

export const externalApiSessionsReadResultSchema = z
  .object({
    session: externalApiSessionSummarySchema,
    projection: z
      .object({
        status: z.string().trim().min(1),
        mode: z.string().trim().min(1),
        turnCount: z.number().int().nonnegative(),
        totalTokenCount: z.number().int().nonnegative(),
        contextUsed: z.number().int().nonnegative(),
        contextWindow: z.number().int().nonnegative(),
        pendingApprovals: z.array(externalApiPendingApprovalSchema),
      })
      .strict(),
  })
  .strict();
export type ExternalApiSessionsReadResult = z.infer<typeof externalApiSessionsReadResultSchema>;

export const externalApiEventsReadParamsSchema = z
  .object({
    ...sessionTarget,
    afterSeq: z.number().int().nonnegative().optional(),
    limit: z.number().int().positive().max(500).optional(),
  })
  .strict();
export type ExternalApiEventsReadParams = z.infer<typeof externalApiEventsReadParamsSchema>;

export const externalApiEventSchema = z
  .object({
    eventId: opaqueProtocolIdSchema,
    sessionId: opaqueProtocolIdSchema,
    seq: z.number().int().nonnegative(),
    type: z.string().trim().min(1),
    timestamp: z.number().int().nonnegative(),
    turnId: opaqueProtocolIdSchema.optional(),
    payload: z.unknown().optional(),
  })
  .strict();
export type ExternalApiEvent = z.infer<typeof externalApiEventSchema>;

export const externalApiEventsReadResultSchema = z
  .object({
    events: z.array(externalApiEventSchema),
  })
  .strict();
export type ExternalApiEventsReadResult = z.infer<typeof externalApiEventsReadResultSchema>;

// ── 事件订阅（轮询式有界推送，复用 events/read 的既有事件源）──
// 订阅不是内核级实时推送：当前依赖 IZCodeAgentService.readSessionEvents 按 pollIntervalMs
// 轮询既有事件日志并推进 afterSeq 水位；不存在第二套事件状态与无限内存队列。

export const EXTERNAL_API_EVENTS_SUBSCRIBE_DEFAULT_POLL_INTERVAL_MS = 1000 as const;
export const EXTERNAL_API_EVENTS_SUBSCRIBE_MIN_POLL_INTERVAL_MS = 10 as const;
export const EXTERNAL_API_EVENTS_SUBSCRIBE_MAX_POLL_INTERVAL_MS = 60_000 as const;
export const EXTERNAL_API_EVENTS_SUBSCRIBE_DEFAULT_MAX_EVENTS = 1000 as const;
export const EXTERNAL_API_EVENTS_SUBSCRIBE_MAX_MAX_EVENTS = 1000 as const;
export const EXTERNAL_API_EVENTS_SUBSCRIBE_DEFAULT_MAX_DURATION_MS = 5 * 60 * 1000;
export const EXTERNAL_API_EVENTS_SUBSCRIBE_MIN_MAX_DURATION_MS = 10 as const;
export const EXTERNAL_API_EVENTS_SUBSCRIBE_MAX_MAX_DURATION_MS = 60 * 60 * 1000;

// 修复原因（2026-12-27）：订阅回执不能以任意正数绕开请求上限，生效值与请求共用边界。
const subscriptionBounds = z.strictObject({
  pollIntervalMs: z.number().int()
    .min(EXTERNAL_API_EVENTS_SUBSCRIBE_MIN_POLL_INTERVAL_MS)
    .max(EXTERNAL_API_EVENTS_SUBSCRIBE_MAX_POLL_INTERVAL_MS),
  maxEvents: z.number().int().positive().max(EXTERNAL_API_EVENTS_SUBSCRIBE_MAX_MAX_EVENTS),
  maxDurationMs: z.number().int()
    .min(EXTERNAL_API_EVENTS_SUBSCRIBE_MIN_MAX_DURATION_MS)
    .max(EXTERNAL_API_EVENTS_SUBSCRIBE_MAX_MAX_DURATION_MS),
});
export const externalApiEventsSubscribeParamsSchema = externalApiEventsReadParamsSchema.extend(
  subscriptionBounds.partial().shape,
);
export type ExternalApiEventsSubscribeParams = z.infer<
  typeof externalApiEventsSubscribeParamsSchema
>;

export const externalApiEventsSubscribeResultSchema = subscriptionBounds.extend({
  subscriptionId: externalId,
  sessionId: opaqueProtocolIdSchema,
  afterSeq: externalApiEventsReadParamsSchema.shape.afterSeq.unwrap(),
});
export type ExternalApiEventsSubscribeResult = z.infer<
  typeof externalApiEventsSubscribeResultSchema
>;

export const externalApiEventsUnsubscribeParamsSchema = z
  .object({
    subscriptionId: externalId,
  })
  .strict();
export type ExternalApiEventsUnsubscribeParams = z.infer<
  typeof externalApiEventsUnsubscribeParamsSchema
>;

export const externalApiEventsUnsubscribeResultSchema = z
  .object({
    subscriptionId: externalId,
    closed: z.boolean(),
  })
  .strict();
export type ExternalApiEventsUnsubscribeResult = z.infer<
  typeof externalApiEventsUnsubscribeResultSchema
>;

export const externalApiEventNotificationMessageSchema = z
  .object({
    type: z.literal("external-event"),
    subscriptionId: externalId,
    event: externalApiEventSchema,
  })
  .strict();
export type ExternalApiEventNotificationMessage = z.infer<
  typeof externalApiEventNotificationMessageSchema
>;

export const EXTERNAL_API_SUBSCRIPTION_CLOSE_REASONS = [
  "max_events",
  "max_duration",
  "connection_closed",
  "cancelled",
  "poll_failed",
] as const;
export const externalApiSubscriptionCloseReasonSchema = z.enum(
  EXTERNAL_API_SUBSCRIPTION_CLOSE_REASONS,
);
export type ExternalApiSubscriptionCloseReason = z.infer<
  typeof externalApiSubscriptionCloseReasonSchema
>;

export const externalApiSubscriptionClosedMessageSchema = z
  .object({
    type: z.literal("external-subscription-closed"),
    subscriptionId: externalId,
    reason: externalApiSubscriptionCloseReasonSchema,
    message: z.string().min(1).max(1024).optional(),
  })
  .strict();
export type ExternalApiSubscriptionClosedMessage = z.infer<
  typeof externalApiSubscriptionClosedMessageSchema
>;

export const externalApiCommandAckStatusSchema = z.enum([
  "accepted",
  "duplicate",
  "noop",
  "rejected",
  "stale",
  "failed",
]);
export type ExternalApiCommandAckStatus = z.infer<typeof externalApiCommandAckStatusSchema>;

const commandOutcome = {
  status: externalApiCommandAckStatusSchema,
  reasonCode: z.string().optional(),
  message: z.string().optional(),
};

export const externalApiInputSendParamsSchema = z
  .object({
    ...sessionTarget,
    text: z.string().min(1).max(1_000_000),
    inputId: externalId.optional(),
    requestedDelivery: z.enum(["startNow", "queue", "guide"]).optional(),
  })
  .strict();
export type ExternalApiInputSendParams = z.infer<typeof externalApiInputSendParamsSchema>;

export const externalApiInputSendResultSchema = z
  .object({
    sessionId: opaqueProtocolIdSchema,
    inputId: opaqueProtocolIdSchema,
    ...commandOutcome,
  })
  .strict();
export type ExternalApiInputSendResult = z.infer<typeof externalApiInputSendResultSchema>;

export const externalApiApprovalAnswerSchema = z
  .object({
    optionId: externalId.optional(),
    freeText: z.string().max(100_000).optional(),
    action: z.enum(["accept", "decline", "cancel"]).optional(),
    content: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type ExternalApiApprovalAnswer = z.infer<typeof externalApiApprovalAnswerSchema>;

export const externalApiApprovalsRespondParamsSchema = z
  .object({
    ...sessionTarget,
    interactionId: externalId,
    answer: externalApiApprovalAnswerSchema,
    commandId: externalId.optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.answer.optionId !== undefined ||
      (value.answer.freeText !== undefined && value.answer.freeText.length > 0) ||
      value.answer.action !== undefined,
    {
      message: "answer requires optionId, freeText, or action",
      path: ["answer"],
    },
  );
export type ExternalApiApprovalsRespondParams = z.infer<
  typeof externalApiApprovalsRespondParamsSchema
>;

export const externalApiApprovalsRespondResultSchema = z
  .object({
    sessionId: opaqueProtocolIdSchema,
    interactionId: opaqueProtocolIdSchema,
    ...commandOutcome,
  })
  .strict();
export type ExternalApiApprovalsRespondResult = z.infer<
  typeof externalApiApprovalsRespondResultSchema
>;

// ── 会话生命周期写面（仅 v4 命令面可安全映射的最小集合：create / stop / compact）──
// 所有写操作由 handler 构造既有 v4 CommandEnvelope 并交给 sendConversationCommandV4，
// 继续经过 owner/lease 路由、CommandInbox 串行 admission、权限代理与 workspace 允许列表。
// close/fork 等无法在不暴露内部 CAS/旧协议细节的前提下安全映射，见规格 §5，明确不提供。

export const externalApiSessionsCreateParamsSchema = z
  .object({
    workspace: externalApiWorkspaceTargetSchema,
    /** 可选预分配 sessionId；缺省由 CLI 分配。 */
    sessionId: externalId.optional(),
    /** 可选首条输入；仅稳定文本面，不暴露附件/模型选择/配置切换。 */
    firstInput: z
      .object({
        text: z.string().min(1).max(1_000_000),
      })
      .strict()
      .optional(),
    /** 幂等键；映射为 v4 createSession 的 commandId。 */
    commandId: externalId.optional(),
  })
  .strict();
export type ExternalApiSessionsCreateParams = z.infer<
  typeof externalApiSessionsCreateParamsSchema
>;

export const externalApiSessionsCreateResultSchema = z
  .object({
    sessionId: opaqueProtocolIdSchema.optional(),
    inputId: opaqueProtocolIdSchema.optional(),
    ...commandOutcome,
  })
  .strict()
  .superRefine((value, context) => {
    // accepted/duplicate 必须带出实际创建的 sessionId，不能把无结果 ACK 伪装成创建成功。
    if (
      (value.status === "accepted" || value.status === "duplicate") &&
      value.sessionId === undefined
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["sessionId"],
        message: "sessionId is required when create is accepted or duplicate",
      });
    }
  });
export type ExternalApiSessionsCreateResult = z.infer<
  typeof externalApiSessionsCreateResultSchema
>;

export const externalApiSessionsStopParamsSchema = z
  .object({
    ...sessionTarget,
    /** 必须是调用方观察到的原执行；换轮时 CLI 返回 noop。 */
    expectedForegroundExecutionId: externalId,
    commandId: externalId.optional(),
  })
  .strict();
export type ExternalApiSessionsStopParams = z.infer<typeof externalApiSessionsStopParamsSchema>;

export const externalApiSessionsStopResultSchema = z
  .object({
    sessionId: opaqueProtocolIdSchema,
    ...commandOutcome,
  })
  .strict();
export type ExternalApiSessionsStopResult = z.infer<typeof externalApiSessionsStopResultSchema>;

export const externalApiSessionsCompactParamsSchema = z
  .object({
    ...sessionTarget,
    commandId: externalId.optional(),
  })
  .strict();
export type ExternalApiSessionsCompactParams = z.infer<
  typeof externalApiSessionsCompactParamsSchema
>;

export const externalApiSessionsCompactResultSchema = externalApiSessionsStopResultSchema;
export type ExternalApiSessionsCompactResult = z.infer<
  typeof externalApiSessionsCompactResultSchema
>;

export const externalApiMessageSchema = z.discriminatedUnion("type", [
  externalApiHelloMessageSchema,
  externalApiHelloAckMessageSchema,
  externalApiRequestMessageSchema,
  externalApiResponseMessageSchema,
  externalApiErrorMessageSchema,
  externalApiEventNotificationMessageSchema,
  externalApiSubscriptionClosedMessageSchema,
]);
export type ExternalApiMessage = z.infer<typeof externalApiMessageSchema>;

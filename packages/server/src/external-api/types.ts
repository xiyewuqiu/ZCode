import { z, type ZodTypeAny } from "zod";
import {
  EXTERNAL_API_CAPABILITIES,
  EXTERNAL_API_METHODS,
  externalApiApprovalsRespondParamsSchema,
  externalApiCommandAckStatusSchema,
  externalApiEventsReadParamsSchema,
  externalApiEventsSubscribeParamsSchema,
  externalApiInputSendParamsSchema,
  externalApiSessionsCompactParamsSchema,
  externalApiSessionsReadParamsSchema,
  externalApiSessionsReadResultSchema,
  type ExternalApiEventNotificationMessage,
  type ExternalApiSubscriptionClosedMessage,
} from "@zcode/shared";

// 可选方法复用 v1 的开放信封；不把内部 v4 API 或原始 ACK 作为外部契约。
export const EXTERNAL_API_SERVER_METHODS = {
  ...EXTERNAL_API_METHODS,
  sessionsResume: "sessions/resume",
  sessionsRename: "sessions/rename",
  commandsRead: "commands/read",
  queueRead: "queue/read",
  queueEdit: "queue/edit",
  queueReorder: "queue/reorder",
  queueDelete: "queue/delete",
  queueSendNow: "queue/sendNow",
  queueSetAutoDrain: "queue/setAutoDrain",
  interactionsRead: "interactions/read",
  interactionsRespond: "interactions/respond",
} as const;
export const EXTERNAL_API_SERVER_CAPABILITIES = {
  ...EXTERNAL_API_CAPABILITIES,
  sessionsResume: "sessions.resume",
  sessionsRename: "sessions.rename",
  commandsRead: "commands.read",
  queueRead: "queue.read",
  queueWrite: "queue.write",
  interactionsRead: "interactions.read",
  interactionsRespond: "interactions.respond",
} as const;

const sequence = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const eventEpoch = z.string().regex(/^[a-f0-9]{64}$/u);
const cursor = { eventEpoch: eventEpoch.optional(), afterSeq: sequence.optional() };
export const externalApiEventPageParamsSchema = externalApiEventsReadParamsSchema.extend(cursor);
export const externalApiSubscriptionParamsSchema = externalApiEventsSubscribeParamsSchema.extend(cursor);
export const externalApiOwnerReadParamsSchema = externalApiSessionsReadParamsSchema.omit({ messageLimit: true });
const sessionId = externalApiOwnerReadParamsSchema.shape.sessionId;
const commandId = externalApiSessionsCompactParamsSchema.shape.commandId.unwrap();
const queueItemId = z.string().trim().min(1).max(512);
const queueCommand = externalApiOwnerReadParamsSchema.extend({ commandId });
const queueCas = queueCommand.extend({ baseRevision: sequence });
export const externalApiQueueItemParamsSchema = queueCas.extend({ queueItemId });
export const externalApiQueueReorderParamsSchema = externalApiQueueItemParamsSchema.extend({
  beforeQueueItemId: queueItemId.nullable(),
}).refine((p) => p.queueItemId !== p.beforeQueueItemId, "Cannot reorder an item before itself");
export const externalApiQueueEditParamsSchema = queueCommand.extend({
  queueItemId, newText: externalApiInputSendParamsSchema.shape.text,
});
export const externalApiQueueAutoDrainParamsSchema = queueCas.extend({ autoDrain: z.boolean() });
export const externalApiQueueResultSchema = z.object({
  sessionId, revision: sequence, autoDrain: z.boolean(),
  pauseReason: z.enum(["stopped", "manual", "error"]).optional(),
  items: z.array(z.object({
    queueItemId, kind: z.enum(["sendText", "sendGoalCommand", "compact"]), text: z.string(),
    state: z.enum(["queued", "reserved", "promoting"]), locked: z.boolean(),
  }).strict()),
}).strict();
const option = z.object({ optionId: z.string().min(1), label: z.string() }).strict();
export const externalApiInteractionsResultSchema = z.object({
  sessionId,
  interactions: z.array(z.object({
    interactionId: z.string().min(1).max(256), kind: z.enum(["permission", "userInput"]),
    prompt: z.string(), freeText: z.boolean(), options: z.array(option), toolName: z.string().optional(),
    questions: z.array(z.object({
      header: z.string(), question: z.string(), multiSelect: z.boolean().optional(),
      options: z.array(z.object({ value: z.string(), label: z.string(), description: z.string().optional() }).strict()),
    }).strict()).optional(),
  }).strict()),
}).strict();
export const externalApiInteractionRespondParamsSchema = externalApiApprovalsRespondParamsSchema.safeExtend({ commandId });

export const externalApiResumeResultSchema = externalApiSessionsReadResultSchema.extend({
  eventEpoch,
  eventSeq: sequence,
  stateRevision: z.number().int().nonnegative(),
  activeTurnId: z.string().min(1).optional(),
});
export const externalApiRenameParamsSchema = externalApiSessionsCompactParamsSchema.extend({
  title: z.string().trim().min(1).max(256),
  commandId: externalApiSessionsCompactParamsSchema.shape.commandId.unwrap(),
});
export const externalApiCommandReadParamsSchema = externalApiSessionsCompactParamsSchema.extend({
  sessionId: externalApiSessionsReadParamsSchema.shape.sessionId.nullable(),
  commandId: externalApiSessionsCompactParamsSchema.shape.commandId.unwrap(),
});
export const externalApiCommandReadResultSchema = z.object({
  commandId: externalApiCommandReadParamsSchema.shape.commandId,
  status: z.union([externalApiCommandAckStatusSchema, z.literal("unknown")]),
  reasonCode: z.string().optional(),
  sessionId: z.string().min(1).optional(),
  inputId: z.string().min(1).optional(),
}).strict();
export type ExternalApiRenameParams = z.infer<typeof externalApiRenameParamsSchema>;
export type ExternalApiCommandReadParams = z.infer<typeof externalApiCommandReadParamsSchema>;

/** 一次成功握手建立的连接：协议版本与能力集合在创建后不可变。 */
export interface ExternalApiConnection {
  readonly connectionId: string;
  readonly clientId: string;
  readonly clientVersion?: string;
  readonly protocolVersion: number;
  readonly serverVersion: string;
  /** 服务端在该连接上提供的全部稳定能力。 */
  readonly capabilities: readonly string[];
  /** 客户端声明 ∩ 服务端支持；握手后固定，不能中途扩展。 */
  readonly enabledCapabilities: readonly string[];
  readonly createdAt: number;
}

/** 事件订阅产生的服务端推送帧（HTTP SSE / stdio NDJSON 共享同一形状）。 */
export type ExternalApiSubscriptionFrame =
  | ExternalApiEventNotificationMessage
  | ExternalApiSubscriptionClosedMessage;

/**
 * transport 提供的事件帧出口：
 * - ownerId：一次可推送传输会话（stdio 连接 / 单个 HTTP SSE 流）的作用域；
 * - signal：传输会话关闭时 abort，管理器据此静默清理该作用域订阅，不留下悬挂轮询；
 * - emit：按顺序写回单个帧；返回 Promise 时订阅循环会等待，形成自然背压（不攒无限队列）。
 */
export interface ExternalApiEventSink {
  readonly ownerId: string;
  readonly signal?: AbortSignal;
  /** 写完创建回执才允许补读；不靠首次轮询延迟猜测传输顺序。 */
  readonly ready?: Promise<void>;
  /** 仅结束当前独占流，如 SSE；共享的 stdio 输出不应关闭。 */
  close?(): void;
  emit(frame: ExternalApiSubscriptionFrame): Promise<void> | void;
}

export interface ExternalApiHandlerContext {
  readonly connection: ExternalApiConnection;
  readonly signal?: AbortSignal;
  /** 仅支持服务端推送的 transport 提供；一次性请求 transport 缺省。 */
  readonly eventSink?: ExternalApiEventSink;
}

export interface ExternalApiHandler {
  /** 未接线是已知但不可用，不是可协商的空实现。 */
  available?: boolean;
  /** 未启用该能力时 dispatch 直接返回 capability_unavailable。 */
  requiredCapability?: string;
  paramsSchema?: ZodTypeAny;
  resultSchema?: ZodTypeAny;
  handle(params: unknown, context: ExternalApiHandlerContext): Promise<unknown> | unknown;
}

export type ExternalApiHandlers = Readonly<Record<string, ExternalApiHandler>>;

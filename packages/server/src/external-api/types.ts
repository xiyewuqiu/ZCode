import { z, type ZodTypeAny } from "zod";
import { opaqueProtocolIdSchema } from "@zcode/shared/zcode-protocol-v4";
import {
  EXTERNAL_API_CAPABILITIES,
  EXTERNAL_API_METHODS,
  externalApiApprovalsRespondParamsSchema,
  externalApiCommandAckStatusSchema,
  externalApiEventsReadParamsSchema,
  externalApiEventsSubscribeParamsSchema,
  externalApiInputSendParamsSchema,
  externalApiSessionsReadParamsSchema,
  externalApiSessionsReadResultSchema,
  externalApiSessionsStopParamsSchema,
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
// 修复原因（2026-12-27）：扩展和核心必须按相同原串查账，不能在适配层再 trim 一次。
export const externalApiIdSchema = externalApiSessionsStopParamsSchema.shape.sessionId;
const sessionId = externalApiIdSchema;
const commandId = externalApiSessionsStopParamsSchema.shape.commandId.unwrap();
const queueItemId = opaqueProtocolIdSchema.max(512);
const cursor = { sessionId, eventEpoch: eventEpoch.optional(), afterSeq: sequence.optional() };
export const externalApiEventPageParamsSchema = externalApiEventsReadParamsSchema.extend(cursor);
export const externalApiSubscriptionParamsSchema = externalApiEventsSubscribeParamsSchema.extend(cursor);
export const externalApiOwnerReadParamsSchema = externalApiSessionsReadParamsSchema.omit({ messageLimit: true }).extend({ sessionId });
const sessionCommand = externalApiOwnerReadParamsSchema.extend({ commandId });
const queueCas = sessionCommand.extend({ baseRevision: sequence });
export const externalApiQueueItemParamsSchema = queueCas.extend({ queueItemId });
export const externalApiQueueReorderParamsSchema = externalApiQueueItemParamsSchema.extend({
  beforeQueueItemId: queueItemId.nullable(),
}).refine((p) => p.queueItemId !== p.beforeQueueItemId, "Cannot reorder an item before itself");
export const externalApiQueueEditParamsSchema = sessionCommand.extend({
  queueItemId, newText: externalApiInputSendParamsSchema.shape.text,
});
export const externalApiQueueAutoDrainParamsSchema = queueCas.extend({ autoDrain: z.boolean() });
export const externalApiQueueResultSchema = z.object({
  sessionId, revision: sequence, autoDrain: z.boolean(),
  pauseReason: z.enum(["stopped", "manual", "error"]).optional(),
  items: z.array(z.object({
    queueItemId, kind: z.enum(["sendText", "sendGoalCommand", "compact"]), text: z.string(),
    state: z.enum(["queued", "reserved", "promoting"]), locked: z.boolean(),
  }).strict()).refine((items) => new Set(items.map((item) => item.queueItemId)).size === items.length,
    "Queue item identifiers must be unique within a snapshot"),
}).strict();
const option = z.object({ optionId: externalApiIdSchema, label: z.string() }).strict();
export const externalApiInteractionsResultSchema = z.object({
  sessionId,
  interactions: z.array(z.object({
    interactionId: externalApiIdSchema, kind: z.enum(["permission", "userInput"]),
    prompt: z.string(), freeText: z.boolean(), options: z.array(option), toolName: z.string().optional(),
    questions: z.array(z.object({
      header: z.string(), question: z.string(), multiSelect: z.boolean().optional(),
      options: z.array(z.object({ value: z.string(), label: z.string(), description: z.string().optional() }).strict()),
    }).strict()).optional(),
  }).strict()),
}).strict();
export const externalApiPermissionRespondParamsSchema = externalApiApprovalsRespondParamsSchema.safeExtend({
  sessionId, interactionId: externalApiIdSchema, commandId: commandId.optional(),
  answer: externalApiApprovalsRespondParamsSchema.shape.answer.extend({ optionId: externalApiIdSchema.optional() }),
});
export const externalApiInteractionRespondParamsSchema = externalApiPermissionRespondParamsSchema.safeExtend({ commandId });

export const externalApiResumeResultSchema = externalApiSessionsReadResultSchema.extend({
  eventEpoch,
  eventSeq: sequence,
  stateRevision: sequence,
  activeTurnId: opaqueProtocolIdSchema.optional(),
});
export const externalApiRenameParamsSchema = sessionCommand.extend({
  title: z.string().trim().min(1).max(256),
});
export const externalApiCommandReadParamsSchema = sessionCommand.extend({ sessionId: sessionId.nullable() });
export const externalApiCommandReadResultSchema = z.object({
  commandId: externalApiCommandReadParamsSchema.shape.commandId,
  status: z.union([externalApiCommandAckStatusSchema, z.literal("unknown")]),
  reasonCode: z.string().optional(),
  sessionId: sessionId.optional(),
  inputId: commandId.optional(),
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

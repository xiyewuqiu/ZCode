import type { ZodTypeAny } from "zod";
import type {
  ExternalApiEventNotificationMessage,
  ExternalApiSubscriptionClosedMessage,
} from "@zcode/shared";

/** 一次成功握手建立的连接：协议版本与能力集合在创建后不可变。 */
export interface ExternalApiConnection {
  readonly connectionId: string;
  readonly clientId: string;
  readonly clientVersion?: string;
  readonly protocolVersion: number;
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
  emit(frame: ExternalApiSubscriptionFrame): Promise<void> | void;
}

export interface ExternalApiHandlerContext {
  readonly connection: ExternalApiConnection;
  /** 仅支持服务端推送的 transport 提供；一次性请求 transport 缺省。 */
  readonly eventSink?: ExternalApiEventSink;
}

export interface ExternalApiHandler {
  /** 未启用该能力时 dispatch 直接返回 capability_unavailable。 */
  requiredCapability?: string;
  paramsSchema?: ZodTypeAny;
  resultSchema?: ZodTypeAny;
  handle(params: unknown, context: ExternalApiHandlerContext): Promise<unknown> | unknown;
}

export type ExternalApiHandlers = Readonly<Record<string, ExternalApiHandler>>;

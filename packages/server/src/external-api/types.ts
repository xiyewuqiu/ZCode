import type { ZodTypeAny } from "zod";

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

export interface ExternalApiHandlerContext {
  readonly connection: ExternalApiConnection;
}

export interface ExternalApiHandler {
  /** 未启用该能力时 dispatch 直接返回 capability_unavailable。 */
  requiredCapability?: string;
  paramsSchema?: ZodTypeAny;
  resultSchema?: ZodTypeAny;
  handle(params: unknown, context: ExternalApiHandlerContext): Promise<unknown> | unknown;
}

export type ExternalApiHandlers = Readonly<Record<string, ExternalApiHandler>>;

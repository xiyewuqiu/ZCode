/**
 * RPC 内部错误码与稳定消息。
 *
 * 这些错误仍保留历史 message/name，新增 code 只用于跨传输后的可靠分类，
 * 避免调用方继续靠字符串猜测错误来源。
 */

export const RPCErrorCode = {
  Cancelled: "rpc_cancelled",
  ClientDisposed: "rpc_client_disposed",
  ConnectionClosed: "rpc_connection_closed",
  TransportFailure: "rpc_transport_failure",
  UnknownChannel: "rpc_unknown_channel",
  EventSubscriptionFailed: "rpc_event_subscription_failed",
  ResponseSerializationFailed: "rpc_response_serialization_failed",
  ErrorSerializationFailed: "rpc_error_serialization_failed",
  ProtocolFrameInvalid: "rpc_protocol_frame_invalid",
  RemoteResolverNotFound: "rpc_remote_resolver_not_found",
  RemoteSocketFactoryNotFound: "rpc_remote_socket_factory_not_found",
  ProxyEventNotFound: "rpc_proxy_event_not_found",
  ProxyMethodNotFound: "rpc_proxy_method_not_found",
} as const;

export type RPCErrorCode = (typeof RPCErrorCode)[keyof typeof RPCErrorCode];

export const RPCErrorMessage = {
  Cancelled: "Cancelled",
  ClientDisposed: "ChannelClient disposed",
  ConnectionClosed: "IPC connection closed",
  UnknownChannel: (channelName: string, timeoutDelay: number) =>
    `Channel name '${channelName}' timed out after ${timeoutDelay}ms`,
  EventSubscriptionFailed: "RPC event subscription failed",
  ResponseSerializationFailed: "RPC response serialization failed",
  ErrorSerializationFailed: "RPC error serialization failed",
  ProtocolFrameInvalid: (protocolName: string) =>
    `${protocolName} 读取到完整帧长度后 body 不应为空`,
  ChunkStreamOutOfRange: (byteCount: number) =>
    `ChunkStream.skip(${byteCount}) 超出可读范围`,
  RemoteResolverNotFound: (remoteType: string) =>
    `No resolver registered for remote type: ${remoteType}`,
  RemoteSocketFactoryNotFound: (connection: string) =>
    `No socket factory found for ${connection}`,
  ProxyEventNotFound: (event: string) => `Event not found: ${event}`,
} as const;

export interface RPCErrorData {
  name: string;
  message: string;
  code?: unknown;
  stack?: string[];
}

export class RPCError extends Error {
  readonly code: RPCErrorCode;

  constructor(code: RPCErrorCode, message: string, name = "Error") {
    super(message);
    this.name = name;
    this.code = code;
  }
}

export function createRPCError(
  code: RPCErrorCode,
  message: string,
  name = "Error",
): RPCError {
  return new RPCError(code, message, name);
}

export function restoreRPCError(data: RPCErrorData): Error {
  const error = new Error(data.message);
  error.name = data.name;
  if (data.stack) error.stack = data.stack.join("\n");
  if (typeof data.code === "string") {
    (error as Error & { code?: string }).code = data.code;
  }
  return error;
}

/** 将未知拒绝值归一为 Error；已有 Error 保留其业务类型和扩展字段。 */
export function asRPCError(error: unknown, code = RPCErrorCode.TransportFailure): Error {
  return error instanceof Error ? error : createRPCError(code, String(error));
}

/**
 * RPC 统一日志出口。
 *
 * RPC 包不能依赖 Desktop/Services 的具体 logger；调用方通过公开的
 * `setRPCLogger` 注入日志实现，协议层只负责按级别发出诊断事件。
 */

export type RPCLogLevel = "debug" | "info" | "warn" | "error";

/** 与现有服务 logger 适配的单条日志回调。 */
export type RPCLogger = (message: string, ...args: unknown[]) => void;

export type RPCLoggerSink = Partial<Record<RPCLogLevel, RPCLogger>>;
export type RPCLoggerTarget = RPCLogger | RPCLoggerSink;

let activeLogger: RPCLoggerSink = {};

/**
 * 设置 RPC 日志接收器；传入 null 可恢复为静默模式。
 *
 * 日志接收器的异常不能改变 RPC 的请求/响应结果，因此在出口处隔离。
 */
export function setRPCLogger(logger: RPCLoggerTarget | null): void {
  if (!logger) {
    activeLogger = {};
    return;
  }

  activeLogger = typeof logger === "function"
    ? { debug: logger, info: logger, warn: logger, error: logger }
    : { ...logger };
}

/** 由 RPC 内部统一使用的日志出口。 */
export function emitRPCLog(level: RPCLogLevel, message: string, ...args: unknown[]): void {
  const logger = activeLogger[level];
  if (!logger) return;

  try {
    logger(message, ...args);
  } catch {
    // 日志是旁路诊断能力，不能反向破坏协议状态机。
  }
}

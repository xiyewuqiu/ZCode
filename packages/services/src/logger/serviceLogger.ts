import { formatLogPrefix, type TraceId } from "@zcode/shared";
import { isEffectiveDevelopmentNodeEnv } from "#src/runtime-tools/nodeEnv.js";

interface ServiceLogSink {
  log: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  debug?: (...args: unknown[]) => void;
}

export interface ServiceLogger {
  debug: (traceId: TraceId | undefined, ...args: unknown[]) => void;
  info: (traceId: TraceId | undefined, ...args: unknown[]) => void;
  warn: (traceId: TraceId | undefined, ...args: unknown[]) => void;
  error: (traceId: TraceId | undefined, ...args: unknown[]) => void;
}

/** 协议回调和观察者只记录异常类型，不展开可能带有业务载荷的异常对象。 */
export function getLogErrorName(error: unknown): string {
  return error instanceof Error ? error.name : "UnknownError";
}

export function createServiceLogger(
  scope: string,
  options?: {
    pid?: number;
    sink?: ServiceLogSink;
    // debug 日志默认只在本地开发运行时打印；测试/正式安装包都使用 production 构建，避免高频日志落盘。
    isDebugEnabled?: boolean | (() => boolean);
  },
): ServiceLogger {
  const pid = options?.pid ?? process.pid;
  const sink = options?.sink ?? console;
  const debugOption = options?.isDebugEnabled;
  const isDebugEnabled =
    typeof debugOption === "function"
      ? debugOption
      : () => debugOption ?? isEffectiveDevelopmentNodeEnv();

  function write(
    level: keyof ServiceLogger,
    traceId: TraceId | undefined,
    ...args: unknown[]
  ): void {
    // 所有服务共用这一处开发环境判断；关闭 debug 时不构造前缀，也不访问输出方法。
    if (level === "debug" && !isDebugEnabled()) {
      return;
    }
    const source = traceId ? `${scope}][trace:${traceId}` : scope;
    const writeToSink =
      level === "info" ? sink.log : level === "debug" ? (sink.debug ?? sink.log) : sink[level];
    writeToSink(formatLogPrefix(source, pid), ...args);
  }

  return {
    debug: (traceId, ...args) => write("debug", traceId, ...args),
    info: (traceId, ...args) => write("info", traceId, ...args),
    warn: (traceId, ...args) => write("warn", traceId, ...args),
    error: (traceId, ...args) => write("error", traceId, ...args),
  };
}

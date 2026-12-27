import { formatLogPrefix } from "@zcode/shared";

export type LogLevel = "debug" | "info" | "warn" | "error";

type DesktopLogLevel = Exclude<LogLevel, "debug">;

type RendererLogBridgeWindow = Window & {
  zcode?: {
    log?: (level: DesktopLogLevel, args: unknown[]) => void;
  };
};

function isRendererProductionBuild(): boolean {
  const viteProduction =
    ((import.meta as ImportMeta & { env?: { readonly PROD?: boolean } }).env ?? {}).PROD === true;
  // Vitest 的 import.meta.env.PROD 在 transform 阶段固化，NODE_ENV fallback 让生产分支
  // 可被单测验证；实际 renderer build 仍以 Vite 的 PROD 标记为准。
  return (
    viteProduction || (typeof process !== "undefined" && process.env.NODE_ENV === "production")
  );
}

function isRendererLoggingDisabled(): boolean {
  return (
    (
      globalThis as typeof globalThis & {
        __ZCODE_RENDERER_DISABLE_LOGGING__?: boolean;
      }
    ).__ZCODE_RENDERER_DISABLE_LOGGING__ === true
  );
}

const consoleFns: Record<LogLevel, (...args: unknown[]) => void> = {
  debug: console.debug,
  info: console.log,
  warn: console.warn,
  error: console.error,
};

/** 只需识别失败类型时不要把原始异常、调用参数或用户内容传给桌面日志桥。 */
export function getLogErrorName(error: unknown): string {
  if (error instanceof Error) return error.name;
  if (typeof error === "object" && error !== null && "name" in error) {
    const name = error.name;
    if (typeof name === "string" && name.trim().length > 0) return name;
  }
  return "UnknownError";
}

export function isLoggerLevelEnabled(_level: LogLevel): boolean {
  // 生产构建禁用常规日志；调用方可在构造大对象前退出。
  return !isRendererProductionBuild() && !isRendererLoggingDisabled();
}

/** 仅此处适配 preload。Web 和无窗口环境没有桌面桥；debug 不属于 IPC 日志级别。 */
function writeDesktopLog(level: DesktopLogLevel, args: unknown[]): boolean {
  if (typeof window === "undefined") return false;
  const bridge = (window as RendererLogBridgeWindow).zcode;
  if (!bridge?.log) return false;
  bridge.log(level, args);
  return true;
}

function log(level: LogLevel, ...args: unknown[]): void {
  if (!isLoggerLevelEnabled(level)) return;
  consoleFns[level](formatLogPrefix("ui"), ...args);
  if (level !== "debug") writeDesktopLog(level, args);
}

function lifecycleLog(level: DesktopLogLevel, ...args: unknown[]): void {
  // 生产包默认只保留经过筛选的生命周期诊断，避免把消息流日志重新打开。
  if (isRendererLoggingDisabled()) return;
  if (isRendererProductionBuild()) {
    writeDesktopLog(level, args);
    return;
  }
  log(level, ...args);
}

export const logger = {
  debug: (...args: unknown[]) => log("debug", ...args),
  info: (...args: unknown[]) => log("info", ...args),
  warn: (...args: unknown[]) => log("warn", ...args),
  error: (...args: unknown[]) => log("error", ...args),
  lifecycle: {
    info: (...args: unknown[]) => lifecycleLog("info", ...args),
    warn: (...args: unknown[]) => lifecycleLog("warn", ...args),
    error: (...args: unknown[]) => lifecycleLog("error", ...args),
  },
  /** 带 traceId 前缀的日志，用于全链路追踪 */
  trace: (traceId: string, level: LogLevel, ...args: unknown[]) => {
    log(level, `[trace:${traceId}]`, ...args);
  },
};

/**
 * 进程内存本地诊断日志的唯一 renderer 出口。
 * 它是 renderer 生产日志策略里的“正式监控链路”例外：生产构建仍经桌面桥落盘（最多每 60s 一行、
 * 有变化才写），Web 端无桥时 no-op。业务模块不得借用它绕过生产门控。
 */
export function logMemoryDiagnostics(line: string): void {
  if (isRendererLoggingDisabled()) return;
  if (writeDesktopLog("info", [line])) return;
  if (!isRendererProductionBuild()) {
    consoleFns.info(formatLogPrefix("ui"), line);
  }
}

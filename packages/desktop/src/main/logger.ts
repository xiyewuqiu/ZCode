import { appendFileSync, mkdirSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createLocalTtftLogQueue, formatTimestamp } from "@zcode/shared";
import { getAppConfigDir, maybeThrowInjectedFsFault } from "@zcode/services/node";
import { isElectronAppPackaged } from "./desktopElectronApp.js";
import { cleanupExpiredLogFiles, LOG_RETENTION_DAYS } from "./logRetention.js";

function getLogDir() {
  const e2eLogDir =
    process.env.ZCODE_ENV === "test" ? process.env.ZCODE_E2E_RUNTIME_LOG_DIR?.trim() : undefined;
  if (e2eLogDir) {
    return e2eLogDir;
  }
  return join(getAppConfigDir(), "logs");
}

function isBrokenPipeError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "EPIPE"
  );
}

function ignoreBrokenPipeStreamError(error: Error): void {
  // WDIO / dev runner 结束后可能先关闭 stdout/stderr 管道，随后主进程日志还在刷新。
  // stream error 是异步事件，try/catch 包 console.log 不一定兜得住；这里统一吞掉 EPIPE。
  if (!isBrokenPipeError(error)) {
    throw error;
  }
}

process.stdout.on("error", ignoreBrokenPipeStreamError);
process.stderr.on("error", ignoreBrokenPipeStreamError);

type LogLevel = "debug" | "info" | "warn" | "error";

function safeConsoleWrite(level: LogLevel, ...args: unknown[]): void {
  const consoleFn =
    level === "error" ? console.error : level === "warn" ? console.warn : console.log;
  try {
    consoleFn(...args);
  } catch (error) {
    // dev 脚本或父终端退出后，Electron main 的 stdout/stderr 管道可能已关闭。
    // 这时 console.* 会抛 EPIPE，不能让日志输出反过来杀掉主进程；文件日志仍会继续写入。
    if (!isBrokenPipeError(error)) {
      throw error;
    }
  }
}

// 日志目录只在模块加载时创建一次；之前每条日志都调用 mkdirSync，命中缓存也要多一次 syscall，
// 在 Explorer 冷启动的生产环境里会被高频 host/browser 日志放大成主线程阻塞。
const LOG_DIR = getLogDir();
mkdirSync(LOG_DIR, { recursive: true });

const ensuredLogDirs = new Set<string>([LOG_DIR]);

function ensureLogDirSync(dir: string): void {
  if (ensuredLogDirs.has(dir)) {
    return;
  }
  mkdirSync(dir, { recursive: true });
  ensuredLogDirs.add(dir);
}

async function ensureLogDir(dir: string): Promise<void> {
  if (ensuredLogDirs.has(dir)) {
    return;
  }
  await mkdir(dir, { recursive: true });
  ensuredLogDirs.add(dir);
}

/**
 * 保留期清理会同步 readdir + unlink 旧日志，属于机会性维护，不能占用启动关键路径。
 * 首窗创建后（15s 空档）再执行；unref 让它既不阻塞退出，也不单独撑住事件循环。
 */
const LOG_RETENTION_START_DELAY_MS = 15_000;
let logRetentionTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
  logRetentionTimer = null;
  const logRetentionResult = cleanupExpiredLogFiles(LOG_DIR);
  if (logRetentionResult.failedFiles.length > 0) {
    safeConsoleWrite(
      "warn",
      `[log-retention] failed to delete expired logs from ${LOG_DIR}:`,
      logRetentionResult.failedFiles,
      `retentionDays=${LOG_RETENTION_DAYS}`,
    );
  }
}, LOG_RETENTION_START_DELAY_MS);
logRetentionTimer.unref?.();

let reportedTtftDrops = 0;
const localTtftLogs = createLocalTtftLogQueue(async (entries, dropped) => {
  const files = new Map<string, string>();
  for (const entry of entries) files.set(entry.path, (files.get(entry.path) ?? "") + entry.line);
  for (const [path, contents] of files) {
    await mkdir(dirname(path), { recursive: true });
    maybeThrowInjectedFsFault({ operation: "appendFile", path });
    const loss =
      dropped > reportedTtftDrops
        ? `[ttft] ${JSON.stringify({ event: "ttft.log.dropped", count: dropped })}\n`
        : "";
    await appendFile(path, loss + contents, "utf8");
    reportedTtftDrops = dropped;
  }
});
export async function flushLocalTtftLogs(): Promise<void> {
  await localTtftLogs.flush();
}

function formatDate(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * 异步批量落盘队列。
 *
 * 每个日志行过去直接 appendFileSync：安装包从 Explorer/开始菜单启动时常带不到 NODE_ENV，
 * debug 闸门失效后协议 chunk、browser/CDP、host relay 每一行都会同步写盘并阻塞主线程。
 * 这里改成 25ms / 64KB 的有界队列：同一事件循环内的多行合并成一次 appendFile，
 * error 保持同步写（崩溃前最后一条必须落盘），队列满时先丢 debug 再让 info/warn 同步兜底。
 */
const LOG_FLUSH_DELAY_MS = 25;
const MAX_PENDING_LOG_CHARS = 64 * 1024;

interface PendingLogLine {
  filePath: string;
  line: string;
}

let pendingLogLines: PendingLogLine[] = [];
let pendingLogChars = 0;
let droppedDebugLines = 0;
let droppedDebugFilePath: string | null = null;
let logFlushTimer: ReturnType<typeof setTimeout> | null = null;
let logFlushChain: Promise<void> = Promise.resolve();

function takePendingLogGroups(): Map<string, string> {
  const groups = new Map<string, string>();
  for (const entry of pendingLogLines) {
    groups.set(entry.filePath, (groups.get(entry.filePath) ?? "") + entry.line);
  }
  const droppedCount = droppedDebugLines;
  const droppedPath = droppedDebugFilePath;
  pendingLogLines = [];
  pendingLogChars = 0;
  droppedDebugLines = 0;
  droppedDebugFilePath = null;
  if (droppedCount > 0 && droppedPath) {
    // 静默丢日志会让人误判"没有输出"，这里留一条可检索的告警，说明丢了什么量级。
    const marker = `[${formatTimestamp(new Date())}] [warn] [pid:${process.pid}] [main] [logger] dropped ${droppedCount} debug lines (log queue full)\n`;
    groups.set(droppedPath, marker + (groups.get(droppedPath) ?? ""));
  }
  return groups;
}

function writeLogLineSync(filePath: string, contents: string): void {
  try {
    ensureLogDirSync(dirname(filePath));
    maybeThrowInjectedFsFault({ operation: "appendFile", path: filePath });
    appendFileSync(filePath, contents);
  } catch {
    // 日志写入失败不应影响应用运行
  }
}

async function writeLogGroupsAsync(groups: Map<string, string>): Promise<void> {
  for (const [filePath, contents] of groups) {
    try {
      await ensureLogDir(dirname(filePath));
      maybeThrowInjectedFsFault({ operation: "appendFile", path: filePath });
      await appendFile(filePath, contents, "utf8");
    } catch {
      // 日志写入失败不应影响应用运行
    }
  }
}

function scheduleLogFlush(): void {
  if (logFlushTimer) {
    return;
  }
  logFlushTimer = setTimeout(() => {
    logFlushTimer = null;
    void flushPendingLogs();
  }, LOG_FLUSH_DELAY_MS);
  // 批处理窗口不应单独维持事件循环（例如仅剩未落盘日志时也不阻止退出）。
  logFlushTimer.unref?.();
}

/** 排队一次异步落盘；写盘串行执行，保证多批次之间的行序与调用顺序一致。 */
function flushPendingLogs(): Promise<void> {
  if (logFlushTimer) {
    clearTimeout(logFlushTimer);
    logFlushTimer = null;
  }
  if (pendingLogLines.length === 0 && droppedDebugLines === 0) {
    return logFlushChain;
  }
  const groups = takePendingLogGroups();
  logFlushChain = logFlushChain.then(() => writeLogGroupsAsync(groups));
  return logFlushChain;
}

function enqueueLogLine(level: LogLevel, filePath: string, line: string): void {
  // error 必须立即落盘：进程可能马上崩溃或退出，异步队列没有机会再刷。
  if (level === "error") {
    writeLogLineSync(filePath, line);
    return;
  }
  if (pendingLogChars + line.length > MAX_PENDING_LOG_CHARS) {
    // 队列满时优先保 debug 之外的日志；debug 已经是最可重放、最不关键的一档。
    if (level === "debug") {
      droppedDebugLines += 1;
      droppedDebugFilePath = filePath;
      return;
    }
    writeLogLineSync(filePath, line);
    return;
  }
  pendingLogLines.push({ filePath, line });
  pendingLogChars += line.length;
  scheduleLogFlush();
}

/** 退出屏障里使用：尽量排空队列，但用上限约束，避免磁盘慢时放大退出时间。 */
export async function flushMainLogs(options: { timeoutMs?: number } = {}): Promise<void> {
  const timeoutMs = Math.max(options.timeoutMs ?? 500, 0);
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<void>((resolve) => {
    timeoutHandle = setTimeout(resolve, timeoutMs);
    timeoutHandle.unref?.();
  });
  await Promise.race([flushPendingLogs(), timeout]);
  if (timeoutHandle) {
    clearTimeout(timeoutHandle);
  }
}

/** 立即退出（app.exit）前的最后兜底：清掉定时器并按当前队列同步写盘。 */
export function flushMainLogsSync(): void {
  if (logFlushTimer) {
    clearTimeout(logFlushTimer);
    logFlushTimer = null;
  }
  if (logRetentionTimer) {
    clearTimeout(logRetentionTimer);
    logRetentionTimer = null;
  }
  const groups = takePendingLogGroups();
  for (const [filePath, contents] of groups) {
    writeLogLineSync(filePath, contents);
  }
}

function write(level: LogLevel, source: string, ...args: unknown[]) {
  const now = new Date();
  const ts = formatTimestamp(now);
  const pid = process.pid;
  const message = args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
  const line = `[${ts}] [${level}] [pid:${pid}] [${source}] ${message}\n`;
  const logDir = getLogDir();
  const filePath = join(logDir, `${formatDate(now)}.log`);
  // TTFT 会经过 renderer IPC 和 host relay；只分流专用标记，避免观测同步写盘拖慢被测链路。
  if (message.includes("[ttft] ")) {
    localTtftLogs.enqueue({ path: filePath, line });
    return;
  }

  // 同时保留 console 输出，方便开发调试；console 也加时间戳和 PID，与文件格式对齐
  safeConsoleWrite(level, `[${ts}] [pid:${pid}] [${source}]`, ...args);
  enqueueLogLine(level, filePath, line);
}

function writeDedicated(filePrefix: string, level: LogLevel, source: string, ...args: unknown[]) {
  const now = new Date();
  const ts = formatTimestamp(now);
  const pid = process.pid;
  const message = args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ");
  const line = `[${ts}] [${level}] [pid:${pid}] [${source}] ${message}\n`;
  // Bugfix: 远控 relay trace 与主日志混放时，目录内文件会快速增多，人工排查不直观。
  // 这里把高频 trace 分流到 logs 子目录，避免影响主日志浏览与导出定位。
  const filePath = join(getLogDir(), "web-remote-control", `${filePrefix}-${formatDate(now)}.log`);
  enqueueLogLine(level, filePath, line);
}

/**
 * debug 是否落盘只看有效运行形态，不能再用 NODE_ENV：
 * - 安装包从 Explorer / 开始菜单启动时没有 NODE_ENV，旧判断会让 debug 在生产常开；
 * - dev 脚本又常把 NODE_ENV 设为 production，旧判断反而会关掉本地调试日志。
 * Main 的有效运行环境就是 desktopRuntimeEnv（未打包=development，打包=production），
 * 它与 Main 下发给 Host/Agent 的 ZCODE_RUNTIME_ENV 同值；这里直接用同一个判据源
 * （services 的 isEffectiveDevelopmentNodeEnv 没有从 @zcode/services/node 导出）。
 */
const debugLoggingEnabled = !isElectronAppPackaged();

/**
 * main 进程日志，默认写入 ~/.zcode/v2/logs/YYYY-MM-DD.log；E2E 测试使用 worker 专属目录。
 * 同时保留 console 输出方便开发调试
 */
export const logger = {
  // 高频 browser/CDP 等协议细节只在本地开发记录，避免生产日志量与命令流同数量级。
  debug: (...args: unknown[]) => {
    if (debugLoggingEnabled) {
      write("debug", "main", ...args);
    }
  },
  info: (...args: unknown[]) => write("info", "main", ...args),
  warn: (...args: unknown[]) => write("warn", "main", ...args),
  error: (...args: unknown[]) => write("error", "main", ...args),

  /** renderer 日志通过 IPC 传入后调用此方法写入同一文件 */
  fromRenderer: (level: LogLevel, args: unknown[]) => write(level, "renderer", ...args),
};

/**
 * Web remote control relay message trace 专用日志。
 * 仅用于高频链路排障，独立落盘避免淹没主日志文件。
 */
export const webRemoteControlRelayLogger = {
  info: (...args: unknown[]) =>
    writeDedicated("web-remote-control-relay", "info", "web-remote-control-relay", ...args),
  warn: (...args: unknown[]) =>
    writeDedicated("web-remote-control-relay", "warn", "web-remote-control-relay", ...args),
  error: (...args: unknown[]) =>
    writeDedicated("web-remote-control-relay", "error", "web-remote-control-relay", ...args),
};

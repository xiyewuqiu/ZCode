// ============================================================
// Context Engine Registry - per-workspace lazy lifecycle
// ============================================================
// 约束：
// - 模块加载时不创建引擎、不扫描工作区；第一次工具调用才创建。
// - 每个 workspace 一个引擎、一个独立缓存目录，用户之间不共享全局单例。
// - 进程退出时尽力释放；运行期释放由宿主显式调用 disposeContextEngines。

import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  createContextEngine,
  type ContextEngine,
  type ContextEngineLogger,
} from "@zcode/context-engine";
import type { Logger } from "@zcode/contracts";
import type { ToolExecutionContext } from "../tool/types.js";

const CONTEXT_INDEX_DIR_NAME = "context-index";
const CACHE_KEY_LENGTH = 16;

type ContextEngineContext = Pick<
  ToolExecutionContext,
  "workspaceRoot" | "memoryRoot" | "logger"
>;

const registry = new Map<string, ContextEngine>();
let exitHookInstalled = false;

/**
 * 取当前 workspace 的引擎（按需创建）。
 *
 * 缓存根目录优先取会话的 memoryRoot（它已经是按用户/项目隔离的持久目录）；
 * 没有 memoryRoot 时退回 ZCODE_DATA_BASE_DIR，再退回 ~/.zcode/v2。
 * 缓存目录仍按 workspace 路径再做一层 hash 隔离。
 */
export function getContextEngine(context: ContextEngineContext): ContextEngine {
  if (context.workspaceRoot.trim().length === 0) {
    throw new Error("workspaceRoot is required to create a context engine");
  }
  const workspacePath = resolve(context.workspaceRoot);
  const existing = registry.get(workspacePath);
  if (existing) {
    return existing;
  }

  const cacheDir = resolveContextIndexCacheDir(
    workspacePath,
    resolveContextIndexBaseDir(context),
  );
  const logger = createEngineLogger(context.logger);
  const engine = createContextEngine({
    cacheDir,
    ...(logger === undefined ? {} : { logger }),
  });
  registry.set(workspacePath, engine);
  installExitHook();
  return engine;
}

/** 只读查看已创建的引擎，不触发创建或索引。供后续缓存注入等旁路使用。 */
export function peekContextEngine(workspaceRoot: string): ContextEngine | undefined {
  return registry.get(resolve(workspaceRoot));
}

/**
 * 释放全部已创建引擎。清空注册表后新调用会重新创建，
 * 因此运行期释放不会把之后的工具调用永久锁死。
 */
export async function disposeContextEngines(): Promise<void> {
  const engines = [...registry.values()];
  registry.clear();
  await Promise.all(
    engines.map(async (engine) => {
      try {
        await engine.dispose();
      } catch {
        // 退出路径尽力而为：单个 workspace 的释放失败不阻塞其他 workspace。
      }
    }),
  );
}

export function resolveContextIndexBaseDir(
  context: Pick<ContextEngineContext, "memoryRoot">,
): string {
  const memoryRoot = context.memoryRoot?.trim();
  if (memoryRoot) {
    return resolve(memoryRoot);
  }
  const envBaseDir = process.env.ZCODE_DATA_BASE_DIR?.trim();
  if (envBaseDir) {
    return resolve(envBaseDir);
  }
  return join(homedir(), ".zcode", "v2");
}

/** 缓存目录：`<baseDir>/context-index/<sha256(workspacePath).slice(0,16)>`。 */
export function resolveContextIndexCacheDir(
  workspacePath: string,
  baseDir: string,
): string {
  const key = createHash("sha256")
    .update(resolve(workspacePath))
    .digest("hex")
    .slice(0, CACHE_KEY_LENGTH);
  return join(baseDir, CONTEXT_INDEX_DIR_NAME, key);
}

function installExitHook(): void {
  if (exitHookInstalled) {
    return;
  }
  exitHookInstalled = true;
  process.once("exit", () => {
    void disposeContextEngines();
  });
}

function createEngineLogger(logger: Logger | undefined): ContextEngineLogger | undefined {
  if (!logger) {
    return undefined;
  }
  return {
    debug: (...args) => logger.debug(formatEngineLogArgs(args)),
    warn: (...args) => logger.warn(formatEngineLogArgs(args)),
  };
}

function formatEngineLogArgs(args: readonly unknown[]): string {
  return args
    .map((arg) => {
      if (typeof arg === "string") return arg;
      if (arg instanceof Error) return arg.message;
      return String(arg);
    })
    .join(" ");
}

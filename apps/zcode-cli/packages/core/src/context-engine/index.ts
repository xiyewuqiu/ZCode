// ============================================================
// Context Engine Registry - per-workspace lazy lifecycle
// ============================================================
// 约束：
// - 模块加载时不创建引擎、不扫描工作区；第一次工具调用才创建。
// - 每个 workspace 一个引擎、一个独立缓存目录，用户之间不共享全局单例。
// - 进程退出时尽力释放；运行期释放由宿主显式调用 disposeContextEngines。

import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import {
  createContextEngine,
  type ContextEngine,
  type ContextEngineLogger,
  type ContextEngineRetrievalConfig,
} from "@zcode/context-engine";
export {
  AGENTIC_ENHANCE_CONTEXT_TOOLS,
  AGENTIC_EXPLORE_SYSTEM_INSTRUCTION,
  AGENTIC_FINAL_DRAFT_INSTRUCTION,
  FAST_ENHANCE_SYSTEM_INSTRUCTION,
  PROMPT_ENHANCE_ANCHOR_LIMIT,
  PROMPT_ENHANCE_LINEAGE_LIMIT,
  PROMPT_ENHANCE_MAX_AGENTIC_HOPS,
  PROMPT_ENHANCE_REPO_MAP_TOKENS,
  PROMPT_ENHANCE_SNIPPET_MAX_CHARS,
  buildEnhanceInitialUserMessage,
  chooseEnhanceStrategy,
  clampEnhanceText,
  collectEnhanceFocusFiles,
  collectUsedExternalSources,
  extractEnhanceToolQueryPreview,
  formatEnhanceAnchor,
  formatEnhanceLineage,
  guardEnhanceCitations,
  normalizeEnhanceToolCalls,
  normalizeExternalSources,
  recordEnhanceAnchorEvidence,
  recordEnhanceRangeEvidence,
  recordEnhanceUrlEvidence,
  retrieveExternalEvidence,
  type EnhanceEvidenceTracker,
} from "@zcode/context-engine";
import {
  ZCODE_CONTEXT_INDEX_ROOT_ENV,
  resolveSharedContextIndexRootDir,
} from "@zcode/shared/node";
import type { Logger } from "@zcode/contracts";
import type { ToolExecutionContext } from "../tool/types.js";

const CONTEXT_INDEX_DIR_NAME = "context-index";
const CACHE_KEY_LENGTH = 16;

type ContextEngineContext = Pick<
  ToolExecutionContext,
  "workspaceRoot" | "memoryRoot" | "logger"
>;

const registry = new Map<string, ContextEngine>();
let activeRetrievalConfig: ContextEngineRetrievalConfig | undefined;
let exitHookInstalled = false;

/** 更新进程级语义向量/Rerank/摘要检索配置，并同步热生效到全部已创建工作区引擎。 */
export function configureContextEngineRetrieval(config: ContextEngineRetrievalConfig): void {
  activeRetrievalConfig = {
    ...activeRetrievalConfig,
    ...config,
  };
  for (const engine of registry.values()) {
    engine.updateRetrievalConfig(config);
  }
}

/**
 * 取当前 workspace 的引擎（按需创建）。
 *
 * 缓存根目录优先与 Host 共享 ZCODE_CONTEXT_INDEX_ROOT；独立 CLI 运行时则复用
 * `{ZCODE_DATA_BASE_DIR | homedir}/.zcode/v2/context-index`，保证 Host 与 CLI 共用同一份 `context-v2.sqlite`。
 * 仅当未注入 ZCODE_CONTEXT_INDEX_ROOT 且显式指定了隔离 `memoryRoot`（如沙箱测试）时，才落盘在 memoryRoot 下。
 * `ContextIndexer` 内部会对每个 workspace 路径再做 sha256(16) 子目录隔离。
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

  const cacheDir = resolveContextIndexRootForContext(context);
  const logger = createEngineLogger(context.logger);
  const engine = createContextEngine({
    cacheDir,
    ...(logger === undefined ? {} : { logger }),
    ...activeRetrievalConfig,
  });
  registry.set(workspacePath, engine);
  installExitHook();
  return engine;
}

/** 只读查看已创建的引擎，不触发创建或索引。供文件写工具增量重索等旁路使用。 */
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

function resolveContextIndexRootForContext(
  context: Pick<ContextEngineContext, "memoryRoot">,
): string {
  const explicitSharedRoot = process.env[ZCODE_CONTEXT_INDEX_ROOT_ENV]?.trim();
  if (explicitSharedRoot) {
    return resolve(explicitSharedRoot);
  }
  const memoryRoot = context.memoryRoot?.trim();
  if (memoryRoot) {
    return join(resolve(memoryRoot), CONTEXT_INDEX_DIR_NAME);
  }
  return resolveSharedContextIndexRootDir({ env: process.env });
}

export function resolveContextIndexBaseDir(
  context: Pick<ContextEngineContext, "memoryRoot">,
): string {
  const explicitSharedRoot = process.env[ZCODE_CONTEXT_INDEX_ROOT_ENV]?.trim();
  if (explicitSharedRoot) {
    return resolve(explicitSharedRoot, "..");
  }
  const memoryRoot = context.memoryRoot?.trim();
  if (memoryRoot) {
    return resolve(memoryRoot);
  }
  return resolve(resolveSharedContextIndexRootDir({ env: process.env }), "..");
}

/** 缓存目录：`<rootDir>/<sha256(canonicalWorkspacePath).slice(0,16)>`。 */
export function resolveContextIndexCacheDir(
  workspacePath: string,
  baseDir: string,
): string {
  const resolved = resolve(workspacePath);
  const canonical = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const key = createHash("sha256")
    .update(canonical)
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

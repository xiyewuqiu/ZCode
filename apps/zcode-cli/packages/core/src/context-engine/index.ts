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
  isIndexEnabled,
  setIndexEnabled,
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
  buildEnhanceCitationRecoveryInstruction,
  buildEnhanceInitialUserMessage,
  chooseEnhanceStrategy,
  clampEnhanceText,
  collectEnhanceFocusFiles,
  collectUsedExternalSources,
  createEnhanceDeltaCoalescer,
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
/** 每个已创建引擎使用的索引根：peek 时据此重新校验开关（会话中途可能被关闭）。 */
const engineIndexRoots = new Map<string, string>();
let activeRetrievalConfig: ContextEngineRetrievalConfig | undefined;
let exitHookInstalled = false;

/**
 * 索引未启用时抛出的类型化错误（v3 M4：默认关闭）。
 *
 * 为什么要类型化：五个只读工具都靠 `catch` engine 创建失败来降级；如果这里只抛普通
 * `Error`，工具只能回一句「引擎不可用」，模型无法区分「仓库太大炸了」和「用户没开」。
 * 带上 `code: "index_disabled"` 后，handler 能给出一行可执行提示（去设置页开启 /
 * 改用 Grep），同时保持抛错路径足够便宜——不创建引擎、不碰 SQLite。
 */
export class ContextIndexDisabledError extends Error {
  readonly code = "index_disabled" as const;

  constructor(workspacePath: string) {
    super(
      `the code index is disabled for ${workspacePath}; enable it in Settings → Context Engine, or use Grep/Read`,
    );
    this.name = "ContextIndexDisabledError";
  }
}

/**
 * 判别「索引被用户关闭」。既认 instanceof 也认 `code`：
 * 打包产物/测试里可能同时存在多份模块实例，单靠 instanceof 会漏判。
 */
export function isContextIndexDisabledError(error: unknown): boolean {
  if (error instanceof ContextIndexDisabledError) return true;
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "index_disabled"
  );
}

/** 该工作区是否已在索引根注册表里启用（只读开关文件，不创建引擎）。 */
export function isContextIndexEnabledForWorkspace(
  context: Pick<ContextEngineContext, "workspaceRoot" | "memoryRoot">,
): boolean {
  if (!context.workspaceRoot.trim()) return false;
  return isIndexEnabled(
    resolveContextIndexRootForContext(context),
    resolve(context.workspaceRoot),
  );
}

/**
 * 写工作区开关（测试与 TUI/CLI 本地开启用）。
 *
 * 桌面端由 Host 的 `enableIndex` 负责；CLI 侧只暴露这一个最小写面，
 * 方便回归测试准备「已启用」状态，不复制 Host 的构建/监听编排。
 */
export async function setContextIndexEnabledForWorkspace(
  context: Pick<ContextEngineContext, "workspaceRoot" | "memoryRoot">,
  enabled: boolean,
): Promise<void> {
  await setIndexEnabled(
    resolveContextIndexRootForContext(context),
    resolve(context.workspaceRoot),
    enabled,
  );
}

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
  const cacheDir = resolveContextIndexRootForContext(context);
  // 默认关闭（v3 M4 产品硬约束）：打开项目、查询状态、模型随手调一次工具都不代表
  // 用户同意建库。开关只认索引根注册表；未启用就在这里抛类型化错误——
  // 不创建引擎、不打开 SQLite，工具侧用一行提示让模型改走 Grep/Read。
  if (!isIndexEnabled(cacheDir, workspacePath)) {
    throw new ContextIndexDisabledError(workspacePath);
  }
  const existing = registry.get(workspacePath);
  if (existing) {
    return existing;
  }

  const logger = createEngineLogger(context.logger);
  const engine = createContextEngine({
    cacheDir,
    ...(logger === undefined ? {} : { logger }),
    ...activeRetrievalConfig,
  });
  registry.set(workspacePath, engine);
  engineIndexRoots.set(workspacePath, cacheDir);
  installExitHook();
  return engine;
}

/**
 * 只读查看已创建的引擎，不触发创建或索引。供文件写工具增量重索等旁路使用。
 *
 * 额外校验开关：用户在同一会话里把索引关掉后，已驻留引擎不能再参与增量重索，
 * 否则「关闭索引」只停住了工具调用，文件一改照样写库。
 */
export function peekContextEngine(workspaceRoot: string): ContextEngine | undefined {
  const key = resolve(workspaceRoot);
  const engine = registry.get(key);
  if (!engine) return undefined;
  const indexRoot = engineIndexRoots.get(key);
  if (indexRoot && !isIndexEnabled(indexRoot, key)) return undefined;
  return engine;
}

/**
 * 释放全部已创建引擎。清空注册表后新调用会重新创建，
 * 因此运行期释放不会把之后的工具调用永久锁死。
 */
export async function disposeContextEngines(): Promise<void> {
  const engines = [...registry.values()];
  registry.clear();
  engineIndexRoots.clear();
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

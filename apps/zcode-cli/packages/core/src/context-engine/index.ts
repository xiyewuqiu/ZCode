// ============================================================
// Context Engine Registry - per-workspace lazy lifecycle
// ============================================================
// 约束：
// - 模块加载时不创建引擎、不扫描工作区；第一次工具调用才创建。
// - 每个索引根内按工作区身份与实际路径隔离引擎；同一路径跨根不能复用。
// - 进程退出时尽力释放；运行期释放由宿主显式调用 disposeContextEngines。

import { dirname, join, resolve } from "node:path";
import {
  createContextEngine,
  getIndexEnablementId,
  isContextIndexLifecycle,
  resolveWorkspaceIndexKey,
  setIndexEnabled,
  type ContextEngine,
  type ContextEngineLogger,
  type ContextEngineRetrievalConfig,
  type ContextIndexLifecycle,
} from "@zcode/context-engine";
import { isRemoteWorkspaceIdentity } from "@zcode/shared";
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
  classifyPromptEnhanceIndexStatus,
  buildEnhanceInitialUserMessage,
  chooseEnhanceStrategy,
  clampEnhanceText,
  collectEnhanceFocusFiles,
  collectUsedExternalSources,
  createEnhanceDeltaCoalescer,
  createPromptEnhanceRunner,
  enhanceWorkspaceFile,
  type PromptEnhanceSlice,
  extractEnhanceToolQueryPreview,
  formatEnhanceAnchor,
  formatEnhanceLineage,
  formatPromptEnhanceIndexFallback,
  guardEnhanceCitations,
  normalizeEnhanceToolCalls,
  normalizeEvidencePath,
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
type LegacyIndexRootContext = Pick<ToolExecutionContext, "memoryRoot">;
type IndexRootContext = LegacyIndexRootContext & Pick<ToolExecutionContext, "contextIndexRoot">;
type LegacyIndexContext = LegacyIndexRootContext & Pick<ToolExecutionContext, "workspaceRoot">;
type IndexContext = IndexRootContext &
  Pick<ToolExecutionContext, "workspaceRoot" | "workspaceIdentity" | "remoteSessionId">;
type LegacyContextEngineContext = LegacyIndexContext & Pick<ToolExecutionContext, "logger">;
type ContextEngineContext = IndexContext & Pick<ToolExecutionContext, "logger">;

const MAX_WORKSPACE_ENGINES = 8;

/**
 * 注册表只保存「当前代」；被摘下的代放在 retiredEntries 中，直到所有已借用调用归还。
 * 不能用一个 Map<string, ContextEngine> 糊过去：跨进程关/开后，旧实例仍可能在后台写库。
 */
interface EngineTarget {
  key: string;
  indexRoot: string;
  workspacePath: string;
  /** 开关和 SQLite 均归当前 Host 的实际目录；连接代只参与驻留实例匹配。 */
  storageKey: string;
  remote: boolean;
}

interface RegisteredEngine extends EngineTarget {
  engine: ContextEngine;
  exposedEngine: ContextEngine;
  logger?: ContextEngineLogger;
  enablementId: string;
  active: number;
  lastUsed: number;
  retired: boolean;
  disposePromise?: Promise<void>;
  resolveIdle?: () => void;
}

// 只按路径缓存会在切根后通过新根的开关，却继续读写旧根的 SQLite。
const registry = new Map<string, RegisteredEngine>();
const retiredEntries = new Set<RegisteredEngine>();
// 外部传回的旧 facade 只能通过原注册表借用，不能被当成独立注入的引擎绕过代号和身份。
const managedFacades = new WeakSet<ContextEngine>();

/** 同一根的开关写入按顺序提交，避免本进程的禁用/重新启用逆序摘错实例。 */
const enablementQueues = new Map<string, Promise<void>>();
let activeRetrievalConfig: ContextEngineRetrievalConfig | undefined;
let usageClock = 0;
let exitHookInstalled = false;
let disposeInFlight: Promise<void> | undefined;

/** 注册表正在释放；同步 get 无法等待，所以明确拒绝新借用，避免新旧代交叉写库。 */
export class ContextEngineRegistryDisposingError extends Error {
  readonly code = "context_engine_registry_disposing" as const;

  constructor() {
    super("the context engine registry is disposing; retry after cleanup completes");
    this.name = "ContextEngineRegistryDisposingError";
  }
}

/** 已从当前表摘下的引擎不能再接新调用。 */
export class ContextEngineRetiredError extends Error {
  readonly code = "context_engine_retired" as const;

  constructor(workspacePath: string) {
    super(`the context engine is retired for ${workspacePath}; retry with the current workspace generation`);
    this.name = "ContextEngineRetiredError";
  }
}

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
export function isContextIndexEnabledForWorkspace(context: LegacyIndexContext): boolean;
export function isContextIndexEnabledForWorkspace(context: IndexContext): boolean;
export function isContextIndexEnabledForWorkspace(context: IndexContext): boolean {
  if (!isWorkspacePath(context.workspaceRoot)) return false;
  return currentEnablement(resolveTarget(context)) !== undefined;
}

/**
 * 写工作区开关（测试与 TUI/CLI 本地开启用）。
 *
 * 桌面端由 Host 的 `enableIndex` 负责；CLI 侧只暴露这一个最小写面，
 * 方便回归测试准备「已启用」状态，不复制 Host 的构建/监听编排。
 */
export function setContextIndexEnabledForWorkspace(
  context: LegacyIndexContext,
  enabled: boolean,
): Promise<void>;
export function setContextIndexEnabledForWorkspace(
  context: IndexContext,
  enabled: boolean,
): Promise<void>;
export function setContextIndexEnabledForWorkspace(
  context: IndexContext,
  enabled: boolean,
): Promise<void> {
  if (!isWorkspacePath(context.workspaceRoot)) {
    return Promise.reject(new Error("workspaceRoot is required to set index status"));
  }
  if (disposeInFlight) return Promise.reject(new ContextEngineRegistryDisposingError());
  // 排队前固定授权目标。调用方可复用 context，不能在写锁前后分别读到两个工作区或连接。
  const target = resolveTarget(context);
  const { indexRoot, workspacePath } = target;
  const rootKey = canonicalPath(indexRoot);
  const previous = enablementQueues.get(rootKey) ?? Promise.resolve();
  const operation = previous
    .catch(() => undefined)
    .then(async () => {
      await setIndexEnabled(indexRoot, workspacePath, enabled);
      // 锁释放后可能已经有其他窗口重新启用；按磁盘当前代摘旧实例，不能按命令参数误杀新代。
      // 只等空闲项，仍在借用的查询在最后一次归还时释放。
      const closing: Promise<void>[] = [];
      currentEnablement(target, closing);
      await Promise.all(closing);
    });
  let tracked: Promise<void>;
  tracked = operation.finally(() => {
    if (enablementQueues.get(rootKey) === tracked) {
      enablementQueues.delete(rootKey);
    }
  });
  enablementQueues.set(rootKey, tracked);
  return tracked;
}

/** 更新进程级语义向量/Rerank/摘要检索配置，并同步热生效到全部已创建工作区引擎。 */
export function configureContextEngineRetrieval(config: ContextEngineRetrievalConfig): void {
  if (disposeInFlight) throw new ContextEngineRegistryDisposingError();
  activeRetrievalConfig = {
    ...activeRetrievalConfig,
    ...config,
  };
  for (const entry of [...registry.values()]) {
    // 配置更新也可能触发同步状态回调和 LRU，须在归还前一直持有这次借用。
    if (!isEntryGenerationCurrent(entry)) continue;
    withBorrow(entry, () => entry.engine.updateRetrievalConfig(config));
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
export function getContextEngine(context: LegacyContextEngineContext): ContextEngine;
export function getContextEngine(context: ContextEngineContext): ContextEngine;
export function getContextEngine(context: ContextEngineContext): ContextEngine {
  if (disposeInFlight) {
    throw new ContextEngineRegistryDisposingError();
  }
  if (!isWorkspacePath(context.workspaceRoot)) {
    throw new Error("workspaceRoot is required to create a context engine; pass a path, not an identity");
  }

  const target = resolveTarget(context);
  const enablementId = currentEnablement(target);
  // 摘旧代会同步触发取消监听器；若监听器进入了全局关闭，本次 get 也必须停止。
  if (disposeInFlight) throw new ContextEngineRegistryDisposingError();
  // 仅开关注册表能授权；关闭时不创建引擎、不打开 SQLite。
  if (enablementId === undefined) throw new ContextIndexDisabledError(target.workspacePath);
  const existing = registry.get(target.key);
  if (existing) {
    existing.lastUsed = ++usageClock;
    return existing.exposedEngine;
  }

  const logger = createEngineLogger(context.logger);
  let owner: RegisteredEngine | undefined;
  // 两种后台通知都可能在换代后迟到。不能仅凭路径命中就让旧回调裁剪新一代的缓存。
  const onUpdate = (path: string) => {
    if (owner && matchesWorkspace(owner, path) && isEntryGenerationCurrent(owner)) trimEngines();
  };
  const engine = createContextEngine(
    {
      cacheDir: target.indexRoot,
      ...(logger === undefined ? {} : { logger }),
      ...activeRetrievalConfig,
      onDidUpdateStatus: onUpdate,
      lineage: { onDidUpdate: onUpdate },
    },
    // 后台摘要/向量可能比前台借用活得久；每次写入前同时复核实例所有权和磁盘授权代。
    () => owner !== undefined && isEntryGenerationCurrent(owner),
  );
  const entry: RegisteredEngine = {
    ...target,
    engine,
    get exposedEngine(): ContextEngine { return facade; },
    ...(logger ? { logger } : {}),
    enablementId,
    active: 0,
    lastUsed: ++usageClock,
    retired: false,
  };
  const facade = createEngineFacade(entry);
  managedFacades.add(facade);
  owner = entry;
  registry.set(entry.key, entry);
  // 修复原因：只在状态回调中裁剪会让连续打开多个冷工作区的实例数无界增长；
  // 创建完成即按最近使用时间淘汰空闲代，不能淘汰仍有查询/后台任务的借用代。
  trimEngines();
  installExitHook();
  return entry.exposedEngine;
}

/**
 * 只读查看已创建的引擎，不触发创建或索引。供文件写工具增量重索等旁路使用。
 *
 * 额外校验开关和 enablementId：用户在同一会话或另一个进程里把索引关掉再重新打开后，
 * 已驻留引擎也不能参与增量重索；否则「关闭索引」只是表面上停住了工具调用，旧代后台仍会写库。
 */
export function peekContextEngine(workspaceRoot: string): ContextEngine | undefined;
export function peekContextEngine(input: IndexContext, injected?: InjectedEngine): ContextEngine | undefined;
export function peekContextEngine(
  input: IndexContext | string,
  injected?: InjectedEngine,
): ContextEngine | undefined {
  const context: IndexContext = typeof input === "string" ? { workspaceRoot: input } : input;
  // 没有任何候选时，状态读者自行读一次开关即可，避免冷轮询重复同步读文件。
  if (disposeInFlight || (!registry.size && !injected) || !isWorkspacePath(context.workspaceRoot)) return undefined;
  const target = resolveTarget(context);
  if (typeof input === "string") {
    // 旧签名没有根/身份/连接代，不能借用只有远端身份、尚无连接 ID 的实例，也不猜测多根候选。
    const local = [...registry.values()].filter(
      (entry) => !entry.remote && matchesWorkspace(entry, target.workspacePath),
    );
    if (local.length !== 1 || local[0]?.key !== target.key) return undefined;
  }
  const enablementId = currentEnablement(target);
  if (disposeInFlight || enablementId === undefined) return undefined;
  const entry = registry.get(target.key);
  if (entry) {
    entry.lastUsed = ++usageClock;
    return entry.exposedEngine;
  }
  // 只接受组合根在本次启用期间绑定的独立实例。注册表 facade 若未精确命中，就已退休或属于别的目标。
  if (injected?.enablementId === enablementId && !managedFacades.has(injected.engine)) {
    return injected.engine;
  }
  return undefined;
}

interface InjectedEngine {
  engine: ContextEngine;
  enablementId: string | undefined;
}

/**
 * 释放全部已创建引擎。清空注册表后新调用会重新创建，
 * 但释放进行中明确拒绝新借用；重复调用等待同一 Promise，避免同一句柄 dispose 两次。
 */
export function disposeContextEngines(): Promise<void> {
  if (disposeInFlight) return disposeInFlight;
  // cancel 会同步通知 AbortSignal 监听者；必须在第一条通知前发布唯一的关闭承诺并封住准入。
  const closing = Promise.withResolvers<void>();
  disposeInFlight = closing.promise;
  removeExitHook();
  activeRetrievalConfig = undefined;
  const entries = [...registry.values(), ...retiredEntries];
  const pending = [...enablementQueues.values(), ...entries.map(retireEntry)];
  void Promise.allSettled(pending).then((results) => {
    const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    disposeInFlight = undefined;
    if (errors.length) closing.reject(new AggregateError(errors, "Failed to release context engines"));
    else closing.resolve();
  });
  return closing.promise;
}

function resolveContextIndexRootForContext(context: IndexRootContext): {
  indexRoot: string;
} {
  // 兼容直接调用 core 的隔离环境。生产入口传完整共享根，不把会话记忆目录当索引根。
  const memoryRoot = context.memoryRoot?.trim();
  if (
    memoryRoot &&
    !context.contextIndexRoot?.trim() &&
    !process.env[ZCODE_CONTEXT_INDEX_ROOT_ENV]?.trim()
  ) {
    return { indexRoot: resolve(memoryRoot, CONTEXT_INDEX_DIR_NAME) };
  }
  return {
    indexRoot: resolveSharedContextIndexRootDir({ contextIndexRoot: context.contextIndexRoot }),
  };
}

export function resolveContextIndexBaseDir(context: LegacyIndexRootContext): string;
export function resolveContextIndexBaseDir(context: IndexRootContext): string;
export function resolveContextIndexBaseDir(context: IndexRootContext): string {
  return dirname(resolveContextIndexRootForContext(context).indexRoot);
}

/** 兼容旧的 baseDir 调用：`<baseDir>/context-index/<workspaceKey>`。 */
export function resolveContextIndexCacheDir(workspacePath: string, baseDir: string): string {
  return join(baseDir, CONTEXT_INDEX_DIR_NAME, resolveWorkspaceIndexKey(workspacePath));
}

function isWorkspacePath(path: string): boolean {
  return typeof path === "string" && Boolean(path.trim()) && !isRemoteWorkspaceIdentity(path.trim());
}

function canonicalPath(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function resolveTarget(context: IndexContext): EngineTarget {
  const { indexRoot } = resolveContextIndexRootForContext(context);
  const identity = context.workspaceIdentity?.trim() || "";
  const session = context.remoteSessionId?.trim() || "";
  // 远端冷恢复时可能先有身份、后有连接。控制端不得用本机大小写规则合并这类路径。
  const remote = Boolean(session) || isRemoteWorkspaceIdentity(identity);
  const workspacePath = remote ? context.workspaceRoot : resolve(context.workspaceRoot);
  const pathKey = remote ? workspacePath : canonicalPath(workspacePath);
  const rootKey = canonicalPath(indexRoot);
  return {
    indexRoot,
    workspacePath,
    remote,
    key: JSON.stringify([rootKey, identity || pathKey, pathKey, session]),
    // 磁盘授权随所属 Host 的根和实际目录；不能把连接 ID 或工作区身份当作文件路径。
    storageKey: JSON.stringify([rootKey, resolveWorkspaceIndexKey(workspacePath)]),
  };
}

function matchesWorkspace(target: EngineTarget, path: string): boolean {
  if (!isWorkspacePath(path)) return false;
  return target.remote
    ? path === target.workspacePath
    : canonicalPath(resolve(path)) === canonicalPath(target.workspacePath);
}

function isEntryEvictable(entry: RegisteredEngine): boolean {
  if (entry.retired || entry.active !== 0) return false;
  try {
    // 外部撤销即使没有新的 get/peek，也要让 LRU 清理掉旧代，避免后台缓存继续驻留。
    if (!isEntryGenerationCurrent(entry)) return false;
    // 旧实例全忙时，新取出的实例可能是唯一空闲项。不能在 get 返回前或首次状态探测
    // 归还时就退休它；等较早借用归还再裁剪，授权撤销仍优先于这层保护。
    if (entry.lastUsed === usageClock) return false;
    const status = entry.engine.getStatus(entry.workspacePath);
    // 代码完成后向量仍可继续补算，不能把这时的引擎当成空闲项淘汰。
    return !status.indexing && !status.vectorIndexing && !entry.engine.getLineageStatus(entry.workspacePath).indexing;
  } catch {
    // 状态读取失败时不擅自淘汰；显式关闭/释放路径仍会负责回收它。
    return false;
  }
}

function trimEngines(): void {
  if (registry.size <= MAX_WORKSPACE_ENGINES) return;
  const candidates = [...registry.values()]
    .filter((entry) => isEntryEvictable(entry))
    .sort((left, right) => left.lastUsed - right.lastUsed);
  for (const entry of candidates) {
    if (registry.size <= MAX_WORKSPACE_ENGINES) break;
    void retireEntry(entry);
  }
}

function currentEnablement(target: EngineTarget, closing?: Promise<void>[]): string | undefined {
  const id = getIndexEnablementId(target.indexRoot, target.workspacePath);
  // 同一份开关可能对应多个连接代或身份的驻留实例。只撤销该磁盘目标上代号不符的实例，
  // 不能因为本次 peek 的精确 key 未命中，就漏掉仍在后台运行的旧代。
  for (const entry of [...registry.values()]) {
    if (entry.storageKey !== target.storageKey || entry.enablementId === id) continue;
    const pending = retireEntry(entry);
    if (entry.active === 0) closing?.push(pending);
  }
  return id;
}

function retireEntry(entry: RegisteredEngine): Promise<void> {
  if (entry.disposePromise) return entry.disposePromise;
  entry.retired = true;
  if (registry.get(entry.key) === entry) registry.delete(entry.key);
  retiredEntries.add(entry);
  // 先摘表、再打断任务；关闭句柄必须等借用归零，且旧代 finally 不能删掉同键新代。
  const idle = entry.active === 0
    ? Promise.resolve()
    : new Promise<void>((resolveIdle) => { entry.resolveIdle = resolveIdle; });
  entry.disposePromise = idle.then(() => entry.engine.dispose()).finally(() => {
    retiredEntries.delete(entry);
    if (registry.size === 0 && retiredEntries.size === 0) removeExitHook();
  });
  // LRU 和外部撤销没有等待方；显式 dispose 仍返回原始承诺，不能把关闭失败报成成功。
  void entry.disposePromise.catch((error: unknown) => {
    entry.logger?.warn("context-engine: failed to release retired engine", error);
  });
  if (entry.active > 0 && isContextIndexLifecycle(entry.engine)) {
    try {
      // 在途 refresh 可能正等模型/文件任务，不先取消就会互相等到借用归还。
      entry.engine.cancel();
    } catch (error) {
      entry.logger?.warn("context-engine: failed to cancel retired engine", error);
    }
  }
  return entry.disposePromise;
}

function finishBorrow(entry: RegisteredEngine): void {
  entry.active -= 1;
  if (entry.active !== 0) return;
  entry.resolveIdle?.();
  trimEngines();
}

function createEngineFacade(entry: RegisteredEngine): ContextEngine {
  const { engine, workspacePath } = entry;
  const admit = (path: string) => {
    if (!isEntryGenerationCurrent(entry)) throw new ContextEngineRetiredError(workspacePath);
    // 内核支持多工作区，但此处的写入许可只属于一个目录。不能用 A 的代号替 B 开库。
    if (!matchesWorkspace(entry, path)) throw new Error("Context engine workspace path mismatch");
    entry.lastUsed = ++usageClock;
  };
  const useSync = <T>(path: string, operation: () => T): T => {
    admit(path);
    return withBorrow(entry, operation);
  };
  const run = async <T>(path: string, operation: () => Promise<T>): Promise<T> => {
    admit(path);
    entry.active += 1;
    try {
      return await operation();
    } finally {
      finishBorrow(entry);
      // 借用期间其他窗口可能已切换授权；归还后即使没有后续 peek 也要摘掉失效句柄。
      isEntryGenerationCurrent(entry);
    }
  };
  // 只暴露契约方法。查询复制请求并锁定已准入路径，避免调用方在异步检索时改写目标。
  const facade: ContextEngine = {
    queryContext: (input) => run(input.workspacePath, () => engine.queryContext({ ...input, workspacePath })),
    // 锁定查询路径时仍须透传调用方的取消信号，否则超时后索引任务会继续占用本代借用。
    getRepoSymbolMap: (input, signal) =>
      run(input.workspacePath, () => engine.getRepoSymbolMap({ ...input, workspacePath }, signal)),
    traceReferences: (input, signal) =>
      run(input.workspacePath, () => engine.traceReferences({ ...input, workspacePath }, signal)),
    queryLineage: (input) => run(input.workspacePath, () => engine.queryLineage({ ...input, workspacePath })),
    getStatus: (path) => useSync(path, () => engine.getStatus(workspacePath)),
    getLineageStatus: (path) => useSync(path, () => engine.getLineageStatus(workspacePath)),
    refresh: (path) => run(path, () => engine.refresh(workspacePath)),
    applyFileChanges: (path, changes) => run(path, () => engine.applyFileChanges(workspacePath, changes)),
    updateRetrievalConfig: (config) => useSync(workspacePath, () => engine.updateRetrievalConfig(config)),
    dispose: () => retireEntry(entry),
  };
  if (isContextIndexLifecycle(engine)) {
    Object.assign(facade, {
      pause: (path = workspacePath) => useSync(path, () => engine.pause(workspacePath)),
      resume: (path = workspacePath) => useSync(path, () => engine.resume(workspacePath)),
      cancel: (path = workspacePath) => useSync(path, () => engine.cancel(workspacePath)),
    } satisfies ContextIndexLifecycle);
  }
  return facade;
}

function isEntryGenerationCurrent(entry: RegisteredEngine): boolean {
  if (disposeInFlight || entry.retired || registry.get(entry.key) !== entry) return false;
  const currentEnablementId = getIndexEnablementId(entry.indexRoot, entry.workspacePath);
  if (currentEnablementId === entry.enablementId) return true;
  // 修复原因：仅在 get/peek 时复核会留下旧 facade 的时间窗；执行器或后台回调可能
  // 直接持有旧 facade。每次调用前都要以共享注册表代号作最后一道写入前门禁。
  void retireEntry(entry);
  return false;
}

function withBorrow<T>(entry: RegisteredEngine, operation: () => T): T {
  entry.active += 1;
  try {
    return operation();
  } finally {
    finishBorrow(entry);
  }
}

function onBeforeExit(): void {
  // exit 阶段不能再等待异步关库。正常路径由入口显式 await；这里只兜底自然退出。
  // 每个失败句柄由 retireEntry 记录，开关写入失败也已交还各自的请求方。
  void disposeContextEngines().catch(() => undefined);
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("beforeExit", onBeforeExit);
}

function removeExitHook(): void {
  if (!exitHookInstalled) return;
  exitHookInstalled = false;
  process.off("beforeExit", onBeforeExit);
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

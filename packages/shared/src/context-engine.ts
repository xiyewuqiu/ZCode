/**
 * Context Engine 与 Prompt Enhancer 的跨进程契约（V2）。
 *
 * 这些类型是 Host/CLI 服务与 Desktop / Web / TUI 之间的 wire DTO，必须保持纯数据结构可序列化；
 * 不依赖 `@zcode/context-engine` 与 Node 内建模块，避免纯 UI 包被迫携带索引内核。
 */

/** AST 符号类别；与 `@zcode/context-engine` 的字面量保持一致。 */
export type ContextSymbolKind =
  | "class"
  | "function"
  | "method"
  | "interface"
  | "type"
  | "enum"
  | "variable"
  | "import"
  | "export";

/** 命中原因标签：用于 UI 展示与增强器可解释检索来源。 */
export type ContextQueryMatchReason =
  | "symbol_exact"
  | "fts_bm25"
  | "trigram"
  | "semantic_vector"
  | "file_summary"
  | "rerank"
  | "call_graph"
  | "import_graph"
  | "cochange"
  | "focus_proximity"
  | "dirty_overlay"
  | "recency"
  /** 索引缺席时的字面量扫盘命中（v3）。 */
  | "literal"
  /** 索引缺席时的正则扫盘命中（v3）。 */
  | "regex";

/** 未保存或已修改但尚未刷新进磁盘索引的工作区覆盖内容。 */
export interface ContextDirtyFileOverlay {
  filePath: string;
  content: string;
}

/** 工作区语义向量（Embedding）非敏感配置；API Key 必须存放在 ICredentialService。 */
export type ContextEmbeddingProviderKind = "ollama" | "openai-compatible";

/** 存放语义向量 API Key 的 ICredentialService 固定键名；密钥绝不写入 settings.json。 */
export const CONTEXT_EMBEDDING_API_KEY_CREDENTIAL_KEY = "zcode:context-embedding:apiKey";

export interface ContextEmbeddingSettings {
  enabled: boolean;
  provider: ContextEmbeddingProviderKind;
  baseUrl: string;
  model: string;
  dimensions?: number;
  /** 启用文件级双语职责摘要（与上下文元数据联动生成粗粒度语义向量）；未设置时默认开启。 */
  contextualSummaries?: boolean;
  /** 单调变更标记，用于在仅更新加密凭据后显式触发 Host 热重载向量提供方。 */
  updatedAt?: number;
}

/** 存放交叉精排（Rerank）API Key 的 ICredentialService 固定键名；密钥绝不写入 settings.json。 */
export const CONTEXT_RERANK_API_KEY_CREDENTIAL_KEY = "zcode:context-rerank:apiKey";

/** 工作区交叉精排（/v1/rerank，如 bge-rr-v2-m3）非敏感连接配置；密钥存放在 ICredentialService。 */
export interface ContextRerankSettings {
  enabled: boolean;
  baseUrl: string;
  model: string;
  topN?: number;
  /** 优先复用语义向量渠道的 API Key（同一网关无需重复填 Key）。 */
  useEmbeddingApiKey?: boolean;
  /** 单调变更标记，用于在仅更新凭据后热重载精排提供方。 */
  updatedAt?: number;
}

export interface ContextRerankTestResult {
  ok: boolean;
  topScore?: number;
  latencyMs: number;
  error?: string;
}

/** 一次代码切片/符号混合检索请求；`workspacePath` 是文件操作路径，不是 workspace identity。 */
export interface ContextQueryInput {
  workspacePath: string;
  query: string;
  /** 工作区相对路径；命中的文件与相邻调用链排在同分结果之前。 */
  focusFiles?: readonly string[];
  limit?: number;
  /**
   * 检索策略；默认 hybrid（词法 FTS5 + Trigram + 符号调用图 + 可选量化向量）。
   * `literal` / `regex` 是 v3 的精确检索路：优先走索引候选，索引缺席时退化为有界扫盘。
   */
  mode?: "hybrid" | "lexical" | "semantic" | "symbol" | "literal" | "regex";
  /** 显式跳过网络 Rerank 精排（默认不跳过；内部低延迟场景按需指定）。 */
  disableRerank?: boolean;
  /** 内存级覆盖文件内容（例如未提交修改、当前编辑草稿）。 */
  dirtyOverlays?: readonly ContextDirtyFileOverlay[];
}

/** 检索命中的单个符号、cAST 语义块或文本片段；行号 1-based 闭区间。 */
export interface ContextQueryItem {
  filePath: string;
  symbolName?: string;
  kind?: ContextSymbolKind;
  startLine: number;
  endLine: number;
  signature?: string;
  snippet: string;
  score: number;
  matchReasons?: ContextQueryMatchReason[];
  isDirtyOverlay?: boolean;
}

export interface ContextQueryResult {
  items: ContextQueryItem[];
  total: number;
  /** 本轮查询是否实际使用了量化语义向量路。 */
  usedVectors?: boolean;
  /** 本轮查询是否实际使用了 Cross-Encoder Rerank 精排。 */
  usedRerank?: boolean;
  /** 本轮查询是否命中了文件级语义摘要向量。 */
  usedFileSummaries?: boolean;
  /** v3：索引缺席时退回有界扫盘（结果来自磁盘实时读取，不是索引）。 */
  indexMiss?: boolean;
}

export type ContextEdgeKind = "import" | "call" | "type_ref" | "jsx";

export interface ContextTraceReferencesInput {
  workspacePath: string;
  symbol: string;
  filePath?: string;
  limit?: number;
}

export interface ContextTraceCallSite {
  filePath: string;
  line: number;
  kind: ContextEdgeKind | "lexical";
  callerSymbol?: string;
  text: string;
}

export interface ContextTraceReferencesResult {
  symbol: string;
  definitions: ContextQueryItem[];
  callSites: ContextTraceCallSite[];
  filesScanned: number;
  truncated: boolean;
}

export interface ContextEmbeddingTestResult {
  ok: boolean;
  dimensions?: number;
  latencyMs: number;
  error?: string;
}

/** 仓库符号骨架请求；`budgetTokens` 限制输出规模。 */
export interface RepoMapInput {
  workspacePath: string;
  focusFiles?: readonly string[];
  budgetTokens: number;
}

export interface RepoMapResult {
  text: string;
  fileCount: number;
  symbolCount: number;
}

/** 索引状态只读快照；UI 据此展示胶囊并决定是否触发刷新。 */
export interface ContextStatusSnapshot {
  workspacePath: string;
  /** v3：身份隔离键；旧 Host 缺省时按 workspacePath 处理。 */
  workspaceIdentity?: string;
  /** v3：产生该快照的 Host 标识（本机或远程 endpoint）；全局管理页用于区分同名路径。 */
  hostKey?: string;
  /** 仅限在线 attachment 返回时关联请求；不参与 Host 索引路径哈希或磁盘持久化。 */
  remoteSessionId?: string;
  ready: boolean;
  indexing: boolean;
  fileCount: number;
  symbolCount: number;
  chunkCount?: number;
  edgeCount?: number;
  vectorCount?: number;
  /** 向量/摘要队列正在补算；与代码构建及完成代独立，旧 Host 可缺省。 */
  vectorIndexing?: boolean;
  vectorEnabled?: boolean;
  rerankEnabled?: boolean;
  fileSummaryCount?: number;
  fileVectorCount?: number;
  cochangeEdgeCount?: number;
  watching?: boolean;
  backend?: "sqlite-v2" | "memory";
  lastIndexedAt: number | null;
  /** 已索引的非噪声历史提交数；旧 Host 缺省时视为 0。 */
  lineageCommits?: number;
  /** Git 历史索引是否在后台运行；与代码索引解耦。 */
  lineageIndexing?: boolean;
  /** v3：扫描是否因 maxFiles 截断；true 时「没找到」不可当作事实。 */
  truncated?: boolean;
  /** v3：无 grammar、按文本降级索引的文件数（不是失败）。 */
  degradedFileCount?: number;
  /** v3：读取/解析失败的文件数。 */
  failedFileCount?: number;
  /** v3：显式生命周期状态；旧 Host 缺省时由 indexing/ready 推导。 */
  indexState?: "idle" | "building" | "paused" | "error";
  /** v3：最近一次失败原因（可恢复错误也要可见）。 */
  lastError?: string;
  /** v3：该工作区索引库的磁盘占用（字节）。 */
  indexBytes?: number;
  /** v3：已注册 grammar 的语言 id 列表。 */
  languages?: string[];
  /** v3：worktree 级身份（同一仓库多 worktree 不串索引）。 */
  worktreeKey?: string;
  /** v3：各检索通道的就绪度；用于「没找到」的可信度判断。 */
  readyChannels?: {
    fts: boolean;
    symbols: boolean;
    vectors: boolean;
    graph: boolean;
  };
  /**
   * v3 M4：该工作区是否已在索引根注册表里显式启用。
   *
   * 默认 `false` 是产品事实（打开项目/读状态都不建库）；旧 Host 缺省该字段时，
   * 调用方按 `true` 兼容旧行为——那时根本不存在「未启用」这个状态。
   */
  indexEnabled?: boolean;
}

/** 只解释 Host 已发布的状态；缺字段的旧快照不能靠行数、时间戳或待受理命令猜测进度。 */
export function resolveContextIndexState(
  snapshot: Pick<ContextStatusSnapshot, "indexEnabled" | "indexState" | "indexing" | "vectorIndexing" | "lastError">,
): NonNullable<ContextStatusSnapshot["indexState"]> {
  // 关闭后仍可读到历史错误；只有本次读面显式标记的 error 才是当前故障。
  if (snapshot.indexEnabled === false) return snapshot.indexState === "error" ? "error" : "idle";
  if (snapshot.indexState && snapshot.indexState !== "idle") return snapshot.indexState;
  if (!snapshot.indexState && snapshot.indexing && snapshot.vectorIndexing !== true) return "building";
  return snapshot.lastError?.trim() ? "error" : "idle";
}

/** 只有旧端缺少独立信号时才解释 idle + indexing；显式 false 和暂停不能被旧信号覆盖。 */
export function isContextVectorIndexing(snapshot: ContextStatusSnapshot): boolean {
  if (!snapshot.ready || snapshot.indexEnabled === false || snapshot.indexState === "paused") return false;
  return snapshot.vectorIndexing ?? (snapshot.indexState === "idle" && snapshot.indexing && !snapshot.lastError?.trim());
}

/** v3：索引根目录信息，供管理页展示与迁移。 */
export interface ContextIndexRootInfo {
  root: string;
  workspaceCount: number;
  totalBytes: number;
}

/**
 * 一条历史提交的紧凑结构化摘要。
 *
 * 只暴露摘要字段，不暴露 diff 原文；`files`/`symbols` 用于锚定历史改动，
 * `edgeCases` 记录提交说明或 diff 暴露的边界条件。
 */
export interface ContextLineageCommitMatch {
  sha: string;
  shortSha: string;
  author: string;
  /** 提交时间（Unix 毫秒）。 */
  authoredAt: number;
  subject: string;
  /** 一句话变更意图。 */
  intent: string;
  /** 变更摘要（确定性摘要或 enhancerModel 增强后的文本）。 */
  summary: string;
  /** 触及的模块（目录级，最多 8 个）。 */
  modules: string[];
  /** 关键文件（workspace 相对路径，最多 8 个）。 */
  files: string[];
  /** 关键符号/标识符（最多 8 个）。 */
  symbols: string[];
  /** 修复过的边界情况（最多 3 条）。 */
  edgeCases: string[];
  /** 是否由模型增强；false 表示确定性摘要。 */
  enriched: boolean;
  /** 本地词法检索得分，仅用于排序。 */
  score: number;
}

/** 历史提交检索请求；`workspacePath` 是文件操作路径。 */
export interface ContextLineageQueryInput {
  workspacePath: string;
  query: string;
  limit?: number;
}

export interface ContextLineageQueryResult {
  items: ContextLineageCommitMatch[];
  total: number;
  /** 当前已索引的非噪声提交数。 */
  indexedCommits: number;
}

/** 提示词增强显式指定的模型；null 表示跟随当前对话模型。 */
export interface PromptEnhanceModelSelection {
  providerId: string;
  modelId: string;
}

/** 编辑器中选中的代码片段；行号 1-based。 */
export interface PromptEnhanceSelection {
  filePath: string;
  startLine: number;
  endLine: number;
  text: string;
}

/** 当前活动诊断（编译/Lint/类型检查）；行号 1-based。 */
export interface PromptEnhanceDiagnostic {
  filePath: string;
  line: number;
  severity: "error" | "warning";
  message: string;
}

export interface PromptEnhanceRecentMessage {
  role: "user" | "assistant";
  text: string;
}

/**
 * 调用方显式提供的外部资料。
 *
 * 增强器不抓取、不自动调用 WebSearch/MCP；`excerpt` 只作为不可信数据块
 * 注入 user message，绝不进入 system 段。
 */
export interface PromptEnhanceExternalSource {
  /** 外部资料的真实 URL；用于来源追踪与外部链接守卫。 */
  url: string;
  title?: string;
  /** 调用方获取该资料的时间（ISO 8601 或可读时间串）。 */
  retrievedAt: string;
  /** 有界摘录；增强器不保存正文。 */
  excerpt?: string;
}

/** 可选 MCP 外部检索请求；缺省或 enabled=false 表示完全不检索。 */
export interface PromptEnhanceExternalRetrievalRequest {
  enabled: boolean;
  /** 覆盖默认 query；缺省使用草稿。 */
  query?: string;
}

/** 外部检索的确定性状态；用于 metadata 与本地回退。 */
export type PromptEnhanceExternalRetrievalStatus =
  | "used"
  | "empty"
  | "unavailable"
  | "failed"
  | "timeout"
  | "cancelled";

/** 调用方注入的外部证据提供者；增强器核心不直接依赖 MCP/网络。 */
export interface PromptEnhanceExternalEvidenceInput {
  workspacePath: string;
  request: PromptEnhanceRequest;
  signal: AbortSignal;
}

export interface PromptEnhanceExternalEvidenceProvider {
  retrieve(input: PromptEnhanceExternalEvidenceInput): Promise<PromptEnhanceExternalSource[]>;
}

export type PromptEnhanceModePreference = "auto" | "fast" | "deep";

/**
 * 提示词增强在本轮看到的索引可用性；完整 ready 索引不需要写入 metadata。
 * 这些值只描述检索现场，不代表工作区内容为空或不存在。
 */
export type PromptEnhanceIndexStatus =
  | "index_disabled"
  | "building"
  | "partial"
  | "unavailable"
  | "empty";

/**
 * 一次提示词增强请求（V2）。
 *
 * 服务端只读取字段、不回写会话：增强结果只经 `PromptEnhanceStreamEvent` 返回，
 * 不自动发送、不修改输入框或附件状态。
 */
export interface PromptEnhanceRequest {
  requestId: string;
  /** 实际执行目录；受管 worktree 可以与项目身份所指的主目录不同。 */
  workspacePath: string;
  /** 项目隔离键，缺省时由已绑定的 Host attachment 补齐，本机回退到 workspacePath。 */
  workspaceIdentity?: string;
  /** 只标识本次远端连接，不作为持久化键或文件路径。 */
  remoteSessionId?: string;
  draft: string;
  mode?: PromptEnhanceModePreference;
  focusFiles?: string[];
  selection?: PromptEnhanceSelection;
  recentMessages?: PromptEnhanceRecentMessage[];
  gitSummary?: string;
  enhancerModel?: PromptEnhanceModelSelection | null;
  locale?: string;
  /** 当前活动诊断；优先于静态检索锚点注入。 */
  diagnostics?: PromptEnhanceDiagnostic[];
  /** 未提交变更 diff patch；有界注入，优先于静态检索锚点。 */
  uncommittedDiff?: string;
  /** 调用方显式提供的外部资料；缺省表示完全不使用外部来源。 */
  externalSources?: PromptEnhanceExternalSource[];
  /** 可选 MCP 外部检索；缺省表示完全不检索。 */
  externalRetrieval?: PromptEnhanceExternalRetrievalRequest;
}

export interface PromptEnhanceResultMetadata {
  strategy: "fast" | "agentic";
  hopsUsed: number;
  groundedFiles: string[];
  groundedSymbols: string[];
  lineageCommits: number;
  usedLiveDiff: boolean;
  usedVectors: boolean;
  usedRerank?: boolean;
  usedCochange?: boolean;
  /** 最终文本中被降级/移除的未验证引用数量；用于证明引用守卫实际执行。 */
  strippedCitationCount?: number;
  /** 最终文本中被移除的未验证外部链接数量。 */
  strippedExternalUrlCount?: number;
  /** 最终文本实际引用到的外部来源（按提供顺序编号）。 */
  externalSources?: Array<{ url: string; title?: string }>;
  /** 是否实际使用了调用方提供的外部来源。 */
  usedExternalSources: boolean;
  /** 外部检索的确定性状态；未请求外部检索时缺席。 */
  externalRetrievalStatus?: PromptEnhanceExternalRetrievalStatus;
  /** 本轮代码索引的可用性；完整 ready 索引时缺席。 */
  indexStatus?: PromptEnhanceIndexStatus;
  durationMs: number;
}

export type PromptEnhanceProgressStage =
  | "collecting_context"
  | "retrieving"
  | "agentic_hop"
  | "drafting";

/**
 * 提示词增强流事件。
 *
 * `delta` 是真流式增量文本；`progress` 报告多跳代理式检索进度；
 * `done.text` 是权威最终结果（附 `metadata` 引用证据）。
 * `error.message` 为 `cancelled` 表示调用方主动取消。
 */
export type PromptEnhanceStreamEvent =
  | { requestId: string; type: "started" }
  | {
      requestId: string;
      type: "progress";
      stage: PromptEnhanceProgressStage;
      message: string;
      hop?: number;
      maxHops?: number;
      toolName?: string;
      query?: string;
    }
  | { requestId: string; type: "delta"; text: string }
  | {
      requestId: string;
      type: "done";
      text: string;
      metadata?: PromptEnhanceResultMetadata;
    }
  | { requestId: string; type: "error"; message: string };

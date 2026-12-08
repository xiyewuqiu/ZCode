/**
 * Context Engine 公共契约。
 *
 * 索引与检索内核独立于 CLI/Desktop/Web，由 services 与 core 共同依赖；
 * 这里只保留纯类型与可序列化结构，不引入平台实现。
 */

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

/**
 * 有专用 tree-sitter grammar 的语言。
 * 其余源码文件按文本索引（text-only），不产出 AST 符号。
 */
export type ContextLanguage = "typescript" | "tsx" | "javascript" | "python" | "go" | "rust";

export interface ContextSymbol {
  id: string;
  name: string;
  kind: ContextSymbolKind;
  filePath: string;
  /** 1-based，直接用于 read_symbol_slice。 */
  startLine: number;
  /** 1-based，闭区间。 */
  endLine: number;
  signature: string;
  exported: boolean;
  /** 方法或关联项所属的容器名，例如类名、impl 类型、Go receiver 类型。 */
  containerName?: string;
}

export interface ContextFileSummary {
  path: string;
  language: string;
  hash: string;
  symbols: ContextSymbol[];
  imports: string[];
}

export interface ContextQueryInput {
  workspacePath: string;
  query: string;
  focusFiles?: readonly string[];
  limit?: number;
}

export interface ContextQueryItem {
  filePath: string;
  symbolName?: string;
  kind?: ContextSymbolKind;
  startLine: number;
  endLine: number;
  signature?: string;
  snippet: string;
  score: number;
}

export interface ContextQueryResult {
  items: ContextQueryItem[];
  total: number;
}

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

export interface ContextIndexStatus {
  workspacePath: string;
  ready: boolean;
  indexing: boolean;
  fileCount: number;
  symbolCount: number;
  lastIndexedAt: number | null;
  /** 已索引的非噪声历史提交数。 */
  lineageCommits: number;
  /** Git 历史索引（含可选模型增强）是否在后台运行。 */
  lineageIndexing: boolean;
}

/** 一条历史提交的紧凑结构化摘要；与 `@zcode/shared` 的同名 DTO 保持结构一致。 */
export interface ContextLineageCommitMatch {
  sha: string;
  shortSha: string;
  author: string;
  /** 提交时间（Unix 毫秒）。 */
  authoredAt: number;
  subject: string;
  intent: string;
  summary: string;
  modules: string[];
  files: string[];
  symbols: string[];
  edgeCases: string[];
  enriched: boolean;
  score: number;
}

export interface ContextLineageQueryInput {
  workspacePath: string;
  query: string;
  limit?: number;
}

export interface ContextLineageQueryResult {
  items: ContextLineageCommitMatch[];
  total: number;
  indexedCommits: number;
}

/**
 * 可选模型增强的输入：只传有界的结构性证据，不传完整 diff。
 * `signal` 同时承接 dispose 与单次调用超时。
 */
export interface ContextLineageEnrichmentInput {
  workspacePath: string;
  signal: AbortSignal;
  commit: {
    sha: string;
    shortSha: string;
    subject: string;
    body: string;
    files: string[];
    modules: string[];
    symbols: string[];
    edgeCases: string[];
    intent: string;
    summary: string;
    /** 有界 diff 摘要，最多约 2 KB。 */
    excerpt: string;
  };
}

export interface ContextLineageEnrichment {
  intent: string;
  summary: string;
  edgeCases?: string[];
}

/** 模型不可用时应返回 null，而不是抛错；索引器只把 null 当作“本轮跳过”。 */
export type ContextLineageEnricher = (
  input: ContextLineageEnrichmentInput,
) => Promise<ContextLineageEnrichment | null>;

export interface ContextLineageOptions {
  /** 保留的最近非噪声提交数，默认 60，硬上限 200。 */
  maxCommits?: number;
  /** 可选模型增强；缺省时只用确定性摘要。 */
  enricher?: ContextLineageEnricher;
  /** 后台刷新/增强结束后的通知；用于宿主广播状态，不阻塞索引。 */
  onDidUpdate?: (workspacePath: string) => void;
}

export interface ContextEngineLogger {
  debug: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
}

export interface ContextEngineOptions {
  /** 索引缓存目录；调用方负责按 workspace 隔离。 */
  cacheDir?: string;
  /** 单次索引最多文件数，防止误扫超大目录。 */
  maxFiles?: number;
  /** 单文件最大字节数。 */
  maxFileBytes?: number;
  /** 额外忽略目录/文件（相对 workspace 的 glob 或目录名）。 */
  ignore?: readonly string[];
  /** 读文件与扫描的并发上限，默认 4。 */
  concurrency?: number;
  /** 持久化缓存视为新鲜的时长（毫秒），默认 5 分钟。 */
  cacheTtlMs?: number;
  /** Git 历史索引（Context Lineage）配置。 */
  lineage?: ContextLineageOptions;
  logger?: ContextEngineLogger;
}

export interface ContextEngine {
  queryContext(input: ContextQueryInput): Promise<ContextQueryResult>;
  getRepoSymbolMap(input: RepoMapInput): Promise<RepoMapResult>;
  /** 查询历史提交摘要；只做本地词法检索，不调用模型。 */
  queryLineage(input: ContextLineageQueryInput): Promise<ContextLineageQueryResult>;
  getStatus(workspacePath: string): ContextIndexStatus;
  getLineageStatus(workspacePath: string): {
    indexedCommits: number;
    indexing: boolean;
  };
  refresh(workspacePath: string): Promise<void>;
  dispose(): Promise<void>;
}

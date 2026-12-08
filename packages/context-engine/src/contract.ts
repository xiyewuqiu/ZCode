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
  logger?: ContextEngineLogger;
}

export interface ContextEngine {
  queryContext(input: ContextQueryInput): Promise<ContextQueryResult>;
  getRepoSymbolMap(input: RepoMapInput): Promise<RepoMapResult>;
  getStatus(workspacePath: string): ContextIndexStatus;
  refresh(workspacePath: string): Promise<void>;
  dispose(): Promise<void>;
}

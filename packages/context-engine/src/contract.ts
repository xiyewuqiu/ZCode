import type {
  ContextDirtyFileOverlay,
  ContextEdgeKind,
  ContextEmbeddingSettings,
  ContextEmbeddingTestResult,
  ContextLineageCommitMatch,
  ContextLineageQueryInput,
  ContextLineageQueryResult,
  ContextQueryInput,
  ContextQueryItem,
  ContextQueryMatchReason,
  ContextQueryResult,
  ContextRerankSettings,
  ContextRerankTestResult,
  ContextStatusSnapshot,
  ContextSymbolKind,
  ContextTraceCallSite,
  ContextTraceReferencesInput,
  ContextTraceReferencesResult,
  RepoMapInput,
  RepoMapResult,
} from "@zcode/shared";
import type { ContextLanguage } from "./languages.js";

export type {
  ContextDirtyFileOverlay,
  ContextEdgeKind,
  ContextEmbeddingSettings,
  ContextEmbeddingTestResult,
  ContextLineageCommitMatch,
  ContextLineageQueryInput,
  ContextLineageQueryResult,
  ContextQueryInput,
  ContextQueryItem,
  ContextQueryMatchReason,
  ContextQueryResult,
  ContextRerankSettings,
  ContextRerankTestResult,
  ContextStatusSnapshot,
  ContextSymbolKind,
  ContextTraceCallSite,
  ContextTraceReferencesInput,
  ContextTraceReferencesResult,
  RepoMapInput,
  RepoMapResult,
};

/**
 * 索引支持的语言闭集。
 *
 * 单一权威定义在 `languages.ts` 的注册表；这里只做公开转出，避免出现两套语言词表
 * （旧 V2 的 6 种 + v3 的 18 种）导致「扩展名已注册、契约类型却收不进去」的静默分裂。
 */
export type { ContextLanguage };

/** AST 符号定义与行号范围；1-based 闭区间。 */
export interface ContextSymbol {
  id: string;
  name: string;
  kind: ContextSymbolKind;
  filePath: string;
  startLine: number;
  endLine: number;
  docStartLine?: number;
  signature: string;
  exported: boolean;
  containerName?: string;
}

/** cAST 结构切片：保留完整的函数体/声明块/文档注释/Markdown 章节正文，供检索与向量化复用。 */
export interface ContextChunk {
  id: string;
  filePath: string;
  chunkIndex: number;
  symbolName?: string;
  kind?: ContextSymbolKind | "block" | "section";
  startLine: number;
  endLine: number;
  signature?: string;
  contentHash: string;
  content: string;
  tokensApprox: number;
}

/** 跨文件/跨符号静态与调用图边。 */
export interface ContextEdge {
  sourceFile: string;
  sourceSymbol?: string;
  targetFile?: string;
  targetSymbol: string;
  kind: ContextEdgeKind;
  line: number;
}

export interface ContextLineageEnrichmentInput {
  workspacePath: string;
  commit: {
    sha: string;
    shortSha: string;
    subject: string;
    body: string;
    intent: string;
    summary: string;
    modules: readonly string[];
    files: readonly string[];
    symbols: readonly string[];
    edgeCases: readonly string[];
    excerpt: string;
  };
  signal: AbortSignal;
}

export interface ContextLineageEnrichment {
  intent: string;
  summary: string;
  edgeCases?: string[];
}

export type ContextLineageEnricher = (
  input: ContextLineageEnrichmentInput,
) => Promise<ContextLineageEnrichment | null>;

export interface ContextLineageOptions {
  maxCommits?: number;
  enricher?: ContextLineageEnricher;
  onDidUpdate?: (workspacePath: string) => void;
}

/** 可插拔语义向量编码端口（由 Host 根据 Settings + Credential 注入；缺失时自动退回三路混合检索）。 */
export interface ContextEmbeddingProvider {
  /** 模型标识（如 `ollama:nomic-embed-text`），变更时自动重算不匹配的向量记录。 */
  readonly modelKey: string;
  readonly dimensions?: number;
  embed(
    texts: readonly string[],
    inputType: "document" | "query",
    signal?: AbortSignal,
  ): Promise<Float32Array[]>;
}

export interface ContextRerankHit {
  index: number;
  score: number;
}

/** 可插拔 Cross-Encoder 交叉精排端口（例如 `/v1/rerank` + `bge-rr-v2-m3`）。 */
export interface ContextRerankProvider {
  readonly modelKey: string;
  readonly defaultTopN?: number;
  rerank(
    query: string,
    documents: readonly string[],
    topN: number,
    signal?: AbortSignal,
  ): Promise<ContextRerankHit[]>;
}

export interface ContextFileSummaryInput {
  workspacePath: string;
  filePath: string;
  language: ContextLanguage | null;
  imports: readonly string[];
  exports: readonly string[];
  excerpt: string;
  signal: AbortSignal;
}

/** 可选文件职责摘要增强器：用快模型为高价值源码文件补充双语一句职责描述。 */
export type ContextFileSummaryEnricher = (input: ContextFileSummaryInput) => Promise<string | null>;

export interface ContextEngineLogger {
  debug: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
}

export interface ContextEngineOptions {
  /** 索引缓存目录（V2 存放 context-v2.sqlite）；调用方应统一按 workspaceKeyHash16 隔离。 */
  cacheDir?: string;
  maxFiles?: number;
  maxFileBytes?: number;
  ignore?: readonly string[];
  concurrency?: number;
  cacheTtlMs?: number;
  lineage?: ContextLineageOptions;
  embeddingProvider?: ContextEmbeddingProvider | null;
  rerankProvider?: ContextRerankProvider | null;
  fileSummaryEnricher?: ContextFileSummaryEnricher | null;
  contextualSummariesEnabled?: boolean;
  onDidUpdateStatus?: (workspacePath: string) => void;
  logger?: ContextEngineLogger;
}

export interface ContextIndexStatus extends ContextStatusSnapshot {}

export interface ContextEngineRetrievalConfig {
  embeddingProvider?: ContextEmbeddingProvider | null;
  rerankProvider?: ContextRerankProvider | null;
  contextualSummariesEnabled?: boolean;
}

export interface ContextEngine {
  queryContext(input: ContextQueryInput): Promise<ContextQueryResult>;
  // CLI 在进程内取消单次查询；信号不进共享 RPC DTO，也不撤销工作区的后台构建。
  getRepoSymbolMap(input: RepoMapInput, signal?: AbortSignal): Promise<RepoMapResult>;
  traceReferences(
    input: ContextTraceReferencesInput,
    signal?: AbortSignal,
  ): Promise<ContextTraceReferencesResult>;
  queryLineage(input: ContextLineageQueryInput): Promise<ContextLineageQueryResult>;
  getStatus(workspacePath: string): ContextIndexStatus;
  getLineageStatus(workspacePath: string): {
    indexedCommits: number;
    indexing: boolean;
  };
  refresh(workspacePath: string): Promise<void>;
  /** 收到实时文件变更或编辑工具写入后，防抖/精准重索变更路径（空/删除自动清理）。 */
  applyFileChanges(workspacePath: string, changedRelativePaths: readonly string[]): Promise<void>;
  /** 热更新运行期检索配置（向量、Rerank 精排、AI 文件摘要开关），原子生效并广播状态。 */
  updateRetrievalConfig(config: ContextEngineRetrievalConfig): void;
  dispose(): Promise<void>;
}

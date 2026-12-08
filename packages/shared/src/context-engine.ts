/**
 * Context Engine 与 Prompt Enhancer 的跨进程契约。
 *
 * 这些类型是 Host/CLI 服务与 Desktop / Web / TUI 之间的 wire DTO，必须保持可序列化；
 * 不依赖 `@zcode/context-engine` 的实现类型，避免纯 UI 包被迫携带索引内核。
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

/** 一次符号/文本检索请求；`workspacePath` 是文件操作路径，不是 workspace identity。 */
export interface ContextQueryInput {
  workspacePath: string;
  query: string;
  /** 工作区相对路径；命中的文件排在同分结果之前。 */
  focusFiles?: readonly string[];
  limit?: number;
}

/** 检索命中的单个符号或文本片段；行号 1-based 闭区间。 */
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
  ready: boolean;
  indexing: boolean;
  fileCount: number;
  symbolCount: number;
  lastIndexedAt: number | null;
  /** 已索引的非噪声历史提交数；旧 Host 缺省时视为 0。 */
  lineageCommits?: number;
  /** Git 历史索引是否在后台运行；与代码索引解耦。 */
  lineageIndexing?: boolean;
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
 * 一次提示词增强请求。
 *
 * 服务端只读取字段、不回写会话：增强结果只经 `PromptEnhanceStreamEvent` 返回，
 * 不自动发送、不修改输入框或附件状态。
 */
export interface PromptEnhanceRequest {
  requestId: string;
  workspacePath: string;
  draft: string;
  focusFiles?: string[];
  selection?: PromptEnhanceSelection;
  recentMessages?: PromptEnhanceRecentMessage[];
  gitSummary?: string;
  enhancerModel?: PromptEnhanceModelSelection | null;
  locale?: string;
  /** 当前活动诊断；优先于静态检索锚点注入。 */
  diagnostics?: PromptEnhanceDiagnostic[];
  /** 未提交变更 diff；有界注入，优先于静态检索锚点。 */
  uncommittedDiff?: string;
}

/**
 * 提示词增强流事件。
 *
 * `delta` 是增量文本；`done.text` 是权威最终结果，可能包含与增量拼接不同的尾段修正。
 * `error.message` 为 `cancelled` 表示调用方主动取消。
 */
export type PromptEnhanceStreamEvent =
  | { requestId: string; type: "started" }
  | { requestId: string; type: "delta"; text: string }
  | { requestId: string; type: "done"; text: string }
  | { requestId: string; type: "error"; message: string };

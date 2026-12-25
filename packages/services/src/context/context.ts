import type { Event } from "@zcode/rpc";
import type {
  ContextEmbeddingSettings,
  ContextEmbeddingTestResult,
  ContextIndexRootInfo,
  ContextLineageQueryInput,
  ContextLineageQueryResult,
  ContextQueryInput,
  ContextQueryResult,
  ContextRerankSettings,
  ContextRerankTestResult,
  ContextStatusSnapshot,
  ContextTraceReferencesInput,
  ContextTraceReferencesResult,
  RepoMapInput,
  RepoMapResult,
} from "@zcode/shared";
import { ServiceChannels } from "@zcode/shared";
import { createServiceDescriptor } from "../descriptors.js";

/**
 * 工作区代码索引服务。
 *
 * 只有状态与检索是 UI 事实；索引过程本身属于 Host 内部，不在协议上暴露文件系统细节。
 */
export interface IContextService {
  readonly onDidChangeStatus: Event<ContextStatusSnapshot>;
  /** 读取状态；首次调用会触发后台索引（不阻塞构造，也不要求 UI 先调用 refresh）。 */
  getStatus(workspacePath: string): Promise<ContextStatusSnapshot>;
  /** 触发一次增量刷新，完成后返回最新状态。 */
  refresh(workspacePath: string): Promise<ContextStatusSnapshot>;
  query(input: ContextQueryInput): Promise<ContextQueryResult>;
  getRepoSymbolMap(input: RepoMapInput): Promise<RepoMapResult>;
  /** 历史提交摘要检索；只做本地词法匹配，不调用模型。 */
  queryLineage(input: ContextLineageQueryInput): Promise<ContextLineageQueryResult>;
  /** 基于 AST 与 trigram 的跨文件符号引用追溯（V2 可选能力）。 */
  traceReferences?(input: ContextTraceReferencesInput): Promise<ContextTraceReferencesResult>;
  /** 文件写入后主动通知增量重索，不等轮询过期（V2 可选能力）。 */
  notifyFileChanges?(workspacePath: string, changedRelativePaths: readonly string[]): Promise<void>;
  /** 测试语义向量连接配置（仅传配置和可选临时 API Key，不持久化凭据）。 */
  testEmbeddingConnection?(
    settings: ContextEmbeddingSettings,
    apiKey?: string,
  ): Promise<ContextEmbeddingTestResult>;
  /** 测试 Cross-Encoder Rerank 连接配置（如 `/v1/rerank` + `bge-rr-v2-m3`）。 */
  testRerankConnection?(
    settings: ContextRerankSettings,
    apiKey?: string,
  ): Promise<ContextRerankTestResult>;
  /**
   * v3 全局管理页：只读批量状态。
   *
   * 与逐路径 `getStatus` 的差别是**禁止副作用**：默认不得创建引擎、不得触发建库。
   * 旧 Host 不实现时，调用方按 `getStatus` 逐条降级，但必须在 UI 上标注「可能触发建库」。
   */
  listIndexStatuses?(
    workspacePaths: readonly string[],
    options?: { startIndexing?: boolean },
  ): Promise<ContextStatusSnapshot[]>;
  /** v3：删除某工作区索引库并释放引擎；幂等，路径不存在视为成功。 */
  deleteIndex?(workspacePath: string): Promise<void>;
  /** v3：暂停后台索引；已完成的 chunk 保留，取消后状态回到 paused。 */
  pauseIndexing?(workspacePath: string): Promise<ContextStatusSnapshot>;
  /** v3：恢复被暂停的工作区索引。 */
  resumeIndexing?(workspacePath: string): Promise<ContextStatusSnapshot>;
  /** v3：取消当前构建；不影响已落库数据。 */
  cancelIndexing?(workspacePath: string): Promise<ContextStatusSnapshot>;
  /** v3：导出该工作区的诊断 JSON（状态、语言、通道就绪度、最近错误）。 */
  exportDiagnostics?(workspacePath: string): Promise<string>;
  /** v3：索引根目录信息（路径、工作区数、总占用）。 */
  getIndexRootInfo?(): Promise<ContextIndexRootInfo>;
  /** v3：迁移索引根目录；先复制校验再切换，失败保留旧根。 */
  migrateIndexRoot?(newRoot: string): Promise<ContextIndexRootInfo>;
  /**
   * v3 M4：显式启用某工作区索引并立即开始构建（唯一允许建库的入口）。
   *
   * 旧 Host 不实现时管理页只展示状态，不提供开关——缺省仍是「未启用」。
   */
  enableIndex?(workspacePath: string): Promise<ContextStatusSnapshot>;
  /**
   * v3 M4：关闭某工作区索引：取消在跑构建、停止文件监听，**保留**磁盘索引库，
   * 之后只是不再自动更新，重新启用即可继续用同一份库。
   */
  disableIndex?(workspacePath: string): Promise<ContextStatusSnapshot>;
}

export const IContextService = createServiceDescriptor<IContextService>(ServiceChannels.Context);

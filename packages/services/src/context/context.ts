import type { Event } from "@zcode/rpc";
import type {
  ContextEmbeddingSettings,
  ContextEmbeddingTestResult,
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
}

export const IContextService = createServiceDescriptor<IContextService>(ServiceChannels.Context);

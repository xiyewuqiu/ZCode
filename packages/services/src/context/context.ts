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
  /** 只读已有状态，不创建引擎、不启动监听或后台构建。 */
  getStatus(workspacePath: string): Promise<ContextStatusSnapshot>;
  /** 显式刷新已启用的工作区。受理后返回当前快照，不等待扫描；完成或失败由状态事件与只读查询反映。 */
  refresh(workspacePath: string): Promise<ContextStatusSnapshot>;
  query(input: ContextQueryInput): Promise<ContextQueryResult>;
  getRepoSymbolMap(input: RepoMapInput): Promise<RepoMapResult>;
  /** 历史提交摘要检索；只做本地词法匹配，不调用模型。 */
  queryLineage(input: ContextLineageQueryInput): Promise<ContextLineageQueryResult>;
  /** 基于 AST 与 trigram 的跨文件符号引用追溯（V2 可选能力）。 */
  traceReferences?(input: ContextTraceReferencesInput): Promise<ContextTraceReferencesResult>;
  /** 文件写入后只通知当前授权代的驻留引擎，不因通知创建引擎或解除暂停。 */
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
   * v3 管理页和胶囊按所属 Host 批量只读，省略选项也不触发建库。
   * 旧 Host 缺少批读时显示不支持，不能回退到可能触发建库的旧版 getStatus。
   */
  listIndexStatuses?(
    workspacePaths: readonly string[],
    options?: { startIndexing?: boolean },
  ): Promise<ContextStatusSnapshot[]>;
  /** v3：撤权后等待当前及已退休实例、在途借用和摘要落盘，再清盘；已不存在视为成功。 */
  deleteIndex?(workspacePath: string): Promise<void>;
  /** v3：暂停后台索引，保留已提交批次和待处理变更。 */
  pauseIndexing?(workspacePath: string): Promise<ContextStatusSnapshot>;
  /** v3：恢复被暂停的工作区索引。 */
  resumeIndexing?(workspacePath: string): Promise<ContextStatusSnapshot>;
  /** v3：取消当前构建并清空待处理变更；不影响已落库数据。 */
  cancelIndexing?(workspacePath: string): Promise<ContextStatusSnapshot>;
  /** v3：导出该工作区的诊断 JSON（状态、语言、通道就绪度、最近错误）。 */
  exportDiagnostics?(workspacePath: string): Promise<string>;
  /** v3：索引根目录信息（路径、工作区数、总占用）。 */
  getIndexRootInfo?(): Promise<ContextIndexRootInfo>;
  /** v3：同根只读返回；不能保证跨进程一致切换时拒绝迁移，保留旧根。 */
  migrateIndexRoot?(newRoot: string): Promise<ContextIndexRootInfo>;
  /**
   * v3 M4：显式启用索引的唯一入口。返回表示已接受构建，不代表已经就绪。
   * 旧 Host 缺少开关方法时管理页只展示状态，不提供对应动作。
   */
  enableIndex?(workspacePath: string): Promise<ContextStatusSnapshot>;
  /**
   * v3 M4：撤销授权、取消构建并停监听后返回，保留磁盘库，不等在途查询和摘要写入。
   * 旧实例由最后一个借用者归还时释放；再启用使用新授权代。
   */
  disableIndex?(workspacePath: string): Promise<ContextStatusSnapshot>;
}

export const IContextService = createServiceDescriptor<IContextService>(ServiceChannels.Context);

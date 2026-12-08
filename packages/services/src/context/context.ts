import type { Event } from "@zcode/rpc";
import type {
  ContextLineageQueryInput,
  ContextLineageQueryResult,
  ContextQueryInput,
  ContextQueryResult,
  ContextStatusSnapshot,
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
}

export const IContextService =
  createServiceDescriptor<IContextService>(ServiceChannels.Context);

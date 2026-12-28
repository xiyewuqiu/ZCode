/**
 * Context Engine 的 v3 只读批查与管理动作契约。
 *
 * 单独成文件是有意的：`architecture-policy.yaml` 对 `contract.ts` 有
 * `maxPublicMethods` 上限，基础服务与可选能力拆开后，两边都能保持小而清晰。
 * RPC 代理会合成方法，只有 isProxyMethodNotFoundError 确认当前方法缺失才在本代停用它；
 * 普通失败不能污染其他能力、其他 Host 或重连后的新代理。
 */
import type { ContextIndexRootInfo, ContextStatusSnapshot } from "@zcode/shared";
import type { ContextServicePort } from "./contract.context.js";

export { isProxyMethodNotFoundError } from "@zcode/rpc";
export type IndexService = ContextServicePort & ContextIndexAdminPort;

export interface ContextIndexAdminPort {
  /** v3：只读批量状态；默认不得触发建库。 */
  listIndexStatuses?(
    workspacePaths: readonly string[],
    options?: { startIndexing?: boolean },
  ): Promise<ContextStatusSnapshot[]>;
  /** v3：仅刷新已启用工作区；不是启用索引的入口。 */
  refresh?(workspacePath: string): Promise<ContextStatusSnapshot>;
  /** v3：状态推送只用于更新已有路由，不替代批读，也不创建引擎。 */
  onDidChangeStatus?: (listener: (status: ContextStatusSnapshot) => void) => {
    dispose(): void;
  };
  /** v3：删除某工作区索引库并释放引擎；幂等，路径不存在视为成功。 */
  deleteIndex?(workspacePath: string): Promise<void>;
  pauseIndexing?(workspacePath: string): Promise<ContextStatusSnapshot>;
  resumeIndexing?(workspacePath: string): Promise<ContextStatusSnapshot>;
  cancelIndexing?(workspacePath: string): Promise<ContextStatusSnapshot>;
  /** 导出该工作区的诊断 JSON（状态、语言、通道就绪度、最近错误）。 */
  exportDiagnostics?(workspacePath: string): Promise<string>;
  /** 索引根目录信息（路径、工作区数、总占用）。 */
  getIndexRootInfo?(): Promise<ContextIndexRootInfo>;
  /** 同根只读返回；Host 无法保证跨进程切换时拒绝迁移，保留旧根。 */
  migrateIndexRoot?(newRoot: string): Promise<ContextIndexRootInfo>;
  /**
   * v3 M4：显式启用索引并开始构建（默认关闭时唯一能建库的动作）。
   * 旧 Host 不实现时行内只显示只读状态，不提供开关。
   */
  enableIndex?(workspacePath: string): Promise<ContextStatusSnapshot>;
  /** v3 M4：关闭索引；取消构建、停止监听、保留磁盘索引库。 */
  disableIndex?(workspacePath: string): Promise<ContextStatusSnapshot>;
}

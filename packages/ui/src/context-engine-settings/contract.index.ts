/**
 * Context Engine 的 v3 管理动作契约（只列全局管理页需要的写入面）。
 *
 * 单独成文件是有意的：`architecture-policy.yaml` 对 `contract.ts` 有
 * `maxPublicMethods` 上限，读取面与动作面拆开后，两边都能保持小而清晰。
 * 所有方法都是 optional：旧 Host 不实现时管理页隐藏对应动作，但**不**回退到会建库的读面。
 */
import type { ContextIndexRootInfo, ContextStatusSnapshot } from "@zcode/shared";

export interface ContextIndexAdminPort {
  /** v3：只读批量状态；默认不得触发建库。 */
  listIndexStatuses?(
    workspacePaths: readonly string[],
    options?: { startIndexing?: boolean },
  ): Promise<ContextStatusSnapshot[]>;
  /** v3：删除某工作区索引库并释放引擎；幂等，路径不存在视为成功。 */
  deleteIndex?(workspacePath: string): Promise<void>;
  pauseIndexing?(workspacePath: string): Promise<ContextStatusSnapshot>;
  resumeIndexing?(workspacePath: string): Promise<ContextStatusSnapshot>;
  cancelIndexing?(workspacePath: string): Promise<ContextStatusSnapshot>;
  /** 导出该工作区的诊断 JSON（状态、语言、通道就绪度、最近错误）。 */
  exportDiagnostics?(workspacePath: string): Promise<string>;
  /** 索引根目录信息（路径、工作区数、总占用）。 */
  getIndexRootInfo?(): Promise<ContextIndexRootInfo>;
  /** 迁移索引根目录；先复制校验再切换，失败保留旧根。 */
  migrateIndexRoot?(newRoot: string): Promise<ContextIndexRootInfo>;
  /**
   * v3 M4：显式启用索引并开始构建（默认关闭时唯一能建库的动作）。
   * 旧 Host 不实现时行内只显示只读状态，不提供开关。
   */
  enableIndex?(workspacePath: string): Promise<ContextStatusSnapshot>;
  /** v3 M4：关闭索引；取消构建、停止监听、保留磁盘索引库。 */
  disableIndex?(workspacePath: string): Promise<ContextStatusSnapshot>;
}

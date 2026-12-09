import type {
  ProjectRepositoryContract,
  ProjectTaskRef,
} from "#src/project-storage/repository-contract.js";
export * from "#src/project-storage/repository-contract.js";
import type { DatabaseSync } from "node:sqlite";
/** Host 项目组织态端口；数据库结构由启动入口一次性初始化。 */
export interface ProjectStorageContract {
  repository(db: DatabaseSync, hostId?: string): ProjectRepositoryContract;
  admitTaskIdentity(
    db: DatabaseSync,
    task: ProjectTaskRef & { forkedFromTaskId?: string },
    hostId?: string,
  ): void;
}

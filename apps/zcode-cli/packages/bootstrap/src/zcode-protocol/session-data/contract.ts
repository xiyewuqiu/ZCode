import type { SessionStorePort } from "@zcode/contracts";
import type { SessionDataFilesPort } from "@zcode/adapters/storage";

/** 项目数据测量与清理依赖的本进程视图；归档永久删除另需存储准入与完成凭据。 */
export interface SessionDataHost {
  store: Required<
    Pick<SessionStorePort, "listOwnedSessionTrees" | "listArtifactReferrers" | "purgeSessions">
  >;
  files: SessionDataFilesPort;
  /** 本进程已加载的会话是否在忙；未加载返回 null。 */
  residency(sessionId: string): "busy" | "idle" | null;
  /** 释放已加载的空闲会话的运行态；不发布 session.removed（删除成功前会话仍是存活事实）。 */
  release(sessionId: string): Promise<void>;
  /** 从本进程所有 sessions-index 投影中移除；会话未加载时也要做，防止下次快照复活。 */
  forgetIndexed(sessionId: string): void;
}

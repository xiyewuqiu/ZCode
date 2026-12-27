import type { SessionLifecycleSnapshot, ZCodeWorkspaceRef } from "@zcode/shared";
export type {
  SessionLifecycleState,
  SessionLifecycleOperation,
  SessionLifecycleFailure,
  SessionLifecycleSnapshot,
} from "@zcode/shared";

/** 仅管理当前进程内的运行实例，不创建/删除持久会话，不替代停止生成接口。 */
export interface SessionLifecycle {
  /** 只读；缺失或删除的 session 报错，不隐式启动。 */
  getState(sessionId: string): Promise<SessionLifecycleSnapshot>;
  /** 幂等恢复已有会话；完成时实例 ready，不提供长期保活租约。 */
  ensureReady(sessionId: string, workspace?: ZCodeWorkspaceRef): Promise<void>;
  /** 幂等释放；预检拒绝无副作用，完成时 unloaded。 */
  stop(sessionId: string): Promise<void>;
  /** 原子占有整个 stop → ensureReady；完成时 ready。 */
  restart(sessionId: string, workspace?: ZCodeWorkspaceRef): Promise<void>;
}

/** 生命周期副作用由宿主注入；停止预检同步，激活预检可异步读取但不得修改归属。 */
export interface SessionLifecycleHost {
  exists(sessionId: string): Promise<boolean>;
  /** 同步读取当前 registry，不单独授予准入。激活返回时必须在册，释放返回时必须已摘除。 */
  hasRuntime(sessionId: string): boolean;
  /** 直接读取同一 registry 的原 record，入册后同步 bindRuntime；若有 residencyFinalizationCount，仅读取原计数。 */
  runtimeToken?(sessionId: string): object | undefined;
  validateActivation(sessionId: string, workspace?: ZCodeWorkspaceRef): Promise<void>;
  /** 入册前的 presence 由物化方负责撤销，撤销失败须报告 resourceReleaseFailed，禁止再按 ID 清理。 */
  activate(sessionId: string, workspace?: ZCodeWorkspaceRef): Promise<void>;
  assertCanStop(sessionId: string): void;
  /** 摘除前复核原 record，排空执行收尾和投影并归还本代 presence 后才可成功返回。 */
  release(sessionId: string, initializationFailed?: boolean): Promise<void>;
  onOperationSettled?(sessionId: string): void;
  onChange?(snapshot: SessionLifecycleSnapshot): void;
}

export class SessionLifecycleError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SessionLifecycleError";
  }
}

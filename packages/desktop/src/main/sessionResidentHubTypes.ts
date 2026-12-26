// SessionResidentHub 的状态类型定义（main 进程唯一会话常驻注册表）。
import type { SessionResidentRegistryStore } from "./sessionResidentRegistryStore.js";

export interface SessionResidentHubLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
}

export interface SessionResidentHostProcess {
  postMessage(message: unknown): void;
  on(event: "message", listener: (message: unknown) => void): unknown;
  once(event: "exit", listener: () => void): unknown;
  off?(
    event: "message" | "exit",
    listener: ((message: unknown) => void) | (() => void),
  ): unknown;
}

export interface RegisteredHost {
  hostId: string;
  /** 0 表示 owner 窗口已关闭但 Host 因只读订阅者被保留（detached 状态）。 */
  windowId: number;
  child: SessionResidentHostProcess;
  onMessage: (message: unknown) => void;
  onExit: () => void;
  /** true: 原窗口已关闭，Host 被 main 保留且尚未被新窗口重新绑定。 */
  detached: boolean;
  /** 已通知 main 回收该保留 Host，避免重复回调。 */
  retentionIdleNotified: boolean;
}

export interface SessionResidentRecord {
  sessionId: string;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  ownerHostId: string;
  ownerWindowId: number;
  /** owner 窗口关闭但 Host 仍保留时为 true；新窗口 rebind 后恢复 false。 */
  ownerWindowDetached: boolean;
  /**
   * true：从上次进程持久化注册表加载的 owner 归属元数据，当前没有 live owner Host。
   * 仅显式 acquire 可按 first-wins 接管为新 owner；不自动把只读订阅者升级为写。
   */
  recoverable: boolean;
  writeOwner: {
    leaseId: string;
    ownerHostId: string;
    acquiredAt: number;
  };
  readonlyLeaseIds: Set<string>;
}

export interface ReadonlyLease {
  leaseId: string;
  sessionId: string;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  ownerHostId: string;
  ownerWindowId: number;
  ownerWindowDetached: boolean;
  subscriberHostId: string;
  subscriberWindowId: number;
  state: "pending-owner-subscribe" | "active";
  ownerSubscriptionId?: string;
  acquireRequestId: string;
  createdAt: number;
}

export interface PendingOwnerSubscribe {
  ownerHostId: string;
  leaseId: string;
  originHostId: string;
  acquireRequestId: string;
  sessionId: string;
  canceled: boolean;
}

export interface PendingOwnerUnsubscribe {
  ownerHostId: string;
  leaseId: string;
  sessionId?: string;
  subscriberHostId?: string;
  subscriberRequestId?: string;
}

export interface PendingOwnerResync {
  ownerHostId: string;
  leaseId: string;
  subscriberHostId: string;
  subscriberRequestId: string;
}

export interface PendingOwnerRead {
  ownerHostId: string;
  originHostId: string;
  originRequestId: string;
  sessionId: string;
}

/**
 * 等待当前（已 detach 的）owner Host 显式同意释放写所有权的接管请求。
 * main 在收到 owner-takeover-result 前保持原 owner 记录不变；失败不留痕。
 */
export interface PendingTakeover {
  ownerHostId: string;
  originHostId: string;
  originRequestId: string;
  sessionId: string;
  workspaceKey: string;
  /** requester Host 在握手期间退出：等待 owner 结果后用一致路径收口，避免旧 owner 已撤销但记录悬空。 */
  originGone: boolean;
}

export interface SessionResidentSessionDescriptor {
  sessionId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  ownerHostId: string;
  ownerWindowId: number;
  ownerWindowDetached: boolean;
  /** true：上次进程遗留在持久化注册表中的可恢复条目，尚未被新 Host 接管。 */
  recoverable: boolean;
  writeLeaseId: string;
  acquiredAt: number;
  readonlyLeaseIds: string[];
}

export interface RetainedHostWindowDetachResult {
  hostId: string;
  sessionIds: string[];
}

export interface SessionResidentHubOptions {
  logger?: SessionResidentHubLogger;
  /** detached 的保留 Host 已无任何只读 lease 时回调 main 回收该 Host（不转移写所有权）。 */
  onRetainedHostIdle?: (hostId: string) => void;
  /** 持久化注册表存储；main 注入 userData/state 路径，测试可注入根目录或显式 store。 */
  registryStore?: SessionResidentRegistryStore;
  /** 测试/装配便利入口：注册表根目录，默认文件 `session-resident-registry.json`。 */
  registryRootDir?: string;
  /** 测试/装配便利入口：注册表完整文件路径（优先于 registryRootDir）。 */
  registryFilePath?: string;
}

// SessionResidentHub 的状态类型定义（main 进程唯一会话常驻注册表）。
import type { SessionResidentAcquireMessage } from "@zcode/shared/session-resident";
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
  readonly role: "window" | "execution-root";
  /** 0 表示没有窗口地址；仅 window 角色允许摘窗后重新绑定。 */
  windowId: number;
  child: SessionResidentHostProcess;
  onMessage: (message: unknown) => void;
  onExit: () => void;
  /** true: 原窗口已关闭，Host 被 main 保留且尚未被新窗口重新绑定。 */
  detached: boolean;
  /** Main 汇总的工作保留信号，不是执行状态副本。 */
  workPending: boolean;
  /** 已收到同代空闲证明并提交回收；真实 exit 前只保留拒绝新请求的屏障。 */
  retiring: boolean;
  /** 原生绑定准备和摘窗清理期间不允许嵌套重绑。 */
  changingWindow: boolean;
  windowGeneration: number;
  /** 仅标记本进程已认领的启动预热，不代表 Agent ready，更不是会话写权。 */
  startupWarmupKey?: string;
  /** 仅执行根持有环境键；路由引用真实登记对象，不能按字符串命中同名后继进程。 */
  executionEnvironment?: string;
  executionRoute?: { root: RegisteredHost; routeId: string };
  /** 只保护同步投递栈，异步在途由原路由关联表持有。 */
  routeDepth: number;
  cancellingProbe: boolean;
  /** 已通知 main 重新取证，不是已提交回收。 */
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
  /** 派生路由不独立签发写权，writeOwner.leaseId 只承载本次绑定的唯一代际。 */
  childOf?: SessionResidentAcquireMessage["childOf"];
  writeOwner: {
    leaseId: string;
    ownerHostId: string;
    acquiredAt: number;
    /** 同步回投可重入；同代已有一次成功回执就不能再被外层投递失败撤销。 */
    delivered?: boolean;
  };
  readonlyLeaseIds: Set<string>;
}

export interface ReadonlyLease {
  leaseId: string;
  writeLeaseId: string;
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
}

export interface PendingOwnerUnsubscribe {
  ownerHostId: string;
  leaseId: string;
  sessionId: string;
  writeLeaseId: string;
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
  writeLeaseId: string;
  leaseId?: string;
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
  writeLeaseId: string;
  originHostId: string;
  originWindowId: number;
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
  /** 运行租约仍归 TaskRealtimeBus；签发写归属前只读复核，不能复制运行中队列。 */
  getRunOwnerHostId?: (workspaceKey: string, sessionId: string) => string | undefined;
  /** 新路由已登记、尚未转发：先撤销原探测，避免合法请求被封写窗口误拒绝。 */
  onRetainedHostRouted?: (hostId: string) => void;
  /** detached 且无工作、只读租约及在途路由时同步回调，可重新设置工作保留信号。 */
  onRetainedHostIdle?: (hostId: string) => void;
  /** 持久化注册表存储；main 注入 userData/state 路径，测试可注入根目录或显式 store。 */
  registryStore?: SessionResidentRegistryStore;
  /** 测试/装配便利入口：注册表根目录，默认文件 `session-resident-registry.json`。 */
  registryRootDir?: string;
  /** 测试/装配便利入口：注册表完整文件路径（优先于 registryRootDir）。 */
  registryFilePath?: string;
}

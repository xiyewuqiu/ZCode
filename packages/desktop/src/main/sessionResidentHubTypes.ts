// SessionResidentHub 的状态类型定义（main 进程唯一会话常驻注册表）。
export interface SessionResidentHubLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
}

export interface SessionResidentHostProcess {
  postMessage(message: unknown): void;
  on(event: "message", listener: (message: unknown) => void): unknown;
  once(event: "exit", listener: () => void): unknown;
  off?(event: "message", listener: (message: unknown) => void): unknown;
}

export interface RegisteredHost {
  hostId: string;
  windowId: number;
  child: SessionResidentHostProcess;
  onMessage: (message: unknown) => void;
  onExit: () => void;
}

export interface SessionResidentRecord {
  sessionId: string;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  ownerHostId: string;
  ownerWindowId: number;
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

export interface SessionResidentSessionDescriptor {
  sessionId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  ownerHostId: string;
  ownerWindowId: number;
  writeLeaseId: string;
  acquiredAt: number;
  readonlyLeaseIds: string[];
}

export interface SessionResidentHubOptions {
  logger?: SessionResidentHubLogger;
}

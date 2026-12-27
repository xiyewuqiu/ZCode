import type { Event } from "@zcode/rpc";
import type { IZCodeAgentService } from "@zcode/services";
import type { SessionLifecycleSnapshot } from "@zcode/shared";
import type {
  SessionResidentAcquireMessage,
  SessionResidentReadonlyMethod,
  SessionResidentSubscribeOptions,
  SessionResidentWorkspaceTarget,
} from "@zcode/shared/session-resident";
import type {
  ConversationTopicWireCandidate,
  V4ConversationResyncResult,
  V4ConversationSubscribeResult,
} from "@zcode/shared/zcode-protocol-v4";
import type {
  SessionResidentLocalOwner,
  SessionResidentOwnerBridge,
  SessionResidentOwnerBridgeOptions,
} from "./owner-types.js";
import type { SessionResidentHostLogger } from "./utils.js";

export type SessionResidentBridgeLogger = SessionResidentHostLogger;

export interface SessionResidentBridgeOptions {
  postMessage: (message: unknown) => void;
  /** 返回本 Host 的真实本地 agentService（不是包装后的 proxy）。 */
  getAgentService: () => IZCodeAgentService | null | undefined;
  logger?: SessionResidentBridgeLogger;
  createRequestId?: (prefix: string) => string;
  isDraining?: () => boolean;
  releaseIdleSessionForTakeover?: SessionResidentOwnerBridgeOptions["releaseIdleSessionForTakeover"];
}

export interface SessionResidentBridgeAcquireInput extends SessionResidentWorkspaceTarget {
  sessionId: string;
  options: SessionResidentSubscribeOptions;
  writeOnly?: true;
  childOf?: SessionResidentAcquireMessage["childOf"];
  /** 原端口关闭或该连接又发出新订阅时，旧 ACK 只能用于清理。 */
  isCurrent?: () => boolean;
  /** ACK 与首帧可能同栈到达，在 resolve 前交给原 attachment 识别，绝不随 wire 传输。 */
  onReadonlyLease?: (leaseId: string) => void;
}

export type SessionResidentBridgeAcquireOutcome =
  | { mode: "owner"; owner: SessionResidentLocalOwner }
  | {
      mode: "readonly";
      leaseId: string;
      ownerHostId: string;
      result: V4ConversationSubscribeResult;
    };

export type SessionResidentBridgeReadOutcome =
  | { route: "local" }
  | { route: "remote"; result: unknown };

export type SessionResidentBridgeReadMethod = SessionResidentReadonlyMethod;

export interface SessionResidentBridgeReadInput extends SessionResidentWorkspaceTarget {
  sessionId: string;
  method: SessionResidentBridgeReadMethod;
  params: Record<string, unknown>;
  leaseId?: string;
}

export interface SessionResidentBridgeTakeoverInput extends SessionResidentWorkspaceTarget {
  sessionId: string;
  /** 本地 attachment 生命周期，不序列化到协议。 */
  isDetached?: () => boolean;
}

export type SessionResidentBridgeTakeoverOutcome = {
  mode: "owner";
  ownerHostId: string;
  previousOwnerHostId?: string;
};

export interface SessionResidentBridge {
  handleMessage(raw: unknown): boolean;
  acquire(input: SessionResidentBridgeAcquireInput): Promise<SessionResidentBridgeAcquireOutcome>;
  takeover(input: SessionResidentBridgeTakeoverInput): Promise<SessionResidentBridgeTakeoverOutcome>;
  cleanup(operation: Promise<void>): void;
  release(leaseId: string): Promise<void>;
  isActiveLease(leaseId: string): boolean;
  resync(
    leaseId: string,
    params: { base: { logEpoch: string; seq: number } | null; forceSnapshot?: boolean },
  ): Promise<V4ConversationResyncResult>;
  read(input: SessionResidentBridgeReadInput): Promise<SessionResidentBridgeReadOutcome>;
  isReadonlySession(target: SessionResidentWorkspaceTarget, sessionId: string): boolean;
  isOwnerRevoked(target: SessionResidentWorkspaceTarget, sessionId: string): boolean;
  hasReadonlyLeaseForWorkspace(target: SessionResidentWorkspaceTarget): boolean;
  getUnavailableLifecycle(
    target: SessionResidentWorkspaceTarget,
    sessionId: string,
  ): SessionLifecycleSnapshot | null;
  recordOwnerUnavailable(
    target: SessionResidentWorkspaceTarget,
    sessionId: string,
    reason?: string,
  ): SessionLifecycleSnapshot;
  localOwner: SessionResidentOwnerBridge["localOwner"];
  runLocalOperation: SessionResidentOwnerBridge["runLocalOperation"];
  noteLocalOwner: SessionResidentOwnerBridge["noteLocalOwner"];
  runOwnerRelease: SessionResidentOwnerBridge["runOwnerRelease"];
  retireSubscription: SessionResidentOwnerBridge["retireSubscription"];
  hasPendingWork(): boolean;
  onReadonlyFrame(target: SessionResidentWorkspaceTarget, accepts?: (leaseId: string) => boolean): Event<ConversationTopicWireCandidate>;
  onReadonlyLifecycle(target: SessionResidentWorkspaceTarget): Event<SessionLifecycleSnapshot>;
  dispose(): void;
}

export interface SubscriberLeaseRecord {
  leaseId: string;
  ownerHostId: string;
  target: SessionResidentWorkspaceTarget;
  workspaceKey: string;
  sessionId: string;
  subscriptionId: string;
  unavailable: boolean;
}

export interface PendingAcquire {
  resolve: (outcome: SessionResidentBridgeAcquireOutcome) => void;
  reject: (error: Error) => void;
  input: SessionResidentBridgeAcquireInput;
}

export interface PendingRelease {
  resolve: () => void;
  reject: (error: Error) => void;
}

export interface PendingResync {
  resolve: (result: V4ConversationResyncResult) => void;
  reject: (error: Error) => void;
}

export interface PendingRead {
  resolve: (outcome: SessionResidentBridgeReadOutcome) => void;
  reject: (error: Error) => void;
}

export interface PendingTakeover {
  resolve: (outcome: SessionResidentBridgeTakeoverOutcome) => void;
  reject: (error: Error) => void;
  input: SessionResidentBridgeTakeoverInput;
}

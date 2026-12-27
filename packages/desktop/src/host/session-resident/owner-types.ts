import type { IDisposable } from "@zcode/rpc";
import type { IZCodeAgentService, ZCodeAgentSessionTarget } from "@zcode/services";
import type {
  SessionResidentAcquireMessage,
  SessionResidentOwnerReadMessage,
  SessionResidentOwnerResyncMessage,
  SessionResidentOwnerSubscribeMessage,
  SessionResidentOwnerTakeoverRequestMessage,
  SessionResidentOwnerUnsubscribeMessage,
  SessionResidentSubscribeOptions,
  SessionResidentWorkspaceTarget,
} from "@zcode/shared/session-resident";
import type { ConversationTopicWireCandidate } from "@zcode/shared/zcode-protocol-v4";
import type { SessionResidentHostLogger } from "./utils.js";

export interface SessionResidentOwnerBridgeOptions {
  postMessage: (message: unknown) => void;
  getAgentService: () => IZCodeAgentService | null | undefined;
  logger?: SessionResidentHostLogger;
  isDraining?: () => boolean;
  releaseIdleSessionForTakeover?: (
    base: IZCodeAgentService,
    params: ZCodeAgentSessionTarget,
  ) => Promise<boolean>;
}

/** main 授予的本轮归属；异步回调只能操作捕获的实例，不能按 sessionId 重查并操作新一轮。 */
export interface SessionResidentLocalOwner {
  readonly target: SessionResidentWorkspaceTarget;
  readonly sessionId: string;
  readonly writeLeaseId: string;
  readonly runtimeRevision: number;
}

export type ChildOf = NonNullable<SessionResidentAcquireMessage["childOf"]>;

export interface LocalOwner extends SessionResidentLocalOwner {
  runtimeRevision: number;
  // 关联到原对象而非 sessionId；child 的 writeLeaseId 仅是本次 binding generation。
  parent?: LocalOwner;
  kind?: ChildOf["kind"];
  takeoverRequestId?: string;
  announced: boolean;
  releasing: boolean;
  retiring: Set<Promise<void>>;
  interrupted?: string;
  runtimeReleased?: boolean;
  closeReason?: string;
}

export interface SessionResidentOwnerBridge {
  handleOwnerSubscribe(message: SessionResidentOwnerSubscribeMessage): Promise<void>;
  handleOwnerUnsubscribe(message: SessionResidentOwnerUnsubscribeMessage): Promise<void>;
  handleOwnerResync(message: SessionResidentOwnerResyncMessage): Promise<void>;
  handleOwnerRead(message: SessionResidentOwnerReadMessage): Promise<void>;
  handleOwnerTakeoverRequest(message: SessionResidentOwnerTakeoverRequestMessage): Promise<void>;
  acceptOwnerGrant(
    target: SessionResidentWorkspaceTarget,
    sessionId: string,
    writeLeaseId?: string,
    childOf?: ChildOf,
  ): SessionResidentLocalOwner;
  retireSubscription(grant: SessionResidentLocalOwner, operation: () => Promise<void>): Promise<void>;
  localOwner(target: SessionResidentWorkspaceTarget, sessionId: string): SessionResidentLocalOwner | undefined;
  runLocalOperation<T>(
    target: SessionResidentWorkspaceTarget,
    sessionId: string,
    operation: () => Promise<T>,
  ): Promise<T>;
  noteLocalOwner(owner: SessionResidentLocalOwner): void;
  runOwnerRelease<T>(
    grants: readonly SessionResidentLocalOwner[],
    operation: () => Promise<T>,
    closeReason: (result: T, sessionId: string) => string | undefined,
  ): Promise<T>;
  isOwnerRevoked(target: SessionResidentWorkspaceTarget, sessionId: string): boolean;
  hasPendingWork(): boolean;
  dispose(): void;
}

export interface PendingOwnerSubscription {
  owner: LocalOwner;
  topic: string;
  workspaceKey: string;
  frames: ConversationTopicWireCandidate[];
  stagedBytes: number;
  overflow: boolean;
  cancelled: boolean;
  settled: PromiseWithResolvers<void>;
  cleanupFailure?: Error;
}

export interface OwnerLeaseRecord {
  base: IZCodeAgentService;
  owner: LocalOwner;
  capabilities: SessionResidentSubscribeOptions;
  leaseId: string;
  target: SessionResidentWorkspaceTarget;
  workspaceKey: string;
  sessionId: string;
  subscriptionId: string;
  connectionId: string;
  topic: string;
}

export interface OwnerWorkspaceBinding {
  frameDisposable: IDisposable;
  ownerSessions: Map<string, IDisposable>;
  runtime?: { identity: string; generation: number; unavailable?: boolean };
}

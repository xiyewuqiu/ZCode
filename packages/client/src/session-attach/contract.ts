import type { IServiceAccessor } from "@zcode/services";
// 修复原因（2026-12-27）：SurfaceServiceAccess 由 messageport transport 声明，不能从 websocket 模块导入，
// 否则 attach contract 在 Node consumer 编译时会引用不存在的导出。
import type { SurfaceServiceAccess } from "../messageport.js";
import type {
  ServiceConnection,
  ServiceConnectionState,
} from "../websocket.js";

/**
 * A session attach target is the already-verified route selected by a Surface.
 * The path remains the execution cwd; identity is only the stable workspace key.
 */
export interface SessionAttachTarget {
  readonly workspacePath: string;
  readonly workspaceIdentity?: string;
  readonly remoteSessionId?: string;
  readonly sessionId: string;
}

export type SessionAttachPermission = "unknown" | "readonly" | "owner";
export type SessionAttachPhase = "idle" | "connecting" | "ready" | "offline" | "failed" | "closed";

export interface SessionAttachBinding {
  readonly target: SessionAttachTarget;
  readonly services: IServiceAccessor;
  readonly connection: ServiceConnection;
  readonly permission: SessionAttachPermission;
}

export interface SessionAttachStateChange {
  readonly phase: SessionAttachPhase;
  readonly previous: SessionAttachPhase;
  readonly generation?: number;
  readonly reason?: Error;
}

export interface SessionAttachController<TBinding extends SessionAttachBinding = SessionAttachBinding> {
  readonly access: SurfaceServiceAccess;
  readonly phase: SessionAttachPhase;
  readonly current: TBinding | undefined;
  readonly onDidChange: (listener: (change: SessionAttachStateChange) => void) => { dispose(): void };
  connect(): Promise<TBinding>;
  reconnect(): Promise<TBinding>;
  disconnect(reason?: Error): void;
  dispose(): void;
}

export function sessionAttachWorkspaceKey(target: Pick<SessionAttachTarget, "workspacePath" | "workspaceIdentity">): string {
  const identity = target.workspaceIdentity?.trim();
  return identity || target.workspacePath;
}

export function assertSessionAttachTarget(target: SessionAttachTarget): SessionAttachTarget {
  if (!target.workspacePath || target.workspacePath.trim() !== target.workspacePath ||
      !target.sessionId || target.sessionId.trim() !== target.sessionId ||
      (target.remoteSessionId !== undefined &&
        (!target.remoteSessionId || target.remoteSessionId.trim() !== target.remoteSessionId)) ||
      (target.workspaceIdentity !== undefined && !target.workspaceIdentity.trim()) ||
      Boolean(target.workspaceIdentity?.trim()) !== Boolean(target.remoteSessionId)) {
    throw new TypeError("Invalid session attachment target.");
  }
  return target;
}

export function sameSessionAttachTarget(left: SessionAttachTarget, right: SessionAttachTarget): boolean {
  return sessionAttachWorkspaceKey(left) === sessionAttachWorkspaceKey(right) &&
    left.workspacePath === right.workspacePath &&
    left.remoteSessionId === right.remoteSessionId &&
    left.sessionId === right.sessionId;
}

export function phaseFromConnectionState(state: ServiceConnectionState): SessionAttachPhase {
  switch (state) {
    case "connecting": return "connecting";
    case "ready": return "ready";
    case "closing":
    case "closed": return "offline";
  }
}

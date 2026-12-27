// Host 侧 session-resident 共享小工具（纯函数/错误构造），避开 bridge 与 owner 模块循环依赖。
import {
  SESSION_RESIDENT_OWNER_REVOKED_FAULT,
  SESSION_RESIDENT_READONLY_FAULT,
  sessionResidentWorkspaceKey,
  type SessionResidentSubscribeOptions,
  type SessionResidentWorkspaceTarget,
} from "@zcode/shared/session-resident";

export interface SessionResidentHostLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
}

export const NOOP_SESSION_RESIDENT_HOST_LOGGER: SessionResidentHostLogger = {
  info: () => {},
  warn: () => {},
};

export function workspaceFieldsOf(target: SessionResidentWorkspaceTarget): {
  workspacePath: string;
  workspaceIdentity?: string;
} {
  const workspaceIdentity = target.workspaceIdentity?.trim();
  return {
    workspacePath: target.workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
  };
}

export function sessionResidentSessionKeyOf(
  target: SessionResidentWorkspaceTarget,
  sessionId: string,
): string {
  return `${sessionResidentWorkspaceKey(target)}\0${sessionId}`;
}

export function stripTrustedCarrier(params: Record<string, unknown>): Record<string, unknown> {
  const copy = { ...params };
  delete copy["__zcodeTrustedV4Connection"];
  delete copy["__zcodeTrustedV4UnsubscribeRoute"];
  return copy;
}

export function withTrustedCarrier(
  params: Record<string, unknown>,
  connectionId: string,
  capabilities: SessionResidentSubscribeOptions = {},
): Record<string, unknown> {
  const copy = stripTrustedCarrier(params);
  copy["__zcodeTrustedV4Connection"] = {
    connectionId,
    clientMode: capabilities.clientMode ?? "desktop-continuous",
    ...(capabilities.workflowRunDeltas === true ? { workflowRunDeltas: true } : {}),
    ...(capabilities.pluginDiscoveryUi === true ? { pluginDiscoveryUi: true } : {}),
    ...(capabilities.historyFirst === true ? { historyFirst: true } : {}),
  };
  return copy;
}

export function createSessionResidentError(
  code: string,
  message: string,
): Error & { code?: string } {
  const error = new Error(message) as Error & { code?: string };
  error.code = code;
  return error;
}

export function createSessionResidentReadonlyError(
  sessionId: string,
): Error & { code?: string } {
  return createSessionResidentError(
    "sessionResidentReadonly",
    `${SESSION_RESIDENT_READONLY_FAULT}: session ${sessionId} is attached read-only`,
  );
}

/** 旧 owner 在写所有权被接管/撤销后继续写必须失败，防止双写。 */
export function createSessionResidentOwnerRevokedError(
  sessionId: string,
): Error & { code?: string } {
  return createSessionResidentError(
    "sessionResidentOwnerRevoked",
    `${SESSION_RESIDENT_OWNER_REVOKED_FAULT}: session ${sessionId} write ownership was revoked`,
  );
}

export function isSessionResidentOwnerUnavailableError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "sessionResidentOwnerUnavailable"
  );
}

export function sessionResidentErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function sessionResidentErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && code.length > 0 ? code : undefined;
}

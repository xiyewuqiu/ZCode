import { randomUUID } from "node:crypto";
import type { ZCodeAgentConnectionScope, ZCodeAgentV4ConnectionContext } from "@zcode/services";
import type { ExternalApiWorkspaceTarget, ZCodeSessionInfo } from "@zcode/shared";
import { helloMessageSchema } from "@zcode/shared/zcode-protocol-v4";
import { ExternalApiRequestError } from "./errors.js";
import type { ExternalApiConnection } from "./types.js";

export function assertSessionTarget(workspace: ExternalApiWorkspaceTarget, info: ZCodeSessionInfo, sessionId?: string): void {
  // 修复原因（2026-12-27）：工作树 cwd 可不同，但显式返回的项目身份不能指向另一个项目。
  const key = workspace.workspaceIdentity?.trim() || workspace.workspacePath;
  const identityMismatch = workspace.workspaceIdentity !== undefined &&
    (info.workspace.workspaceIdentity === undefined ||
      info.workspace.workspaceIdentity.trim() !== workspace.workspaceIdentity.trim());
  if (info.workspace.workspaceKey !== key ||
      identityMismatch ||
      info.workspace.remoteSessionId !== workspace.remoteSessionId ||
      (sessionId !== undefined && info.sessionId !== sessionId)) {
    throw new ExternalApiRequestError("invalid_response", "Session target mismatch");
  }
}

/** 对没有 AbortSignal 入参的 Host RPC 只停止等待；迟到结果不能推进当前连接。 */
export async function waitForExternalResult<T>(task: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return task;
  let interrupt!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    interrupt = () => reject(signal.reason);
    if (signal.aborted) interrupt();
    else signal.addEventListener("abort", interrupt, { once: true });
  });
  try {
    return await Promise.race([interrupted, task]);
  } finally {
    signal.removeEventListener("abort", interrupt);
  }
}

export type ExternalApiScopeFactory = (
  context: ZCodeAgentV4ConnectionContext,
  ownerLifetime?: AbortSignal,
) => ZCodeAgentConnectionScope;

// 只绑定 transport 创建的握手对象。短命令、观察者都不是写权所有者；即使复用
// clientId 或重注册原对象，也不能把旧 scope 的写权或取消信号带给新握手。
const ownerLifetimes = new WeakMap<ExternalApiConnection, AbortSignal>();

export function bindExternalApiConnectionLifetime(
  connection: ExternalApiConnection,
  lifetime: AbortSignal,
): ExternalApiConnection {
  const registered = Object.freeze({ ...connection });
  ownerLifetimes.set(registered, lifetime);
  return registered;
}

export function externalClientId(connection: ExternalApiConnection): string {
  return `external:${connection.clientId}`;
}

/** 每个观察者独占路由，同一握手下的多个观察者不能互相替换。 */
export async function openExternalApiScope(
  createScope: ExternalApiScopeFactory,
  connection: ExternalApiConnection,
  signal?: AbortSignal,
  target?: ExternalApiWorkspaceTarget & { sessionId: string; runtimePolicy?: "existing-only" },
): Promise<ZCodeAgentConnectionScope> {
  signal?.throwIfAborted();
  const connectionId = `external-${randomUUID()}`;
  const context: ZCodeAgentV4ConnectionContext = {
    connectionId,
    clientMode: "web-remote-replayable",
    role: "terminal-client",
  };
  const lifetime = ownerLifetimes.get(connection);
  lifetime?.throwIfAborted();
  const scope = lifetime ? createScope(context, lifetime) : createScope(context);
  try {
    const hello = helloMessageSchema.parse(await waitForExternalResult(scope.service.helloConversationV4(), signal));
    if (hello.connectionId !== connectionId || hello.clientMode !== "web-remote-replayable") {
      throw new Error("Mismatched external API host binding");
    }
    signal?.throwIfAborted();
    await waitForExternalResult(scope.service.initializeConversationV4({
      kind: "clientHello",
      protocolVersion: hello.protocolVersion,
      clientId: externalClientId(connection),
      appVersion: connection.serverVersion,
    }), signal);
    if (target) {
      signal?.throwIfAborted();
      const { sessionId, runtimePolicy: _runtimePolicy, ...workspace } = target;
      // 修复原因（2026-12-27）：写 scope 过去只在 stop 显式带 existing-only，普通命令会让未知 session
      // 触发 runtime 冷启动，绕过“既有目标先核对”的准入边界。所有显式目标统一只查现存会话。
      const rows = await waitForExternalResult(scope.service.listSessions({
        ...workspace,
        runtimePolicy: "existing-only",
        sessionIds: [sessionId],
      }), signal);
      if (rows.length !== 1 || !rows[0]) throw ExternalApiRequestError.workspaceForbidden(workspace.workspacePath);
      assertSessionTarget(workspace, rows[0], sessionId);
    }
    signal?.throwIfAborted();
    return scope;
  } catch (error) {
    await scope.dispose();
    throw error;
  }
}

export const DEFAULT_EXTERNAL_API_CONNECTION_TTL_MS = 60 * 60 * 1000;

export interface ExternalApiConnectionRegistryOptions {
  ttlMs?: number;
  now?: () => number;
}

export interface ExternalApiConnectionRegistryResult {
  connection?: ExternalApiConnection;
  signal?: AbortSignal;
  expired?: boolean;
}

export interface ExternalApiConnectionRegistry {
  register(connection: ExternalApiConnection): void;
  get(connectionId: string): ExternalApiConnectionRegistryResult;
  delete(connectionId: string): void;
  size(): number;
  dispose(): void;
}

interface ConnectionEntry {
  connection: ExternalApiConnection;
  expiresAt: number;
  lifetime: AbortController;
  timer: ReturnType<typeof setTimeout>;
}

/** HTTP transport 的进程内连接表：握手快照（能力/协议版本）只读绑定，附带绝对 TTL。 */
export function createExternalApiConnectionRegistry(
  options: ExternalApiConnectionRegistryOptions = {},
): ExternalApiConnectionRegistry {
  const ttlMs = options.ttlMs ?? DEFAULT_EXTERNAL_API_CONNECTION_TTL_MS;
  const now = options.now ?? Date.now;
  const entries = new Map<string, ConnectionEntry>();

  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > 2_147_483_647) throw new RangeError("Invalid external API connection TTL");
  const remove = (id: string): void => {
    const entry = entries.get(id);
    if (!entry) return;
    entries.delete(id);
    clearTimeout(entry.timer);
    entry.lifetime.abort();
  };
  const purgeExpired = (at: number): void => {
    for (const [connectionId, entry] of entries) {
      if (entry.expiresAt <= at || entry.lifetime.signal.aborted) remove(connectionId);
    }
  };

  return {
    register(connection) {
      const at = now();
      purgeExpired(at);
      remove(connection.connectionId);
      // SSE 不一定有下一次 get；绝对 TTL 必须主动打断打开中及已建立的订阅，并立即摘掉过期表项。
      const lifetime = new AbortController();
      const timer = setTimeout(() => remove(connection.connectionId), ttlMs);
      timer.unref?.();
      const registered = bindExternalApiConnectionLifetime(connection, lifetime.signal);
      entries.set(connection.connectionId, { connection: registered, lifetime, timer, expiresAt: at + ttlMs });
    },
    get(connectionId) {
      const at = now();
      const entry = entries.get(connectionId);
      if (!entry) return {};
      if (entry.expiresAt <= at || entry.lifetime.signal.aborted) {
        remove(connectionId);
        return { expired: true };
      }
      return { connection: entry.connection, signal: entry.lifetime.signal };
    },
    delete: remove,
    size() {
      purgeExpired(now());
      return entries.size;
    },
    dispose() {
      for (const id of entries.keys()) remove(id);
    },
  };
}

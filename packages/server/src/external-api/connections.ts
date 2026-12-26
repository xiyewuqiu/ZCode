import type { ExternalApiConnection } from "./types.js";

export const DEFAULT_EXTERNAL_API_CONNECTION_TTL_MS = 60 * 60 * 1000;

export interface ExternalApiConnectionRegistryOptions {
  ttlMs?: number;
  now?: () => number;
}

export interface ExternalApiConnectionRegistryResult {
  connection?: ExternalApiConnection;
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
}

/** HTTP transport 的进程内连接表：握手快照（能力/协议版本）只读绑定，附带绝对 TTL。 */
export function createExternalApiConnectionRegistry(
  options: ExternalApiConnectionRegistryOptions = {},
): ExternalApiConnectionRegistry {
  const ttlMs = options.ttlMs ?? DEFAULT_EXTERNAL_API_CONNECTION_TTL_MS;
  const now = options.now ?? Date.now;
  const entries = new Map<string, ConnectionEntry>();

  const purgeExpired = (at: number): void => {
    for (const [connectionId, entry] of entries) {
      if (entry.expiresAt <= at) entries.delete(connectionId);
    }
  };

  return {
    register(connection) {
      const at = now();
      purgeExpired(at);
      entries.set(connection.connectionId, {
        connection,
        expiresAt: at + Math.max(1, ttlMs),
      });
    },
    get(connectionId) {
      const at = now();
      const entry = entries.get(connectionId);
      if (!entry) return {};
      if (entry.expiresAt <= at) {
        entries.delete(connectionId);
        return { expired: true };
      }
      return { connection: entry.connection };
    },
    delete(connectionId) {
      entries.delete(connectionId);
    },
    size() {
      purgeExpired(now());
      return entries.size;
    },
    dispose() {
      entries.clear();
    },
  };
}

import { sessionResidentWorkspaceKey } from "@zcode/shared/session-resident";
import type {
  SessionResidentHubLogger,
  SessionResidentRecord,
} from "./sessionResidentHubTypes.js";
import type {
  SessionResidentRegistryEntry,
  SessionResidentRegistryStore,
} from "./sessionResidentRegistryStore.js";

type RegistrySnapshot = {
  entries: SessionResidentRegistryEntry[];
  force: boolean;
  clear: boolean;
};

export interface SessionResidentRegistryPersistence {
  restore(): void;
  freezeForShutdown(): void;
  clearForDataRemoval(): void;
  persist(options?: { force?: boolean }): void;
}

export interface SessionResidentRegistryPersistenceOptions {
  logger: SessionResidentHubLogger;
  registryStore?: SessionResidentRegistryStore;
  sessions: Map<string, SessionResidentRecord>;
  isFrozenForShutdown(): boolean;
  freezeForShutdownState(): void;
}

/**
 * 持久化只保存 owner 元数据，不参与 Host/lease 路由。
 *
 * 这里单独持有同步 store 的重入合并，避免 Hub 的消息处理路径同时承担文件快照状态。
 * `sessions` 仍由 Hub 作为唯一事实源传入；本模块不缓存会话投影。
 */
export function createSessionResidentRegistryPersistence(
  options: SessionResidentRegistryPersistenceOptions,
): SessionResidentRegistryPersistence {
  const { logger, registryStore, sessions } = options;
  let lastPersistedRegistryJson: string | undefined;
  let registryCommit: { latest: RegistrySnapshot } | undefined;

  const commit = (snapshot: RegistrySnapshot): void => {
    if (!registryStore) return;
    // store 或其日志可同步重入。只保留最新元数据快照，旧写返回之后再提交；清空不能被覆盖。
    if (registryCommit) {
      if (!registryCommit.latest.clear) registryCommit.latest = snapshot;
      return;
    }
    const commitState = { latest: snapshot };
    registryCommit = commitState;
    try {
      for (;;) {
        const current = commitState.latest;
        const serialized = JSON.stringify(current.entries);
        if (!current.force && serialized === lastPersistedRegistryJson) break;
        try {
          const saved = current.clear ? registryStore.clear() : registryStore.save(current.entries);
          lastPersistedRegistryJson = saved === false ? undefined : serialized;
        } catch (error) {
          lastPersistedRegistryJson = undefined;
          logger.warn("[session-resident] failed to commit registry", { error });
        }
        if (current === commitState.latest) break;
      }
    } finally {
      registryCommit = undefined;
    }
  };

  const persist = (persistOptions: { force?: boolean } = {}): void => {
    if (!registryStore || (options.isFrozenForShutdown() && !persistOptions.force)) return;
    const entries: SessionResidentRegistryEntry[] = [...sessions.values()]
      // 回投可重入冻结或另一条归属变更。未送达的占位与临时 child 都不是可恢复写代。
      .filter((record) => !record.childOf && (record.recoverable || record.writeOwner.delivered))
      .map((record) => ({
        sessionId: record.sessionId,
        workspacePath: record.workspacePath,
        ...(record.workspaceIdentity ? { workspaceIdentity: record.workspaceIdentity } : {}),
        ownerHostId: record.ownerHostId,
        ownerWindowId: record.ownerWindowId,
        writeLeaseId: record.writeOwner.leaseId,
        acquiredAt: record.writeOwner.acquiredAt,
      }))
      .sort((left, right) => left.sessionId.localeCompare(right.sessionId));
    commit({ entries, force: !!persistOptions.force, clear: false });
  };

  return {
    restore(): void {
      let entries: SessionResidentRegistryEntry[];
      try {
        entries = registryStore?.load() ?? [];
      } catch (error) {
        logger.warn("[session-resident] failed to restore registry", { error });
        return;
      }
      for (const entry of entries) {
        // 注入的 store 也必须与文件加载同样首条优先，不能让重复 ID 改写首次恢复的工作区约束。
        if (sessions.has(entry.sessionId)) continue;
        sessions.set(entry.sessionId, {
          sessionId: entry.sessionId,
          workspaceKey: sessionResidentWorkspaceKey(entry),
          workspacePath: entry.workspacePath,
          ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}),
          ownerHostId: entry.ownerHostId,
          ownerWindowId: entry.ownerWindowId,
          ownerWindowDetached: false,
          recoverable: true,
          writeOwner: {
            leaseId: entry.writeLeaseId,
            ownerHostId: entry.ownerHostId,
            acquiredAt: entry.acquiredAt,
          },
          readonlyLeaseIds: new Set(),
        });
      }
      if (entries.length > 0) {
        logger.info("[session-resident] restored persisted sessions as recoverable", {
          count: entries.length,
        });
      }
    },

    freezeForShutdown(): void {
      if (options.isFrozenForShutdown()) return;
      options.freezeForShutdownState();
      persist({ force: true });
    },

    clearForDataRemoval(): void {
      options.freezeForShutdownState();
      commit({ entries: [], force: true, clear: true });
    },

    persist,
  };
}

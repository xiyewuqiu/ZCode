import { useEffect, useSyncExternalStore } from "react";
import type { ConversationSnapshot } from "@zcode/shared/zcode-protocol-v4";
import { logger } from "@/logger.js";
import { pendingCommandRegistry, type PendingCommandEntry } from "@/v4/pendingCommandRegistry.js";
import { isPendingCommandForWorkspace } from "@/v4/pendingCommandWorkspace.js";
import type { SessionDataLayer } from "@/v4/sessionDataLayer.js";

export interface UsePendingCommandRecoveryOptions {
  layer: SessionDataLayer;
  sessionId: string | null;
  snapshot: ConversationSnapshot | null;
  status: "connecting" | "live" | "error" | "closed";
  subscriptionId: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
}

/**
 * pending registry 的 React 接缝：projection 用 queue/guided/transcript anchor 收口；远端 query
 * 只在 subscription 代际进入 live 时执行，不跟随 streaming snapshot 高频重跑。
 */
export function usePendingCommandRecovery({
  layer,
  sessionId,
  snapshot,
  status,
  subscriptionId,
  workspacePath,
  workspaceIdentity,
}: UsePendingCommandRecoveryOptions): readonly PendingCommandEntry[] {
  // 首屏 render 与 effect 之间也可能已有另一 pane 完成结算，直接订阅账本版本。
  const revision = useSyncExternalStore(pendingCommandRegistry.subscribe, pendingCommandRegistry.getRevision);
  const owner = status === "live" && sessionId && subscriptionId && snapshot &&
    layer.isCurrentProjection(sessionId, subscriptionId, snapshot)
    ? layer.projectionOwner(sessionId, subscriptionId) : null;

  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  useEffect(() => {
    // 首发 ACK / query 可能晚于首帧才把 null 桶移到真实 session；重新核对现有快照，
    // 但不能因账本 revision 变化重复发起远程查询。
    if (!owner || !sessionId || !subscriptionId || !snapshot) return;
    if (layer.projectionOwner(sessionId, subscriptionId) !== owner ||
        !layer.isCurrentProjection(sessionId, subscriptionId, snapshot)) return;
    pendingCommandRegistry.reconcileSnapshot(snapshot, workspaceKey);
  }, [layer, owner, revision, sessionId, snapshot, subscriptionId, workspaceKey]);

  useEffect(() => {
    if (!owner || !sessionId || !subscriptionId) return;
    const observer = new AbortController();
    // isCurrent 校验共享的投影代而非某一个 pane，单个 pane 卸载只撤自己的观察权。
    const scope = {
      owner,
      sourceSessionId: sessionId,
      signal: observer.signal,
      isCurrent: () => layer.projectionOwner(sessionId, subscriptionId) === owner,
    };
    void Promise.all(
      [sessionId, null].map((target) =>
        pendingCommandRegistry.reconcileSession(
          target,
          (params) => layer.queryCommands(params),
          workspaceKey,
          scope,
        ),
      ),
    ).catch((error) => {
      if (!observer.signal.aborted && scope.isCurrent()) {
        logger.warn("[v4-pending-command] 重连对账失败，保留账本等待下次连接", error);
      }
    });
    return () => observer.abort();
  }, [layer, owner, sessionId, subscriptionId, workspaceKey]);

  // sessionId 与 null bucket 都可能跨 Host 重名。无来源的旧线索不能向任意工作区开放重发。
  const matchesOrigin = (entry: PendingCommandEntry) =>
    isPendingCommandForWorkspace(entry, workspacePath, workspaceIdentity);
  const recoverableCreates = pendingCommandRegistry.listRecoverable(null).filter(matchesOrigin);
  if (sessionId === null) return recoverableCreates;
  const scoped = pendingCommandRegistry.listRecoverable(sessionId).filter(matchesOrigin);
  return [...scoped, ...recoverableCreates];
}

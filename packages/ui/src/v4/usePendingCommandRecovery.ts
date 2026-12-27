import { useEffect, useState } from "react";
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
  const [version, setVersion] = useState(0);

  useEffect(() => pendingCommandRegistry.subscribe(() => setVersion((current) => current + 1)), []);

  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  useEffect(() => {
    // wire 快照没有 workspace。不能拿切页前留屏的历史或同名 session 代替当前连接的来源。
    if (status !== "live" || !sessionId || !subscriptionId || !snapshot) return;
    if (!layer.isCurrentProjection(sessionId, subscriptionId, snapshot)) return;
    pendingCommandRegistry.reconcileSnapshot(snapshot, workspaceKey);
  }, [layer, sessionId, snapshot, status, subscriptionId, workspaceKey]);

  useEffect(() => {
    if (status !== "live" || subscriptionId === null) return;
    // 当前 session 与 createSession(null bucket) 可并行查询；registry 内部各自 single-flight。
    const targets: Array<string | null> = sessionId === null ? [null] : [sessionId, null];
    void Promise.all(
      targets.map((target) =>
        pendingCommandRegistry.reconcileSession(
          target,
          (params) => layer.queryCommands(params),
          workspaceKey,
        ),
      ),
    ).catch((error) => {
      logger.warn("[v4-pending-command] 重连对账失败，保留账本等待下次连接", error);
    });
  }, [layer, sessionId, status, subscriptionId, workspaceKey]);

  // sessionId 与 null bucket 都可能跨 Host 重名。无来源的旧线索不能向任意工作区开放重发。
  void version;
  const matchesOrigin = (entry: PendingCommandEntry) =>
    isPendingCommandForWorkspace(entry, workspacePath, workspaceIdentity);
  const recoverableCreates = pendingCommandRegistry.listRecoverable(null).filter(matchesOrigin);
  if (sessionId === null) return recoverableCreates;
  const scoped = pendingCommandRegistry.listRecoverable(sessionId).filter(matchesOrigin);
  return [...scoped, ...recoverableCreates];
}

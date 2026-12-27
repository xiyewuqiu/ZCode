import type { ContextStatusSnapshot } from "@zcode/shared";
import { logger } from "@/logger.js";
import { isProxyMethodNotFoundError, type IndexService } from "./contract.index.js";
import type { IndexRowData } from "./indexOverviewProjection.js";
import { matchIndexSnapshot, type IndexWorkspaceTarget } from "./indexWorkspaceRouting.js";

export interface HostReader {
  targets: readonly IndexWorkspaceTarget[];
  poll(afterAction?: boolean): void;
  dispose(): void;
}

type UpdateRows = (update: (rows: IndexRowData[]) => IndexRowData[]) => void;
export type MarkMissing = (targets: readonly IndexWorkspaceTarget[], method: keyof IndexService) => void;

/** 每个服务独立拥有一个订阅和一次在途批读；其他 Host 的重连、语言或行按钮变化不重启它。 */
export function createHostReader(
  service: IndexService,
  targets: IndexWorkspaceTarget[],
  isLive: (target: IndexWorkspaceTarget) => boolean,
  nextRevision: () => number,
  updateRows: UpdateRows,
  markMissing: MarkMissing,
  canSubscribe: boolean,
): HostReader {
  const members = new Set(targets);
  const paths = targets.map((target) => target.path);
  let disposed = false;
  let reading = false;
  let trailing = false;
  let confirmationPushes: Set<IndexWorkspaceTarget> | undefined;
  let subscription: { dispose(): void } | undefined;
  // 旧代理可能有推送却没有批查。探测期间先缓存推送，确认读面后才开放操作。
  let initialPushes: Map<IndexWorkspaceTarget, ContextStatusSnapshot> | undefined = new Map();
  const current = () => !disposed && targets.every(isLive);

  function dispose() {
    if (disposed) return;
    disposed = true;
    initialPushes = undefined;
    try {
      subscription?.dispose();
    } catch (cause) {
      // 旧连接注销失败不能妨碍其余 Host 清理。
      logger.debug("[context-engine-settings] 注销索引状态订阅失败", { error: String(cause) });
    }
  }

  function subscribe() {
    if (!canSubscribe) return;
    try {
      subscription = service.onDidChangeStatus?.((snapshot) => {
        if (disposed) return;
        const target = matchIndexSnapshot(targets, snapshot);
        if (!target || !isLive(target)) return;
        confirmationPushes?.add(target);
        if (initialPushes) {
          initialPushes.set(target, snapshot);
          return;
        }
        const revision = nextRevision();
        updateRows((rows) => rows.map((row) =>
          row.target === target && row.revision < revision && !row.awaitingRead &&
          (!row.pending || row.pending === "export")
            ? { ...row, snapshot, readState: "ready", revision }
            : row,
        ));
      });
      // 旧 Host 即便没有返回句柄也不能在每次轮询时重复挂监听。
      canSubscribe = false;
    } catch (cause) {
      if (!current()) return;
      if (isProxyMethodNotFoundError(cause, "onDidChangeStatus")) {
        canSubscribe = false;
        markMissing(targets, "onDidChangeStatus");
      } else {
        logger.debug("[context-engine-settings] 订阅索引状态失败", { error: String(cause) });
      }
    }
  }

  async function read(afterAction = false) {
    reading = true;
    const revision = nextRevision();
    const pushed = afterAction ? new Set<IndexWorkspaceTarget>() : undefined;
    confirmationPushes = pushed;
    const received = new Map<IndexWorkspaceTarget, ContextStatusSnapshot>();
    let failed = false;
    try {
      const snapshots = await service.listIndexStatuses!(paths, { startIndexing: false });
      if (!current()) return;
      for (const snapshot of snapshots) {
        const target = matchIndexSnapshot(targets, snapshot);
        if (target) received.set(target, snapshot);
      }
    } catch (cause) {
      if (!current()) return;
      if (isProxyMethodNotFoundError(cause, "listIndexStatuses")) {
        dispose();
        markMissing(targets, "listIndexStatuses");
        return;
      }
      failed = true;
      logger.debug("[context-engine-settings] 读取索引状态失败", { error: String(cause) });
    } finally {
      reading = false;
      confirmationPushes = undefined;
    }
    if (!current()) return;
    if (initialPushes) {
      for (const [target, snapshot] of initialPushes) received.set(target, snapshot);
      initialPushes = undefined;
    }
    updateRows((rows) => rows.map((row) => {
      if (!members.has(row.target) || row.revision > revision || (row.pending && row.pending !== "export")) {
        return row;
      }
      // 动作确认期间的推送没有服务端序号，既可能是旧帧，也可能是建库完成。先解除栅栏，
      // 再用一次普通批读确认当前值，不能让跨过推送的慢读覆盖状态或等到下一次空闲轮询。
      if (row.awaitingRead && pushed?.has(row.target)) return { ...row, revision, awaitingRead: false };
      // 身份矛盾或缺行不能抹掉本代已确认的快照；真正的批读失败则明确展示 failed。
      const snapshot = received.get(row.target) ?? (failed ? null : row.snapshot);
      return { ...row, snapshot, revision, awaitingRead: false, readState: snapshot ? "ready" : "failed" };
    }));
    // 只有新的写操作才再次进入确认读；普通补读期间的推送按 revision 排序，不自激轮询。
    if (trailing || pushed?.size) {
      const confirmNext = trailing;
      trailing = false;
      void read(confirmNext);
    }
  }

  return {
    targets,
    poll(afterAction = false) {
      if (!current()) return;
      subscribe();
      if (reading) trailing ||= afterAction;
      else void read(afterAction);
    },
    dispose,
  };
}

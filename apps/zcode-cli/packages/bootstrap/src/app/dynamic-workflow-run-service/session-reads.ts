import type { DwfRunSessionListItem } from "@zcode/adapters/storage";
import type {
  DynamicWorkflowRunPort,
  DynamicWorkflowRunProgressPayload,
  DynamicWorkflowRunSessionSummary,
} from "@zcode/contracts";
import { WORKFLOW_RUNS_LIMITS } from "@zcode/shared/zcode-protocol-v4";
import { supportsRunEnumeration } from "../dynamic-workflow-run-journal.js";
import { toSessionSummary, type RunRegistryEntry } from "../dynamic-workflow-run-observation.js";
import type { DynamicWorkflowRunServiceDeps } from "./dependencies.js";

/** listRunsForSession 的默认/上限条数（枚举面有界，绝不无界扫库）。 */
const DEFAULT_LIST_RUNS_LIMIT = 16;
const MAX_LIST_RUNS_LIMIT = 64;

/** 只读同一个父会话和 live 注册表；冷恢复不能重放当前进程跑过的 run。 */
export function createSessionReads(
  deps: Pick<DynamicWorkflowRunServiceDeps, "journal" | "parentSessionId" | "logger">,
  runs: ReadonlyMap<string, RunRegistryEntry>,
  replay: (row: DwfRunSessionListItem) => DynamicWorkflowRunProgressPayload[],
): Required<
  Pick<DynamicWorkflowRunPort, "getActivityHistory" | "listRunsForSession" | "replayProgressForSession">
> {
  return {
    async getActivityHistory() {
      const journal = deps.journal as typeof deps.journal & {
        getActivityHistory?: (
          sessionId: string,
        ) => import("@zcode/contracts").DynamicWorkflowActivityHistory;
      };
      return (
        journal.getActivityHistory?.(deps.parentSessionId) ?? { runs: [], childSessionIds: [] }
      );
    },

    async listRunsForSession(limit?: number): Promise<DynamicWorkflowRunSessionSummary[]> {
      if (!supportsRunEnumeration(deps.journal)) {
        // 无枚举查询（如内存 journal）：空列表是诚实答案——内存 journal 里的 run 本就
        // 不会活过进程，重启后的发现面没有可还原的东西。
        return [];
      }
      const capped = Math.max(1, Math.min(limit ?? DEFAULT_LIST_RUNS_LIMIT, MAX_LIST_RUNS_LIMIT));
      let rows: DwfRunSessionListItem[];
      try {
        rows = deps.journal.listRunsByParentSession(deps.parentSessionId, capped);
      } catch (error) {
        deps.logger?.warn?.("Dynamic workflow run enumeration failed", {
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "dynamic_workflow.run.list_failed",
          module: "bootstrap.app",
        });
        return [];
      }
      // 活条目一并交给摘要：会话枚举面与快照 / 列表 / 详情共用同一条优先级（规则三），
      // 否则这一面会独自显示一个被外来写入标死的 run。
      return rows.map((row) => toSessionSummary(row, runs.get(row.runId)));
    },

    async replayProgressForSession(input: {
      excludeRunIds: ReadonlySet<string>;
    }): Promise<DynamicWorkflowRunProgressPayload[]> {
      if (!supportsRunEnumeration(deps.journal)) return [];
      let rows: DwfRunSessionListItem[];
      try {
        // 上界与投影的淘汰同一个常量：冷态 = 一个长寿进程此刻会持有的状态。
        rows = deps.journal.listRunsByParentSession(
          deps.parentSessionId,
          WORKFLOW_RUNS_LIMITS.maxRuns,
        );
      } catch (error) {
        deps.logger?.warn?.("Dynamic workflow run replay enumeration failed", {
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "dynamic_workflow.run.replay_failed",
          module: "bootstrap.app",
        });
        return [];
      }
      const payloads: DynamicWorkflowRunProgressPayload[] = [];
      // 枚举面最近更新在前；回放要最旧优先，reducer 的淘汰才与 live 时的到达顺序同形。
      for (const row of [...rows].reverse()) {
        // 调用方内存里已有事件的 run（本进程跑过）与注册表在飞的 run 都不回放：
        // 它们的事件全在内存 store 里，再喂一遍只会让 run-started 把相位打回起点。
        if (input.excludeRunIds.has(row.runId) || runs.has(row.runId)) continue;
        // 默认并发与 live 侧同源：冷回放的 `run-started` 载荷必须与 live 那一条逐字节相等。
        payloads.push(...replay(row));
      }
      return payloads;
    },
  };
}

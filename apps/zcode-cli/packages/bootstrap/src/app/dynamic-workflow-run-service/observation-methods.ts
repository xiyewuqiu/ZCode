// ============================================================
// Dynamic Workflow Run Service：运行观察方法簇
// ============================================================
// 快照、脚本和等待都只观察父 service 已有的 registry/journal。这里不创建状态，也不
// 重新解释 run 的生命周期；snapshotOf、runHolesOf 和 settleOrAbort 继续是既有事实源。

import type {
  DynamicWorkflowRunPort,
  DynamicWorkflowRunSnapshot,
} from "@zcode/contracts";
import {
  settleOrAbort,
  snapshotOf,
  type RunRegistryEntry,
} from "../dynamic-workflow-run-observation.js";
import { runHolesOf } from "../dynamic-workflow-run-holes.js";
import type { DynamicWorkflowRunServiceDeps } from "./dependencies.js";
import type { WorkflowEscalationRegistry } from "../workflow-escalation-registry.js";

/** 观察方法只持有 registry、journal、升级停驻表和默认并发读法。 */
export interface DynamicWorkflowRunObservationContext {
  deps: Pick<DynamicWorkflowRunServiceDeps, "journal">;
  runs: Map<string, RunRegistryEntry>;
  escalations: WorkflowEscalationRegistry;
  defaultConcurrency: () => number;
  noteForeignTerminalRow: (runId: string) => void;
}

export function createRunObservationMethods(
  ctx: DynamicWorkflowRunObservationContext,
): Pick<DynamicWorkflowRunPort, "getTask" | "getScript" | "waitForTask"> {
  return {
    async getTask(taskId: string): Promise<DynamicWorkflowRunSnapshot | undefined> {
      ctx.noteForeignTerminalRow(taskId);
      return snapshotOf(
        taskId,
        ctx.runs,
        ctx.deps.journal,
        ctx.escalations.pendingFor(taskId),
        ctx.defaultConcurrency(),
        runHolesOf(taskId, ctx.runs.get(taskId), ctx.deps.journal),
      );
    },

    /** 注册表条目优先覆盖 submit → createRun 的微任务间隙，journal 是冷恢复 fallback。 */
    async getScript(runId: string): Promise<string | undefined> {
      return ctx.runs.get(runId)?.scriptText ?? ctx.deps.journal.getRun(runId)?.scriptText;
    },

    async waitForTask(
      taskId: string,
      options?: { signal?: AbortSignal },
    ): Promise<DynamicWorkflowRunSnapshot | undefined> {
      const entry = ctx.runs.get(taskId);
      // 不在注册表里：可能是本进程之前的 run 或未知 id；两种都只投影 journal，不等待。
      if (entry === undefined) {
        return snapshotOf(
          taskId,
          ctx.runs,
          ctx.deps.journal,
          ctx.escalations.pendingFor(taskId),
          ctx.defaultConcurrency(),
          runHolesOf(taskId, undefined, ctx.deps.journal),
        );
      }
      if (entry.terminal === undefined) await settleOrAbort(entry.settlement, options?.signal);
      // 监听器可在等待者醒来前同步 resume 同一 runId。等待绑定旧条目，不能被新一轮投影覆盖。
      const replaced = ctx.runs.get(taskId) !== entry;
      return snapshotOf(
        taskId,
        replaced ? new Map([[taskId, entry]]) : ctx.runs,
        ctx.deps.journal,
        replaced ? [] : ctx.escalations.pendingFor(taskId),
        ctx.defaultConcurrency(),
        runHolesOf(taskId, entry, ctx.deps.journal),
      );
    },
  };
}

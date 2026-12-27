// ============================================================
// Dynamic Workflow Run Service：活体控制方法簇
// ============================================================
// 这些方法不创建 run：retune 只改 live control，fill 只补正在等待的 hole，resolve
// 只回答升级问题，cancel 只中止现有 controller。关闭闸门只属于会启动引擎的入口，
// 所以 retune/fill/resolve/cancel 都保留原来的「不过 close gate」语义。

import type {
  DynamicWorkflowResolveQuestionResult,
  DynamicWorkflowRunCancelInitiator,
  DynamicWorkflowRunFillHoleRequest,
  DynamicWorkflowRunPort,
  DynamicWorkflowRunRetuneRequest,
  DynamicWorkflowRunRetuneResult,
  FillWorkflowHoleResult,
} from "@zcode/contracts";
import { fillDynamicWorkflowHole } from "../dynamic-workflow-run-fill.js";
import { retuneRunConcurrency } from "../dynamic-workflow-run-retune.js";
import type { RunRegistryEntry } from "../dynamic-workflow-run-observation.js";
import type { DynamicWorkflowRunServiceDeps } from "./dependencies.js";
import type { WorkflowEscalationRegistry } from "../workflow-escalation-registry.js";

/** 控制方法只借用父 service 的状态引用，不拥有第二份 registry 或补全队列。 */
export interface DynamicWorkflowRunControlContext {
  deps: DynamicWorkflowRunServiceDeps;
  runs: Map<string, RunRegistryEntry>;
  escalations: WorkflowEscalationRegistry;
  fillQueues: Map<string, Promise<unknown>>;
  defaultConcurrency: () => number;
}

export function createRunControlMethods(
  ctx: DynamicWorkflowRunControlContext,
): Pick<
  DynamicWorkflowRunPort,
  "retuneConcurrency" | "fillHole" | "resolveQuestion" | "cancel"
> {
  return {
    async retuneConcurrency(
      request: DynamicWorkflowRunRetuneRequest,
    ): Promise<DynamicWorkflowRunRetuneResult> {
      return retuneRunConcurrency(
        {
          runs: ctx.runs,
          journal: ctx.deps.journal,
          defaultConcurrency: ctx.defaultConcurrency,
        },
        request,
      );
    },

    async fillHole(request: DynamicWorkflowRunFillHoleRequest): Promise<FillWorkflowHoleResult> {
      return fillDynamicWorkflowHole(
        { deps: ctx.deps, runs: ctx.runs, fillQueues: ctx.fillQueues },
        request,
      );
    },

    async resolveQuestion(
      qid: string,
      answer: string,
    ): Promise<DynamicWorkflowResolveQuestionResult> {
      return ctx.escalations.resolve(qid, answer);
    },

    async cancel(
      runId: string,
      initiator: DynamicWorkflowRunCancelInitiator = "user",
    ): Promise<boolean> {
      const entry = ctx.runs.get(runId);
      // 未知 run（或已结算）没有可中止的东西。返回 false 让上层归一成结构化的 not_found，
      // 而不是报告一次没发生的取消；同一轮的第二个发起方也不能再认领取消。
      if (entry === undefined || entry.terminal !== undefined || entry.controller.signal.aborted) {
        return false;
      }
      // abort 是 harness 里唯一的「真停止」：中止在飞 ask、kill 子进程，引擎经 stop(initiator)
      // 结算 stopped。reason 保留 initiator，继续由 harness 负责把停止原因落库。
      entry.controller.abort(initiator);
      return true;
    },
  };
}

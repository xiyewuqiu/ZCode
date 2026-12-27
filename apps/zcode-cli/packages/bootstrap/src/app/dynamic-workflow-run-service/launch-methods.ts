// ============================================================
// Dynamic Workflow Run Service：启动入口方法簇
// ============================================================
// submit / amend / resume 共享同一份 entry context，但入口门与实际启动逻辑仍由
// dynamic-workflow-run-submit.ts 持有。本模块只负责 service 端口上的关闭闸门与
// operation tracking，不复制注册表或引擎状态。

import type {
  DynamicWorkflowRunAmendRequest,
  DynamicWorkflowRunPort,
  DynamicWorkflowRunSubmitRequest,
} from "@zcode/contracts";
import {
  amendDynamicWorkflowRun,
  resumeDynamicWorkflowRun,
  submitDynamicWorkflowRun,
  type DynamicWorkflowRunEntryContext,
} from "../dynamic-workflow-run-submit.js";

/** 造三条启动入口的窄端口；状态仍由父 service 的 entry context 唯一持有。 */
export function createRunLaunchMethods(
  ctx: DynamicWorkflowRunEntryContext,
  trackOperation: <T>(operation: () => Promise<T>) => Promise<T>,
): Pick<DynamicWorkflowRunPort, "submit" | "amend" | "resume"> {
  return {
    // 三条入口的关闭门与 operation tracking 必须共用同一同步片，不能在这里 await 后再 launch。
    async submit(request: DynamicWorkflowRunSubmitRequest) {
      ctx.assertOpen();
      return trackOperation(() => submitDynamicWorkflowRun(ctx, request));
    },

    async amend(request: DynamicWorkflowRunAmendRequest) {
      ctx.assertOpen();
      return trackOperation(() => amendDynamicWorkflowRun(ctx, request));
    },

    async resume(runId: string) {
      ctx.assertOpen();
      return trackOperation(() => resumeDynamicWorkflowRun(ctx, runId));
    },
  };
}

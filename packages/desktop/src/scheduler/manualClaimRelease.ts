import type { AutomationRepo } from "@zcode/services/node";
import type { ZCodeAutomationTrigger } from "@zcode/shared";

/**
 * 仅对首轮手动派发的发送前取消或明确未准入生效，不能用于结果未知。
 * 修复原因：先查再解锁会误伤下一轮。Repo 在同一事务核验原认领及执行证据，写入失败状态后才解锁。
 */
export async function settleManualDispatchFailure(
  repo: Pick<AutomationRepo, "markManualDispatchFailed">,
  runId: string,
  context: {
    automationId: string;
    workspaceKey: string;
    scheduledAt: number | null;
    trigger: ZCodeAutomationTrigger;
    attempts: number;
  },
  error: string,
): Promise<void> {
  if (context.trigger !== "manual" || context.attempts !== 1) return;
  await repo.markManualDispatchFailed({
    runId,
    automationId: context.automationId,
    workspaceKey: context.workspaceKey,
    scheduledAt: context.scheduledAt,
    trigger: context.trigger,
    expectedAttempt: context.attempts,
    error,
  });
}

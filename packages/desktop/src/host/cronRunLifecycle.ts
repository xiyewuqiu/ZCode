import type {
  ZCodeAutomationRunOutcome,
  ZCodeAutomationTrigger,
} from "@zcode/shared";

export interface CronRunLifecycleIdentity {
  runId: string;
  automationId: string;
  workspaceKey: string;
  scheduledAt: number | null;
  trigger: ZCodeAutomationTrigger;
  /** 首次查账时捕获；计划重试只换尝试号，不换 runId。 */
  expectedAttempt: number;
}

export interface CronRunLifecycleRepo {
  markRunOutcome(
    runId: string,
    outcome: ZCodeAutomationRunOutcome,
    error: string | undefined,
    identity: CronRunLifecycleIdentity,
  ): Promise<void>;
  markManualDispatchFailed(params: CronRunLifecycleIdentity & { error: string }): Promise<void>;
  touchManualClaim(automationId: string, workspaceKey: string, runId: string): Promise<void>;
}

type LogWarn = (message: string, error: unknown) => void;

const MANUAL_CLAIM_HEARTBEAT_MS = 60_000;

export function startManualClaimHeartbeat(
  params: Pick<CronRunLifecycleIdentity, "automationId" | "runId" | "workspaceKey" | "expectedAttempt"> & {
    repo: Pick<CronRunLifecycleRepo, "touchManualClaim">;
    logWarn: LogWarn;
    intervalMs?: number;
  },
): { dispose(): void } {
  const { automationId, workspaceKey, runId } = params;
  if (params.expectedAttempt !== 1) throw new Error(`Invalid manual claim attempt: ${runId}`);
  let renewing = false;
  let disposed = false;
  const renew = async () => {
    if (disposed || renewing) return;
    renewing = true;
    try {
      // clearInterval 撤不回已发出的续租。旧轮迟到时由 Repo 用 runId 核对当前认领。
      await params.repo.touchManualClaim(automationId, workspaceKey, runId);
    } catch (error) {
      params.logWarn(`续租 manual automation claim 失败 automation=${automationId} runId=${runId}`, error);
    } finally {
      renewing = false;
    }
  };
  const timer = setInterval(() => void renew(), params.intervalMs ?? MANUAL_CLAIM_HEARTBEAT_MS);
  return {
    dispose() {
      disposed = true;
      clearInterval(timer);
    },
  };
}

type CronOutcomeWrite = CronRunLifecycleIdentity & {
  repo: Pick<CronRunLifecycleRepo, "markRunOutcome">;
  outcome: ZCodeAutomationRunOutcome;
  error?: string;
  logWarn: LogWarn;
};

export async function recordCronRunOutcomeBestEffort(params: CronOutcomeWrite): Promise<void> {
  const { repo, outcome, error, logWarn, ...identity } = params;
  try {
    // 在同一写事务复核原尝试、写入结果并按需解锁；不可查账后另发释放命令。
    await repo.markRunOutcome(identity.runId, outcome, error, identity);
  } catch (cause) {
    logWarn(`回写定时任务运行结果失败 automation=${identity.automationId} runId=${identity.runId}`, cause);
  }
}

/** 直派 manual 只有一次认领；未知结果不得进入此明确失败路径。 */
export async function settleManualDispatchFailureBestEffort(
  params: Omit<CronRunLifecycleIdentity, "expectedAttempt"> & {
    expectedAttempt?: number;
    repo: Pick<CronRunLifecycleRepo, "markManualDispatchFailed">;
    dispatchError: unknown;
    logWarn: LogWarn;
  },
): Promise<void> {
  const { repo, dispatchError, logWarn, expectedAttempt = 1, ...identity } = params;
  if (identity.trigger !== "manual" || expectedAttempt !== 1) return;
  try {
    await repo.markManualDispatchFailed({
      ...identity,
      expectedAttempt,
      error: dispatchError instanceof Error ? dispatchError.message : String(dispatchError),
    });
  } catch (error) {
    logWarn(`回写 manual automation 派发失败状态失败 automation=${identity.automationId} runId=${identity.runId}`, error);
  }
}

/** ACK 不能释放 manual claim；只有首个真实终态落库后才由 Repo 在该事务内解锁。 */
export function settleCronRunTerminalOutcome(
  params: CronOutcomeWrite & { outcome: Exclude<ZCodeAutomationRunOutcome, "running"> },
): Promise<void> {
  return recordCronRunOutcomeBestEffort(params);
}

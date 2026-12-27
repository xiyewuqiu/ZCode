// Desktop Main 拉起的常驻调度进程。AutomationRepo 以事务认领到期计划和待派发的手动运行，
// 本进程只跟踪在途投递；Main 路由到 Host，由 Host 发起会话输入。手动立即运行也可由 Host 直派。
// 计划按准入结果结算；手动运行被接纳后仍由 Host 续租，直至真实终态或过期回收。
// 已经发出却无法确认结果的输入不能自动重放。
import {
  AutomationRepo,
  computeAutomationNextRunAt,
  isOneShotAutomation,
} from "@zcode/services/node";
import {
  isRemoteWorkspaceIdentity,
  resolveWorkspaceKey,
  type ZCodeAutomation,
  type ZCodeAutomationTrigger,
  type ZCodeAutomationRun,
} from "@zcode/shared";
import { settleManualDispatchFailure } from "./manualClaimRelease.js";
import type { MainToSchedulerMessage, SchedulerToMainMessage } from "./schedulerProtocol.js";

/** 常规扫描间隔；手动唤醒可提前请求扫描，不保证准点执行。 */
const POLL_INTERVAL_MS = 20_000;
/** 首轮计划迟到达到此阈值即跳过，不补发；退避重试不按原计划时间判定错过。 */
const MISFIRE_GRACE_MS = 5 * 60_000;

const { parentPort } = process;

type InFlight = {
  automationId: string;
  workspaceKey: string;
  trigger: ZCodeAutomationTrigger;
  /** 认领时的计划时间，参与台账身份匹配及条件结算，不能用回执时间替代。 */
  scheduledAt: number | null;
  /** schedule 重试不换 runId；必须核对本次认领的台账尝试号。 */
  attempts: number;
  /** 同一 run 的第一份回执正在落库时，后续重复回执必须丢弃。 */
  settling: boolean;
  /** 只在实际发送时分配；重试复用 runId，但不能继承旧回执。 */
  requestSeq?: number;
};

type DispatchResult = Extract<MainToSchedulerMessage, { type: "cron-dispatch-result" }>;
let nextRequestSeq = 1;

const repo = new AutomationRepo();
/** 仅保存本进程的在途路由；重启后以 Repo 的持久认领和过期回收结果为准。 */
const inFlight = new Map<string, InFlight>();

let ticking = false;
let tickRequested = false;
let schedulerReady = false;
let disposed = false;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let activeTick: Promise<void> | null = null;
let bootstrapPromise: Promise<void> | null = null;
let disposePromise: Promise<void> | null = null;
const activeSettlements = new Set<Promise<void>>();

function log(level: "info" | "warn" | "error", message: string): void {
  const msg: SchedulerToMainMessage = { type: "scheduler-log", level, message };
  parentPort?.postMessage(msg);
  // 兜底：parentPort 不可用（非 utilityProcess 调试运行）时仍留痕。
  if (!parentPort) {
    // eslint-disable-next-line no-console -- scheduler 调试兜底
    console[level === "error" ? "error" : "log"](`[scheduler] ${message}`);
  }
}

/** 派发时间戳：优先用 next_run_at（重试期间不变，保证 runId 稳定），退到 retry_at / now。 */
function resolveScheduledAt(automation: ZCodeAutomation, now: number): number {
  return automation.nextRunAt ?? automation.retryAt ?? now;
}

function buildRunId(automationId: string, scheduledAt: number): string {
  return `${automationId}:${scheduledAt}`;
}

/** 修复原因：数据库防止重复认领，但同一认领的唤醒、轮询与回执仍会交错。每个 run 只登记一次。 */
function beginInFlight(runId: string, context: Omit<InFlight, "settling">): InFlight | null {
  // 认领事务返回前可能已收到 dispose。仍需登记整批 claim，统一交给退出屏障收口，
  // 不能误判成重复请求留下无人处理的 running，也不能再发送。
  if (inFlight.has(runId)) {
    return null;
  }
  const entry: InFlight = { ...context, settling: false };
  inFlight.set(runId, entry);
  return entry;
}

function releaseInFlight(runId: string, context: InFlight): void {
  if (inFlight.get(runId) === context) {
    inFlight.delete(runId);
  }
}

async function releaseClaimForContext(context: InFlight, runId: string): Promise<void> {
  const { automationId, workspaceKey, attempts } = context;
  if (context.requestSeq !== undefined) {
    // 调用 postMessage 后抛错也不能证明未送达。manual 的心跳和终态仍归原 Host。
    if (context.trigger === "schedule") {
      await repo.releaseClaim(automationId, runId, workspaceKey, attempts);
    }
    return;
  }
  const error = "Cron dispatch cancelled before sending";
  if (context.trigger === "manual") {
    await settleManualDispatchFailure(repo, runId, context, error);
    return;
  }
  const automation = await repo.get(automationId, workspaceKey);
  if (!automation) return;
  const now = Date.now();
  await repo.markDispatchFailed(automationId, {
    runId, workspaceKey, expectedAttempt: attempts, failedAt: now, kind: "transient", error,
    nextRunAt: computeAutomationNextRunAt(automation, now),
  });
}

async function discardSettledRoutes(): Promise<void> {
  // 仅按 Repo 的回收/删除事实摘路由；时间流逝本身不等于 Host 拒绝了输入。
  for (const [runId, context] of [...inFlight]) {
    if (context.requestSeq === undefined || context.settling) continue;
    const run = await repo.getDispatchClaim(runId);
    if (context.settling || inFlight.get(runId) !== context || (run && matchesClaim(context, run))) continue;
    releaseInFlight(runId, context);
    const cancel: SchedulerToMainMessage = {
      type: "cron-dispatch-cancel", runId, requestSeq: context.requestSeq, expectedAttempt: context.attempts,
    };
    parentPort?.postMessage(cancel);
  }
}

async function tick(): Promise<void> {
  if (disposed || !schedulerReady || ticking) return;
  ticking = true;
  try {
    do {
      tickRequested = false;
      try {
        const now = Date.now();
        const claimed = await repo.claimDue(now);
        for (const automation of claimed) {
          // 整批锁已提交；单项异常不能中断后续认领的登记与退出清理。
          await handleClaimed(automation, now).catch((error) => {
            log("error", `schedule dispatch failed automation=${automation.automationId}: ${String(error)}`);
          });
        }
        if (disposed) return;
        const manualRuns = await repo.claimManualRuns(now);
        for (const manualRun of manualRuns) {
          await handleClaimedManual(manualRun.automation, manualRun.run).catch((error) => {
            log("error", `manual dispatch failed runId=${manualRun.run.runId}: ${String(error)}`);
          });
        }
        if (!disposed) await discardSettledRoutes();
      } catch (error) {
        log("error", `tick failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      // 修复原因：扫描中直接忽略 wake 会多等一轮。合并期间的唤醒，结束后立即再扫一次。
    } while (tickRequested && !disposed);
  } finally {
    ticking = false;
  }
}

function requestTick(): void {
  if (disposed) return;
  if (!schedulerReady || ticking) {
    tickRequested = true;
    return;
  }
  const nextTick = tick();
  activeTick = nextTick;
  void nextTick.finally(() => {
    if (activeTick === nextTick) {
      activeTick = null;
    }
  });
}

async function handleClaimed(automation: ZCodeAutomation, now: number): Promise<void> {
  const scheduledAt = resolveScheduledAt(automation, now);
  const runId = buildRunId(automation.automationId, scheduledAt);
  const workspaceKey = resolveWorkspaceKey({
    workspacePath: automation.workspacePath,
    workspaceIdentity: automation.workspaceIdentity,
  });
  const isRetry = automation.dispatchAttempts > 0;
  if (inFlight.has(runId)) return;

  const missed =
    !isRetry && automation.nextRunAt != null && automation.nextRunAt <= now - MISFIRE_GRACE_MS;
  if (missed) {
    // 修复原因：用周期规则重算一次性提醒会排出第二次执行。错过目标时刻后直接结束。
    const finalize = isOneShotAutomation(automation);
    const nextRunAt = finalize ? null : computeAutomationNextRunAt(automation, now);
    await repo.skipAndReschedule({
      automationId: automation.automationId,
      runId,
      workspaceKey,
      scheduledAt,
      expectedAttempt: automation.dispatchAttempts,
      reason: "computer_asleep_or_app_not_running",
      nextRunAt,
      finalize,
    });
    log(
      "info",
      `skip missed window automation=${automation.automationId} scheduledAt=${scheduledAt}${finalize ? " finalized=one-shot" : ""}`,
    );
    return;
  }

  const context = beginInFlight(runId, {
    automationId: automation.automationId,
    workspaceKey,
    trigger: "schedule",
    attempts: automation.dispatchAttempts,
    scheduledAt,
  });
  if (!context) {
    // 重复登记不能释放原上下文的 claim。
    log("warn", `duplicate in-flight schedule dispatch suppressed runId=${runId}`);
    return;
  }

  try {
    // 修复原因：claimDue 已在认领事务生成 claimed 台账，按记录是否存在查重会误拒首发和重试。
    if (disposed) return;
    const run = await repo.getDispatchClaim(runId);
    if (disposed) return;
    if (!run) throw new Error(`schedule claim missing runId=${runId}`);
    postDispatchRequest(automation, context, run);
  } catch (error) {
    if (context.settling || inFlight.get(runId) !== context) return;
    releaseInFlight(runId, context);
    try {
      await releaseClaimForContext(context, runId);
    } catch (releaseError) {
      log(
        "error",
        `release schedule claim after dispatch setup failed runId=${runId}: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}`,
      );
    }
    throw error;
  }
}

function matchesClaim(context: InFlight, run: ZCodeAutomationRun): boolean {
  return run.automationId === context.automationId && run.workspaceKey === context.workspaceKey &&
    run.trigger === context.trigger && run.attempts === context.attempts &&
    (run.scheduledAt ?? null) === context.scheduledAt;
}

function postDispatchRequest(
  automation: ZCodeAutomation,
  context: InFlight,
  run: ZCodeAutomationRun,
): void {
  const { runId, modelSelection: fixedSelection } = run;
  if (disposed || inFlight.get(runId) !== context || context.requestSeq !== undefined) return;
  const identity = automation.workspaceIdentity?.trim();
  // Main 根据 identity 路由。远端标记若缺失真实身份，直接发路径会被当成本地任务。
  const remote = !!identity && isRemoteWorkspaceIdentity(identity);
  if (!parentPort || !matchesClaim(context, run) || run.dispatchStatus !== "claimed" ||
      automation.workspaceKey !== context.workspaceKey || run.outcome || run.sessionId ||
      (automation.locationKind === "remote") !== remote ||
      (context.trigger === "manual" && run.attempts !== 1)) {
    throw new Error(`invalid cron dispatch claim runId=${runId}`);
  }
  context.requestSeq = nextRequestSeq++;
  const request: SchedulerToMainMessage = {
    type: "cron-dispatch-request",
    requestSeq: context.requestSeq,
    expectedAttempt: context.attempts,
    automationId: automation.automationId,
    runId,
    prompt: automation.prompt,
    ...(automation.targetTaskId ? { targetTaskId: automation.targetTaskId } : {}),
    ...((fixedSelection ?? automation.modelSelection)
      ? { modelSelection: fixedSelection ?? automation.modelSelection }
      : {}),
    ...(automation.mode ? { mode: automation.mode } : {}),
    workspacePath: automation.workspacePath,
    projectId: automation.projectId,
    hostId: automation.hostId,
    additionalDirectories: automation.additionalDirectories,
    ...(identity ? { workspaceIdentity: identity } : {}),
  };
  parentPort.postMessage(request);
}

async function handleClaimedManual(
  automation: ZCodeAutomation,
  run: ZCodeAutomationRun,
): Promise<void> {
  const workspaceKey = resolveWorkspaceKey({
    workspacePath: automation.workspacePath,
    workspaceIdentity: automation.workspaceIdentity,
  });
  const context = beginInFlight(run.runId, {
    automationId: automation.automationId,
    workspaceKey,
    trigger: "manual",
    scheduledAt: run.scheduledAt ?? null,
    attempts: run.attempts,
  });
  if (!context) {
    // manual claim 已由 Repo 保护；本地重复只丢弃，不创建第二个 dispatch request。
    log("warn", `duplicate in-flight manual dispatch suppressed runId=${run.runId}`);
    return;
  }
  try {
    if (disposed) return;
    const current = await repo.getDispatchClaim(run.runId);
    if (disposed) return;
    if (!current) throw new Error(`manual claim missing runId=${run.runId}`);
    postDispatchRequest(automation, context, current);
  } catch (error) {
    if (context.settling || inFlight.get(run.runId) !== context) return;
    releaseInFlight(run.runId, context);
    try {
      await releaseClaimForContext(context, run.runId);
    } catch (releaseError) {
      log(
        "error",
        `release manual claim after dispatch setup failed runId=${run.runId}: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}`,
      );
    }
    throw error;
  }
}

async function settleUnknownScheduleFailure(
  context: InFlight,
  msg: DispatchResult,
  now: number,
): Promise<void> {
  const automation = await repo.get(context.automationId, context.workspaceKey);
  if (!automation) {
    log(
      "warn",
      `unknown schedule dispatch result ignored because automation is gone runId=${msg.runId}`,
    );
    return;
  }
  // 未知结果不能重发，也不能据此永久停用周期任务。由 Repo 校验原认领后跳过本轮；一次性任务结束。
  const finalize = isOneShotAutomation(automation);
  await repo.skipAndReschedule({
    automationId: context.automationId,
    runId: msg.runId,
    workspaceKey: context.workspaceKey,
    scheduledAt: context.scheduledAt,
    expectedAttempt: context.attempts,
    reason: msg.error ?? "unknown dispatch result; automatic replay suppressed",
    nextRunAt: finalize ? null : computeAutomationNextRunAt(automation, now),
    finalize,
  });
}

async function settleDispatchResult(msg: DispatchResult): Promise<boolean> {
  if (disposed) return false;
  const context = inFlight.get(msg.runId);
  // 未发出、已收口和同 runId 上一轮的 ACK 都没有本次物理路由，不能按 runId 猜测归属。
  if (!context || context.requestSeq === undefined || context.requestSeq !== msg.requestSeq ||
      context.attempts !== msg.expectedAttempt || context.settling) {
    log("warn", `stale or duplicate dispatch result ignored runId=${msg.runId}`);
    return false;
  }
  context.settling = true;
  try {
    const currentRun = await repo.getRun(msg.runId);
    if (!currentRun || !matchesClaim(context, currentRun) ||
        (currentRun.dispatchStatus !== "claimed" &&
          !(msg.ok && context.trigger === "manual" && currentRun.dispatchStatus === "dispatched"))) {
      log("warn", `dispatch claim already settled or replaced runId=${msg.runId}`);
      return false;
    }

    const now = Date.now();
    const { automationId, workspaceKey } = context;
    const { runId } = msg;
    const receipt = { runId, workspaceKey, expectedAttempt: context.attempts };
    if (msg.ok) {
      if (context.trigger === "manual") {
        // ACK 只证明已准入/排队；manual 租约继续由原 Host 续租至真实终态。
        await repo.markManualRunDispatched({
          ...receipt,
          sessionId: msg.sessionId ?? null,
          dispatchedAt: now,
        });
        return true;
      }
      const automation = await repo.get(automationId, workspaceKey);
      if (!automation) return false;
      await repo.markDispatched(automationId, {
        ...receipt,
        dispatchedAt: now,
        sessionId: msg.sessionId ?? null,
        nextRunAt: computeAutomationNextRunAt(automation, now),
      });
      return true;
    }

    // 修复原因：失败分类不明或已有执行证据时，先落失败再跳过会在崩溃后留下可重发的假失败。
    if ((msg.failureKind !== "transient" && msg.failureKind !== "permanent") ||
        currentRun.outcome || currentRun.sessionId) {
      if (context.trigger === "manual") {
        // manual 可能仍在原 Host 排队。写 skipped 会阻断续租和真实终态写回，不能凭丢失
        // 的 ACK 解锁；保留原 claim，由执行端终态或 Repo 的 stale recovery 唯一收口。
        log("warn", `manual dispatch outcome unknown; replay suppressed runId=${runId}`);
      } else {
        await settleUnknownScheduleFailure(context, msg, now);
      }
      return true;
    }

    if (context.trigger === "manual") {
      await settleManualDispatchFailure(repo, runId, context, msg.error ?? "dispatch failed");
      return true;
    }

    const automation = await repo.get(automationId, workspaceKey);
    if (!automation) return false;
    await repo.markDispatchFailed(automationId, {
      ...receipt,
      failedAt: now,
      error: msg.error ?? "dispatch failed",
      kind: msg.failureKind,
      nextRunAt: computeAutomationNextRunAt(automation, now),
    });
    return true;
  } finally {
    releaseInFlight(msg.runId, context);
  }
}

async function disposeOnce(): Promise<void> {
  disposed = true;
  schedulerReady = false;
  tickRequested = false;
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;

  // dispose 可能早于 ensureReady 完成；先等 bootstrap 收口，避免关库与初始化并发。
  const bootstrapAtDispose = bootstrapPromise;
  if (bootstrapAtDispose) {
    await bootstrapAtDispose.catch((error) => {
      log("error", `scheduler bootstrap during dispose failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  // 先等当前 tick / 回执结算结束，避免释放 claim 后旧异步逻辑又把它写回 claimed。
  const tickAtDispose = activeTick;
  if (tickAtDispose) {
    await tickAtDispose.catch((error) => {
      log("error", `scheduler tick during dispose failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  const settlementsAtDispose = [...activeSettlements];
  if (settlementsAtDispose.length > 0) {
    await Promise.allSettled(settlementsAtDispose);
  }

  // 逐项区分未发出和投递结果未知；已发送的手动输入仍可能在执行，退出不能替 Host 解锁。
  for (const [runId, context] of inFlight) {
    try {
      await releaseClaimForContext(context, runId);
    } catch (error) {
      // 退出仍要继续关库；失败会由下一次启动的 stale claim 回收兜底，但必须留下诊断。
      log(
        "error",
        `release claim during scheduler dispose failed runId=${runId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  inFlight.clear();
  try {
    repo.close();
  } catch (error) {
    log("error", `close scheduler repository failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  process.exit(0);
}

async function dispose(): Promise<void> {
  if (!disposePromise) {
    disposePromise = disposeOnce();
  }
  await disposePromise;
}

parentPort?.on("message", (event: Electron.MessageEvent) => {
  const msg = event.data as MainToSchedulerMessage;
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "scheduler-dispose") {
    void dispose();
    return;
  }
  if (msg.type === "cron-dispatch-result") {
    if (
      typeof msg.runId !== "string" || !msg.runId || typeof msg.ok !== "boolean" ||
      !Number.isSafeInteger(msg.expectedAttempt) || msg.expectedAttempt < 0 ||
      !Number.isSafeInteger(msg.requestSeq) || msg.requestSeq < 1
    ) {
      log("warn", "invalid cron-dispatch-result ignored");
      return;
    }
    const settlement = settleDispatchResult(msg)
      .then((handled) => {
        if (handled) {
          // manual run 可能因同一 automation 已有派发在途而暂时无法认领。
          // 前一轮结算释放 single-flight 锁后主动 tick，避免再次等待 20 秒轮询。
          requestTick();
        }
      })
      .catch((error) => {
        log(
          "error",
          `settle dispatch result failed runId=${msg.runId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    activeSettlements.add(settlement);
    void settlement.finally(() => {
      activeSettlements.delete(settlement);
    });
    return;
  }
  if (msg.type === "scheduler-wake") {
    log("info", `manual run wake requested automation=${msg.automationId}`);
    requestTick();
  }
});

async function main(): Promise<void> {
  await repo.ensureReady();
  if (disposed) {
    return;
  }
  schedulerReady = true;
  log("info", "cron scheduler started");
  requestTick();
  if (!disposed) {
    pollTimer = setInterval(requestTick, POLL_INTERVAL_MS);
  }
}

bootstrapPromise = main();
void bootstrapPromise.catch((error) => {
  log(
    "error",
    `scheduler bootstrap failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});

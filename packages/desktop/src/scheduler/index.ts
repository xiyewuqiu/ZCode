// 常驻 cron scheduler 进程：由 desktop main 通过 electronUtilityProcess.fork 拉起。
// 职责（tasks-index 属主方案）：
//   - 轮询 tasks-index 的 automations，事务认领到期任务（AutomationRepo.claimDue：BEGIN IMMEDIATE + running 0→1）
//   - 轮询 automation_runs 里的 manual run，手动触发累计 run_count，但不推进 next_run_at / max_runs / lifecycle
//   - 维护派发状态机：misfire 跳过、single-flight 认领、成功结算、失败退避重试
//   - 把到期任务的派发请求发回 main（main 再翻译成 CronRun 转给 workspace host 执行 createTask+sendPrompt）
//   - 收到 main 回报后结算 automation + automation_runs
// 本进程只读写 tasks-index，不碰 UI / agent runtime；createTask 由 host 域执行。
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
import type { MainToSchedulerMessage, SchedulerToMainMessage } from "./schedulerProtocol.js";

/** 轮询间隔：cron 最小粒度是分钟，20s 轮询足以按时命中且开销低。 */
const POLL_INTERVAL_MS = 20_000;
/**
 * misfire 宽限：next_run_at 早于 now 超过该值，视为「关机/休眠/退出期间错过的窗口」→ 记 skipped 不补跑。
 * 取值需明显大于一次正常轮询延迟（避免把正常到点误判成 misfire），又能覆盖短暂卡顿。
 */
const MISFIRE_GRACE_MS = 5 * 60_000;

const { parentPort } = process;

type InFlight = {
  automationId: string;
  workspaceKey: string;
  trigger: ZCodeAutomationTrigger;
  /** schedule run 的理论触发点；只用于退出/异常收口的诊断，不从回执猜身份。 */
  scheduledAt: number | null;
  /** 同一 run 的第一份回执正在落库时，后续重复回执必须丢弃。 */
  settling: boolean;
  /** 只在实际发送时分配；重试复用 runId，但不能继承旧回执。 */
  requestSeq?: number;
};

type DispatchResult = Extract<MainToSchedulerMessage, { type: "cron-dispatch-result" }>;
let nextRequestSeq = 1;

const repo = new AutomationRepo();
/** runId → 在途派发上下文；等 main 回报后结算。scheduler 重启丢失时靠 claimDue 的僵尸回收兜底。 */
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

/**
 * 只允许本进程为一个 run 建立一个派发上下文。
 *
 * 根因：SQLite 的 running single-flight 防住了正常认领竞争，但 wake、轮询和重复回执
 * 可以在本进程内交错；没有这道闸门就会把同一 run 再次送到 Main/Host。
 */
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
  if (context.trigger === "manual") {
    await repo.releaseManualClaim(context.automationId, context.workspaceKey, runId);
    return;
  }
  await repo.releaseClaim(context.automationId, runId);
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
          await handleClaimed(automation, now);
        }
        if (disposed) return;
        const manualRuns = await repo.claimManualRuns(now);
        for (const manualRun of manualRuns) {
          await handleClaimedManual(manualRun.automation, manualRun.run);
        }
      } catch (error) {
        log("error", `tick failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      // manual run 的唤醒可能与当前 tick 重叠；因 ticking=true 直接丢弃会让
      // 用户仍需等待下一轮 20 秒轮询。记录 pending，并在本轮完成后立即补跑。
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

  // misfire：首轮（非重试）且计划触发时间已远早于 now → 认定错过窗口，跳过不补跑。
  const missed =
    !isRetry && automation.nextRunAt != null && automation.nextRunAt <= now - MISFIRE_GRACE_MS;
  if (missed) {
    // 纯一次性任务（如 delayMinutes 落成的 minute scheduleRule）错过窗口后，
    // 通用重算会给出 anchorAt + k*interval 的下一周期，让“只跑一次”的提醒在后续周期
    // 继续执行。一次性语义是确定的目标时刻，错过即终态，不得再排程新的执行承诺。
    const finalize = isOneShotAutomation(automation);
    const nextRunAt = finalize ? null : computeAutomationNextRunAt(automation, now);
    await repo.skipAndReschedule({
      automationId: automation.automationId,
      runId,
      workspaceKey,
      scheduledAt,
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
    scheduledAt,
  });
  if (!context) {
    // 认领层已经提供了 DB single-flight；这里再挡一次是为了防止本进程内的 wake/回执
    // 交错把同一 run 送两次。不要释放现有上下文的 claim，也不要另建等待队列。
    log("warn", `duplicate in-flight schedule dispatch suppressed runId=${runId}`);
    return;
  }

  try {
    // upsert 会重置结果，不能用它把已收口或副作用未知的 run 复活。只有原计划的
    // 明确未投递失败才允许按既有退避重试，且仍须命中同一 workspace。
    const prior = await repo.getRun(runId);
    if (disposed) return;
    if (prior && (!isRetry || !matchesClaim(context, prior) ||
        prior.dispatchStatus !== "failed_to_dispatch" || prior.outcome || prior.sessionId)) {
      throw new Error(`unsafe schedule replay suppressed runId=${runId}`);
    }
    await repo.upsertRunClaimed({
      runId,
      automationId: automation.automationId,
      workspaceKey,
      scheduledAt,
      trigger: "schedule",
    });
    if (disposed) return;
    const run = await repo.getRun(runId);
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
    run.trigger === context.trigger && (run.scheduledAt ?? null) === context.scheduledAt;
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
  });
  if (!context) {
    // manual claim 已由 Repo 保护；本地重复只丢弃，不创建第二个 dispatch request。
    log("warn", `duplicate in-flight manual dispatch suppressed runId=${run.runId}`);
    return;
  }
  try {
    postDispatchRequest(automation, context, run);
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
  const automation = await repo.get(context.automationId);
  if (!automation) {
    log(
      "warn",
      `unknown schedule dispatch result ignored because automation is gone runId=${msg.runId}`,
    );
    return;
  }
  // failureKind 缺失/非法时无法证明 Host 没有副作用。不能把它当 transient 重发；
  // 但也不能用 permanent 把整条 recurring automation 永久打死。跳过这一轮并推进
  // 原计划，下一轮仍由同一个 scheduler owner 负责，不引入第二条补偿队列。
  const finalize = isOneShotAutomation(automation);
  await repo.skipAndReschedule({
    automationId: context.automationId,
    runId: msg.runId,
    workspaceKey: context.workspaceKey,
    scheduledAt: context.scheduledAt,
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
      context.settling) {
    log("warn", `stale or duplicate dispatch result ignored runId=${msg.runId}`);
    return false;
  }
  context.settling = true;
  try {
    const currentRun = await repo.getRun(msg.runId);
    if (!currentRun || currentRun.dispatchStatus !== "claimed" || !matchesClaim(context, currentRun)) {
      log("warn", `dispatch claim already settled or replaced runId=${msg.runId}`);
      return false;
    }

    const now = Date.now();
    const { automationId, workspaceKey } = context;
    const { runId } = msg;
    if (msg.ok) {
      if (context.trigger === "manual") {
        // ACK 只证明已准入/排队；manual 租约继续由原 Host 续租至真实终态。
        await repo.markManualRunDispatched({
          runId,
          sessionId: msg.sessionId ?? null,
          dispatchedAt: now,
        });
        return true;
      }
      await repo.markRunDispatch({
        runId,
        dispatchStatus: "dispatched",
        sessionId: msg.sessionId ?? null,
      });
      const automation = await repo.get(automationId);
      const nextRunAt = automation ? computeAutomationNextRunAt(automation, now) : null;
      await repo.markDispatched(automationId, { runId, dispatchedAt: now, nextRunAt });
      return true;
    }

    // 先分流未知结果。若先写 failed_to_dispatch 再写 skipped，中途退出会留下可重试的假失败。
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

    await repo.markRunDispatch({
      runId,
      dispatchStatus: "failed_to_dispatch",
      error: msg.error ?? "dispatch failed",
    });
    if (context.trigger === "manual") {
      await repo.releaseManualClaim(automationId, workspaceKey, runId);
      return true;
    }

    await repo.markDispatchFailed(automationId, {
      runId,
      failedAt: now,
      error: msg.error ?? "dispatch failed",
      kind: msg.failureKind,
      // transient 达上限后循环任务跳下一个正常 next_run_at。
      nextRunAt: await repo
        .get(automationId)
        .then((automation) => (automation ? computeAutomationNextRunAt(automation, now) : null)),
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

  // 释放本进程仍在途的认领，避免下次启动等到 CLAIM_STALE 才回收。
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

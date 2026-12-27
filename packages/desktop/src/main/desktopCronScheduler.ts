// desktop main 只持有 scheduler ↔ Host 的物理路由；认领和执行事实分别由 scheduler、Host 负责。
import { randomUUID } from "node:crypto";
import { utilityProcess as electronUtilityProcess } from "electron";
import type { UtilityProcess as ElectronUtilityProcess } from "electron";
import { HostMessageTypes } from "@zcode/shared";
import { buildHostProcessEnv, schedulerModulePath } from "./desktopRuntimeEnv.js";
import { resolveChildProcessCompileCacheDir } from "./mainCompileCache.js";
import { registerSchedulerProcess, unregisterSchedulerProcess } from "./resourceManagerWindow.js";
import type {
  MainToSchedulerMessage,
  SchedulerToMainMessage,
} from "../scheduler/schedulerProtocol.js";

export interface CronRunResultPayload {
  runId: string;
  ok: boolean;
  taskId?: string;
  sessionId?: string;
  error?: string;
  failureKind?: "transient" | "permanent";
}

export interface CronSchedulerDeps {
  hostProcessLocalEnv: Record<string, string>;
  logger: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
    error: (...args: unknown[]) => void;
  };
  /** 只传路由目标。窗口顺序不能决定绑定会话的执行进程。 */
  resolveDispatchHost: (target: {
    workspacePath: string;
    workspaceIdentity?: string;
    targetTaskId?: string;
  }) => ElectronUtilityProcess | null;
}

export interface CronSchedulerHandle {
  /** host 回报派发结果时调用，转交给 scheduler 结算。 */
  handleCronRunResult: (
    source: ElectronUtilityProcess,
    result: CronRunResultPayload & { dispatchId: string },
  ) => void;
  handleHostExit: (source: ElectronUtilityProcess) => void;
  /** manual run 落库后立即唤醒 scheduler，不等待下一次轮询。 */
  wake: (automationId: string) => void;
  /** app 退出前优雅收尾（通知 scheduler 释放认领 + 关库，兜底强杀）。 */
  dispose: () => Promise<void>;
}

interface Delivery {
  host: ElectronUtilityProcess | null;
  dispatchId: string;
  requestSeq: number;
  expectedAttempt: number;
  targetTaskId?: string;
}

const DISPOSE_FORCE_KILL_MS = 1_500;

export function spawnCronScheduler(deps: CronSchedulerDeps): CronSchedulerHandle {
  // scheduler 与 Host 共用 Main 的 V8 编译缓存目录（Node 按版本分子目录），
  // 避免常驻进程每次冷启动都重新编译 services 依赖图。
  const compileCacheDir = resolveChildProcessCompileCacheDir();
  const child = electronUtilityProcess.fork(schedulerModulePath, [], {
    serviceName: "zcode-cron-scheduler",
    execArgv: ["--no-warnings"],
    env: {
      ...buildHostProcessEnv(deps.hostProcessLocalEnv),
      ...(compileCacheDir ? { NODE_COMPILE_CACHE: compileCacheDir } : {}),
      ZCODE_PROCESS_LABEL: "scheduler",
    },
  });

  deps.logger.info(`[cron-scheduler] forked scheduler process pid=${child.pid}`);
  registerSchedulerProcess(child);
  let isDisposing = false;
  let exited = false;
  let disposePromise: Promise<void> | null = null;
  const deliveries = new Map<string, Delivery>();
  // 取消驻留 Host 的空闲探测时可同步收到 exit，不能再把刚失联的进程当成有效收件人。
  const exitedHosts = new WeakSet<ElectronUtilityProcess>();
  // 此序号仅在当前 scheduler 的 FIFO 通道内单调递增，不能替代 Main → Host 的独立投递号。
  let lastRequestSeq = 0;
  const postToScheduler = (message: MainToSchedulerMessage): void => {
    if (exited) return;
    try {
      child.postMessage(message);
    } catch (error) {
      deps.logger.warn("[cron-scheduler] postMessage to scheduler failed:", error);
    }
  };

  const settle = (route: Delivery, result: CronRunResultPayload): void => {
    // 先摘除本次路由再回投：同步 ACK、exit、抛错重入都只能结算一次。
    if (deliveries.get(result.runId) !== route) return;
    deliveries.delete(result.runId);
    postToScheduler({
      ...result,
      type: "cron-dispatch-result",
      requestSeq: route.requestSeq,
      expectedAttempt: route.expectedAttempt,
    });
  };

  const settleLostDeliveries = (source?: ElectronUtilityProcess): void => {
    if (source) exitedHosts.add(source);
    // 回投可能触发新一轮派发，退出事件不能消费回调期间新增的路由。
    for (const [runId, route] of [...deliveries]) {
      if (source && route.host !== source) continue;
      settle(route, {
        runId,
        ok: false,
        // host 只在进入 postMessage 前赋值，选址重入退出时仍可证明尚未发送。
        ...(route.host
          ? { error: "Execution host disconnected before acknowledgment; outcome unknown." }
          : { error: "Cron dispatch cancelled before delivery", failureKind: "transient" as const }),
      });
    }
  };

  child.on("message", (raw: unknown) => {
    const msg = raw as SchedulerToMainMessage;
    if (exited || !msg || typeof msg !== "object") return;
    if (msg.type === "scheduler-log") {
      const level = msg.level === "warn" ? "warn" : msg.level === "error" ? "error" : "info";
      deps.logger[level](`[cron-scheduler] ${msg.message}`);
      return;
    }
    if (msg.type === "cron-dispatch-cancel") {
      const route = deliveries.get(msg.runId);
      if (route && route.requestSeq === msg.requestSeq && route.expectedAttempt === msg.expectedAttempt) {
        deliveries.delete(msg.runId);
      }
      return;
    }
    if (msg.type !== "cron-dispatch-request" || typeof msg.runId !== "string" || !msg.runId) return;
    // 缺号时无法关联回执，必须在选 Host 和触发执行前拒绝，不能退化为仅按 runId 派发。
    if (!Number.isSafeInteger(msg.expectedAttempt) || msg.expectedAttempt < 0 ||
        !Number.isSafeInteger(msg.requestSeq) || msg.requestSeq <= lastRequestSeq) return;
    lastRequestSeq = msg.requestSeq;
    if (deliveries.has(msg.runId)) return;
    // 裁决目标时会同通道撤销空闲探测，可能同步重入；必须在裁决前占住 runId。
    const route: Delivery = {
      host: null,
      dispatchId: randomUUID(),
      requestSeq: msg.requestSeq,
      expectedAttempt: msg.expectedAttempt,
      targetTaskId: msg.targetTaskId,
    };
    deliveries.set(msg.runId, route);
    const notDispatched = (error: string) =>
      settle(route, { runId: msg.runId, ok: false, failureKind: "transient", error });
    if (isDisposing) {
      notDispatched("app is shutting down");
      return;
    }
    try {
      route.host = deps.resolveDispatchHost({
        workspacePath: msg.workspacePath,
        workspaceIdentity: msg.workspaceIdentity,
        targetTaskId: msg.targetTaskId,
      });
    } catch (error) {
      deps.logger.warn("[cron-scheduler] resolve execution host failed:", error);
      notDispatched("execution host resolution failed");
      return;
    }
    if (deliveries.get(msg.runId) !== route) return;
    if (!route.host || exitedHosts.has(route.host)) {
      notDispatched("no matching execution host available");
      return;
    }
    try {
      route.host.postMessage({
        type: HostMessageTypes.CronRun,
        dispatchId: route.dispatchId,
        automationId: msg.automationId,
        runId: msg.runId,
        prompt: msg.prompt,
        targetTaskId: msg.targetTaskId,
        modelSelection: msg.modelSelection,
        mode: msg.mode,
        workspacePath: msg.workspacePath,
        workspaceIdentity: msg.workspaceIdentity,
        projectId: msg.projectId,
        hostId: msg.hostId,
        additionalDirectories: msg.additionalDirectories,
      });
    } catch (error) {
      // 已进入投递，通道异常不能证明执行端尚未开始副作用，不能换 Host 再试。
      settle(route, { runId: msg.runId, ok: false, error: "Cron delivery failed; outcome unknown." });
      deps.logger.warn("[cron-scheduler] forward CronRun to host failed:", error);
    }
  });

  child.once("exit", (code) => {
    exited = true;
    isDisposing = true;
    deliveries.clear();
    unregisterSchedulerProcess(child);
    deps.logger.info(`[cron-scheduler] scheduler process exited code=${code}`);
  });

  return {
    handleCronRunResult(source, { dispatchId, ...result }) {
      const route = deliveries.get(result.runId);
      if (!route || route.host !== source || route.dispatchId !== dispatchId) return;
      // 绑定会话回包不能指向另一任务。矛盾回执不证明未执行，不能据此换 Host 重发。
      if ((route.targetTaskId && [result.taskId, result.sessionId].some((id) => id && id !== route.targetTaskId)) ||
          (result.taskId && result.sessionId && result.taskId !== result.sessionId) ||
          (!result.ok && (result.taskId || result.sessionId))) {
        settle(route, { runId: result.runId, ok: false, error: "Cron delivery target mismatch; outcome unknown." });
        return;
      }
      settle(route, result);
    },
    handleHostExit: settleLostDeliveries,
    wake(automationId) {
      if (isDisposing) return;
      postToScheduler({ type: "scheduler-wake", automationId });
    },
    dispose() {
      if (exited) return Promise.resolve();
      if (disposePromise) return disposePromise;
      isDisposing = true;
      disposePromise = new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          child.removeListener("exit", done);
          resolve();
        };
        const timer = setTimeout(() => {
          try {
            if (!exited) child.kill();
          } catch (error) {
            deps.logger.warn("[cron-scheduler] unable to stop scheduler:", error);
          }
          done();
        }, DISPOSE_FORCE_KILL_MS);
        child.once("exit", done);
      });
      // 同一通道先结算已送达但未知的投递，再让 scheduler 等待写回、释放剩余 claim。
      settleLostDeliveries();
      postToScheduler({ type: "scheduler-dispose" });
      return disposePromise;
    },
  };
}

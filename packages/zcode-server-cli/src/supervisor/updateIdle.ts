import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { CORE_STOP_GRACE_TIMEOUT_MS } from "../contracts.js";
import { updateIdleResult } from "../server-core/updateIdle.js";

interface UpdateStopOptions {
  core: ChildProcess | undefined;
  generation: number;
  force: boolean;
  canStop: () => boolean;
  stop: (requestId?: string) => Promise<void | boolean>;
  timeoutMs?: number;
}

function requestIdle(
  child: ChildProcess,
  generation: number,
  requestId: string,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = (idle: boolean) => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("disconnect", rejectProof);
      child.off("error", rejectProof);
      child.off("exit", rejectProof);
      child.off("close", rejectProof);
      resolve(idle);
    };
    const rejectProof = () => finish(false);
    const onMessage = (raw: unknown) => {
      const result = updateIdleResult.safeParse(raw);
      if (!result.success || result.data.generation !== generation || result.data.requestId !== requestId) return;
      finish(result.data.idle);
    };
    // 旧 Core 只理解 shutdown；超时只能拒绝，不得让停止流程的 SIGKILL 定时器提前生效。
    const timer = setTimeout(rejectProof, timeoutMs);
    child.on("message", onMessage);
    child.once("disconnect", rejectProof);
    child.once("error", rejectProof);
    child.once("exit", rejectProof);
    child.once("close", rejectProof);
    try {
      child.send({ command: "probe-update-idle", generation, requestId, conditional: true }, (error) => {
        if (error) rejectProof();
      });
    } catch {
      rejectProof();
    }
  });
}

/** 只包住原停止操作；候选启动、回滚和显式强制更新均保持既有语义。 */
export async function stopForUpdate(options: UpdateStopOptions): Promise<boolean> {
  const { core, generation, canStop, stop } = options;
  // force 只豁免忙闲证明，不能授权停止读 release 期间换代的新 child。
  if (!canStop()) return false;
  if (options.force) return (await stop()) !== false;
  if (!core?.connected) return false;
  const requestId = randomUUID();
  let stopped = false;
  try {
    const idle = await requestIdle(core, generation, requestId, options.timeoutMs ?? CORE_STOP_GRACE_TIMEOUT_MS);
    if (!idle || !core.connected || !canStop()) return false;
    // 最终复核和 stopCore 同步切入 stopping 之间不能有 await。
    stopped = (await stop(requestId)) !== false;
    return stopped;
  } finally {
    // 包括 stop 自身异常；撤销只能发给被询问的 child，不能经 Supervisor 当前指针转发。
    if (!stopped && core.connected) {
      try {
        core.send({ command: "cancel-update-idle", generation, requestId }, (error) => {
          if (error) process.emitWarning("Failed to cancel Source Server update probe");
        });
      } catch {
        process.emitWarning("Failed to cancel Source Server update probe");
      }
    }
  }
}

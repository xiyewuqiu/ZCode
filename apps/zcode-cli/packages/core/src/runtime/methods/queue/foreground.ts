import { createInputPreemptionAbortReason } from "@zcode/contracts";
import type { RuntimeCommand } from "../../command-queue.js";
import type { AgentRuntimeInternal } from "../../internal.js";
import type {
  ActiveForegroundExecutionState,
  StopActiveForegroundExecutionOptions,
  StopActiveForegroundExecutionResult,
} from "../../types.js";

export function beginForegroundExecution(
  this: AgentRuntimeInternal,
  command: RuntimeCommand,
): ActiveForegroundExecutionState {
  const controller = new AbortController();
  const parentAbortSignal = runtimeCommandAbortSignal(command);
  const abortFromParent = (): void => {
    controller.abort(parentAbortSignal?.reason);
  };
  if (parentAbortSignal?.aborted) {
    abortFromParent();
  } else {
    parentAbortSignal?.addEventListener("abort", abortFromParent, { once: true });
  }
  const state: ActiveForegroundExecutionState = {
    controller,
    disposeParentAbort: () => {
      parentAbortSignal?.removeEventListener("abort", abortFromParent);
    },
    foregroundExecutionId: String(command.id),
    preserveQueueAutoDrainOnCancel: false,
  };
  // 取消「世代」在每条前台执行开始时翻页：上一轮发出、还没落地的 Esc 句柄到此失效。
  // 轮内多轮（goal continuation）由 beginActiveTurn 再翻页，保证陈旧句柄打不到新 turn。
  this.runtimeCommandQueue.beginCancelEpoch();
  // 旧 Stop 只持有 bootstrap 外层 controller，而 goal verifier/continuation
  // 已经越过普通 turn 生命周期。取消域必须覆盖整条 runtime command，才能在两个阶段
  // 的交界处仍命中同一次前台执行。
  this.activeForegroundExecution = state;
  return state;
}

export function finishForegroundExecution(
  this: AgentRuntimeInternal,
  state: ActiveForegroundExecutionState,
): void {
  state.disposeParentAbort();
  if (this.activeForegroundExecution === state) {
    this.activeForegroundExecution = undefined;
  }
}

function runtimeCommandAbortSignal(command: RuntimeCommand): AbortSignal | undefined {
  if (
    command.mode === "prompt" ||
    command.mode === "target-continuation" ||
    command.mode === "target-continuation-loop"
  ) {
    return command.options?.abortSignal;
  }
  return undefined;
}

export function stopActiveForegroundExecution(
  this: AgentRuntimeInternal,
  options: StopActiveForegroundExecutionOptions = {},
): StopActiveForegroundExecutionResult {
  const active = this.activeForegroundExecution;
  if (!active || active.controller.signal.aborted) {
    return { kind: "idle" };
  }
  if (
    options.expectedForegroundExecutionId !== undefined &&
    options.expectedForegroundExecutionId !== active.foregroundExecutionId
  ) {
    return {
      kind: "mismatch",
      activeForegroundExecutionId: active.foregroundExecutionId,
    };
  }
  // 取消世代闸门：陈旧句柄（上一轮 turn/执行铸造）和同一世代里的重复 Esc 都不产生第二次中断。
  // 这里保留原有 foreground execution id 判定，permission/dialog 竞态语义不变。
  const cancelHandle = options.cancelHandle ?? this.runtimeCommandQueue.issueCancelHandle();
  if (this.runtimeCommandQueue.claimCancel(cancelHandle) !== "applied") {
    return { kind: "idle" };
  }
  // sendQueuedNow 的内部抢占过去与用户手动 Stop 共用同一种 cancelled，
  // turn catch 因而把 queueAutoDrain 关闭。把调用意图固定在当前 foreground
  // execution 上，保证超时后迟到的 TurnComplete 仍能保留原队列授权。
  active.preserveQueueAutoDrainOnCancel = options.preserveQueueAutoDrainOnCancel === true;
  const message = options.reason ?? "foreground execution stopped";
  // 立即发送的停止原因带结构化标记，沿 turn → executor → Agent → subagent runner 原样传递；
  // 前台子代理据此转入后台而不是被取消。Stop 等其他停止仍用普通原因。
  active.controller.abort(
    active.preserveQueueAutoDrainOnCancel
      ? createInputPreemptionAbortReason(message)
      : new Error(message),
  );
  return {
    kind: "stopped",
    foregroundExecutionId: active.foregroundExecutionId,
  };
}

export function getActiveForegroundExecutionId(this: AgentRuntimeInternal): string | undefined {
  return this.activeForegroundExecution?.foregroundExecutionId;
}

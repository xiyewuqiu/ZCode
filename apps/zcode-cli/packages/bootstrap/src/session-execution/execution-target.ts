import type { SessionExecutionOwner, SessionExecutionTarget } from "./contract.js";
import {
  currentExecutionState,
  ensureExecutionState,
  isRegisteredInstance,
} from "./execution-state.js";

export function captureSessionExecutionTarget(
  owner: SessionExecutionOwner,
  isRegistered: () => boolean,
): SessionExecutionTarget {
  const state = ensureExecutionState(owner);
  const { runtime, latest, liveStartSequence, restore, controllerOwner } = state;
  const phase = latest?.phase;
  const { activeAbortController: controller } = owner;
  let observed = state.observedTarget;
  const foregroundExecutionId = runtime?.getActiveForegroundExecutionId?.();
  const turnId = runtime?.getActiveTurnInfo?.()?.turnId;
  // legacy 等 completion 后才调用 finalize；这段窗口里旧 controller 仍可见，但已无取消权。
  const promptController = controller !== undefined && controllerOwner?.controller === controller &&
    controllerOwner?.scope === latest?.scope;
  // 旧 completion 可能晚于 compact / goal 接替。只让原轮的收尾改变原轮目标的有效性；
  // 新目标仍受实例、水位、实时开轮、运行时身份及新借用归因的约束。
  const independent = latest !== undefined && latest.phase !== "settled" && (controller
    ? !promptController
    : (turnId !== undefined && turnId !== latest.identity.turnId) ||
      (turnId === undefined && foregroundExecutionId !== undefined &&
        foregroundExecutionId !== latest.identity.foregroundExecutionId));
  const sameGeneration = () =>
    currentExecutionState(owner) === state &&
    state.binding === undefined &&
    state.latest === latest &&
    (independent || latest?.phase === phase) &&
    state.liveStartSequence === liveStartSequence &&
    (state.restore === restore || (independent && !state.restore)) &&
    state.observedTarget === observed;
  let valid = !(promptController && phase === "draining") && isRegisteredInstance(owner, state, isRegistered) &&
    sameGeneration() && owner.activeAbortController === controller;
  if (valid && (!observed || observed.controller !== controller ||
    observed.foregroundExecutionId !== foregroundExecutionId || observed.turnId !== turnId)) {
    observed = state.observedTarget = { controller, foregroundExecutionId, turnId };
  }
  const isCurrent = () => {
    if (!valid) return false;
    // 身份查询可同步触发 TurnStarted、换绑甚至再次 Stop。先封闭递归调用，最后只读本地代际。
    valid = false;
    if (!sameGeneration()) return false;
    valid =
      owner.activeAbortController === controller &&
      runtime?.getActiveForegroundExecutionId?.() === foregroundExecutionId &&
      runtime?.getActiveTurnInfo?.()?.turnId === turnId &&
      isRegisteredInstance(owner, state, isRegistered) &&
      sameGeneration() && owner.activeAbortController === controller;
    // 同代多个 Stop 会分别跨 await；一个已看到切换，其他旧目标不能因标识复用而复活。
    if (!valid && sameGeneration()) state.observedTarget = undefined;
    return valid;
  };
  return {
    foregroundExecutionId,
    controller,
    isCurrent,
    abort(reason) {
      if (!controller || controller.signal.aborted) return false;
      // 复核内部也可能有另一个取消先完成，不能把重复 abort 当作本次成功。
      if (!isCurrent() || controller.signal.aborted) return false;
      controller.abort(reason);
      return true;
    },
  };
}

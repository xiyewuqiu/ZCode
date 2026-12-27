import type {
  SessionExecutionOwner,
  SessionPromptAttribution,
  SessionPromptScope,
  SessionTurnOutcome,
} from "./contract.js";
import {
  currentExecutionState,
  ensureExecutionState,
  isRegisteredInstance,
  type PromptTurn,
} from "./execution-state.js";

function applyAttribution(owner: SessionExecutionOwner, attribution: SessionPromptAttribution): () => void {
  const { activeAutomationId, activeOffPeakTaskId, activeBotDeliveryTarget } = owner;
  owner.activeAutomationId = attribution.automationId;
  owner.activeOffPeakTaskId = attribution.offPeakTaskId;
  owner.activeBotDeliveryTarget = attribution.botDeliveryTarget;
  return () => {
    // 非 prompt 入口仍能直接换写字段；只归还自己借用且未被替换的值。
    if (owner.activeAutomationId === attribution.automationId) {
      owner.activeAutomationId = activeAutomationId;
    }
    if (owner.activeOffPeakTaskId === attribution.offPeakTaskId) {
      owner.activeOffPeakTaskId = activeOffPeakTaskId;
    }
    if (owner.activeBotDeliveryTarget === attribution.botDeliveryTarget) {
      owner.activeBotDeliveryTarget = activeBotDeliveryTarget;
    }
  };
}

/** Core 决定 start/queue；这里只限定一次 sendInput 对原 record 的归因写权。 */
export function prepareSessionPrompt(
  owner: SessionExecutionOwner,
  isRegistered: () => boolean,
  attribution: SessionPromptAttribution,
): SessionPromptScope {
  const state = ensureExecutionState(owner);
  const { runtime } = state;
  const { controller } = attribution;
  const sameInstance = () => currentExecutionState(owner) === state;
  const isResident = () => isRegisteredInstance(owner, state, isRegistered);
  const ownsController = () => owner.activeAbortController === controller;
  // 两入口的 sendInput 可重叠。准备序号只作迟到回执的防线，执行轮号仍只在 started_turn 进位。
  const scope = ++state.nextScope;
  let turn: PromptTurn | undefined;
  const beginDrain = () => {
    if (turn) turn.phase = "draining";
  };
  // V4 没有外层句柄。已登记的 legacy 句柄可能是上一轮尚未归还的，也可能是后续临时准入的；
  // 两者都不能阻止 Core 已接受的 V4 轮进位，但不能越过 compact 等其他入口的独立句柄。
  const canBind = () =>
    ownsController() || (!controller && state.controllerOwner?.controller === owner.activeAbortController);
  let restore: (() => void) | undefined;
  let receivedStart = false;
  let completion: Promise<SessionTurnOutcome> | undefined;
  let bindingFailure: { error: unknown } | undefined;
  let finalization: Promise<void> | undefined;
  const revokeAttribution = () => {
    if (!restore || state.restore !== restore || !sameInstance()) return false;
    state.restore = undefined;
    restore();
    return true;
  };
  // 同一 controller 被第二次传入不意味它已经交接。queued / rejected 不得归还在跑轮的句柄。
  if (controller && ownsController() && state.controllerOwner?.controller !== controller) {
    state.controllerOwner = { controller, scope };
  }
  const releaseController = () => {
    if (state.controllerOwner?.scope !== scope) return;
    state.controllerOwner = undefined;
    if (state.observedTarget?.controller === controller) state.observedTarget = undefined;
    if (sameInstance() && ownsController()) owner.activeAbortController = undefined;
  };
  // Core 可能先于回执执行工具。前台命令和 activeTurn 并不总是同时存在，任一在飞都不得预借。
  try {
    const { latest, liveStartSequence } = state;
    const idle = !attribution.requireQueue && !state.restore && ownsController() && isResident() &&
      !runtime?.getActiveForegroundExecutionId?.() && !runtime?.getActiveTurnInfo?.();
    if (idle && sameInstance() && state.latest === latest && state.liveStartSequence === liveStartSequence &&
      state.binding === undefined && !state.restore && ownsController()) {
      restore = state.restore = applyAttribution(owner, attribution);
    }
  } catch (error) {
    // legacy 在创建 scope 前已登记 controller，此时调用方还拿不到 finalize。
    releaseController();
    throw error;
  }

  const mayPublish = () => {
    const { latest, liveStartSequence } = state;
    // 未取得回执的失败仍须恢复原入口的 ready；已启动的轮只能凭自己的唯一登记发布。
    if (receivedStart ? !turn || latest !== turn : (latest?.preparedThrough ?? 0) > scope) return false;
    if (!ownsController() || !isResident()) return false;
    // 后台唤醒等 Core 自有执行不经过 prompt scope，不能把旧轮完成广播成新执行的 ready。
    const activeId = runtime?.getActiveForegroundExecutionId?.();
    const activeTurnId = runtime?.getActiveTurnInfo?.()?.turnId;
    // 身份读取期间也能同步开轮；即使查询返回了上一轮的瞬时值也不能放行。
    return (activeId === undefined || activeId === turn?.identity.foregroundExecutionId) &&
      (activeTurnId === undefined || activeTurnId === turn?.identity.turnId) &&
      isResident() && state.latest === latest && state.liveStartSequence === liveStartSequence &&
      !state.restore && ownsController();
  };

  const finish: SessionPromptScope["finalize"] = async (publish, drain) => {
    // 兼容入口未传 completion 时也可能在身份读取中重入 finalize；先让同步交接栈退出。
    if (state.binding !== undefined && !completion) await Promise.resolve();
    // 即使回执已过期或绑定身份出错，原执行仍可能产出事件，不能提前排空和释放。
    if (!completion) beginDrain();
    const outcome = completion ? await completion : undefined;
    const failures: unknown[] = [];
    try {
      let canPublish: boolean;
      try {
        canPublish = revokeAttribution() && !!publish && !bindingFailure && mayPublish();
      } finally {
        releaseController();
      }
      if (bindingFailure) throw bindingFailure.error;
      if (canPublish && publish) {
        const published = publish(outcome);
        // 重入回调可直接返回本次结算本身，不能让生命周期 Promise 反过来等待自己。
        if (published !== finalization) await published;
      }
    } catch (error) {
      failures.push(error);
    }
    try {
      // 快照生成可能跨越换绑。即使旧轮不再发布，也要等原实例的事件持久化和 publisher 排空。
      if (isResident()) {
        const drained = drain();
        if (drained !== finalization) await drained;
      }
    } catch (error) {
      failures.push(error);
    } finally {
      // 归还临时字段不是放权。排空失败也只结算本轮对象，不能触碰期间接替的 state.latest。
      if (turn) turn.phase = "settled";
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Session finalization and drain failed");
  };

  return {
    started(turnId, executionCompletion) {
      if (finalization || bindingFailure) return;
      if (receivedStart) {
        const latest = state.latest;
        return latest?.scope === scope && latest.identity.turnId === turnId && isResident() &&
          state.latest === latest && canBind() ? latest.identity : undefined;
      }
      receivedStart = true;
      // 先接住真实完成，再查宿主。迟到回执同样必须等本轮工作结束，原 Promise 保留原错。
      completion = executionCompletion?.then<SessionTurnOutcome, SessionTurnOutcome>(
        () => {
          beginDrain();
          return { status: "completed" };
        },
        (error: unknown) => {
          beginDrain();
          return { status: "failed", error };
        },
      );
      const { latest, binding: outerBinding } = state;
      if ((outerBinding ?? 0) > scope || !sameInstance() || !canBind()) {
        revokeAttribution();
        return;
      }
      state.binding = scope;
      try {
        let activeTurnId: string | undefined;
        let foregroundExecutionId: string | undefined;
        try {
          if (!isResident()) return;
          // Core 已接受后 app 还会异步写输入历史；此时的前台可能属于另一轮，不能挪用其身份。
          activeTurnId = runtime?.getActiveTurnInfo?.()?.turnId;
          if (activeTurnId !== undefined && activeTurnId !== turnId) {
            revokeAttribution();
            return;
          }
          foregroundExecutionId = runtime?.getActiveForegroundExecutionId?.();
          if (!isResident()) return;
        } catch (error) {
          // started_turn 已确认，读附加身份失败也不能让复用同一 controller 的旧取消或旧收尾穿透。
          bindingFailure = { error };
        }
        // sendInput 准备附件后才进入 Core。逆序回执须由 Core 明确证明是新的在飞 turn；
        // 空档、标识复用或查询中已有后轮接替，都不允许反向夺权。
        const preparedThrough = latest?.preparedThrough ?? 0;
        const stale = scope < preparedThrough && (activeTurnId !== turnId || latest?.identity.turnId === turnId);
        if (stale || state.latest !== latest || !sameInstance() || !canBind()) {
          revokeAttribution();
          return;
        }
        const identity = Object.freeze({
          turnNumber: (latest?.identity.turnNumber ?? 0) + 1,
          turnId,
          foregroundExecutionId,
        });
        turn = {
          scope,
          preparedThrough: Math.max(scope, preparedThrough),
          identity,
          phase: "running",
        };
        state.latest = turn;
        state.observedTarget = undefined;
        if (controller) {
          state.controllerOwner = { controller, scope };
        } else if (state.controllerOwner &&
          (state.controllerOwner.scope < scope || state.controllerOwner.scope === latest?.scope)) {
          // V4 接替了旧 legacy 轮，撤下的是原登记而非后续临时准入的句柄；不主动 abort。
          if (owner.activeAbortController === state.controllerOwner.controller) {
            owner.activeAbortController = undefined;
          }
          state.controllerOwner = undefined;
        }
        if (!restore || state.restore !== restore) {
          // 重叠准入时预借归因可能已被先返回的回执撤销，不能只看本地还留有 restore 闭包。
          // 接替前先归还当前借用，避免把上一轮临时值存成新基线。
          state.restore?.();
          restore = state.restore = applyAttribution(owner, attribution);
        }
        return bindingFailure ? undefined : identity;
      } catch (error) {
        // 两个入口都必须继续等待真实 completion；已接纳的输入不能因读身份失败被回报为拒绝。
        bindingFailure = { error };
        return;
      } finally {
        state.binding = outerBinding;
      }
    },
    finalize(publish, drain) {
      if (finalization) return finalization;
      // publish / drain 可同步重入；必须在调用它们以前先固定唯一的结算 Promise。
      const settled = Promise.withResolvers<void>();
      finalization = settled.promise;
      void finish(publish, drain).then(settled.resolve, settled.reject);
      return finalization;
    },
  };
}

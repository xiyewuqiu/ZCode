import { SessionEventType } from "@zcode/contracts";
import type {
  SessionExecutionIdentity,
  SessionExecutionOwner,
  SessionExecutionTarget,
  SessionPromptAttribution,
  SessionPromptScope,
  SessionTurnOutcome,
  SessionTurnStartEvent,
} from "./contract.js";

// 不按 sessionId 缓存：同名冷恢复、甚至同一 record 换绑的 runtime 都是独立的取消域。
const execution = Symbol("sessionExecution");
interface PromptTurn {
  scope: number;
  // 准备顺序不等于执行顺序；Core 确认逆序启动后，仍要拦住中间迟到的旧回执。
  preparedThrough: number;
  identity: SessionExecutionIdentity;
  phase: "running" | "draining" | "settled";
}

interface ExecutionState {
  app: SessionExecutionOwner["app"];
  runtime: SessionExecutionOwner["app"]["runtime"];
  nextScope: number;
  // 仅在 started 的同步调用栈内存在，借用原 scope 序号，不另设轮次或准入锁。
  binding?: number;
  // 只保留一个有写权的当前轮。收尾完保留水位，不再持有其 controller 或 completion。
  latest?: PromptTurn;
  observedTarget?: { controller?: AbortController; foregroundExecutionId?: string; turnId?: string };
  controllerOwner?: { scope: number; controller: AbortController };
  liveStartSequence?: number;
  detached?: boolean;
  restore?: () => void;
}
type Owner = SessionExecutionOwner & { [execution]?: ExecutionState };

function currentState(owner: Owner): ExecutionState | undefined {
  const state = owner[execution];
  if (!state || state.detached) return;
  if (state.app === owner.app && state.runtime === owner.app.runtime) return state;
  // 任一观察者发现换绑后旧代整体作废，不要求每个延迟 Stop 都亲历换绑窗口。
  state.detached = true;
  return;
}

function executionState(owner: Owner): ExecutionState {
  const state = currentState(owner);
  if (state) return state;
  // 换绑后旧 scope 已无写权；新实例借用字段前要先移除旧临时值，不能把它们保存成新基线。
  owner[execution]?.restore?.();
  const next = { app: owner.app, runtime: owner.app.runtime, nextScope: 0 };
  // 不可枚举，避免 fork / 对象展开把旧实例的水位和清理句柄带走。
  Object.defineProperty(owner, execution, { value: next, configurable: true });
  return next;
}

function isRegisteredInstance(owner: Owner, state: ExecutionState, isRegistered: () => boolean): boolean {
  if (currentState(owner) !== state) return false;
  // 注册表查询也能同步重入。任何一次观察到旧 record 被替换，都要封闭同代的其他旧句柄。
  if (!isRegistered()) state.detached = true;
  return currentState(owner) === state;
}

export function observeSessionTurnStart(
  owner: Owner,
  source: SessionExecutionOwner["app"]["runtime"],
  event: SessionTurnStartEvent,
): void {
  if (
    source !== owner.app.runtime ||
    event.sessionId !== owner.app.sessionId ||
    event.type !== SessionEventType.TurnStarted
  ) return;
  const state = executionState(owner);
  // 同一 goal 的两次 turn 之间 activeTurn 都可能为空；仅比较瞬时 ID 会让旧 Stop 重新命中。
  if (state.liveStartSequence === undefined || event.sequenceNumber > state.liveStartSequence) {
    state.liveStartSequence = event.sequenceNumber;
  }
}
export function readSessionExecution(owner: Owner): SessionExecutionIdentity | undefined {
  return currentState(owner)?.latest?.identity;
}

export function captureSessionExecutionTarget(
  owner: Owner,
  isRegistered: () => boolean,
): SessionExecutionTarget {
  const state = executionState(owner);
  const { runtime, latest, liveStartSequence, restore, controllerOwner } = state;
  const phase = latest?.phase;
  const { activeAbortController: controller } = owner;
  let observed = state.observedTarget;
  const foregroundExecutionId = runtime?.getActiveForegroundExecutionId?.();
  const turnId = runtime?.getActiveTurnInfo?.()?.turnId;
  // legacy 等 completion 后才调用 finalize；这段窗口里旧 controller 仍可见，但已无取消权。
  const promptController = controller && controllerOwner?.controller === controller &&
    controllerOwner.scope === latest?.scope;
  // 旧发布尚未排空时，compact / goal 可能已有独立的取消域，不能让旧 finally 作废新目标。
  const independent = phase === "draining" && (controller ? !promptController :
    (foregroundExecutionId !== undefined && foregroundExecutionId !== latest?.identity.foregroundExecutionId) ||
    (turnId !== undefined && turnId !== latest?.identity.turnId));
  const sameGeneration = () =>
    currentState(owner) === state &&
    state.binding === undefined &&
    state.latest === latest &&
    (independent || latest?.phase === phase) &&
    state.liveStartSequence === liveStartSequence &&
    state.restore === restore &&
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

function applyAttribution(owner: Owner, attribution: SessionPromptAttribution): () => void {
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
  owner: Owner,
  isRegistered: () => boolean,
  attribution: SessionPromptAttribution,
): SessionPromptScope {
  const state = executionState(owner);
  const { runtime } = state;
  const { controller } = attribution;
  const sameInstance = () => currentState(owner) === state;
  const isResident = () => isRegisteredInstance(owner, state, isRegistered);
  const ownsController = () => owner.activeAbortController === controller;
  // 两入口的 sendInput 可重叠。只按准备顺序识别迟到回执，执行轮号仍只在 started_turn 进位。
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

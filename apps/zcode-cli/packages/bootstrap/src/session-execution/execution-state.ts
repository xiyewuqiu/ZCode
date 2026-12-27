import { SessionEventType } from "@zcode/contracts";
import type {
  SessionExecutionIdentity,
  SessionExecutionOwner,
  SessionTurnStartEvent,
} from "./contract.js";

// 不按 sessionId 缓存：同名冷恢复、甚至同一 record 换绑的 runtime 都是独立的取消域。
const execution = Symbol("sessionExecution");
export interface PromptTurn {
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

type ExecutionRecord = SessionExecutionOwner & { [execution]?: ExecutionState };

export function currentExecutionState(owner: ExecutionRecord): ExecutionState | undefined {
  const state = owner[execution];
  if (!state || state.detached) return;
  if (state.app === owner.app && state.runtime === owner.app.runtime) return state;
  // 任一观察者发现换绑后旧代整体作废，不要求每个延迟 Stop 都亲历换绑窗口。
  state.detached = true;
  return;
}

export function ensureExecutionState(owner: ExecutionRecord): ExecutionState {
  const state = currentExecutionState(owner);
  if (state) return state;
  // 换绑后旧 scope 已无写权；新实例借用字段前要先移除旧临时值，不能把它们保存成新基线。
  owner[execution]?.restore?.();
  const next = { app: owner.app, runtime: owner.app.runtime, nextScope: 0 };
  // 不可枚举，避免 fork / 对象展开把旧实例的水位和清理句柄带走。
  Object.defineProperty(owner, execution, { value: next, configurable: true });
  return next;
}

export function isRegisteredInstance(
  owner: ExecutionRecord,
  state: ExecutionState,
  isRegistered: () => boolean,
): boolean {
  if (currentExecutionState(owner) !== state) return false;
  // 注册表查询也能同步重入。任何一次观察到旧 record 被替换，都要封闭同代的其他旧句柄。
  if (!isRegistered()) state.detached = true;
  return currentExecutionState(owner) === state;
}

export function observeSessionTurnStart(
  owner: SessionExecutionOwner,
  source: SessionExecutionOwner["app"]["runtime"],
  event: SessionTurnStartEvent,
): void {
  if (
    source !== owner.app.runtime ||
    event.sessionId !== owner.app.sessionId ||
    event.type !== SessionEventType.TurnStarted
  ) return;
  const state = ensureExecutionState(owner);
  // 同一 goal 的两次 turn 之间 activeTurn 都可能为空；仅比较瞬时 ID 会让旧 Stop 重新命中。
  if (state.liveStartSequence === undefined || event.sequenceNumber > state.liveStartSequence) {
    state.liveStartSequence = event.sequenceNumber;
  }
}

export function readSessionExecution(owner: SessionExecutionOwner): SessionExecutionIdentity | undefined {
  return currentExecutionState(owner)?.latest?.identity;
}

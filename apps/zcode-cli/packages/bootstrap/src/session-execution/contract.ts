import type { SessionEvent } from "@zcode/contracts";
import type { ZCodeAutomationBotDeliveryTarget } from "@zcode/shared";
import type { CommandPayloadMap } from "@zcode/shared/zcode-protocol-v4";
import type { SendInputOptions, ZCodeApp } from "../app/types.js";

/** 原 session record 拥有计数；租约不创建第二个运行态或调度锁。 */
export interface SessionResidencyFinalizationOwner {
  residencyFinalizationCount?: number;
}

/** 只引用两个入口共用的原 record，执行轮号不是历史消息计数。 */
export interface SessionExecutionOwner extends SessionResidencyFinalizationOwner {
  app: Pick<ZCodeApp, "sessionId" | "runtime">;
  /** 仅兼容 legacy / compact 等入口的取消句柄；不能替代 Core 准入或空闲判定。 */
  activeAbortController?: AbortController;
  /** 当前轮临时工具归因及 Bot 回推地址，仅归该轮借用。 */
  activeAutomationId?: string;
  activeOffPeakTaskId?: string;
  activeBotDeliveryTarget?: ZCodeAutomationBotDeliveryTarget;
}

export interface SessionExecutionIdentity {
  readonly turnNumber: number;
  readonly turnId: string;
  readonly foregroundExecutionId?: string;
}

export interface SessionExecutionTarget {
  readonly foregroundExecutionId: string | undefined;
  readonly controller: AbortController | undefined;
  isCurrent(): boolean;
  abort(reason: Error): boolean;
}

export type SessionTurnOutcome = { status: "completed" } | { status: "failed"; error: unknown };
export type SessionTurnStartEvent = Pick<SessionEvent, "sessionId" | "type" | "sequenceNumber">;

export interface SessionPromptScope {
  /** 首次 started_turn 绑定实际完成边界；省略 completion 时由旧入口自行等待，不能以 ACK 当终态。 */
  started(turnId: string, completion?: Promise<unknown>): SessionExecutionIdentity | undefined;
  /** 等真实执行结算后归还本轮归因，仅当前轮可发布；重复调用共享一次排空，调用方在结算前持有引用。 */
  finalize(
    publish: ((outcome?: SessionTurnOutcome) => Promise<unknown> | undefined) | undefined,
    drain: () => Promise<void> | undefined,
  ): Promise<void>;
}

export interface SessionPromptAttribution {
  automationId?: string;
  offPeakTaskId?: string;
  botDeliveryTarget?: ZCodeAutomationBotDeliveryTarget;
  controller?: AbortController;
  requireQueue?: boolean;
}

export type ModelExecutionInput = NonNullable<CommandPayloadMap["sendText"]["modelExecution"]>;
export type ModelExecutionContext = NonNullable<SendInputOptions["modelExecution"]>;

export interface SessionExecutionContract {
  /** 原实例实时流接入；只推进取消屏障，不以事件计数替代准入水位。 */
  observeSessionTurnStart(
    owner: SessionExecutionOwner,
    source: SessionExecutionOwner["app"]["runtime"],
    event: SessionTurnStartEvent,
  ): void;
  readSessionExecution(owner: SessionExecutionOwner): SessionExecutionIdentity | undefined;
  captureSessionExecutionTarget(
    owner: SessionExecutionOwner,
    isRegistered: () => boolean,
  ): SessionExecutionTarget;
  prepareSessionPrompt(
    owner: SessionExecutionOwner,
    isRegistered: () => boolean,
    attribution: SessionPromptAttribution,
  ): SessionPromptScope;
  /** 取消执行后等待原实例全部在途收尾退出，不以时间推测完成。 */
  waitForSessionResidencyFinalization(owner: SessionResidencyFinalizationOwner): Promise<void>;
  /** 拷贝并冻结本轮请求鉴权，不持久化凭证。 */
  createModelExecutionContext(input: ModelExecutionInput): ModelExecutionContext;
  /** 同步增加原 record 计数，返回幂等释放函数。 */
  acquireSessionResidencyFinalization(owner: SessionResidencyFinalizationOwner): () => void;
  /** 先持有再执行，成功、失败或同步抛错均释放，不吞掉错误。 */
  runWithSessionResidencyFinalization<T>(
    owner: SessionResidencyFinalizationOwner,
    run: () => Promise<T>,
  ): Promise<T>;
}

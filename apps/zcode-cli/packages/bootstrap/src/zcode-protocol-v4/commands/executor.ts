// v4 命令原生执行器。
//
// 所有外部命令都由同一个 Inbox 准入；唯一内部提升由该 Inbox 的 promoteQueuedInput 持有原 gate。
import type { CommandEnvelope, CommandResult } from "@zcode/shared/zcode-protocol-v4";
import { isCommandTargetCurrent, queueItemIdForCommand } from "./inbox.js";
import { V4CommandNoopError } from "../v4-gateway.js";
import { NATIVE_HANDLERS } from "./handlers/index.js";
import type { V4CommandCoreHost } from "./types.js";

const SELECTION_SIDE_CHAT_RESTRICTED_COMMANDS = new Set<CommandEnvelope["type"]>([
  "sendGoalCommand",
  "pauseGoal",
  "resumeGoal",
  "editUserQuery",
  "retryTurn",
  "forkAssistant",
  "discardSharedContext",
]);

export class V4SelectionSideChatRestrictedCommandError extends Error {
  readonly reasonCode = "guard.selectionSideChatRestrictedCommand";

  constructor(command: CommandEnvelope["type"]) {
    super(`selection_side_chat 不允许执行 ${command}`);
    this.name = "V4SelectionSideChatRestrictedCommandError";
  }
}

export { V4SessionNotFoundError } from "./record-access.js";

function internalPromotionAdmission(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
  executionContext: V4CommandExecutionContext | undefined,
): V4CommandAdmission | undefined {
  if (executionContext?.autoDrainPromotion !== true || envelope.type !== "sendQueuedNow") {
    return undefined;
  }
  // auto-drain 只消费已经 durable-admitted 的 QueueItem。这里复用原 item 的 admission 水位，
  // 不再把内部提升伪装成新的用户输入，也不调用 host.admitInputCommand 形成第二次入队。
  if (envelope.sessionId === null || typeof envelope.payload !== "object" || envelope.payload === null)
    return undefined;
  const queueItemId = (envelope.payload as { queueItemId?: unknown }).queueItemId;
  if (typeof queueItemId !== "string") return undefined;
  const item = host.getQueueItem?.(envelope.sessionId, queueItemId);
  if (!item) return undefined;
  return {
    admissionSeq: item.order.admissionSeq,
    admittedAt: item.admittedAt,
    queueItemId: item.queueItemId,
  };
}

export class V4CommandExecutor {
  constructor(private readonly host: V4CommandCoreHost) {}

  supports(type: CommandEnvelope["type"]): boolean {
    return Object.hasOwn(NATIVE_HANDLERS, type);
  }

  async execute(
    envelope: CommandEnvelope,
    admission?: V4CommandAdmission,
    executionContext?: V4CommandExecutionContext,
  ): Promise<CommandResult | undefined> {
    if (
      envelope.sessionId &&
      SELECTION_SIDE_CHAT_RESTRICTED_COMMANDS.has(envelope.type) &&
      this.host.getRecord(envelope.sessionId)?.taskType === "selection_side_chat"
    ) {
      throw new V4SelectionSideChatRestrictedCommandError(envelope.type);
    }
    if (!this.supports(envelope.type)) {
      throw new Error(`v4 native executor does not support: ${envelope.type}`);
    }
    // gateway 在 guard 和执行之间还会 await durable admission；必须在复制信封前复核最初的执行。
    if (!isCommandTargetCurrent(envelope)) throw new V4CommandNoopError("guard.stopTargetChanged");
    const internalAdmission = internalPromotionAdmission(this.host, envelope, executionContext);
    const effectiveAdmission = admission ?? internalAdmission;
    const handler = NATIVE_HANDLERS[envelope.type];
    return handler(this.host, {
      ...envelope,
      ...(effectiveAdmission ? { __v4Admission: effectiveAdmission } : {}),
      ...(executionContext ? { __v4ExecutionContext: executionContext } : {}),
    });
  }
}

export interface V4CommandAdmission {
  /** 仅写入 CLI 输入账本，不能加入公共 intent 或 wire ACK。 */
  requestIdentity?: string;
  admissionSeq: number;
  admittedAt: number;
  queueItemId: string;
}

export interface V4CommandExecutionContext {
  /** 内部 auto-drain 必须在 reserve 前由 handler 原子校验 Core idle。 */
  autoDrainPromotion?: true;
}

export type V4AdmittedCommandEnvelope = CommandEnvelope & {
  __v4Admission?: V4CommandAdmission;
  __v4ExecutionContext?: V4CommandExecutionContext;
};

export function commandAdmissionOf(envelope: CommandEnvelope): V4CommandAdmission {
  return (
    (envelope as V4AdmittedCommandEnvelope).__v4Admission ?? {
      admissionSeq: 0,
      admittedAt: Date.now(),
      // 修复原因（2026-12-29）：未注入准入信息时也要与 Inbox 和持久查账使用同一队列项键。
      queueItemId: queueItemIdForCommand(envelope.commandId),
    }
  );
}

export function commandExecutionContextOf(
  envelope: CommandEnvelope,
): V4CommandExecutionContext | undefined {
  return (envelope as V4AdmittedCommandEnvelope).__v4ExecutionContext;
}

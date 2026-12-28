import type {
  CommandEnvelope,
  CommandPayloadMap,
  CommandResult,
} from "@zcode/shared/zcode-protocol-v4";
import { V4SelectionSideInputError } from "../../v4-gateway.js";
import { commandAdmissionOf } from "../executor.js";
import { inputIntentMetadata } from "../input-intent.js";
import { startPromptTurn } from "../prompt-turn.js";
import { captureRecordOwner, requireRecord } from "../record-access.js";
import { V4InputAdmissionRejectedError } from "../input-admission.js";
import {
  residentChildBindingIdOf,
  type V4CommandCoreHost,
  type V4ResidentChildBindingStatus,
} from "../types.js";

export class V4ResidentChildBindingError extends Error {
  readonly reasonCode = "fault.command.childBindingFailed";

  constructor(status: V4ResidentChildBindingStatus | undefined) {
    super(
      status === "registrationFailed"
        ? "selection side child registration failed after durable commit"
        : "selection side child binding failed after durable commit",
    );
    this.name = "V4ResidentChildBindingError";
  }
}

async function createSelectionSideSession(
  host: V4CommandCoreHost,
  envelope: CommandEnvelope,
): Promise<CommandResult> {
  const payload = envelope.payload as CommandPayloadMap["createSelectionSideSession"];
  const record = requireRecord(host, envelope.sessionId);
  if (!host.createSelectionSideSession) {
    throw new Error("v4 createSelectionSideSession requires host capability");
  }
  const parent = captureRecordOwner(host, record);
  const firstInput = payload.firstInput;
  if (firstInput && !firstInput.text.trim()) {
    throw new V4InputAdmissionRejectedError("proto.invalidPayload", "input must not be empty");
  }
  const residentChildBindingId = residentChildBindingIdOf(envelope);
  const admission = commandAdmissionOf(envelope);
  const result = await host.createSelectionSideSession(record.app.sessionId, {
    sourceCommandId: envelope.commandId,
    ...(admission.requestIdentity ? { requestIdentity: admission.requestIdentity } : {}),
    revisionAtDecision: envelope.baseRevision ?? 0,
    ...(residentChildBindingId ? { residentChildBindingId } : {}),
    ...(payload.firstInput?.modelSelection
      ? { modelSelection: payload.firstInput.modelSelection }
      : {}),
  });
  const childSessionId = result.sessionId;
  if (!childSessionId.trim() || childSessionId === parent.sessionId) {
    throw new V4ResidentChildBindingError("bindingFailed");
  }
  const receipt = { type: "createSelectionSideSession", sessionId: childSessionId } as const;
  if (!firstInput) return receipt;

  // Host 已返回独立的持久 child。后续故障只能否定首输入，不能抹掉父命令的创建回执。
  let matchedAdmission = false;
  try {
    if (result.residentChildBindingStatus === "registrationFailed" ||
        result.residentChildBindingStatus === "bindingFailed" ||
        (residentChildBindingId && result.residentChildBindingStatus !== "bound")) {
      throw new V4ResidentChildBindingError(result.residentChildBindingStatus);
    }
    parent.assertCurrent();
    const childRecord = requireRecord(host, childSessionId);
    const child = captureRecordOwner(host, childRecord);
    if (child.sessionId !== childSessionId || child.sessionId === parent.sessionId) {
      throw new V4ResidentChildBindingError("bindingFailed");
    }

    // 父命令只占一次 Inbox，首输入只落 child 账本。错键既不能派发，也不能按猜测的键取消。
    // 修复原因（2026-12-28）：替代 Host 可返回同键但错序的首输入，不能据此派发或取消别次准入。
    const { admissionSeq } = admission;
    const intent = await host.admitInputCommand?.(envelope, childSessionId, admission);
    if (!intent || intent.sourceCommandId !== envelope.commandId ||
        intent.queueItemId !== admission.queueItemId || intent.clientId !== envelope.clientId ||
        intent.order.admissionSeq !== admissionSeq ||
        intent.kind !== "sendText" || intent.text !== firstInput.text || intent.dispatch.state !== "admitted") {
      throw new V4InputAdmissionRejectedError(
        "fault.command.outcomeUnknown", "selection side first input admission missing or mismatched",
      );
    }
    matchedAdmission = true;
    // 账本按原 child、原 queueItemId 收尾；不能把第一次发送重定向至新绑定。
    parent.assertCurrent();
    child.assertCurrent();
    const started = await startPromptTurn(host, childRecord, {
      content: firstInput.text,
      inputId: envelope.commandId,
      intent: inputIntentMetadata(envelope, {
        text: firstInput.text,
        requestedDelivery: "startNow",
      }),
    });
    const core = started.admission;
    if (core.kind === "rejected") {
      throw new V4InputAdmissionRejectedError("fault.command.inputRejected", core.reason);
    }
    if (core.kind !== "started_turn" &&
        (core.kind !== "queued" || core.pendingInputId !== admission.queueItemId)) {
      throw new V4InputAdmissionRejectedError(
        "fault.command.outcomeUnknown", "selection side first input not confirmed by Core",
      );
    }
    return {
      ...receipt,
      input: {
        delivery: core.kind === "queued" ? "queue" : "startNow",
        inputId: envelope.commandId,
        ...(started.messageId ? { messageId: started.messageId } : {}),
      },
    };
  } catch (error) {
    const reasonCode = typeof error === "object" && error !== null &&
      "reasonCode" in error && typeof error.reasonCode === "string"
      ? error.reasonCode : "fault.command.outcomeUnknown";
    // 未决不等于被拒绝；已取消也不能再写一次失败覆盖原结论。
    if (matchedAdmission && reasonCode !== "fault.command.outcomeUnknown" &&
        reasonCode !== "fault.command.inputCancelled") {
      try {
        await host.cancelInputCommand?.(
          childSessionId,
          admission.queueItemId,
          "fault.command.inputRejected",
        );
      } catch (cancelError) {
        host.logger?.warn?.("v4 selection side first input cancellation failed", {
          cancelError: cancelError instanceof Error ? cancelError.message : String(cancelError),
          inputError: error instanceof Error ? error.message : String(error),
          queueItemId: admission.queueItemId,
          sessionId: childSessionId,
        });
      }
    }
    throw new V4SelectionSideInputError(childSessionId, reasonCode, error);
  }
}

export const selectionSideSessionHandlers = {
  createSelectionSideSession,
};

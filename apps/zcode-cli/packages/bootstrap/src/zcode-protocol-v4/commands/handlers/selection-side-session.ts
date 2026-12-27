import type {
  CommandEnvelope,
  CommandPayloadMap,
  CommandResult,
} from "@zcode/shared/zcode-protocol-v4";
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
  const firstInput = payload.firstInput;
  if (firstInput && residentChildBindingId && result.residentChildBindingStatus !== "bound") {
    // durable child 已过 PONR，但没有 Host 归属时禁止制造/启动首条输入。
    throw new V4ResidentChildBindingError(result.residentChildBindingStatus);
  }
  if (!firstInput) {
    return { type: "createSelectionSideSession", sessionId: childSessionId };
  }

  // child 已在 host 中注册后再启动首条输入；输入复用本次父命令的准入，不另建队列。
  const childRecord = requireRecord(host, childSessionId);
  // gateway 不会把 createSelectionSideSession 当成父会话的输入命令；handler 直接把
  // 同一条 envelope 指向 child，复用 session_input 账本而不污染父 queue。
  const durableAdmission =
    (await host.admitInputCommand?.(envelope, childSessionId, admission)) ?? null;
  try {
    const started = await startPromptTurn(host, childRecord, {
      content: firstInput.text,
      inputId: envelope.commandId,
      intent: inputIntentMetadata(envelope, {
        text: firstInput.text,
        requestedDelivery: "startNow",
      }),
    });
    const input = {
      delivery: started.admission.kind === "queued" ? ("queue" as const) : ("startNow" as const),
      inputId: envelope.commandId,
      ...(started.messageId ? { messageId: started.messageId } : {}),
    };
    return {
      type: "createSelectionSideSession",
      sessionId: childSessionId,
      ...(input ? { input } : {}),
    };
  } catch (error) {
    if (durableAdmission) {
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
    throw error;
  }
}

export const selectionSideSessionHandlers = {
  createSelectionSideSession,
};

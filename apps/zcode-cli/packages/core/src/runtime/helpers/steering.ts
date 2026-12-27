import type { ModelInputMessage, PendingTurnInput } from "../deps.js";

export { cloneMessageForFork, clonePartForFork } from "./turn/fork-messages.js";

export const MAX_TURN_STEER_INPUT_BYTES = 200_000;

const TURN_STEER_INPUT_PREVIEW_CHARS = 200;

export function measureUtf8Bytes(value: string): number {
  // 修复原因（实测）：改前 `new TextEncoder().encode(value).byteLength` 会把整串编码成
  // 一个新的 Uint8Array 只为读一个长度。`Buffer.byteLength` 只扫描、不分配。
  // 实测（UTF-8 长度，2KB–391KB 中文）：TextEncoder 3.8–316µs，Buffer.byteLength
  // 0.2–14.9µs，快 20–30 倍，且与 TextEncoder 逐值相等（311 个样本含 emoji/增补平面/组合字符）。
  // 调用点包括每请求的 messageTail 诊断（尾部含大工具结果时最明显）和 steering 入参体积校验。
  return Buffer.byteLength(value, "utf8");
}

export function previewInput(value: string): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length <= TURN_STEER_INPUT_PREVIEW_CHARS) return normalized;
  return `${normalized.slice(0, TURN_STEER_INPUT_PREVIEW_CHARS)}...`;
}

export function findLatestUserMessageFromEnd(
  messages: ModelInputMessage[],
): number | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]?.role === "user") {
      return messages.length - 1 - index;
    }
  }
  return undefined;
}

export function pendingInputDelivery(pendingInput: PendingTurnInput | undefined): "guide" | "queue" {
  const delivery = pendingInput?.delivery ?? pendingInput?.intent?.admittedDelivery;
  return delivery === "guide" ? "guide" : "queue";
}

export function isInlineGuide(pendingInput: PendingTurnInput): boolean {
  return (
    pendingInput.commandKind !== "sendGoalCommand" &&
    pendingInput.commandKind !== "compact" &&
    pendingInputDelivery(pendingInput) === "guide"
  );
}

/**
 * 用户亲手 steer 进来的输入（App、远控、bot 都标 `user_steer`）。协调者、信箱、工具跟进也走 steer，
 * 它们不算。入队时和取出时共用这一个判据；取出后写进历史的 metadata 在带附件或 source 时不留标记，
 * 所以不能从历史反推。
 */
export function isUserSteer(input: Pick<PendingTurnInput, "inputPresentation">): boolean {
  return input.inputPresentation === "user_steer";
}

import { z } from "zod";
import {
  isBrowserTurnScreenshotPart,
  type MessageWithParts, type RecoveryCheckpointProjection, type SessionResumedPayload,
} from "@zcode/contracts";
import type { AgentRuntimeInternal } from "../internal.js";
import { isProviderExecutedToolPartMetadata } from "../provider-tool-rounds/contract.js";
import {
  classifyInterruptedCalls, readRetryCredential, type RecoveryOpening,
} from "./resume-recovery.js";

// 与 SQL entry 的 v1 持久格式对照校验，不能把外来 data 直接 spread 到恢复事件里。
const id = z.string().refine((value) => value.trim().length > 0);
// 修复原因（2026-12-27）：JavaScript 不安全整数会丢失 journal 边界，不能拿它生成恢复凭据。
const journalSequence = z.number().int().positive().refine(Number.isSafeInteger);
const checkpointSchema = z.strictObject({
  version: z.literal(1), sessionId: id, journalSeq: journalSequence,
  branchGeneration: z.number().int().nonnegative(), turnId: id, userMessageId: id,
  assistantMessageId: id.optional(), assistantStatus: z.enum(["open", "completed", "failed"]).optional(),
  turnStatus: z.enum(["open", "completed", "error", "cancelled"]),
  parts: z.array(z.strictObject({
    partId: id, toolCallId: id, tool: id, status: z.enum(["pending", "running", "completed", "error"]),
  })),
  usage: z.array(z.strictObject({
    toolCallId: id, tool: id, readOnly: z.boolean(), status: z.enum(["running", "completed", "error", "cancelled"]),
    approval: z.enum(["none", "requested", "allowed", "denied", "unknown"]),
  })),
});

type Evidence = z.infer<typeof checkpointSchema>;
type Recovery = NonNullable<SessionResumedPayload["recovery"]>;
// 修复原因（2026-12-27）：返回值只取恢复事件的投影字段，避免生成声明时引用分类器和事件模块的私有类型。
type CheckpointResult = Pick<Recovery,
  | "checkpoint"
  | "execution"
  | "retryableSteps"
  | "requiresConfirmation"
  | "safeToContinue"
  | "unknownEffects"
  | "incompleteSteps"
  | "pendingApprovals"
>;
type Boundary = { checkpoint: RecoveryCheckpointProjection["checkpoint"]; evidence?: Evidence };

function matchesHistory(data: Evidence, messages: readonly MessageWithParts[]): boolean {
  const index = messages.findLastIndex(({ info }) => info.role === "user" && !info.synthetic && !info.summary &&
    info.metadata?.forkOrigin === undefined && (!info.semantics || info.semantics.origin === "real_user") &&
    (info.anchor?.origin === undefined || info.anchor.origin === "realUser"));
  const user = messages[index];
  if (!user || user.info.id !== data.userMessageId || user.info.anchor?.turnId !== data.turnId ||
      user.info.anchor.origin !== "realUser" || !user.parts.some((part) => part.id?.trim() && (
        (part.type === "text" && !part.ignored && !part.synthetic && part.text.trim()) ||
        (part.type === "file" && part.url.trim())
      ))) return false;
  const assistant = messages.slice(index + 1).findLast(({ info }) => info.role === "assistant" &&
    !info.summary && info.metadata?.forkOrigin === undefined && info.semantics?.kind !== "timeline_event");
  if (!assistant) return !data.assistantMessageId && !data.assistantStatus && !data.parts.length;
  const { info, parts } = assistant;
  if (info.role !== "assistant" || info.id !== data.assistantMessageId || info.parentID !== data.userMessageId ||
      info.anchor?.turnId !== data.turnId || data.assistantStatus !== (info.error ? "failed" :
        Number.isFinite(info.time.completed) ? "completed" : "open")) return false;
  const expected = new Map(data.parts.map((part) => [part.partId, part]));
  if (expected.size !== data.parts.length) return false;
  for (const part of parts) {
    if (part.type !== "tool" || isBrowserTurnScreenshotPart(part)) continue;
    const recorded = expected.get(part.id);
    if (!recorded || recorded.toolCallId !== part.callID || recorded.tool !== part.tool ||
        recorded.status !== part.state.status) return false;
    expected.delete(part.id);
  }
  return expected.size === 0;
}

function verifyBoundary(
  runtime: AgentRuntimeInternal,
  messages: readonly MessageWithParts[],
  opening?: RecoveryOpening,
): Boundary {
  if (!opening) return { checkpoint: { status: "notRead" } };
  const [entry] = opening.checkpointEntries;
  if (!entry) return { checkpoint: { status: "missing" } };
  const parsed = checkpointSchema.safeParse(entry.data);
  if (opening.checkpointEntries.length !== 1 || entry.type !== "runtime/recovery_checkpoint" ||
      entry.id !== `${entry.type}:${runtime.sessionId}` || entry.sessionID !== runtime.sessionId ||
      !parsed.success || parsed.data.sessionId !== runtime.sessionId) return { checkpoint: { status: "invalid" } };
  const data = parsed.data;
  if (data.branchGeneration !== runtime.branchGeneration || !matchesHistory(data, messages)) {
    return { checkpoint: { status: "stale" } };
  }
  const { version, journalSeq, turnId, userMessageId, assistantMessageId } = data;
  return {
    checkpoint: { status: "verified", version, journalSeq, turnId, userMessageId,
      ...(assistantMessageId ? { assistantMessageId } : {}) },
    evidence: data,
  };
}

/** 旧审批的等待者已消失。用量只能补充风险，不能单独证明某次执行成功，或代用户许可。 */
function pendingApprovals(opening: RecoveryOpening | undefined, evidence?: Evidence): Recovery["pendingApprovals"] {
  if (!opening) return [];
  const pending: Recovery["pendingApprovals"] = [...opening.pendingApprovals];
  for (const { approval, toolCallId } of evidence?.usage ?? []) {
    if (approval === "requested" && !opening.changedApprovals.has(toolCallId) &&
        !pending.some((item) => item.toolCallId === toolCallId)) {
      pending.push({ toolCallId, requiresConfirmation: true });
    }
  }
  return pending;
}

function currentDeclarations(messages: readonly MessageWithParts[], evidence?: Evidence) {
  if (!evidence) return [];
  return messages.flatMap(({ info, parts }) => {
    if (info.sessionID !== evidence.sessionId || info.role !== "assistant" || !info.id?.trim() || info.summary ||
        info.metadata?.forkOrigin !== undefined || info.semantics?.kind === "timeline_event" ||
        info.anchor?.turnId !== evidence.turnId || info.parentID !== evidence.userMessageId) return [];
    return parts.flatMap((part) => part.type === "tool" && part.sessionID === info.sessionID &&
      part.messageID === info.id && part.id?.trim() && !isBrowserTurnScreenshotPart(part) &&
      !isProviderExecutedToolPartMetadata(part.metadata) ? [part] : []);
  });
}

function affectsBoundaryTurn(item: { turnId?: string }, turnId: string): boolean {
  // 修复原因（2026-12-27）：缺少 turn 锚点的未知证据不能被 completed 结论掩盖。
  return item.turnId === turnId || item.turnId === undefined;
}

function executionStatus(
  { checkpoint, evidence }: Boundary,
  incomplete: Recovery["incompleteSteps"],
  unknownEffects: Recovery["unknownEffects"],
): RecoveryCheckpointProjection["execution"]["status"] {
  // 修复原因（2026-12-28）：没有 checkpoint 与读到失效证据不同，不能把未分级报告成校验失败。
  if (!evidence) return checkpoint.status === "notRead" || checkpoint.status === "missing" ? "notEvaluated" : "unverified";
  if (evidence.turnStatus === "cancelled") return "cancelled";
  if (evidence.turnStatus === "error" || evidence.assistantStatus === "failed") return "failed";
  // 修复原因（2026-12-27）：单条 assistant 结束、轮次用量和工具终态不是彼此的替代回执。
  if (evidence.turnStatus === "completed" && evidence.assistantStatus === "completed" &&
      !incomplete.some((step) => affectsBoundaryTurn(step, evidence.turnId)) &&
      !unknownEffects.some((effect) => affectsBoundaryTurn(effect, evidence.turnId)) &&
      evidence.usage.every((call) => call.status === "completed" && call.approval !== "requested")) return "completed";
  return "interrupted";
}

/** 仅在原恢复预留里形成可审查的建议；没有调度、模型、工具或重新 admission 的入口。 */
export async function projectRecoveryCheckpoint(
  runtime: AgentRuntimeInternal,
  messages: readonly MessageWithParts[],
  opening: RecoveryOpening | undefined,
  otherConfirmation: boolean,
): Promise<CheckpointResult> {
  const boundary = verifyBoundary(runtime, messages, opening);
  const { evidence, checkpoint } = boundary;
  await opening?.refresh();
  // 修复原因（2026-12-27）：先复核恢复窗口，再读取 retry receipt，避免用刷新前的准入快照生成候选。
  const credential = opening && evidence?.turnStatus === "open" && evidence.assistantStatus === "open" &&
    evidence.usage.some((call) => call.readOnly && call.approval === "none" && call.status === "running")
    ? await readRetryCredential(opening, messages, evidence.userMessageId) : undefined;
  const approvals = pendingApprovals(opening, evidence);
  const classified = classifyInterruptedCalls(runtime, messages, opening, approvals);
  const unknownEffects: Recovery["unknownEffects"] = [...classified.unknownEffects];
  const declarations = currentDeclarations(messages, evidence);
  const safeToContinue = classified.safeToContinue.filter((call) => {
    if (!evidence || call.turnId !== evidence.turnId) return true;
    const original = evidence.usage.filter((item) => item.toolCallId === call.toolCallId);
    if (original.length === 0 || (original.length === 1 && original[0]!.status === "running" && original[0]!.readOnly &&
        original[0]!.approval === "none" && declarations.some((part) => part.id === call.partId &&
          part.tool === original[0]!.tool))) return true;
    // 旧执行契约与现有同名工具冲突时，不能借现在的只读声明为旧操作背书。
    unknownEffects.push({ ...call, requiresConfirmation: true });
    return false;
  });
  if (evidence) {
    // 修复原因（2026-12-27）：终态 usage 可能先于工具结果提交，不能用它或仅有的声明证明外部效果。
    // 本轮可能有多个 assistant；仅核对同一真实父消息下的本地回执，不借 provider 或其他轮的同号分片。
    for (const call of evidence.usage) {
      const parts = declarations.filter((part) => part.callID === call.toolCallId && part.tool === call.tool);
      if (call.status === "running" && parts.length) continue;
      const receipts = parts.filter(({ state }) => state.status === "completed" || state.status === "error");
      const result = receipts.length === 1 ? receipts[0]?.state : undefined;
      if (result) {
        const succeeded = result.status === "completed" && result.metadata?.providerIsError !== true;
        if (succeeded === (call.status === "completed")) continue;
      }
      // 已按实际分片标记的中断不再重复报告；没有唯一回执则只保留原用量的身份。
      if (unknownEffects.some((effect) => "partId" in effect && parts.some((part) => part.id === effect.partId))) continue;
      unknownEffects.push({ turnId: evidence.turnId, toolCallId: call.toolCallId, requiresConfirmation: true });
    }
  }
  const requiresConfirmation = otherConfirmation || approvals.length > 0 || unknownEffects.length > 0 ||
    checkpoint.status === "invalid";
  const execution = {
    status: executionStatus(boundary, classified.incompleteSteps, unknownEffects),
    requiresExplicitConfirmation: requiresConfirmation,
  };
  const retryableSteps: RecoveryCheckpointProjection["retryableSteps"] = [];
  if (credential && opening?.eligible(credential.inputId) && evidence && !requiresConfirmation &&
      execution.status === "interrupted") {
    for (const call of safeToContinue) {
      if (call.messageId !== evidence.assistantMessageId || call.turnId !== evidence.turnId ||
          opening.changedApprovals.has(call.toolCallId)) continue;
      const matches = declarations.filter((part) => part.callID === call.toolCallId);
      if (matches.length !== 1 || matches[0]?.id !== call.partId || !evidence.usage.some((item) =>
        item.toolCallId === call.toolCallId && item.status === "running" && item.readOnly && item.approval === "none")) continue;
      retryableSteps.push({ ...call, turnId: evidence.turnId, ...credential });
    }
  }
  return {
    checkpoint, execution, retryableSteps, requiresConfirmation, safeToContinue, unknownEffects,
    incompleteSteps: classified.incompleteSteps, pendingApprovals: approvals,
  };
}

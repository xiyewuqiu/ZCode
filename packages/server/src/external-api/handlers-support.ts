import {
  EXTERNAL_API_ERROR_CODES,
  type ExternalApiApprovalsRespondParams, type ExternalApiPendingApproval, type ExternalApiSessionSummary,
  type ExternalApiSessionsReadResult, type ExternalApiWorkspaceTarget,
  type ZCodePendingPermission, type ZCodeSessionInfo, type ZCodeSessionStateSnapshot,
} from "@zcode/shared";
import {
  MAX_PERMISSION_FEEDBACK_CHARS, permissionGrantMode, type PendingInteraction,
} from "@zcode/shared/zcode-protocol-v4";
import type { z } from "zod";
import { assertSessionTarget } from "./connections.js";
import { ExternalApiRequestError } from "./errors.js";
import type { openExternalApiObservation } from "./subscriptions.js";
import { externalApiIdSchema, type externalApiInteractionsResultSchema } from "./types.js";

export type OwnerObservation = Awaited<ReturnType<typeof openExternalApiObservation>>;
export type OwnerSnapshot = NonNullable<OwnerObservation["initial"]>;
export type Interaction = z.infer<typeof externalApiInteractionsResultSchema>["interactions"][number];

// 修复原因（2026-12-27）：先按完整快照排除重号，再过滤隐藏项；不能把重号的敏感问题误当成可答审批。
function unambiguous<T>(items: readonly T[], keyOf: (item: T) => string): T[] {
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const item of items) {
    const key = keyOf(item);
    if (seen.has(key)) ambiguous.add(key);
    seen.add(key);
  }
  return items.filter((item) => !ambiguous.has(keyOf(item)));
}

function permissionKey(id: string): string {
  return id === "allow_once" ? "allowOnce" : id === "allow_project" ? "allowAlways" : id;
}

function publicOptions<T extends { optionId: string; kind?: string; response?: { decision: string } }>(items: readonly T[]): T[] {
  // 修复原因（2026-12-27）：新旧 ID 同时出现时两个方向都不唯一。会话免确认不能当成项目授权。
  return unambiguous(items, ({ optionId, kind }) => kind ? permissionKey(optionId) : optionId)
    .filter(({ optionId, kind, response }) => {
      if (!externalApiIdSchema.safeParse(optionId).success || permissionGrantMode(optionId)) return false;
      if (!kind) return true;
      const key = permissionKey(optionId);
      const allows = !response || response.decision === "allow";
      if (key === "allowOnce") return allows && (kind === "allowOnce" || kind === "allow_once");
      if (key === "allowAlways") return allows && (kind === "allowAlways" || kind === "allow_always");
      if (key === "allowSession") return allows && (kind === "allowAlways" || kind === "allow_session");
      if (key === "deny") return kind === "deny" && (!response || response.decision === "deny");
      return true;
    });
}

function isUserInputTool(name: string): boolean {
  return name === "AskUserQuestion" || name === "ExitPlanMode" || name === "McpElicitation";
}

function projectInteraction({ interactionId, payload }: PendingInteraction): Interaction | undefined {
  if (!externalApiIdSchema.safeParse(interactionId).success) return undefined;
  // 只展示外部应答面能消费的字段，不透出凭据输入、原始工具参数或权限模式升级选项。
  if (payload.kind === "permission") {
    if (isUserInputTool(payload.toolName)) return undefined;
    const options = publicOptions(payload.options);
    if (!options.length) return undefined;
    return {
      interactionId, kind: payload.kind, prompt: payload.summary, toolName: payload.toolName,
      freeText: payload.freeText === true,
      options: options.map(({ optionId, label }) => ({ optionId, label })),
    };
  }
  if (payload.kind !== "userInput" || payload.sensitive) return undefined;
  // ExitPlanMode 在 owner 中也投影为 userInput，单靠 kind 会把计划审批错授给普通提问端。
  const schema = payload.schema;
  if (payload.toolName === "ExitPlanMode" || (schema && typeof schema === "object" &&
      "interaction" in schema && schema.interaction === "plan_approval")) return undefined;
  return {
    interactionId, kind: payload.kind, prompt: payload.prompt, toolName: payload.toolName,
    freeText: payload.freeText,
    options: publicOptions(payload.options ?? []).map(({ optionId, label }) => ({ optionId, label })),
    questions: payload.questions?.map(({ header, question, multiSelect, options }) => ({
      header, question, multiSelect,
      options: options.map(({ value, label, description }) => ({ value, label, description })),
    })),
  };
}

export function publicInteractions(snapshot: OwnerSnapshot): Interaction[] {
  return unambiguous(snapshot.pendingInteractions, (item) => item.interactionId)
    .map(projectInteraction).filter((item) => item !== undefined);
}

export function validateAnswer(snapshot: OwnerSnapshot, kind: Interaction["kind"], params: ExternalApiApprovalsRespondParams) {
  const interaction = publicInteractions(snapshot).find((item) => item.interactionId === params.interactionId);
  const { freeText, action, content } = params.answer;
  let { optionId } = params.answer;
  if (kind === "permission") {
    // 修复原因（2026-12-27）：只允许从旧读投影映射到已核对种类的唯一 owner 选项，不能反向猜测。
    if (optionId && !interaction?.options.some((option) => option.optionId === optionId)) {
      optionId = permissionKey(optionId);
    }
    if (freeText !== undefined && freeText.length > MAX_PERMISSION_FEEDBACK_CHARS) {
      throw ExternalApiRequestError.invalidRequest("Permission feedback exceeds the owner limit");
    }
  }
  if (!interaction || interaction.kind !== kind || permissionGrantMode(optionId) ||
      (optionId && !interaction.options.some((option) => option.optionId === optionId)) ||
      (freeText !== undefined && (!interaction.freeText || !freeText.trim() || (kind === "userInput" && optionId !== undefined))) ||
      (action && (kind !== "userInput" || optionId !== undefined || freeText !== undefined)) ||
      (content !== undefined && action !== "accept") || (kind === "permission" && !optionId)) {
    throw ExternalApiRequestError.invalidRequest("Answer does not match an available interaction");
  }
  return optionId === params.answer.optionId ? params.answer : { ...params.answer, optionId };
}

export function mapSessionSummary(info: ZCodeSessionInfo): ExternalApiSessionSummary {
  return {
    sessionId: info.sessionId,
    title: info.title,
    sessionKind: info.sessionKind,
    mode: info.mode,
    status: info.status,
    ...(info.parentSessionId !== undefined ? { parentSessionId: info.parentSessionId } : {}),
    createdAt: info.createdAt,
    updatedAt: info.updatedAt,
  };
}

function mapPendingApproval(permission: ZCodePendingPermission): ExternalApiPendingApproval {
  return {
    // 既有权限 requestId 与 v4 resolveInteraction.interactionId 同源。
    interactionId: permission.requestId,
    toolCallId: permission.toolCallId,
    toolName: permission.toolName,
    reason: permission.reason,
    riskLevel: permission.riskLevel,
    options: publicOptions(permission.options).map((option) => ({
      optionId: option.optionId,
      kind: option.kind,
      name: option.name,
      ...(option.description !== undefined ? { description: option.description } : {}),
    })),
  };
}

export function mapSnapshotToReadResult(
  snapshot: ZCodeSessionStateSnapshot,
  workspace: ExternalApiWorkspaceTarget,
  sessionId: string,
): ExternalApiSessionsReadResult {
  assertSessionTarget(workspace, snapshot.session, sessionId);
  if (snapshot.projection.sessionId !== sessionId) {
    throw new ExternalApiRequestError(EXTERNAL_API_ERROR_CODES.invalidResponse, "Projection target mismatch");
  }
  return {
    session: mapSessionSummary(snapshot.session),
    projection: {
      status: snapshot.projection.status,
      mode: snapshot.projection.mode,
      turnCount: snapshot.projection.turnCount,
      totalTokenCount: snapshot.projection.totalTokenCount,
      contextUsed: snapshot.projection.contextUsed,
      contextWindow: snapshot.projection.contextWindow,
      // 旧 pendingPermissions 也收录等待用户输入的事件。按 V4 product-projection 的
      // 分类排除这些工具，避免 read/resume 展示 approvals/respond 无法应答的选项。
      pendingApprovals: unambiguous(snapshot.projection.pendingPermissions, (item) => item.requestId)
        .filter(({ requestId, toolName }) => externalApiIdSchema.safeParse(requestId).success && !isUserInputTool(toolName))
        .map(mapPendingApproval)
        .filter((approval) => approval.options.length > 0),
    },
  };
}

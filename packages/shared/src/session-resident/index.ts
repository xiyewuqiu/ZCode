// Session Resident 跨窗口只读 attach 协议。
//
// 该模块只放纯 schema/类型/常量，不依赖 Electron、Node IO 或宿主实现：
// - main 的 SessionResidentHub 是唯一会话常驻注册表所有者；
// - Host 侧 bridge 只负责把 owner Host 的既有 v4 订阅/只读查询与帧转发接到注册表；
// - 第二窗口只读订阅复用既有 v4 物理帧（ConversationTopicWireCandidate）与 ACK 形状，
//   不另造投影、delta 或第二套会话事件类型。
import { z } from "zod";
import {
  conversationTopicWireCandidateSchema,
  v4ConversationResyncResultSchema,
  v4ConversationSubscribeResultSchema,
} from "../zcode-protocol-v4/transport.js";

const nonEmptyStringSchema = z.string().trim().min(1);

const workspaceFields = {
  workspacePath: nonEmptyStringSchema,
  workspaceIdentity: nonEmptyStringSchema.optional(),
} as const;

export const sessionResidentWorkspaceTargetSchema = z.object(workspaceFields).strict();
export type SessionResidentWorkspaceTarget = z.infer<typeof sessionResidentWorkspaceTargetSchema>;

export const sessionResidentSubscribeOptionsSchema = z
  .object({
    base: z.object({ logEpoch: z.string(), seq: z.number() }).optional(),
    visibility: z.enum(["foreground", "background"]).optional(),
    retryInitialization: nonEmptyStringSchema.optional(),
    // 由 Host B 从其可信 clientHello 得到；透传给 owner Host 的内部可信 base 订阅，
    // 保证 owner CLI 发出的帧形状与订阅窗口期望的消费者能力一致。
    workflowRunDeltas: z.boolean().optional(),
    pluginDiscoveryUi: z.boolean().optional(),
    historyFirst: z.boolean().optional(),
  })
  .strict();
export type SessionResidentSubscribeOptions = z.infer<
  typeof sessionResidentSubscribeOptionsSchema
>;

/**
 * 只读 lease 可转发的方法白名单。均为只读查询/预览/元数据读取，不含任何写入、
 * 审批、设置、终端或附件上传方法。参数与返回值沿用 IZCodeAgentService 原类型，
 * 不定义第二套形状。
 */
export const SESSION_RESIDENT_READONLY_METHODS = [
  "getSessionLifecycle",
  "conversationRowsRangeV4",
  "conversationPlansV4",
  "queryConversationCommandsV4",
  "conversationFileChangesV4",
  "conversationFileRewindPreviewV4",
  "conversationWorkflowRunEventsV4",
  "conversationWorkflowRunsV4",
  "conversationWorkflowRunArtifactsV4",
  "conversationWorkflowRunArtifactDataV4",
  "conversationWorkflowRunArtifactReadV4",
  "conversationWorkflowRunWorkspaceV4",
  "conversationWorkflowRunNodeResultV4",
  "conversationInputPredictionV4",
  "backgroundBashOutputV4",
  "attachmentReadV4",
  "attachmentPreviewSourceV4",
  "conversationAttachmentReadV4",
  "conversationAttachmentStatV4",
  "getContextComposition",
] as const;
export type SessionResidentReadonlyMethod = (typeof SESSION_RESIDENT_READONLY_METHODS)[number];

export const sessionResidentReadonlyMethodSchema = z.enum(SESSION_RESIDENT_READONLY_METHODS);

export const SESSION_RESIDENT_ERROR_CODES = {
  readonlyWriteBlocked: "sessionResidentReadonly",
  ownerUnavailable: "sessionResidentOwnerUnavailable",
  workspaceMismatch: "sessionResidentWorkspaceMismatch",
  hostUnavailable: "sessionResidentHostUnavailable",
  leaseNotOwned: "sessionResidentLeaseNotOwned",
  sessionNotFound: "sessionResidentSessionNotFound",
  invalidMessage: "sessionResidentInvalidMessage",
  takeoverRejected: "sessionResidentTakeoverRejected",
  takeoverInProgress: "sessionResidentTakeoverInProgress",
  alreadyOwner: "sessionResidentAlreadyOwner",
  ownerBusy: "sessionResidentOwnerBusy",
  ownerRevoked: "sessionResidentOwnerRevoked",
} as const;
export type SessionResidentErrorCode =
  (typeof SESSION_RESIDENT_ERROR_CODES)[keyof typeof SESSION_RESIDENT_ERROR_CODES];

export const SESSION_RESIDENT_READONLY_FAULT = "fault.sessionResident.readonly";
export const SESSION_RESIDENT_OWNER_UNAVAILABLE_FAULT =
  "fault.sessionResident.ownerUnavailable";
export const SESSION_RESIDENT_OWNER_REVOKED_FAULT = "fault.sessionResident.ownerRevoked";

export const SessionResidentMessageTypes = {
  Acquire: "session-resident/acquire",
  AcquireResult: "session-resident/acquire-result",
  Release: "session-resident/release",
  ReleaseResult: "session-resident/release-result",
  Resync: "session-resident/resync",
  ResyncResult: "session-resident/resync-result",
  Read: "session-resident/read",
  ReadResult: "session-resident/read-result",
  OwnerSubscribe: "session-resident/owner-subscribe",
  OwnerSubscribeResult: "session-resident/owner-subscribe-result",
  OwnerUnsubscribe: "session-resident/owner-unsubscribe",
  OwnerUnsubscribeResult: "session-resident/owner-unsubscribe-result",
  OwnerResync: "session-resident/owner-resync",
  OwnerResyncResult: "session-resident/owner-resync-result",
  OwnerRead: "session-resident/owner-read",
  OwnerReadResult: "session-resident/owner-read-result",
  Frame: "session-resident/frame",
  ReadonlyFrame: "session-resident/readonly-frame",
  OwnerUnavailable: "session-resident/owner-unavailable",
  ReadonlyUnavailable: "session-resident/readonly-unavailable",
  OwnerRelease: "session-resident/owner-release",
  Takeover: "session-resident/takeover",
  TakeoverResult: "session-resident/takeover-result",
  OwnerTakeoverRequest: "session-resident/owner-takeover-request",
  OwnerTakeoverResult: "session-resident/owner-takeover-result",
} as const;
export type SessionResidentMessageType =
  (typeof SessionResidentMessageTypes)[keyof typeof SessionResidentMessageTypes];

const SESSION_RESIDENT_MESSAGE_TYPE_SET = new Set<string>(
  Object.values(SessionResidentMessageTypes),
);

/** 仅按类型前缀快速分流；完整校验交给 sessionResidentMessageSchema。 */
export function isSessionResidentMessageType(value: unknown): boolean {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const type = (value as { type?: unknown }).type;
  return typeof type === "string" && SESSION_RESIDENT_MESSAGE_TYPE_SET.has(type);
}

function errorResultSchema<T extends SessionResidentMessageType>(type: T) {
  return z
    .object({
      type: z.literal(type),
      requestId: nonEmptyStringSchema,
      ok: z.literal(false),
      error: nonEmptyStringSchema,
      code: nonEmptyStringSchema.optional(),
    })
    .strict();
}

export const sessionResidentAcquireMessageSchema = z
  .object({
    type: z.literal(SessionResidentMessageTypes.Acquire),
    requestId: nonEmptyStringSchema,
    sessionId: nonEmptyStringSchema,
    ...workspaceFields,
    options: sessionResidentSubscribeOptionsSchema.default({}),
  })
  .strict();
export type SessionResidentAcquireMessage = z.infer<typeof sessionResidentAcquireMessageSchema>;

export const sessionResidentAcquireResultMessageSchema = z.union([
  z
    .object({
      type: z.literal(SessionResidentMessageTypes.AcquireResult),
      requestId: nonEmptyStringSchema,
      ok: z.literal(true),
      mode: z.literal("owner"),
      ownerHostId: nonEmptyStringSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal(SessionResidentMessageTypes.AcquireResult),
      requestId: nonEmptyStringSchema,
      ok: z.literal(true),
      mode: z.literal("readonly"),
      leaseId: nonEmptyStringSchema,
      ownerHostId: nonEmptyStringSchema,
      result: v4ConversationSubscribeResultSchema,
    })
    .strict(),
  errorResultSchema(SessionResidentMessageTypes.AcquireResult),
]);
export type SessionResidentAcquireResultMessage = z.infer<
  typeof sessionResidentAcquireResultMessageSchema
>;

export const sessionResidentReleaseMessageSchema = z
  .object({
    type: z.literal(SessionResidentMessageTypes.Release),
    requestId: nonEmptyStringSchema,
    leaseId: nonEmptyStringSchema,
  })
  .strict();
export type SessionResidentReleaseMessage = z.infer<typeof sessionResidentReleaseMessageSchema>;

export const sessionResidentReleaseResultMessageSchema = z.union([
  z
    .object({
      type: z.literal(SessionResidentMessageTypes.ReleaseResult),
      requestId: nonEmptyStringSchema,
      ok: z.literal(true),
      alreadyReleased: z.boolean().optional(),
    })
    .strict(),
  errorResultSchema(SessionResidentMessageTypes.ReleaseResult),
]);
export type SessionResidentReleaseResultMessage = z.infer<
  typeof sessionResidentReleaseResultMessageSchema
>;

export const sessionResidentResyncMessageSchema = z
  .object({
    type: z.literal(SessionResidentMessageTypes.Resync),
    requestId: nonEmptyStringSchema,
    leaseId: nonEmptyStringSchema,
    base: z.object({ logEpoch: z.string(), seq: z.number() }).nullable(),
    forceSnapshot: z.boolean().optional(),
  })
  .strict();
export type SessionResidentResyncMessage = z.infer<typeof sessionResidentResyncMessageSchema>;

export const sessionResidentResyncResultMessageSchema = z.union([
  z
    .object({
      type: z.literal(SessionResidentMessageTypes.ResyncResult),
      requestId: nonEmptyStringSchema,
      ok: z.literal(true),
      result: v4ConversationResyncResultSchema,
    })
    .strict(),
  errorResultSchema(SessionResidentMessageTypes.ResyncResult),
]);
export type SessionResidentResyncResultMessage = z.infer<
  typeof sessionResidentResyncResultMessageSchema
>;

export const sessionResidentReadMessageSchema = z
  .object({
    type: z.literal(SessionResidentMessageTypes.Read),
    requestId: nonEmptyStringSchema,
    leaseId: nonEmptyStringSchema.optional(),
    sessionId: nonEmptyStringSchema,
    ...workspaceFields,
    method: sessionResidentReadonlyMethodSchema,
    params: z.record(z.string(), z.unknown()),
  })
  .strict();
export type SessionResidentReadMessage = z.infer<typeof sessionResidentReadMessageSchema>;

export const sessionResidentReadResultMessageSchema = z.union([
  z
    .object({
      type: z.literal(SessionResidentMessageTypes.ReadResult),
      requestId: nonEmptyStringSchema,
      ok: z.literal(true),
      route: z.enum(["local", "remote"]),
      result: z.unknown().optional(),
    })
    .strict(),
  errorResultSchema(SessionResidentMessageTypes.ReadResult),
]);
export type SessionResidentReadResultMessage = z.infer<
  typeof sessionResidentReadResultMessageSchema
>;

export const sessionResidentOwnerSubscribeMessageSchema = z
  .object({
    type: z.literal(SessionResidentMessageTypes.OwnerSubscribe),
    requestId: nonEmptyStringSchema,
    leaseId: nonEmptyStringSchema,
    sessionId: nonEmptyStringSchema,
    ...workspaceFields,
    options: sessionResidentSubscribeOptionsSchema,
  })
  .strict();
export type SessionResidentOwnerSubscribeMessage = z.infer<
  typeof sessionResidentOwnerSubscribeMessageSchema
>;

export const sessionResidentOwnerSubscribeResultMessageSchema = z.union([
  z
    .object({
      type: z.literal(SessionResidentMessageTypes.OwnerSubscribeResult),
      requestId: nonEmptyStringSchema,
      ok: z.literal(true),
      result: v4ConversationSubscribeResultSchema,
    })
    .strict(),
  errorResultSchema(SessionResidentMessageTypes.OwnerSubscribeResult),
]);
export type SessionResidentOwnerSubscribeResultMessage = z.infer<
  typeof sessionResidentOwnerSubscribeResultMessageSchema
>;

export const sessionResidentOwnerUnsubscribeMessageSchema = z
  .object({
    type: z.literal(SessionResidentMessageTypes.OwnerUnsubscribe),
    requestId: nonEmptyStringSchema,
    leaseId: nonEmptyStringSchema,
  })
  .strict();
export type SessionResidentOwnerUnsubscribeMessage = z.infer<
  typeof sessionResidentOwnerUnsubscribeMessageSchema
>;

export const sessionResidentOwnerUnsubscribeResultMessageSchema = z.union([
  z
    .object({
      type: z.literal(SessionResidentMessageTypes.OwnerUnsubscribeResult),
      requestId: nonEmptyStringSchema,
      ok: z.literal(true),
    })
    .strict(),
  errorResultSchema(SessionResidentMessageTypes.OwnerUnsubscribeResult),
]);
export type SessionResidentOwnerUnsubscribeResultMessage = z.infer<
  typeof sessionResidentOwnerUnsubscribeResultMessageSchema
>;

export const sessionResidentOwnerResyncMessageSchema = z
  .object({
    type: z.literal(SessionResidentMessageTypes.OwnerResync),
    requestId: nonEmptyStringSchema,
    leaseId: nonEmptyStringSchema,
    base: z.object({ logEpoch: z.string(), seq: z.number() }).nullable(),
    forceSnapshot: z.boolean().optional(),
  })
  .strict();
export type SessionResidentOwnerResyncMessage = z.infer<
  typeof sessionResidentOwnerResyncMessageSchema
>;

export const sessionResidentOwnerResyncResultMessageSchema = z.union([
  z
    .object({
      type: z.literal(SessionResidentMessageTypes.OwnerResyncResult),
      requestId: nonEmptyStringSchema,
      ok: z.literal(true),
      result: v4ConversationResyncResultSchema,
    })
    .strict(),
  errorResultSchema(SessionResidentMessageTypes.OwnerResyncResult),
]);
export type SessionResidentOwnerResyncResultMessage = z.infer<
  typeof sessionResidentOwnerResyncResultMessageSchema
>;

export const sessionResidentOwnerReadMessageSchema = z
  .object({
    type: z.literal(SessionResidentMessageTypes.OwnerRead),
    requestId: nonEmptyStringSchema,
    leaseId: nonEmptyStringSchema.optional(),
    connectionId: nonEmptyStringSchema,
    sessionId: nonEmptyStringSchema,
    ...workspaceFields,
    method: sessionResidentReadonlyMethodSchema,
    params: z.record(z.string(), z.unknown()),
  })
  .strict();
export type SessionResidentOwnerReadMessage = z.infer<
  typeof sessionResidentOwnerReadMessageSchema
>;

export const sessionResidentOwnerReadResultMessageSchema = z.union([
  z
    .object({
      type: z.literal(SessionResidentMessageTypes.OwnerReadResult),
      requestId: nonEmptyStringSchema,
      ok: z.literal(true),
      result: z.unknown(),
    })
    .strict(),
  errorResultSchema(SessionResidentMessageTypes.OwnerReadResult),
]);
export type SessionResidentOwnerReadResultMessage = z.infer<
  typeof sessionResidentOwnerReadResultMessageSchema
>;

export const sessionResidentFrameMessageSchema = z
  .object({
    type: z.literal(SessionResidentMessageTypes.Frame),
    leaseId: nonEmptyStringSchema,
    frame: conversationTopicWireCandidateSchema,
  })
  .strict();
export type SessionResidentFrameMessage = z.infer<typeof sessionResidentFrameMessageSchema>;

export const sessionResidentReadonlyFrameMessageSchema = z
  .object({
    type: z.literal(SessionResidentMessageTypes.ReadonlyFrame),
    leaseId: nonEmptyStringSchema,
    frame: conversationTopicWireCandidateSchema,
  })
  .strict();
export type SessionResidentReadonlyFrameMessage = z.infer<
  typeof sessionResidentReadonlyFrameMessageSchema
>;

export const sessionResidentOwnerUnavailableMessageSchema = z
  .object({
    type: z.literal(SessionResidentMessageTypes.OwnerUnavailable),
    sessionId: nonEmptyStringSchema,
    ...workspaceFields,
    reason: nonEmptyStringSchema,
  })
  .strict();
export type SessionResidentOwnerUnavailableMessage = z.infer<
  typeof sessionResidentOwnerUnavailableMessageSchema
>;

export const sessionResidentReadonlyUnavailableMessageSchema = z
  .object({
    type: z.literal(SessionResidentMessageTypes.ReadonlyUnavailable),
    leaseId: nonEmptyStringSchema,
    sessionId: nonEmptyStringSchema,
    ...workspaceFields,
    reason: nonEmptyStringSchema,
  })
  .strict();
export type SessionResidentReadonlyUnavailableMessage = z.infer<
  typeof sessionResidentReadonlyUnavailableMessageSchema
>;

export const sessionResidentOwnerReleaseMessageSchema = z
  .object({
    type: z.literal(SessionResidentMessageTypes.OwnerRelease),
    sessionId: nonEmptyStringSchema,
    ...workspaceFields,
  })
  .strict();
export type SessionResidentOwnerReleaseMessage = z.infer<
  typeof sessionResidentOwnerReleaseMessageSchema
>;

/**
 * 显式跨窗口写接管请求。仅由 Host 侧 bridge 发起（用户显式动作），main 必须校验安全条件：
 * - 无 live owner（recoverable/owner Host 缺失）可直接接管；
 * - live owner 仅在其窗口已关闭并保留（detached）时向 owner Host 发起显式同意握手；
 * - 正常活跃 owner 一律结构化拒绝，不自动把只读订阅者升级为写。
 */
export const sessionResidentTakeoverMessageSchema = z
  .object({
    type: z.literal(SessionResidentMessageTypes.Takeover),
    requestId: nonEmptyStringSchema,
    sessionId: nonEmptyStringSchema,
    ...workspaceFields,
  })
  .strict();
export type SessionResidentTakeoverMessage = z.infer<
  typeof sessionResidentTakeoverMessageSchema
>;

export const sessionResidentTakeoverResultMessageSchema = z.union([
  z
    .object({
      type: z.literal(SessionResidentMessageTypes.TakeoverResult),
      requestId: nonEmptyStringSchema,
      ok: z.literal(true),
      mode: z.literal("owner"),
      ownerHostId: nonEmptyStringSchema,
      previousOwnerHostId: nonEmptyStringSchema.optional(),
    })
    .strict(),
  errorResultSchema(SessionResidentMessageTypes.TakeoverResult),
]);
export type SessionResidentTakeoverResultMessage = z.infer<
  typeof sessionResidentTakeoverResultMessageSchema
>;

/** main → 当前 owner Host：显式征询写所有权释放/撤销同意（仅在 main 判定安全条件后发送）。 */
export const sessionResidentOwnerTakeoverRequestMessageSchema = z
  .object({
    type: z.literal(SessionResidentMessageTypes.OwnerTakeoverRequest),
    requestId: nonEmptyStringSchema,
    sessionId: nonEmptyStringSchema,
    ...workspaceFields,
    reason: nonEmptyStringSchema,
  })
  .strict();
export type SessionResidentOwnerTakeoverRequestMessage = z.infer<
  typeof sessionResidentOwnerTakeoverRequestMessageSchema
>;

export const sessionResidentOwnerTakeoverResultMessageSchema = z.union([
  z
    .object({
      type: z.literal(SessionResidentMessageTypes.OwnerTakeoverResult),
      requestId: nonEmptyStringSchema,
      ok: z.literal(true),
    })
    .strict(),
  errorResultSchema(SessionResidentMessageTypes.OwnerTakeoverResult),
]);
export type SessionResidentOwnerTakeoverResultMessage = z.infer<
  typeof sessionResidentOwnerTakeoverResultMessageSchema
>;

export const sessionResidentMessageSchema = z.union([
  sessionResidentAcquireMessageSchema,
  sessionResidentAcquireResultMessageSchema,
  sessionResidentReleaseMessageSchema,
  sessionResidentReleaseResultMessageSchema,
  sessionResidentResyncMessageSchema,
  sessionResidentResyncResultMessageSchema,
  sessionResidentReadMessageSchema,
  sessionResidentReadResultMessageSchema,
  sessionResidentOwnerSubscribeMessageSchema,
  sessionResidentOwnerSubscribeResultMessageSchema,
  sessionResidentOwnerUnsubscribeMessageSchema,
  sessionResidentOwnerUnsubscribeResultMessageSchema,
  sessionResidentOwnerResyncMessageSchema,
  sessionResidentOwnerResyncResultMessageSchema,
  sessionResidentOwnerReadMessageSchema,
  sessionResidentOwnerReadResultMessageSchema,
  sessionResidentFrameMessageSchema,
  sessionResidentReadonlyFrameMessageSchema,
  sessionResidentOwnerUnavailableMessageSchema,
  sessionResidentReadonlyUnavailableMessageSchema,
  sessionResidentOwnerReleaseMessageSchema,
  sessionResidentTakeoverMessageSchema,
  sessionResidentTakeoverResultMessageSchema,
  sessionResidentOwnerTakeoverRequestMessageSchema,
  sessionResidentOwnerTakeoverResultMessageSchema,
]);
export type SessionResidentMessage = z.infer<typeof sessionResidentMessageSchema>;

/** 身份 key 统一口径：workspaceIdentity?.trim() || workspacePath。 */
export function sessionResidentWorkspaceKey(
  target: Pick<SessionResidentWorkspaceTarget, "workspacePath" | "workspaceIdentity">,
): string {
  return target.workspaceIdentity?.trim() || target.workspacePath;
}

// Session Resident 跨窗口只读 attach 协议。
//
// 该模块只放纯 schema/类型/常量，不依赖 Electron、Node IO 或宿主实现：
// - main 的 SessionResidentHub 是唯一会话常驻注册表所有者；
// - Host 侧 bridge 只负责把 owner Host 的既有 v4 订阅/只读查询与帧转发接到注册表；
// - 第二窗口只读订阅复用既有 v4 物理帧（ConversationTopicWireCandidate）与 ACK 形状，
//   不另造投影、delta 或第二套会话事件类型。
import { z } from "zod";
import { commandsQueryParamsSchema } from "../zcode-protocol-v4/command.js";
import { opaqueProtocolIdSchema as residentIdSchema } from "../zcode-protocol-v4/core.js";
import {
  conversationResyncParamsSchema,
  conversationTopicWireCandidateSchema,
  v4ConversationResyncResultSchema,
  v4ConversationSubscribeParamsSchema,
  v4ConversationSubscribeResultSchema,
} from "../zcode-protocol-v4/transport.js";

const nonEmptyStringSchema = z.string().trim().min(1);
// Host 仅规范化 workspaceIdentity，实际路径与租约等关联键不能修剪后重定向。
const workspaceFields = {
  workspacePath: residentIdSchema,
  workspaceIdentity: nonEmptyStringSchema.refine((value) => !value.includes("\0")).optional(),
} as const;

export const sessionResidentWorkspaceTargetSchema = z.object(workspaceFields).strict();
export type SessionResidentWorkspaceTarget = z.infer<typeof sessionResidentWorkspaceTargetSchema>;

const v4SubscribeFields = v4ConversationSubscribeParamsSchema.shape;

export const sessionResidentSubscribeOptionsSchema = z
  .object({
    // 旧副本允许负数、小数水位；复用 v4 恢复校验，首订阅无水位时省略而不传 null。
    base: conversationResyncParamsSchema.shape.base.unwrap().optional(),
    visibility: v4SubscribeFields.visibility,
    retryInitialization: residentIdSchema.optional(),
    // owner 固定使用桌面模式会让手机误走连续投递和本地预览。模式取自可信端口，
    // 能力取自该连接的 clientHello，随只读 lease 绑定；clientMode 仅为兼容旧信封可省略。
    clientMode: v4SubscribeFields.clientMode.optional(),
    workflowRunDeltas: v4SubscribeFields.workflowRunDeltas,
    pluginDiscoveryUi: v4SubscribeFields.pluginDiscoveryUi,
    historyFirst: v4SubscribeFields.historyFirst,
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
      requestId: residentIdSchema,
      ok: z.literal(false),
      error: nonEmptyStringSchema,
      code: nonEmptyStringSchema.optional(),
    })
    .strict();
}

export const sessionResidentAcquireMessageSchema = z
  .object({
    type: z.literal(SessionResidentMessageTypes.Acquire),
    requestId: residentIdSchema,
    sessionId: residentIdSchema,
    ...workspaceFields,
    // 无订阅首写只申请写权；已有异主时拒绝，不能为此唤醒 owner 或创建只读订阅。
    writeOnly: z.literal(true).optional(),
    // 只允许持有父代的 Host 登记已物化 child，不能退化成普通 first-wins。
    childOf: z.object({
      parentSessionId: residentIdSchema,
      parentWriteLeaseId: residentIdSchema,
      kind: z.enum(["fork", "selection_side_chat"]),
    }).strict().optional(),
    options: sessionResidentSubscribeOptionsSchema.default({}),
  })
  .strict()
  // 写准入（包括 child 登记）不建立订阅。旧 Host 会带 options: {}，不能夹带端口能力或水位。
  .refine((message) => !message.writeOnly || Object.keys(message.options).length === 0, {
    path: ["options"],
    message: "Write-only acquire cannot request a subscription",
  })
  .refine(
    (message) => !message.childOf ||
      (message.writeOnly === true && message.childOf.parentSessionId !== message.sessionId),
    { path: ["childOf"], message: "Child binding requires write-only acquire and a distinct parent" },
  );
export type SessionResidentAcquireMessage = z.infer<typeof sessionResidentAcquireMessageSchema>;

export const sessionResidentAcquireResultMessageSchema = z.union([
  z
    .object({
      type: z.literal(SessionResidentMessageTypes.AcquireResult),
      requestId: residentIdSchema,
      ok: z.literal(true),
      mode: z.literal("owner"),
      ownerHostId: residentIdSchema,
      writeLeaseId: residentIdSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal(SessionResidentMessageTypes.AcquireResult),
      requestId: residentIdSchema,
      ok: z.literal(true),
      mode: z.literal("readonly"),
      leaseId: residentIdSchema,
      ownerHostId: residentIdSchema,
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
    requestId: residentIdSchema,
    leaseId: residentIdSchema,
  })
  .strict();
export type SessionResidentReleaseMessage = z.infer<typeof sessionResidentReleaseMessageSchema>;

export const sessionResidentReleaseResultMessageSchema = z.union([
  z
    .object({
      type: z.literal(SessionResidentMessageTypes.ReleaseResult),
      requestId: residentIdSchema,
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
    requestId: residentIdSchema,
    leaseId: residentIdSchema,
    base: conversationResyncParamsSchema.shape.base,
    forceSnapshot: z.boolean().optional(),
  })
  .strict();
export type SessionResidentResyncMessage = z.infer<typeof sessionResidentResyncMessageSchema>;

export const sessionResidentResyncResultMessageSchema = z.union([
  z
    .object({
      type: z.literal(SessionResidentMessageTypes.ResyncResult),
      requestId: residentIdSchema,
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
    requestId: residentIdSchema,
    leaseId: residentIdSchema.optional(),
    sessionId: residentIdSchema,
    ...workspaceFields,
    method: sessionResidentReadonlyMethodSchema,
    params: z.record(z.string(), z.unknown()),
  })
  .strict();
export type SessionResidentReadMessage = z.infer<typeof sessionResidentReadMessageSchema>;

// local 只是让请求端自行查询；只有远端已经执行的查询才有 result（允许合法的 null）。
const readSuccessFields = {
  type: z.literal(SessionResidentMessageTypes.ReadResult),
  requestId: residentIdSchema,
  ok: z.literal(true),
};
export const sessionResidentReadResultMessageSchema = z.union([
  z.strictObject({ ...readSuccessFields, route: z.literal("local") }),
  z.strictObject({ ...readSuccessFields, route: z.literal("remote"), result: z.unknown() }),
  errorResultSchema(SessionResidentMessageTypes.ReadResult),
]);
export type SessionResidentReadResultMessage = z.infer<
  typeof sessionResidentReadResultMessageSchema
>;

export const sessionResidentOwnerSubscribeMessageSchema = z
  .object({
    type: z.literal(SessionResidentMessageTypes.OwnerSubscribe),
    requestId: residentIdSchema,
    leaseId: residentIdSchema,
    sessionId: residentIdSchema,
    ...workspaceFields,
    // 与 acquire 同步兼容旧信封；缺省不额外开启任何能力。
    options: sessionResidentSubscribeOptionsSchema.default({}),
  })
  .strict();
export type SessionResidentOwnerSubscribeMessage = z.infer<
  typeof sessionResidentOwnerSubscribeMessageSchema
>;

export const sessionResidentOwnerSubscribeResultMessageSchema = z.union([
  z
    .object({
      type: z.literal(SessionResidentMessageTypes.OwnerSubscribeResult),
      requestId: residentIdSchema,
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
    requestId: residentIdSchema,
    leaseId: residentIdSchema,
  })
  .strict();
export type SessionResidentOwnerUnsubscribeMessage = z.infer<
  typeof sessionResidentOwnerUnsubscribeMessageSchema
>;

export const sessionResidentOwnerUnsubscribeResultMessageSchema = z.union([
  z
    .object({
      type: z.literal(SessionResidentMessageTypes.OwnerUnsubscribeResult),
      requestId: residentIdSchema,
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
    requestId: residentIdSchema,
    leaseId: residentIdSchema,
    base: conversationResyncParamsSchema.shape.base,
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
      requestId: residentIdSchema,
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
    requestId: residentIdSchema,
    leaseId: residentIdSchema.optional(),
    connectionId: residentIdSchema,
    sessionId: residentIdSchema,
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
      requestId: residentIdSchema,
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
    leaseId: residentIdSchema,
    frame: conversationTopicWireCandidateSchema,
  })
  .strict();
export type SessionResidentFrameMessage = z.infer<typeof sessionResidentFrameMessageSchema>;

export const sessionResidentReadonlyFrameMessageSchema = z
  .object({
    type: z.literal(SessionResidentMessageTypes.ReadonlyFrame),
    leaseId: residentIdSchema,
    frame: conversationTopicWireCandidateSchema,
  })
  .strict();
export type SessionResidentReadonlyFrameMessage = z.infer<
  typeof sessionResidentReadonlyFrameMessageSchema
>;

export const sessionResidentOwnerUnavailableMessageSchema = z
  .object({
    type: z.literal(SessionResidentMessageTypes.OwnerUnavailable),
    sessionId: residentIdSchema,
    writeLeaseId: residentIdSchema.optional(),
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
    leaseId: residentIdSchema,
    sessionId: residentIdSchema,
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
    sessionId: residentIdSchema,
    writeLeaseId: residentIdSchema.optional(),
    ...workspaceFields,
  })
  .strict();
export type SessionResidentOwnerReleaseMessage = z.infer<
  typeof sessionResidentOwnerReleaseMessageSchema
>;

/**
 * 显式跨窗口写接管请求。仅由 Host 侧 bridge 发起（用户显式动作），main 必须校验安全条件：
 * - 无 live owner（recoverable/owner Host 缺失）可直接接管；
 * - live owner 先封写，由原 Worker 确认 releaseIdle，再由 main 复核原写租约；
 * - 窗口是否 detach、生命周期是否 ready 都不是空闲证明，不能自动升级只读订阅。
 */
export const sessionResidentTakeoverMessageSchema = z
  .object({
    type: z.literal(SessionResidentMessageTypes.Takeover),
    requestId: residentIdSchema,
    sessionId: residentIdSchema,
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
      requestId: residentIdSchema,
      ok: z.literal(true),
      mode: z.literal("owner"),
      ownerHostId: residentIdSchema,
      writeLeaseId: residentIdSchema.optional(),
      previousOwnerHostId: residentIdSchema.optional(),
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
    requestId: residentIdSchema,
    sessionId: residentIdSchema,
    // 即便同一 Host 再次成为 owner，旧接管请求也不能撤销新的写租约。
    writeLeaseId: residentIdSchema.optional(),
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
      requestId: residentIdSchema,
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

/** Main 和 owner 校验同一目标。方法白名单不能防止内层参数另选会话或连接。 */
export function residentReadMatchesTarget(
  message: SessionResidentReadMessage | SessionResidentOwnerReadMessage,
): boolean {
  const { params, sessionId } = message;
  if (!message.leaseId && message.method !== "getSessionLifecycle") return false;
  if (params.sessionId !== undefined && params.sessionId !== sessionId) return false;
  if (params.workspacePath !== undefined && params.workspacePath !== message.workspacePath) return false;
  if (params.workspaceKey !== undefined && params.workspaceKey !== sessionResidentWorkspaceKey(message)) {
    return false;
  }
  // 本地 attachment 对外层 identity 做过 trim，原始参数里的空白也须按同一规则回落路径。
  if (params.workspaceIdentity !== undefined && (
    typeof params.workspaceIdentity !== "string" ||
    (params.workspaceIdentity.trim() || undefined) !== message.workspaceIdentity
  )) return false;
  // 转发的是业务参数，连接和投递模式只取自原 lease。保留在语义校验层，
  // 让 Main 和 owner 对目标不匹配的合法信封返回错误，而不是丢包让 pending 悬挂。
  if (
    params.workspace !== undefined || params.remoteSessionId !== undefined ||
    params.connectionId !== undefined || params.subscriptionId !== undefined ||
    params.clientMode !== undefined || params.deliveryProfile !== undefined ||
    params.leaseId !== undefined || params.writeLeaseId !== undefined ||
    // 订阅协商和子会话登记不属于查询参数，不能在转发时覆盖当前 lease 的事实。
    params.writeOnly !== undefined || params.childOf !== undefined || params.residentChildBindingId !== undefined ||
    params.workflowRunDeltas !== undefined || params.pluginDiscoveryUi !== undefined ||
    params.historyFirst !== undefined || params.workspaceHookReviewUi !== undefined ||
    params.__zcodeTrustedV4Connection !== undefined || params.__zcodeTrustedV4UnsubscribeRoute !== undefined
  ) return false;
  if (message.method !== "queryConversationCommandsV4") {
    return params.commands === undefined && params.clock === undefined;
  }
  const parsed = commandsQueryParamsSchema.safeParse({ commands: params.commands, clock: params.clock });
  return parsed.success && parsed.data.commands.every((command) => command.sessionId === sessionId);
}

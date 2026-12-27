/* oxlint-disable eslint(max-lines) -- re-home 产物：task realtime 运行时 schema 集中迁移，类型与校验就近。 */
// re-home 迁移产物（为删除旧协议树铺路）。
// 本文件承载 task realtime 传输面中仍被存活栈（validation.ts 外部 relay payload 校验）
// 消费的运行时 zod schema 与 resolveWorkspaceKey。
// task-realtime.ts 保留旧协议兼容接口；本文件集中定义对应的运行时 schema。

import { z } from "zod";
import type { ZCodeTaskMigrationSource } from "./zcode-task-types-core.js";
import { zcodeTaskModeSchema } from "./zcode-task-mode-schema.js";
import { legacyZCodeProviderSchema } from "./zcode-agent-policy.js";
import { zcodePermissionResponseSchema } from "./zcode-protocol-legacy-types.js";
import { opaqueProtocolIdSchema as routeId } from "./zcode-protocol-v4/core.js";
import { workspaceHookReviewDecisionSchema } from "./zcode-protocol-v4/workspace-hook-review.js";
import { errorAttributionSchema } from "./zcode-protocol-v4/snapshot.js";

const nonEmptyString = z.string().trim().min(1);
// 修复原因（2026-12-27）：若先 trim 再比对，错误 run/trace 也能命中旧租约。只规范化身份和标签。
const workspaceRoute = {
  workspacePath: routeId,
  workspaceIdentity: nonEmptyString.refine((value) => !value.includes("\0")).optional(),
  workspaceKey: routeId,
};
const zcodeTaskMigrationSourceRealtimeValues = [
  "claudeCode",
] as const satisfies readonly ZCodeTaskMigrationSource[];
const zcodeTaskChangeSummaryRealtimeSchema = z
  .object({
    fileCount: z.number().int().nonnegative(),
    added: z.number().int().nonnegative(),
    removed: z.number().int().nonnegative(),
    files: z.array(
      z
        .object({
          path: z.string(),
          added: z.number().int().nonnegative(),
          removed: z.number().int().nonnegative(),
          writeCount: z.number().int().positive(),
          lastTurnIndex: z.number().int().nonnegative(),
        })
        .strict(),
    ),
  })
  .strict();
const taskMetaRealtimeSchema = z.object({
  taskId: routeId,
  traceId: routeId,
  title: z.string(),
  titleOverridden: z.boolean().optional(),
  workspacePath: workspaceRoute.workspacePath,
  workspaceIdentity: workspaceRoute.workspaceIdentity,
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  // realtime deliver 的运行时 schema 之前把 mode 放宽成 string，
  // schema 推导类型因此无法回到 ZCodeTaskMeta，host typecheck 也就无法覆盖这条链路。
  mode: zcodeTaskModeSchema,
  model: z.string().optional(),
  runtimeEpoch: z.number().int().nonnegative().optional(),
  // relay payload 可能由旧版本桌面投影；历史 provider 值在此归一为 glm。
  provider: legacyZCodeProviderSchema.optional(),
  migrationSource: z.enum(zcodeTaskMigrationSourceRealtimeValues).optional(),
  forkedFromTaskId: routeId.optional(),
  unreadAt: z.number().int().nonnegative().optional(),
  status: z.enum(["running", "completed", "error"]).optional(),
  lastError: z
    .object({
      code: z.string().optional(),
      message: z.string().min(1),
      traceId: routeId.optional(),
      taskId: routeId.optional(),
      // 旧 realtime schema 会静默剥离 lastError.attribution，导致手机 replayable
      // task meta 与桌面 snapshot 的归因不一致；这里沿用共享 schema 保持 wire 约束一致。
      attribution: errorAttributionSchema.optional(),
    })
    .optional(),
  changeSummary: zcodeTaskChangeSummaryRealtimeSchema.optional(),
});
export function resolveWorkspaceKey(params: {
  workspacePath: string;
  workspaceIdentity?: string;
}): string {
  return params.workspaceIdentity?.trim() || params.workspacePath;
}
export const taskRealtimeReasonSchema = z.enum([
  "task_created",
  "user_message_saved",
  "assistant_message_saved",
  "task_status_changed",
  "task_meta_changed",
  // 切模型等纯配置变更独立成 reason，避免被当成归属相关 meta 变更触发列表整刷。
  "task_model_changed",
  // 标题更新（首条消息/自动标题）与归属无关且高频，独立 reason 避免全局 membership 重拉。
  "task_title_changed",
  "task_pinned",
  "task_unpinned",
  "task_archived",
  "task_unarchived",
  "task_deleted",
  "stream_mirror_gap",
  "stream_mirror_owner_lost",
]);
export const taskRealtimeDeliveryPurposeSchema = z.enum(["observer", "relay_owner"]);
export const taskRealtimeHostDeliveryKindSchema = z.enum(["desktop_window", "relay_bridge"]);
const taskRealtimeEnvelopeSchema = z
  .object({
    eventId: routeId,
    ...workspaceRoute,
    traceId: routeId,
    createdAt: z.number().int().nonnegative(),
  })
  .strict();
const taskStreamWatermarkSchema = z
  .object({
    runId: routeId,
    opSeq: z.number().int().nonnegative(),
  })
  .strict();
const taskRealtimeInvalidationBaseEventSchema = taskRealtimeEnvelopeSchema
  .extend({
    reason: taskRealtimeReasonSchema,
    streamWatermark: taskStreamWatermarkSchema.optional(),
  })
  .strict();
function checkWorkspaceKey(
  event: { workspacePath: string; workspaceIdentity?: string; workspaceKey: string },
  ctx: z.RefinementCtx,
) {
  const expectedWorkspaceKey = resolveWorkspaceKey(event);
  if (event.workspaceKey !== expectedWorkspaceKey) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["workspaceKey"],
      message: "workspaceKey must match workspaceIdentity fallback rule",
    });
  }
}
// 修复原因（2026-12-27）：失效事件没有顶层 runId。按变体在发布前验键，投递扩展沿用同一校验。
export const taskSnapshotInvalidatedEventSchema = taskRealtimeInvalidationBaseEventSchema
  .extend({
    type: z.literal("task_snapshot_invalidated"),
    taskId: routeId,
  })
  .superRefine(checkWorkspaceKey);
export const workspaceTaskListInvalidatedEventSchema = taskRealtimeInvalidationBaseEventSchema
  .extend({
    type: z.literal("workspace_task_list_invalidated"),
    taskId: routeId.optional(),
    taskMeta: taskMetaRealtimeSchema.optional(),
  })
  .superRefine(checkWorkspaceKey);
// 旧镜像只传输这一组属性；audio 没有大小字段，普通文件必须带大小。
const attachmentFields = {
  filename: z.string(),
  mimeType: z.string(),
  dataBase64: z.string().optional(),
  localPath: z.string().optional(),
};
const attachmentSize = z.number().int().nonnegative();
const mediaFields = { ...attachmentFields, sizeBytes: attachmentSize.optional() };
const zcodePromptAttachmentSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("image"), ...mediaFields }),
  z.strictObject({ kind: z.literal("audio"), ...attachmentFields }),
  z.strictObject({ kind: z.literal("video"), ...mediaFields }),
  z.strictObject({ kind: z.literal("pdf"), ...mediaFields }),
  z.strictObject({
    kind: z.literal("file"),
    ...attachmentFields,
    sizeBytes: attachmentSize,
    textContent: z.string().optional(),
  }),
]);
const taskStreamMirrorableEventSchema = z
  .object({
    type: nonEmptyString,
    taskId: routeId,
    traceId: routeId,
  })
  .passthrough();
const taskStreamMirrorUserMessagePublishOpSchema = z
  .object({
    kind: z.literal("user_message"),
    messageId: routeId,
    content: z.string(),
    attachments: z.array(zcodePromptAttachmentSchema).optional(),
    timestamp: z.number().finite(),
  })
  .strict();
const taskStreamMirrorStreamEventPublishOpSchema = z
  .object({
    kind: z.literal("stream_event"),
    event: taskStreamMirrorableEventSchema,
  })
  .strict();
export const taskStreamMirrorPublishOpSchema = z.discriminatedUnion("kind", [
  taskStreamMirrorUserMessagePublishOpSchema,
  taskStreamMirrorStreamEventPublishOpSchema,
]);
export const taskStreamMirrorOpSchema = z.discriminatedUnion("kind", [
  taskStreamMirrorUserMessagePublishOpSchema
    .extend({
      seq: z.number().int().positive(),
    })
    .strict(),
  taskStreamMirrorStreamEventPublishOpSchema
    .extend({
      seq: z.number().int().positive(),
    })
    .strict(),
]);
const taskStreamMirrorTargetRawSchema = z
  .object({
    ...workspaceRoute,
    taskId: routeId,
    runId: routeId,
    traceId: routeId,
    ownerClientId: routeId.optional(),
    ownerDeviceLabel: nonEmptyString.optional(),
  })
  .strict();
function checkRealtimeRoute(target: z.infer<typeof taskStreamMirrorTargetRawSchema>, ctx: z.RefinementCtx) {
  checkWorkspaceKey(target, ctx);
  if (target.runId !== target.traceId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["runId"],
      message: "runId must match traceId",
    });
  }
}
export const taskStreamMirrorTargetSchema = taskStreamMirrorTargetRawSchema.superRefine(checkRealtimeRoute);
const taskStreamMirrorBatchEventSchema = taskRealtimeEnvelopeSchema
  .extend({
    type: z.literal("task_stream_mirror_batch"),
    taskId: routeId,
    runId: routeId,
    ownerClientId: routeId.optional(),
    ownerDeviceLabel: nonEmptyString.optional(),
    batchSeq: z.number().int().positive(),
    fromSeq: z.number().int().positive(),
    toSeq: z.number().int().positive(),
    ops: z.array(taskStreamMirrorOpSchema),
    terminal: z.boolean(),
  })
  .superRefine(checkRealtimeRoute);
export const taskRunLeaseTargetSchema = taskStreamMirrorTargetSchema;
export const taskRunLeaseAcquireRequestSchema = taskRunLeaseTargetSchema.safeExtend({
  leaseRequestId: routeId,
});
export const taskRunLeaseResultSchema = z.discriminatedUnion("acquired", [
  z
    .object({
      leaseRequestId: routeId,
      acquired: z.literal(true),
      ownerHostId: routeId,
    })
    .strict(),
  z
    .object({
      leaseRequestId: routeId,
      acquired: z.literal(false),
      ownerHostId: routeId,
      reason: z.literal("owned_by_other_host"),
    })
    .strict(),
]);
const taskOwnerCommandBaseSchema = z
  .object({
    commandRequestId: routeId,
    ...workspaceRoute,
    taskId: routeId,
    runId: routeId,
  })
  .strict();
const taskStopGenerationOwnerCommandRequestSchema = taskOwnerCommandBaseSchema
  .extend({
    type: z.literal("stop_generation"),
  })
  .strict();
const taskRespondPermissionOwnerCommandRequestSchema = taskOwnerCommandBaseSchema
  .extend({
    type: z.literal("respond_permission"),
    permissionRequestId: routeId,
    optionId: routeId,
    response: zcodePermissionResponseSchema,
  })
  .strict();
const taskRespondElicitationOwnerCommandRequestSchema = taskOwnerCommandBaseSchema
  .extend({
    type: z.literal("respond_elicitation"),
    elicitationRequestId: routeId,
    action: z.enum(["accept", "decline", "cancel"]),
    content: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
const taskRespondWorkspaceHookReviewOwnerCommandRequestSchema = taskOwnerCommandBaseSchema
  .extend({
    type: z.literal("respond_workspace_hook_review"),
    remoteSessionId: routeId.optional(),
    sessionId: routeId,
    bundleDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    reviewFlowId: routeId,
    generation: z.number().int().positive(),
    interactionId: routeId,
    decision: workspaceHookReviewDecisionSchema,
  })
  .strict()
  .superRefine((command, context) => {
    if (command.remoteSessionId && !command.workspaceIdentity) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["workspaceIdentity"],
        message: "remote workspace Hook review response requires workspaceIdentity",
      });
    }
  });
const zcodeTaskRuntimeCommandBaseSchema = z
  .object({
    commandId: routeId,
    taskId: routeId,
    traceId: routeId,
    ...workspaceRoute,
    status: z.enum(["accepted", "running", "failed"]),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    clientId: routeId.optional(),
    clientLabel: nonEmptyString.optional(),
    error: z.string().optional(),
  })
  .strict();
const zcodeTaskRuntimeCommandSchema = z.discriminatedUnion("type", [
  zcodeTaskRuntimeCommandBaseSchema
    .extend({
      type: z.literal("send_prompt"),
      content: z.string(),
      attachments: z.array(zcodePromptAttachmentSchema).optional(),
      automationId: routeId.optional(),
    })
    // 修复原因（2026-12-27）：入队和回执均携带独立的命令路由，只验外层会漏掉错误的内层键。
    .superRefine(checkWorkspaceKey),
]);
const taskEnqueueCommandOwnerCommandRequestSchema = taskOwnerCommandBaseSchema
  .extend({
    type: z.literal("enqueue_task_command"),
    taskCommand: zcodeTaskRuntimeCommandSchema,
  })
  .strict();
const taskPromoteCommandOwnerCommandRequestSchema = taskOwnerCommandBaseSchema
  .extend({
    type: z.literal("promote_task_command"),
    commandId: routeId,
    clientMode: z.literal("web-remote-replayable"),
  })
  .strict();
const taskCancelCommandOwnerCommandRequestSchema = taskOwnerCommandBaseSchema
  .extend({
    type: z.literal("cancel_task_command"),
    commandId: routeId,
    clientMode: z.literal("web-remote-replayable"),
  })
  .strict();
export const taskOwnerCommandRequestSchema = z
  .discriminatedUnion("type", [
    taskStopGenerationOwnerCommandRequestSchema,
    taskRespondPermissionOwnerCommandRequestSchema,
    taskRespondElicitationOwnerCommandRequestSchema,
    taskRespondWorkspaceHookReviewOwnerCommandRequestSchema,
    taskEnqueueCommandOwnerCommandRequestSchema,
    taskPromoteCommandOwnerCommandRequestSchema,
    taskCancelCommandOwnerCommandRequestSchema,
  ])
  .superRefine(checkWorkspaceKey);
// 修复原因（2026-12-27）：Zod 4 的普通 extend 不能保留已细化的 Hook 约束，
// 请求和投递共用同一组严格对象，增加来源 Host 时仍校验远端身份。
const ownerDeliveryFields = { requesterHostId: routeId };
export const taskOwnerCommandDeliverySchema = z
  .discriminatedUnion("type", [
    taskStopGenerationOwnerCommandRequestSchema.safeExtend(ownerDeliveryFields),
    taskRespondPermissionOwnerCommandRequestSchema.safeExtend(ownerDeliveryFields),
    taskRespondElicitationOwnerCommandRequestSchema.safeExtend(ownerDeliveryFields),
    taskRespondWorkspaceHookReviewOwnerCommandRequestSchema.safeExtend(ownerDeliveryFields),
    taskEnqueueCommandOwnerCommandRequestSchema.safeExtend(ownerDeliveryFields),
    taskPromoteCommandOwnerCommandRequestSchema.safeExtend(ownerDeliveryFields),
    taskCancelCommandOwnerCommandRequestSchema.safeExtend(ownerDeliveryFields),
  ])
  .superRefine(checkWorkspaceKey);
export const taskOwnerCommandErrorCodeSchema = z.enum([
  "NO_ACTIVE_TASK_OWNER",
  "STALE_TASK_OWNER_COMMAND",
  "OWNER_COMMAND_FAILED",
]);
export const taskOwnerCommandResultSchema = z.discriminatedUnion("success", [
  z
    .object({
      commandRequestId: routeId,
      success: z.literal(true),
      taskCommand: zcodeTaskRuntimeCommandSchema.optional(),
    })
    .strict(),
  z
    .object({
      commandRequestId: routeId,
      success: z.literal(false),
      error: z.string(),
      code: taskOwnerCommandErrorCodeSchema.optional(),
    })
    .strict(),
]);
export const taskRealtimeEventSchema = z.discriminatedUnion("type", [
  taskSnapshotInvalidatedEventSchema,
  workspaceTaskListInvalidatedEventSchema,
  taskStreamMirrorBatchEventSchema,
]);
const eventDeliveryFields = {
  originHostId: routeId,
  deliveryPurpose: taskRealtimeDeliveryPurposeSchema.optional(),
};
export const taskRealtimeDeliveredEventSchema = z.discriminatedUnion("type", [
  taskSnapshotInvalidatedEventSchema.safeExtend(eventDeliveryFields),
  workspaceTaskListInvalidatedEventSchema.safeExtend(eventDeliveryFields),
  taskStreamMirrorBatchEventSchema.safeExtend(eventDeliveryFields),
]);

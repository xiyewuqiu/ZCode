import { HostMessageTypes, HostResponseTypes } from "./channels.js";
import { databaseStartupControlSchema, databaseStartupStateSchema } from "./database-startup.js";
import { mcpAppInstanceSchema } from "./mcp-apps/instance.js";
import {
  DATA_BASE_DIR_FORBIDDEN_WINDOWS_INSTALL_DIR_ERROR_CODE,
  DATA_BASE_DIR_MIGRATION_CORRUPT_ERROR_CODE,
  DATA_BASE_DIR_MIGRATION_SYMLINK_ERROR_CODE,
  DATA_BASE_DIR_MIGRATION_UNVERIFIED_ERROR_CODE,
} from "./settings-errors.js";
/* eslint-disable max-lines -- 运行时 schema 当前集中在共享包入口，保持单一导出面。 */
import { z } from "zod";

export const CREDENTIAL_PLAINTEXT_MAX_BYTES = 1_048_576;
// UTF-8 明文经过 Base64 后会膨胀；保留 IV、tag、版本和指纹的固定开销。
export const CREDENTIAL_CIPHERTEXT_MAX_CHARS =
  Math.ceil(CREDENTIAL_PLAINTEXT_MAX_BYTES / 3) * 4 + 128;
export const credentialPlaintextSchema = z
  .string()
  .max(CREDENTIAL_PLAINTEXT_MAX_BYTES)
  .refine(
    (value) => new TextEncoder().encode(value).byteLength <= CREDENTIAL_PLAINTEXT_MAX_BYTES,
    "Credential plaintext exceeds the UTF-8 byte limit",
  );
export const credentialCiphertextSchema = z.string().max(CREDENTIAL_CIPHERTEXT_MAX_CHARS);
export const credentialCipherRequestSchema = z
  .object({
    requestId: z.string().uuid(),
    operation: z.enum(["encrypt", "decrypt"]),
    value: credentialCiphertextSchema,
  })
  .strict()
  .superRefine((request, ctx) => {
    if (
      request.operation === "encrypt" &&
      !credentialPlaintextSchema.safeParse(request.value).success
    )
      ctx.addIssue({
        code: "custom",
        path: ["value"],
        message: "Credential plaintext exceeds the UTF-8 byte limit",
      });
  });
export const credentialCipherResultSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), value: credentialCiphertextSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      error: z.object({ code: z.string(), message: z.string() }).strict(),
    })
    .strict(),
]);
export const credentialCipherReplySchema = z
  .object({ requestId: z.string().uuid(), result: credentialCipherResultSchema })
  .strict();
export type CredentialCipherRequest = z.infer<typeof credentialCipherRequestSchema>;
export type CredentialCipherReply = z.infer<typeof credentialCipherReplySchema>;

import { networkCaptureControlSchema, networkCaptureBatchSchema } from "./networkCapture.js";
import { browserCommandSchema } from "./browser-use/commands.js";
import { browserCommandResultSchema } from "./browser-use/result.js";
import { browserBackendDescriptorSchema } from "./browser-use/backend.js";
import { modelSelectionSchema } from "./model-selection.js";
import { localeSchema, replyLanguageSchema } from "./validationAppSettings.js";
import { zcodeProcessDiagnosticSchema } from "./process-diagnostic.js";
import { PROCESS_RESOURCE_CLI_LANES } from "./processResourceTelemetry.js";
import {
  providerProvisioningErrorCodeSchema,
  providerProvisioningLaneStatusSchema,
  providerProvisioningTriggerSchema,
} from "./provider-provisioning.js";
import { zcodeProviderSchema } from "./providers.js";
import { REMOTE_ASSET_INSTALL_MODES } from "./remoteAssetInstallMode.js";
import { isKnownRemoteResourcePackageId } from "./remoteResourcePackages.js";
import { sourceServerArtifactPolicySchema } from "./source-server/release.js";
import { opaqueProtocolIdSchema } from "./zcode-protocol-v4/core.js";
import { sessionWorkflowActivitySchema } from "./zcode-protocol-v4/sessions-index-workflow-activity.js";
import {
  taskOwnerCommandDeliverySchema,
  taskOwnerCommandRequestSchema,
  taskOwnerCommandResultSchema,
  taskRealtimeDeliveredEventSchema,
  taskRealtimeEventSchema,
  taskRealtimeHostDeliveryKindSchema,
  taskRunLeaseAcquireRequestSchema,
  taskRunLeaseResultSchema,
  taskRunLeaseTargetSchema,
  taskStreamMirrorPublishOpSchema,
  taskStreamMirrorTargetSchema,
} from "./task-realtime-core.js";
import { wslUserSchema } from "./wslUserValidation.js";
import { legacyZCodeProviderSchema } from "./zcode-agent-policy.js";
import { errorAttributionSchema } from "./zcode-protocol-v4/snapshot.js";
import {
  zcodeMcpResourceSamplesSchema,
  zcodeProcessResourceSampleSchema,
  zcodeToolExecResourceSchema,
} from "./zcode-protocol/index.js";
import { zcodeTaskModeSchema } from "./zcode-task-mode-schema.js";

export {
  appSettingsOccupationEnum,
  appSettingsPatchSchema,
  appSettingsSchema,
  localeSchema,
  REPLY_LANGUAGE_MAX_LENGTH,
} from "./validationAppSettings.js";
export { isValidWslUser, WSL_USER_MAX_LENGTH, wslUserSchema } from "./wslUserValidation.js";
export { zcodeTaskModeSchema } from "./zcode-task-mode-schema.js";

export function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "<root>";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

export const nonEmptyStringSchema = z.string().trim().min(1);
export const stringArraySchema = z.array(z.string());

export const credentialRecordSchema = z.record(z.string(), z.string());
export const credentialKeySchema = nonEmptyStringSchema;
export const credentialValueSchema = z.string();

export const sshConnectOptionsSchema = z.object({
  kind: z.literal("ssh"),
  host: nonEmptyStringSchema,
  port: z.number().int().positive().max(65535).optional(),
  username: nonEmptyStringSchema,
  sshConfigAlias: nonEmptyStringSchema.optional(),
  password: z.string().optional(),
  privateKeyPath: z.string().optional(),
  privateKeyPassphrase: z.string().optional(),
  assetInstallMode: z.enum(REMOTE_ASSET_INSTALL_MODES).optional(),
  resourcePackages: z
    .object({
      selectedPackageIds: z.array(z.string().refine(isKnownRemoteResourcePackageId)).optional(),
    })
    .optional(),
});

export const wslConnectOptionsSchema = z.object({
  kind: z.literal("wsl"),
  distro: z.string().optional(),
  user: wslUserSchema.optional(),
});

export const dockerConnectOptionsSchema = z.object({
  kind: z.literal("docker"),
  container: nonEmptyStringSchema,
});

export const serverConnectOptionsSchema = z.object({
  kind: z.literal("server"),
  url: z.string().url(),
  name: nonEmptyStringSchema.optional(),
  token: z.string().optional(),
  workspacePath: z.string().optional(),
  // 修复原因（2026-12-27）：serverId 参与 Source 身份匹配，修剪后会把不同目标归为同一连接。
  serverId: opaqueProtocolIdSchema.optional(),
});

export const remoteTargetSchema = z.discriminatedUnion("kind", [
  sshConnectOptionsSchema,
  wslConnectOptionsSchema,
  dockerConnectOptionsSchema,
  serverConnectOptionsSchema,
]);

export const helloMessageSchema = z.object({
  type: z.literal("zcode-hello"),
  version: z.string(),
  platform: z.string(),
  arch: z.string(),
  pid: z.number().int(),
});

export const helloAckMessageSchema = z.object({
  type: z.literal("zcode-hello-ack"),
  version: z.string(),
  clientId: nonEmptyStringSchema,
});

export const rendererLogPayloadSchema = z.object({
  level: z.enum(["info", "warn", "error"]),
  args: z.array(z.unknown()),
});

export const taskNotificationPayloadSchema = z.object({
  taskId: nonEmptyStringSchema,
  status: z.enum([
    "completed",
    "failed",
    "permission_request",
    "elicitation_request",
  ]),
  requestId: nonEmptyStringSchema.optional(),
  title: z.string(),
  body: z.string(),
});

export const broadcastMessageSchema = z.object({
  channel: nonEmptyStringSchema,
  payload: z.unknown(),
  sourceWindowId: z.number().int().optional(),
});

export const remoteAssetDirsSchema = z.object({
  mockCdnDir: z.string().optional(),
  remoteCdnBaseUrl: z.string().optional(),
  remoteCdnBaseUrls: z.array(z.string()).optional(),
  remoteCacheDir: z.string().optional(),
  sourceServerArtifactPolicy: sourceServerArtifactPolicySchema.optional(),
});

const hostAgentWarmupTargetSchema = z.object({
  workspacePath: nonEmptyStringSchema,
  workspaceIdentity: nonEmptyStringSchema.optional(),
});

export const hostInitLocalMessageSchema = z.object({
  browserBackendIdentity: z
    .object({ id: nonEmptyStringSchema, generation: z.number().int().nonnegative() })
    .optional(),
  /** 已连接的 Chrome 扩展 backend；Host 重建时由 Main 带上当前快照，之后靠变更消息增量同步。 */
  browserExtensionBackends: z.array(browserBackendDescriptorSchema).optional(),
  type: z.literal("init-local"),
  databaseStartupId: z.string().min(1).max(128).optional(),
  hostId: nonEmptyStringSchema.optional(),
  deliveryKind: taskRealtimeHostDeliveryKindSchema.optional(),
  deviceMid: z.string().optional(),
  workspacePath: nonEmptyStringSchema.optional(),
  workspaceIdentity: nonEmptyStringSchema.optional(),
  // 启动只预热 active workspace（desktop STARTUP_AGENT_WARMUP_LIMIT = 1），协议层同步收紧上限。
  agentWarmupTargets: z.array(hostAgentWarmupTargetSchema).max(1).optional(),
  agentSpawnFallbackCwd: nonEmptyStringSchema.optional(),
  remoteAssets: remoteAssetDirsSchema.optional(),
  /** spawn 时刻 Main 的实时界面语言；后续变化由 application-locale-changed 推送。 */
  locale: localeSchema.optional(),
  /** spawn 时刻 Main 持有的 Agent 回复语言（null 为未设置）；后续变化由 reply-language-changed 推送。 */
  replyLanguage: replyLanguageSchema.nullable().optional(),
  zcodeBuiltinProviderConfigFilePath: nonEmptyStringSchema,
  runtimeProcessEnvPatch: z
    .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string())
    .optional(),
});

// 修复原因（2026-12-27）：Source、逻辑句柄、端口及请求号须按原键关联，不能 trim 后命中另一代。
// 只有 workspaceIdentity 规范化；未绑定的连接仍可省略工作区，绑定及端口使用完整目标。
const remoteWorkspaceIdentitySchema = nonEmptyStringSchema.refine((value) => !value.includes("\0"));
const remoteWorkspaceFields = {
  workspacePath: opaqueProtocolIdSchema,
  workspaceIdentity: remoteWorkspaceIdentitySchema,
};
const remoteConnectionWorkspaceFields = {
  workspacePath: remoteWorkspaceFields.workspacePath.optional(),
  workspaceIdentity: remoteWorkspaceFields.workspaceIdentity.optional(),
};
export const windowHostRemoteWorkspaceDescriptorSchema = z
  .object({
    /** 本次请求直接复用的在线连接；只包含脱敏目标，不是 session 持久状态。 */
    reusedConnectionTarget: remoteTargetSchema.optional(),
    sourceServerId: opaqueProtocolIdSchema.optional(),
    remoteSessionId: opaqueProtocolIdSchema,
    target: remoteTargetSchema,
    ...remoteConnectionWorkspaceFields,
    workspacePurpose: z.enum(["project", "conversation"]).optional(),
    generation: z.number().int().positive(),
  })
  .strict();
export type WindowHostRemoteWorkspaceDescriptor = z.infer<
  typeof windowHostRemoteWorkspaceDescriptorSchema
>;

/** Desktop Main → Preload → Renderer 的 remote workspace MessagePort 元数据合同。 */
export const scopedServicePortPayloadSchema = windowHostRemoteWorkspaceDescriptorSchema
  .pick({
    sourceServerId: true,
    target: true,
    workspacePurpose: true,
  })
  .extend({
    attachmentId: opaqueProtocolIdSchema,
    sessionId: opaqueProtocolIdSchema,
    ...remoteWorkspaceFields,
  })
  .strict();
export type ScopedServicePortPayload = z.infer<typeof scopedServicePortPayloadSchema>;

export const windowHostAttachmentScopeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("local") }).strict(),
  z
    .object({
      kind: z.literal("source-settings"),
      sourceServerId: opaqueProtocolIdSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("remote"),
      sourceServerId: opaqueProtocolIdSchema.optional(),
      remoteSessionId: opaqueProtocolIdSchema,
      ...remoteWorkspaceFields,
    })
    .strict(),
]);
export type WindowHostAttachmentScope = z.infer<typeof windowHostAttachmentScopeSchema>;

export const hostConnectRemoteWorkspaceMessageSchema = z
  .object({
    type: z.literal("connect-remote-workspace"),
    requestId: opaqueProtocolIdSchema,
    target: remoteTargetSchema,
    remoteAssets: remoteAssetDirsSchema,
    ...remoteConnectionWorkspaceFields,
    confirmSourceServerInstall: z.boolean().optional(),
  })
  .strict();

export const hostCancelRemoteWorkspaceConnectMessageSchema = z
  .object({
    type: z.literal("cancel-remote-workspace-connect"),
    requestId: opaqueProtocolIdSchema,
  })
  .strict();

export const hostBindRemoteWorkspaceContextMessageSchema = z
  .object({
    type: z.literal("bind-remote-workspace-context"),
    requestId: opaqueProtocolIdSchema,
    remoteSessionId: opaqueProtocolIdSchema,
    ...remoteWorkspaceFields,
    workspacePurpose: z.enum(["project", "conversation"]).optional(),
    routeWorkspaceIdentity: remoteWorkspaceIdentitySchema.optional(),
  })
  .strict();

export const hostCancelRemoteWorkspaceBindMessageSchema = z
  .object({
    type: z.literal("cancel-remote-workspace-bind"),
    requestId: opaqueProtocolIdSchema,
    remoteSessionId: opaqueProtocolIdSchema,
  })
  .strict();

export const hostDisposeRemoteWorkspaceSessionMessageSchema = z
  .object({
    type: z.literal("dispose-remote-workspace-session"),
    requestId: opaqueProtocolIdSchema,
    remoteSessionId: opaqueProtocolIdSchema,
  })
  .strict();

export const hostAttachServicePortMessageSchema = z
  .object({
    type: z.literal("attach-service-port"),
    terminalOwnerId: nonEmptyStringSchema.optional(),
    // main 只能声明 attachment 来源；connectionId 仍由 host process 分配。
    // desktop reload/remote reattach 必须显式 continuous，手机 shared-host 必须 replayable。
    requestId: opaqueProtocolIdSchema,
    attachmentId: opaqueProtocolIdSchema,
    clientMode: z.enum(["desktop-continuous", "web-remote-replayable"]),
    scope: windowHostAttachmentScopeSchema,
  })
  .strict();

// 端口代际按原值释放，不能修剪旧回执后命中另一个 attachment。
export const hostDetachServicePortMessageSchema = z.strictObject({
  type: z.literal("detach-service-port"),
  attachmentId: opaqueProtocolIdSchema,
});

export const hostDisposeMessageSchema = z.object({
  type: z.literal("dispose"),
});

export const hostBroadcastEnvelopeSchema = z.object({
  type: z.literal("broadcast"),
  message: broadcastMessageSchema,
});

export const hostBroadcastClaimResultMessageSchema = z.discriminatedUnion("status", [
  z.object({
    type: z.literal("broadcast-claim-result"),
    requestId: nonEmptyStringSchema,
    status: z.literal("acquired"),
    claimToken: nonEmptyStringSchema,
  }),
  z.object({
    type: z.literal("broadcast-claim-result"),
    requestId: nonEmptyStringSchema,
    status: z.literal("busy"),
    retryAfterMs: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("broadcast-claim-result"),
    requestId: nonEmptyStringSchema,
    status: z.literal("committed"),
  }),
]);

export const hostTaskRealtimeDeliverMessageSchema = z.object({
  type: z.literal("task-realtime-deliver"),
  event: taskRealtimeDeliveredEventSchema,
});

export const hostTaskRunLeaseResultMessageSchema = z.object({
  type: z.literal("task-run-lease-result"),
  result: taskRunLeaseResultSchema,
});

export const hostTaskOwnerCommandDeliverMessageSchema = z.object({
  type: z.literal("task-owner-command-deliver"),
  command: taskOwnerCommandDeliverySchema,
});

export const hostTaskOwnerCommandResultMessageSchema = z.object({
  type: z.literal("task-owner-command-result"),
  result: taskOwnerCommandResultSchema,
});

// 请求、回执与路由使用同一组原始键，避免 trim 把迟到消息归入另一条在途请求。
export const sessionMessageRequestSchema = z.object({
  content: nonEmptyStringSchema,
  createdAt: nonEmptyStringSchema,
  fromSessionId: opaqueProtocolIdSchema,
  messageId: opaqueProtocolIdSchema,
  requestId: opaqueProtocolIdSchema,
  toSessionId: opaqueProtocolIdSchema,
});

export const sessionMessageDeliveryResultSchema = z.object({
  error: z.string().optional(),
  messageId: opaqueProtocolIdSchema,
  requestId: opaqueProtocolIdSchema,
  sessionId: opaqueProtocolIdSchema,
  status: z.enum(["success", "failed"]),
}).refine((result) => result.status === "failed" || result.error === undefined, {
  path: ["error"], message: "Successful delivery cannot carry an error",
});

export const sessionRouteSchema = z.object({
  sessionId: opaqueProtocolIdSchema,
});

export const hostSessionMessageDeliverMessageSchema = z.object({
  type: z.literal("session-message-deliver"),
  request: sessionMessageRequestSchema,
});

export const hostSessionMessageDeliveryResultMessageSchema = z.object({
  type: z.literal("session-message-delivery-result"),
  result: sessionMessageDeliveryResultSchema,
});

// main → host：定时任务到点派发。会话内 cron 带 targetTaskId 时直接 sendPrompt 到当前会话；
// 历史未绑定任务才 fallback createTask + sendPrompt 建 session。
export const hostCronRunMessageSchema = z.strictObject({
  type: z.literal("cron-run"),
  // runId 在退避重试间不变；dispatchId 只标识当前 Main → Host 投递，不能修剪后复用。
  dispatchId: opaqueProtocolIdSchema,
  automationId: opaqueProtocolIdSchema,
  runId: opaqueProtocolIdSchema,
  workspacePath: opaqueProtocolIdSchema,
  workspaceIdentity: z.string().optional(),
  projectId: opaqueProtocolIdSchema.nullable().optional(),
  hostId: opaqueProtocolIdSchema.optional(),
  additionalDirectories: z.array(nonEmptyStringSchema).max(256).optional(),
  prompt: nonEmptyStringSchema,
  targetTaskId: opaqueProtocolIdSchema.optional(),
  modelSelection: modelSelectionSchema.optional(),
  mode: z.string().optional(),
});

// main → host：browser-use 命令执行结果（按 requestId 关联到 host 的 pending）。
export const hostBrowserExecuteResultMessageSchema = z.object({
  type: z.literal("browser-execute-result"),
  requestId: nonEmptyStringSchema,
  result: browserCommandResultSchema,
});

// main → host：Chrome 扩展 backend 连接/断开后的完整快照（Main 是唯一事实源，Host 只缓存最新值）。
export const hostBrowserExtensionBackendsChangedMessageSchema = z
  .object({
    type: z.literal("browser-extension-backends-changed"),
    browsers: z.array(browserBackendDescriptorSchema),
  })
  .strict();

export const hostCredentialCipherResultMessageSchema = credentialCipherReplySchema
  .extend({
    type: z.literal("credential-cipher-result"),
  })
  .strict();

export const hostCredentialCipherRequestResponseSchema = credentialCipherRequestSchema
  .safeExtend({
    type: z.literal("credential-cipher-request"),
  })
  .strict();

/** 目标数据根路径上限：覆盖 Windows 长路径，同时限制私有通道载荷。 */
const DATA_BASE_DIR_PATH_MAX_CHARS = 32_767;
export const updateDataBaseDirPathSchema = z
  .string()
  .trim()
  .min(1)
  .max(DATA_BASE_DIR_PATH_MAX_CHARS)
  .refine((path) => !path.includes("\0"))
  .optional();

export const hostUpdateDataBaseDirMessageSchema = z
  .object({
    type: z.literal("update-data-base-dir"),
    requestId: z.uuid(),
    dataBaseDir: updateDataBaseDirPathSchema,
  })
  .strict();

export const hostDataBaseDirUpdateResultResponseSchema = z
  .object({
    type: z.literal("data-base-dir-update-result"),
    requestId: z.uuid(),
    ok: z.boolean(),
    errorCode: z
      .enum([
        DATA_BASE_DIR_FORBIDDEN_WINDOWS_INSTALL_DIR_ERROR_CODE,
        DATA_BASE_DIR_MIGRATION_CORRUPT_ERROR_CODE,
        DATA_BASE_DIR_MIGRATION_SYMLINK_ERROR_CODE,
        DATA_BASE_DIR_MIGRATION_UNVERIFIED_ERROR_CODE,
      ])
      .optional(),
  })
  .strict();
export type HostDataBaseDirUpdateResult = z.infer<typeof hostDataBaseDirUpdateResultResponseSchema>;

export const CREDENTIAL_KEY_SHARE_UNAVAILABLE_ERROR_CODE = "CREDENTIAL_SECURE_STORAGE_UNAVAILABLE";

// Host → Main：数据存储路径切换后请求登记系统密钥。路径保持原值，不做 trim 等改写。
export const hostCredentialKeyShareRequestResponseSchema = z
  .object({
    type: z.literal("credential-key-share-request"),
    requestId: z.string().uuid(),
    targetBaseDir: z.string().min(1).max(DATA_BASE_DIR_PATH_MAX_CHARS),
  })
  .strict();

// Main → Host：登记结果。失败只返回受控错误码，原生异常不穿过通道。
export const hostCredentialKeyShareResultMessageSchema = z
  .object({
    type: z.literal("credential-key-share-result"),
    requestId: z.string().uuid(),
    ok: z.boolean(),
    errorCode: z.literal(CREDENTIAL_KEY_SHARE_UNAVAILABLE_ERROR_CODE).optional(),
  })
  .strict();

export const hostLocalMediaPreviewPathAuthorizeResultMessageSchema = z
  .object({
    type: z.literal("local-media-preview-path-authorize-result"),
    requestId: nonEmptyStringSchema,
    ok: z.boolean(),
    path: nonEmptyStringSchema.optional(),
    error: z.string().optional(),
  })
  .strict();

/** main → host：插件 UI 沙箱登记结果（PluginSandboxRegisterResultPayload）。 */
export const hostPluginSandboxRegisterResultMessageSchema = z
  .object({
    type: z.literal("plugin-sandbox-register-result"),
    requestId: nonEmptyStringSchema,
    ok: z.boolean(),
    instance: mcpAppInstanceSchema.optional(),
    sandboxId: nonEmptyStringSchema.optional(),
    initId: z.number().int().nonnegative().optional(),
    shellUrl: nonEmptyStringSchema.optional(),
    partition: nonEmptyStringSchema.optional(),
    // 登记时生效的呈现字段（资源级优先合并后的值），回 renderer 定初始高度 / 边框。
    // Bugfix：这条 schema 是 strict 的——句柄多带一个未声明字段，整条回包会被 host 拒收，桥永远等不到句柄，
    // 卡片卡在 preparing（2026-09-12 inline e2e 复现）。改 PluginSandboxHandle 必须同步这里。
    resourceMeta: z
      .object({
        prefersBorder: z.boolean().optional(),
        heightHint: z.number().int().positive().optional(),
        minFrameHeight: z.number().int().positive().optional(),
        showInline: z.boolean().optional(),
        backgroundRetention: z.boolean().optional(),
        // 资源声明的浏览器权限随句柄回 renderer（进 hostContext.permissions）；与登记请求的 permissions 同一枚举。
        permissions: z
          .array(z.enum(["camera", "microphone", "geolocation", "clipboardWrite"]))
          .optional(),
      })
      .strict()
      .optional(),
    error: z.string().optional(),
  })
  .strict();

export const hostCuaPipFocusChangedMessageSchema = z
  .object({
    type: z.literal("cua-pip-focus-changed"),
    event: z
      .object({
        kind: z.literal("focus-changed"),
        revision: z.number().int().nonnegative().safe(),
        sourceWindowId: nonEmptyStringSchema.max(255),
        sessionId: nonEmptyStringSchema.max(255).nullable(),
      })
      .strict(),
  })
  .strict();

export const hostApplicationLocaleChangedMessageSchema = z
  .object({
    type: z.literal("application-locale-changed"),
    locale: localeSchema,
  })
  .strict();

export const hostReplyLanguageChangedMessageSchema = z
  .object({
    type: z.literal("reply-language-changed"),
    replyLanguage: replyLanguageSchema.nullable(),
  })
  .strict();

// 修复原因（2026-12-27）：Provisioning 仍按本次请求和逻辑句柄匹配，旧回执不能修剪后换代。
// environmentKey 是另一种复合键，WSL 等使用 NUL 分隔，不套用单个标识的规则。
export const hostProviderProvisioningExecuteMessageSchema = z
  .object({
    type: z.literal("provider-provisioning-execute"),
    requestId: opaqueProtocolIdSchema,
    environmentKey: nonEmptyStringSchema,
    remoteSessionId: opaqueProtocolIdSchema,
    trigger: providerProvisioningTriggerSchema,
  })
  .strict();

/** main → host：数据同步页读取 / 重试 Provisioning lane 的结果（按 requestId 关联）。 */
export const hostProviderProvisioningLaneResultMessageSchema = z
  .object({
    type: z.literal("provider-provisioning-lane-result"),
    requestId: opaqueProtocolIdSchema,
    status: providerProvisioningLaneStatusSchema,
  })
  .strict();

const projectWorkspaceNavigationInputShape = {
  projectId: nonEmptyStringSchema.nullable().optional(),
  hostId: nonEmptyStringSchema.optional(),
  draftId: z.string().uuid().optional(),
  reuseDraft: z.boolean().optional(),
  task: z
    .object({ taskId: nonEmptyStringSchema, workspaceKey: nonEmptyStringSchema })
    .strict()
    .optional(),
};

function hasValidProjectWorkspaceNavigationIntent(request: {
  projectId?: string | null;
  draftId?: string;
  reuseDraft?: boolean;
  task?: unknown;
}): boolean {
  return request.task ? request.projectId === undefined : request.projectId !== undefined;
}

/** renderer / Host 共用的项目意图；不包含路径、连接或窗口路由键。 */
export const projectWorkspaceNavigationInputSchema = z
  .object(projectWorkspaceNavigationInputShape)
  .strict()
  .refine(hasValidProjectWorkspaceNavigationIntent, "Exactly one task or draft intent is required")
  .refine(
    (request) =>
      (!request.draftId || request.projectId === null) &&
      (!request.reuseDraft || Boolean(request.draftId)),
    "Only an unclassified draft can reuse its directory",
  );
export type ProjectWorkspaceNavigationRequest = z.infer<
  typeof projectWorkspaceNavigationInputSchema
>;

/** Host prepare 的交付模式由可信 Main 选择；renderer 只能提交项目意图。 */
export const hostProjectWorkspaceClientModeSchema = z.enum([
  "web-remote-replayable",
  "desktop-continuous",
]);
export type HostProjectWorkspaceClientMode = z.infer<typeof hostProjectWorkspaceClientModeSchema>;

/** renderer → main：严格的 Desktop 项目导航 IPC envelope；不接受 clientMode 或任意路径。 */
export const desktopPrepareProjectWorkspaceIpcRequestSchema = z
  .object({
    request: projectWorkspaceNavigationInputSchema,
    requestId: nonEmptyStringSchema.optional(),
  })
  .strict();
export type DesktopPrepareProjectWorkspaceIpcRequest = z.infer<
  typeof desktopPrepareProjectWorkspaceIpcRequestSchema
>;

/** main → host：准备项目目录；交付模式由可信调用入口固定。 */
export const hostPrepareProjectWorkspaceMessageSchema = z
  .object({
    type: z.literal("prepare-project-workspace"),
    requestId: nonEmptyStringSchema,
    clientMode: hostProjectWorkspaceClientModeSchema,
    ...projectWorkspaceNavigationInputShape,
  })
  .strict()
  .refine(hasValidProjectWorkspaceNavigationIntent, "Exactly one task or draft intent is required")
  .refine(
    (request) =>
      (!request.draftId || request.projectId === null) &&
      (!request.reuseDraft || Boolean(request.draftId)),
    "Only an unclassified draft can reuse its directory",
  );
export type HostProjectWorkspaceNavigationInput = ProjectWorkspaceNavigationRequest;
export const hostProjectWorkspacePreparedValueSchema = z
  .object({
    hostId: nonEmptyStringSchema,
    projectId: nonEmptyStringSchema.nullable(),
    workspacePath: nonEmptyStringSchema,
    // Bug 原因：ProjectDirectories 为受管 worktree 任务新增了可选 cwd，本 schema 是它的严格镜像却没有同步，
    // main 解析失败后丢弃整条响应，手机/Web 跨项目打开 worktree 任务时永远收不到 bridge-ready。
    // 修复：镜像补上同一可选字段；main 仍只使用 workspacePath 打开 workspace，不解释 cwd。
    cwd: nonEmptyStringSchema.optional(),
    workspaceIdentity: nonEmptyStringSchema.optional(),
    additionalDirectories: z.array(nonEmptyStringSchema),
    remote: windowHostRemoteWorkspaceDescriptorSchema.optional(),
  })
  .strict();
export type HostPreparedProjectWorkspace = z.infer<typeof hostProjectWorkspacePreparedValueSchema>;
export const hostProjectWorkspacePreparedResponseSchema = z
  .object({
    type: z.literal("project-workspace-prepared"),
    requestId: nonEmptyStringSchema,
    result: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), value: hostProjectWorkspacePreparedValueSchema }).strict(),
      z.object({ ok: z.literal(false), error: nonEmptyStringSchema }).strict(),
    ]),
  })
  .strict();

export const hostResourceUsageSnapshotRequestMessageSchema = z
  .object({
    type: z.literal("resource-usage-snapshot-request"),
    requestId: nonEmptyStringSchema,
  })
  .strict();
export type HostResourceUsageSnapshotRequestMessage = z.infer<
  typeof hostResourceUsageSnapshotRequestMessageSchema
>;

// 探测、取消和回执按同一原始 requestId 关联。不能通过 trim 将异值回执归入当前代。
const hostIdleRequestIdSchema = opaqueProtocolIdSchema;

export const hostIncomingMessageSchema = z.discriminatedUnion("type", [
  hostPrepareProjectWorkspaceMessageSchema,
  z.object({ type: z.literal("network-capture"), control: networkCaptureControlSchema }).strict(),
  z
    .object({ type: z.literal("database-startup-control"), control: databaseStartupControlSchema })
    .strict(),
  hostResourceUsageSnapshotRequestMessageSchema,
  z
    .object({ type: z.literal("resource-usage-snapshot-cancel"), requestId: nonEmptyStringSchema })
    .strict(),
  hostInitLocalMessageSchema,
  hostConnectRemoteWorkspaceMessageSchema,
  hostCancelRemoteWorkspaceConnectMessageSchema,
  hostBindRemoteWorkspaceContextMessageSchema,
  hostCancelRemoteWorkspaceBindMessageSchema,
  hostDisposeRemoteWorkspaceSessionMessageSchema,
  z
    .object({ type: z.literal("set-terminal-owner"), ownerId: nonEmptyStringSchema.nullable() })
    .strict(),
  hostAttachServicePortMessageSchema,
  hostDetachServicePortMessageSchema,
  z
    .object({ type: z.literal(HostMessageTypes.ProbeHostIdle), requestId: hostIdleRequestIdSchema })
    .strict(),
  z
    .object({
      type: z.literal(HostMessageTypes.CancelHostIdleProbe),
      requestId: hostIdleRequestIdSchema,
    })
    .strict(),
  hostDisposeMessageSchema,
  hostBroadcastEnvelopeSchema,
  hostBroadcastClaimResultMessageSchema,
  hostTaskRealtimeDeliverMessageSchema,
  hostTaskRunLeaseResultMessageSchema,
  hostTaskOwnerCommandDeliverMessageSchema,
  hostTaskOwnerCommandResultMessageSchema,
  hostSessionMessageDeliverMessageSchema,
  hostSessionMessageDeliveryResultMessageSchema,
  hostCronRunMessageSchema,
  hostBrowserExecuteResultMessageSchema,
  hostBrowserExtensionBackendsChangedMessageSchema,
  hostLocalMediaPreviewPathAuthorizeResultMessageSchema,
  hostCredentialCipherResultMessageSchema,
  hostCredentialKeyShareResultMessageSchema,
  hostUpdateDataBaseDirMessageSchema,
  hostPluginSandboxRegisterResultMessageSchema,
  hostCuaPipFocusChangedMessageSchema,
  hostApplicationLocaleChangedMessageSchema,
  hostReplyLanguageChangedMessageSchema,
  hostProviderProvisioningExecuteMessageSchema,
  hostProviderProvisioningLaneResultMessageSchema,
]);

export const hostRemoteWorkspaceConnectedResponseSchema = z
  .object({
    type: z.literal("remote-workspace-connected"),
    requestId: opaqueProtocolIdSchema,
    descriptor: windowHostRemoteWorkspaceDescriptorSchema,
  })
  .strict();

export const hostRemoteWorkspaceContextBoundResponseSchema = z
  .object({
    type: z.literal("remote-workspace-context-bound"),
    requestId: opaqueProtocolIdSchema,
    // Desktop tab rekey only；手机 replayable attachment 不消费该提示。
    previousWorkspaceIdentity: remoteWorkspaceIdentitySchema.optional(),
  })
  .strict();

export const hostRemoteWorkspaceContextBindFailedResponseSchema = z
  .object({
    type: z.literal("remote-workspace-context-bind-failed"),
    requestId: opaqueProtocolIdSchema,
    error: nonEmptyStringSchema,
    reasonCode: nonEmptyStringSchema.optional(),
    retryable: z.boolean().optional(),
  })
  .strict();

// 修复原因（2026-12-27）：换代必须更换句柄且不能声称首代。仅校验单帧，
// 原 Host、Source、工作区和上一代 + 1 由 Main 对照当前路由复核；首连可复用已有代。
export const hostRemoteWorkspaceReconnectedResponseSchema = z
  .strictObject({
    type: z.literal("remote-workspace-reconnected"),
    previousRemoteSessionId: opaqueProtocolIdSchema,
    descriptor: windowHostRemoteWorkspaceDescriptorSchema.extend({
      generation: windowHostRemoteWorkspaceDescriptorSchema.shape.generation.gt(1),
    }),
  })
  .refine(({ previousRemoteSessionId, descriptor }) => previousRemoteSessionId !== descriptor.remoteSessionId, {
    path: ["descriptor", "remoteSessionId"],
    message: "Reconnect requires a new remote session ID",
  });

export const hostRemoteWorkspaceConnectionLogResponseSchema = z
  .object({
    type: z.literal("remote-workspace-connection-log"),
    requestId: opaqueProtocolIdSchema,
    level: z.enum(["info", "warn", "error"]),
    message: nonEmptyStringSchema,
  })
  .strict();

export const hostRemoteWorkspaceConnectFailedResponseSchema = z
  .object({
    type: z.literal("remote-workspace-connect-failed"),
    requestId: opaqueProtocolIdSchema,
    error: nonEmptyStringSchema,
    reasonCode: nonEmptyStringSchema.optional(),
    retryable: z.boolean().optional(),
    profileId: z.string().uuid().optional(),
    resolvedWslTarget: z
      .object({
        kind: z.literal("wsl"),
        distro: nonEmptyStringSchema,
        user: wslUserSchema.refine((value) => value.length > 0),
      })
      .strict()
      .optional(),
  })
  .strict();

export const hostRemoteWorkspaceClosedResponseSchema = z
  .object({
    type: z.literal("remote-workspace-closed"),
    remoteSessionId: opaqueProtocolIdSchema,
    reason: z.enum(["connection-closed", "disposed", "connect-cancelled"]),
    exitCode: z.number().int().nullable().optional(),
    signal: z.string().nullable().optional(),
    error: z.string().optional(),
    recoverable: z.boolean().optional(),
    recoveryAttempt: z.number().int().positive().optional(),
    recoveryLimit: z.number().int().positive().optional(),
    recoveryBudgetExhausted: z.boolean().optional(),
    reasonCode: nonEmptyStringSchema.optional(),
    retryable: z.boolean().optional(),
  })
  .strict();

export const hostLogResponseSchema = z.object({
  type: z.literal("log"),
  level: z.enum(["info", "warn", "error"]),
  source: z.string(),
  message: z.string(),
});

export { zcodeProviderSchema };

export const zcodeTaskMigrationSourceSchema = z.enum(["claudeCode"]);

export const hostAgentProcessSpawnedResponseSchema = z.object({
  type: z.literal("agent-process-spawned"),
  /** 进程泳道（mcp-status 等），旧 Host 不带该字段。 */
  lane: nonEmptyStringSchema.optional(),
  pid: z.number().int().positive(),
  provider: zcodeProviderSchema,
  workspacePath: nonEmptyStringSchema,
  command: z.string(),
  args: z.array(z.string()),
  startedAt: z.number().int().nonnegative(),
  runtimeGeneration: z.number().int().positive().optional(),
  runtimeInstanceId: nonEmptyStringSchema.optional(),
});
export type HostAgentProcessSpawnedResponse = z.infer<typeof hostAgentProcessSpawnedResponseSchema>;

export const hostAgentProcessReadyResponseSchema = z.object({
  type: z.literal("agent-process-ready"),
  /** 进程泳道（mcp-status 等），旧 Host 不带该字段。 */
  lane: nonEmptyStringSchema.optional(),
  pid: z.number().int().positive(),
  provider: zcodeProviderSchema,
  workspacePath: nonEmptyStringSchema,
  readyAt: z.number().int().nonnegative(),
  startupDurationMs: z.number().int().nonnegative(),
  runtimeGeneration: z.number().int().positive(),
  runtimeInstanceId: nonEmptyStringSchema,
});
export type HostAgentProcessReadyResponse = z.infer<typeof hostAgentProcessReadyResponseSchema>;

export const hostAgentProcessExitedResponseSchema = z.object({
  type: z.literal("agent-process-exited"),
  /** 进程泳道（mcp-status 等），旧 Host 不带该字段。 */
  lane: nonEmptyStringSchema.optional(),
  pid: z.number().int().positive(),
  provider: zcodeProviderSchema,
  workspacePath: nonEmptyStringSchema,
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
  endedAt: z.number().int().nonnegative(),
  terminationKind: z.enum(["expected", "unexpected", "watchdog_recycle"]),
  terminationReason: z.string().optional(),
  /** rolling-upgrade 兼容：旧 Host 缺字段时 desktop 映射 crash_phase=unknown。 */
  runtimeReady: z.boolean().optional(),
  runtimeGeneration: z.number().int().positive(),
  runtimeInstanceId: nonEmptyStringSchema.optional(),
  uptimeMs: z.number().int().nonnegative(),
  stderrLineCount: z.number().int().nonnegative(),
  stderrTail: z.array(z.string().max(1_100)).max(20).optional(),
});

export type HostAgentProcessExitedResponse = z.infer<typeof hostAgentProcessExitedResponseSchema>;

export const hostAgentProcessErrorResponseSchema = z.object({
  type: z.literal("agent-process-error"),
  /** 进程泳道（mcp-status 等），旧 Host 不带该字段。 */
  lane: nonEmptyStringSchema.optional(),
  pid: z.number().int().positive().nullable(),
  provider: zcodeProviderSchema,
  workspacePath: nonEmptyStringSchema,
  command: z.string(),
  args: z.array(z.string()),
  errorName: nonEmptyStringSchema,
  errorCode: z.string().optional(),
  errorMessage: z.string(),
  errorStack: z.string().optional(),
  runtimeGeneration: z.number().int().positive(),
  runtimeInstanceId: nonEmptyStringSchema.optional(),
  occurredAt: z.number().int().nonnegative(),
});

export type HostAgentProcessErrorResponse = z.infer<typeof hostAgentProcessErrorResponseSchema>;

export const hostAgentProcessExceptionResponseSchema = z
  .object({
    type: z.literal("agent-process-exception"),
    lane: nonEmptyStringSchema.optional(),
    pid: z.number().int().positive(),
    provider: zcodeProviderSchema,
    workspacePath: nonEmptyStringSchema,
    runtimeGeneration: z.number().int().positive(),
    runtimeInstanceId: nonEmptyStringSchema,
    diagnostic: zcodeProcessDiagnosticSchema,
  })
  .strict();
export type HostAgentProcessExceptionResponse = z.infer<
  typeof hostAgentProcessExceptionResponseSchema
>;

/**
 * services 打标后的 CLI 资源样本。
 *
 * `lane` 不是 CLI 协议字段：CLI 进程不知道自己被哪个进程管理器拉起，由 services 层在解析
 * 协议样本时按所属进程管理器补上。样本自身仍按 CLI 协议 schema 严格校验，因此 CLI 自报 lane
 * 会被协议层直接拒绝。`lane` 可选是为了兼容版本落后、还没打标的远端 server。
 */
export const processResourceCliLaneSchema = z.enum(PROCESS_RESOURCE_CLI_LANES);
export const agentLaneResourceSampleSchema = zcodeProcessResourceSampleSchema
  .extend({ lane: processResourceCliLaneSchema.optional() })
  .strict();
export type AgentLaneResourceSample = z.infer<typeof agentLaneResourceSampleSchema>;

/** Host 仅传运行环境的 SHA-256 哈希，避免原始主机、用户或 URL 进入消息与日志。 */
const resourceTelemetryEnvironmentKeySchema = z.string().regex(/^[a-f0-9]{64}$/);

export const hostAgentResourceSampleResponseSchema = z
  .object({
    type: z.literal("agent-resource-sample"),
    runtimeSurface: z.enum(["local", "remote"]),
    environmentKey: resourceTelemetryEnvironmentKeySchema.optional(),
    sample: agentLaneResourceSampleSchema,
  })
  .strict();
export type HostAgentResourceSampleResponse = z.infer<typeof hostAgentResourceSampleResponseSchema>;

/**
 * Node 进程（host / scheduler）每 60 秒自采的瞬时事实
 *
 * 只带这三项：CPU 与 RSS 由 main 的 `getAppMetrics()` 负责，heap 只有进程自己读得到。
 */
export const nodeSelfResourceSampleSchema = z
  .object({
    /**
     * 整机归一化 CPU 百分比，100 表示所有逻辑核占满。
     * 上限刻意放宽（与 CLI 的 `zcodeProcessResourceSampleSchema` 同口径）：读数异常时宁可让
     * 样本带着离谱数值上去、由平台侧数值异常规则暴露，也不在客户端静默丢样本。
     */
    cpuPercent: z.number().finite().nonnegative().max(100_000),
    rssKb: z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER),
    heapUsedKb: z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type NodeSelfResourceSample = z.infer<typeof nodeSelfResourceSampleSchema>;

/**
 * 主窗口 renderer 每 60 秒经 preload 桥送 main 的 heap 读数
 *
 * 只带 heap：renderer 的 CPU 与 RSS 由 main 的 `getAppMetrics()` 负责，
 * renderer 自己也读不到。`strict` 保证 UI 侧不会顺手夹带路径、session 等隐私字段。
 */
export const rendererHeapSampleSchema = z
  .object({
    heapUsedKb: z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type RendererHeapSample = z.infer<typeof rendererHeapSampleSchema>;

export const hostResourceSampleResponseSchema = z
  .object({
    type: z.literal("host-resource-sample"),
    sample: nodeSelfResourceSampleSchema,
  })
  .strict();
export type HostResourceSampleResponse = z.infer<typeof hostResourceSampleResponseSchema>;

export const hostMcpResourceSamplesResponseSchema = z
  .object({
    type: z.literal("mcp-resource-samples"),
    runtimeSurface: z.enum(["local", "remote"]),
    environmentKey: resourceTelemetryEnvironmentKeySchema.optional(),
    samples: zcodeMcpResourceSamplesSchema,
  })
  .strict();
export type HostMcpResourceSamplesResponse = z.infer<typeof hostMcpResourceSamplesResponseSchema>;

export const hostToolExecResourceResponseSchema = z
  .object({
    type: z.literal("tool-exec-resource"),
    runtimeSurface: z.enum(["local", "remote"]),
    sample: zcodeToolExecResourceSchema,
  })
  .strict();
export type HostToolExecResourceResponse = z.infer<typeof hostToolExecResourceResponseSchema>;

export const hostAgentRunningTaskCountChangedResponseSchema = z.object({
  type: z.literal("agent-running-task-count-changed"),
  runningTaskCount: z.number().int().nonnegative(),
});

/**
 * 关闭窗口或退出应用会中断、且无法恢复的 Host 事项（docs/git/worktree.md §6.4）：
 * 正在新 worktree 中启动的任务、正在后台删除的 worktree；以后可加入其他会被关闭中断的 Host 任务。
 */
export const hostQuitBlockerSchema = z.object({
  kind: z.enum(["worktree-creating", "worktree-removing"]),
  count: z.number().int().positive(),
});
export type HostQuitBlocker = z.infer<typeof hostQuitBlockerSchema>;

export const hostQuitBlockersChangedResponseSchema = z.object({
  type: z.literal("quit-blockers-changed"),
  /** 当前完整集合；空数组表示没有阻止退出的事项。 */
  blockers: z.array(hostQuitBlockerSchema),
});

export const hostWorkspaceRunningTaskCountChangedResponseSchema = z.object({
  type: z.literal("workspace-running-task-count-changed"),
  workspacePath: nonEmptyStringSchema,
  workspaceIdentity: nonEmptyStringSchema.optional(),
  runningTaskCount: z.number().int().nonnegative(),
});

export const hostCuaOperationStateResponseSchema = z
  .object({
    type: z.literal("cua-operation-state"),
    active: z.boolean(),
    sessionId: nonEmptyStringSchema,
    turnId: nonEmptyStringSchema,
    workspacePath: nonEmptyStringSchema,
    workspaceIdentity: nonEmptyStringSchema.optional(),
  })
  .strict();

export type HostCuaOperationStateResponse = z.infer<typeof hostCuaOperationStateResponseSchema>;

export const hostBroadcastClaimRequestResponseSchema = z.object({
  type: z.literal("broadcast-claim-request"),
  requestId: nonEmptyStringSchema,
  key: nonEmptyStringSchema.max(1_024),
});

export const hostBroadcastClaimCommitResponseSchema = z.object({
  type: z.literal("broadcast-claim-commit"),
  key: nonEmptyStringSchema.max(1_024),
  claimToken: nonEmptyStringSchema,
});

export const hostBroadcastClaimReleaseResponseSchema = z.object({
  type: z.literal("broadcast-claim-release"),
  key: nonEmptyStringSchema.max(1_024),
  claimToken: nonEmptyStringSchema,
});

export const hostTaskRealtimePublishResponseSchema = z.object({
  type: z.literal("task-realtime-publish"),
  event: taskRealtimeEventSchema,
});

export const hostTaskStreamOpPublishResponseSchema = z.object({
  type: z.literal("task-stream-op-publish"),
  target: taskStreamMirrorTargetSchema,
  op: taskStreamMirrorPublishOpSchema,
});

export const hostTaskRunLeaseAcquireResponseSchema = z.object({
  type: z.literal("task-run-lease-acquire"),
  request: taskRunLeaseAcquireRequestSchema,
});

export const hostTaskRunLeaseReleaseResponseSchema = z.object({
  type: z.literal("task-run-lease-release"),
  target: taskRunLeaseTargetSchema,
});

export const hostTaskOwnerCommandRequestResponseSchema = z.object({
  type: z.literal("task-owner-command-request"),
  command: taskOwnerCommandRequestSchema,
});

export const hostTaskOwnerCommandResultResponseSchema = z.object({
  type: z.literal("task-owner-command-result"),
  result: taskOwnerCommandResultSchema,
});

export const hostSessionMessageSendRequestedResponseSchema = z.object({
  type: z.literal("session-message-send-requested"),
  request: sessionMessageRequestSchema,
});

export const hostSessionRouteAnnounceResponseSchema = z.object({
  type: z.literal("session-route-announce"),
  route: sessionRouteSchema,
});

export const hostSessionMessageDeliverResultResponseSchema = z.object({
  type: z.literal("session-message-deliver-result"),
  result: sessionMessageDeliveryResultSchema,
});

// host → main：投递结果不是执行终态。失败没有 failureKind 时副作用未知，不能补成可重试。
export const hostCronRunResultResponseSchema = z.strictObject({
  type: z.literal("cron-run-result"),
  dispatchId: opaqueProtocolIdSchema,
  runId: opaqueProtocolIdSchema,
  ok: z.boolean(),
  taskId: opaqueProtocolIdSchema.optional(),
  sessionId: opaqueProtocolIdSchema.optional(),
  error: z.string().optional(),
  failureKind: z.enum(["transient", "permanent"]).optional(),
}).refine(
  (result) => result.ok
    ? result.error === undefined && result.failureKind === undefined
    : result.taskId === undefined && result.sessionId === undefined,
  "Cron delivery cannot combine success and failure fields",
);

// host → main：manual run 落库后的 scheduler 唤醒请求；业务数据仍由 scheduler 从 sqlite 读取。
export const hostCronSchedulerWakeRequestResponseSchema = z.object({
  type: z.literal("cron-scheduler-wake-request"),
  automationId: nonEmptyStringSchema,
});

// host → main：执行一条 browser-use 命令（main 用 WebContentsView+CDP 执行）。
export const hostBrowserExecuteRequestResponseSchema = z.object({
  controlScopeId: nonEmptyStringSchema.optional(),
  type: z.literal("browser-execute-request"),
  requestId: nonEmptyStringSchema,
  // 迁移兼容：旧 host bundle 没有 browserId/context；新 browser-client 链路始终携带。
  browserId: nonEmptyStringSchema.optional(),
  browserGeneration: z.number().int().nonnegative().optional(),
  sessionId: nonEmptyStringSchema,
  turnId: nonEmptyStringSchema.optional(),
  workspaceKey: nonEmptyStringSchema.optional(),
  workspacePath: nonEmptyStringSchema.optional(),
  workspaceIdentity: nonEmptyStringSchema.optional(),
  remoteSessionId: nonEmptyStringSchema.optional(),
  clientMode: z.enum(["desktop-continuous", "web-remote-replayable"]).optional(),
  sessionContext: z.enum(["live", "cached"]).optional(),
  command: browserCommandSchema,
});

export const hostLocalMediaPreviewPathAuthorizeRequestResponseSchema = z
  .object({
    type: z.literal("local-media-preview-path-authorize-request"),
    requestId: nonEmptyStringSchema,
    path: nonEmptyStringSchema,
  })
  .strict();

/** host → main：登记已校验的插件 UI HTML。 */
export const hostPluginSandboxRegisterRequestResponseSchema = z
  .object({
    type: z.literal("plugin-sandbox-register-request"),
    instance: mcpAppInstanceSchema,
    requestId: nonEmptyStringSchema,
    workspacePath: z.string().optional(),
    workspaceIdentity: z.string().optional(),
    ownerWebContentsId: z.number().int().nonnegative(),
    // 只有扩展视图不属于会话（docs/plugins/extension-host.md §8），见下方 refine。
    sessionId: nonEmptyStringSchema.optional(),
    contentKind: z.enum(["gen-ui", "extension"]).optional(),
    pluginId: nonEmptyStringSchema.optional(),
    // 资源所属 MCP server 运行时名：沙箱 partition 按它派生。
    serverName: nonEmptyStringSchema.optional(),
    // 沙箱作用域 id（`tool:<toolCallId>` / `surface:<surfaceId>`），main 只当不透明字符串。
    scopeId: nonEmptyStringSchema,
    html: z.string(),
    // MCP Apps 资源级 CSP 的四类域；与 mcp-apps 的 mcpToolUiCspSchema 同步。
    csp: z
      .object({
        connectDomains: z.array(z.string()).optional(),
        resourceDomains: z.array(z.string()).optional(),
        frameDomains: z.array(z.string()).optional(),
        baseUriDomains: z.array(z.string()).optional(),
      })
      .strict()
      .optional(),
    // 资源级 `_meta["zcode/csp"]` 放宽项；与 mcp-apps 的 mcpAppCspRelaxationsSchema 同步。
    cspRelaxations: z
      .object({ unsafeEval: z.boolean().optional(), wasmUnsafeEval: z.boolean().optional() })
      .strict()
      .optional(),
    // 资源级 `_meta.ui.permissions`（规范四键）；与 mcp-apps 的 MCP_APPS_RESOURCE_PERMISSIONS 同步。
    permissions: z
      .array(z.enum(["camera", "microphone", "geolocation", "clipboardWrite"]))
      .optional(),
    prefersBorder: z.boolean().optional(),
    // 资源级尺寸提示，main 原样放进句柄的 resourceMeta。strict schema：改 PluginSandboxRegisterRequestPayload 必须同步这里。
    heightHint: z.number().int().positive().optional(),
    minFrameHeight: z.number().int().positive().optional(),
    showInline: z.boolean().optional(),
    backgroundRetention: z.boolean().optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.contentKind === "extension"
        ? // 扩展视图：按插件归属，没有会话与 MCP server 名，也不能带原生权限。
          Boolean(value.pluginId) &&
          !value.sessionId &&
          !value.serverName &&
          !value.permissions?.length
        : Boolean(value.sessionId) &&
          (value.contentKind === "gen-ui"
            ? !value.pluginId && !value.serverName && !value.permissions?.length
            : Boolean(value.pluginId && value.serverName)),
    "Invalid sandbox provenance",
  );

export const hostProviderProvisioningSourceChangedResponseSchema = z
  .object({
    type: z.literal("provider-provisioning-source-changed"),
    trigger: providerProvisioningTriggerSchema.exclude(["environment-online", "user-retry"]),
  })
  .strict();

/**
 * host → main：数据同步页按设备读取（read）、等当前执行结束后读取（wait）或重试（retry）
 * Provisioning lane。Main 总是回 provider-provisioning-lane-result。
 */
export const hostProviderProvisioningLaneRequestResponseSchema = z
  .object({
    type: z.literal("provider-provisioning-lane-request"),
    requestId: opaqueProtocolIdSchema,
    sourceServerId: opaqueProtocolIdSchema,
    action: z.enum(["read", "wait", "retry"]),
  })
  .strict();

export const hostProviderProvisioningExecutionResultResponseSchema = z
  .object({
    type: z.literal("provider-provisioning-execution-result"),
    requestId: opaqueProtocolIdSchema,
    environmentKey: nonEmptyStringSchema,
    status: z.enum(["applied", "already-applied", "unsupported", "failed", "rollback_failed"]),
    error: z.string().optional(),
    errorCode: providerProvisioningErrorCodeSchema.optional(),
  })
  .strict();

export const hostResourceUsageProcessSchema = z
  .object({
    pid: z.number().int().positive(),
    name: nonEmptyStringSchema,
    category: z.enum(["base", "task", "builtin-plugin", "community-plugin"]),
    groupKey: nonEmptyStringSchema,
    groupLabel: nonEmptyStringSchema,
    cpuPercent: z.number().finite().nonnegative(),
    memoryBytes: z.number().finite().nonnegative(),
  })
  .strict();

export const hostResourceUsageSnapshotResultResponseSchema = z
  .object({
    type: z.literal("resource-usage-snapshot-result"),
    requestId: nonEmptyStringSchema,
    sampledAt: z.number().int().nonnegative(),
    processes: z.array(hostResourceUsageProcessSchema).max(10_000),
  })
  .strict();
export type HostResourceUsageSnapshotResultResponse = z.infer<
  typeof hostResourceUsageSnapshotResultResponseSchema
>;

export const hostResponseMessageSchema = z.discriminatedUnion("type", [
  hostProjectWorkspacePreparedResponseSchema,
  z.object({ type: z.literal("network-capture-batch"), batch: networkCaptureBatchSchema }).strict(),
  z
    .object({ type: z.literal("database-startup-state"), state: databaseStartupStateSchema })
    .strict(),
  hostResourceUsageSnapshotResultResponseSchema,
  hostRemoteWorkspaceConnectionLogResponseSchema,
  hostRemoteWorkspaceConnectedResponseSchema,
  hostRemoteWorkspaceContextBoundResponseSchema,
  hostRemoteWorkspaceContextBindFailedResponseSchema,
  hostRemoteWorkspaceReconnectedResponseSchema,
  hostRemoteWorkspaceConnectFailedResponseSchema,
  hostRemoteWorkspaceClosedResponseSchema,
  hostLogResponseSchema,
  hostAgentProcessSpawnedResponseSchema,
  hostAgentProcessReadyResponseSchema,
  hostAgentProcessExitedResponseSchema,
  hostAgentProcessErrorResponseSchema,
  hostAgentProcessExceptionResponseSchema,
  hostAgentResourceSampleResponseSchema,
  hostResourceSampleResponseSchema,
  hostMcpResourceSamplesResponseSchema,
  hostToolExecResourceResponseSchema,
  z
    .object({
      type: z.literal(HostResponseTypes.HostIdleResult),
      requestId: hostIdleRequestIdSchema,
      idle: z.boolean(),
    })
    .strict(),
  hostAgentRunningTaskCountChangedResponseSchema,
  hostQuitBlockersChangedResponseSchema,
  hostWorkspaceRunningTaskCountChangedResponseSchema,
  hostCuaOperationStateResponseSchema,
  hostBroadcastEnvelopeSchema,
  hostBroadcastClaimRequestResponseSchema,
  hostBroadcastClaimCommitResponseSchema,
  hostBroadcastClaimReleaseResponseSchema,
  hostTaskRealtimePublishResponseSchema,
  hostTaskStreamOpPublishResponseSchema,
  hostTaskRunLeaseAcquireResponseSchema,
  hostTaskRunLeaseReleaseResponseSchema,
  hostTaskOwnerCommandRequestResponseSchema,
  hostTaskOwnerCommandResultResponseSchema,
  hostSessionMessageSendRequestedResponseSchema,
  hostSessionRouteAnnounceResponseSchema,
  hostSessionMessageDeliverResultResponseSchema,
  hostBrowserExecuteRequestResponseSchema,
  hostLocalMediaPreviewPathAuthorizeRequestResponseSchema,
  hostCredentialCipherRequestResponseSchema,
  hostCredentialKeyShareRequestResponseSchema,
  hostDataBaseDirUpdateResultResponseSchema,
  hostPluginSandboxRegisterRequestResponseSchema,
  hostProviderProvisioningSourceChangedResponseSchema,
  hostProviderProvisioningExecutionResultResponseSchema,
  hostProviderProvisioningLaneRequestResponseSchema,
  hostCronRunResultResponseSchema,
  hostCronSchedulerWakeRequestResponseSchema,
]);

export const zcodeTaskPersistStatusSchema = z.enum(["running", "completed", "error"]);

export const zcodePromptImageAttachmentSchema = z.object({
  kind: z.literal("image"),
  filename: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative().optional(),
  dataBase64: z.string().optional(),
  localPath: z.string().optional(),
});

// 附件 TypeScript 联合类型新增 video 后，手写的持久化运行时 schema 未同步，
// session 恢复解析会拒绝含视频的用户消息。字段与 image 的 inline/local 引用语义保持一致。
export const zcodePromptVideoAttachmentSchema = z.object({
  kind: z.literal("video"),
  filename: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative().optional(),
  dataBase64: z.string().optional(),
  localPath: z.string().optional(),
});

export const zcodePromptPdfAttachmentSchema = z.object({
  kind: z.literal("pdf"),
  filename: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative().optional(),
  dataBase64: z.string().optional(),
  localPath: z.string().optional(),
});

export const zcodePromptFileAttachmentSchema = z.object({
  kind: z.literal("file"),
  filename: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  dataBase64: z.string().optional(),
  textContent: z.string().optional(),
  localPath: z.string().optional(),
});

export const zcodePromptAttachmentSchema = z.discriminatedUnion("kind", [
  zcodePromptImageAttachmentSchema,
  zcodePromptVideoAttachmentSchema,
  zcodePromptPdfAttachmentSchema,
  zcodePromptFileAttachmentSchema,
]);

export const zcodePersistedToolCallSchema = z.object({
  toolName: z.string().optional(),
  title: z.string().optional(),
  kind: z.string().optional(),
  status: z.enum(["completed", "failed", "denied", "stopped"]).optional(),
  input: z.unknown(),
  output: z.unknown().optional(),
  error: z.string().optional(),
  raw: z.unknown().optional(),
  snapshotRefs: z
    .array(
      z.object({
        field: z.enum(["input", "output", "raw"]),
        refId: z.string(),
        hash: z.string(),
        fullBytes: z.number().int().nonnegative(),
        previewBytes: z.number().int().nonnegative(),
      }),
    )
    .optional(),
});

const zcodePersistedMessagePartSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("content"), content: z.string() }),
  z.object({ type: z.literal("thought"), content: z.string() }),
  z.object({
    type: z.literal("tool-call"),
    toolIndex: z.number().int().nonnegative(),
  }),
]);

export const zcodePersistedMessageSchema = z.object({
  id: z.string().optional(),
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  timestamp: z.number().int().nonnegative(),
  model: z.string().optional(),
  characterCount: z.number().int().nonnegative().optional(),
  // assistant 历史耗时已经在服务层落盘为 durationMs，
  // 但校验 schema 没同步，saveTask/getTaskSnapshot 解析时会把它静默剥掉，
  // 导致新消息结束后 UI 仍然只能看到“Worked”。这里补上字段以保留持久化值。
  durationMs: z.number().int().nonnegative().optional(),
  interrupted: z.boolean().optional(),
  feedback: z.enum(["like", "dislike"]).optional(),
  attachments: z.array(zcodePromptAttachmentSchema).optional(),
  tools: z.array(zcodePersistedToolCallSchema).optional(),
  thought: z.string().optional(),
  parts: z.array(zcodePersistedMessagePartSchema).optional(),
  checkpointState: z.enum(["partial"]).optional(),
  checkpointReason: z.enum(["tool_completed", "part_boundary", "periodic"]).optional(),
  checkpointUpdatedAt: z.number().int().nonnegative().optional(),
  turnIndex: z.number().int().nonnegative().optional(),
  // snapshot 按需加载依赖 bodyRefs（content/thought -> refId）定位完整内容；
  // 若 schema 缺字段，Zod 会在解析 session 文件时静默剥离，导致“加载完整内容”功能失效。
  bodyRefs: z
    .array(
      z.object({
        field: z.enum(["content", "thought"]),
        refId: z.string(),
        hash: z.string(),
        fullBytes: z.number().int().nonnegative(),
        previewBytes: z.number().int().nonnegative(),
      }),
    )
    .optional(),
  toolSlice: z
    .object({
      persistedMessageIndex: z.number().int().nonnegative(),
      totalTools: z.number().int().nonnegative(),
      startToolIndex: z.number().int().nonnegative(),
      endToolIndexExclusive: z.number().int().nonnegative(),
    })
    .optional(),
});

export const zcodeTaskGoalStatusSchema = z.enum(["active", "paused", "budget_limited", "complete"]);

export const zcodeTaskTargetChangedActionSchema = z.enum([
  "set",
  "status_updated",
  "cleared",
  "usage_accounted",
  "run_started",
  "run_finished",
  "summary_updated",
]);

export const zcodeTaskTargetChangedSourceSchema = z.enum(["command", "tool", "runtime"]);

export const zcodeTaskGoalSchema = z.object({
  sessionID: nonEmptyStringSchema,
  targetID: nonEmptyStringSchema,
  objective: nonEmptyStringSchema,
  // 2.15.0 之前的 /goal 历史任务没有写 summaryTitle。
  // 读取 task index 老数据时要补成 null，否则整个任务列表会被运行时 schema 拒绝。
  summaryTitle: z.string().min(1).nullable().default(null),
  status: zcodeTaskGoalStatusSchema,
  tokenBudget: z.number().int().positive().nullable(),
  tokensUsed: z.number().int().nonnegative(),
  timeUsedSeconds: z.number().int().nonnegative(),
  activeInputId: nonEmptyStringSchema.nullable().optional(),
  activeRunStartedAtMs: z.number().int().nonnegative().nullable().optional(),
  activeRunLastSeenAtMs: z.number().int().nonnegative().nullable().optional(),
  time: z.object({
    created: z.number().int().nonnegative(),
    updated: z.number().int().nonnegative(),
  }),
});

export const zcodeTaskGoalChangedPatchSchema = z.object({
  action: zcodeTaskTargetChangedActionSchema,
  source: zcodeTaskTargetChangedSourceSchema,
  target: zcodeTaskGoalSchema.nullable(),
  previousTarget: zcodeTaskGoalSchema.nullable().optional(),
});

export const zcodeTaskTargetStatusSchema = zcodeTaskGoalStatusSchema;
export const zcodeTaskTargetSchema = zcodeTaskGoalSchema;
export const zcodeTaskTargetChangedPatchSchema = zcodeTaskGoalChangedPatchSchema;

export const zcodeTaskMetaSchema = z.object({
  taskId: nonEmptyStringSchema,
  traceId: nonEmptyStringSchema,
  title: z.string(),
  titleOverridden: z.boolean().optional(),
  workspacePath: nonEmptyStringSchema,
  workspaceIdentity: nonEmptyStringSchema.optional(),
  workspacePurpose: z.enum(["project", "conversation"]).optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  mode: zcodeTaskModeSchema,
  model: z.string().optional(),
  thoughtLevel: nonEmptyStringSchema.optional(),
  runtimeEpoch: z.number().int().nonnegative().optional(),
  // meta 直接解析自 tasks-index/旧 session 文件；历史 provider 值在此归一为 glm。
  provider: legacyZCodeProviderSchema.optional(),
  migrationSource: zcodeTaskMigrationSourceSchema.optional(),
  forkedFromTaskId: nonEmptyStringSchema.optional(),
  // cron automation 身份：随 meta_json 一起持久化（单一来源），同时在写入时投影到 tasks 表
  // cron_automation_id 索引列，供按 automation 反查 session。runId 属于 automation_runs /
  // 投递 metadata，不属于 task 表。
  cronAutomationId: nonEmptyStringSchema.optional(),
  // off-peak 身份：与 cron 同款持久化策略——meta_json 单一来源 + tasks 表
  // off_peak_task_id 索引投影列（兜底/反查）。
  offPeakTaskId: nonEmptyStringSchema.optional(),
  unreadAt: z.number().int().nonnegative().optional(),
  status: zcodeTaskPersistStatusSchema.optional(),
  lastError: z
    .object({
      code: z.string().optional(),
      detail: z.string().optional(),
      message: z.string().min(1),
      traceId: nonEmptyStringSchema.optional(),
      taskId: nonEmptyStringSchema.optional(),
      attribution: errorAttributionSchema.optional(),
    })
    .optional(),
  repairState: z
    .object({
      claudeNativeSnapshotAssistantContentVersion: z.number().int().nonnegative().optional(),
      codexNativeSnapshotSubagentToolsVersion: z.number().int().nonnegative().optional(),
    })
    .optional(),
  changeSummary: z
    .object({
      fileCount: z.number().int().nonnegative(),
      added: z.number().int().nonnegative(),
      removed: z.number().int().nonnegative(),
      files: z.array(
        z.object({
          path: z.string(),
          added: z.number().int().nonnegative(),
          removed: z.number().int().nonnegative(),
          writeCount: z.number().int().positive(),
          lastTurnIndex: z.number().int().nonnegative(),
        }),
      ),
    })
    .optional(),
  target: zcodeTaskGoalSchema.nullable().optional(),
});

export const zcodeTaskSessionBindingStateSchema = z.enum([
  "idle",
  "syncing",
  "ready",
  "stale",
  "failed",
]);

export const zcodeTaskSessionBindingSchema = z.object({
  // 绑定状态由 services 从持久化数据投影；旧绑定残留的历史 provider 值在此归一为 glm。
  provider: legacyZCodeProviderSchema,
  sessionId: nonEmptyStringSchema,
  // 绑定锚点需要支持空 task 的 -1，所以这里不能套 nonnegative。
  lastSyncedTurnIndex: z.number().int(),
  state: zcodeTaskSessionBindingStateSchema,
});

export const zcodeTaskIndexEntrySchema = z.object({
  workspaceHash: nonEmptyStringSchema,
  taskId: nonEmptyStringSchema,
});

export const zcodePinnedTasksFileSchema = z.object({
  version: z.literal("1"),
  tasks: z.array(zcodeTaskIndexEntrySchema),
});

const zcodePersistedFileSnapshotSchema = z.object({
  path: z.string(),
  beforeContent: z.string().nullable(),
  afterContent: z.string(),
  writeCount: z.number().int().positive(),
  contentRefs: z
    .array(
      z.object({
        field: z.enum(["beforeContent", "afterContent"]),
        refId: z.string(),
        hash: z.string(),
        fullBytes: z.number().int().nonnegative(),
        previewBytes: z.number().int().nonnegative(),
      }),
    )
    .optional(),
});

const zcodePersistedFileChangeSchema = z.object({
  turnIndex: z.number().int().nonnegative(),
  snapshots: z.array(zcodePersistedFileSnapshotSchema),
  fileState: z.enum(["applied", "reverted"]).optional(),
});

const zcodePersistedTurnCheckpointSchema = z.object({
  turnIndex: z.number().int().nonnegative(),
  baseFileCheckpointId: nonEmptyStringSchema,
  resultFileCheckpointId: nonEmptyStringSchema.optional(),
});

export const zcodeSessionFileSchema = z.object({
  meta: zcodeTaskMetaSchema,
  messages: z.array(zcodePersistedMessageSchema),
  fileChanges: z.array(zcodePersistedFileChangeSchema).optional(),
  turnCheckpoints: z.array(zcodePersistedTurnCheckpointSchema).optional(),
});

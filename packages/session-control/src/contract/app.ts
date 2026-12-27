import { z } from "zod";
import {
  atMessageSchema,
  executionIdSchema,
  withRequestIdentity,
  appProjectRefSchema,
  appScopeSchema,
  appSessionRefSchema,
  appWorkspaceRefSchema,
  identifierSchema,
  modelSchema,
  paginationShape,
  promptSchema,
  queryShape,
  requestIdSchema,
  titleSchema,
  withSessionTarget,
  type AccessGrant,
  type AccessPort,
  type AppScope,
  type AppSessionRef,
  type AppTrustedContext,
  type DeadlinePort,
  type MutationResult,
  type OpenSessionResult,
  type ResolvedTarget,
} from "#session-control/contract/common";
import {
  type AppWaitSessionsInput,
  type OperationObservationPort,
  type WaitSessionsResult,
} from "#session-control/contract/observation";
import {
  type CreateSessionResult,
  type ForkSessionResult,
  listSessionsResultSchema,
  sessionSummarySchema,
  type ReadSessionResult,
  type SendToSessionResult,
} from "#session-control/contract/results";

/** 查询已获授权的来源；来源范围由 Host 注入，不从模型参数建立连接。 */
export const appListProjectsInputSchema = z.strictObject({
  query: z.string().max(4096).optional(),
});
/** 项目引用取自 ListProjects。省略项目时按发现范围搜索，不默认限定为调用者的项目。 */
export const appListSessionsInputSchema = z.strictObject({
  project: appProjectRefSchema
    .optional()
    .describe("A project from ListProjects, replayed exactly as that result returned it."),
  archived: z.enum(["exclude", "include", "only"]).default("exclude"),
  ...queryShape,
});
/** 解析后已补齐 archived 的默认值，仍不注入默认项目。 */
export type AppResolvedListSessionsInput = z.output<typeof appListSessionsInputSchema>;
export const appReadSessionInputSchema = withSessionTarget(appSessionRefSchema, {
  view: z.enum(["summary", "messages"]),
  ...paginationShape,
});
/** 客户端类调用方新建会话时可选的权限模式（宿主权限菜单的三档，§17.12）。 */
export const appClientSessionModeSchema = z.enum(["build", "guarded", "yolo"]);
export type AppClientSessionMode = z.infer<typeof appClientSessionModeSchema>;
// `$<level>` 只由 App owner 解析（docs/plugins/extension-host.md §18.1 H10）。CLI 位置不支持，
// 所以只在 App 变体上覆盖说明，两种位置共用的 modelSchema 保持中性。
const appModelSchema = modelSchema.describe(
  "A model id from ListModels, either `modelId` or `providerId/modelId`. It must match exactly one configured model. Append `$<level>` to use one of that row's `reasoningLevels`; without the suffix the model's highest level is used. Omit the field to use the configured default.",
);
export const appCreateSessionInputSchema = withRequestIdentity(
  {
    project: appProjectRefSchema.describe(
      "A project from ListProjects, replayed exactly as that result returned it.",
    ),
    prompt: promptSchema,
    model: appModelSchema.optional(),
    requestId: requestIdSchema,
  },
  // mode 只给客户端（扩展，docs/plugins/extension-host.md §17.12）：只进端口，不进工具面；会话类带它由 App owner 拒绝。
  { mode: appClientSessionModeSchema.optional() },
);
export const appForkSessionInputSchema = withSessionTarget(appSessionRefSchema, {
  atMessage: atMessageSchema,
  requestId: requestIdSchema,
});
// model 只给客户端类调用方（扩展，§18.1 H10）：只进端口，不进工具面；会话类带它由 App owner 拒绝。
export const appSendToSessionInputSchema = withSessionTarget(
  appSessionRefSchema,
  { prompt: promptSchema, requestId: requestIdSchema },
  { model: appModelSchema.optional() },
);
export const appInterruptSessionInputSchema = withSessionTarget(appSessionRefSchema, {
  expectedExecutionId: executionIdSchema,
  requestId: requestIdSchema,
});
export const appRenameSessionInputSchema = withSessionTarget(appSessionRefSchema, {
  title: titleSchema,
  requestId: requestIdSchema,
});
/** 目标窗口由可信上下文绑定，不接受模型指定的窗口 ID。 */
export const appOpenSessionInputSchema = withSessionTarget(appSessionRefSchema, {});
export const appSetSessionArchivedInputSchema = withSessionTarget(appSessionRefSchema, {
  archived: z.boolean(),
  requestId: requestIdSchema,
});
export const appSetSessionPinnedInputSchema = withSessionTarget(appSessionRefSchema, {
  pinned: z.boolean(),
  requestId: requestIdSchema,
});
/** scopes 只列实际搜索成功的范围；不可用来源只作诊断，不是授权依据。 */
export const appSearchScopeSchema = z.strictObject({
  scopes: z.array(appScopeSchema),
  unavailableSources: z.array(
    z.strictObject({ sourceServerId: identifierSchema, reason: z.string() }),
  ),
});
export type AppSearchScope = z.infer<typeof appSearchScopeSchema>;
export const listProjectsResultSchema = z.strictObject({
  projects: z.array(z.strictObject({ project: appProjectRefSchema, title: z.string() })),
  searchScope: appSearchScopeSchema,
});
// App 列表必须解释真实搜索范围；CLI 继续使用原有列表 schema。
export const appListSessionsResultSchema = listSessionsResultSchema.extend({
  sessions: z.array(sessionSummarySchema.extend({ session: appSessionRefSchema })),
  searchScope: appSearchScopeSchema,
});
export type AppListSessionsResult = z.infer<typeof appListSessionsResultSchema>;
export type AppListProjectsInput = z.infer<typeof appListProjectsInputSchema>;
export type AppListSessionsInput = z.input<typeof appListSessionsInputSchema>;
export type AppCreateSessionInput = z.infer<typeof appCreateSessionInputSchema>;
// 下列业务端口类型只带解析后的完整引用；工具输入见对应 schema 的 .tool。
type Resolved<S extends z.ZodType> = ResolvedTarget<z.infer<S>, AppSessionRef>;
export type AppReadSessionInput = Resolved<typeof appReadSessionInputSchema>;
export type AppForkSessionInput = Resolved<typeof appForkSessionInputSchema>;
export type AppSendToSessionInput = Resolved<typeof appSendToSessionInputSchema>;
export type AppInterruptSessionInput = Resolved<typeof appInterruptSessionInputSchema>;
export type AppRenameSessionInput = Resolved<typeof appRenameSessionInputSchema>;
export type AppOpenSessionInput = Resolved<typeof appOpenSessionInputSchema>;
export type AppSetSessionArchivedInput = Resolved<typeof appSetSessionArchivedInputSchema>;
export type AppSetSessionPinnedInput = Resolved<typeof appSetSessionPinnedInputSchema>;
export type ListProjectsResult = z.infer<typeof listProjectsResultSchema>;

/** 列表使用发现授权；读取正文另行授权，不导航、不标已读。 */
export interface AppSessionQueryPort {
  /** 只在调用者绑定的 Host 中按会话 ID 解析产品会话；不跨来源搜索，找不到返回 undefined。 */
  resolveSession(ctx: AppTrustedContext, sessionId: string): Promise<AppSessionRef | undefined>;
  listSessions(
    ctx: AppTrustedContext,
    input: AppResolvedListSessionsInput,
    grants: readonly AccessGrant<AppScope>[],
  ): Promise<AppListSessionsResult>;
  readSession(
    ctx: AppTrustedContext,
    input: AppReadSessionInput,
    grant: AccessGrant<AppScope>,
  ): Promise<ReadSessionResult<AppSessionRef>>;
}
/** Host 校验目标与连接后派发；去重、输入准入和中断目标检查仍由执行 owner 裁决。 */
export interface AppSessionExecutionPort {
  createSession(
    ctx: AppTrustedContext,
    input: AppCreateSessionInput,
    grant: AccessGrant<AppScope>,
  ): Promise<CreateSessionResult<AppSessionRef>>;
  forkSession(
    ctx: AppTrustedContext,
    input: AppForkSessionInput,
    grant: AccessGrant<AppScope>,
  ): Promise<ForkSessionResult<AppSessionRef>>;
  sendToSession(
    ctx: AppTrustedContext,
    input: AppSendToSessionInput,
    grant: AccessGrant<AppScope>,
  ): Promise<SendToSessionResult<AppSessionRef>>;
  interruptSession(
    ctx: AppTrustedContext,
    input: AppInterruptSessionInput,
    grant: AccessGrant<AppScope>,
  ): Promise<MutationResult>;
  renameSession(
    ctx: AppTrustedContext,
    input: AppRenameSessionInput,
    grant: AccessGrant<AppScope>,
  ): Promise<MutationResult>;
}
/** 只列出已授权且可访问的项目，部分来源不可用时仍须报告搜索范围。 */
export interface AppProjectPort {
  listProjects(
    ctx: AppTrustedContext,
    input: AppListProjectsInput,
    grants: readonly AccessGrant<AppScope>[],
  ): Promise<ListProjectsResult>;
}
/** 修改 Host 组织态；归档不是停止执行的命令。 */
export interface AppOrganizationPort {
  setSessionArchived(
    ctx: AppTrustedContext,
    input: AppSetSessionArchivedInput,
    grant: AccessGrant<AppScope>,
  ): Promise<MutationResult>;
  setSessionPinned(
    ctx: AppTrustedContext,
    input: AppSetSessionPinnedInput,
    grant: AccessGrant<AppScope>,
  ): Promise<MutationResult>;
}
/** 由绑定的 UI 执行显式导航；没有该端口时只有 openSession 返回不可用。 */
export interface UiNavigationPort {
  openSession(
    ctx: AppTrustedContext,
    input: AppOpenSessionInput,
    grant: AccessGrant<AppScope>,
  ): Promise<OpenSessionResult>;
}
/** 由 Host 注入，目录、执行和导航分别使用原有 owner。 */
export interface AppSessionControlDependencies {
  access: AccessPort<AppSessionRef, AppScope>;
  sessions: AppSessionQueryPort;
  execution: AppSessionExecutionPort;
  observations: OperationObservationPort<AppSessionRef, AppScope>;
  projects: AppProjectPort;
  organization: AppOrganizationPort;
  navigation?: UiNavigationPort;
  deadlines: DeadlinePort;
}
/** App 用例入口，接收会话类或可信客户端上下文。普通目标接受完整引用或裸 ID。 */
export interface AppSessionControl {
  listProjects(ctx: AppTrustedContext, input: AppListProjectsInput): Promise<ListProjectsResult>;
  listSessions(ctx: AppTrustedContext, input: AppListSessionsInput): Promise<AppListSessionsResult>;
  readSession(
    ctx: AppTrustedContext,
    input: z.input<typeof appReadSessionInputSchema>,
  ): Promise<ReadSessionResult<AppSessionRef>>;
  createSession(
    ctx: AppTrustedContext,
    input: AppCreateSessionInput,
  ): Promise<CreateSessionResult<AppSessionRef>>;
  forkSession(
    ctx: AppTrustedContext,
    input: z.input<typeof appForkSessionInputSchema>,
  ): Promise<ForkSessionResult<AppSessionRef>>;
  sendToSession(
    ctx: AppTrustedContext,
    input: z.input<typeof appSendToSessionInputSchema>,
  ): Promise<SendToSessionResult<AppSessionRef>>;
  waitSessions(
    ctx: AppTrustedContext,
    input: AppWaitSessionsInput,
  ): Promise<WaitSessionsResult<AppSessionRef>>;
  interruptSession(
    ctx: AppTrustedContext,
    input: z.input<typeof appInterruptSessionInputSchema>,
  ): Promise<MutationResult>;
  renameSession(
    ctx: AppTrustedContext,
    input: z.input<typeof appRenameSessionInputSchema>,
  ): Promise<MutationResult>;
  openSession(
    ctx: AppTrustedContext,
    input: z.input<typeof appOpenSessionInputSchema>,
  ): Promise<OpenSessionResult>;
  setSessionArchived(
    ctx: AppTrustedContext,
    input: z.input<typeof appSetSessionArchivedInputSchema>,
  ): Promise<MutationResult>;
  setSessionPinned(
    ctx: AppTrustedContext,
    input: z.input<typeof appSetSessionPinnedInputSchema>,
  ): Promise<MutationResult>;
}

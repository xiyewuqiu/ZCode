import { z } from "zod";

// 命令与会话身份不能静默 trim，否则两个不同请求会被合并到同一个幂等键。
export const identifierSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) => value.trim() === value && !value.includes("\0"),
    "Identifier must be canonical",
  );
export const requestIdSchema = identifierSchema;
export const workspacePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) => /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/.test(value) && !value.includes("\0"),
    "Expected an absolute workspace path",
  );
export const cliScopeSchema = z.strictObject({
  kind: z.literal("cli"),
  workspacePath: workspacePathSchema,
  workspaceIdentity: identifierSchema.optional(),
});
export const appProjectRefSchema = z.strictObject({
  kind: z.literal("app"),
  projectId: identifierSchema,
  sourceServerId: identifierSchema.optional(),
});
export const appWorkspaceRefSchema = z.strictObject({
  kind: z.literal("app"),
  workspacePath: workspacePathSchema,
  workspaceIdentity: identifierSchema.optional(),
  sourceServerId: identifierSchema.optional(),
});
export const appScopeSchema = z.discriminatedUnion("scope", [
  z.strictObject({
    kind: z.literal("app"),
    scope: z.literal("host"),
    sourceServerId: identifierSchema.optional(),
  }),
  appProjectRefSchema.extend({ scope: z.literal("project") }),
  appWorkspaceRefSchema.extend({ scope: z.literal("workspace") }),
]);
export const cliSessionRefSchema = cliScopeSchema.extend({ sessionId: identifierSchema });
export const appSessionRefSchema = appWorkspaceRefSchema.extend({
  sessionId: identifierSchema,
  project: appProjectRefSchema.optional(),
});
export const sessionRefSchema = z.discriminatedUnion("kind", [
  cliSessionRefSchema,
  appSessionRefSchema,
]);
export type CliScope = z.infer<typeof cliScopeSchema>;
export type AppProjectRef = z.infer<typeof appProjectRefSchema>;
export type AppWorkspaceRef = z.infer<typeof appWorkspaceRefSchema>;
export type AppScope = z.infer<typeof appScopeSchema>;
export type CliSessionRef = z.infer<typeof cliSessionRefSchema>;
export type AppSessionRef = z.infer<typeof appSessionRefSchema>;
export type SessionRef = CliSessionRef | AppSessionRef;
export type Scope = CliScope | AppScope;

// 裸 ID 接受 sess_ 和 session_ 前缀，后缀不限于 UUID。按原值解析，不能改写前缀查另一个会话。
const SESSION_ID_PATTERN = /^(?:sess|session)_[A-Za-z0-9._-]+$/;
export const sessionIdSchema = identifierSchema.regex(
  SESSION_ID_PATTERN,
  "Session id must look like sess_… or the legacy session_… form",
);
const targetMessage = "Provide exactly one of session or sessionId";

/** 只在同一意图的结果不明时回放原 requestId；另造身份会重复提交。 */
export const retryOfSchema = identifierSchema.describe(
  "Only when retrying a request whose result was inconclusive: pass the requestId from that call's result. Leave it out otherwise, and never invent one.",
);

/** 写操作只在工具输入中将 requestId 换成可选的 retryOf。 */
function toolShape<T extends z.ZodRawShape>(shape: T) {
  if (!("requestId" in shape)) return shape;
  const { requestId: _requestId, ...rest } = shape as T & { requestId: unknown };
  return { ...rest, retryOf: retryOfSchema.optional() };
}

/** 创建操作的用例 schema 保留 requestId 和 portOnly 字段；.tool 只公开模型可填写的字段。 */
export function withRequestIdentity<
  T extends z.ZodRawShape,
  P extends z.ZodRawShape = Record<never, never>,
>(shape: T, portOnly?: P) {
  const port = z.strictObject({ ...shape, ...(portOnly as P) });
  const tool = z.strictObject(toolShape(shape));
  return Object.assign(port, { tool });
}
/**
 * 普通目标在用例入口接受完整 session 或 sessionId，且只能提供一个。
 * .tool 只接受裸 ID 和公开字段，防止模型拼造来源、工作区或客户端专属参数。
 */
export function withSessionTarget<
  R extends z.ZodType,
  T extends z.ZodRawShape,
  P extends z.ZodRawShape = Record<never, never>,
>(ref: R, shape: T, portOnly?: P) {
  const port = z
    .strictObject({
      session: ref.optional(),
      sessionId: sessionIdSchema.optional(),
      ...shape,
      ...(portOnly as P),
    })
    .refine(
      (value) => {
        const target = value as { session?: unknown; sessionId?: unknown };
        return (target.session === undefined) !== (target.sessionId === undefined);
      },
      { message: targetMessage },
    );
  const tool = z.strictObject({
    sessionId: sessionIdSchema.describe(
      "The target session id, for example sess_1a2b3c4d-… . Older sessions use session_… . Take it from a tool result or the user, never invent one.",
    ),
    ...toolShape(shape),
  });
  return Object.assign(port, { tool });
}

/** 解析后传给端口的输入：只含完整引用，不再带 sessionId。 */
export type ResolvedTarget<T, R> = Omit<T, "session" | "sessionId"> & { session: R };

export const actionSchema = z.enum([
  "listSessions",
  "readSession",
  "createSession",
  "forkSession",
  "sendToSession",
  "waitSessions",
  "interruptSession",
  "renameSession",
  "listProjects",
  "openSession",
  "setSessionArchived",
  "setSessionPinned",
]);
export type SessionControlAction = z.infer<typeof actionSchema>;

// 可信身份只能由启动装配或实际 RPC 连接构造，不能从工具 JSON 反序列化。
interface TrustedContextBase<S extends Scope> {
  callerId: string;
  allowedScopes: readonly S[];
  signal?: AbortSignal;
  uiTarget?: string;
  traceId?: string;
  turnId?: string;
  toolCallId?: string;
}
/**
 * 会话类调用方：模型的会话控制工具。根会话是调用者自己的会话，self_wait 按它检查。
 * `caller` 缺省即会话类：CLI 与既有构造方不写这个字段，行为不变（docs/plugins/extension-host.md §17.2）。
 */
export interface SessionCallerContext<
  R extends SessionRef,
  S extends Scope,
> extends TrustedContextBase<S> {
  caller?: "session";
  rootSession: R;
}
/**
 * 客户端类调用方：可信的非会话客户端（扩展经 Host 的 bindClient 构造）。它没有根会话，所以没有
 * self_wait；授权范围仍只来自可信装配。只存在于 App 上下文。
 */
export interface ClientCallerContext<S extends Scope> extends TrustedContextBase<S> {
  caller: "client";
  rootSession?: never;
}
/**
 * 客户端类只出现在 App 范围：S 里没有 App 范围时（CLI）为 never，CLI 端口收到的上下文类型仍只有会话类。
 * 用 Extract + 元组包裹，避免按 AppScope 的每个成员拆成多个客户端类型。
 */
type ClientCallerFor<S extends Scope> = [Extract<S, AppScope>] extends [never]
  ? never
  : ClientCallerContext<Extract<S, AppScope>>;
export type TrustedContext<R extends SessionRef = SessionRef, S extends Scope = Scope> =
  | SessionCallerContext<R, S>
  | ClientCallerFor<S>;
/** 独立 CLI 只接受有根会话的调用方。 */
export type CliTrustedContext = SessionCallerContext<CliSessionRef, CliScope> & {
  /**
   * 仅为 true 时列表、读取可跨工作区访问本机库。写入和观察仍受 allowedScopes 与 owner 约束。
   */
  readAnyLocalSession?: boolean;
};
interface AppContextFields {
  // Host 注入的只读发现范围；不能复用为正文、执行、组织或导航操作权限。
  discoveryScopes?: readonly AppScope[];
}
export type AppSessionTrustedContext = SessionCallerContext<AppSessionRef, AppScope> &
  AppContextFields;
export type AppClientTrustedContext = ClientCallerContext<AppScope> & AppContextFields;
export type AppTrustedContext = AppSessionTrustedContext | AppClientTrustedContext;

/** 单次授权的作用域与代际凭据，由对应 owner 复核；不代表 Host 授权和 CLI 准入是同一事务。 */
export interface AccessGrant<S extends Scope = Scope> {
  scope: S;
  fence: string;
}
/** scope 表示本次请求范围，已有会话的操作另附解析后的目标供 owner 核验。 */
export interface AccessRequest<R extends SessionRef, S extends Scope> {
  action: SessionControlAction;
  scope: S;
  session?: R;
}
/** 依据可信调用方和实际目标授权，返回与申请范围一致且具备非空 fence 的凭据。 */
export interface AccessPort<R extends SessionRef, S extends Scope> {
  authorize(context: TrustedContext<R, S>, request: AccessRequest<R, S>): Promise<AccessGrant<S>>;
}
/** 单次等待的截止信号。close 释放计时资源，不取消被观察的执行。 */
export interface Deadline {
  expired: Promise<void>;
  close(): void;
}
/** 由运行环境提供计时能力，核心不根据经过的时间推断操作状态。 */
export interface DeadlinePort {
  create(timeoutMs: number): Deadline;
}

export const sessionControlErrorCodeSchema = z.enum([
  "invalid_input",
  "invalid_output",
  "forbidden",
  "self_wait",
  "unavailable",
  "conflict",
  "cancelled",
  "observation_invalid",
]);
export type SessionControlErrorCode = z.infer<typeof sessionControlErrorCodeSchema>;
/** 用例边界错误；调用方按 code 分流，不依赖展示文案。 */
export class SessionControlError extends Error {
  readonly code: SessionControlErrorCode;
  constructor(code: SessionControlErrorCode, message: string) {
    super(message);
    this.name = "SessionControlError";
    this.code = code;
  }
}

export const paginationShape = {
  cursor: identifierSchema
    .optional()
    .describe(
      "The nextCursor from the previous page of this same call. Omit it for the first page.",
    ),
  limit: z.number().int().min(1).max(200).optional(),
};
export const queryShape = { query: z.string().max(4096).optional(), ...paginationShape };
export const promptSchema = z
  .string()
  .min(1)
  .max(1_000_000)
  .refine((value) => value.trim().length > 0, "Prompt must not be blank");
export const titleSchema = z.string().trim().min(1).max(1024);
export const modelSchema = identifierSchema.describe(
  "A model id from ListModels, either `modelId` or `providerId/modelId`. It must match exactly one configured model. Omit it to use the configured default.",
);
/** fork 的稳定边界（规格 0.14）：来源是 ReadSession(view=messages) 的 messages[].id，名字不同。 */
export const atMessageSchema = identifierSchema.describe(
  "A message id from ReadSession with view=messages — the `id` of the entry to fork at. Never invent one.",
);

/** 只使用目标报告的前台 executionId 进行条件中断，不以会话 ID 或 Host lease 代替。 */
export const executionIdSchema = identifierSchema.describe(
  "The executionId reported by ListSessions or WaitSessions for this session. If neither reports one the session is not executing, so there is nothing to interrupt.",
);

export const messageSchema = z.strictObject({
  id: identifierSchema,
  role: z.enum(["user", "assistant", "system", "tool"]),
  text: z.string(),
});
export const mutationResultSchema = z.strictObject({
  status: z.enum(["applied", "rejected", "unknown"]),
  requestId: identifierSchema.describe(
    "This request's identity. Pass it as `retryOf` only if you must retry this exact request.",
  ),
  reason: z.string().optional(),
});
export type MutationResult = z.infer<typeof mutationResultSchema>;
export const openSessionResultSchema = z.strictObject({
  status: z.enum(["opened", "unavailable"]),
  uiTarget: identifierSchema.optional(),
  reason: z.string().optional(),
});
export type OpenSessionResult = z.infer<typeof openSessionResultSchema>;

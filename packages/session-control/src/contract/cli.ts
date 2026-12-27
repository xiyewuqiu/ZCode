import { z } from "zod";
import {
  atMessageSchema,
  executionIdSchema,
  withRequestIdentity,
  cliScopeSchema,
  cliSessionRefSchema,
  identifierSchema,
  modelSchema,
  paginationShape,
  promptSchema,
  queryShape,
  requestIdSchema,
  titleSchema,
  withSessionTarget,
  workspacePathSchema,
  type AccessGrant,
  type AccessPort,
  type CliScope,
  type CliSessionRef,
  type CliTrustedContext,
  type DeadlinePort,
  type MutationResult,
  type ResolvedTarget,
} from "#session-control/contract/common";
import {
  type CliWaitSessionsInput,
  type OperationObservationPort,
  type WaitSessionsResult,
} from "#session-control/contract/observation";
import {
  type CreateSessionResult,
  type ForkSessionResult,
  type ListSessionsResult,
  type ReadSessionResult,
  type SendToSessionResult,
} from "#session-control/contract/results";

/** 列表范围取自可信上下文；模型只指定标题查询和分页。 */
export const cliListSessionsInputSchema = z.strictObject({ ...queryShape });
export const cliReadSessionInputSchema = withSessionTarget(cliSessionRefSchema, {
  view: z.enum(["summary", "messages"]),
  ...paginationShape,
});
/** 新根使用绑定工作区的目录，不接受调用方传入 cwd。 */
export const cliCreateSessionInputSchema = withRequestIdentity({
  prompt: promptSchema,
  model: modelSchema.optional(),
  requestId: requestIdSchema,
});
export const cliForkSessionInputSchema = withSessionTarget(cliSessionRefSchema, {
  atMessage: atMessageSchema,
  requestId: requestIdSchema,
});
export const cliSendToSessionInputSchema = withSessionTarget(cliSessionRefSchema, {
  prompt: promptSchema,
  requestId: requestIdSchema,
});
export const cliInterruptSessionInputSchema = withSessionTarget(cliSessionRefSchema, {
  expectedExecutionId: executionIdSchema,
  requestId: requestIdSchema,
});
export const cliRenameSessionInputSchema = withSessionTarget(cliSessionRefSchema, {
  title: titleSchema,
  requestId: requestIdSchema,
});
export type CliListSessionsInput = z.infer<typeof cliListSessionsInputSchema>;
export type CliCreateSessionInput = z.infer<typeof cliCreateSessionInputSchema>;
// 下列业务端口类型只带解析后的完整引用；工具输入见对应 schema 的 .tool。
export type CliReadSessionInput = ResolvedTarget<
  z.infer<typeof cliReadSessionInputSchema>,
  CliSessionRef
>;
export type CliForkSessionInput = ResolvedTarget<
  z.infer<typeof cliForkSessionInputSchema>,
  CliSessionRef
>;
export type CliSendToSessionInput = ResolvedTarget<
  z.infer<typeof cliSendToSessionInputSchema>,
  CliSessionRef
>;
export type CliInterruptSessionInput = ResolvedTarget<
  z.infer<typeof cliInterruptSessionInputSchema>,
  CliSessionRef
>;
export type CliRenameSessionInput = ResolvedTarget<
  z.infer<typeof cliRenameSessionInputSchema>,
  CliSessionRef
>;

/** 解析和读取不认领目标 runtime，也不赋予写权限。 */
export interface CliSessionQueryPort {
  /** 优先解析托管根，否则查本机会话库；找不到返回 undefined。 */
  resolveSession(ctx: CliTrustedContext, sessionId: string): Promise<CliSessionRef | undefined>;
  /** 仅 readAnyLocalSession 允许跨目录列出本机库的根会话，否则按绑定范围返回。 */
  listSessions(
    ctx: CliTrustedContext,
    input: CliListSessionsInput,
    grant: AccessGrant<CliScope>,
  ): Promise<ListSessionsResult<CliSessionRef>>;
  readSession(
    ctx: CliTrustedContext,
    input: CliReadSessionInput,
    grant: AccessGrant<CliScope>,
  ): Promise<ReadSessionResult<CliSessionRef>>;
}
/** 写请求交给已验证的独立 CLI owner 去重和准入，不另起进程恢复未知目标。 */
export interface CliSessionExecutionPort {
  createSession(
    ctx: CliTrustedContext,
    input: CliCreateSessionInput,
    grant: AccessGrant<CliScope>,
  ): Promise<CreateSessionResult<CliSessionRef>>;
  forkSession(
    ctx: CliTrustedContext,
    input: CliForkSessionInput,
    grant: AccessGrant<CliScope>,
  ): Promise<ForkSessionResult<CliSessionRef>>;
  sendToSession(
    ctx: CliTrustedContext,
    input: CliSendToSessionInput,
    grant: AccessGrant<CliScope>,
  ): Promise<SendToSessionResult<CliSessionRef>>;
  interruptSession(
    ctx: CliTrustedContext,
    input: CliInterruptSessionInput,
    grant: AccessGrant<CliScope>,
  ): Promise<MutationResult>;
  renameSession(
    ctx: CliTrustedContext,
    input: CliRenameSessionInput,
    grant: AccessGrant<CliScope>,
  ): Promise<MutationResult>;
}
/** 由独立 CLI 装配注入，观察与写入须指向同一会话 owner。 */
export interface CliSessionControlDependencies {
  access: AccessPort<CliSessionRef, CliScope>;
  sessions: CliSessionQueryPort;
  execution: CliSessionExecutionPort;
  observations: OperationObservationPort<CliSessionRef, CliScope>;
  deadlines: DeadlinePort;
}
/** 独立 CLI 用例入口。普通目标接受完整引用或裸 ID；工具层另行注入写入的 requestId。 */
export interface CliSessionControl {
  listSessions(
    ctx: CliTrustedContext,
    input: CliListSessionsInput,
  ): Promise<ListSessionsResult<CliSessionRef>>;
  readSession(
    ctx: CliTrustedContext,
    input: z.input<typeof cliReadSessionInputSchema>,
  ): Promise<ReadSessionResult<CliSessionRef>>;
  createSession(
    ctx: CliTrustedContext,
    input: CliCreateSessionInput,
  ): Promise<CreateSessionResult<CliSessionRef>>;
  forkSession(
    ctx: CliTrustedContext,
    input: z.input<typeof cliForkSessionInputSchema>,
  ): Promise<ForkSessionResult<CliSessionRef>>;
  sendToSession(
    ctx: CliTrustedContext,
    input: z.input<typeof cliSendToSessionInputSchema>,
  ): Promise<SendToSessionResult<CliSessionRef>>;
  waitSessions(
    ctx: CliTrustedContext,
    input: CliWaitSessionsInput,
  ): Promise<WaitSessionsResult<CliSessionRef>>;
  interruptSession(
    ctx: CliTrustedContext,
    input: z.input<typeof cliInterruptSessionInputSchema>,
  ): Promise<MutationResult>;
  renameSession(
    ctx: CliTrustedContext,
    input: z.input<typeof cliRenameSessionInputSchema>,
  ): Promise<MutationResult>;
}

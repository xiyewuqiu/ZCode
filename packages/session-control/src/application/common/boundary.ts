import { z } from "zod";
import {
  SessionControlError,
  type AccessGrant,
  type AccessPort,
  type AppTrustedContext,
  type CliTrustedContext,
  type Scope,
  type SessionControlAction,
  type SessionRef,
  type TrustedContext,
} from "#session-control/contract/common";
import {
  assertOutputScope,
  assertOutputSession,
  assertScope,
  sameScope,
} from "#session-control/domain/reference-scope";

export function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new SessionControlError("invalid_input", result.error.message);
  return result.data;
}
export function parseOutput<T>(schema: z.ZodType<T>, output: unknown): T {
  const result = schema.safeParse(output);
  if (!result.success) throw new SessionControlError("invalid_output", result.error.message);
  return result.data;
}
// 按对象身份区分调用方直接传入的完整引用与端口解析结果，不向跨层 DTO 增加标记。
const callerProvidedRefs = new WeakSet<object>();
const SESSION_ID_HINT =
  "If you only have the session id, pass it as sessionId instead of building a session reference.";

/** 只依据引用来源追加裸 ID 提示，不泄露目标在其他范围是否存在。 */
export function targetRejection(session: SessionRef | undefined, message: string): string {
  return session && callerProvidedRefs.has(session) ? `${message} ${SESSION_ID_HINT}` : message;
}

/** 将用例输入归一化为完整引用；ID 解析成功仍须经过授权和目标 owner 校验。 */
export async function resolveTarget<
  R extends SessionRef,
  T extends { session?: R; sessionId?: string },
>(
  ctx: { signal?: AbortSignal },
  input: T,
  resolve: (sessionId: string) => Promise<R | undefined>,
): Promise<Omit<T, "session" | "sessionId"> & { session: R }> {
  const { session, sessionId, ...rest } = input;
  if (session) {
    callerProvidedRefs.add(session);
    return { ...rest, session };
  }
  assertActive(ctx);
  const resolved = await resolve(sessionId!);
  assertActive(ctx);
  // 与完整引用在本范围内不存在时一致：不暴露目标是否存在于其他来源。
  if (!resolved) throw new SessionControlError("forbidden", "Target is outside the trusted scope");
  if (resolved.sessionId !== sessionId)
    throw new SessionControlError("invalid_output", "Owner resolved a different session");
  return { ...rest, session: resolved };
}
export function assertActive(ctx: { signal?: AbortSignal }): void {
  if (ctx.signal?.aborted)
    throw new SessionControlError("cancelled", "Call cancelled before owner admission");
}
// 修复原因（2026-12-29）：CLI 与 App 各自复制同一份创建、分叉、发送和读视图回执校验，统一到边界模块。
export function assertReadView(actual: "summary" | "messages", expected: "summary" | "messages"): void {
  if (actual !== expected)
    throw new SessionControlError("invalid_output", "Owner returned a different read view");
}
export function assertCreatedSessionResult(
  result: { session?: SessionRef; operation?: { session: SessionRef } },
  grant: AccessGrant,
  ctx: TrustedContext,
): void {
  if (result.session) assertOutputScope(result.session, grant.scope, ctx);
  if (result.operation && result.session)
    assertOutputSession(result.operation.session, result.session, ctx);
}
export function assertForkedSessionResult(
  result: { session?: SessionRef },
  input: { session: SessionRef },
  grant: AccessGrant,
  ctx: TrustedContext,
): void {
  if (result.session) {
    assertOutputScope(result.session, grant.scope, ctx);
    if (result.session.sessionId === input.session.sessionId)
      throw new SessionControlError("invalid_output", "Fork must create a new root session");
  }
}
export function assertSentSessionResult(
  result: { session: SessionRef; operation: { session: SessionRef } },
  input: { session: SessionRef },
  ctx: TrustedContext,
): void {
  assertOutputSession(result.session, input.session, ctx);
  assertOutputSession(result.operation.session, input.session, ctx);
}
export async function authorize<R extends SessionRef, S extends Scope>(
  access: AccessPort<R, S>,
  ctx: TrustedContext<R, S>,
  action: SessionControlAction,
  scope: S,
  session?: R,
): Promise<AccessGrant<S>> {
  assertActive(ctx);
  // 调用方所在的 facade 由判别字段决定：客户端类只存在于 App 上下文，它没有根会话；
  // 会话类看根会话的 kind（docs/plugins/extension-host.md §17.2）。
  const surface = ctx.caller === "client" ? "app" : ctx.rootSession.kind;
  // 修复原因：列表误用操作权限会漏掉其他项目。只对两种列表操作采用发现范围，owner 仍接收原 ctx。
  const discoveryScopes =
    surface === "app" && (action === "listProjects" || action === "listSessions")
      ? (ctx as AppTrustedContext).discoveryScopes
      : undefined;
  // 只读全库授权免除目标的工作区收窄，不绕过调用者身份和代际校验。
  const readsLocalStore =
    surface === "cli" &&
    (action === "listSessions" || action === "readSession") &&
    (ctx as CliTrustedContext).readAnyLocalSession === true &&
    scope.kind === "cli";
  if (!readsLocalStore) {
    try {
      assertScope(
        discoveryScopes ? { ...ctx, allowedScopes: discoveryScopes } : ctx,
        scope,
        session,
      );
    } catch (error) {
      if (error instanceof SessionControlError && error.code === "forbidden")
        throw new SessionControlError("forbidden", targetRejection(session, error.message));
      throw error;
    }
  }
  const grant = await access.authorize(ctx, { action, scope, ...(session ? { session } : {}) });
  assertActive(ctx);
  if (
    !grant ||
    typeof grant.fence !== "string" ||
    !grant.fence ||
    !grant.scope ||
    !sameScope(grant.scope, scope)
  )
    throw new SessionControlError("forbidden", "Access grant does not match the target scope");
  return grant;
}

import {
  appCreateSessionInputSchema,
  appForkSessionInputSchema,
  appInterruptSessionInputSchema,
  appListProjectsInputSchema,
  appListSessionsInputSchema,
  appListSessionsResultSchema,
  appOpenSessionInputSchema,
  appReadSessionInputSchema,
  appRenameSessionInputSchema,
  appSendToSessionInputSchema,
  appSetSessionArchivedInputSchema,
  appSetSessionPinnedInputSchema,
  listProjectsResultSchema,
  type AppSearchScope,
  type AppSessionControl,
  type AppSessionControlDependencies,
} from "#session-control/contract/app";
import { appWaitSessionsInputSchema } from "#session-control/contract/observation";
import {
  mutationResultSchema,
  openSessionResultSchema,
  SessionControlError,
  type AccessGrant,
  type AppScope,
  type AppSessionRef,
  type AppTrustedContext,
  type SessionControlAction,
} from "#session-control/contract/common";
import {
  createSessionResultSchema,
  forkSessionResultSchema,
  readSessionResultSchema,
  sendToSessionResultSchema,
  type CreateSessionResult,
  type ForkSessionResult,
  type ReadSessionResult,
  type SendToSessionResult,
} from "#session-control/contract/results";
import {
  assertOutputAuthorized,
  assertOutputSession,
  projectScope,
  scopeAllows,
  sessionScope,
} from "#session-control/domain/reference-scope";
import {
  assertActive,
  assertCreatedSessionResult,
  assertForkedSessionResult,
  assertReadView,
  assertSentSessionResult,
  authorize,
  parseInput,
  parseOutput,
  resolveTarget,
} from "#session-control/application/common/boundary";
import { waitForOperations } from "#session-control/application/common/wait";

export type {
  AppSessionControl,
  AppSessionControlDependencies,
} from "#session-control/contract/app";

function assertSearchScope(search: AppSearchScope, grants: readonly AccessGrant<AppScope>[]): void {
  // legacy 来源可能没有可授予的项目范围；不可用来源仅作诊断，不能据此放行范围或列表行。
  if (search.scopes.some((scope) => !grants.some((grant) => scopeAllows(grant.scope, scope))))
    throw new SessionControlError("invalid_output", "Owner returned an unauthorized search scope");
}

async function runListProjects(
  ports: AppSessionControlDependencies,
  ctx: AppTrustedContext,
  raw: unknown,
) {
  const input = parseInput(appListProjectsInputSchema, raw);
  assertActive(ctx);
  // 仅 workspace 范围不能用于发现项目。
  const scopes = (ctx.discoveryScopes ?? ctx.allowedScopes).filter(
    (scope) => scope.scope === "host" || scope.scope === "project",
  );
  const grants = await Promise.all(
    scopes.map((scope) => authorize(ports.access, ctx, "listProjects", scope)),
  );
  const result = parseOutput(
    listProjectsResultSchema,
    await ports.projects.listProjects(ctx, input, grants),
  );
  assertActive(ctx);
  assertSearchScope(result.searchScope, grants);
  for (const item of result.projects) {
    if (
      !result.searchScope.scopes.some((scope) => scopeAllows(scope, projectScope(item.project)))
    )
      throw new SessionControlError("invalid_output", "Owner returned an unauthorized project");
  }
  return result;
}

async function runListSessions(
  ports: AppSessionControlDependencies,
  ctx: AppTrustedContext,
  raw: unknown,
) {
  const input = parseInput(appListSessionsInputSchema, raw);
  assertActive(ctx);
  // 修复原因：默认补调用者项目会在标题匹配前漏掉其他项目；只按显式项目收窄发现范围。
  const scopes: readonly AppScope[] = input.project
    ? [projectScope(input.project)]
    : (ctx.discoveryScopes ?? ctx.allowedScopes);
  const grants = await Promise.all(
    scopes.map((scope) => authorize(ports.access, ctx, "listSessions", scope)),
  );
  const result = parseOutput(
    appListSessionsResultSchema,
    await ports.sessions.listSessions(ctx, input, grants),
  );
  assertActive(ctx);
  assertSearchScope(result.searchScope, grants);
  for (const item of result.sessions) {
    // 只在输出复验时使用实际成功搜索范围，不改写 owner 收到的操作权限。
    assertOutputAuthorized(item.session, { ...ctx, allowedScopes: result.searchScope.scopes });
    const classified = item.session.project;
    if (
      classified &&
      !result.searchScope.scopes.some((scope) => scopeAllows(scope, projectScope(classified)))
    )
      throw new SessionControlError(
        "invalid_output",
        "Unclassified workspace query returned a project session",
      );
  }
  return result;
}

/** 装配 App 用例；列表发现、会话操作与导航分别交给已授权的 Host 端口。 */
export function createAppSessionControl(ports: AppSessionControlDependencies): AppSessionControl {
  const accessSession = (
    ctx: AppTrustedContext,
    action: SessionControlAction,
    session: AppSessionRef,
  ) => authorize(ports.access, ctx, action, sessionScope(session) as AppScope, session);
  const target = <T extends { session?: AppSessionRef; sessionId?: string }>(
    ctx: AppTrustedContext,
    input: T,
  ) => resolveTarget(ctx, input, (sessionId) => ports.sessions.resolveSession(ctx, sessionId));
  return {
    async listProjects(ctx, raw) { return runListProjects(ports, ctx, raw); },
    async listSessions(ctx, raw) { return runListSessions(ports, ctx, raw); },
    async readSession(ctx, raw) {
      const input = await target(ctx, parseInput(appReadSessionInputSchema, raw));
      const grant = await accessSession(ctx, "readSession", input.session);
      const result = parseOutput(
        readSessionResultSchema,
        await ports.sessions.readSession(ctx, input, grant),
      );
      assertReadView(result.view, input.view);
      assertOutputSession(
        result.view === "summary" ? result.summary.session : result.session,
        input.session,
        ctx,
      );
      return result as ReadSessionResult<AppSessionRef>;
    },
    async createSession(ctx, raw) {
      const input = parseInput(appCreateSessionInputSchema, raw);
      const grant = await authorize(
        ports.access,
        ctx,
        "createSession",
        projectScope(input.project),
      );
      const result = parseOutput(
        createSessionResultSchema,
        await ports.execution.createSession(ctx, input, grant),
      );
      assertCreatedSessionResult(result, grant, ctx);
      return result as CreateSessionResult<AppSessionRef>;
    },
    async forkSession(ctx, raw) {
      const input = await target(ctx, parseInput(appForkSessionInputSchema, raw));
      const grant = await accessSession(ctx, "forkSession", input.session);
      const result = parseOutput(
        forkSessionResultSchema,
        await ports.execution.forkSession(ctx, input, grant),
      );
      assertForkedSessionResult(result, input, grant, ctx);
      return result as ForkSessionResult<AppSessionRef>;
    },
    async sendToSession(ctx, raw) {
      const input = await target(ctx, parseInput(appSendToSessionInputSchema, raw));
      const grant = await accessSession(ctx, "sendToSession", input.session);
      const result = parseOutput(
        sendToSessionResultSchema,
        await ports.execution.sendToSession(ctx, input, grant),
      );
      assertSentSessionResult(result, input, ctx);
      return result as SendToSessionResult<AppSessionRef>;
    },
    async waitSessions(ctx, raw) {
      const parsed = parseInput(appWaitSessionsInputSchema, raw);
      const operations = await Promise.all(
        parsed.operations.map(async (operation) => {
          const resolved = await target(ctx, operation);
          return { ...resolved, sessionId: resolved.session.sessionId };
        }),
      );
      return waitForOperations<AppSessionRef, AppScope>(ctx, { ...parsed, operations }, ports);
    },
    async interruptSession(ctx, raw) {
      const input = await target(ctx, parseInput(appInterruptSessionInputSchema, raw));
      const grant = await accessSession(ctx, "interruptSession", input.session);
      return parseOutput(
        mutationResultSchema,
        await ports.execution.interruptSession(ctx, input, grant),
      );
    },
    async renameSession(ctx, raw) {
      const input = await target(ctx, parseInput(appRenameSessionInputSchema, raw));
      const grant = await accessSession(ctx, "renameSession", input.session);
      return parseOutput(
        mutationResultSchema,
        await ports.execution.renameSession(ctx, input, grant),
      );
    },
    async openSession(ctx, raw) {
      const parsed = await target(ctx, parseInput(appOpenSessionInputSchema, raw));
      // 导航只使用可信上下文绑定的窗口，模型输入不提供 uiTarget。
      const input = { ...parsed, ...(ctx.uiTarget ? { uiTarget: ctx.uiTarget } : {}) };
      const grant = await accessSession(ctx, "openSession", input.session);
      if (!ports.navigation) return { status: "unavailable", reason: "navigation_unavailable" };
      return parseOutput(
        openSessionResultSchema,
        await ports.navigation.openSession(ctx, input, grant),
      );
    },
    async setSessionArchived(ctx, raw) {
      const input = await target(ctx, parseInput(appSetSessionArchivedInputSchema, raw));
      const grant = await accessSession(ctx, "setSessionArchived", input.session);
      return parseOutput(
        mutationResultSchema,
        await ports.organization.setSessionArchived(ctx, input, grant),
      );
    },
    async setSessionPinned(ctx, raw) {
      const input = await target(ctx, parseInput(appSetSessionPinnedInputSchema, raw));
      const grant = await accessSession(ctx, "setSessionPinned", input.session);
      return parseOutput(
        mutationResultSchema,
        await ports.organization.setSessionPinned(ctx, input, grant),
      );
    },
  };
}

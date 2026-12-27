import {
  buildServerRemoteWorkspaceIdentity,
  createUuid,
  isReadonlyAgentSessionKind,
  parseRemoteWorkspaceIdentity,
  sameWorkspaceRoutePath,
  workspaceRoutePathKey,
  zcodeSessionInfoSchema,
  type ServerRemoteInfo,
} from "@zcode/shared";
import { ensureAgentV4ConnectionHandshake } from "@zcode/ui";
import {
  bindRemoteWorkspaceIdentity,
  getRemoteWorkspaceSession,
  registerBaseWorkspaceServices,
  registerRemoteWorkspaceSession,
  resolveRegisteredWorkspaceServices,
  unregisterRemoteWorkspaceSession,
  useRemoteWorkspaceSessionStore,
} from "@zcode/ui/remote-workspace-session-store";
import type {
  WebAttachment,
  WebAttachmentSource,
  WebServices,
  WebSessionLink,
  WebTarget,
} from "#src/platform/contract.js";
import { sessionAgent, sessionServices } from "#src/platform/webAttachmentSession.js";

export class WebTargetChangedError extends Error {}

function isExactNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

/**
 * Schema 字符串字段会 trim；定向挂接不能拿归一化后的值当作 Source 原值。
 * 这里只核对会参与目标选择/身份隔离的字段，形状仍交给现有 schema。
 */
export function hasExactServerRemoteInfoValues(payload: unknown): boolean {
  const info = asRecord(payload);
  if (!info || !isExactNonEmptyString(info.serverId)) return false;
  const identity = info.identity;
  if (identity !== undefined) {
    const identityRecord = asRecord(identity);
    if (!identityRecord || !isExactNonEmptyString(identityRecord.osUser) ||
        !isExactNonEmptyString(identityRecord.hostname)) return false;
  }
  const workspaces = info.workspaces;
  if (!Array.isArray(workspaces)) return false;
  for (const item of workspaces) {
    const workspace = asRecord(item);
    if (!workspace || !isExactNonEmptyString(workspace.path)) return false;
    if (workspace.workspaceIdentity !== undefined &&
        !isExactNonEmptyString(workspace.workspaceIdentity)) return false;
  }
  return true;
}

function exactWorkspaceIdentity(value: string | undefined): string | undefined {
  // 修复原因（2026-12-27）：route 绑定不能把带首尾空白的 identity trim 后继续路由到另一项目。
  if (value !== undefined && (!value || value.trim() !== value)) {
    throw new WebTargetChangedError("remote.error.bindSessionMissing");
  }
  return value;
}

/** 重连可以换物理 socket，但不能用另一台设备或另一条工作区线路接管当前页面。 */
export function webTarget(info: ServerRemoteInfo, previous?: WebTarget, link?: WebSessionLink): WebTarget {
  const namespace = JSON.stringify([
    "web",
    info.serverId,
    info.identity?.hostname,
    info.identity?.osUser,
  ]);
  const virtualProjects = info.capabilities.virtualProjects === true;
  for (const { workspaceIdentity } of info.workspaces) exactWorkspaceIdentity(workspaceIdentity);
  // 生产 Source 默认只返回目录。只校验首项后丢弃身份会让 V4 走 __base__，
  // 既拆开同一会话的写归属，又在重连时丢掉可续传的 layer。候选必须在 WS 上逐项核实。
  const sourceDirectories = virtualProjects && info.workspaces.every((item) => !item.workspaceIdentity);
  const workspaces = info.workspaces.map(({ path, workspaceIdentity }) => ({
    path,
    workspaceIdentity: sourceDirectories
      ? buildServerRemoteWorkspaceIdentity({ serverId: info.serverId, workspacePath: path })
      : exactWorkspaceIdentity(workspaceIdentity),
  }));
  // 路由判等会折叠尾斜线和 Windows 分隔符，清单也必须按同一规则排歧；不改写 cwd。
  const keys = new Set(
    workspaces.map(({ path, workspaceIdentity }) => workspaceIdentity || workspaceRoutePathKey(path)),
  );
  if (keys.size !== workspaces.length) {
    throw new WebTargetChangedError("fault.connection.ambiguousWorkspace");
  }
  // 只排序比较用的描述，保留首次响应中的首选工作区和逻辑 endpoint。
  const key = JSON.stringify([
    namespace,
    info.authRequired,
    virtualProjects,
    ...(link ? [link.sessionId, link.workspace, link.readOnly] : []),
    workspaces.map(({ path, workspaceIdentity }) => JSON.stringify([workspaceIdentity, path])).toSorted(),
  ]);
  if (previous) {
    if (previous.key !== key) throw new WebTargetChangedError();
    return previous;
  }
  const routes: WebTarget["routes"] = workspaces.map(({ path, workspaceIdentity }) => {
    if (!workspaceIdentity) return { path };
    const project = parseRemoteWorkspaceIdentity(workspaceIdentity);
    if (!project) throw new WebTargetChangedError();
    // 核对的是项目所属的 Source，不能把工作树的真实 cwd 改写成项目根。
    if (project.kind === "server") {
      const expected = buildServerRemoteWorkspaceIdentity({
        serverId: info.serverId,
        workspacePath: project.workspacePath,
      });
      if (workspaceIdentity !== expected) throw new WebTargetChangedError();
    }
    // 页面内的逻辑 endpoint，不是 Host 的可信 connectionId。重连复用它以便共享层按水位恢复。
    return { path, workspaceIdentity, remoteSessionId: createUuid() };
  });
  const target = { namespace, routes, key, serverId: info.serverId, virtualProjects };
  if (!link) return target;
  // 修复原因（2026-12-27）：定向链接不能借首项或同路径另一身份打开会话。
  const matches = link.workspace === undefined ? routes : routes.filter(
    (route) => (route.workspaceIdentity || route.path) === link.workspace,
  );
  const route = matches[0];
  if (matches.length !== 1 || !route) throw new WebTargetChangedError("remote.error.bindSessionMissing");
  return { ...target, session: { ...link, route } };
}

type Agent = WebServices["zcodeAgentService"];
type Workspace = Parameters<Agent["onDynamicConversationFrame"]>[0];

type WebClientKind = "web" | "mobileRemote" | "mobileApp";

/** 每代只创建一个代理：共享握手、订阅和命令必须看到相同的对象，绝不把旧闭包改指新 socket。 */
function webAgent(
  source: WebAttachmentSource,
  target: WebTarget,
  signal: AbortSignal,
  clientKind: WebClientKind,
  previousId?: string,
  previousNamespace?: string,
): Agent {
  const agent = source.services.zcodeAgentService;
  // 索引 transport、侧栏审批和显式重启可能只带 identity。只补本连接固定的端点，
  // 不读取活动 tab。退订也用这个映射，即使该 identity 已经换绑到另一代理。
  function boundRoute<T extends Workspace>(request: T): T | undefined {
    if (!request.workspacePath.trim()) return undefined;
    const identity = request.workspaceIdentity;
    if (identity !== undefined && (!identity || identity.trim() !== identity)) return undefined;
    const selected = target.session;
    if (selected && (
      selected.route.path !== request.workspacePath ||
      selected.route.workspaceIdentity !== identity ||
      selected.route.remoteSessionId !== request.remoteSessionId ||
      ("sessionId" in request && request.sessionId !== selected.sessionId)
    )) return undefined;
    if (!identity) {
      if (request.remoteSessionId !== undefined) return undefined;
      // 仅声明为远端的目录不能裸传；本地目录选择器仍可打开未列入 server-info 的新目录。
      const declared = target.routes.filter(({ path }) =>
        sameWorkspaceRoutePath(path, request.workspacePath),
      );
      if (declared.length && declared.every((item) => item.workspaceIdentity)) return undefined;
      return { ...request };
    }
    const binding = target.routes.find((item) => item.workspaceIdentity === identity);
    if (
      !binding?.remoteSessionId ||
      // 修复原因（2026-12-27）：定向页已在上方逐字核验；工作台索引仍可按本代 identity 补齐端点。
      !sameWorkspaceRoutePath(binding.path, request.workspacePath) ||
      (request.remoteSessionId !== undefined && request.remoteSessionId !== binding.remoteSessionId)
    ) {
      return undefined;
    }
    return { ...request, workspaceIdentity: identity, remoteSessionId: binding.remoteSessionId };
  }

  function isCurrent(bound: Workspace): boolean {
    if (signal.aborted) return false;
    const identity = bound.workspaceIdentity;
    const registry = useRemoteWorkspaceSessionStore.getState();
    if (identity && registry.sessionIdByWorkspaceIdentity[identity] !== bound.remoteSessionId) {
      return false;
    }
    return resolveRegisteredWorkspaceServices(bound)?.zcodeAgentService === proxy;
  }

  function route<T extends Workspace>(request: T): T {
    const bound = boundRoute(request);
    if (!bound || !isCurrent(bound)) throw new Error("fault.connection.staleWorkspace");
    return bound;
  }

  // 同目录换源可能早于 SDK 断线。普通 staleWorkspace 无法区分未发出和回执越代，
  // 后者绝不能当作失败重试。SDK 已经给出拒写或投递结果时原样上抛，不二次分类。
  async function write<T extends Workspace, R>(
    request: T,
    send: (bound: T) => Promise<R>,
    capture: (bound: T) => ReturnType<WebAttachmentSource["captureStaleWriteError"]> =
      () => source.captureStaleWriteError(),
  ): Promise<R> {
    const bound = boundRoute(request);
    // 创建命令的预留 ID 可能被调用方修改，只在发送前提取一次原身份。
    const stale = capture(bound ?? request);
    if (!bound || !isCurrent(bound)) throw stale("not-started");
    const result = await send(bound);
    if (!isCurrent(bound)) throw stale("unknown");
    return result;
  }

  // 读取和 gap 修复只消费当前代理的结果，不改变共享 transport 持有的水位。
  async function invoke<T extends Workspace, R>(
    request: T,
    send: (bound: T) => Promise<R>,
  ): Promise<R> {
    const bound = route(request);
    const result = await send(bound);
    if (!isCurrent(bound)) throw new Error("fault.connection.staleWorkspace");
    return result;
  }

  // 换绑后共享 transport 仍需用迟到 ACK 回收旧订阅。只认本代固定线路和原代理，
  // 不能再查当前注册表，否则旧连接仍存活时退订会被错误拦截。
  async function release<T extends Workspace>(request: T, send: (bound: T) => Promise<void>) {
    // SDK 已撤销该物理代的全部监听，Host 在关连接时回收订阅，不向新连接补发退订。
    if (signal.aborted) return;
    const bound = boundRoute(request);
    if (!bound) throw new Error("fault.connection.staleWorkspace");
    return send(bound);
  }

  // React 保留树的 effect 可能晚于 disconnect。旧监听注册不能同步抛错或借到新代理；
  // 在创建事件时就固定路由，实际监听与每次下行还要确认它仍归本代。
  function watch<P extends Workspace, E>(
    subscribe: (params: P) => (listener: (event: E) => void) => { dispose(): void },
  ) {
    return (params: P) => {
      const bound = boundRoute(params);
      return (listener: (event: E) => void) => {
        if (!bound || !isCurrent(bound)) return { dispose() {} };
        return subscribe.call(agent, bound)((event) => {
          if (isCurrent(bound)) listener(event);
        });
      };
    };
  }

  const reconcile = agent.reconcileSessionsIndexV4;
  const methods = {
    async helloConversationV4() {
      signal.throwIfAborted();
      const hello = await agent.helloConversationV4();
      signal.throwIfAborted();
      // 共享握手按 hello 选择 clientKind。等它返回后才查模式，错误的端口已经收到 desktop 声明。
      if (
        !hello.connectionId.trim() ||
        hello.connectionId === previousId ||
        hello.clientMode !== "web-remote-replayable" ||
        hello.deliveryProfile !== "replayable"
      ) {
        throw new Error("fault.connection.expectedReplayable");
      }
      if (previousNamespace && previousNamespace !== clientNamespace(target, hello.auth.userId)) {
        throw new WebTargetChangedError();
      }
      return hello;
    },
    async initializeConversationV4(hello) {
      signal.throwIfAborted();
      // 共享握手仍独占 clientId、能力协商和去重；移动标记只描述展示面，不授予 Host 权限。
      await agent.initializeConversationV4({ ...hello, clientKind });
      signal.throwIfAborted();
    },
    // RPC 代理会为任意方法名生成函数，不能让可选的桌面能力探测误报为可用。
    getSessionAccess: undefined,
    takeoverSessionOwnership: undefined,
    // 初始化和旧快照读取也要固定本代线路；这里只转发已有调用，不另起一次启动或快照请求。
    prepareStorage: (params) => invoke(params, (bound) => agent.prepareStorage(bound)),
    getStorageStartupState: (params) => invoke(params, (bound) => agent.getStorageStartupState(bound)),
    initialize: (params) => invoke(params, (bound) => agent.initialize(bound)),
    getWorkspaceRuntimeIdentity: (params) =>
      invoke(params, (bound) => agent.getWorkspaceRuntimeIdentity(bound)),
    listSessions: (params) => invoke(params, (bound) => agent.listSessions(bound)),
    readSession: (params) => invoke(params, (bound) => agent.readSession(bound)),
    readSessionMessages: (params) => invoke(params, (bound) => agent.readSessionMessages(bound)),
    readSessionEvents: (params) => invoke(params, (bound) => agent.readSessionEvents(bound)),
    getSessionLifecycle: (params) => invoke(params, (bound) => agent.getSessionLifecycle(bound)),
    // 三类订阅都只在发出前校验当前代理；ACK 必须交给共享 transport 判断激活或回收。
    subscribeConversationV4: async (params) => agent.subscribeConversationV4(route(params)),
    resyncConversationV4: (params) => invoke(params, (bound) => agent.resyncConversationV4(bound)),
    unsubscribeConversationV4: (params) =>
      release(params, (bound) => agent.unsubscribeConversationV4(bound)),
    queryConversationCommandsV4: (params) =>
      invoke(params, (bound) => agent.queryConversationCommandsV4(bound)),
    sendConversationCommandV4: (params) =>
      write(
        params,
        (bound) => agent.sendConversationCommandV4(bound),
        (bound) => source.captureStaleWriteError(bound),
      ),
    // 直连会话操作也走已绑定的 SDK 服务；主链仍只有 sendConversationCommandV4 一次提交。
    createSession: (params) => write(params, (bound) => agent.createSession(bound)),
    resumeSession: (params) => write(params, (bound) => agent.resumeSession(bound)),
    closeSession: (params) => write(params, (bound) => agent.closeSession(bound)),
    sendPrompt: (params) => write(params, (bound) => agent.sendPrompt(bound)),
    compactSession: (params) => write(params, (bound) => agent.compactSession(bound)),
    goalSession: (params) => write(params, (bound) => agent.goalSession(bound)),
    setModel: (params) => write(params, (bound) => agent.setModel(bound)),
    setThoughtLevel: (params) => write(params, (bound) => agent.setThoughtLevel(bound)),
    setMode: (params) => write(params, (bound) => agent.setMode(bound)),
    ensureSessionReady: (params) => write(params, (bound) => agent.ensureSessionReady(bound)),
    stopSessionRuntime: (params) => write(params, (bound) => agent.stopSessionRuntime(bound)),
    restartSessionRuntime: (params) => write(params, (bound) => agent.restartSessionRuntime(bound)),
    conversationRowsRangeV4: (params) =>
      invoke(params, (bound) => agent.conversationRowsRangeV4(bound)),
    conversationPlansV4: (params) => invoke(params, (bound) => agent.conversationPlansV4(bound)),
    conversationWorkflowRunEventsV4: (params) =>
      invoke(params, (bound) => agent.conversationWorkflowRunEventsV4(bound)),
    conversationWorkflowRunsV4: (params) =>
      invoke(params, (bound) => agent.conversationWorkflowRunsV4(bound)),
    conversationWorkflowRunArtifactsV4: (params) =>
      invoke(params, (bound) => agent.conversationWorkflowRunArtifactsV4(bound)),
    conversationWorkflowRunArtifactDataV4: (params) =>
      invoke(params, (bound) => agent.conversationWorkflowRunArtifactDataV4(bound)),
    conversationWorkflowRunArtifactReadV4: (params) =>
      invoke(params, (bound) => agent.conversationWorkflowRunArtifactReadV4(bound)),
    conversationWorkflowRunWorkspaceV4: (params) =>
      invoke(params, (bound) => agent.conversationWorkflowRunWorkspaceV4(bound)),
    conversationWorkflowRunNodeResultV4: (params) =>
      invoke(params, (bound) => agent.conversationWorkflowRunNodeResultV4(bound)),
    conversationFileChangesV4: (params) =>
      invoke(params, (bound) => agent.conversationFileChangesV4(bound)),
    conversationFileRewindPreviewV4: (params) =>
      invoke(params, (bound) => agent.conversationFileRewindPreviewV4(bound)),
    backgroundBashOutputV4: (params) =>
      invoke(params, (bound) => agent.backgroundBashOutputV4(bound)),
    attachmentBeginV4: (params) => write(params, (bound) => agent.attachmentBeginV4(bound)),
    attachmentChunkV4: (params) => write(params, (bound) => agent.attachmentChunkV4(bound)),
    attachmentCommitV4: (params) => write(params, (bound) => agent.attachmentCommitV4(bound)),
    attachmentAbortV4: (params) => write(params, (bound) => agent.attachmentAbortV4(bound)),
    attachmentPreviewSourceV4: (params) =>
      invoke(params, (bound) => agent.attachmentPreviewSourceV4(bound)),
    attachmentReadV4: (params) => invoke(params, (bound) => agent.attachmentReadV4(bound)),
    conversationAttachmentReadV4: (params) =>
      invoke(params, (bound) => agent.conversationAttachmentReadV4(bound)),
    conversationAttachmentStatV4: (params) =>
      invoke(params, (bound) => agent.conversationAttachmentStatV4(bound)),
    conversationInputPredictionV4: (params) =>
      invoke(params, (bound) => agent.conversationInputPredictionV4(bound)),
    // 可选索引补查也要经过本代路由，否则换绑后旧结果仍能回填侧栏。
    reconcileSessionsIndexV4: reconcile
      ? (params) => invoke(params, (bound) => reconcile.call(agent, bound))
      : undefined,
    subscribeSessionsIndexV4: async (params) => agent.subscribeSessionsIndexV4(route(params)),
    resyncSessionsIndexV4: (params) =>
      invoke(params, (bound) => agent.resyncSessionsIndexV4(bound)),
    unsubscribeSessionsIndexV4: (params) =>
      release(params, (bound) => agent.unsubscribeSessionsIndexV4(bound)),
    subscribeWorkspaceConfigV4: async (params) => agent.subscribeWorkspaceConfigV4(route(params)),
    resyncWorkspaceConfigV4: (params) =>
      invoke(params, (bound) => agent.resyncWorkspaceConfigV4(bound)),
    unsubscribeWorkspaceConfigV4: (params) =>
      release(params, (bound) => agent.unsubscribeWorkspaceConfigV4(bound)),
    onDynamicStorageStartupState: watch(agent.onDynamicStorageStartupState),
    onDynamicSessionEvent: watch(agent.onDynamicSessionEvent),
    onDynamicSessionsIndexFrame: watch(agent.onDynamicSessionsIndexFrame),
    onDynamicConversationFrame: watch(agent.onDynamicConversationFrame),
    onDynamicSessionLifecycle: watch(agent.onDynamicSessionLifecycle),
    onDynamicConversationTelemetryFact: watch(agent.onDynamicConversationTelemetryFact),
    onDynamicWorkspaceConfigFrame: watch(agent.onDynamicWorkspaceConfigFrame),
    onDynamicPluginStartupDegraded: watch(agent.onDynamicPluginStartupDegraded),
    onDynamicContextCompositionChanged: agent.onDynamicContextCompositionChanged
      ? watch(agent.onDynamicContextCompositionChanged)
      : undefined,
    onDynamicModelRequestMetrics: agent.onDynamicModelRequestMetrics
      ? watch(agent.onDynamicModelRequestMetrics)
      : undefined,
    // 桌面 CUA 授权观察不能随历史重放；会话审批只从共享 V4 的当前投影进入。
    onDynamicCuaPermissionObservation: () => () => ({ dispose() {} }),
  } satisfies Partial<Agent>;
  const proxy: Agent = target.session
    ? sessionAgent(methods, target.session, agent, () => {
        const { path, workspaceIdentity, remoteSessionId } = target.session!.route;
        return isCurrent({ workspacePath: path, workspaceIdentity, remoteSessionId });
      }, source.onReadOnly)
    : new Proxy(agent, {
        get(source, key) {
          return Reflect.get(Object.hasOwn(methods, key) ? methods : source, key);
        },
      });
  return proxy;
}

function clientNamespace(target: WebTarget, userId?: string): string {
  // 无账号的独立版沿用原草稿桶；带认证主体时，同一服务器的不同账号也不能共享草稿。
  return userId === undefined ? target.namespace : JSON.stringify([target.namespace, userId]);
}

export async function prepareWebAttachment(
  target: WebTarget,
  source: WebAttachmentSource,
  signal: AbortSignal,
  clientKind: WebClientKind,
  generation: number,
  previous?: WebAttachment,
): Promise<WebAttachment> {
  const { services } = source;
  const agent = webAgent(
    source,
    target,
    signal,
    clientKind,
    previous?.connectionId,
    previous?.clientNamespace,
  );
  const hello = await ensureAgentV4ConnectionHandshake(agent);
  signal.throwIfAborted();
  if (target.virtualProjects) {
    // HTTP 与 WS 之间可能换机；首目录通过不能替其他项目作证。身份核实用项目根，
    // 注册和命令沿用实际 worktree 目录，不从路径另找连接或替换 cwd。
    for (const { path, workspaceIdentity } of target.routes) {
      const project = workspaceIdentity ? parseRemoteWorkspaceIdentity(workspaceIdentity) : null;
      if (workspaceIdentity && project?.kind !== "server") throw new WebTargetChangedError();
      const workspacePath = project?.workspacePath ?? path;
      const resolved = await services.sourceServerWorkspaceService.resolveWorkspace({ workspacePath });
      signal.throwIfAborted();
      const expected = workspaceIdentity ?? buildServerRemoteWorkspaceIdentity({
        serverId: target.serverId,
        workspacePath,
      });
      if (resolved.canonicalWorkspaceKey !== expected) throw new WebTargetChangedError();
    }
  }
  const session = target.session;
  if (session) {
    // 仅按 ID 读持久归属，不用 resumeSession 激活任务，也不将未注册的候选代理提前交给 UI。
    const { path, workspaceIdentity, remoteSessionId } = session.route;
    const rows = await services.zcodeAgentService.listSessions({
      workspacePath: path, workspaceIdentity, remoteSessionId, runtimePolicy: "existing-only", sessionIds: [session.sessionId],
    });
    signal.throwIfAborted();
    const row = rows[0];
    const key = workspaceIdentity?.trim() || path;
    if (rows.length !== 1 || !row || !zcodeSessionInfoSchema.safeParse(row).success ||
        row.sessionId !== session.sessionId || row.workspace.workspacePath !== path ||
        row.workspace.workspaceKey !== key ||
        row.workspace.workspaceIdentity !== workspaceIdentity ||
        row.workspace.remoteSessionId !== remoteSessionId) {
      throw new WebTargetChangedError("remote.error.bindSessionMissing");
    }
    if (isReadonlyAgentSessionKind(row.sessionKind) && !session.readOnly) {
      // 修复原因（2026-12-27）：interactive 只是入口请求，readonly child 仍须在服务代理层收窄；
      // 直接改当前代绑定对象，让 sessionAgent 与 SessionPane 同时看到最终权限，不创建第二份权限状态。
      session.readOnly = true;
    }
  }
  return {
    target,
    services: session ? sessionServices(services, agent, session, signal) : { ...services, zcodeAgentService: agent },
    signal,
    generation,
    connectionId: hello.connectionId,
    clientNamespace: clientNamespace(target, hello.auth.userId),
  };
}

export function bindWebAttachment({ target, services, signal }: WebAttachment): void {
  signal.throwIfAborted();
  const routes = target.session ? [target.session.route] : target.routes;
  // 先安装整代撤销器：注册表会同步通知消费者，中途断线或注册异常也要收回已经发布的部分。
  signal.addEventListener(
    "abort",
    () => {
      for (const { remoteSessionId } of routes) {
        if (remoteSessionId && getRemoteWorkspaceSession(remoteSessionId)?.services === services) {
          unregisterRemoteWorkspaceSession(remoteSessionId);
        }
      }
      // 注册表没有 base 的注销方法；按引用比较后清空，迟到清理不能注销后继。
      useRemoteWorkspaceSessionStore.setState((state) =>
        state.baseServices === services ? { baseServices: null } : state,
      );
    },
    { once: true },
  );

  registerBaseWorkspaceServices(services);
  for (const { path, workspaceIdentity, remoteSessionId } of routes) {
    if (!workspaceIdentity || !remoteSessionId) continue;
    signal.throwIfAborted();
    registerRemoteWorkspaceSession({
      sessionId: remoteSessionId,
      // 让共享 resolver 同时核对 Source 和项目身份；逻辑 endpoint 不是设备凭据。
      ...(parseRemoteWorkspaceIdentity(workspaceIdentity)?.kind === "server"
        ? { sourceServerId: target.serverId }
        : {}),
      workspacePath: path,
      workspaceIdentity,
      services,
    });
    signal.throwIfAborted();
    bindRemoteWorkspaceIdentity(workspaceIdentity, remoteSessionId);
  }
}

import {
  buildServerRemoteWorkspaceIdentity,
  createUuid,
  parseRemoteWorkspaceIdentity,
  sameWorkspaceRoutePath,
  workspaceRoutePathKey,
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
  WebTarget,
} from "#src/platform/contract.js";

export class WebTargetChangedError extends Error {}

/** 重连可以换物理 socket，但不能用另一台设备或另一条工作区线路接管当前页面。 */
export function webTarget(info: ServerRemoteInfo, previous?: WebTarget): WebTarget {
  const namespace = JSON.stringify([
    "web",
    info.serverId,
    info.identity?.hostname,
    info.identity?.osUser,
  ]);
  const virtualProjects = info.capabilities.virtualProjects === true;
  // 生产 Source 默认只返回目录。只校验首项后丢弃身份会让 V4 走 __base__，
  // 既拆开同一会话的写归属，又在重连时丢掉可续传的 layer。候选必须在 WS 上逐项核实。
  const sourceDirectories = virtualProjects && info.workspaces.every((item) => !item.workspaceIdentity);
  const workspaces = info.workspaces.map(({ path, workspaceIdentity }) => ({
    path,
    workspaceIdentity: sourceDirectories
      ? buildServerRemoteWorkspaceIdentity({ serverId: info.serverId, workspacePath: path })
      : workspaceIdentity?.trim(),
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
    workspaces.map(({ path, workspaceIdentity }) => JSON.stringify([workspaceIdentity, path])).toSorted(),
  ]);
  if (previous) {
    if (previous.key !== key) throw new WebTargetChangedError();
    return previous;
  }
  const routes = workspaces.map(({ path, workspaceIdentity }) => {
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
  return { namespace, routes, key, serverId: info.serverId, virtualProjects };
}

type Agent = WebServices["zcodeAgentService"];
type Workspace = Parameters<Agent["onDynamicConversationFrame"]>[0];

/** 每代只创建一个代理：共享握手、订阅和命令必须看到相同的对象，绝不把旧闭包改指新 socket。 */
type WebClientKind = "web" | "mobileRemote" | "mobileApp";

function webAgent(
  agent: Agent,
  target: WebTarget,
  signal: AbortSignal,
  generation: number,
  clientKind: WebClientKind,
  previousId?: string,
  previousNamespace?: string,
): Agent {
  // 索引 transport、侧栏审批和显式重启可能只带 identity。只补本连接固定的端点，
  // 不读取活动 tab。退订也用这个映射，即使该 identity 已经换绑到另一代理。
  function boundRoute<T extends Workspace>(request: T): T | undefined {
    const identity = request.workspaceIdentity?.trim();
    if (!identity) {
      if (request.remoteSessionId !== undefined) return undefined;
      // 仅声明为远端的目录不能裸传；本地目录选择器仍可打开未列入 server-info 的新目录。
      const declared = target.routes.filter(({ path }) =>
        sameWorkspaceRoutePath(path, request.workspacePath),
      );
      if (declared.length && declared.every((item) => item.workspaceIdentity)) return undefined;
      return request;
    }
    const binding = target.routes.find((item) => item.workspaceIdentity === identity);
    if (
      !binding?.remoteSessionId ||
      !sameWorkspaceRoutePath(binding.path, request.workspacePath) ||
      (request.remoteSessionId !== undefined && request.remoteSessionId !== binding.remoteSessionId)
    ) {
      return undefined;
    }
    return { ...request, workspaceIdentity: identity, remoteSessionId: binding.remoteSessionId };
  }

  function isCurrent(bound: Workspace): boolean {
    if (signal.aborted) return false;
    const identity = bound.workspaceIdentity?.trim();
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

  // 直连写入口不经过共享 transport。只复核成功结果，SDK 的 unknown/not-started 原样上抛。
  async function write<T extends Workspace, R>(request: T, send: (bound: T) => Promise<R>) {
    const bound = route(request);
    const result = await send(bound);
    if (!isCurrent(bound)) throw new Error("fault.connection.staleWorkspace");
    return result;
  }

  // 读请求也必须在同一代代理上完成；否则旧代的迟到结果可能重新激活新投影。
  async function read<T extends Workspace, R>(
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
    const bound = boundRoute(request);
    if (!bound || signal.aborted) throw new Error("fault.connection.staleWorkspace");
    return send(bound);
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
    // 所有 workspace-target RPC 共享同一准入与迟到结果校验；不能只保护发送命令。
    getSessionLifecycle: (params) => read(params, (bound) => agent.getSessionLifecycle(bound)),
    // 三类订阅都只在发出前校验当前代理；ACK 必须交给共享 transport 判断激活或回收。
    subscribeConversationV4: async (params) => agent.subscribeConversationV4(route(params)),
    resyncConversationV4: (params) => read(params, (bound) => agent.resyncConversationV4(bound)),
    unsubscribeConversationV4: (params) =>
      release(params, (bound) => agent.unsubscribeConversationV4(bound)),
    queryConversationCommandsV4: (params) =>
      read(params, (bound) => agent.queryConversationCommandsV4(bound)),
    async sendConversationCommandV4(params) {
      const bound = boundRoute(params);
      if (!bound || !isCurrent(bound)) {
        throw new ServiceConnectionError("stale_connection", generation, "not-started", {
          operation: getSessionOperationIdentity(bound ?? params),
        });
      }
      // SDK 校验 ACK 后到消费前仍可能换绑。固定原信封，旧回执不可算成功或改投新代理。
      const request = { ...bound, envelope: { ...bound.envelope } };
      const result = await agent.sendConversationCommandV4(request);
      if (!isCurrent(bound)) {
        throw new ServiceConnectionError("stale_connection", generation, "unknown", {
          operation: getSessionOperationIdentity(request),
        });
      }
      return result;
    },
    restartSessionRuntime: (params) => write(params, (bound) => agent.restartSessionRuntime(bound)),
    conversationRowsRangeV4: (params) =>
      read(params, (bound) => agent.conversationRowsRangeV4(bound)),
    conversationPlansV4: (params) => read(params, (bound) => agent.conversationPlansV4(bound)),
    conversationWorkflowRunEventsV4: (params) =>
      read(params, (bound) => agent.conversationWorkflowRunEventsV4(bound)),
    conversationWorkflowRunsV4: (params) =>
      read(params, (bound) => agent.conversationWorkflowRunsV4(bound)),
    conversationWorkflowRunArtifactsV4: (params) =>
      read(params, (bound) => agent.conversationWorkflowRunArtifactsV4(bound)),
    conversationWorkflowRunArtifactDataV4: (params) =>
      read(params, (bound) => agent.conversationWorkflowRunArtifactDataV4(bound)),
    conversationWorkflowRunArtifactReadV4: (params) =>
      read(params, (bound) => agent.conversationWorkflowRunArtifactReadV4(bound)),
    conversationWorkflowRunWorkspaceV4: (params) =>
      read(params, (bound) => agent.conversationWorkflowRunWorkspaceV4(bound)),
    conversationWorkflowRunNodeResultV4: (params) =>
      read(params, (bound) => agent.conversationWorkflowRunNodeResultV4(bound)),
    conversationFileChangesV4: (params) =>
      read(params, (bound) => agent.conversationFileChangesV4(bound)),
    conversationFileRewindPreviewV4: (params) =>
      read(params, (bound) => agent.conversationFileRewindPreviewV4(bound)),
    backgroundBashOutputV4: (params) =>
      read(params, (bound) => agent.backgroundBashOutputV4(bound)),
    attachmentBeginV4: (params) => read(params, (bound) => agent.attachmentBeginV4(bound)),
    attachmentChunkV4: (params) => read(params, (bound) => agent.attachmentChunkV4(bound)),
    attachmentCommitV4: (params) => read(params, (bound) => agent.attachmentCommitV4(bound)),
    attachmentAbortV4: (params) => read(params, (bound) => agent.attachmentAbortV4(bound)),
    attachmentPreviewSourceV4: (params) =>
      read(params, (bound) => agent.attachmentPreviewSourceV4(bound)),
    attachmentReadV4: (params) => read(params, (bound) => agent.attachmentReadV4(bound)),
    conversationAttachmentReadV4: (params) =>
      read(params, (bound) => agent.conversationAttachmentReadV4(bound)),
    conversationAttachmentStatV4: (params) =>
      read(params, (bound) => agent.conversationAttachmentStatV4(bound)),
    conversationInputPredictionV4: (params) =>
      read(params, (bound) => agent.conversationInputPredictionV4(bound)),
    // 可选索引补查也要经过本代路由，否则换绑后旧结果仍能回填侧栏。
    reconcileSessionsIndexV4: reconcile
      ? (params) => read(params, (bound) => reconcile.call(agent, bound))
      : undefined,
    subscribeSessionsIndexV4: async (params) => agent.subscribeSessionsIndexV4(route(params)),
    resyncSessionsIndexV4: (params) =>
      read(params, (bound) => agent.resyncSessionsIndexV4(bound)),
    unsubscribeSessionsIndexV4: (params) =>
      release(params, (bound) => agent.unsubscribeSessionsIndexV4(bound)),
    subscribeWorkspaceConfigV4: async (params) => agent.subscribeWorkspaceConfigV4(route(params)),
    resyncWorkspaceConfigV4: (params) =>
      read(params, (bound) => agent.resyncWorkspaceConfigV4(bound)),
    unsubscribeWorkspaceConfigV4: (params) =>
      release(params, (bound) => agent.unsubscribeWorkspaceConfigV4(bound)),
    onDynamicSessionsIndexFrame: (params) => (listener) => {
      const bound = route(params);
      return agent.onDynamicSessionsIndexFrame(bound)((frame) => {
        if (isCurrent(bound)) listener(frame);
      });
    },
    onDynamicConversationFrame: (params) => (listener) => {
      const bound = route(params);
      return agent.onDynamicConversationFrame(bound)((frame) => {
        if (isCurrent(bound)) listener(frame);
      });
    },
    onDynamicSessionLifecycle: (params) => (listener) => {
      const bound = route(params);
      return agent.onDynamicSessionLifecycle(bound)((snapshot) => {
        if (isCurrent(bound)) listener(snapshot);
      });
    },
    onDynamicConversationTelemetryFact: (params) => (listener) => {
      const bound = route(params);
      return agent.onDynamicConversationTelemetryFact(bound)((fact) => {
        if (isCurrent(bound)) listener(fact);
      });
    },
    onDynamicWorkspaceConfigFrame: (params) => (listener) => {
      const bound = route(params);
      return agent.onDynamicWorkspaceConfigFrame(bound)((frame) => {
        if (isCurrent(bound)) listener(frame);
      });
    },
    onDynamicPluginStartupDegraded: (params) => (listener) => {
      const bound = route(params);
      return agent.onDynamicPluginStartupDegraded(bound)(() => {
        if (isCurrent(bound)) listener();
      });
    },
    onDynamicContextCompositionChanged: (params) => (listener) => {
      const bound = route(params);
      const subscribe = agent.onDynamicContextCompositionChanged;
      if (!subscribe) return { dispose() {} };
      return subscribe(bound)((event) => {
        if (isCurrent(bound)) listener(event);
      });
    },
    onDynamicModelRequestMetrics: (params) => (listener) => {
      const bound = route(params);
      const subscribe = agent.onDynamicModelRequestMetrics;
      if (!subscribe) return { dispose() {} };
      return subscribe(bound)((event) => {
        if (isCurrent(bound)) listener(event);
      });
    },
    // 共享注册表仍会以 ACK 原样激活/回收订阅；旧清理只能在旧代理上完成。
  } satisfies Partial<Agent>;
  const proxy: Agent = new Proxy(agent, {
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
  connection: ServiceConnection,
  signal: AbortSignal,
  clientKind: WebClientKind,
  previous?: WebAttachment,
): Promise<WebAttachment> {
  const { services, generation } = connection;
  const agent = webAgent(
    services.zcodeAgentService,
    target,
    signal,
    generation,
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
  return {
    target,
    services: { ...services, zcodeAgentService: agent },
    signal,
    connectionId: hello.connectionId,
    clientNamespace: clientNamespace(target, hello.auth.userId),
  };
}

export function bindWebAttachment({ target, services, signal }: WebAttachment): void {
  signal.throwIfAborted();
  // 先安装整代撤销器：注册表会同步通知消费者，中途断线或注册异常也要收回已经发布的部分。
  signal.addEventListener(
    "abort",
    () => {
      for (const { remoteSessionId } of target.routes) {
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
  for (const { path, workspaceIdentity, remoteSessionId } of target.routes) {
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

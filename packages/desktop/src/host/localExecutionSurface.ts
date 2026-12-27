import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { CancellationTokenSource, type CancellationToken, type Event, type IChannel, type IServerChannel } from "@zcode/rpc";
import {
  IBotsService, IBroadcastService, IManagedWorktreeInventoryService, IManagedWorktreeService, ITerminalService,
  type BroadcastMessage, type ProjectTaskRef,
  type ServiceCollection, type IZCodeAgentService, type IZCodeTaskService,
} from "@zcode/services";
import {
  probeAgentHostIdle, type AppControlBinding, type AppControlServiceHandle,
  type createLocalServices, type createZCodeAgentService, type DesktopBotRemoteRuntime,
} from "@zcode/services/node";
import { isRemoteWorkspaceIdentity, remoteHostIdFromWorkspaceIdentity } from "@zcode/shared";

// 只列本窗持有的管理操作。新增 Agent 方法默认不可用，不能靠 Reflect 回落到第二个会话执行者。
const management = new Set<string>([
  "listMcpServerStatuses", "listPlugins", "resolveSuggestedPluginReference", "onDynamicPluginOperationProgress",
  "getPluginsOverview", "addPluginMarketplace", "removePluginMarketplace", "updatePluginMarketplace",
  "installPlugin", "cancelPluginOperation", "uninstallPlugin", "updatePlugin", "restoreBuiltinPlugin",
  "configurePlugin", "resetPluginConfig", "validatePlugin", "describePlugin", "setPluginEnabled",
  "setWorkspacePluginTrust", "listAutomations", "listAllAutomations", "createAutomation", "updateAutomation",
  "deleteAutomation", "setAutomationEnabled", "restartAutomation", "runAutomationNow", "listAutomationRuns",
  "deleteAutomationRun",
] satisfies Array<keyof IZCodeAgentService>);

export function createLocalExecutionSurface(
  open: () => ReturnType<typeof createZCodeAgentService>,
  current: () => ReturnType<typeof createZCodeAgentService> | undefined,
) {
  let closed = false;
  const service = new Proxy(Object.create(null) as IZCodeAgentService, {
    get(_target, key) {
      if (key === "disposeAll" || key === "disposeAllAndWait") return () => {
        closed = true;
        return current()?.[key]();
      };
      if (key === "hasActiveCuaOperationTurn") return () => current()?.hasActiveCuaOperationTurn() ?? false;
      if (key === "collectLocalRuntimeChildProcesses") return (signal?: AbortSignal) =>
        current()?.collectLocalRuntimeChildProcesses?.(signal) ?? Promise.resolve([]);
      if (typeof key !== "string" || !management.has(key)) return undefined;
      // 取方法不启动管理器；事件必须同步返回原始 Event，不能包装成 Promise。
      return (...args: unknown[]) => {
        if (closed) throw new Error("Window management closed");
        const agent = open();
        return Reflect.apply(Reflect.get(agent, key), agent, args);
      };
    },
  });
  return {
    service,
    async probe() {
      const instance = current();
      return !closed && (!instance || await probeAgentHostIdle(instance));
    },
  };
}

// 受管创建、删除、Bot 调度均只在根上运行。双端使用同一固定名单，不允许下游枚举集合或调用 dispose。
const resources = {
  worktrees: [
    "startNewTask", "forkToWorktree", "retryCreation", "continueWithoutWorktree", "dismissCreation",
    "listCreations", "onDidChangeCreations", "onDidSettleCreation", "listStartRefs", "isWorktreeAvailable",
    "supportsWorktreeCwd",
  ] satisfies Array<keyof IManagedWorktreeService>,
  inventory: ["listWorktrees", "measureWorktree", "removeWorktree", "pruneWorktrees", "onDidChangeWorktrees"] satisfies Array<keyof IManagedWorktreeInventoryService>,
  bots: [
    "replyToChannel", "validateTopicResource", "readTopicResource", "syncAppRuntimePreferences", "getStatus",
    "getConfig", "getStorageIssues", "recoverStorage", "listWorkspaceRefs", "getUserConfigOptions",
    "beginFeishuRegistration", "pollFeishuRegistration", "beginWeixinRegistration", "pollWeixinRegistration",
    "saveConfig", "listBots", "saveBot", "removeBotSecret", "deleteBot", "testBot", "createBindCode",
    "getGroupMemberNames", "getBotStates", "retryTopicPreparation", "getTopicDetails", "setGroupEnabled",
    "reconcileGroupResult", "resendGroupResult", "retryPrivateDelivery", "resetBotState", "watchAutomationRun",
    "handleInboundMessage", "handleProviderCallback", "handleProviderCallbackResponse",
  ] satisfies Array<keyof IBotsService>,
};

const botResourceReads = new Set(["$resource.bots.readTopicResource", "$resource.bots.validateTopicResource"]);

export function createExecutionResourceChannel(
  services: ServiceCollection,
  blocked: (cwd: string) => boolean,
  onArchived: Event<ProjectTaskRef>,
  scanArchive: () => Promise<void>,
): IServerChannel {
  function lookup(command: string, event: boolean) {
    const [, group, name, ...extra] = command.split(".");
    if ((group !== "worktrees" && group !== "inventory" && group !== "bots") || !name || extra.length ||
        name.startsWith("onDid") !== event || !resources[group].some((key) => key === name)) {
      throw new Error("Unknown execution resource");
    }
    const service = group === "worktrees" ? services.get(IManagedWorktreeService)
      : group === "inventory" ? services.get(IManagedWorktreeInventoryService) : services.get(IBotsService);
    return { service, member: Reflect.get(service, name) };
  }
  return {
    async call<T>(origin: string, command: string, args: unknown[], token?: CancellationToken) {
      if (command === "$resource.terminal.check" && typeof args[0] === "string") {
        if (blocked(args[0])) throw new Error("worktree.removing");
        return undefined as T;
      }
      if (origin !== "desktop" && origin !== "internal") throw new Error("fault.connection.hostOnly");
      if (origin === "internal" && command === "$resource.archive.scan") {
        await services.runWhileOpen(scanArchive);
        return undefined as T;
      }
      const { service, member } = lookup(command, false);
      if (botResourceReads.has(command)) {
        if (origin !== "internal") throw new Error("fault.connection.hostOnly");
        const controller = new AbortController();
        const cancel = token?.onCancellationRequested(() => controller.abort());
        try {
          if (token?.isCancellationRequested) controller.abort();
          const input = { ...(args[0] as object), signal: controller.signal };
          return await services.runWhileOpen(() => Reflect.apply(member, service, [input]) as Promise<T>);
        } finally {
          cancel?.dispose();
        }
      }
      return services.runWhileOpen(() => Reflect.apply(member, service, args) as Promise<T>);
    },
    listen<T>(origin: string, event: string): Event<T> {
      if (origin !== "internal") throw new Error("fault.connection.hostOnly");
      if (event === "$resource.archive.changed") return onArchived as Event<T>;
      if (event === "$resource.broadcast") return (listener) => services.get(IBroadcastService).onMessage((message) => {
        if (message.channel === "state:projects" || message.channel === "bots:group-state") listener(message as T);
      });
      const { service, member } = lookup(event, true);
      return member.bind(service);
    },
  };
}

type BotTarget = Parameters<DesktopBotRemoteRuntime["isConnected"]>[0];
const botMethods = new Set<string>([
  "getTaskSnapshot", "getTaskConfigOptions", "getTaskModelSelection", "getBotGroupTaskBlockReason",
  "listTasks", "listDeletedTaskIds", "createTask", "resumeTask", "deleteTask", "renameTask", "setMode",
  "setModel", "setConfigOption", "respondPermission", "respondElicitation", "sendPrompt", "stopGeneration",
  "submitBotGroupInput", "cancelBotGroupInput", "readBotTopicExecution", "stopBotTopicExecution",
  "invalidateBotTopicInputs", "readBotTopicSummaries",
] satisfies Array<keyof IZCodeTaskService>);
export const executionBotChannel = "resident-window-bot";

// 修复原因（2026-12-27）：Bot 自动启动移至根不能让 SSH/WSL/Docker 的任务掉到本地执行。
// 只传任务窄接口。原 Source 连接和已有 membership/owner 复核留在 BotProjectRuntime。
function createWindowBotPort(owner: (hostId: string) => object | undefined) {
  let runtime: DesktopBotRemoteRuntime | undefined;
  const origins = new WeakMap<object, { id: string; tasks: Map<string, IZCodeTaskService> }>();
  function origin(target: BotTarget) {
    const host = target.hostId || remoteHostIdFromWorkspaceIdentity(target.workspaceIdentity);
    const physical = host && owner(host);
    if (!physical) return;
    let record = origins.get(physical);
    if (!record) {
      record = { id: randomUUID(), tasks: new Map() };
      origins.set(physical, record);
    }
    return record;
  }
  type Request = { target: BotTarget; generation?: string; args: unknown[] };
  const key = (target: BotTarget) => JSON.stringify([target.workspaceIdentity, target.workspacePath, target.hostId]);
  const channel: IServerChannel = {
    async call<T>(_ctx: string, command: string, { target, generation, args }: Request): Promise<T> {
      if (!runtime) throw new Error("Remote Bot surface is not ready");
      if (command === "preferences") {
        await runtime.syncAppRuntimePreferences(args[0] as Parameters<DesktopBotRemoteRuntime["syncAppRuntimePreferences"]>[0]);
        return undefined as T;
      }
      if (command === "resolve") return await runtime.resolveWorkspace?.(target) as T;
      if (command === "connect") return await runtime.ensureConnected(target) as T;
      if (command === "online") return (await runtime.isConnected(target) ? origin(target)?.id : undefined) as T;
      const source = origin(target);
      if (!source || source.id !== generation) throw new Error("Remote Bot source changed");
      if (command === "prepare") {
        const service = await runtime.getZCodeTaskService(target);
        if (!service || origin(target) !== source) throw new Error("Remote Bot task source changed");
        source.tasks.set(key(target), service);
        return undefined as T;
      }
      if (command === "model") {
        const models = await runtime.getModelSelectionService(target);
        if (!models || origin(target) !== source) throw new Error("Remote Bot model source changed");
        return await Reflect.apply(models.getView, models, args) as T;
      }
      const tasks = source.tasks.get(key(target));
      if (!tasks || !botMethods.has(command)) throw new Error("Invalid remote Bot request");
      const input = args[0] as Partial<BotTarget> | undefined;
      if ((input?.workspaceIdentity && input.workspaceIdentity !== target.workspaceIdentity) ||
          (input?.workspacePath && input.workspacePath !== target.workspacePath)) throw new Error("Remote Bot target changed");
      return await Reflect.apply(Reflect.get(tasks, command), tasks, args) as T;
    },
    listen<T>(_ctx: string, event: string, { target, generation, args }: Request): Event<T> {
      const source = origin(target);
      const tasks = source?.tasks.get(key(target));
      if (event !== "task" || !tasks || source?.id !== generation) throw new Error("Remote Bot source changed");
      return tasks.onDynamicTaskEvent(args[0] as Parameters<IZCodeTaskService["onDynamicTaskEvent"]>[0]) as Event<T>;
    },
  };
  return { channel, bindRemoteBots(value: DesktopBotRemoteRuntime) { runtime = value; } };
}

export function createExecutionBotRuntime(peers: () => IChannel[]): DesktopBotRemoteRuntime {
  async function route(target: BotTarget, offline = false) {
    const windows = peers();
    const candidates = await Promise.all(windows.map(async (channel) => ({
      channel, generation: await channel.call<string | undefined>("online", { target, args: [] }),
    })));
    const online = candidates.filter((candidate) => candidate.generation);
    if (online.length > 1) throw new Error("Ambiguous remote Bot source");
    return online[0] ?? (offline && windows.length === 1 ? candidates[0] : undefined);
  }
  return {
    async isConnected(target) { return !!await route(target); },
    async ensureConnected(target) {
      const source = await route(target, true);
      if (!source) return { ok: false, message: "Remote Bot source unavailable" };
      return source.channel.call<{ ok: boolean; message?: string }>("connect", { target, args: [] });
    },
    async resolveWorkspace(target) {
      // 旧线路身份只能由原窗口 resolver 规范化，不按物理路径猜测其它窗口。
      const windows = peers();
      if (windows.length !== 1) return null;
      return windows[0]!.call<BotTarget | null>("resolve", { target, args: [] });
    },
    async getZCodeTaskService(target) {
      const source = await route(target);
      if (!source) return null;
      const { channel, generation } = source;
      await channel.call("prepare", { target, generation, args: [] });
      const tasks = Object.fromEntries([...botMethods].map((command) => [command,
        (...args: unknown[]) => channel.call(command, { target, generation, args }),
      ]));
      return Object.assign(tasks, {
        onDynamicTaskEvent: (params: Parameters<IZCodeTaskService["onDynamicTaskEvent"]>[0]) =>
          channel.listen("task", { target, generation, args: [params] }),
      }) as unknown as IZCodeTaskService;
    },
    async getModelSelectionService(target) {
      const source = await route(target);
      if (!source) return null;
      type Models = NonNullable<Awaited<ReturnType<DesktopBotRemoteRuntime["getModelSelectionService"]>>>;
      const models: Models = {
        getView: (...args) => source.channel.call<Awaited<ReturnType<Models["getView"]>>>("model", {
          target, generation: source.generation, args,
        }),
      };
      return models;
    },
    async syncAppRuntimePreferences(preferences) {
      await Promise.all(peers().map((channel) => channel.call("preferences", { args: [preferences] })));
    },
  };
}

export function createWindowExecutionResources(
  channel: IChannel,
  connection: (internal: boolean) => number,
  terminal: () => ITerminalService | undefined,
  botOwner: (hostId: string) => object | undefined,
) {
  const bot = createWindowBotPort(botOwner);
  let currentTasks: (() => ProjectTaskRef[]) | undefined;
  const pending = new Set<Promise<unknown>>();
  const approved = new AsyncLocalStorage<string>();
  function surface<T>(group: keyof typeof resources): T {
    return Object.fromEntries(resources[group].map((name) => {
      const key = `$resource.${group}.${name}`;
      if (botResourceReads.has(key)) return [name, async (request: { signal?: AbortSignal }) => {
        const { signal, ...params } = request;
        signal?.throwIfAborted();
        const cancellation = new CancellationTokenSource();
        const cancel = () => cancellation.cancel();
        signal?.addEventListener("abort", cancel, { once: true });
        try {
          return await channel.call(key, { id: connection(false), args: [params] }, cancellation.token);
        } finally {
          signal?.removeEventListener("abort", cancel);
          cancellation.dispose();
        }
      }];
      return [name, name.startsWith("onDid")
        ? (listener: (value: unknown) => void) => channel.listen(key, { id: connection(true), args: [] })(listener)
        : (...args: unknown[]) => channel.call(key, { id: connection(false), args })];
    })) as T;
  }
  return {
    botChannel: bot.channel,
    exposeActiveTasks(read: () => ProjectTaskRef[]) { currentTasks = read; },
    activeTasks() {
      if (!currentTasks) throw new Error("Window task index unavailable");
      return currentTasks();
    },
    bindRemoteBots: bot.bindRemoteBots,
    onArchived: (listener: (task: ProjectTaskRef) => void) =>
      channel.listen<ProjectTaskRef>("$resource.archive.changed", { id: connection(true), args: [] })(listener),
    onBroadcast: (listener: (message: BroadcastMessage) => void) =>
      channel.listen<BroadcastMessage>("$resource.broadcast", { id: connection(true), args: [] })(listener),
    scanArchive: () => channel.call<void>("$resource.archive.scan", { id: connection(true), args: [] }),
    worktrees: surface<IManagedWorktreeService>("worktrees"),
    inventory: surface<IManagedWorktreeInventoryService>("inventory"),
    bots: surface<IBotsService>("bots"),
    // 修复原因（2026-12-27）：仅提前查询一次会漏掉检查后、spawn 前取得的删除租约。
    // 先登记再发请求；根取得租约后反向检查会等待全部先行创建，后来者由根拒绝。
    async createTerminal<T>(cwd: string, create: () => Promise<T>) {
      const path = resolve(cwd);
      const started = Promise.resolve().then(async () => {
        const id = connection(false);
        await channel.call("$resource.terminal.check", { id, args: [path] });
        if (connection(false) !== id) throw new Error("Terminal connection changed");
        return approved.run(path, create);
      });
      pending.add(started);
      try { return await started; } finally { pending.delete(started); }
    },
    terminalApproved(cwd: string) {
      return approved.getStore() === resolve(cwd);
    },
    async hasTerminalsUnder(path: string) {
      await Promise.allSettled([...pending]);
      const owner = terminal();
      if (!owner) throw new Error("Terminal inventory unavailable");
      return (await owner.listTerminalIdsUnderPath({ path })).length > 0;
    },
  };
}

export const executionNativeChannel = "resident-window";
type Browser = NonNullable<Parameters<typeof createLocalServices>[0]["browserControlExecutor"]>;
type BrowserInput = Parameters<Browser["list"]>[0];
type AppControl = AppControlServiceHandle["service"];
type Context = Awaited<ReturnType<AppControl["bind"]>>;
type Action = keyof AppControl["control"];
const actions = new Set<Action>([
  "listProjects", "listSessions", "readSession", "createSession", "forkSession", "sendToSession", "waitSessions",
  "interruptSession", "renameSession", "openSession", "setSessionArchived", "setSessionPinned",
]);
type NativeRequest =
  | { kind: "media"; path: string }
  | { kind: "list"; input: BrowserInput }
  | { kind: "execute"; input: Parameters<Browser["execute"]>[0] }
  | { kind: "app"; action: Action; binding: Omit<AppControlBinding, "signal" | "assertCurrent">; input: unknown };

export interface ExecutionPage {
  id: number;
  channel: IChannel;
  current: () => boolean;
}

/** 同一私有端口的反向频道，不发布 ServiceCollection，不开放任意方法或事件。 */
export function createExecutionWindowChannel(options: {
  current: (id: number) => boolean;
  authorize: (path: string) => Promise<string>;
  browser: Browser;
  hasTerminalsUnder: (path: string) => Promise<boolean>;
  activeTasks: () => Promise<ProjectTaskRef[]>;
  withAppControl: (id: number, request: (handle: AppControlServiceHandle) => Promise<unknown>) => Promise<unknown>;
}): IServerChannel {
  return {
    async call<T>(_ctx: string, command: string, payload: { id: number; request: NativeRequest } | string, token?: CancellationToken): Promise<T> {
      if (command === "archive-active") return await options.activeTasks() as T;
      if (command === "terminal-occupancy" && typeof payload === "string") {
        return await options.hasTerminalsUnder(payload) as T;
      }
      if (typeof payload === "string") throw new Error("Invalid native request");
      const { id, request } = payload;
      if (command !== "invoke" || !Number.isSafeInteger(id) || !options.current(id)) {
        throw new Error("Execution renderer unavailable");
      }
      let result: unknown;
      if (request.kind === "media" && typeof request.path === "string") {
        result = await options.authorize(request.path);
      } else if (request.kind === "app" && actions.has(request.action)) {
        const controller = new AbortController();
        const cancel = token?.onCancellationRequested(() => controller.abort());
        const assertCurrent = () => {
          if (!options.current(id) || token?.isCancellationRequested) throw new Error("AppControl connection closed");
        };
        try {
          result = await options.withAppControl(id, async ({ service, sourceServerId }) => {
            assertCurrent();
            const { binding } = request;
            if (binding.sourceServerId !== sourceServerId || binding.remoteSessionId ||
                isRemoteWorkspaceIdentity(binding.workspaceIdentity ?? "")) throw new Error("Invalid AppControl source");
            // 原 CLI 连接与原页面同时有效才可以重建调用，不能从业务 input 取身份或客户端权限。
            const context = await service.bind({ ...binding, signal: controller.signal, assertCurrent });
            assertCurrent();
            return Reflect.apply(service.control[request.action], service.control, [context, request.input]);
          });
        } finally {
          cancel?.dispose();
        }
      } else if ((request.kind === "list" || request.kind === "execute") &&
          request.input.clientMode === "desktop-continuous" && !request.input.remoteSessionId) {
        result = request.kind === "list" ? await options.browser.list(request.input) : await options.browser.execute(request.input);
      } else throw new Error("Invalid native execution request");
      if (!options.current(id)) throw new Error("Execution renderer changed");
      return result as T;
    },
    listen() { throw new Error("Native subscriptions unavailable"); },
  };
}

// 修复原因（2026-12-27）：显式沿用公开句柄的 AppControl 类型，避免桥的声明引用 services 私有实现。
interface ExecutionNativeBridge {
  browser: Browser;
  appControl: AppControl;
  bindOwner(grant: object, page: ExecutionPage): void;
  ownsEvent(grant: object, channel: IChannel, id: number): boolean;
  authorize(path: string): Promise<string>;
}

/** 原生权限只跟随原连接。Worker 的反向回调可能脱离 ALS，只能复核原 grant，不能猜当前窗口。 */
export function createExecutionNativeBridge(
  caller: () => ExecutionPage | null | undefined,
  owner: (input: { workspacePath: string; workspaceIdentity?: string; sessionId: string }) =>
    { grant: object; route: IChannel } | undefined,
): ExecutionNativeBridge {
  const pages = new WeakMap<object, ExecutionPage>();
  async function invoke<T>(page: ExecutionPage, request: NativeRequest, signal?: AbortSignal): Promise<T> {
    if (!page.current()) throw new Error("Execution connection closed");
    signal?.throwIfAborted();
    const cancellation = new CancellationTokenSource();
    const abort = () => cancellation.cancel();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const result = await page.channel.call<T>("invoke", { id: page.id, request }, cancellation.token);
      if (!page.current()) throw new Error("Execution connection changed");
      return result;
    } finally {
      signal?.removeEventListener("abort", abort);
      cancellation.dispose();
    }
  }
  function resolvePage(input: BrowserInput) {
    if (input.remoteSessionId || input.clientMode !== "desktop-continuous" ||
        input.workspaceKey !== (input.workspaceIdentity?.trim() || input.workspacePath)) return;
    const binding = owner(input);
    if (!binding) return;
    const source = caller();
    const page = pages.get(binding.grant);
    if (source === null || !page?.current() || page.channel !== binding.route ||
        (source && (source.channel !== page.channel || source.id !== page.id || !source.current()))) return;
    return { page, grant: binding.grant };
  }
  const browser: Browser = {
    async list(input) {
      const binding = resolvePage(input);
      if (!binding) return [];
      const { page, grant } = binding;
      const result = await invoke<Awaited<ReturnType<Browser["list"]>>>(page, { kind: "list", input });
      return owner(input)?.grant === grant && pages.get(grant) === page ? result : [];
    },
    async execute(input) {
      const binding = resolvePage(input);
      if (!binding) return { ok: false, error: { code: "backend_unavailable", message: "Execution renderer unavailable" } };
      const result = await invoke<Awaited<ReturnType<Browser["execute"]>>>(binding.page, { kind: "execute", input });
      if (owner(input)?.grant !== binding.grant || pages.get(binding.grant) !== binding.page) throw new Error("Execution owner changed");
      return result;
    },
  };
  // 修复原因（2026-12-27）：Worker 已验真 CLI，不能再用任意当前窗口代做 AppControl。
  // 空权限上下文仅作一次性进程内关联键，真正的 bind/控制面始终在原窗口，绝不跨线传递上下文。
  const calls = new WeakMap<Context, (action: Action, input: unknown) => Promise<unknown>>();
  const appControl: AppControl = {
    async bindClient() { throw new Error("Execution root cannot bind window clients"); },
    async bind(binding) {
      binding.assertCurrent();
      const target = { ...binding, sessionId: binding.callerSessionId };
      const original = owner(target);
      const page = original && pages.get(original.grant);
      if (!original || !page?.current() || page.channel !== original.route) throw new Error("AppControl owner unavailable");
      const { assertCurrent, signal, ...source } = binding;
      const context: Context = {
        callerId: binding.callerSessionId, allowedScopes: [], signal,
        rootSession: { kind: "app", sourceServerId: binding.sourceServerId, sessionId: target.sessionId,
          workspacePath: binding.workspacePath, workspaceIdentity: binding.workspaceIdentity },
      };
      const validate = () => {
        assertCurrent();
        if (owner(target)?.grant !== original.grant || pages.get(original.grant) !== page) throw new Error("AppControl owner changed");
      };
      calls.set(context, async (action, input) => {
        validate();
        const result = await invoke(page, { kind: "app", action, binding: source, input }, signal);
        validate();
        return result;
      });
      return context;
    },
    control: Object.fromEntries([...actions].map((action) => [action, (ctx: Context, input: unknown) => {
      const call = calls.get(ctx);
      if (!call) throw new Error("Unbound AppControl call");
      calls.delete(ctx);
      return call(action, input);
    }])) as unknown as AppControl["control"],
  };
  return {
    browser, appControl,
    bindOwner(grant: object, page: ExecutionPage) {
      if (!page.id) pages.delete(grant);
      else {
        const old = pages.get(grant);
        if (!old?.current() || old.id !== page.id || old.channel !== page.channel) pages.set(grant, page);
      }
    },
    ownsEvent(grant: object, channel: IChannel, id: number) {
      const page = pages.get(grant);
      return !!page?.current() && page.id === id && page.channel === channel;
    },
    async authorize(path: string) {
      const page = caller();
      if (!page) throw new Error("Local media renderer unavailable");
      return invoke<string>(page, { kind: "media", path });
    },
  };
}

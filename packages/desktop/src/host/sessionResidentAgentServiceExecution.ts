import { randomUUID } from "node:crypto";
import { CancellationTokenSource, type CancellationToken, type Event, type IChannel, type IDisposable, type IServerChannel } from "@zcode/rpc";
import { isRemoteWorkspaceIdentity } from "@zcode/shared";
import type { IZCodeAgentService, ZCodeAgentSessionTarget } from "@zcode/services";
import { createZCodeAgentConnectionScope, readTrustedZCodeAgentV4Connection } from "@zcode/services/node";
import {
  SESSION_RESIDENT_ERROR_CODES,
  SESSION_RESIDENT_READONLY_METHODS,
} from "@zcode/shared/session-resident";
import { createSessionResidentError, type SessionResidentBridge } from "./sessionResidentBridge.js";
import { type ClientMode, createSessionResidentAgentService, detachSessionResidentAgentService } from "./sessionResidentAgentServiceFactory.js";

// 修复原因（2026-12-27）：即便是“只读”模型辅助和 MCP UI 也会冷建工作区 Worker。
// 仅窗口独立管理进程留在本窗；授信等操作必须继续经过原 desktop/internal 身份检查。
const modelCalls = new Set<string>([
  "generateWorkspaceText", "testModelConnectivity", "listRemoteModels",
] satisfies Array<keyof IZCodeAgentService>);
const workspaceManagement = new Set<string>([
  "grantWorkspaceHookTrust", "setWorkspaceMcpTrust", "openMcpUiInstance", "validateMcpUiInstance",
  "recycleMcpUiInstance", "closeMcpUiInstance", "readMcpResource", "sampleMcpApp", "cancelMcpAppSampling",
  "callMcpToolForUi", "cancelMcpToolCallForUi", "readMcpResourceForUi", "listMcpResourcesForUi",
  "listMcpResourceTemplatesForUi", "subscribeMcpResourceForUi", "unsubscribeMcpResourceForUi",
  "registerAppToolsForUi", "unregisterAppToolsForUi", "claimAppToolCallForUi", "resolveAppToolCallForUi",
  "updateSavedWorkflowMeta", "deleteSavedWorkflow", "moveSavedWorkflow", "saveSavedWorkflowFromRun",
] satisfies Array<keyof IZCodeAgentService>);
const nativeEvents = new Set<string>([
  "onDynamicPluginUiToolResult", "onDynamicCuaPermissionObservation",
] satisfies Array<keyof IZCodeAgentService>);
const executionMethods = new Set<string>([
  "prepareStorage", "getStorageStartupState", "initialize", "getWorkspaceRuntimeIdentity", "disposeWorkspace",
  "createSession", "resumeSession", "closeSession", "ensureSessionReady", "stopSessionRuntime",
  "restartSessionRuntime", "getSessionAccess", "takeoverSessionOwnership", "listSessions",
  "listSessionSubagents", "readSession", "readSessionMessages", "readSessionDebug", "readSessionEvents",
  "getTaskTokenUsage", "getAppUsageStats", "readWorkspacePresentation", "getPluginReferenceCatalog",
  "getSkillReferenceCatalog", "listPluginUiSurfaces", "listSavedWorkflows", "getSavedWorkflow",
  "listSavedWorkflowRuns", "findSavedWorkflowForRun", "supportsConversationQuoteComment",
  "supportsWorktreeCwd", "supportsExtensionInputSource",
  // attachmentPreviewSourceV4 已由下方只读白名单覆盖，沿用原只读转发和连接校验。
  "previewSessionDeletion", "previewSessionDeletions", "executeSessionDeletion", "measureSessionData",
  "purgeSessionData", "releaseSessionsUnderDirectory", "getPluginMentionItems",
  "sendPrompt", "compactSession", "goalSession",
  "setModel", "setThoughtLevel", "setMode", "sendConversationCommandV4", "queryCommandResult",
  "attachmentBeginV4", "attachmentChunkV4", "attachmentCommitV4", "attachmentAbortV4",
  "setConnectionFlowStateV4", "subscribeConversationV4", "unsubscribeConversationV4", "resyncConversationV4",
  "subscribeSessionsIndexV4", "unsubscribeSessionsIndexV4", "resyncSessionsIndexV4", "reconcileSessionsIndexV4",
  "subscribeWorkspaceConfigV4", "unsubscribeWorkspaceConfigV4", "resyncWorkspaceConfigV4",
  "syncAppRuntimePreferences", "syncDynamicWorkflowUserMode", "syncContextRetrievalConfig",
  ...SESSION_RESIDENT_READONLY_METHODS,
] satisfies Array<keyof IZCodeAgentService>);
const executionEvents = new Set<string>([
  "onDynamicStorageStartupState", "onDynamicSessionEvent", "onDynamicSessionLifecycle",
  "onDynamicConversationFrame", "onDynamicSessionsIndexFrame", "onDynamicWorkspaceConfigFrame",
  "onDynamicContextCompositionChanged", "onDynamicConversationTelemetryFact", "onDynamicModelRequestMetrics",
  "onDynamicPluginStartupDegraded", "onAgentRuntimeRestarted", "onAgentRuntimeLifecycle", "onAgentRuntimeExited",
] satisfies Array<keyof IZCodeAgentService>);

type ExecutionOrigin = "desktop" | "observer" | "internal";
type ExecutionBinding = {
  agent: IZCodeAgentService;
  scope: ReturnType<typeof createZCodeAgentConnectionScope>;
  clientMode: ClientMode;
  origin: ExecutionOrigin;
  listeners: Set<IDisposable>;
  streams: Map<string, (text: string) => void>;
  models: Set<AbortController>;
};

// 修复原因（2026-12-27）：执行通道的白名单不等于每种来源都能调用。只认 open 时核准的
// 身份，既不能从普通挂接释放整目录，也不能用观察端绕过删除或插件工具的入口限制。
function allowsExecution(command: string, origin: ExecutionOrigin, params: unknown): boolean {
  if (workspaceManagement.has(command) || modelCalls.has(command)) return origin !== "observer";
  if (!executionMethods.has(command)) return false;
  switch (command) {
    case "disposeWorkspace":
      return origin === "internal";
    case "takeoverSessionOwnership":
      return origin === "desktop";
    case "releaseSessionsUnderDirectory":
      return origin === "internal";
    case "previewSessionDeletion":
    case "previewSessionDeletions":
    case "executeSessionDeletion":
    case "measureSessionData":
    case "purgeSessionData":
    case "getPluginMentionItems":
      return origin !== "observer";
    case "sendConversationCommandV4":
      return origin !== "observer" || (params as { envelope?: { type?: unknown } } | null)?.envelope?.type !== "deleteSession";
    default:
      return true;
  }
}

function assertLocalExecution(params: unknown, clientMode: ClientMode, command?: string): void {
  const target = params as {
    remoteSessionId?: string;
    workspaceIdentity?: string;
    workspace?: unknown;
    items?: unknown;
    directories?: unknown;
  } | undefined;
  // 批量预检的 workspace 在每一项内；项目测量和清理的目录也各有自己的身份。
  if (command === "previewSessionDeletions" || command === "measureSessionData" || command === "purgeSessionData") {
    const batch = command === "previewSessionDeletions" ? target?.items : target?.directories;
    if (!Array.isArray(batch)) throw new Error("Invalid execution batch");
    for (const item of batch) assertLocalExecution(item, clientMode);
  }
  for (const item of [target, target?.workspace as typeof target]) {
    const identity = item?.workspaceIdentity?.trim();
    if (item?.remoteSessionId != null || (identity && isRemoteWorkspaceIdentity(identity))) {
      throw createSessionResidentError(SESSION_RESIDENT_ERROR_CODES.workspaceMismatch, "Local execution required");
    }
  }
  const trusted = readTrustedZCodeAgentV4Connection(params);
  if (trusted && trusted.clientMode !== clientMode) throw new Error("fault.connection.clientChanged");
}

/** 只安装到 Main 配对的私有 channel。每个来源 Host 一个 bridge，每次物理挂接再独立划分连接。 */
export function createResidentExecutionServer(options: {
  agent: IZCodeAgentService;
  bridge: SessionResidentBridge;
  run: <T>(
    agent: IZCodeAgentService,
    request: () => Promise<T>,
    isCurrent: () => boolean,
    origin: ExecutionOrigin,
    id: number,
  ) => Promise<T>;
  probe: () => Promise<boolean>;
  resources?: IServerChannel;
  bindOwner?: (grant: object, id: number, isCurrent: () => boolean) => void;
  ownsEvent?: (grant: object, id: number) => boolean;
}) {
  const connections = new Map<number, ExecutionBinding>();
  let disposed = false;
  let lastId = 0;
  let revision = 0;
  let operations = 0;
  const get = (id: number) => {
    const entry = connections.get(id);
    if (disposed || !entry) throw new Error("fault.connection.closed");
    return entry;
  };
  const busy = () => operations !== 0 || options.bridge.hasPendingWork() ||
    [...connections.values()].some((entry) => entry.origin !== "internal");
  const remove = async (id: number) => {
    const entry = connections.get(id);
    if (!entry) return;
    connections.delete(id);
    detachSessionResidentAgentService(entry.agent);
    for (const controller of entry.models) controller.abort();
    entry.streams.clear();
    const cleanup = [...entry.listeners].map(async (listener) => listener.dispose());
    const results = await Promise.allSettled([...cleanup, entry.scope.dispose()]);
    const failed = results.filter((item) => item.status === "rejected");
    if (failed.length) throw new AggregateError(failed.map((item) => item.reason), "Execution connection cleanup failed");
  };
  const channel: IServerChannel = {
    async call<T>(_ctx: string, command: string, input: { id: number; args: unknown[]; streamId?: string }, token?: CancellationToken): Promise<T> {
      if (disposed) throw new Error("fault.connection.closed");
      if (command === "$idle") {
        const generation = revision;
        return (!busy() && await options.probe() && !disposed && generation === revision && !busy()) as T;
      }
      const { id, args } = input;
      if (!Number.isSafeInteger(id) || !Array.isArray(args)) throw new Error("Invalid execution request");
      revision++;
      operations++;
      try {
        if (command === "$open") {
          const [clientMode, origin] = args;
          if (id !== lastId + 1 || (origin !== "internal" && origin !== "desktop" && origin !== "observer") ||
              (clientMode !== "desktop-continuous" && clientMode !== "web-remote-replayable") ||
              (origin !== "observer" && clientMode !== "desktop-continuous") || (origin === "internal" && id !== 1)) {
            throw new Error("Invalid execution connection");
          }
          lastId = id;
          const current = () => !disposed && connections.has(id);
          const agent = createSessionResidentAgentService(options.agent, options.bridge, clientMode,
            origin === "internal" ? "host-internal" : "attachment", (grant) => {
              const revision = grant.runtimeRevision;
              if (current()) options.bindOwner?.(grant, origin === "desktop" ? id : 0,
                () => current() && grant.runtimeRevision === revision &&
                  options.bridge.localOwner(grant.target, grant.sessionId) === grant);
            });
          // 只信任下游 Host 的 terminal scope：再加执行端命名空间，防止跨窗替换同名订阅或伪造撤订。
          const scope = createZCodeAgentConnectionScope(agent, {
            clientMode, role: "trusted-host-relay", connectionId: `execution-${randomUUID()}`,
          });
          connections.set(id, { agent, scope, origin, clientMode, listeners: new Set(), streams: new Map(), models: new Set() });
          return undefined as T;
        }
        if (command === "$close") {
          await remove(id);
          return undefined as T;
        }
        const entry = get(id);
        const resources = command.startsWith("$resource.") ? options.resources : undefined;
        if (!resources && !allowsExecution(command, entry.origin, args[0])) throw new Error("fault.connection.hostOnly");
        if (!resources || command.startsWith("$resource.worktrees.")) assertLocalExecution(args[0], entry.clientMode, command);
        return await options.run(entry.agent, async () => {
          if (get(id) !== entry) throw new Error("fault.connection.closed");
          if (resources) return resources.call<T>(entry.origin, command, args, token);
          if (modelCalls.has(command)) {
            const { streamId } = input;
            const emit = streamId ? entry.streams.get(streamId) : undefined;
            if (streamId && (!emit || command !== "generateWorkspaceText")) throw new Error("Unknown execution stream");
            const controller = new AbortController();
            entry.models.add(controller);
            const cancel = token?.onCancellationRequested(() => controller.abort());
            try {
              if (token?.isCancellationRequested) controller.abort();
              controller.signal.throwIfAborted();
              // 修复原因（2026-12-27）：回调和 AbortSignal 只能在本进程重建，取消不得命中另一条连接。
              const params = { ...(args[0] as object), signal: controller.signal, onTextDelta: emit };
              return await Reflect.apply(Reflect.get(entry.scope.service, command), entry.scope.service, [params]) as T;
            } finally {
              cancel?.dispose();
              entry.models.delete(controller);
            }
          }
          // 扩展的合法来源只来自进程内网关。它仍须过 resident owner 门禁，不经过终端握手。
          const service = entry.origin === "internal" && command === "sendConversationCommandV4"
            ? entry.agent : entry.scope.service;
          return Reflect.apply(Reflect.get(service, command), service, args) as Promise<T>;
        }, () => !disposed && connections.get(id) === entry, entry.origin, id);
      } finally {
        operations--;
      }
    },
    listen<T>(_ctx: string, event: string, input: { id: number; args: unknown[] }): Event<T> {
      if (!Array.isArray(input.args)) throw new Error("Invalid execution subscription");
      const { id, args } = input;
      const entry = get(id);
      if (event === "$textDelta" && entry.origin !== "observer" && typeof args[0] === "string") {
        const streamId = args[0];
        return (listener) => {
          if (get(id) !== entry || entry.streams.has(streamId)) throw new Error("Invalid execution stream");
          const emit = (text: string) => {
            if (entry.streams.get(streamId) === emit && !disposed) listener(text as T);
          };
          entry.streams.set(streamId, emit);
          return { dispose() { if (entry.streams.get(streamId) === emit) entry.streams.delete(streamId); } };
        };
      }
      const resources = event.startsWith("$resource.") ? options.resources : undefined;
      const native = nativeEvents.has(event) && entry.origin === "desktop";
      if (!resources && !native && !executionEvents.has(event)) throw new Error("fault.connection.hostOnly");
      assertLocalExecution(args[0], entry.clientMode);
      return (listener) => {
        if (get(id) !== entry) throw new Error("fault.connection.closed");
        // trusted-host-relay 故意不广播原生事件。只在此处对桌面连接重验原始 grant 和页面代。
        const service = native ? entry.agent : entry.scope.service;
        const member = Reflect.get(service, event);
        const subscribe: Event<T> = resources ? resources.listen<T>(entry.origin, event, args)
          : event.startsWith("onDynamic") ? Reflect.apply(member, service, args) : member.bind(service);
        const subscription = subscribe((value) => {
          if (disposed || connections.get(id) !== entry) return;
          if (native) {
            const target = value as ZCodeAgentSessionTarget;
            const grant = options.bridge.localOwner(target, target.sessionId);
            if (!grant || !options.ownsEvent?.(grant, id)) return;
          }
          listener(value);
        });
        const handle = { dispose() { if (entry.listeners.delete(handle)) subscription.dispose(); } };
        entry.listeners.add(handle);
        return handle;
      };
    },
  };
  return {
    channel,
    // 显式退出只等待已进入服务的工作，不能反向等待另一个窗口也先退出。
    hasPendingWork: () => operations !== 0 || options.bridge.hasPendingWork(),
    async dispose() {
      disposed = true;
      const settled = await Promise.allSettled([...connections.keys()].map(remove));
      const failed = settled.filter((result) => result.status === "rejected");
      if (failed.length) throw new AggregateError(failed.map((result) => result.reason), "Execution route cleanup failed");
    },
  };
}

async function callExecutionModel(channel: IChannel, id: number, key: string, input: unknown) {
  const { signal, onTextDelta, ...params } = input as Parameters<IZCodeAgentService["generateWorkspaceText"]>[0];
  signal?.throwIfAborted();
  const cancellation = new CancellationTokenSource();
  const abort = () => cancellation.cancel();
  const streamId = key === "generateWorkspaceText" && onTextDelta ? randomUUID() : undefined;
  let listener: IDisposable | undefined;
  try {
    signal?.addEventListener("abort", abort, { once: true });
    if (streamId && onTextDelta) {
      listener = channel.listen<string>("$textDelta", { id, args: [streamId] })(onTextDelta);
    }
    return await channel.call(key, { id, args: [params], streamId }, cancellation.token);
  } finally {
    listener?.dispose();
    signal?.removeEventListener("abort", abort);
    cancellation.dispose();
  }
}

/** 接入端只选择方法，不判定会话归属。断链永不重放或回退到窗口自己的 Worker。 */
export function createResidentExecutionClient(channel: IChannel, warn: (error: unknown) => void) {
  let nextId = 0;
  return {
    probe: () => channel.call<boolean>("$idle"),
    open(local: IZCodeAgentService, clientMode: ClientMode, origin: ExecutionOrigin) {
      const id = ++nextId;
      let closed = false;
      // ChannelClient 的 Initialize 屏障按登记顺序发送；open 同步发布，不等待首条命令或复制请求队列。
      void channel.call("$open", { id, args: [clientMode, origin] }).catch((error: unknown) => {
        closed = true;
        warn(error);
      });
      const service = new Proxy(local, {
        get(target, key) {
          if (typeof key !== "string") return Reflect.get(target, key);
          if (executionEvents.has(key) || nativeEvents.has(key)) {
            if (nativeEvents.has(key) && origin !== "desktop") return () => () => ({ dispose() {} });
            const event = (args: unknown[]): Event<unknown> => (listener) => {
              if (closed) throw new Error("fault.connection.closed");
              return channel.listen(key, { id, args })((value) => { if (!closed) listener(value); });
            };
            return key.startsWith("onDynamic") ? (...args: unknown[]) => event(args) : event([]);
          }
          if (!executionMethods.has(key) && !workspaceManagement.has(key) && !modelCalls.has(key)) {
            const member = Reflect.get(target, key);
            // 修复原因（2026-12-28）：管理面由窗口复用，直接返回方法会让旧页面在重挂后继续调用它。
            // 复用本连接的关闭事实，在实际调用时检查；Host 回收私有 Agent 不依赖内部连接仍在线。
            if (typeof member !== "function") return member;
            if (key === "disposeAll" || key === "disposeAllAndWait") return origin === "internal" ? member : undefined;
            if (key === "hasActiveCuaOperationTurn") return () => !closed && target.hasActiveCuaOperationTurn?.() === true;
            if (key === "onDynamicPluginOperationProgress") {
              return (operationId: string): Event<unknown> => {
                if (closed) throw new Error("fault.connection.closed");
                const event = target.onDynamicPluginOperationProgress(operationId);
                return (listener) => {
                  if (closed) throw new Error("fault.connection.closed");
                  return event((value) => { if (!closed) listener(value); });
                };
              };
            }
            return (...args: unknown[]) => {
              if (closed) return Promise.reject(new Error("fault.connection.closed"));
              return Reflect.apply(member, target, args);
            };
          }
          return (...args: unknown[]) => {
            if (closed) {
              // 执行侧 scope.dispose 已独立完成同一连接的流控、退订与上传回收。
              if (key.startsWith("unsubscribe") || key === "setConnectionFlowStateV4") return Promise.resolve();
              return Promise.reject(new Error("fault.connection.closed"));
            }
            // 预热没有独占的 Worker；Task adapter 已撤本窗准备，不能清掉其他页面尚未落盘的草稿。
            if (key === "disposeWorkspace" && (args[0] as { releasePreparation?: boolean })?.releasePreparation) {
              return Promise.resolve();
            }
            if (modelCalls.has(key)) return callExecutionModel(channel, id, key, args[0]);
            return channel.call(key, { id, args });
          };
        },
      });
      return {
        id,
        service,
        async dispose() {
          if (closed) return;
          closed = true;
          await channel.call("$close", { id, args: [] });
        },
      };
    },
  };
}

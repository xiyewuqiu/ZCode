// 按 endpoint + workspaceKey 复用的 conversation 连接注册表（引用计数 + keep-warm）
// ——分屏多 pane 跨 workspace 的连接层。
// 同一 endpoint 同一 workspace 的多个 pane 共享一条 transport + 一个 SessionDataLayer
// （同 session 多 pane 由 layer 内 per-topic refCount 单订阅收口，不触发 CLI
// (connectionId, topic) 重订阅替换）。与 sessionsIndexRegistry 同构，多两点：
// - 30s keep-warm：refCount 归零不立即 dispose（防 pane 关/开、布局调整抖动）；
// - agentService 换代：远程条目保持 layer/transport 身份并单向切换最新 proxy；
//   本地 __base__ 用新 service 重建条目。
import type { IZCodeAgentService } from "@zcode/services";
import {
  createAgentConversationTransport,
  resolveAgentConversationWorkspace,
} from "@/v4/agentConversationTransport.js";
import { remoteAgentServiceGeneration } from "@/lib/remoteAgentServiceGeneration.js";
import { ReplaceableConversationTransport } from "@/v4/replaceableConversationTransport.js";
import { SessionDataLayer } from "@/v4/sessionDataLayer.js";
import type { ConversationTransport } from "@/v4/transport.js";
import { logger } from "@/logger.js";

/** 注册表需要的 agentService 窄面（= conversation transport 的依赖面，便于测试注入）。 */
export type WorkspaceConnectionAgentService = Pick<
  IZCodeAgentService,
  | "helloConversationV4"
  | "initializeConversationV4"
  | "subscribeConversationV4"
  | "resyncConversationV4"
  | "unsubscribeConversationV4"
  | "sendConversationCommandV4"
  | "queryConversationCommandsV4"
  | "conversationRowsRangeV4"
  | "conversationPlansV4"
  | "conversationWorkflowRunEventsV4"
  | "conversationWorkflowRunsV4"
  | "conversationWorkflowRunArtifactsV4"
  | "conversationWorkflowRunArtifactDataV4"
  | "conversationWorkflowRunArtifactReadV4"
  | "conversationWorkflowRunWorkspaceV4"
  | "conversationWorkflowRunNodeResultV4"
  | "conversationFileChangesV4"
  | "conversationFileRewindPreviewV4"
  | "attachmentBeginV4"
  | "attachmentChunkV4"
  | "attachmentCommitV4"
  | "attachmentAbortV4"
  | "attachmentPreviewSourceV4"
  | "attachmentReadV4"
  | "getSessionLifecycle"
  | "onDynamicSessionLifecycle"
  | "onDynamicConversationFrame"
  | "onAgentRuntimeRestarted"
>;

export interface WorkspaceConnectionScope {
  /** = pane 绑定的 primary workspace（连接路由键）。 */
  workspacePath: string;
  workspaceIdentity?: string;
  /** endpoint 维度：remote shard 的 remoteSessionId；缺省 = 本机 __base__。 */
  remoteSessionId?: string;
}

/** pane 持有的连接租约；release 幂等。 */
/**
 * useSavedWorkflowLauncher 的推断返回类型包含 lease，声明生成要求保留可命名的导出。
 * @lintignore
 */
export interface WorkspaceConnectionLease {
  readonly layer: SessionDataLayer;
  readonly transport: ConversationTransport;
  /** React commit 后激活本租约携带的远程 service；本地租约为 no-op。 */
  activateRemoteService(): void;
  release(): void;
}

interface RegistryEntry {
  key: string;
  agentService: WorkspaceConnectionAgentService;
  /** 代理对象可被同一 endpoint 的新 attachment 复用，不能只比较对象身份。 */
  isCurrent: () => boolean;
  /** 只封本代物理连接，不取消执行端已受理的命令。 */
  lifetime: AbortController;
  transport: ConversationTransport;
  layer: SessionDataLayer;
  refCount: number;
  keepWarmTimer: ReturnType<typeof setTimeout> | null;
  disposed: boolean;
}

const registry = new Map<string, RegistryEntry>();

/** 本机 endpoint 的保留键（与 sessionsIndexRegistry / task list shardKey 口径一致）。 */
export const LOCAL_WORKSPACE_CONNECTION_ENDPOINT = "__base__";

/** 引用归零后延迟释放窗口（ms）；与 SessionDataLayer keep-warm 同标度。 */
export const WORKSPACE_CONNECTION_KEEP_WARM_MS = 30_000;

/** 连接复用键 = endpoint + workspace identity（identity 优先，否则 path）。 */
export function buildWorkspaceConnectionKey(scope: WorkspaceConnectionScope): string {
  const workspaceKey = scope.workspaceIdentity?.trim() || scope.workspacePath;
  const endpoint = scope.remoteSessionId?.trim() || LOCAL_WORKSPACE_CONNECTION_ENDPOINT;
  return JSON.stringify([endpoint, workspaceKey]);
}

function disposeEntry(entry: RegistryEntry): void {
  if (entry.disposed) return;
  entry.disposed = true;
  if (entry.keepWarmTimer !== null) {
    clearTimeout(entry.keepWarmTimer);
    entry.keepWarmTimer = null;
  }
  // 正常释放时先让原 layer 同步摘路由并退订；换代时旧 lifetime 已封闭，只清本地资源。
  try {
    entry.layer.dispose();
  } finally {
    entry.lifetime.abort();
  }
}

function releaseEntry(entry: RegistryEntry): void {
  // Lease release 自身幂等；这里再挡一层，避免旧 entry 已被 keep-warm/换代清场后
  // 迟到 cleanup 把 refCount 减成负数并重新挂一枚永远没人清理的 timer。
  if (entry.disposed || entry.refCount <= 0) return;
  entry.refCount -= 1;
  if (entry.refCount > 0) {
    logger.lifecycle.info("v4 workspace connection lease released", {
      event: "v4.workspace_connection.release",
      key: entry.key,
      module: "ui.v4.workspace_connection_registry",
      refCount: entry.refCount,
      status: "completed",
    });
    return;
  }
  if (registry.get(entry.key) !== entry) {
    // 已被换代移出注册表：没有新消费者会再命中它，立即清场。
    disposeEntry(entry);
    logger.lifecycle.info("v4 stale workspace connection disposed", {
      event: "v4.workspace_connection.stale_disposed",
      key: entry.key,
      module: "ui.v4.workspace_connection_registry",
      refCount: 0,
      status: "completed",
    });
    return;
  }
  // 关 pane ≠ 停 session：延迟退订，防布局抖动期间反复建连/退订。
  const timer = setTimeout(() => {
    if (
      entry.disposed ||
      entry.refCount !== 0 ||
      entry.keepWarmTimer !== timer ||
      registry.get(entry.key) !== entry
    ) return;
    registry.delete(entry.key);
    entry.keepWarmTimer = null;
    disposeEntry(entry);
    logger.lifecycle.info("v4 workspace connection keep-warm expired", {
      event: "v4.workspace_connection.keep_warm_expired",
      key: entry.key,
      module: "ui.v4.workspace_connection_registry",
      refCount: 0,
      status: "completed",
    });
  }, WORKSPACE_CONNECTION_KEEP_WARM_MS);
  entry.keepWarmTimer = timer;
  logger.lifecycle.info("v4 workspace connection lease released", {
    event: "v4.workspace_connection.release",
    keepWarmMs: WORKSPACE_CONNECTION_KEEP_WARM_MS,
    key: entry.key,
    module: "ui.v4.workspace_connection_registry",
    refCount: 0,
    status: "keep_warm",
  });
}

/**
 * 取/建某 endpoint+workspace 的共享 conversation 连接，refCount++。
 * agentService 由调用方（V4PaneConversationProvider 经 useWorkspaceServicesResolution）解析；
 * 调用方只在 local-ready / remote-ready 时进入本层。remote-waiting 不会拿断连代理
 * 创建 registry entry，同时仍禁止回落 base services 或为 pane 另起独立 runtime。
 */
export function acquireWorkspaceConnection(
  scope: WorkspaceConnectionScope,
  agentService: WorkspaceConnectionAgentService,
  createLocalMediaPreviewUrl?: (path: string) => string,
): WorkspaceConnectionLease {
  const binding = resolveAgentConversationWorkspace(agentService, scope);
  const { workspace } = binding;
  const key = buildWorkspaceConnectionKey(workspace);
  // 快照留屏期间可能仍握着失联代理。它既不能借同键的新租约发送，也不能占住新连接的键。
  const registered = registry.get(key);
  const incomingServiceGeneration = remoteAgentServiceGeneration(agentService);
  const isRemote = Boolean(workspace.remoteSessionId || workspace.workspaceIdentity);
  // service 对象的首次登记顺序不是 attachment 顺序。若原 attachment 已撤销，
  // 当前权威绑定即使重新使用较早的代理也必须能激活；旧租约本身仍要通过 binding.isCurrent。
  const current = binding.isCurrent() && (!isRemote || !registered || !registered.isCurrent() ||
    incomingServiceGeneration >= remoteAgentServiceGeneration(registered.agentService));
  const existing = current ? registered : undefined;
  let entry: RegistryEntry;
  if (existing && (existing.agentService === agentService || isRemote)) {
    existing.refCount += 1;
    if (existing.keepWarmTimer !== null) {
      clearTimeout(existing.keepWarmTimer);
      existing.keepWarmTimer = null;
    }
    entry = existing;
    logger.lifecycle.info("v4 workspace connection reused", {
      event: "v4.workspace_connection.reused",
      isRemote,
      key,
      module: "ui.v4.workspace_connection_registry",
      refCount: entry.refCount,
      serviceGeneration: incomingServiceGeneration,
      status: "completed",
    });
  } else {
    if (existing) {
      // 本地 __base__ service 换代：旧条目失效移出；
      // 无人持有则立即清场，有人持有则由其末位 release 清场。
      registry.delete(key);
      existing.lifetime.abort();
      if (existing.refCount <= 0) {
        disposeEntry(existing);
      }
    }
    const lifetime = new AbortController();
    // 旧视图的 effect 仍会 acquire。只封物理连接，让订阅按正常错误路径失败；
    // 直接 dispose layer 会在挂载时同步抛错，连断开提示都无法渲染。
    if (!current) lifetime.abort();
    const initialTransport = createAgentConversationTransport(
      agentService,
      {
        ...workspace,
        ...(createLocalMediaPreviewUrl && !isRemote ? { createLocalMediaPreviewUrl } : {}),
      },
      lifetime.signal,
    );
    const transport = isRemote
      ? new ReplaceableConversationTransport(initialTransport)
      : initialTransport;
    entry = {
      key,
      agentService,
      isCurrent: binding.isCurrent,
      lifetime,
      transport,
      layer: new SessionDataLayer({
        transport,
        currentConnection: () => entry.isCurrent() ? entry.lifetime.signal : null,
      }),
      refCount: 1,
      keepWarmTimer: null,
      disposed: false,
    };
    if (current) registry.set(key, entry);
    logger.lifecycle.info("v4 workspace connection created", {
      event: "v4.workspace_connection.created",
      isRemote,
      key,
      module: "ui.v4.workspace_connection_registry",
      refCount: 1,
      serviceGeneration: incomingServiceGeneration,
      status: "completed",
    });
  }

  let released = false;
  return {
    layer: entry.layer,
    transport: entry.transport,
    activateRemoteService: () => {
      if (
        released ||
        !isRemote ||
        entry.disposed ||
        registry.get(key) !== entry ||
        !binding.isCurrent() ||
        (entry.isCurrent() && (entry.agentService === agentService ||
          incomingServiceGeneration < remoteAgentServiceGeneration(entry.agentService)))
      ) {
        return;
      }
      // acquire 会在 React render 中执行；若此处同步 replace，会经
      // runtimeRestart listener 更新外部 store 并发起 RPC。租约只捕获候选 service，
      // 由 Provider 在 commit 阶段显式激活，同时保持 generation 单向切换。
      if (!(entry.transport instanceof ReplaceableConversationTransport)) {
        throw new Error("远程 conversation registry 条目缺少可换代 transport");
      }
      const lifetime = new AbortController();
      const next = createAgentConversationTransport(agentService, workspace, lifetime.signal);
      // 先封旧请求，再切换 attachment 判据，最后才广播重连；同代其他 pane 激活时即为 no-op。
      entry.lifetime.abort();
      entry.lifetime = lifetime;
      entry.agentService = agentService;
      entry.isCurrent = binding.isCurrent;
      entry.transport.replace(next);
    },
    release: () => {
      if (released) return;
      released = true;
      releaseEntry(entry);
    },
  };
}

/** 仅测试/诊断用：当前注册的连接条目数（不含已换代失效、待存量租约释放的旧条目）。 */
export function workspaceConnectionRegistrySize(): number {
  return registry.size;
}

/** 永久删除不能等待 keep-warm；只清同一 endpoint + workspace 的对应会话。 */
export function forgetWorkspaceConversation(
  scope: WorkspaceConnectionScope,
  sessionId: string,
): void {
  registry.get(buildWorkspaceConnectionKey(scope))?.layer.forget(sessionId);
}

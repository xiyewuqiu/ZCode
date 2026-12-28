/**
 * Host-owned remote transport and logical-session registry.
 *
 * The registry owns connection generations and workspace routing facts only;
 * remote task/session authority stays in the connected Host/Source services.
 * Main receives descriptors through the Host boundary rather than this module.
 */
/* eslint-disable max-lines -- 所有 transport 生命周期共享同一个 registry 状态机，必须原子演进。 */
import {
  buildSshRemoteHostKey,
  buildServerRemoteWorkspaceIdentity,
  normalizeRemoteConnectionError,
  parseRemoteWorkspaceIdentity,
  resolveWorkspaceKey,
  stripRemoteTargetSecrets,
  type RemoteTarget,
  type SourceServerArtifactPolicy,
  type WorkspacePurpose,
  type WindowHostAttachmentScope,
  type WindowHostRemoteWorkspaceDescriptor,
} from "@zcode/shared";

export interface WindowRemoteAssetDirs {
  mockCdnDir?: string;
  remoteCdnBaseUrl?: string;
  remoteCdnBaseUrls?: string[];
  remoteCacheDir?: string;
  sourceServerArtifactPolicy?: SourceServerArtifactPolicy;
}

export interface WindowRemoteConnectionCloseEvent {
  exitCode: number | null;
  signal: string | null;
  error?: string;
  recoverable?: boolean;
  recoveryAttempt?: number;
  recoveryLimit?: number;
  recoveryBudgetExhausted?: boolean;
  reasonCode?: string;
  retryable?: boolean;
}

export interface WindowRemoteConnectionHandle<TServices, TCapabilities = never> {
  services: TServices;
  reusedConnectionTarget?: RemoteTarget;
  capabilities?: TCapabilities;
  dispose(): void | Promise<void>;
  onDidClose?(listener: (event: WindowRemoteConnectionCloseEvent) => void): {
    dispose(): void;
  };
  /** 同一 Source transport 自动重连完成；services/capabilities getter 已切到新连接。 */
  onDidReconnect?(listener: () => void): { dispose(): void };
}

export interface WindowRemoteConnectionConnectRequest {
  membershipIntent?: "add" | "retain";
  existingSourceServerId?: string;
  target: RemoteTarget;
  remoteAssets: WindowRemoteAssetDirs;
  signal: AbortSignal;
  confirmSourceServerInstall?: boolean;
}

export type WindowRemoteConnectionState =
  | "connecting"
  | "online"
  | "closing"
  | "failed"
  | "disconnected";

export interface WindowRemoteLogicalSessionSnapshot {
  sourceServerId?: string;
  remoteSessionId: string;
  requestId: string;
  target: RemoteTarget;
  workspacePath?: string;
  workspaceIdentity?: string;
  workspacePurpose?: WorkspacePurpose;
  generation: number;
  state: WindowRemoteConnectionState;
  sourceAvailability: "online" | "offline";
}

export class WindowRemoteConnectCancelledError extends Error {
  public readonly code = "remote-connection-canceled";
  constructor() {
    super("远程连接已取消");
    this.name = "WindowRemoteConnectCancelledError";
  }
}

export class WindowRemoteConnectionUnavailableError extends Error {
  constructor(_remoteSessionId: string) {
    // 修复原因（2026-12-27）：连接代际失效时旧实现把 remoteSessionId 直接暴露给用户，既不帮助恢复，也把内部路由细节带进了错误提示。
    super("远程连接暂时不可用，请重新连接");
    this.name = "WindowRemoteConnectionUnavailableError";
  }
}

interface ConnectionEntry<TServices, TCapabilities> {
  key: string;
  sourceServerId?: string;
  target: RemoteTarget;
  state: WindowRemoteConnectionState;
  abortController: AbortController;
  sessions: Set<string>;
  sourceWaiters: number;
  ready: Promise<WindowRemoteConnectionHandle<TServices, TCapabilities>>;
  handle?: WindowRemoteConnectionHandle<TServices, TCapabilities>;
  closeSubscription?: { dispose(): void };
  reconnectSubscription?: { dispose(): void };
  reconnectFlight?: Promise<void>;
  /** 逻辑换代在途时收到的新 Source reconnect；必须串行补跑，不能被在途 flight 吃掉。 */
  pendingReconnectAttempt?: number;
  replacementRetryTimer?: ReturnType<typeof setTimeout>;
  /** handle.services 是随物理重连变化的 getter，不能用 wrapper 引用代替这次上线的服务实例。 */
  onlineServices?: TServices;
  replacement?: {
    previous: LogicalSession<TServices, TCapabilities>;
    current: LogicalSession<TServices, TCapabilities>;
    controller: AbortController;
  };
  closePhase: "none" | "recovering" | "terminal";
  lastRecoveryAttemptNotified?: number;
  recoveryReady?: Promise<void>;
  recoveryFailure?: Error;
  resolveRecovery?: () => void;
  rejectRecovery?: (error: Error) => void;
  disposePromise?: Promise<void>;
  disposed: boolean;
  transitionEpoch: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  idleReason: string;
  runningTaskCountByWorkspaceKey: Map<string, number>;
  workspaceRuntimeByKey: Map<string, WorkspaceRuntimeState>;
}

class WindowRemoteConnectionTransitionStaleError extends Error {
  public constructor() {
    super("远程连接状态已在异步操作期间换代");
    this.name = "WindowRemoteConnectionTransitionStaleError";
  }
}

interface RemoteWorkspaceContext {
  workspacePath: string;
  workspaceIdentity?: string;
  /** 连接代只用于路由/释放，不作为 workspace 持久键。 */
  remoteSessionId?: string;
}

interface WorkspaceRuntimeState {
  context: RemoteWorkspaceContext;
  generation: number;
  pendingReleaseGeneration?: number;
  releaseInFlight?: Promise<void>;
}

interface LogicalSession<TServices, TCapabilities> {
  sourceServerId?: string;
  remoteSessionId: string;
  requestId: string;
  target: RemoteTarget;
  workspacePath?: string;
  workspaceIdentity?: string;
  workspacePurpose?: WorkspacePurpose;
  routeWorkspaceIdentity?: string;
  generation: number;
  state: WindowRemoteConnectionState;
  sourceAvailability: "online" | "offline";
  entry: ConnectionEntry<TServices, TCapabilities>;
  workspaceKey?: string;
  workspaceGeneration?: number;
  workspaceReady: Promise<void>;
  workspaceReadyState: "pending" | "ready" | "failed";
  /** 后继 bind、断连和最终释放同步撤销未提交的绑定，旧异步回调不得再写回。 */
  cancelBinding?: (() => void) & { previousWorkspaceKey?: string };
  cancelled: boolean;
  rejectCancellation: (error: Error) => void;
  replacementError?: ReturnType<typeof normalizeRemoteConnectionError>;
  cancellation: Promise<never>;
}

function normalizeWslSegment(value: string | undefined): string {
  return value?.trim() || "<default>";
}

function normalizeServerConnectionUrl(value: string): string {
  try {
    const url = new URL(value.trim());
    if (url.protocol === "ws:") url.protocol = "http:";
    if (url.protocol === "wss:") url.protocol = "https:";
    url.search = "";
    url.hash = "";
    const path = url.pathname.replace(/\/+$/u, "");
    url.pathname = path.endsWith("/ws/host")
      ? path.slice(0, -"/ws/host".length) || "/"
      : path.endsWith("/ws")
        ? path.slice(0, -"/ws".length) || "/"
        : path || "/";
    return url.toString().replace(/\/$/u, "");
  } catch {
    return value.trim().replace(/\/+$/u, "");
  }
}

function buildConnectionKey(target: RemoteTarget): string {
  switch (target.kind) {
    case "ssh":
      return `ssh:${buildSshRemoteHostKey(target)}`;
    case "wsl":
      return `wsl:${normalizeWslSegment(target.distro)}\0${normalizeWslSegment(target.user)}`;
    case "docker":
      return `docker:${target.container.trim()}`;
    case "server":
      return `server:${target.serverId?.trim() || normalizeServerConnectionUrl(target.url)}`;
  }
}

function toSessionSnapshot<TServices, TCapabilities>(
  session: LogicalSession<TServices, TCapabilities>,
): WindowRemoteLogicalSessionSnapshot {
  return {
    ...(session.sourceServerId ? { sourceServerId: session.sourceServerId } : {}),
    remoteSessionId: session.remoteSessionId,
    requestId: session.requestId,
    target: stripRemoteTargetSecrets(session.target),
    ...(session.workspacePath ? { workspacePath: session.workspacePath } : {}),
    ...(session.workspaceIdentity ? { workspaceIdentity: session.workspaceIdentity } : {}),
    ...(session.workspacePurpose ? { workspacePurpose: session.workspacePurpose } : {}),
    generation: session.generation,
    state: session.state,
    sourceAvailability: session.sourceAvailability,
  };
}

export function createWindowRemoteConnectionRegistry<TServices, TCapabilities = never>(options: {
  connect: (
    request: WindowRemoteConnectionConnectRequest,
  ) => Promise<WindowRemoteConnectionHandle<TServices, TCapabilities>>;
  createId: () => string;
  onConnectionChanged?: () => void;
  onSessionClosed?: (event: WindowRemoteConnectionCloseEvent & { remoteSessionId: string }) => void;
  onSessionReconnected?: (event: {
    previous: WindowRemoteLogicalSessionSnapshot;
    current: WindowRemoteLogicalSessionSnapshot;
    services: TServices;
    isCurrent: () => boolean;
    commit: () => boolean;
  }) => void | Promise<void>;
  onSessionReconnectError?: (error: unknown) => void;
  releaseWorkspace?: (services: TServices, context: RemoteWorkspaceContext) => Promise<void>;
  onWorkspaceReleaseError?: (context: RemoteWorkspaceContext, error: unknown) => void;
  resolveSourceServerId?: (
    handle: WindowRemoteConnectionHandle<TServices, TCapabilities>,
  ) => string | undefined;
  shouldKeepConnectionAlive?: (
    handle: WindowRemoteConnectionHandle<TServices, TCapabilities>,
  ) => boolean;
  prepareWorkspaceIdentity?: (
    handle: WindowRemoteConnectionHandle<TServices, TCapabilities>,
    input: {
      sourceServerId: string;
      remoteSessionId: string;
      workspacePath: string;
      stableWorkspaceIdentity: string;
      routeWorkspaceIdentity?: string;
      signal?: AbortSignal;
    },
  ) => Promise<void>;
  wslIdleTtlMs?: number;
  logicalReplacementRetryDelaysMs?: readonly number[];
}) {
  const entriesByKey = new Map<string, ConnectionEntry<TServices, TCapabilities>>();
  const entriesBySourceServerId = new Map<string, ConnectionEntry<TServices, TCapabilities>>();
  const sessionsById = new Map<string, LogicalSession<TServices, TCapabilities>>();
  const pendingSessionsByRequestId = new Map<string, LogicalSession<TServices, TCapabilities>>();
  let disposed = false;
  let disposePromise: Promise<void> | null = null;
  const wslIdleTtlMs = options.wslIdleTtlMs ?? 60_000;
  const logicalReplacementRetryDelaysMs =
    options.logicalReplacementRetryDelaysMs ?? ([500, 1_000, 2_000] as const);

  function shouldKeepConnectionAlive(entry: ConnectionEntry<TServices, TCapabilities>): boolean {
    return Boolean(entry.handle && options.shouldKeepConnectionAlive?.(entry.handle));
  }

  function removeEntryOwners(entry: ConnectionEntry<TServices, TCapabilities>): void {
    for (const [key, owner] of entriesByKey) {
      if (owner === entry) entriesByKey.delete(key);
    }
    if (entry.sourceServerId && entriesBySourceServerId.get(entry.sourceServerId) === entry) {
      entriesBySourceServerId.delete(entry.sourceServerId);
    }
  }

  function canOwnManagedSource(entry: ConnectionEntry<TServices, TCapabilities>): boolean {
    return (
      !entry.disposed &&
      !entry.abortController.signal.aborted &&
      (entry.state === "connecting" ||
        entry.state === "online" ||
        (entry.state === "disconnected" &&
          entry.closePhase === "recovering" &&
          shouldKeepConnectionAlive(entry)))
    );
  }

  function assignSessionToSourceOwner(
    session: LogicalSession<TServices, TCapabilities>,
    owner: ConnectionEntry<TServices, TCapabilities>,
    sourceServerId: string,
  ): void {
    session.entry = owner;
    session.target = owner.target;
    session.state = owner.state === "online" ? "online" : owner.state;
    session.sourceAvailability = owner.state === "online" ? "online" : "offline";
    applyStableWorkspaceIdentity(session, sourceServerId);
  }

  /**
   * Source 身份已知后，logical session 的 workspace identity/workspaceKey 只允许是
   * `remote:server:<sourceServerId>:<path>`；调用方传入的 route identity 只保留为 routeWorkspaceIdentity。
   * 握手上线、Source owner 转交、在线 entry 直接 join 三条路径必须共用这一处规则。
   */
  function applyStableWorkspaceIdentity(
    session: LogicalSession<TServices, TCapabilities>,
    sourceServerId: string,
  ): void {
    session.sourceServerId = sourceServerId;
    if (!session.workspacePath) return;
    session.routeWorkspaceIdentity ??= session.workspaceIdentity;
    session.workspaceIdentity = buildServerRemoteWorkspaceIdentity({
      serverId: sourceServerId,
      workspacePath: session.workspacePath,
    });
    session.workspaceKey = resolveWorkspaceKey({
      workspacePath: session.workspacePath,
      workspaceIdentity: session.workspaceIdentity,
    });
  }

  function subscribeEntryHandle(
    entry: ConnectionEntry<TServices, TCapabilities>,
    handle: WindowRemoteConnectionHandle<TServices, TCapabilities>,
  ): void {
    entry.handle = handle;
    entry.onlineServices = handle.services;
    // 手动接管后，旧 transport 已排队的通知仍可能到达；不能让它断开或重挂新连接。
    entry.closeSubscription = handle.onDidClose?.((event) => {
      if (entry.handle === handle && !entry.disposed) handleConnectionClosed(entry, event);
    });
    entry.reconnectSubscription = handle.onDidReconnect?.(() => {
      if (entry.handle === handle && !entry.disposed) handleConnectionReconnected(entry);
    });
  }

  function takeOverDisconnectedSourceOwner(
    provisional: ConnectionEntry<TServices, TCapabilities>,
    owner: ConnectionEntry<TServices, TCapabilities>,
    handle: WindowRemoteConnectionHandle<TServices, TCapabilities>,
    sourceServerId: string,
  ): void {
    const previousHandle = owner.handle;
    owner.closeSubscription?.dispose();
    owner.closeSubscription = undefined;
    owner.reconnectSubscription?.dispose();
    owner.reconnectSubscription = undefined;
    if (owner.replacementRetryTimer) {
      clearTimeout(owner.replacementRetryTimer);
      owner.replacementRetryTimer = undefined;
    }
    owner.target = handle.reusedConnectionTarget ?? provisional.target;
    // 原线路可能已被另一个 Source 占用，只迁移到已完成同源握手的新 key，不抢回原线路。
    if (entriesByKey.get(owner.key) !== owner) owner.key = provisional.key;
    subscribeEntryHandle(owner, handle);

    for (const remoteSessionId of Array.from(provisional.sessions)) {
      const session = sessionsById.get(remoteSessionId);
      if (!session || session.entry !== provisional) continue;
      provisional.sessions.delete(remoteSessionId);
      owner.sessions.add(remoteSessionId);
      assignSessionToSourceOwner(session, owner, sourceServerId);
      // 当前 request 只是 recovery waiter，不能被 replaceDisconnectedSessions 当成上一代
      // logical owner 再换代一次；恢复完成后它会 join 真正的 replacement session。
      session.state = "connecting";
    }
    removeEntryOwners(provisional);
    entriesByKey.set(provisional.key, owner);
    provisional.handle = undefined;
    // 接管与发布必须在同一个同步段；若先等待旧 handle 释放，期间新 handle 的 close 会被迟到上线覆盖。
    handleConnectionReconnected(owner);
    void Promise.all([disposeSupersededEntryTransport(provisional), previousHandle?.dispose()])
      .catch((error) => options.onSessionReconnectError?.(error));
  }

  function promoteOrJoinSourceOwner(
    entry: ConnectionEntry<TServices, TCapabilities>,
    handle: WindowRemoteConnectionHandle<TServices, TCapabilities>,
    sourceServerId: string,
  ): ConnectionEntry<TServices, TCapabilities> {
    entry.sourceServerId = sourceServerId;
    const existing = entriesBySourceServerId.get(sourceServerId);
    if (
      existing &&
      existing !== entry &&
      existing.state === "disconnected" &&
      existing.handle &&
      !existing.disposed
    ) {
      // Bug 原因：terminal close 的 canonical entry 仍持有离线 logical session；旧判断
      // 只允许 recovering entry 接管，导致新握手覆盖 Source owner 却丢掉 A→B 的上一代。
      // terminal 只表示旧 transport 已不可恢复，不表示 logical session 可以删除；必须先
      // 由新同 Source handshake 接管 canonical entry，再让 replacement CAS 收口。
      takeOverDisconnectedSourceOwner(entry, existing, handle, sourceServerId);
      return existing;
    }
    if (!existing || existing === entry || !canOwnManagedSource(existing)) {
      entriesBySourceServerId.set(sourceServerId, entry);
      return entry;
    }

    // Bug 根因：route entry 在握手后曾直接成为 online owner，导致同一 Source 的多个
    // Profile 各自持有 logical wrapper。握手得到稳定身份后，竞争失败的 provisional
    // entry 必须在发布 online 前把 waiter/session 转交给 canonical Source entry。
    for (const remoteSessionId of Array.from(entry.sessions)) {
      const session = sessionsById.get(remoteSessionId);
      if (!session || session.entry !== entry) continue;
      entry.sessions.delete(remoteSessionId);
      existing.sessions.add(remoteSessionId);
      assignSessionToSourceOwner(session, existing, sourceServerId);
    }
    removeEntryOwners(entry);
    entriesByKey.set(entry.key, existing);
    // 归并与订阅同一同步段完成，旧 wrapper 的释放失败不能把已转交的 waiter 一并判失败。
    void disposeSupersededEntryTransport(entry).catch((error) => options.onSessionReconnectError?.(error));
    return existing;
  }

  function clearIdleTimer(entry: ConnectionEntry<TServices, TCapabilities>): void {
    if (!entry.idleTimer) {
      return;
    }
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }

  function hasRunningTasks(entry: ConnectionEntry<TServices, TCapabilities>): boolean {
    return Array.from(entry.runningTaskCountByWorkspaceKey.values()).some((count) => count > 0);
  }

  function beginRecovery(entry: ConnectionEntry<TServices, TCapabilities>): void {
    if (entry.recoveryReady) return;
    entry.recoveryFailure = undefined;
    entry.recoveryReady = new Promise<void>((resolve, reject) => {
      entry.resolveRecovery = resolve;
      entry.rejectRecovery = reject;
    });
    // 无手动 waiter 时终态拒绝也不得变成 unhandled rejection。
    void entry.recoveryReady.catch(() => undefined);
  }

  // 修复原因（2026-12-28）：原 recoveryReady 等到整台 Source 全部重试完才结算。
  // 沿用同一等待槽，每次交接唤醒后按工作区重查，不为目录另建队列或完成水位。
  function notifyRecoveryProgress(entry: ConnectionEntry<TServices, TCapabilities>): void {
    if (!entry.recoveryReady) return;
    entry.resolveRecovery?.();
    entry.recoveryReady = undefined;
    beginRecovery(entry);
  }

  function completeRecovery(entry: ConnectionEntry<TServices, TCapabilities>): void {
    entry.resolveRecovery?.();
    entry.recoveryReady = undefined;
    entry.resolveRecovery = undefined;
    entry.rejectRecovery = undefined;
    entry.closePhase = "none";
    entry.lastRecoveryAttemptNotified = undefined;
    entry.recoveryFailure = undefined;
  }

  function notifyEntrySessionsClosed(
    entry: ConnectionEntry<TServices, TCapabilities>,
    event: WindowRemoteConnectionCloseEvent,
  ): void {
    for (const remoteSessionId of entry.sessions) {
      const session = sessionsById.get(remoteSessionId);
      if (!session || pendingSessionsByRequestId.get(session.requestId) === session) continue;
      options.onSessionClosed?.({ remoteSessionId, ...event });
    }
  }

  function failRecovery(entry: ConnectionEntry<TServices, TCapabilities>, error: Error): void {
    entry.recoveryFailure = error;
    entry.rejectRecovery?.(error);
    entry.recoveryReady = undefined;
    entry.resolveRecovery = undefined;
    entry.rejectRecovery = undefined;
  }

  function createRecoveryFailure(
    entry: ConnectionEntry<TServices, TCapabilities>,
    event: WindowRemoteConnectionCloseEvent,
  ): Error {
    const error = new Error(event.error || `Remote connection recovery exhausted: ${entry.key}`);
    if (event.reasonCode) Object.assign(error, { code: event.reasonCode });
    if (event.retryable !== undefined) Object.assign(error, { retryable: event.retryable });
    if (event.recoveryAttempt !== undefined) {
      Object.assign(error, { recoveryAttempt: event.recoveryAttempt });
    }
    if (event.recoveryLimit !== undefined) {
      Object.assign(error, { recoveryLimit: event.recoveryLimit });
    }
    return error;
  }

  function cancelReplacement(entry: ConnectionEntry<TServices, TCapabilities>): void {
    // Controller 首个快照可能一直等旧 RPC。先撤销 canCommit，再取消本次等待；旧 owner 从未摘除，
    // 不需要按快照回填，也就不会在显式 detach 后复活已释放的 session。
    const replacement = entry.replacement;
    entry.replacement = undefined;
    replacement?.controller.abort();
  }

  function ownsSource(entry: ConnectionEntry<TServices, TCapabilities>): boolean {
    return !disposed && !entry.disposed && entriesByKey.get(entry.key) === entry &&
      (!entry.sourceServerId || entriesBySourceServerId.get(entry.sourceServerId) === entry);
  }

  function listDisconnectedSessions(
    entry: ConnectionEntry<TServices, TCapabilities>,
  ): LogicalSession<TServices, TCapabilities>[] {
    return [...entry.sessions]
      .map((remoteSessionId) => sessionsById.get(remoteSessionId))
      .filter(
        (session): session is LogicalSession<TServices, TCapabilities> =>
          Boolean(session) &&
          session?.state === "disconnected" &&
          session.replacementError?.retryable !== false &&
          pendingSessionsByRequestId.get(session.requestId) !== session,
      );
  }

  function isCurrentRecoveryReplacement(
    entry: ConnectionEntry<TServices, TCapabilities>,
    current: LogicalSession<TServices, TCapabilities>,
    transitionEpoch: number,
  ): boolean {
    const replacement = entry.replacement;
    return (
      ownsSource(entry) &&
      entry.transitionEpoch === transitionEpoch &&
      entry.state === "online" &&
      entry.handle?.services === entry.onlineServices &&
      replacement?.current === current &&
      sessionsById.get(replacement.previous.remoteSessionId) === replacement.previous &&
      replacement.previous.generation + 1 === current.generation
    );
  }

  function sessionOwnsWorkspace(
    session: LogicalSession<TServices, TCapabilities>,
    entry: ConnectionEntry<TServices, TCapabilities>,
    workspaceKey: string,
  ): boolean {
    return (
      !session.cancelled &&
      session.entry === entry &&
      session.workspaceKey === workspaceKey &&
      sessionsById.get(session.remoteSessionId) === session
    );
  }

  function hasOtherWorkspaceOwner(
    entry: ConnectionEntry<TServices, TCapabilities>,
    workspaceKey: string,
    excludedRemoteSessionId: string,
  ): boolean {
    return Array.from(sessionsById.values()).some(
      (candidate) =>
        candidate.remoteSessionId !== excludedRemoteSessionId &&
        sessionOwnsWorkspace(candidate, entry, workspaceKey),
    );
  }

  function startWorkspaceRelease(
    entry: ConnectionEntry<TServices, TCapabilities>,
    workspaceKey: string,
    state: WorkspaceRuntimeState,
    generation: number,
  ): Promise<void> | undefined {
    if (
      entry.target.kind !== "wsl" ||
      state.generation !== generation ||
      state.releaseInFlight ||
      !entry.handle ||
      entry.state !== "online" ||
      !options.releaseWorkspace
    ) {
      return state.releaseInFlight;
    }
    state.pendingReleaseGeneration = undefined;
    const context = state.context;
    const release = options
      .releaseWorkspace(entry.handle.services, context)
      .catch((error) => {
        options.onWorkspaceReleaseError?.(context, error);
        throw error;
      })
      .finally(() => {
        if (state.releaseInFlight === release) {
          state.releaseInFlight = undefined;
        }
        if (
          entry.workspaceRuntimeByKey.get(workspaceKey) === state &&
          !state.pendingReleaseGeneration &&
          !Array.from(sessionsById.values()).some((candidate) =>
            sessionOwnsWorkspace(candidate, entry, workspaceKey),
          )
        ) {
          entry.workspaceRuntimeByKey.delete(workspaceKey);
        }
      });
    // release 由 dispose/running-task 事件触发；失败由结构化回调记录，同时保留 rejecting
    // Promise 给同 workspace 的下一代 acquire，使其 fail-closed 而不是踩过未完成清理。
    void release.catch(() => undefined);
    state.releaseInFlight = release;
    return release;
  }

  function requestWorkspaceRelease(params: {
    entry: ConnectionEntry<TServices, TCapabilities>;
    remoteSessionId: string;
    workspaceKey?: string;
    workspaceGeneration?: number;
  }): Promise<void> | undefined {
    const { entry, workspaceKey, workspaceGeneration } = params;
    if (
      entry.target.kind !== "wsl" ||
      shouldKeepConnectionAlive(entry) ||
      !workspaceKey ||
      !workspaceGeneration
    ) {
      return undefined;
    }
    if (hasOtherWorkspaceOwner(entry, workspaceKey, params.remoteSessionId)) {
      return undefined;
    }
    const state = entry.workspaceRuntimeByKey.get(workspaceKey);
    if (!state || state.generation !== workspaceGeneration) {
      return undefined;
    }
    state.context = { ...state.context, remoteSessionId: params.remoteSessionId };
    if ((entry.runningTaskCountByWorkspaceKey.get(workspaceKey) ?? 0) > 0) {
      state.pendingReleaseGeneration = workspaceGeneration;
      return undefined;
    }
    return startWorkspaceRelease(entry, workspaceKey, state, workspaceGeneration);
  }

  function abortError(): Error {
    return Object.assign(new Error("Remote workspace bind was aborted"), {
      name: "AbortError",
    });
  }

  async function waitWithAbort<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return await operation;
    if (signal.aborted) {
      // 操作创建时可能同步触发失联；即便不再等待，也要接住已启动操作的迟到拒绝。
      void operation.catch(() => undefined);
      throw abortError();
    }
    let onAbort!: () => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(abortError());
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([operation, aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }

  function prepareWorkspaceRuntime(
    session: LogicalSession<TServices, TCapabilities>,
    signal?: AbortSignal,
  ): Promise<void> {
    signal?.throwIfAborted();
    const expectedSessionGeneration = session.generation;
    const binding = session.cancelBinding;
    const epoch = session.entry.transitionEpoch;
    const isCurrent = () =>
      !session.cancelled && ownsSource(session.entry) && session.entry.state === "online" &&
      session.entry.transitionEpoch === epoch &&
      session.entry.handle?.services === session.entry.onlineServices &&
      (sessionsById.get(session.remoteSessionId) === session || session.entry.replacement?.current === session) &&
      session.generation === expectedSessionGeneration && session.cancelBinding === binding;
    if (!isCurrent()) throw new WindowRemoteConnectionUnavailableError(session.remoteSessionId);
    const identityPreparation =
      session.entry.handle &&
      session.sourceServerId &&
      session.workspacePath &&
      session.workspaceIdentity &&
      options.prepareWorkspaceIdentity
        ? options.prepareWorkspaceIdentity(session.entry.handle, {
            sourceServerId: session.sourceServerId,
            remoteSessionId: session.remoteSessionId,
            workspacePath: session.workspacePath,
            stableWorkspaceIdentity: session.workspaceIdentity,
            ...(session.routeWorkspaceIdentity ? { routeWorkspaceIdentity: session.routeWorkspaceIdentity } : {}),
            ...(signal ? { signal } : {}),
          })
        : null;
    const identityReady = waitWithAbort(identityPreparation ?? Promise.resolve(), signal);
    if (session.entry.target.kind !== "wsl" || !session.workspacePath || !session.workspaceKey) {
      if (!identityPreparation) {
        session.workspaceReadyState = "ready";
        session.workspaceReady = Promise.resolve();
        return session.workspaceReady;
      }
      session.workspaceReadyState = "pending";
      session.workspaceReady = identityReady.then(
        () => {
          if (!isCurrent()) throw abortError();
          session.workspaceReadyState = "ready";
        },
        (error) => {
          if (isCurrent()) {
            session.workspaceReadyState = "failed";
          }
          throw error;
        },
      );
      return session.workspaceReady;
    }
    const workspaceKey = session.workspaceKey;
    const entry = session.entry;
    const existing = entry.workspaceRuntimeByKey.get(workspaceKey);
    const hasOtherOwner = hasOtherWorkspaceOwner(entry, workspaceKey, session.remoteSessionId);
    const context = {
      workspacePath: session.workspacePath,
      ...(session.workspaceIdentity ? { workspaceIdentity: session.workspaceIdentity } : {}),
    };
    const state: WorkspaceRuntimeState = existing ?? { context, generation: 0 };
    entry.workspaceRuntimeByKey.set(workspaceKey, state);
    state.context = context;
    // 两个并发首连都能看到另一个 pending session；首个 runtime 仍必须分配有效代，
    // 否则 generation=0 会跳过最终释放。同一 owner 原地重绑则沿用已有代，便于失败回滚。
    if (!existing || (!hasOtherOwner && session.workspaceGeneration !== state.generation)) {
      state.generation += 1;
      // 上一代 release 仍因 running task 等待时，新 logical owner 已重新持有
      // workspace；尚未开始的旧 release 必须失效，不能在 task 归零后误清新 runtime。
    }
    state.pendingReleaseGeneration = undefined;
    session.workspaceGeneration = state.generation;
    session.workspaceReadyState = "pending";
    const releaseToWait = state.releaseInFlight;
    const workspaceGeneration = state.generation;
    const ready = waitWithAbort(Promise.all([identityReady, releaseToWait]), signal)
      .then(() => {
        if (
          !isCurrent() || entry.workspaceRuntimeByKey.get(workspaceKey) !== state ||
          state.generation !== workspaceGeneration
        ) {
          throw new WindowRemoteConnectCancelledError();
        }
        session.workspaceReadyState = "ready";
      })
      .catch((error) => {
        if (isCurrent()) session.workspaceReadyState = "failed";
        throw error;
      });
    session.workspaceReady = ready;
    return ready;
  }

  function scheduleWslIdleDispose(
    entry: ConnectionEntry<TServices, TCapabilities>,
    reason: string,
  ): void {
    clearIdleTimer(entry);
    entry.idleReason = reason;
    if (
      entry.target.kind !== "wsl" ||
      entry.disposed ||
      entry.sessions.size > 0 ||
      hasRunningTasks(entry)
    ) {
      return;
    }
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined;
      if (
        entriesByKey.get(entry.key) !== entry ||
        entry.disposed ||
        entry.sessions.size > 0 ||
        hasRunningTasks(entry)
      ) {
        return;
      }
      void disposeEntry(entry);
    }, wslIdleTtlMs);
  }

  async function disposeEntry(entry: ConnectionEntry<TServices, TCapabilities>): Promise<void> {
    if (entry.disposePromise) {
      return entry.disposePromise;
    }
    entry.disposed = true;
    cancelReplacement(entry);
    clearIdleTimer(entry);
    entry.pendingReconnectAttempt = undefined;
    if (entry.replacementRetryTimer) clearTimeout(entry.replacementRetryTimer);
    entry.replacementRetryTimer = undefined;
    failRecovery(entry, new WindowRemoteConnectCancelledError());
    entry.state = "closing";
    entry.abortController.abort();
    entry.closeSubscription?.dispose();
    entry.closeSubscription = undefined;
    entry.reconnectSubscription?.dispose();
    entry.reconnectSubscription = undefined;
    removeEntryOwners(entry);
    options.onConnectionChanged?.();
    entry.disposePromise = Promise.resolve(entry.handle?.dispose()).then(() => undefined);
    return entry.disposePromise;
  }

  async function disposeSupersededEntryTransport(
    entry: ConnectionEntry<TServices, TCapabilities>,
  ): Promise<void> {
    if (entry.disposePromise) return entry.disposePromise;
    if (entry.state === "disconnected" && entry.sourceServerId && entry.handle && entry.sessions.size > 0) {
      // Bug 原因：按同一 target 发起手动重连时，resolveEntry 会先登记 provisional entry；
      // 若这里立即退休 terminal owner，会把仍需 A→B replacement 的 offline logical session
      // 一并删除，后续新握手即使得到同一 Source 也无法恢复旧 Controller。保留这一条
      // canonical offline owner 及其 wrapper，待 promoteOrJoinSourceOwner 以新 handle
      // 接管；Manager 已经摘掉旧物理 connection，接管完成后再由 takeover 统一释放 wrapper。
      return;
    }
    // Bug 原因：自动恢复的旧 entry 在手动重连抢占 connection key 后只是 return，
    // 旧 handle 上的 Manager state/reconnect 订阅永不释放。这里只回收失去 owner 的 transport
    // wrapper。旧 logical session 已经不可路由，必须在新 owner 接管时同步退休；否则每轮
    // 手动重连都会累积一份 disconnected session，下一次断开后 workspace scope 变成多解。
    for (const remoteSessionId of entry.sessions) {
      const session = sessionsById.get(remoteSessionId);
      if (
        !session ||
        session.entry !== entry ||
        session.state !== "disconnected" ||
        pendingSessionsByRequestId.get(session.requestId) === session
      ) {
        continue;
      }
      sessionsById.delete(remoteSessionId);
      entry.sessions.delete(remoteSessionId);
    }
    entry.disposed = true;
    cancelReplacement(entry);
    clearIdleTimer(entry);
    entry.pendingReconnectAttempt = undefined;
    if (entry.replacementRetryTimer) clearTimeout(entry.replacementRetryTimer);
    entry.replacementRetryTimer = undefined;
    removeEntryOwners(entry);
    // Bug 原因：abort 只取消 transport，不能结束 connect 对 recoveryReady 的等待。
    // 旧 entry 被抢占后不再收到恢复事件，必须在释放订阅前主动拒绝其等待者。
    failRecovery(entry, new WindowRemoteConnectCancelledError());
    entry.abortController.abort();
    entry.closeSubscription?.dispose();
    entry.closeSubscription = undefined;
    entry.reconnectSubscription?.dispose();
    entry.reconnectSubscription = undefined;
    entry.disposePromise = Promise.resolve(entry.handle?.dispose()).then(() => undefined);
    return entry.disposePromise;
  }

  function handleConnectionClosed(
    entry: ConnectionEntry<TServices, TCapabilities>,
    event: WindowRemoteConnectionCloseEvent,
  ): void {
    // Bug 原因：逻辑替换重试曾跨物理断线存活，定时器会冒充重连把 entry 标回 online，
    // 耗尽预算后还会提前放行 recovery waiter。close 必须撤销旧 transport 的逻辑重试。
    if (entry.replacementRetryTimer) clearTimeout(entry.replacementRetryTimer);
    entry.replacementRetryTimer = undefined;
    // Bug 原因：逻辑换代期间收到 reconnect 后，当前物理连接又关闭时，旧 reconnect 记录不能在
    // 下一次 retry flight 收口后复活已失效的 owner；close 是新的 transport epoch，必须清掉 pending。
    entry.pendingReconnectAttempt = undefined;
    if (entry.disposed || entry.state === "closing") return;
    if (entry.state === "disconnected") {
      if (entry.closePhase === "recovering" && event.recoverable !== false) {
        if (
          event.recoveryAttempt !== undefined &&
          event.recoveryAttempt !== entry.lastRecoveryAttemptNotified
        ) {
          // Bug 原因：Manager 会发布 1/3、2/3、3/3，但 registry 曾把 disconnected 后的
          // recoverable close 全部丢弃，Renderer 永远停在首轮。只按 attempt 去重并继续投影。
          entry.lastRecoveryAttemptNotified = event.recoveryAttempt;
          notifyEntrySessionsClosed(entry, event);
        }
        return;
      }
      if (entry.closePhase !== "recovering" || event.recoverable !== false) return;
      entry.transitionEpoch += 1;
      entry.closePhase = "terminal";
      failRecovery(entry, createRecoveryFailure(entry, event));
      notifyEntrySessionsClosed(entry, event);
      return;
    }
    entry.transitionEpoch += 1;
    entry.state = "disconnected";
    entry.onlineServices = undefined;
    entry.closePhase = event.recoverable === true ? "recovering" : "terminal";
    cancelReplacement(entry);
    // 未标 recoverable 的关闭也必须拒绝等待者，否则旧 recoveryReady 将永久悬空。
    if (entry.closePhase === "terminal") failRecovery(entry, createRecoveryFailure(entry, event));
    entry.lastRecoveryAttemptNotified = event.recoveryAttempt;
    if (entry.closePhase === "recovering") beginRecovery(entry);
    clearIdleTimer(entry);
    if (!shouldKeepConnectionAlive(entry) && entriesByKey.get(entry.key) === entry) {
      entriesByKey.delete(entry.key);
    }
    for (const remoteSessionId of entry.sessions) {
      const session = sessionsById.get(remoteSessionId);
      if (!session || session.entry !== entry) continue;
      if (pendingSessionsByRequestId.get(session.requestId) === session) {
        // 首连/准入还在旧服务上等待，不能跨代继续执行，更不能让旧 IO 卡住取消。
        session.rejectCancellation(createRecoveryFailure(entry, event));
        continue;
      }
      session.cancelBinding?.();
      // 修复原因（2026-12-28）：目录的不可重试结论仅属于本次物理代，不覆盖下次重新准入。
      session.replacementError = undefined;
      session.state = "disconnected";
      session.sourceAvailability = "offline";
    }
    options.onConnectionChanged?.();
    notifyEntrySessionsClosed(entry, event);
  }

  async function replaceDisconnectedSessions(
    entry: ConnectionEntry<TServices, TCapabilities>,
  ): Promise<void> {
    if (
      entry.disposed ||
      !entry.handle ||
      (entry.state !== "disconnected" && entry.state !== "online")
    )
      return;
    const transitionEpoch = entry.transitionEpoch;
    // 物理 Source 已经恢复；logical replacement 的失败只属于对应 workspace，不能把
    // 已提交 sibling 的共享 transport 再标回 disconnected。
    const services = entry.handle.services;
    const disconnectedSessions = listDisconnectedSessions(entry);
    let firstReplacementError: unknown;
    let hasReplacementError = false;
    for (const previous of disconnectedSessions) {
      if (
        entry.disposed ||
        entriesByKey.get(entry.key) !== entry ||
        entry.transitionEpoch !== transitionEpoch ||
        entry.state !== "online"
      ) {
        throw new WindowRemoteConnectionTransitionStaleError();
      }
      if (
        sessionsById.get(previous.remoteSessionId) !== previous ||
        previous.state !== "disconnected"
      ) {
        continue;
      }
      const current: LogicalSession<TServices, TCapabilities> = {
        ...previous,
        replacementError: undefined,
        remoteSessionId: options.createId(),
        target: entry.target,
        generation: previous.generation + 1,
        state: "connecting",
        sourceAvailability: "offline",
        sourceServerId: options.resolveSourceServerId?.(entry.handle) ?? previous.sourceServerId,
        workspaceReady: Promise.resolve(),
        workspaceReadyState: "pending",
        cancelled: false,
        rejectCancellation: () => undefined,
        cancellation: new Promise<never>(() => undefined),
      };
      // 交接前 Controller 和 Main 仍按 previous 路由。只在 commit 时原子替换两张索引，
      // 避免查询绕过离线投影，也避免 detach 旧 id 时留下一个无人持有的候选。
      const controller = new AbortController();
      entry.replacement = { previous, current, controller };
      try {
        await prepareWorkspaceRuntime(current, controller.signal);
        if (!isCurrentRecoveryReplacement(entry, current, transitionEpoch)) {
          throw new WindowRemoteConnectionTransitionStaleError();
        }
        const commit = (): boolean => {
          if (!isCurrentRecoveryReplacement(entry, current, transitionEpoch)) {
            return false;
          }
          sessionsById.delete(previous.remoteSessionId);
          entry.sessions.delete(previous.remoteSessionId);
          sessionsById.set(current.remoteSessionId, current);
          entry.sessions.add(current.remoteSessionId);
          current.state = "online";
          current.sourceAvailability = "online";
          // 当前 workspace 的外部 owner 已提交；后续 sibling 失败不得再回滚本 generation。
          entry.replacement = undefined;
          notifyRecoveryProgress(entry);
          return true;
        };
        if (options.onSessionReconnected) {
          const delivery = options.onSessionReconnected({
            previous: toSessionSnapshot(previous),
            current: toSessionSnapshot(current),
            services,
            isCurrent: () => isCurrentRecoveryReplacement(entry, current, transitionEpoch),
            commit,
          });
          await waitWithAbort(Promise.resolve(delivery), controller.signal);
        } else {
          commit();
        }
        if (
          sessionsById.get(current.remoteSessionId) !== current ||
          current.state !== "online" ||
          current.sourceAvailability !== "online" ||
          entry.replacement !== undefined
        ) {
          throw new WindowRemoteConnectionUnavailableError(current.remoteSessionId);
        }
      } catch (error) {
        if (entry.replacement?.current === current) cancelReplacement(entry);
        // 挂回期间最后一个使用者可按旧 id 关闭项目；已摘下的这一项不再回滚，也不阻塞兄弟项。
        if (
          !entry.disposed && entry.state === "online" && entry.transitionEpoch === transitionEpoch &&
          !sessionsById.has(previous.remoteSessionId) && !sessionsById.has(current.remoteSessionId)
        ) continue;
        if (
          sessionsById.get(current.remoteSessionId) === current &&
          current.state === "online" &&
          current.sourceAvailability === "online" &&
          entry.replacement === undefined
        ) {
          // commit 是不可逆边界；提交后的旁路日志/通知异常只能上报，不能把已经对外发布的
          // generation 再塞回 rollback 路径。
          options.onSessionReconnectError?.(error);
          continue;
        }
        if (
          error instanceof WindowRemoteConnectionTransitionStaleError ||
          entry.disposed ||
          entriesByKey.get(entry.key) !== entry ||
          entry.transitionEpoch !== transitionEpoch ||
          entry.state !== "online"
        ) {
          throw new WindowRemoteConnectionTransitionStaleError();
        }
        // 单个 workspace 的 replacement 失败不能阻断同一 Source 上后续 sibling；继续提交
        // 其余 workspace，最后只为仍 disconnected 的 owner 安排下一轮 retry。
        previous.replacementError = normalizeRemoteConnectionError(error);
        // 修复原因（2026-12-28）：不可重试项必须立即按自身错误收口，不能随另一个目录反复准备。
        if (previous.replacementError.retryable === false) {
          notifyReplacementFailure(previous, previous.replacementError);
          notifyRecoveryProgress(entry);
          continue;
        }
        if (!hasReplacementError) firstReplacementError = error;
        hasReplacementError = true;
      }
    }
    if (!ownsSource(entry) || entry.transitionEpoch !== transitionEpoch || entry.state !== "online") {
      throw new WindowRemoteConnectionTransitionStaleError();
    }
    if (hasReplacementError && listDisconnectedSessions(entry).length) throw firstReplacementError;
    completeRecovery(entry);
  }

  function notifyReplacementFailure(
    session: LogicalSession<TServices, TCapabilities>,
    failure: ReturnType<typeof normalizeRemoteConnectionError>,
  ): void {
    options.onSessionClosed?.({
      remoteSessionId: session.remoteSessionId,
      exitCode: null,
      signal: null,
      recoverable: false,
      error: failure.message,
      reasonCode: failure.code,
      ...(failure.retryable !== undefined ? { retryable: failure.retryable } : {}),
    });
  }

  function scheduleLogicalReplacementRetry(
    entry: ConnectionEntry<TServices, TCapabilities>,
    attempt: number,
    error: unknown,
  ): void {
    const delay = logicalReplacementRetryDelaysMs[attempt];
    if (entry.disposed || entry.state !== "online" || listDisconnectedSessions(entry).length === 0)
      return;
    const retryEpoch = entry.transitionEpoch;
    if (delay === undefined) {
      for (const session of listDisconnectedSessions(entry)) {
        // 同 Source 的目录可能分别因权限、目录缺失而失败，不能复用第一个失败的原因。
        if (!ownsSource(entry) || entry.transitionEpoch !== retryEpoch) return;
        if (sessionsById.get(session.remoteSessionId) !== session) continue;
        notifyReplacementFailure(session, session.replacementError ?? normalizeRemoteConnectionError(error));
      }
      if (!ownsSource(entry) || entry.transitionEpoch !== retryEpoch) return;
      // logical replacement 预算耗尽不能污染仍在线的 Source entry；等待中的手动 join
      // 继续使用已恢复 transport，并由自身 workspace admission 决定结果。
      completeRecovery(entry);
      return;
    }
    if (entry.replacementRetryTimer) clearTimeout(entry.replacementRetryTimer);
    const timer = setTimeout(() => {
      // 同一 epoch 也可能已取消并重排 retry，旧回调不得摘走新 timer。
      if (entry.replacementRetryTimer !== timer || !ownsSource(entry) ||
          entry.state !== "online" || entry.transitionEpoch !== retryEpoch) return;
      entry.replacementRetryTimer = undefined;
      handleConnectionReconnected(entry, attempt + 1);
    }, delay);
    entry.replacementRetryTimer = timer;
  }

  function handleConnectionReconnected(
    entry: ConnectionEntry<TServices, TCapabilities>,
    attempt = 0,
  ): void {
    if (
      entry.disposed ||
      (entry.state !== "disconnected" && entry.state !== "online")
    ) {
      // terminal close/dispose 已经夺回 owner；迟到 reconnect 不能在下一轮复活它。
      entry.pendingReconnectAttempt = undefined;
      return;
    }
    const currentOwner = entriesByKey.get(entry.key);
    if ((currentOwner && currentOwner !== entry) ||
        (entry.sourceServerId && entriesBySourceServerId.get(entry.sourceServerId) !== entry)) {
      // Profile 与 Source 两层均须仍归本 entry；旧线路不能反向抢回已换代的 Source。
      void disposeSupersededEntryTransport(entry);
      return;
    }
    if (!entry.handle || disposed) return;
    if (entry.sourceServerId && options.resolveSourceServerId?.(entry.handle) !== entry.sourceServerId) {
      handleConnectionClosed(entry, { exitCode: null, signal: null, recoverable: false });
      return;
    }
    if (attempt > 0 && entry.handle.services !== entry.onlineServices) {
      // 修复原因（2026-12-28）：目录退避不能在 Manager 通知前把变动的 services 当成原物理代。
      handleConnectionClosed(entry, { exitCode: null, signal: null, recoverable: true });
      return;
    }
    if (attempt === 0 && entry.state === "online") {
      // Manager 按 Source 发布、close 按 Profile 投递。线路切换漏掉 close 时也要先失效旧 scope。
      if (entry.onlineServices === entry.handle.services) return;
      handleConnectionClosed(entry, { exitCode: null, signal: null, recoverable: true });
      if (entry.disposed) return;
    }
    // 旧 flight 还未收尾时也必须立即换掉 terminal 屏障，不能让本次 join 读到上轮的失败。
    if (entry.closePhase === "terminal") {
      entry.closePhase = "recovering";
      beginRecovery(entry);
    }
    if (entry.reconnectFlight) {
      // Bug 原因：replacement 在途时第二个 physical reconnect 曾直接 return，导致新 services
      // 没有对应的 logical replacement。只保留最小 attempt（物理 reconnect 优先于旧 retry），
      // 等当前 flight 收口后串行补跑，绝不并发两个共享 rollback 状态机。
      entry.pendingReconnectAttempt =
        entry.pendingReconnectAttempt === undefined
          ? attempt
          : Math.min(entry.pendingReconnectAttempt, attempt);
      return;
    }
    if (entry.replacementRetryTimer) {
      clearTimeout(entry.replacementRetryTimer);
      entry.replacementRetryTimer = undefined;
    }
    entriesByKey.set(entry.key, entry);
    // 物理上线与通知同一同步段生效；紧接着到达的 close 必须推进 epoch，而非被当作重复进度。
    entry.onlineServices = entry.handle.services;
    entry.state = "online";
    if (attempt === 0) notifyRecoveryProgress(entry);
    let shouldRetry = false;
    let retryError: unknown;
    const epoch = entry.transitionEpoch;
    // 先登记 flight，再进入能同步触发断线通知的目录准备，防止重入启动第二个交接。
    const flight = Promise.resolve().then(() => {
      if (ownsSource(entry) && entry.transitionEpoch === epoch) return replaceDisconnectedSessions(entry);
    })
      .catch((error) => {
        if (error instanceof WindowRemoteConnectionTransitionStaleError || !ownsSource(entry) ||
            entry.transitionEpoch !== epoch) return;
        options.onSessionReconnectError?.(error);
        shouldRetry = true;
        retryError = error;
      })
      .finally(() => {
        if (entry.reconnectFlight !== flight) return;
        entry.reconnectFlight = undefined;
        const pendingAttempt = entry.pendingReconnectAttempt;
        entry.pendingReconnectAttempt = undefined;
        if (
          pendingAttempt !== undefined &&
          !entry.disposed &&
          entriesByKey.get(entry.key) === entry &&
          (entry.state === "disconnected" || entry.state === "online")
        ) {
          // 上轮提交或撤销后再处理最新 transport，旧候选没有提交资格。
          handleConnectionReconnected(entry, pendingAttempt);
          return;
        }
        if (!shouldRetry || !ownsSource(entry) || entry.transitionEpoch !== epoch) return;
        if (listDisconnectedSessions(entry).length === 0) completeRecovery(entry);
        else scheduleLogicalReplacementRetry(entry, attempt, retryError);
      });
    entry.reconnectFlight = flight;
  }

  function createEntry(params: {
    key: string;
    membershipIntent?: "add" | "retain";
    existingSourceServerId?: string;
    target: RemoteTarget;
    remoteAssets: WindowRemoteAssetDirs;
    confirmSourceServerInstall?: boolean;
  }): ConnectionEntry<TServices, TCapabilities> {
    const abortController = new AbortController();
    const entry: ConnectionEntry<TServices, TCapabilities> = {
      key: params.key,
      target: params.target,
      state: "connecting" as const,
      abortController,
      sessions: new Set<string>(),
      sourceWaiters: 0,
      ready: Promise.resolve(undefined as never),
      disposed: false,
      transitionEpoch: 0,
      closePhase: "none",
      idleReason: "wsl-host-idle",
      runningTaskCountByWorkspaceKey: new Map(),
      workspaceRuntimeByKey: new Map(),
    };
    // 先登记 owner 和 waiter，避免 connector 同步重入另开同线路的首连。
    entry.ready = Promise.resolve().then(() => {
      abortController.signal.throwIfAborted();
      return options.connect({
        target: params.target,
        membershipIntent: params.membershipIntent,
        existingSourceServerId: params.existingSourceServerId,
        remoteAssets: params.remoteAssets,
        signal: abortController.signal,
        ...(params.confirmSourceServerInstall ? { confirmSourceServerInstall: true } : {}),
      });
    }).then(async (handle) => {
        // 关闭可能早于不可中断的握手返回；disposePromise 已完成时仍必须释放迟到的 socket。
        if (disposed || entry.disposed || abortController.signal.aborted || entriesByKey.get(entry.key) !== entry) {
          await handle.dispose();
          throw new WindowRemoteConnectCancelledError();
        }
        entry.handle = handle;
        if (entry.sessions.size === 0 && !entry.sourceWaiters && !shouldKeepConnectionAlive(entry)) {
          // 修复原因：底层 SSH/WSL connector 可能无法中断认证或部署。
          // 最后一个 logical owner 取消后，迟到的成功结果必须立即释放，不能复活旧连接。
          await disposeEntry(entry);
          return handle;
        }
        const sourceServerId = options.resolveSourceServerId?.(handle);
        if (params.existingSourceServerId && sourceServerId !== params.existingSourceServerId) {
          await disposeEntry(entry);
          throw new WindowRemoteConnectionUnavailableError(params.existingSourceServerId);
        }
        const sourceOwner = sourceServerId
          ? promoteOrJoinSourceOwner(entry, handle, sourceServerId)
          : entry;
        if (sourceOwner !== entry) return handle;
        // 等待 Source 归属期间最后一个连接请求可能已取消，不能重新订阅已释放的 handle。
        if (disposed || entry.disposed || entriesByKey.get(entry.key) !== entry || abortController.signal.aborted) {
          await disposeEntry(entry);
          throw new WindowRemoteConnectCancelledError();
        }
        entry.target = handle.reusedConnectionTarget ?? entry.target;
        entry.state = "online";
        subscribeEntryHandle(entry, handle);
        for (const remoteSessionId of entry.sessions) {
          const session = sessionsById.get(remoteSessionId);
          if (!session || session.cancelled) {
            continue;
          }
          session.target = entry.target;
          session.state = "online";
          session.sourceAvailability = "online";
          if (sourceServerId) {
            applyStableWorkspaceIdentity(session, sourceServerId);
          }
        }
        options.onConnectionChanged?.();
        return handle;
      })
      .catch((error) => {
        entry.state = "failed";
        removeEntryOwners(entry);
        options.onConnectionChanged?.();
        for (const remoteSessionId of Array.from(entry.sessions)) {
          const session = sessionsById.get(remoteSessionId);
          if (!session) {
            continue;
          }
          session.state = "failed";
          session.sourceAvailability = "offline";
          sessionsById.delete(remoteSessionId);
          if (pendingSessionsByRequestId.get(session.requestId) === session) {
            pendingSessionsByRequestId.delete(session.requestId);
          }
        }
        entry.sessions.clear();
        throw error;
      });
    entriesByKey.set(entry.key, entry);
    options.onConnectionChanged?.();
    return entry;
  }

  function resolveEntry(params: {
    key: string;
    membershipIntent?: "add" | "retain";
    existingSourceServerId?: string;
    target: RemoteTarget;
    remoteAssets: WindowRemoteAssetDirs;
    confirmSourceServerInstall?: boolean;
  }): ConnectionEntry<TServices, TCapabilities> {
    const existing = entriesByKey.get(params.key);
    if (
      existing &&
      !existing.disposed &&
      !existing.abortController.signal.aborted &&
      (existing.state !== "disconnected" ||
        (existing.closePhase === "recovering" && shouldKeepConnectionAlive(existing)))
    ) {
      clearIdleTimer(existing);
      return existing;
    }
    const created = createEntry(params);
    if (existing && existing !== created) {
      // Bug 原因：terminal entry 被新 owner 覆盖后仍保留 Manager close/reconnect 订阅，
      // 每次手动重连都会泄漏一代 wrapper。物理 Source 仍由 Manager 持有，只回收 wrapper。
      void disposeSupersededEntryTransport(existing);
    }
    return created;
  }

  async function connect(
    params: {
      requestId: string;
      target: RemoteTarget;
      remoteAssets: WindowRemoteAssetDirs;
      workspacePath?: string;
      workspaceIdentity?: string;
      workspacePurpose?: WorkspacePurpose;
      confirmSourceServerInstall?: boolean;
    },
    admission?: {
      entry: ConnectionEntry<TServices, TCapabilities>;
      services: TServices;
      assertCurrent(): Promise<void>;
    },
  ): Promise<WindowHostRemoteWorkspaceDescriptor> {
    if (disposed) {
      throw new Error("窗口 Host 的远程连接 registry 已释放");
    }
    if (pendingSessionsByRequestId.has(params.requestId)) {
      throw new Error(`远程连接 requestId 重复，requestId=${params.requestId}`);
    }

    const remoteSessionId = options.createId();
    const key = buildConnectionKey(params.target);
    const previousEntry = entriesByKey.get(key);
    const initialEntry =
      admission?.entry ??
      resolveEntry({
        key,
        target: params.target,
        remoteAssets: params.remoteAssets,
        ...(params.confirmSourceServerInstall ? { confirmSourceServerInstall: true } : {}),
      });
    let reusedConnectionTarget =
      initialEntry.state === "online" ? stripRemoteTargetSecrets(initialEntry.target) : undefined;
    let rejectCancellation!: (error: Error) => void;
    const cancellation = new Promise<never>((_resolve, reject) => {
      rejectCancellation = reject;
    });
    const sourceServerId = initialEntry.handle
      ? options.resolveSourceServerId?.(initialEntry.handle)
      : undefined;
    // 复用已在线的 Host 时不会再触发握手回调，仍须先绑定稳定 workspace 身份。
    const workspaceIdentity =
      sourceServerId && params.workspacePath
        ? buildServerRemoteWorkspaceIdentity({
            serverId: sourceServerId,
            workspacePath: params.workspacePath,
          })
        : params.workspaceIdentity;
    const session: LogicalSession<TServices, TCapabilities> = {
      ...(sourceServerId ? { sourceServerId } : {}),
      remoteSessionId,
      requestId: params.requestId,
      target: initialEntry.target,
      ...(params.workspacePath ? { workspacePath: params.workspacePath } : {}),
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
      ...(params.workspacePurpose ? { workspacePurpose: params.workspacePurpose } : {}),
      ...(params.workspaceIdentity ? { routeWorkspaceIdentity: params.workspaceIdentity } : {}),
      generation: 1,
      state: initialEntry.state === "online" ? "online" : "connecting",
      sourceAvailability: initialEntry.state === "online" ? "online" : "offline",
      entry: initialEntry,
      workspaceReady: Promise.resolve(),
      workspaceReadyState: "pending",
      cancelled: false,
      rejectCancellation,
      cancellation,
    };
    initialEntry.sessions.add(remoteSessionId);
    if (sourceServerId) {
      // Bug 原因：entry 已在线时 connect 能直接拿到 sourceServerId，却没有像握手上线、Source owner
      // 转交和 bindWorkspaceContext 那样把 identity 归一成 remote:server:*。Renderer 对未换代的
      // legacy 条目手动重连、或 Host 为无 context 的 connect 补 route identity 时，owner 去重按原值
      // 比对必然不命中，会为同一 workspace 发布第二个 online logical session，并把 legacy identity
      // 当权威值返回；随后 bind 把它改写成 stable，两条 session 同 key，findSessionForWorkspace 多解。
      applyStableWorkspaceIdentity(session, sourceServerId);
    }
    session.workspaceKey ??= session.workspaceIdentity?.trim() || session.workspacePath;
    sessionsById.set(remoteSessionId, session);
    pendingSessionsByRequestId.set(params.requestId, session);
    const preparationController = new AbortController();

    try {
      const initialTransitionEpoch = initialEntry.transitionEpoch;
      const readyHandle = await Promise.race([initialEntry.ready, cancellation]);
      reusedConnectionTarget ??= readyHandle.reusedConnectionTarget;
      // 加入别人的 connecting entry 也没有使用本次凭据；以最终 owner 的实际目标投影结果。
      if (previousEntry === initialEntry) {
        reusedConnectionTarget = stripRemoteTargetSecrets(session.entry.target);
      }
      const entry = session.entry;
      const transitionEpoch =
        entry === initialEntry ? initialTransitionEpoch : entry.transitionEpoch;
      while (entry.recoveryReady && entry.transitionEpoch === transitionEpoch &&
          (entry.state !== "online" || listDisconnectedSessions(entry).some(
            (previous) => previous.workspaceKey === session.workspaceKey,
          ))) {
        await Promise.race([entry.recoveryReady, cancellation]);
      }
      if (entry.recoveryFailure) throw entry.recoveryFailure;
      // stable identity 指定的是执行环境而不是迁移提示。不同 Profile 可以汇合，但不能反向
      // 把其它 Source 的同名目录改写成本次握手结果，再发起远端目录 IO。
      const requestedIdentity = params.workspaceIdentity?.trim();
      if (!ownsSource(entry) || entry.transitionEpoch !== transitionEpoch || entry.state !== "online" ||
          entry.handle?.services !== entry.onlineServices ||
          (admission && entry.handle?.services !== admission.services) ||
          (entry.target.kind !== "server" && requestedIdentity &&
            parseRemoteWorkspaceIdentity(requestedIdentity)?.kind === "server" &&
            (!session.sourceServerId || requestedIdentity !== session.workspaceIdentity?.trim()))) {
        throw new WindowRemoteConnectionUnavailableError(remoteSessionId);
      }
      await Promise.race([
        prepareWorkspaceRuntime(session, preparationController.signal),
        cancellation,
      ]);
      if (admission) await Promise.race([admission.assertCurrent(), cancellation]);
      if (
        session.cancelled ||
        sessionsById.get(remoteSessionId) !== session ||
        !ownsSource(entry) ||
        entry.handle?.services !== entry.onlineServices ||
        entry.transitionEpoch !== transitionEpoch ||
        entry.state !== "online" ||
        (admission && entry.handle?.services !== admission.services)
      ) {
        if (!session.cancelled && sessionsById.get(remoteSessionId) === session) {
          throw new WindowRemoteConnectionUnavailableError(remoteSessionId);
        }
        throw new WindowRemoteConnectCancelledError();
      }
      const existingWorkspaceOwner =
        session.workspaceKey && session.workspacePath && session.workspaceIdentity
          ? Array.from(sessionsById.values()).find(
              (candidate) =>
                candidate !== session &&
                // Bug 根因：Manager 已按 sourceServerId 复用物理连接，但 Registry 曾只在
                // 同 route entry 内查找 workspace owner。不同 Profile 握手到同一 Source 后
                // 必须按稳定 Source 身份收敛；未识别 Source 仍只允许同 entry 复用。
                (candidate.entry === entry ||
                  (session.sourceServerId !== undefined &&
                    candidate.sourceServerId === session.sourceServerId)) &&
                candidate.workspaceKey === session.workspaceKey &&
                candidate.workspacePath === session.workspacePath &&
                candidate.workspaceIdentity?.trim() === session.workspaceIdentity?.trim() &&
                // 另一首连可能仍在等待自身准入；不能把即将被取消的 provisional id 返回给后来者。
                pendingSessionsByRequestId.get(candidate.requestId) !== candidate &&
                !candidate.cancelBinding && ownsSource(candidate.entry) &&
                candidate.entry.handle?.services === candidate.entry.onlineServices &&
                candidate.state === "online" &&
                candidate.sourceAvailability === "online" &&
                // Bug 原因：entry online 会先把 logical session 标成 online，但 workspace identity
                // preparation 可能仍在运行。join 只能复用已经可安全暴露 scoped services 的 owner。
                candidate.workspaceReadyState === "ready",
            )
          : undefined;
      if (existingWorkspaceOwner) {
        // Bug 原因：recovery replacement 与 Bot/手动 join 曾各创建一个 online logical
        // session。workspace owner 已恢复时，join caller 复用唯一 owner，不发布第二份 session。
        sessionsById.delete(remoteSessionId);
        entry.sessions.delete(remoteSessionId);
        if (existingWorkspaceOwner.entry !== entry && entry.sessions.size === 0) {
          // 不同 Profile 创建的 provisional wrapper 已失去最后一个 logical owner；只回收
          // wrapper/Manager 订阅，handle.dispose 不会断开 Manager 持有的物理 Source connection。
          await disposeEntry(entry);
        }
        return {
          ...(existingWorkspaceOwner.sourceServerId
            ? { sourceServerId: existingWorkspaceOwner.sourceServerId }
            : {}),
          ...(reusedConnectionTarget ? { reusedConnectionTarget } : {}),
          remoteSessionId: existingWorkspaceOwner.remoteSessionId,
          target: stripRemoteTargetSecrets(existingWorkspaceOwner.target),
          workspacePath: existingWorkspaceOwner.workspacePath,
          workspaceIdentity: existingWorkspaceOwner.workspaceIdentity,
          ...(existingWorkspaceOwner.workspacePurpose
            ? { workspacePurpose: existingWorkspaceOwner.workspacePurpose }
            : {}),
          generation: existingWorkspaceOwner.generation,
        };
      }
      session.state = "online";
      session.sourceAvailability = "online";
      return {
        ...(reusedConnectionTarget ? { reusedConnectionTarget } : {}),
        ...(session.sourceServerId ? { sourceServerId: session.sourceServerId } : {}),
        remoteSessionId,
        target: stripRemoteTargetSecrets(session.target),
        ...(session.workspacePath ? { workspacePath: session.workspacePath } : {}),
        ...(session.workspaceIdentity ? { workspaceIdentity: session.workspaceIdentity } : {}),
        ...(session.workspacePurpose ? { workspacePurpose: session.workspacePurpose } : {}),
        generation: session.generation,
      };
    } catch (error) {
      const entry = session.entry;
      if (sessionsById.get(remoteSessionId) === session) {
        sessionsById.delete(remoteSessionId);
        entry.sessions.delete(remoteSessionId);
        session.state = "failed";
        session.sourceAvailability = "offline";
        // 目录准备或最后一道准入失败也会丢失最后一个 owner，走与主动 detach 相同的释放路径。
        void requestWorkspaceRelease(session)?.catch(() => undefined);
        if (entry.sessions.size === 0 && entry.target.kind === "wsl" && !shouldKeepConnectionAlive(entry)) {
          scheduleWslIdleDispose(entry, "failed-logical-connect");
        }
        if (
          entry.sessions.size === 0 &&
          !shouldKeepConnectionAlive(entry) &&
          (entry.target.kind === "docker" || entry.target.kind === "server")
        ) {
          await disposeEntry(entry);
        }
      }
      throw error;
    } finally {
      // logical caller 取消或已结束后，迟到的远端 stat 不得再进入身份绑定；信号只属于
      // 这次 preparation，不能 abort 同 Source 其他工作区共用的物理连接。
      preparationController.abort();
      if (pendingSessionsByRequestId.get(params.requestId) === session) {
        pendingSessionsByRequestId.delete(params.requestId);
      }
    }
  }

  function cancelConnect(requestId: string): void {
    const session = pendingSessionsByRequestId.get(requestId);
    if (!session || session.cancelled) {
      return;
    }
    session.cancelled = true;
    pendingSessionsByRequestId.delete(requestId);
    sessionsById.delete(session.remoteSessionId);
    session.entry.sessions.delete(session.remoteSessionId);
    const workspaceRelease = requestWorkspaceRelease({
      entry: session.entry,
      remoteSessionId: session.remoteSessionId,
      workspaceKey: session.workspaceKey,
      workspaceGeneration: session.workspaceGeneration,
    });
    void workspaceRelease?.catch(() => undefined);
    session.rejectCancellation(new WindowRemoteConnectCancelledError());
    if (session.entry.sessions.size === 0 && !session.entry.sourceWaiters) {
      if (session.entry.state === "connecting") {
        // 所有线路都先退休旧 entry 再中止本次握手，下一次连接不得加入无人持有的 flight。
        void disposeEntry(session.entry).catch((error) => options.onSessionReconnectError?.(error));
      } else if (shouldKeepConnectionAlive(session.entry)) {
        // Managed Source 的物理连接归 Manager；registry handle 只持有 logical wrapper/订阅。
        void disposeEntry(session.entry);
      } else if (session.entry.target.kind === "wsl" && session.entry.state === "online") {
        scheduleWslIdleDispose(session.entry, "cancelled-logical-connect");
      } else if (session.entry.target.kind === "ssh" && session.entry.state === "online") {
        // ready SSH connection 是窗口 cache；取消一次 logical attach 不应把后续 workspace 的
        // 复用连接一并销毁，真实窗口 Host shutdown 时统一释放。
        clearIdleTimer(session.entry);
      } else if (session.entry.handle) {
        void disposeEntry(session.entry);
      }
    }
  }

  function bindWorkspaceContext(params: {
    remoteSessionId: string;
    workspacePath: string;
    workspaceIdentity: string;
    workspacePurpose?: WorkspacePurpose;
    routeWorkspaceIdentity?: string;
    signal?: AbortSignal;
  }): Promise<void> {
    const session = sessionsById.get(params.remoteSessionId);
    if (!session) {
      throw new Error(`未找到远程 logical session，remoteSessionId=${params.remoteSessionId}`);
    }
    if (!ownsSource(session.entry) || session.state !== "online" || session.entry.state !== "online" ||
        pendingSessionsByRequestId.get(session.requestId) === session ||
        session.entry.handle?.services !== session.entry.onlineServices) {
      throw new WindowRemoteConnectionUnavailableError(params.remoteSessionId);
    }
    params.signal?.throwIfAborted();
    const workspaceIdentity = session.sourceServerId
      ? buildServerRemoteWorkspaceIdentity({ serverId: session.sourceServerId, workspacePath: params.workspacePath })
      : params.workspaceIdentity;
    if (session.target.kind !== "server" && [params.workspaceIdentity, params.routeWorkspaceIdentity].some(
      (identity) => identity && parseRemoteWorkspaceIdentity(identity.trim())?.kind === "server" &&
        (!session.sourceServerId || identity.trim() !== workspaceIdentity.trim()),
    )) {
      throw new WindowRemoteConnectionUnavailableError(params.remoteSessionId);
    }
    // 下一次 bind 的回滚点必须是最后一次已提交绑定，不能是仍在等待 IO 的上一份草稿。
    session.cancelBinding?.();
    const previousOwnership = {
      entry: session.entry,
      remoteSessionId: session.remoteSessionId,
      workspaceKey: session.workspaceKey,
      workspaceGeneration: session.workspaceGeneration,
    };
    const previousSession = {
      workspacePath: session.workspacePath,
      routeWorkspaceIdentity: session.routeWorkspaceIdentity,
      workspaceIdentity: session.workspaceIdentity,
      workspacePurpose: session.workspacePurpose,
      generation: session.generation,
      workspaceKey: session.workspaceKey,
      workspaceGeneration: session.workspaceGeneration,
      workspaceReady: session.workspaceReady,
      workspaceReadyState: session.workspaceReadyState,
    };
    session.workspacePath = params.workspacePath;
    session.routeWorkspaceIdentity = params.routeWorkspaceIdentity ?? params.workspaceIdentity;
    session.workspaceIdentity = workspaceIdentity;
    session.workspacePurpose = params.workspacePurpose ?? session.workspacePurpose;
    session.generation += 1;
    // 只用 Host 已确认的稳定身份做键，route 身份只随本次准备请求传递。
    session.workspaceKey = resolveWorkspaceKey({ workspacePath: params.workspacePath, workspaceIdentity });
    const changedWorkspace = previousOwnership.workspaceKey !== session.workspaceKey;
    if (changedWorkspace) session.workspaceGeneration = undefined;
    const controller = new AbortController();
    const signal = params.signal ? AbortSignal.any([params.signal, controller.signal]) : controller.signal;
    const rollback = (): void => {
      if (session.cancelBinding !== rollback) return;
      const failedOwnership = {
        entry: session.entry,
        remoteSessionId: session.remoteSessionId,
        workspaceKey: session.workspaceKey,
        workspaceGeneration: session.workspaceGeneration,
      };
      session.cancelBinding = undefined;
      Object.assign(session, previousSession);
      // 回滚到同一目录时原 owner 仍在；不能以失败请求的名义释放恢复后的 runtime。
      if (changedWorkspace) void requestWorkspaceRelease(failedOwnership)?.catch(() => undefined);
      controller.abort();
    };
    session.cancelBinding = rollback;
    let ready: Promise<void>;
    try {
      ready = prepareWorkspaceRuntime(session, signal);
    } catch (error) {
      rollback();
      throw error;
    }
    return ready.then(() => {
      if (session.cancelBinding !== rollback || sessionsById.get(session.remoteSessionId) !== session ||
          !ownsSource(session.entry) || session.entry.state !== "online" ||
          session.entry.handle?.services !== session.entry.onlineServices) {
        throw abortError();
      }
      signal.throwIfAborted();
      session.cancelBinding = undefined;
      if (changedWorkspace) void requestWorkspaceRelease(previousOwnership)?.catch(() => undefined);
    }).catch((error) => {
      // 旧请求迟到时 rollback 已失权，不能覆盖后继请求的身份、就绪状态或代号。
      rollback();
      throw error;
    });
  }

  function resolveScopedHandle(
    scope: WindowHostAttachmentScope,
  ): WindowRemoteConnectionHandle<TServices, TCapabilities> {
    if (scope.kind !== "remote") {
      throw new Error("远程连接 registry 不能解析 local attachment scope");
    }
    const session = sessionsById.get(scope.remoteSessionId);
    if (!session) {
      throw new WindowRemoteConnectionUnavailableError(scope.remoteSessionId);
    }
    if (
      session.workspacePath !== scope.workspacePath ||
      session.workspaceIdentity?.trim() !== scope.workspaceIdentity.trim() ||
      (scope.sourceServerId !== undefined && scope.sourceServerId !== session.sourceServerId)
    ) {
      throw new Error(
        `远程 attachment scope 与 logical session 不匹配，remoteSessionId=${scope.remoteSessionId}`,
      );
    }
    if (
      !ownsSource(session.entry) || session.entry.state !== "online" ||
      session.entry.handle?.services !== session.entry.onlineServices ||
      pendingSessionsByRequestId.get(session.requestId) === session ||
      !session.entry.sessions.has(session.remoteSessionId) || session.cancelBinding ||
      session.state !== "online" ||
      session.sourceAvailability !== "online" ||
      session.workspaceReadyState !== "ready" ||
      !session.entry.handle
    ) {
      throw new WindowRemoteConnectionUnavailableError(scope.remoteSessionId);
    }
    return session.entry.handle;
  }

  function resolveScopedServices(scope: WindowHostAttachmentScope): TServices {
    return resolveScopedHandle(scope).services;
  }

  function resolveScopedCapabilities(scope: WindowHostAttachmentScope): TCapabilities | undefined {
    return resolveScopedHandle(scope).capabilities;
  }

  async function disposeSession(remoteSessionId: string): Promise<void> {
    const session = sessionsById.get(remoteSessionId);
    if (!session) return;
    if (pendingSessionsByRequestId.get(session.requestId) === session) {
      cancelConnect(session.requestId);
      return;
    }
    // 已完成请求的 requestId 可以被重新使用，不能删除另一条正在连接的请求。
    session.cancelBinding?.();
    sessionsById.delete(session.remoteSessionId);
    session.entry.sessions.delete(session.remoteSessionId);
    const entry = session.entry;
    if (entry.replacement?.previous === session) cancelReplacement(entry);
    // 最后一个待补挂目录在退避期间被关闭时，不能让健康 sibling 继续等一个空重试。
    if (session.state === "disconnected" && entry.state === "online") {
      if (entry.replacementRetryTimer && !listDisconnectedSessions(entry).length) {
        clearTimeout(entry.replacementRetryTimer);
        entry.replacementRetryTimer = undefined;
        completeRecovery(entry);
      } else {
        notifyRecoveryProgress(entry);
      }
    }
    const workspaceRelease = requestWorkspaceRelease(session);
    if (session.entry.sessions.size === 0 && !session.entry.sourceWaiters) {
      if (shouldKeepConnectionAlive(session.entry)) {
        // Bug 原因：把“物理 Source 常驻”误当成“logical wrapper 常驻”，关最后 tab
        // 后 close/reconnect 订阅会永久残留。handle.dispose 不会断开 Manager 物理连接。
        await disposeEntry(session.entry);
      } else if (session.entry.target.kind === "wsl" && session.entry.state === "online") {
        scheduleWslIdleDispose(session.entry, "last-logical-session-disposed");
      } else if (session.entry.target.kind === "ssh" && session.entry.state === "online") {
        // R1 只迁移 SSH pool 的 owner：ready connection 继续保持 window-scoped cache，
        // logical session 清空不等于连接退出；真实窗口 Host shutdown 时统一释放。
        clearIdleTimer(session.entry);
      } else {
        await disposeEntry(session.entry);
      }
    }
    await workspaceRelease?.catch(() => undefined);
  }

  function getOnlineSource(sourceServerId: string) {
    const entry = entriesBySourceServerId.get(sourceServerId);
    return entry && ownsSource(entry) && entry.state === "online" &&
      entry.handle?.services === entry.onlineServices ? entry.handle : undefined;
  }

  return {
    async connectSource(params: {
      target: RemoteTarget;
      remoteAssets: WindowRemoteAssetDirs;
      membershipIntent?: "add" | "retain";
      existingSourceServerId?: string;
    }) {
      if (disposed) throw new WindowRemoteConnectCancelledError();
      if (params.existingSourceServerId) {
        const current = getOnlineSource(params.existingSourceServerId);
        if (current) return { sourceServerId: params.existingSourceServerId, handle: current };
      }
      const entry = resolveEntry({ ...params, key: buildConnectionKey(params.target) });
      const epoch = entry.transitionEpoch;
      // 设备页的 connectSource 也在等待首连，取消最后一个 workspace 不能误伤它。
      entry.sourceWaiters++;
      try {
        await entry.ready;
      } finally {
        entry.sourceWaiters--;
      }
      const owner = entry.sourceServerId
        ? entriesBySourceServerId.get(entry.sourceServerId)
        : entry;
      if (
        !owner || !ownsSource(owner) || entriesByKey.get(entry.key) !== owner ||
        (owner === entry && epoch !== entry.transitionEpoch) ||
        (params.existingSourceServerId && owner.sourceServerId !== params.existingSourceServerId) ||
        owner.state !== "online" || !owner.sourceServerId || !owner.handle ||
        owner.handle.services !== owner.onlineServices
      )
        throw new WindowRemoteConnectionUnavailableError("host-connection");
      return { sourceServerId: owner.sourceServerId, handle: owner.handle };
    },
    getOnlineSource,
    listConnections() {
      return Array.from(new Set(entriesByKey.values()), (entry) => ({
        sourceServerId: entry.sourceServerId,
        target: stripRemoteTargetSecrets(entry.target),
        state: entry.state,
      }));
    },
    connect: (params: Parameters<typeof connect>[0]) => connect(params),
    async openWorkspaceOnSource(params: {
      requestId: string;
      sourceServerId: string;
      workspacePath: string;
      workspaceIdentity?: string;
      workspacePurpose?: WorkspacePurpose;
      assertCurrent(): Promise<void>;
    }): Promise<WindowHostRemoteWorkspaceDescriptor> {
      const entry = entriesBySourceServerId.get(params.sourceServerId);
      // 手机项目导航只取得已在线连接，不走 resolveEntry/connector，也不等待后台恢复。
      if (!entry || !ownsSource(entry) || entry.state !== "online" || !entry.handle ||
          entry.handle.services !== entry.onlineServices)
        throw new WindowRemoteConnectionUnavailableError(params.sourceServerId);
      return connect(
        { ...params, target: entry.target, remoteAssets: {} },
        {
          entry,
          services: entry.handle.services,
          assertCurrent: params.assertCurrent,
        },
      );
    },
    cancelConnect,
    bindWorkspaceContext,
    resolveScopedServices,
    resolveScopedCapabilities,
    getSession(remoteSessionId: string): WindowRemoteLogicalSessionSnapshot | null {
      const session = sessionsById.get(remoteSessionId);
      return session ? toSessionSnapshot(session) : null;
    },
    listSessions(): WindowRemoteLogicalSessionSnapshot[] {
      return Array.from(sessionsById.values(), toSessionSnapshot);
    },
    /**
     * 已就绪、未释放的连接（按连接去重，同一 SSH 连接上的多个 logical session 只出现一次）。
     * 供窗口级事实广播给每个远程 Host，例如动态工作流的用户选择（launch.md「The user's choice」）。
     */
    listReadyConnections(): Array<{ target: RemoteTarget; services: TServices }> {
      // 多个 Profile 可映射到同一 Source；断线期间不能向旧 services 广播，也不能按 alias 重复投递。
      return Array.from(new Set(entriesByKey.values())).flatMap((entry) =>
        entry.handle && ownsSource(entry) && entry.state === "online" &&
        entry.handle.services === entry.onlineServices
          ? [{ target: entry.target, services: entry.handle.services }]
          : [],
      );
    },
    findSessionForWorkspace(params: RemoteWorkspaceContext): WindowRemoteLogicalSessionSnapshot | null {
      const identity = params.workspaceIdentity?.trim();
      const remoteSessionId = params.remoteSessionId?.trim();
      // 本机裸路径不能误中正在选目录的远端连接；指定连接代时绝不能借用同身份的新连接。
      if (!identity && !remoteSessionId) return null;
      const matches = Array.from(sessionsById.values()).filter(
        (session) =>
          (!remoteSessionId || session.remoteSessionId === remoteSessionId) &&
          session.workspacePath === params.workspacePath &&
          (!identity || session.workspaceIdentity?.trim() === identity) &&
          !session.cancelBinding && !session.entry.disposed &&
          pendingSessionsByRequestId.get(session.requestId) !== session &&
          (session.state === "disconnected" || session.workspaceReadyState === "ready"),
      );
      const onlineMatches = matches.filter(
        (session) => session.state === "online" && session.sourceAvailability === "online",
      );
      if (onlineMatches.length > 1 || (onlineMatches.length === 0 && matches.length > 1)) {
        throw new Error(
          `远程 workspace scope 匹配到多个 logical session，workspacePath=${params.workspacePath}`,
        );
      }
      const match = onlineMatches[0] ?? matches[0];
      return match ? toSessionSnapshot(match) : null;
    },
    getStats(): { connectionCount: number; logicalSessionCount: number } {
      return {
        connectionCount: new Set(entriesByKey.values()).size,
        logicalSessionCount: sessionsById.size,
      };
    },
    setWorkspaceRunningTaskCount(params: RemoteWorkspaceContext & { runningTaskCount: number }): void {
      const workspaceKey = resolveWorkspaceKey(params);
      const remoteSessionId = params.remoteSessionId?.trim();
      if (!remoteSessionId && !params.workspaceIdentity?.trim()) return;
      // 只认已准备的 runtime（包含等待任务归零的最后一个 owner），不能拿历史 route 或
      // 另一台 WSL 的同名路径更新计数。多条 alias 仍只处理一次，缺少路由且有多解时不猜。
      const owners = Array.from(new Set(entriesByKey.values())).filter((entry) => {
        const state = entry.workspaceRuntimeByKey.get(workspaceKey);
        if (!state || state.context.workspacePath !== params.workspacePath) return false;
        if (!remoteSessionId || state.context.remoteSessionId === remoteSessionId) return true;
        const session = sessionsById.get(remoteSessionId);
        return session && sessionOwnsWorkspace(session, entry, workspaceKey);
      });
      const entry = owners.length === 1 ? owners[0] : undefined;
      if (!entry) return;
      if (params.runningTaskCount > 0) {
        entry.runningTaskCountByWorkspaceKey.set(workspaceKey, params.runningTaskCount);
        clearIdleTimer(entry);
      } else {
        entry.runningTaskCountByWorkspaceKey.delete(workspaceKey);
        const state = entry.workspaceRuntimeByKey.get(workspaceKey);
        if (state?.pendingReleaseGeneration) {
          void startWorkspaceRelease(entry, workspaceKey, state, state.pendingReleaseGeneration)
            ?.catch(() => undefined);
        }
        scheduleWslIdleDispose(entry, entry.idleReason);
      }
    },
    async waitForScopedServices(scope: WindowHostAttachmentScope): Promise<TServices> {
      if (scope.kind !== "remote") {
        throw new Error("远程连接 registry 不能解析 local attachment scope");
      }
      const session = sessionsById.get(scope.remoteSessionId);
      if (!session) {
        throw new WindowRemoteConnectionUnavailableError(scope.remoteSessionId);
      }
      // 即便路径和身份经历 A→B→A 后相同，等待旧准备结果的请求也不能借用新 attachment。
      const ready = session.workspaceReady;
      const generation = session.generation;
      await ready;
      if (sessionsById.get(scope.remoteSessionId) !== session ||
          session.generation !== generation || session.workspaceReady !== ready) {
        throw new WindowRemoteConnectionUnavailableError(scope.remoteSessionId);
      }
      return resolveScopedServices(scope);
    },
    disposeSession,
    async dispose(): Promise<void> {
      if (disposePromise) {
        return disposePromise;
      }
      disposed = true;
      for (const requestId of Array.from(pendingSessionsByRequestId.keys())) {
        cancelConnect(requestId);
      }
      const entries = new Set(Array.from(sessionsById.values(), (session) => session.entry));
      for (const entry of entriesByKey.values()) {
        entries.add(entry);
      }
      for (const session of sessionsById.values()) session.cancelBinding?.();
      sessionsById.clear();
      pendingSessionsByRequestId.clear();
      disposePromise = Promise.all(Array.from(entries, disposeEntry)).then(() => undefined);
      return disposePromise;
    },
  };
}

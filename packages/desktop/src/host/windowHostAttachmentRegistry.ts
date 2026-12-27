/**
 * Host-owned attachment lifecycle registry.
 *
 * It tracks only trusted port/scope generations and instance cleanup. Service,
 * session and task facts remain owned by the injected Host services and resident
 * bridge; this registry never becomes a second business-state owner.
 */
import type { WindowHostAttachmentScope } from "@zcode/shared";
import type { ZCodeAgentV4ClientMode } from "@zcode/services";
import { createServiceLogger } from "@zcode/services/node";

const logger = createServiceLogger("window-host-attachments");

export interface WindowHostAttachmentPort {
  once(event: "close", listener: () => void): unknown;
}

function removeCloseListener(port: WindowHostAttachmentPort, listener: () => void): void {
  // 真实 MessagePort 支持移除监听；只实现 once 的适配器仍由实例检查隔离迟到回调。
  if ("removeListener" in port && typeof port.removeListener === "function") {
    port.removeListener("close", listener);
  }
}

export interface WindowHostAttachmentHandle {
  dispose(): void;
}

export interface WindowHostResolvedAttachmentScope<TServices, TCapabilities = never> {
  services: TServices;
  generation: number;
  capabilities?: TCapabilities;
}

export interface WindowHostExposeAttachmentParams<TServices, TPort, TCapabilities = never> {
  requestId: string;
  attachmentId: string;
  clientMode: ZCodeAgentV4ClientMode;
  terminalOwnerId?: string;
  scope: WindowHostAttachmentScope;
  services: TServices;
  generation: number;
  capabilities?: TCapabilities;
  port: TPort;
  /** RPC 准入只认当前已发布的物理绑定，批量摘除后不必等各个 handle.dispose。 */
  isCurrent: () => boolean;
}

interface TrackedAttachment<TServices, TPort, TCapabilities = never> {
  params: WindowHostExposeAttachmentParams<TServices, TPort, TCapabilities>;
  handle: WindowHostAttachmentHandle;
  renderer?: TrackedAttachment<TServices, TPort, TCapabilities>;
  onClose: () => void;
  disposed: boolean;
}

export function createWindowHostAttachmentRegistry<
  TServices,
  TPort extends WindowHostAttachmentPort,
  TCapabilities = never,
>(options: {
  resolveScope: (
    scope: WindowHostAttachmentScope,
  ) => WindowHostResolvedAttachmentScope<TServices, TCapabilities>;
  expose: (
    params: WindowHostExposeAttachmentParams<TServices, TPort, TCapabilities>,
  ) => WindowHostAttachmentHandle;
}) {
  type Tracked = TrackedAttachment<TServices, TPort, TCapabilities>;
  const attachments = new Map<string, Tracked>();
  // 一个执行者可有多个独立 base。旧协议的子端口和原生回调没有窗口号，只有唯一页面时才能关联。
  function currentRenderer(): Tracked | undefined {
    let found: Tracked | undefined;
    for (const entry of attachments.values()) {
      if (entry.params.clientMode !== "desktop-continuous" || entry.params.scope.kind !== "local") continue;
      if (found) return undefined;
      found = entry;
    }
    return found;
  }
  const boundPorts = new WeakSet<TPort>();
  // expose 会同步启动 MessagePort。只比较已发布的旧值无法区分「从未挂过」和「重入后又摘掉」。
  type Publishing = { scope: WindowHostAttachmentScope; generation?: number; renderer?: Tracked };
  const publishing = new Map<string, Publishing>();
  let disposed = false;

  function disposeTracked(tracked: Tracked): void {
    if (tracked.disposed) return;
    tracked.disposed = true;
    try {
      removeCloseListener(tracked.params.port, tracked.onClose);
    } finally {
      tracked.handle.dispose();
    }
  }

  function retirePort(tracked: Tracked): void {
    try {
      disposeTracked(tracked);
    } catch (error) {
      // 旧端口已被摘除，不能让异常逃出 close 回调，或让调用方误关已成功发布的新端口。
      logger.warn(undefined, "Failed to retire Window Host attachment", error);
    }
  }

  function revoke(tracked: Tracked): void {
    if (attachments.get(tracked.params.attachmentId) === tracked) {
      attachments.delete(tracked.params.attachmentId);
    }
    // 先封住整个旧页面，再运行任何外部回调；不能靠 Electron GC 回收未显式 detach 的设置端口。
    for (const [id, attempt] of publishing) {
      if (attempt.renderer === tracked) publishing.delete(id);
    }
    const children: Tracked[] = [];
    for (const [id, child] of attachments) {
      if (child.renderer !== tracked) continue;
      attachments.delete(id);
      children.push(child);
    }
    retirePort(tracked);
    for (const child of children) retirePort(child);
  }

  function attach(params: {
    requestId: string;
    attachmentId: string;
    clientMode: ZCodeAgentV4ClientMode;
    terminalOwnerId?: string;
    scope: WindowHostAttachmentScope;
    port: TPort;
  }): void {
    if (disposed) throw new Error("Window Host attachment registry is disposed");
    if (params.clientMode === "web-remote-replayable" && params.scope.kind === "source-settings") {
      throw new Error("Source settings attachments are Desktop-only");
    }
    const { attachmentId, port, scope } = params;
    // 同一个物理端口不能再次交给新的 ChannelServer；否则旧 handle 的清理会连新连接一起关掉。
    if (boundPorts.has(port)) throw new Error("Window Host attachment port is already bound");
    const desktop = params.clientMode === "desktop-continuous";
    const isBase = desktop && scope.kind === "local";
    const parent = desktop && !isBase ? currentRenderer() : undefined;
    if (desktop && !isBase && !parent) throw new Error("Window Host renderer is unavailable");
    const existing = attachments.get(attachmentId)?.params;
    if (existing && (existing.clientMode !== params.clientMode || existing.scope.kind !== scope.kind)) {
      throw new Error("Window Host attachment scope changed");
    }
    boundPorts.add(port);
    const attempt: Publishing = { scope, renderer: parent };
    const onClose = () => {
      if (publishing.get(attachmentId) === attempt) publishing.delete(attachmentId);
      const current = attachments.get(attachmentId);
      // 旧 close 不能走按 id 的显式 detach，否则会连正在发布的后继端口一起撤销。
      if (current?.onClose !== onClose) return;
      revoke(current);
    };
    publishing.set(attachmentId, attempt);
    try {
      port.once("close", onClose);
      // 由 Host 验证实际连接。失败只撤销这次尝试，不影响同 id 已提供服务的端口。
      const resolved = options.resolveScope(scope);
      attempt.generation = resolved.generation;
      const previous = attachments.get(attachmentId);
      if (
        publishing.get(attachmentId) !== attempt ||
        (scope.kind === "remote" &&
          previous?.params.scope.kind === "remote" &&
          previous.params.scope.remoteSessionId === scope.remoteSessionId &&
          previous.params.generation > resolved.generation)
      ) {
        throw new Error("Window Host attachment is stale");
      }
      const exposedParams: WindowHostExposeAttachmentParams<TServices, TPort, TCapabilities> = {
        ...params,
        services: resolved.services,
        generation: resolved.generation,
        // 不能按 attachmentId、requestId 或远端 generation 判活：同名重挂可复用这些值。
        isCurrent: () => !disposed && attachments.get(attachmentId)?.onClose === onClose &&
          (!parent || parent.params.isCurrent()),
        ...(resolved.capabilities !== undefined ? { capabilities: resolved.capabilities } : {}),
      };
      const handle = options.expose(exposedParams);
      if (publishing.get(attachmentId) !== attempt || (parent && currentRenderer() !== parent)) {
        handle.dispose();
        throw new Error("Window Host attachment changed while exposing services");
      }
      publishing.delete(attachmentId);
      const next = { params: exposedParams, handle, onClose, disposed: false, renderer: parent };
      attachments.set(attachmentId, next);
      if (previous) revoke(previous);
    } finally {
      if (publishing.get(attachmentId) === attempt) publishing.delete(attachmentId);
      if (attachments.get(attachmentId)?.onClose !== onClose) removeCloseListener(port, onClose);
    }
  }

  function detach(attachmentId: string): void {
    publishing.delete(attachmentId);
    const tracked = attachments.get(attachmentId);
    if (!tracked) {
      return;
    }
    revoke(tracked);
  }

  function detachMatching(
    matches: (scope: WindowHostAttachmentScope, generation: number | undefined) => boolean,
  ): void {
    // 先一次性摘下目标，再调用外部 dispose。释放过程中重挂的端口不属于本次清理。
    for (const [id, attempt] of publishing) {
      if (matches(attempt.scope, attempt.generation)) publishing.delete(id);
    }
    const retiring: Tracked[] = [];
    for (const [id, tracked] of attachments) {
      if (!matches(tracked.params.scope, tracked.params.generation)) continue;
      attachments.delete(id);
      retiring.push(tracked);
    }
    for (const tracked of retiring) retirePort(tracked);
  }

  function detachStaleRemoteSessionAttachments(
    remoteSessionId: string,
    currentGeneration: number,
  ): void {
    // 只撤销更早的绑定；迟到的换代通知不能关闭已经发布的后继代。
    detachMatching(
      (scope, generation) =>
        scope.kind === "remote" &&
        scope.remoteSessionId === remoteSessionId &&
        (generation === undefined || generation < currentGeneration),
    );
  }

  function detachRemoteSessionAttachments(remoteSessionId: string): void {
    detachMatching((scope) => scope.kind === "remote" && scope.remoteSessionId === remoteSessionId);
  }

  function detachSourceSettingsAttachments(sourceServerId: string): void {
    detachMatching((scope) => scope.kind === "source-settings" && scope.sourceServerId === sourceServerId);
  }

  return {
    attach,
    detach,
    detachRemoteSessionAttachments,
    detachSourceSettingsAttachments,
    detachStaleRemoteSessionAttachments,
    currentRenderer: (): (() => boolean) | undefined => currentRenderer()?.params.isCurrent,
    size: () => attachments.size + publishing.size,
    list: () =>
      Array.from(attachments.values(), (tracked) => ({
        requestId: tracked.params.requestId,
        attachmentId: tracked.params.attachmentId,
        clientMode: tracked.params.clientMode,
        scope: tracked.params.scope,
        generation: tracked.params.generation,
      })),
    dispose(): void {
      if (disposed) return;
      disposed = true;
      detachMatching(() => true);
    },
  };
}

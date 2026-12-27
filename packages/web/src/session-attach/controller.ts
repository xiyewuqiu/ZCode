import {
  assertSessionAttachTarget,
  createSessionAttachController,
  createSurfaceServiceAccess,
  getSessionOperationIdentity,
  ServiceConnectionError,
  type SessionAttachBinding,
  type SessionAttachController,
  type SessionAttachStateChange,
  type SessionAttachTarget,
  type ServiceConnection,
} from "@zcode/client";
import {
  serverRemoteAnonymousInfoSchema,
  serverRemoteInfoSchema,
} from "@zcode/shared";
import {
  bindWebAttachment,
  hasExactServerRemoteInfoValues,
  prepareWebAttachment,
  WebTargetChangedError,
  webTarget,
} from "../platform/index.js";
import type { WebAttachment, WebAttachmentSource, WebTarget } from "../platform/contract.js";
import type {
  WebSessionAttachController,
  WebSessionAttachOptions,
  WebSessionAttachPhase,
  WebSessionAttachStateChange,
} from "./contract.js";

const DEFAULT_SERVER_INFO_URL = "/api/server-info";

type Listener = (change: WebSessionAttachStateChange) => void;
type WebAttachTarget = SessionAttachTarget;
type WebAttachBinding = SessionAttachBinding & {
  readonly attachment: WebAttachment;
};
type WebAttachPreparation = {
  readonly target: WebTarget;
  readonly signal: AbortSignal;
};

export class WebSessionAttachError extends Error {
  constructor(
    readonly code: "authentication" | "invalidTarget" | "missingSession" | "connection" | "aborted",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "WebSessionAttachError";
  }
}

function publicError(error: unknown): WebSessionAttachError {
  if (error instanceof WebSessionAttachError) return error;
  if (error instanceof WebTargetChangedError) {
    return new WebSessionAttachError(
      error.message === "remote.error.bindSessionMissing" ? "missingSession" : "invalidTarget",
      error.message === "remote.error.bindSessionMissing"
        ? "The requested session is no longer available."
        : "The service target changed; attach again.",
      { cause: error },
    );
  }
  if (
    error instanceof ServiceConnectionError &&
    (error.code === "connection_aborted" || error.code === "stale_connection")
  ) {
    return new WebSessionAttachError("aborted", "Session attachment was cancelled.", { cause: error });
  }
  if (error instanceof Error && error.name === "AbortError") {
    return new WebSessionAttachError("aborted", "Session attachment was cancelled.", { cause: error });
  }
  return new WebSessionAttachError("connection", "The service connection is unavailable.", {
    cause: error,
  });
}

function emit(listeners: Set<Listener>, change: WebSessionAttachStateChange): void {
  for (const listener of [...listeners]) {
    try {
      listener(change);
    } catch (error) {
      queueMicrotask(() => { throw error; });
    }
  }
}

function resolveServerInfoUrl(value: string | undefined): string {
  const url = value ?? DEFAULT_SERVER_INFO_URL;
  if (!url.startsWith("/") || url.startsWith("//") || /[\r\n]/u.test(url)) {
    throw new WebSessionAttachError("invalidTarget", "The service target is invalid.");
  }
  return url;
}

function assertWebSessionAttachLink(link: WebSessionAttachOptions["link"]): void {
  if (!/^[A-Za-z0-9_-]{1,256}$/u.test(link.sessionId) || typeof link.readOnly !== "boolean" ||
      (link.workspace !== undefined && (!link.workspace || link.workspace.trim() !== link.workspace))) {
    throw new WebSessionAttachError("invalidTarget", "The session attachment link is invalid.");
  }
}

function sessionTarget(target: WebTarget): WebAttachTarget {
  const session = target.session;
  if (!session) throw new WebSessionAttachError("missingSession", "The requested session is unavailable.");
  return assertSessionAttachTarget({
    workspacePath: session.route.path,
    workspaceIdentity: session.route.workspaceIdentity,
    remoteSessionId: session.route.remoteSessionId,
    sessionId: session.sessionId,
  });
}

/**
 * A callable Web and Android Debug attach entry. It uses the existing Surface
 * SDK and platform adapter; it does not create a second transport, lease, or
 * command path.
 */
export function createWebSessionAttachController(
  options: WebSessionAttachOptions,
): WebSessionAttachController {
  const fetcher = options.fetcher ?? fetch;
  const serverInfoUrl = resolveServerInfoUrl(options.serverInfoUrl);
  assertWebSessionAttachLink(options.link);
  const access = createSurfaceServiceAccess(
    { kind: "websocket", url: options.websocketUrl },
    {
      signal: options.signal,
      requiredCapabilities: options.requiredCapabilities,
    },
  );
  let lastTarget: WebTarget | undefined;
  let binding: WebAttachBinding | undefined;
  let retained: WebAttachBinding | undefined;
  let error: Error | undefined;
  let disposed = false;
  const listeners = new Set<Listener>();

  async function readTarget(
    signal: AbortSignal,
    previous?: WebAttachBinding,
  ): Promise<WebAttachPreparation> {
    const response = await fetcher(serverInfoUrl, {
      cache: "no-store",
      mode: "same-origin",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal,
    });
    if (response.status === 401 || response.status === 403) {
      throw new WebSessionAttachError("authentication", "Authentication is required for this service.");
    }
    if (!response.ok) throw new WebSessionAttachError("connection", "The service target is unavailable.");
    const payload: unknown = await response.json();
    signal.throwIfAborted();
    const parsed = serverRemoteInfoSchema.safeParse(payload);
    if (!parsed.success) {
      if (serverRemoteAnonymousInfoSchema.safeParse(payload).success) {
        throw new WebSessionAttachError("authentication", "Authentication is required for this service.");
      }
      throw new WebSessionAttachError("invalidTarget", "The service target is invalid.");
    }
    // 修复原因（2026-12-28）：serverRemoteInfoSchema 会 trim 路径、身份和设备字段；
    // 先核对原响应，禁止 schema 归一化后把另一条工作区线路伪装成当前目标。
    if (!hasExactServerRemoteInfoValues(payload)) {
      throw new WebSessionAttachError("invalidTarget", "The service target is invalid.");
    }
    try {
      const target = webTarget(
        parsed.data,
        previous?.attachment.target ?? retained?.attachment.target ?? lastTarget,
        options.link,
      );
      return { target, signal };
    } catch (cause) {
      throw publicError(cause);
    }
  }

  function captureStaleWriteError(
    generation: number,
    request?: Parameters<WebAttachmentSource["captureStaleWriteError"]>[0],
  ): (outcome: "not-started" | "unknown") => Error {
    if (!request) {
      return (outcome) => new ServiceConnectionError("stale_connection", generation, outcome);
    }
    try {
      const operation = getSessionOperationIdentity(request);
      return (outcome) => new ServiceConnectionError("stale_connection", generation, outcome, { operation });
    } catch (cause) {
      throw new ServiceConnectionError("invalid_operation_identity", generation, "not-started", { cause });
    }
  }

  // 修复原因（2026-12-27）：SessionAttachController 只接受 binding 泛型；准备态由 prepare/bind 的同一推断链传递，
  // 不能把已移除的第二个泛型参数写回调用方。
  const core: SessionAttachController<WebAttachBinding> =
    createSessionAttachController({
      access,
      prepare: readTarget,
      async bind(connection: ServiceConnection, previous, preparation) {
        if (!preparation) {
          throw new WebSessionAttachError("invalidTarget", "The session attachment target is missing.");
        }
        const lifetime = new AbortController();
        const attachmentSignal = AbortSignal.any([preparation.signal, lifetime.signal]);
        const stateSubscription = connection.onDidChangeState((change) => {
          if (change.generation !== connection.generation) return;
          if (change.state === "closing" || change.state === "closed") lifetime.abort();
        });
        attachmentSignal.addEventListener("abort", () => {
          stateSubscription.dispose();
          lifetime.abort();
        }, { once: true });
        try {
          const next = await prepareWebAttachment(
            preparation.target,
            {
              services: connection.services,
              onReadOnly: () => {
                if (binding?.attachment.connectionId === connection.capabilities?.connectionId) {
                  emit(listeners, {
                    phase: "ready",
                    previous: "ready",
                    generation: connection.generation,
                  });
                }
              },
              captureStaleWriteError: (request) => captureStaleWriteError(connection.generation, request),
            },
            attachmentSignal,
            options.clientKind,
            connection.generation,
            previous?.attachment ?? retained?.attachment,
          );
          attachmentSignal.throwIfAborted();
          const capabilities = connection.capabilities;
          if (
            capabilities?.connectionId !== next.connectionId ||
            capabilities.clientMode !== "web-remote-replayable" ||
            capabilities.deliveryProfile !== "replayable"
          ) {
            throw new WebSessionAttachError("connection", "The service did not grant replayable attachment.");
          }
          const attachment: WebAttachment = {
            ...next,
            signal: attachmentSignal,
          };
          bindWebAttachment(attachment);
          lastTarget = preparation.target;
          return {
            target: sessionTarget(preparation.target),
            services: attachment.services,
            connection,
            permission: preparation.target.session?.readOnly ? "readonly" : "unknown",
            attachment,
          };
        } catch (cause) {
          lifetime.abort();
          throw cause;
        }
      },
    });

  // 修复原因（2026-12-27）：显式使用 client contract 的状态变更类型，避免独立 Web 的回调参数退化为未标注类型。
  core.onDidChange((change: SessionAttachStateChange) => {
    const reason = change.reason ? publicError(change.reason) : undefined;
    if (reason) error = reason;
    if (change.phase === "ready") error = undefined;
    if (change.phase === "closed") disposed = true;
    const currentBinding = core.current;
    if (currentBinding) {
      binding = currentBinding;
      retained = currentBinding;
    } else if (change.phase !== "offline") {
      binding = undefined;
    }
    emit(listeners, { ...change, reason });
  });

  async function open(reconnect: boolean): Promise<WebAttachment> {
    if (disposed) throw new WebSessionAttachError("aborted", "Session attachment is closed.");
    try {
      const next = await (reconnect ? core.reconnect() : core.connect());
      binding = next;
      return next.attachment;
    } catch (cause) {
      const failure = publicError(cause);
      if (failure.code === "authentication" || failure.code === "invalidTarget" || failure.code === "missingSession") {
        lastTarget = undefined;
        binding = undefined;
        retained = undefined;
      }
      error = failure;
      throw failure;
    }
  }

  const controller: WebSessionAttachController = {
    get phase(): WebSessionAttachPhase {
      return core.phase;
    },
    get attachment() {
      return binding?.attachment ?? retained?.attachment;
    },
    get target() {
      return binding?.attachment.target ?? retained?.attachment.target ?? lastTarget;
    },
    get error() {
      return error;
    },
    onDidChange(listener) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    connect: () => open(false),
    reconnect: () => open(true),
    disconnect(reason) {
      if (disposed) return;
      core.disconnect(reason);
      binding = undefined;
    },
    dispose() {
      if (disposed) return;
      core.dispose();
      binding = undefined;
      retained = undefined;
      lastTarget = undefined;
      listeners.clear();
    },
  };
  return controller;
}

import {
  ChannelClient,
  Emitter,
  Event,
  SocketProtocol,
  VSBuffer,
  type IChannel,
  type IChannelClient,
  type IMessagePassingProtocol,
  type ISocket,
} from "@zcode/rpc";
import type { IServiceAccessor } from "@zcode/services";
import type { HostCapabilities } from "@zcode/shared/zcode-protocol-v4";
import {
  RemoteServiceAccess,
  ServiceConnectionError,
  type ServiceAccessOptions,
  type ServiceConnectionCapabilities,
} from "./remoteServiceAccess.js";

export type ServiceConnectionState = "connecting" | "ready" | "closing" | "closed";
export interface ServiceConnectionStateChange {
  readonly generation: number;
  readonly previous: ServiceConnectionState;
  readonly state: ServiceConnectionState;
  readonly reason?: Error;
}

export interface ServiceConnection {
  readonly services: IServiceAccessor;
  readonly generation: number;
  readonly state: ServiceConnectionState;
  /** 仅来自本代 hello，不是写权限或会话空闲的证明。 */
  readonly capabilities: ServiceConnectionCapabilities | undefined;
  readonly onDidChangeState: Event<ServiceConnectionStateChange>;
  readonly onDidClose: Event<{ generation: number; reason: Error }>;
  dispose(reason?: Error): void;
}

const REPLACED = Symbol("replaced");
let nextGeneration = 0;

/** 一个逻辑连接一个 scope；不按路径全局索引，也不持有任何 session 状态。 */
export class ServiceConnectionScope {
  private active?: AbortController;

  replace(): AbortSignal {
    const previous = this.active;
    const current = new AbortController();
    this.active = current;
    previous?.abort(REPLACED);
    return current.signal;
  }

  dispose(): void {
    const current = this.active;
    this.active = undefined;
    current?.abort();
  }
}

export interface SurfaceAccessOptions {
  signal?: AbortSignal;
  /** 可选：在现有 hello 路径要求 Host 明确声明这些布尔能力。 */
  requiredCapabilities?: readonly Exclude<keyof HostCapabilities, "compression">[];
}

interface ConnectionLifetimeOptions extends SurfaceAccessOptions {
  /** 同一路由复用时，新建即撤销旧代，包括尚未 open 的 WebSocket。 */
  scope?: ServiceConnectionScope;
}

export type ServiceConnectionOptions = ConnectionLifetimeOptions & ServiceAccessOptions;

export interface ConnectionAttempt {
  readonly generation: number;
  readonly signal?: AbortSignal;
  /** Surface 的本代占位；在任何可能同步重入的终止回调之前撤销。 */
  retire?(): void;
}

// 桌面 base 和远端端口直接走 create*，不一定有 Surface 或外部 signal。重载只撤销
// 本页的观察者；BFCache 恢复后新申请用新信号，旧代理及迟到的申请不能随页面复活。
let page: AbortController | undefined;
function pageLifetime(): AbortSignal | undefined {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  if (!page) {
    page = new AbortController();
    window.addEventListener("pagehide", () => page?.abort(), { capture: true });
    window.addEventListener("pageshow", () => {
      if (page?.signal.aborted) page = new AbortController();
    }, { capture: true });
  }
  return page.signal;
}

export function beginAttempt(
  options: ConnectionLifetimeOptions & { scope: ServiceConnectionScope },
): ConnectionAttempt & { signal: AbortSignal };
export function beginAttempt(options: ConnectionLifetimeOptions): ConnectionAttempt;
export function beginAttempt({ scope, signal }: ConnectionLifetimeOptions): ConnectionAttempt {
  const generation = ++nextGeneration;
  const lifetime = pageLifetime();
  // 已撤销的申请不能顶掉仍在工作的连接。先占代再通知旧监听器，允许同步重入。
  if (signal?.aborted) return { generation, signal };
  if (lifetime?.aborted) return { generation, signal: lifetime };
  const signals = [scope?.replace(), signal, lifetime].filter((item): item is AbortSignal => !!item);
  return { generation, signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0] };
}

export function aborted({ generation, signal }: ConnectionAttempt): ServiceConnectionError {
  return new ServiceConnectionError(
    signal?.reason === REPLACED ? "stale_connection" : "connection_aborted",
    generation,
    "not-started",
  );
}

// 观察者异常不是坏帧，不能打断同轮后续监听器或触发传输层断线处理。
function notify<T>(listener: (value: T) => void, value: T): void {
  try {
    listener(value);
  } catch (error) {
    queueMicrotask(() => { throw error; });
  }
}

/** SDK 不接管 RPC 队列和事件分类，只持有本代实际注册的监听句柄。 */
function guardChannels(
  client: ChannelClient,
  assertCurrent: (beforeSend: boolean) => void,
  isCurrent: () => boolean,
  subscriptions: Set<() => void>,
): IChannelClient {
  return {
    getChannel<T extends IChannel>(name: string): T {
      const channel = client.getChannel(name);
      const guarded: IChannel = {
        async call<R>(command: string, args?: unknown, token?: Parameters<IChannel["call"]>[2]) {
          assertCurrent(true);
          const result = await channel.call<R>(command, args, token);
          // 成功响应可能已从 pending 表移除，换代时仅 dispose 无法再拦截它。
          assertCurrent(false);
          return result;
        },
        listen<R>(event: string, args?: unknown): Event<R> {
          const subscribe = channel.listen<R>(event, args);
          return (listener) => {
            // Event 可在换代前取得、换代后才订阅。广播快照中也可能含刚被退订的监听器。
            if (!isCurrent()) return Event.None(listener);
            let active = true;
            const subscription = subscribe((data) => {
              if (active && isCurrent()) notify(listener, data);
            });
            const dispose = () => {
              if (!active) return;
              active = false;
              subscriptions.delete(dispose);
              subscription.dispose();
            };
            // EventListen 的同步发送也可能触发断线。
            if (isCurrent()) subscriptions.add(dispose);
            else dispose();
            return { dispose };
          };
        },
      };
      return guarded as T;
    },
  };
}

/** 三种 transport 共用同一 ChannelClient 生命周期；借用协议时不隐式销毁调用方的传输。 */
export function bindProtocol(
  protocol: IMessagePassingProtocol,
  options: ServiceConnectionOptions,
  attempt: ConnectionAttempt,
  release?: () => void,
  checkTransport?: () => void,
): ServiceConnection {
  const { generation, signal } = attempt;
  const required = [...(options.requiredCapabilities ?? [])];
  const changes = new Emitter<ServiceConnectionStateChange>();
  let capabilities: ServiceConnectionCapabilities | undefined;
  let principal: string | undefined;
  let closeReason: Error | undefined;
  let notStartedReason: Error | undefined;
  const isCurrent = () => {
    if (!closeReason && !signal?.aborted) checkTransport?.();
    return !closeReason && !signal?.aborted;
  };
  const subscriptions = new Set<() => void>();
  let releasingEvents = false;
  let bound = false;
  const client = new ChannelClient({
    onMessage(listener) {
      if (signal?.aborted) return Event.None(listener);
      try {
        const subscription = protocol.onMessage((message) => {
          if (!isCurrent()) return;
          try {
            listener(message);
          } catch (cause) {
            // RPC 解码失败不会产生 close；不能留下一条永远等不到 Initialize/ACK 的连接。
            // 借用协议还可能在注册时同步回放，此时交给外层回收未构造完的 client。
            if (!bound) throw cause;
            dispose(new ServiceConnectionError("connection_closed", generation, "unknown", { cause }));
          }
        });
        return {
          dispose() {
            try {
              subscription.dispose();
            } catch (error) {
              // 借用方的退订异常不能中断 ChannelClient.dispose，后者还要结算在途请求。
              queueMicrotask(() => { throw error; });
            }
          },
        };
      } catch (cause) {
        // 借用协议在订阅时就可能失效，此时还没有可供调用方 dispose 的连接。
        attempt.retire?.();
        release?.();
        throw new ServiceConnectionError("connection_closed", generation, "not-started", { cause });
      }
    },
    send(buffer) {
      if (!releasingEvents && !isCurrent()) return;
      try {
        protocol.send(buffer);
      } catch (error) {
        // 传输同步拒绝（例如 socket 已 CLOSING）也必须结算该代所有在途 RPC。
        dispose(new ServiceConnectionError("connection_closed", generation, "unknown", { cause: error }));
      }
    },
  });
  let state: ServiceConnectionState = client.isInitialized ? "ready" : "connecting";
  bound = true;

  function assertCurrent(beforeSend = false): void {
    // 外部可能先于 SDK 注册 abort 监听器，并在其中同步重入旧代理。
    if (isCurrent()) return;
    if (!closeReason) abort();
    throw beforeSend ? notStartedReason : closeReason;
  }

  function requireCapabilities(available: HostCapabilities | undefined, extra?: keyof HostCapabilities): void {
    for (const capability of extra ? [...required, extra] : required) {
      if (available?.[capability] !== true) {
        throw new ServiceConnectionError("capability_unavailable", generation, "not-started", { capability });
      }
    }
  }

  const channels = guardChannels(client, assertCurrent, isCurrent, subscriptions);
  const services = new RemoteServiceAccess(channels, options, {
    generation,
    assertCurrent,
    onClosed(cleanup) {
      changes.event(({ state }) => {
        if (state === "closed") cleanup();
      });
    },
    assertCanSend(capability) {
      assertCurrent(true);
      requireCapabilities(capabilities, capability);
    },
    dispose,
    acceptHello(hello) {
      const { connectionId, clientMode, deliveryProfile } = hello;
      if (
        capabilities &&
        (capabilities.connectionId !== connectionId ||
          capabilities.clientMode !== clientMode ||
          capabilities.deliveryProfile !== deliveryProfile ||
          principal !== hello.auth.userId)
      ) {
        throw new ServiceConnectionError("invalid_hello", generation, "not-started");
      }
      requireCapabilities(hello.capabilities);
      // 同代不能在已绑定的连接上切换账号；不要把认证主体复制给能力消费者。
      principal = hello.auth.userId;
      capabilities = Object.freeze({ ...hello.capabilities, connectionId, clientMode, deliveryProfile });
    },
  });

  function transition(next: ServiceConnectionState): void {
    const previous = state;
    state = next;
    changes.fire({ generation, previous, state, reason: closeReason });
  }

  const onDidChangeState: Event<ServiceConnectionStateChange> = (listener) => {
    // Emitter 遍历快照：前一个回调可退订后一个回调，也可同步关闭旧代。
    let active = true;
    const subscription = changes.event((change) => {
      if (active && change.state === state) notify(listener, change);
    });
    return {
      dispose() {
        active = false;
        subscription.dispose();
      },
    };
  };

  function dispose(
    reason: Error = new ServiceConnectionError("connection_closed", generation, "unknown"),
  ): void {
    if (closeReason) return;
    // 同一个终止原因有两种投递结果，不能把旧代理的新调用也算作已发送。保留 Desktop 业务错误。
    function rejection(outcome: ServiceConnectionError["outcome"]): Error {
      if (!(reason instanceof ServiceConnectionError)) return reason;
      return new ServiceConnectionError(reason.code, generation, outcome, {
        capability: reason.capability, cause: reason,
      });
    }
    closeReason = rejection("unknown");
    notStartedReason = rejection("not-started");
    capabilities = undefined;
    principal = undefined;
    signal?.removeEventListener("abort", abort);
    attempt.retire?.();
    transition("closing");
    // 带原因的 ChannelClient.dispose 只清本地表，借用的协议对端仍会继续推送。先封写、
    // 停收，再逐个退订：由 RPC 仅对已发送的最后一个 listener 发 EventDispose，绝不取消命令。
    releasingEvents = true;
    try {
      for (const unsubscribe of subscriptions) unsubscribe();
    } finally {
      releasingEvents = false;
      client.dispose(closeReason, notStartedReason);
    }
    try {
      release?.();
    } finally {
      transition("closed");
      changes.dispose();
    }
  }

  function abort(): void {
    dispose(aborted(attempt));
  }
  client.onDidInitialize(() => {
    if (isCurrent() && state === "connecting") transition("ready");
  });
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  return {
    services,
    generation,
    get state() {
      return state;
    },
    get capabilities() {
      return capabilities;
    },
    onDidChangeState,
    onDidClose: (listener) => onDidChangeState(({ state, reason }) => {
      if (state === "closed" && reason) listener({ generation, reason });
    }),
    dispose,
  };
}

export function createProtocolServiceConnection(
  protocol: IMessagePassingProtocol,
  options: ServiceConnectionOptions = {},
  release?: () => void,
): ServiceConnection {
  return bindProtocol(protocol, options, beginAttempt(options), release);
}

export function connectViaProtocol(
  protocol: IMessagePassingProtocol,
  options: ServiceConnectionOptions = {},
): IServiceAccessor {
  return createProtocolServiceConnection(protocol, options).services;
}

export interface WebSocketConnectionCloseEvent {
  code: number;
  reason: string;
  wasClean: boolean;
}

export interface WebSocketConnectionOptions extends ConnectionLifetimeOptions {
  onClose?: (event: WebSocketConnectionCloseEvent) => void;
  onOpenSocket?: (socket: WebSocket) => void;
}

function wrapBrowserWebSocket(ws: WebSocket, disconnect: () => void): ISocket {
  const onData = new Emitter<VSBuffer>();
  const onMessage = (e: MessageEvent<ArrayBuffer>) => {
    // 非二进制消息不能当作空 chunk 丢掉，否则错误端点会让 Initialize 无限等待。
    if (ws.readyState !== WebSocket.OPEN || !(e.data instanceof ArrayBuffer)) return disconnect();
    onData.fire(VSBuffer.wrap(new Uint8Array(e.data)));
  };
  ws.binaryType = "arraybuffer";
  ws.addEventListener("message", onMessage);
  return {
    onData: onData.event,
    // 关闭与错误由连接统一处理，SocketProtocol 只负责分帧。
    onClose: Event.None,
    onEnd: Event.None,
    write(buffer) {
      if (ws.readyState !== WebSocket.OPEN) throw new Error("WebSocket is not open");
      ws.send(buffer.buffer as Uint8Array<ArrayBuffer>);
    },
    end: () => ws.close(),
    drain: () => Promise.resolve(),
    dispose() {
      ws.removeEventListener("message", onMessage);
      onData.dispose();
    },
  };
}

export function openWebSocket(
  wsUrl: string,
  options: WebSocketConnectionOptions,
  attempt: ConnectionAttempt,
): Promise<ServiceConnection> {
  const { generation, signal } = attempt;
  const requiredCapabilities = [...(options.requiredCapabilities ?? [])];
  const { onOpenSocket, onClose } = options;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(aborted(attempt));
    const failed = () => new ServiceConnectionError("connection_closed", generation, "not-started");
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      // 原生错误可能带含凭据的 URL；公开错误只保留连接代和状态。
      reject(failed());
      return;
    }
    let connection: ServiceConnection | undefined;
    let socket: ISocket | undefined;
    let protocol: SocketProtocol | undefined;
    let opening = true;
    let released = false;
    let awaitingNativeClose = false;
    function finishOpening(): void {
      opening = false;
      signal?.removeEventListener("abort", abort);
      ws.removeEventListener("open", open);
    }
    function forgetClose(): void {
      awaitingNativeClose = false;
      ws.removeEventListener("close", close);
      signal?.removeEventListener("abort", forgetClose);
    }
    function release(): void {
      if (released) return;
      released = true;
      finishOpening();
      ws.removeEventListener("error", disconnect);
      // error 之后通常还有一次携带原生原因的 close。只为这个窗口保留回调，若中途
      // 重载或换代必须立即摘掉；显式 dispose 触发的 close 不能再通知旧页面。
      if (awaitingNativeClose && !signal?.aborted && onClose) {
        signal?.addEventListener("abort", forgetClose, { once: true });
      } else {
        forgetClose();
      }
      protocol?.dispose();
      socket?.dispose();
      if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) ws.close();
    }
    function fail(error: Error): void {
      // 构造 ChannelClient 失败时可能已先释放 socket；Promise 仍须结算。
      attempt.retire?.();
      reject(error);
      release();
    }
    function abort(): void {
      fail(aborted(attempt));
    }
    function disconnect(): void {
      if (released) return;
      awaitingNativeClose = true;
      if (connection) connection.dispose();
      else fail(signal?.aborted ? aborted(attempt) : failed());
    }
    function close({ code, reason, wasClean }: CloseEvent): void {
      if (released && !awaitingNativeClose) return;
      // 原生 close 已到，不能在 release 中再次等待 close，或在回调重入时重复通知。
      forgetClose();
      if (!released) {
        if (connection) connection.dispose();
        else fail(signal?.aborted ? aborted(attempt) : failed());
      }
      if (!signal?.aborted) onClose?.({ code, reason, wasClean });
    }
    function open(): void {
      if (!opening) return;
      if (signal?.aborted) return abort();
      try {
        onOpenSocket?.(ws);
        if (!opening) return;
        if (signal?.aborted) return abort();
        if (ws.readyState !== WebSocket.OPEN) return disconnect();
        socket = wrapBrowserWebSocket(ws, disconnect);
        protocol = new SocketProtocol(socket);
        // Web 只继承连接约束，不能把任意 options 当成桌面 base 声明的可选频道。
        connection = bindProtocol(protocol, { requiredCapabilities }, attempt, release, () => {
          // readyState 会先于 close 事件改变；在 ChannelClient 登记请求前拒写，已投递的仍为 unknown。
          if (ws.readyState !== WebSocket.OPEN) disconnect();
        });
        if (signal?.aborted) return abort();
        finishOpening();
        resolve(connection);
      } catch (error) {
        // onOpenSocket、原生适配器和构造器可同步失败；不能把含 URL 的原生异常交给 UI。
        if (signal?.aborted) return abort();
        fail(error instanceof Error && "code" in error && typeof error.code === "string" ? error : failed());
      }
    }
    signal?.addEventListener("abort", abort, { once: true });
    ws.addEventListener("error", disconnect, { once: true });
    ws.addEventListener("close", close, { once: true });
    ws.addEventListener("open", open, { once: true });
    if (signal?.aborted) abort();
  });
}

export async function createWebSocketServiceConnection(
  wsUrl: string,
  options: WebSocketConnectionOptions = {},
): Promise<ServiceConnection> {
  const attempt = beginAttempt(options);
  const connection = await openWebSocket(wsUrl, options, attempt);
  // 其它 open 监听器可能在同一次事件分发中重连。不能把已撤销的连接发布给直连的 Web 入口。
  if (attempt.signal?.aborted) throw aborted(attempt);
  if (connection.state === "closing" || connection.state === "closed") {
    throw new ServiceConnectionError("connection_closed", attempt.generation, "not-started");
  }
  return connection;
}

export async function connectViaWebSocket(
  wsUrl: string,
  options?: WebSocketConnectionOptions,
): Promise<IServiceAccessor> {
  return (await createWebSocketServiceConnection(wsUrl, options)).services;
}

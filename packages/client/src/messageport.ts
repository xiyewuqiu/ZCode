import { MessagePortProtocol, type IMessagePassingProtocol } from "@zcode/rpc";
import type { IServiceAccessor } from "@zcode/services";
import { ServiceConnectionError, type ServiceAccessOptions } from "./remoteServiceAccess.js";
import { isRendererProductionBuild } from "./rendererLoggingEnv.js";
import {
  ServiceConnectionScope,
  aborted,
  beginAttempt,
  bindProtocol,
  openWebSocket,
  type ConnectionAttempt,
  type ServiceConnection,
  type ServiceConnectionOptions,
  type SurfaceAccessOptions,
  type WebSocketConnectionOptions,
} from "./websocket.js";

function logMessagePortDebug(message: string): void {
  // 生产构建下 renderer 连接日志不输出，避免窗口启动和重连路径产生同步 console 成本。
  if (isRendererProductionBuild()) {
    return;
  }
  console.log(message);
}

export type MessagePortServiceConnection = ServiceConnection;

type CloseAwareMessagePort = MessagePort & {
  // 标准 MessagePort 没有 close 事件，但 Electron/Worker host 可能提供该扩展；
  // 用能力探测式类型保留扩展事件，不把 RPC 协议层绑死在平台实现上。
  addEventListener(type: "close", listener: EventListener): void;
  removeEventListener(type: "close", listener: EventListener): void;
};

function bindMessagePort(
  port: MessagePort,
  options: ServiceConnectionOptions,
  attempt: ConnectionAttempt,
): MessagePortServiceConnection {
  logMessagePortDebug("[messageport] creating protocol and client...");
  const closeAwarePort = port as CloseAwareMessagePort;
  let protocol: MessagePortProtocol | undefined;
  let connection: ServiceConnection | undefined;
  let released = false;
  const disconnect = () => connection?.dispose();
  const release = () => {
    if (released) return;
    released = true;
    closeAwarePort.removeEventListener("close", disconnect);
    port.removeEventListener("messageerror", disconnect);
    if (protocol) protocol.disconnect();
    else port.close();
  };
  try {
    // MessagePortProtocol 默认立即 start。等本代的 ChannelClient、错误和关闭监听全部到位
    // 再启动；注册或 start 同步失败也必须回收端口，不能遗留旧 attachment。
    protocol = new MessagePortProtocol({
      addEventListener: (type, listener) => port.addEventListener(type, listener),
      removeEventListener: (type, listener) => port.removeEventListener(type, listener),
      postMessage: (message) => port.postMessage(message),
      start() {},
      close: () => port.close(),
    });
    connection = bindProtocol(protocol, options, attempt, release);
    if (released) return connection;
    closeAwarePort.addEventListener("close", disconnect);
    if (released) return connection;
    port.addEventListener("messageerror", disconnect);
    if (released) return connection;
    connection.onDidChangeState(({ state }) => {
      if (state === "ready") {
        logMessagePortDebug("[messageport] ChannelClient received Initialize from server");
      }
    });
    logMessagePortDebug("[messageport] client created, waiting for Initialize...");
    port.start();
    return connection;
  } catch (cause) {
    const error = attempt.signal?.aborted
      ? aborted(attempt)
      : new ServiceConnectionError("connection_closed", attempt.generation, "not-started", { cause });
    if (connection) connection.dispose(error);
    else {
      attempt.retire?.();
      release();
    }
    throw error;
  }
}

/** 旧 attachment 必须同时关闭端口和 ChannelClient，不能让挂起 RPC 占住新连接的去重状态。 */
export function createMessagePortServiceConnection(
  port: MessagePort,
  options: ServiceConnectionOptions = {},
): MessagePortServiceConnection {
  return bindMessagePort(port, options, beginAttempt(options));
}

/** Desktop 的 utilityProcess 或 main 进程远程代理通过 MessagePort 暴露 ChannelServer。 */
export function connectViaMessagePort(
  port: MessagePort,
  options: ServiceConnectionOptions = {},
): IServiceAccessor {
  return createMessagePortServiceConnection(port, options).services;
}

type ProtocolAttachment = { protocol: IMessagePassingProtocol; release?: () => void };

/** 每个目标独占一个槽。端口/协议必须按代获取，不以路径或 URL 作为跨 Surface 缓存键。 */
export type SurfaceConnectionTarget =
  | {
      kind: "message-port";
      acquirePort(signal: AbortSignal): MessagePort | Promise<MessagePort>;
      services?: ServiceAccessOptions;
    }
  | {
      kind: "protocol";
      acquireProtocol(signal: AbortSignal): ProtocolAttachment | Promise<ProtocolAttachment>;
      services?: ServiceAccessOptions;
    }
  | ({ kind: "websocket"; url: string } & Pick<WebSocketConnectionOptions, "onOpenSocket" | "onClose">);

export interface SurfaceServiceAccess {
  /** 只发布已经收到 RPC Initialize 的本代连接；并不代表已经握手或可写。 */
  readonly current: ServiceConnection | undefined;
  connect(): Promise<ServiceConnection>;
  reconnect(): Promise<ServiceConnection>;
  disconnect(): void;
  dispose(): void;
}

type SurfaceAttempt = ConnectionAttempt & { readonly signal: AbortSignal };

async function acquireConnection(
  target: SurfaceConnectionTarget,
  options: ServiceConnectionOptions,
  attempt: SurfaceAttempt,
): Promise<ServiceConnection> {
  const { signal } = attempt;
  if (target.kind === "websocket") {
    return openWebSocket(target.url, { ...target, requiredCapabilities: options.requiredCapabilities }, attempt);
  }
  // 获取端可能不接受取消。迟到资源只能释放，不能再次 beginAttempt 抢掉已经发布的新代。
  if (target.kind === "message-port") {
    const port = await target.acquirePort(signal);
    if (signal.aborted) {
      port.close();
      throw aborted(attempt);
    }
    return bindMessagePort(port, options, attempt);
  }
  const { protocol, release } = await target.acquireProtocol(signal);
  if (signal.aborted) {
    release?.();
    throw aborted(attempt);
  }
  return bindProtocol(protocol, options, attempt, release);
}

/** 取消等待不依赖获取者配合；绑定后由连接自己的 abort 监听终结 Initialize 等待。 */
function acquireReady(
  target: SurfaceConnectionTarget,
  options: ServiceConnectionOptions,
  attempt: SurfaceAttempt,
): Promise<ServiceConnection> {
  const { signal, generation } = attempt;
  return new Promise((resolve, reject) => {
    const cancel = () => reject(aborted(attempt));
    if (signal.aborted) return cancel();
    signal.addEventListener("abort", cancel, { once: true });
    // 保留取消监听直到 Initialize 结算；传输已返回不代表这一代已经可以交付。
    void acquireConnection(target, options, attempt).then(
      (connection) => {
        const settle = () => {
          signal.removeEventListener("abort", cancel);
          if (signal.aborted) return cancel();
          if (connection.state === "ready") return resolve(connection);
          reject(new ServiceConnectionError("connection_closed", generation, "not-started"));
        };
        if (signal.aborted || connection.state !== "connecting") return settle();
        const listener = connection.onDidChangeState(() => {
          listener.dispose();
          settle();
        });
      },
      (cause: unknown) => {
        signal.removeEventListener("abort", cancel);
        // DOMException 的数字 code 不是业务错误码；取消、旧代与传输失败走相同的 SDK 语义。
        if (signal.aborted) return cancel();
        if (cause && typeof cause === "object" && "code" in cause && typeof cause.code === "string") {
          reject(cause);
        } else {
          reject(new ServiceConnectionError("connection_closed", generation, "not-started", { cause }));
        }
      },
    );
  });
}

/** 同一 Surface 的首次访问和重连共用一个在飞槽；不代替上层恢复订阅、命令或租约。 */
export function createSurfaceServiceAccess(
  source: SurfaceConnectionTarget,
  { signal, requiredCapabilities }: SurfaceAccessOptions = {},
): SurfaceServiceAccess {
  // 固定创建时的传输入口和能力。获取函数也可以是适配器原型上的方法，不能靠展开对象复制。
  const target: SurfaceConnectionTarget = source.kind === "message-port"
    ? { kind: source.kind, acquirePort: source.acquirePort.bind(source) }
    : source.kind === "protocol"
      ? { kind: source.kind, acquireProtocol: source.acquireProtocol.bind(source) }
      : { kind: source.kind, url: source.url, onOpenSocket: source.onOpenSocket, onClose: source.onClose };
  const options = {
    ...(source.kind !== "websocket" ? source.services : {}),
    requiredCapabilities: [...(requiredCapabilities ?? [])],
  };
  const scope = new ServiceConnectionScope();
  let pending: Promise<ServiceConnection> | undefined;
  let current: ServiceConnection | undefined;
  let disposed = false;

  function start(replace: boolean): Promise<ServiceConnection> {
    if (disposed || signal?.aborted) return Promise.reject(aborted(beginAttempt({ signal })));
    if (pending) return pending;
    if (!replace && current?.state === "ready") return Promise.resolve(current);
    current = undefined;
    // 先占槽再换代。旧连接的 closing/closed 回调能同步重入，这时必须拿到同一个 Promise。
    // 发布 current 和结算共享 Promise 在同一个同步回调中完成。异步 finally 若提前清槽，
    // 旧申请尚未交付就会被下一次 reconnect 替换，调用方却仍能收到已关闭的 services。
    const flight: Promise<ServiceConnection> = Promise.resolve()
      .then(() => acquireReady(target, options, attempt))
      .then((connection) => {
        if (attempt.signal.aborted) throw aborted(attempt);
        if (pending !== flight || connection.state !== "ready") {
          attempt.retire();
          throw new ServiceConnectionError("connection_closed", attempt.generation, "not-started");
        }
        pending = undefined;
        current = connection;
        return connection;
      }, (cause: unknown) => {
        attempt.retire();
        throw attempt.signal.aborted ? aborted(attempt) : cause;
      });
    pending = flight;
    const attempt = {
      ...beginAttempt({ scope, signal }),
      // Initialize 前的 close 可能同步重入 connect，不能等 Promise 的 catch 才撤销死槽。
      // 旧连接被主动替换时，pending 已指向新申请，绝不能一并清掉。
      retire() {
        if (pending === flight) pending = undefined;
        if (current?.generation === attempt.generation) current = undefined;
      },
    };
    return flight;
  }

  function disconnect(): void {
    current = undefined;
    pending = undefined;
    scope.dispose();
  }

  return {
    get current() {
      return !signal?.aborted && current?.state === "ready" ? current : undefined;
    },
    connect: () => start(false),
    reconnect: () => start(true),
    disconnect,
    dispose() {
      disposed = true;
      disconnect();
    },
  };
}

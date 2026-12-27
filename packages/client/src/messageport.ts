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

// 物理端口只会收到一次 Initialize。弱键不保活端口；null 表示已占用但不可共享
// （正在构造、由 Surface 独占或已释放），旧申请永远不能再 start / close 它。
const portBindings = new WeakMap<MessagePort, {
  options: ServiceConnectionOptions;
  connection: MessagePortServiceConnection;
} | null>();

function samePortOptions(left: ServiceConnectionOptions, right: ServiceConnectionOptions): boolean {
  const { requiredCapabilities: a = [], ...first } = left;
  const { requiredCapabilities: b = [], ...second } = right;
  const keys = Object.keys({ ...first, ...second }) as (keyof typeof first)[];
  return keys.every((key) => first[key] === second[key]) &&
    a.every((key) => b.includes(key)) && b.every((key) => a.includes(key));
}

/** 先判断能否复用，再申请新代；占用中、Surface 独占和已释放的端口都不可二次绑定。 */
function reusablePortConnection(
  port: MessagePort,
  options: ServiceConnectionOptions,
  surface?: SurfaceAttempt,
): MessagePortServiceConnection | undefined {
  const binding = portBindings.get(port);
  if (binding === undefined) return undefined;
  if (
    !surface && binding && !options.signal?.aborted &&
    (binding.connection.state === "connecting" || binding.connection.state === "ready") &&
    samePortOptions(binding.options, options)
  ) {
    return binding.connection;
  }
  // 不调用原 scope.replace()，否则一次误投的旧端口就会杀掉正在使用的新端口。
  const rejected = surface ?? beginAttempt({ signal: options.signal });
  throw rejected.signal?.aborted
    ? aborted(rejected)
    : new ServiceConnectionError("stale_connection", rejected.generation, "not-started");
}

function bindMessagePort(
  port: MessagePort,
  options: ServiceConnectionOptions,
  surface?: SurfaceAttempt,
): MessagePortServiceConnection {
  const existing = reusablePortConnection(port, options, surface);
  if (existing) return existing;
  portBindings.set(port, null);
  const attempt = surface ?? beginAttempt(options);
  logMessagePortDebug("[messageport] creating protocol and client...");
  const closeAwarePort = port as CloseAwareMessagePort;
  let protocol: MessagePortProtocol | undefined;
  let connection: ServiceConnection | undefined;
  let released = false;
  const disconnect = () => connection?.dispose();
  const release = () => {
    if (released) return;
    released = true;
    portBindings.set(port, null);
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
    if (!surface && !released) portBindings.set(port, { connection, options });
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
  return bindMessagePort(port, {
    ...options,
    requiredCapabilities: [...(options.requiredCapabilities ?? [])],
  });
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
      // 获取端忽略取消并返回了已由新代接管的同一端口时，迟到回调没有关闭权。
      if (!portBindings.has(port)) {
        portBindings.set(port, null);
        port.close();
      }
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
    const cancel = () => {
      attempt.retire?.();
      reject(aborted(attempt));
    };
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

/** 获取函数可能定义在适配器原型上；创建时固定入口并保留原接收者。 */
function snapshotSurfaceTarget(source: SurfaceConnectionTarget): SurfaceConnectionTarget {
  switch (source.kind) {
    case "message-port":
      return { kind: source.kind, acquirePort: source.acquirePort.bind(source) };
    case "protocol":
      return { kind: source.kind, acquireProtocol: source.acquireProtocol.bind(source) };
    case "websocket":
      return { kind: source.kind, url: source.url, onOpenSocket: source.onOpenSocket, onClose: source.onClose };
  }
}

/** 同一 Surface 的首次访问和重连共用一个在飞槽；不代替上层恢复订阅、命令或租约。 */
export function createSurfaceServiceAccess(
  source: SurfaceConnectionTarget,
  { signal, requiredCapabilities }: SurfaceAccessOptions = {},
): SurfaceServiceAccess {
  const target = snapshotSurfaceTarget(source);
  const options = {
    ...(source.kind !== "websocket" ? source.services : {}),
    requiredCapabilities: [...(requiredCapabilities ?? [])],
  };
  const scope = new ServiceConnectionScope();
  let pending: Promise<ServiceConnection> | undefined;
  let current: ServiceConnection | undefined;
  let disposed = false;

  function start(replace: boolean): Promise<ServiceConnection> {
    // 读取 state 会同步识别尚未分发 close 的失效 WS。关闭回调可能已经开了新槽或永久撤销。
    const existing = current;
    const reuse = !replace && existing && existing.state === "ready";
    if (disposed || signal?.aborted) return Promise.reject(aborted(beginAttempt({ signal })));
    if (pending) return pending;
    if (reuse && current === existing) return Promise.resolve(existing);
    current = undefined;
    // 先占槽再换代。旧连接的 closing/closed 回调能同步重入，这时必须拿到同一个 Promise。
    // 发布 current 和结算共享 Promise 在同一个同步回调中完成。异步 finally 若提前清槽，
    // 旧申请尚未交付就会被下一次 reconnect 替换，调用方却仍能收到已关闭的 services。
    const flight: Promise<ServiceConnection> = Promise.resolve()
      .then(() => acquireReady(target, options, attempt))
      .then((connection) => {
        if (pending !== flight || connection.state !== "ready" || attempt.signal.aborted) {
          attempt.retire?.();
          if (attempt.signal.aborted) throw aborted(attempt);
          throw new ServiceConnectionError("connection_closed", attempt.generation, "not-started");
        }
        pending = undefined;
        current = connection;
        return connection;
      }, (cause: unknown) => {
        attempt.retire?.();
        throw attempt.signal.aborted ? aborted(attempt) : cause;
      });
    pending = flight;
    const attempt: SurfaceAttempt = {
      ...beginAttempt({ scope, signal }),
      // Initialize 前的 close 可能同步重入 connect，不能等 Promise 的 catch 才撤销死槽。
      // 旧连接被主动替换时，pending 已指向新申请，绝不能一并清掉。
      retire() {
        // 被保留的旧 services 或忽略取消的获取器不能通过 attempt 继续引用整个访问槽。
        delete attempt.retire;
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

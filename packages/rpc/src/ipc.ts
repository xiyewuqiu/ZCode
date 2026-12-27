/**
 * Layer 4: 连接管理 —— IPCServer 和 IPCClient
 *
 * ChannelServer/ChannelClient 是单连接的 RPC 实现。
 * IPCServer/IPCClient 在其上构建连接管理能力：
 *
 * - IPCServer (1:N): 一个服务端接受多个客户端连接，
 *   每个连接独立创建 ChannelServer + ChannelClient。
 *   支持通过 Router 选择目标客户端进行调用。
 *
 * - IPCClient (1:1 双向): 既是客户端又是服务端，
 *   可以调远端的 channel，也可以注册自己的 channel 供远端调用。
 *
 * 关键协议：客户端连接后发送的第一条消息是 ctx（上下文/客户端ID），
 * 服务端据此识别客户端身份。
 */

import {
  Event,
  Emitter,
  IDisposable,
  DisposableStore,
  CancellationToken,
  CancellationTokenSource,
  EventMultiplexer,
  disposeSafely,
  toDisposable,
} from "./foundation.js";
import { BufferReader, BufferWriter, serialize, deserialize } from "./serialization.js";
import { IMessagePassingProtocol } from "./protocol.js";
// 修复原因（2026-12-27）：路由不再使用延迟频道，但双向握手仍需创建两端的通道实例。
import { ChannelClient } from "./channelClient.js";
import { ChannelServer } from "./channelServer.js";
import type {
  IChannel,
  IChannelClient,
  IChannelServer,
  IServerChannel,
} from "./channels.shared.js";
import {
  RPCErrorCode,
  RPCErrorMessage,
  createRPCError,
} from "./errors.js";
import { emitRPCLog } from "./logger.js";

function createConnectionClosedError(): Error {
  return createRPCError(
    RPCErrorCode.ConnectionClosed,
    RPCErrorMessage.ConnectionClosed,
    "ConnectionClosed",
  );
}

// ============================================================================
// Connection 相关接口
// ============================================================================

/** 客户端连接事件 */
export interface ClientConnectionEvent {
  protocol: IMessagePassingProtocol;
  readonly onDidClientDisconnect: Event<void>;
}

/** 客户端标识 */
export interface Client<TContext> {
  readonly ctx: TContext;
}

/** 连接 = 客户端标识 + 双向 channel */
interface Connection<TContext> extends Client<TContext> {
  readonly channelServer: ChannelServer<TContext>;
  readonly channelClient: ChannelClient;
}

/** 连接中心——暴露所有活跃连接 */
export interface IConnectionHub<TContext> {
  readonly connections: Connection<TContext>[];
  readonly onDidAddConnection: Event<Connection<TContext>>;
  readonly onDidRemoveConnection: Event<Connection<TContext>>;
}

/** 路由器——在多客户端场景中选择目标客户端 */
export interface IClientRouter<TContext = string> {
  routeCall(
    hub: IConnectionHub<TContext>,
    command: string,
    arg?: any,
    cancellationToken?: CancellationToken,
  ): Promise<Client<TContext>>;
  routeEvent(hub: IConnectionHub<TContext>, event: string, arg?: any): Promise<Client<TContext>>;
}

// ============================================================================
// IPCServer —— 一对多服务端
// ============================================================================

/**
 * IPCServer 是整个通信架构中的"大脑"。
 *
 * 它同时是：
 * - IChannelServer: 注册 channel 供客户端调用
 * - IRoutingChannelClient: 可以反向调用客户端的 channel（通过 Router 选择目标）
 * - IConnectionHub: 暴露所有活跃连接，支持连接增删事件
 *
 * 工作流程：
 * 1. 监听 onDidClientConnect 事件
 * 2. 客户端连接后，等待第一条消息（ctx = 客户端ID）
 * 3. 为每个连接创建独立的 ChannelServer + ChannelClient
 * 4. 把已注册的 channel 推送到新连接的 ChannelServer
 */
export class IPCServer<TContext = string>
  implements IChannelServer<TContext>, IConnectionHub<TContext>, IDisposable
{
  private channels = new Map<string, IServerChannel<TContext>>();
  private _connections = new Set<Connection<TContext>>();

  private readonly _onDidAddConnection = new Emitter<Connection<TContext>>();
  readonly onDidAddConnection = this._onDidAddConnection.event;

  private readonly _onDidRemoveConnection = new Emitter<Connection<TContext>>();
  readonly onDidRemoveConnection = this._onDidRemoveConnection.event;

  private readonly disposables = new DisposableStore();
  private readonly onClosing = new Emitter<void>();
  // close 是每条连接的唯一句柄；等待 ctx 时还没有可接收频道的服务端。
  private readonly connectionOwners = new Map<IDisposable, ChannelServer<TContext> | undefined>();
  private disposed = false;

  get connections(): Connection<TContext>[] {
    return [...this._connections];
  }

  constructor(onDidClientConnect: Event<ClientConnectionEvent>) {
    this.disposables.add(onDidClientConnect((event) => this.accept(event)));
  }

  private accept({ protocol, onDidClientDisconnect }: ClientConnectionEvent): void {
    if (this.disposed) return;
    // 半握手、构造和已发布连接共用一个 owner。任一外部注册都可能在返回句柄前回放或断连。
    const resources = new DisposableStore();
    let connection: Connection<TContext> | undefined;
    let writeError: Error | undefined;
    const close = toDisposable(() => {
      this.connectionOwners.delete(close);
      if (connection) {
        this._connections.delete(connection);
        // 断开的旧端只在本地结算，不能在重入期间把取消帧投到已换代的传输。
        if (!this.disposed) connection.channelClient.dispose(writeError ?? createConnectionClosedError());
      }
      resources.dispose();
      if (connection && !this.disposed) this._onDidRemoveConnection.fire(connection);
    });
    this.connectionOwners.set(close, undefined);
    const current = () => !this.disposed && this.connectionOwners.has(close);
    const own = <T extends IDisposable>(item: T): T => {
      if (current()) resources.add(item);
      else disposeSafely(item);
      return item;
    };
    const failed = (error: unknown) => {
      disposeSafely(close);
      emitRPCLog("error", "RPC client handshake failed", error);
    };
    // 任一方向同步拒写时，另一向的监听也归同一连接回收。背压不是拒写，不等待 drain。
    const endpoint: IMessagePassingProtocol = {
      onMessage: (listener) => protocol.onMessage((message) => {
        if (current()) listener(message);
      }),
      send: (buffer) => {
        try {
          protocol.send(buffer);
        } catch (error) {
          writeError = error instanceof Error ? error : createConnectionClosedError();
          disposeSafely(close);
          throw error;
        }
      },
    };
    try {
      own(onDidClientDisconnect(() => disposeSafely(close)));
      if (!current()) return;
      own(Event.once(protocol.onMessage)((msg) => {
        if (!current()) return;
        try {
          const ctx = deserialize(new BufferReader(msg)) as TContext;
          // 对端收到 Initialize 后可立即反调；双向读端和服务必须先就位。
          const channelClient = own(new ChannelClient(endpoint));
          if (!current()) return;
          const channelServer = own(new ChannelServer(endpoint, ctx, undefined, true));
          if (!current()) return;
          this.channels.forEach((channel, name) => channelServer.registerChannel(name, channel));
          // 修复原因（2026-12-27）：Initialize 可同步回入 registerChannel，只推给已发布连接会漏掉新增或替换。
          // 沿用 close 持有的槽位接收更新；ready 成功前不参与路由，失败时也不会发出移除事件。
          if (!current()) return;
          this.connectionOwners.set(close, channelServer);
          channelServer.ready();
          if (!current()) return;
          connection = { channelServer, channelClient, ctx };
          this._connections.add(connection);
          this._onDidAddConnection.fire(connection);
        } catch (error) {
          failed(error);
        }
      }));
    } catch (error) {
      failed(error);
    }
  }

  /**
   * 获取客户端的 channel（反向调用）。
   *
   * 当有多个客户端时，需要 router 或 filter 来选择目标：
   * - router: 实现 IClientRouter 接口，自定义路由逻辑
   * - filter: 按连接注册顺序检查，调用选中首个匹配客户端；事件监听则多播到所有匹配客户端
   */
  getChannel<T extends IChannel>(
    channelName: string,
    routerOrFilter: IClientRouter<TContext> | ((client: Client<TContext>) => boolean),
  ): T {
    const that = this;
    return {
      async call(command: string, arg?: any, token?: CancellationToken): Promise<any> {
        const connection = await that.route(routerOrFilter, "call", command, arg, token);
        if (token?.isCancellationRequested) throw createRPCError(RPCErrorCode.Cancelled, RPCErrorMessage.Cancelled);
        if (that.disposed || !that._connections.has(connection)) throw createConnectionClosedError();
        return connection.channelClient.getChannel(channelName).call(command, arg, token);
      },
      listen(event: string, arg?: any): Event<any> {
        return that.getRoutedEvent(channelName, routerOrFilter, event, arg);
      },
    } as T;
  }

  /** 路由阶段尚无 ChannelClient 接管取消。每次选择只拥有自己的 hub 监听，不取消其他等待者。 */
  private route(
    router: IClientRouter<TContext> | ((client: Client<TContext>) => boolean),
    kind: "call" | "listen",
    name: string,
    arg: any,
    token?: CancellationToken,
  ): Promise<Connection<TContext>> {
    if (this.disposed) return Promise.reject(createConnectionClosedError());
    return new Promise((resolve, reject) => {
      const listeners = new Set<IDisposable>();
      let done = false;
      const finish = (client?: Client<TContext>, error?: unknown) => {
        if (done) return;
        done = true;
        for (const listener of listeners) disposeSafely(listener);
        if (!client) reject(error);
        else if (this.disposed || !this._connections.has(client as Connection<TContext>)) {
          reject(createConnectionClosedError());
        } else resolve(client as Connection<TContext>);
      };
      // 路由器可能在 await 之后才开始监听；迟到注册不能重新挂到已取消的请求上。
      const scoped = <T>(source: Event<T>): Event<T> => (listener) => {
        if (done) return Event.None(listener);
        const sourceListener = source(listener);
        const entry = toDisposable(() => {
          listeners.delete(entry);
          sourceListener.dispose();
        });
        if (done) disposeSafely(entry);
        else listeners.add(entry);
        return entry;
      };
      const accept = (client: Client<TContext>) => finish(client);
      const fail = (error: unknown) => finish(undefined, error);
      const cancel = () => fail(createRPCError(RPCErrorCode.Cancelled, RPCErrorMessage.Cancelled));
      try {
        scoped(this.onClosing.event)(() => fail(createConnectionClosedError()));
        if (token) {
          if (token.isCancellationRequested) return cancel();
          scoped<void>((listener) => token.onCancellationRequested(listener))(cancel);
          if (token.isCancellationRequested) return cancel();
        }
        if (done) return;
        if (typeof router === "function") {
          const consider = (connection: Connection<TContext>) => {
            try {
              if (!done && this._connections.has(connection) && router(connection)) accept(connection);
            } catch (error) {
              fail(error);
            }
          };
          scoped(this.onDidAddConnection)(consider);
          for (const connection of this.connections) {
            if (done) break;
            consider(connection);
          }
          return;
        }
        const server = this;
        const hub: IConnectionHub<TContext> = {
          get connections() {
            return done ? [] : server.connections;
          },
          onDidAddConnection: scoped(this.onDidAddConnection),
          onDidRemoveConnection: scoped(this.onDidRemoveConnection),
        };
        const result =
          kind === "call"
            ? router.routeCall(hub, name, arg, token)
            : router.routeEvent(hub, name, arg);
        Promise.resolve(result).then(accept, fail);
      } catch (error) {
        fail(error);
      }
    });
  }

  /** 过滤器多播和路由器单播共享一代监听；最后一个听众离开即撤销尚未完成的路由。 */
  private getRoutedEvent<T>(
    channelName: string,
    router: IClientRouter<TContext> | ((client: Client<TContext>) => boolean),
    eventName: string,
    arg: any,
  ): Event<T> {
    let current: DisposableStore | undefined;
    const emitter = new Emitter<T>({
      onWillAddFirstListener: () => {
        if (this.disposed) return;
        const scope = new DisposableStore();
        current = scope;
        const subscriptions = new Map<Connection<TContext>, IDisposable>();
        const multiplexer = scope.add(new EventMultiplexer<T>());
        // 先接下游再绑定各端，避免注册时同步回放的首帧被吞掉。
        scope.add(multiplexer.event((data) => emitter.fire(data)));
        scope.add(this.onClosing.event(() => emitter.dispose()));
        scope.add(
          this.onDidRemoveConnection((connection) => {
            const subscription = subscriptions.get(connection);
            if (!subscription) return;
            subscriptions.delete(connection);
            disposeSafely(subscription);
            // 单播只绑定所选的这一端。断线后连 hub 监听也要释放，不自动改投同 ctx 的新端。
            if (typeof router !== "function") emitter.dispose();
          }),
        );
        const add = (connection: Connection<TContext>) => {
          if (current !== scope || subscriptions.has(connection)) return;
          if (!this._connections.has(connection)) {
            if (typeof router !== "function") emitter.dispose();
            return;
          }
          if (typeof router === "function" && !router(connection)) return;
          const channel = connection.channelClient.getChannel(channelName);
          const subscription = multiplexer.add(channel.listen<T>(eventName, arg));
          // 同步回放可导致断线或整体重订；迟到的句柄不能覆盖新一代。
          if (current === scope && this._connections.has(connection)) {
            subscriptions.set(connection, subscription);
          } else {
            disposeSafely(subscription);
            if (current === scope && typeof router !== "function") emitter.dispose();
          }
        };
        if (typeof router === "function") {
          scope.add(this.onDidAddConnection(add));
          this.connections.forEach(add);
        } else {
          const cancellation = new CancellationTokenSource();
          scope.add(toDisposable(() => cancellation.cancel()));
          scope.add(cancellation);
          this.route(router, "listen", eventName, arg, cancellation.token).then(add).catch((error) => {
            if (current !== scope || this.disposed) return;
            emitter.dispose();
            emitRPCLog("error", `RPC event routing failed: ${channelName}.${eventName}`, error);
          });
        }
      },
      onDidRemoveLastListener: () => {
        const previous = current;
        current = undefined;
        previous?.dispose();
      },
    });
    return (listener) => this.disposed ? Event.None(listener) : emitter.event(listener);
  }

  registerChannel(channelName: string, channel: IServerChannel<TContext>): void {
    if (this.disposed) return;
    this.channels.set(channelName, channel);

    for (const server of this.connectionOwners.values()) {
      server?.registerChannel(channelName, channel);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.disposables.dispose();

    this.onClosing.fire();
    this.onClosing.dispose();
    for (const close of [...this.connectionOwners.keys()]) disposeSafely(close);
    this.connectionOwners.clear();
    this._connections.clear();
    this.channels.clear();
    this._onDidAddConnection.dispose();
    this._onDidRemoveConnection.dispose();
  }
}

// ============================================================================
// IPCClient —— 一对一双向
// ============================================================================

/**
 * IPCClient 是双向的：
 * - 可以调远端的 channel (IChannelClient)
 * - 也可以注册自己的 channel 供远端调用 (IChannelServer)
 *
 * 第一条消息发送 ctx（自己的身份标识），这样服务端能识别你是谁。
 */
export class IPCClient<TContext = string>
  implements IChannelClient, IChannelServer<TContext>, IDisposable
{
  private channelClient: ChannelClient;
  private channelServer: ChannelServer<TContext>;

  constructor(protocol: IMessagePassingProtocol, ctx: TContext) {
    // ctx 仍是第一帧，但同步传输可以在 send 返回前送回 Initialize，故先安装读端。
    const writer = new BufferWriter();
    serialize(writer, ctx);
    this.channelClient = new ChannelClient(protocol);
    try {
      protocol.send(writer.buffer);
      this.channelServer = new ChannelServer(protocol, ctx);
    } catch (error) {
      this.channelClient.dispose();
      throw error;
    }
  }

  getChannel<T extends IChannel>(channelName: string): T {
    return this.channelClient.getChannel(channelName);
  }

  registerChannel(channelName: string, channel: IServerChannel<TContext>): void {
    this.channelServer.registerChannel(channelName, channel);
  }

  dispose(): void {
    this.channelClient.dispose();
    this.channelServer.dispose();
  }
}

// ============================================================================
// StaticRouter —— 简单路由器
// ============================================================================

/**
 * 根据静态条件选择客户端的路由器。
 * 例: new StaticRouter(ctx => ctx === 'main-window')
 */
export class StaticRouter<TContext = string> implements IClientRouter<TContext> {
  constructor(private fn: (ctx: TContext) => boolean | Promise<boolean>) {}

  async routeCall(hub: IConnectionHub<TContext>): Promise<Client<TContext>> {
    return this.route(hub);
  }

  async routeEvent(hub: IConnectionHub<TContext>): Promise<Client<TContext>> {
    return this.route(hub);
  }

  private async route(hub: IConnectionHub<TContext>): Promise<Client<TContext>> {
    // 异步判定期间可能发生增删。重看新增连接再睡眠，不递归保留历次等待的 Promise 链。
    for (;;) {
      const candidates = new Set(hub.connections);
      for (const connection of candidates) {
        if ((await this.fn(connection.ctx)) && hub.connections.includes(connection)) {
          return connection;
        }
      }
      if (!hub.connections.some((connection) => !candidates.has(connection))) {
        await Event.toPromise(hub.onDidAddConnection);
      }
    }
  }
}

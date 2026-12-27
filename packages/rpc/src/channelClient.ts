import { VSBuffer } from "./buffer.js";
import {
  CancellationToken,
  Event,
  Emitter,
  disposeSafely,
  toDisposable,
  type IDisposable,
} from "./foundation.js";
import { BufferReader, BufferWriter, deserialize, serialize } from "./serialization.js";
import type { IMessagePassingProtocol } from "./protocol.js";
import {
  type IChannel,
  type IChannelClient,
  type IHandler,
  type IRawResponse,
  RequestType,
  ResponseType,
} from "./channels.shared.js";

enum State {
  Uninitialized,
  Idle,
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export class ChannelClient implements IChannelClient, IDisposable {
  private state = State.Uninitialized;
  private disposeReason: Error | undefined;
  /** 仅给尚未真正发送的请求；已发出请求必须收到 unknown/closed 结论。 */
  private notStartedReason: Error | undefined;
  private activeRequests = new Set<IDisposable>();
  private handlers = new Map<number, IHandler>();
  // Promise 请求和事件监听共用 handlers，但只有前者需要在连接终结时 reject。
  // 单独维护 reject map，避免 dispose 把事件订阅误当成挂起的 RPC 请求。
  private pendingRejections = new Map<number, (error: Error) => void>();
  private lastRequestId = 0;
  private protocolListener: IDisposable | null;

  private readonly _onDidInitialize = new Emitter<void>();
  readonly onDidInitialize = this._onDidInitialize.event;
  /** Initialize 之前的请求必须在连接终结时解除等待，不能把微任务链永远挂在旧代上。 */
  private readonly initializationWaiters = new Set<(initialized: boolean) => void>();

  constructor(private protocol: IMessagePassingProtocol) {
    this.protocolListener = this.protocol.onMessage((msg) => this.onBuffer(msg));
  }

  get isInitialized(): boolean {
    return this.state === State.Idle && !this.disposeReason;
  }

  getChannel<T extends IChannel>(channelName: string): T {
    return {
      call: (command: string, arg?: any, cancellationToken?: CancellationToken) => {
        if (this.disposeReason) {
          return Promise.reject(this.notStartedReason);
        }
        return this.requestPromise(channelName, command, arg, cancellationToken);
      },
      listen: (event: string, arg?: any) => {
        if (this.disposeReason) {
          return Event.None;
        }
        return this.requestEvent(channelName, event, arg);
      },
    } as T;
  }

  private requestPromise(
    channelName: string,
    name: string,
    arg?: any,
    cancellationToken = CancellationToken.None,
  ): Promise<any> {
    const id = this.lastRequestId++;

    if (cancellationToken.isCancellationRequested) {
      return Promise.reject(new Error("Cancelled"));
    }
    if (this.disposeReason) return Promise.reject(this.notStartedReason);

    let disposable: IDisposable | undefined;
    let initializationWaiter: IDisposable | undefined;
    const result = new Promise<any>((resolve, reject) => {
      this.pendingRejections.set(id, reject);
      const doRequest = () => {
        initializationWaiter?.dispose();
        initializationWaiter = undefined;

        // dispose/cancel 可能发生在 Initialize 之前；此时不能再把已经 rejected
        // 的请求发送到新连接或已终结的传输上。
        if (this.disposeReason || !this.pendingRejections.has(id)) {
          return;
        }

        const handler: IHandler = (response) => {
          switch (response.type) {
            case ResponseType.PromiseSuccess:
              this.handlers.delete(id);
              this.pendingRejections.delete(id);
              resolve(response.data);
              return;
            case ResponseType.PromiseError: {
              this.handlers.delete(id);
              this.pendingRejections.delete(id);
              const error = new Error(response.data.message) as Error & Record<string, unknown>;
              error.name = response.data.name;
              if (response.data.stack) {
                error.stack = response.data.stack.join("\n");
              }
              const passthroughKeys = [
                "code",
                "kind",
                "status",
                "retryAfterMs",
                "data",
                "detail",
                "details",
                "taskId",
                "traceId",
                "retryable",
                "profileId",
              ] as const;
              for (const key of passthroughKeys) {
                const value = response.data[key];
                if (value !== undefined) {
                  error[key] = value;
                }
              }
              reject(error);
              return;
            }
            case ResponseType.PromiseErrorObj:
              this.handlers.delete(id);
              this.pendingRejections.delete(id);
              reject(response.data);
              return;
          }
        };

        try {
          const buffer = this.encodeRequest(RequestType.Promise, id, channelName, name, arg);
          // toJSON/getter 可同步触发取消或换代；只有真正交给 send 的请求才算在途。
          if (this.disposeReason || !this.pendingRejections.has(id)) return;
          this.handlers.set(id, handler);
          this.send(buffer);
        } catch (error) {
          // 等待 Initialize 后才序列化的请求也要结算原 Promise，不能只拒绝内部 then。
          this.handlers.delete(id);
          this.pendingRejections.delete(id);
          reject(error);
        }
      };

      // send 可以同步回包、触发取消或断线。先登记取消，再让请求离开本端；取消帧
      // 也可能同步带回响应，因此必须先摘掉本地 owner，不能让回包抢走取消终态。
      const cancel = () => {
        if (this.disposeReason || !this.pendingRejections.delete(id)) return;
        initializationWaiter?.dispose();
        const sent = this.handlers.delete(id);
        reject(new Error("Cancelled"));
        if (sent) this.sendCancelOrDispose(RequestType.PromiseCancel, id);
      };
      try {
        disposable = cancellationToken.onCancellationRequested(cancel);
        if (cancellationToken.isCancellationRequested) cancel();
      } catch (error) {
        this.pendingRejections.delete(id);
        disposeSafely(disposable);
        reject(error);
        return;
      }
      if (!this.pendingRejections.has(id)) {
        disposeSafely(disposable);
        return;
      }
      this.activeRequests.add(disposable);
      if (this.state === State.Idle) {
        doRequest();
      } else {
        initializationWaiter = this.waitForInitialization((initialized) => {
          initializationWaiter = undefined;
          if (initialized) doRequest();
        });
      }
    });

    return result.finally(() => {
      initializationWaiter?.dispose();
      if (disposable && this.activeRequests.delete(disposable)) disposeSafely(disposable);
    });
  }

  private requestEvent(channelName: string, name: string, arg?: any): Event<any> {
    let currentId: number | undefined;
    let initializationWaiter: IDisposable | undefined;
    const emitter = new Emitter<any>({
      onWillAddFirstListener: () => {
        // Initialize 之前退订、换代，甚至同一 Event 再订阅，都不能复活旧的 listen 请求。
        const id = this.lastRequestId++;
        currentId = id;
        this.activeRequests.add(emitter);
        const cancelInitializationWaiter = () => {
          initializationWaiter?.dispose();
          initializationWaiter = undefined;
        };
        const fail = (error: unknown) => {
          // 旧代请求的失败回调不能拆掉已经重入建立的新订阅。
          if (currentId !== id) return;
          currentId = undefined;
          cancelInitializationWaiter();
          this.handlers.delete(id);
          this.activeRequests.delete(emitter);
          emitter.dispose();
          console.error(`RPC event subscription failed: ${channelName}.${name}`, error);
        };
        const doRequest = () => {
          if (this.disposeReason || currentId !== id) return;
          cancelInitializationWaiter();
          const handler: IHandler = (response) => {
            // 退订/重订阅后的迟到响应只属于旧代，不能继续污染新 Event。
            if (currentId !== id) {
              this.handlers.delete(id);
              return;
            }
            if (response.type === ResponseType.EventFire) {
              emitter.fire(response.data);
            } else if (response.type === ResponseType.EventError) {
              const error = new Error(response.data.message);
              error.name = response.data.name;
              if (response.data.stack) error.stack = response.data.stack.join("\n");
              fail(error);
            }
          };
          try {
            const buffer = this.encodeRequest(RequestType.EventListen, id, channelName, name, arg);
            if (this.disposeReason || currentId !== id) return;
            this.handlers.set(id, handler);
            this.send(buffer);
          } catch (error) {
            fail(error);
          }
        };
        if (this.isInitialized) doRequest();
        else {
          initializationWaiter = this.waitForInitialization((initialized) => {
            initializationWaiter = undefined;
            if (initialized) doRequest();
          });
        }
      },
      onDidRemoveLastListener: () => {
        const id = currentId;
        currentId = undefined;
        initializationWaiter?.dispose();
        initializationWaiter = undefined;
        this.activeRequests.delete(emitter);
        if (id !== undefined && this.handlers.delete(id) && !this.disposeReason) {
          this.sendCancelOrDispose(RequestType.EventDispose, id);
        }
      },
    });
    // 旧代理可能在关闭前就已拿到惰性 Event，也可能在本次广播的前一个监听器中发生换代。
    return (listener) => {
      if (this.disposeReason) return Event.None(listener);
      return emitter.event((data) => {
        if (!this.disposeReason) listener(data);
      });
    };
  }

  private encodeRequest(
    type: RequestType,
    id: number,
    channelName: string,
    name: string,
    arg?: any,
  ): VSBuffer {
    const writer = new BufferWriter();
    serialize(writer, [type, id, channelName, name]);
    serialize(writer, arg);
    return writer.buffer;
  }

  private send(buffer: VSBuffer): void {
    try {
      this.protocol.send(buffer);
    } catch (error) {
      // send 失败就是传输终结信号：当前请求和同一连接的其他请求都必须
      // fail-closed，不能只拒绝当前调用后继续让旧 client 接收新请求。
      const reason = asError(error);
      this.dispose(reason);
      throw reason;
    }
  }

  private sendCancelOrDispose(
    type: RequestType.PromiseCancel | RequestType.EventDispose,
    id: number,
  ): void {
    const writer = new BufferWriter();
    serialize(writer, [type, id]);
    serialize(writer, undefined);
    try {
      this.protocol.send(writer.buffer);
    } catch (error) {
      // 正常退订和取消也会率先发现拒写。连接已在关闭时 dispose 幂等，不再递归发帧。
      this.dispose(asError(error));
    }
  }

  private onBuffer(message: VSBuffer): void {
    if (this.disposeReason) return;
    // 修复原因：同一 protocol 上还有反向 ChannelServer（host ↔ 远端 WebSocket 两端都是），对方发来的
    // 请求也会到这里。原来先解码消息体再判断类型，每条请求都被完整解码两次，大请求（例如数据同步的
    // 归档）白白多花一倍 CPU。修法：先读消息头，只解码属于本端的响应体。
    const reader = new BufferReader(message);
    const header = deserialize(reader);
    const type = header[0] as ResponseType;

    switch (type) {
      case ResponseType.Initialize:
        this.onResponse({ type: ResponseType.Initialize });
        return;
      case ResponseType.PromiseSuccess:
      case ResponseType.PromiseError:
      case ResponseType.EventFire:
      case ResponseType.EventError:
      case ResponseType.PromiseErrorObj:
        this.onResponse({
          type,
          id: header[1],
          data: deserialize(reader),
        } as IRawResponse);
        return;
    }
  }

  private onResponse(response: IRawResponse): void {
    if (this.disposeReason) return;
    if (response.type === ResponseType.Initialize) {
      if (this.isInitialized) return;
      this.state = State.Idle;
      const waiters = [...this.initializationWaiters];
      this.initializationWaiters.clear();
      for (const resolve of waiters) resolve(true);
      this._onDidInitialize.fire();
      return;
    }

    this.handlers.get(response.id)?.(response);
  }

  private waitForInitialization(listener: (initialized: boolean) => void): IDisposable {
    if (this.disposeReason) {
      listener(false);
      return toDisposable(() => {});
    }
    if (this.state === State.Idle) {
      listener(true);
      return toDisposable(() => {});
    }
    this.initializationWaiters.add(listener);
    return toDisposable(() => this.initializationWaiters.delete(listener));
  }

  dispose(reason?: Error, notStartedReason?: Error): void {
    if (this.disposeReason) return;
    const rejection = reason ?? new Error("ChannelClient disposed");
    if (!reason) rejection.name = "ConnectionClosed";
    this.disposeReason = rejection;
    this.notStartedReason = notStartedReason ?? rejection;
    const waiters = [...this.initializationWaiters];
    this.initializationWaiters.clear();
    for (const resolve of waiters) resolve(false);
    disposeSafely(this.protocolListener);
    this.protocolListener = null;

    // 显式 dispose 仍可能发生在 transport 尚未真正关闭的窗口；先通知对端收掉
    // 已发出的 call/listen，避免服务端继续持有事件订阅。传输已坏时 send helper 自己吞掉异常。
    if (!reason) {
      for (const id of this.handlers.keys()) {
        this.sendCancelOrDispose(
          this.pendingRejections.has(id) ? RequestType.PromiseCancel : RequestType.EventDispose,
          id,
        );
      }
    }

    // handler 在实际发送时才安装。等待 Initialize 的请求和旧代理新调用确定未发出；
    // 已发出的命令在断线/换代时结果未知，绝不能据此重发。
    for (const [id, reject] of this.pendingRejections) {
      reject(this.handlers.has(id) ? this.disposeReason : this.notStartedReason);
    }
    this.handlers.clear();
    this.pendingRejections.clear();
    for (const disposable of this.activeRequests) disposeSafely(disposable);
    this.activeRequests.clear();
    this._onDidInitialize.dispose();
  }
}

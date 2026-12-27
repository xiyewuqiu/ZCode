import { VSBuffer } from "./buffer.js";
import {
  type IDisposable,
  CancellationTokenSource,
  disposeSafely,
  toDisposable,
} from "./foundation.js";
import { BufferReader, BufferWriter, deserialize, serialize } from "./serialization.js";
import type { IMessagePassingProtocol } from "./protocol.js";
import {
  type IChannelServer,
  type IRawResponse,
  type IServerChannel,
  RequestType,
  ResponseType,
} from "./channels.shared.js";

interface ActiveRequest {
  cancelled: boolean;
  disposable: IDisposable;
}

interface PendingRequest {
  request: any;
  timer: ReturnType<typeof setTimeout>;
}

export class ChannelServer<TContext = string> implements IChannelServer<TContext>, IDisposable {
  private channels = new Map<string, IServerChannel<TContext>>();
  /** 当前连接上每个 request id 的唯一 owner；迟到回调必须先通过 identity 检查。 */
  private activeRequests = new Map<number, ActiveRequest>();
  private pendingRequests = new Map<string, PendingRequest[]>();
  private pendingById = new Map<number, PendingRequest>();
  private pendingFlushTimers = new Set<ReturnType<typeof setTimeout>>();
  private protocolListener: IDisposable | null;
  private disposed = false;

  constructor(
    private protocol: IMessagePassingProtocol,
    private ctx: TContext,
    private timeoutDelay = 1000,
    private deferInit = false,
  ) {
    this.protocolListener = this.protocol.onMessage((msg) => this.onRawMessage(msg));
    if (!this.deferInit) {
      this.sendResponse({ type: ResponseType.Initialize });
    }
  }

  ready(): void {
    if (!this.disposed) {
      this.sendResponse({ type: ResponseType.Initialize });
    }
  }

  registerChannel(channelName: string, channel: IServerChannel<TContext>): void {
    if (this.disposed) return;
    this.channels.set(channelName, channel);
    const timer = setTimeout(() => {
      this.pendingFlushTimers.delete(timer);
      if (!this.disposed) this.flushPendingRequests(channelName);
    }, 0);
    this.pendingFlushTimers.add(timer);
  }

  private encodeResponse(response: IRawResponse): VSBuffer {
    const writer = new BufferWriter();
    if (response.type === ResponseType.Initialize) {
      serialize(writer, [response.type]);
      serialize(writer, undefined);
    } else {
      serialize(writer, [response.type, response.id]);
      serialize(writer, response.data);
    }
    return writer.buffer;
  }

  private sendResponse(response: IRawResponse, owner?: ActiveRequest): void {
    if (this.disposed) return;
    let buffer: VSBuffer;
    try {
      buffer = this.encodeResponse(response);
    } catch (error) {
      // 循环引用、BigInt 等在入队前就会失败。只终结这一笔，不能让对端无限等回包，
      // 更不能把本连接其他订阅一起拆掉。错误帧不再携带无法编码的原值。
      if (response.type === ResponseType.Initialize) throw error;
      const data = { name: "Error", message: "RPC response serialization failed", stack: undefined };
      const { id, type } = response;
      response = type === ResponseType.EventFire || type === ResponseType.EventError
        ? { id, type: ResponseType.EventError, data }
        : { id, type: ResponseType.PromiseError, data };
      buffer = this.encodeResponse(response);
    }

    // 序列化能执行用户 getter，期间可能已退订、换代或关闭。拒写则不能猜测是否交付并重发。
    if (this.disposed) return;
    if (owner && response.type !== ResponseType.Initialize && !this.isCurrentRequest(response.id, owner)) return;
    try {
      this.protocol.send(buffer);
    } catch (error) {
      this.dispose();
      console.error("RPC response send failed", error);
      return;
    }
    if (owner && response.type === ResponseType.EventError && this.isCurrentRequest(response.id, owner)) {
      this.disposeActiveRequest(response.id);
    }
  }

  private onRawMessage(message: VSBuffer): void {
    if (this.disposed) return;

    // 同一 protocol 上还可能有反向 ChannelClient；先读消息头，只解码属于本端的请求体，
    // 避免把对方响应当成请求，也避免大请求体被错误解码两次。
    const reader = new BufferReader(message);
    const header = deserialize(reader);
    const type = header[0] as RequestType;

    switch (type) {
      case RequestType.Promise:
        this.onPromise({
          type,
          id: header[1],
          channelName: header[2],
          name: header[3],
          arg: deserialize(reader),
        });
        return;
      case RequestType.EventListen:
        this.onEventListen({
          type,
          id: header[1],
          channelName: header[2],
          name: header[3],
          arg: deserialize(reader),
        });
        return;
      case RequestType.PromiseCancel:
      case RequestType.EventDispose:
        this.disposeActiveRequest(header[1]);
        return;
    }
  }

  private isCurrentRequest(id: number, active: ActiveRequest): boolean {
    return !this.disposed && !active.cancelled && this.activeRequests.get(id) === active;
  }

  private activate(id: number, active: ActiveRequest): boolean {
    // 释放旧 owner 会同步回入取消、同 id 重订或断线。先登记新 owner，回来后只认本代。
    const pending = this.pendingById.get(id);
    if (pending) this.removePendingRequest(pending);
    const previous = this.activeRequests.get(id);
    this.activeRequests.set(id, active);
    disposeSafely(previous?.disposable);
    return this.isCurrentRequest(id, active);
  }

  private onPromise(request: {
    type: RequestType.Promise;
    id: number;
    channelName: string;
    name: string;
    arg: any;
  }): void {
    if (this.disposed) return;

    const channel = this.channels.get(request.channelName);
    if (!channel) {
      this.collectPendingRequest(request);
      return;
    }

    const cts = new CancellationTokenSource();
    const active: ActiveRequest = {
      cancelled: false,
      disposable: toDisposable(() => {
        active.cancelled = true;
        try {
          cts.cancel();
        } finally {
          cts.dispose();
        }
      }),
    };
    if (!this.activate(request.id, active)) return;

    let promise: Promise<any>;
    try {
      promise = channel.call(this.ctx, request.name, request.arg, cts.token);
    } catch (error) {
      promise = Promise.reject(error);
    }

    Promise.resolve(promise)
      .then(
        (data) => {
          if (!this.isCurrentRequest(request.id, active)) return;
          this.sendResponse({ id: request.id, data, type: ResponseType.PromiseSuccess }, active);
        },
        (error) => {
          if (!this.isCurrentRequest(request.id, active)) return;
          if (error instanceof Error) {
            const rpcErrorPayload: {
              message: string;
              name: string;
              stack: string[] | undefined;
              code?: unknown;
              kind?: unknown;
              status?: unknown;
              retryAfterMs?: unknown;
              data?: unknown;
              detail?: unknown;
              details?: unknown;
              taskId?: unknown;
              traceId?: unknown;
              retryable?: unknown;
              profileId?: unknown;
            } = {
              message: error.message,
              name: error.name,
              stack: error.stack ? error.stack.split("\n") : undefined,
            };
            const errorRecord = error as Error & Record<string, unknown>;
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
              // Host 的远程等待点用 profileId 指明实际操作线路，必须继续透传。
              "profileId",
            ] as const;
            for (const key of passthroughKeys) {
              const value = errorRecord[key];
              if (value !== undefined) {
                rpcErrorPayload[key] = value;
              }
            }
            this.sendResponse(
              { id: request.id, data: rpcErrorPayload, type: ResponseType.PromiseError },
              active,
            );
            return;
          }

          this.sendResponse({ id: request.id, data: error, type: ResponseType.PromiseErrorObj }, active);
        },
      )
      .catch(() => {
        // 业务 Error 的 stack 或扩展字段本身也可能是会抛错的 getter。
        if (!this.isCurrentRequest(request.id, active)) return;
        this.sendResponse({
          id: request.id,
          type: ResponseType.PromiseError,
          data: { name: "Error", message: "RPC error serialization failed", stack: undefined },
        }, active);
      })
      .finally(() => {
        if (this.activeRequests.get(request.id) !== active) return;
        this.activeRequests.delete(request.id);
        // 已交付的正常终态只释放监听，不能把完成误报成用户取消。
        cts.dispose();
      });
  }

  private onEventListen(request: {
    type: RequestType.EventListen;
    id: number;
    channelName: string;
    name: string;
    arg: any;
  }): void {
    if (this.disposed) return;

    const channel = this.channels.get(request.channelName);
    if (!channel) {
      this.collectPendingRequest(request);
      return;
    }

    let listenerDisposable: IDisposable | undefined;
    const active: ActiveRequest = {
      cancelled: false,
      disposable: toDisposable(() => {
        active.cancelled = true;
        listenerDisposable?.dispose();
      }),
    };
    if (!this.activate(request.id, active)) return;

    try {
      const event = channel.listen(this.ctx, request.name, request.arg);
      // 取事件和绑定监听都是外部调用，前者已经退订时不再启动后者。
      if (!this.isCurrentRequest(request.id, active)) return;
      const disposable = event((data) => {
        if (!this.isCurrentRequest(request.id, active)) return;
        this.sendResponse({ id: request.id, data, type: ResponseType.EventFire }, active);
      });
      // 首帧同步回放可能在句柄返回前触发退订、换代或拒写。
      if (this.isCurrentRequest(request.id, active)) listenerDisposable = disposable;
      else disposeSafely(disposable);
    } catch (error) {
      if (!this.isCurrentRequest(request.id, active)) return;
      // 已结束的终端等资源会拒绝迟到订阅；独立失败帧不会被旧客户端当作业务事件。
      let data: { name: string; message: string; stack?: string[] };
      try {
        data = {
          name: error instanceof Error ? error.name : "Error",
          message: error instanceof Error ? error.message : String(error),
          ...(error instanceof Error && error.stack ? { stack: error.stack.split("\n") } : {}),
        };
      } catch {
        data = { name: "Error", message: "RPC event subscription failed" };
      }
      this.sendResponse({ id: request.id, type: ResponseType.EventError, data }, active);
    }
  }

  private disposeActiveRequest(id: number): void {
    const pending = this.pendingById.get(id);
    if (pending) this.removePendingRequest(pending);

    const active = this.activeRequests.get(id);
    if (!active) return;
    this.activeRequests.delete(id);
    disposeSafely(active.disposable);
  }

  private collectPendingRequest(request: any): void {
    // 与 activate 一样，先换好占位再释放旧监听，保证重入取消能找到新请求。
    const previous = this.activeRequests.get(request.id);
    this.activeRequests.delete(request.id);
    const oldPending = this.pendingById.get(request.id);
    if (oldPending) this.removePendingRequest(oldPending);

    const pendingRequests = this.pendingRequests.get(request.channelName) ?? [];
    if (pendingRequests.length === 0) {
      this.pendingRequests.set(request.channelName, pendingRequests);
    }

    const pending: PendingRequest = {
      request,
      timer: setTimeout(() => this.onPendingRequestTimeout(pending), this.timeoutDelay),
    };
    pendingRequests.push(pending);
    this.pendingById.set(request.id, pending);
    disposeSafely(previous?.disposable);
  }

  private onPendingRequestTimeout(pending: PendingRequest): void {
    if (this.disposed || this.pendingById.get(pending.request.id) !== pending) return;
    this.removePendingRequest(pending);

    const request = pending.request;
    console.error(`Unknown channel: ${request.channelName}`);
    if (request.type === RequestType.Promise) {
      this.sendResponse({
        id: request.id,
        data: {
          name: "Unknown channel",
          message: `Channel name '${request.channelName}' timed out after ${this.timeoutDelay}ms`,
          stack: undefined,
        },
        type: ResponseType.PromiseError,
      });
      return;
    }

    // EventListen 也必须有终结帧；只打印日志而保留 pending 数组会造成泄漏，
    // 客户端还会永远以为订阅正在建立。
    this.sendResponse({
      id: request.id,
      type: ResponseType.EventError,
      data: {
        name: "Unknown channel",
        message: `Channel name '${request.channelName}' timed out after ${this.timeoutDelay}ms`,
      },
    });
  }

  private removePendingRequest(pending: PendingRequest): void {
    clearTimeout(pending.timer);
    if (this.pendingById.get(pending.request.id) === pending) {
      this.pendingById.delete(pending.request.id);
    }

    const requests = this.pendingRequests.get(pending.request.channelName);
    if (!requests) return;
    const index = requests.indexOf(pending);
    if (index >= 0) requests.splice(index, 1);
    if (requests.length === 0) this.pendingRequests.delete(pending.request.channelName);
  }

  private flushPendingRequests(channelName: string): void {
    const requests = this.pendingRequests.get(channelName);
    if (!requests) return;
    this.pendingRequests.delete(channelName);

    for (const pending of requests) {
      clearTimeout(pending.timer);
      if (this.pendingById.get(pending.request.id) !== pending) continue;
      this.pendingById.delete(pending.request.id);
      if (this.disposed) continue;
      switch (pending.request.type) {
        case RequestType.Promise:
          this.onPromise(pending.request);
          break;
        case RequestType.EventListen:
          this.onEventListen(pending.request);
          break;
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.protocolListener?.dispose();
    this.protocolListener = null;

    for (const timer of this.pendingFlushTimers) clearTimeout(timer);
    this.pendingFlushTimers.clear();

    for (const pending of this.pendingById.values()) clearTimeout(pending.timer);
    this.pendingById.clear();
    this.pendingRequests.clear();

    const activeRequests = [...this.activeRequests.values()];
    this.activeRequests.clear();
    for (const active of activeRequests) active.disposable.dispose();

    // ChannelServer 是单连接 owner；断连后释放 channel 引用，不能让服务对象被旧连接长期保活。
    this.channels.clear();
  }
}

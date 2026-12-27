/**
 * Layer 0: 基础设施
 * - IDisposable / DisposableStore: 资源生命周期管理
 * - Event / Emitter: 事件系统
 * - CancellationToken: 取消令牌
 *
 * 这些是整个 IPC 框架的地基，所有上层模块都依赖它们。
 */

import { emitRPCLog } from "./logger.js";

// ============================================================================
// Disposable - 资源释放模式
// ============================================================================

export interface IDisposable {
  dispose(): void;
}

export function toDisposable(fn: () => void): IDisposable {
  return { dispose: once(fn) };
}

// 释放外部监听器可能同步抛错；不能因此跳过同一连接剩余的退订和请求结算。
export function disposeSafely(item: IDisposable | undefined | null): void {
  try {
    item?.dispose();
  } catch (error) {
    emitRPCLog("error", "RPC cleanup failed", error);
  }
}

function once(fn: () => void): () => void {
  // 长寿命 Store 可能仍持有已退订的句柄；执行前断开闭包，既防重入也释放旧连接和监听器。
  let pending: (() => void) | undefined = fn;
  return () => {
    const run = pending;
    pending = undefined;
    run?.();
  };
}

/**
 * DisposableStore 收集多个 IDisposable，统一释放。
 * VS Code 里几乎每个类都有一个 DisposableStore 来管理子资源。
 */
export class DisposableStore implements IDisposable {
  private items = new Set<IDisposable>();
  private isDisposed = false;

  add<T extends IDisposable>(item: T): T {
    if (this.isDisposed) {
      emitRPCLog("warn", "Adding to a disposed DisposableStore");
      item.dispose();
      return item;
    }
    this.items.add(item);
    return item;
  }

  dispose(): void {
    if (this.isDisposed) {
      return;
    }
    this.isDisposed = true;
    for (const item of this.items) {
      disposeSafely(item);
    }
    this.items.clear();
  }
}

// ============================================================================
// Event System - 事件系统
// ============================================================================

/**
 * Event<T> 就是一个函数签名：传入 listener，返回一个 IDisposable 用于取消订阅。
 * 这是整个 IPC 框架中事件流转的核心类型。
 */
export type Event<T> = (listener: (e: T) => void) => IDisposable;

export namespace Event {
  /** 永远不触发的事件 */
  export const None: Event<any> = () => ({ dispose() {} });

  /** 只触发一次就自动取消订阅 */
  export function once<T>(event: Event<T>): Event<T> {
    return (listener) => {
      // 注册时就可能同步回放首帧。先封住重入，等源返回真实句柄后再补退订。
      let done = false;
      let subscription: IDisposable | undefined;
      const stop = toDisposable(() => {
        done = true;
        disposeSafely(subscription);
      });
      subscription = event((e) => {
        if (done) return;
        stop.dispose();
        listener(e);
      });
      if (done) disposeSafely(subscription);
      return stop;
    };
  }

  /** 把事件转为 Promise，resolve 后自动取消订阅 */
  export function toPromise<T>(event: Event<T>): Promise<T> {
    return new Promise((resolve) => once(event)(resolve));
  }

  /** 过滤事件 */
  export function filter<T>(event: Event<T>, fn: (e: T) => boolean): Event<T> {
    return (listener) =>
      event((e) => {
        if (fn(e)) {
          listener(e);
        }
      });
  }

  /** 映射事件 */
  export function map<T, R>(event: Event<T>, fn: (e: T) => R): Event<R> {
    return (listener) => event((e) => listener(fn(e)));
  }
}

/**
 * Emitter<T> 是事件的发射器。
 *
 * 关键设计：
 * - onWillAddFirstListener: 第一个订阅者到来时触发（懒初始化资源）
 * - onDidRemoveLastListener: 最后一个订阅者离开时触发（释放资源）
 *
 * 这个"懒订阅"机制在 IPC 框架中至关重要——
 * ChannelClient 的 requestEvent 正是利用它来实现
 * "有人监听才发送 EventListen 请求，无人监听就发 EventDispose"。
 */
export class Emitter<T> implements IDisposable {
  private listeners = new Set<(e: T) => void>();
  private disposed = false;
  private options?: EmitterOptions;

  constructor(options?: EmitterOptions) {
    this.options = options;
  }

  get event(): Event<T> {
    return (listener: (e: T) => void) => {
      if (this.disposed) {
        return { dispose() {} };
      }

      const isFirst = this.listeners.size === 0;
      this.listeners.add(listener);

      const subscription = toDisposable(() => {
        if (this.listeners.delete(listener) && this.listeners.size === 0) {
          this.options?.onDidRemoveLastListener?.();
        }
      });
      if (isFirst) {
        try {
          this.options?.onWillAddFirstListener?.();
        } catch (error) {
          // 首次绑定失败时调用方拿不到句柄，必须在这里撤掉占位监听。
          disposeSafely(subscription);
          throw error;
        }
      }
      return subscription;
    };
  }

  fire(event: T): void {
    if (this.disposed) {
      return;
    }
    // 一端异常不能截断其他订阅的终态；同步投递失败仍须对上层可见，不能误 ACK。
    let errors: unknown[] | undefined;
    for (const listener of [...this.listeners]) {
      if (!this.listeners.has(listener)) continue;
      try {
        listener(event);
      } catch (error) {
        (errors ??= []).push(error);
      }
    }
    if (errors?.length === 1) throw errors[0];
    if (errors) throw new AggregateError(errors, "RPC event delivery failed");
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const hadListeners = this.listeners.size > 0;
    this.listeners.clear();
    if (hadListeners) this.options?.onDidRemoveLastListener?.();
  }
}

interface EmitterOptions {
  onWillAddFirstListener?: () => void;
  onDidRemoveLastListener?: () => void;
}

/**
 * Relay 是一个"事件中继器"，可以动态切换输入源。
 * 用于 getDelayedChannel 中：先创建 Relay，等 channel promise resolve 后切换 input。
 */
export class Relay<T> implements IDisposable {
  private source?: Event<T>;
  private binding?: { subscription?: IDisposable };
  private disposed = false;
  private emitter = new Emitter<T>({
    onWillAddFirstListener: () => this.bind(),
    onDidRemoveLastListener: () => {
      const previous = this.binding;
      this.binding = undefined;
      disposeSafely(previous?.subscription);
    },
  });

  readonly event = this.emitter.event;

  set input(event: Event<T>) {
    if (this.disposed) return;
    this.source = event;
    // delayed channel 的 Promise 可能在最后一位听众离开后才返回。
    if (this.binding) this.bind();
  }

  private bind(): void {
    const previous = this.binding;
    const binding: { subscription?: IDisposable } = {};
    this.binding = binding;
    disposeSafely(previous?.subscription);
    if (!this.source || this.binding !== binding) return;
    const subscription = this.source((e) => {
      if (this.binding === binding) this.emitter.fire(e);
    });
    // 首帧回调可同步切源或退订，旧句柄不得覆盖新一代。
    if (this.binding === binding) binding.subscription = subscription;
    else disposeSafely(subscription);
  }

  dispose(): void {
    this.disposed = true;
    this.source = undefined;
    this.emitter.dispose();
  }
}

/**
 * EventMultiplexer 聚合多个事件源为一个事件。
 * IPCServer 的事件过滤路由用它合并所有匹配客户端的事件流。
 */
export class EventMultiplexer<T> implements IDisposable {
  private readonly emitter = new Emitter<T>();
  private readonly disposables = new Set<IDisposable>();
  private disposed = false;

  readonly event = this.emitter.event;

  add(event: Event<T>): IDisposable {
    if (this.disposed) return toDisposable(() => {});
    let subscription: IDisposable | undefined;
    // 每路退出时从集合摘掉自身，不能把已断开的连接一直保留到多播结束。
    const entry = toDisposable(() => {
      this.disposables.delete(entry);
      disposeSafely(subscription);
    });
    this.disposables.add(entry);
    try {
      subscription = event((e) => {
        if (this.disposables.has(entry)) this.emitter.fire(e);
      });
    } catch (error) {
      entry.dispose();
      throw error;
    }
    if (this.disposed) disposeSafely(subscription);
    return entry;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.emitter.dispose();
    for (const d of this.disposables) d.dispose();
  }
}

// ============================================================================
// CancellationToken - 取消令牌
// ============================================================================

export interface CancellationToken {
  readonly isCancellationRequested: boolean;
  readonly onCancellationRequested: Event<void>;
}

export namespace CancellationToken {
  export const None: CancellationToken = {
    isCancellationRequested: false,
    onCancellationRequested: Event.None,
  };
}

export class CancellationTokenSource implements IDisposable {
  private _token?: CancellationToken;
  private emitter = new Emitter<void>();
  private _isCancelled = false;

  get token(): CancellationToken {
    if (!this._token) {
      const source = this;
      this._token = {
        get isCancellationRequested() {
          // 取消状态必须是动态读取；快照值会让 ChannelServer 的退订/断连
          // 已触发 cancel，但业务 channel 仍观察到 false，导致工作继续占住旧连接。
          return source._isCancelled;
        },
        onCancellationRequested: this.emitter.event,
      };
    }
    return this._token;
  }

  cancel(): void {
    if (!this._isCancelled) {
      this._isCancelled = true;
      this.emitter.fire();
    }
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

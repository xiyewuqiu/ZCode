import type { ServiceCollection } from "./collection.js";
import { createServiceLogger } from "./logger/serviceLogger.js";

export type LocalRuntimeCompositionState = "new" | "starting" | "ready" | "closing" | "closed" | "failed";

export interface LocalRuntimeComposition<TServices extends ServiceCollection> {
  /** Concurrent callers share one flight, including its failure. Adopt before asynchronous wiring. */
  start(factory: (adopt: (services: TServices) => void) => Promise<TServices>): Promise<TServices>;
  /** Begin best-effort shutdown on the current stack. */
  dispose(): Promise<void>;
  /** Begin shutdown and wait for the service factory's existing cleanup path. */
  disposeAndWait(): Promise<void>;
  readonly state: LocalRuntimeCompositionState;
  readonly services: TServices | undefined;
}

/** 同步工厂未返回就失败，调用方拿不到集合；只传递既有回收屏障，不再移交服务。 */
export class LocalServiceAssemblyError extends Error {
  constructor(cause: unknown, readonly cleanup: Promise<void>) {
    super(cause instanceof Error ? cause.message : "Local service assembly failed", { cause });
  }
}

export interface LocalRuntimeCompositionOptions<TServices extends ServiceCollection> {
  dispose: (services: TServices) => void | Promise<void>;
  disposeAndWait: (services: TServices) => Promise<void>;
}

export function createLocalRuntimeComposition<TServices extends ServiceCollection>(
  options: LocalRuntimeCompositionOptions<TServices>,
  // Node 装配层持有真实依赖。异步检查只返回同步激活动作，不能自行发布端口或改变组合状态。
  prepare?: (services: TServices) => Promise<() => void> | undefined,
  claim?: (services: TServices) => void,
): LocalRuntimeComposition<TServices> {
  let state: LocalRuntimeCompositionState = "new";
  let services: TServices | undefined;
  let startFlight: Promise<TServices> | undefined;
  let closeFlight: Promise<void> | undefined;
  let factoryPending = false;
  let waitForRelease = true;
  const released = new WeakSet<TServices>();
  const cleanups: Promise<void>[] = [];
  const cleanupErrors: unknown[] = [];

  function track(cleanup: Promise<void>): void {
    // adopt 可先于工厂返回很久；立即观察异常，不能等到启动结算才挂 catch。
    cleanups.push(cleanup.catch((error: unknown) => { cleanupErrors.push(error); }));
  }

  function release(created: TServices, detached = false): void {
    if (released.has(created)) return;
    released.add(created);
    // 退订会同步重入，先登记身份和屏障，再在当前栈发起清理。exit 不会继续跑微任务。
    const flight = Promise.withResolvers<void>();
    if (detached) {
      // 工厂已经交卷的回调不再属于本次启动，不能让迟到的异物污染正常集合的关闭结果。
      void flight.promise.catch((error: unknown) => {
        createServiceLogger("service-disposal").warn(undefined, "释放工厂结束后迟到的服务集合失败", error);
      });
    } else {
      track(flight.promise);
    }
    try {
      flight.resolve(waitForRelease ? options.disposeAndWait(created) : options.dispose(created));
    } catch (error) {
      flight.reject(error);
    }
  }

  async function drain(): Promise<void> {
    // 等待期间还可能发生迟到移交；不能只等待关闭瞬间的快照。
    for (const cleanup of cleanups) await cleanup;
    if (cleanupErrors.length === 1) throw cleanupErrors[0];
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "Local service cleanup failed");
  }

  function canPublish(created: TServices): boolean {
    return state === "starting" && created === services && created.lifecycle === "open";
  }

  function adopt(created: TServices): void {
    // 修复原因（2026-12-28）：另一个组合可能交回原集合，甚至在本次工厂结束后才交回。
    // 必须先确认接收权，再决定是否回收异物；拒绝借用不能顺带关闭原 owner 的集合。
    if (created !== services) claim?.(created);
    const replacement = services && services !== created;
    if (!factoryPending || state !== "starting" || replacement || created.lifecycle !== "open" || released.has(created)) {
      // 迟到/替换不能覆盖 owner，也不能因抛错把新集合遗留给已结束的工厂。
      if (created !== services) release(created, !factoryPending);
      throw new Error(replacement
        ? "Local execution composition cannot replace its service collection"
        : "Local execution composition disposed during initialization");
    }
    services = created;
  }

  const start = (
    factory: (adopt: (services: TServices) => void) => Promise<TServices>,
  ): Promise<TServices> => {
    // 已完成的启动 Promise 仍然引用旧服务，关闭检查不能排在复用它之后。
    if (state === "closing" || state === "closed" || (state === "ready" && services?.lifecycle !== "open")) {
      return Promise.reject(new Error("Local execution composition is closing"));
    }
    if (startFlight) return startFlight;
    state = "starting";
    const flight = Promise.withResolvers<TServices>();
    startFlight = flight.promise;
    factoryPending = true;
    void (async () => {
      try {
        const created = await factory(adopt);
        adopt(created);
        factoryPending = false;
        const preparing = prepare?.(created);
        if (preparing) {
          const activate = await preparing;
          // 修复原因（2026-12-27）：持库检查期间可以收到关闭，启动后台时也会同步回调宿主。
          // 两处都必须核对原集合，不能用晚到的启动结果覆盖 closing 或发布已释放的服务。
          if (!canPublish(created)) throw new Error("Local execution closed before activation");
          activate();
        }
        if (!canPublish(created)) throw new Error("Local execution closed before publication");
        state = "ready";
        flight.resolve(created);
      } catch (error) {
        factoryPending = false;
        if (state === "starting") state = "failed";
        if (error instanceof LocalServiceAssemblyError) track(error.cleanup);
        const cause = error instanceof LocalServiceAssemblyError ? error.cause : error;
        if (services) release(services);
        services = undefined;
        try {
          await drain();
        } catch (cleanupError) {
          flight.reject(new AggregateError([cause, cleanupError], "Local execution initialization and cleanup failed"));
          return;
        }
        flight.reject(cause);
      }
    })();
    return flight.promise;
  };

  const disposeWith = (wait: boolean): Promise<void> => {
    if (closeFlight) return closeFlight;
    state = "closing";
    const flight = Promise.withResolvers<void>();
    closeFlight = flight.promise;
    // 关闭先于首次移交时，迟到集合也必须遵守第一次关闭选定的同步/排空路径。
    waitForRelease = wait;
    if (services) release(services);
    void (async () => {
      try {
        // 启动错误由 start 报告；关闭只报告回收错误，并包含工厂抛错前自己接管的资源。
        if (startFlight) await Promise.allSettled([startFlight]);
        await drain();
      } finally {
        services = undefined;
        startFlight = undefined;
        state = "closed";
      }
    })().then(flight.resolve, flight.reject);
    return closeFlight;
  };

  return {
    start,
    dispose: () => disposeWith(false),
    disposeAndWait: () => disposeWith(true),
    get state() {
      return state;
    },
    get services() {
      return state === "ready" && services?.lifecycle === "open" ? services : undefined;
    },
  };
}

import type { ContextEngine } from "./contract.js";

// 保留增量调用方的原入口；目录过滤规则和全量扫描共用一个实现。
export { createChangeFilter } from "./scanner.js";

/**
 * 索引生命周期（v3 M2）。
 *
 * `contract.ts` 在 M0 已冻结，`ContextEngine` 接口不能追加方法，所以生命周期入口
 * 以独立接口 + duck typing 暴露：`packages/services/src/context` 用
 * `isContextIndexLifecycle(engine)` 判定后调用，旧 Host/旧引擎不受影响。
 *
 * 实现约定（`ContextIndexer`）：
 * - `pause` 同步撤销本代，保留未处理的路径与重扫请求；
 * - `resume` / 显式 `refresh` 解除抑制；旧代退出前重复请求合并；
 * - `cancel` 撤销本代、丢弃排队路径并禁止自动重启，已落库数据保留；
 * - 省略 `workspacePath` 表示作用到该实例所有工作区。
 */
export interface ContextIndexLifecycle {
  pause(workspacePath?: string): void;
  resume(workspacePath?: string): void;
  cancel(workspacePath?: string): void;
}

/** duck typing 守卫：只依赖方法存在，不依赖具体类。 */
export function isContextIndexLifecycle(
  engine: ContextEngine,
): engine is ContextEngine & ContextIndexLifecycle {
  const candidate = engine as Partial<ContextIndexLifecycle>;
  return (
    typeof candidate.pause === "function" &&
    typeof candidate.resume === "function" &&
    typeof candidate.cancel === "function"
  );
}

/** 监听器的大批量回退只能排队，不能借用会解除暂停的显式 refresh。 */
const MAX_INCREMENTAL_PATHS = 40;

export interface IndexBatch {
  full: boolean;
  /** 只有显式重建/继续可以接管未完成的持久代；查询和监听只能请求自动补建。 */
  explicit: boolean;
  paths: ReadonlySet<string>;
  signal: AbortSignal;
}

/**
 * 每个工作区只有一个写入者：变更/重扫 → 待处理集合 → 取走本批 → 提交或归还。
 * running 覆盖整段排空过程，运行令牌只覆盖一代；两者分开，旧代退出前的继续请求才不会丢失。
 * 这里不依赖数据库，因此尚未打开的工作区也能接受暂停、取消和监听事件。
 */
export class WorkspaceIndexRuns {
  private mode: "active" | "paused" | "cancelled" = "active";
  private controller = new AbortController();
  private pendingFull: "automatic" | "explicit" | null = null;
  private pendingPaths = new Set<string>();
  private activeBatch: IndexBatch | null = null;
  private drainPromise: Promise<void> | null = null;
  /** cancel 丢弃当前队列后，resume 必须用一次显式全量重建恢复事实，不能拿旧批次冒充继续。 */
  private cancelledNeedsFull = false;

  /** 外层只能加入或等待排空，不能替旧批次清掉新 owner。 */
  get running(): Promise<void> | null {
    return this.drainPromise;
  }

  get paused(): boolean {
    return this.mode === "paused";
  }

  get suppressed(): boolean {
    return this.mode !== "active";
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get scanning(): boolean {
    return this.activeBatch?.full === true && !this.activeBatch.signal.aborted;
  }

  get fullPending(): boolean {
    return this.pendingFull !== null;
  }

  get hasPending(): boolean {
    // fullPending 已是布尔值；再与 null 比较会让空队列一直排空、普通文件批次也变成全量。
    return this.fullPending || this.pendingPaths.size > 0;
  }

  stop(mode: "paused" | "cancelled"): void {
    this.mode = mode;
    if (mode === "cancelled") {
      // 未执行的通知此时直接丢弃；只有打断实际在途的批次才需在显式继续时全量复核。
      this.cancelledNeedsFull ||= this.activeBatch !== null;
      this.pendingPaths.clear();
      this.pendingFull = null;
    } else if (this.activeBatch && !this.activeBatch.signal.aborted) {
      // 必须在 abort 前同步归还；旧 continuation 不得把 cancel 已清掉的请求塞回来。
      if (this.activeBatch.full) this.pendingFull = "explicit";
      this.restorePaths(this.activeBatch);
    }
    this.controller.abort();
  }

  allow(): void {
    if (!this.suppressed) return;
    const cancelled = this.mode === "cancelled";
    const needsFull = cancelled && this.cancelledNeedsFull;
    this.mode = "active";
    this.controller = new AbortController();
    this.cancelledNeedsFull = false;
    // 取消已经丢弃当前增量路径。用户在它退出前点继续，不能拿被取消的批次冒充已继续。
    if (needsFull || (this.activeBatch && cancelled)) this.pendingFull = "explicit";
  }

  requestFull(explicit = true): void {
    // 同一全量只准入一次；若首查刚占位还没取写锁，显式刷新也要能接管这次请求。
    if (this.activeBatch?.full && !this.activeBatch.signal.aborted) {
      this.activeBatch.explicit ||= explicit;
      return;
    }
    if (explicit) this.pendingFull = "explicit";
    else this.pendingFull ??= "automatic";
  }

  enqueue(path: string): void {
    // 全量可能被外部写者取代，不能提前丢弃同批通知。保留到刚超过上限即可，
    // 归还这些路径时仍能还原大批量/忽略规则变更所要求的全量，不需要无界缓存。
    if (this.mode === "cancelled" || this.pendingPaths.size > MAX_INCREMENTAL_PATHS) return;
    this.pendingPaths.add(path);
    // 根通知也只排自动全扫；扫描中收到时留给下一批，不能被当前全量吞掉。
    if (
      path === "." ||
      this.pendingPaths.size > MAX_INCREMENTAL_PATHS ||
      /(?:^|\/)\.(?:git|zcode)ignore$/u.test(path)
    ) {
      this.pendingFull ??= "automatic";
    }
  }

  private restorePaths(batch: IndexBatch): void {
    for (const path of batch.paths) this.enqueue(path);
  }

  private get refreshQueued(): boolean {
    return this.pendingFull === "explicit";
  }

  start(
    perform: (batch: IndexBatch) => Promise<boolean>,
    onIdle: (completed: boolean) => void,
  ): Promise<void> {
    if (this.running) return this.running;
    if (this.suppressed || !this.hasPending) return Promise.resolve();
    // 先占位再启动：同步进度回调也可能重入 refresh、pause 或 dispose。
    const owner = Promise.withResolvers<void>();
    this.drainPromise = owner.promise;
    const drain = async (): Promise<void> => {
      let completed = false;
      try {
        while (!this.suppressed && this.hasPending) {
          // Git 历史与查询绑定工作区运行期，不能让每次保存文件都取消它们。普通增量
          // 串行执行，依靠持久代隔离写入；只有新全量或生命周期命令才撤销整个运行期。
          const full = this.fullPending;
          const previous = full ? this.controller : null;
          if (previous) this.controller = new AbortController();
          const batch: IndexBatch = {
            full,
            explicit: this.refreshQueued,
            paths: this.pendingPaths,
            signal: this.signal,
          };
          this.activeBatch = batch;
          this.pendingPaths = new Set();
          this.pendingFull = null;
          completed = false;
          previous?.abort();
          if (batch.signal.aborted) continue;
          try {
            // 暂停已经归还、取消已经清空；旧批次即使迟到报成功，也不能驱动新代的收尾。
            const published = await perform(batch);
            if (batch.signal.aborted) continue;
            completed = published;
          } catch (error) {
            if (batch.signal.aborted) continue;
            this.restorePaths(batch);
            // 增量失败不能吞掉挂起期间已接受的重建。只消费新命令，绝不重放失败的全量本身。
            if (this.refreshQueued) continue;
            throw error;
          }
          if (!completed) {
            // 外部写者接手后只归还尚未确认的路径，不能把旧全量塞回去反复抢代。
            this.restorePaths(batch);
            if (!this.refreshQueued) break;
          }
        }
      } finally {
        const batch = this.activeBatch;
        this.activeBatch = null;
        this.drainPromise = null;
        if (batch && !batch.signal.aborted) {
          if (batch.full && !completed) {
            // 外部写者抢代或本轮全量失败，先断开同代的历史回调，再允许新的查询进入。
            const previous = this.controller;
            this.controller = new AbortController();
            previous.abort();
          }
          if (!this.running && !this.suppressed) onIdle(completed);
        }
      }
    };
    void drain().then(owner.resolve, owner.reject);
    return owner.promise;
  }
}

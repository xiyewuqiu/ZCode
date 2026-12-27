import type { ZCodeWorkspaceRef } from "@zcode/shared";
import {
  SessionLifecycleError,
  type SessionLifecycle,
  type SessionLifecycleHost,
  type SessionLifecycleOperation,
  type SessionLifecycleSnapshot,
  type SessionLifecycleState,
} from "./contract.js";

interface Flight extends PromiseWithResolvers<void> {
  operation: SessionLifecycleOperation;
  workspace?: ZCodeWorkspaceRef;
  mode?: "create" | "idleRestart";
  /** starting 通知和发布前复核不拥有物化权。 */
  binding?: boolean;
  /** 只有 restart 的旧代需要封住投影；新代 ready 通知可同步重入。 */
  retiringGeneration?: number;
}

interface ValidatingJoin {
  owner: Promise<void>;
  workspace: ZCodeWorkspaceRef;
  promise: Promise<void>;
  generation?: number;
}

interface Entry {
  snapshot: SessionLifecycleSnapshot;
  probed: boolean;
  /** 本代原 registry 引用，仅用于比较；true 表示旧宿主只能提供存在性。 */
  runtimeToken?: object | true;
  /** 只判定同一对象是否已清理，不保活旧 record，不参与在册查询。 */
  retired?: WeakSet<object>;
  flight?: Flight;
  /** 启动后重启、停止后显式恢复：两次操作之间也有 owner。 */
  queued?: Flight;
  validatingJoins: Set<ValidatingJoin>;
  releasedGeneration?: number;
}

function sameWorkspace(left: ZCodeWorkspaceRef, right: ZCodeWorkspaceRef): boolean {
  return left.workspaceKey === right.workspaceKey && left.workspacePath === right.workspacePath &&
    left.workspaceIdentity === right.workspaceIdentity && left.remoteSessionId === right.remoteSessionId;
}

function hasFinalizationRefs(token: Entry["runtimeToken"]): boolean {
  // 只读 session-execution 已持有的原 record；不能在摘除后通过 ID 重查或复制一份计数。
  return token !== undefined && token !== true && "residencyFinalizationCount" in token &&
    (token.residencyFinalizationCount ?? 0) !== 0;
}

function captureWorkspace(workspace?: ZCodeWorkspaceRef): ZCodeWorkspaceRef | undefined {
  // attachment 对象可被调用方复用；排队和异步校验不能跟着它切到另一条远端连接。
  return workspace && Object.freeze({ ...workspace });
}

function hasReservation(entry: Entry): boolean {
  return Boolean(
    entry.flight || entry.queued || entry.validatingJoins.size ||
    entry.snapshot.state === "starting" || entry.snapshot.state === "stopping" ||
    entry.snapshot.state === "faulted",
  );
}

function retiring(entry: Entry): boolean {
  // 旧实例先封写再异步预检。restart 启动新代后，允许新 opening 加入真正的新启动。
  return entry.snapshot.state === "stopping" || entry.flight?.operation === "stop" ||
    entry.queued?.operation === "restart" ||
    entry.flight?.retiringGeneration === entry.snapshot.generation;
}

function shutdownError(): SessionLifecycleError {
  return new SessionLifecycleError("conflict", "Session lifecycle is stopping");
}

/** 每个 session 一个操作所有者，覆盖初始化、部分失败清理及完整重启区间。 */
export class SessionLifecycleController implements SessionLifecycle {
  private readonly entries = new Map<string, Entry>();
  private shutdownPromise?: Promise<void>;

  constructor(private readonly host: SessionLifecycleHost) {}

  /** 进程退出：关闭闸门先于任何宿主回调；传入的是直接清理函数，不能反等 dispose。 */
  shutdown(sessionIds: Iterable<string>, release: (sessionId: string) => Promise<void>): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    const gate = Promise.withResolvers<void>();
    this.shutdownPromise = gate.promise;
    void this.drainSessions(sessionIds, release).then(gate.resolve, gate.reject);
    return gate.promise;
  }

  private async drainSessions(
    sessionIds: Iterable<string>,
    release: (sessionId: string) => Promise<void>,
  ): Promise<void> {
    // registry 既看不到尚未入册的激活，也看不到已摘除、尚未释放预留的旧实例。
    const ids = new Set(sessionIds);
    for (const [id, entry] of this.entries) {
      if (hasReservation(entry) || entry.snapshot.state === "ready") ids.add(id);
    }
    const results = await Promise.allSettled([...ids].map(async (id) => {
      const entry = this.entry(id);
      if (!entry.flight) this.probeInitialRuntime(entry);
      const [current] = await Promise.allSettled([
        entry.flight?.promise, entry.queued?.promise, ...Array.from(entry.validatingJoins, (join) => join.promise),
      ]);
      // 普通启动/预检失败不是资源泄漏。未确认清理则保留隔离，不用第二次 release 掩盖失败。
      if (entry.snapshot.state === "faulted") {
        if (current.status === "rejected") throw current.reason;
        throw new SessionLifecycleError("recoveryRequired", `Session runtime not released: ${id}`);
      }
      if (entry.snapshot.state === "ready") await this.release(id, () => release(id));
      if (this.registered(id)) {
        // 已退休的 ID 再次出现不代表本次关停拥有它，不能静默报成功或按 ID 再关一次。
        this.transition(id, "faulted");
        throw new SessionLifecycleError("resourceReleaseFailed", `Unexpected session runtime: ${id}`);
      }
    }));
    const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, "Session lifecycle shutdown failed");
  }

  private assertServing(): void {
    if (this.shutdownPromise) throw shutdownError();
  }

  /** 仅汇总生命周期占用；执行、队列、交互与发布排空由宿主另外查询。 */
  hasPendingWork(sessionId?: string): boolean {
    // 退出已经封写，排空协程尚未切到 stopping 的 ready 实例也有待完成的释放。
    const pending = (entry: Entry) => hasReservation(entry) ||
      (this.shutdownPromise !== undefined && entry.snapshot.state === "ready");
    if (sessionId !== undefined) {
      const entry = this.entries.get(sessionId);
      return entry !== undefined && pending(entry);
    }
    for (const entry of this.entries.values()) {
      if (pending(entry)) return true;
    }
    return false;
  }

  /** 未加载不代表成功卸载：空历史、半启动清理和 registry 刚摘除都不能授权交接。 */
  hasReleasedRuntime(sessionId: string): boolean {
    const entry = this.entries.get(sessionId);
    if (this.shutdownPromise || !entry || hasReservation(entry) || entry.snapshot.state !== "unloaded" ||
      entry.snapshot.lastError !== null || entry.releasedGeneration !== entry.snapshot.generation) return false;
    // 宿主读 registry 可以同步重入；返回交接凭据时不能已有后继预留。
    return !this.registered(sessionId) && !this.shutdownPromise && !hasReservation(entry);
  }

  isStopping(sessionId: string): boolean {
    if (this.shutdownPromise) return true;
    const entry = this.entries.get(sessionId);
    return entry !== undefined && retiring(entry);
  }

  /** 宿主在原 registry 入册的同步片内调用；退出后仍须认领半成品用于 discard，不能授予准入。 */
  bindRuntime(sessionId: string, record: object): void {
    if (!this.host.runtimeToken) return;
    const entry = this.entries.get(sessionId);
    if (!entry?.flight?.binding || entry.snapshot.state !== "starting") {
      throw new SessionLifecycleError("conflict", "Session runtime has no active reservation");
    }
    // registry 探测可能同步绑定了另一对象。必须先读宿主，再与本代已经认领的引用比较。
    if (this.registered(sessionId) !== record || entry.retired?.has(record) ||
      (entry.runtimeToken && entry.runtimeToken !== record)) {
      throw new SessionLifecycleError("resourceReleaseFailed", "Session runtime reservation changed");
    }
    entry.runtimeToken = record;
  }

  /** 同步准入事实；延迟回调可要求仍是原代，不查询或启动持久会话。 */
  isReady(sessionId: string, generation?: number): boolean {
    if (this.shutdownPromise) return false;
    const entry = this.entries.get(sessionId);
    if (generation !== undefined && generation !== (entry?.snapshot.generation ?? 0)) return false;
    if (entry && (entry.snapshot.state !== "ready" || retiring(entry))) return false;
    const current = this.observeRegistration(sessionId);
    const observed = this.entries.get(sessionId);
    // 探测期间若已开始退休或退出，不把旧读数当成准入。
    return !!current && !this.shutdownPromise && observed !== undefined && observed.runtimeToken === current &&
      (generation === undefined || observed.snapshot.generation === generation) &&
      observed.snapshot.state === "ready" && !retiring(observed);
  }

  private observeRegistration(sessionId: string): object | true | undefined {
    const current = this.registered(sessionId);
    // 第一次观察也可能交出代号 0。只记住已有实例的身份，不能在异步回调回来时重新认领同名对象。
    // 宿主探测若同步重入并已登记 flight，仍以它为准，不覆盖或另建 entry。
    if (current && !this.entries.has(sessionId)) {
      const entry = this.entry(sessionId);
      entry.runtimeToken = current;
      entry.snapshot.state = "ready";
      entry.probed = true;
    }
    return current;
  }

  /** 自动重载只接管仍就绪的实例；在调用者最后一次同步检查与预留 flight 之间不得 await。 */
  restartIdle(sessionId: string): Promise<void> | undefined {
    if (!this.isReady(sessionId)) return undefined;
    const entry = this.entry(sessionId);
    if (hasFinalizationRefs(entry.runtimeToken) || hasReservation(entry)) return undefined;
    // 不能等 restart 返回才登记：exists 调用期间重入的请求也必须等同一个 flight。
    return this.startRestart(sessionId, undefined, true);
  }

  idleRestartInProgress(sessionId: string): Promise<void> | undefined {
    const flight = this.entries.get(sessionId)?.flight;
    return flight?.mode === "idleRestart" ? flight.promise : undefined;
  }

  async getState(sessionId: string): Promise<SessionLifecycleSnapshot> {
    await this.assertExists(sessionId);
    if (!this.entries.has(sessionId)) this.observeRegistration(sessionId);
    const snapshot = this.entries.get(sessionId)?.snapshot ?? this.initialSnapshot(sessionId, false);
    return { ...snapshot, lastError: snapshot.lastError ? { ...snapshot.lastError } : null };
  }

  ensureReady(sessionId: string, workspace?: ZCodeWorkspaceRef): Promise<void> {
    if (this.shutdownPromise) return Promise.reject(shutdownError());
    workspace = captureWorkspace(workspace);
    const entry = this.entry(sessionId);
    const conflict = this.workspaceConflict(entry, workspace);
    if (conflict) return Promise.reject(conflict);
    if (entry.queued)
      return this.join(sessionId, entry.queued.promise, entry.queued.workspace, workspace);
    return this.run(
      sessionId,
      "ensureReady",
      async () => {
        // 热挂接在归属校验之后再读一次存在性即可；冷启动则必须先挡住未知 ID。
        if (entry.snapshot.state !== "ready") await this.assertExists(sessionId);
        this.assertServing();
        await this.host.validateActivation(sessionId, workspace);
        await this.activate(sessionId, () => this.host.activate(sessionId, workspace));
      },
      workspace,
    );
  }

  /** 产品 create/fork/resume 的内部装配入口；调用方负责其存在性规则。 */
  initialize(
    sessionId: string,
    activate: () => Promise<void>,
    workspace?: ZCodeWorkspaceRef,
    kind: "create" | "restore" = "restore",
  ): Promise<void> {
    if (this.shutdownPromise) return Promise.reject(shutdownError());
    workspace = captureWorkspace(workspace);
    const entry = this.entry(sessionId);
    // 旧 opening 的 finished 正被宿主 release 等待；内部恢复若反等 stop/restart 会形成死锁。
    // 只有显式 ensureReady 能保留 stop 之后的下一代，不能让迟到的旧投影再次唤醒它。
    if (retiring(entry) || entry.queued) {
      return Promise.reject(new SessionLifecycleError("conflict", "Session runtime is retiring"));
    }
    // create 的返回值由自己的回调填充，不能把加入别人的恢复误报为创建成功。
    if (kind === "create" && (entry.flight || entry.snapshot.state === "ready")) {
      return Promise.reject(new SessionLifecycleError("conflict", "Session runtime already claimed"));
    }
    return this.run(
      sessionId,
      "ensureReady",
      async () => {
        // 新建入口已占用不存在的 ID；不能用恢复校验查询尚未落盘的会话。
        if (workspace && kind === "restore")
          await this.host.validateActivation(sessionId, workspace);
        await this.activate(sessionId, activate);
      },
      workspace,
      kind === "create" ? "create" : undefined,
    );
  }

  stop(sessionId: string): Promise<void> {
    return this.run(sessionId, "stop", async () => {
      await this.assertExists(sessionId);
      this.host.assertCanStop(sessionId);
      await this.release(sessionId, () => this.host.release(sessionId));
    });
  }

  restart(sessionId: string, workspace?: ZCodeWorkspaceRef): Promise<void> {
    if (this.shutdownPromise) return Promise.reject(shutdownError());
    workspace = captureWorkspace(workspace);
    const entry = this.entry(sessionId);
    const conflict = this.workspaceConflict(entry, workspace);
    if (conflict) return Promise.reject(conflict);
    if (entry.queued?.operation === "restart")
      return this.join(sessionId, entry.queued.promise, entry.queued.workspace, workspace);
    return this.startRestart(sessionId, workspace, false);
  }

  private startRestart(
    sessionId: string,
    workspace: ZCodeWorkspaceRef | undefined,
    idleRestart: boolean,
  ): Promise<void> {
    return this.run(
      sessionId,
      "restart",
      async () => {
        await this.assertExists(sessionId);
        this.assertServing();
        await this.host.validateActivation(sessionId, workspace);
        this.assertServing();
        this.host.assertCanStop(sessionId);
        if (idleRestart && hasFinalizationRefs(this.entry(sessionId).runtimeToken)) {
          throw new SessionLifecycleError("conflict", "Session execution is still finalizing");
        }
        // history-first 可以只有 publisher 没有实例；重启仍必须完整失效旧发布链路。
        await this.release(sessionId, () => this.host.release(sessionId));
        // 旧代归还 presence 后，删除可能先于本次重新登记；不能用关闭前的存在性唤醒已删会话。
        this.assertServing();
        await this.assertExists(sessionId);
        await this.activate(sessionId, () => this.host.activate(sessionId, workspace));
      },
      workspace,
      idleRestart ? "idleRestart" : undefined,
    );
  }

  /** 已有关闭/删除策略使用的内部入口；旧引用只能释放自己观察到的那一代。 */
  dispose(sessionId: string, release?: () => Promise<void>, generation?: number): Promise<void> {
    if (generation !== undefined) {
      const entry = this.entries.get(sessionId);
      const sameStop = entry?.flight?.operation === "stop" && entry.runtimeToken !== undefined &&
        generation === entry.snapshot.generation;
      // 已卸载到下一次激活之间代号还没递增，不能只比数字就让旧引用再清一次历史投影。
      if (!sameStop && !this.isReady(sessionId, generation)) {
        return Promise.reject(new SessionLifecycleError("conflict", "Session runtime generation changed"));
      }
    }
    return this.run(sessionId, "stop", async () => {
      // 历史首帧可在没有 runtime 时存在，显式投影清理同样要封住旧 opening。
      if (!release && this.entry(sessionId).snapshot.state === "unloaded") return;
      await this.release(sessionId, release ?? (() => this.host.release(sessionId)));
    });
  }

  private run(
    sessionId: string,
    operation: SessionLifecycleOperation,
    work: () => Promise<void>,
    workspace?: ZCodeWorkspaceRef,
    mode?: Flight["mode"],
  ): Promise<void> {
    if (this.shutdownPromise) return Promise.reject(shutdownError());
    const entry = this.entry(sessionId);
    const conflict = this.workspaceConflict(entry, workspace);
    if (conflict) return Promise.reject(conflict);
    // 保留尚在关闭的重复 stop 幂等性；除此之外，先注册的观察者也不能抢占下一次操作。
    if (entry.queued && !(operation === "stop" && entry.flight?.operation === "stop")) {
      return Promise.reject(
        new SessionLifecycleError("conflict", `Session lifecycle ${entry.queued.operation} is pending`),
      );
    }
    const previous = entry.flight;
    const queueAfter = (operation === "ensureReady" && previous?.operation === "stop") ||
      (operation === "restart" && previous?.operation === "ensureReady");
    if (previous && !queueAfter) {
      if (
        previous.operation === operation ||
        (operation === "ensureReady" && previous.operation === "restart")
      ) {
        return this.join(sessionId, previous.promise, previous.workspace, workspace);
      }
      return Promise.reject(
        new SessionLifecycleError("conflict", `Session lifecycle ${previous.operation} is in progress`),
      );
    }
    if (entry.snapshot.state === "faulted") {
      return Promise.reject(
        new SessionLifecycleError(
          "recoveryRequired",
          "Session runtime requires workspace process recovery",
        ),
      );
    }
    // 无上下文启动已经完成，但该连接的归属校验还在途；校验本身重入也只能拿到同一个结果。
    if (!previous && operation === "ensureReady" && workspace && entry.snapshot.state === "ready") {
      for (const join of entry.validatingJoins) {
        if (join.generation === entry.snapshot.generation && sameWorkspace(join.workspace, workspace)) {
          return join.promise;
        }
      }
    }
    const flight: Flight = { ...Promise.withResolvers<void>(), operation, workspace, mode };
    if (previous) {
      // 排队和物化必须持有同一个 Promise。递归发起新请求会让切换前后的同源挂接各自校验一次。
      entry.queued = flight;
      void previous.promise.then(
        () => {
          entry.queued = undefined;
          if (this.shutdownPromise) flight.reject(shutdownError());
          else this.startFlight(entry, flight, work);
        },
        (error: unknown) => {
          // 预留失败或已删除都不是再次物化的授权，排队请求与挂接者共同观察本次失败。
          entry.queued = undefined;
          flight.reject(error);
          this.notifySettled(entry);
        },
      );
    } else {
      this.startFlight(entry, flight, work);
    }
    return flight.promise;
  }

  private startFlight(entry: Entry, flight: Flight, work: () => Promise<void>): void {
    const { operation, mode } = flight;
    // 排队重启的前置启动会进位，必须在接管时才固定要退休的代号。
    if (operation === "restart") flight.retiringGeneration = entry.snapshot.generation;
    entry.flight = flight;
    entry.snapshot.lastError = null;
    let result: Promise<void>;
    try {
      this.probeInitialRuntime(entry);
      this.assertServing();
      if (mode === "create" && entry.snapshot.state === "ready") {
        // 首次探测发现存量实例，创建者和重入的等待者都不能借用它的成功结果。
        entry.flight = undefined;
        flight.reject(new SessionLifecycleError("conflict", "Session runtime already claimed"));
        this.notifySettled(entry);
        return;
      }
      result = work();
    } catch (error) {
      result = Promise.reject(error);
    }
    const fail = (error: unknown) => {
      if (error instanceof SessionLifecycleError && error.code === "resourceReleaseFailed") {
        entry.snapshot.state = "faulted";
      }
      entry.snapshot.lastError = {
        operation,
        code:
          error instanceof SessionLifecycleError
            ? error.code
            : entry.snapshot.state === "faulted"
              ? "resourceReleaseFailed"
              : "operationFailed",
        message: error instanceof Error ? error.message : String(error),
      };
      entry.flight = undefined;
      this.publish(entry);
      // 修复原因（2026-12-27）：排队与直接启动都已预先签发 flight，失败也必须结算原 Promise。
      flight.reject(error);
      this.notifySettled(entry);
    };
    void result.then(() => {
      // ready / unloaded 通知可同步换掉注册，回执前仍须核对本代；失败时不可再按 ID 释放。
      try {
        this.assertRegistration(entry);
      } catch (error) {
        fail(error);
        return;
      }
      entry.flight = undefined;
      // ready 通知与 Promise 结算之间也可能收到退出；资源由 shutdown 接手，不再签发成功回执。
      if (this.shutdownPromise && operation !== "stop") {
        flight.reject(shutdownError());
      } else {
        // 修复原因（2026-12-27）：更早注册的成功观察者能在 join.then 前重入，须在发布前固定原代。
        for (const join of entry.validatingJoins) {
          if (join.owner === flight.promise) join.generation = entry.snapshot.generation;
        }
        flight.resolve();
      }
      this.notifySettled(entry);
    }, fail);
  }

  private join(
    sessionId: string,
    promise: Promise<void>,
    ownerWorkspace?: ZCodeWorkspaceRef,
    workspace?: ZCodeWorkspaceRef,
  ): Promise<void> {
    // 旧入口没有登记归属时，共享启动不能替代加入者的校验；等创建落盘后验证，不再激活。
    if (!workspace || ownerWorkspace) return promise;
    const entry = this.entry(sessionId);
    for (const join of entry.validatingJoins) {
      if (join.owner === promise && sameWorkspace(join.workspace, workspace)) return join.promise;
    }
    // 退出屏障必须能等实际校验结束，不能只记录计数。失败和成功都只注销自己的句柄。
    const join: ValidatingJoin = {
      owner: promise,
      workspace,
      promise: promise.then(async () => {
        this.assertServing();
        const generation = join.generation;
        // 更早登记的观察者可能已发起退休；此时再读归属会让旧 opening 与释放相互等待。
        const assertCurrent = () => {
          if (generation === undefined || !this.isReady(sessionId, generation)) {
            throw new SessionLifecycleError("conflict", "Session changed during activation validation");
          }
        };
        assertCurrent();
        await this.host.validateActivation(sessionId, workspace);
        assertCurrent();
        await this.assertExists(sessionId);
        assertCurrent();
      }).finally(() => {
        entry.validatingJoins.delete(join);
        // 旧验证只归还自己的预留，不能按 ID 唤醒替代 record 上的重载回调。
        if (join.generation === entry.snapshot.generation && entry.snapshot.state === "ready") {
          this.notifySettled(entry);
        }
      }),
    };
    entry.validatingJoins.add(join);
    return join.promise;
  }

  private notifySettled(entry: Entry): void {
    if (!this.host.onOperationSettled || this.shutdownPromise || hasReservation(entry)) return;
    const { sessionId, generation } = entry.snapshot;
    // 修复原因（2026-12-27）：摘除后两侧均为空不算身份匹配；宿主探测重入也不能切换通知对象。
    if (entry.runtimeToken && this.isReady(sessionId, generation) && !hasReservation(entry)) {
      this.host.onOperationSettled(sessionId);
    }
  }

  private workspaceConflict(
    entry: Entry,
    workspace?: ZCodeWorkspaceRef,
  ): SessionLifecycleError | undefined {
    // 启动与排队重启的归属都必须匹配，后登记的请求不能遮蔽原启动的身份。
    if (
      workspace &&
      [entry.flight?.workspace, entry.queued?.workspace].some(
        (active) => active && !sameWorkspace(active, workspace),
      )
    )
      return new SessionLifecycleError(
        "conflict",
        "Session activation workspace conflicts with the current operation",
      );
    return undefined;
  }

  private registered(sessionId: string): object | true | undefined {
    // 有身份的 registry 返回 undefined 就是缺席，不能再用布尔结果替它补一份身份。
    if (this.host.runtimeToken) return this.host.runtimeToken(sessionId);
    return this.host.hasRuntime(sessionId) ? true : undefined;
  }

  private assertRegistration(entry: Entry): void {
    if (this.registered(entry.snapshot.sessionId) !== entry.runtimeToken) {
      throw new SessionLifecycleError("resourceReleaseFailed", "Session runtime registration changed outside lifecycle");
    }
  }

  private async activate(sessionId: string, activate: () => Promise<void>): Promise<void> {
    this.assertServing();
    const entry = this.entry(sessionId);
    // 预检跨过 await 时即使同 ID 仍在，也必须是原代，而不是替代 record。
    this.assertRegistration(entry);
    this.assertServing();
    if (entry.snapshot.state === "ready") {
      // 热挂接也能跨过软删除；原 record 仍在册不能替代宿主的存在性事实。
      await this.assertExists(sessionId);
      return;
    }
    const flight = entry.flight;
    if (!flight) throw new SessionLifecycleError("conflict", "Session runtime has no active reservation");
    entry.snapshot.generation += 1;
    this.transition(sessionId, "starting");
    // starting 通知可同步触发退出或外部注册；未调用物化就没有预留，不能按 ID 清理其他实例。
    this.assertRegistration(entry);
    if (this.shutdownPromise) {
      this.transition(sessionId, "unloaded");
      throw shutdownError();
    }
    try {
      flight.binding = true;
      try {
        await activate();
      } finally {
        flight.binding = false;
        // 旧宿主无法主动绑定，失败时也要记录半成品的存在性，供同一次 discard 复核。
        if (!this.host.runtimeToken) entry.runtimeToken = this.registered(sessionId);
      }
      // 回调返回不是发布凭据；未绑定、已被替换或已经摘除的半成品不能发布 ready。
      this.assertRegistration(entry);
      this.assertServing();
      if (!entry.runtimeToken) {
        throw new SessionLifecycleError("conflict", "Session runtime missing after activation");
      }
      // presence 仲裁物化权，不替代软删除事实。发布前最后一次异步读取之后仍要核对原对象。
      if (flight.mode !== "create") {
        await this.assertExists(sessionId);
        this.assertRegistration(entry);
        this.assertServing();
      }
      this.transition(sessionId, "ready");
    } catch (error) {
      // 宿主已尝试释放尚未交给 record 的预留。再按 ID discard 既拿不到旧句柄，也不能证明安全。
      if (error instanceof SessionLifecycleError && error.code === "resourceReleaseFailed") {
        this.transition(sessionId, "faulted");
        throw error;
      }
      try {
        await this.release(sessionId, () => this.host.release(sessionId, true));
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          "Session initialization and cleanup failed",
        );
      }
      throw error;
    }
  }

  private async release(sessionId: string, release: () => Promise<void>): Promise<void> {
    const entry = this.entry(sessionId);
    const { generation, state } = entry.snapshot;
    try {
      this.assertRegistration(entry);
      this.transition(sessionId, "stopping");
      // stopping 通知也能重入。调用宿主清理前再核对一次，不能让旧回调按 ID 摘掉同名替代实例。
      this.assertRegistration(entry);
      // 未绑定的 presence 只能由物化者撤销。不能再按 ID discard，旧布尔宿主仍沿用原清理合同。
      if (state !== "starting" || !this.host.runtimeToken || entry.runtimeToken) await release();
      if (this.registered(sessionId)) {
        throw new SessionLifecycleError("resourceReleaseFailed", "Session runtime still registered after release");
      }
      // 摘除不等于已排空；若宿主过早返回，迟到的旧收尾不能为替代实例腾出准入。
      if (hasFinalizationRefs(entry.runtimeToken)) {
        throw new SessionLifecycleError("resourceReleaseFailed", "Session execution references remain after release");
      }
      // 修复原因（2026-12-27）：正常释放和半启动清理都消费了原句柄；仅记弱身份，防止旧对象重新入册。
      if (entry.runtimeToken && entry.runtimeToken !== true) {
        (entry.retired ??= new WeakSet<object>()).add(entry.runtimeToken);
      }
      entry.runtimeToken = undefined;
      // generation 0 是初始探测，不是本 owner 发布；启动失败的 discard 也不是成功卸载。
      if (state === "ready" && generation > 0) entry.releasedGeneration = generation;
      this.transition(sessionId, "unloaded");
    } catch (error) {
      // 失败/超时并非释放成功。保留隔离状态，迟到回调也不能复活下一实例。
      this.transition(sessionId, "faulted");
      throw error;
    }
  }

  private transition(sessionId: string, state: SessionLifecycleState): void {
    const entry = this.entry(sessionId);
    entry.snapshot.state = state;
    this.publish(entry);
  }

  private publish(entry: Entry): void {
    entry.snapshot.revision += 1;
    const { lastError } = entry.snapshot;
    this.host.onChange?.({ ...entry.snapshot, lastError: lastError ? { ...lastError } : null });
  }

  private initialSnapshot(sessionId: string, registered: boolean): SessionLifecycleSnapshot {
    return {
      sessionId,
      state: registered ? "ready" : "unloaded",
      generation: 0,
      revision: 0,
      lastError: null,
    };
  }

  private entry(sessionId: string): Entry {
    let entry = this.entries.get(sessionId);
    if (!entry) {
      entry = { snapshot: this.initialSnapshot(sessionId, false), probed: false, validatingJoins: new Set() };
      this.entries.set(sessionId, entry);
    }
    return entry;
  }

  private probeInitialRuntime(entry: Entry): void {
    if (entry.probed) return;
    // 先入册并登记 flight，再探测存量。否则 hasRuntime 同步重入会创建第二个 entry 覆盖原 owner。
    entry.runtimeToken = this.registered(entry.snapshot.sessionId);
    if (entry.runtimeToken) entry.snapshot.state = "ready";
    entry.probed = true;
  }

  private async assertExists(sessionId: string): Promise<void> {
    if (!(await this.host.exists(sessionId))) {
      throw new SessionLifecycleError("sessionNotFound", `Session not found: ${sessionId}`);
    }
  }
}

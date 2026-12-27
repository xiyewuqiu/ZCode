import { Emitter, type IDisposable } from "@zcode/rpc";
import {
  sessionLifecycleActivationParamsSchema,
  sessionLifecycleParamsSchema,
  sessionLifecycleResultSchema,
  sessionLifecycleSnapshotSchema,
  zcodePluginStartupDegradedSchema,
  zcodeProtocolMethods,
  zcodeProtocolNotifications,
  zcodeRuntimeCapabilitiesSchema,
  type ZCodeProtocolMessage,
  type ZCodeProtocolMethod,
  type ZCodeProtocolNotification,
  type ZCodeProtocolRequest,
  type ZCodeProtocolRequestId,
  type ZCodeProtocolTrace,
  type ZCodeWorkspaceRef,
} from "@zcode/shared";
import { V4_METHODS, type V4Method } from "@zcode/shared/zcode-protocol-v4";
import type { z } from "zod";
import { createServiceLogger, getLogErrorName } from "#src/logger/serviceLogger.js";
import type { ZCodeProtocolTransport } from "./zcodeProtocolTransport.js";
import { ZCodeStorageStartupGate } from "./zcodeStorageStartupGate.js";

const logger = createServiceLogger("zcode-agent-protocol");

// Emitter 同步分发，单个观察者抛错不能让剩余等待者永远不结算，或被 stdio 误判为坏帧而杀进程。
function observe<T>(emitter: Emitter<T>, name: string): Emitter<T>["event"] {
  return (listener) => emitter.event((event) => {
    try {
      listener(event);
    } catch (error) {
      logger.warn(undefined, "ZCode protocol observer failed", {
        name,
        errorName: getLogErrorName(error),
      });
    }
  });
}

/** 客户端可发的方法名：旧 zcodeProtocolMethods + v4/*（M3 起并存，M5 波次 2 收敛为 v4）。 */
export type ZCodeProtocolClientMethod = ZCodeProtocolMethod | V4Method;

interface ZCodeProtocolClientOptions {
  requireStorageStartup?: boolean;
  requestTimeoutMs?: number;
}

export interface ZCodeProtocolRequestTimeoutEvent {
  method: ZCodeProtocolClientMethod;
  requestId: ZCodeProtocolRequestId;
  timeoutMs: number;
  /**
   * 该请求的用途标记（如 context_file_summary / context_lineage）。
   *
   * 修复原因：后台可降级请求（上下文摘要、血缘增强）与用户主动请求共用同一条
   * workspace/generateText 通道，超时处理器原本无法区分，于是后台摘要超时也会
   * 触发「杀整个 CLI 进程」。实测日志里 18 次 generateText 超时中有多次来自
   * 这类后台来源，代价是用户正在使用的会话被连带重建。
   * 把 querySource 带到超时事件上，让消费方可以只回收请求、不回收进程。
   */
  querySource?: string;
}

interface PendingRequest<T> {
  method: string;
  observation: boolean;
  timeout: ReturnType<typeof setTimeout>;
  resumeTimeout: () => void;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
  /** dispose 批量拒绝时在此处挂 no-op catch，防止"取消即 unhandled"（见 rejectAll）。 */
  promise?: Promise<T>;
  resultSchema?: z.ZodType<T>;
  cleanupAbort?: () => void;
}

interface PendingWrite {
  reject: (error: Error) => void;
  /** 观察请求不参与空闲忙碌判定，但仍必须在连接撤销时收口。 */
  observation: boolean;
}

interface ZCodeProtocolClientRequestOptions {
  /** 单 session 操作超时不能擅自回收整个 workspace；后端仍持有操作，可另行查询。 */
  invalidateConnectionOnTimeout?: boolean;
  /** 观测不得参与 runtime 健康判定或业务空闲续期；默认保持业务请求语义。 */
  lifecycle?: "operation" | "observation";
  signal?: AbortSignal;
  trace?: ZCodeProtocolTrace;
  timeoutMs?: number;
}

export const DEFAULT_ZCODE_PROTOCOL_REQUEST_TIMEOUT_MS = 3 * 60_000;

class ZCodeProtocolClientError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "ZCodeProtocolClientError";
  }
}

export class ZCodeProtocolRequestTimeoutError extends Error {
  constructor(
    readonly method: ZCodeProtocolClientMethod,
    readonly requestId: ZCodeProtocolRequestId,
    readonly timeoutMs: number,
  ) {
    super(`ZCode Protocol request timed out: ${method}`);
    this.name = "ZCodeProtocolRequestTimeoutError";
  }
}

// 只给已进入命令传输且未取得答复的请求打标。失权、准备失败和 CLI 明确拒绝都不能查旧 ACK。
class CommandTransportError extends Error {
  constructor(cause: Error) {
    super(cause.message, { cause });
  }
}

export function isCommandDeliveryUnknown(error: unknown): boolean {
  return error instanceof CommandTransportError ||
    (error instanceof ZCodeProtocolRequestTimeoutError && error.method === V4_METHODS.command);
}

export class ZCodeProtocolClient implements IDisposable {
  /** 与已连接 workspace 的 CLI 生命周期 owner 通信；此入口不拉起或重启整个进程。 */
  readonly sessionLifecycle = {
    getState: (sessionId: string) =>
      this.request(
        zcodeProtocolMethods.sessionLifecycleGetState,
        sessionLifecycleParamsSchema.parse({ sessionId }),
        sessionLifecycleSnapshotSchema,
        { lifecycle: "observation" },
      ),
    ensureReady: (sessionId: string, workspace?: ZCodeWorkspaceRef) =>
      this.requestSessionActivation(
        zcodeProtocolMethods.sessionLifecycleEnsureReady,
        sessionId,
        workspace,
      ),
    stop: async (sessionId: string): Promise<void> => {
      await this.request(
        zcodeProtocolMethods.sessionLifecycleStop,
        sessionLifecycleParamsSchema.parse({ sessionId }),
        sessionLifecycleResultSchema,
        { invalidateConnectionOnTimeout: false },
      );
    },
    restart: (sessionId: string, workspace?: ZCodeWorkspaceRef) =>
      this.requestSessionActivation(
        zcodeProtocolMethods.sessionLifecycleRestart,
        sessionId,
        workspace,
      ),
  };

  private async requestSessionActivation(
    method:
      | typeof zcodeProtocolMethods.sessionLifecycleEnsureReady
      | typeof zcodeProtocolMethods.sessionLifecycleRestart,
    sessionId: string,
    workspace?: ZCodeWorkspaceRef,
  ) {
    if (workspace) {
      // 旧 CLI 的严格参数不接受 workspace；不能退回会丢失归属的重启，也不能重启整个进程。
      const capabilities = await this.request(
        zcodeProtocolMethods.runtimeCapabilities,
        {},
        zcodeRuntimeCapabilitiesSchema,
        // 能力查询是观察请求，等待超时不能淘汰共享 CLI 连接。
        { lifecycle: "observation" },
      );
      if (!capabilities.sessionLifecycleWorkspace)
        throw new Error("fault.sessionLifecycle.unsupported");
    }
    return this.request(
      method,
      sessionLifecycleActivationParamsSchema.parse({ sessionId, workspace }),
      sessionLifecycleResultSchema,
      { invalidateConnectionOnTimeout: false },
    );
  }

  readonly storageStartup: ZCodeStorageStartupGate;
  private readonly pending = new Map<string, PendingRequest<unknown>>();
  private readonly notificationEmitter = new Emitter<ZCodeProtocolNotification>();
  private readonly requestEmitter = new Emitter<ZCodeProtocolRequest>();
  private readonly requestTimeoutEmitter = new Emitter<ZCodeProtocolRequestTimeoutEvent>();
  // 业务请求归零时触发；观测完成不能给被观察进程续命。
  private readonly pendingDrainedEmitter = new Emitter<void>();
  private readonly closeEmitter = new Emitter<void>();
  private readonly disposables: IDisposable[] = [];
  private nextRequestId = 1;
  private disposed = false;
  private transportClosed = false;
  private activityRevision = 0;
  // 写入与 RPC 应答是两条独立的结算链。管道背压时断连也必须立即唤醒 notify/respond。
  private readonly pendingWrites = new Set<PendingWrite>();
  private readonly reverseRequests = new Set<ZCodeProtocolRequestId>();
  private waitingForStorage = 0;
  private readonly requestTimeoutMs: number;

  /** 同一次空闲探测内业务先开始又结束，单看 pending.size 会误报其间没有新工作。 */
  get operationRevision(): number {
    return this.activityRevision;
  }

  /** ProcessManager 撤销先于异步销毁；同一栅栏同步封写、拒绝在途请求并停止接受旧帧。 */
  stopAdmission(): void {
    this.closeAdmission(new Error("ZCode Protocol client disposed"));
  }

  private closeAdmission(error: Error, event?: Parameters<ZCodeStorageStartupGate["dispose"]>[0]): void {
    if (this.transportClosed) return;
    this.transportClosed = true;
    this.rejectAll(error);
    for (const pendingWrite of this.pendingWrites) pendingWrite.reject(error);
    this.pendingWrites.clear();
    this.reverseRequests.clear();
    // 主动封写和被动 EOF 都要通知原 client 的反向 RPC / 订阅 owner；transportClosed 保证仅一次。
    try {
      this.storageStartup.dispose(event);
    } finally {
      this.closeEmitter.fire();
    }
  }

  get isDisposed(): boolean {
    return this.disposed || this.transportClosed;
  }

  readonly onNotification = observe(this.notificationEmitter, "notification");
  /** 当前连接的降级投影；新进程的新连接自然重置，不跨进程保存。 */
  pluginStartupDegraded = false;
  readonly onRequest = this.requestEmitter.event;
  readonly onRequestTimeout = observe(this.requestTimeoutEmitter, "timeout");
  readonly onPendingRequestsDrained = observe(this.pendingDrainedEmitter, "drained");
  readonly onClose = observe(this.closeEmitter, "close");

  /** 当前尚未收到响应的请求数。 */
  get pendingRequestCount(): number {
    return this.pending.size;
  }

  /** 请求超时只释放本地等待；stdio 写入尚未完成时不能交给空闲探测。 */
  get hasPendingOperations(): boolean {
    return this.waitingForStorage > 0 ||
      [...this.pendingWrites].some((pendingWrite) => !pendingWrite.observation) ||
      this.reverseRequests.size > 0 || this.pendingOperationRequestCount > 0;
  }

  get pendingOperationRequestCount(): number {
    let count = 0;
    for (const pending of this.pending.values()) if (!pending.observation) count += 1;
    return count;
  }

  constructor(
    private readonly transport: ZCodeProtocolTransport,
    options?: ZCodeProtocolClientOptions,
  ) {
    this.storageStartup = new ZCodeStorageStartupGate(options?.requireStorageStartup ?? false);
    this.requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_ZCODE_PROTOCOL_REQUEST_TIMEOUT_MS;
    this.disposables.push(
      transport.onMessage((message) => this.handleMessage(message)),
      transport.onClose((event) => {
        // 运输层先于进程树清理失效，close 观察者同步重入时也不能再借出此 client。
        if (this.isDisposed) return;
        const suffix = event.reason ? `: ${event.reason}` : "";
        this.closeAdmission(new Error(`ZCode agent transport closed${suffix}`), event);
      }),
    );
  }

  get transportKind() {
    return this.transport.kind;
  }

  /**
   * 非 async 包装（CR 意见）：调用方持有的是本方法返回的 Promise，而 async 实现内部的
   * resultPromise 经 return 传播拒绝时，外层 Promise 独立参与 unhandledRejection 判定。
   * no-op catch 必须挂在最终返回对象创建点，才能覆盖 dispose/transport close 的批量拒绝
   * 与调用方挂靠 .catch() 之间的时序窗口。该 handler 只影响 unhandled 判定，不改变
   * rejection 向真实 awaiter 的传播；代价是调用方 fire-and-forget 忘挂 catch 时不再有
   * unhandled 噪声暴露，属可接受取舍（仓库内 void 调用点均自带 catch）。
   */
  request<T = unknown>(
    method: ZCodeProtocolClientMethod,
    params?: unknown,
    resultSchema?: z.ZodType<T>,
    options?: ZCodeProtocolClientRequestOptions,
  ): Promise<T> {
    const requestPromise = this.requestImpl(method, params, resultSchema, options);
    void requestPromise.catch(() => undefined);
    return requestPromise;
  }

  private async requestImpl<T = unknown>(
    method: ZCodeProtocolClientMethod,
    params?: unknown,
    resultSchema?: z.ZodType<T>,
    options?: ZCodeProtocolClientRequestOptions,
  ): Promise<T> {
    this.assertNotDisposed();
    const observation = options?.lifecycle === "observation";
    // ready 会先同步通知观察者，等待者下一微任务才登记 RPC；这段空隙仍有业务在途。
    // 不提前启动业务 watchdog，也不把只读探测计为操作或续期。
    if (this.storageStartup.isWaiting) {
      if (!observation) {
        this.waitingForStorage += 1;
        this.activityRevision += 1;
      }
      try {
        await this.storageStartup.wait(options?.signal);
        options?.signal?.throwIfAborted();
      } finally {
        if (!observation) {
          this.waitingForStorage -= 1;
          if (options?.signal?.aborted && !this.isDisposed && !this.hasPendingOperations) {
            this.pendingDrainedEmitter.fire();
          }
        }
      }
    }
    this.assertNotDisposed();
    options?.signal?.throwIfAborted();
    const id = this.nextRequestId++;
    const requestKey = String(id);
    const requestTimeoutMs = options?.timeoutMs ?? this.requestTimeoutMs;

    const resultPromise = new Promise<T>((resolve, reject) => {
      const expire = () => {
        const pending = this.pending.get(requestKey);
        if (!pending || this.isDisposed) return;
        pending.cleanupAbort?.();
        this.deletePending(requestKey);
        const error = new ZCodeProtocolRequestTimeoutError(method, id, requestTimeoutMs);
        // 到期只能证明本地未收到回复，不代表 CLI 工作已经停止。owner 只记录超时，
        // 不能据此强杀整个共享进程；控制面闲置仍需 CLI 独立确认已排空。
        if (!observation && options?.invalidateConnectionOnTimeout !== false) {
          this.requestTimeoutEmitter.fire({ method, requestId: id, timeoutMs: requestTimeoutMs });
        }
        reject(error);
      };
      const timeout = setTimeout(expire, requestTimeoutMs);

      const abortHandler = () => {
        const pending = this.pending.get(requestKey);
        if (!pending) return;
        clearTimeout(pending.timeout);
        pending.cleanupAbort?.();
        this.deletePending(requestKey);
        const reason = options?.signal?.reason;
        reject(
          reason instanceof Error ? reason : new DOMException("Request aborted", "AbortError"),
        );
      };
      const pending: PendingRequest<T> = {
        method,
        observation,
        timeout,
        resumeTimeout: () => {
          pending.timeout = setTimeout(expire, requestTimeoutMs);
        },
        resolve: resolve as (value: unknown) => void,
        reject,
        // Bug 复盘：这里曾在 executor 内直接引用外层 resultPromise，触发 TDZ
        // ReferenceError（executor 同步运行于 const 赋值完成之前），每次 request 即抛。
        // promise 绑定延后到 new Promise 返回之后完成。
        resultSchema,
        cleanupAbort: () => options?.signal?.removeEventListener("abort", abortHandler),
      };
      this.pending.set(requestKey, pending as PendingRequest<unknown>);
      if (options?.signal?.aborted) {
        abortHandler();
      } else {
        options?.signal?.addEventListener("abort", abortHandler, { once: true });
      }
    });

    // executor 内 pending.set 已同步完成；此处 resultPromise 已就绪，补绑给
    // rejectAll 做 dispose 批量拒绝的 no-op catch。同步 abort 场景 pending 已
    // 删除，get 返回 undefined，安全跳过。
    const registeredPending = this.pending.get(requestKey);
    if (registeredPending) {
      registeredPending.promise = resultPromise;
    }

    // 已在发送前取消的请求不能继续写入 transport；否则服务端会执行一个客户端已经
    // 放弃、也无法接收响应的模型任务。
    if (!this.pending.has(requestKey)) {
      return resultPromise;
    }

    // 写回调可能被管道背压挂住；先让调用方持有 resultPromise，否则超时/关闭的
    // 拒绝既无法交付也可能变成未处理拒绝。迟到的写失败只作用于原请求。
    void this.write(
      { id, method, params, ...(options?.trace ? { trace: options.trace } : {}) },
      observation,
    ).catch((error: unknown) => {
      const cause = error instanceof Error ? error : new Error(String(error));
      this.rejectResponse(id, method === V4_METHODS.command ? new CommandTransportError(cause) : cause);
    });
    const result = await resultPromise;
    // 应答与 close 可在同一批 stdio 数据内到达；只有仍在服役的连接能提交成功结果。
    this.assertNotDisposed();
    return result;
  }

  private async write(message: ZCodeProtocolMessage, observation = false): Promise<void> {
    this.assertNotDisposed();
    this.activityRevision += observation ? 0 : 1;
    let pendingWrite: PendingWrite | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const entry: PendingWrite = { reject, observation };
        pendingWrite = entry;
        this.pendingWrites.add(entry);
        // 迟到写回调只结算这个 Promise，绝不按可复用的 RPC id 去找下一代请求。
        this.transport.send(message).then(resolve, reject);
      });
      this.assertNotDisposed();
    } finally {
      if (pendingWrite) this.pendingWrites.delete(pendingWrite);
      // 观察请求不续期空闲，也不因自己的写回调完成再次启动回收计时器。
      if (!observation && !this.isDisposed && !this.hasPendingOperations) {
        this.pendingDrainedEmitter.fire();
      }
    }
  }

  notify(method: ZCodeProtocolClientMethod, params?: unknown): Promise<void> {
    return this.write({ method, params });
  }

  private writeResponse(message: ZCodeProtocolMessage & { id: ZCodeProtocolRequestId }): Promise<void> {
    this.reverseRequests.delete(message.id);
    const response = this.write(message);
    // 部分通知式反向 RPC 无等待者。关闭会同步拒绝写入；真实 await 方仍收到原错误。
    void response.catch(() => undefined);
    return response;
  }

  respond(id: ZCodeProtocolRequestId, result: unknown): Promise<void> {
    return this.writeResponse({ id, result });
  }

  respondError(
    id: ZCodeProtocolRequestId,
    error: { code: number; message: string; data?: unknown },
  ): Promise<void> {
    return this.writeResponse({ id, error });
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.disposeLocalResources();
    this.transport.dispose();
  }

  async disposeAndWait(options?: { deadlineAtMs?: number }): Promise<void> {
    const wasDisposed = this.disposed;
    if (!wasDisposed) {
      this.disposed = true;
      this.disposeLocalResources();
    }
    if (this.transport.disposeAndWait) {
      await this.transport.disposeAndWait(options);
      return;
    }
    if (!wasDisposed) {
      this.transport.dispose();
    }
  }

  private handleMessage(message: unknown): void {
    if (this.isDisposed || !message || typeof message !== "object") {
      return;
    }

    if ("result" in message && "id" in message) {
      this.resolveResponse(
        (message as { id: ZCodeProtocolRequestId; result: unknown }).id,
        (message as { result: unknown }).result,
      );
      return;
    }

    if ("error" in message && "id" in message) {
      const errorMessage = message as {
        id: ZCodeProtocolRequestId;
        error: { code: number; message: string; data?: unknown };
      };
      this.rejectResponse(
        errorMessage.id,
        new ZCodeProtocolClientError(
          errorMessage.error.message,
          errorMessage.error.code,
          errorMessage.error.data,
        ),
      );
      return;
    }

    // Worker 主动发出的反向请求或发布帧会改变刚读取的空闲事实，普通观察响应则不会。
    if ("method" in message) this.activityRevision += 1;
    if ("method" in message && "id" in message) {
      const request = message as ZCodeProtocolRequest;
      // 普通反向 RPC 在 Host 读取设置、执行工具期间也占用 Worker。旧版交互只是 V4 的旁路通知，
      // CLI 可能自行取消或自动回答而不再等待 legacy response，是否仍待审批只由 CLI 探测判定。
      if (request.method !== zcodeProtocolMethods.interactionRequestPermission &&
          request.method !== zcodeProtocolMethods.interactionRequestUserInput) {
        this.reverseRequests.add(request.id);
      }
      try {
        this.requestEmitter.fire(request);
      } catch (error) {
        // Host 处理异常不是传输故障。只结算尚未开始回写的反向请求，不能向已应答的请求再发一帧。
        logger.warn(undefined, "ZCode reverse request handler failed", {
          errorName: getLogErrorName(error),
        });
        if (this.reverseRequests.has(request.id)) {
          void this.respondError(request.id, { code: -32603, message: "Host request handler failed" });
        }
      }
      return;
    }

    if ("method" in message) {
      if (
        message.method === zcodeProtocolNotifications.pluginStartupDegraded &&
        zcodePluginStartupDegradedSchema.safeParse((message as ZCodeProtocolNotification).params)
          .success
      ) {
        this.pluginStartupDegraded = true;
      }
      if (
        message.method === "startup/storageState" &&
        this.storageStartup.accept((message as ZCodeProtocolNotification).params)
      ) {
        // 自定义/旧部署命令无法事先声明能力；首个请求可能已发出。只有首次合法启动帧
        // 能暂停这些计时器，ready 后恢复；该进程的终态不能被后续通知重新续期。
        for (const pending of this.pending.values()) {
          // 旧端首帧可能晚于探测；存储准备只暂停业务等待，不能无限延长观测的截止时间。
          if (pending.observation) continue;
          clearTimeout(pending.timeout);
          if (this.storageStartup.snapshot?.phase === "ready") pending.resumeTimeout();
        }
        if (this.storageStartup.snapshot?.phase === "failed") {
          this.rejectAll(
            new Error(`SQLite startup failed: ${this.storageStartup.snapshot.errorCode}`),
          );
        }
      }
      this.notificationEmitter.fire(message as ZCodeProtocolNotification);
    }
  }

  private resolveResponse(id: ZCodeProtocolRequestId, result: unknown): void {
    const requestKey = String(id);
    const pending = this.pending.get(requestKey);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timeout);
    pending.cleanupAbort?.();
    this.deletePending(requestKey);

    try {
      const parsed = pending.resultSchema ? pending.resultSchema.parse(result) : result;
      pending.resolve(parsed);
    } catch (error) {
      pending.reject(
        error instanceof Error
          ? error
          : new Error(`ZCode Protocol response parse failed: ${pending.method}`),
      );
    }
  }

  private rejectResponse(id: ZCodeProtocolRequestId, error: Error): void {
    const requestKey = String(id);
    const pending = this.pending.get(requestKey);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timeout);
    pending.cleanupAbort?.();
    this.deletePending(requestKey);
    pending.reject(error);
  }

  private rejectAll(error: Error): void {
    const hadPending = this.pendingOperationRequestCount > 0;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timeout);
      pending.cleanupAbort?.();
      // Bug 原因：dispose 批量拒绝发生在调用方 await 之外（如 dispose 与在飞观测长轮询
      // 竞态），拒绝先于调用方任何处置被判 unhandledRejection（vitest 运行级失败，生产
      // 等价未处理拒绝崩溃）。dispose 引发的拒绝语义是"取消"，这里先挂 no-op catch；
      // 真实 awaiter 仍照常收到该 rejection，超时/abort 路径不受影响、照常上报。
      void pending.promise?.catch(() => undefined);
      pending.reject(this.transportClosed && pending.method === V4_METHODS.command
        ? new CommandTransportError(error) : error);
    }
    this.pending.clear();
    if (hadPending && !this.isDisposed && !this.hasPendingOperations) {
      this.pendingDrainedEmitter.fire();
    }
  }

  private deletePending(requestKey: string): void {
    const pending = this.pending.get(requestKey);
    if (!this.pending.delete(requestKey)) {
      return;
    }
    if (!pending?.observation && !this.isDisposed && !this.hasPendingOperations) {
      this.pendingDrainedEmitter.fire();
    }
  }

  private disposeLocalResources(): void {
    this.stopAdmission();
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables.length = 0;
    this.notificationEmitter.dispose();
    this.requestEmitter.dispose();
    this.requestTimeoutEmitter.dispose();
    this.pendingDrainedEmitter.dispose();
    this.closeEmitter.dispose();
  }

  private assertNotDisposed(): void {
    if (this.isDisposed) {
      throw new Error("ZCode Protocol client is disposed");
    }
  }
}

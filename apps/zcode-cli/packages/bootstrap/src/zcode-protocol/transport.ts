import type {
  ZCodeProtocolError,
  ZCodeProtocolMessage,
  ZCodeProtocolNotification,
  ZCodeProtocolRequest,
  ZCodeProtocolRequestId,
  ZCodeProtocolResponse,
} from "@zcode/shared";
import {
  networkCaptureControlSchema,
  sessionLifecycleParamsSchema,
  workspaceCheckIdleParamsSchema,
  zcodeProtocolMessageSchema,
  zcodeProtocolMethods,
  zcodeProtocolNotifications,
} from "@zcode/shared";
import { V4_METHODS } from "@zcode/shared/zcode-protocol-v4";
import type { Logger } from "@zcode/contracts";

type ZCodeProtocolOutgoingMessage =
  | ZCodeProtocolError
  | ZCodeProtocolNotification
  | ZCodeProtocolRequest
  | ZCodeProtocolResponse;

type ZCodeProtocolMessageHandler = (
  message: ZCodeProtocolMessage,
) => Promise<ZCodeProtocolOutgoingMessage | undefined>;

const PROTOCOL_EOF_DRAIN_MS = 100;
// 修复原因：全连接串行会让一个会话的初始化阻塞其他会话的停止和订阅。准入与生命周期交给各自 owner。
const SESSION_LIFECYCLE_CONCURRENT_METHODS = new Set<string>([
  V4_METHODS.command,
  V4_METHODS.conversationSubscribe,
  V4_METHODS.commandsQuery,
  zcodeProtocolMethods.sessionLifecycleGetState,
  // 工作区探测不能排在长任务之后；交接由目标会话的请求计数和 lifecycle 同步封写。
  zcodeProtocolMethods.workspaceCheckIdle,
  zcodeProtocolMethods.sessionReleaseIdle,
  zcodeProtocolMethods.sessionLifecycleEnsureReady,
  zcodeProtocolMethods.sessionLifecycleStop,
  zcodeProtocolMethods.sessionLifecycleRestart,
]);
// 这些请求不等待普通队列。独立模型请求的上游退避不应阻塞能力查询、取消或历史读取。
const WORKSPACE_OR_READ_CONCURRENT_METHODS = new Set<string>([
  zcodeProtocolMethods.runtimeCapabilities,
  // Host 可能在处理反向请求时核对持久父链，列表不能反等占住串行队列的原请求。
  zcodeProtocolMethods.sessionList,
  zcodeProtocolMethods.workspaceGenerateText,
  zcodeProtocolMethods.workspaceCancelGenerateText,
  zcodeProtocolMethods.providerTestModelConnectivity,
  // 远程模型发现是只读 GET，耗时取决于上游；不能占住串行队列拖慢会话打开。
  zcodeProtocolMethods.providerListRemoteModels,
  V4_METHODS.controllerSubscribe,
  V4_METHODS.controllerResync,
  V4_METHODS.controllerUnsubscribe,
  V4_METHODS.sessionsIndexReconcile,
  V4_METHODS.conversationResync,
  V4_METHODS.conversationUnsubscribe,
  V4_METHODS.conversationRowsRange,
  V4_METHODS.conversationInputPrediction,
  V4_METHODS.conversationPlans,
  V4_METHODS.conversationFileChanges,
  V4_METHODS.backgroundBashOutput,
  V4_METHODS.offPeakControl,
  V4_METHODS.conversationFileRewindPreview,
  V4_METHODS.conversationWorkflowRunEvents,
  V4_METHODS.conversationWorkflowRuns,
  V4_METHODS.conversationWorkflowRunArtifacts,
  V4_METHODS.conversationWorkflowRunArtifactData,
  V4_METHODS.conversationWorkflowRunArtifactRead,
  V4_METHODS.conversationWorkflowRunWorkspace,
  V4_METHODS.conversationWorkflowRunNodeResult,
  V4_METHODS.usageStats,
  V4_METHODS.conversationUsage,
  V4_METHODS.conversationContextComposition,
  V4_METHODS.sessionDataMeasure,
  V4_METHODS.sessionDeletionPreview,
  V4_METHODS.sessionDeletionPreviewBatch,
  V4_METHODS.attachmentBegin,
  V4_METHODS.attachmentChunk,
  V4_METHODS.attachmentCommit,
  V4_METHODS.attachmentAbort,
  V4_METHODS.attachmentRead,
  V4_METHODS.conversationAttachmentRead,
  V4_METHODS.conversationAttachmentStat,
  V4_METHODS.attachmentPreviewSource,
]);
// 插件查询不排在安装或更新之后；需要写 manifest 的分支仍由存储锁协调。
const PLUGIN_READ_IMMEDIATE_METHODS = new Set<string>([
  zcodeProtocolMethods.pluginsDescribe,
  zcodeProtocolMethods.pluginsList,
  zcodeProtocolMethods.pluginsOverview,
  // 扩展 settings.get 的只读查询；排在安装之后会让扩展激活等待整个安装。
  zcodeProtocolMethods.pluginsReadUserOptions,
  // `@` 面板候选项按键触发、只读；排队会让候选项落后于输入。
  zcodeProtocolMethods.pluginsMentionItems,
]);
// MCP App 的请求由实例凭证和 callId 隔离；若与普通命令一起等待完成，
// uiCallTool 会挡住自己的 cancel/close，真实 stdio 链路将死锁。
const MCP_APP_CONCURRENT_METHODS = new Set<string>([
  zcodeProtocolMethods.mcpReadResource,
  zcodeProtocolMethods.mcpUiOpenInstance,
  zcodeProtocolMethods.mcpUiCloseInstance,
  zcodeProtocolMethods.mcpUiValidateInstance,
  zcodeProtocolMethods.mcpUiCallTool,
  zcodeProtocolMethods.mcpUiSampling,
  zcodeProtocolMethods.mcpUiCancelSampling,
  zcodeProtocolMethods.mcpUiCancelCall,
  zcodeProtocolMethods.mcpUiReadResource,
  zcodeProtocolMethods.mcpUiListResources,
  zcodeProtocolMethods.mcpUiListResourceTemplates,
  zcodeProtocolMethods.mcpUiSubscribeResource,
  zcodeProtocolMethods.mcpUiUnsubscribeResource,
  zcodeProtocolMethods.mcpUiRegisterAppTools,
  zcodeProtocolMethods.mcpUiUnregisterAppTools,
  zcodeProtocolMethods.mcpUiClaimAppToolCall,
  zcodeProtocolMethods.mcpUiResolveAppToolCall,
]);

interface ZCodeProtocolNdjsonConnectionOptions {
  /** 外层运行时停止时立即关闭，不走 EOF 短暂排空。 */
  signal?: AbortSignal;
  /** 判断连接是否仍属当前代；输入 EOF 并不立即使本代输出失效。 */
  isCurrentConnection?: () => boolean;
  clearPostResponseMessages?: () => void;
  handleMessage: ZCodeProtocolMessageHandler;
  input: NodeJS.ReadableStream;
  logger?: Logger;
  onTransportClosed?: (error: Error) => void;
  output: NodeJS.WritableStream;
  takePostResponseMessages?: (
    requestId: ZCodeProtocolRequestId,
  ) => readonly ZCodeProtocolOutgoingMessage[];
  /** 按请求取走应答后的消息和提交句柄，不能在逻辑帧生成时提前推进水位。 */
  takePostResponseBatch?: (requestId: ZCodeProtocolRequestId) => {
    readonly messages: readonly ZCodeProtocolOutgoingMessage[];
    commit(): boolean;
  } | null;
}

/** 按行解析并分派协议消息。普通请求串行，反向应答、独立查询和控制请求分别遵守各自的顺序约束。 */
export class ZCodeProtocolNdjsonConnection {
  private buffer = "";
  private processing: Promise<void> = Promise.resolve();
  private waitingDispatches = 0;
  private readonly presentationReads = new Set<Promise<void>>();
  private lastQueuedMessageStarted: Promise<void> = Promise.resolve();
  private readonly closedPromise: Promise<void>;
  private resolveClosed!: () => void;
  private rejectClosed!: (error: Error) => void;
  private terminal = false;
  private transportCloseNotified = false;
  private draining = false;
  private drainTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: ZCodeProtocolNdjsonConnectionOptions) {
    this.closedPromise = new Promise((resolve, reject) => {
      this.resolveClosed = resolve;
      this.rejectClosed = reject;
    });
  }

  /** 绑定输入和关闭信号，每条连接调用一次。 */
  start(): void {
    this.options.input.on("data", this.onData);
    this.options.input.once("end", this.onClose);
    this.options.input.once("close", this.onClose);
    this.options.input.on("error", this.onError);
    this.options.output.on("error", this.onError);
    this.options.signal?.addEventListener("abort", this.onAbort, { once: true });
    if (this.options.signal?.aborted) this.onAbort();
  }

  /** 等待传输收尾，流错误或清理失败时拒绝；不保证所有业务处理器均已结束。 */
  waitForClose(): Promise<void> {
    return this.closedPromise;
  }

  /** 主动关闭并摘除输入，不依赖进程级取消信号。 */
  close(): void {
    if (!this.terminal) this.onAbort();
  }

  private get current(): boolean {
    return this.options.isCurrentConnection?.() ?? true;
  }

  /** 仅向当前且未终止的连接写一行；写入不等于对端已接收。 */
  send(message: ZCodeProtocolOutgoingMessage): void {
    if (this.terminal || !this.current) return;
    // 观测可丢弃，不能在 stdout 背压时无界积压或挤占业务协议输出。
    if (
      "method" in message &&
      message.method === zcodeProtocolNotifications.processNetworkRequests &&
      ((this.options.output as NodeJS.WritableStream & { writableLength?: number })
        .writableLength ?? 0) >=
        256 * 1024
    )
      return;
    try {
      this.options.output.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      this.onError(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private readonly onData = (chunk: Buffer | string): void => {
    if (this.terminal || this.draining || !this.current) return;
    this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line.length > 0) {
        this.dispatchLine(line);
      }
      newlineIndex = this.buffer.indexOf("\n");
    }
  };

  private readonly onClose = (): void => {
    if (this.terminal || this.draining) return;
    const trailing = this.buffer.trim();
    if (trailing.length > 0) {
      this.dispatchLine(trailing);
      this.buffer = "";
    }
    this.draining = true;
    this.notifyTransportClosed(new Error("ZCode Protocol client connection closed"));
    if (this.terminal) return;
    // EOF 后只短暂等待普通队列和在途集合；反向应答、停止和 MCP 控制不在等待集合中。
    this.drainTimer = setTimeout(() => this.finish(), PROTOCOL_EOF_DRAIN_MS);
    void Promise.all([this.processing, ...this.presentationReads]).then(
      () => this.finish(),
      (error: Error) => this.fail(error),
    );
  };

  private readonly onAbort = (): void => {
    this.notifyTransportClosed(new Error("ZCode Protocol runtime stopping"));
    this.finish();
  };

  private readonly onError = (error: Error): void => {
    this.fail(error);
  };

  private notifyTransportClosed(error: Error): void {
    if (this.transportCloseNotified || !this.current) return;
    this.transportCloseNotified = true;
    try {
      this.options.onTransportClosed?.(error);
    } catch (cause) {
      this.fail(new AggregateError([error, cause], "Protocol disconnect failed"));
    }
  }

  private finish(error?: Error): void {
    if (this.terminal) return;
    this.terminal = true;
    this.detachInput();
    try {
      if (this.current) this.options.clearPostResponseMessages?.();
    } catch (cause) {
      this.rejectClosed(new AggregateError(error ? [error, cause] : [cause], "Protocol outbox cleanup failed"));
      return;
    }
    if (error) this.rejectClosed(error);
    else this.resolveClosed();
  }

  private fail(error: Error): void {
    if (this.terminal) return;
    this.notifyTransportClosed(error);
    this.finish(error);
  }

  private detachInput(): void {
    if (this.drainTimer) clearTimeout(this.drainTimer);
    this.options.input.off("data", this.onData);
    this.options.input.off("end", this.onClose);
    this.options.input.off("close", this.onClose);
    this.options.signal?.removeEventListener("abort", this.onAbort);
    // 错误 listener 保留到流本身结束，吸收已经排入事件循环的迟到 stream error。
  }

  private dispatchLine(line: string): void {
    if (this.terminal) return;
    const message = this.decodeLine(line);
    if (!message) {
      return;
    }
    if (
      !("id" in message) &&
      "method" in message &&
      message.method === zcodeProtocolMethods.processNetworkCapture
    ) {
      // 启停是进程观测控制，不等待正在执行的生成任务，也不进入 CommandInbox。
      if (networkCaptureControlSchema.safeParse(message.params).success) {
        void this.handleMessage(message).catch(() => {
          /* 观测失败不关闭业务连接 */
        });
      }
      return;
    }
    if ("id" in message && ("result" in message || "error" in message)) {
      // 修复原因：反向请求已登记。应答若等待后续普通请求开始，就会与正在等它的当前请求互锁。
      void this.handleMessage(message).catch((error: unknown) => {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      });
      return;
    }
    // 同一批 NDJSON 的前序请求还可能在等 FIFO，尚未进入 server 的 operation 计数。
    // transport 只能否决探测，不能自行授予空闲；畸形参数仍由 server 返回协议错误。
    if (this.waitingDispatches && "id" in message && "method" in message) {
      if (message.method === zcodeProtocolMethods.workspaceCheckIdle &&
          workspaceCheckIdleParamsSchema.safeParse(message.params).success) {
        this.send({ id: message.id, result: { idle: false } });
        return;
      }
      if (message.method === zcodeProtocolMethods.sessionReleaseIdle &&
          sessionLifecycleParamsSchema.safeParse(message.params).success) {
        this.send({ id: message.id, result: { released: false } });
        return;
      }
    }
    if (
      "id" in message &&
      "method" in message &&
      (PLUGIN_READ_IMMEDIATE_METHODS.has(message.method) ||
        SESSION_LIFECYCLE_CONCURRENT_METHODS.has(message.method) ||
        WORKSPACE_OR_READ_CONCURRENT_METHODS.has(message.method))
    ) {
      // 直接进入处理器，不等待前序普通请求开始；集合只跟踪 EOF 排空。
      const running = this.handleMessage(message);
      this.presentationReads.add(running);
      void running.then(
        () => this.presentationReads.delete(running),
        (error: unknown) => {
          this.presentationReads.delete(running);
          this.fail(error instanceof Error ? error : new Error(String(error)));
        },
      );
      return;
    }
    if (this.shouldBypassProcessingQueue(message)) {
      // 修复原因：停止早于前序请求建立取消控制器会失效。停止与 MCP App 请求只等前序普通请求
      // 进入处理器，不等它完成，也不把自身加入普通队列。
      void this.dispatchAfter(this.lastQueuedMessageStarted, message)
        .catch((error: unknown) => {
          this.fail(error instanceof Error ? error : new Error(String(error)));
        });
      return;
    }
    if (
      "id" in message &&
      "method" in message &&
      message.method === zcodeProtocolMethods.workspaceReadPresentation
    ) {
      // 修复原因：命令目录发现若占住队列，会拖住后续 Provider 刷新和历史订阅。
      // 读取仍等前序普通请求完成，但不阻塞后续请求；Provider 写入顺序不变。
      const reading = this.dispatchAfter(this.processing, message);
      this.presentationReads.add(reading);
      void reading.then(
        () => this.presentationReads.delete(reading),
        (error: unknown) => {
          this.presentationReads.delete(reading);
          this.fail(error instanceof Error ? error : new Error(String(error)));
        },
      );
      return;
    }
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    this.lastQueuedMessageStarted = started;
    this.processing = this.dispatchAfter(this.processing, message, markStarted)
      .catch((error: unknown) => {
        markStarted();
        this.fail(error instanceof Error ? error : new Error(String(error)));
      });
  }

  private async dispatchAfter(
    barrier: Promise<void>,
    message: ZCodeProtocolMessage,
    markStarted?: () => void,
  ): Promise<void> {
    this.waitingDispatches++;
    try {
      await barrier;
    } finally {
      this.waitingDispatches--;
    }
    const handling = this.handleMessage(message);
    markStarted?.();
    await handling;
  }

  private decodeLine(line: string): ZCodeProtocolMessage | null {
    let decoded: unknown;
    try {
      decoded = JSON.parse(line);
    } catch (error) {
      this.options.logger?.warn("ZCode Protocol JSON parse failed", {
        error: error instanceof Error ? error.message : String(error),
        event: "zcode_protocol.parse.failed",
        module: "bootstrap.zcode_protocol",
        status: "failed",
      });
      this.sendError("parse-error", -32700, "Parse error");
      return null;
    }

    const parsed = zcodeProtocolMessageSchema.safeParse(decoded);
    if (!parsed.success) {
      this.sendError("invalid-message", -32600, "Invalid ZCode Protocol message", {
        issues: parsed.error.issues,
      });
      return null;
    }

    return parsed.data;
  }

  private shouldBypassProcessingQueue(message: ZCodeProtocolMessage): boolean {
    return (
      "id" in message &&
      "method" in message &&
      (message.method === zcodeProtocolMethods.sessionStop ||
        MCP_APP_CONCURRENT_METHODS.has(message.method))
    );
  }

  private async handleMessage(message: ZCodeProtocolMessage): Promise<void> {
    if (this.terminal) return;
    const response = await this.options.handleMessage(message);
    if (response) {
      // 按请求取出整批消息，先写应答，再连续写初始通知，不依赖定时器或分包顺序。
      const postResponseBatch =
        "id" in response && ("result" in response || "error" in response)
          ? (this.options.takePostResponseBatch?.(response.id) ?? {
              messages: this.options.takePostResponseMessages?.(response.id) ?? [],
              commit: () => true,
            })
          : { messages: [], commit: () => true };
      // 修复原因：EPIPE 清理后，在途 handler 仍可能登记新批次。先按请求取走，再丢弃终止后的输出。
      if (this.terminal) return;
      this.send(response);
      for (const postResponseMessage of postResponseBatch.messages) {
        this.send(postResponseMessage);
      }
      // 整批写入没有同步失败才提交预留。write 返回 false 只表示背压；异步 EPIPE 终结当前连接代。
      if (!this.terminal) postResponseBatch.commit();
    }
  }

  private sendError(id: string, code: number, message: string, data?: unknown): void {
    this.send({
      error: {
        code,
        data,
        message,
      },
      id,
    });
  }
}

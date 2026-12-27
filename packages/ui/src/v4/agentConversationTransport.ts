import type { SessionLifecycleSnapshot } from "@zcode/shared";
import { sendWithConversationDelayE2E } from "@/v4/conversationTransportDelayE2E.js";
/* oxlint-disable eslint(max-lines) -- transport 将上传、分块读取和 runtime 生命周期保持在同一 host 边界。 */
// ConversationTransport 的 desktop/host 实现：桥到 IZCodeAgentService 的 v4 转发面
// （依赖注入原则——数据层不感知 host 细节，
// web 直连 ws relay 时换一个实现即可）。
import type { IZCodeAgentService } from "@zcode/services";
import {
  commandPayloadSchemas,
  conversationTopicFrameSchema,
  PROTOCOL_V4_LIMITS,
  parseConversationTopic,
  TopicWireFrameAssembler,
  type CommandAck,
  type CommandEnvelope,
  type CommandsQueryParams,
  type CommandsQueryResult,
  type ConversationTopicFrame,
  type ConversationTopicWireCandidate,
  type ConversationResyncParams,
  type SubscribeParams,
  type TopicFrameDeliveryKind,
  type V4AttachmentPutParams,
  type V4AttachmentPutResult,
  type V4ConversationFileChangesParams,
  type V4ConversationFileChangesResult,
  type V4ConversationFileRewindPreviewParams,
  type V4ConversationFileRewindPreviewResult,
  type V4ConversationPlansParams,
  type V4ConversationPlansResult,
  type V4ConversationRowsRangeParams,
  type V4ConversationRowsRangeResult,
  type V4ConversationSubscribeResult,
  type V4ConversationResyncResult,
} from "@zcode/shared/zcode-protocol-v4";
import type { ConversationTransport } from "@/v4/transport.js";
import { ensureAgentV4ConnectionHandshake } from "@/v4/agentV4ConnectionHandshake.js";
import { createWorkflowRunTransportMethods } from "@/v4/agentConversationTransportWorkflowRuns.js";
import { createAckActivationBarrier } from "@/v4/ackActivationBarrier.js";
import { createTopicWireDecoder } from "@/v4/topicWireDecoder.js";
import { logger } from "@/logger.js";
import { resolveWorkspaceServices } from "@/lib/workspaceServiceResolver.js";
import { useRemoteWorkspaceSessionStore } from "@/store/remoteWorkspaceSessionStore.js";
import {
  uploadAttachmentTransaction,
  type AttachmentUploadOptions,
} from "@/v4/attachmentUploadTransaction.js";

export interface AgentConversationTransportTarget {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  /** Desktop 本地媒体协议 URL；Web/remote 不注入，因此保持分片读取。 */
  createLocalMediaPreviewUrl?: (path: string) => string;
}

type ConversationV4AgentService = Pick<
  IZCodeAgentService,
  | "subscribeConversationV4"
  | "resyncConversationV4"
  | "helloConversationV4"
  | "initializeConversationV4"
  | "unsubscribeConversationV4"
  | "sendConversationCommandV4"
  | "queryConversationCommandsV4"
  | "conversationRowsRangeV4"
  | "conversationPlansV4"
  | "conversationWorkflowRunEventsV4"
  | "conversationWorkflowRunsV4"
  | "conversationWorkflowRunArtifactsV4"
  | "conversationWorkflowRunArtifactDataV4"
  | "conversationWorkflowRunArtifactReadV4"
  | "conversationWorkflowRunWorkspaceV4"
  | "conversationWorkflowRunNodeResultV4"
  | "conversationFileChangesV4"
  | "conversationFileRewindPreviewV4"
  | "attachmentBeginV4"
  | "attachmentChunkV4"
  | "attachmentCommitV4"
  | "attachmentAbortV4"
  | "attachmentPreviewSourceV4"
  | "attachmentReadV4"
  | "getSessionLifecycle"
  | "onDynamicSessionLifecycle"
  | "onDynamicConversationFrame"
  | "onAgentRuntimeRestarted"
> &
  Partial<Pick<IZCodeAgentService, "onAgentRuntimeLifecycle">>;

/** 注册表键与直连 transport 共用同一条路由。旧 tab 的 session 不能覆盖当前服务绑定。 */
export function resolveAgentConversationWorkspace(
  agentService: ConversationV4AgentService,
  target: AgentConversationTransportTarget,
) {
  const workspacePath = target.workspacePath;
  const workspaceIdentity = target.workspaceIdentity?.trim();
  const remoteSessionId = target.remoteSessionId?.trim();
  const requested = {
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
  };
  const state = useRemoteWorkspaceSessionStore.getState();
  if (!workspaceIdentity && !remoteSessionId) {
    return {
      workspace: requested,
      isCurrent: () => {
        const base = useRemoteWorkspaceSessionStore.getState().baseServices;
        return !base || base.zcodeAgentService === agentService;
      },
    };
  }
  const endpoint =
    (workspaceIdentity && state.sessionIdByWorkspaceIdentity[workspaceIdentity]) || remoteSessionId;
  const attachment = endpoint ? state.sessionsById[endpoint] : undefined;
  // 独立注入的服务没有窗口 Registry，沿用调用者给出的显式坐标；不能借此跨入已登记的窗口。
  if (!state.baseServices && !attachment && !Object.keys(state.sessionsById).length) {
    return {
      workspace: requested,
      isCurrent: () => {
        const current = useRemoteWorkspaceSessionStore.getState();
        return !current.baseServices && !Object.keys(current.sessionsById).length;
      },
    };
  }
  const resolved = attachment?.services.zcodeAgentService === agentService
    ? resolveWorkspaceServices(requested, attachment.services, state)
    : null;
  const identity = resolved?.workspaceIdentity;
  const id = resolved?.remoteSessionId;
  if (!id || !identity || !attachment) return { workspace: requested, isCurrent: () => false };
  return {
    workspace: { workspacePath, workspaceIdentity: identity, remoteSessionId: id },
    isCurrent: () => {
      const current = useRemoteWorkspaceSessionStore.getState();
      // 换绑可先于 React commit；原对象、身份和端口三者必须仍同时成立。
      return current.sessionsById[id] === attachment &&
        current.sessionIdByWorkspaceIdentity[identity] === id &&
        !current.connectionOverlayByWorkspaceKey[identity];
    },
  };
}

/**
 * 一条 host 连接（= 一个 workspace）上的 v4 conversation 传输面。
 * connectionId 由 host 侧补齐；这里只负责 workspace 定位与帧监听生命周期。
 */
export function createAgentConversationTransport(
  agentService: ConversationV4AgentService,
  target: AgentConversationTransportTarget,
  lifetime?: AbortSignal,
): ConversationTransport {
  const binding = resolveAgentConversationWorkspace(agentService, target);
  const { workspace } = binding;
  const isCurrent = () => !lifetime?.aborted && binding.isCurrent();
  const ensureHandshake = () => ensureAgentV4ConnectionHandshake(agentService);
  const listeners = new Set<
    (frame: ConversationTopicFrame, context?: { deliveryKind: TopicFrameDeliveryKind }) => void
  >();
  const faultListeners = new Set<
    (fault: {
      topic: string;
      subscriptionId: string;
      reasonCode?: string;
      deliveryKind?: TopicFrameDeliveryKind;
    }) => void
  >();
  const runtimeRestartListeners = new Set<
    Parameters<ConversationTransport["onRuntimeRestart"]>[0]
  >();
  const runtimeLifecycleListeners = new Set<(state: "available" | "unavailable") => void>();
  const subscriptions = new Map<string, { topic: string }>();
  const pendingTopics = new Map<object, string>();
  const decoder = createTopicWireDecoder(
    new TopicWireFrameAssembler(conversationTopicFrameSchema),
    (frame: ConversationTopicFrame, deliveryKind) => {
      if (!isCurrent() || subscriptions.get(frame.subscriptionId)?.topic !== frame.topic) return;
      for (const listener of listeners) listener(frame, { deliveryKind });
    },
    (fault) => {
      if (!isCurrent() || subscriptions.get(fault.subscriptionId)?.topic !== fault.topic) return;
      for (const listener of faultListeners) listener(fault);
    },
  );
  const barrier = createAckActivationBarrier<ConversationTopicWireCandidate>((wire) => {
    decoder.accept(wire);
  });
  let observerGeneration = 0;
  let invalidatedOnUnavailable = false;
  let upstream: { dispose(): void } | null = null;
  let runtimeRestartUpstream: { dispose(): void } | null = null;
  let runtimeLifecycleUpstream: { dispose(): void } | null = null;
  let runtimeGeneration = 0;
  const sessionGenerations = new Map<string, { stops: number }>();
  const sessionLifecycleListeners = new Set<(snapshot: SessionLifecycleSnapshot) => void>();
  let sessionLifecycleUpstream: { dispose(): void } | null = null;
  const targetWorkspaceKey = workspace.workspaceIdentity ?? workspace.workspacePath;
  const lifecycleContext = {
    workspaceKey: targetWorkspaceKey,
    ...workspace,
  };

  // 必须在握手前冻结代际。最后一个观察者离开、服务换绑、runtime 重启、单任务停止
  // 是不同的失效边界；只读结果和失败也要复核，不能让旧错误触发新连接的恢复/重试。
  type RequestScope = string | null | readonly (string | null)[];
  const capture = (scope: RequestScope) => {
    const observer = observerGeneration;
    const runtime = runtimeGeneration;
    const ids = typeof scope === "string" || scope === null ? [scope] : scope;
    const sessions = ids.map((id) => {
      const topic = id === null ? null : `conversation/${id}`;
      return { topic, generation: topic ? sessionGenerations.get(topic) : undefined };
    });
    const check = () => {
      if (observer !== observerGeneration || !isCurrent()) {
        throw new Error("fault.subscription.transportReplaced");
      }
      if (runtime !== runtimeGeneration || sessions.some(({ topic, generation }) =>
        topic !== null && sessionGenerations.get(topic) !== generation
      )) throw new Error("fault.subscription.runtimeRestarted");
    };
    check();
    return check;
  };
  const request = async <T>(
    scope: RequestScope,
    dispatch: (hello: Awaited<ReturnType<typeof ensureHandshake>>, check: () => void) => Promise<T>,
  ): Promise<T> => {
    const check = capture(scope);
    try {
      const hello = await ensureHandshake();
      check();
      return await dispatch(hello, check);
    } finally {
      check();
    }
  };
  const clearRuntime = () => {
    runtimeGeneration += 1;
    pendingTopics.clear();
    barrier.clear();
    decoder.clear();
    subscriptions.clear();
    sessionGenerations.clear();
  };
  const forget = (subscriptionId: string) => {
    const owner = subscriptions.get(subscriptionId);
    if (!owner) return false;
    subscriptions.delete(subscriptionId);
    barrier.forget(subscriptionId);
    decoder.discard(owner.topic, subscriptionId);
    return true;
  };
  // 只有已收到 ACK 的原连接需要退订，握手在 subscribe 前已经完成。此处不能再次
  // await 握手后再投递，否则新 runtime 可能已经复用了同名 subscriptionId。
  const releaseRemote = async (subscriptionId: string) => {
    // 代理可被下一 attachment 复用。旧代只清本地路由，绝不能拿旧 subId 去退新端口。
    if (!isCurrent()) return;
    await agentService.unsubscribeConversationV4({ ...workspace, subscriptionId });
  };
  const releaseDetached = (subscriptionId: string) => {
    void releaseRemote(subscriptionId).catch((error) => {
      logger.warn("[v4-conversation] failed to release detached subscription", error);
    });
  };
  const detach = () => {
    observerGeneration += 1;
    pendingTopics.clear();
    barrier.clear();
    decoder.clear();
    for (const id of subscriptions.keys()) {
      subscriptions.delete(id);
      releaseDetached(id);
    }
  };
  lifetime?.addEventListener("abort", () => {
    detach();
    upstream?.dispose();
    upstream = null;
    sessionLifecycleUpstream?.dispose();
    sessionLifecycleUpstream = null;
    runtimeRestartUpstream?.dispose();
    runtimeRestartUpstream = null;
    runtimeLifecycleUpstream?.dispose();
    runtimeLifecycleUpstream = null;
  }, { once: true });

  // Bug 原因：上游回调若创建在 onX(listener) 内，会与退订闭包共享作用域，
  // Set.delete 后仍保留首个 listener 及其已关闭 store。上游创建只捕获 transport 本身。
  const attachSessionLifecycleUpstream = () => {
    if (!isCurrent() || sessionLifecycleUpstream) return;
    // 先建立本次监听的存续标志：上游注册时可以同步回放，不能在回调里引用尚未返回的 disposable。
    let attached = true;
    const source = agentService.onDynamicSessionLifecycle(workspace)((snapshot) => {
      if (!attached || !isCurrent()) return;
      if (snapshot.state === "stopping" || snapshot.state === "faulted") {
        const topic = `conversation/${snapshot.sessionId}`;
        const stops = sessionGenerations.get(topic)?.stops ?? 0;
        // Bug 根因：faulted 过去不推进 session generation，失联 owner 的旧请求会绕过
        // capture() 的末尾校验，继续把写操作投给已失效的 attachment。stopping 与 faulted
        // 都是本 session 的写入代际边界；新订阅必须显式建立在下一代上。
        sessionGenerations.set(topic, { stops: stops + 1 });
        // ACK 可能永远不来，立即停止为这条旧订阅暂存新实例的首帧。
        for (const [token, pendingTopic] of pendingTopics) {
          if (pendingTopic !== topic) continue;
          pendingTopics.delete(token);
          barrier.cancel(token);
        }
        for (const [id, owner] of subscriptions) {
          if (owner.topic !== topic) continue;
          forget(id);
          // stopping 由 Host 先撤销 publisher；faulted 则可能仍持有只读 lease。
          if (snapshot.state === "faulted") releaseDetached(id);
        }
      }
      for (const callback of sessionLifecycleListeners) callback(snapshot);
    });
    sessionLifecycleUpstream = { dispose() { attached = false; source.dispose(); } };
  };
  const attachFrameUpstream = () => {
    if (!upstream && isCurrent()) {
      const observer = observerGeneration;
      upstream = agentService.onDynamicConversationFrame(workspace)((frame) => {
        if (observer === observerGeneration && isCurrent()) barrier.accept(frame);
      });
      logger.lifecycle.info("v4 conversation frame upstream attached", {
        ...lifecycleContext,
        event: "v4.conversation.frames.upstream_attached",
        listenerCount: listeners.size,
        module: "ui.v4.conversation_transport",
        runtimeGeneration,
        status: "completed",
      });
    }
  };
  const attachRuntimeRestartUpstream = () => {
    if (!isCurrent() || runtimeRestartUpstream) return;
    let attached = true;
    const source = agentService.onAgentRuntimeRestarted((event) => {
      if (!attached || !isCurrent() || event.workspaceKey !== targetWorkspaceKey) return;
      // unavailable 后的首个订阅可能亲自拉起新进程；restart 不能再次作废这份新请求。
      if (!invalidatedOnUnavailable) clearRuntime();
      invalidatedOnUnavailable = false;
      for (const restartListener of runtimeRestartListeners) restartListener("runtimeRestart");
    });
    runtimeRestartUpstream = { dispose() { attached = false; source.dispose(); } };
  };
  const attachRuntimeLifecycleUpstream = () => {
    if (!isCurrent() || runtimeLifecycleUpstream || !agentService.onAgentRuntimeLifecycle) return;
    let attached = true;
    const source = agentService.onAgentRuntimeLifecycle((event) => {
      if (!attached || !isCurrent() || event.workspaceKey !== targetWorkspaceKey) return;
      // unavailable 当场撤销旧代，不能等到懒启动；首次冷启的 available 则仍属在途订阅。
      if (event.state === "unavailable") {
        clearRuntime();
        invalidatedOnUnavailable = true;
      }
      for (const lifecycleListener of runtimeLifecycleListeners) lifecycleListener(event.state);
    });
    runtimeLifecycleUpstream = { dispose() { attached = false; source.dispose(); } };
  };

  const decodeBase64Chunk = (value: string): Uint8Array => {
    const decoded = atob(value);
    const bytes = new Uint8Array(decoded.length);
    for (let index = 0; index < decoded.length; index += 1) {
      bytes[index] = decoded.charCodeAt(index);
    }
    return bytes;
  };
  const workflow = createWorkflowRunTransportMethods({ agentService, ensureHandshake, workspace });
  const guardedRead = <P extends { sessionId: string }, T>(read: (params: P) => Promise<T>) =>
    async (params: P): Promise<T> => {
      const check = capture(params.sessionId);
      try {
        return await read(params);
      } finally {
        check();
      }
    };
  return {
    async getSessionLifecycle(sessionId) {
      const check = capture(sessionId);
      try {
        const snapshot = await agentService.getSessionLifecycle({ ...workspace, sessionId });
        if (snapshot && snapshot.sessionId !== sessionId) throw new Error("fault.subscription.notOwned");
        return snapshot;
      } finally {
        check();
      }
    },
    onSessionLifecycle(listener) {
      sessionLifecycleListeners.add(listener);
      attachSessionLifecycleUpstream();
      return () => {
        sessionLifecycleListeners.delete(listener);
        if (sessionLifecycleListeners.size === 0) {
          sessionLifecycleUpstream?.dispose();
          sessionLifecycleUpstream = null;
        }
      };
    },
    async subscribe(params: SubscribeParams): Promise<V4ConversationSubscribeResult> {
      const sessionId = parseConversationTopic(params.topic);
      if (!sessionId) {
        return Promise.reject(new Error(`Unsupported v4 topic: ${params.topic}`));
      }
      const startedAt = Date.now();
      logger.lifecycle.info("v4 conversation subscription started", {
        ...lifecycleContext,
        event: "v4.conversation.subscribe.started",
        module: "ui.v4.conversation_transport",
        runtimeGeneration,
        sessionId,
        status: "started",
        topic: params.topic,
      });
      const check = capture(sessionId);
      const subscribeRuntimeGeneration = runtimeGeneration;
      const stops = sessionGenerations.get(params.topic)?.stops ?? 0;
      let pending: ReturnType<typeof barrier.begin> | undefined;
      try {
        await ensureHandshake();
        check();
        pending = barrier.begin(params.topic);
        pendingTopics.set(pending, params.topic);
        const result = await agentService.subscribeConversationV4({
          ...workspace,
          sessionId,
          ...(params.base ? { base: params.base } : {}),
          ...(params.visibility ? { visibility: params.visibility } : {}),
          ...(params.retryInitialization
            ? { retryInitialization: params.retryInitialization }
            : {}),
        });
        const { subscriptionId } = result.ack;
        try {
          check();
          if (subscriptions.has(subscriptionId)) throw new Error("fault.subscription.notOwned");
          barrier.bind(pending, subscriptionId);
        } catch (error) {
          // 旧端口脱离或首帧越界仍需回收原 ACK；runtime/任务已停止时，同名 ID
          // 却可能属于新实例。不得穿过这两道边界，更不能通过换绑后的代理退订。
          if (
            subscribeRuntimeGeneration === runtimeGeneration &&
            stops === (sessionGenerations.get(params.topic)?.stops ?? 0) &&
            !subscriptions.has(subscriptionId)
          ) releaseDetached(subscriptionId);
          throw error;
        }
        subscriptions.set(subscriptionId, { topic: params.topic });
        logger.lifecycle.info("v4 conversation subscription acknowledged", {
          ...lifecycleContext,
          durationMs: Date.now() - startedAt,
          event: "v4.conversation.subscribe.acknowledged",
          module: "ui.v4.conversation_transport",
          runtimeGeneration,
          sessionId,
          status: "completed",
          subscriptionId: result.ack.subscriptionId,
          topic: params.topic,
        });
        return result;
      } catch (error) {
        if (pending) barrier.cancel(pending);
        check();
        logger.lifecycle.warn("v4 conversation subscription failed", {
          ...lifecycleContext,
          durationMs: Date.now() - startedAt,
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "v4.conversation.subscribe.failed",
          module: "ui.v4.conversation_transport",
          runtimeGeneration,
          sessionId,
          status: "failed",
          topic: params.topic,
        });
        throw error;
      } finally {
        if (pending) pendingTopics.delete(pending);
      }
    },
    activate(subscriptionId: string): void {
      if (!isCurrent() || !subscriptions.has(subscriptionId)) return;
      const activation = barrier.activate(subscriptionId);
      const previous = activation?.previousSubscriptionId;
      if (previous && previous !== subscriptionId && forget(previous)) releaseDetached(previous);
      logger.lifecycle.info("v4 conversation subscription activated", {
        ...lifecycleContext,
        event: "v4.conversation.subscribe.activated",
        module: "ui.v4.conversation_transport",
        runtimeGeneration,
        status: "completed",
        subscriptionId,
        ...(activation?.topic ? { topic: activation.topic } : {}),
      });
    },
    async resync(params: ConversationResyncParams): Promise<V4ConversationResyncResult> {
      const { subscriptionId } = params;
      const owner = subscriptions.get(subscriptionId);
      if (!owner) throw new Error("fault.subscription.notOwned");
      return request(parseConversationTopic(owner.topic), async () => {
        if (subscriptions.get(subscriptionId) !== owner) throw new Error("fault.subscription.notOwned");
        // RPC 前解开 fail-closed 门，保留 ordinal tombstone；退订后同 ID 也不再是原 owner。
        decoder.recover(owner.topic, subscriptionId);
        const result = await agentService.resyncConversationV4({
          ...workspace,
          subscriptionId,
          base: params.base,
          ...(params.forceSnapshot !== undefined ? { forceSnapshot: params.forceSnapshot } : {}),
        });
        if (subscriptions.get(subscriptionId) !== owner || result.ack.subscriptionId !== subscriptionId) {
          throw new Error("fault.subscription.notOwned");
        }
        return result;
      });
    },
    async unsubscribe(subscriptionId: string): Promise<void> {
      // 本地 ownership 先释放；旧 service proxy 的 handshake/RPC 已失败时也不能继续投帧。
      const startedAt = Date.now();
      const subscriptionTopic = subscriptions.get(subscriptionId)?.topic;
      if (!forget(subscriptionId)) return;
      logger.lifecycle.info("v4 conversation unsubscription started", {
        ...lifecycleContext,
        event: "v4.conversation.unsubscribe.started",
        module: "ui.v4.conversation_transport",
        runtimeGeneration,
        status: "started",
        subscriptionId,
        ...(subscriptionTopic ? { topic: subscriptionTopic } : {}),
      });
      try {
        await releaseRemote(subscriptionId);
        logger.lifecycle.info("v4 conversation unsubscription completed", {
          ...lifecycleContext,
          durationMs: Date.now() - startedAt,
          event: "v4.conversation.unsubscribe.completed",
          module: "ui.v4.conversation_transport",
          runtimeGeneration,
          status: "completed",
          subscriptionId,
          ...(subscriptionTopic ? { topic: subscriptionTopic } : {}),
        });
      } catch (error) {
        logger.lifecycle.warn("v4 conversation unsubscription failed", {
          ...lifecycleContext,
          durationMs: Date.now() - startedAt,
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "v4.conversation.unsubscribe.failed",
          module: "ui.v4.conversation_transport",
          runtimeGeneration,
          status: "failed",
          subscriptionId,
          ...(subscriptionTopic ? { topic: subscriptionTopic } : {}),
        });
        throw error;
      }
    },
    sendCommand(
      envelope: CommandEnvelope,
      context?: { projectId?: string | null },
    ): Promise<CommandAck> {
      // 旧 SDK 仍允许空 stop；换代或切轮后把它送上 wire 会误停后继执行。只认原目标，
      // 不从当前 activeWorks 补填。冻结小型目标，避免等待握手或延迟投递时被调用者修改。
      if (envelope.type === "stop") {
        const target = commandPayloadSchemas.stop.safeParse(envelope.payload);
        if (!envelope.sessionId?.trim() || !target.success ||
            !target.data.expectedForegroundExecutionId?.trim()) {
          return Promise.reject(new Error("fault.command.stopTargetMissing"));
        }
        envelope = { ...envelope, payload: target.data };
      }
      // 手动重挂可能既不重启 runtime 也不发 stopping。原订阅已撤销时，即使重用了同号
      // subId，也不能把等待握手的写请求送给后继 owner。草稿/首发允许尚无订阅。
      const topic = envelope.sessionId ? `conversation/${envelope.sessionId}` : null;
      const subscribed = topic && [...subscriptions].find(([, owner]) => owner.topic === topic);
      const checkSubscription = () => {
        if (subscribed && subscriptions.get(subscribed[0]) !== subscribed[1]) {
          throw new Error("fault.subscription.notOwned");
        }
      };
      return request(envelope.sessionId, async (hello, check) => {
        checkSubscription();
        const payload = envelope.payload as {
          planEnabled?: boolean;
          config?: { planEnabled?: boolean };
          firstInput?: { planEnabled?: boolean };
          genUiContext?: unknown[];
        };
        // 旧 Host 会剥掉未知字段；不能把 yolo + Plan 错发成完全访问执行。
        if (
          hello.capabilities.independentPlanState !== true &&
          (payload.planEnabled || payload.config?.planEnabled || payload.firstInput?.planEnabled)
        ) {
          throw new Error("proto.independentPlanUnsupported");
        }
        if (
          envelope.type === "sendText" &&
          payload.genUiContext?.length &&
          hello.capabilities.genUiContext !== true
        ) {
          throw new Error("proto.genUiContextUnsupported");
        }
        const ack = await sendWithConversationDelayE2E(envelope, () => {
          // 即使发送本身被延迟，也只允许在原连接上行一次，绝不借换代重发。
          check();
          checkSubscription();
          return agentService.sendConversationCommandV4({ ...workspace, ...context, envelope });
        });
        if (ack.commandId !== envelope.commandId) throw new Error("fault.command.ackMismatch");
        return ack;
      });
    },
    queryCommands(params: CommandsQueryParams): Promise<CommandsQueryResult> {
      return request(params.commands.map((key) => key.sessionId), () =>
        agentService.queryConversationCommandsV4({ ...workspace, commands: params.commands }),
      );
    },
    rowsRange(params: V4ConversationRowsRangeParams): Promise<V4ConversationRowsRangeResult> {
      return request(params.sessionId, () => agentService.conversationRowsRangeV4({
        ...workspace,
        sessionId: params.sessionId,
        ...(params.beforeRowId !== undefined ? { beforeRowId: params.beforeRowId } : {}),
        limit: params.limit,
      }));
    },
    plans(params: V4ConversationPlansParams): Promise<V4ConversationPlansResult> {
      return request(params.sessionId, () =>
        agentService.conversationPlansV4({ ...workspace, sessionId: params.sessionId }),
      );
    },
    workflowRunEvents: guardedRead(workflow.workflowRunEvents),
    workflowRuns: guardedRead(workflow.workflowRuns),
    workflowRunArtifacts: guardedRead(workflow.workflowRunArtifacts),
    workflowRunArtifactData: guardedRead(workflow.workflowRunArtifactData),
    workflowRunArtifactRead: guardedRead(workflow.workflowRunArtifactRead),
    workflowRunWorkspace: guardedRead(workflow.workflowRunWorkspace),
    workflowRunNodeResult: guardedRead(workflow.workflowRunNodeResult),
    fileChanges(
      params: V4ConversationFileChangesParams,
    ): Promise<V4ConversationFileChangesResult> {
      return request(params.sessionId, () => agentService.conversationFileChangesV4({
        ...workspace,
        sessionId: params.sessionId,
        target: params.target,
        baseRevision: params.baseRevision,
        baseLogEpoch: params.baseLogEpoch,
      }));
    },
    fileRewindPreview(
      params: V4ConversationFileRewindPreviewParams,
    ): Promise<V4ConversationFileRewindPreviewResult> {
      return request(params.sessionId, () => agentService.conversationFileRewindPreviewV4({
        ...workspace,
        sessionId: params.sessionId,
        target: params.target,
        baseRevision: params.baseRevision,
        baseLogEpoch: params.baseLogEpoch,
      }));
    },
    attachmentPut(
      params: V4AttachmentPutParams,
      options?: AttachmentUploadOptions,
    ): Promise<V4AttachmentPutResult> {
      return request(params.sessionId, (_, check) =>
        uploadAttachmentTransaction({
          attachmentBeginV4(input) {
            check();
            return agentService.attachmentBeginV4(input);
          },
          attachmentChunkV4(input) {
            check();
            return agentService.attachmentChunkV4(input);
          },
          attachmentCommitV4(input) {
            check();
            return agentService.attachmentCommitV4(input);
          },
          // 中途换代仍应在原代理上清理已开始的上传事务。
          attachmentAbortV4: (input) => agentService.attachmentAbortV4(input),
        }, workspace, params, {
          ...options,
          onProgress(progress) {
            check();
            options?.onProgress?.(progress);
          },
        }),
      );
    },
    async attachmentRead(params) {
      params.signal?.throwIfAborted();
      const check = capture(params.sessionId);
      await ensureHandshake();
      check();
      params.signal?.throwIfAborted();
      if (!workspace.remoteSessionId && !workspace.workspaceIdentity &&
        target.createLocalMediaPreviewUrl && params.mediaType?.startsWith("video/")) {
        const source = await agentService.attachmentPreviewSourceV4({
          ...workspace,
          sessionId: params.sessionId,
          ref: params.ref,
          ...(params.target ? { target: params.target } : {}),
          ...(params.attachmentIndex !== undefined
            ? { attachmentIndex: params.attachmentIndex }
            : {}),
        });
        check();
        params.signal?.throwIfAborted();
        if (source.kind === "local_path") {
          return {
            url: target.createLocalMediaPreviewUrl(source.path),
            mediaType: source.mediaType,
          };
        }
      }
      const chunks: Uint8Array[] = [];
      let offset = 0;
      let totalBytes: number | null = null;
      let mediaType: string | null = null;

      for (let chunkIndex = 0; ; chunkIndex += 1) {
        params.signal?.throwIfAborted();
        // 已发送视频读取曾误用上传事务的 64-chunk 上限，导致 20MiB 以上视频无法预览。
        if (chunkIndex >= PROTOCOL_V4_LIMITS.attachmentPreviewMaxChunks) {
          throw new Error("fault.attachment.previewTooManyChunks");
        }
        const result = await agentService.attachmentReadV4({
          ...workspace,
          sessionId: params.sessionId,
          ref: params.ref,
          ...(params.target ? { target: params.target } : {}),
          ...(params.attachmentIndex !== undefined
            ? { attachmentIndex: params.attachmentIndex }
            : {}),
          offset,
          limit: PROTOCOL_V4_LIMITS.attachmentChunkMaxBytes,
        });
        // 旧的 request-id 保护只会忽略晚到结果，Dialog 关闭后仍会继续拉取
        // 最多 30MiB 视频。高层读取拥有取消语义，在每个在途 chunk 返回后立即停住。
        check();
        params.signal?.throwIfAborted();
        totalBytes ??= result.totalBytes;
        mediaType ??= result.mediaType;
        if (result.totalBytes !== totalBytes || result.mediaType !== mediaType) {
          throw new Error("fault.attachment.previewChangedDuringRead");
        }
        const chunk = decodeBase64Chunk(result.dataBase64);
        const nextOffset = offset + chunk.byteLength;
        if (nextOffset > totalBytes) {
          throw new Error("fault.attachment.previewSizeMismatch");
        }
        if (result.nextOffset !== null && result.nextOffset !== nextOffset) {
          throw new Error("fault.attachment.previewOffsetMismatch");
        }
        chunks.push(chunk);
        if (result.nextOffset === null) {
          if (nextOffset !== totalBytes) {
            throw new Error("fault.attachment.previewTruncated");
          }
          params.signal?.throwIfAborted();
          const bytes = new Uint8Array(totalBytes);
          let writeOffset = 0;
          for (const part of chunks) {
            bytes.set(part, writeOffset);
            writeOffset += part.byteLength;
          }
          return { bytes, mediaType };
        }
        if (chunk.byteLength === 0) {
          throw new Error("fault.attachment.previewEmptyChunk");
        }
        offset = result.nextOffset;
      }
    },
    async attachmentReadRange(params) {
      params.signal?.throwIfAborted();
      const check = capture(params.sessionId);
      await ensureHandshake();
      check();
      params.signal?.throwIfAborted();
      const result = await agentService.attachmentReadV4({
        ...workspace,
        sessionId: params.sessionId,
        ref: params.ref,
        ...(params.target ? { target: params.target } : {}),
        ...(params.attachmentIndex !== undefined
          ? { attachmentIndex: params.attachmentIndex }
          : {}),
        offset: params.offset,
        limit: params.limit,
      });
      check();
      params.signal?.throwIfAborted();
      return {
        bytes: decodeBase64Chunk(result.dataBase64),
        mediaType: result.mediaType,
        totalBytes: result.totalBytes,
        nextOffset: result.nextOffset,
      };
    },
    onFrame(
      listener: (
        frame: ConversationTopicFrame,
        context?: { deliveryKind: TopicFrameDeliveryKind },
      ) => void,
    ): () => void {
      listeners.add(listener);
      attachFrameUpstream();
      return () => {
        if (!listeners.delete(listener)) return;
        if (listeners.size === 0) {
          // 直连 Layer 没有 registry 的 abort 信号；末个帧观察者退出也必须封住迟到 ACK。
          detach();
          upstream?.dispose();
          upstream = null;
          logger.lifecycle.info("v4 conversation frame upstream detached", {
            ...lifecycleContext,
            event: "v4.conversation.frames.upstream_detached",
            listenerCount: 0,
            module: "ui.v4.conversation_transport",
            runtimeGeneration,
            status: "completed",
          });
        }
      };
    },
    onAssemblyFault(listener) {
      faultListeners.add(listener);
      return () => faultListeners.delete(listener);
    },
    onRuntimeRestart(listener) {
      runtimeRestartListeners.add(listener);
      attachRuntimeRestartUpstream();
      return () => {
        runtimeRestartListeners.delete(listener);
        if (runtimeRestartListeners.size === 0) {
          runtimeRestartUpstream?.dispose();
          runtimeRestartUpstream = null;
        }
      };
    },
    ...(agentService.onAgentRuntimeLifecycle
      ? {
          onRuntimeLifecycle(listener: (state: "available" | "unavailable") => void) {
            runtimeLifecycleListeners.add(listener);
            attachRuntimeLifecycleUpstream();
            return () => {
              runtimeLifecycleListeners.delete(listener);
              if (runtimeLifecycleListeners.size === 0) {
                runtimeLifecycleUpstream?.dispose();
                runtimeLifecycleUpstream = null;
              }
            };
          },
        }
      : {}),
  };
}

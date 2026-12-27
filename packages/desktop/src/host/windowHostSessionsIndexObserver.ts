import { createServiceLogger } from "@zcode/services/node";
import type { IDisposable } from "@zcode/rpc";
import { ZCODE_AGENT_RUNTIME_UNAVAILABLE_CODE, type IZCodeAgentService } from "@zcode/services";
import {
  PROTOCOL_V4_LIMITS,
  sessionsIndexTopic,
  sessionsIndexTopicFrameSchema,
  TopicWireFrameAssembler,
  type SessionsIndexTopicFrame,
  type SessionsIndexTopicWireCandidate,
  type SessionSummary,
} from "@zcode/shared/zcode-protocol-v4";

const logger = createServiceLogger("window-controller-sessions-index");
const SUBSCRIBER_SCOPE = "window-controller";
const MAX_STAGED_WIRES = 1_024;
const MAX_STAGED_BYTES = 32 * 1024 * 1024;

type SessionsIndexAgentService = Pick<
  IZCodeAgentService,
  | "subscribeSessionsIndexV4"
  | "resyncSessionsIndexV4"
  | "unsubscribeSessionsIndexV4"
  | "onDynamicSessionsIndexFrame"
  | "onAgentRuntimeRestarted"
> &
  Partial<Pick<IZCodeAgentService, "onAgentRuntimeLifecycle">>;

export interface WindowHostSessionsIndexObserver {
  start(): Promise<void>;
  dispose(): void;
}

function isRuntimeUnavailableError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === ZCODE_AGENT_RUNTIME_UNAVAILABLE_CODE
  );
}

function encodedBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

/**
 * Window Host 的被动 sessions-index 观察器。它只使用 existing-only，缺少 runtime 时保持
 * dormant；ACK 前 physical wire 有界暂存，避免初始 snapshot 早于 RPC response 时丢失。
 */
export function createWindowHostSessionsIndexObserver(options: {
  agentService: SessionsIndexAgentService;
  target: { workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string };
  onSessionsChange: (sessions: SessionSummary[]) => void;
  onError?: (error: unknown) => void;
}): WindowHostSessionsIndexObserver {
  const workspace = {
    workspacePath: options.target.workspacePath,
    ...(options.target.workspaceIdentity
      ? { workspaceIdentity: options.target.workspaceIdentity }
      : {}),
    ...(options.target.remoteSessionId ? { remoteSessionId: options.target.remoteSessionId } : {}),
  };
  const workspaceKey = options.target.workspaceIdentity?.trim() || options.target.workspacePath;
  const topic = sessionsIndexTopic(workspaceKey);
  const summaries = new Map<string, SessionSummary>();
  const assembler = new TopicWireFrameAssembler(sessionsIndexTopicFrameSchema);
  let activeSubscriptionId: string | null = null;
  let cursor: { logEpoch: string; seq: number } | null = null;
  let disposed = false;
  let generation = 0;
  let startPromise: Promise<void> | null = null;
  let restartAfterPending = false;
  let dormant = false;
  let recovery: symbol | undefined;
  let staging = false;
  let stagedWires: SessionsIndexTopicWireCandidate[] = [];
  let stagedBytes = 0;
  let stagingOverflowed = false;
  let assemblyTimer: ReturnType<typeof setTimeout> | null = null;
  let recoveryTimer: ReturnType<typeof setTimeout> | null = null;

  const publish = (): void => {
    if (!disposed) options.onSessionsChange(Array.from(summaries.values()));
  };

  const clearAssemblyTimer = (): void => {
    if (assemblyTimer) clearTimeout(assemblyTimer);
    assemblyTimer = null;
  };

  const clearRecoveryTimer = (): void => {
    if (recoveryTimer) clearTimeout(recoveryTimer);
    recoveryTimer = null;
  };

  const resetSubscription = (): void => {
    activeSubscriptionId = null;
    cursor = null;
    recovery = undefined;
    staging = false;
    stagedWires = [];
    stagedBytes = 0;
    stagingOverflowed = false;
    assembler.clear();
    clearAssemblyTimer();
    clearRecoveryTimer();
  };

  async function unsubscribe(subscriptionId: string): Promise<void> {
    try {
      await options.agentService.unsubscribeSessionsIndexV4({
        ...workspace,
        subscriptionId,
        runtimePolicy: "existing-only",
      });
    } catch (error) {
      if (!isRuntimeUnavailableError(error)) {
        logger.warn(undefined, "Failed to release Controller sessions-index subscription", error);
      }
    }
  }

  const scheduleAssemblyExpiry = (): void => {
    clearAssemblyTimer();
    const nextExpiryAt = assembler.nextExpiryAt;
    if (nextExpiryAt === null || !activeSubscriptionId) return;
    assemblyTimer = setTimeout(
      () => {
        assemblyTimer = null;
        const faults = assembler.expire(Date.now()).filter((event) => event.kind === "fault");
        if (faults.length > 0) requestRecovery();
        scheduleAssemblyExpiry();
      },
      Math.max(0, nextExpiryAt - Date.now()),
    );
    assemblyTimer.unref?.();
  };

  const applyFrame = (frame: SessionsIndexTopicFrame): void => {
    if (frame.payload.kind === "snapshot") {
      summaries.clear();
      for (const session of frame.payload.snapshot.sessions) {
        summaries.set(session.sessionId, session);
      }
      cursor = { logEpoch: frame.payload.snapshot.logEpoch, seq: frame.toSeq };
      recovery = undefined;
      clearRecoveryTimer();
      publish();
      return;
    }
    if (!cursor || frame.fromSeq !== cursor.seq) {
      requestRecovery();
      return;
    }
    for (const delta of frame.payload.deltas) {
      if (delta.op === "session.upserted") {
        summaries.set(delta.session.sessionId, delta.session);
      } else {
        summaries.delete(delta.sessionId);
      }
    }
    cursor = { ...cursor, seq: frame.toSeq };
    publish();
  };

  const acceptOwnedWire = (wire: SessionsIndexTopicWireCandidate): void => {
    if (
      !activeSubscriptionId ||
      wire.topic !== topic ||
      wire.subscriptionId !== activeSubscriptionId
    ) {
      return;
    }
    const events = assembler.accept(wire);
    let faulted = false;
    for (const event of events) {
      if (activeSubscriptionId !== wire.subscriptionId) return;
      if (event.kind === "fault") faulted = true;
      else applyFrame(event.frame);
    }
    if (faulted) requestRecovery();
    scheduleAssemblyExpiry();
  };

  const stageOrAcceptWire = (wire: SessionsIndexTopicWireCandidate): void => {
    if (disposed || wire.topic !== topic) return;
    if (activeSubscriptionId) {
      acceptOwnedWire(wire);
      return;
    }
    // 只在本次请求已发出、ACK 未到时暂存；休眠/已撤销时不缓存别的连接的帧。
    if (!staging || stagingOverflowed) return;
    const bytes = encodedBytes(wire);
    if (
      bytes > MAX_STAGED_BYTES ||
      stagedWires.length + 1 > MAX_STAGED_WIRES ||
      stagedBytes + bytes > MAX_STAGED_BYTES
    ) {
      // 初始 frame 可早于 subscribe ACK；截断头部会留下可通过类型校验但缺片的
      // snapshot。越界时必须整批作废，待 ACK 后取消该订阅并等待下一次 runtime lifecycle。
      stagedWires = [];
      stagedBytes = 0;
      stagingOverflowed = true;
      return;
    }
    stagedWires.push(wire);
    stagedBytes += bytes;
  };

  function requestRecovery(): void {
    const subscriptionId = activeSubscriptionId;
    if (disposed || recovery || !subscriptionId) return;
    // 同一个 subscription 可连续触发重同步。旧请求的失败不能撤销已恢复的订阅或后一次恢复。
    const attempt = Symbol();
    recovery = attempt;
    assembler.abort(topic, subscriptionId);
    void (async () => {
      try {
        await options.agentService.resyncSessionsIndexV4({
          ...workspace,
          subscriptionId,
          base: cursor,
          forceSnapshot: true,
          runtimePolicy: "existing-only",
        });
      } catch (error) {
        if (recovery !== attempt) return;
        if (isRuntimeUnavailableError(error)) {
          dormant = Boolean(options.agentService.onAgentRuntimeLifecycle);
          invalidateRuntime();
        } else {
          options.onError?.(error);
          if (recovery === attempt) resubscribeAfterRecovery(subscriptionId);
        }
        return;
      }
      if (recovery !== attempt) return;
      clearRecoveryTimer();
      recoveryTimer = setTimeout(() => {
        recoveryTimer = null;
        if (recovery === attempt) resubscribeAfterRecovery(subscriptionId);
      }, PROTOCOL_V4_LIMITS.logicalFrameAssemblyTimeoutMs);
      recoveryTimer.unref?.();
    })();
  }

  function resubscribeAfterRecovery(subscriptionId: string): void {
    resetSubscription();
    // 退订结算前不复用同一连接上的 subscriberScope，避免迟到退订误清后继订阅。
    const pending = unsubscribe(subscriptionId);
    startPromise = pending;
    void pending.then(() => {
      if (startPromise !== pending) return;
      startPromise = null;
      restartAfterPending = false;
      void start();
    });
  }

  function invalidateRuntime(): void {
    generation += 1;
    resetSubscription();
    summaries.clear();
    publish();
  }

  const listeners: IDisposable[] = [];
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    const subscriptionId = activeSubscriptionId;
    resetSubscription();
    summaries.clear();
    for (const listener of listeners.splice(0)) {
      try {
        listener.dispose();
      } catch (error) {
        logger.warn(undefined, "Failed to dispose Controller sessions-index listener", error);
      }
    }
    if (subscriptionId) void unsubscribe(subscriptionId);
  }

  try {
    listeners.push(options.agentService.onDynamicSessionsIndexFrame(workspace)(stageOrAcceptWire));
    if (options.agentService.onAgentRuntimeLifecycle) {
      listeners.push(options.agentService.onAgentRuntimeLifecycle((event) => {
        if (disposed || event.workspaceKey !== workspaceKey) return;
        if (event.state === "unavailable") {
          dormant = true;
          invalidateRuntime();
          return;
        }
        const wasDormant = dormant;
        dormant = false;
        if (startPromise) {
          // 同一次 existing-only subscribe 可能在 ACK 前发布 available；只有先观察到
          // unavailable 的 pending 才需要在当前请求收口后重订阅。
          if (wasDormant) restartAfterPending = true;
        } else if (!activeSubscriptionId) void start();
      }));
    } else {
      listeners.push(options.agentService.onAgentRuntimeRestarted((event) => {
        if (disposed || event.workspaceKey !== workspaceKey) return;
        invalidateRuntime();
        if (startPromise) restartAfterPending = true;
        else void start();
      }));
    }
  } catch (error) {
    // 生命周期监听安装失败时，前一个 frame 监听还没有交给 Controller 持有。
    dispose();
    throw error;
  }

  async function start(): Promise<void> {
    if (disposed || dormant || activeSubscriptionId) return;
    if (startPromise) return startPromise;
    const subscribeGeneration = generation;
    // 先把 pending ownership 写入 startPromise，再进入 subscribe；Agent 可能在 RPC Promise
    // 返回前同步发布 runtime available，不能让 lifecycle callback 递归进入第二次 start。
    const pending = Promise.resolve().then(async () => {
      if (disposed || dormant || subscribeGeneration !== generation) return;
      staging = true;
      try {
        const result = await options.agentService.subscribeSessionsIndexV4({
          ...workspace,
          visibility: "background",
          subscriberScope: SUBSCRIBER_SCOPE,
          runtimePolicy: "existing-only",
        });
        // runtime 换代后旧 ID 可能已复用；只有同代取消/溢出才按 ACK 原路退订。
        if (subscribeGeneration !== generation) return;
        const subscriptionId = result.ack.subscriptionId;
        if (disposed || stagingOverflowed) {
          staging = false;
          await unsubscribe(subscriptionId);
          if (!disposed && subscribeGeneration === generation && stagingOverflowed) {
            options.onError?.(new Error("fault.subscription.initialFrameStagingOverflow"));
          }
          return;
        }
        activeSubscriptionId = subscriptionId;
        for (const wire of stagedWires) acceptOwnedWire(wire);
      } catch (error) {
        if (disposed || subscribeGeneration !== generation) return;
        if (isRuntimeUnavailableError(error)) {
          // 有 lifecycle 的新 Host 等 available 再订阅，避免每次列表查询都重复打 dormant RPC。
          dormant = Boolean(options.agentService.onAgentRuntimeLifecycle);
        } else {
          options.onError?.(error);
        }
      } finally {
        staging = false;
        stagedWires = [];
        stagedBytes = 0;
        stagingOverflowed = false;
      }
    });
    startPromise = pending;
    try {
      await pending;
    } finally {
      if (startPromise === pending) {
        startPromise = null;
        if (restartAfterPending && !disposed && !activeSubscriptionId) {
          restartAfterPending = false;
          void start();
        }
      }
    }
  }

  return { start, dispose };
}

import {
  AgentErrorCode,
  CoreErrorType,
  SessionEventType,
  createCoreError,
  isCoreError,
  traceContextToLogContext,
  type AgentCompletedOutput,
  type Logger,
  type SessionEvent,
  type SubagentRunOptions,
  type SubagentRunRequest,
} from "@zcode/contracts";
import { runtimeTaskTypeOf } from "../runtime-task/notification-policy.js";
import type { RuntimeTaskRegistry } from "../runtime-task/registry.js";
import { rewriteAgentMetadataStatus } from "./runner-metadata.js";
import {
  PARKED_INTERVAL, createMessageSinkRegistration, emitSubagentEvent, isLiveSubagentExecution,
  resolveAllowedTools, type ExploreSubagentPortOptions, type RunnerTaskSnapshot,
  type SubagentExecutionOptions, type SubagentLifecycle, type SubagentParkedState,
} from "./runner-lifecycle.js";
import {
  aggregateModelUsage, collectRunModelEvents, resolveSubagentReport, resolveSubagentToolUseCount,
} from "./runner-artifacts.js";
import {
  enqueueBackgroundNotification, finalizeBackgroundCompletion, finalizeBackgroundFailure,
} from "./runner-settlement.js";

export async function runAgentToCompletion(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
  registry: RuntimeTaskRegistry,
  runOptions?: SubagentRunOptions,
  monitorOptions: { onEvent?: (event: SessionEvent) => void; reportActivity?: () => void } = {},
  executionOptions: SubagentExecutionOptions = {},
): Promise<{ events: SessionEvent[]; output: AgentCompletedOutput }> {
  runOptions?.signal?.throwIfAborted();
  // 先保存 promise 再发 Spawned：事件端口可同步重入，直接 ??= 调用会在赋值前重复发布。
  let sessionReady: Promise<void> | undefined;
  let ready = false;
  const notifySessionReady = () =>
    (sessionReady ??= Promise.resolve().then(async () => {
      await executionOptions.onSessionReady?.();
      ready = true;
    }));
  // 就绪前不能把未交接的 child 暴露为可投递成员；退出后 Stop 仍可在 todo I/O 期间获胜。
  let childActive = true;
  let revokeMessageSink: (() => void) | undefined;
  const acceptsCallbacks = () => ready && childActive && !runOptions?.signal?.aborted;
  const registerSink = createMessageSinkRegistration(lifecycle, registry);
  const childResult = await options.runExploreAgent(
    {
      agentId: lifecycle.agentId,
      executionId: lifecycle.executionId,
      registration: lifecycle.registration,
      agentType: request.agentType,
      allowedTools: resolveAllowedTools(lifecycle.profile, options),
      // 显式 background Agent 的 child tool 会被镜像到父会话；
      // 过去丢失这个来源会让父 turn 把仍在运行的 child tool 误当前台孤儿收口。这里必须
      // 保留 getter，foreground 后续转后台时，每条 mirror event 才会读取 registry 当前值，
      // 而不是继续携带 child 启动时的 false 快照。
      get background() {
        return registry.get(lifecycle.agentId)?.isBackgrounded === true;
      },
      disallowedTools: lifecycle.profile.disallowedTools,
      sessionId: lifecycle.childSessionId,
      description: request.description,
      maxTurns: lifecycle.profile.maxTurns,
      onEvent: (event) => {
        // 持久化阶段就可能收到使用量事件；就绪屏障只限制交互，不丢弃本次模型事实。
        if (childActive && !runOptions?.signal?.aborted) monitorOptions.onEvent?.(event);
      },
      onParked: (state) => {
        if (acceptsCallbacks()) noteParked(options, request, lifecycle, registry, state);
      },
      onUnparked: () => {
        if (acceptsCallbacks()) noteUnparked(options, request, lifecycle, registry);
      },
      onSessionReady: notifySessionReady,
      permissionMode: lifecycle.profile.permissionMode,
      prompt: request.prompt,
      profile: lifecycle.profile,
      registerMessageSink: (sink) => {
        if (!acceptsCallbacks()) return;
        const revoke = registerSink(sink);
        revokeMessageSink = revoke;
        return revoke;
      },
      reportActivity: monitorOptions.reportActivity,
      resumeFromStore: executionOptions.resumeFromStore,
      systemPrompt: lifecycle.profile.systemPrompt,
      workingDirectory: request.workingDirectory,
      workspaceRoot: request.workspaceRoot,
      traceContext: lifecycle.childTraceContext,
    },
    runOptions,
  ).finally(() => {
    childActive = false;
    revokeMessageSink?.();
    if (!isLiveSubagentExecution(registry, lifecycle)) return;
    const task = registry.get(lifecycle.agentId);
    if (!task?.parked) return;
    registry.update(lifecycle.agentId, (current) => {
      if (current !== task) return current;
      const { parked: _parked, ...rest } = current;
      return rest;
    });
  });
  // 测试桩和旧注入实现可能尚未主动调用 readiness hook；真实 AgentRuntime 会在
  // persist 后调用。回落只保证兼容，不改变生产链路的 persist-before-spawn 顺序。
  await notifySessionReady();

  const usage = aggregateModelUsage(childResult.events);
  const totalTokens = usage?.totalTokens;
  const totalToolUseCount = resolveSubagentToolUseCount(childResult.events);
  const totalDurationMs = Date.now() - lifecycle.startedAt;

  const output: AgentCompletedOutput = {
    status: "completed",
    agentId: lifecycle.agentId,
    agentType: request.agentType,
    description: request.description,
    prompt: request.prompt,
    content: [
      {
        type: "text",
        text: resolveSubagentReport(childResult),
      },
    ],
    totalToolUseCount,
    totalDurationMs,
    ...(totalTokens === undefined ? {} : { totalTokens }),
    ...(usage === undefined ? {} : { usage }),
  };

  return { events: childResult.events, output };
}

/**
 * 后台启动的子代理一轮结束、还有自己的后台工作（07-subagent.md「子代理自己的后台工作」）：任务仍是 running，
 * 标 parked，metadata.json 写 parked，给 main 发 BackgroundTaskUpdated；后台工作里没有后台 Agent 时给 main 发
 * 中间通知。有后台 Agent 时不发，它的终态通知会让 child runtime 开始新的一轮。
 */
function noteParked(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
  registry: RuntimeTaskRegistry,
  state: SubagentParkedState,
): void {
  // parked 是边沿而不是心跳。重复回调既不能再次叫醒父模型，也不能越过收尾屏障。
  if (!isLiveSubagentExecution(registry, lifecycle) || registry.get(lifecycle.agentId)?.parked) return;
  // 同次执行解除后可以立即再次 parked；仅看执行号和布尔值会把旧区间的通知也发出去。
  const interval = Symbol();
  const parked = registry.update(lifecycle.agentId, (task) => ({ ...task, parked: true, [PARKED_INTERVAL]: interval }));
  const current = registry.get(lifecycle.agentId) as RunnerTaskSnapshot | undefined;
  if (!parked || current?.[PARKED_INTERVAL] !== interval || !current.parked ||
      !isLiveSubagentExecution(registry, lifecycle)) return;
  const waitsOnAgents = state.runningBackgroundTasks.some(
    (task) => runtimeTaskTypeOf(task) === "local_agent",
  );
  options.logger?.info("Subagent parked", {
    ...traceContextToLogContext(lifecycle.runTraceContext),
    agentId: lifecycle.agentId,
    backgroundTaskCount: state.runningBackgroundTasks.length,
    event: "subagent.parked",
    module: "core.subagent",
    waitsOnAgents,
  });
  void rewriteAgentMetadataStatus(lifecycle, "parked").catch((error: unknown) =>
    warnMetadataStatusFailed(options, lifecycle, "parked", error),
  );
  emitParkedChangedEvent(options, request, lifecycle, true);
  if (waitsOnAgents) return;
  const usage = aggregateModelUsage(state.result.events);
  enqueueBackgroundNotification(
    options,
    registry,
    parked,
    lifecycle.registration,
    {
      agentId: lifecycle.agentId,
      description: request.description,
      parentToolCallId: String(request.parentToolCallId),
      result: resolveSubagentReport(state.result),
      status: "parked",
      totalDurationMs: Date.now() - lifecycle.startedAt,
      totalTokens: usage?.totalTokens,
      totalToolUseCount: resolveSubagentToolUseCount(state.result.events),
      usage,
    },
    lifecycle.runTraceContext,
  );
}

/**
 * parked 之后 child runtime 开始新的一轮：去掉 parked，metadata.json 写回 running，给 main 发
 * BackgroundTaskUpdated。
 */
function noteUnparked(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
  registry: RuntimeTaskRegistry,
): void {
  if (!isLiveSubagentExecution(registry, lifecycle) || !registry.get(lifecycle.agentId)?.parked) return;
  registry.update(lifecycle.agentId, (task: RunnerTaskSnapshot) => {
    const { parked: _parked, [PARKED_INTERVAL]: _interval, ...rest } = task;
    // parked 期间没有进展，lastProgressAt 停在 parked 之前；从开始新的一轮时重新计时，否则无进展提醒马上触发。
    return rest.activity
      ? { ...rest, activity: { ...rest.activity, lastProgressAt: Date.now() } }
      : rest;
  });
  if (!isLiveSubagentExecution(registry, lifecycle) || registry.get(lifecycle.agentId)?.parked) return;
  options.logger?.info("Subagent unparked", {
    ...traceContextToLogContext(lifecycle.runTraceContext),
    agentId: lifecycle.agentId,
    event: "subagent.unparked",
    module: "core.subagent",
  });
  void rewriteAgentMetadataStatus(lifecycle, "running").catch((error: unknown) =>
    warnMetadataStatusFailed(options, lifecycle, "running", error),
  );
  emitParkedChangedEvent(options, request, lifecycle, false);
}

/**
 * 运行中的 parked 变化只由这里发给 main 的后台任务投影（App 的后台工作面读它）；终态事件带
 * parked: false。不靠 Agent 工具的后台任务追踪器：它每秒才读一次快照，SendMessage 恢复的运行也没有它。
 * 事件按调用顺序写入 event store：noteParked / noteUnparked 都在 waitForChildRunEnd 结束之前调用，
 * 终态事件在它结束之后发，所以终态之后不会再出现 parked。只带任务身份、描述、status 和 parked，
 * 没带的字段在合并时保持原值。
 */
function emitParkedChangedEvent(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
  parked: boolean,
): void {
  void emitSubagentEvent(
    options,
    SessionEventType.BackgroundTaskUpdated,
    request,
    lifecycle.runTraceContext,
    {
      taskId: lifecycle.agentId,
      toolName: "Agent",
      taskKind: "subagent",
      childSessionId: lifecycle.childSessionId,
      description: request.description,
      status: "running",
      parked,
    },
  ).catch((error: unknown) =>
    options.logger?.warn("Failed to emit subagent parked change", {
      ...traceContextToLogContext(lifecycle.runTraceContext),
      agentId: lifecycle.agentId,
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "subagent.parked.event_failed",
      module: "core.subagent",
      parked,
    }),
  );
}

function warnMetadataStatusFailed(
  options: ExploreSubagentPortOptions,
  lifecycle: SubagentLifecycle,
  status: "running" | "parked",
  error: unknown,
): void {
  options.logger?.warn("Failed to update subagent metadata status", {
    ...traceContextToLogContext(lifecycle.runTraceContext),
    agentId: lifecycle.agentId,
    errorMessage: error instanceof Error ? error.message : String(error),
    event: "subagent.metadata.status_update_failed",
    metadataStatus: status,
    module: "core.subagent",
    status: "failed",
  });
}

export function createSubagentActivityWatchdog(options: {
  abort: (reason?: unknown) => void;
  lifecycle: SubagentLifecycle;
  logger?: Logger;
  request: SubagentRunRequest;
  signal: AbortSignal;
  timeoutMs: number;
}): {
  reportActivity: () => void;
  start: () => void;
  stop: () => void;
} {
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    return {
      reportActivity: () => {},
      start: () => {},
      stop: () => {},
    };
  }

  let lastActivityAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const clear = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  // Bug 根因：stop() 只清当前定时器，转后台后 child 仍持有 reportActivity，下一条 child 事件
  // 会重新挂上前台的空闲中止；后台 Agent 之后静默一个窗口就被当作失败杀掉。stop 后永久失效，
  // 后台无进展只由 background-stall 报告给父会话，不中止。
  const stop = () => {
    stopped = true;
    clear();
  };

  const schedule = () => {
    clear();
    if (stopped || options.signal.aborted) return;
    timer = setTimeout(() => {
      const idleMs = Date.now() - lastActivityAt;
      const error = createCoreError(
        CoreErrorType.ToolTimeout,
        `Subagent was inactive for ${options.timeoutMs}ms`,
        {
          context: {
            code: AgentErrorCode.CHILD_RUNTIME_FAILED,
            agentId: options.lifecycle.agentId,
            agentType: options.request.agentType,
            idleMs,
            parentToolCallId: options.request.parentToolCallId,
            timeoutMs: options.timeoutMs,
          },
          recoverable: true,
          retryable: true,
        },
      );
      options.logger?.warn("Explore subagent activity watchdog fired", {
        ...traceContextToLogContext(options.lifecycle.runTraceContext),
        agentId: options.lifecycle.agentId,
        agentType: options.request.agentType,
        event: "subagent.activity_timeout",
        idleMs,
        module: "core.subagent",
        parentToolCallId: options.request.parentToolCallId,
        status: "failed",
        timeoutMs: options.timeoutMs,
      });
      options.abort(error);
    }, options.timeoutMs);
  };

  const reportActivity = () => {
    lastActivityAt = Date.now();
    schedule();
  };

  return {
    reportActivity,
    start: reportActivity,
    stop,
  };
}

export function guardSubagentPromiseWithAbort<T>(
  promise: Promise<T>,
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;

  // 子运行时或模型适配器在 abort 后可能永不 settle；外层 Agent 必须自己监听
  // 父 signal，否则 `Agent` 工具会一直停在 running，直到用户手动 Stop。
  return new Promise<T>((resolve, reject) => {
    let settled = false;

    const settle = (callback: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", abortHandler);
      callback();
    };

    const abortHandler = () => {
      if (isCoreError(signal.reason)) {
        settle(() => reject(signal.reason));
        return;
      }
      settle(() =>
        reject(
          createCoreError(
            CoreErrorType.ToolCancelled,
            "Agent was cancelled before the subagent returned findings or background launch completed",
            {
              cause: signal.reason instanceof Error ? signal.reason : undefined,
              context: {
                code: AgentErrorCode.CHILD_RUNTIME_FAILED,
                agentId: lifecycle.agentId,
                taskId: lifecycle.agentId,
                executionId: lifecycle.executionId,
                agentType: request.agentType,
                parentToolCallId: request.parentToolCallId,
              },
              recoverable: true,
            },
          ),
        ),
      );
    };

    promise.then(
      (completed) => settle(() => resolve(completed)),
      (error: unknown) => settle(() => reject(error)),
    );

    if (signal.aborted) {
      abortHandler();
      return;
    }
    signal.addEventListener("abort", abortHandler, { once: true });
  });
}

export async function runBackgroundAgent(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
  registry: RuntimeTaskRegistry,
  runOptions?: SubagentRunOptions,
  executionOptions: SubagentExecutionOptions = {},
  onSettled?: () => void,
): Promise<void> {
  let sessionReady = false;
  const runModelEvents: SessionEvent[] = [];
  try {
    let completed: { events: SessionEvent[]; output: AgentCompletedOutput };
    try {
      // 与 child 就绪时同一判断：registry 已换成另一次执行时也不启动（07-subagent.md 执行流程第 11 步）。SendMessage
      // 在上一次执行的工作全部结束前不恢复，生产上记录不会换成另一次执行，这里留作防御。
      // 修复原因（2026-11-20）：这里原来只看是否终态，记录已换成另一次执行时本次的 child 照样启动，与新的执行同时
      // 打开同一个 child session，直到就绪时才被拒绝。
      if (!isLiveSubagentExecution(registry, lifecycle)) {
        executionOptions.onSessionStartFailed?.(new Error("Subagent stopped during startup"));
        return;
      }
      runOptions?.signal?.throwIfAborted();
      completed = await runAgentToCompletion(
        options,
        request,
        lifecycle,
        registry,
        runOptions,
        { onEvent: collectRunModelEvents(lifecycle, runModelEvents) },
        {
          ...executionOptions,
          onSessionReady: async () => {
            await executionOptions.onSessionReady?.();
            sessionReady = true;
          },
        },
      );
    } catch (error) {
      if (!sessionReady) {
        executionOptions.onSessionStartFailed?.(error);
        return;
      }
      await finalizeBackgroundFailure(options, request, lifecycle, registry, error, runModelEvents);
      return;
    }
    // 一次执行只走一条收尾：完成收尾抛出的写入错误不转进失败收尾（07-subagent.md 后台流程第 7 步）。
    // 修复原因：原来完成收尾写文件失败时进入下面的失败收尾，已经完成的运行被报成 failed，失败原因是写入错误。
    await finalizeBackgroundCompletion(options, request, lifecycle, registry, completed);
  } finally {
    onSettled?.();
  }
}

import {
  CoreErrorType,
  SessionEventType,
  createCoreError,
  createSessionEvent,
  createTraceId,
  traceContextToLogContext,
  type AgentBackgroundedOutput,
  type AgentCompletedOutput,
  type CoreError,
  type SessionEvent,
  type SubagentRunRequest,
  type SubagentStopOptions,
  type TraceContext,
} from "@zcode/contracts";
import {
  formatLocalAgentTaskNotification,
  localAgentSubagentResult,
  summarizeSubagentTodos,
  type LocalAgentTaskNotificationInput,
} from "./completion-notification.js";
import {
  isTerminalRuntimeTask,
  type RuntimeTaskRegistry,
  type RuntimeTaskSnapshot,
} from "../runtime-task/registry.js";
import { selectExecutionErrorMessage } from "../errors/error-payload.js";
import {
  BACKGROUND_AGENT_STOPPED_STATE, PARKED_INTERVAL, emitSubagentEvent, isLiveSubagentExecution,
  ownsReportWrite, reserveReportWrite, withoutRunningState,
  type ExploreSubagentPortOptions, type RunnerTaskSnapshot, type SubagentLifecycle,
} from "./runner-lifecycle.js";
import {
  findLatestSubagentStepText, writeAgentArtifactsOrWarn, writeCompletedAgentArtifacts,
  writeFailedAgentArtifacts, writeStoppedAgentArtifacts,
} from "./runner-artifacts.js";

/** 发布后由调用方在同一同步段入队；文件故障不改变 child 的真实结果。 */
export function commitAgentReport(
  registry: RuntimeTaskRegistry,
  lifecycle: SubagentLifecycle,
  outcome: Pick<RuntimeTaskSnapshot, "status" | "output" | "error" | "usage" | "resultText">,
  artifactFailure: { error: unknown } | undefined,
): RuntimeTaskSnapshot | undefined {
  if (!lifecycle.canWriteReport?.()) return undefined;
  let committed: RuntimeTaskSnapshot | undefined;
  registry.update(lifecycle.agentId, (current) => {
    if (current.executionId !== lifecycle.executionId || !ownsReportWrite(current) ||
        isTerminalRuntimeTask(current)) return current;
    committed = {
      ...withoutRunningState(current),
      ...outcome,
      completedAt: new Date(),
      ...(artifactFailure ? {} : { outputFile: lifecycle.outputFile }),
    };
    return committed;
  });
  return registry.agentTeamRegistration?.(lifecycle.agentId) === lifecycle.registration ? committed : undefined;
}

/**
 * 完成交接的车道快照（docs/specs/desktop-agent-evolution.md §6.1）：读 child 会话已有的 todo 列表，
 * 压成 bounded 快照。没有端口、没有 todo、读库失败都只是「这一节缺席」，不影响终态结算与通知入队。
 */
async function readChildSessionTodoSnapshot(
  options: ExploreSubagentPortOptions,
  lifecycle: SubagentLifecycle,
): Promise<ReturnType<typeof summarizeSubagentTodos>> {
  const read = options.readChildSessionTodos;
  if (!read) return undefined;
  try {
    return summarizeSubagentTodos(await read(lifecycle.childSessionId));
  } catch (error) {
    options.logger?.warn("Failed to read subagent todos for completion handoff", {
      ...traceContextToLogContext(lifecycle.runTraceContext),
      agentId: lifecycle.agentId,
      childSessionId: lifecycle.childSessionId,
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "subagent.handoff.todos.failed",
      module: "core.subagent",
    });
    return undefined;
  }
}

export function createAgentBackgroundedOutput(
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
): AgentBackgroundedOutput {
  return {
    status: "async_launched",
    isAsync: true,
    agentId: lifecycle.agentId,
    agentType: request.agentType,
    description: request.description,
    prompt: request.prompt,
    childSessionId: lifecycle.childSessionId,
    backgroundTaskId: lifecycle.agentId,
    outputFile: lifecycle.outputFile,
    canReadOutputFile: request.callerCanReadOutputFile === true,
  };
}

export function completedAgentUsage(output: AgentCompletedOutput): RuntimeTaskSnapshot["usage"] {
  return {
    durationMs: output.totalDurationMs,
    modelUsage: output.usage,
    toolUseCount: output.totalToolUseCount,
    totalTokens: output.totalTokens,
  };
}

/** 先抢占报告写权、再取 Todo 快照；终态提交与通知入队之间不能 await。 */
export async function finalizeBackgroundCompletion(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
  registry: RuntimeTaskRegistry,
  completed: { output: AgentCompletedOutput },
): Promise<void> {
  if (!isLiveSubagentExecution(registry, lifecycle)) return;
  // 修复原因（2026-12-27）：先认领报告写权再读取 Todo，避免异步读取期间停止或换代让旧执行进入报告收尾。
  if (!reserveReportWrite(registry, lifecycle)) return;
  const todoSnapshot = await readChildSessionTodoSnapshot(options, lifecycle);
  const artifactFailure = await writeAgentArtifactsOrWarn(
    options,
    lifecycle,
    { background: true, status: "completed" },
    () => writeCompletedAgentArtifacts(lifecycle, request, completed.output),
  );
  const task = commitAgentReport(registry, lifecycle, {
    status: "completed",
    output: completed.output,
    usage: completedAgentUsage(completed.output),
  }, artifactFailure);
  if (!task) return;
  const notification: LocalAgentTaskNotificationInput = {
    agentId: completed.output.agentId,
    description: completed.output.description,
    outputFile: task.outputFile,
    parentToolCallId: String(request.parentToolCallId),
    result: completed.output.content.map((block) => block.text).join("\n\n"),
    status: "completed",
    todoSnapshot,
    totalDurationMs: completed.output.totalDurationMs,
    totalTokens: completed.output.totalTokens,
    totalToolUseCount: completed.output.totalToolUseCount,
    usage: completed.output.usage,
  };
  const notificationFailure = enqueueBackgroundNotification(
    options, registry, task, lifecycle.registration, notification, lifecycle.runTraceContext,
  );
  await emitTerminalEvents(registry, task, lifecycle.registration, [artifactFailure, notificationFailure],
    () => emitBackgroundTaskCompletedEvent(options, request, lifecycle.runTraceContext, task),
    () => emitSubagentEvent(
      options,
      SessionEventType.SubagentStopped,
      request,
      lifecycle.runTraceContext,
      {
        agentId: lifecycle.agentId,
        executionId: lifecycle.executionId,
        agentType: request.agentType,
        background: true,
        childSessionId: lifecycle.childSessionId,
        parentToolCallId: request.parentToolCallId,
        status: "completed",
        ...(task.outputFile ? { outputFile: task.outputFile } : {}),
        totalDurationMs: completed.output.totalDurationMs,
        totalToolUseCount: completed.output.totalToolUseCount,
        totalTokens: completed.output.totalTokens,
      },
    ),
  );

  options.logger?.info("Subagent background task completed", {
    ...traceContextToLogContext(lifecycle.runTraceContext),
    agentId: lifecycle.agentId,
    durationMs: completed.output.totalDurationMs,
    event: "subagent.background.completed",
    module: "core.subagent",
    status: "completed",
    totalToolUseCount: completed.output.totalToolUseCount,
    totalTokens: completed.output.totalTokens,
  });
}

/** 后台失败的收尾，顺序与 finalizeBackgroundCompletion 相同。 */
export async function finalizeBackgroundFailure(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
  registry: RuntimeTaskRegistry,
  error: unknown,
  runModelEvents: readonly SessionEvent[],
): Promise<void> {
  // background runner 收到的通常是 Turn failure wrapper，直接读 message
  // 会把 provider 的 429 原文替换成通用的 “Turn execution failed”；这里只选择
  // wrapper 下的根因 message，不压缩空白或截断 provider 原文。
  const errorMessage = error instanceof Error ? selectExecutionErrorMessage(error) : String(error);
  if (!isLiveSubagentExecution(registry, lifecycle)) return;
  const totalDurationMs = Date.now() - lifecycle.startedAt;
  // 修复原因（2026-12-27）：先认领报告写权再读取 Todo，避免异步读取期间停止或换代让旧执行进入报告收尾。
  if (!reserveReportWrite(registry, lifecycle)) return;
  const todoSnapshot = await readChildSessionTodoSnapshot(options, lifecycle);
  // 同一段部分报告用于通知、成员摘要和完整文件；不能把截断后的指针指向只有错误的文件。
  const report = findLatestSubagentStepText(runModelEvents);
  const artifactFailure = await writeAgentArtifactsOrWarn(
    options,
    lifecycle,
    { background: true, status: "failed" },
    () => writeFailedAgentArtifacts(lifecycle, request, errorMessage, report),
  );
  const task = commitAgentReport(registry, lifecycle, {
    status: "failed",
    error: errorMessage,
    resultText: report,
    usage: { durationMs: totalDurationMs },
  }, artifactFailure);
  if (!task) return;
  const notificationFailure = enqueueBackgroundNotification(
    options,
    registry,
    task,
    lifecycle.registration,
    {
      agentId: lifecycle.agentId,
      description: request.description,
      error: errorMessage,
      outputFile: task.outputFile,
      parentToolCallId: String(request.parentToolCallId),
      result: report,
      status: "failed",
      todoSnapshot,
      totalDurationMs,
    },
    lifecycle.runTraceContext,
  );
  await emitTerminalEvents(registry, task, lifecycle.registration, [artifactFailure, notificationFailure],
    () => emitBackgroundTaskCompletedEvent(options, request, lifecycle.runTraceContext, task),
    () => emitSubagentEvent(
      options,
      SessionEventType.SubagentStopped,
      request,
      lifecycle.runTraceContext,
      {
        agentId: lifecycle.agentId,
        executionId: lifecycle.executionId,
        agentType: request.agentType,
        background: true,
        childSessionId: lifecycle.childSessionId,
        parentToolCallId: request.parentToolCallId,
        status: "failed",
        ...(task.outputFile ? { outputFile: task.outputFile } : {}),
        totalDurationMs,
        error: errorMessage,
      },
    ),
  );

  options.logger?.warn("Subagent background task failed", {
    ...traceContextToLogContext(lifecycle.runTraceContext),
    agentId: lifecycle.agentId,
    errorMessage,
    event: "subagent.background.failed",
    module: "core.subagent",
    status: "failed",
  });
}

/**
 * 两张投影分别收口。前一项异常不能留下不可停止的 running 行，也不能触发第二次终态通知。
 * 每个异步边界重新确认执行，单一故障保持原始异常；多处故障交给同一个 owner 处理。
 */
async function emitTerminalEvents(
  registry: RuntimeTaskRegistry,
  task: RuntimeTaskSnapshot,
  registration: symbol | undefined,
  failures: readonly ({ error: unknown } | undefined)[],
  ...events: Array<(() => Promise<void>) | undefined>
): Promise<void> {
  const errors = failures.flatMap((failure) => failure ? [failure.error] : []);
  for (const emit of events) {
    if (!emit) continue;
    const current = registry.get(task.taskId);
    if (!current || registry.agentTeamRegistration?.(task.taskId) !== registration ||
        current.executionId !== task.executionId || current.status !== task.status) break;
    try {
      await emit();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, `Subagent finalization failed: ${task.taskId}`);
}

interface StoppedBackgroundAgentTask {
  registration?: symbol;
  initiator: SubagentStopOptions["initiator"];
  previousTask: RuntimeTaskSnapshot;
  task: RuntimeTaskSnapshot;
  totalDurationMs: number;
  traceContext: TraceContext;
}

export function createBackgroundStoppedTask(
  registry: RuntimeTaskRegistry,
  task: RuntimeTaskSnapshot,
  initiator: SubagentStopOptions["initiator"],
): StoppedBackgroundAgentTask | undefined {
  const current = registry.get(task.taskId);
  if (!current || isTerminalRuntimeTask(current) || ownsReportWrite(current)) return undefined;

  const completedAt = new Date();
  const totalDurationMs = Math.max(0, completedAt.getTime() - current.startedAt.getTime());
  const stopped: RuntimeTaskSnapshot = {
    ...withoutRunningState(current),
    status: BACKGROUND_AGENT_STOPPED_STATE.registryStatus,
    completedAt,
    error: BACKGROUND_AGENT_STOPPED_STATE.message,
    usage: {
      durationMs: totalDurationMs,
    },
  };

  const traceContext = traceContextFromRuntimeTask(stopped);
  return { initiator, previousTask: current, task: stopped, totalDurationMs, traceContext,
    registration: registry.agentTeamRegistration?.(task.taskId) };
}

/** 停止入口的 killed 通知；后台任务在提交 killed 的同一段同步代码里入队（见 stopTask）。 */
export function createStoppedNotification(
  stopped: StoppedBackgroundAgentTask,
): LocalAgentTaskNotificationInput {
  return {
    agentId: stopped.task.agentId,
    description: stopped.task.description,
    parentToolCallId: String(stopped.task.parentToolCallId ?? stopped.task.taskId),
    status: BACKGROUND_AGENT_STOPPED_STATE.notificationStatus,
    stoppedBy: stopped.initiator,
    totalDurationMs: stopped.totalDurationMs,
  };
}

/**
 * 停止入口提交 killed 之后的收尾：写停止产物，再写终态事件（07-subagent.md 后台流程第 7 步「停止的顺序」）。
 * 后台任务的取消和 killed 通知已由 stopTask 在提交 killed 的同一段同步代码里做完。
 */
export async function finalizeBackgroundStopped(
  options: ExploreSubagentPortOptions,
  registry: RuntimeTaskRegistry,
  stopped: StoppedBackgroundAgentTask,
  notificationFailure: { error: unknown } | undefined,
): Promise<RuntimeTaskSnapshot | undefined> {
  let artifactFailure: { error: unknown } | undefined;
  try {
    // 停止产物只用执行时预留的写入位置；对外的 killed 快照和通知从未承诺有可读报告。
    await writeStoppedAgentArtifacts(stopped.previousTask, () =>
      registry.agentTeamRegistration?.(stopped.task.taskId) === stopped.registration &&
      registry.get(stopped.task.taskId)?.executionId === stopped.task.executionId &&
      registry.get(stopped.task.taskId)?.status === "killed");
  } catch (error) {
    // killed 已提交；产物写入失败不能阻断结束事件，否则后续 Stop 被拒后胶囊永久残留。
    // 先完成取消和终态发布，再向调用方报告原始文件错误。
    artifactFailure = { error };
    options.logger?.warn("Failed to write stopped subagent artifacts", {
      ...traceContextToLogContext(stopped.traceContext),
      event: "subagent.stop.artifacts.failed",
      module: "core.subagent",
      taskId: stopped.task.taskId,
      errorMessage: error instanceof Error ? error.message : String(error),
    });
  }
  // killed 已提交，通知没能入队也不能阻断终态投影，否则胶囊会残留不可停止的 running 行；最后再报告。
  const current = registry.get(stopped.task.taskId);
  const committed = registry.agentTeamRegistration?.(stopped.task.taskId) === stopped.registration &&
      current?.executionId === stopped.task.executionId && current?.status === "killed"
    ? current
    : stopped.task;
  await emitTerminalEvents(
    registry, committed, stopped.registration, [artifactFailure, notificationFailure],
    stopped.previousTask.isBackgrounded
      ? () => emitRuntimeTaskBackgroundCompletedEvent(options, committed, stopped.traceContext)
      : undefined,
    () => emitRuntimeTaskSubagentStoppedEvent(
      options, committed, stopped.traceContext, stopped.totalDurationMs,
    ),
  );
  options.logger?.info("Subagent background task stopped", {
    ...traceContextToLogContext(stopped.traceContext),
    agentId: stopped.task.agentId,
    event: "subagent.background.stopped",
    module: "core.subagent",
    status: BACKGROUND_AGENT_STOPPED_STATE.backgroundEventStatus,
  });
  return committed;
}

async function emitBackgroundTaskCompletedEvent(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  traceContext: TraceContext,
  task: RuntimeTaskSnapshot,
): Promise<void> {
  if (!isTerminalRuntimeTask(task)) return;
  await emitSubagentEvent(
    options,
    SessionEventType.BackgroundTaskCompleted,
    request,
    traceContext,
    {
      taskId: task.taskId,
      toolCallId: String(request.parentToolCallId),
      toolName: "Agent",
      taskKind: "subagent",
      childSessionId: task.childSessionId,
      cancellable: false,
      // 事件合并时忽略缺席的字段：从 parked 进入终态时不显式带 false，投影里会留下 parked: true。
      parked: false,
      description: task.description,
      status: task.status,
      startedAt: task.startedAt,
      completedAt: task.completedAt ?? new Date(),
      ...(task.outputFile ? { outputPath: task.outputFile } : {}),
      terminalId: task.taskId,
    },
  );
}

async function emitRuntimeTaskBackgroundCompletedEvent(
  options: ExploreSubagentPortOptions,
  task: RuntimeTaskSnapshot,
  traceContext: TraceContext,
): Promise<void> {
  if (!task.parentSessionId) return;
  const event = createSessionEvent(
    SessionEventType.BackgroundTaskCompleted,
    task.parentSessionId,
    {
      taskId: task.taskId,
      toolCallId: String(task.parentToolCallId ?? task.taskId),
      toolName: "Agent",
      taskKind: "subagent",
      childSessionId: task.childSessionId,
      cancellable: false,
      // 与 emitBackgroundTaskCompletedEvent 相同：显式带 false，不留下运行中的 parked。
      parked: false,
      description: task.description,
      status: BACKGROUND_AGENT_STOPPED_STATE.backgroundEventStatus,
      startedAt: task.startedAt,
      completedAt: task.completedAt ?? new Date(),
      ...(task.outputFile ? { outputPath: task.outputFile } : {}),
      terminalId: task.taskId,
    },
    {
      turnId: task.turnId,
      traceId: traceContext.traceId,
    },
  );
  await options.emitParentEvent(event, traceContext);
}

async function emitRuntimeTaskSubagentStoppedEvent(
  options: ExploreSubagentPortOptions,
  task: RuntimeTaskSnapshot,
  traceContext: TraceContext,
  totalDurationMs: number,
): Promise<void> {
  if (!task.parentSessionId) return;
  const event = createSessionEvent(
    SessionEventType.SubagentStopped,
    task.parentSessionId,
    {
      agentId: task.agentId,
      executionId: task.executionId,
      agentType: task.agentType,
      background: task.isBackgrounded === true,
      childSessionId: task.childSessionId,
      parentToolCallId: task.parentToolCallId,
      status: BACKGROUND_AGENT_STOPPED_STATE.subagentEventStatus,
      totalDurationMs,
      error: task.error,
    },
    {
      turnId: task.turnId,
      traceId: traceContext.traceId,
    },
  );
  await options.emitParentEvent(event, traceContext);
}

export function enqueueBackgroundNotification(
  options: ExploreSubagentPortOptions,
  registry: RuntimeTaskRegistry,
  expected: RuntimeTaskSnapshot,
  registration: symbol | undefined,
  notification: LocalAgentTaskNotificationInput,
  traceContext: TraceContext,
): { error: unknown } | undefined {
  const { taskId } = expected;
  const stoppedFailure = (cause?: unknown) => ({
    error: new Error(`Background agent task stopped notification was not enqueued: ${taskId}`, { cause }),
  });
  if (!options.enqueueParentTaskNotification) {
    options.logger?.warn("Skipped subagent background notification without parent queue", {
      ...traceContextToLogContext(traceContext),
      event: "subagent.background.notification.skipped",
      module: "core.subagent",
      taskId,
    });
    return notification.status === "killed" ? stoppedFailure() : undefined;
  }

  const task = registry.get(taskId);
  // registry 订阅与父队列回调都可能同步重入，入队和标记必须分别核对本次执行。
  // 修复原因（2026-12-27）：终态发布的同步订阅者能切换分支，比较两份旧快照无法证明父队列仍属此分支。
  if (!task || registry.isActiveBranch?.(task) === false || registry.agentTeamRegistration?.(taskId) !== registration ||
      task.executionId !== expected.executionId || task.status !== expected.status ||
      task.branchGeneration !== expected.branchGeneration || task.notified ||
      (notification.status === "parked" && (!task.parked ||
        (task as RunnerTaskSnapshot)[PARKED_INTERVAL] !== (expected as RunnerTaskSnapshot)[PARKED_INTERVAL]))) {
    options.logger?.debug("Skipped duplicate subagent background notification", {
      ...traceContextToLogContext(traceContext),
      event: "subagent.background.notification.duplicate",
      module: "core.subagent",
      reason: !task ? "task_missing" : task.notified ? "already_notified" : "stale_execution",
      taskId,
    });
    return undefined;
  }

  try {
    options.enqueueParentTaskNotification({
      originMeta: {
        backgroundSource: "subagent",
        title: task.description.trim() || taskId,
        workId: taskId,
        // 通知文本与结构化终态出自同一份输入，App 不解析文本。中间通知（parked）不是终态，不带
        // subagentResult，也不计入「消费了后台 Agent 结果」的埋点（见 isBackgroundSubagentNotice）。
        ...(notification.status === "parked"
          ? { subagentInterim: true as const }
          : {
              subagentResult: localAgentSubagentResult({
                error: notification.error,
                status: notification.status,
              }),
            }),
      },
      taskId,
      text: formatLocalAgentTaskNotification(notification),
      traceContext,
    });
  } catch (error) {
    options.logger?.warn("Failed to enqueue subagent background notification", {
      ...traceContextToLogContext(traceContext),
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "subagent.background.notification.failed",
      module: "core.subagent",
      taskId,
    });
    return notification.status === "killed" ? stoppedFailure(error) : { error };
  }

  // 中间通知不占用终态通知：运行结束时同一个 task-id 还要再通知一次。
  if (notification.status !== "parked" && registry.agentTeamRegistration?.(taskId) === registration) {
    registry.update(taskId, (current) =>
      current.notified || registry.isActiveBranch?.(current) === false || current.executionId !== task.executionId ||
      current.branchGeneration !== task.branchGeneration || current.status !== task.status
        ? current
        : { ...current, notified: true },
    );
  }
  options.logger?.info?.("Subagent background notification enqueued", {
    ...traceContextToLogContext(traceContext),
    event: "subagent.background.notification.enqueued",
    module: "core.subagent",
    taskId,
    ...(notification.status === "parked" ? { interim: true } : {}),
  });
  return undefined;
}

function traceContextFromRuntimeTask(task: RuntimeTaskSnapshot): TraceContext {
  return (
    task.traceContext ?? {
      traceId: createTraceId(),
      spanId: `span_${task.taskId}`,
      sessionId: task.parentSessionId,
      turnId: task.turnId,
    }
  );
}

/** 取消的启动没有交接给父队列；只给确实写成的 Spawned 配对，不生成唤醒。 */
export async function finishFailedStartup(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
  spawnedWritten: Promise<void>,
  error: unknown,
  background = true,
): Promise<void> {
  const duration = Date.now() - lifecycle.startedAt;
  try {
    await spawnedWritten;
  } catch {
    // Spawned 自身失败已经由启动调用处理，父会话没有可收口的行。
    return;
  }
  // 正常回滚已经移除本代或恢复了原终态，仍须配对 Spawned；同号重登不能收到旧失败事件。
  const registry = options.runtimeTaskRegistry;
  if (registry?.get(lifecycle.agentId)?.executionId === lifecycle.executionId &&
      registry.agentTeamRegistration?.(lifecycle.agentId) !== lifecycle.registration) return;
  await emitInlineSubagentFailed(
    options, request, lifecycle, duration,
    error instanceof Error ? selectExecutionErrorMessage(error) : String(error),
    background,
  );
}

/** 前台失败与尚未交接的启动失败只写终态事件。 */
export function emitInlineSubagentFailed(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  lifecycle: SubagentLifecycle,
  totalDurationMs: number,
  errorMessage: string,
  background = false,
): Promise<void> {
  return emitSubagentEvent(
    options,
    SessionEventType.SubagentStopped,
    request,
    lifecycle.runTraceContext,
    {
      ...(background ? { background: true } : {}),
      agentId: lifecycle.agentId,
      executionId: lifecycle.executionId,
      agentType: request.agentType,
      childSessionId: lifecycle.childSessionId,
      parentToolCallId: request.parentToolCallId,
      status: "failed",
      totalDurationMs,
      error: errorMessage,
    },
  );
}

/** 本次执行已被 stopTask 收口为 killed 时，前台 Agent 工具的统一结果。 */
export function createSubagentStoppedByUserError(
  lifecycle: SubagentLifecycle,
  request: SubagentRunRequest,
): CoreError {
  return createCoreError(CoreErrorType.ToolCancelled, "Subagent was stopped by user", {
    context: { agentId: lifecycle.agentId, parentToolCallId: request.parentToolCallId },
    recoverable: true,
  });
}

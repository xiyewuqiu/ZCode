import {
  AgentErrorCode,
  CoreErrorType,
  DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS,
  INPUT_PREEMPTION_ABORT_REASON_KIND,
  SessionEventType,
  createCoreError,
  isCoreError,
  traceContextToLogContext,
  withAgentFailureHandback,
  type AgentOutput,
  type InputPreemptionHandling,
  type SessionEvent,
  type SubagentPort,
  type SubagentRunOptions,
  type SubagentRunRequest,
} from "@zcode/contracts";
import {
  ErrorPayloadRole,
  selectExecutionErrorMessage,
  withErrorPayloadRole,
} from "../errors/error-payload.js";
import {
  isTerminalRuntimeTask,
  type RuntimeTaskRegistry,
} from "../runtime-task/registry.js";
import type { AgentProfile } from "./profile.js";
import { writeAgentMetadataFile } from "./runner-metadata.js";
import {
  announceSubagentStart, createAutoBackgroundTimer, createRuntimeTaskSnapshot,
  createSubagentLifecycle, createSubagentSessionReadyGate, createSubagentTaskAbortController,
  emitSubagentEvent, isLiveSubagentExecution, registerSubagentTask, reserveReportWrite,
  resolveAgentProfileForRequest, resolveAllowedTools, settleSubagentSetupFailure,
  type AutoBackgroundTimer, type ExploreSubagentPortOptions,
} from "./runner-lifecycle.js";
import {
  aggregateModelUsage, collectRunModelEvents, countSubagentStepToolCalls, findLatestSubagentStepText,
  writeAgentArtifactsOrWarn, writeCompletedAgentArtifacts, writeFailedAgentArtifacts,
} from "./runner-artifacts.js";
import {
  createSubagentActivityWatchdog, guardSubagentPromiseWithAbort, runAgentToCompletion,
} from "./runner-execution.js";
import {
  commitAgentReport, completedAgentUsage, createAgentBackgroundedOutput, createSubagentStoppedByUserError,
  emitInlineSubagentFailed, finalizeBackgroundCompletion, finalizeBackgroundFailure, finishFailedStartup,
} from "./runner-settlement.js";

/** 前台交接只借用原端口的登记、取消和排空句柄，不创建新的任务所有者。 */
export function createForegroundRun(owner: {
  options: ExploreSubagentPortOptions;
  registry: RuntimeTaskRegistry;
  abortControllers: Map<string, AbortController>;
  borrowedForegroundAgentIds: Set<string>;
  getProfiles: () => readonly AgentProfile[];
  autoBackgroundMs: number | undefined;
  track: <T>(work: Promise<T>, critical?: boolean, agentId?: string) => Promise<T>;
}): SubagentPort["run"] {
  const { options, registry, abortControllers, borrowedForegroundAgentIds, getProfiles, autoBackgroundMs, track } = owner;
  return async function run(
    rawRequest: SubagentRunRequest,
    runOptions?: SubagentRunOptions,
  ): Promise<AgentOutput> {
    const { profile, request } = resolveAgentProfileForRequest(getProfiles(), rawRequest);
    const lifecycle = createSubagentLifecycle(options, request, profile);
    const startedAt = new Date(lifecycle.startedAt);

    registerSubagentTask(
      lifecycle,
      registry,
      createRuntimeTaskSnapshot({
        isBackgrounded: false,
        lifecycle,
        request,
        startedAt,
        status: "running",
      }),
    );
    if (!isLiveSubagentExecution(registry, lifecycle)) {
      throw createSubagentStoppedByUserError(lifecycle, request);
    }
    const setupAbort = createSubagentTaskAbortController(
      abortControllers,
      lifecycle.agentId,
      runOptions?.signal,
    );
    try {
      // 启动元数据也是外部 I/O。先挂取消闸门，否则父级已经取消时仍会等磁盘写完，
      // 随后再把这次执行当成可启动，造成“取消后迟到 Spawned”的假成员。
      await guardSubagentPromiseWithAbort(
        setupAbort.signal.aborted
          ? Promise.resolve()
          : track(writeAgentMetadataFile(lifecycle, request, "running"), false, lifecycle.agentId),
        request,
        lifecycle,
        setupAbort.signal,
      );
    } catch (error) {
      setupAbort.abort(error);
      setupAbort.dispose();
      // 启动元数据写入失败时，child runtime 还没有开始执行；
      // 保留 running task 会让父 runtime 误以为仍有后台任务并持续 defer。按 registry 处理，与就绪前失败同一规则。
      if (
        settleSubagentSetupFailure(registry, lifecycle, () =>
          registry.remove(lifecycle.agentId),
        ) === "stopped"
      ) {
        throw createSubagentStoppedByUserError(lifecycle, request);
      }
      throw error;
    }
    setupAbort.dispose();

    // 元数据写入期间 Stop 已能收口；这里再挂控制器会让已停止或已换代的 child 继续启动。
    if (!isLiveSubagentExecution(registry, lifecycle)) {
      throw createSubagentStoppedByUserError(lifecycle, request);
    }
    const hasForegroundModelOverride = runOptions?.modelOverride?.background === "deny";
    // 立即发送抢占时的唯一判断：executor 调用它；前台等待中本 run 也在同一次 abort 里调用，两次结果一致。
    // 只有前台等待中（race 期间）才认领：转后台后本 run 在几个微任务内返回启动结果，executor 仍能及时取消。
    // 启动阶段、收尾阶段（child 已完成、失败或闲置超时）、本次执行禁止后台或任务已结束时照旧取消。
    let claimable = false;
    const decideInputPreemption = (): InputPreemptionHandling => {
      if (!claimable || !isLiveSubagentExecution(registry, lifecycle)) return "cancel";
      if (registry.get(lifecycle.agentId)?.isBackgrounded === true) return "wait";
      if (!registry.requestBackground(lifecycle.agentId)) return "cancel";
      options.logger?.info("Foreground subagent moved to background", {
        ...traceContextToLogContext(lifecycle.runTraceContext),
        agentId: lifecycle.agentId,
        event: "subagent.foreground.backgrounded",
        module: "core.subagent",
        parentToolCallId: request.parentToolCallId,
        trigger: INPUT_PREEMPTION_ABORT_REASON_KIND,
      });
      return "wait";
    };
    runOptions?.inputPreemption?.register(decideInputPreemption);
    const taskAbort = createSubagentTaskAbortController(
      abortControllers,
      lifecycle.agentId,
      runOptions?.signal,
      // 调用方没传接管点时不接管：父级 abort 一律取消 child。
      runOptions?.inputPreemption ? decideInputPreemption : undefined,
    );
    if (hasForegroundModelOverride) {
      borrowedForegroundAgentIds.add(lifecycle.agentId);
    }
    const activityWatchdog = createSubagentActivityWatchdog({
      abort: taskAbort.abort,
      lifecycle,
      logger: options.logger,
      request,
      signal: taskAbort.signal,
      timeoutMs: options.inactivityTimeoutMs ?? DEFAULT_MODEL_STREAM_IDLE_TIMEOUT_MS,
    });
    const readyGate = createSubagentSessionReadyGate();
    // 本次运行的模型用量事件（完成的 step 与失败请求）。成功路径读 childResult.events；child turn
    // 报错时 events 不随错误返回，失败交接（部分报告、usage）与转后台后的失败通知只能从这里取。
    const runModelEvents: SessionEvent[] = [];
    // 已发起的 SubagentSpawned 写入；启动阶段的 catch 据此决定是否补写终态、补写排在哪次写入之后。
    let spawnedWritten: Promise<void> | undefined;
    // child persistence/resume 可能在 onSessionReady 前永久挂起；watchdog 和
    // abort guard 必须覆盖完整 setup，而不能把 Ready 当成取消能力的安装边界。
    activityWatchdog.start();
    const completionPromise = runAgentToCompletion(
      options,
      request,
      lifecycle,
      registry,
      {
        signal: taskAbort.signal,
        ...(runOptions?.model ? { model: runOptions.model } : {}),
        ...(runOptions?.modelOverride ? { modelOverride: runOptions.modelOverride } : {}),
      },
      {
        reportActivity: activityWatchdog.reportActivity,
        onEvent: collectRunModelEvents(lifecycle, runModelEvents),
      },
      {
        onSessionReady: async () => {
          // 修复原因（2026-11-12）：启动阶段被停止后 child 的持久化照样做完并调用这里。原来只看 Spawned 是否已开始写：
          // stopTask 先提交 killed、Spawned 还没开始写时，前台任务要等 SubagentStopped(stopped) 写完才取消
          // child，这期间仍会写出排在终态之后的 Spawned，投影把子代理改回运行中。宣布开始运行前后都读
          // registry（三个入口共用 announceSubagentStart）；拒绝的错误只用来结束 child，Agent 的结果由启动
          // catch 按 registry 决定。
          await announceSubagentStart({
            lifecycle,
            onChildSessionReady: runOptions?.onChildSessionReady,
            onSpawnedWrite: (write) => {
              spawnedWritten = write;
            },
            options,
            payload: {
              agentId: lifecycle.agentId,
              taskId: lifecycle.agentId,
              executionId: lifecycle.executionId,
              agentType: request.agentType,
              childSessionId: lifecycle.childSessionId,
              description: request.description,
              prompt: request.prompt,
              parentToolCallId: request.parentToolCallId,
              status: "running",
              allowedTools: [...resolveAllowedTools(profile, options)],
              model: profile.modelSelection
                ? `${profile.modelSelection.providerId}/${profile.modelSelection.modelId}`
                : undefined,
            },
            registry,
            request,
            signal: taskAbort.signal,
          });
          readyGate.resolve();
        },
      },
    );
    void completionPromise.catch((error: unknown) => readyGate.reject(error));
    try {
      await guardSubagentPromiseWithAbort(
        readyGate.promise,
        request,
        lifecycle,
        taskAbort.signal,
      );
    } catch (error) {
      activityWatchdog.stop();
      taskAbort.abort(error);
      taskAbort.dispose();
      borrowedForegroundAgentIds.delete(lifecycle.agentId);
      // 启动阶段的父会话事件与 Agent 结果只按 registry 决定，与就绪后的主 catch 同一判断。
      // 修复原因（2026-11-12）：停止入口（stopTask）先把本次执行改成 killed，并负责写
      // SubagentStopped(stopped)。原来这里仍移除记录：stopTask 写完产物再读 registry 时读不到，就不写终态，
      // 子代理只剩 Spawned；Agent 结果也随先到的错误变成普通失败。现在保留记录，结果与主 catch 相同。
      // 撤销登记与下面读 spawnedWritten 在同一段同步代码里：之后的 onSessionReady 读不到任务，不再写 Spawned。
      if (
        settleSubagentSetupFailure(registry, lifecycle, () =>
          registry.remove(lifecycle.agentId),
        ) === "stopped"
      ) {
        throw createSubagentStoppedByUserError(lifecycle, request);
      }
      // 修复原因：启动阶段被停止、超时或启动失败时，child 的持久化照样做完并写出
      // SubagentSpawned，这里却从不写 SubagentStopped；V4 投影因此留下一个一直运行、
      // 没有停止入口的子代理。没写过 Spawned 就不再写；写过就等它写完再补终态。
      if (spawnedWritten) {
        // 取消结果不等事件写入；补写由 owner 跟踪，失败不能被当成正常释放。
        void track(
          finishFailedStartup(options, request, lifecycle, spawnedWritten, error, false),
          true,
          lifecycle.agentId,
        );
      }
      throw error;
    }

    options.logger?.info("Explore subagent spawned", {
      ...traceContextToLogContext(lifecycle.runTraceContext),
      agentId: lifecycle.agentId,
      agentType: request.agentType,
      event: "subagent.spawned",
      module: "core.subagent",
      parentToolCallId: request.parentToolCallId,
      status: "started",
    });
    const guardedCompletionPromise = guardSubagentPromiseWithAbort(
      completionPromise,
      request,
      lifecycle,
      taskAbort.signal,
    );

    // waiter 能先于前台工具拿到 agentId。事件端口同步重入 SendMessage 时也要看到旧执行仍在收尾。
    const foregroundHandoff = Promise.withResolvers<void>();
    void track(foregroundHandoff.promise, false, lifecycle.agentId);
    let autoBackgroundTimer: AutoBackgroundTimer | undefined;
    try {
      autoBackgroundTimer =
        !hasForegroundModelOverride && autoBackgroundMs !== undefined
          ? createAutoBackgroundTimer(
              registry,
              lifecycle,
              autoBackgroundMs,
              taskAbort.signal,
            )
          : undefined;
      const backgroundRequestPromise = !hasForegroundModelOverride
        ? registry
            .waitForBackgroundRequest(lifecycle.agentId, { signal: taskAbort.signal })
            .then((task) => ({
              kind: task ? ("backgrounded" as const) : ("ignored" as const),
            }))
        : undefined;
      claimable = !hasForegroundModelOverride;
      const foregroundWait = Promise.race([
        guardedCompletionPromise.then((completed) => ({
          completed,
          kind: "completed" as const,
        })),
        ...(backgroundRequestPromise ? [backgroundRequestPromise] : []),
        ...(autoBackgroundTimer ? [autoBackgroundTimer.promise] : []),
      ]);
      let winner: Awaited<typeof foregroundWait> | { error: unknown; kind: "failed" };
      // 修复原因：child 失败或闲置超时让等待以异常结束，原来直接进入下面的失败收尾，认领一直开着、
      // 也不读 registry：收尾期间立即发送会被认领，executor 要等失败收尾写完，registry 却标为后台。
      // 异常也作为等待结果，所有出口都在同一段同步代码里关闭认领、读 registry。
      try {
        winner = await foregroundWait;
      } catch (error) {
        winner = { error, kind: "failed" };
      }
      claimable = false;
      // 报告回读期间仍是 running，不能让旧定时器把前台结果改成无人交接的后台任务。
      autoBackgroundTimer?.cancel();
      // 修复原因：转后台与 child 完成或失败几乎同时发生时，race 可能先选中 child 的结果，而 registry
      // 已标为后台、executor 也已按 wait 等着；前台再返回结果就和 registry 矛盾。以 registry 为准
      // 走后台分支，结果经 task-notification 送回。
      if (!isLiveSubagentExecution(registry, lifecycle)) {
        throw createSubagentStoppedByUserError(lifecycle, request);
      }
      const movedToBackground =
        winner.kind === "backgrounded" ||
        (!hasForegroundModelOverride && registry.get(lifecycle.agentId)?.isBackgrounded === true);

      if (movedToBackground) {
        taskAbort.detachParent();
        activityWatchdog.stop();
        // 失败已知时直接按这个错误收尾：等待因闲置超时等 abort 结束时，child 可能永远不返回。
        const childOutcome: typeof completionPromise =
          winner.kind === "failed" ? Promise.reject(winner.error) : completionPromise;
        // 一次执行只走一条收尾：完成收尾抛出的写入错误不转进失败收尾（07-subagent.md 后台流程第 7 步）。
        void track(
          childOutcome
            .then(
              (completed) =>
                finalizeBackgroundCompletion(options, request, lifecycle, registry, completed),
              (error: unknown) =>
                finalizeBackgroundFailure(
                  options,
                  request,
                  lifecycle,
                  registry,
                  error,
                  runModelEvents,
                ),
            )
            .finally(taskAbort.dispose),
          true,
          lifecycle.agentId,
        );
        return createAgentBackgroundedOutput(request, lifecycle);
      }
      if (winner.kind === "failed") throw winner.error;

      const completed =
        winner.kind === "completed" ? winner.completed : await guardedCompletionPromise;
      if (
        registry.get(lifecycle.agentId)?.executionId === lifecycle.executionId &&
        registry.get(lifecycle.agentId)?.status === "killed"
      ) {
        throw createSubagentStoppedByUserError(lifecycle, request);
      }
      activityWatchdog.stop();
      taskAbort.dispose();
      borrowedForegroundAgentIds.delete(lifecycle.agentId);

      if (!reserveReportWrite(registry, lifecycle)) {
        throw createSubagentStoppedByUserError(lifecycle, request);
      }
      const artifactFailure = await writeAgentArtifactsOrWarn(
        options,
        lifecycle,
        { background: false, status: "completed" },
        () => writeCompletedAgentArtifacts(lifecycle, request, completed.output),
      );
      const task = commitAgentReport(registry, lifecycle, {
        status: "completed",
        output: completed.output,
        usage: completedAgentUsage(completed.output),
      }, artifactFailure);
      if (!task) throw createSubagentStoppedByUserError(lifecycle, request);

      await emitSubagentEvent(
        options,
        SessionEventType.SubagentStopped,
        request,
        lifecycle.runTraceContext,
        {
          agentId: lifecycle.agentId,
          executionId: lifecycle.executionId,
          agentType: request.agentType,
          childSessionId: lifecycle.childSessionId,
          parentToolCallId: request.parentToolCallId,
          status: "completed",
          totalDurationMs: completed.output.totalDurationMs,
          totalToolUseCount: completed.output.totalToolUseCount,
          totalTokens: completed.output.totalTokens,
        },
      );
      // 终态已提交、SubagentStopped 已写：工具调用照原来以写入错误失败（外层 catch 见终态直接抛出）。
      if (artifactFailure) throw artifactFailure.error;

      options.logger?.info("Explore subagent completed", {
        ...traceContextToLogContext(lifecycle.runTraceContext),
        agentId: lifecycle.agentId,
        durationMs: completed.output.totalDurationMs,
        event: "subagent.completed",
        module: "core.subagent",
        status: "completed",
        totalToolUseCount: completed.output.totalToolUseCount,
        totalTokens: completed.output.totalTokens,
      });

      return completed.output;
    } catch (error) {
      activityWatchdog.stop();
      taskAbort.dispose();
      borrowedForegroundAgentIds.delete(lifecycle.agentId);
      if (
        registry.get(lifecycle.agentId)?.executionId === lifecycle.executionId &&
        registry.get(lifecycle.agentId)?.status === "killed"
      ) {
        // Bug 根因：单项停止已提交 killed 后，abort guard 的迟到拒绝会把它覆写为 failed。
        // 只结束原 Agent 工具，不取消父 turn，也不把它冒充为 completed。
        throw createSubagentStoppedByUserError(lifecycle, request);
      }
      if (
        registry.get(lifecycle.agentId)?.executionId === lifecycle.executionId &&
        isTerminalRuntimeTask(registry.get(lifecycle.agentId)!)
      ) {
        throw error;
      }
      const totalDurationMs = Date.now() - lifecycle.startedAt;
      // 修复原因（2026-11-09）：这里原来直接读 error.message。child turn 抛的是 Turn failure wrapper，
      // message 是 "Turn execution failed"，provider 原文在 cause 里；task error（TaskOutput 读它）、
      // metadata.json、输出文件和 SubagentStopped 因此都只有 wrapper 文字。与后台失败一样取根因原文。
      const errorMessage =
        error instanceof Error ? selectExecutionErrorMessage(error) : String(error);
      const report = findLatestSubagentStepText(runModelEvents);
      if (!reserveReportWrite(registry, lifecycle)) throw error;
      const artifactFailure = await writeAgentArtifactsOrWarn(
        options,
        lifecycle,
        { background: false, status: "failed" },
        () => writeFailedAgentArtifacts(lifecycle, request, errorMessage, report),
      );
      const failed = commitAgentReport(registry, lifecycle, {
        status: "failed",
        error: errorMessage,
        resultText: report,
        usage: { durationMs: totalDurationMs },
      }, artifactFailure);
      if (!failed) throw error;
      await emitInlineSubagentFailed(
        options,
        request,
        lifecycle,
        totalDurationMs,
        errorMessage,
      );
      // 与原来相同：写文件失败时工具调用以这个 I/O 错误失败，不附部分报告。
      if (artifactFailure) throw artifactFailure.error;

      // 修复原因（2026-11-09）：agentId 原来只写在下面 wrapper 的 context 里，executor 不把 context
      // 给模型；子 turn 的错误本身是 CoreError 时还直接透传。父模型因此只拿到 provider 原文，
      // 无法用 SendMessage 续接已跑了很多步的子代理。task 已记为 failed，交接数据挂到抛出的错误上。
      const usage = aggregateModelUsage(runModelEvents);
      const handback = {
        agentId: lifecycle.agentId,
        report,
        // 交接 schema 要求非负；墙钟回拨时耗时为负，不能让整段交接（含 agentId）被校验丢弃。
        totalDurationMs: Math.max(0, totalDurationMs),
        totalToolUseCount: countSubagentStepToolCalls(runModelEvents),
        ...(usage?.totalTokens === undefined ? {} : { totalTokens: usage.totalTokens }),
      };
      if (isCoreError(error)) {
        throw withAgentFailureHandback(error, handback);
      }

      throw withAgentFailureHandback(
        createCoreError(CoreErrorType.ToolExecutionFailed, "Explore subagent failed", {
          cause: error instanceof Error ? error : undefined,
          // 这层只描述父 Agent toolcall 的生命周期失败；真实 provider/model
          // 错误在 cause 链里，应作为 UI hover 与父模型 tool result 的主摘要。
          context: withErrorPayloadRole(
            {
              code: AgentErrorCode.CHILD_RUNTIME_FAILED,
              agentId: lifecycle.agentId,
              agentType: request.agentType,
              parentToolCallId: request.parentToolCallId,
            },
            ErrorPayloadRole.Wrapper,
          ),
          recoverable: true,
        }),
        handback,
      );
    } finally {
      foregroundHandoff.resolve();
      activityWatchdog.stop();
      autoBackgroundTimer?.cancel();
    }
  };
}

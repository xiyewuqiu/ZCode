// ============================================================
// Subagent Runner
// ============================================================

import {
  AgentErrorCode,
  CoreErrorType,
  createCoreError,
  traceContextToLogContext,
  type AgentBackgroundedOutput,
  type AgentOutput,
  type SubagentLaunchOptions,
  type SubagentLaunchRequest,
  type SubagentPort,
  type SubagentSendMessageOptions,
  type SubagentSendMessageRequest,
  type SubagentSendMessageResult,
  type SubagentStartOptions,
  type SubagentStartRequest,
  type SubagentStopOptions,
  type SubagentTaskSnapshot,
  type SubagentWaitOptions,
} from "@zcode/contracts";
import {
  InMemoryRuntimeTaskRegistry,
  isTerminalRuntimeTask,
} from "../runtime-task/registry.js";
import { normalizeAgentProfiles } from "./profile.js";
import { writeAgentMetadataFile } from "./runner-metadata.js";
import {
  BACKGROUND_AGENT_STOPPED_STATE, announceSubagentStart, createRuntimeTaskSnapshot,
  createSubagentLifecycle, createSubagentSessionReadyGate, createSubagentTaskAbortController,
  isLiveSubagentExecution, normalizeAutoBackgroundMs, ownsReportWrite, registerSubagentTask,
  resolveAgentProfileForRequest, resolveAllowedTools, settleSubagentSetupFailure,
  toSubagentExecutionRequest, type ExploreSubagentPortOptions,
} from "./runner-lifecycle.js";
import { guardSubagentPromiseWithAbort, runBackgroundAgent } from "./runner-execution.js";
import { createForegroundRun } from "./runner-foreground.js";
import { sendMessageToLocalAgent } from "./runner-messages.js";
import {
  createAgentBackgroundedOutput, createBackgroundStoppedTask, createStoppedNotification,
  createSubagentStoppedByUserError, enqueueBackgroundNotification, finalizeBackgroundStopped,
  finishFailedStartup,
} from "./runner-settlement.js";

export {
  SUBAGENT_QUERY_SOURCE,
  type ExploreSubagentRuntimeRequest,
  type ExploreSubagentRuntimeResult,
  type SubagentParkedState,
  type ParentTaskNotificationCommand,
  type EnqueueParentTaskNotification,
  type ExploreSubagentPortOptions,
} from "./runner-lifecycle.js";
export {
  hasStructuredSubagentFacts,
  readLegacySubagentRunMetadata,
  readSubagentRunMetadata,
  type StructuredSubagentFacts,
  type SubagentRunMetadata,
  type SubagentRunMetadataStatus,
} from "./runner-metadata.js";

export function createExploreSubagentPort(options: ExploreSubagentPortOptions): SubagentPort {
  const pending = new Set<Promise<unknown>>();
  const cleanupErrors: unknown[] = [];
  const shutdown = new AbortController();
  let closed = false;
  let closePromise: Promise<void> | undefined;
  let closeTargets: readonly { taskId: string; executionId?: string; registration?: symbol }[] | undefined;
  // agentId → 这个 agent 当前执行还没结束的工作（07-subagent.md「SendMessage 当前范围」）：child 执行、child runtime
  // 的关闭（失败时句柄留给 owner 关闭）、后台运行与收尾、停止入口的收尾、恢复的准备、启动阶段补写的终态事件。task 是
  // 终态不代表这些工作已结束；这里有记录时 SendMessage 不恢复。前台启动的收尾在 Agent 结果返回前做完：child 自己
  // 结束时，模型拿到 agentId 时只可能还剩 child runtime 的关闭；中止时还可能剩 child 执行和启动阶段补写的终态事件。
  const agentWork = new Map<string, Set<Promise<unknown>>>();
  // 仅合并进入同一执行的在飞 sink 调用；不保留消息历史，也不另设待投递队列。
  const activeDeliveries = new Map<string, { registration?: symbol; receipt: Promise<SubagentSendMessageResult> }>();
  const track = <T>(work: Promise<T>, critical = false, agentId?: string): Promise<T> => {
    pending.add(work);
    if (agentId !== undefined) {
      const works = agentWork.get(agentId) ?? new Set<Promise<unknown>>();
      works.add(work);
      agentWork.set(agentId, works);
    }
    const release = (): void => {
      pending.delete(work);
      if (agentId === undefined) return;
      const works = agentWork.get(agentId);
      works?.delete(work);
      if (works?.size === 0) agentWork.delete(agentId);
    };
    void work.then(release, (error: unknown) => {
      release();
      if (critical) cleanupErrors.push(error);
    });
    return work;
  };
  const runExploreAgent = options.runExploreAgent;
  options = {
    ...options,
    runExploreAgent: (request, runOptions) => {
      // child runtime 的关闭也记在 agentId 名下。直接设在这次调用新建的 request 上，不复制：request.background
      // 是 getter，复制会固定成启动时的值。
      request.registerCleanup = (cleanup) => void track(cleanup, false, request.agentId);
      // task 记为终态时 child 可能还在收尾（看门狗超时、停止后），abort 后也可能一直不 settle：按 agentId 记下，
      // settle 才算这次执行的 child 结束，不用 registry 状态或超时推断。
      return track(
        runExploreAgent(request, {
          ...runOptions,
          signal: runOptions?.signal
            ? AbortSignal.any([runOptions.signal, shutdown.signal])
            : shutdown.signal,
        }),
        false,
        request.agentId,
      );
    },
  };
  const registry = options.runtimeTaskRegistry ?? new InMemoryRuntimeTaskRegistry();
  const abortControllers = new Map<string, AbortController>();
  const borrowedForegroundAgentIds = new Set<string>();
  const initialProfiles = normalizeAgentProfiles(options.profiles ?? [], {
    builtInModelSelectionOverrides: options.builtInModelSelectionOverrides,
    builtInModelInheritParent: options.builtInModelInheritParent,
  });
  const getProfiles = () => options.getAgentDefinitions?.().activeAgents ?? initialProfiles;
  const autoBackgroundMs = normalizeAutoBackgroundMs(options.autoBackgroundMs);

  const port: SubagentPort & { start: NonNullable<SubagentPort["start"]> } = {
    async launch(
      rawRequest: SubagentLaunchRequest,
      launchOptions?: SubagentLaunchOptions,
    ): Promise<AgentOutput> {
      const { profile, request } = resolveAgentProfileForRequest(getProfiles(), rawRequest);
      const executionRequest = toSubagentExecutionRequest(request);
      const startBackground = () =>
        port.start(executionRequest, {
          signal: launchOptions?.signal,
          ...(launchOptions?.model ? { model: launchOptions.model } : {}),
          ...(launchOptions?.modelOverride ? { modelOverride: launchOptions.modelOverride } : {}),
          ...(launchOptions?.onChildSessionReady
            ? { onChildSessionReady: launchOptions.onChildSessionReady }
            : {}),
        });
      // Agent 总在后台运行（开关打开）：本次执行禁止后台时改为前台运行，不报错（07-subagent.md「ZCode 当前实现」）。
      // 不能沿用下面的报错分支：总在后台时每个 Agent 调用都“请求后台”，禁止后台的执行里会全部失败。
      if (rawRequest.alwaysBackground === true) {
        return launchOptions?.modelOverride?.background === "deny"
          ? port.run(executionRequest, launchOptions)
          : startBackground();
      }
      const backgroundRequested =
        rawRequest.runInBackground === true || profile.background === true;
      if (backgroundRequested) {
        if (launchOptions?.modelOverride?.background === "deny") {
          // 单次执行的模型与动态鉴权不能脱离父 loop 生命周期进入后台。
          throw createCoreError(
            CoreErrorType.ToolExecutionFailed,
            "Idle-time tasks do not support background agents. Run this agent in the foreground.",
            {
              context: {
                code: AgentErrorCode.BACKGROUND_UNAVAILABLE,
                agentType: rawRequest.agentType,
                parentToolCallId: rawRequest.parentToolCallId,
              },
              recoverable: true,
            },
          );
        }
        return startBackground();
      }
      return port.run(executionRequest, launchOptions);
    },

    run: createForegroundRun({
      options, registry, abortControllers, borrowedForegroundAgentIds, getProfiles, autoBackgroundMs, track,
    }),

    async start(
      rawRequest: SubagentStartRequest,
      startOptions?: SubagentStartOptions,
    ): Promise<AgentBackgroundedOutput> {
      const { profile, request } = resolveAgentProfileForRequest(getProfiles(), rawRequest);
      const lifecycle = createSubagentLifecycle(options, request, profile);
      const startedAt = new Date(lifecycle.startedAt);
      const output = createAgentBackgroundedOutput(request, lifecycle);

      registerSubagentTask(
        lifecycle,
        registry,
        createRuntimeTaskSnapshot({
          isBackgrounded: true,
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
        startOptions?.signal,
      );
      try {
        // 启动元数据写入必须服从调用方取消；否则 start 已取消仍会继续等磁盘 I/O，
        // 之后可能迟到发布 Spawned 或把已撤销登记当成可运行任务。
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
        // setup 失败时移除 registry 记录，避免 fake running background task；按 registry 处理，与就绪前失败同一规则。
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

      if (!isLiveSubagentExecution(registry, lifecycle)) {
        throw createSubagentStoppedByUserError(lifecycle, request);
      }
      // 交接之前仍属调用方；原来只在此处读一次 aborted，后续取消会假报启动成功。
      const taskAbort = createSubagentTaskAbortController(
        abortControllers, lifecycle.agentId, startOptions?.signal,
      );
      const readyGate = createSubagentSessionReadyGate();
      let spawnedWritten: Promise<void> | undefined;
      void track(
        runBackgroundAgent(
          options,
          request,
          lifecycle,
          registry,
          {
            signal: taskAbort.signal,
            ...(startOptions?.model ? { model: startOptions.model } : {}),
            ...(startOptions?.modelOverride ? { modelOverride: startOptions.modelOverride } : {}),
          },
          {
            onSessionReady: async () => {
              await announceSubagentStart({
                lifecycle,
                onChildSessionReady: startOptions?.onChildSessionReady,
                onSpawnedWrite: (write) => { spawnedWritten = write; },
                options,
                payload: {
                  agentId: lifecycle.agentId,
                  taskId: lifecycle.agentId,
                  executionId: lifecycle.executionId,
                  agentType: request.agentType,
                  background: true,
                  childSessionId: lifecycle.childSessionId,
                  description: request.description,
                  prompt: request.prompt,
                  parentToolCallId: request.parentToolCallId,
                  status: "running",
                  allowedTools: [...resolveAllowedTools(profile, options)],
                  outputFile: lifecycle.outputFile,
                  model: profile.modelSelection
                    ? `${profile.modelSelection.providerId}/${profile.modelSelection.modelId}`
                    : undefined,
                },
                registry,
                request,
                signal: taskAbort.signal,
              });
              taskAbort.signal.throwIfAborted();
              taskAbort.detachParent();
              readyGate.resolve();
            },
            onSessionStartFailed: readyGate.reject,
          },
          taskAbort.dispose,
        ),
        true,
        lifecycle.agentId,
      );
      try {
        await guardSubagentPromiseWithAbort(readyGate.promise, request, lifecycle, taskAbort.signal);
      } catch (error) {
        taskAbort.abort(error);
        taskAbort.dispose();
        if (
          settleSubagentSetupFailure(registry, lifecycle, () =>
            registry.remove(lifecycle.agentId),
          ) === "stopped"
        ) {
          throw createSubagentStoppedByUserError(lifecycle, request);
        }
        if (spawnedWritten) {
          void track(finishFailedStartup(options, request, lifecycle, spawnedWritten, error), true, lifecycle.agentId);
        }
        throw error;
      }

      options.logger?.info("Explore subagent background task started", {
        ...traceContextToLogContext(lifecycle.runTraceContext),
        agentId: lifecycle.agentId,
        agentType: request.agentType,
        event: "subagent.background.started",
        module: "core.subagent",
        parentToolCallId: request.parentToolCallId,
        status: "started",
      });
      return output;
    },

    async getTask(taskId: string): Promise<SubagentTaskSnapshot | undefined> {
      return registry.get(taskId);
    },

    async backgroundTask(taskId: string): Promise<SubagentTaskSnapshot | undefined> {
      const current = registry.get(taskId);
      if (borrowedForegroundAgentIds.has(taskId) || (current && ownsReportWrite(current))) {
        return current;
      }
      registry.requestBackground(taskId);
      return registry.get(taskId);
    },

    async waitForTask(
      taskId: string,
      waitOptions?: SubagentWaitOptions,
    ): Promise<SubagentTaskSnapshot | undefined> {
      return registry.waitForTerminal(taskId, { signal: waitOptions?.signal });
    },

    async stopTask(
      taskId: string,
      stopOptions?: SubagentStopOptions,
    ): Promise<SubagentTaskSnapshot | undefined> {
      if (stopOptions?.signal?.aborted) {
        throw stopOptions.signal.reason ?? new Error("Subagent stop aborted");
      }
      const task = registry.get(taskId);
      if (!task || task.type !== "local_agent") return undefined;
      if (
        stopOptions?.expectedExecutionId !== undefined &&
        task.executionId !== stopOptions.expectedExecutionId
      )
        return undefined;
      if (isTerminalRuntimeTask(task)) return undefined;

      const stopped = createBackgroundStoppedTask(registry, task, stopOptions?.initiator);
      if (!stopped) return undefined;
      // 终态更新会唤醒 waiter 并清理 map，必须先持有本次执行的控制器引用。
      const controller = abortControllers.get(taskId);
      let claimed = false;
      registry.update(taskId, (current) => {
        if (current !== stopped.previousTask || isTerminalRuntimeTask(current)) return current;
        claimed = true;
        return stopped.task;
      });
      if (!claimed) return undefined;
      const abortTask = (): void => {
        controller?.abort(new Error(`${BACKGROUND_AGENT_STOPPED_STATE.message}: ${taskId}`));
        if (abortControllers.get(taskId) === controller) abortControllers.delete(taskId);
      };
      // 后台任务在提交 killed 的同一段同步代码里取消 child、入队 killed 通知（07-subagent.md 后台流程第 7 步「停止的
      // 顺序」）：按 registry 判断的读取方（后台任务追踪器、TaskOutput、-p 的退出判断）看到 killed 时通知一定已在队列里。
      // 修复原因：原来先等写停止产物再入队。这段时间里追踪器读到 killed、还没 notified，多写一条 BackgroundTaskCompleted；
      // TaskOutput 读到终态时先标 notified，停止入口随后入队落空，以 notification was not enqueued 报错。
      let notificationFailure: { error: unknown } | undefined;
      if (stopped.previousTask.isBackgrounded) {
        abortTask();
        notificationFailure = enqueueBackgroundNotification(
          options,
          registry,
          stopped.task,
          stopped.registration,
          createStoppedNotification(stopped),
          stopped.traceContext,
        );
      }
      // 收尾与提交 killed 在同一段同步代码里记在 agentId 名下：SendMessage 读到 killed 时一定也读到它。
      const finishing = track(
        finalizeBackgroundStopped(options, registry, stopped, notificationFailure),
        false,
        taskId,
      );
      try {
        return await finishing;
      } finally {
        // 前台任务写完停止产物和 SubagentStopped 才取消 child（顺序不变）。
        abortTask();
      }
    },

    async sendMessage(
      request: SubagentSendMessageRequest,
      sendOptions?: SubagentSendMessageOptions,
    ): Promise<SubagentSendMessageResult> {
      return sendMessageToLocalAgent(
        options,
        getProfiles,
        registry,
        abortControllers,
        request,
        {
          ...sendOptions,
          signal: sendOptions?.signal
            ? AbortSignal.any([shutdown.signal, sendOptions.signal])
            : shutdown.signal,
        },
        track,
        (task) => agentWork.has(task.agentId),
        activeDeliveries,
      );
    },
  };

  // 后台只脱离父 turn；owner 始终持有真实执行和收尾链，不能把 abort guard 返回当作关闭完成。
  const admit =
    <A extends unknown[], R>(operation: (...args: A) => Promise<R>) =>
    (...args: A): Promise<R> => {
      if (closed) return Promise.reject(new Error("Subagent owner is closed"));
      return track(operation(...args));
    };
  return {
    ...port,
    launch: admit(port.launch),
    run: admit(port.run),
    start: admit(port.start),
    sendMessage: admit(port.sendMessage!),
    close: () => {
      closed = true;
      if (!closePromise) {
        const flight = Promise.withResolvers<void>();
        closePromise = flight.promise;
        void (async () => {
          // 修复原因（2026-12-28）：owner close 失败后重试不能重新枚举 registry；同 taskId 的后继登记
          // 不是本次 owner 的残留，必须同时核对首次登记 token 与 executionId。
          const retrying = closeTargets !== undefined;
          const targets = closeTargets ??= Object.entries(registry.all())
            .filter(([taskId, task]) => task.type === "local_agent" && !isTerminalRuntimeTask(task) &&
              (options.isCloseableTask?.(taskId, task) ?? true))
            .map(([taskId, { executionId }]) => ({
              taskId,
              executionId,
              registration: registry.agentTeamRegistration?.(taskId),
            }));
          const stopped = await Promise.allSettled(
            targets.map(({ taskId, executionId, registration }) => {
              const current = registry.get(taskId);
              const currentRegistration = registry.agentTeamRegistration?.(taskId);
              // 已有 registration 时首次尝试也必须认原件；无 token 仅允许首次按旧语义尝试，重试直接拒绝。
              if (
                (registration !== undefined && currentRegistration !== registration) ||
                (registration === undefined && retrying) ||
                current === undefined ||
                (executionId !== undefined && current.executionId !== executionId)
              ) return undefined;
              return port.stopTask!(
                taskId,
                executionId === undefined ? undefined : { expectedExecutionId: executionId },
              );
            }),
          );
          shutdown.abort(new Error("Session runtime closed"));
          for (const controller of abortControllers.values())
            controller.abort(shutdown.signal.reason);
          while (pending.size > 0) await Promise.allSettled(pending);
          // 释放失败属于本次尝试；不能把它写入永久事件错误账，否则重试成功也无法关闭。
          const errors = [...cleanupErrors];
          try {
            await options.closeOwnedRuntimes?.();
          } catch (error) {
            errors.push(error);
          }
          for (const result of stopped) if (result.status === "rejected") errors.push(result.reason);
          if (errors.length > 0) throw new AggregateError(errors, "Subagent cleanup failed");
        })().then(
          () => flight.resolve(),
          (error: unknown) => {
            // 同步订阅重入必须拿到同一 Promise；失败后清除本次航班，保留首次目标供重试。
            closePromise = undefined;
            flight.reject(error);
          },
        );
      }
      return closePromise;
    },
  };
}

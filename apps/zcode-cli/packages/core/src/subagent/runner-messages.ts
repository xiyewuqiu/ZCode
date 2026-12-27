import {
  traceContextToLogContext,
  type SubagentRunRequest,
  type SubagentSendMessageOptions,
  type SubagentSendMessageRequest,
  type SubagentSendMessageResult,
} from "@zcode/contracts";
import {
  readSubagentRunMetadata,
  writeAgentMetadataFile,
  writeMetadataInOrder,
  type SubagentRunMetadataStatus,
} from "./runner-metadata.js";
import {
  isTerminalRuntimeTask,
  type RuntimeTaskMessage,
  type RuntimeTaskRegistry,
  type RuntimeTaskSnapshot,
} from "../runtime-task/registry.js";
import type { AgentProfile } from "./profile.js";
import {
  announceSubagentStart, createRuntimeTaskSnapshot, createSubagentLifecycleFromTask,
  createSubagentSessionReadyGate, createSubagentTaskAbortController, isLiveSubagentExecution,
  ownsReportWrite, registerSubagentTask, settleSubagentSetupFailure, type ExploreSubagentPortOptions,
} from "./runner-lifecycle.js";
import { writeTextFile } from "./runner-artifacts.js";
import { guardSubagentPromiseWithAbort, runBackgroundAgent } from "./runner-execution.js";
import { finishFailedStartup } from "./runner-settlement.js";

export async function sendMessageToLocalAgent(
  options: ExploreSubagentPortOptions,
  getProfiles: () => readonly AgentProfile[],
  registry: RuntimeTaskRegistry,
  abortControllers: Map<string, AbortController>,
  request: SubagentSendMessageRequest,
  sendOptions: SubagentSendMessageOptions | undefined,
  track: <T>(work: Promise<T>, critical?: boolean, agentId?: string) => Promise<T>,
  hasUnfinishedPreviousRun: (task: RuntimeTaskSnapshot) => boolean,
  activeDeliveries: Map<string, { registration?: symbol; receipt: Promise<SubagentSendMessageResult> }>,
): Promise<SubagentSendMessageResult> {
  if (sendOptions?.signal?.aborted) {
    return createSendMessageFailure(request, `SendMessage was aborted for ${request.to}.`);
  }

  const observed = registry.get(request.to);
  let task = observed;
  let recoveredProfiles: readonly AgentProfile[] | undefined;
  if (!task) {
    // 冷读开始和结束时都查不到任务，并不能排除期间换过分支、或同 ID 登记后又撤销。
    // 只观察本次读取：无 ID 是原登记表的分支换代信号，其他成员的进度不能误伤本次续接。
    let changed = false;
    let unsubscribe = registry.subscribe?.((id) => {
      if (id === undefined || id === request.to) changed = true;
    });
    const release = () => {
      unsubscribe?.();
      unsubscribe = undefined;
    };
    const signal = sendOptions?.signal;
    const cancelled = Promise.withResolvers<undefined>();
    const onAbort = () => {
      release();
      cancelled.resolve(undefined);
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const outputFile = options.findTranscriptAgentOutputFile?.(request.to);
      const isCurrent = () => !signal?.aborted && !changed &&
        options.findTranscriptAgentOutputFile?.(request.to) === outputFile &&
        !registry.get(request.to) && !changed && !signal?.aborted;
      // 冷读不接受 AbortSignal。取消只解除外层等待，真实读取仍交给 owner 排空；迟到结果没有登记权。
      const reading = track(restoreLocalAgentTaskFromRunMetadata(options, request, outputFile, isCurrent));
      task = await Promise.race([reading, cancelled.promise]);
      // 读完到调用方续跑还有一个微任务边界；定义读取也可同步重入。最后复核后直接进入同步登记，
      // 新登记优先，但不能把旧消息改投给新执行的 sink，或拿它的终态再启动一次。
      if (task) recoveredProfiles = getProfiles();
      if (signal?.aborted) {
        return createSendMessageFailure(request, `SendMessage was aborted for ${request.to}.`);
      }
      if (!isCurrent()) {
        return createSendMessageFailure(
          request,
          `${request.to} could not take the message right now. Nothing was queued; the agent or conversation changed during recovery. Confirm the target before sending again.`,
        );
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      release();
    }
  }
  // 热登记也要核对父会话。父 turn 可变化，不能用 turnId 拦下跨轮消息。
  if (!task || task.type !== "local_agent" || task.parentSessionId !== request.sessionId ||
      task.agentId !== request.to || task.taskId !== request.to) {
    // 文字（2026-11-14，07-subagent.md）：ZCode 没有列出可联系对象的工具，第二行指向 Agent 结果里的 agentId。
    return createSendMessageFailure(
      request,
      `No agent named '${request.to}' is reachable.\nUse the agentId returned in the Agent result to message a local agent.`,
    );
  }

  const message = createRuntimeTaskMessage(request);
  if (!isTerminalRuntimeTask(task) && !ownsReportWrite(task)) {
    // sink 可在解除 parked 时同步重入。先登记本次工具调用再调用 sink；只共享在飞回执，
    // 同文的不同调用、不同轮、不同执行都必须各自投递。
    const key = JSON.stringify([task.taskId, task.executionId, task.branchGeneration,
      request.sessionId, request.turnId, request.parentToolCallId, request.message]);
    const registration = registry.agentTeamRegistration?.(task.agentId);
    const pending = activeDeliveries.get(key);
    if (pending && pending.registration === registration) return pending.receipt;
    const receipt = Promise.withResolvers<SubagentSendMessageResult>();
    activeDeliveries.set(key, { registration, receipt: receipt.promise });
    try {
      receipt.resolve(deliverMessageToRunningAgent(options, request, task, message));
      return await receipt.promise;
    } finally {
      if (activeDeliveries.get(key)?.receipt === receipt.promise) activeDeliveries.delete(key);
    }
  }

  // 修复原因（2026-11-10）：这里原来只看 registry 是否终态。看门狗超时、停止时 runner 先提交
  // failed / killed，child runtime 收到中止后还在收尾；此时恢复会在同一个 child session 上再起一个
  // runtime，两次运行交错写这个 child session。旧运行结束前拒绝恢复，registry 终态不变。
  // 修复原因（2026-11-20）：停止入口提交 killed 后还要写产物、写终态事件（后台执行还发 killed 通知）；恢复准备期间
  // 被停止的执行没有 child 在跑，原来这段时间里恢复会登记新的执行，停止入口随后按 agentId 读到新的执行：不写终态
  // 事件、通知标到新的执行上、停止的 metadata.json 写在新的执行之后。停止收尾结束前同样拒绝。
  // 修复原因（2026-11-21）：原来 child 还有常驻工作（例如还在跑的后台 Bash）时执行先返回，旧 runtime 在后台继续
  // 运行（已发布版本用 retire()），这时恢复，新旧 runtime 交错写同一个 child session。另外，收尾改为先认领终态、
  // 再写结果文件和终态事件之后，认领到写完事件之间恢复，上一次执行的 BackgroundTaskCompleted（不带 executionId）
  // 会排在新执行之后，把新执行的后台行标成已结束。现在上一次执行在 agentId 名下的全部工作结束前一律拒绝
  // （07-subagent.md「SendMessage 当前范围」）。
  if (ownsReportWrite(task) || hasUnfinishedPreviousRun(task)) {
    options.logger?.info("Refused to resume a local agent whose previous run is still stopping", {
      ...traceContextToLogContext(request.trace),
      agentId: task.agentId,
      childSessionId: task.childSessionId,
      event: "subagent.send_message.resume_refused",
      module: "core.subagent",
      parentToolCallId: request.parentToolCallId,
      reason: "previous_run_stopping",
    });
    return createSendMessageFailure(
      request,
      `Cannot resume local agent ${task.agentId}: its previous run is still stopping. Wait a moment, then send the message again. If this keeps failing, start a new Agent instead.`,
    );
  }

  // 续接准备也记在 agentId 名下：精确原凭据的释放和新执行的登记都在这个屏障内。
  // 准备有结果之前另一次 SendMessage 不恢复。
  return track(
    resumeTerminalAgentInBackground(
      options,
      recoveredProfiles ?? getProfiles(),
      registry,
      abortControllers,
      task,
      request,
      message,
      sendOptions,
      track,
      observed,
    ),
    false,
    task.agentId,
  );
}

/**
 * 投递给运行中的 agent：sink 按 07-subagent.md「SendMessage 当前范围」依次尝试（parked 时新的一轮、steer 进当前这一轮）。
 * sink 抛错（steer 进不去）或这次运行还没注册 sink（正在启动）时返回失败，不排队。
 * 修复原因：原来这两种情况把消息放进任务的待投递列表，回执说 queued，但列表只在注册 sink 时读一次，之后进入
 * 列表的消息没有人读，运行结束时丢弃。
 */
async function deliverMessageToRunningAgent(
  options: ExploreSubagentPortOptions,
  request: SubagentSendMessageRequest,
  task: RuntimeTaskSnapshot,
  message: RuntimeTaskMessage,
): Promise<SubagentSendMessageResult> {
  let reason = "no_message_sink";
  if (task.messageSink) {
    try {
      const delivery = await task.messageSink.send(message);
      return createSendMessageSuccess(task, message, delivery);
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
  }
  options.logger?.info("Running local agent could not take a SendMessage", {
    ...traceContextToLogContext(request.trace),
    agentId: task.agentId,
    event: "subagent.send_message.not_taken",
    module: "core.subagent",
    parentToolCallId: request.parentToolCallId,
    reason,
  });
  return createSendMessageFailure(
    request,
    `${task.agentId} could not take the message right now. Nothing was queued; send it again in a moment. If it has finished by then, SendMessage resumes it with the message.`,
  );
}

async function resumeTerminalAgentInBackground(
  options: ExploreSubagentPortOptions,
  profiles: readonly AgentProfile[],
  registry: RuntimeTaskRegistry,
  abortControllers: Map<string, AbortController>,
  task: RuntimeTaskSnapshot,
  request: SubagentSendMessageRequest,
  message: RuntimeTaskMessage,
  sendOptions: SubagentSendMessageOptions | undefined,
  track: <T>(work: Promise<T>, critical?: boolean, agentId?: string) => Promise<T>,
  observed: RuntimeTaskSnapshot | undefined,
): Promise<SubagentSendMessageResult> {
  const profile = profiles.find((candidate) => candidate.name === task.agentType);
  if (!profile) {
    return createSendMessageFailure(
      request,
      `Cannot resume local agent ${task.agentId}: profile ${task.agentType} is unavailable.`,
    );
  }

  const resumeRequest: SubagentRunRequest = {
    sessionId: request.sessionId,
    turnId: request.turnId,
    parentToolCallId: request.parentToolCallId,
    agentType: task.agentType,
    // summary 只用于预览，不改任务描述。
    // 修复原因：恢复时用 summary 作描述，完成通知和卡片标题都会变成这次消息的摘要。
    description: task.description,
    prompt: request.message,
    workingDirectory: request.workingDirectory,
    workspaceRoot: request.workspaceRoot,
    trace: request.trace,
  };
  const lifecycle = createSubagentLifecycleFromTask(options, resumeRequest, profile, task);
  if (!lifecycle) {
    return createSendMessageFailure(
      request,
      `Cannot resume local agent ${task.agentId}: missing child session id.`,
    );
  }
  // 定义回调和输出目录查找都能同步重入。不能用读到的旧终态替换重入时已经登记的新执行。
  if (sendOptions?.signal?.aborted) {
    return createSendMessageFailure(request, `SendMessage was aborted for ${request.to}.`);
  }
  if (registry.get(task.agentId) !== observed) {
    return createSendMessageFailure(request, `${task.agentId} changed before resume. Nothing was queued.`);
  }
  const retry = observed && options.retryClosedChildRelease?.(observed);
  if (retry) {
    // 取消只能退出等待；原凭据的释放仍在 owner 名下。结束后重新确认旧登记，不能借同号后继启动。
    try {
      await guardSubagentPromiseWithAbort(track(retry, false, task.agentId), resumeRequest, lifecycle, sendOptions?.signal);
    } catch (error) {
      if (!sendOptions?.signal?.aborted) throw error;
    }
    if (sendOptions?.signal?.aborted || registry.get(task.agentId) !== observed) {
      return createSendMessageFailure(request, `${task.agentId} changed or was cancelled before resume. Nothing was queued.`);
    }
  }
  const startedAt = new Date(lifecycle.startedAt);
  const previousTask = task;
  registerSubagentTask(
    lifecycle,
    registry,
    createRuntimeTaskSnapshot({
      isBackgrounded: true,
      lifecycle,
      request: resumeRequest,
      startedAt,
      status: "running",
    }),
    previousTask,
  );
  // register 同步通知订阅者；Stop 或换代胜出后不能覆盖其控制器或再写 running。
  if (!isLiveSubagentExecution(registry, lifecycle)) {
    return createResumeStoppedResult(options, request, task.agentId);
  }
  // SendMessage resume setup 失败不能覆盖原 terminal task：还原旧 snapshot，避免一个未启动的新 turn 卡成 running。
  // 按 registry 处理（与前台、后台启动同一规则）：恢复准备期间已被停止，或被停止后又被恢复成另一次执行时，不碰
  // 记录，返回被停止的结果（先 SendMessage、后停止不唤醒）。
  const setupAbort = createSubagentTaskAbortController(
    abortControllers,
    lifecycle.agentId,
    sendOptions?.signal,
  );
  let previousMetadata: string | undefined;
  const settleSetupFailure = () => settleSubagentSetupFailure(registry, lifecycle, () => {
    const rollback = registry.register(previousTask);
    // 取消只结束等待，不会撤回正在写入的 running。沿同一文件写队列还原原文，
    // 否则重启后会把原来已完成的任务当成中断；回滚完成前 owner 仍禁止再次续接。
    void track(writeMetadataInOrder(lifecycle.metadataFile, async () => {
      const current = registry.get(lifecycle.agentId);
      if (previousMetadata !== undefined && current && current.executionId === previousTask.executionId &&
          current.status === previousTask.status && current.parentSessionId === previousTask.parentSessionId) {
        await writeTextFile(lifecycle.metadataFile, previousMetadata, () =>
          registry.agentTeamRegistration?.(lifecycle.agentId) === rollback &&
          registry.get(lifecycle.agentId)?.executionId === previousTask.executionId);
      }
    }), true, lifecycle.agentId);
  });
  try {
    // 续接的 metadata 写入同样受 SendMessage 取消约束；实际写入单独交给 owner 跟踪。
    await guardSubagentPromiseWithAbort(
      setupAbort.signal.aborted ? Promise.resolve() : track(
        writeAgentMetadataFile(lifecycle, resumeRequest, "running", {
          resumedAt: new Date().toISOString(),
          resumedFromMessageId: message.id,
        }, (text) => { previousMetadata = text; }),
        false,
        lifecycle.agentId,
      ),
      resumeRequest,
      lifecycle,
      setupAbort.signal,
    );
  } catch (error) {
    setupAbort.abort(error);
    setupAbort.dispose();
    if (settleSetupFailure() === "stopped")
      return createResumeStoppedResult(options, request, task.agentId);
    if (sendOptions?.signal?.aborted) {
      return createSendMessageFailure(request, `SendMessage was aborted for ${request.to}.`);
    }
    throw error;
  }
  setupAbort.dispose();

  if (!isLiveSubagentExecution(registry, lifecycle)) {
    return createResumeStoppedResult(options, request, task.agentId);
  }
  const taskAbort = createSubagentTaskAbortController(
    abortControllers, lifecycle.agentId, sendOptions?.signal,
  );
  let spawnedWritten: Promise<void> | undefined;
  const readyGate = createSubagentSessionReadyGate();
  void track(
    runBackgroundAgent(
      options,
      resumeRequest,
      lifecycle,
      registry,
      {
        signal: taskAbort.signal,
        model: sendOptions?.model,
        modelOverride: sendOptions?.modelOverride,
      },
      {
        resumeFromStore: true,
        onSessionReady: async () => {
          await announceSubagentStart({
            lifecycle,
            onSpawnedWrite: (write) => { spawnedWritten = write; },
            options,
            payload: {
              agentId: lifecycle.agentId,
              taskId: lifecycle.agentId,
              executionId: lifecycle.executionId,
              agentType: resumeRequest.agentType,
              background: true,
              childSessionId: lifecycle.childSessionId,
              description: resumeRequest.description,
              outputFile: lifecycle.outputFile,
              parentToolCallId: resumeRequest.parentToolCallId,
              prompt: resumeRequest.prompt,
              resumed: true,
              status: "running",
            },
            registry,
            request: resumeRequest,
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
    await guardSubagentPromiseWithAbort(readyGate.promise, resumeRequest, lifecycle, taskAbort.signal);
  } catch (error) {
    taskAbort.abort(error);
    taskAbort.dispose();
    if (settleSetupFailure() === "stopped")
      return createResumeStoppedResult(options, request, task.agentId);
    if (spawnedWritten) {
      void track(finishFailedStartup(options, resumeRequest, lifecycle, spawnedWritten, error), true, task.agentId);
    }
    if (sendOptions?.signal?.aborted) {
      return createSendMessageFailure(request, `SendMessage was aborted for ${request.to}.`);
    }
    throw error;
  }
  // terminal 状态属于旧 snapshot，但 resume 输出路径属于新 lifecycle；
  // 旧 snapshot 的可选 outputFile 不能用于本次 provider-visible 结果。
  return createSendMessageSuccess(
    { ...task, outputFile: lifecycle.outputFile },
    message,
    "resumed_background",
  );
}

/**
 * 冷恢复后 registry 里没有这个子代理：按父 transcript 记下的输出文件，读同目录的 metadata.json 重建终态快照，
 * 供 SendMessage 续接。metadata.json 是唯一跨进程保留的终态（见 readSubagentRunMetadata）；索引只来自本会话的
 * transcript，所以只能找回本会话的子代理。
 * 快照不先写进 registry：恢复路径会同步登记 running，失败时把它作为旧快照写回。
 * 写回的快照带 restoredFromRunMetadata 标记：它不是本实例的任务，子代理目录不把它算作「本实例有活事实」
 * （07-subagent.md「上一代 runtime 遗留的 Agent」）。
 */
async function restoreLocalAgentTaskFromRunMetadata(
  options: ExploreSubagentPortOptions,
  request: SubagentSendMessageRequest,
  outputFile: string | undefined,
  isCurrent: () => boolean,
): Promise<RuntimeTaskSnapshot | undefined> {
  // 每次找回只写一条 info：结果或不恢复的原因。只有 registry 里没有目标（冷恢复后、to 写错）才走到这里，频率很低。
  const log = (outcome: string, context: Record<string, unknown> = {}) =>
    options.logger?.info("Local agent cold restore from run metadata", {
      ...traceContextToLogContext(request.trace),
      agentId: request.to,
      event: "subagent.send_message.cold_restore",
      module: "core.subagent",
      outcome,
      parentToolCallId: request.parentToolCallId,
      ...context,
    });
  // 修复原因（2026-11-10）：原来按当前配置推算 <outputRootDir>/<父会话>/<agentId>，用户改过存储配置就找不到；
  // 现在只用父 transcript 里记下的输出文件，路径只有这一个来源。
  if (!outputFile?.trim()) {
    log("not_in_transcript");
    return undefined;
  }
  // 路径来自父 transcript，但不能代表代际。每次异步读取后都要重新核对，
  // 尤其不能用旧 metadata 里的 childId 继续向新分支查询会话。
  const stale = () => {
    log("scope_changed");
    return undefined;
  };
  if (!isCurrent()) return stale();
  const run = await readSubagentRunMetadata({ agentId: request.to, outputFile });
  if (!isCurrent()) return stale();
  if (!run) {
    log("no_metadata");
    return undefined;
  }
  if (!run.childSessionId || !run.profileId || run.parentSessionId !== request.sessionId) {
    // 记下对不上的字段名：区分 metadata.json 缺字段，还是它属于另一个父会话。
    const mismatch = Object.entries({
      childSessionId: !run.childSessionId,
      parentSessionId: run.parentSessionId !== request.sessionId,
      profileId: !run.profileId,
    }).flatMap(([field, wrong]) => (wrong ? [field] : []));
    log("metadata_mismatch", { mismatch });
    return undefined;
  }
  const childUpdatedAt = await options.readChildSessionUpdatedAt?.(run.childSessionId);
  if (!isCurrent()) return stale();
  // child session 不存在时无法从历史续接。
  if (options.readChildSessionUpdatedAt && childUpdatedAt === undefined) {
    log("child_session_missing", { childSessionId: run.childSessionId });
    return undefined;
  }
  const status = restoredTaskStatus(run.status, childUpdatedAt);
  if (!status) {
    log("may_be_running_elsewhere", { childSessionId: run.childSessionId, childUpdatedAt });
    return undefined;
  }
  // 这里只是重建好了快照：之后的恢复仍可能失败（例如 profile 已不可用），所以不叫 restored。
  log("snapshot_rebuilt", {
    childSessionId: run.childSessionId,
    metadataStatus: run.status,
    restoredStatus: status,
  });
  // 只填恢复路径会读的字段：恢复时同步登记新的 running 快照，这份只在恢复失败时写回 registry。
  // outputFile 必须带上：恢复的运行按它的目录写 metadata.json，否则会写到当前配置的目录，transcript 里记下的
  // 那份停在旧状态，下次冷恢复读到的是过期的终态。
  // restoredFromRunMetadata 必须带上：修复原因（2026-11-24，终审）——目录按登记表里「有没有记录」判断本实例有没有
  // 活事实，恢复失败后写回的这份快照没有标记，被当成有记录，停在工具调用上的子代理又显示成 running。
  return {
    taskId: request.to,
    agentId: request.to,
    agentType: run.profileId,
    childSessionId: run.childSessionId,
    description: run.description ?? "",
    isBackgrounded: true,
    notified: true,
    outputFile,
    parentSessionId: request.sessionId,
    restoredFromRunMetadata: true,
    startedAt: new Date(),
    status,
    taskType: "local_agent",
    type: "local_agent",
  };
}

function restoredTaskStatus(
  status: SubagentRunMetadataStatus,
  childUpdatedAt: number | undefined,
): RuntimeTaskSnapshot["status"] | undefined {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "stopped":
      return "killed";
    case "running":
    case "parked":
      // 那次运行没有写下终态（parked 是在等自己的后台工作，同样没有结束）。child 在本进程启动前就不再写入，才是被进程退出中断（与恢复时的中断对账
      // 用同一个写入时间判断，见 collectPreviousRuntimeAgentInterruptions）；否则可能还有别的进程在跑它，不恢复。
      // 对账还要求 child 没有终态，这里不要求：child 已有最后结果时照样按 failed 恢复，续接不受影响，
      // 只是成功文案写 stopped (failed)。
      return childUpdatedAt !== undefined && childUpdatedAt < performance.timeOrigin
        ? "failed"
        : undefined;
  }
}

function createRuntimeTaskMessage(request: SubagentSendMessageRequest): RuntimeTaskMessage {
  return {
    id: `msg_${crypto.randomUUID()}`,
    message: request.message,
    traceContext: request.trace,
  };
}

function createSendMessageSuccess(
  task: Pick<RuntimeTaskSnapshot, "agentId" | "outputFile" | "status" | "taskId">,
  message: RuntimeTaskMessage,
  delivery: "steered" | "new_turn" | "resumed_background",
): SubagentSendMessageResult {
  const providerMessage =
    delivery === "new_turn"
      ? // agent parked，消息开始新的一轮：这一轮结束后它一定会再通知一次（再次 parked 的中间通知或终态通知）。
        `Message queued for delivery to ${task.agentId} at its next tool round. If it finishes first, it is resumed with the message and notifies again, so wait for that notification before resending.`
      : delivery === "resumed_background"
        ? `Agent "${task.agentId}" was stopped (${task.status}); resumed it in the background with your message. You'll be notified when it finishes. Output: ${task.outputFile}`
        : `Message ${message.id} was sent to its active turn for local agent ${task.agentId}.`;
  return {
    status: "success",
    messageId: message.id,
    delivery: delivery === "new_turn" ? "queued" : delivery,
    agentId: task.agentId,
    taskId: task.taskId,
    outputFile: task.outputFile,
    message: providerMessage,
  };
}

function createSendMessageFailure(
  request: SubagentSendMessageRequest,
  error: string,
): SubagentSendMessageResult {
  return {
    status: "failed",
    messageId: `msg_${crypto.randomUUID()}`,
    agentId: request.to,
    error,
    message: error,
  };
}

/** 恢复准备期间被停止：不恢复，消息没有送达（07-subagent.md「SendMessage 当前范围」）。 */
function createResumeStoppedResult(
  options: ExploreSubagentPortOptions,
  request: SubagentSendMessageRequest,
  agentId: string,
): SubagentSendMessageResult {
  options.logger?.info("Local agent was stopped before a resume could take the message", {
    ...traceContextToLogContext(request.trace),
    agentId,
    event: "subagent.send_message.resume_stopped",
    module: "core.subagent",
    parentToolCallId: request.parentToolCallId,
  });
  return createSendMessageFailure(
    request,
    `${agentId} was stopped before it could take the message. The message was not delivered.`,
  );
}

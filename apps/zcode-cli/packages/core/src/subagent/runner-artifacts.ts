import {
  SessionEventType,
  getModelUsageTotalTokens,
  hasModelUsage,
  traceContextToLogContext,
  type AgentCompletedOutput,
  type ModelUsage,
  type SessionEvent,
  type SubagentRunRequest,
} from "@zcode/contracts";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  writeAgentMetadataFile,
  writeMetadataInOrder,
} from "./runner-metadata.js";
import type { RuntimeTaskSnapshot } from "../runtime-task/registry.js";
import {
  BACKGROUND_AGENT_STOPPED_STATE, SUBAGENT_QUERY_SOURCE,
  type ExploreSubagentPortOptions, type ExploreSubagentRuntimeResult, type SubagentLifecycle,
} from "./runner-lifecycle.js";

/**
 * 收尾写结果文件（output.txt、task.output、metadata.json）。失败时只记 warn、返回这个错误，不抛出：调用方照样写
 * 终态事件（后台另发通知），最后再抛出它，与停止路径相同（07-subagent.md 后台流程第 7 步、「sync agent 收尾」）。
 * 修复原因：写文件失败原来直接抛错。后台失败收尾因此不提交终态，任务一直停在 running（parked 时还带 parked），
 * main 收不到通知；前台不写 SubagentStopped，V4 里子代理一直显示运行中，停止也无效。
 */
export async function writeAgentArtifactsOrWarn(
  options: ExploreSubagentPortOptions,
  lifecycle: SubagentLifecycle,
  log: { background: boolean; status: "completed" | "failed" },
  write: () => Promise<void>,
): Promise<{ error: unknown } | undefined> {
  try {
    await write();
    return undefined;
  } catch (error) {
    options.logger?.warn("Failed to write subagent artifacts", {
      ...traceContextToLogContext(lifecycle.runTraceContext),
      agentId: lifecycle.agentId,
      background: log.background,
      errorMessage: error instanceof Error ? error.message : String(error),
      event: "subagent.artifacts_failed",
      module: "core.subagent",
      status: log.status,
    });
    return { error };
  }
}

export async function writeCompletedAgentArtifacts(
  lifecycle: SubagentLifecycle,
  request: SubagentRunRequest,
  output: AgentCompletedOutput,
): Promise<void> {
  const text = output.content.map((block) => block.text).join("\n\n");
  await writeAgentOutputFiles(lifecycle, text);
  // 子 agent 事件已由 session event store 持久化，不再重复写入 transcript sidecar。
  await writeAgentMetadataFile(lifecycle, request, "completed", {
    completedAt: new Date().toISOString(),
    totalDurationMs: output.totalDurationMs,
    totalTokens: output.totalTokens,
    totalToolUseCount: output.totalToolUseCount,
    usage: output.usage,
  });
}

export async function writeFailedAgentArtifacts(
  lifecycle: SubagentLifecycle,
  request: SubagentRunRequest,
  errorMessage: string,
  partialReport?: string,
): Promise<void> {
  await writeAgentOutputFiles(lifecycle, partialReport ? `${errorMessage}\n\n${partialReport}` : errorMessage);
  await writeAgentMetadataFile(lifecycle, request, "failed", {
    completedAt: new Date().toISOString(),
    error: errorMessage,
  });
}

export async function writeStoppedAgentArtifacts(task: RuntimeTaskSnapshot, canWrite: () => boolean): Promise<void> {
  if (!task.outputFile) return;
  const outputDir = dirname(task.outputFile);
  const content = `${BACKGROUND_AGENT_STOPPED_STATE.message}\n`;
  await writeTextFile(task.outputFile, content, canWrite);
  await writeTextFile(join(outputDir, "task.output"), content, canWrite);
  const metadataFile = join(outputDir, "metadata.json");
  await writeMetadataInOrder(metadataFile, () =>
    writeTextFile(
      metadataFile,
      `${JSON.stringify(
        {
          agentId: task.agentId,
          childSessionId: task.childSessionId,
          completedAt: new Date().toISOString(),
          description: task.description,
          outputFile: task.outputFile,
          parentSessionId: task.parentSessionId,
          parentToolUseId: task.parentToolCallId,
          profileId: task.agentType,
          prompt: task.prompt,
          status: BACKGROUND_AGENT_STOPPED_STATE.subagentEventStatus,
          taskOutputFile: join(outputDir, "task.output"),
          updatedAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
      canWrite,
    ),
  );
}

async function writeAgentOutputFiles(
  lifecycle: SubagentLifecycle,
  content: string,
): Promise<void> {
  const { canWriteReport } = lifecycle;
  if (!canWriteReport || !canWriteReport()) return;
  await writeTextFile(lifecycle.outputFile, content, canWriteReport);
  if (!canWriteReport()) return;
  await writeTextFile(lifecycle.taskOutputFile, content, canWriteReport);
  if (!canWriteReport()) return;
  // 恢复会复用文件名；仅判断路径存在会把上次执行的报告当成本次结果。回读不匹配也不发指针。
  if ((await readFile(lifecycle.outputFile, "utf8")) !== content) {
    throw new Error("Subagent report did not match the current execution after writing");
  }
}

export function aggregateModelUsage(events: SessionEvent[]): ModelUsage | undefined {
  let usage: ModelUsage | undefined;

  for (const event of events) {
    if (!isModelUsageEvent(event)) continue;
    const payload = event.payload;
    if (!isRecord(payload) || !isRecord(payload.usage)) {
      continue;
    }

    const modelUsage = payload.usage as ModelUsage;
    if (!hasModelUsage(modelUsage)) continue;
    usage ??= {};
    addUsage(usage, modelUsage);
  }

  return usage;
}

// 与主 turn 共用失败事件的用量事实，不增加独立汇总状态：完成的 step 与已计费的失败请求都算。
function isModelUsageEvent(event: SessionEvent): boolean {
  return (
    event.type === SessionEventType.ModelComplete ||
    (event.type === SessionEventType.ModelNetworkStatus &&
      isRecord(event.payload) &&
      event.payload.type === "model_request_failed")
  );
}

/**
 * 收集本次运行的模型用量事件，供失败交接与后台失败通知取部分报告和用量。
 * event sink 也转发其他 session 的事件，只收本 child session 的；不缓存流式增量，
 * 数组只持有事件引用，事件本身仍由 event store 持有。
 */
export function collectRunModelEvents(
  lifecycle: SubagentLifecycle,
  events: SessionEvent[],
): (event: SessionEvent) => void {
  return (event) => {
    if (event.sessionId === lifecycle.childSessionId && isModelUsageEvent(event)) {
      events.push(event);
    }
  };
}

export function resolveSubagentToolUseCount(events: SessionEvent[]): number {
  let turnCompleteToolCallCount = 0;
  let sawTurnCompleteToolCallCount = false;

  for (const event of events) {
    if (event.type !== SessionEventType.TurnComplete || !isRecord(event.payload)) {
      continue;
    }
    const toolCallCount = event.payload.toolCallCount;
    if (typeof toolCallCount !== "number" || !Number.isFinite(toolCallCount)) {
      continue;
    }
    sawTurnCompleteToolCallCount = true;
    turnCompleteToolCallCount += toolCallCount;
  }

  if (sawTurnCompleteToolCallCount) {
    return turnCompleteToolCallCount;
  }

  // ToolCallResult/ToolCallError 会直接 append 到 event store，
  // 不一定回填进 child TurnResult.events；child TurnComplete 里的 toolCallCount
  // 才是运行时 loopState 累计出的权威子 agent 工具调用数。
  return events.filter(
    (event) =>
      event.type === SessionEventType.ToolCallResult ||
      event.type === SessionEventType.ToolCallError,
  ).length;
}

// 修复原因（ZCT-2119028473032097792）：TurnResult.response 只是最后一个模型 step 的正文。子代理常把报告
// 写在带工具调用的那一步，最后一步只回空正文，父会话因此收到空报告，只能再唤醒补发。最后一步为空时，
// 倒序取本次运行最近一个非空的 ModelComplete 正文；只取正文，不取 reasoning。
// 只认子代理主循环的 step：轮中压缩等 sidecar 请求也往本轮 events 写 ModelComplete，
// 不按 querySource 过滤时会先碰到压缩摘要，把整段会话摘要当成报告交给父会话。
export function resolveSubagentReport(
  childResult: Pick<ExploreSubagentRuntimeResult, "events" | "response">,
): string {
  if (childResult.response.trim().length > 0) {
    return childResult.response;
  }
  return findLatestSubagentStepText(childResult.events) ?? childResult.response;
}

/** 倒序取本次运行最近一段非空的子代理 step 正文；同步报告与同步失败的部分报告共用这条规则。 */
export function findLatestSubagentStepText(events: readonly SessionEvent[]): string | undefined {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (!event || !isSubagentModelStep(event)) continue;
    const content = event.payload.content;
    if (typeof content === "string" && content.trim().length > 0) {
      return content;
    }
  }
  return undefined;
}

// 失败的 turn 没有 TurnComplete.toolCallCount，按本次运行各 step 请求的工具调用数相加。
export function countSubagentStepToolCalls(events: readonly SessionEvent[]): number {
  let count = 0;
  for (const event of events) {
    if (!isSubagentModelStep(event)) continue;
    const toolCallCount = event.payload.toolCallCount;
    if (typeof toolCallCount === "number" && Number.isFinite(toolCallCount)) {
      count += toolCallCount;
    }
  }
  return count;
}

function isSubagentModelStep(
  event: SessionEvent,
): event is SessionEvent & { payload: Record<string, unknown> } {
  return (
    event.type === SessionEventType.ModelComplete &&
    isRecord(event.payload) &&
    event.payload.querySource === SUBAGENT_QUERY_SOURCE
  );
}

function addUsage(target: ModelUsage, next: ModelUsage): void {
  addOptionalUsageNumber(target, "inputTokens", next.inputTokens);
  addOptionalUsageNumber(target, "outputTokens", next.outputTokens);
  addOptionalUsageNumber(target, "totalTokens", resolveTotalTokens(next));
  addOptionalUsageNumber(target, "cacheReadTokens", next.cacheReadTokens);
  addOptionalUsageNumber(target, "cacheWriteTokens", next.cacheWriteTokens);
  addOptionalUsageNumber(target, "reasoningTokens", next.reasoningTokens);
  const webSearchRequests = next.serverToolUse?.webSearchRequests ?? 0;
  const webFetchRequests = next.serverToolUse?.webFetchRequests ?? 0;
  if (webSearchRequests > 0 || webFetchRequests > 0) {
    target.serverToolUse ??= {};
    target.serverToolUse.webSearchRequests =
      (target.serverToolUse.webSearchRequests ?? 0) + webSearchRequests;
    target.serverToolUse.webFetchRequests =
      (target.serverToolUse.webFetchRequests ?? 0) + webFetchRequests;
  }
}

function addOptionalUsageNumber(
  target: ModelUsage,
  key: keyof Pick<
    ModelUsage,
    | "inputTokens"
    | "outputTokens"
    | "totalTokens"
    | "cacheReadTokens"
    | "cacheWriteTokens"
    | "reasoningTokens"
  >,
  value: number | undefined,
): void {
  if (value === undefined) return;
  target[key] = (target[key] ?? 0) + value;
}

function resolveTotalTokens(usage: ModelUsage): number | undefined {
  if (usage.totalTokens !== undefined) return usage.totalTokens;
  if (
    usage.inputTokens === undefined &&
    usage.outputTokens === undefined &&
    usage.cacheReadTokens === undefined &&
    usage.cacheWriteTokens === undefined
  ) {
    return undefined;
  }
  return getModelUsageTotalTokens(usage);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function writeTextFile(path: string, content: string, canWrite?: () => boolean): Promise<void> {
  // 终态 metadata 排队和 mkdir 都会让出执行权，旧代只排空已发起的 I/O。
  if (canWrite && !canWrite()) return;
  await mkdir(dirname(path), { recursive: true });
  if (canWrite && !canWrite()) return;
  await writeFile(path, content, "utf8");
}

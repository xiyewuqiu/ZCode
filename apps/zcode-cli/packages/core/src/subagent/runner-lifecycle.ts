import type { GetAgentDefinitions } from "./definitions.js";
import {
  AgentErrorCode,
  CoreErrorType,
  SessionEventType,
  createChildTraceContext,
  createCoreError,
  createSessionEvent,
  createSessionId,
  isInputPreemptionAbortReason,
  type BackgroundResultOriginMeta,
  type InputPreemptionHandling,
  type Logger,
  type SessionEvent,
  type SessionId,
  type SubagentLaunchRequest,
  type SubagentRunOptions,
  type SubagentRunRequest,
  type SubagentStartOptions,
  type TodoItem,
  type TraceContext,
} from "@zcode/contracts";
import { dirname, join } from "node:path";
import {
  isBuiltInExploreAgentProfile,
  type AgentProfile,
} from "./profile.js";
import { EXPLORE_AGENT_ALLOWED_TOOLS } from "./explore-tools.js";
import { filterSubagentChildToolNames } from "./tool-policy.js";
import {
  isTerminalRuntimeTask,
  taskRegistrationToken,
  type RuntimeTaskMessageSink,
  type RuntimeTaskRegistry,
  type RuntimeTaskSnapshot,
} from "../runtime-task/registry.js";

import { resolveAgentOutputRootDir } from "./runner-metadata.js";

/** 子代理主循环模型 step 的 querySource；runtime 的 querySourceForTask 与报告回退共用这一份。 */
export const SUBAGENT_QUERY_SOURCE = "subagent";

export interface ExploreSubagentRuntimeRequest {
  agentId: string;
  /** 本次执行；child 事件按它归属，SendMessage 恢复成新执行后，旧执行的迟到事件不再计入。 */
  executionId?: string;
  /** 本次登记代号；旧执行 sink 不能借同号后继登记继续写入。 */
  registration?: symbol;
  agentType: string;
  allowedTools: readonly string[];
  /** 每次读取都返回 runtime task registry 的当前 foreground/background 状态。 */
  background: boolean;
  disallowedTools?: readonly string[];
  sessionId: SessionId;
  description: string;
  maxTurns?: number;
  /** child session 已持久化且可被 projection/query 读取后、首次模型执行前调用。 */
  onSessionReady?: () => Promise<void>;
  /** child runtime 每条已落库事件的旁路通知；runner 只用它收集本次运行的模型用量事件。 */
  onEvent?: (event: SessionEvent) => void;
  /**
   * 后台启动的子代理一轮结束、还有自己的后台工作时调用（07-subagent.md「子代理自己的后台工作」），带这次运行
   * 到此为止的结果与还在运行的后台任务。前台启动的子代理不调用。
   */
  onParked?: (state: SubagentParkedState) => void;
  /** parked 之后 child runtime 开始新的一轮时调用。 */
  onUnparked?: () => void;
  permissionMode?: AgentProfile["permissionMode"];
  prompt: string;
  profile: AgentProfile;
  registerMessageSink?: (sink: RuntimeTaskMessageSink) => (() => void) | void;
  /**
   * child runtime 开始关闭时调用，在返回执行结果之前同步调用，交出真实清理 promise。runner 把它记在
   * agentId 名下：执行结果和终态不等它，SendMessage 恢复和 port 关闭要等（07-subagent.md「子代理自己的后台工作」）。
   * 清理失败仍由 runtime owner 保留原实例或原凭据。
   * 由 runner 的 runExploreAgent 包装设置，调用方不用传。
   */
  registerCleanup?: (cleanup: Promise<void>) => void;
  reportActivity?: () => void;
  resumeFromStore?: boolean;
  systemPrompt?: string;
  workingDirectory: string;
  workspaceRoot: string;
  traceContext: TraceContext;
}

export interface ExploreSubagentRuntimeResult {
  response: string;
  traceId: TraceContext["traceId"];
  events: SessionEvent[];
}

export interface SubagentParkedState {
  /** 这次运行到此为止的回复与 child 事件，中间通知的报告与用量从这里取。 */
  result: Pick<ExploreSubagentRuntimeResult, "events" | "response">;
  /** child registry 里还在运行的后台任务。 */
  runningBackgroundTasks: readonly RuntimeTaskSnapshot[];
}

export interface ParentTaskNotificationCommand {
  originMeta: BackgroundResultOriginMeta;
  text: string;
  traceContext: TraceContext;
  taskId: string;
}

export type EnqueueParentTaskNotification = (
  notification: ParentTaskNotificationCommand,
) => undefined;

export interface ExploreSubagentPortOptions {
  /** runtime 工厂保留的子实例（含 turn 已结束但仍有辅助工作）由同一 owner 释放。 */
  closeOwnedRuntimes?: () => Promise<void>;
  /** 仅原登记的已排空 child 可重试释放；没有失败凭据时不引入新的异步边界。 */
  retryClosedChildRelease?: (task: RuntimeTaskSnapshot) => Promise<void> | undefined;
  runExploreAgent: (
    request: ExploreSubagentRuntimeRequest,
    options?: SubagentRunOptions,
  ) => Promise<ExploreSubagentRuntimeResult>;
  emitParentEvent: (event: SessionEvent, traceContext: TraceContext) => Promise<void>;
  // background completion 必须同步写入父 runtime command queue；
  // 返回 undefined 可让 TypeScript 拒绝 async enqueue，避免 fake-notified。
  enqueueParentTaskNotification?: EnqueueParentTaskNotification;
  outputRootDir?: string;
  /**
   * child session 最后一次落盘的时间（毫秒），session 不存在时返回 undefined。冷恢复后 SendMessage 找回子代理时
   * 用它判断 child 还在不在、上一次运行是否已被进程退出中断；缺省时只恢复已写下终态的子代理。
   */
  readChildSessionUpdatedAt?: (childSessionId: SessionId) => Promise<number | undefined>;
  /**
   * child 会话当前的 todo 列表（session store 里的唯一一份，Wave 1.2 的完成交接读它）。
   * 没有 todo 模型数据或读库失败时返回 undefined：通知里就不出现 `<todo-progress>` 节。
   */
  readChildSessionTodos?: (childSessionId: SessionId) => Promise<readonly TodoItem[] | undefined>;
  /**
   * 父 transcript 的 Agent part 记下的子代理输出文件（父会话 resume 时建的内存索引）。冷恢复后 SendMessage 只按它
   * 找 metadata.json，不按当前存储配置推算；没有记录（旧 transcript、to 写错）时返回 undefined。
   */
  findTranscriptAgentOutputFile?: (agentId: string) => string | undefined;
  profiles?: readonly AgentProfile[];
  getAgentDefinitions?: GetAgentDefinitions;
  builtInModelSelectionOverrides?: Partial<
    Record<"general-purpose" | "Explore", import("@zcode/shared").ModelSelection>
  >;
  builtInModelInheritParent?: readonly ("general-purpose" | "Explore")[];
  runtimeTaskRegistry?: RuntimeTaskRegistry;
  /** 默认 Runner 关闭时只停止仍属于当前协调者的活跃成员；缺省沿用原任务类型筛选。 */
  isCloseableTask?: (taskId: string, task: RuntimeTaskSnapshot) => boolean;
  createAgentId?: () => string;
  getAllowedTools?: (profile: AgentProfile) => readonly string[];
  inactivityTimeoutMs?: number;
  autoBackgroundMs?: number;
  logger?: Logger;
}

export interface SubagentLifecycle {
  /** 只在报告认领后安装；每次准备写文件时重读原登记，不持有任务副本。 */
  canWriteReport?: () => boolean;
  agentId: string;
  executionId: string;
  childSessionId: SessionId;
  metadataFile: string;
  outputFile: string;
  taskOutputFile: string;
  profile: AgentProfile;
  startedAt: number;
  /** 启动和 parked 元数据在文件队列内也必须属于最初的登记。 */
  canWriteMetadata?: () => boolean;
  registration?: symbol;
  runTraceContext: TraceContext;
  childTraceContext: TraceContext;
}

type AgentProfileResolution =
  | { kind: "matched"; profile: AgentProfile }
  | { availableAgentTypes: readonly string[]; kind: "not_found" }
  | {
      availableAgentTypes: readonly string[];
      kind: "ambiguous";
      matches: readonly string[];
    };

export interface AutoBackgroundTimer {
  cancel(): void;
  promise: Promise<{ kind: "backgrounded" | "ignored" }>;
}

interface SubagentTaskAbortHandle {
  abort(reason?: unknown): void;
  detachParent(): void;
  dispose(): void;
  signal: AbortSignal;
}

export function createSubagentTaskAbortController(
  abortControllers: Map<string, AbortController>,
  agentId: string,
  parentSignal?: AbortSignal,
  decideInputPreemption?: () => InputPreemptionHandling,
): SubagentTaskAbortHandle {
  const controller = new AbortController();
  abortControllers.set(agentId, controller);
  const onParentAbort = (): void => {
    const reason = parentSignal?.reason;
    // 立即发送抢占且判断为 wait：child 已转后台，不随父级取消。
    if (isInputPreemptionAbortReason(reason) && decideInputPreemption?.() === "wait") return;
    controller.abort(reason ?? new Error(`Subagent task aborted: ${agentId}`));
  };
  if (parentSignal?.aborted) {
    onParentAbort();
  } else {
    parentSignal?.addEventListener("abort", onParentAbort, { once: true });
  }

  const detachParent = (): void => {
    parentSignal?.removeEventListener("abort", onParentAbort);
  };
  const dispose = (): void => {
    detachParent();
    if (abortControllers.get(agentId) === controller) {
      abortControllers.delete(agentId);
    }
  };

  return {
    abort: (reason?: unknown) => controller.abort(reason),
    detachParent,
    dispose,
    signal: controller.signal,
  };
}

export function normalizeAutoBackgroundMs(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.trunc(value);
}

export function createAutoBackgroundTimer(
  registry: RuntimeTaskRegistry,
  lifecycle: SubagentLifecycle,
  timeoutMs: number,
  signal?: AbortSignal,
): AutoBackgroundTimer {
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolvePromise!: (value: { kind: "backgrounded" | "ignored" }) => void;

  const complete = (value: { kind: "backgrounded" | "ignored" }): void => {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    resolvePromise(value);
  };
  const onAbort = (): void => {
    complete({ kind: "ignored" });
  };
  const promise = new Promise<{ kind: "backgrounded" | "ignored" }>((resolve) => {
    resolvePromise = resolve;
    if (signal?.aborted) {
      complete({ kind: "ignored" });
      return;
    }

    timer = setTimeout(() => {
      complete({
        kind: isLiveSubagentExecution(registry, lifecycle) && registry.requestBackground(lifecycle.agentId)
          ? "backgrounded" : "ignored",
      });
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

  return {
    cancel: () => complete({ kind: "ignored" }),
    promise,
  };
}

export function resolveAgentProfileForRequest(
  profiles: readonly AgentProfile[],
  request: SubagentRunRequest,
): { profile: AgentProfile; request: SubagentRunRequest } {
  const resolution = resolveAgentProfileByType(profiles, request.agentType);
  if (resolution.kind === "matched") {
    const { profile } = resolution;
    return {
      profile,
      request:
        profile.name === request.agentType
          ? request
          : {
              ...request,
              // 模型可能按大小写/分隔符近似写 subagent_type；后续
              // toolset、事件和 metadata 都依赖 canonical agentType，必须在入口统一收敛。
              agentType: profile.name,
            },
    };
  }

  if (resolution.kind === "ambiguous") {
    throw createCoreError(
      CoreErrorType.ToolExecutionFailed,
      [
        `Agent type '${request.agentType}' is ambiguous`,
        `matches ${resolution.matches.join(", ")}`,
        `Use the exact name: ${resolution.matches.join(" or ")}`,
      ].join(" — "),
      {
        context: {
          code: AgentErrorCode.UNKNOWN_AGENT_TYPE,
          agentType: request.agentType,
          matches: resolution.matches,
          parentToolCallId: request.parentToolCallId,
        },
        recoverable: true,
      },
    );
  }

  throw createCoreError(
    CoreErrorType.ToolExecutionFailed,
    `Agent type '${request.agentType}' not found. Available agents: ${resolution.availableAgentTypes.join(", ")}`,
    {
      context: {
        code: AgentErrorCode.UNKNOWN_AGENT_TYPE,
        agentType: request.agentType,
        availableAgentTypes: resolution.availableAgentTypes,
        parentToolCallId: request.parentToolCallId,
      },
      recoverable: true,
    },
  );
}

function resolveAgentProfileByType(
  profiles: readonly AgentProfile[],
  requestedAgentType: string,
): AgentProfileResolution {
  const exact = profiles.find((candidate) => candidate.name === requestedAgentType);
  if (exact) return { kind: "matched", profile: exact };

  const availableAgentTypes = profiles.map((profile) => profile.name);

  const requestedNormalized = normalizeAgentTypeForMatch(requestedAgentType);
  if (!requestedNormalized) return { availableAgentTypes, kind: "not_found" };

  const normalizedMatches = profiles.filter(
    (candidate) => normalizeAgentTypeForMatch(candidate.name) === requestedNormalized,
  );
  if (normalizedMatches.length === 1) {
    return { kind: "matched", profile: normalizedMatches[0] };
  }
  if (normalizedMatches.length > 1) {
    return {
      availableAgentTypes,
      kind: "ambiguous",
      matches: normalizedMatches.map((profile) => profile.name),
    };
  }

  return { availableAgentTypes, kind: "not_found" };
}

function normalizeAgentTypeForMatch(agentType: string): string | undefined {
  const normalized = agentType
    .trim()
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{White_Space}\p{Pd}_]+/gu, "");
  return normalized.length > 0 ? normalized : undefined;
}

export function toSubagentExecutionRequest(request: SubagentLaunchRequest): SubagentRunRequest {
  const {
    alwaysBackground: _alwaysBackground,
    runInBackground: _runInBackground,
    ...executionRequest
  } = request;
  return executionRequest;
}

export function createSubagentLifecycle(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  profile: AgentProfile,
): SubagentLifecycle {
  const agentId = options.createAgentId?.() ?? `agent_${crypto.randomUUID()}`;
  const childSessionId = createSessionId(`subagent_${agentId}`);
  const startedAt = Date.now();
  const agentOutputDir = join(
    resolveAgentOutputRootDir(options.outputRootDir),
    request.sessionId,
    agentId,
  );
  const metadataFile = join(agentOutputDir, "metadata.json");
  const outputFile = join(agentOutputDir, "output.txt");
  const taskOutputFile = join(agentOutputDir, "task.output");
  const runTraceContext = createChildTraceContext(request.trace, {
    sessionId: request.sessionId,
    turnId: request.turnId,
    attributes: {
      agentId,
      agentType: request.agentType,
      parentToolCallId: request.parentToolCallId,
    },
  });
  const childTraceContext = createChildTraceContext(runTraceContext, {
    sessionId: childSessionId,
    rootSessionId: runTraceContext.rootSessionId ?? request.sessionId,
    turnId: request.turnId,
    attributes: {
      agentId,
      agentType: request.agentType,
      parentSessionId: request.sessionId,
      parentToolCallId: request.parentToolCallId,
    },
  });

  return {
    agentId,
    executionId: crypto.randomUUID(),
    childSessionId,
    metadataFile,
    outputFile,
    taskOutputFile,
    profile,
    startedAt,
    runTraceContext,
    childTraceContext,
  };
}

export function createSubagentLifecycleFromTask(
  options: ExploreSubagentPortOptions,
  request: SubagentRunRequest,
  profile: AgentProfile,
  task: RuntimeTaskSnapshot,
): SubagentLifecycle | undefined {
  if (!task.childSessionId) return undefined;
  const agentId = task.agentId;
  const childSessionId = task.childSessionId;
  const startedAt = Date.now();
  // 写入失败或停止后终态不带报告指针；续接仍优先使用父 transcript 保存的原输出目录。
  const originalOutput = task.outputFile ?? options.findTranscriptAgentOutputFile?.(agentId);
  const agentOutputDir = originalOutput
    ? dirname(originalOutput)
    : join(resolveAgentOutputRootDir(options.outputRootDir), request.sessionId, agentId);
  const metadataFile = join(agentOutputDir, "metadata.json");
  const outputFile = join(agentOutputDir, "output.txt");
  const taskOutputFile = join(agentOutputDir, "task.output");
  const runTraceContext = createChildTraceContext(request.trace, {
    sessionId: request.sessionId,
    turnId: request.turnId,
    attributes: {
      agentId,
      agentType: request.agentType,
      parentToolCallId: request.parentToolCallId,
      resumed: true,
    },
  });
  const childTraceContext = createChildTraceContext(runTraceContext, {
    sessionId: childSessionId,
    rootSessionId: runTraceContext.rootSessionId ?? request.sessionId,
    turnId: request.turnId,
    attributes: {
      agentId,
      agentType: request.agentType,
      parentSessionId: request.sessionId,
      parentToolCallId: request.parentToolCallId,
      resumed: true,
    },
  });

  return {
    agentId,
    executionId: crypto.randomUUID(),
    childSessionId,
    metadataFile,
    outputFile,
    taskOutputFile,
    profile,
    startedAt,
    runTraceContext,
    childTraceContext,
  };
}

export interface SubagentExecutionOptions {
  resumeFromStore?: boolean;
  onSessionReady?: () => Promise<void>;
  onSessionStartFailed?: (error: unknown) => void;
}

/**
 * child 就绪时宣布子代理开始运行（写 SubagentSpawned）。前台启动、后台启动、SendMessage 恢复三个入口共用
 * （07-subagent.md 执行流程第 11 步）：
 * - 写之前读 registry：本次执行已移除、已换执行或已是终态（停止入口先提交 killed）时不写，抛错让 child 收尾。
 * - 写完后再看一次取消信号和 registry：写入期间被取消或停止同样抛错。Spawned 已写出：被停止时终态由停止入口写；
 *   回滚登记时由启动调用方等 Spawned 写成后补写失败事件；Stop 已经提交则只由 Stop 写。
 *   onChildSessionReady 只要 Spawned 写完就调用，在这次检查之前。
 * onSpawnedWrite 在发起写入时同步拿到写入的 promise，启动失败处理排在它之后补写终态。
 * 修复原因（2026-11-19）：后台启动与 SendMessage 恢复原来各写一份、不读 registry。恢复准备期间被停止时，
 * 「开始运行」排在「已停止」之后，界面一直显示运行中，停止无效。
 */
export async function announceSubagentStart(input: {
  lifecycle: SubagentLifecycle;
  onChildSessionReady?: SubagentStartOptions["onChildSessionReady"];
  onSpawnedWrite?: (write: Promise<void>) => void;
  options: ExploreSubagentPortOptions;
  payload: Record<string, unknown>;
  registry: RuntimeTaskRegistry;
  request: SubagentRunRequest;
  signal: AbortSignal;
}): Promise<void> {
  const { lifecycle } = input;
  input.signal.throwIfAborted();
  assertLiveSubagentExecution(input);
  const write = emitSubagentEvent(
    input.options,
    SessionEventType.SubagentSpawned,
    input.request,
    lifecycle.runTraceContext,
    input.payload,
  );
  input.onSpawnedWrite?.(write);
  await write;
  if (input.registry.agentTeamRegistration?.(lifecycle.agentId) !== lifecycle.registration) {
    assertLiveSubagentExecution(input);
  }
  input.onChildSessionReady?.({
    agentId: lifecycle.agentId,
    childSessionId: lifecycle.childSessionId,
    outputFile: lifecycle.outputFile,
  });
  input.signal.throwIfAborted();
  assertLiveSubagentExecution(input);
}

/** 本次执行仍是 registry 里没结束的那一次；否则抛错（已取消时抛取消原因）。 */
function assertLiveSubagentExecution(input: {
  lifecycle: SubagentLifecycle;
  registry: RuntimeTaskRegistry;
  signal: AbortSignal;
}): void {
  if (isLiveSubagentExecution(input.registry, input.lifecycle)) return;
  input.signal.throwIfAborted();
  throw new Error(`${SUBAGENT_STOPPED_BEFORE_READY_MESSAGE}: ${input.lifecycle.agentId}`);
}

/** registry 里这个 agentId 的记录仍属于本次执行，且没有进入终态。 */
export function isLiveSubagentExecution(
  registry: RuntimeTaskRegistry,
  lifecycle: SubagentLifecycle,
): boolean {
  const current = registry.get(lifecycle.agentId);
  return registry.agentTeamRegistration?.(lifecycle.agentId) === lifecycle.registration &&
    current?.executionId === lifecycle.executionId && !isTerminalRuntimeTask(current) &&
    !ownsReportWrite(current);
}

/**
 * 启动准备失败（写启动元数据失败、child 就绪前失败或被拒绝）时按 registry 处理，三个入口共用
 * （07-subagent.md 执行流程第 11 步）：
 * - 记录仍是本次执行、且没被停止：调用 rollback 撤销登记（rolled_back）：新启动移除记录，恢复放回恢复前的终态快照。
 * - 其他情况不碰这条记录，按被停止处理（stopped）：本次执行已被停止入口收口为 killed（终态事件和通知归
 *   stopTask）。记录已换成另一次执行时也一样：SendMessage 在上一次执行的工作全部结束前不恢复，生产上走不到，留作防御。
 * 修复原因（2026-11-19）：后台启动与恢复原来不看 registry 就移除记录或放回旧快照，盖掉停止入口提交的 killed，
 * stopTask 随后读不到自己的执行，不写终态事件。
 * 修复原因（2026-11-20）：写停止产物失败时停止收尾曾提前结束，另一次 SendMessage 能在本次准备结束前登记新的执行；
 * 那时记录已属于另一次执行，这里照旧抛出原错误，SendMessage 以内部错误结束，不返回被停止的结果。
 */
export function settleSubagentSetupFailure(
  registry: RuntimeTaskRegistry,
  lifecycle: SubagentLifecycle,
  rollback: () => void,
): "rolled_back" | "stopped" {
  if (!isLiveSubagentExecution(registry, lifecycle)) return "stopped";
  rollback();
  return "rolled_back";
}

export function createSubagentSessionReadyGate(): {
  promise: Promise<void>;
  reject(error: unknown): void;
  resolve(): void;
} {
  let resolvePromise!: () => void;
  let rejectPromise!: (error: unknown) => void;
  const promise = new Promise<void>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  let settled = false;
  return {
    promise,
    reject: (error) => {
      if (settled) return;
      settled = true;
      rejectPromise(error);
    },
    resolve: () => {
      if (settled) return;
      settled = true;
      resolvePromise();
    },
  };
}

export function createMessageSinkRegistration(
  lifecycle: SubagentLifecycle,
  registry: RuntimeTaskRegistry,
): (sink: RuntimeTaskMessageSink) => () => void {
  return (sink) => {
    // 旧 child 的迟到注册不能覆盖新执行，也不能把已停止的 sink 带回终态。
    if (!isLiveSubagentExecution(registry, lifecycle)) return () => {};
    registry.update(lifecycle.agentId, (task) => ({
      ...task,
      messageSink: sink,
    }));
    let revoked = false;
    return () => {
      if (revoked) return;
      revoked = true;
      if (!isLiveSubagentExecution(registry, lifecycle)) return;
      registry.update(lifecycle.agentId, (task) => {
        if (task.messageSink !== sink) return task;
        const { messageSink: _sink, ...rest } = task;
        return rest;
      });
    };
  };
}

export function registerSubagentTask(
  lifecycle: SubagentLifecycle,
  registry: RuntimeTaskRegistry,
  task: RuntimeTaskSnapshot,
  resumeFrom?: RuntimeTaskSnapshot,
): void {
  // register 同步通知订阅者，返回时同号登记可能已换代。仅接受本次返回的代号，不能重捕。
  const token = registry.register(task, resumeFrom);
  lifecycle.registration = typeof token === "symbol" ? token : undefined;
  lifecycle.canWriteMetadata = () => isLiveSubagentExecution(registry, lifecycle);
}

export function createRuntimeTaskSnapshot(input: {
  isBackgrounded: boolean;
  lifecycle: SubagentLifecycle;
  request: SubagentRunRequest;
  startedAt: Date;
  status: RuntimeTaskSnapshot["status"];
}): RuntimeTaskSnapshot {
  return {
    taskId: input.lifecycle.agentId,
    executionId: input.lifecycle.executionId,
    agentId: input.lifecycle.agentId,
    agentType: input.request.agentType,
    childSessionId: input.lifecycle.childSessionId,
    description: input.request.description,
    isBackgrounded: input.isBackgrounded,
    outputFile: input.lifecycle.outputFile,
    parentToolCallId: input.request.parentToolCallId,
    parentSessionId: input.request.sessionId,
    prompt: input.request.prompt,
    startedAt: input.startedAt,
    status: input.status,
    taskType: "local_agent",
    traceContext: input.lifecycle.runTraceContext,
    type: "local_agent",
    turnId: input.request.turnId,
  };
}

// 收尾权随 registry 的执行快照走，不另建任务表。私有标记不进入协议或 JSON；
// 记录执行身份，不能让换代时复制的旧标记挡住新任务的停止。
const REPORT_WRITER = Symbol("subagent.reportWriter");
export const PARKED_INTERVAL = Symbol("subagent.parkedInterval");
export type RunnerTaskSnapshot = RuntimeTaskSnapshot & { [REPORT_WRITER]?: symbol | string; [PARKED_INTERVAL]?: symbol };

export function ownsReportWrite(task: RunnerTaskSnapshot): boolean {
  // 修复原因（2026-12-28）：展开快照会复制认领标记；删除后同号重登不能继承旧写权并挡住 Stop 和消息。
  // 只有未提供登记凭据的旧 registry 才沿用 executionId。
  return task.executionId !== undefined && task[REPORT_WRITER] === (taskRegistrationToken(task) ?? task.executionId);
}

/** 运行期的输出路径只是预留目录，不是可供父模型读取的报告。 */
export function withoutRunningState(task: RunnerTaskSnapshot): RuntimeTaskSnapshot {
  const {
    messageSink: _messageSink,
    parked: _parked,
    outputFile: _outputFile,
    [REPORT_WRITER]: _writer,
    [PARKED_INTERVAL]: _interval,
    ...snapshot
  } = task;
  return snapshot;
}

/**
 * 修复原因：先发布终态会让 waiter、TaskOutput 和父通知拿到尚未写好的文件；直接把写入
 * 提到认领前，又会和 Stop 同写一份产物。只先在原登记表抢占本次写权，终态留给回读之后。
 */
export function reserveReportWrite(registry: RuntimeTaskRegistry, lifecycle: SubagentLifecycle): boolean {
  // 修复原因（2026-12-27）：等待或前台取消期间即使 executionId 被复用，旧收尾也不能向后继认领写权。
  if (!isLiveSubagentExecution(registry, lifecycle)) return false;
  const registration = lifecycle.registration;
  let reserved = false;
  registry.update(lifecycle.agentId, (current) => {
    if (current.executionId !== lifecycle.executionId || isTerminalRuntimeTask(current) ||
        ownsReportWrite(current)) return current;
    reserved = true;
    return { ...withoutRunningState(current), [REPORT_WRITER]: taskRegistrationToken(current) ?? lifecycle.executionId };
  });
  if (!reserved) return false;
  // update 内订阅者可同步替换登记。认领成功只证明刚才拥有写权，不代表下一次 I/O 仍可写。
  lifecycle.canWriteReport = () => {
    const current = registry.get(lifecycle.agentId);
    return current?.executionId === lifecycle.executionId && ownsReportWrite(current) &&
      !isTerminalRuntimeTask(current) && registry.agentTeamRegistration?.(lifecycle.agentId) === registration;
  };
  return lifecycle.canWriteReport();
}

export const BACKGROUND_AGENT_STOPPED_STATE = {
  backgroundEventStatus: "cancelled",
  message: "Background agent task stopped.",
  notificationStatus: "killed",
  registryStatus: "killed",
  subagentEventStatus: "stopped",
} as const;

const SUBAGENT_STOPPED_BEFORE_READY_MESSAGE = "Subagent stopped before its session was ready";

export async function emitSubagentEvent(
  options: ExploreSubagentPortOptions,
  type: SessionEventType,
  request: SubagentRunRequest,
  traceContext: TraceContext,
  payload: Record<string, unknown>,
): Promise<void> {
  const event = createSessionEvent(type, request.sessionId, payload, {
    turnId: request.turnId,
    traceId: traceContext.traceId,
  });
  await options.emitParentEvent(event, traceContext);
}

export function resolveAllowedTools(
  profile: AgentProfile,
  options: ExploreSubagentPortOptions,
): readonly string[] {
  const profileTools = isBuiltInExploreAgentProfile(profile)
    ? (options.getAllowedTools?.(profile) ?? EXPLORE_AGENT_ALLOWED_TOOLS)
    : profile.tools;
  const baseTools = [...(profileTools ?? [])];
  const disallowed = new Set(profile.disallowedTools ?? []);
  if (profile.skills && profile.skills.length > 0 && !disallowed.has("Skill")) {
    baseTools.push("Skill");
  }
  return filterSubagentChildToolNames(baseTools, profile.disallowedTools);
}

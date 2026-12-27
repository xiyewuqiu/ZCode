import {
  AWAIT_MEMBERS_PROVIDER_DESCRIPTION,
  AWAIT_MEMBERS_TOOL_NAME,
  AwaitMembersInputJsonSchema,
  AwaitMembersInputSchema,
  AwaitMembersResultJsonSchema,
  AwaitMembersResultSchema,
  CoreErrorType,
  createCoreError,
  dropTrailingHighSurrogate,
  type AwaitMembersInput,
  type AwaitMembersMember,
  type AwaitMembersResult,
} from "@zcode/contracts";
import {
  isTerminalRuntimeTask,
  taskRegistrationToken,
  type RuntimeTaskRegistry,
  type RuntimeTaskSnapshot,
} from "../../runtime-task/registry.js";
import { escapeXml } from "../../runtime-task/notification.js";
import type { ToolEntry, ToolExecutionContext, ToolHandler, ToolHandlerFailure } from "../types.js";

const AWAIT_MEMBERS_MAX_MODEL_BYTES = 64_000;
/** 成员摘要的一行上限：够模型认出结果，又不把 await 变成第二个 TaskOutput。 */
const AWAIT_MEMBERS_SUMMARY_MAX_CHARS = 240;
/** 失败原因上限，与结构化 subagent error 同档。 */
const AWAIT_MEMBERS_ERROR_MAX_CHARS = 2_000;
const AWAIT_MEMBERS_EMPTY_MEMBERS_ERROR_CODE = 1;

/**
 * 超时的中断原因只用于结算内部 waiter；超时是结果（partial + timedOut），不是失败，
 * 所以这个 reason 不会出现在工具输出里。复用同一个实例：它从不作为错误抛出。
 */
const AWAIT_MEMBERS_TIMEOUT_ABORT = new Error("await_members timeout");

const awaitMembersHandler: ToolHandler = async (input, context) => {
  throwIfAborted(context.abortSignal);
  const parsed = AwaitMembersInputSchema.parse(input) as AwaitMembersInput;
  const memberIds = uniqueMemberIds(parsed.members);
  if (memberIds.length === 0) {
    return awaitMembersFailure(
      AWAIT_MEMBERS_EMPTY_MEMBERS_ERROR_CODE,
      "members must contain at least one non-empty task ID",
    );
  }
  const registry = requireRuntimeTaskRegistry(context);

  // 一个调用只认开始时的这批执行。undefined 也是确定的结果，不能在交接时借用新登记。
  const batch = new Map<string, RuntimeTaskSnapshot | undefined>();
  // 删除重登即使复用执行号，也不再拥有原报告。仅借用登记表的代号，旧端口仍按执行字段核对。
  const registrations = new Map<string, symbol>();
  const stillRegistered = (id: string) => {
    const original = batch.get(id);
    return original !== undefined && registry.isActiveBranch?.(original) !== false &&
      (!registrations.has(id) || registry.agentTeamRegistration?.(id) === registrations.get(id));
  };
  for (const id of memberIds) {
    const task = registry.get(id);
    const registration = task?.type === "local_agent" && registry.agentTeamRegistration?.(id);
    if (registration) registrations.set(id, registration);
    // 错父会话的登记不属于本批，不能借同名 id 等待或读取其报告。旧端口未声明归属时仍按本 runtime 处理。
    const foreign = task?.type === "local_agent" && task.parentSessionId !== undefined &&
      task.parentSessionId !== context.sessionId;
    batch.set(id, !foreign && task?.taskId === id && registry.isActiveBranch?.(task) !== false ? task : undefined);
  }
  const timedOut = parsed.mode === "wait"
    ? await waitForMembers(registry, batch, parsed.timeoutMs, context.abortSignal, stillRegistered)
    : false;
  throwIfAborted(context.abortSignal);
  const members = Array.from(batch, ([id, task]) => {
    // SendMessage 复用目录；旧交接保留已得正文，不能把可变路径指到另一份执行的文件。
    if (task?.type === "local_agent" && task.outputFile && isTerminalRuntimeTask(task)) {
      const current = registry.get(id);
      if (!current || !stillRegistered(id) || !sameExecution(task, current) || current.outputFile !== task.outputFile ||
          current.status !== task.status || current.restoredFromRunMetadata || !task.outputFile.trim()) {
        return projectMember(id, { ...task, outputFile: undefined });
      }
    }
    return projectMember(id, task);
  });
  throwIfAborted(context.abortSignal);
  const message = buildResultMessage({ members, mode: parsed.mode, timedOut, timeoutMs: parsed.timeoutMs });
  return {
    mode: parsed.mode,
    accepted: parsed.mode === "background",
    timedOut,
    members,
    ...(message === undefined ? {} : { message }),
  };
};

export const awaitMembersToolEntry: ToolEntry = {
  capability: "wait for background members to finish",
  metadata: {
    shouldDefer: true,
    name: AWAIT_MEMBERS_TOOL_NAME,
    searchHint: "wait for background subagents or tasks to finish",
    description: AWAIT_MEMBERS_PROVIDER_DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    maxOutputBytes: AWAIT_MEMBERS_MAX_MODEL_BYTES,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: awaitMembersHandler,
  formatModelContent: formatAwaitMembersModelContent,
  inputSchema: AwaitMembersInputJsonSchema,
  outputSchema: AwaitMembersResultJsonSchema,
  runtimeInputSchema: AwaitMembersInputSchema,
  runtimeOutputSchema: AwaitMembersResultSchema,
  permission: {
    permission: "awaitMembers",
    reason: "await_members waits on background tasks in the current runtime",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["toolName", "input"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: AWAIT_MEMBERS_MAX_MODEL_BYTES,
    maxModelBytes: AWAIT_MEMBERS_MAX_MODEL_BYTES,
    strategy: "truncate",
    preview: {
      maxBytes: AWAIT_MEMBERS_MAX_MODEL_BYTES,
      direction: "head",
    },
  },
  resultArtifactContentType: "text/plain",
  // 等待时长由 timeoutMs 决定（上限 10 分钟），工具级超时会让长预算的等待先被砍断。
  timeout: {
    kind: "none",
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "await_members was cancelled while waiting for its members",
  },
  trace: {
    required: true,
    propagateToAdapters: false,
    recordInput: "summary",
    recordOutput: "summary",
  },
};

function sameExecution(initial: RuntimeTaskSnapshot, next: RuntimeTaskSnapshot | undefined): boolean {
  return next?.taskId === initial.taskId && next.type === initial.type &&
    next.executionId === initial.executionId && next.branchGeneration === initial.branchGeneration &&
    (initial.type !== "local_agent" || (next.agentId === initial.agentId &&
      next.parentSessionId === initial.parentSessionId && next.childSessionId === initial.childSessionId &&
      next.restoredFromRunMetadata === initial.restoredFromRunMetadata)) &&
    (initial.executionId !== undefined || next.startedAt.getTime() === initial.startedAt.getTime());
}

/** 只等待运行项；同批共用一个截止时间、一个取消源，不对 registry 或父队列做任何写入。 */
async function waitForMembers(
  registry: RuntimeTaskRegistry,
  batch: Map<string, RuntimeTaskSnapshot | undefined>,
  timeoutMs: number,
  callerSignal: AbortSignal,
  stillRegistered: (id: string) => boolean,
): Promise<boolean> {
  const pending: RuntimeTaskSnapshot[] = [];
  for (const task of batch.values()) {
    if (task && !isTerminalRuntimeTask(task)) pending.push(task);
  }
  if (pending.length === 0) return false;
  throwIfAborted(callerSignal);
  const controller = new AbortController();
  const onCallerAbort = () => controller.abort(callerSignal.reason);
  callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  const timer = setTimeout(() => controller.abort(AWAIT_MEMBERS_TIMEOUT_ABORT), timeoutMs);
  try {
    // 取消不能依赖每个适配器都及时 reject。先装整批出口，再注册 waiter；正常结束也由
    // finally 的 abort 释放这个一次性监听。迟到的端口回调不得改写已经交接的这批快照。
    const interrupted = new Promise<void>((resolve) => {
      controller.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    const settled = Promise.all(pending.map(async (initial) => {
      if (controller.signal.aborted) return;
      const id = initial.taskId;
      // 前一项的 waitForTerminal 可以同步换代后项。等到 resolve 再核对会让整批空等新执行。
      const current = registry.get(id);
      if (controller.signal.aborted) return;
      if (!current || !stillRegistered(id) || !sameExecution(initial, current)) {
        batch.set(id, undefined);
        return;
      }
      const result = isTerminalRuntimeTask(current)
        ? current
        : await registry.waitForTerminal(id, { signal: controller.signal, activeBranchOnly: true });
      if (controller.signal.aborted) return;
      // 修复原因（2026-12-27）：先结算后移除要保留原摘要；同号重登的回执则连摘要也不能接收。
      const token = taskRegistrationToken(result);
      const original = taskRegistrationToken(initial);
      const matched = token === undefined ? stillRegistered(id) : token === original;
      const receipt = matched && sameExecution(initial, result) ? result : undefined;
      if (receipt && !isTerminalRuntimeTask(receipt)) {
        throw new Error("await_members received a non-terminal task from waitForTerminal");
      }
      batch.set(id, receipt);
    }));
    await Promise.race([settled, interrupted]);
    throwIfAborted(callerSignal);
    if (controller.signal.reason !== AWAIT_MEMBERS_TIMEOUT_ABORT) return false;
    // 只刷新未交接的项。移除、换代、已得终态均不再借用当前登记。
    for (const initial of pending) {
      if (batch.get(initial.taskId) !== initial) continue;
      const current = registry.get(initial.taskId);
      batch.set(initial.taskId, stillRegistered(initial.taskId) && sameExecution(initial, current) ? current : undefined);
    }
    return true;
  } catch (error) {
    throwIfAborted(callerSignal);
    throw error;
  } finally {
    clearTimeout(timer);
    callerSignal.removeEventListener("abort", onCallerAbort);
    controller.abort();
  }
}

function projectMember(
  memberId: string,
  task: RuntimeTaskSnapshot | undefined,
): AwaitMembersMember {
  if (!task) return { member: memberId, status: "unknown" };
  const terminal = isTerminalRuntimeTask(task);
  const summary = terminal ? summarizeMemberResult(task) : undefined;
  const canReadOutput = task.type !== "local_agent" ||
    (!task.restoredFromRunMetadata && (task.status === "completed" || task.status === "failed"));
  return {
    member: memberId,
    status: task.status,
    ...(task.description ? { title: task.description } : {}),
    ...(summary === undefined ? {} : { summary }),
    ...(canReadOutput && task.outputFile ? { outputFile: task.outputFile } : {}),
    ...(task.error ? { error: boundText(task.error, AWAIT_MEMBERS_ERROR_MAX_CHARS) } : {}),
    // parked 只在非终态有意义：它说明「running 是在等自己的后台工作」，不是卡住。
    ...(!terminal && task.parked === true ? { parked: true } : {}),
  };
}

/**
 * 成员摘要：本地 agent 的完成报告或 workflow run 的 resultText 压成一行。
 * 失败原因走 `error` 字段，不在这里重复。
 */
function summarizeMemberResult(task: RuntimeTaskSnapshot): string | undefined {
  const raw =
    task.output?.status === "completed"
      ? task.output.content.map((block) => block.text).join("\n")
      : task.resultText;
  if (!raw) return undefined;
  const singleLine = raw.replace(/\s+/gu, " ").trim();
  if (!singleLine) return undefined;
  return singleLine.length <= AWAIT_MEMBERS_SUMMARY_MAX_CHARS
    ? singleLine
    : `${dropTrailingHighSurrogate(singleLine.slice(0, AWAIT_MEMBERS_SUMMARY_MAX_CHARS - 1))}…`;
}

function boundText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${dropTrailingHighSurrogate(value.slice(0, maxChars - 1))}…`;
}

/**
 * 可操作提示。未知 id 与超时都在这里说清「下一步做什么」：模型不需要猜，也不该开始轮询。
 */
function buildResultMessage(input: {
  members: readonly AwaitMembersMember[];
  mode: AwaitMembersResult["mode"];
  timedOut: boolean;
  timeoutMs: number;
}): string | undefined {
  const sentences: string[] = [];
  const unknownIds = input.members
    .filter((member) => member.status === "unknown")
    .map((member) => member.member);
  if (unknownIds.length > 0) {
    sentences.push(
      `No matching execution was available in this runtime for ID(s) ${unknownIds.join(", ")}; nothing was created or guessed. Use the full task ID from the Agent result (backgroundTaskId/agentId) or from the background Bash result and call again.`,
    );
  }
  if (input.timedOut) {
    const stillRunning = input.members
      .filter((member) => member.status === "running")
      .map((member) => member.member);
    sentences.push(
      stillRunning.length > 0
        ? `The ${input.timeoutMs} ms budget expired while ${stillRunning.join(", ")} ${stillRunning.length === 1 ? "is" : "are"} still running. The task-notification still arrives when ${stillRunning.length === 1 ? "it" : "they"} finish; do not poll — end the turn if you have nothing else to do.`
        : `The ${input.timeoutMs} ms budget expired before every member reached a terminal state.`,
    );
  }
  return sentences.length > 0 ? sentences.join(" ") : undefined;
}

/** 模型面文本：稳定的 XML 块，成员按调用顺序排列。 */
export function formatAwaitMembersModelContent(output: unknown): string {
  const parsed = AwaitMembersResultSchema.parse(output);
  const full = renderAwaitMembersModelContent(parsed);
  if (Buffer.byteLength(full, "utf8") <= AWAIT_MEMBERS_MAX_MODEL_BYTES) return full;

  // XML 转义后一个字符最多展开为多个字节，固定的「每项 400 字」仍会切掉批尾。
  // 路径只整条保留或移除；先让出标题和路径，再按实际编码长度等比例收窄摘要、原因。
  const message = "Result was compacted to preserve every member ID and status; narrow the member batch to retrieve details.";
  const preview = (limit: number, includePaths: boolean) => renderAwaitMembersModelContent({
    ...parsed,
    members: parsed.members.map(({ title, outputFile, error, summary, ...identity }) => ({
      ...identity,
      ...(includePaths && outputFile ? { outputFile } : {}),
      ...(includePaths && title ? { title: boundText(title, AWAIT_MEMBERS_SUMMARY_MAX_CHARS) } : {}),
      ...(limit && summary ? { summary: boundText(summary, Math.min(limit, AWAIT_MEMBERS_SUMMARY_MAX_CHARS)) } : {}),
      ...(limit && error ? { error: boundText(error, limit) } : {}),
    })),
    message,
  });
  const withPaths = preview(AWAIT_MEMBERS_SUMMARY_MAX_CHARS, true);
  if (Buffer.byteLength(withPaths) <= AWAIT_MEMBERS_MAX_MODEL_BYTES) return withPaths;
  for (let limit = AWAIT_MEMBERS_ERROR_MAX_CHARS; limit > 0; limit = Math.floor(limit / 2)) {
    const compact = preview(limit, false);
    if (Buffer.byteLength(compact) <= AWAIT_MEMBERS_MAX_MODEL_BYTES) return compact;
  }
  // 即使只有身份也超限时交还执行器处理，不伪造 id、不分拆或静默丢弃成员。
  return preview(0, false);
}

function renderAwaitMembersModelContent(
  parsed: AwaitMembersResult,
): string {
  const lines = [
    `<await_members mode="${parsed.mode}" accepted="${parsed.accepted}" timed_out="${parsed.timedOut}">`,
  ];
  for (const member of parsed.members) {
    const attributes = [`id="${escapeXml(member.member)}"`, `status="${escapeXml(member.status)}"`];
    if (member.title) attributes.push(`title="${escapeXml(member.title)}"`);
    if (member.parked === true) attributes.push(`parked="true"`);
    if (member.outputFile) attributes.push(`output_file="${escapeXml(member.outputFile)}"`);
    const children: string[] = [];
    if (member.summary) children.push(`<summary>${escapeXml(member.summary)}</summary>`);
    if (member.error) children.push(`<error>${escapeXml(member.error)}</error>`);
    lines.push(
      children.length === 0
        ? `<member ${attributes.join(" ")}/>`
        : [`<member ${attributes.join(" ")}>`, ...children, "</member>"].join("\n"),
    );
  }
  if (parsed.message) lines.push(`<message>${escapeXml(parsed.message)}</message>`);
  lines.push("</await_members>");
  return lines.join("\n");
}

/** 去重并保序：trim 后的 id 才对得上 registry 的键；全空的结果由调用方报可恢复失败。 */
function uniqueMemberIds(members: readonly string[]): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const raw of members) {
    const memberId = raw.trim();
    if (!memberId || seen.has(memberId)) continue;
    seen.add(memberId);
    unique.push(memberId);
  }
  return unique;
}

function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  throw new DOMException("await_members wait aborted", "AbortError");
}

function awaitMembersFailure(errorCode: number, message: string): ToolHandlerFailure {
  return { result: false, errorCode, message };
}

function requireRuntimeTaskRegistry(context: ToolExecutionContext): RuntimeTaskRegistry {
  const registry = context.runtimeTaskRegistry;
  if (registry) return registry;

  throw createCoreError(
    CoreErrorType.ConfigurationError,
    "Runtime task registry is not configured for await_members",
    {
      context: {
        toolCallId: context.toolCallId,
        toolName: AWAIT_MEMBERS_TOOL_NAME,
      },
      recoverable: false,
    },
  );
}

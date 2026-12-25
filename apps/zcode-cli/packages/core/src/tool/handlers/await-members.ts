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
  const parsed = AwaitMembersInputSchema.parse(input) as AwaitMembersInput;
  const memberIds = uniqueMemberIds(parsed.members);
  if (memberIds.length === 0) {
    return awaitMembersFailure(
      AWAIT_MEMBERS_EMPTY_MEMBERS_ERROR_CODE,
      "members must contain at least one non-empty task ID",
    );
  }
  const registry = requireRuntimeTaskRegistry(context);

  if (parsed.mode === "background") {
    // background 不做任何等待：成员是否还在跑不影响结果，后续完成走既有 task-notification 通道。
    return projectResult({
      accepted: true,
      memberIds,
      mode: "background",
      registry,
      settled: new Map(),
      timedOut: false,
      timeoutMs: parsed.timeoutMs,
    });
  }

  const settled = new Map<string, RuntimeTaskSnapshot>();
  const timedOut = await waitForMembers(
    registry,
    memberIds,
    parsed.timeoutMs,
    context.abortSignal,
    settled,
  );
  return projectResult({
    accepted: false,
    memberIds,
    mode: "wait",
    registry,
    settled,
    timedOut,
    timeoutMs: parsed.timeoutMs,
  });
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

/**
 * 事件驱动的等待：全部终态成员直接投影；其余每个成员一个 `waitForTerminal`，共享一个内部
 * `AbortController`。超时与调用方取消都只 abort 这一个 controller —— registry 的 waiter 在
 * abort 时同步摘除自己，因此三条出口（完成 / 超时 / 取消）都不留 listener。
 *
 * 返回 `timedOut`；成员快照按结算结果放进 `settled`，供调用方在 registry 被 remove 之后
 * 仍能报出它观察到的终态。
 */
async function waitForMembers(
  registry: RuntimeTaskRegistry,
  memberIds: readonly string[],
  timeoutMs: number,
  callerSignal: AbortSignal,
  settled: Map<string, RuntimeTaskSnapshot>,
): Promise<boolean> {
  const pending: string[] = [];
  for (const memberId of memberIds) {
    const task = registry.get(memberId);
    // 未知 id 不等待：它不会自己变成已知（工具不新建任务）。
    if (!task) continue;
    if (isTerminalRuntimeTask(task)) {
      settled.set(memberId, task);
      continue;
    }
    pending.push(memberId);
  }
  if (pending.length === 0) return false;
  throwIfAborted(callerSignal);

  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onCallerAbort = () => controller.abort(callerSignal.reason);
  // 调用方已经取消时 addEventListener 不会再触发（abort 只派发一次），必须直接转发一次。
  if (callerSignal.aborted) onCallerAbort();
  else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  timer = setTimeout(() => {
    timedOut = true;
    controller.abort(AWAIT_MEMBERS_TIMEOUT_ABORT);
  }, timeoutMs);

  try {
    await Promise.all(
      pending.map(async (memberId) => {
        try {
          const task = await registry.waitForTerminal(memberId, { signal: controller.signal });
          // remove(id) 会以 undefined 结算：那时成员已经不在 registry，投影按 unknown 处理。
          if (task) settled.set(memberId, task);
        } catch {
          // 超时 / 调用方取消：这里吞掉即可，出口统一在下面的 finally 与取消检查。
        }
      }),
    );
  } finally {
    clearTimeout(timer);
    callerSignal.removeEventListener("abort", onCallerAbort);
    // 正常完成时 controller 还没 abort；残余 waiter（理论上没有）与它们挂在 signal 上的
    // listener 必须在这里清掉，否则会一直挂到成员终态。
    if (!controller.signal.aborted) controller.abort(AWAIT_MEMBERS_TIMEOUT_ABORT);
  }

  // 取消不是超时：必须让 executor 当成取消处理，而不是返回一份看似成功的 partial。
  throwIfAborted(callerSignal);
  return timedOut;
}

function projectResult(input: {
  accepted: boolean;
  memberIds: readonly string[];
  mode: AwaitMembersResult["mode"];
  registry: RuntimeTaskRegistry;
  settled: ReadonlyMap<string, RuntimeTaskSnapshot>;
  timedOut: boolean;
  timeoutMs: number;
}): AwaitMembersResult {
  const members = input.memberIds.map((memberId) =>
    projectMember(memberId, input.settled.get(memberId) ?? input.registry.get(memberId)),
  );
  const message = buildResultMessage({
    members,
    mode: input.mode,
    timedOut: input.timedOut,
    timeoutMs: input.timeoutMs,
  });
  return {
    mode: input.mode,
    accepted: input.accepted,
    timedOut: input.timedOut,
    members,
    ...(message === undefined ? {} : { message }),
  };
}

function projectMember(
  memberId: string,
  task: RuntimeTaskSnapshot | undefined,
): AwaitMembersMember {
  if (!task) return { member: memberId, status: "unknown" };
  const terminal = isTerminalRuntimeTask(task);
  const summary = terminal ? summarizeMemberResult(task) : undefined;
  return {
    member: memberId,
    status: task.status,
    ...(task.description ? { title: task.description } : {}),
    ...(summary === undefined ? {} : { summary }),
    ...(task.outputFile ? { outputFile: task.outputFile } : {}),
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
      `No task in this runtime has the ID(s) ${unknownIds.join(", ")}; nothing was created or guessed. Use the full task ID from the Agent result (backgroundTaskId/agentId) or from the background Bash result and call again.`,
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

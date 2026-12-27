import { isSubagentDispatchToolName } from "../../../tool/compat.js";
import {
  activeSessionMessages,
  MessageHistoryImpl,
  SessionEventType,
  traceContextToLogContext,
} from "../../deps.js";
import type {
  EnvInfo,
  MessageWithParts,
  SessionEvent,
  SessionInfo,
  SessionTitleSource,
  TraceContext,
  TurnId,
} from "../../deps.js";
import { getLatestActiveSessionMessageId, isHiddenReminderMessage } from "../../helpers/conversation.js";
import { resetProjectMemoryRecall } from "../../helpers/project-memory-recall.js";
import { createTotalTokensBudgetState } from "../../helpers/total-tokens-budget.js";
import type { AgentRuntimeInternal } from "../../internal.js";

// 同步取一次分支快照，读取状态、对账、模型历史和时间线使用同一组截断条件。
export function initializeResumeTranscript(
  this: AgentRuntimeInternal,
  session: SessionInfo,
  messages: MessageWithParts[],
  traceContext: TraceContext,
) {
  this.transcriptAgentOutputFiles = transcriptAgentOutputFiles(messages);
  const rewindTargetMessageId = session.revert?.targetMessageID;
  const rewindCreatedMessageId = session.revert?.createdMessageID;
  const rewindKeptMessageIds = session.revert?.keptMessageIDs;
  const branchCutAfterMessageId = session.revert?.branchCutAfterMessageID;
  this.branchGeneration = session.revert?.branchGeneration ?? 0;
  this.runtimeTaskRegistry.setActiveBranchGeneration?.(this.branchGeneration);
  if (messages.length === 0) {
    this.logger?.warn("Session resume loaded zero persisted messages", {
      ...traceContextToLogContext(traceContext),
      directory: session.directory,
      event: "session.resume.persisted_messages_zero",
      module: "core.runtime",
      rewindCreatedMessageId,
      rewindKeptMessageCount: rewindKeptMessageIds?.length ?? 0,
      rewindTargetMessageId,
      sessionId: this.sessionId,
    });
  }
  const persistedEnvInfo = extractPersistedEnvInfo(messages);
  if (persistedEnvInfo) {
    this.config.envInfo = persistedEnvInfo;
  }
  // shell 不从会话恢复：resume 入口已按当前设置初始化 selection，变化由环境公告告诉模型。

  this.workingDirectory = session.directory;
  this.config.taskType = session.taskType;
  if (this.config.memory) {
    // Memory root 必须使用会话落盘时的 workspace identity，不能沿用进程启动 workspace。
    this.config.memory.workspaceIdentity = session.workspaceID
      ? String(session.workspaceID)
      : undefined;
  }
  resetProjectMemoryRecall(this);
  this.messageHistory = new MessageHistoryImpl(() => this.now().getTime());
  this.contextBuilder = null;
  this.contextInitialized = false;
  // 修复原因：bootstrap 复用同一个 runtime 再次恢复时，原因还停在上一次 compaction；
  // 恢复后启动时重读的文件变化被写成"compaction 之后重读"。恢复等同新会话启动，回到 session_start。
  this.instructionRefreshReason = undefined;
  // token 预算计数器只在内存：恢复等同新会话启动，从零开始，下一条真实用户消息重新起算。
  this.totalTokensBudget = createTotalTokensBudgetState();
  return { branchCutAfterMessageId, rewindCreatedMessageId, rewindKeptMessageIds, rewindTargetMessageId };
}

export function restoreTranscriptAnchors(
  this: AgentRuntimeInternal,
  messages: MessageWithParts[],
  branch: ReturnType<typeof initializeResumeTranscript>,
): MessageWithParts[] {
  const activeMessages = activeSessionMessages(messages, branch);
  // compact preserved segment 会把 compact 前消息插回 provider 上下文，
  // 但它不是 compact 后时间线的 latest anchor，不能用于后续 compact parentID。
  const timelineActiveMessages = activeSessionMessages(messages, {
    ...branch,
    includeCompactPreservedSegment: false,
  });
  const latestAssistant = [...timelineActiveMessages]
    .reverse()
    .find((message) => message.info.role === "assistant");
  this.latestConversationMessageId = getLatestActiveSessionMessageId(timelineActiveMessages);
  this.latestAssistantMessageId = latestAssistant?.info.id;
  this.latestAssistantTurnId = latestAssistant?.info.anchor?.turnId as TurnId | undefined;
  this.lastAssistantCompletedAtMs =
    latestAssistant && "completed" in latestAssistant.info.time
      ? latestAssistant.info.time.completed
      : undefined;
  return activeMessages;
}

/**
 * fork 子会话在 fork 提示之后还没有输入时，SessionStart 用 fork，之后用 resume。
 * 由历史推出，不另存状态。
 */
export function sessionStartSourceForResume(
  activeMessages: readonly MessageWithParts[],
): "resume" | "fork" {
  const forkNoticeIndex = activeMessages.findLastIndex(
    (message) => message.info.role === "user" && message.info.source === "fork",
  );
  if (forkNoticeIndex < 0) return "resume";
  const hasInputAfterFork = activeMessages
    .slice(forkNoticeIndex + 1)
    .some(
      (message) =>
        message.info.role === "user" && !message.info.summary && !isHiddenReminderMessage(message),
    );
  return hasInputAfterFork ? "resume" : "fork";
}

export async function syncPersistedSessionTitleForResume(
  this: AgentRuntimeInternal,
  input: {
    restoredEvents: SessionEvent[];
    session: SessionInfo;
    traceContext: TraceContext;
  },
): Promise<void> {
  const title = input.session.title.trim();
  if (!title) return;
  const source = input.session.titleSource ?? "generated";
  if (hasRestoredTitleEvent(input.restoredEvents, title, source)) return;

  // fork child 创建时 title 已写进 sessionStore，但复制历史不会复制父会话的
  // SessionTitleUpdated 事件。v4 live 投影只消费事件流，缺这条事件就会把列表标题降级成"新任务"。
  await this.appendEvent(
    this.createEvent(
      SessionEventType.SessionTitleUpdated,
      {
        previousTitle: "",
        source,
        title,
      },
      input.traceContext,
    ),
    input.traceContext,
  );
}

function hasRestoredTitleEvent(
  events: readonly SessionEvent[],
  title: string,
  source: SessionTitleSource,
): boolean {
  return events.some((event) => {
    if (event.type !== SessionEventType.SessionTitleUpdated) return false;
    const payload = event.payload as { source?: unknown; title?: unknown };
    return payload.title === title && payload.source === source;
  });
}

/**
 * 父 transcript 的 Agent part 记下的 agentId → 输出文件，冷恢复后 SendMessage 按它找子代理（只在内存里，不多一次 IO）。
 * 用全部消息而不是 active 分支：compact 之前、rewind 掉的 agent 也收进来，与进程内 registry 不按分支过滤一致。
 */
function transcriptAgentOutputFiles(messages: readonly MessageWithParts[]): Map<string, string> {
  const outputFiles = new Map<string, string>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== "tool" || !isSubagentDispatchToolName(part.tool)) continue;
      const { agentId, outputFile } = (part.metadata ?? {}) as Record<string, unknown>;
      if (typeof agentId === "string" && typeof outputFile === "string") {
        outputFiles.set(agentId, outputFile);
      }
    }
  }
  return outputFiles;
}

function extractPersistedEnvInfo(messages: MessageWithParts[]): EnvInfo | undefined {
  for (const message of messages) {
    if (message.info.role !== "user") {
      continue;
    }

    const envInfo = message.info.contextSnapshot?.envInfo;
    if (envInfo) {
      return envInfo;
    }
  }

  return undefined;
}

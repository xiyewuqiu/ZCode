import { runtimeInputMetadata } from "../../../agent/runtime-input-presentation.js";
import { buildReferencedSessionContextReminderBody } from "../../../session-context/references.js";
import { HookEventName } from "../../deps.js";
import type { HookRunResult, MessageId, MessagePart } from "../../deps.js";
import { resolveTurnAttachments } from "../../helpers/attachments.js";
import { buildRuntimeUserEntriesFromTurn, buildUserContentFromTurn } from "../../helpers/conversation.js";
import { withConversationQuotes } from "../../helpers/conversation-quotes.js";
import { logResolvedTurnAttachments } from "../../helpers/media-observability.js";
import { runtimeMetadataForSyntheticUserMessageSource } from "../../helpers/runtime-reminders.js";
import type { AgentRuntimeInternal } from "../../internal.js";
import type { ExecuteTurnOptions } from "../../types.js";
import { buildLifecycleHookContextEntry } from "../hooks.js";
import { refreshWorkspaceTrustAdmission } from "../mcp.js";
import type { TurnAdmission } from "./admission.js";

export async function persistTurnPrompt(
  this: AgentRuntimeInternal,
  admission: TurnAdmission,
  userMessageId: MessageId,
  userPromptHookResult: HookRunResult,
  turnAbortSignal: AbortSignal,
): Promise<ReturnType<typeof buildLifecycleHookContextEntry>> {
  const { attachments, displayInput, input, options, turnId, turnTraceContext } = admission;
  // UserPromptSubmit 的上下文交给本轮第一次输入附件收集，排在 prompt 之后、输入附件批次末尾；
  // rewind / retry 切到这条 prompt 时一起删除，不会重复。
  const userPromptHookContext = buildLifecycleHookContextEntry(
    HookEventName.UserPromptSubmit,
    userPromptHookResult.additionalContexts,
  );
  injectReferencedSessionContextReminderIntoMessageHistory.call(this, input, options);
  // 话题原文由标准文本附件按需读取，可信来源归档不能再次生成隐藏上下文。
  const resolvedAttachments = await resolveTurnAttachments(attachments, {
    abortSignal: turnAbortSignal,
    artifactStore: this.artifactStore,
    fileSystemPort: this.fileSystemPort,
    imageProcessorPort: this.imageProcessorPort,
    logger: this.logger,
    pdfDocumentPort: this.pdfDocumentPort,
    sessionId: this.sessionId,
    traceContext: turnTraceContext,
    turnId,
    workingDirectory: this.workingDirectory,
  });
  logResolvedTurnAttachments(this.logger, turnTraceContext, resolvedAttachments);
  const sharedContextRefs = options?.sharedContextRefs ?? options?.intent?.sharedContextRefs;
  if (sharedContextRefs && sharedContextRefs.length > 0) {
    const [reference] = sharedContextRefs;
    if (!reference || reference.kind !== "shared_context_import") {
      throw new Error("invalid shared context reference");
    }
    if (!this.sessionStore) throw new Error("shared context import storage is unavailable");
    const alreadyHydrated = this.messageHistory
      .borrowReadOnlyRuntimeEntries()
      .some(
        (entry) => entry.kind !== "attachment" && entry.metadata?.source === "shared_context",
      );
    if (!alreadyHydrated) {
      const importedMessages = await this.sessionStore.messages({
        sessionID: this.sessionId,
      });
      const contextMessage = importedMessages.find(
        (message) =>
          message.info.role === "user" &&
          message.info.source === "shared_context" &&
          message.info.metadata &&
          typeof message.info.metadata === "object" &&
          (message.info.metadata as Record<string, unknown>).contextId ===
            reference.context_id,
      );
      const contextText = contextMessage?.parts
        .filter(
          (part): part is Extract<MessagePart, { type: "text" }> => part.type === "text",
        )
        .map((part) => part.text)
        .join("\n")
        .trim();
      if (!contextText) throw new Error("shared context content is unavailable");
      this.messageHistory.addUser(
        contextText,
        runtimeMetadataForSyntheticUserMessageSource("shared_context"),
      );
    }
  }
  await this.persistPendingModelChangeTimeline(turnTraceContext);
  if (options?.skipInputRecord !== true && options?.inputVisibility === "model-only") {
    const inputSource = options.inputSource ?? "goal-continuation";
    const userContent = buildUserContentFromTurn(input, resolvedAttachments);
    this.messageHistory.addUser(
      userContent,
      runtimeInputMetadata(options.inputPresentation) ??
        runtimeMetadataForSyntheticUserMessageSource(inputSource),
    );
    // /goal 自动续跑是 runtime 注入给模型的内部 user-role 输入，
    // 不是用户在聊天里新发的一条消息。持久化时保留 raw 输入供恢复/排查使用，
    // 但用 model-only 语义阻止 UI-facing snapshot 把它渲染成用户气泡。
    await this.persistSyntheticUserNoticeForSession({
      messageID: userMessageId,
      metadata: {
        ...(options.targetId ? { targetId: options.targetId } : {}),
        ...(options.inputPresentation
          ? { inputPresentation: options.inputPresentation }
          : {}),
        visibility: "model-only",
      },
      sessionId: this.sessionId,
      source: inputSource,
      text: input,
      traceContext: turnTraceContext,
      visibility: "model-only",
    });
  } else if (options?.skipInputRecord !== true) {
    this.messageHistory.addEntries(
      buildRuntimeUserEntriesFromTurn(
        withConversationQuotes(
          input,
          options?.intent?.conversationQuotes,
          options?.intent?.botGroupSource,
        ),
        resolvedAttachments,
        {
          browserAmbientContext: options?.browserAmbientContext,
          genUiContext: options?.intent?.genUiContext,
          // 设计模式能力信号只认 Host 在 v4 命令里可信注入的 intent.inputOrigin，不用 trace 属性兜底：
          // 旧版 session/send（Bot 带附件时的回退路径）没有 intent.inputOrigin，也没有 Bot clientId，
          // 将来即使有人往 trace 里写 telemetry.inputOrigin，也不会对 IM 用户声明设计模式。
          ...(options?.intent?.inputOrigin
            ? { inputOrigin: options.intent.inputOrigin }
            : {}),
          ...(options?.intent?.clientId ? { inputClientId: options.intent.clientId } : {}),
        },
      ).map((entry) => {
        const metadata = runtimeInputMetadata(options?.inputPresentation);
        // 合并而不是替换：输入 entry 上还挂着页面状态（genUiState）。
        // 修复原因：整体替换会删掉它，抢占运行中轮次的立即发送在热态请求里丢失页面状态，
        // 冷恢复按合并恢复又带上，前后请求不一致。写法与冷恢复相同。
        return entry.kind !== "attachment" && metadata
          ? { ...entry, metadata: { ...entry.metadata, ...metadata } }
          : entry;
      }),
    );
    // /init 和自定义 slash command 会把模型输入展开成较长的内部
    // prompt。模型可见的历史必须使用展开后的 input，但 UI 展示、会话标题和
    // 恢复快照只能展示用户真实提交的原始 query。
    await this.persistUserPrompt(
      userMessageId,
      displayInput,
      resolvedAttachments,
      turnTraceContext,
      {
        intent: options?.intent,
        inputPresentation: options?.inputPresentation,
        sessionInputId: options?.intent?.queueItemId,
        sourceCommandId: options?.inputId,
        ...(options?.epilogueStart === undefined
          ? {}
          : { epilogueStart: options.epilogueStart }),
      },
    );
    // 提示读取跟随真实新输入，不随模型续步重复；首输入复用 MCP 初始化的读取。
    if (
      this.mcpTrustAdmissionRead &&
      (options?.inputSource === undefined || options.inputSource === "workflow_launch") &&
      runtimeInputMetadata(options?.inputPresentation)?.source !== "legacy_synthetic"
    ) {
      await refreshWorkspaceTrustAdmission(this, turnTraceContext);
    }
  }
  return userPromptHookContext;
}

function injectReferencedSessionContextReminderIntoMessageHistory(
  this: AgentRuntimeInternal,
  input: string,
  options?: ExecuteTurnOptions,
): void {
  if (options?.inputVisibility === "model-only") return;
  // ReadSession 只在可信绑定了会话工具的根会话注册；子代理等运行时没有它，不提示不存在的工具。
  if (!this.sessionControlKind) return;
  const reminderBody = buildReferencedSessionContextReminderBody(input);
  if (!reminderBody) return;
  this.messageHistory.addAttachment("referenced_session_context", reminderBody);
}

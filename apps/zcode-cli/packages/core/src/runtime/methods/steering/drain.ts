import { PLUGIN_DISCOVERY_INPUT, parseRuntimeInputPresentation } from "@zcode/contracts";
import {
  unpublishedPermissionGrants,
  recoverPendingPermissionGrant,
} from "../../permission-grant-recovery.js";
import { runtimeInputMetadata } from "../../../agent/runtime-input-presentation.js";
import { refreshWorkspaceTrustAdmission } from "../mcp.js";
import { withConversationQuotes } from "../../helpers/conversation-quotes.js";
import { createMessageId, SessionEventType, traceContextToLogContext } from "../../deps.js";
import type { MessageId, PendingTurnInput, QueryId, SessionEvent, TraceContext } from "../../deps.js";
import { resolveTurnAttachments } from "../../helpers/attachments.js";
import { buildUserContentFromTurn } from "../../helpers/conversation.js";
import { isInlineGuide, isUserSteer, measureUtf8Bytes, previewInput } from "../../helpers/steering.js";
import type { ActiveTurnSteeringState, DrainedPendingInputDiagnostics } from "../../types.js";
import {
  attachGenUiContext,
  createRuntimeUserEntry,
  realUserRuntimeMetadata,
  type RuntimeMessageEntry,
} from "../../../agent/message-history.js";
import type { AgentRuntimeInternal } from "../../internal.js";

function withQueryId(traceContext: TraceContext, queryId: QueryId | undefined): TraceContext {
  return queryId ? { ...traceContext, queryId } : traceContext;
}

export async function drainPendingInput(
  this: AgentRuntimeInternal,
  options: {
    abortSignal: AbortSignal;
    activeTurn: ActiveTurnSteeringState;
    events: SessionEvent[];
    traceContext: TraceContext;
  },
): Promise<DrainedPendingInputDiagnostics | undefined> {
  if (this.permissionFullAccessPending || this.activeTurn !== options.activeTurn) return undefined;
  if (unpublishedPermissionGrants.has(this)) await recoverPendingPermissionGrant(this);
  if (this.permissionFullAccessPending || this.activeTurn !== options.activeTurn) return undefined;
  // Guide 出队先移除内存、后落事件；完整消费期间不能从旧投影捕获授权目标。
  this.pendingInputDrains = (this.pendingInputDrains ?? 0) + 1;
  try {
    return await drainPendingInputUnlocked.call(this, options);
  } finally {
    this.pendingInputDrains -= 1;
  }
}

async function drainPendingInputUnlocked(
  this: AgentRuntimeInternal,
  options: Parameters<typeof drainPendingInput>[0],
): Promise<DrainedPendingInputDiagnostics | undefined> {
  // 同一边界按 admission FIFO 取出全部已等待的 guide。普通 queue 只能由 bootstrap 在
  // session-ready + goal gate 后提升，留在原位，不能偷跑，也不能阻塞当前轮引导。
  // sendQueuedNow 已 reserve 的 guide 只能由 reservation owner 提升；取到它为止，避免
  // stop barrier 期间同一输入又被当前 turn 消费一次，后面的 guide 也不越过它。
  const pendingInputs: PendingTurnInput[] = [];
  for (const pendingInput of options.activeTurn.pendingInputs) {
    if (!isInlineGuide(pendingInput)) continue;
    if (this.pendingInputReservations.has(pendingInput.id)) break;
    pendingInputs.push(pendingInput);
  }
  if (pendingInputs.length === 0) return undefined;
  for (const pendingInput of pendingInputs) {
    options.activeTurn.pendingInputs.splice(
      options.activeTurn.pendingInputs.indexOf(pendingInput),
      1,
    );
  }
  const drainedQueryIds = pendingInputs.flatMap((pendingInput) =>
    pendingInput.queryId ? [pendingInput.queryId] : [],
  );
  const queryIds = drainedQueryIds.length > 0 ? drainedQueryIds : undefined;

  const drainedAt = Date.now();
  const messageIds: MessageId[] = [];
  const runtimeEntries: RuntimeMessageEntry[] = [];
  // 每条 guide 的记录、移出队列（promote）与显示（drained 事件）按条完成，组装请求时才合并。
  // 修复原因：整批提交后才发 drained 事件时，后一条写库失败会让前一条已保存、已移出队列，
  // 却没有生成正式的 user 行，实时界面上看不到它。
  for (const pendingInput of pendingInputs) {
    const messageId = createMessageId();
    // 投递语义缺省按 queue（排队消费=独立轮）；guide 由 v4 命令面
    // 按 inputRouting 显式标注。落到持久 metadata 供冷恢复还原同一切分。
    const delivery = pendingInput.delivery ?? "queue";
    // 每条输入记自己的 query；一起取出时不能都归到最后一条。
    const inputTraceContext = withQueryId(options.traceContext, pendingInput.queryId);
    // 与首轮同一个取消信号：读附件、取 PDF 页数都能随本轮一起取消。
    const resolvedAttachments = await resolveTurnAttachments(pendingInput.attachments, {
      abortSignal: options.abortSignal,
      artifactStore: this.artifactStore,
      fileSystemPort: this.fileSystemPort,
      imageProcessorPort: this.imageProcessorPort,
      logger: this.logger,
      pdfDocumentPort: this.pdfDocumentPort,
      sessionId: this.sessionId,
      traceContext: inputTraceContext,
      turnId: options.activeTurn.turnId,
      workingDirectory: this.workingDirectory,
    });
    // 只在实际 guide 消费且无附件时固化新标记；审批反馈仍走原合同。
    const inputPresentation =
      delivery === "guide" && !pendingInput.source && !pendingInput.attachments?.length
        ? parseRuntimeInputPresentation(pendingInput.inputPresentation)
        : undefined;
    const runtimeEntry = createRuntimeUserEntry(
      buildUserContentFromTurn(
        withConversationQuotes(
          pendingInput.input,
          pendingInput.intent?.conversationQuotes,
          pendingInput.intent?.botGroupSource,
        ),
        resolvedAttachments,
      ),
      runtimeInputMetadata(inputPresentation) ?? realUserRuntimeMetadata(),
    );
    await this.persistUserPrompt(
      messageId,
      pendingInput.input,
      resolvedAttachments,
      inputTraceContext,
      {
        steerDelivery: delivery,
        inputPresentation,
        sessionInputId: pendingInput.id,
        sourceCommandId:
          pendingInput.intent?.sourceCommandId ?? String(pendingInput.queryId ?? pendingInput.id),
        clientId: pendingInput.intent?.clientId,
        intent: pendingInput.intent,
      },
    );
    // 写库成功后才进入内存历史。
    // 修复原因：先进内存历史时，写库失败的 guide 仍在队列里，下一轮请求却已经带着它；
    // 用户继续队列后，模型会看到它两次，冷恢复后又只剩一次。
    // 修复原因：历史只给自己的副本记时间，交给本轮请求的这一份没有时间；不带展示标记的 Guide
    // 是静默段的锚点，没有时间时本轮再也不发静默提醒，冷恢复后却会发。先记时间，两边同一份。
    const entry = {
      ...attachGenUiContext(runtimeEntry, pendingInput.intent?.genUiContext),
      time: this.now().getTime(),
    };
    this.messageHistory.addEntries([entry]);
    runtimeEntries.push(entry);
    // 按原始来源判断；附件会省略展示标记，不能把合成消息误当成用户输入。
    if (
      this.mcpTrustAdmissionRead &&
      runtimeInputMetadata(pendingInput.inputPresentation)?.source !== "legacy_synthetic"
    ) {
      await refreshWorkspaceTrustAdmission(this, inputTraceContext);
    }
    messageIds.push(messageId);
    const event = this.createEvent(
      SessionEventType.TurnSteerDrained,
      {
        injectedMessageIds: [messageId],
        pendingInputIds: [pendingInput.id],
        drainedInputs: [
          {
            pendingInputId: pendingInput.id,
            messageId,
            text: pendingInput.input,
            delivery,
            ...(pendingInput.intent ? { intent: pendingInput.intent } : {}),
            ...(pendingInput.toolDisallowlist
              ? { toolDisallowlist: pendingInput.toolDisallowlist }
              : {}),
          },
        ],
        ...(pendingInput.queryId ? { queryIds: [pendingInput.queryId] } : {}),
        targetTurnId: options.activeTurn.turnId,
      },
      inputTraceContext,
    );
    await this.appendEvent(event, inputTraceContext);
    options.events.push(event);
    this.logger?.debug("Turn steer drained", {
      ...traceContextToLogContext(inputTraceContext),
      drainedCount: 1,
      event: "turn.steer.drained",
      injectedMessageIds: [messageId],
      inputPreviews: [previewInput(pendingInput.input)],
      inputSizes: [measureUtf8Bytes(pendingInput.input)],
      module: "core.runtime",
      pendingInputIds: [pendingInput.id],
      queryIds: pendingInput.queryId ? [pendingInput.queryId] : undefined,
      queuedDurationsMs: [drainedAt - pendingInput.queuedAt.getTime()],
      status: "completed",
      targetTurnId: options.activeTurn.turnId,
    });
  }

  const pendingInputIds = pendingInputs.map((pendingInput) => pendingInput.id);
  const toolDisallowlist = [
    ...new Set(pendingInputs.flatMap((pendingInput) => pendingInput.toolDisallowlist ?? [])),
  ];
  // 同一边界取出多条时，最后一条带意图的输入决定下一 step 的模型、权限与 Plan。
  const intent = pendingInputs.findLast((pendingInput) => pendingInput.intent)?.intent;
  return {
    injectedMessageIds: messageIds,
    ...(intent ? { intent } : {}),
    pluginDiscoveryUi: pendingInputs.every(
      (item) => item.intent?.[PLUGIN_DISCOVERY_INPUT] === true,
    ),
    latestMessageId: messageIds.at(-1),
    pendingInputIds,
    queryIds,
    runtimeEntries,
    ...(toolDisallowlist.length > 0 ? { toolDisallowlist } : {}),
    userSteered: pendingInputs.some(isUserSteer),
  };
}

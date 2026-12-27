import { isDeepStrictEqual } from "node:util";
import {
  isBrowserTurnScreenshotPart,
  SessionEventType,
  STREAM_RECOVERY_DISCARDED_ERROR_NAME,
  type MessageId,
  type MessageWithParts,
  type SessionEvent,
  type SessionInputRecord,
  type SessionStorePort,
  type ToolPart,
  type TurnId,
} from "@zcode/contracts";
import { selectToolPartsForHistory } from "../../agent/tool-part-order.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { isProviderExecutedToolPartMetadata } from "../provider-tool-rounds/contract.js";

const OUTCOME_UNKNOWN = "fault.command.outcomeUnknown";

interface InterruptedCall {
  messageId: MessageId;
  partId: ToolPart["id"];
  toolCallId: string;
  turnId?: TurnId;
}

/** 只描述可继续的历史边界。callID 不能充当外部系统的幂等令牌，不调用 handler。 */
export function classifyInterruptedCalls(
  runtime: AgentRuntimeInternal,
  activeMessages: readonly MessageWithParts[],
) {
  const safeToContinue: InterruptedCall[] = [];
  const unknownEffects: Array<InterruptedCall & { requiresConfirmation: true }> = [];
  for (const { info, parts } of activeMessages) {
    if (info.role !== "assistant" || info.sessionID !== runtime.sessionId) continue;
    // 断流重试可能以相同 callID 新建 part；必须与历史水化选同一份最终记录。
    const tools = parts.filter(
      (part): part is ToolPart =>
        part.type === "tool" &&
        part.sessionID === info.sessionID &&
        part.messageID === info.id &&
        !isBrowserTurnScreenshotPart(part),
    );
    // provider 轮次和本地 handler 不共用执行身份。服务端的同名回执不能替本地写操作结算。
    const local = tools.filter((part) => !isProviderExecutedToolPartMetadata(part.metadata));
    const provider = tools.filter((part) => isProviderExecutedToolPartMetadata(part.metadata));
    // 历史展示按 callID 去重，但空 ID 或同号不同工具不能证明旧操作已完成。
    // 只对有唯一身份的声明应用重试覆盖，歧义记录逐条保留，禁止归为可安全继续。
    const names = new Map<string, string | null>();
    for (const part of local) {
      const previous = names.get(part.callID);
      names.set(part.callID, previous === undefined || previous === part.tool ? part.tool : null);
    }
    const identifiable = (part: ToolPart) =>
      !!validId(part.callID) && !!validId(part.tool) && names.get(part.callID) === part.tool;
    const selected = new Set(selectToolPartsForHistory(local.filter(identifiable)));
    for (const part of [...local.filter((item) => !identifiable(item) || selected.has(item)), ...provider]) {
      if (part.state.status !== "running" && part.state.status !== "pending") continue;
      const call = {
        messageId: info.id,
        partId: part.id,
        toolCallId: part.callID,
        ...(info.anchor?.turnId ? { turnId: info.anchor.turnId } : {}),
      };
      const tool = runtime.registry.get(part.tool);
      const metadata = tool?.metadata;
      if (
        validId(info.id) &&
        validId(part.id) &&
        identifiable(part) &&
        !isProviderExecutedToolPartMetadata(part.metadata) &&
        tool?.executionMode !== "providerNative" &&
        !tool?.providerNative &&
        metadata?.name === part.tool &&
        metadata.readOnly === true &&
        metadata.destructive === false &&
        metadata.sideEffectScope === "none" &&
        !metadata.mcpPresentation &&
        tool?.permission?.sideEffectScope === "none"
      ) {
        safeToContinue.push(call);
      } else {
        unknownEffects.push({ ...call, requiresConfirmation: true });
      }
    }
  }
  return { safeToContinue, unknownEffects };
}

// deferred 没有 activeTurn，且首次 await 早于入队事件。只标记本实例在打开前/中接手的 ID，
// 不能靠重读投影区分同号新旧命令。它不是可消费的队列，失败重试仍须保留保护。
const earlyAdmissions = new WeakMap<AgentRuntimeInternal, Set<string>>();

export function noteEarlyAdmission(runtime: AgentRuntimeInternal, id: string): void {
  if (runtime.sessionPersisted) return;
  const ids = earlyAdmissions.get(runtime) ?? new Set<string>();
  ids.add(id);
  earlyAdmissions.set(runtime, ids);
}

export function finishRecovery(runtime: AgentRuntimeInternal): void {
  runtime.sessionPersisted = true;
  earlyAdmissions.delete(runtime);
}

function recoveryBlocked(runtime: AgentRuntimeInternal): boolean {
  return (
    runtime.sessionPersisted ||
    runtime.hasActiveOrQueuedTurnWork() ||
    runtime.shuttingDown ||
    runtime.queueExternalDrainActive ||
    !!runtime.pendingInputDrains ||
    !!runtime.permissionFullAccessPending
  );
}

function affectedInputIds(event: SessionEvent): readonly string[] {
  switch (event.type) {
    case SessionEventType.TurnSteerQueued:
    case SessionEventType.TurnSteerDeliveryChanged:
    case SessionEventType.TurnSteerDispatchChanged:
    case SessionEventType.TurnSteerEditLockChanged:
    case SessionEventType.SessionInputPromoted:
      return [(event.payload as { pendingInputId: string }).pendingInputId];
    case SessionEventType.TurnSteerDrained:
    case SessionEventType.TurnSteerDiscarded:
      return (event.payload as { pendingInputIds: string[] }).pendingInputIds;
    case SessionEventType.TurnSteerReordered:
      return (event.payload as { orderedPendingInputIds: string[] }).orderedPendingInputIds;
    default:
      return [];
  }
}

/** 只固定打开时的集合。账本仅由显式持有冷恢复预留的生命周期读取和结算。 */
export async function captureRecoveryAtOpen(
  runtime: AgentRuntimeInternal,
  coldRecoveryOwner?: true,
  signal?: AbortSignal,
) {
  const store = runtime.sessionStore;
  if (!store || recoveryBlocked(runtime)) return undefined;
  // 只有生命周期持有独占冷恢复登记时，Core 才能读取并收口旧执行事实。
  // 普通重读、fork 初始化和已打开 Runtime 即使没有 session_input API，也不能退役事件投影；
  // 否则一次只读 hydration 会把仍属于旧执行者或新准入的队列静默删掉。
  if (coldRecoveryOwner !== true) return undefined;
  if (!store.listSessionInputs) {
    throw new Error("Cold recovery requires listSessionInputs to identify outstanding admissions");
  }
  const sessionID = runtime.sessionId;
  const [events, admitted, failed] = await Promise.all([
    runtime.eventStore.getEvents(sessionID),
    store.listSessionInputs({ sessionID, status: "admitted" }),
    store.listSessionInputs({ sessionID, status: "failed" }),
  ]);
  signal?.throwIfAborted();
  const pending = runtime.eventReducer.reduce(events).pendingSteerInputs;
  const touched = new Set<string>();
  // checkpoint / rewind 按原始序号追加，数组末项未必是当前最高水位。不能将此前的
  // queued 误判为新事件，也不能用恢复后的最高水位吞掉水化期间的新命令。
  let sequence = events.reduce((max, event) => Math.max(max, event.sequenceNumber), 0);
  const snapshot = admitted.filter((row) => row.sessionID === sessionID && row.status === "admitted");
  return {
    pending,
    admitted: structuredClone(snapshot),
    // 前次可能已写入未知终态，却在发布恢复事件前退出；只重新呈现，不再结算或执行。
    unresolved: failed.filter((row) => row.sessionID === sessionID && row.status === "failed" &&
      row.statusReason === OUTCOME_UNKNOWN && row.kind !== "backgroundNotification"),
    protect(id: string) {
      touched.add(id);
    },
    async refresh() {
      signal?.throwIfAborted();
      // 每次条件写、每批摘投影前都要复核。只增量读事件，避免每条输入重建整份投影。
      const latest = await runtime.eventStore.getLatestSequenceNumber(sessionID);
      if (latest < sequence) throw new Error("Session event checkpoint changed during cold recovery");
      if (latest > sequence) {
        const updates = await runtime.eventStore.getEventsAfter(sessionID, sequence);
        for (const event of updates) {
          sequence = Math.max(sequence, event.sequenceNumber);
          for (const id of affectedInputIds(event)) touched.add(id);
        }
      }
      signal?.throwIfAborted();
      // 旧快照不能在当前实例开始执行或进入关闭后继续修复，也不能假报恢复完成。
      if (recoveryBlocked(runtime)) throw new Error("Runtime is no longer available for cold recovery");
    },
    eligible(id: string) {
      return !recoveryBlocked(runtime) && !touched.has(id) && !earlyAdmissions.get(runtime)?.has(id) &&
        !runtime.pendingInputReservations.has(id) && !runtime.pendingInputEditLocks.has(id);
    },
  };
}

export type RecoveryOpening = NonNullable<Awaited<ReturnType<typeof captureRecoveryAtOpen>>>;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function validId(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function identity(value: unknown) {
  const intent = object(value);
  return {
    sourceCommandId: validId(intent?.sourceCommandId),
    queueItemId: validId(intent?.queueItemId),
    clientId: validId(intent?.clientId),
    kind: validId(intent?.kind),
  };
}

// 同一输入的两种持久化表示必须一致，不能只挑能命中历史的那一份。
function consistentIdentity(canonical: unknown, legacy: unknown): boolean {
  if (canonical === undefined || legacy === undefined) return true;
  const a = identity(canonical);
  const b = identity(legacy);
  return a.sourceCommandId === b.sourceCommandId && a.queueItemId === b.queueItemId &&
    a.clientId === b.clientId && a.kind === b.kind;
}

type Receipt =
  | { messageId: MessageId; compact: true }
  | { messageId: MessageId; compact: false; queueItemId: string; clientId: string; kind: string };

// promotion 是“已进入 transcript / 时间线”，不是工具执行成功。只凭正文、时间或相邻轮次不能补账。
function indexReceipts(messages: readonly MessageWithParts[], sessionID: SessionInputRecord["sessionID"]) {
  const receipts = new Map<string, Receipt | null>();
  const add = (commandId: string, receipt: Receipt) => {
    // 多个消费目标不猜一个；不明确的凭据仍需确认。
    receipts.set(commandId, receipts.has(commandId) ? null : receipt);
  };
  for (const { info, parts } of messages) {
    if (!validId(info.id) || info.sessionID !== sessionID) continue;
    if (info.role === "user") {
      if (
        info.synthetic || info.summary || !info.anchor?.sourceCommandId ||
        (info.anchor.origin !== undefined && info.anchor.origin !== "realUser") ||
        (info.semantics && info.semantics.origin !== "real_user")
      ) continue;
      const canonical = info.metadata?.conversationInputIntent;
      const legacy = info.metadata?.inputIntent;
      const intent = identity(canonical ?? legacy);
      if (
        intent.sourceCommandId === info.anchor.sourceCommandId &&
        intent.queueItemId &&
        intent.clientId &&
        intent.kind &&
        (info.metadata?.inputClientId === undefined || info.metadata.inputClientId === intent.clientId) &&
        consistentIdentity(canonical, legacy) &&
        (canonical === undefined || object(object(canonical)?.dispatch)?.state === "drained")
      ) {
        add(intent.sourceCommandId, {
          compact: false,
          messageId: info.id,
          queueItemId: intent.queueItemId,
          clientId: intent.clientId,
          kind: intent.kind,
        });
      }
      continue;
    }
    for (const part of parts) {
      if (
        part.type === "timeline" &&
        part.timelineType === "context_compaction" &&
        part.messageID === info.id &&
        part.sessionID === sessionID &&
        validId(part.id) &&
        validId(part.operationId) &&
        part.sourceCommandId
      ) {
        add(part.sourceCommandId, { compact: true, messageId: info.id });
      }
    }
  }
  return receipts;
}

interface AcceptedIntent {
  inputId: string;
  sourceCommandId?: string;
  queueItemId?: string;
  clientId?: string;
  kind?: string;
  delivery: SessionInputRecord["delivery"];
  admittedSequence: number;
  requiresConfirmation: true;
}

function acceptedIntent(row: SessionInputRecord): AcceptedIntent {
  const { sourceCommandId, queueItemId, clientId, kind } = identity(
    row.payload.conversationInputIntent ?? row.payload.intent,
  );
  return {
    inputId: row.id,
    ...(sourceCommandId ? { sourceCommandId } : {}),
    ...(queueItemId ? { queueItemId } : {}),
    ...(clientId ? { clientId } : {}),
    ...(kind || validId(row.kind) ? { kind: kind ?? row.kind } : {}),
    delivery: row.delivery,
    admittedSequence: row.admittedSequence,
    requiresConfirmation: true,
  };
}

// 账本的同 ID 更新保留 admittedSequence（例如编辑重发），仅比较序号不能识别替换。
// 比较原始快照只用于本地裁决，正文、附件和请求摘要均不写入事件。
async function matchesAdmission(
  store: SessionStorePort,
  opening: RecoveryOpening,
  row: SessionInputRecord,
  expected?: { promotedMessageID: MessageId } | { reason: string },
): Promise<boolean> {
  if (!store.getSessionInputById) return true;
  const current = await store.getSessionInputById(row.id);
  if (
    !current || current.id !== row.id || current.sessionID !== row.sessionID ||
    current.admittedSequence !== row.admittedSequence || current.kind !== row.kind ||
    current.delivery !== row.delivery || !isDeepStrictEqual(current.payload, row.payload)
  ) {
    // 账本已换代时，连原投影也不能按裸 ID 清掉。
    opening.protect(row.id);
    return false;
  }
  if (!expected) return current.status === "admitted";
  // 条件写返回 void。写入竞争输给其它终态时不能把它报告成自己的回执。
  if (current.status === "admitted") {
    throw new Error("Cold recovery left a session input admitted after conditional settlement");
  }
  if ("promotedMessageID" in expected) {
    return current.status === "promoted" && current.promotedMessageID === expected.promotedMessageID;
  }
  return current.status === (expected.reason === OUTCOME_UNKNOWN ? "failed" : "discarded") &&
    current.statusReason === expected.reason;
}

export async function reconcileColdInputs(
  store: SessionStorePort,
  messages: readonly MessageWithParts[],
  opening: RecoveryOpening | undefined,
) {
  const acceptedIntents = opening?.unresolved.map(acceptedIntent) ?? [];
  let reconciledInputCount = 0;
  let recoveredSteerInputCount = 0;
  if (!opening?.admitted.length) return { acceptedIntents, reconciledInputCount, recoveredSteerInputCount };
  const receipts = indexReceipts(messages, opening.admitted[0]!.sessionID);
  for (const row of opening.admitted) {
    const { id, sessionID, delivery } = row;
    if (!opening.eligible(id) || !(await matchesAdmission(store, opening, row))) continue;
    await opening.refresh();
    if (!opening.eligible(id)) continue;
    const { sourceCommandId, queueItemId, clientId, kind } = identity(
      row.payload.conversationInputIntent ?? row.payload.intent,
    );
    const receipt = sourceCommandId && receipts.get(sourceCommandId);
    if (
      receipt &&
      row.kind !== "backgroundNotification" &&
      consistentIdentity(row.payload.conversationInputIntent, row.payload.intent) &&
      queueItemId === id &&
      kind === row.kind &&
      (receipt.compact
        ? kind === "compact"
        : kind !== "compact" && receipt.kind === kind && receipt.queueItemId === id && receipt.clientId === clientId)
    ) {
      // 只补已有回执的引用；存储端 CAS 仅允许 admitted → promoted，不重写任何消息。
      if (!store.markSessionInputPromoted) {
        throw new Error("Cold recovery requires markSessionInputPromoted for persisted input receipts");
      }
      const promoted = { promotedMessageID: receipt.messageId };
      await store.markSessionInputPromoted({ id, sessionID, ...promoted });
      if (!(await matchesAdmission(store, opening, row, promoted))) continue;
      reconciledInputCount++;
      if (delivery !== "startNow" && !receipt.compact) recoveredSteerInputCount++;
      continue;
    }
    if (!store.settleSessionInput) {
      throw new Error("Cold recovery requires settleSessionInput for outstanding admissions");
    }
    // 旧后台通知可退役；已接受的用户命令并不等于执行失败，禁止按可重发的 discarded 收口。
    const background = row.kind === "backgroundNotification";
    const reason = background ? "session_resumed" : OUTCOME_UNKNOWN;
    await store.settleSessionInput({ id, sessionID, status: background ? "discarded" : "failed", reason });
    if (await matchesAdmission(store, opening, row, { reason }) && !background) {
      acceptedIntents.push(acceptedIntent(row));
    }
  }
  acceptedIntents.sort((left, right) => left.admittedSequence - right.admittedSequence);
  return { acceptedIntents, reconciledInputCount, recoveredSteerInputCount };
}

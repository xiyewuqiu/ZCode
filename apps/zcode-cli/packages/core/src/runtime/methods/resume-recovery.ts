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
import {
  isProviderExecutedToolPartMetadata,
  PROVIDER_TOOL_INTERRUPTED_RESULT,
} from "../provider-tool-rounds/contract.js";

const OUTCOME_UNKNOWN = "fault.command.outcomeUnknown";

interface InterruptedCall {
  messageId: MessageId;
  partId: ToolPart["id"];
  toolCallId: string;
  turnId?: TurnId;
}

interface IncompleteStep {
  messageId: MessageId;
  turnId?: TurnId;
  status: "partial" | "interrupted" | "failed";
  completedToolCount: number;
  failedToolCount: number;
  interruptedToolCount: number;
}

/** 只描述可继续的历史边界。callID 不能充当外部系统的幂等令牌，不调用 handler。 */
export function classifyInterruptedCalls(
  runtime: AgentRuntimeInternal,
  activeMessages: readonly MessageWithParts[],
  opening: RecoveryOpening | undefined,
  approvals: readonly { toolCallId: string }[] = opening?.pendingApprovals ?? [],
) {
  const safeToContinue: InterruptedCall[] = [];
  const unknownEffects: Array<InterruptedCall & { requiresConfirmation: true }> = [];
  const incompleteSteps: IncompleteStep[] = [];
  // 普通水化读到的 running 可能仍在执行，不能将它判为旧进程的中断或重试许可。
  if (!opening) return { safeToContinue, unknownEffects, incompleteSteps };
  const awaitingApproval = new Set(approvals.map((item) => item.toolCallId));
  for (const { info, parts } of activeMessages) {
    if (info.role !== "assistant" || info.sessionID !== runtime.sessionId || info.summary ||
        info.metadata?.forkOrigin !== undefined || info.semantics?.kind === "timeline_event") continue;
    const discarded = info.error?.name === STREAM_RECOVERY_DISCARDED_ERROR_NAME;
    let completedToolCount = 0;
    let failedToolCount = 0;
    let interruptedToolCount = 0;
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
    // 同号、同工具仍可能是另一次写入；声明位置或输入不同，后来的成功不能覆盖前面的未知效果。
    const declarations = new Map<string, ToolPart | null>();
    for (const part of local) {
      const prior = declarations.get(part.callID);
      if (prior === undefined) declarations.set(part.callID, part);
      else if (prior && (prior.tool !== part.tool || prior.blockIndex !== part.blockIndex ||
        prior.declarationIndex !== part.declarationIndex || !isDeepStrictEqual(prior.state.input, part.state.input))) {
        declarations.set(part.callID, null);
      }
    }
    const identifiable = (part: ToolPart) =>
      !!validId(part.callID) && !!validId(part.tool) && !!declarations.get(part.callID);
    const selected = new Set(selectToolPartsForHistory(local.filter(identifiable)));
    for (const part of [...local.filter((item) => !identifiable(item) || selected.has(item)), ...provider]) {
      const server = isProviderExecutedToolPartMetadata(part.metadata);
      // 服务端断流时写入的协议占位仅为配齐历史，不是服务端的失败回执。
      const missingResult = server && part.state.status === "error" &&
        part.state.error === PROVIDER_TOOL_INTERRUPTED_RESULT;
      if (part.state.status === "completed") {
        if (part.state.metadata?.providerIsError === true) failedToolCount++;
        else completedToolCount++;
        continue;
      }
      if (part.state.status === "error" && !missingResult) {
        failedToolCount++;
        continue;
      }
      interruptedToolCount++;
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
        !awaitingApproval.has(part.callID) &&
        !server &&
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
    // 批次逐个落盘。只把同一请求中已拿到的结果计为完成，不能替未收尾的兄弟调用背书。
    // 作废的模型尝试不产生整步失败，但其中无回执的工具仍须保留。
    if (discarded && !interruptedToolCount) continue;
    if (parts.length && parts.every((part) => part.type === "timeline" || part.type === "compaction")) continue;
    const failed = failedToolCount > 0 || !!info.error;
    const interrupted = interruptedToolCount > 0 || (!info.error && !Number.isFinite(info.time.completed));
    if (failed || interrupted) {
      incompleteSteps.push({
        messageId: info.id,
        ...(info.anchor?.turnId ? { turnId: info.anchor.turnId } : {}),
        status: completedToolCount ? "partial" : interrupted ? "interrupted" : "failed",
        completedToolCount,
        failedToolCount,
        interruptedToolCount,
      });
    }
  }
  return { safeToContinue, unknownEffects, incompleteSteps };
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
  const [events, admitted, failed, checkpointEntries] = await Promise.all([
    runtime.eventStore.getEvents(sessionID),
    store.listSessionInputs({ sessionID, status: "admitted" }),
    store.listSessionInputs({ sessionID, status: "failed" }),
    store.sessionEntries?.({ sessionID, type: "runtime/recovery_checkpoint" }) ?? [],
  ]);
  signal?.throwIfAborted();
  const { pendingSteerInputs: pending, pendingPermissions } = runtime.eventReducer.reduce(events);
  // 旧审核没有能接收答复的等待者。只投影身份，不复制请求参数、不合成用户决定。
  const pendingApprovals = pendingPermissions.map(({ requestId, toolCallId }) => ({
    ...(requestId ? { requestId } : {}), toolCallId, requiresConfirmation: true as const,
  }));
  const unconfirmedQueue: Array<{ inputId: string; targetTurnId: TurnId; requiresConfirmation: true }> = [];
  const listInputs = store.listSessionInputs.bind(store);
  const touched = new Set<string>();
  const changedApprovals = new Set<string>();
  // checkpoint / rewind 按原始序号追加，数组末项未必是当前最高水位。不能将此前的
  // queued 误判为新事件，也不能用恢复后的最高水位吞掉水化期间的新命令。
  let sequence = events.reduce((max, event) => Math.max(max, event.sequenceNumber), 0);
  const snapshot = admitted.filter((row) => row.sessionID === sessionID && row.status === "admitted");
  return {
    pending,
    pendingApprovals,
    changedApprovals,
    checkpointEntries: structuredClone(checkpointEntries),
    unconfirmedQueue,
    admitted: structuredClone(snapshot),
    // 前次可能已写入未知终态，却在发布恢复事件前退出；只重新呈现，不再结算或执行。
    unresolved: structuredClone(failed.filter((row) => row.sessionID === sessionID && row.status === "failed" &&
      row.statusReason === OUTCOME_UNKNOWN && row.kind !== "backgroundNotification")),
    async readInput(id: string) {
      signal?.throwIfAborted();
      // 批量端口也必须复核实际终态，不能把一次返回 void 的条件写当作成功凭据。
      if (store.getSessionInputById) return store.getSessionInputById(id);
      const rows = await listInputs({ sessionID });
      return rows.find((row) => row.id === id && row.sessionID === sessionID) ?? null;
    },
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
          if (event.type === SessionEventType.PermissionRequested ||
              event.type === SessionEventType.PermissionResolved || event.type === SessionEventType.PermissionDenied) {
            const callId = object(event.payload)?.toolCallId;
            if (typeof callId === "string") changedApprovals.add(callId);
            for (let i = pendingApprovals.length - 1; i >= 0; i--) {
              if (pendingApprovals[i]!.toolCallId === callId) pendingApprovals.splice(i, 1);
            }
          }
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
    if (!validId(info.id) || info.sessionID !== sessionID || info.metadata?.forkOrigin !== undefined) continue;
    if (info.role === "user") {
      // 旧非事务写入可能只留下带完整锚点的空消息壳；没有有效正文或附件不构成消费回执。
      if (
        info.synthetic || info.summary || !info.anchor?.sourceCommandId ||
        (info.anchor.origin !== undefined && info.anchor.origin !== "realUser") ||
        (info.semantics && info.semantics.origin !== "real_user") ||
        !parts.some((part) => validId(part.id) && (
          (part.type === "text" && !part.ignored && !part.synthetic && part.text.trim()) ||
          (part.type === "file" && part.url.trim())
        ))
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

/** 这里只证明原用户命令可按身份对账，不把摘要、正文或队列投递动作交给重试候选。 */
export async function readRetryCredential(
  opening: RecoveryOpening,
  messages: readonly MessageWithParts[],
  userMessageId: string,
) {
  const user = messages.find(({ info }) => info.id === userMessageId)?.info;
  const commandId = user?.anchor?.sourceCommandId;
  if (user?.role !== "user" || !commandId || user.metadata?.conversationInputIntent === undefined) return;
  const receipt = indexReceipts(messages, user.sessionID).get(commandId);
  if (!receipt || receipt.compact || receipt.messageId !== user.id || receipt.kind !== "sendText" ||
      receipt.queueItemId !== `queue_${commandId}` || !opening.eligible(receipt.queueItemId)) return;
  const row = await opening.readInput(receipt.queueItemId);
  if (!row || row.sessionID !== user.sessionID || row.id !== receipt.queueItemId || row.kind !== receipt.kind ||
      row.status !== "promoted" || row.promotedMessageID !== user.id || row.payload.sourceCommandType !== "sendText" ||
      !Number.isSafeInteger(row.admittedSequence) || row.admittedSequence < 0 ||
      typeof row.payload.requestIdentity !== "string" || !/^[a-f0-9]{64}$/.test(row.payload.requestIdentity)) return;
  const original = identity(row.payload.conversationInputIntent);
  if (original.queueItemId !== row.id || original.sourceCommandId !== commandId ||
      original.kind !== row.kind || original.clientId !== receipt.clientId ||
      !consistentIdentity(row.payload.conversationInputIntent, row.payload.intent)) return;
  return { inputId: row.id, admittedSequence: row.admittedSequence };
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
async function readSameAdmission(opening: RecoveryOpening, row: SessionInputRecord) {
  const current = await opening.readInput(row.id);
  await opening.refresh();
  if (!opening.eligible(row.id)) return undefined;
  if (
    !current || current.id !== row.id || current.sessionID !== row.sessionID ||
    current.admittedSequence !== row.admittedSequence || current.kind !== row.kind ||
    current.delivery !== row.delivery || !isDeepStrictEqual(current.payload, row.payload)
  ) {
    // 账本已换代时，连原投影也不能按裸 ID 清掉。
    opening.protect(row.id);
    return undefined;
  }
  return current;
}

export async function reconcileColdInputs(
  store: SessionStorePort,
  messages: readonly MessageWithParts[],
  opening: RecoveryOpening | undefined,
) {
  const unresolved = new Map<string, AcceptedIntent>();
  let reconciledInputCount = 0;
  if (!opening) return { acceptedIntents: [], reconciledInputCount };
  const receipts = opening.admitted.length ? indexReceipts(messages, opening.admitted[0]!.sessionID) : undefined;
  for (const row of opening.unresolved) {
    if (!opening.eligible(row.id)) continue;
    // 修复原因（2026-12-27）：旧的 outcome-unknown 快照也必须重新核对，不能把已被其他 owner 收口的行再次投影。
    const current = await readSameAdmission(opening, row);
    if (current?.status === "failed" && current.statusReason === OUTCOME_UNKNOWN && opening.eligible(row.id)) {
      unresolved.set(row.id, acceptedIntent(current));
    }
  }
  for (const row of opening.admitted) {
    const { id, sessionID } = row;
    if (!opening.eligible(id)) continue;
    const current = await readSameAdmission(opening, row);
    if (!current || !opening.eligible(id)) continue;
    const background = row.kind === "backgroundNotification";
    if (current.status !== "admitted") {
      if (!background && current.status === "failed" && current.statusReason === OUTCOME_UNKNOWN) {
        unresolved.set(id, acceptedIntent(current));
      }
      continue;
    }
    const { sourceCommandId, queueItemId, clientId, kind } = identity(
      row.payload.conversationInputIntent ?? row.payload.intent,
    );
    const receipt = sourceCommandId && receipts?.get(sourceCommandId);
    let target: MessageId | undefined;
    if (
      receipt &&
      !background &&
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
      target = receipt.messageId;
      await store.markSessionInputPromoted({ id, sessionID, promotedMessageID: target });
    } else {
      if (!store.settleSessionInput) {
        throw new Error("Cold recovery requires settleSessionInput for outstanding admissions");
      }
      // 只有旧后台通知可退役。用户命令缺少回执不等于没有执行，禁止发出可重发的 discarded。
      await store.settleSessionInput({
        id, sessionID, status: background ? "discarded" : "failed",
        reason: background ? "session_resumed" : OUTCOME_UNKNOWN,
      });
    }
    // 写入竞争输给其他终态时，以读回的终态为准。尤其不能漏报与晋升竞争的 outcomeUnknown。
    const terminal = await readSameAdmission(opening, row);
    if (!terminal) continue;
    if (terminal.status === "admitted") {
      throw new Error("Cold recovery left a session input admitted after conditional settlement");
    }
    if (target && terminal.status === "promoted" && terminal.promotedMessageID === target) reconciledInputCount++;
    if (!background && terminal.status === "failed" && terminal.statusReason === OUTCOME_UNKNOWN) {
      unresolved.set(id, acceptedIntent(terminal));
    }
  }
  await opening.refresh();
  const acceptedIntents = [...unresolved.values()].filter(({ inputId }) => opening.eligible(inputId));
  acceptedIntents.sort((left, right) => left.admittedSequence - right.admittedSequence);
  return { acceptedIntents, reconciledInputCount };
}

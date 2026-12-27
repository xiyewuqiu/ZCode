import type { MessageWithParts, SessionId, SessionInputRecord, SessionStorePort } from "@zcode/contracts";
import { COMMAND_QUERY_UNAVAILABLE_REASON, commandAckSchema } from "@zcode/shared/zcode-protocol-v4";
import { queueItemIdForCommand, type PersistentCommandAck } from "./command-inbox.js";
import { mergePersistentFact, OUTCOME_UNKNOWN, type PersistentCommandFactSource } from "./persistent-command-index.js";

const ENTRY_PREFIX = "v4_command_fact:";

export const V4_COMMAND_FACT_SESSION_ENTRY = "v4/command_fact";
const FACT_STORE_UNAVAILABLE = "fault.command.persistentFactStoreUnavailable";

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function commandAck(value: unknown, metadata?: Record<string, unknown>): PersistentCommandAck {
  // 手写三态校验会把已保存的 noop 等当成从未执行。损坏回执也不能降级为可再次准入的空结果。
  const parsed = commandAckSchema.safeParse(value);
  if (!parsed.success || !parsed.data.commandId) throw new Error(COMMAND_QUERY_UNAVAILABLE_REASON);
  const embedded = object(value)?.requestIdentity;
  const identity = metadata?.requestIdentity === undefined ? embedded : metadata.requestIdentity;
  if (identity === undefined) return parsed.data;
  if (typeof identity !== "string" || !identity.trim() || (embedded !== undefined && embedded !== identity)) {
    throw new Error(COMMAND_QUERY_UNAVAILABLE_REASON);
  }
  return { ...parsed.data, requestIdentity: identity };
}

function matchesReceiptKey(metadata: Record<string, unknown> | undefined, sessionId: SessionId, commandId: string): boolean {
  const origin = object(metadata?.forkOrigin);
  return (metadata?.sourceCommandId === undefined || metadata.sourceCommandId === commandId) &&
    (metadata?.parentSessionId === undefined || metadata.parentSessionId === sessionId) &&
    (origin?.parentSessionId === undefined || origin.parentSessionId === sessionId);
}

type MessageInfo = MessageWithParts["info"];
type Consumption = Map<string, MessageInfo["id"] | null>;

function noteConsumption(receipts: Consumption, commandId: string, messageId: MessageInfo["id"]): void {
  // 两个消费目标不是两次可选的成功；不能凭遍历顺序替用户选一个。
  receipts.set(commandId, receipts.has(commandId) ? null : messageId);
}

function realUser(info: MessageInfo): boolean {
  return info.role === "user" && !info.synthetic && !info.summary &&
    (info.anchor?.origin === undefined || info.anchor.origin === "realUser") &&
    (!info.semantics || info.semantics.origin === "real_user");
}

/** 与冷恢复 owner 使用相同的消费判据；只有 sourceCommandId 的展示锚点不证明这次准入已 drain。 */
function matchesConsumption(record: SessionInputRecord, info: MessageInfo, commandId: string): boolean {
  if (record.kind === "compact" || info.sessionID !== record.sessionID || !info.id?.trim() || !realUser(info)) return false;
  const original = object(record.payload.conversationInputIntent ?? record.payload.intent);
  const clientId = original?.clientId;
  if (typeof clientId !== "string" || !clientId.trim() ||
      (info.metadata?.inputClientId !== undefined && info.metadata.inputClientId !== clientId)) return false;
  const canonical = info.metadata?.conversationInputIntent;
  const legacy = info.metadata?.inputIntent;
  if (canonical === undefined && legacy === undefined) return false;
  if (canonical !== undefined && object(object(canonical)?.dispatch)?.state !== "drained") return false;
  return [record.payload.conversationInputIntent, record.payload.intent, canonical, legacy].every((value) => {
    if (value === undefined) return true;
    const intent = object(value);
    return intent?.sourceCommandId === commandId && intent.queueItemId === record.id &&
      intent.kind === record.kind && intent.clientId === clientId;
  });
}

export function inputSourceCommandId(record: SessionInputRecord): string | undefined {
  let commandId: string | undefined;
  let clientId: string | undefined;
  for (const candidate of [record.payload.conversationInputIntent, record.payload.intent]) {
    const intent = object(candidate);
    const source = intent?.sourceCommandId;
    if (source === undefined) continue;
    // 队列编辑可以改正文，但不能把原始准入摘要挂到另一条命令、客户端或队列项上。
    if (
      typeof source !== "string" || !source.trim() || (commandId && commandId !== source) ||
      !record.id?.trim() || (record.id.startsWith("queue_") && record.id !== queueItemIdForCommand(source)) ||
      (intent?.queueItemId !== undefined && intent.queueItemId !== record.id) ||
      (intent?.kind !== undefined && intent.kind !== record.kind) ||
      (intent?.clientId !== undefined && (typeof intent.clientId !== "string" || !intent.clientId.trim())) ||
      (clientId && intent?.clientId !== undefined && intent.clientId !== clientId)
    ) throw new Error(COMMAND_QUERY_UNAVAILABLE_REASON);
    commandId = source;
    if (typeof intent?.clientId === "string") clientId = intent.clientId;
  }
  if (!commandId && (record.payload.requestIdentity !== undefined || record.payload.sourceCommandType !== undefined)) {
    throw new Error(COMMAND_QUERY_UNAVAILABLE_REASON);
  }
  return commandId;
}

function consumedInputFact(
  record: SessionInputRecord,
  base: Pick<PersistentCommandAck, "commandId" | "revisionAtDecision" | "requestIdentity">,
  messageId?: MessageInfo["id"],
): PersistentCommandAck {
  // 只有原始 sendText 才能按账本恢复 inputAccepted；编辑、创建和 compact 不从派生 kind 猜结果。
  if (record.payload.sourceCommandType !== "sendText") return { ...base, status: "accepted" };
  return {
    ...base, status: "accepted",
    result: { type: "inputAccepted", inputId: base.commandId, delivery: record.delivery, ...(messageId ? { messageId } : {}) },
  };
}

/** 只读推导接纳回执。进程重连并不能证明旧执行没有发生，查询不能替生命周期 owner 改写账本。 */
export function inputCommandFact(record: SessionInputRecord, commandId: string): PersistentCommandAck {
  const identity = record.payload.requestIdentity;
  if (
    (identity !== undefined && (typeof identity !== "string" || !identity.trim())) ||
    !["startNow", "queue", "guide"].includes(record.delivery) ||
    !["admitted", "promoted", "discarded", "cancelled", "failed"].includes(record.status)
  ) throw new Error(COMMAND_QUERY_UNAVAILABLE_REASON);
  const base = {
    commandId,
    revisionAtDecision: 0,
    ...(identity ? { requestIdentity: identity } : {}),
  };
  if (record.status === "promoted") return consumedInputFact(record, base, record.promotedMessageID);
  const reason = record.statusReason;
  if (record.status === "admitted" || reason === OUTCOME_UNKNOWN ||
      (record.status === "failed" && reason === "compact_terminal_without_marker")) {
    // 旧版缺少 marker 时记录了内部失败原因，它只说明未能查证，不能解释成执行失败或安全可重发。
    return {
      ...base,
      status: "failed",
      reasonCode: OUTCOME_UNKNOWN,
      message: "Input outcome is unknown; confirm before resending.",
      result: { type: "inputDisposition", delivery: record.delivery },
    };
  }
  if (record.status === "discarded" && reason === "session_resumed") {
    return {
      ...base,
      status: "failed",
      reasonCode: "fault.command.inputDiscardedOnRestart",
      message: "Input was discarded when the CLI restarted; confirm before resending.",
      result: { type: "inputDisposition", delivery: record.delivery },
    };
  }
  // 只有上面的 discarded/session_resumed 组合是重启丢弃。普通失败原因不能冒充可重发凭据。
  const domainReason = reason !== "fault.command.inputDiscardedOnRestart" &&
    (reason?.startsWith("fault.") || reason?.startsWith("proto.") || reason?.startsWith("guard."));
  return {
    ...base,
    status: "failed",
    reasonCode: domainReason ? reason
      : record.status === "failed" ? "fault.command.executionFailed" : "fault.command.inputCancelled",
    message: record.status === "failed" ? "Input execution failed." : "Input was cancelled before it entered the transcript.",
  };
}

/** 查询和运行时结算必须使用同一归属判据，不能用别的会话或父消息的 marker 晋升输入。 */
function timelineCommandId(
  sessionId: SessionId,
  info: MessageWithParts["info"],
  part: MessageWithParts["parts"][number],
): string | undefined {
  if (part.type !== "timeline" || (info.sessionID !== undefined && info.sessionID !== sessionId) ||
      (part.sessionID !== undefined && part.sessionID !== sessionId) ||
      (part.messageID !== undefined && part.messageID !== info.id)) return undefined;
  return part.sourceCommandId;
}

function noteCompactConsumption(
  receipts: Consumption, sessionId: SessionId, info: MessageInfo, part: MessageWithParts["parts"][number],
): void {
  // started/retrying 只是运行中的投影，不能把半写 marker 当作终态。终态表示操作已消费，不保证压缩成功。
  if (info.role !== "assistant" || info.sessionID !== sessionId || !info.id?.trim() ||
      part.type !== "timeline" || part.timelineType !== "context_compaction" || !part.sourceCommandId ||
      part.sessionID !== sessionId || part.messageID !== info.id || !part.id?.trim() || !part.operationId?.trim()) return;
  if (!part.status || !["completed", "skipped", "failed", "interrupted", "cancelled"].includes(part.status)) {
    receipts.set(part.sourceCommandId, null);
    return;
  }
  noteConsumption(receipts, part.sourceCommandId, info.id);
}

function admissionOnly(ack: PersistentCommandAck): boolean {
  return ack.status === "accepted" && (!ack.result || ack.result.type === "inputAccepted");
}

export async function loadPersistentCommandFacts(
  store: SessionStorePort,
  sessionId: SessionId,
): Promise<Partial<Record<PersistentCommandFactSource, PersistentCommandAck[]>>> {
  // 旧的纯内存宿主可以没有账本；能写却不能读不能等同于“从未执行”。
  if ((store.saveSessionEntry && !store.sessionEntries) ||
      ((store.saveSessionInput || store.getSessionInputById) && !store.listSessionInputs)) {
    throw new Error(COMMAND_QUERY_UNAVAILABLE_REASON);
  }
  const [messages, entries, inputs] = await Promise.all([
    store.messages({ sessionID: sessionId, contentProfile: "index" }),
    store.sessionEntries ? store.sessionEntries({ sessionID: sessionId, type: V4_COMMAND_FACT_SESSION_ENTRY }) : [],
    store.listSessionInputs ? store.listSessionInputs({ sessionID: sessionId }) : [],
  ]);
  const facts: Record<PersistentCommandFactSource, Map<string, PersistentCommandAck>> = {
    transcript: new Map(),
    timeline: new Map(),
    child: new Map(),
    discarded: new Map(),
  };
  const identities = new Map<string, string>();

  for (const entry of entries) {
    if (entry.sessionID !== sessionId || entry.type !== V4_COMMAND_FACT_SESSION_ENTRY) continue;
    const data = object(entry.data);
    const source = data?.source;
    const metadata = object(data?.metadata);
    if ((source !== "timeline" && source !== "child") || (data?.metadata !== undefined && !metadata)) {
      throw new Error(COMMAND_QUERY_UNAVAILABLE_REASON);
    }
    const ack = commandAck(data?.ack, metadata);
    if (!matchesReceiptKey(metadata, sessionId, ack.commandId)) throw new Error(COMMAND_QUERY_UNAVAILABLE_REASON);
    mergeLoadedFact(facts, identities, source, ack);
  }

  // 历史 entry 也可能是裸 marker。先复核所有摘要，再按证据强度去重，不受 entry 顺序影响。
  for (const [commandId, child] of facts.child) {
    const marker = facts.timeline.get(commandId);
    if (marker?.status === "accepted" && !marker.result && (child.result || child.status !== "accepted")) {
      facts.timeline.delete(commandId);
    }
  }
  for (const { info, parts } of messages) {
    if (info.sessionID !== undefined && info.sessionID !== sessionId) continue;
    for (const part of parts) {
      const commandId = timelineCommandId(sessionId, info, part);
      if (!commandId) continue;
      // 同次操作的展示 marker 只能补缺，不能把 child 的 sessionId 或终态 ACK 降成裸 accepted。
      if (facts.timeline.has(commandId) || facts.child.has(commandId)) continue;
      mergeLoadedFact(facts, identities, "timeline", {
        commandId,
        status: "accepted",
        revisionAtDecision: 0,
      });
    }
    const commandId = info.anchor?.sourceCommandId;
    if (!commandId) continue;
    const receipt = facts.timeline.get(commandId) ?? facts.child.get(commandId);
    mergeLoadedFact(
      facts,
      identities,
      "transcript",
      receipt ?? { commandId, status: "accepted", revisionAtDecision: 0 },
    );
  }

  for (const record of inputs) {
    if (record.sessionID !== sessionId) continue;
    const commandId = inputSourceCommandId(record);
    if (!commandId) continue;
    const input = inputCommandFact(record, commandId);
    const marker = facts.timeline.get(commandId);
    if (marker?.status === "accepted" && !marker.result && record.status !== "admitted" && input.status === "failed") {
      // 展示分片不能把账本中明确失败、取消或重启丢弃的输入改判为成功。
      facts.timeline.delete(commandId);
    }
    // 已提交的行、marker 和 child 优先。只合并原始接纳摘要，不根据已编辑的队列内容重算请求。
    const committedSource = (Object.keys(facts) as PersistentCommandFactSource[]).find(
      (source) => facts[source].has(commandId) && source !== "discarded",
    );
    const committed = committedSource ? facts[committedSource].get(commandId) : undefined;
    if (committed && committedSource) {
      // 合并摘要会替换 Map 中的对象，不能随后再向旧引用补写 promotion 结果。
      const result = committed.status === "accepted" && !committed.result && input.status === "accepted"
        ? input.result : undefined;
      if (input.requestIdentity || result) {
        mergeLoadedFact(facts, identities, committedSource, {
          ...committed,
          ...(input.requestIdentity ? { requestIdentity: input.requestIdentity } : {}),
          ...(result ? { result } : {}),
        });
      }
      continue;
    }
    mergeLoadedFact(facts, identities, "discarded", input);
  }

  return Object.fromEntries(
    Object.entries(facts).map(([source, values]) => [source, [...values.values()]]),
  ) as Partial<Record<PersistentCommandFactSource, PersistentCommandAck[]>>;
}

/** The stored timeline is the promotion target for a maintenance input. */
export async function settleCompactCommandInput(
  store: SessionStorePort,
  sessionId: SessionId,
  inputId: string,
  commandId: string,
): Promise<void> {
  const input = await store.getSessionInputById?.(inputId);
  if (
    !input ||
    input.id !== inputId ||
    input.sessionID !== sessionId ||
    input.kind !== "compact" ||
    input.status !== "admitted" ||
    inputSourceCommandId(input) !== commandId
  )
    return;
  const messages = await store.messages({ sessionID: sessionId });
  const marker = messages.findLast(({ info, parts }) =>
    parts.some((part) => timelineCommandId(sessionId, info, part) === commandId),
  );
  // 已命中待结算账本时，缺少写能力不能用可选链伪装成已提交；真实写错直接向上传播。
  if (marker) {
    if (!store.markSessionInputPromoted) throw new Error(FACT_STORE_UNAVAILABLE);
    await store.markSessionInputPromoted({
      id: inputId,
      sessionID: sessionId,
      promotedMessageID: marker.info.id,
    });
  } else {
    if (!store.settleSessionInput) throw new Error(FACT_STORE_UNAVAILABLE);
    await store.settleSessionInput({
      id: inputId,
      sessionID: sessionId,
      status: "failed",
      reason: "compact_terminal_without_marker",
    });
  }
}

export async function savePersistentCommandFact(
  store: SessionStorePort,
  sessionId: SessionId,
  source: Extract<PersistentCommandFactSource, "timeline" | "child">,
  ack: PersistentCommandAck,
  metadata?: Record<string, unknown>,
): Promise<void> {
  if (!store.saveSessionEntry) throw new Error(FACT_STORE_UNAVAILABLE);
  if (!matchesReceiptKey(metadata, sessionId, ack.commandId) ||
      (ack.requestIdentity !== undefined && metadata?.requestIdentity !== undefined && metadata.requestIdentity !== ack.requestIdentity)) {
    throw new Error("proto.commandConflict");
  }
  const { requestIdentity, ...wireAck } = commandAck(ack, metadata);
  const storedMetadata = requestIdentity ? { ...metadata, requestIdentity } : metadata;
  const now = Date.now();
  await store.saveSessionEntry({
    // session_entry.id 是全库主键；与 fork 原子提交一致，不能让别的会话同名命令覆盖回执。
    id: `v4_command_fact:${source}:${sessionId}:${wireAck.commandId}`,
    sessionID: sessionId,
    type: V4_COMMAND_FACT_SESSION_ENTRY,
    time: { created: now, updated: now },
    data: {
      source,
      ack: wireAck,
      ...(storedMetadata ? { metadata: storedMetadata } : {}),
    },
  });
}

import type { SessionStorePort } from "@zcode/contracts";
import { COMMAND_QUERY_UNAVAILABLE_REASON } from "@zcode/shared/zcode-protocol-v4";
import { queueItemIdForCommand, type PersistentCommandAck } from "./command-inbox.js";
import { inputCommandFact, inputSourceCommandId } from "./persistent-command-facts.js";

/**
 * createSession 使用 global command bucket，但 firstInput 的 durable fact 落在新 session。
 * 通过全局唯一 queue item id 找回真实 session；查询不能把运行中的接纳改成重启丢弃。
 */
export async function lookupGlobalCreateSessionCommand(
  store: SessionStorePort | undefined,
  commandId: string,
): Promise<PersistentCommandAck | null> {
  if (!store?.getSessionInputById) {
    // 旧的纯内存宿主没有首发账本；有持久准入能力却不能读时，不能按查无记录放行。
    if (store?.saveSessionInput) throw new Error(COMMAND_QUERY_UNAVAILABLE_REASON);
    return null;
  }
  const inputId = queueItemIdForCommand(commandId);
  const record = await store.getSessionInputById(inputId);
  if (!record) return null;
  if (record.id !== inputId) throw new Error(COMMAND_QUERY_UNAVAILABLE_REASON);
  if (record.payload.sourceCommandType !== "createSession") return null;
  // 命中首发账本后，身份矛盾不是“从未创建”。返回空会让 Inbox 再次执行创建副作用。
  if (!record.sessionID?.trim() || inputSourceCommandId(record) !== commandId) {
    throw new Error(COMMAND_QUERY_UNAVAILABLE_REASON);
  }

  const fact = inputCommandFact(record, commandId);
  let messageId = record.promotedMessageID;
  if (record.status !== "promoted") {
    // failed/outcomeUnknown 是显式失败结算，不是尚未 promotion 的 admitted 窗口。
    if (record.status !== "admitted") return fact;
    // 首发 ACK 丢失时，账本可能尚未补 promotion。只读原会话的精确用户锚点；
    // 无凭据或多个候选都不能认作成功，更不能在这里替冷恢复 owner 结算。
    const original = record.payload.conversationInputIntent ?? record.payload.intent;
    if (!original || typeof original !== "object" || !("clientId" in original) ||
        typeof original.clientId !== "string" || !original.clientId.trim()) return fact;
    // 与冷恢复使用同一归属条件：两种 intent 共存时不能只挑对得上的一份，也不能用合成用户行补证。
    const matchesIntent = (intent: unknown) => Boolean(
      intent && typeof intent === "object" &&
      "sourceCommandId" in intent && intent.sourceCommandId === commandId &&
      "queueItemId" in intent && intent.queueItemId === inputId &&
      "kind" in intent && intent.kind === record.kind &&
      "clientId" in intent && intent.clientId === original.clientId,
    );
    if (!matchesIntent(original) || (record.payload.intent !== undefined && !matchesIntent(record.payload.intent))) {
      return fact;
    }
    const messages = await store.messages({ sessionID: record.sessionID, contentProfile: "index" });
    const matches = messages.filter(({ info }) => {
      if (info.sessionID !== record.sessionID || info.role !== "user" || info.synthetic || info.summary ||
          !info.id?.trim() || info.anchor?.sourceCommandId !== commandId ||
          (info.anchor.origin !== undefined && info.anchor.origin !== "realUser") ||
          (info.semantics && info.semantics.origin !== "real_user")) return false;
      const { conversationInputIntent: canonical, inputIntent: legacy, inputClientId } = info.metadata ?? {};
      if (inputClientId !== undefined && inputClientId !== original.clientId) return false;
      if (canonical === undefined) return matchesIntent(legacy);
      if (!matchesIntent(canonical) || (legacy !== undefined && !matchesIntent(legacy))) return false;
      const dispatch = canonical && typeof canonical === "object" && "dispatch" in canonical ? canonical.dispatch : undefined;
      return dispatch && typeof dispatch === "object" && "state" in dispatch && dispatch.state === "drained";
    });
    if (matches.length !== 1) return fact;
    messageId = matches[0]!.info.id;
  }
  return {
    commandId,
    status: "accepted",
    revisionAtDecision: fact.revisionAtDecision,
    ...(fact.requestIdentity ? { requestIdentity: fact.requestIdentity } : {}),
    result: {
      type: "createSession",
      sessionId: record.sessionID,
      input: { inputId: commandId, delivery: record.delivery, ...(messageId ? { messageId } : {}) },
    },
  };
}

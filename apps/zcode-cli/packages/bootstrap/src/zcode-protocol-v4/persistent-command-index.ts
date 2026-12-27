// commands/query 的 session-scoped lazy index。
// 正向回执可复用；一次四来源未命中或结果未知不能成为下一次准入的否定凭据。
import { isDeepStrictEqual } from "node:util";
import type { CommandKey } from "@zcode/shared/zcode-protocol-v4";
import { COMMAND_QUERY_UNAVAILABLE_REASON, commandAckSchema } from "@zcode/shared/zcode-protocol-v4";
import type { PersistentCommandAck as CommandAck } from "./command-inbox.js";

const SOURCES = ["transcript", "timeline", "child", "discarded"] as const;
export type PersistentCommandFactSource = (typeof SOURCES)[number];

export interface PersistentCommandIndexSeed {
  workspacePath: string;
  workspaceIdentity?: string;
  facts?: Partial<Record<PersistentCommandFactSource, readonly CommandAck[]>>;
}

export interface PersistentCommandIndexTarget {
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface PersistentCommandIndexHost {
  loadSession(sessionId: string): Promise<PersistentCommandIndexSeed | null>;
}

interface SessionIndex {
  workspaceKey: string;
  facts: Record<PersistentCommandFactSource, Map<string, CommandAck>>;
}

function workspaceKey(target: PersistentCommandIndexTarget): string {
  return target.workspaceIdentity?.trim() || target.workspacePath;
}

function emptyFacts(): SessionIndex["facts"] {
  return {
    transcript: new Map(),
    timeline: new Map(),
    child: new Map(),
    discarded: new Map(),
  };
}

/** 在首次 await 前固定摘要和结果，不能校验一个对象、等加载后再写入调用方已改过的对象。 */
function snapshotFact(ack: CommandAck): CommandAck {
  const parsed = commandAckSchema.safeParse(ack);
  const identity = ack?.requestIdentity;
  if (
    !parsed.success || !parsed.data.commandId ||
    (identity !== undefined && (typeof identity !== "string" || !identity.trim()))
  ) throw new Error(COMMAND_QUERY_UNAVAILABLE_REASON);
  return identity === undefined ? parsed.data : { ...parsed.data, requestIdentity: identity };
}

export const OUTCOME_UNKNOWN = "fault.command.outcomeUnknown";

/** 同键补交只能增加证据：缺失 messageId 可以补，不同目标或不同终态不能按读取顺序裁决。 */
function combineReceipts(previous: CommandAck, incoming: CommandAck): CommandAck {
  if (previous.status !== incoming.status ||
      (previous.reasonCode && incoming.reasonCode && previous.reasonCode !== incoming.reasonCode)) {
    throw new Error(COMMAND_QUERY_UNAVAILABLE_REASON);
  }
  const a = previous.result;
  const b = incoming.result;
  let result = a ?? b;
  if (a && b && !isDeepStrictEqual(a, b)) {
    if (a.type !== "inputAccepted" || b.type !== "inputAccepted" || a.delivery !== b.delivery ||
        a.inputId !== b.inputId || (a.messageId && b.messageId && a.messageId !== b.messageId)) {
      throw new Error(COMMAND_QUERY_UNAVAILABLE_REASON);
    }
    result = a.messageId ? a : b;
  }
  return {
    ...incoming, ...previous,
    revisionAtDecision: previous.revisionAtDecision || incoming.revisionAtDecision,
    ...(result ? { result } : {}),
  };
}

/** 冷读与增量共用同一校验。所有来源校验完才发布，不能先挂上新摘要再因结果冲突退出。 */
export function mergePersistentFact(
  facts: SessionIndex["facts"], source: PersistentCommandFactSource, ack: CommandAck,
  identityConflict: string = COMMAND_QUERY_UNAVAILABLE_REASON,
): void {
  const id = ack.commandId;
  let identity = ack.requestIdentity;
  for (const candidate of SOURCES) {
    const existing = facts[candidate].get(id);
    if (!existing) continue;
    if (identity && existing.requestIdentity && existing.requestIdentity !== identity) throw new Error(identityConflict);
    identity ??= existing.requestIdentity;
    if (candidate !== source && existing.result && ack.result && existing.status === ack.status) {
      combineReceipts(existing, ack);
    }
  }
  const previous = facts[source].get(id);
  const merged = previous ? combineReceipts(previous, ack) : ack;
  if (identity) {
    for (const candidate of SOURCES) {
      const existing = facts[candidate].get(id);
      if (existing && !existing.requestIdentity) facts[candidate].set(id, { ...existing, requestIdentity: identity });
    }
  }
  facts[source].set(id, identity ? { ...merged, requestIdentity: identity } : merged);
}

interface SessionLoad {
  pending: Promise<SessionIndex | null>;
  ready?: SessionIndex;
  invalidated?: boolean;
}

function lookupFact(facts: SessionIndex["facts"], source: PersistentCommandFactSource, id: string): CommandAck | undefined {
  const fact = facts[source].get(id);
  // Inbox 的四次读取之间也能发生换代。最后一站必须复核新代已查过的来源，避免错过刚提交的 promotion。
  if (!fact && source !== "discarded") return undefined;
  const committed = facts.transcript.get(id) ?? facts.timeline.get(id) ?? facts.child.get(id);
  const candidate = source === "discarded" ? committed ?? fact : fact;
  if (!candidate || candidate.status !== "accepted") return candidate;
  const ledger = facts.discarded.get(id);
  // 只有 transcript 增量能作为用户输入已消费的证据，迟到的接纳 ACK 不能冲销账本。
  if (ledger?.status === "failed" && (!candidate.result || candidate.result.type === "inputAccepted")) {
    const promotion = facts.transcript.get(id);
    if (ledger.reasonCode === OUTCOME_UNKNOWN && promotion?.status === "accepted" &&
        promotion.result?.type === "inputAccepted") return promotion;
    return ledger;
  }
  if (candidate.result) return candidate;
  // 落盘后桥接还会送精简 marker；不能盖过原始结果、失败、取消或未决账本。
  for (const other of SOURCES) {
    const receipt = facts[other].get(id);
    if (receipt && (receipt.result || receipt.status !== "accepted")) return receipt;
  }
  return candidate;
}

export class PersistentCommandIndex {
  private readonly sessions = new Map<string, SessionLoad>();

  constructor(private readonly host: PersistentCommandIndexHost) {}

  async lookup(source: PersistentCommandFactSource, key: CommandKey): Promise<CommandAck | null> {
    const { sessionId, commandId } = key;
    if (sessionId === null) return null;
    // 首站不能复用其他命令留下的旧空快照：提交后进程断开，可能根本没收到 invalidate。
    const cached = this.sessions.get(sessionId)?.ready;
    if (source === "transcript" && cached && !SOURCES.some((name) => cached.facts[name].has(commandId))) {
      this.invalidate(sessionId);
    }
    for (;;) {
      const load = this.loadSession(sessionId);
      let index: SessionIndex | null;
      try {
        index = await load.pending;
      } catch (error) {
        if (load.invalidated) continue;
        throw error;
      }
      if (load.invalidated) continue;
      if (!index) return null;
      const fact = lookupFact(index.facts, source, commandId);
      if ((!fact && source === "discarded") || fact?.reasonCode === OUTCOME_UNKNOWN) {
        // 本轮等待者共享同一结果；下一轮必须能看到补交的 promotion 或回执。
        if (this.sessions.get(sessionId) === load) this.sessions.delete(sessionId);
      }
      return fact ? structuredClone(fact) : null;
    }
  }

  /**
   * transcript append / marker settle / child create / discarded ledger 写入后调用；不重扫全量。
   * expected target 与首次 load 得到的 workspaceKey 不一致时明确拒绝，防同路径远端串线。
   */
  async record(
    target: PersistentCommandIndexTarget,
    sessionId: string,
    source: PersistentCommandFactSource,
    ack: CommandAck,
  ): Promise<void> {
    const fact = snapshotFact(ack);
    const expectedWorkspace = workspaceKey(target);
    const load = this.loadSession(sessionId);
    const index = await load.pending;
    if (!index) throw new Error("fault.command.querySessionNotFound");
    // 增量只属于拿到的这一代。失效后由新代从已提交的持久事实重建，旧写不能跟随重试。
    if (this.sessions.get(sessionId) !== load) return;
    if (index.workspaceKey !== expectedWorkspace) {
      throw new Error("fault.command.queryForeignWorkspace");
    }
    mergePersistentFact(index.facts, source, fact, "proto.commandConflict");
  }

  invalidate(sessionId: string): void {
    const load = this.sessions.get(sessionId);
    if (load) load.invalidated = true;
    this.sessions.delete(sessionId);
  }

  private loadSession(sessionId: string): SessionLoad {
    const current = this.sessions.get(sessionId);
    if (current) return current;
    const pending = this.host.loadSession(sessionId).then((seed) => {
      if (!seed) return null;
      const facts = emptyFacts();
      for (const source of SOURCES) {
        for (const ack of seed.facts?.[source] ?? []) mergePersistentFact(facts, source, snapshotFact(ack));
      }
      return { workspaceKey: workspaceKey(seed), facts };
    });
    const load: SessionLoad = { pending };
    this.sessions.set(sessionId, load);
    const clear = () => {
      if (this.sessions.get(sessionId) === load) this.sessions.delete(sessionId);
    };
    // 同代的所有等待者都应看到原异常/不存在；只有显式换代才跟随新读。
    void pending.then((index) => {
      if (index) load.ready = index;
      else clear();
    }, clear);
    return load;
  }
}

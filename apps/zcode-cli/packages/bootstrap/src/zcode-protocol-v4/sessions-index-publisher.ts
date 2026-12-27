// sessions-index 的摘要投影属于 workspace；同一份有界日志服务所有连接。
import {
  conflateByKey,
  sessionsIndexTopic,
  type ConversationSnapshot,
  type SessionsIndexDelta,
  type SessionsIndexSnapshot,
  type SessionsIndexTopicFrame,
} from "@zcode/shared/zcode-protocol-v4";
import {
  SessionsIndexProjection,
  type SessionSummaryDeriveExtra,
} from "./sessions-index-projection.js";
import { StateTopicPublisher, type StateTopicSubscribeResult } from "./topic-frame-reservation.js";

export type SessionsIndexSubscribeResult = StateTopicSubscribeResult<SessionsIndexTopicFrame>;

const INDEX_RETAINED_DELTAS = 512;

export class SessionsIndexPublisher extends StateTopicPublisher<SessionsIndexSnapshot, SessionsIndexDelta> {
  private readonly projection: SessionsIndexProjection;
  private readonly sourceCursors = new Map<string, Pick<ConversationSnapshot, "logEpoch" | "seq">>();

  constructor(workspaceId: string, logEpoch: string, now: () => number = Date.now) {
    super(workspaceId, logEpoch, now, sessionsIndexTopic(workspaceId), "six", INDEX_RETAINED_DELTAS);
    this.projection = new SessionsIndexProjection(workspaceId, logEpoch);
  }

  protected snapshot(): SessionsIndexSnapshot {
    return this.projection.getSnapshot();
  }

  protected conflate(deltas: SessionsIndexDelta[]): SessionsIndexDelta[] {
    return conflateByKey(deltas, (delta) =>
      delta.op === "session.upserted" ? delta.session.sessionId : delta.sessionId,
    );
  }

  /** 冷启动种子：不持有 store 后续仍可写入的摘要，避免已预留快照被外部改写。 */
  seed(summary: Parameters<SessionsIndexProjection["seed"]>[0]): void {
    this.ensureActive();
    this.projection.seed(structuredClone(summary));
  }

  /** 迁移重读：补齐首次冷种子缺失的 store 摘要，并为在线订阅产生正常 delta。 */
  mergeMissingStoredSummaries(
    summaries: readonly Parameters<SessionsIndexProjection["seed"]>[0][],
  ): boolean {
    this.ensureActive();
    // insertSeedIfMissing 会直接修改投影。先按首次出现去重，整批序列化成功后再发布，
    // 否则坏掉的末项会让前缀只出现在快照里，却永远没有对应的索引水位。
    const seen = new Set<string>();
    const missing = summaries.filter(({ sessionId }) => {
      if (seen.has(sessionId) || this.projection.has(sessionId)) return false;
      seen.add(sessionId);
      return true;
    });
    if (!missing.length) return false;
    const seeds = structuredClone(missing);
    this.record(seeds.map((session) => ({ op: "session.upserted", session })));
    for (const summary of seeds) this.projection.seed(summary);
    return true;
  }

  /** 某会话最新快照进入 → 更新 summary，产生的 delta 记账并推进 seq。返回是否有变化。 */
  ingestConversation(
    snapshot: ConversationSnapshot,
    extra: Omit<SessionSummaryDeriveExtra, "workspaceId">,
  ): boolean {
    this.ensureActive();
    const { sessionId, logEpoch, seq } = snapshot;
    // 非法源水位一旦进入 cursor，后续合法终态会被永久挡成迟到帧。
    if (!Number.isSafeInteger(seq) || seq < 0) throw new RangeError("Invalid projection sequence");
    const cursor = this.sourceCursors.get(sessionId);
    // 索引 seq 只记录摘要变化。无变化的源提交也要挡住迟到结果；同水位仍允许更新外部元信息。
    if (cursor?.logEpoch === logEpoch && seq < cursor.seq) return false;
    const changed = this.record(this.projection.upsertFromConversation(snapshot, extra));
    this.sourceCursors.set(sessionId, { logEpoch, seq });
    return changed;
  }

  /** 会话移除 → remove delta 记账。返回是否有变化。 */
  removeSession(sessionId: string): boolean {
    this.ensureActive();
    this.sourceCursors.delete(sessionId);
    return this.record(this.projection.remove(sessionId));
  }

  override dispose(): void {
    super.dispose();
    this.sourceCursors.clear();
  }
}

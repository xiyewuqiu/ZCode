import { describe, expect, it } from "vitest";
import { SessionEventType, type SessionEvent } from "@zcode/contracts";
import {
  PROTOCOL_V4_LIMITS,
  applyConversationDeltas,
  type ConversationSnapshot,
  type ConversationTopicFrame,
  type WorkspaceConfigState,
} from "@zcode/shared/zcode-protocol-v4";
import { SessionsIndexPublisherRegistry } from "../src/zcode-protocol-v4/sessions-index-publisher-registry.js";
import {
  ConversationTopicPublisher,
  SessionsIndexPublisher,
  WorkspaceConfigPublisher,
} from "../src/zcode-protocol-v4/index.js";

function event(sequenceNumber: number, type: SessionEventType, payload: unknown): SessionEvent {
  return {
    id: `event-${sequenceNumber}`,
    sessionId: "session-reservation",
    type,
    timestamp: new Date(sequenceNumber * 1_000),
    traceId: "trace-reservation",
    sequenceNumber,
    payload,
  } as SessionEvent;
}

function snapshot(sessionId: string): ConversationSnapshot {
  const publisher = new ConversationTopicPublisher(sessionId, `epoch-${sessionId}`);
  publisher.ingest({
    ...event(1, SessionEventType.SessionCreated, {
      mode: "default",
      contextWindow: 200_000,
    }),
    sessionId,
  } as SessionEvent);
  return publisher.getSnapshot();
}

const CONFIG_A: WorkspaceConfigState = { configOptions: [], slashCommands: [] };
const CONFIG_B: WorkspaceConfigState = {
  configOptions: [{ id: "mode", name: "Mode", type: "select", currentValue: "build", options: [] }],
  slashCommands: [],
};

function title(seq: number): SessionEvent {
  return event(seq, SessionEventType.SessionTitleUpdated, { title: `title-${seq}`, source: "custom" });
}

function applyFrame(frame: ConversationTopicFrame, base?: ConversationSnapshot): ConversationSnapshot {
  if (frame.payload.kind === "snapshot") {
    expect(frame.payload.snapshot.seq).toBe(frame.toSeq);
    return frame.payload.snapshot;
  }
  if (!base) throw new Error("delta without snapshot");
  expect(frame.fromSeq).toBe(base.seq);
  return { ...applyConversationDeltas(base, frame.payload.deltas), seq: frame.toSeq };
}

describe("V4 conversation authority and bounded delivery", () => {
  it("初始快照在途、在线丢帧、同订阅回补和后继帧共用水位，重复或迟到事件不重投", () => {
    const publisher = new ConversationTopicPublisher("session-reservation", "epoch");
    publisher.ingest(title(1));
    expect(publisher.hasPendingDelivery()).toBe(false);
    const desktop = publisher.subscribe({ connectionId: "desktop", deliveryProfile: "continuous" });
    const mobile = publisher.subscribeReserved({ connectionId: "phone", deliveryProfile: "replayable" });
    const mobileId = mobile.ack.subscriptionId;
    const base = applyFrame(mobile.reservation!.frame);
    const turn = { ...event(2, SessionEventType.TurnStarted, { turnNumber: 1, input: "go" }), turnId: "turn" } as SessionEvent;
    const stream = {
      ...event(3, SessionEventType.ModelStreaming, { kind: "text_delta", delta: "once", done: false }),
      turnId: turn.turnId,
    } as SessionEvent;
    publisher.ingest(turn);
    publisher.ingest(stream);
    const live = applyFrame(publisher.flush(desktop.ack.subscriptionId)!, applyFrame(desktop.frame!));
    expect(live.rows.window.at(-1)).toMatchObject({ kind: "assistantText", text: "once" });
    publisher.ingest(stream);
    publisher.ingest(turn);
    expect(publisher.getSnapshot()).toEqual(live);
    expect(publisher.hasPendingDelivery(desktop.ack.subscriptionId)).toBe(false);
    expect(publisher.hasPendingAdmission(mobileId)).toBe(true);
    expect(mobile.reservation!.commit()).toBe(true);
    expect(publisher.hasPendingAdmission()).toBe(false);
    expect(publisher.hasPendingDelivery(mobileId)).toBe(true);
    // transport 接管，不代表手机收到；按客户端 W 而不是服务端 sentSeq 补洞。
    expect(publisher.flush(mobileId)).toMatchObject({ fromSeq: 1, toSeq: 3 });
    const repair = publisher.resyncReserved(mobileId, { base: { logEpoch: "epoch", seq: 1 } })!;
    expect(repair.ack.mode).toBe("resume");
    expect(repair.reservation!.deliveryKind).toBe("recovery");
    publisher.ingest(title(4));
    expect(repair.reservation!.commit()).toBe(true);
    const repaired = applyFrame(repair.reservation!.frame, base);
    expect(repaired).toEqual(live);
    expect(applyFrame(publisher.flush(mobileId)!, repaired)).toEqual(
      applyFrame(publisher.flush(desktop.ack.subscriptionId)!, live),
    );
    expect(publisher.hasPendingDelivery()).toBe(false);
  });

  it("命令水位和原始事件共用投影序列，非法水位不能污染在途初帧和后继日志", () => {
    const publisher = new ConversationTopicPublisher("session-reservation", "epoch");
    publisher.ingest(title(1));
    const commands: ConversationSnapshot["pendingCommands"] = [
      { commandId: "c", clientId: "client", type: "sendText", state: "accepted", at: 1 },
    ];
    publisher.setPendingCommands(commands);
    const reader = publisher.subscribeReserved({ connectionId: "reader" });
    const initial = reader.reservation!;
    const encoded = JSON.stringify(initial.frame);
    commands.length = 0;
    for (const seq of [Number.NaN, 3.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => publisher.setPendingCommands([], seq)).toThrow(RangeError);
      expect(() => publisher.ingest(title(seq))).toThrow(RangeError);
    }
    expect(publisher.getSnapshot()).toMatchObject({ seq: 2, pendingCommands: [{ commandId: "c" }] });
    expect(JSON.stringify(initial.frame)).toBe(encoded);
    publisher.ingest(title(2));
    publisher.ingest(title(3));
    expect(initial.commit()).toBe(true);
    const next = publisher.flush(reader.ack.subscriptionId)!;
    expect(next).toMatchObject({ fromSeq: 2, toSeq: 3, payload: { kind: "deltas" } });
    expect(applyFrame(next, applyFrame(initial.frame))).toEqual(publisher.getSnapshot());
  });

  it("初订构帧期间已有 owner 但不得抢发；失败恢复旧预留，补齐其间跳过的事实", () => {
    let onClock: (() => void) | undefined;
    const publisher = new ConversationTopicPublisher("session-reservation", "epoch", {
      now: () => {
        const action = onClock;
        onClock = undefined;
        action?.();
        return 10;
      },
    });
    const first = publisher.subscribeReserved({ connectionId: "reader", deliveryProfile: "continuous" });
    const old = first.ack.subscriptionId;
    onClock = () => {
      const [opening] = publisher.subscriptionIds();
      expect(opening).not.toBe(old);
      expect(publisher.hasSubscription(opening!, "reader")).toBe(true);
      publisher.ingest(title(1));
      expect(publisher.reserveFlush(opening!)).toBeNull();
      expect(publisher.resyncReserved(opening!, { base: null })).toBeNull();
      throw new Error("initial unavailable");
    };
    expect(() => publisher.subscribeReserved({ connectionId: "reader" })).toThrow("initial unavailable");
    expect(publisher.reserveFlush(old)).toBe(first.reservation);
    expect(first.reservation!.commit()).toBe(true);
    expect(applyFrame(publisher.flush(old)!, applyFrame(first.frame!))).toEqual(publisher.getSnapshot());
    expect(publisher.hasPendingDelivery()).toBe(false);
  });

  it("初订时重物化只让旧端修复，新端已对齐不重发快照，终态仍可排空", () => {
    let rebuild = false;
    const publisher = new ConversationTopicPublisher("session-reservation", "epoch", {
      now: () => {
        if (rebuild) {
          rebuild = false;
          publisher.rehydrate([title(1)]);
        }
        return 1;
      },
    });
    const old = publisher.subscribeReserved({ connectionId: "old" });
    rebuild = true;
    const aligned = publisher.subscribeReserved({ connectionId: "new", base: { logEpoch: "epoch", seq: 1 } });
    expect(aligned.ack.mode).toBe("resume");
    expect(aligned.reservation).toBeNull();
    expect(publisher.reserveFlush(aligned.ack.subscriptionId)).toBeNull();
    expect(old.reservation!.commit()).toBe(false);
    const replacement = publisher.reserveFlush(old.ack.subscriptionId)!;
    expect(replacement.frame).toMatchObject({ toSeq: 1, payload: { kind: "snapshot" } });
    publisher.ingest(title(2));
    expect(replacement.commit()).toBe(true);
    for (const { ack } of [old, aligned]) {
      expect(publisher.flush(ack.subscriptionId)).toMatchObject({ fromSeq: 1, toSeq: 2, payload: { kind: "deltas" } });
    }
    expect(publisher.hasPendingAdmission()).toBe(false);
    expect(publisher.hasPendingDelivery()).toBe(false);
  });

  it("跳号不伪造连续区间；跨缺口只回快照，之后能从该水位继续", () => {
    const publisher = new ConversationTopicPublisher("session-reservation", "epoch");
    publisher.ingest(title(1));
    const { subscriptionId } = publisher.subscribe({ connectionId: "live" }).ack;
    publisher.ingest(title(3));
    expect(publisher.flush(subscriptionId)).toMatchObject({ toSeq: 3, payload: { kind: "snapshot" } });
    publisher.ingest(title(4));
    for (const seq of [1, 2, 2.5]) {
      expect(publisher.subscribe({ connectionId: "mobile", base: { logEpoch: "epoch", seq } }).ack.mode).toBe("snapshot");
    }
    const repaired = publisher.resyncReserved(subscriptionId, { base: { logEpoch: "epoch", seq: 3 } })!;
    expect(repaired.frame).toMatchObject({ fromSeq: 3, toSeq: 4, payload: { kind: "deltas" } });
    expect(repaired.reservation!.commit()).toBe(true);
  });

  it.each([{ subscriberBufferMaxOps: 0 }, { retentionBytes: 0 }, { retention: 0 }])(
    "回放和显式 repair 遵守窗口和订阅上界 %o",
    (options) => {
      const publisher = new ConversationTopicPublisher("session-reservation", "epoch", options);
      publisher.ingest(title(1));
      const base = { logEpoch: "epoch", seq: 1 };
      const { subscriptionId } = publisher.subscribe({ connectionId: "existing" }).ack;
      publisher.ingest(title(2));
      const initial = publisher.subscribe({ connectionId: "new", base });
      const recovery = publisher.resyncReserved(subscriptionId, { base })!;
      for (const result of [initial, recovery]) {
        expect(result.ack.mode).toBe("snapshot");
        expect(result.frame).toMatchObject({ toSeq: 2, payload: { kind: "snapshot" } });
      }
      expect(publisher.hasPendingAdmission(subscriptionId)).toBe(true);
      expect(recovery.reservation!.commit()).toBe(true);
      expect(publisher.hasPendingDelivery()).toBe(false);
    },
  );

  it("冷批次按同 owner 序号重放，不改变源数组、不漏前序、不重复追加", () => {
    const publisher = new ConversationTopicPublisher("session-reservation", "epoch");
    const start = {
      ...event(1, SessionEventType.TurnStarted, { turnNumber: 1, input: "go" }), turnId: "turn",
    } as SessionEvent;
    const chunk = (seq: number, delta: string) => ({
      ...event(seq, SessionEventType.ModelStreaming, { kind: "text_delta", delta, done: false }),
      turnId: start.turnId,
    }) as SessionEvent;
    const events = [chunk(3, "B"), start, chunk(2, "A"), chunk(2, "A")];
    publisher.rehydrate(events);
    expect(events.map((item) => item.sequenceNumber)).toEqual([3, 1, 2, 2]);
    expect(publisher.getSnapshot().rows.window.at(-1)).toMatchObject({ text: "AB" });
    publisher.ingest(chunk(2, "A"));
    const reader = publisher.subscribe({ connectionId: "desktop" });
    publisher.ingest(chunk(4, "C"));
    const live = applyFrame(publisher.flush(reader.ack.subscriptionId)!, applyFrame(reader.frame!));
    expect(live.rows.window.at(-1)).toMatchObject({ text: "ABC" });
    expect(live.seq).toBe(4);
  });

  it("初始化校验失败、旧 attempt 的迟到终态和重复终态都不能挪动当前基线", () => {
    const publisher = new ConversationTopicPublisher("session-reservation", "epoch");
    publisher.setRuntimeInitialization({ status: "initializing", attemptId: "first" });
    const reader = publisher.subscribeReserved({ connectionId: "reader" });
    const before = publisher.getSnapshot();
    expect(() => publisher.setRuntimeInitialization({ status: "initializing", attemptId: "" })).toThrow();
    expect(publisher.getSnapshot()).toBe(before);
    expect(publisher.reserveFlush(reader.ack.subscriptionId)).toBe(reader.reservation);
    publisher.setRuntimeInitialization({ status: "initializing", attemptId: "retry" });
    const active = publisher.getSnapshot();
    publisher.setRuntimeInitialization({ status: "ready", attemptId: "first" });
    expect(publisher.getSnapshot()).toBe(active);
    publisher.setRuntimeInitialization({ status: "ready", attemptId: "retry" });
    const ready = publisher.getSnapshot();
    publisher.setRuntimeInitialization({ status: "ready", attemptId: "retry" });
    expect(publisher.getSnapshot()).toBe(ready);
    expect(reader.reservation!.commit()).toBe(true);
    expect(applyFrame(publisher.flush(reader.ack.subscriptionId)!, applyFrame(reader.frame!))).toEqual(ready);
  });

  it("慢端恢复失败保留原预留，后继越界只让慢端取一次最新快照，断线不复活", () => {
    let fail = false;
    const publisher = new ConversationTopicPublisher("session-reservation", "epoch", {
      subscriberBufferMaxOps: 1,
      now: () => {
        if (fail) throw new Error("snapshot unavailable");
        return 10;
      },
    });
    const slow = publisher.subscribe({ connectionId: "mobile" }).ack.subscriptionId;
    const fast = publisher.subscribe({ connectionId: "desktop", deliveryProfile: "continuous" }).ack.subscriptionId;
    publisher.ingest(title(1));
    const online = publisher.reserveFlush(slow)!;
    expect(publisher.flush(fast)?.toSeq).toBe(1);
    fail = true;
    expect(() => publisher.resyncReserved(slow, { base: null })).toThrow("snapshot unavailable");
    fail = false;
    expect(publisher.reserveFlush(slow)).toBe(online);
    const recovery = publisher.resyncReserved(slow, { base: null })!;
    publisher.ingest({
      ...event(2, SessionEventType.TurnStarted, { turnNumber: 1, input: "go" }), turnId: "turn",
    } as SessionEvent);
    expect(publisher.flush(fast)?.toSeq).toBe(2);
    publisher.ingest(title(3));
    expect(publisher.flush(fast)?.payload.kind).toBe("deltas");
    expect(recovery.rollback()).toBe(true);
    expect(recovery.reservation!.commit()).toBe(false);
    expect(publisher.reserveFlush(slow)).toBe(online);
    expect(online.commit()).toBe(true);
    expect(publisher.hasPendingAdmission()).toBe(false);
    expect(publisher.hasPendingDelivery(slow)).toBe(true);
    fail = true;
    expect(() => publisher.reserveFlush(slow)).toThrow("snapshot unavailable");
    expect(publisher.hasPendingAdmission()).toBe(false);
    fail = false;
    const retry = publisher.reserveFlush(slow)!;
    expect(retry.frame).toMatchObject({ toSeq: 3, payload: { kind: "snapshot" } });
    expect(retry.logicalFrameOrdinal).toBeGreaterThan(recovery.reservation!.logicalFrameOrdinal);
    publisher.unsubscribeConnection("mobile");
    expect(retry.commit()).toBe(false);
    expect(publisher.hasPendingDelivery()).toBe(false);
    publisher.ingest(title(4));
    expect(publisher.flush(fast)).toMatchObject({ fromSeq: 3, toSeq: 4, payload: { kind: "deltas" } });
  });

  it("关闭同时释放未提交的初始帧引用和其后积压，不等待外部句柄释放", () => {
    class ObservedPublisher extends ConversationTopicPublisher {
      current(id: string) {
        return this.subscriptions.get(id)!;
      }
    }
    const publisher = new ObservedPublisher("session-reservation", "epoch");
    const initial = publisher.subscribeReserved({ connectionId: "phone" });
    const pending = publisher.current(initial.ack.subscriptionId);
    publisher.ingest(title(1));
    expect(pending.buffer.length).toBeGreaterThan(0);
    publisher.dispose();
    expect(pending.buffer).toHaveLength(0);
    expect(pending.inFlight).toBeNull();
    expect(initial.reservation!.commit()).toBe(false);
    expect(initial.rollback()).toBe(false);
    expect(publisher.hasPendingAdmission()).toBe(false);
    expect(publisher.hasPendingDelivery()).toBe(false);
  });

  it("快照已 reserve 时继续积压有界后继，不因一条新事件再次整份快照", () => {
    const publisher = new ConversationTopicPublisher("session-reservation", "epoch", {
      subscriberBufferMaxOps: 1,
    });
    const { subscriptionId } = publisher.subscribe({ connectionId: "slow" }).ack;
    publisher.ingest({
      ...event(1, SessionEventType.TurnStarted, { turnNumber: 1, input: "go" }),
      turnId: "turn",
    } as SessionEvent);
    const snapshotFrame = publisher.reserveFlush(subscriptionId)!;
    expect(snapshotFrame.frame.payload.kind).toBe("snapshot");
    publisher.ingest(title(2));
    expect(publisher.reserveFlush(subscriptionId)).toBe(snapshotFrame);
    expect(snapshotFrame.commit()).toBe(true);
    expect(publisher.flush(subscriptionId)).toMatchObject({
      fromSeq: 1, toSeq: 2, payload: { kind: "deltas" },
    });
    expect(publisher.hasPendingDelivery()).toBe(false);
  });

  it("投影能力变化不用旧 base，替换失败时不能用空 delta 吞掉旧订阅缺的事件", () => {
    const publisher = new ConversationTopicPublisher("session-reservation", "epoch");
    publisher.ingest(title(1));
    const first = publisher.subscribe({ connectionId: "reader" });
    const replacement = publisher.subscribeReserved({
      connectionId: "reader", deliveryProfile: "continuous", base: { logEpoch: "epoch", seq: 1 },
    });
    expect(replacement.ack.mode).toBe("snapshot");
    publisher.ingest(title(2));
    expect(replacement.rollback()).toBe(true);
    expect(replacement.reservation!.commit()).toBe(false);
    expect(applyFrame(publisher.flush(first.ack.subscriptionId)!, applyFrame(first.frame!))).toEqual(
      publisher.getSnapshot(),
    );
  });

  it("更短历史重物化使旧句柄、旧水位失效，重复冷事件不重复计数", () => {
    const publisher = new ConversationTopicPublisher("session-reservation", "epoch");
    publisher.ingest(title(1));
    publisher.ingest(title(2));
    publisher.ingest(title(3));
    publisher.ingest(title(4));
    const first = publisher.subscribeReserved({ connectionId: "reader" });
    const base = { logEpoch: "epoch", seq: 4 };
    const start = {
      ...event(1, SessionEventType.TurnStarted, { turnNumber: 1, input: "go" }),
      turnId: "turn",
    } as SessionEvent;
    const stream = {
      ...event(2, SessionEventType.ModelStreaming, { kind: "text_delta", delta: "once", done: false }),
      turnId: start.turnId,
    } as SessionEvent;
    publisher.rehydrate([start, stream, stream]);
    expect(first.reservation!.commit()).toBe(false);
    const refreshed = publisher.flush(first.ack.subscriptionId)!;
    expect(refreshed.payload.kind).toBe("snapshot");
    expect(refreshed.toSeq).toBeGreaterThan(base.seq);
    expect(publisher.subscribe({ connectionId: "new", base }).ack.mode).toBe("snapshot");
    expect(publisher.getSnapshot().rows.window.at(-1)).toMatchObject({ kind: "assistantText", text: "once" });
  });
});

describe("V4 subscription generations and local drain", () => {
  const topics = {
    conversation(now?: () => number) {
      const publisher = new ConversationTopicPublisher("session-reservation", "epoch", { now });
      return {
        publisher,
        subscribe: (connectionId: string) => {
          const result = publisher.subscribeReserved({ connectionId });
          return { ...result.ack, ...result };
        },
        advance: () => publisher.ingest(title(1)),
      };
    },
    index(now?: () => number) {
      const publisher = new SessionsIndexPublisher("workspace", "epoch", now);
      return {
        publisher,
        subscribe: (id: string) => publisher.subscribeReserved(id),
        advance: () => publisher.ingestConversation(snapshot("s"), { createdAt: 1, lastActivityAt: 1 }),
      };
    },
    config(now?: () => number) {
      const publisher = new WorkspaceConfigPublisher("workspace", "epoch", now);
      return {
        publisher,
        subscribe: (id: string) => publisher.subscribeReserved(id),
        advance: () => publisher.publish(CONFIG_B),
      };
    },
  };

  it("配置日志按 UTF-8 字节裁剪，只让落后端回快照；修复在途的新配置仍可续流", () => {
    const publisher = new WorkspaceConfigPublisher("workspace", "epoch");
    const slow = publisher.subscribe("slow");
    const fast = publisher.subscribe("fast");
    for (const name of ["a", "b"]) {
      publisher.publish({
        configOptions: [],
        slashCommands: [{ name, description: "字".repeat(180_000), source: "builtin" }],
      });
      expect(publisher.flush(fast.subscriptionId)?.payload.kind).toBe("deltas");
    }
    const repair = publisher.resyncReserved(slow.subscriptionId, { base: { logEpoch: "epoch", seq: 0 } })!;
    expect(repair.mode).toBe("snapshot");
    expect(repair.reservation?.frame.toSeq).toBe(2);
    publisher.publish(CONFIG_B);
    expect(repair.reservation?.commit()).toBe(true);
    expect(publisher.flush(slow.subscriptionId)).toMatchObject({
      fromSeq: 2,
      toSeq: 3,
      payload: { kind: "deltas", deltas: [{ op: "config.updated", config: CONFIG_B }] },
    });
  });

  it("构帧时同步回入的新事实不能只有水位没有内容，也不能在断线后留下预留", () => {
    let onClock: (() => void) | undefined;
    const publisher = new ConversationTopicPublisher("session-reservation", "epoch", {
      now: () => {
        const action = onClock;
        onClock = undefined;
        action?.();
        return 1;
      },
    });
    const first = publisher.subscribe({ connectionId: "reader" });
    publisher.ingest(title(1));
    onClock = () => publisher.ingest(title(2));
    const id = first.ack.subscriptionId;
    const frame = publisher.flush(id)!;
    expect(applyFrame(frame, applyFrame(first.frame!))).toEqual(publisher.getSnapshot());
    expect(frame.toSeq).toBe(2);
    publisher.ingest(title(3));
    onClock = () => publisher.unsubscribeConnection("reader");
    expect(publisher.reserveFlush(id)).toBeNull();
    expect(publisher.hasPendingAdmission()).toBe(false);
  });

  it("自动快照超过逻辑帧上限不占 admission，配置缩回后从最新快照收口", () => {
    const publisher = new WorkspaceConfigPublisher("workspace", "epoch");
    const { subscriptionId } = publisher.subscribe("reader");
    publisher.publish({
      configOptions: [],
      slashCommands: [{ name: "large", description: "x".repeat(PROTOCOL_V4_LIMITS.logicalFrameAssemblyMaxBytes), source: "builtin" }],
    });
    expect(() => publisher.reserveFlush(subscriptionId)).toThrow("proto.frameAssemblyTooLarge");
    expect(publisher.hasPendingAdmission()).toBe(false);
    expect(publisher.hasPendingDelivery()).toBe(true);
    publisher.publish(CONFIG_B);
    const repaired = publisher.reserveFlush(subscriptionId)!;
    expect(repaired.logicalFrameOrdinal).toBe(2);
    expect(repaired.frame).toMatchObject({ toSeq: 2, payload: { kind: "snapshot", snapshot: { config: CONFIG_B } } });
    expect(repaired.commit()).toBe(true);
    expect(publisher.hasPendingDelivery()).toBe(false);
  });

  it("配置按最后整键合并，复用外部对象不改写旧帧与保留窗", () => {
    const publisher = new WorkspaceConfigPublisher("workspace", "epoch");
    const config = structuredClone(CONFIG_B);
    const fast = publisher.subscribe("fast");
    const slow = publisher.subscribe("slow");
    publisher.publish(config);
    const reserved = publisher.reserveFlush(fast.subscriptionId)!;
    const captured = JSON.stringify(reserved.frame);
    config.configOptions.length = 0;
    expect(publisher.publish(config)).toBe(true);
    expect(JSON.stringify(reserved.frame)).toBe(captured);
    expect(reserved.commit()).toBe(true);
    expect(publisher.flush(fast.subscriptionId)).toMatchObject({ fromSeq: 1, toSeq: 2 });
    const expected = { kind: "deltas", deltas: [{ op: "config.updated", config: CONFIG_A }] };
    expect(publisher.flush(slow.subscriptionId)?.payload).toEqual(expected);
    const base = { logEpoch: "epoch", seq: 0 };
    expect(publisher.subscribe("new", base).frame?.payload).toEqual(expected);
    const repair = publisher.resyncReserved(slow.subscriptionId, { base })!;
    expect(repair.frame?.payload).toEqual(expected);
    expect(repair.rollback()).toBe(true);
    expect(publisher.hasPendingAdmission()).toBe(false);
  });

  it("索引只比较同源水位，按最后出现顺序合并，删除不被先前 upsert 抵消", () => {
    const publisher = new SessionsIndexPublisher("workspace", "index");
    const reader = publisher.subscribe("reader");
    const a = snapshot("a");
    const meta = { createdAt: 1, lastActivityAt: 2 };
    expect(() => publisher.ingestConversation({ ...a, seq: Infinity }, meta)).toThrow(RangeError);
    const seed = {
      ...meta, sessionId: "missing", workspaceId: "workspace", title: "seed",
      phase: "draft" as const, sessionEnded: false, hasBackgroundWork: false,
    };
    const bad = { ...seed, sessionId: "bad", circular: {} };
    bad.circular = bad;
    expect(() => publisher.mergeMissingStoredSummaries([seed, bad])).toThrow();
    expect(publisher.seq).toBe(0);
    expect(publisher.subscribe("probe").frame?.payload).toMatchObject({ snapshot: { sessions: [] } });
    expect(publisher.ingestConversation(a, meta)).toBe(true);
    expect(publisher.ingestConversation(snapshot("b"), meta)).toBe(true);
    expect(publisher.ingestConversation({ ...a, seq: 4 }, meta)).toBe(false);
    expect(publisher.ingestConversation({ ...a, seq: 3 }, { ...meta, lastActivityAt: 3 })).toBe(false);
    expect(publisher.ingestConversation({ ...a, logEpoch: "new" }, { ...meta, lastActivityAt: 4 })).toBe(true);
    expect(publisher.removeSession("b")).toBe(true);
    expect(publisher.flush(reader.subscriptionId)).toMatchObject({
      fromSeq: 0, toSeq: 4,
      payload: { kind: "deltas", deltas: [
        { op: "session.upserted", session: { sessionId: "a", lastActivityAt: 4 } },
        { op: "session.removed", sessionId: "b" },
      ] },
    });
  });

  it("索引 500/501 按合并后 op 裁决，慢端、初订和修复不能绕开上限", () => {
    const publisher = new SessionsIndexPublisher("workspace", "index");
    const fast = publisher.subscribe("fast");
    const slow = publisher.subscribe("slow");
    const summaries = Array.from({ length: 501 }, (_, index) => ({
      sessionId: `s-${index}`, workspaceId: "workspace", title: "original", phase: "completedSuccess" as const,
      sessionEnded: true, hasBackgroundWork: false, createdAt: 1, lastActivityAt: 2,
    }));
    publisher.mergeMissingStoredSummaries(summaries.slice(0, 500));
    const accepted = publisher.reserveFlush(fast.subscriptionId)!;
    expect(accepted.frame.payload.kind).toBe("deltas");
    summaries[0]!.title = "mutated";
    publisher.mergeMissingStoredSummaries(summaries.slice(500));
    expect(accepted.commit()).toBe(true);
    expect(publisher.flush(fast.subscriptionId)).toMatchObject({ fromSeq: 500, toSeq: 501, payload: { kind: "deltas" } });
    const base = { logEpoch: "index", seq: 0 };
    const initial = publisher.subscribe("new", base);
    const repair = publisher.resyncReserved(fast.subscriptionId, { base })!;
    for (const frame of [initial.frame, repair.frame, publisher.flush(slow.subscriptionId)]) {
      expect(frame?.payload.kind).toBe("snapshot");
      if (frame?.payload.kind === "snapshot") expect(frame.payload.snapshot.sessions[0]?.title).toBe("original");
    }
    expect(repair.reservation!.commit()).toBe(true);
    expect(publisher.hasPendingDelivery()).toBe(false);
  });

  for (const [name, setup] of Object.entries(topics)) {
    it(`${name}: 内层替换构造失败交还初订槽，回入的增量只进初帧一次`, () => {
      let onClock: (() => void) | undefined;
      const { publisher, subscribe, advance } = setup(() => {
        const action = onClock;
        onClock = undefined;
        action?.();
        return 1;
      });
      onClock = () => {
        const [opening] = publisher.subscriptionIds();
        onClock = () => {
          advance();
          throw new Error("nested initial failed");
        };
        expect(() => subscribe("reader")).toThrow("nested initial failed");
        expect(publisher.subscriptionIds()).toEqual([opening]);
        expect(publisher.reserveFlush(opening!)).toBeNull();
      };
      const initial = subscribe("reader");
      expect(initial.frame).toMatchObject({ fromSeq: 0, toSeq: 1, payload: { kind: "snapshot" } });
      expect(initial.reservation!.commit()).toBe(true);
      expect(publisher.hasPendingDelivery()).toBe(false);
    });

    it(`${name}: 已退出的外层构造不能被内层迟到 rollback 恢复成幽灵订阅`, () => {
      let onClock: (() => void) | undefined;
      const { publisher, subscribe } = setup(() => {
        const action = onClock;
        onClock = undefined;
        action?.();
        return 1;
      });
      let replacement!: ReturnType<typeof subscribe>;
      onClock = () => { replacement = subscribe("reader"); };
      expect(() => subscribe("reader")).toThrow("fault.subscription.notOwned");
      expect(replacement.rollback()).toBe(true);
      expect(replacement.reservation!.commit()).toBe(false);
      expect(publisher.hasSubscribers()).toBe(false);
      expect(publisher.hasPendingAdmission()).toBe(false);
    });

    it(`${name}: 非有限时钟不消费 ordinal，不丢旧 owner、在途帧或后继水位`, () => {
      let time = 1;
      const { publisher, subscribe, advance } = setup(() => time);
      const first = subscribe("reader");
      const id = first.subscriptionId;
      advance();
      time = Number.NaN;
      expect(() => subscribe("reader")).toThrow(RangeError);
      expect(() => publisher.resyncReserved(id, { base: null })).toThrow(RangeError);
      expect(publisher.reserveFlush(id)).toBe(first.reservation);
      expect(first.reservation!.commit()).toBe(true);
      time = Infinity;
      expect(() => publisher.reserveFlush(id)).toThrow(RangeError);
      expect(publisher.hasPendingAdmission()).toBe(false);
      expect(publisher.hasPendingDelivery(id)).toBe(true);
      time = 2;
      const next = publisher.reserveFlush(id)!;
      expect(next).toMatchObject({ logicalFrameOrdinal: 2, frame: { fromSeq: 0, toSeq: 1, sentAt: 2 } });
      expect(next.commit()).toBe(true);
      expect(publisher.hasPendingDelivery()).toBe(false);
    });

    it.each([true, false])(`${name}: 回入的新 repair 优先，外层不能覆盖已占用的 ordinal（commit=%s）`, (commit) => {
      let onClock: (() => void) | undefined;
      const { publisher, subscribe, advance } = setup(() => {
        const action = onClock;
        onClock = undefined;
        action?.();
        return 1;
      });
      const first = subscribe("reader");
      const sibling = subscribe("sibling");
      const id = first.subscriptionId;
      expect(first.reservation!.commit()).toBe(true);
      advance();
      const stale = publisher.reserveFlush(id)!;
      onClock = () => {
        const newer = publisher.resyncReserved(id, { base: { logEpoch: "epoch", seq: 0 } })!;
        expect(newer.reservation).toMatchObject({ deliveryKind: "recovery", logicalFrameOrdinal: 3 });
        if (commit) expect(newer.reservation!.commit()).toBe(true);
      };
      expect(publisher.resyncReserved(id, { base: null })).toBeNull();
      expect(stale.commit()).toBe(false);
      expect(publisher.hasPendingAdmission(id)).toBe(!commit);
      const active = publisher.reserveFlush(id);
      if (commit) expect(active).toBeNull();
      else expect(active).toMatchObject({ logicalFrameOrdinal: 3, frame: { fromSeq: 0, toSeq: 1 } });
      publisher.unsubscribeConnection("reader");
      expect(active?.commit() ?? false).toBe(false);
      expect(publisher.reserveFlush(sibling.subscriptionId)).toBe(sibling.reservation);
      publisher.dispose();
      expect(sibling.reservation!.commit()).toBe(false);
      expect(publisher.hasPendingAdmission()).toBe(false);
      expect(publisher.hasPendingDelivery()).toBe(false);
    });

    it(`${name}: 初帧构造中断线重挂，旧构造不得覆盖新 owner 或泄漏 admission`, () => {
      let onClock: (() => void) | undefined;
      const { publisher, subscribe, advance } = setup(() => {
        const action = onClock;
        onClock = undefined;
        action?.();
        return 1;
      });
      const previous = subscribe("reader");
      let current!: ReturnType<typeof subscribe>;
      onClock = () => {
        publisher.unsubscribeConnection("reader");
        current = subscribe("reader");
        advance();
      };
      expect(() => subscribe("reader")).toThrow("fault.subscription.notOwned");
      expect(previous.reservation!.commit()).toBe(false);
      expect(previous.rollback()).toBe(false);
      expect(publisher.subscriptionIds()).toEqual([current.subscriptionId]);
      expect(publisher.reserveFlush(current.subscriptionId)).toBe(current.reservation);
      expect(current.reservation!.commit()).toBe(true);
      const online = publisher.reserveFlush(current.subscriptionId)!;
      expect(online).toMatchObject({ deliveryKind: "online", frame: { fromSeq: 0, toSeq: 1 } });
      expect(online.commit()).toBe(true);
      expect(publisher.hasPendingDelivery()).toBe(false);
    });
    it(`${name}: 读帧不是入队，恢复断线后旧句柄不能摘掉复用连接的新订阅`, () => {
      const { publisher, subscribe, advance } = setup();
      const first = subscribe("reader");
      expect(first.frame).toBe(first.reservation!.frame);
      expect(publisher.hasPendingAdmission()).toBe(true);
      expect(first.rollback()).toBe(true);
      expect(publisher.hasPendingAdmission()).toBe(false);
      const next = subscribe("reader");
      expect(next.reservation!.commit()).toBe(true);
      advance();
      const online = publisher.reserveFlush(next.subscriptionId)!;
      const repair = publisher.resyncReserved(next.subscriptionId, { base: null })!;
      expect(repair.frame).toBe(repair.reservation!.frame);
      expect(publisher.reserveFlush(next.subscriptionId)).toBe(repair.reservation);
      publisher.unsubscribeConnection("reader");
      expect(publisher.hasPendingAdmission()).toBe(false);
      const reconnected = subscribe("reader");
      expect(repair.rollback()).toBe(false);
      expect(online.commit()).toBe(false);
      expect(repair.reservation!.commit()).toBe(false);
      expect(publisher.subscriptionIds()).toEqual([reconnected.subscriptionId]);
      expect(reconnected.reservation!.commit()).toBe(true);
      expect(publisher.hasPendingDelivery()).toBe(false);
    });

    it(`${name}: 已提交的替换不能借下一笔在途 reservation 回滚；断开只摘本连接`, () => {
      const { publisher, subscribe, advance } = setup();
      const original = subscribe("reader");
      const next = subscribe("reader");
      const sibling = subscribe("sibling");
      expect(original.reservation!.commit()).toBe(false);
      expect(next.reservation!.commit()).toBe(true);
      advance();
      expect(publisher.hasPendingDelivery(next.subscriptionId)).toBe(true);
      expect(publisher.hasPendingAdmission(next.subscriptionId)).toBe(false);
      const online = publisher.reserveFlush(next.subscriptionId)!;
      expect(next.rollback()).toBe(false);
      expect(publisher.hasPendingAdmission(next.subscriptionId)).toBe(true);
      publisher.unsubscribeConnection("reader");
      expect(online.commit()).toBe(false);
      expect(publisher.hasPendingDelivery(next.subscriptionId)).toBe(false);
      expect(sibling.reservation!.commit()).toBe(true);
      expect(publisher.hasPendingAdmission()).toBe(false);
      expect(publisher.hasPendingDelivery()).toBe(true);
      expect(publisher.reserveFlush(sibling.subscriptionId)?.commit()).toBe(true);
      expect(publisher.hasPendingDelivery()).toBe(false);
      expect(publisher.hasSubscribers()).toBe(true);
    });

    it(`${name}: dispose 封闭旧 publisher 的所有 admission 与迟到回滚`, () => {
      const { publisher, subscribe, advance } = setup();
      const old = subscribe("reader");
      const pending = subscribe("reader");
      publisher.dispose();
      publisher.dispose();
      expect(old.reservation!.commit()).toBe(false);
      expect(pending.rollback()).toBe(false);
      expect(pending.reservation!.commit()).toBe(false);
      expect(publisher.hasSubscribers()).toBe(false);
      expect(publisher.hasPendingDelivery()).toBe(false);
      expect(publisher.hasPendingAdmission()).toBe(false);
      expect(() => subscribe("reader")).toThrow("fault.gateway.disposed");
      expect(advance).toThrow("fault.gateway.disposed");
    });
  }
});

describe("V4 index snapshot lifecycle", () => {
  it("同 workspace 同步重入仍按登记顺序执行，快照失败不堵重试，也不堵另一 workspace", async () => {
    const registry = new SessionsIndexPublisherRegistry();
    const order: string[] = [];
    const firstLoad = Promise.withResolvers<SessionsIndexPublisher>();
    const index = new SessionsIndexPublisher("a", "epoch");
    let second!: Promise<SessionsIndexPublisher>;
    const first = registry.runExclusive("a", () => {
      order.push("first");
      second = registry.runExclusive("a", async () => {
        order.push("second");
        registry.set("a", index);
        return index;
      });
      return firstLoad.promise;
    });
    const third = registry.runExclusive("a", async () => {
      order.push("third");
      return registry.get("a")!;
    });
    await registry.runExclusive("b", async () => {
      order.push("other");
      return new SessionsIndexPublisher("b", "epoch");
    });
    expect(order).toEqual(["first", "other"]);
    firstLoad.reject(new Error("read failed"));
    await expect(first).rejects.toThrow("read failed");
    await expect(second).resolves.toBe(index);
    await expect(third).resolves.toBe(index);
    expect(order).toEqual(["first", "other", "second", "third"]);
  });

  it("同 workspace 换代后迟到的读取不冒充新 owner 的成功", async () => {
    const registry = new SessionsIndexPublisherRegistry();
    const old = new SessionsIndexPublisher("workspace", "old");
    const current = new SessionsIndexPublisher("workspace", "current");
    registry.set("workspace", old);
    const held = old.subscribeReserved("reader");
    const load = Promise.withResolvers<SessionsIndexPublisher>();
    const reading = registry.runExclusive("workspace", () => load.promise);
    registry.set("workspace", current);
    load.resolve(old);
    await expect(reading).rejects.toThrow("fault.gateway.disposed");
    expect(held.reservation!.commit()).toBe(false);
    expect(registry.get("workspace")).toBe(current);
    expect(current.subscribeReserved("reader").reservation!.commit()).toBe(true);
  });

  it("销毁立即结算在读与排队请求，迟到快照不能发布或保留 admission", async () => {
    const registry = new SessionsIndexPublisherRegistry();
    const late = new SessionsIndexPublisher("workspace", "late");
    const initial = late.subscribeReserved("reader");
    const load = Promise.withResolvers<SessionsIndexPublisher>();
    const reading = registry.runExclusive("workspace", () => load.promise);
    let started = false;
    const queued = registry.runExclusive("workspace", async () => {
      started = true;
      return late;
    });
    registry.dispose();
    await Promise.all([reading, queued].map((result) => expect(result).rejects.toThrow("fault.gateway.disposed")));
    load.resolve(late);
    await load.promise;
    expect(started).toBe(false);
    expect(initial.reservation!.commit()).toBe(false);
    expect(late.hasPendingAdmission()).toBe(false);
    expect(registry.get("workspace")).toBeUndefined();
  });
});

describe("V4 topic publisher non-destructive reservation", () => {
  it("conversation retry 保持同 logical id/content，新事件进入下一 reservation", () => {
    const publisher = new ConversationTopicPublisher("session-reservation", "epoch", {
      now: () => 1,
    });
    publisher.ingest(
      event(1, SessionEventType.SessionCreated, {
        mode: "default",
        contextWindow: 200_000,
      }),
    );
    const subscribed = publisher.subscribeReserved({ connectionId: "connection" });
    const initial = subscribed.reservation!;
    publisher.ingest(
      event(2, SessionEventType.SessionTitleUpdated, {
        title: "updated",
        source: "custom",
      }),
    );

    expect(publisher.reserveFlush(subscribed.ack.subscriptionId)).toBe(initial);
    expect(initial.commit()).toBe(true);
    const next = publisher.reserveFlush(subscribed.ack.subscriptionId)!;
    expect(next.logicalFrameId).not.toBe(initial.logicalFrameId);
    expect(next.frame.fromSeq).toBe(initial.frame.toSeq);
    expect(next.frame.toSeq).toBe(2);
  });

  it("conversation unsubscribe/re-subscribe 后旧 reservation commit 返回 false", () => {
    const publisher = new ConversationTopicPublisher("session-reservation", "epoch");
    const first = publisher.subscribeReserved({ connectionId: "connection" });
    const stale = first.reservation!;
    const replacement = publisher.subscribeReserved({ connectionId: "connection" });
    expect(replacement.ack.subscriptionId).not.toBe(first.ack.subscriptionId);
    expect(stale.commit()).toBe(false);
    expect(publisher.reserveFlush(first.ack.subscriptionId)).toBeNull();
  });

  it("conversation replacement rollback 恢复旧 owner 与后续 flush", () => {
    const publisher = new ConversationTopicPublisher("session-reservation", "epoch");
    const first = publisher.subscribeReserved({ connectionId: "connection" });
    expect(first.reservation?.commit()).toBe(true);
    const replacement = publisher.subscribeReserved({ connectionId: "connection" });
    expect(replacement.rollback()).toBe(true);
    expect(publisher.hasSubscription(first.ack.subscriptionId, "connection")).toBe(true);
    publisher.ingest(
      event(1, SessionEventType.SessionTitleUpdated, { title: "still-live", source: "custom" }),
    );
    expect(publisher.reserveFlush(first.ack.subscriptionId)?.frame.toSeq).toBe(1);
  });

  it("sessions-index reservation retry/concurrent ingest/stale commit 全守恒", () => {
    const publisher = new SessionsIndexPublisher("workspace", "epoch", () => 1);
    publisher.ingestConversation(snapshot("session-a"), { createdAt: 1, lastActivityAt: 1 });
    const first = publisher.subscribeReserved("connection");
    const initial = first.reservation!;
    publisher.ingestConversation(snapshot("session-b"), { createdAt: 2, lastActivityAt: 2 });
    expect(publisher.reserveFlush(first.subscriptionId)).toBe(initial);
    expect(initial.commit()).toBe(true);
    const next = publisher.reserveFlush(first.subscriptionId)!;
    expect(next.frame.fromSeq).toBe(initial.frame.toSeq);
    expect(next.frame.toSeq).toBe(publisher.seq);

    const stale = next;
    publisher.subscribeReserved("connection");
    expect(stale.commit()).toBe(false);
  });

  it("sessions-index replacement rollback 恢复旧 owner", () => {
    const publisher = new SessionsIndexPublisher("workspace", "epoch", () => 1);
    const first = publisher.subscribeReserved("connection");
    expect(first.reservation?.commit()).toBe(true);
    const replacement = publisher.subscribeReserved("connection");
    expect(replacement.rollback()).toBe(true);
    expect(publisher.subscriptionIds()).toEqual([first.subscriptionId]);
    publisher.ingestConversation(snapshot("session-after-rollback"), {
      createdAt: 1,
      lastActivityAt: 1,
    });
    expect(publisher.reserveFlush(first.subscriptionId)).not.toBeNull();
  });

  it("workspace-config reservation retry/concurrent publish/stale commit 全守恒", () => {
    const publisher = new WorkspaceConfigPublisher("workspace", "epoch", () => 1);
    publisher.publish(CONFIG_A);
    const first = publisher.subscribeReserved("connection");
    const initial = first.reservation!;
    publisher.publish(CONFIG_B);
    expect(publisher.reserveFlush(first.subscriptionId)).toBe(initial);
    expect(initial.commit()).toBe(true);
    const next = publisher.reserveFlush(first.subscriptionId)!;
    expect(next.frame.payload.kind).toBe("deltas");
    expect(next.frame.fromSeq).toBe(initial.frame.toSeq);

    publisher.unsubscribe(first.subscriptionId, "connection");
    expect(next.commit()).toBe(false);
  });

  it("workspace-config 序列化失败不推进 topic 水位，修复后仍从原水位恢复输出", () => {
    const publisher = new WorkspaceConfigPublisher("workspace", "epoch", () => 1);
    const reader = publisher.subscribe("reader");
    const invalid = {
      configOptions: [],
      slashCommands: [],
    } as WorkspaceConfigState & { circular?: unknown };
    invalid.circular = invalid;

    expect(() => publisher.publish(invalid)).toThrow();
    expect(publisher.seq).toBe(0);
    expect(publisher.getState()).toEqual(CONFIG_A);
    expect(publisher.hasPendingDelivery(reader.subscriptionId)).toBe(false);

    publisher.publish(CONFIG_B);
    expect(publisher.flush(reader.subscriptionId)).toMatchObject({
      fromSeq: 0,
      toSeq: 1,
      payload: { kind: "deltas" },
    });
    expect(publisher.seq).toBe(1);
  });
});

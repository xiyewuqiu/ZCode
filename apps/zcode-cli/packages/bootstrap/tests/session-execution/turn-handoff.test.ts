import {
  createEventId,
  createTraceId,
  createTurnId,
  type SessionEvent,
  SessionEventType,
} from "@zcode/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  acquireSessionResidencyFinalization,
  captureSessionExecutionTarget,
  observeSessionTurnStart,
  prepareSessionPrompt,
  readSessionExecution,
  runWithSessionResidencyFinalization,
  type SessionExecutionOwner,
} from "../../src/session-execution/index.js";
import { startPromptTurn } from "../../src/zcode-protocol-v4/commands/prompt-turn.js";
import type { V4SessionRecordView } from "../../src/zcode-protocol-v4/commands/types.js";
import { ConversationV4Gateway } from "../../src/zcode-protocol-v4/index.js";

function fixture() {
  const runtime = {
    getActiveTurnInfo: vi.fn<() => { turnId: string } | undefined>(),
    getActiveForegroundExecutionId: vi.fn<() => string | undefined>(),
  };
  const owner: SessionExecutionOwner = {
    app: { sessionId: "session", runtime } as unknown as SessionExecutionOwner["app"],
  };
  const registered = () => true;
  const capture = () => captureSessionExecutionTarget(owner, registered);
  const prepare = (automationId: string) => prepareSessionPrompt(owner, registered, {
    automationId, controller: owner.activeAbortController,
  });
  return { owner, runtime, capture, prepare };
}

const drained = async () => {};

describe("同一 record 的执行交接", () => {
  it("先准备的输入最后真正启动，只认 Core 当前 turn，空闲后不接收夹在中间的迟到回执", async () => {
    const { owner, runtime, capture, prepare } = fixture();
    owner.activeAutomationId = "baseline";
    const slow = prepare("slow");
    const late = prepare("late");
    const fast = prepare("fast");
    runtime.getActiveTurnInfo.mockReturnValue({ turnId: "fast" });
    expect(fast.started("fast")?.turnNumber).toBe(1);
    const stale = capture();
    runtime.getActiveTurnInfo.mockReturnValue({ turnId: "slow" });
    const current = slow.started("slow");
    expect(current).toMatchObject({ turnId: "slow", turnNumber: 2 });
    expect(slow.started("slow")).toBe(current);
    expect(owner.activeAutomationId).toBe("slow");
    expect(stale.isCurrent()).toBe(false);
    runtime.getActiveTurnInfo.mockReturnValue(undefined);
    expect(late.started("late")).toBeUndefined();
    const publish = vi.fn(drained);
    await Promise.all([fast.finalize(publish, drained), late.finalize(publish, drained)]);
    expect(publish).not.toHaveBeenCalled();
    expect(owner.activeAutomationId).toBe("slow");
    await slow.finalize(publish, drained);
    expect(publish).toHaveBeenCalledOnce();
    expect(readSessionExecution(owner)).toBe(current);
    expect(owner.activeAutomationId).toBe("baseline");
  });

  it("Core 已有在飞 turn 但尚无前台标识，准备或拒绝都不能借用其归因", async () => {
    const { owner, runtime, prepare } = fixture();
    owner.activeAutomationId = "core";
    runtime.getActiveTurnInfo.mockReturnValue({ turnId: "core" });
    const pending = prepare("pending");
    expect(owner.activeAutomationId).toBe("core");
    await pending.finalize(undefined, drained);
    expect(readSessionExecution(owner)).toBeUndefined();
    expect(owner.activeAutomationId).toBe("core");
  });

  it.each(["controller", "turn", "foreground"])("观察到 %s 改变时，同代所有旧 Stop 都失效", (field) => {
    const { owner, runtime, capture } = fixture();
    const original = new AbortController();
    owner.activeAbortController = original;
    const first = capture();
    const sibling = capture();
    if (field === "controller") owner.activeAbortController = new AbortController();
    if (field === "turn") runtime.getActiveTurnInfo.mockReturnValue({ turnId: "next" });
    if (field === "foreground") runtime.getActiveForegroundExecutionId.mockReturnValue("next");
    expect(first.isCurrent()).toBe(false);
    owner.activeAbortController = original;
    runtime.getActiveTurnInfo.mockReturnValue(undefined);
    runtime.getActiveForegroundExecutionId.mockReturnValue(undefined);
    expect(sibling.abort(new Error("stale"))).toBe(false);
    expect(original.signal.aborted).toBe(false);
    expect(capture().abort(new Error("current"))).toBe(true);
  });

  it.each(["success", "failure"])("真实执行 %s 后、legacy 调 finalize 前旧 controller 已不可取消", async (result) => {
    const { owner, capture, prepare } = fixture();
    const controller = new AbortController();
    owner.activeAbortController = controller;
    const scope = prepare("legacy");
    const done = Promise.withResolvers<void>();
    scope.started("a", done.promise);
    const stop = capture();
    if (result === "success") done.resolve();
    else done.reject(new Error("execution"));
    await Promise.allSettled([done.promise]);
    expect(stop.isCurrent()).toBe(false);
    expect(capture().abort(new Error("late"))).toBe(false);
    expect(controller.signal.aborted).toBe(false);
    await scope.finalize(undefined, drained);
    expect(owner.activeAbortController).toBeUndefined();
  });

  it("发布前最后一次判断同步观察到实时开轮，不发布旧终态，仍排空", async () => {
    const { owner, runtime, prepare } = fixture();
    const scope = prepare("old");
    scope.started("a");
    runtime.getActiveTurnInfo.mockImplementationOnce(() => {
      observeSessionTurnStart(owner, owner.app.runtime, {
        sessionId: owner.app.sessionId, type: SessionEventType.TurnStarted, sequenceNumber: 1,
      });
      return undefined;
    });
    const publish = vi.fn(drained);
    const drain = vi.fn(drained);
    await scope.finalize(publish, drain);
    expect(publish).not.toHaveBeenCalled();
    expect(drain).toHaveBeenCalledOnce();
  });

  it.each(["compact", "goal"])("旧 completion 迟于独立的 %s 接替，旧 Stop 失效但新目标仍有效", async (kind) => {
    const { owner, runtime, capture, prepare } = fixture();
    const old = prepare("old");
    const done = Promise.withResolvers<void>();
    old.started("old", done.promise);
    const stop = capture();
    const publish = vi.fn(drained);
    const settling = old.finalize(publish, drained);
    if (kind === "compact") owner.activeAbortController = new AbortController();
    else runtime.getActiveForegroundExecutionId.mockReturnValue("goal");
    const next = capture();
    expect(stop.isCurrent()).toBe(false);
    done.resolve();
    await settling;
    expect(publish).not.toHaveBeenCalled();
    expect(next.isCurrent()).toBe(true);
    if (kind === "compact") expect(next.abort(new Error("stop"))).toBe(true);
  });

  it.each(["compact", "goal"])("排空期间独立启动的 %s 不因旧轮放权丢失取消权", async (kind) => {
    const { owner, runtime, capture, prepare } = fixture();
    const old = prepare("old");
    old.started("old");
    const drain = Promise.withResolvers<void>();
    const settling = old.finalize(undefined, () => drain.promise);
    if (kind === "compact") owner.activeAbortController = new AbortController();
    else runtime.getActiveForegroundExecutionId.mockReturnValue("goal");
    const stop = capture();
    drain.resolve();
    await settling;
    expect(stop.isCurrent()).toBe(true);
    if (kind === "compact") expect(stop.abort(new Error("stop"))).toBe(true);
  });

  it.each(["committed", "failed"])("V4 乱序终态补齐后再等真实投影派生写入：%s", async (result) => {
    const { owner } = fixture();
    const record = owner as V4SessionRecordView;
    const { sessionId } = record.app;
    const turnId = createTurnId();
    const traceId = createTraceId();
    const done = Promise.withResolvers<void>();
    const draining = Promise.withResolvers<void>();
    const persisted = Promise.withResolvers<void>();
    const terminal = vi.fn(() => persisted.promise);
    const frameLeases: Array<number | undefined> = [];
    const gateway = new ConversationV4Gateway({
      sessionExists: (id) => id === sessionId,
      emitWireFrame: () => { frameLeases.push(record.residencyFinalizationCount); },
      executeCommand: async () => undefined,
      onHighspeedTurnTerminal: terminal,
    });
    const ingest = (sequenceNumber: number, type: SessionEvent["type"], payload: unknown) => {
      const event: SessionEvent = {
        id: createEventId(), timestamp: new Date(), sequenceNumber, type, sessionId, traceId, payload,
        ...(type === SessionEventType.SessionCreated ? {} : { turnId }),
      };
      if (type === SessionEventType.TurnStarted) observeSessionTurnStart(record, record.app.runtime, event);
      gateway.ingest(sessionId, event);
    };
    Object.assign(record.app, {
      sendInput: async () => ({ kind: "started_turn", turnId, completion: done.promise }),
    });
    try {
      ingest(1, SessionEventType.SessionCreated, { mode: "default", contextWindow: 200_000 });
      await gateway.subscribe({
        topic: `conversation/${sessionId}`, connectionId: "desktop", clientMode: "desktop-continuous",
      });
      const receipt = await startPromptTurn({
        getRecord: () => record,
        drainSessionExecution: (original) => {
          draining.resolve();
          return gateway.drainSessionExecution(original.app.sessionId);
        },
      }, record, { content: "input", inputId: "input" });
      ingest(2, SessionEventType.TurnStarted, { input: "input" });
      // 真实 raw 积压：先交终态，直到收尾已进入 gateway 才补前序。不能用 mock drain 替代。
      ingest(4, SessionEventType.TurnComplete, { duration: 1 });
      done.resolve();
      await draining.promise;
      expect(terminal).not.toHaveBeenCalled();
      expect(gateway.hasResidencyBlockingCommands(sessionId)).toBe(true);
      expect(record.residencyFinalizationCount).toBe(1);
      ingest(3, SessionEventType.ModelStreaming, { kind: "text_delta", delta: "text", done: false });
      expect(terminal).toHaveBeenCalledOnce();
      expect(record.residencyFinalizationCount).toBe(1);
      if (result === "failed") {
        const failure = new Error("terminal write");
        persisted.reject(failure);
        await expect(receipt.completion).rejects.toBe(failure);
      } else {
        persisted.resolve();
        await receipt.completion;
        expect(frameLeases).toContain(1);
      }
      expect(record.residencyFinalizationCount).toBe(0);
    } finally {
      done.resolve();
      persisted.resolve();
      gateway.dispose();
    }
  });

  it.each([false, true])("原投影排空才放权；异常不得释放接替轮（接替=%s）", async (replace) => {
    const { owner, capture, prepare } = fixture();
    const first = prepare("first");
    const identity = first.started("same");
    const commit = Promise.withResolvers<void>();
    const published = Promise.withResolvers<void>();
    const publishError = new Error("publish");
    const drainError = new Error("drain");
    const settling = runWithSessionResidencyFinalization(owner, () => first.finalize(
      () => { throw publishError; },
      async () => {
        await commit.promise;
        await published.promise;
      },
    ));
    const finishing = capture();
    expect(finishing.isCurrent()).toBe(true);
    expect(owner.residencyFinalizationCount).toBe(1);
    commit.resolve();
    await commit.promise;
    expect(finishing.isCurrent()).toBe(true);
    const release = replace ? acquireSessionResidencyFinalization(owner) : undefined;
    const next = replace ? prepare("next") : undefined;
    const latest = next?.started("same") ?? identity;
    const current = capture();
    expect(owner.residencyFinalizationCount).toBe(replace ? 2 : 1);
    published.reject(drainError);
    await expect(settling).rejects.toMatchObject({ errors: [publishError, drainError] });
    expect(owner.residencyFinalizationCount).toBe(replace ? 1 : 0);
    expect(finishing.isCurrent()).toBe(false);
    expect(readSessionExecution(owner)).toBe(latest);
    if (next) {
      expect(current.isCurrent()).toBe(true);
      expect(owner.activeAutomationId).toBe("next");
      await next.finalize(undefined, drained).finally(release);
      expect(owner.residencyFinalizationCount).toBe(0);
    }
  });
});

import { SessionEventType } from "@zcode/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  observeSessionTurnStart,
  prepareSessionPrompt,
  readSessionExecution,
  waitForSessionResidencyFinalization,
} from "../../src/session-execution/index.js";
import { sendPrompt, stopSession } from "../../src/zcode-protocol/server-operations.js";
import type { ZCodeProtocolAgentServerContext } from "../../src/zcode-protocol/server-types.js";
import { startPromptTurn } from "../../src/zcode-protocol-v4/commands/prompt-turn.js";
import { captureExecutionTarget } from "../../src/zcode-protocol-v4/commands/record-access.js";
import { fixture } from "./turn-lease-fixture.js";

describe("协议执行租约与原实例隔离", () => {
  it.each(["success", "failure"])("上一轮迟到 %s 只结算自己的引用，不回写归因或广播", async (outcome) => {
    const { record, host, start } = fixture();
    const first = start("a", "first");
    const a = await first.receipt;
    expect(readSessionExecution(record)).toMatchObject({
      turnNumber: 1,
      turnId: "a",
      foregroundExecutionId: "execution-a",
    });
    const stale = captureExecutionTarget(host, record);
    const second = start("b", "second");
    const b = await second.receipt;
    expect(readSessionExecution(record)).toMatchObject({ turnNumber: 2, turnId: "b" });
    expect(stale.isCurrent()).toBe(false);
    if (outcome === "failure") first.done.reject(new Error("old completion"));
    else first.done.resolve();
    await a.completion;
    expect(record.residencyFinalizationCount).toBe(1);
    expect(record.activeAutomationId).toBe("second");
    expect(host.afterLegacyStateMutation).not.toHaveBeenCalled();
    second.done.resolve();
    await b.completion;
    expect(record.activeAutomationId).toBeUndefined();
    expect(record.residencyFinalizationCount).toBe(0);
    expect(host.afterLegacyStateMutation).toHaveBeenCalledExactlyOnceWith(record, "prompt_completed");
  });

  it.each(["queued", "rejected", "thrown"])("%s 的准入窗口不覆盖在跑归因、也不推进轮次", async (kind) => {
    const { record, host, start, sendInput } = fixture();
    const first = start("a", "active");
    const a = await first.receipt;
    const before = readSessionExecution(record);
    const admission = Promise.withResolvers<unknown>();
    const entered = Promise.withResolvers<void>();
    sendInput.mockImplementationOnce(() => {
      entered.resolve();
      return admission.promise;
    });
    const pending = startPromptTurn(host, record, {
      inputId: "next",
      content: "next",
      offPeakTaskId: "next-task",
    });
    await entered.promise;
    expect(record.residencyFinalizationCount).toBe(2);
    expect(record.activeAutomationId).toBe("active");
    expect(record.activeOffPeakTaskId).toBeUndefined();
    if (kind === "thrown") admission.reject(new Error("not admitted"));
    else admission.resolve({ kind, reason: "no_active_turn" });
    if (kind === "queued") await pending;
    else await expect(pending).rejects.toThrow();
    expect(readSessionExecution(record)).toBe(before);
    expect(record.activeAutomationId).toBe("active");
    expect(host.afterLegacyStateMutation).not.toHaveBeenCalled();
    first.done.resolve();
    await a.completion;
    await waitForSessionResidencyFinalization(record);
    expect(record.activeAutomationId).toBeUndefined();
  });

  it("旧 admission 回执晚于下一轮，即便复用 inputId 也不能抢回写权", async () => {
    const { record, host, sendInput, start } = fixture();
    const first = Promise.withResolvers<unknown>();
    const entered = Promise.withResolvers<void>();
    sendInput.mockImplementationOnce(() => {
      entered.resolve();
      return first.promise;
    });
    const old = startPromptTurn(host, record, {
      inputId: "reused",
      content: "old",
      automationId: "first",
    });
    await entered.promise;
    const second = start("b", "second");
    const b = await second.receipt;
    first.resolve({ kind: "started_turn", turnId: "a", completion: Promise.resolve() });
    await (await old).completion;
    expect(readSessionExecution(record)?.turnId).toBe("b");
    expect(record.activeAutomationId).toBe("second");
    expect(host.afterLegacyStateMutation).not.toHaveBeenCalled();
    second.done.resolve();
    await b.completion;
    expect(record.activeAutomationId).toBeUndefined();
  });

  it("两次准入窗口重叠且依次启动时，后轮仍进位；重复回执和旧收尾不再进位", async () => {
    const { record, host } = fixture();
    const first = prepareSessionPrompt(record, () => true, { automationId: "first" });
    const second = prepareSessionPrompt(record, () => true, { automationId: "second" });
    const a = first.started("a");
    expect(a?.turnNumber).toBe(1);
    expect(first.started("a")).toBe(a);
    const stale = captureExecutionTarget(host, record);
    const b = second.started("b");
    expect(b).toMatchObject({ turnNumber: 2, turnId: "b" });
    expect(stale.isCurrent()).toBe(false);
    expect(first.started("a")).toBeUndefined();
    await first.finalize(host.afterLegacyStateMutation.bind(null, record, "old"), async () => {});
    expect(host.afterLegacyStateMutation).not.toHaveBeenCalled();
    expect(record.activeAutomationId).toBe("second");
    await second.finalize(undefined, async () => {});
    expect(readSessionExecution(record)).toBe(b);
    expect(record.activeAutomationId).toBeUndefined();
  });

  it("先准备的回执曾撤回后轮预借归因，后轮真正启动时须重新接管并恢复原基线", async () => {
    const { record, runtime } = fixture();
    record.activeAutomationId = "baseline";
    runtime.getActiveForegroundExecutionId.mockReturnValueOnce("ending");
    const first = prepareSessionPrompt(record, () => true, { automationId: "first" });
    const next = prepareSessionPrompt(record, () => true, { automationId: "next" });
    expect(record.activeAutomationId).toBe("next");
    first.started("first");
    expect(record.activeAutomationId).toBe("first");
    expect(next.started("next")?.turnNumber).toBe(2);
    expect(record.activeAutomationId).toBe("next");
    const publish = vi.fn(async () => {});
    await first.finalize(publish, async () => {});
    expect(publish).not.toHaveBeenCalled();
    expect(record.activeAutomationId).toBe("next");
    await next.finalize(publish, async () => {});
    expect(publish).toHaveBeenCalledOnce();
    expect(record.activeAutomationId).toBe("baseline");
  });

  it("回执迟于 Core 自有新 turn，不冒用其前台身份，后续空闲也不补发旧终态", async () => {
    const { record, host, runtime, sendInput } = fixture();
    const done = Promise.withResolvers<void>();
    sendInput.mockImplementationOnce(async () => {
      runtime.getActiveTurnInfo.mockReturnValue({ turnId: "wake" });
      runtime.getActiveForegroundExecutionId.mockReturnValue("wake-execution");
      return { kind: "started_turn", turnId: "old", completion: done.promise };
    });
    const receipt = await startPromptTurn(host, record, {
      inputId: "old", content: "old", automationId: "old-automation",
    });
    expect(readSessionExecution(record)).toBeUndefined();
    expect(record.activeAutomationId).toBeUndefined();
    runtime.getActiveTurnInfo.mockReturnValue(undefined);
    runtime.getActiveForegroundExecutionId.mockReturnValue(undefined);
    done.resolve();
    await receipt.completion;
    expect(host.afterLegacyStateMutation).not.toHaveBeenCalled();
    expect(host.drainSessionExecution).toHaveBeenCalledExactlyOnceWith(record);
  });

  it("重复使用同一 controller 时，上一轮不能清除下一轮的取消句柄", async () => {
    const { record, host } = fixture();
    const controller = new AbortController();
    record.activeAbortController = controller;
    const first = prepareSessionPrompt(record, () => true, { controller });
    first.started("a");
    const stale = captureExecutionTarget(host, record);
    const second = prepareSessionPrompt(record, () => true, { controller });
    second.started("b");
    await first.finalize(undefined, async () => {});
    expect(record.activeAbortController).toBe(controller);
    expect(stale.abort(new Error("late"))).toBe(false);
    await second.finalize(undefined, async () => {});
    expect(record.activeAbortController).toBeUndefined();
  });

  it("新轮读取身份失败仍封闭旧句柄和旧广播，直到实际收尾后再报错", async () => {
    const { record, host, runtime } = fixture();
    const controller = new AbortController();
    record.activeAbortController = controller;
    const previous = prepareSessionPrompt(record, () => true, { automationId: "old", controller });
    previous.started("same");
    const oldTarget = captureExecutionTarget(host, record);
    const current = prepareSessionPrompt(record, () => true, { automationId: "new", controller });
    const done = Promise.withResolvers<void>();
    const failure = new Error("identity");
    runtime.getActiveForegroundExecutionId.mockImplementationOnce(() => { throw failure; });
    current.started("same", done.promise);
    expect(oldTarget.abort(new Error("late"))).toBe(false);
    expect(controller.signal.aborted).toBe(false);
    const publish = vi.fn(async () => {});
    const drain = vi.fn(async () => {});
    await previous.finalize(publish, drain);
    expect(record.activeAbortController).toBe(controller);
    expect(publish).not.toHaveBeenCalled();
    const settling = current.finalize(publish, drain);
    expect(drain).toHaveBeenCalledOnce();
    done.resolve();
    await expect(settling).rejects.toBe(failure);
    expect(publish).not.toHaveBeenCalled();
    expect(drain).toHaveBeenCalledTimes(2);
    expect(record.activeAbortController).toBeUndefined();
    expect(record.activeAutomationId).toBeUndefined();
  });

  it("未启动的入队 scope 不能清除正在复用的取消句柄", async () => {
    const { record, host } = fixture();
    const controller = new AbortController();
    record.activeAbortController = controller;
    const current = prepareSessionPrompt(record, () => true, { controller });
    current.started("turn");
    const target = captureExecutionTarget(host, record);
    const queued = prepareSessionPrompt(record, () => true, { controller, requireQueue: true });
    await queued.finalize(undefined, async () => {});
    expect(record.activeAbortController).toBe(controller);
    expect(target.isCurrent()).toBe(true);
    await current.finalize(undefined, async () => {});
    expect(record.activeAbortController).toBeUndefined();
  });

  it("同一前台命令两次经过空档，只有本实例新的实时 TurnStarted 使旧句柄失效", () => {
    const { record, host, runtime } = fixture();
    runtime.getActiveForegroundExecutionId.mockReturnValue("goal");
    const controller = new AbortController();
    record.activeAbortController = controller;
    const { sessionId, runtime: source } = record.app;
    const event = { sessionId, type: SessionEventType.TurnStarted, sequenceNumber: 7 };
    observeSessionTurnStart(record, source, event);
    const target = captureExecutionTarget(host, record);
    observeSessionTurnStart(record, source, event);
    observeSessionTurnStart(record, source, { ...event, sequenceNumber: 6 });
    observeSessionTurnStart(record, fixture().record.app.runtime, { ...event, sequenceNumber: 8 });
    observeSessionTurnStart(record, source, { ...event, type: SessionEventType.TurnComplete, sequenceNumber: 8 });
    expect(target.isCurrent()).toBe(true);
    observeSessionTurnStart(record, source, { ...event, sequenceNumber: 8 });
    expect(target.abort(new Error("late"))).toBe(false);
    expect(controller.signal.aborted).toBe(false);
    expect(readSessionExecution(record)).toBeUndefined();
    expect(captureExecutionTarget(host, record).abort(new Error("current"))).toBe(true);
  });

  it("同一 record 换绑后不得把旧轮临时归因恢复到新实例", async () => {
    const { record, host } = fixture();
    const previous = prepareSessionPrompt(record, () => true, { automationId: "old" });
    previous.started("old");
    const target = captureExecutionTarget(host, record);
    const oldApp = record.app;
    record.app = fixture().record.app;
    const current = prepareSessionPrompt(record, () => true, { automationId: "new" });
    current.started("new");
    await previous.finalize(undefined, async () => {});
    expect(record.activeAutomationId).toBe("new");
    await current.finalize(undefined, async () => {});
    expect(record.activeAutomationId).toBeUndefined();
    record.app = oldApp;
    expect(target.isCurrent()).toBe(false);
  });

  it("读取水位已观察到换绑，挂回原 app 也不得复活先前未调用过的取消目标", () => {
    const { record, host } = fixture();
    const controller = new AbortController();
    record.activeAbortController = controller;
    const scope = prepareSessionPrompt(record, () => true, { controller });
    scope.started("turn");
    const stale = captureExecutionTarget(host, record);
    const original = record.app;
    record.app = fixture().record.app;
    expect(readSessionExecution(record)).toBeUndefined();
    record.app = original;
    expect(stale.abort(new Error("late"))).toBe(false);
    expect(controller.signal.aborted).toBe(false);
    expect(readSessionExecution(record)).toBeUndefined();
  });

  it("原生轮等待 Core 回执期间临时登记的 legacy 入队句柄不夺取真实执行水位", async () => {
    const { record } = fixture();
    const native = prepareSessionPrompt(record, () => true, { automationId: "native" });
    const controller = new AbortController();
    record.activeAbortController = controller;
    const queued = prepareSessionPrompt(record, () => true, { controller });
    expect(native.started("native")).toMatchObject({ turnNumber: 1, turnId: "native" });
    await queued.finalize(undefined, async () => {});
    expect(record.activeAbortController).toBeUndefined();
    expect(record.activeAutomationId).toBe("native");
    const publish = vi.fn(async () => {});
    await native.finalize(publish, async () => {});
    expect(publish).toHaveBeenCalledOnce();
  });

  it("原生轮接替仍在收尾的 legacy 轮，旧句柄不能挡住已接受的新水位", async () => {
    const { host, record, start } = fixture();
    const controller = new AbortController();
    record.activeAbortController = controller;
    const legacy = prepareSessionPrompt(record, () => true, { controller, automationId: "legacy" });
    legacy.started("same");
    const stale = captureExecutionTarget(host, record);
    const native = start("same", "native");
    const receipt = await native.receipt;
    expect(readSessionExecution(record)).toMatchObject({ turnId: "same", turnNumber: 2 });
    expect(record.activeAbortController).toBeUndefined();
    expect(stale.abort(new Error("old"))).toBe(false);
    const publish = vi.fn(async () => {});
    await legacy.finalize(publish, async () => {});
    expect(publish).not.toHaveBeenCalled();
    expect(record.activeAutomationId).toBe("native");
    native.done.resolve();
    await receipt.completion;
    expect(host.afterLegacyStateMutation).toHaveBeenCalledExactlyOnceWith(record, "prompt_completed");
  });

  it("Stop 在最后一次 Core 查询中同步跨轮，即便返回同一标识也不得取消", () => {
    const { host, record, runtime } = fixture();
    const controller = new AbortController();
    record.activeAbortController = controller;
    const stale = captureExecutionTarget(host, record);
    runtime.getActiveTurnInfo.mockImplementationOnce(() => {
      observeSessionTurnStart(record, record.app.runtime, {
        sessionId: record.app.sessionId, type: SessionEventType.TurnStarted, sequenceNumber: 1,
      });
      return undefined;
    });
    expect(stale.abort(new Error("late"))).toBe(false);
    expect(controller.signal.aborted).toBe(false);
    expect(stale.isCurrent()).toBe(false);
  });

  it("一个 Stop 已观察到注册表换代，挂回同一 record 后其他旧目标也不能复活", () => {
    const { host, record } = fixture();
    const controller = new AbortController();
    record.activeAbortController = controller;
    const observed = captureExecutionTarget(host, record);
    const stale = captureExecutionTarget(host, record);
    host.getRecord.mockReturnValueOnce(fixture().record);
    expect(observed.isCurrent()).toBe(false);
    expect(stale.abort(new Error("late"))).toBe(false);
    expect(controller.signal.aborted).toBe(false);
  });

  it("校验 Stop 时其他入口已中断同一 controller，不把重复取消报告为成功", () => {
    const { host, record, runtime } = fixture();
    const controller = new AbortController();
    record.activeAbortController = controller;
    const target = captureExecutionTarget(host, record);
    const reason = new Error("first");
    runtime.getActiveTurnInfo.mockImplementationOnce(() => {
      controller.abort(reason);
      return undefined;
    });
    expect(target.abort(new Error("duplicate"))).toBe(false);
    expect(controller.signal.reason).toBe(reason);
    runtime.getActiveTurnInfo.mockClear();
    expect(target.abort(new Error("already stopped"))).toBe(false);
    expect(runtime.getActiveTurnInfo).not.toHaveBeenCalled();
  });

  it("接线读身份同步重入旧 Stop 和后轮 started，外层不得夺回已提交的新代", async () => {
    const { host, record, runtime } = fixture();
    const controller = new AbortController();
    record.activeAbortController = controller;
    const first = prepareSessionPrompt(record, () => true, { controller, automationId: "first" });
    first.started("same");
    const stale = captureExecutionTarget(host, record);
    const middle = prepareSessionPrompt(record, () => true, { controller, automationId: "middle" });
    const last = prepareSessionPrompt(record, () => true, { controller, automationId: "last" });
    const done = Promise.withResolvers<void>();
    let aborted: boolean | undefined;
    runtime.getActiveForegroundExecutionId.mockImplementationOnce(() => {
      aborted = stale.abort(new Error("late"));
      last.started("last");
      return undefined;
    });
    expect(middle.started("same", done.promise)).toBeUndefined();
    expect(aborted).toBe(false);
    expect(controller.signal.aborted).toBe(false);
    expect(readSessionExecution(record)?.turnId).toBe("last");
    const publish = vi.fn(async () => {});
    const drain = vi.fn(async () => {});
    const finishing = middle.finalize(publish, drain);
    await first.finalize(publish, async () => {});
    expect(drain).not.toHaveBeenCalled();
    done.resolve();
    await finishing;
    expect(drain).toHaveBeenCalledOnce();
    expect(publish).not.toHaveBeenCalled();
    expect(record.activeAutomationId).toBe("last");
    expect(record.activeAbortController).toBe(controller);
    await last.finalize(undefined, async () => {});
    expect(record.activeAutomationId).toBeUndefined();
  });

  it("准备和发布的最后一次身份读取重入新轮时不覆盖归因、不发布旧结果", async () => {
    const { record, runtime } = fixture();
    runtime.getActiveForegroundExecutionId.mockReturnValueOnce("ending");
    const first = prepareSessionPrompt(record, () => true, { automationId: "first" });
    runtime.getActiveForegroundExecutionId.mockImplementationOnce(() => {
      first.started("first");
      return undefined;
    });
    const queued = prepareSessionPrompt(record, () => true, { automationId: "queued" });
    expect(record.activeAutomationId).toBe("first");
    await queued.finalize(undefined, async () => {});
    const next = prepareSessionPrompt(record, () => true, { automationId: "next" });
    runtime.getActiveTurnInfo.mockImplementationOnce(() => {
      next.started("next");
      return undefined;
    });
    const publish = vi.fn(async () => {});
    await first.finalize(publish, async () => {});
    expect(publish).not.toHaveBeenCalled();
    expect(record.activeAutomationId).toBe("next");
    await next.finalize(undefined, async () => {});
    expect(record.activeAutomationId).toBeUndefined();
  });

  it("准备读取前台身份时同步换绑，不派发也不排空替代实例", async () => {
    const { host, record, runtime, sendInput } = fixture();
    const replacement = fixture();
    runtime.getActiveForegroundExecutionId.mockImplementationOnce(() => {
      record.app = replacement.record.app;
      return undefined;
    });
    await expect(startPromptTurn(host, record, {
      inputId: "old", content: "old", automationId: "old",
    })).rejects.toThrow();
    expect(record.residencyFinalizationCount).toBe(0);
    expect(record.activeAutomationId).toBeUndefined();
    expect(sendInput).not.toHaveBeenCalled();
    expect(replacement.sendInput).not.toHaveBeenCalled();
    expect(host.drainSessionExecution).not.toHaveBeenCalled();
  });

  it("同一 record 在 preflight 后替换 app 时不得把旧请求送进新 runtime", async () => {
    const { host, record, sendInput } = fixture();
    const replacement = fixture();
    const pending = startPromptTurn(host, record, { inputId: "old", content: "old" });
    expect(record.residencyFinalizationCount).toBe(1);
    record.app = replacement.record.app;
    await expect(pending).rejects.toThrow();
    expect(record.residencyFinalizationCount).toBe(0);
    expect(host.drainSessionExecution).not.toHaveBeenCalled();
    expect(sendInput).not.toHaveBeenCalled();
    expect(replacement.sendInput).not.toHaveBeenCalled();
  });

  it("同名替代实例不接收旧终态、排空或旧准入", async () => {
    const { host, record, start, sendInput } = fixture();
    const run = start("a");
    const receipt = await run.receipt;
    const replacement = fixture().record;
    host.getRecord.mockReturnValue(replacement);
    run.done.resolve();
    await receipt.completion;
    expect(record.residencyFinalizationCount).toBe(0);
    expect(host.afterLegacyStateMutation).not.toHaveBeenCalled();
    expect(host.drainSessionExecution).not.toHaveBeenCalled();
    await expect(startPromptTurn(host, record, { inputId: "b", content: "b" })).rejects.toThrow();
    expect(sendInput).toHaveBeenCalledOnce();
    expect(readSessionExecution(replacement)).toBeUndefined();
  });

  it("即使 Core 标识复用，原实例上的旧取消也不能跨越已结束的轮次", async () => {
    const { host, record, start } = fixture();
    const first = start("same");
    const a = await first.receipt;
    const old = captureExecutionTarget(host, record);
    first.done.resolve();
    await a.completion;
    const second = start("same");
    const b = await second.receipt;
    expect(readSessionExecution(record)?.turnNumber).toBe(2);
    expect(old.isCurrent()).toBe(false);
    second.done.resolve();
    await b.completion;
  });

  it("已判陈旧的取消目标不会因 Core 暂时恢复同名标识重新生效", () => {
    const { host, record, runtime } = fixture();
    const controller = new AbortController();
    record.activeAbortController = controller;
    runtime.getActiveTurnInfo.mockReturnValue({ turnId: "a" });
    const stale = captureExecutionTarget(host, record);
    runtime.getActiveTurnInfo.mockReturnValue({ turnId: "b" });
    expect(stale.isCurrent()).toBe(false);
    runtime.getActiveTurnInfo.mockReturnValue({ turnId: "a" });
    expect(stale.abort(new Error("late"))).toBe(false);
    expect(controller.signal.aborted).toBe(false);
  });

  it("换绑同一个 record 后，旧 scope 不再清除新实例的 controller 或复用旧水位", async () => {
    const { host, record } = fixture();
    const controller = new AbortController();
    record.activeAbortController = controller;
    const scope = prepareSessionPrompt(record, () => true, { controller });
    scope.started("old");
    const stale = captureExecutionTarget(host, record);
    record.app = fixture().record.app;
    expect(readSessionExecution(record)).toBeUndefined();
    expect(stale.abort(new Error("late"))).toBe(false);
    const drain = vi.fn(async () => {});
    await scope.finalize(undefined, drain);
    expect(drain).not.toHaveBeenCalled();
    expect(record.activeAbortController).toBe(controller);
  });

  it("Core 同一执行进入下一 turn 或 controller 换代后，旧取消不再有效", () => {
    const { host, record, runtime } = fixture();
    const first = new AbortController();
    record.activeAbortController = first;
    runtime.getActiveForegroundExecutionId.mockReturnValue("same-command");
    runtime.getActiveTurnInfo.mockReturnValue({ turnId: "a" });
    const stale = captureExecutionTarget(host, record);
    runtime.getActiveTurnInfo.mockReturnValue({ turnId: "b" });
    expect(stale.abort(new Error("late"))).toBe(false);
    const changed = captureExecutionTarget(host, record);
    const current = new AbortController();
    record.activeAbortController = current;
    expect(changed.abort(new Error("late"))).toBe(false);
    expect(first.signal.aborted).toBe(false);
    expect(current.signal.aborted).toBe(false);
    const target = captureExecutionTarget(host, record);
    expect(target.abort(new Error("stop"))).toBe(true);
    expect(target.abort(new Error("duplicate"))).toBe(false);
  });

  it("legacy 在 V4 轮次中入队，独立排空但不抢归因或伪造完成态", async () => {
    const { record, runtime, start, sendInput } = fixture();
    Object.assign(record, { stateRevision: 0 });
    Object.assign(runtime, { getSessionModelSelection: () => undefined });
    const draining = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const drainSessionExecution = vi.fn(() => {
      draining.resolve();
      return release.promise;
    });
    const notify = vi.fn();
    const context = {
      sessions: new Map([[record.app.sessionId, record]]),
      notify,
      v4Gateway: { drainSessionExecution },
    } as unknown as ZCodeProtocolAgentServerContext;
    const first = start("v4", "automation");
    const receipt = await first.receipt;
    const identity = readSessionExecution(record);
    sendInput.mockResolvedValueOnce({ kind: "queued", turnId: "v4", pendingInputId: "next" });
    await sendPrompt(context, {
      sessionId: record.app.sessionId,
      content: "next",
      inputId: "legacy",
      offPeakTaskId: "future",
    });
    await draining.promise;
    expect(drainSessionExecution).toHaveBeenCalledExactlyOnceWith(record.app.sessionId);
    expect(notify).toHaveBeenCalledOnce();
    expect(record.residencyFinalizationCount).toBe(2);
    expect(record.activeAbortController).toBeUndefined();
    expect(record.activeAutomationId).toBe("automation");
    expect(record.activeOffPeakTaskId).toBeUndefined();
    expect(readSessionExecution(record)).toBe(identity);
    release.resolve();
    first.done.resolve();
    await receipt.completion;
    await waitForSessionResidencyFinalization(record);
    expect(record.residencyFinalizationCount).toBe(0);
  });

  it("legacy Stop 等待目标读取期间换代，不暂停新目标或取消新 controller", async () => {
    const { record } = fixture();
    const target = Promise.withResolvers<{ status: string }>();
    const updateTargetStatus = vi.fn();
    Object.assign(record.app, { readTarget: () => target.promise, updateTargetStatus });
    record.activeAbortController = new AbortController();
    const context = {
      sessions: new Map([[record.app.sessionId, record]]),
    } as unknown as ZCodeProtocolAgentServerContext;
    const stopping = stopSession(context, { sessionId: record.app.sessionId });
    const current = new AbortController();
    record.activeAbortController = current;
    target.resolve({ status: "active" });
    await stopping;
    expect(updateTargetStatus).not.toHaveBeenCalled();
    expect(current.signal.aborted).toBe(false);
  });
});

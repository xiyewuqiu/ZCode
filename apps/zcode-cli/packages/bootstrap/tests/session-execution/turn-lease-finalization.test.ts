import { describe, expect, it, vi } from "vitest";
import {
  prepareSessionPrompt,
  readSessionExecution,
  waitForSessionResidencyFinalization,
} from "../../src/session-execution/index.js";
import { startPromptTurn } from "../../src/zcode-protocol-v4/commands/prompt-turn.js";
import { fixture } from "./turn-lease-fixture.js";

describe("协议执行租约与原实例隔离", () => {
  it.each(["completed", "failed"])(
    "提前收尾也要等首次绑定的真实 completion（%s），再归还、发布和排空",
    async (status) => {
      const { record } = fixture();
      const controller = new AbortController();
      record.activeAbortController = controller;
      const scope = prepareSessionPrompt(record, () => true, { automationId: "active", controller });
      const execution = Promise.withResolvers<void>();
      const identity = scope.started("turn", execution.promise);
      expect(scope.started("turn", Promise.resolve())).toBe(identity);
      const order: string[] = [];
      const publish = vi.fn(async () => {
        expect(record.activeAutomationId).toBeUndefined();
        expect(record.activeAbortController).toBeUndefined();
        order.push("publish");
      });
      const drain = vi.fn(async () => { order.push("drain"); });
      const finalizing = scope.finalize(publish, drain);
      expect(scope.finalize(undefined, drain)).toBe(finalizing);
      await Promise.resolve();
      expect(record.activeAutomationId).toBe("active");
      expect(record.activeAbortController).toBe(controller);
      expect(order).toEqual([]);
      const failure = new Error("execution");
      if (status === "failed") execution.reject(failure);
      else execution.resolve();
      await finalizing;
      expect(publish).toHaveBeenCalledExactlyOnceWith(
        status === "failed" ? { status, error: failure } : { status },
      );
      expect(order).toEqual(["publish", "drain"]);
    },
  );

  it("无 completion 的兼容接线中同步 finalize 不提前释放，回调返回同一结算也不自等", async () => {
    const { record, runtime } = fixture();
    const scope = prepareSessionPrompt(record, () => true, { automationId: "job" });
    const duplicateDrain = vi.fn(async () => {});
    const join = () => scope.finalize(undefined, duplicateDrain);
    const publish = vi.fn(join);
    const drain = vi.fn(join);
    let settlement: Promise<void> | undefined;
    runtime.getActiveTurnInfo.mockImplementationOnce(() => {
      settlement = scope.finalize(publish, drain);
      return undefined;
    });
    expect(scope.started("a")?.turnId).toBe("a");
    expect(join()).toBe(settlement);
    await settlement;
    expect(publish).toHaveBeenCalledOnce();
    expect(drain).toHaveBeenCalledOnce();
    expect(duplicateDrain).not.toHaveBeenCalled();
    expect(record.activeAutomationId).toBeUndefined();
  });

  it("同步重入收尾也只能排空一次", async () => {
    const { record } = fixture();
    const scope = prepareSessionPrompt(record, () => true, {});
    scope.started("a");
    const duplicateDrain = vi.fn(async () => {});
    let reentered: Promise<void> | undefined;
    const first = scope.finalize(undefined, async () => {
      reentered = scope.finalize(undefined, duplicateDrain);
    });
    expect(reentered).toBe(first);
    await first;
    expect(duplicateDrain).not.toHaveBeenCalled();
  });

  it("同一 scope 重复结算必须共享进行中的排空及其错误", async () => {
    const { record } = fixture();
    const gate = Promise.withResolvers<void>();
    const drain = vi.fn(() => gate.promise);
    const scope = prepareSessionPrompt(record, () => true, { automationId: "job" });
    scope.started("a");
    const first = scope.finalize(undefined, drain);
    const duplicate = scope.finalize(undefined, drain);
    expect(record.activeAutomationId).toBeUndefined();
    expect(drain).toHaveBeenCalledOnce();
    const error = new Error("drain failed");
    gate.reject(error);
    await Promise.all([expect(first).rejects.toBe(error), expect(duplicate).rejects.toBe(error)]);
  });

  it("非 prompt 前台执行接替后，不把旧轮完成广播成新执行的 ready", async () => {
    const { record, host, runtime, start } = fixture();
    const run = start("a", "old");
    const receipt = await run.receipt;
    runtime.getActiveForegroundExecutionId.mockReturnValue("background-wake");
    run.done.resolve();
    await receipt.completion;
    expect(record.activeAutomationId).toBeUndefined();
    expect(host.afterLegacyStateMutation).not.toHaveBeenCalled();
    expect(host.drainSessionExecution).toHaveBeenCalledExactlyOnceWith(record);
  });

  it("收尾先广播再排空，不阻塞 ACK、其他会话或误唤醒本实例等待者", async () => {
    const { record, host, start } = fixture();
    const draining = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    host.drainSessionExecution.mockImplementationOnce(() => {
      draining.resolve();
      return release.promise;
    });
    const first = start("a");
    const a = await first.receipt;
    first.done.resolve();
    await draining.promise;
    expect(host.afterLegacyStateMutation).toHaveBeenCalledWith(record, "prompt_completed");
    const idle = vi.fn();
    const waiting = waitForSessionResidencyFinalization(record).then(idle);
    const other = fixture();
    const second = other.start("a");
    second.done.resolve();
    await (await second.receipt).completion;
    expect(other.record.residencyFinalizationCount).toBe(0);
    expect(idle).not.toHaveBeenCalled();
    expect(record.residencyFinalizationCount).toBe(1);
    release.resolve();
    await Promise.all([a.completion, waiting]);
    expect(idle).toHaveBeenCalledOnce();
    expect(record.residencyFinalizationCount).toBe(0);
  });

  it.each(["mutation", "drain"])("%s 异常也要结算排空并暴露错误", async (stage) => {
    const { host, start, record } = fixture();
    const failure = new Error(stage);
    if (stage === "mutation") host.afterLegacyStateMutation.mockRejectedValueOnce(failure);
    else host.drainSessionExecution.mockRejectedValueOnce(failure);
    const run = start("a");
    const receipt = await run.receipt;
    run.done.reject(new Error("execution failed"));
    await expect(receipt.completion).rejects.toBe(failure);
    expect(host.afterLegacyStateMutation).toHaveBeenCalledWith(record, "prompt_failed");
    expect(host.drainSessionExecution).toHaveBeenCalledExactlyOnceWith(record);
    expect(record.residencyFinalizationCount).toBe(0);
  });

  it("失败日志同步重入新轮，不能在新轮上启动旧终态发布", async () => {
    const { host, record, start } = fixture();
    const old = start("old");
    const receipt = await old.receipt;
    const next = prepareSessionPrompt(record, () => true, { automationId: "new" });
    const published: Array<string | undefined> = [];
    host.afterLegacyStateMutation.mockImplementationOnce(async () => {
      published.push(readSessionExecution(record)?.turnId);
    });
    host.logger.warn.mockImplementationOnce(() => next.started("new"));
    old.done.reject(new Error("old failure"));
    await receipt.completion;
    expect(published).toEqual(["old"]);
    expect(readSessionExecution(record)?.turnId).toBe("new");
    expect(record.activeAutomationId).toBe("new");
    expect(host.drainSessionExecution).toHaveBeenCalledExactlyOnceWith(record);
    await next.finalize(undefined, async () => {});
  });

  it("广播和排空均失败时保留两个原错，排空完成前不能释放引用", async () => {
    const { host, record, start } = fixture();
    const publishError = new Error("publish");
    const drainError = new Error("drain");
    const entered = Promise.withResolvers<void>();
    const drained = Promise.withResolvers<void>();
    host.afterLegacyStateMutation.mockImplementationOnce(() => { throw publishError; });
    host.drainSessionExecution.mockImplementationOnce(() => {
      entered.resolve();
      return drained.promise;
    });
    const run = start("turn");
    const receipt = await run.receipt;
    run.done.resolve();
    await entered.promise;
    expect(record.residencyFinalizationCount).toBe(1);
    drained.reject(drainError);
    await expect(receipt.completion).rejects.toMatchObject({ errors: [publishError, drainError] });
    expect(record.residencyFinalizationCount).toBe(0);
    expect(host.drainSessionExecution).toHaveBeenCalledOnce();
  });

  it("V4 准备失败不派发输入，不把收尾错误当准入错误，等原实例排空才释放", async () => {
    const { host, record, runtime, sendInput } = fixture();
    const failure = new Error("prepare");
    runtime.getActiveForegroundExecutionId.mockImplementationOnce(() => { throw failure; });
    const entered = Promise.withResolvers<void>();
    const drained = Promise.withResolvers<void>();
    host.drainSessionExecution.mockImplementationOnce(() => {
      entered.resolve();
      return drained.promise;
    });
    const rejected = expect(startPromptTurn(host, record, { inputId: "a", content: "input" }))
      .rejects.toBe(failure);
    await entered.promise;
    expect(record.residencyFinalizationCount).toBe(1);
    expect(sendInput).not.toHaveBeenCalled();
    drained.reject(new Error("drain"));
    await rejected;
    await waitForSessionResidencyFinalization(record);
    expect(host.afterLegacyStateMutation).not.toHaveBeenCalled();
    expect(host.logger.warn).toHaveBeenCalledWith(
      "v4 prompt finalization failed", expect.objectContaining({ error: "drain" }),
    );
  });

  it("发布期间换绑不再通过同名宿主排空替代实例", async () => {
    const { host, record, start } = fixture();
    const publishing = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    host.afterLegacyStateMutation.mockImplementationOnce(() => {
      publishing.resolve();
      return gate.promise;
    });
    const run = start("turn");
    const receipt = await run.receipt;
    run.done.resolve();
    await publishing.promise;
    record.app = fixture().record.app;
    gate.resolve();
    await receipt.completion;
    expect(host.drainSessionExecution).not.toHaveBeenCalled();
    expect(record.residencyFinalizationCount).toBe(0);
  });

  it("legacy 准备阶段读取执行身份抛错时，不遗留提前登记的 controller", () => {
    const { record, runtime } = fixture();
    const controller = new AbortController();
    record.activeAbortController = controller;
    const failure = new Error("prepare failed");
    runtime.getActiveForegroundExecutionId.mockImplementationOnce(() => {
      throw failure;
    });
    expect(() => prepareSessionPrompt(record, () => true, { controller })).toThrow(failure);
    expect(record.activeAbortController).toBeUndefined();
    expect(readSessionExecution(record)).toBeUndefined();
  });

  it("started 回执接线抛错也要等真实 completion 后释放租约", async () => {
    const { host, record, runtime, sendInput } = fixture();
    const completion = Promise.withResolvers<void>();
    const failure = new Error("foreground identity read failed");
    runtime.getActiveForegroundExecutionId
      .mockReturnValueOnce(undefined)
      .mockImplementationOnce(() => {
        throw failure;
      });
    sendInput.mockResolvedValueOnce({
      kind: "started_turn",
      turnId: "a",
      completion: completion.promise,
    });

    const draining = Promise.withResolvers<void>();
    const drained = Promise.withResolvers<void>();
    host.drainSessionExecution.mockImplementationOnce(() => {
      draining.resolve();
      return drained.promise;
    });
    const receipt = await startPromptTurn(host, record, { inputId: "a", content: "input" });
    // Core 已接纳，不能用本地身份读取异常伪造拒绝，诱发重发；错误由后台收尾暴露。
    expect(receipt.admission.kind).toBe("started_turn");
    expect(record.residencyFinalizationCount).toBe(1);
    expect(host.drainSessionExecution).not.toHaveBeenCalled();
    completion.resolve();
    await draining.promise;
    expect(record.residencyFinalizationCount).toBe(1);
    drained.resolve();
    await expect(receipt.completion).rejects.toBe(failure);
    await waitForSessionResidencyFinalization(record);
    expect(record.residencyFinalizationCount).toBe(0);
    expect(host.afterLegacyStateMutation).not.toHaveBeenCalled();
    expect(host.drainSessionExecution).toHaveBeenCalledExactlyOnceWith(record);
  });

  it.each(["queued", "rejected", "superseded"])(
    "%s 不发布终态，回执返回后事件持久化和本地投递未排空前仍持有原引用",
    async (kind) => {
      const { record, host, start, sendInput } = fixture();
      const entered = Promise.withResolvers<void>();
      const persisted = Promise.withResolvers<void>();
      const publishing = Promise.withResolvers<void>();
      const delivered = Promise.withResolvers<void>();
      host.drainSessionExecution.mockImplementationOnce(async () => {
        entered.resolve();
        await persisted.promise;
        publishing.resolve();
        await delivered.promise;
      });
      let completion: Promise<unknown> | undefined;
      if (kind === "superseded") {
        const old = start("old");
        completion = (await old.receipt).completion;
        const newer = prepareSessionPrompt(record, () => true, { automationId: "new" });
        newer.started("new");
        old.done.reject(new Error("late"));
        await entered.promise;
        expect(record.activeAutomationId).toBe("new");
        await newer.finalize(undefined, async () => {});
      } else {
        sendInput.mockResolvedValueOnce({ kind, reason: "no_active_turn" });
        const receipt = startPromptTurn(host, record, { inputId: "input", content: "input" });
        if (kind === "queued") expect((await receipt).admission.kind).toBe("queued");
        else await expect(receipt).rejects.toThrow("rejected");
        await entered.promise;
      }
      const waiting = waitForSessionResidencyFinalization(record);
      expect(record.residencyFinalizationCount).toBe(1);
      persisted.resolve();
      await publishing.promise;
      expect(record.residencyFinalizationCount).toBe(1);
      delivered.resolve();
      await Promise.all([waiting, completion]);
      expect(record.residencyFinalizationCount).toBe(0);
      expect(host.drainSessionExecution).toHaveBeenCalledExactlyOnceWith(record);
      expect(host.afterLegacyStateMutation).not.toHaveBeenCalled();
    },
  );
});

import { describe, expect, it } from "vitest";
import {
  createRuntimeCommandQueue,
  type RuntimeCancelHandle,
} from "../src/runtime/command-queue.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import type { ActiveForegroundExecutionState } from "../src/runtime/types.js";
import { stopActiveForegroundExecution } from "../src/runtime/methods/runtime-command-queue.js";

function createActiveExecution(foregroundExecutionId: string): ActiveForegroundExecutionState {
  return {
    controller: new AbortController(),
    disposeParentAbort: () => {},
    foregroundExecutionId,
    preserveQueueAutoDrainOnCancel: false,
  };
}

function createStopRuntime(): {
  beginTurn: (foregroundExecutionId: string) => ActiveForegroundExecutionState;
  runtime: AgentRuntimeInternal;
} {
  const runtime = {
    activeForegroundExecution: undefined,
    runtimeCommandQueue: createRuntimeCommandQueue(),
  } as unknown as AgentRuntimeInternal;

  return {
    beginTurn: (foregroundExecutionId: string) => {
      // 与 beginForegroundExecution / beginActiveTurn 一致：每轮开始都翻页取消世代。
      runtime.runtimeCommandQueue.beginCancelEpoch();
      const state = createActiveExecution(foregroundExecutionId);
      runtime.activeForegroundExecution = state;
      return state;
    },
    runtime,
  };
}

describe("RuntimeCommandQueue cancel epoch", () => {
  it("increments the epoch monotonically on each turn boundary", () => {
    const queue = createRuntimeCommandQueue();
    const first = queue.beginCancelEpoch();

    expect(queue.beginCancelEpoch()).toBe(first + 1);
    expect(queue.beginCancelEpoch()).toBe(first + 2);
  });

  it("coalesces repeated Esc presses in the same epoch into one claim", () => {
    const queue = createRuntimeCommandQueue();
    const first = queue.issueCancelHandle();
    const second = queue.issueCancelHandle();

    expect(second).toBe(first);
    expect(queue.claimCancel(first)).toBe("applied");
    expect(queue.claimCancel(second)).toBe("coalesced");
  });

  it("coalesces a freshly minted handle after the first cancel in the same epoch", () => {
    const queue = createRuntimeCommandQueue();
    const first = queue.issueCancelHandle();
    expect(queue.claimCancel(first)).toBe("applied");

    // 第一次 claim 会清掉 pendingHandle；第二次 Esc 会铸造新 requestId。
    // 同一世代内仍必须合并，否则连按会把同一 turn 的后续阶段再次打断。
    const second = queue.issueCancelHandle();
    expect(second).not.toBe(first);
    expect(queue.claimCancel(second)).toBe("coalesced");
  });

  it("rejects a handle minted in an older epoch", () => {
    const queue = createRuntimeCommandQueue();
    const stale = queue.issueCancelHandle();
    queue.beginCancelEpoch();

    expect(queue.claimCancel(stale)).toBe("stale");
    // 新世代仍然可以正常取消。
    expect(queue.claimCancel(queue.issueCancelHandle())).toBe("applied");
  });

  it("does not let a stale handle erase a newer cancel in the new epoch", () => {
    const queue = createRuntimeCommandQueue();
    const stale = queue.issueCancelHandle();
    queue.beginCancelEpoch();
    const fresh = queue.issueCancelHandle();

    expect(queue.claimCancel(stale)).toBe("stale");
    expect(queue.claimCancel(fresh)).toBe("applied");
  });
});

describe("stopActiveForegroundExecution cancel epoch gate", () => {
  it("stops the current turn with a normal cancel", () => {
    const { beginTurn, runtime } = createStopRuntime();
    const active = beginTurn("runtime_command_1");

    expect(stopActiveForegroundExecution.call(runtime, { reason: "esc" })).toEqual({
      kind: "stopped",
      foregroundExecutionId: "runtime_command_1",
    });
    expect(active.controller.signal.aborted).toBe(true);
  });

  it("ignores a stale handle issued before the current turn started", () => {
    const { beginTurn, runtime } = createStopRuntime();
    const stale: RuntimeCancelHandle = runtime.runtimeCommandQueue.issueCancelHandle();
    const active = beginTurn("runtime_command_2");

    expect(
      stopActiveForegroundExecution.call(runtime, {
        cancelHandle: stale,
        reason: "esc from previous turn",
      }),
    ).toEqual({ kind: "idle" });
    expect(active.controller.signal.aborted).toBe(false);
  });

  it("cancels once when Esc is pressed twice in the same turn", () => {
    const { beginTurn, runtime } = createStopRuntime();
    const active = beginTurn("runtime_command_3");
    let abortCount = 0;
    active.controller.signal.addEventListener("abort", () => {
      abortCount += 1;
    });

    const handle = runtime.runtimeCommandQueue.issueCancelHandle();
    expect(
      stopActiveForegroundExecution.call(runtime, { cancelHandle: handle, reason: "esc 1" }),
    ).toEqual({ kind: "stopped", foregroundExecutionId: "runtime_command_3" });
    expect(
      stopActiveForegroundExecution.call(runtime, { cancelHandle: handle, reason: "esc 2" }),
    ).toEqual({ kind: "idle" });
    expect(abortCount).toBe(1);
  });

  it("leaves the next turn unaffected after the epoch resets", () => {
    const { beginTurn, runtime } = createStopRuntime();
    const stale = runtime.runtimeCommandQueue.issueCancelHandle();
    stopActiveForegroundExecution.call(runtime, { cancelHandle: stale, reason: "esc old" });

    const first = beginTurn("runtime_command_4");
    expect(first.controller.signal.aborted).toBe(false);
    // 旧句柄翻页后彻底作废，不影响新 turn 的正常停止。
    expect(
      stopActiveForegroundExecution.call(runtime, { cancelHandle: stale, reason: "late esc" }),
    ).toEqual({ kind: "idle" });
    expect(first.controller.signal.aborted).toBe(false);
    expect(stopActiveForegroundExecution.call(runtime, { reason: "esc new" })).toEqual({
      kind: "stopped",
      foregroundExecutionId: "runtime_command_4",
    });
    expect(first.controller.signal.aborted).toBe(true);
  });
});

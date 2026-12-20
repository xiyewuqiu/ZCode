import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentRuntime } from "../src/runtime/agent-runtime.js";

afterEach(() => vi.useRealTimers());

describe("runtime Memory Extraction drain", () => {
  it("waits past the normal deadline when an explicit null disables the drain timeout", async () => {
    vi.useFakeTimers();
    const completion = Promise.withResolvers<void>();
    let finished = false;
    const draining = AgentRuntime.prototype.drainMemoryExtractions
      .call({ memoryExtractionScheduler: { drain: () => completion.promise } } as never, null)
      .then(() => {
        finished = true;
      });

    await vi.advanceTimersByTimeAsync(120_000);
    expect(finished).toBe(false);
    completion.resolve();
    await draining;
    expect(finished).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves the default bounded drain used by session close", async () => {
    vi.useFakeTimers();
    let finished = false;
    // 修复原因（2026-12-20）：a60ba6a7 把 project-memory-extraction.ts:102-108 的到期分支
    // 从「resolve 后当作已释放」改成 reject("Memory extraction drain timed out")，因为
    // 超时只说明不再等待，不能向 session 生命周期谎报资源已释放。默认期限仍是 60s
    // （EXTRACTION_DRAIN_TIMEOUT_MS = 60_000），所以 59_999ms 不结束、61s 处必须是拒绝而非 resolve。
    let settled: "pending" | "resolved" | "rejected" = "pending";
    const draining = AgentRuntime.prototype.drainMemoryExtractions
      .call({ memoryExtractionScheduler: { drain: () => new Promise<void>(() => {}) } } as never)
      .then(
        () => {
          settled = "resolved";
          finished = true;
        },
        (error: unknown) => {
          settled = "rejected";
          expect(error).toBeInstanceOf(Error);
          expect((error as Error).message).toBe("Memory extraction drain timed out");
        },
      );
    await vi.advanceTimersByTimeAsync(59_999);
    expect(settled).toBe("pending");
    expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await draining;
    // drain 本身从未完成：到期只是停止等待。
    expect(settled).toBe("rejected");
    expect(finished).toBe(false);
  });

  it("returns immediately when there is no scheduled work", async () => {
    await expect(
      AgentRuntime.prototype.drainMemoryExtractions.call({} as never, null),
    ).resolves.toBeUndefined();
  });

  it.each([
    [{ enabled: true, cliStorageRoot: "/storage", use: true }, true],
    [{ enabled: false, cliStorageRoot: "/storage", use: true }, false],
    [{ enabled: true, cliStorageRoot: "/storage", use: false }, false],
  ] as const)("reports effective Memory enablement for preflight", (memory, expected) => {
    expect(
      AgentRuntime.prototype.isProjectMemoryEnabled.call({
        config: { memory },
        workspaceRoot: "/workspace",
      } as never),
    ).toBe(expected);
  });
});

import { describe, expect, it, vi } from "vitest";
import { PersistentCommandIndex } from "../src/zcode-protocol-v4/persistent-command-index.js";

const ack = (commandId: string, revisionAtDecision = 0) => ({
  commandId,
  status: "accepted" as const,
  revisionAtDecision,
});

describe("PersistentCommandIndex", () => {
  it("同 session 惰性加载一次，四个来源复用同一索引", async () => {
    const loadSession = vi.fn(async () => ({
      workspacePath: "/repo",
      facts: {
        transcript: [ack("transcript")],
        timeline: [ack("timeline")],
      },
    }));
    const index = new PersistentCommandIndex({ loadSession });

    expect(
      await index.lookup("transcript", { sessionId: "session-1", commandId: "transcript" }),
    ).toEqual(ack("transcript"));
    expect(
      await index.lookup("timeline", { sessionId: "session-1", commandId: "timeline" }),
    ).toEqual(ack("timeline"));
    expect(loadSession).toHaveBeenCalledTimes(1);
  });

  it("workspaceIdentity 优先于 workspacePath；foreign incremental record 明确拒绝", async () => {
    const index = new PersistentCommandIndex({
      loadSession: async () => ({
        workspacePath: "/same/path",
        workspaceIdentity: "remote:ssh:host-a:/same/path",
      }),
    });
    await expect(
      index.record(
        { workspacePath: "/same/path", workspaceIdentity: "remote:ssh:host-b:/same/path" },
        "session-1",
        "child",
        ack("fork"),
      ),
    ).rejects.toThrow("fault.command.queryForeignWorkspace");
  });

  it("incremental record 不触发第二次全量 load", async () => {
    const loadSession = vi.fn(async () => ({ workspacePath: "/repo" }));
    const index = new PersistentCommandIndex({ loadSession });
    await index.record({ workspacePath: "/repo" }, "session-1", "discarded", {
      commandId: "discarded",
      status: "failed",
      reasonCode: "fault.command.inputDiscardedOnRestart",
      revisionAtDecision: 0,
    });
    expect(
      await index.lookup("discarded", { sessionId: "session-1", commandId: "discarded" }),
    ).toMatchObject({ status: "failed" });
    expect(loadSession).toHaveBeenCalledTimes(1);
  });

  it("跨来源的增量 promotion 沿用准入凭据，异意图不能改写原结果", async () => {
    const target = { workspacePath: "/repo" };
    const key = { sessionId: "session-1", commandId: "queued" };
    const loadSession = vi.fn(async () => ({
      ...target,
      facts: { discarded: [{
        ...ack(key.commandId), status: "failed" as const,
        reasonCode: "fault.command.outcomeUnknown", requestIdentity: "original",
      }] },
    }));
    const index = new PersistentCommandIndex({ loadSession });
    const promoted = {
      ...ack(key.commandId, 12),
      result: { type: "inputAccepted" as const, delivery: "queue" as const, inputId: key.commandId },
    };
    await index.record(target, key.sessionId, "transcript", promoted);
    await expect(index.record(target, key.sessionId, "timeline", {
      ...ack(key.commandId), requestIdentity: "other",
    })).rejects.toThrow("proto.commandConflict");
    await expect(index.lookup("transcript", key)).resolves.toEqual({
      ...promoted, requestIdentity: "original",
    });
    expect(loadSession).toHaveBeenCalledTimes(1);
  });

  it("同号跨来源并发增量只接受原意图，等待加载期间外部对象变化不能改写凭据", async () => {
    const target = { workspacePath: "/repo" };
    const key = { sessionId: "session-1", commandId: "fork" };
    const loading = Promise.withResolvers<typeof target>();
    const loadSession = vi.fn(() => loading.promise);
    const index = new PersistentCommandIndex({ loadSession });
    const original = {
      ...ack(key.commandId, 7), requestIdentity: "original",
      result: { type: "forkAssistant" as const, sessionId: "child" },
    };
    const first = index.record(target, key.sessionId, "child", original);
    const second = index.record(target, key.sessionId, "timeline", {
      ...ack(key.commandId), requestIdentity: "other",
    });
    original.requestIdentity = "other";
    original.result.sessionId = "other-child";
    loading.resolve(target);
    await first;
    await expect(second).rejects.toThrow("proto.commandConflict");
    expect(loadSession).toHaveBeenCalledTimes(1);
    await expect(index.lookup("timeline", key)).resolves.toBeNull();
    await expect(index.lookup("child", key)).resolves.toMatchObject({
      requestIdentity: "original", result: { sessionId: "child" },
    });
  });

  it("写入被拒时不能把新摘要挂到旧回执，也不能用精简增量抹掉失败原因", async () => {
    const target = { workspacePath: "/repo" };
    const key = { sessionId: "session-1", commandId: "old" };
    const failed = { ...ack(key.commandId, 7), status: "failed" as const, reasonCode: "fault.command.executionFailed" };
    const index = new PersistentCommandIndex({
      loadSession: async () => ({ ...target, facts: { timeline: [failed] } }),
    });
    await expect(index.record(target, key.sessionId, "timeline", {
      ...ack(key.commandId), requestIdentity: "other",
    })).rejects.toThrow("fault.command.queryUnavailable");
    await expect(index.lookup("timeline", key)).resolves.toEqual(failed);
    await index.record(target, key.sessionId, "timeline", { ...ack(key.commandId), status: "failed" });
    await expect(index.lookup("timeline", key)).resolves.toEqual(failed);
  });

  it("冷加载后的裸 marker 增量不遮住更低优先级的完整 child 回执", async () => {
    const target = { workspacePath: "/repo" };
    const key = { sessionId: "parent", commandId: "fork" };
    const child = {
      ...ack(key.commandId, 9), requestIdentity: "original",
      result: { type: "forkAssistant" as const, sessionId: "child" },
    };
    const index = new PersistentCommandIndex({
      loadSession: async () => ({ ...target, facts: { child: [child] } }),
    });
    await index.record(target, key.sessionId, "timeline", ack(key.commandId));
    const receipt = await index.lookup("timeline", key) ?? await index.lookup("child", key);
    expect(receipt).toEqual(child);
    await expect(index.lookup("child", key)).resolves.toEqual(child);
  });

  it("同代加载找不到会话时，所有等待写入都必须失败，不能把前一个清理误判为换代", async () => {
    const index = new PersistentCommandIndex({ loadSession: async () => null });
    const writes = ["one", "two"].map((id) => index.record({ workspacePath: "/repo" }, "s", "timeline", ack(id)));
    await Promise.all(writes.map((write) => expect(write).rejects.toThrow("fault.command.querySessionNotFound")));
  });

  it("损坏的冷启动摘要拒绝建索引，恢复后重读原事实", async () => {
    const key = { sessionId: "s", commandId: "fork" };
    const good = { ...ack(key.commandId), requestIdentity: "original" };
    const index = new PersistentCommandIndex({
      loadSession: vi.fn()
        .mockResolvedValueOnce({ workspacePath: "/repo", facts: { child: [{ ...good, requestIdentity: "" }] } })
        .mockResolvedValueOnce({ workspacePath: "/repo", facts: { child: [good] } }),
    });
    await expect(index.lookup("child", key)).rejects.toThrow("fault.command.queryUnavailable");
    await expect(index.lookup("child", key)).resolves.toEqual(good);
  });

  it("等待中的旧代增量不能在失效后写进新实例", async () => {
    const old = Promise.withResolvers<{ workspacePath: string }>();
    const target = { workspacePath: "/repo" };
    const key = { sessionId: "session-1", commandId: "fork" };
    const current = { ...ack(key.commandId, 7), requestIdentity: "current" };
    const index = new PersistentCommandIndex({
      loadSession: vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue({
        ...target, facts: { child: [current] },
      }),
    });
    const recording = index.record(target, key.sessionId, "child", ack(key.commandId, 1));
    index.invalidate(key.sessionId);
    await expect(index.lookup("child", key)).resolves.toEqual(current);
    old.resolve(target);
    await recording;
    await expect(index.lookup("child", key)).resolves.toEqual(current);
  });

  it("旧加载被 promotion 失效后不返回旧空结果或覆盖新索引", async () => {
    const stale = Promise.withResolvers<{ workspacePath: string }>();
    let first = true;
    const index = new PersistentCommandIndex({
      loadSession: async () => {
        if (!first) return { workspacePath: "/repo", facts: { transcript: [ack("fresh")] } };
        first = false;
        return stale.promise;
      },
    });
    const key = { sessionId: "session-1", commandId: "fresh" };
    const pending = index.lookup("transcript", key);
    index.invalidate("session-1");
    expect(await index.lookup("transcript", key)).toEqual(ack("fresh"));
    stale.resolve({ workspacePath: "/repo" });
    expect(await pending).toEqual(ack("fresh"));
  });

  it("一次四来源空读共享索引，已存在会话的未命中不能遮住随后提交的回执", async () => {
    const key = { sessionId: "s", commandId: "late" };
    const target = { workspacePath: "/repo" };
    const loadSession = vi.fn().mockResolvedValueOnce({ ...target, facts: { transcript: [ack("other")] } })
      .mockResolvedValue({ ...target, facts: { transcript: [ack(key.commandId, 4)] } });
    const index = new PersistentCommandIndex({ loadSession });
    for (const source of ["transcript", "timeline", "child", "discarded"] as const) {
      await expect(index.lookup(source, key)).resolves.toBeNull();
    }
    expect(loadSession).toHaveBeenCalledTimes(1);
    await expect(index.lookup("transcript", key)).resolves.toEqual(ack(key.commandId, 4));
    expect(loadSession).toHaveBeenCalledTimes(2);
  });

  it("旧代读取异常不能污染换代后的事实，跨来源之间的失效不能把 promotion 读成空", async () => {
    const key = { sessionId: "s", commandId: "late" };
    const target = { workspacePath: "/repo" };
    const stale = Promise.withResolvers<typeof target>();
    const loadSession = vi.fn().mockReturnValueOnce(stale.promise).mockResolvedValueOnce(target)
      .mockResolvedValue({ ...target, facts: { transcript: [ack(key.commandId)] } });
    const index = new PersistentCommandIndex({ loadSession });
    const reading = index.lookup("transcript", key);
    index.invalidate(key.sessionId);
    stale.reject(new Error("old read failed"));
    await expect(reading).resolves.toBeNull();
    index.invalidate(key.sessionId);
    const found = await index.lookup("timeline", key) ?? await index.lookup("child", key) ??
      await index.lookup("discarded", key);
    expect(found).toEqual(ack(key.commandId));
    expect(loadSession).toHaveBeenCalledTimes(3);
  });

  it("同来源的冲突不能半写摘要或替换原结果，补齐消息 ID 不倒退决策水位", async () => {
    const target = { workspacePath: "/repo" };
    const key = { sessionId: "s", commandId: "input" };
    const result = { type: "inputAccepted" as const, inputId: key.commandId, delivery: "queue" as const };
    const confirmed = { ...ack(key.commandId, 8), result: { ...result, messageId: "user" } };
    const index = new PersistentCommandIndex({
      loadSession: async () => ({ ...target, facts: { transcript: [confirmed] } }),
    });
    await expect(index.record(target, key.sessionId, "transcript", {
      ...ack(key.commandId), requestIdentity: "wrong", result: { ...result, messageId: "other" },
    })).rejects.toThrow("fault.command.queryUnavailable");
    await index.record(target, key.sessionId, "transcript", { ...ack(key.commandId), result });
    await expect(index.lookup("transcript", key)).resolves.toEqual(confirmed);
  });

  it("失败或结果未知不能被迟到的裸增量覆盖，未决事实下一次可重新查证", async () => {
    const target = { workspacePath: "/repo" };
    const key = { sessionId: "s", commandId: "input" };
    const failed = { ...ack(key.commandId), status: "failed" as const, reasonCode: "fault.command.outcomeUnknown" };
    const loadSession = vi.fn().mockResolvedValueOnce({ ...target, facts: { discarded: [failed] } })
      .mockResolvedValue({ ...target, facts: { transcript: [ack(key.commandId, 2)] } });
    const index = new PersistentCommandIndex({ loadSession });
    await index.record(target, key.sessionId, "timeline", ack(key.commandId));
    await expect(index.lookup("timeline", key)).resolves.toEqual(failed);
    await expect(index.lookup("transcript", key)).resolves.toEqual(ack(key.commandId, 2));
    expect(loadSession).toHaveBeenCalledTimes(2);
  });

  it("迟到的接纳 ACK 不是已执行证明，不能冲掉取消、失败或结果未知", async () => {
    const target = { workspacePath: "/repo" };
    const key = { sessionId: "s", commandId: "input" };
    for (const reasonCode of ["fault.command.inputCancelled", "fault.command.executionFailed", "fault.command.outcomeUnknown"]) {
      const failed = { ...ack(key.commandId), status: "failed" as const, reasonCode };
      const index = new PersistentCommandIndex({
        loadSession: async () => ({ ...target, facts: { discarded: [failed] } }),
      });
      await index.record(target, key.sessionId, "timeline", {
        ...ack(key.commandId), result: { type: "inputAccepted", inputId: key.commandId, delivery: "queue" },
      });
      await expect(index.lookup("timeline", key)).resolves.toEqual(failed);
    }
  });

  it("读取失败不缓存，恢复后可重试", async () => {
    let attempts = 0;
    const index = new PersistentCommandIndex({
      loadSession: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("sqlite busy");
        return { workspacePath: "/repo", facts: { transcript: [ack("recovered")] } };
      },
    });
    await expect(
      index.lookup("transcript", { sessionId: "session-1", commandId: "recovered" }),
    ).rejects.toThrow("sqlite busy");
    await expect(
      index.lookup("transcript", { sessionId: "session-1", commandId: "recovered" }),
    ).resolves.toEqual(ack("recovered"));
  });

  it("session unknown 不缓存，后续持久化出现后可见", async () => {
    let available = false;
    const loadSession = vi.fn(async () =>
      available ? { workspacePath: "/repo", facts: { transcript: [ack("appeared")] } } : null,
    );
    const index = new PersistentCommandIndex({ loadSession });
    const key = { sessionId: "session-later", commandId: "appeared" };
    await expect(index.lookup("transcript", key)).resolves.toBeNull();
    available = true;
    await expect(index.lookup("transcript", key)).resolves.toEqual(ack("appeared"));
    expect(loadSession).toHaveBeenCalledTimes(2);
  });
});

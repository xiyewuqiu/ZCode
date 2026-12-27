import assert from "node:assert/strict";
import type { IZCodeTaskService } from "@zcode/services";
import type { BotProvider, ZCodeStreamEvent } from "@zcode/shared";
import {
  createBotModelSelectionView,
  createBotsServiceHarness,
  createFeishuConfig,
  createRecordingFeishuFetch,
  readBotSyntheticFixture,
  type RecordedRequest,
} from "#e2e/bots/helpers/bots-service-harness";

type Prompt = Parameters<IZCodeTaskService["sendPrompt"]>[0];
type Harness = ReturnType<typeof createBotsServiceHarness>;
type InboundAttachments = Parameters<Harness["service"]["handleInboundMessage"]>[0]["attachments"];

const TASK_ID = "task-e2e-bot";
// Telegram/微信的 Typing 每 4 秒续发一次；观察窗口超过一个周期才能证明已经停止。
const TYPING_OBSERVE_MS = 5_000;
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9xkAAAAASUVORK5CYII=";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 按渠道识别 Typing 请求：Telegram sendChatAction、微信 sendtyping、飞书 Typing reaction。 */
function typingRequests(requests: RecordedRequest[]): RecordedRequest[] {
  return requests.filter((request) => /sendChatAction|\/sendtyping|\/reactions/u.test(request.url));
}

function feishuReactionDeletes(requests: RecordedRequest[]): number {
  return requests.filter((r) => r.url.includes("/reactions") && r.method === "DELETE").length;
}

function setupProvider(provider: BotProvider) {
  const requests: RecordedRequest[] = [];
  const feishuFetch = createRecordingFeishuFetch(requests);
  globalThis.fetch = async (input, init) => {
    if (provider === "feishu") {
      // 共享替身先匹配 /im/v1/messages，reaction POST 拿不到 reaction_id，删除会被跳过；
      // 真实飞书返回 reaction_id，这里按真实响应补上，才能观察 Typing reaction 的删除。
      if (String(input).includes("/reactions") && init?.method === "POST") {
        requests.push({ url: String(input), method: "POST" });
        return Response.json({ code: 0, data: { reaction_id: "e2e-typing-reaction" } });
      }
      return feishuFetch(input, init);
    }
    requests.push({ url: String(input), method: init?.method ?? "GET" });
    // 微信 sendtyping 需要先拿到 typing_ticket。
    return new Response(JSON.stringify({ ok: true, ret: 0, typing_ticket: "e2e-ticket" }));
  };
  const config = createFeishuConfig();
  const bot = {
    ...config.bots[0]!,
    provider,
    replyMode: provider === "feishu" ? ("streaming_card" as const) : ("assistant_changes" as const),
  };
  config.bots = [bot];
  // 续聊路径要求会话有可用的有效选择；与 BOT-E2E-BASIS-01 相同的绑定方式。
  const view = createBotModelSelectionView();
  const selection = view.preferredSelection!;
  const broadcastEvents: string[] = [];
  const h = createBotsServiceHarness({
    config,
    modelSelectionService: {
      getView: async () => ({ ...view, effectiveSelection: selection }),
    },
    broadcastService: {
      send: async (message) => {
        const event = (message as { payload?: { event?: unknown } }).payload?.event;
        if (typeof event === "string") broadcastEvents.push(event);
      },
    },
  });
  h.zcodeTaskService.getTaskModelSelection = async () => selection;
  // 任务服务替身按 CLI 命令账本回复：同一个 commandId 第二次提交返回 duplicate，不开新一轮。
  const admitted = new Set<string>();
  h.zcodeTaskService.sendPrompt = async (params: Prompt) => {
    h.sendPromptCalls.push(params);
    const duplicate = admitted.has(params.traceId);
    admitted.add(params.traceId);
    return {
      commandId: params.traceId,
      status: duplicate ? "duplicate" : "accepted",
      revisionAtDecision: 1,
    };
  };
  let taskStatus = "running";
  h.zcodeTaskService.getTaskSnapshot = async () => ({
    meta: { taskId: TASK_ID, title: "E2E Bot Task", status: taskStatus },
    messages: [],
  });
  const replies: unknown[] = [];
  const send = async (
    providerMessageId: string,
    text: string,
    attachments?: InboundAttachments,
  ) => {
    const reply = await h.service.handleInboundMessage({
      botId: bot.id,
      actor: {
        botId: bot.id,
        provider,
        providerUserId: bot.providerUserId!,
        chatType: "private",
        providerContextToken: "e2e-context",
        providerMessageId,
      },
      text,
      ...(attachments ? { attachments } : {}),
    });
    replies.push(reply);
    return reply;
  };
  const waitForPrompts = (count: number) =>
    browser.waitUntil(async () => h.sendPromptCalls.length >= count, {
      timeout: 10_000,
      timeoutMsg: `${provider} 私聊输入没有提交第 ${count} 次，回复：${JSON.stringify(replies)}`,
    });
  const traceIdAt = (index: number) => (h.sendPromptCalls[index] as Prompt).traceId;
  const startTurn = async (traceId: string, inputId = traceId) => {
    await h.subscriptions[0]!.listener({
      taskId: TASK_ID,
      traceId,
      inputId,
      type: "task_run_started",
      startedAt: Date.now(),
      inputOrigin: "desktop",
    } as ZCodeStreamEvent);
  };
  const finishTurn = async (traceId: string, inputId = traceId) => {
    await h.subscriptions[0]!.listener({
      taskId: TASK_ID,
      traceId,
      inputId,
      type: "task_complete",
      stopReason: "end_turn",
    } as ZCodeStreamEvent);
  };
  // Bot 自己发起的一轮未结束时，私聊新消息会被“任务运行中”拒绝；线上重投发生在该轮结束之后。
  const completeTurn = async (traceId: string) => {
    await startTurn(traceId);
    await finishTurn(traceId);
  };
  return {
    h,
    requests,
    broadcastEvents,
    send,
    waitForPrompts,
    traceIdAt,
    startTurn,
    finishTurn,
    completeTurn,
    setTaskStatus: (status: string) => {
      taskStatus = status;
    },
  };
}

describe("BOT-E2E-RD-01 private redelivery keeps one command id", () => {
  const originalFetch = globalThis.fetch;
  let harness: Harness | undefined;
  afterEach(async () => {
    await harness?.service.disposeAllAndWait();
    harness = undefined;
    globalThis.fetch = originalFetch;
  });

  for (const provider of ["feishu", "telegram", "weixin"] satisfies BotProvider[]) {
    it(`${provider}: an idle duplicate reuses the command id and settles typing and running state`, async () => {
      const fixture = await readBotSyntheticFixture("private-redelivery.json");
      assert.equal(fixture.caseId, "BOT-E2E-RD-01");
      const s = setupProvider(provider);
      harness = s.h;

      await s.send("e2e-message-a", `${fixture.promptMarker} A`);
      await s.waitForPrompts(1);
      await s.completeTurn(s.traceIdAt(0));
      s.setTaskStatus("completed");
      const deletesBefore = feishuReactionDeletes(s.requests);
      const eventsBefore = s.broadcastEvents.length;
      // 直接进入业务处理，等同于内存去重过期后、或游标未提交时的重投。
      await s.send("e2e-message-a", `${fixture.promptMarker} A`);
      await s.waitForPrompts(2);
      assert.equal(s.traceIdAt(1), s.traceIdAt(0), "同一条消息重投必须复用同一个 commandId");

      // duplicate 不开新一轮、没有终态事件；Bot 必须按 CLI 快照（空闲）自行收口。
      await browser.waitUntil(
        async () => s.broadcastEvents.slice(eventsBefore).includes("completed"),
        { timeout: 5_000, timeoutMsg: `${provider} duplicate 后没有向桌面广播 completed` },
      );
      if (provider === "feishu") {
        assert.ok(
          feishuReactionDeletes(s.requests) > deletesBefore,
          "飞书 duplicate 后必须删除 Typing reaction",
        );
      } else {
        const settled = typingRequests(s.requests).length;
        await sleep(TYPING_OBSERVE_MS);
        assert.equal(
          typingRequests(s.requests).length,
          settled,
          `${provider} duplicate 收口后仍在续发 Typing`,
        );
      }

      // 运行标记已清：下一条新消息不会被“任务运行中”拒绝，并使用新的 commandId。
      await s.send("e2e-message-b", `${fixture.promptMarker} B`);
      await s.waitForPrompts(3);
      assert.notEqual(s.traceIdAt(2), s.traceIdAt(0), "新消息必须使用新的 commandId");
    });

    it(`${provider}: a duplicate while the task still runs keeps typing until that run ends`, async () => {
      const fixture = await readBotSyntheticFixture("private-redelivery.json");
      const s = setupProvider(provider);
      harness = s.h;

      await s.send("e2e-message-a", `${fixture.promptMarker} A`);
      await s.waitForPrompts(1);
      await s.completeTurn(s.traceIdAt(0));
      // Bot 自己的一轮已结束，但会话里还有别的轮次在执行（例如桌面排队的输入）。
      s.setTaskStatus("running");
      const deletesBefore = feishuReactionDeletes(s.requests);
      const eventsBefore = s.broadcastEvents.length;
      await s.send("e2e-message-a", `${fixture.promptMarker} A`);
      await s.waitForPrompts(2);
      const typingAtDuplicate = typingRequests(s.requests).length;
      await sleep(TYPING_OBSERVE_MS);

      assert.ok(
        !s.broadcastEvents.slice(eventsBefore).includes("completed"),
        "任务仍在运行时不能广播 completed",
      );
      if (provider === "feishu") {
        assert.equal(feishuReactionDeletes(s.requests), deletesBefore, "不能误删运行中的 reaction");
      } else {
        assert.ok(
          typingRequests(s.requests).length > typingAtDuplicate,
          `${provider} 任务仍在运行时 Typing 被误停`,
        );
      }

      // 正在执行的那一轮结束后，按原有终态路径清理。
      await s.completeTurn("e2e-other-running-turn");
      if (provider === "feishu") {
        assert.ok(feishuReactionDeletes(s.requests) > deletesBefore, "终态后必须删除 reaction");
      } else {
        const settled = typingRequests(s.requests).length;
        await sleep(TYPING_OBSERVE_MS);
        assert.equal(
          typingRequests(s.requests).length,
          settled,
          `${provider} 终态后仍在续发 Typing`,
        );
      }
    });
  }

  it("feishu: /stop never discovers a target on demand or revives a late observation", async () => {
    const fixture = await readBotSyntheticFixture("private-redelivery.json");
    const s = setupProvider("feishu");
    harness = s.h;
    const stops: unknown[] = [];
    const reads: string[] = [];
    const late = Promise.withResolvers<{ sourceCommandId: string; executionId: string }>();
    const observations = [
      { executionId: "missing-source" },
      { executionId: "wrong-source", sourceCommandId: "trace-b" },
      late.promise,
    ];
    s.h.zcodeTaskService.readBotTopicExecution = async ({ taskId }: { taskId: string }) => {
      reads.push(taskId);
      return observations.shift();
    };
    s.h.zcodeTaskService.stopGeneration = async (params: unknown) => {
      stops.push(params);
    };
    await s.send("e2e-message-a", `${fixture.promptMarker} A`);
    await s.waitForPrompts(1);
    const refuse = async (id: string, expectedReads: number) => {
      const reply = await s.send(id, "/stop");
      assert.equal(reply.length, 1);
      assert.equal(reply[0]!.text, "未执行停止：无法确认原来的执行轮次，请查看任务状态。");
      assert.deepEqual(reads, Array(expectedReads).fill(TASK_ID));
      assert.deepEqual(stops, []);
    };
    await refuse("stop-before-start", 0);
    await s.startTurn(s.traceIdAt(0), "input-a");
    await refuse("stop-no-source", 1);
    await s.finishTurn(s.traceIdAt(0), "input-a");
    // traceId 恰好匹配也不算命中：只有 sourceCommandId 与 inputId 对应才可信。
    await s.startTurn("trace-b", "input-b");
    await refuse("stop-wrong-source", 2);
    await s.finishTurn("trace-b", "input-b");
    await s.startTurn("trace-c", "input-c");
    await refuse("stop-observation-pending", 3);
    await s.finishTurn("trace-c", "input-c");
    late.resolve({ sourceCommandId: "input-c", executionId: "expired-execution" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await refuse("stop-after-terminal", 3);
  });

  it("feishu: a stop receipt alone cannot clear the running turn or its Typing", async () => {
    const fixture = await readBotSyntheticFixture("private-redelivery.json");
    const s = setupProvider("feishu");
    harness = s.h;
    const stops: unknown[] = [];
    s.h.zcodeTaskService.stopGeneration = async (params: unknown) => {
      stops.push(params);
    };
    await s.send("e2e-stop-active", `${fixture.promptMarker} A`);
    await s.waitForPrompts(1);
    const inputId = s.traceIdAt(0);
    s.h.zcodeTaskService.readBotTopicExecution = async () => ({
      sourceCommandId: inputId,
      executionId: "active-execution",
    });
    await s.startTurn(inputId);
    const reactions = () =>
      s.requests
        .filter((request) => request.url.includes("/e2e-stop-active/reactions"))
        .map((request) => request.method);
    assert.deepEqual(reactions(), ["POST"]);
    s.broadcastEvents.length = 0;
    await s.send("e2e-stop-ack", "/stop");
    assert.deepEqual(stops, [{ taskId: TASK_ID, expectedForegroundExecutionId: "active-execution" }]);
    const blocked = await s.send("e2e-stop-busy", `${fixture.promptMarker} B`);
    assert.deepEqual(blocked.map((reply) => reply.text), [
      "当前任务正在运行，稍后再试，或使用 **/停止** 停止当前任务。",
    ]);
    assert.equal(s.h.sendPromptCalls.length, 1);
    assert.deepEqual(reactions(), ["POST"]);
    assert.deepEqual(s.broadcastEvents, ["updated"]);
    await s.finishTurn(inputId);
    assert.deepEqual(reactions(), ["POST", "DELETE"]);
    assert.deepEqual(s.broadcastEvents, ["updated", "completed"]);
  });

  it("feishu: a queued /stop cannot retarget E2 after E1 ends", async () => {
    const fixture = await readBotSyntheticFixture("private-redelivery.json");
    const s = setupProvider("feishu");
    harness = s.h;
    const stops: unknown[] = [];
    const release = Promise.withResolvers<void>();
    let reads = 0;
    let foreground = { sourceCommandId: "input-a", executionId: "execution-1" };
    s.h.zcodeTaskService.readBotTopicExecution = async () => {
      reads++;
      return foreground;
    };
    s.h.zcodeTaskService.stopGeneration = async (params: unknown) => {
      stops.push(params);
      await release.promise;
    };
    await s.send("e2e-message-a", `${fixture.promptMarker} A`);
    await s.waitForPrompts(1);
    await s.startTurn(s.traceIdAt(0), "input-a");
    const firstTarget = { taskId: TASK_ID, expectedForegroundExecutionId: "execution-1" };
    const first = s.send("stop-first", "/stop");
    // 首次停止占住同一私聊的入站队列，第二次命令到达时仍是 E1。用回执屏障而非延时换轮。
    const queued = s.send("stop-queued", "/stop");
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(stops, [firstTarget]);
      await s.finishTurn(s.traceIdAt(0), "input-a");
      foreground = { sourceCommandId: "input-b", executionId: "execution-2" };
      await s.startTurn("trace-b", "input-b");
      assert.equal(reads, 2);
      s.broadcastEvents.length = 0;
    } finally {
      release.resolve();
    }
    const [status, stale] = await Promise.all([first, queued]);
    assert.equal(status.length, 1);
    assert.match(status[0]!.text, /运行中/u);
    assert.deepEqual(stale.map((reply) => reply.text), [
      "未执行停止：无法确认原来的执行轮次，请查看任务状态。",
    ]);
    assert.deepEqual(stops, [firstTarget]);
    assert.deepEqual(s.broadcastEvents, ["updated"]);
    // 新下达的命令仍能命中 E2；旧回执没有伪造终态或清除新目标。
    await s.send("stop-second", "/stop");
    assert.deepEqual(stops, [
      firstTarget,
      { taskId: TASK_ID, expectedForegroundExecutionId: "execution-2" },
    ]);
    assert.equal(reads, 2);
    assert.deepEqual(s.broadcastEvents, ["updated", "updated"]);
  });

  for (const outcome of ["idle snapshot", "send failure"] as const) {
    it(`feishu: A's late ${outcome} cannot settle B`, async () => {
      const fixture = await readBotSyntheticFixture("private-redelivery.json");
      const s = setupProvider("feishu");
      harness = s.h;
      const task = s.h.zcodeTaskService;
      const text = `${fixture.promptMarker} A`;
      await s.send("e2e-late-a", text);
      await s.waitForPrompts(1);
      await s.completeTurn(s.traceIdAt(0));

      // 只挂起 A 的回执。B 的忙碌检查要独立读到空闲，不能靠伪造 A 的第二次终态放行。
      const release = Promise.withResolvers<void>();
      const { sendPrompt, getTaskSnapshot } = task;
      let waiting = false;
      if (outcome === "idle snapshot") {
        task.getTaskSnapshot = async () => {
          waiting = true;
          await release.promise;
          return { meta: { status: "completed" } };
        };
      } else {
        task.sendPrompt = async (params: Prompt) => {
          s.h.sendPromptCalls.push(params);
          waiting = true;
          await release.promise;
          throw new Error("E2E_LATE_A_FAILURE");
        };
      }
      try {
        await s.send("e2e-late-a", text);
        await s.waitForPrompts(2);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(waiting, true);
        assert.equal(s.traceIdAt(1), s.traceIdAt(0));
        task.sendPrompt = sendPrompt;
        task.getTaskSnapshot = getTaskSnapshot;
        s.setTaskStatus("completed");
        await s.send("e2e-late-b", `${fixture.promptMarker} B`);
        await s.waitForPrompts(3);
        assert.notEqual(s.traceIdAt(2), s.traceIdAt(0));
        s.setTaskStatus("running");
        await s.startTurn(s.traceIdAt(2));
        assert.ok(s.requests.some((r) => r.method === "POST" && r.url.includes("/e2e-late-b/reactions")));
        s.broadcastEvents.length = 0;
        s.requests.length = 0;
      } finally {
        release.resolve();
      }
      // 屏障释放后排空内存替身的微任务，旧回执不得触发任何终态、错误投递或 Typing 删除。
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(s.broadcastEvents, []);
      assert.deepEqual(s.requests.filter((r) => r.method === "POST" || r.method === "DELETE"), []);
      const blocked = await s.send("e2e-late-c", `${fixture.promptMarker} C`);
      assert.deepEqual(blocked.map((reply) => reply.text), [
        "当前任务正在运行，稍后再试，或使用 **/停止** 停止当前任务。",
      ]);
      assert.equal(s.h.sendPromptCalls.length, 3);
      await s.finishTurn(s.traceIdAt(2));
      assert.deepEqual(s.broadcastEvents, ["completed"]);
      assert.equal(
        s.requests.filter((r) => r.method === "DELETE" && r.url.includes("/e2e-late-b/reactions/")).length,
        1,
      );
    });
  }

  for (const outcome of ["missing", "failed"] as const) {
    it(`feishu: a ${outcome} duplicate snapshot is not proof of idle`, async () => {
      const fixture = await readBotSyntheticFixture("private-redelivery.json");
      const s = setupProvider("feishu");
      harness = s.h;
      const text = `${fixture.promptMarker} A`;
      await s.send("e2e-unknown-a", text);
      await s.waitForPrompts(1);
      await s.completeTurn(s.traceIdAt(0));
      let reads = 0;
      s.h.zcodeTaskService.getTaskSnapshot = async () => {
        reads++;
        if (outcome === "failed") throw new Error("E2E_SNAPSHOT_UNAVAILABLE");
        return null;
      };
      const before = s.broadcastEvents.length;
      const deletes = feishuReactionDeletes(s.requests);
      await s.send("e2e-unknown-a", text);
      await s.waitForPrompts(2);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(s.traceIdAt(1), s.traceIdAt(0));
      assert.equal(reads, 1);
      assert.deepEqual(s.broadcastEvents.slice(before), ["resumed", "prompt_sent"]);
      assert.equal(feishuReactionDeletes(s.requests), deletes);
    });
  }

  it("attachment inputs keep a random command id on the legacy send path", async () => {
    const fixture = await readBotSyntheticFixture("private-redelivery.json");
    const s = setupProvider("feishu");
    harness = s.h;
    const attachments: InboundAttachments = [
      {
        id: "e2e-redelivery-attachment",
        kind: "image",
        filename: "redelivery.png",
        mimeType: "image/png",
        dataBase64: PNG_BASE64,
      },
    ];
    await s.send("e2e-message-attachment", `${fixture.promptMarker} file`, attachments);
    await s.waitForPrompts(1);
    await s.completeTurn(s.traceIdAt(0));
    s.setTaskStatus("completed");
    await s.send("e2e-message-attachment", `${fixture.promptMarker} file`, attachments);
    await s.waitForPrompts(2);
    // 旧 session/send 不按 inputId 去重；固定 ID 没有保护，还会让两轮共用一个 inputId。
    assert.ok((s.h.sendPromptCalls[0] as Prompt).attachments?.length, "首次提交必须带附件");
    assert.notEqual(s.traceIdAt(1), s.traceIdAt(0), "附件输入必须保留随机 commandId");
  });
});

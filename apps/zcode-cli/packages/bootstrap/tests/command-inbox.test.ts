// Command inbox 单测（M2，10-protocol-spec §6.2/§6.3 的 ACK 裁决表）。
import { describe, expect, it, vi } from "vitest";
import type {
  CommandAck,
  CommandEnvelope,
  CommandPayloadMap,
  ConversationInputIntent,
} from "@zcode/shared/zcode-protocol-v4";
import { PROTOCOL_V4_LIMITS } from "@zcode/shared/zcode-protocol-v4";
import type { CommandInboxHost } from "../src/zcode-protocol-v4/command-inbox.js";
import { CommandInbox, mayInterruptForeground } from "../src/zcode-protocol-v4/command-inbox.js";
import { V4CommandExecutor } from "../src/zcode-protocol-v4/commands/executor.js";
import type { V4SessionRecordView } from "../src/zcode-protocol-v4/commands/types.js";
import { V4InteractionRegistry } from "../src/zcode-protocol-v4/interaction-registry.js";
import { captureSessionExecutionTarget } from "../src/session-execution/index.js";

function makeHost(overrides: Partial<CommandInboxHost> = {}): CommandInboxHost {
  return {
    getRevision: () => 7,
    getLogEpoch: () => "epoch-current",
    ...overrides,
  };
}

function envelope(partial: Partial<CommandEnvelope> = {}): CommandEnvelope {
  return {
    commandId: "cmd-1",
    clientId: "client-a",
    sessionId: "s-1",
    type: "sendText",
    payload: { text: "hello" },
    issuedAt: 1,
    ...partial,
  } as CommandEnvelope;
}

describe("CommandInbox ACK 裁决", () => {
  it("外部交互只把实际送达的裁决关联到原会话，原键回放不补写后来者身份", async () => {
    const registry = new V4InteractionRegistry({ now: () => 10 });
    const executor = new V4CommandExecutor({ getRecord: () => undefined, interactions: registry });
    const delivered = vi.fn();
    const remove = registry.register("ask", delivered, { kind: "askUserQuestion", sessionId: "s-1" });
    const inbox = new CommandInbox(makeHost());
    const request = envelope({
      type: "resolveInteraction", clientId: "external:a",
      payload: { interactionId: "ask", answer: { freeText: "private response" } },
    });
    const admitted = await inbox.handle(request);
    if (admitted.kind !== "execute") throw new Error("expected interaction admission");
    const result = await executor.execute(admitted.envelope);
    remove();
    const ack = admitted.settle({ status: "accepted", result });
    expect(ack).toMatchObject({
      externalBinding: { sessionId: "s-1", type: "resolveInteraction", clientId: "external:a", interactionId: "ask" },
      result: { type: "resolveInteraction", resolvedBy: { clientId: "external:a" } },
    });
    expect(JSON.stringify(ack)).not.toContain("private response");
    expect((await inbox.handle(request)).ack).toEqual({ ...ack, status: "duplicate" });
    expect((await inbox.handle({ ...request, clientId: "external:b" })).ack.reasonCode).toBe("proto.commandConflict");
    expect((await inbox.query([{ sessionId: "s-1", commandId: request.commandId }]))[0]?.result).toEqual(ack);
    expect(delivered).toHaveBeenCalledOnce();
    await expect(executor.execute({ ...request, commandId: "late" })).resolves.toBeUndefined();
  });

  it("外部空结果控制命令只绑定新裁决，不以重投参数认领旧事实", async () => {
    const request = envelope({ type: "compact", payload: {}, clientId: "external:a" });
    const inbox = new CommandInbox(makeHost());
    const admitted = await inbox.handle(request);
    if (admitted.kind !== "execute") throw new Error("expected compact admission");
    const ack = admitted.settle({ status: "accepted" });
    expect(ack.externalBinding).toEqual({ clientId: "external:a", sessionId: "s-1", type: "compact" });
    expect(ack.result).toBeUndefined();
    const cold = new CommandInbox(makeHost({
      lookupTimelineCommand: async () => ({ commandId: request.commandId, status: "accepted", revisionAtDecision: 7 }),
    }));
    expect((await cold.handle(request)).ack).not.toHaveProperty("externalBinding");
  });
  it("重启等待在途命令结算，之后查询重新读取持久事实", async () => {
    const lookup = vi.fn(async () => null);
    const inbox = new CommandInbox(makeHost({ lookupDiscardedCommand: lookup }));
    const outcome = await inbox.handle(envelope());
    if (outcome.kind !== "execute") throw new Error("expected execution");
    let reset = false;
    const resetting = inbox.resetReleasedSession("s-1").then(() => {
      reset = true;
    });
    await Promise.resolve();
    expect(reset).toBe(false);
    outcome.settle({ status: "accepted" });
    await resetting;
    expect(inbox.hasPinnedSessionState("s-1")).toBe(false);
    const result = await inbox.query([{ sessionId: "s-1", commandId: "cmd-1" }]);
    expect(result[0]?.result).toBe("unknown");
    expect(lookup).toHaveBeenCalled();
  });
  it("cold preparation runs after deduplication inside session admission", async () => {
    let revision: number | null = null;
    const prepareDecision = vi.fn(async () => {
      revision = 0;
    });
    const inbox = new CommandInbox(makeHost({ getRevision: () => revision, prepareDecision }));
    const command = envelope({ type: "deleteSession", payload: {} });
    const first = await inbox.handle(command);
    expect(first.kind).toBe("execute");
    if (first.kind !== "execute") return;
    revision = null;
    first.settle({ status: "accepted" });
    const retry = await inbox.handle(command);
    expect(retry.ack.status).toBe("duplicate");
    expect(prepareDecision).toHaveBeenCalledTimes(1);
  });
  it("合法命令 → accepted，revisionAtDecision = 当前 revision", async () => {
    const inbox = new CommandInbox(makeHost());
    const outcome = await inbox.handle(envelope());
    expect(outcome.kind).toBe("execute");
    if (outcome.kind !== "execute") return;
    expect(outcome.ack).toEqual({
      commandId: "cmd-1",
      status: "accepted",
      revisionAtDecision: 7,
    });
  });

  it("payload 非法 → rejected proto.invalidPayload", async () => {
    const inbox = new CommandInbox(makeHost());
    const outcome = await inbox.handle(envelope({ payload: { nope: true } }));
    expect(outcome.kind).toBe("ack");
    if (outcome.kind !== "ack") return;
    expect(outcome.ack.status).toBe("rejected");
    expect(outcome.ack.reasonCode).toBe("proto.invalidPayload");
  });

  it("未知会话 → rejected proto.sessionNotFound", async () => {
    const inbox = new CommandInbox(makeHost({ getRevision: () => null }));
    const outcome = await inbox.handle(envelope());
    expect(outcome.kind).toBe("ack");
    if (outcome.kind !== "ack") return;
    expect(outcome.ack.reasonCode).toBe("proto.sessionNotFound");
  });

  it("CAS 命令缺 revision/epoch → invalid；旧 epoch 优先于旧 revision稳定 stale", async () => {
    const inbox = new CommandInbox(makeHost());
    const missing = await inbox.handle(
      envelope({ type: "setAutoDrain", payload: { autoDrain: true } }),
    );
    expect(missing.kind).toBe("ack");
    if (missing.kind !== "ack") return;
    expect(missing.ack.reasonCode).toBe("proto.invalidPayload");

    const stale = await inbox.handle(
      envelope({
        commandId: "cmd-2",
        type: "retryTurn",
        payload: { target: { rowId: 4, entityId: "entity-4" } },
        baseRevision: 3,
        baseLogEpoch: "epoch-old",
      }),
    );
    expect(stale.kind).toBe("ack");
    if (stale.kind !== "ack") return;
    expect(stale.ack.status).toBe("stale");
    expect(stale.ack.reasonCode).toBe("proto.staleLogEpoch");
    expect(stale.ack.revisionAtDecision).toBe(7);

    const staleRevision = await inbox.handle(
      envelope({
        commandId: "cmd-3",
        type: "retryTurn",
        payload: { target: { rowId: 4, entityId: "entity-4" } },
        baseRevision: 3,
        baseLogEpoch: "epoch-current",
      }),
    );
    expect(staleRevision.kind).toBe("ack");
    if (staleRevision.kind === "ack") {
      expect(staleRevision.ack).toMatchObject({
        status: "stale",
        reasonCode: "proto.staleRevision",
      });
    }
  });

  it("Host 编排的 fork 到新 worktree（targetCwd）不按 revision CAS，仍校验 log epoch 与行目标", async () => {
    // worktree 建好后才发出，比用户点击晚数秒；期间标题等投影变化会推进 revision（docs/git/worktree.md §8.2）。
    const validateRowTarget = vi.fn(
      (): ReturnType<NonNullable<CommandInboxHost["validateRowTarget"]>> => ({ verdict: "allow" }),
    );
    const inbox = new CommandInbox(makeHost({ validateRowTarget }));
    const targetCwd = {
      cwd: "/Users/dev/.zcode/worktrees/3f2a/project",
      childSessionId: "sess_child",
      worktreeCreation: {
        path: "/Users/dev/.zcode/worktrees/3f2a/project",
        sha: "9e6d2f7",
        ref: null,
        output: "",
      },
    };
    const fork = (commandId: string, partial: Partial<CommandEnvelope>): CommandEnvelope =>
      envelope({
        commandId,
        type: "forkAssistant",
        payload: { target: { rowId: 4, entityId: "entity-4" }, targetCwd },
        baseRevision: 3,
        baseLogEpoch: "epoch-current",
        ...partial,
      });

    const deferred = await inbox.handle(fork("cmd-worktree-fork", {}));
    expect(deferred.kind).toBe("execute");
    expect(validateRowTarget).toHaveBeenCalledTimes(1);
    // 同一会话的 admission 串行：结算这条命令后才判下一条。
    if (deferred.kind === "execute") deferred.settle({ status: "accepted" });

    const staleEpoch = await inbox.handle(
      fork("cmd-worktree-fork-epoch", { baseLogEpoch: "epoch-old" }),
    );
    expect(staleEpoch.kind === "ack" && staleEpoch.ack.reasonCode).toBe("proto.staleLogEpoch");

    // 渲染进程的原地分叉没有 targetCwd，仍按 revision CAS。
    const inPlace = await inbox.handle(
      envelope({
        commandId: "cmd-in-place-fork",
        type: "forkAssistant",
        payload: { target: { rowId: 4, entityId: "entity-4" } },
        baseRevision: 3,
        baseLogEpoch: "epoch-current",
      }),
    );
    expect(inPlace.kind === "ack" && inPlace.ack.reasonCode).toBe("proto.staleRevision");
  });

  it("row target entity mismatch stale；当前 entity 但 action 不可用 rejected", async () => {
    const inbox = new CommandInbox(
      makeHost({
        validateRowTarget: (env) => {
          const target = (env.payload as { target: { entityId: string } }).target;
          return target.entityId === "entity-current"
            ? { verdict: "reject", reasonCode: "guard.actionUnavailable" }
            : { verdict: "stale", reasonCode: "proto.staleTarget" };
        },
      }),
    );
    const targetEnvelope = (commandId: string, entityId: string): CommandEnvelope =>
      envelope({
        commandId,
        type: "retryTurn",
        payload: { target: { rowId: 8, entityId } },
        baseRevision: 7,
        baseLogEpoch: "epoch-current",
      });

    const stale = await inbox.handle(targetEnvelope("cmd-stale-target", "entity-reused"));
    expect(stale.kind).toBe("ack");
    if (stale.kind === "ack") {
      expect(stale.ack).toMatchObject({
        status: "stale",
        reasonCode: "proto.staleTarget",
      });
    }
    const rejected = await inbox.handle(targetEnvelope("cmd-no-action", "entity-current"));
    expect(rejected.kind).toBe("ack");
    if (rejected.kind === "ack") {
      expect(rejected.ack).toMatchObject({
        status: "rejected",
        reasonCode: "guard.actionUnavailable",
      });
    }
  });

  it("guard reject / noop 按宿主裁决透传（晚到 stop = noop，§6.3）", async () => {
    const inbox = new CommandInbox(
      makeHost({
        guard: (env) =>
          env.type === "stop"
            ? { verdict: "noop", reasonCode: "proto.alreadyStopping" }
            : { verdict: "reject", reasonCode: "guard.latestQueryEditOnly" },
      }),
    );
    const noop = await inbox.handle(envelope({ type: "stop", payload: {} }));
    expect(noop.kind).toBe("ack");
    if (noop.kind !== "ack") return;
    expect(noop.ack.status).toBe("noop");
    expect(noop.ack.reasonCode).toBe("proto.alreadyStopping");

    const rejected = await inbox.handle(envelope({ commandId: "cmd-2" }));
    expect(rejected.kind).toBe("ack");
    if (rejected.kind !== "ack") return;
    expect(rejected.ack.status).toBe("rejected");
    expect(rejected.ack.reasonCode).toBe("guard.latestQueryEditOnly");
  });
});

describe("CommandInbox 全命令准入合同（§4.1.0）", () => {
  const target = { rowId: 1, entityId: "entity" };
  const hook = { sessionId: "s-1", workspaceIdentity: "workspace", bundleDigest: "a".repeat(64) };
  const review = { ...hook, taskId: "task", runId: "run", reviewFlowId: "flow", generation: 1, interactionId: "ask" };
  const item = { queueItemId: "item" };
  // 让协议扩展显式要求新的验收样本；控制、维护、普通写都不能绕过同键查重。
  const payloads: CommandPayloadMap = {
    createSession: { workspaceId: "workspace", sessionId: "s-1" },
    createSelectionSideSession: { firstInput: { text: "side" } },
    sendText: { text: "hello" }, sendGoalCommand: { text: "finish" },
    stop: { expectedForegroundExecutionId: "foreground" }, stopSubagent: { taskId: "work", executionId: "execution" }, compact: {},
    forkAssistant: { target }, applyFileRewind: { target }, editUserQuery: { target, newText: "edit" },
    retryTurn: { target }, setAssistantFeedback: { target, feedback: "like" },
    setHighspeedMetrics: { target, regularTps: 1, outputTokens: 2, durationMs: 2, highspeedTps: 2, savedDurationMs: 1 },
    sendQueuedNow: item, lockQueueItemEdit: { ...item, editorId: "editor" }, releaseQueueItemEdit: item,
    editQueueItem: { ...item, newText: "edit" }, applyQueueItemsConfig: { queueItemIds: ["item"], mode: "build" },
    reorderQueueItem: { ...item, beforeQueueItemId: null }, deleteQueueItem: item, setAutoDrain: { autoDrain: true },
    resolveInteraction: { interactionId: "ask", answer: { optionId: "yes" } },
    snoozeInteractionAutoResolution: { interactionId: "ask" },
    respondWorkspaceHookReview: { ...review, decision: { action: "trust_selected", reviewItemIds: ["item"] } },
    toggleWorkspaceHookReviewItem: { ...review, reviewItemId: "item", enabled: true },
    revokeWorkspaceHookTrust: { ...review, reviewItemIds: ["item"] }, requestWorkspaceHookReview: hook,
    switchModelConfig: { provider: "provider", model: "model", thought: "low" },
    switchCollaborationMode: { mode: "build" }, setFollowupMode: { mode: "guide" },
    pauseGoal: {}, resumeGoal: {}, cancelBackgroundWork: { workId: "work" },
    resumeWorkflowRun: { workId: "work" }, startSavedWorkflow: { name: "workflow" },
    amendWorkflowRunSettings: { workId: "work", maxConcurrency: 2 },
    renameSession: { title: "title" }, deleteSession: {}, discardSharedContext: { contextId: "context" },
  };

  it.each(Object.keys(payloads) as CommandEnvelope["type"][])("%s 同号复用一次准入，异客户端拒绝", async (type) => {
    expect(new V4CommandExecutor({ getRecord: () => undefined }).supports(type)).toBe(true);
    const lookup = vi.fn(() => null);
    const inbox = new CommandInbox(makeHost({ lookupTranscriptCommand: lookup }));
    const request = envelope({
      type, payload: payloads[type], sessionId: type === "createSession" ? null : "s-1",
      baseRevision: 7, baseLogEpoch: "epoch-current",
    });
    const first = inbox.handle(request);
    const retry = inbox.handle({ ...request, issuedAt: 2, baseRevision: 9 });
    const changed = { ...request, clientId: "client-b" };
    expect((await inbox.handle(changed)).ack.reasonCode).toBe("proto.commandConflict");
    const admitted = await first;
    if (admitted.kind !== "execute") throw new Error(`expected admission for ${type}: ${admitted.ack.reasonCode}`);
    admitted.settle({ status: "accepted" });
    expect((await retry).ack.status).toBe("duplicate");
    expect((await inbox.handle(changed)).ack.reasonCode).toBe("proto.commandConflict");
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(inbox.hasPendingWork()).toBe(false);
  });

  it("无 revision CAS 的指标也须先校验行代际，旧号不能靠刷新水位改投", async () => {
    const validateRowTarget = vi.fn(() => ({ verdict: "allow" as const }));
    const inbox = new CommandInbox(makeHost({ validateRowTarget }));
    const request = envelope({ type: "setHighspeedMetrics", payload: payloads.setHighspeedMetrics, baseLogEpoch: "old" });
    expect((await inbox.handle(request)).ack.reasonCode).toBe("proto.staleLogEpoch");
    expect((await inbox.handle({ ...request, baseLogEpoch: "epoch-current" })).ack.status).toBe("stale");
    expect((await inbox.handle({ ...request, payload: { ...payloads.setHighspeedMetrics, outputTokens: 3 } })).ack.reasonCode)
      .toBe("proto.commandConflict");
    expect(validateRowTarget).not.toHaveBeenCalled();
  });

  it.each(["noop", "reject"] as const)("行目标 %s 不能穿透到业务执行或同号改投", async (verdict) => {
    const guard = vi.fn(() => ({ verdict: "allow" as const }));
    const inbox = new CommandInbox(makeHost({ validateRowTarget: () => ({ verdict, reasonCode: "guard.target" }), guard }));
    const request = envelope({ type: "retryTurn", payload: { target }, baseRevision: 7, baseLogEpoch: "epoch-current" });
    expect((await inbox.handle(request)).ack.status).toBe(verdict === "noop" ? "noop" : "rejected");
    expect((await inbox.handle(request)).ack.status).toBe(verdict === "noop" ? "duplicate" : "rejected");
    expect((await inbox.handle(envelope())).ack.reasonCode).toBe("proto.commandConflict");
    expect(guard).not.toHaveBeenCalled();
  });

  it.each([
    ["stop", "stop", { expectedForegroundExecutionId: "foreground" }],
    ["revokeWorkspaceHookTrust", "respondWorkspaceHookReview", payloads.respondWorkspaceHookReview],
    ["resumeWorkflowRun", "cancelBackgroundWork", payloads.cancelBackgroundWork],
    ["amendWorkflowRunSettings", "stopSubagent", payloads.stopSubagent],
  ] as const)("%s 与 %s 操作同一目标：慢查账不许后到者抢跑", async (firstType, nextType, nextPayload) => {
    const seen: string[] = [];
    const inbox = new CommandInbox(makeHost({
      captureExecutionTarget: () => ({ foregroundExecutionId: "foreground", isCurrent: () => true }),
      lookupTranscriptCommand: ({ commandId }) => { seen.push(commandId); return null; },
    }));
    const first = inbox.handle(envelope({ type: firstType, payload: payloads[firstType] }));
    const next = inbox.handle(envelope({ type: nextType, commandId: "next", payload: nextPayload }));
    const independent = await inbox.handle(envelope({
      type: "cancelBackgroundWork", commandId: "other", payload: { workId: "other" },
    }));
    if (independent.kind !== "execute") throw new Error("independent control blocked");
    independent.settle({ status: "accepted" });
    const admitted = await first;
    if (admitted.kind !== "execute") throw new Error("expected first");
    expect(seen).not.toContain("next");
    admitted.settle({ status: "accepted" });
    const following = await next;
    if (following.kind !== "execute") throw new Error("expected next");
    following.settle({ status: "accepted" });
  });
});

describe("CommandInbox 幂等（§6.2/§6.3）", () => {
  it("app-control 同 key 不同内容返回 conflict，保留原 ACK 与副作用", async () => {
    const inbox = new CommandInbox(makeHost());
    const request = envelope({ commandId: "app-control-reused-request" });
    const first = await inbox.handle(request);
    expect(first.kind).toBe("execute");
    if (first.kind !== "execute") return;
    first.settle({
      status: "accepted",
      result: { type: "inputAccepted", delivery: "startNow", inputId: "input-original" },
    });

    const conflict = await inbox.handle({ ...request, payload: { text: "different prompt" } });
    expect(conflict).toMatchObject({
      kind: "ack",
      ack: { status: "rejected", reasonCode: "proto.commandConflict" },
    });
    const retry = await inbox.handle({ ...request, issuedAt: 2 });
    expect(retry.ack).toMatchObject({
      status: "duplicate",
      result: { type: "inputAccepted", inputId: "input-original" },
    });
    expect(
      (await inbox.query([{ sessionId: request.sessionId, commandId: request.commandId }]))[0]
        ?.result,
    ).toEqual({ ...retry.ack, status: "accepted" });
  });

  it("app-control 在途内容冲突不能共享原 final-result", async () => {
    const inbox = new CommandInbox(makeHost());
    const request = envelope({ commandId: "app-control-in-flight" });
    const first = await inbox.handle(request);
    expect(first.kind).toBe("execute");
    if (first.kind !== "execute") return;
    const conflict = inbox.handle({ ...request, payload: { text: "different prompt" } });
    first.settle({ status: "accepted" });
    expect(await conflict).toMatchObject({
      kind: "ack",
      ack: { status: "rejected", reasonCode: "proto.commandConflict" },
    });
  });

  it("app-control 内容摘要忽略重试时间、CAS 水位和 JSON 字段顺序", async () => {
    const inbox = new CommandInbox(makeHost());
    const request = envelope({
      commandId: "app-control-retry",
      payload: { text: "hello", requestedDelivery: "queue" },
    });
    const first = await inbox.handle(request);
    expect(first.kind).toBe("execute");
    if (first.kind !== "execute") return;
    first.settle({ status: "accepted" });
    const retry = await inbox.handle({
      ...request,
      issuedAt: 99,
      baseRevision: 42,
      payload: { requestedDelivery: "queue", text: "hello" },
    });
    expect(retry.ack.status).toBe("duplicate");
  });

  // 会话工具设计 0.6：项目 roots 在两次重试之间变化，Host 按当时 roots 补入的附加目录不同；
  // 这类派发时补入的执行上下文不属于调用者请求，不能让同一创建请求变成 conflict。
  it("app-control createSession 重试忽略 Host 补入的执行上下文，仍核验调用者请求", async () => {
    const inbox = new CommandInbox(makeHost());
    const payload = {
      sessionId: "sess-reserved",
      workspaceId: "/project/main",
      firstInput: { text: "hello", mode: "build" },
      additionalDirectories: [],
      dynamicWorkflowEnabled: true,
      dynamicWorkflowMode: "onDemand",
    };
    const request = envelope({
      commandId: "app-control-create-retry",
      sessionId: null,
      type: "createSession",
      payload,
    });
    const first = await inbox.handle(request);
    expect(first.kind).toBe("execute");
    if (first.kind !== "execute") return;
    first.settle({ status: "accepted" });
    const retry = await inbox.handle({
      ...request,
      payload: {
        ...payload,
        additionalDirectories: ["/project/second"],
        dynamicWorkflowEnabled: false,
        dynamicWorkflowMode: undefined,
        offPeakToolEnabled: true,
      },
    });
    expect(retry.ack.status).toBe("duplicate");
    for (const changed of [
      { ...payload, firstInput: { text: "different prompt", mode: "build" } },
      { ...payload, workspaceId: "/project/second" },
      { ...payload, sessionId: "sess-other" },
    ]) {
      expect((await inbox.handle({ ...request, payload: changed })).ack.reasonCode).toBe(
        "proto.commandConflict",
      );
    }
  });

  it.each(["in-flight", "settled"] as const)(
    "app-control %s 重试忽略来源会话改名，仍核验来源身份和正文",
    async (state) => {
      const inbox = new CommandInbox(makeHost());
      const source = { kind: "session", sessionId: "caller", title: "原始标题" };
      const payload = { text: "hello", requestedDelivery: "queue", source };
      const request = envelope({ commandId: "app-control-source-retry", payload });
      const first = await inbox.handle(request);
      expect(first.kind).toBe("execute");
      if (first.kind !== "execute") return;
      if (state === "settled") first.settle({ status: "accepted" });
      const retry = inbox.handle({
        ...request,
        payload: { ...payload, source: { ...source, title: "自动生成的新标题" } },
      });
      if (state === "in-flight") first.settle({ status: "accepted" });
      expect((await retry).ack.status).toBe("duplicate");
      expect(first.envelope.payload).toEqual(payload);
      for (const changed of [
        { ...payload, source: { ...source, sessionId: "another-caller" } },
        { ...payload, source: { kind: "genUi", path: "/project/view.html", title: source.title } },
        { ...payload, text: "different prompt" },
      ]) {
        expect((await inbox.handle({ ...request, payload: changed })).ack.reasonCode).toBe(
          "proto.commandConflict",
        );
      }
    },
  );

  it.each(["sendText", "createSession"] as const)(
    "extension 来源参与 %s 请求身份：同来源重试 duplicate，换插件或去掉来源冲突",
    async (type) => {
      // 插件用同一 requestId 重试只能得到一条消息（extension-host §17.10 P3c）；pluginId 是来源身份。
      // 扩展写入经 app-control facade 派发，commandId 带 app-control- 前缀，才进入请求身份比对。
      const inbox = new CommandInbox(makeHost());
      const source = { kind: "extension", pluginId: "gitlab@zcode-plugins-example" };
      const withSource = (value: unknown) =>
        type === "sendText"
          ? { text: "hello", requestedDelivery: "queue", ...(value ? { source: value } : {}) }
          : {
              workspaceId: "/workspace",
              firstInput: { text: "hello", ...(value ? { source: value } : {}) },
            };
      const request = envelope({
        commandId: `app-control-extension-source-${type}`,
        type,
        sessionId: type === "sendText" ? "s-1" : null,
        payload: withSource(source),
      });
      const first = await inbox.handle(request);
      expect(first.kind).toBe("execute");
      if (first.kind !== "execute") return;
      expect(first.envelope.payload).toEqual(withSource(source));
      first.settle({ status: "accepted" });
      expect((await inbox.handle(request)).ack.status).toBe("duplicate");
      for (const changed of [
        withSource({ ...source, pluginId: "jira@zcode-plugins-example" }),
        withSource(undefined),
      ]) {
        expect((await inbox.handle({ ...request, payload: changed })).ack.reasonCode).toBe(
          "proto.commandConflict",
        );
      }
    },
  );

  it("app-control 忽略单次 modelExecution 凭据轮换，仍核验显式模型和执行策略", async () => {
    const inbox = new CommandInbox(makeHost());
    const request = envelope({
      commandId: "app-control-auth-retry",
      payload: {
        text: "hello",
        modelSelection: { providerId: "provider", modelId: "model", options: {} },
        modelExecution: { selectionScope: "execution", requestAuth: { apiKey: "old" } },
      },
    });
    const first = await inbox.handle(request);
    expect(first.kind).toBe("execute");
    if (first.kind !== "execute") return;
    first.settle({ status: "accepted" });
    expect(
      (
        await inbox.handle({
          ...request,
          payload: {
            ...(request.payload as object),
            modelExecution: {
              selectionScope: "execution",
              requestAuth: { apiKey: "rotated", headers: { authorization: "rotated" } },
            },
          },
        })
      ).ack.status,
    ).toBe("duplicate");
    expect(
      (
        await inbox.handle({
          ...request,
          payload: {
            ...(request.payload as object),
            modelSelection: { providerId: "provider", modelId: "other-model", options: {} },
          },
        })
      ).ack.reasonCode,
    ).toBe("proto.commandConflict");
    expect(
      (
        await inbox.handle({
          ...request,
          payload: {
            ...(request.payload as object),
            modelExecution: {
              selectionScope: "execution",
              subagents: { foregroundModel: "submission", background: "deny" },
            },
          },
        })
      ).ack.reasonCode,
    ).toBe("proto.commandConflict");
  });

  it("app-control live pin 与解除 pin 后仍核验原请求，不拿派生 intent 代替原请求", async () => {
    const inbox = new CommandInbox(makeHost());
    const request = envelope({ commandId: "app-control-live" });
    const first = await inbox.handle(request);
    expect(first.kind).toBe("execute");
    if (first.kind !== "execute") return;
    inbox.pinLiveInput("s-1", intent(request.commandId));
    first.settle({ status: "accepted" });
    for (let index = 0; index <= PROTOCOL_V4_LIMITS.idempotencyTablePerSession; index += 1) {
      await settleAccepted(inbox, `app-control-churn-${index}`);
    }
    const changed = { ...request, type: "stop", payload: {} };
    expect((await inbox.handle(changed)).ack).toMatchObject({
      status: "rejected",
      reasonCode: "proto.commandConflict",
    });
    inbox.releaseLiveInput({ sessionId: "s-1", commandId: request.commandId });
    expect((await inbox.handle(changed)).ack.reasonCode).toBe("proto.commandConflict");
    expect((await inbox.handle({ ...request, issuedAt: 2 })).ack.status).toBe("duplicate");
  });

  it("app-control 冷回源仅有 ACK 时不声称已核验内容，也不误拒原 replay", async () => {
    const inbox = new CommandInbox(
      makeHost({
        lookupTranscriptCommand: (key) => accepted(key.commandId),
      }),
    );
    const retry = await inbox.handle(envelope({ commandId: "app-control-cold-retry" }));
    expect(retry.ack.status).toBe("duplicate");
  });
  it("创建只允许全局桶；首发来源改名不冲突，换来源或换客户端仍冲突", async () => {
    const inbox = new CommandInbox(makeHost());
    const create = (title: string, sessionId = "origin") => envelope({
      type: "createSession", sessionId: null,
      payload: { workspaceId: "/repo", firstInput: { text: "hello", source: { kind: "session", sessionId, title } } },
    });
    expect((await inbox.handle({ ...create("first"), sessionId: "s-1" })).ack.status).toBe("rejected");
    const first = await inbox.handle(create("first"));
    if (first.kind !== "execute") throw new Error("expected create");
    first.settle({ status: "accepted", result: { type: "createSession", sessionId: "child" } });
    expect((await inbox.handle(create("renamed"))).ack.status).toBe("duplicate");
    expect((await inbox.handle(create("first", "other"))).ack.reasonCode).toBe("proto.commandConflict");
    expect((await inbox.handle({ ...create("first"), clientId: "other" })).ack.reasonCode).toBe("proto.commandConflict");
  });

  it("旧事实只有 ACK 时不冒用查账请求的摘要，准备期间出现 live pin 不得重新执行", async () => {
    const preparing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const inbox = new CommandInbox(makeHost({ prepareDecision: () => {
      preparing.resolve();
      return resume.promise;
    } }));
    const request = inbox.handle(envelope());
    await preparing.promise;
    inbox.pinLiveInput("s-1", intent("cmd-1"), accepted("cmd-1"));
    resume.resolve();
    const outcome = await request;
    expect(outcome).toMatchObject({ kind: "ack", ack: { status: "duplicate" } });
    expect((await inbox.handle(envelope({ payload: { text: "original" } }))).ack.status).toBe("duplicate");
    inbox.releaseLiveInput({ sessionId: "s-1", commandId: "cmd-1" });
    expect(inbox.hasPendingWork()).toBe(false);
  });

  it("同 commandId 网络重试：settle 后 → duplicate 回放 result，不重放副作用", async () => {
    const inbox = new CommandInbox(makeHost());
    const first = await inbox.handle(
      envelope({ type: "createSession", sessionId: null, payload: { workspaceId: "w" } }),
    );
    expect(first.kind).toBe("execute");
    if (first.kind !== "execute") return;
    first.settle({
      status: "accepted",
      result: { type: "createSession", sessionId: "s-new" },
    });

    const retry = await inbox.handle(
      envelope({ type: "createSession", sessionId: null, payload: { workspaceId: "w" } }),
    );
    expect(retry.kind).toBe("ack");
    if (retry.kind !== "ack") return;
    expect(retry.ack.status).toBe("duplicate");
    expect(retry.ack.result).toEqual({ type: "createSession", sessionId: "s-new" });
  });

  it("在途重复等待同一 final-result promise，不回无 result 的初始 ACK", async () => {
    const inbox = new CommandInbox(makeHost());
    const first = await inbox.handle(envelope());
    expect(first.kind).toBe("execute");
    if (first.kind !== "execute") return;
    let retryResolved = false;
    const retryPromise = inbox.handle(envelope()).then((outcome) => {
      retryResolved = true;
      return outcome;
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(retryResolved).toBe(false);
    first.settle({
      status: "accepted",
      result: { type: "forkAssistant", sessionId: "fork-child" },
    });
    const retry = await retryPromise;
    expect(retry.kind).toBe("ack");
    if (retry.kind !== "ack") return;
    expect(retry.ack.status).toBe("duplicate");
    expect(retry.ack.result).toEqual({ type: "forkAssistant", sessionId: "fork-child" });
  });

  it("noop 结论进幂等表：同 commandId 重试 → duplicate 携带原 reasonCode", async () => {
    const inbox = new CommandInbox(
      makeHost({
        guard: () => ({ verdict: "noop", reasonCode: "proto.alreadyResolved" }),
      }),
    );
    await inbox.handle(envelope());
    const retry = await inbox.handle(envelope());
    expect(retry.kind).toBe("ack");
    if (retry.kind !== "ack") return;
    expect(retry.ack.status).toBe("duplicate");
    expect(retry.ack.reasonCode).toBe("proto.alreadyResolved");
  });

  it("幂等表 LRU：超过 512 条后最老条目被淘汰，重发不再 duplicate", async () => {
    const inbox = new CommandInbox(makeHost());
    const first = await inbox.handle(envelope({ commandId: "cmd-0" }));
    expect(first.kind).toBe("execute");
    if (first.kind === "execute") first.settle({ status: "accepted" });
    for (let i = 1; i <= PROTOCOL_V4_LIMITS.idempotencyTablePerSession; i += 1) {
      const outcome = await inbox.handle(envelope({ commandId: `cmd-${i}` }));
      if (outcome.kind === "execute") outcome.settle({ status: "accepted" });
    }
    const resent = await inbox.handle(envelope({ commandId: "cmd-0" }));
    // cmd-0 已淘汰，且该内存宿主无持久事实，不能凭空推断旧 ACK。
    expect(resent.kind).toBe("execute");
    if (resent.kind === "execute") resent.settle({ status: "accepted" });
  });

  it("幂等表按 session 隔离：不同 session 同 commandId 互不影响", async () => {
    const inbox = new CommandInbox(makeHost());
    const [a, b] = await Promise.all([
      inbox.handle(envelope({ sessionId: "s-1" })),
      inbox.handle(envelope({ sessionId: "s-2" })),
    ]);
    expect(a.kind).toBe("execute");
    expect(b.kind).toBe("execute");
  });
});

function accepted(commandId: string, revisionAtDecision = 7): CommandAck {
  return { commandId, status: "accepted", revisionAtDecision };
}

function intent(commandId: string): ConversationInputIntent {
  return {
    sourceCommandId: commandId,
    queueItemId: `queue-${commandId}`,
    clientId: "client-a",
    kind: "sendText",
    text: `text-${commandId}`,
    attachments: [],
    delivery: { requested: "queue", admitted: "queue" },
    order: { admissionSeq: 1, queuePosition: 0 },
    steer: { state: "notRequested" },
    dispatch: { state: "queued" },
    admittedAt: 1,
  };
}

async function settleAccepted(inbox: CommandInbox, commandId: string): Promise<void> {
  const outcome = await inbox.handle(envelope({ commandId }));
  expect(outcome.kind).toBe("execute");
  if (outcome.kind === "execute") outcome.settle({ status: "accepted" });
}

describe("CommandInbox pinned facts 与持久化 fallback（§7.3）", () => {
  it("session 去激活只清 settled/admission 内存，in-flight pin 会拒绝清理", async () => {
    const inbox = new CommandInbox(makeHost());
    const settled = await inbox.handle(envelope({ commandId: "settled-before-deactivate" }));
    expect(settled.kind).toBe("execute");
    if (settled.kind === "execute") settled.settle({ status: "accepted" });

    const running = await inbox.handle(envelope({ commandId: "running-during-deactivate" }));
    expect(running.kind).toBe("execute");
    expect(inbox.hasPinnedSessionState("s-1")).toBe(true);
    expect(inbox.clearSession("s-1")).toBe(false);

    if (running.kind === "execute") running.settle({ status: "accepted" });
    expect(inbox.hasPinnedSessionState("s-1")).toBe(false);
    expect(inbox.clearSession("s-1")).toBe(true);

    const afterColdStart = await inbox.handle(envelope({ commandId: "settled-before-deactivate" }));
    expect(afterColdStart.kind).toBe("execute");
    if (afterColdStart.kind === "execute") {
      expect(afterColdStart.admissionSeq).toBe(1);
      afterColdStart.settle({ status: "accepted" });
    }
  });

  it(">512 settled churn 后新 in-flight 仍为 pinned，query 不会 unknown", async () => {
    const inbox = new CommandInbox(makeHost());
    for (let i = 0; i <= PROTOCOL_V4_LIMITS.idempotencyTablePerSession; i += 1) {
      await settleAccepted(inbox, `settled-${i}`);
    }
    const running = await inbox.handle(envelope({ commandId: "running-pinned" }));
    expect(running.kind).toBe("execute");

    const queryPromise = inbox.query([{ sessionId: "s-1", commandId: "running-pinned" }]);
    if (running.kind === "execute") {
      running.settle({
        status: "accepted",
        result: { type: "forkAssistant", sessionId: "fork-child" },
      });
    }
    const [query] = await queryPromise;
    expect(query?.result).toEqual({
      ...accepted("running-pinned"),
      result: { type: "forkAssistant", sessionId: "fork-child" },
    });
  });

  it("live queue/guide fact 在后续 >512 settled churn 中不被淘汰", async () => {
    const inbox = new CommandInbox(makeHost());
    const live = await inbox.handle(envelope({ commandId: "live-pinned" }));
    expect(live.kind).toBe("execute");
    if (live.kind !== "execute") return;
    inbox.pinLiveInput("s-1", intent("live-pinned"));
    live.settle({ status: "accepted" });

    for (let i = 0; i <= PROTOCOL_V4_LIMITS.idempotencyTablePerSession; i += 1) {
      await settleAccepted(inbox, `after-live-${i}`);
    }
    const [query] = await inbox.query([{ sessionId: "s-1", commandId: "live-pinned" }]);
    expect(query?.result).toEqual(accepted("live-pinned"));
  });

  it("settled LRU 淘汰后 execute 先回源 transcript，不再次执行", async () => {
    let transcriptVisible = false;
    const lookupTranscriptCommand = vi.fn((key: { commandId: string }) =>
      transcriptVisible && key.commandId === "evicted" ? accepted("evicted", 2) : null,
    );
    const inbox = new CommandInbox(makeHost({ lookupTranscriptCommand }));
    await settleAccepted(inbox, "evicted");
    for (let i = 0; i < PROTOCOL_V4_LIMITS.idempotencyTablePerSession; i += 1) {
      await settleAccepted(inbox, `churn-${i}`);
    }
    transcriptVisible = true;

    const retry = await inbox.handle(envelope({ commandId: "evicted" }));
    expect(retry.kind).toBe("ack");
    if (retry.kind === "ack") {
      expect(retry.ack).toMatchObject({ status: "duplicate", revisionAtDecision: 2 });
    }
    expect(lookupTranscriptCommand).toHaveBeenCalledWith({
      sessionId: "s-1",
      commandId: "evicted",
    });
  });

  it("用户删除的 queue input 在 >512 LRU churn 后命中 durable cancelled，不再执行", async () => {
    let cancelledVisible = false;
    const cancelled: CommandAck = {
      commandId: "removed-input",
      status: "failed",
      reasonCode: "fault.command.inputCancelled",
      revisionAtDecision: 0,
    };
    const lookupDiscardedCommand = vi.fn((key: { commandId: string }) =>
      cancelledVisible && key.commandId === "removed-input" ? cancelled : null,
    );
    const inbox = new CommandInbox(makeHost({ lookupDiscardedCommand }));
    await settleAccepted(inbox, "removed-input");
    for (let i = 0; i <= PROTOCOL_V4_LIMITS.idempotencyTablePerSession; i += 1) {
      await settleAccepted(inbox, `removed-churn-${i}`);
    }
    cancelledVisible = true;

    const retry = await inbox.handle(envelope({ commandId: "removed-input" }));
    expect(retry.kind).toBe("ack");
    if (retry.kind === "ack") expect(retry.ack).toEqual(cancelled);
    expect(lookupDiscardedCommand).toHaveBeenCalledWith({
      sessionId: "s-1",
      commandId: "removed-input",
    });
  });

  it("持久化优先级固定为 transcript → marker → child → discarded → unknown", async () => {
    const calls: string[] = [];
    const found = (source: string, result: CommandAck | null) => async () => {
      calls.push(source);
      return result;
    };
    const queryWith = async (hits: Partial<Record<string, CommandAck>>) => {
      calls.length = 0;
      const inbox = new CommandInbox(
        makeHost({
          lookupTranscriptCommand: found("transcript", hits.transcript ?? null),
          lookupTimelineCommand: found("marker", hits.marker ?? null),
          lookupChildCommand: found("child", hits.child ?? null),
          lookupDiscardedCommand: found("discarded", hits.discarded ?? null),
        }),
      );
      return (await inbox.query([{ sessionId: "s-1", commandId: "exact-id" }]))[0]?.result;
    };

    expect(
      await queryWith({ transcript: accepted("exact-id", 1), marker: accepted("exact-id", 2) }),
    ).toMatchObject({ revisionAtDecision: 1 });
    expect(calls).toEqual(["transcript"]);

    expect(
      await queryWith({ marker: accepted("exact-id", 2), child: accepted("exact-id", 3) }),
    ).toMatchObject({ revisionAtDecision: 2 });
    expect(calls).toEqual(["transcript", "marker"]);

    expect(
      await queryWith({ child: accepted("exact-id", 3), discarded: accepted("exact-id", 4) }),
    ).toMatchObject({ revisionAtDecision: 3 });
    expect(calls).toEqual(["transcript", "marker", "child"]);

    const discarded = {
      commandId: "exact-id",
      status: "failed" as const,
      reasonCode: "fault.command.inputDiscardedOnRestart",
      revisionAtDecision: 4,
    };
    expect(await queryWith({ discarded })).toEqual(discarded);
    expect(calls).toEqual(["transcript", "marker", "child", "discarded"]);

    expect(await queryWith({})).toBe("unknown");
    expect(calls).toEqual(["transcript", "marker", "child", "discarded"]);
  });

  it("unknown 不缓存，后续增量索引命中可直接收敛", async () => {
    let result: CommandAck | null = null;
    const inbox = new CommandInbox(makeHost({ lookupTranscriptCommand: () => result }));
    const key = { sessionId: "s-1", commandId: "later" };
    expect((await inbox.query([key]))[0]?.result).toBe("unknown");
    result = accepted("later");
    expect((await inbox.query([key]))[0]?.result).toEqual(accepted("later"));
  });

  it("持久化读取失败显式返回 fault.command.queryUnavailable 且不伪造 revision", async () => {
    const inbox = new CommandInbox(
      makeHost({
        lookupTranscriptCommand: () => Promise.reject(new Error("sqlite busy")),
      }),
    );
    const [query] = await inbox.query([{ sessionId: "s-1", commandId: "cmd-error" }]);
    expect(query?.result).toEqual({
      commandId: "cmd-error",
      status: "failed",
      reasonCode: "fault.command.queryUnavailable",
      revisionAtDecision: 0,
    });
  });

  it("持久化回源返回错误 commandId 时显式 queryUnavailable，不借用别的回执", async () => {
    const inbox = new CommandInbox(
      makeHost({
        lookupTranscriptCommand: () => ({
          commandId: "other-command",
          status: "accepted",
          revisionAtDecision: 3,
        }),
      }),
    );
    const [query] = await inbox.query([{ sessionId: "s-1", commandId: "wanted-command" }]);
    expect(query?.result).toEqual({
      commandId: "wanted-command",
      status: "failed",
      reasonCode: "fault.command.queryUnavailable",
      revisionAtDecision: 0,
    });
  });

  it("live input 取消会落入 settled 失败事实，重试不再次执行", async () => {
    const inbox = new CommandInbox(makeHost());
    const first = await inbox.handle(envelope({ commandId: "cancelled-live" }));
    expect(first.kind).toBe("execute");
    if (first.kind !== "execute") return;

    const intentRecord = intent("cancelled-live");
    inbox.pinLiveInput("s-1", intentRecord);
    first.settle({ status: "accepted" });
    inbox.releaseLiveInput(
      { sessionId: "s-1", commandId: "cancelled-live" },
      {
        commandId: "cancelled-live",
        status: "failed",
        reasonCode: "fault.command.inputCancelled",
        revisionAtDecision: first.ack.revisionAtDecision,
      },
    );

    const retry = await inbox.handle(envelope({ commandId: "cancelled-live" }));
    expect(retry).toMatchObject({
      kind: "ack",
      ack: { status: "failed", reasonCode: "fault.command.inputCancelled" },
    });
  });

  it("failed settled retry 保持 failed，不被 duplicate 覆盖", async () => {
    const inbox = new CommandInbox(makeHost());
    const first = await inbox.handle(envelope({ commandId: "failed-once" }));
    expect(first.kind).toBe("execute");
    if (first.kind !== "execute") return;
    first.settle({ status: "failed", reasonCode: "fault.command.executionFailed" });

    const retry = await inbox.handle(envelope({ commandId: "failed-once" }));
    expect(retry.kind).toBe("ack");
    if (retry.kind === "ack") {
      expect(retry.ack).toMatchObject({
        status: "failed",
        reasonCode: "fault.command.executionFailed",
      });
    }
  });

  it("fork/create child metadata 回放原 child sessionId，不创建第二个 child", async () => {
    const childFacts = new Map([
      [
        "s-1\0fork-command",
        {
          commandId: "fork-command",
          status: "accepted" as const,
          revisionAtDecision: 9,
          result: { type: "forkAssistant" as const, sessionId: "fork-child" },
        },
      ],
      [
        "@global\0create-command",
        {
          commandId: "create-command",
          status: "accepted" as const,
          revisionAtDecision: 0,
          result: { type: "createSession" as const, sessionId: "created-child" },
        },
      ],
    ]);
    const inbox = new CommandInbox(
      makeHost({
        lookupChildCommand: (key) =>
          childFacts.get(`${key.sessionId ?? "@global"}\0${key.commandId}`) ?? null,
      }),
    );

    const forkRetry = await inbox.handle(
      envelope({
        commandId: "fork-command",
        type: "forkAssistant",
        payload: { target: { rowId: 4, entityId: "assistant-4" } },
        baseRevision: 7,
        baseLogEpoch: "epoch-current",
      }),
    );
    const createRetry = await inbox.handle(
      envelope({
        commandId: "create-command",
        sessionId: null,
        type: "createSession",
        payload: { workspaceId: "/repo" },
      }),
    );
    expect(forkRetry.kind).toBe("ack");
    expect(createRetry.kind).toBe("ack");
    if (forkRetry.kind === "ack") {
      expect(forkRetry.ack.result).toEqual({ type: "forkAssistant", sessionId: "fork-child" });
    }
    if (createRetry.kind === "ack") {
      expect(createRetry.ack.result).toEqual({ type: "createSession", sessionId: "created-child" });
    }
  });
});

describe("CommandInbox 控制与执行边界", () => {
  it("同一交互按到达顺序准入；未结算的普通写和审批均不阻塞停止、后台取消或独立审核", async () => {
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const seen: string[] = [];
    const inbox = new CommandInbox(makeHost({
      lookupTranscriptCommand: async ({ commandId }) => {
        seen.push(commandId);
        if (commandId === "snooze") {
          reading.resolve();
          await release.promise;
        }
        return null;
      },
    }));
    const input = await inbox.handle(envelope());
    if (input.kind !== "execute") throw new Error("expected prompt");
    const snooze = inbox.handle(envelope({
      commandId: "snooze", type: "snoozeInteractionAutoResolution", payload: { interactionId: "ask" },
    }));
    await reading.promise;
    const answer = inbox.handle(envelope({
      commandId: "answer", type: "resolveInteraction", payload: { interactionId: "ask", answer: { freeText: "yes" } },
    }));
    const review = {
      sessionId: "s-1", taskId: "task", runId: "run", workspaceIdentity: "workspace",
      bundleDigest: "a".repeat(64), reviewFlowId: "review", generation: 1, interactionId: "hook",
    };
    for (const [type, payload] of [
      ["stop", { expectedForegroundExecutionId: "run" }],
      ["stopSubagent", { taskId: "child", executionId: "execution" }],
      ["cancelBackgroundWork", { workId: "work" }],
      ["toggleWorkspaceHookReviewItem", { ...review, reviewItemId: "item", enabled: true }],
      ["respondWorkspaceHookReview", { ...review, decision: { action: "trust_selected", reviewItemIds: ["item"] } }],
    ] as const) {
      const control = await inbox.handle(envelope({ commandId: type, type, payload }));
      if (control.kind !== "execute") throw new Error(`expected control: ${type}`);
      control.settle({ status: "accepted" });
    }
    expect(seen).not.toContain("answer");
    release.resolve();
    const first = await snooze;
    if (first.kind !== "execute") throw new Error("expected snooze");
    expect(seen).not.toContain("answer");
    first.settle({ status: "accepted" });
    const second = await answer;
    if (second.kind !== "execute") throw new Error("expected answer");
    expect(second.admissionSeq).toBeGreaterThan(first.admissionSeq);
    second.settle({ status: "accepted" });
    input.settle({ status: "accepted" });
    expect(inbox.hasPendingWork()).toBe(false);
  });

  it("停止捕获期间同号重入只跟随原 final，改目标冲突，淘汰后旧令牌不改投", async () => {
    const key = { sessionId: "s-1", commandId: "stop-retry" };
    const request = envelope({ ...key, type: "stop", payload: { expectedForegroundExecutionId: "old" } });
    const changed = { ...request, payload: { expectedForegroundExecutionId: "new" } };
    let foregroundExecutionId = "old";
    let captures = 0;
    let retry!: ReturnType<CommandInbox["handle"]>;
    let conflict!: ReturnType<CommandInbox["handle"]>;
    const inbox: CommandInbox = new CommandInbox(makeHost({
      captureExecutionTarget: () => {
        if (++captures === 1) {
          retry = inbox.handle({ ...request, issuedAt: 2 });
          conflict = inbox.handle(changed);
        }
        return { foregroundExecutionId, isCurrent: () => true };
      },
    }));
    const first = inbox.handle(request);
    const query = inbox.query([key]);
    expect((await conflict).ack.reasonCode).toBe("proto.commandConflict");
    const admitted = await first;
    if (admitted.kind !== "execute") throw new Error("expected original stop");
    // 控制命令在途时不占普通写 gate，也不随其他写的 LRU 淘汰。
    for (let i = 0; i <= PROTOCOL_V4_LIMITS.idempotencyTablePerSession; i++) {
      await settleAccepted(inbox, `during-stop-${i}`);
    }
    const another = inbox.handle(request);
    const final = admitted.settle({ status: "accepted" });
    expect(admitted.settle({ status: "failed" })).toEqual(final);
    foregroundExecutionId = "new";
    expect((await query)[0]?.result).toEqual(final);
    for (const result of await Promise.all([retry, another, inbox.handle(request)])) {
      expect(result).toEqual({ kind: "ack", ack: { ...final, status: "duplicate" } });
    }
    expect((await inbox.handle(changed)).ack.reasonCode).toBe("proto.commandConflict");
    expect(captures).toBe(1);
    for (let i = 0; i < PROTOCOL_V4_LIMITS.idempotencyTablePerSession; i++) {
      await settleAccepted(inbox, `after-stop-${i}`);
    }
    expect((await inbox.query([key]))[0]?.result).toBe("unknown");
    expect(await inbox.handle(request)).toMatchObject({
      kind: "ack", ack: { status: "noop", reasonCode: "guard.stopTargetChanged" },
    });
    expect(captures).toBe(2);
    expect(inbox.hasPendingWork()).toBe(false);
  });

  it("同号删目标不能冒领旧 ACK，淘汰后缺目标也不能停新轮或 controller", async () => {
    const key = { commandId: "lost-stop", sessionId: "s-1" };
    const captureExecutionTarget = vi.fn(() => ({ foregroundExecutionId: "old", isCurrent: () => true }));
    const inbox = new CommandInbox(makeHost({ captureExecutionTarget }));
    const stop = envelope({ ...key, type: "stop", payload: { expectedForegroundExecutionId: "old" } });
    const missing = { ...stop, payload: {} };
    const original = await inbox.handle(stop);
    if (original.kind !== "execute") throw new Error("expected original stop");
    expect((await inbox.handle(missing)).ack.reasonCode).toBe("proto.commandConflict");
    original.settle({ status: "accepted" });
    expect((await inbox.handle(missing)).ack.reasonCode).toBe("proto.commandConflict");
    for (let i = 0; i < PROTOCOL_V4_LIMITS.idempotencyTablePerSession; i++) await settleAccepted(inbox, `evict-${i}`);
    expect((await inbox.query([key]))[0]?.result).toBe("unknown");
    captureExecutionTarget.mockReturnValue({ foregroundExecutionId: "replacement", isCurrent: () => true });
    expect(await inbox.handle(missing)).toMatchObject({ kind: "ack", ack: { status: "noop", reasonCode: "guard.stopTargetChanged" } });
    expect(captureExecutionTarget).toHaveBeenCalledOnce();
    expect((await inbox.query([key]))[0]?.result).toBe("unknown");
    for (const expectedForegroundExecutionId of [" ", " old", "old\0"]) {
      expect((await inbox.handle({ ...stop, commandId: "invalid", payload: { expectedForegroundExecutionId } })).ack.reasonCode)
        .toBe("proto.invalidPayload");
    }
    expect(inbox.hasPendingWork()).toBe(false);
  });

  it("同一前台不同号在捕获回调里重入，后到的不能插队", async () => {
    const stop = envelope({ type: "stop", payload: { expectedForegroundExecutionId: "run" } });
    let nested: Promise<void> | undefined;
    const order: string[] = [];
    const submit = async (command: CommandEnvelope) => {
      const result = await inbox.handle(command);
      if (result.kind !== "execute") throw new Error("expected stop");
      order.push(command.commandId);
      result.settle({ status: "accepted" });
    };
    const inbox: CommandInbox = new CommandInbox(makeHost({ captureExecutionTarget: () => {
      if (!nested) {
        nested = Promise.resolve();
        nested = submit({ ...stop, commandId: "second" });
      }
      return { foregroundExecutionId: "run", isCurrent: () => true };
    } }));
    await submit(stop);
    await nested;
    expect(order).toEqual([stop.commandId, "second"]);
  });

  it("内部提升在可重入封写探测之前已占普通 FIFO", async () => {
    const order: string[] = [];
    let reentered = false;
    let nested!: Promise<void>;
    const inbox: CommandInbox = new CommandInbox(makeHost({ isSessionStopping: () => {
      if (!reentered) {
        reentered = true;
        nested = settleAccepted(inbox, "later").then(() => { order.push("later"); });
      }
      return false;
    }, guard: () => { order.push("guard"); return { verdict: "allow" }; } }));
    await inbox.promoteQueuedInput("s-1", async () => { order.push("promotion"); });
    await nested;
    expect(order).toEqual(["promotion", "guard", "later"]);
  });

  it("带原目标 Stop 在查账前固定原轮，查账或执行前换轮都不得碰下一轮", async () => {
    const stop = vi.fn();
    const record = {
      app: { sessionId: "s-1", runtime: { getActiveForegroundExecutionId: () => "old", stopActiveForegroundExecution: stop } },
      activeAbortController: new AbortController(),
    } as unknown as V4SessionRecordView;
    const host = makeHost({ captureExecutionTarget: () => captureSessionExecutionTarget(record, () => true) });
    const inbox = new CommandInbox(host);
    const executor = new V4CommandExecutor({ getRecord: () => record });
    const request = envelope({ type: "stop", payload: { expectedForegroundExecutionId: "old" } });
    const early = inbox.handle(request);
    record.activeAbortController = new AbortController();
    expect(await early).toMatchObject({ kind: "ack", ack: { status: "noop", reasonCode: "guard.stopTargetChanged" } });
    expect((await inbox.handle(request)).ack.status).toBe("duplicate");
    const late = await inbox.handle({ ...request, commandId: "late" });
    if (late.kind !== "execute") throw new Error("expected stop");
    record.activeAbortController = new AbortController();
    await expect(executor.execute(late.envelope)).rejects.toMatchObject({ reasonCode: "guard.stopTargetChanged" });
    late.settle({ status: "noop", reasonCode: "guard.stopTargetChanged" });
    expect(stop).not.toHaveBeenCalled();
    expect(record.activeAbortController.signal.aborted).toBe(false);
  });

  it("暂停仅属于原 session，恢复时排入微任务的超时不能越过 snooze 或消耗同 ID 新交互", async () => {
    const registry = new V4InteractionRegistry({ now: () => 10 });
    const updates = vi.fn();
    const resolve = vi.fn();
    const executor = new V4CommandExecutor({ getRecord: () => undefined, interactions: registry });
    const ask = { kind: "askUserQuestion" as const, sessionId: "s-1", onAutoResolutionUpdated: updates };
    const expired = {
      ...ask, initialAutoResolution: { state: "visibleCountdown" as const, startedAt: 1, visibleAt: 2, deadlineAt: 3 },
    };
    const remove = registry.register("ask", resolve, ask);
    const command = envelope({ type: "snoozeInteractionAutoResolution", payload: { interactionId: "ask" } });
    await executor.execute({ ...command, sessionId: "s-2" });
    expect(updates).toHaveBeenCalledTimes(1);
    remove();
    const removeExpired = registry.register("ask", resolve, expired);
    await executor.execute(command);
    expect(resolve).not.toHaveBeenCalled();
    expect(updates).toHaveBeenLastCalledWith(expect.objectContaining({ state: "snoozed" }));
    removeExpired();
    registry.register("ask", resolve, expired)();
    const removeNew = registry.register("ask", resolve, ask);
    await Promise.resolve();
    expect(resolve).not.toHaveBeenCalled();
    removeNew();
  });

  it("FIFO/查账期间执行换代只废弃旧抢占，普通 busy 追加仍可准入", async () => {
    let turn = 1;
    const inbox = new CommandInbox(makeHost({ captureExecutionTarget: () => {
      const current = turn;
      return { isCurrent: () => turn === current };
    } }));
    const write = await inbox.handle(envelope());
    if (write.kind !== "execute") throw new Error("expected prompt");
    const commands = [
      envelope({ commandId: "now", payload: { text: "now", requestedDelivery: "startNow" } }),
      envelope({ commandId: "pause", type: "pauseGoal", baseRevision: 7, payload: {} }),
      envelope({ commandId: "promote", type: "sendQueuedNow", baseRevision: 7, payload: { queueItemId: "item" } }),
      envelope({ commandId: "retry", type: "retryTurn", baseRevision: 7, baseLogEpoch: "epoch-current",
        payload: { target: { rowId: 2, entityId: "assistant" } } }),
      envelope({ commandId: "edit", type: "editUserQuery", baseRevision: 7, baseLogEpoch: "epoch-current",
        payload: { target: { rowId: 1, entityId: "user" }, newText: "replacement" } }),
    ].map((command) => inbox.handle(command));
    const append = inbox.handle(envelope({ commandId: "append", payload: { text: "later", requestedDelivery: "guide" } }));
    turn++;
    write.settle({ status: "accepted" });
    for (const command of commands) {
      expect(await command).toMatchObject({ kind: "ack", ack: { status: "noop", reasonCode: "guard.stopTargetChanged" } });
    }
    const last = await append;
    if (last.kind !== "execute") throw new Error("expected busy append");
    last.settle({ status: "accepted" });
  });

  it("入站判据接受未解析信封，只在确有抢占路径时绑定前台", () => {
    for (const payload of [undefined, null, "text", {}, { requestedDelivery: "queue" }]) {
      expect(mayInterruptForeground({ type: "sendText", payload })).toBe(false);
    }
    for (const expectedForegroundExecutionId of [undefined, null, "", " ", " old", "old\0"]) {
      expect(mayInterruptForeground({ type: "stop", payload: { expectedForegroundExecutionId } })).toBe(false);
    }
    expect(mayInterruptForeground({ type: "stop", payload: { expectedForegroundExecutionId: "old" } })).toBe(true);
    expect(mayInterruptForeground({ type: "retryTurn" })).toBe(true);
    expect(mayInterruptForeground({ type: "sendText", payload: { requestedDelivery: "startNow" } })).toBe(true);
  });

  it.each(["forkAssistant", "createSelectionSideSession", "compact"] as const)(
    "%s 的内部事实保留准入摘要，不写入返回结果", async (type) => {
      const request = envelope({
        type, baseRevision: 7, baseLogEpoch: "epoch-current",
        payload: type === "forkAssistant" ? { target: { rowId: 1, entityId: "assistant" } } : {},
      });
      const admitted = await new CommandInbox(makeHost()).handle(request);
      if (admitted.kind !== "execute") throw new Error("expected admission");
      const record = {
        app: {
          sessionId: "s-1", getModel: () => "provider/model", submitPrompt: vi.fn(),
          runtime: { getActiveTurnInfo: () => undefined },
        },
        workspace: { workspacePath: "/workspace" },
      } as unknown as V4SessionRecordView;
      const child = vi.fn().mockResolvedValue({ sessionId: "child", forkedSessionId: "child" });
      const timeline = vi.fn().mockResolvedValue(undefined);
      const executor = new V4CommandExecutor({
        getRecord: () => record, createSelectionSideSession: child, forkStableConversation: child,
        resolveRowActionTarget: vi.fn().mockReturnValue({ ok: true }),
        resolveStableForkTarget: vi.fn().mockResolvedValue({ ok: true, target: { boundaryMessageId: "message" } }),
        recordPersistentCommandFact: timeline,
      });
      const result = await executor.execute(admitted.envelope, admitted);
      admitted.settle({ status: "accepted", result });
      const fact = type === "compact" ? timeline.mock.calls[0]?.[2] : child.mock.calls[0]?.[1];
      expect(fact).toMatchObject({ requestIdentity: admitted.requestIdentity });
      expect(result ?? {}).not.toHaveProperty("requestIdentity");
    },
  );

  it("Goal 重试在 rewind 失败前没有移交租约，必须由获取方释放", async () => {
    const release = vi.fn();
    const record = { app: { sessionId: "s-1", runtime: {
      acquireForegroundPromotionLease: () => ({ kind: "acquired" }),
      releaseForegroundPromotionLease: release,
      rewindConversationToMessage: vi.fn().mockRejectedValue(new Error("rewind failed")),
    } } } as unknown as V4SessionRecordView;
    const executor = new V4CommandExecutor({
      getRecord: () => record,
      resolveRowActionTarget: vi.fn().mockReturnValue({
        ok: true, messageId: "assistant", editTarget: {
          transcriptMessageId: "user", intent: { ...intent("goal"), kind: "sendGoalCommand" },
        },
      }),
    });
    await expect(executor.execute(envelope({ type: "retryTurn", payload: { target: { rowId: 1, entityId: "assistant" } } })))
      .rejects.toThrow("rewind failed");
    expect(release).toHaveBeenCalledExactlyOnceWith("retry:cmd-1");
  });

  it("带前台令牌的 Stop 在 Core 不支持精确停止时不能退回盲目 abort", async () => {
    const controller = new AbortController();
    const record = {
      app: { sessionId: "s-1", runtime: {} }, activeAbortController: controller,
    } as unknown as V4SessionRecordView;
    const executor = new V4CommandExecutor({ getRecord: () => record });
    await expect(executor.execute(envelope({
      type: "stop", payload: { expectedForegroundExecutionId: "old" },
    }))).rejects.toMatchObject({ reasonCode: "guard.stopTargetChanged" });
    expect(controller.signal.aborted).toBe(false);
  });

  it("队首 reserve 期间换轮：不抢占新执行并原位释放 reservation", async () => {
    const reserve = Promise.withResolvers<boolean>();
    const stop = vi.fn();
    const release = vi.fn();
    const record = {
      app: {
        sessionId: "s-1", reserveQueueItem: () => reserve.promise, releaseQueueItemReservation: release,
        runtime: { stopActiveForegroundExecution: stop, acquireForegroundPromotionLease: () => ({ kind: "acquired" }), releaseForegroundPromotionLease: vi.fn() },
      },
      activeAbortController: new AbortController(),
    } as unknown as V4SessionRecordView;
    const executor = new V4CommandExecutor({
      getRecord: () => record,
      getQueueItem: () => ({ ...intent("pending"), dispatch: { state: "queued" } }),
    });
    const pending = executor.execute(envelope({ type: "sendQueuedNow", payload: { queueItemId: "queue-pending" } }));
    record.activeAbortController = new AbortController();
    reserve.resolve(true);
    await expect(pending).rejects.toMatchObject({ reasonCode: "guard.stopTargetChanged" });
    expect(stop).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });
});

describe("CommandInbox legacy admission", () => {
  const params = { sessionId: "s-1", inputId: "input", content: "legacy" };
  const send = { method: "session/send", params } as const;

  it("旧写与 V4、队首提升共享 FIFO；同号合流，不拦独立会话、停止、审批和目标暂停", async () => {
    const inbox = new CommandInbox(makeHost());
    const first = await inbox.handle(envelope({ commandId: "input" }));
    if (first.kind !== "execute") throw new Error("Expected V4 execution");
    const order: string[] = [];
    const receipt = { accepted: true, sessionId: "s-1", stateRevision: 8 };
    const run = vi.fn(async () => { order.push("send"); return receipt; });
    const legacy = inbox.handleLegacyCommand(send, run);
    const retry = inbox.handleLegacyCommand({ ...send, params: { ...params, expectedRevision: 8 } }, run);
    const promoted = inbox.promoteQueuedInput("s-1", async () => { order.push("promote"); });
    const last = inbox.handle(envelope({ commandId: "last" }));
    expect(await inbox.handleLegacyCommand({ ...send, params: { ...params, content: "changed" } }, run))
      .toEqual({ kind: "rejected", reasonCode: "proto.commandConflict" });
    for (const command of [
      envelope({ commandId: "other", sessionId: "s-2" }),
      envelope({ commandId: "stop", type: "stop", payload: { expectedForegroundExecutionId: "run" } }),
      envelope({ commandId: "answer", type: "resolveInteraction", payload: { interactionId: "ask", answer: { freeText: "yes" } } }),
    ]) {
      const control = await inbox.handle(command);
      if (control.kind !== "execute") throw new Error(`Missing admission: ${command.commandId}`);
      control.settle({ status: "accepted" });
    }
    const pause = { method: "session/goal", params: { sessionId: "s-1", action: "pause" } } as const;
    expect(await inbox.handleLegacyCommand({
      ...pause, pauseTarget: { foregroundExecutionId: "run", isCurrent: () => true },
    }, async () => "paused")).toEqual({ kind: "executed", result: "paused" });
    expect(await inbox.handleLegacyCommand({
      ...pause, pauseTarget: { foregroundExecutionId: "old", isCurrent: () => false },
    }, run)).toEqual({ kind: "rejected", reasonCode: "guard.stopTargetChanged" });
    expect(order).toEqual([]);
    first.settle({ status: "accepted" });
    await promoted;
    const final = await last;
    if (final.kind !== "execute") throw new Error("Expected trailing V4 execution");
    final.settle({ status: "accepted" });
    expect(order).toEqual(["send", "promote"]);
    for (const result of await Promise.all([legacy, retry, inbox.handleLegacyCommand(send, run)])) {
      expect(result).toEqual({ kind: "executed", result: receipt });
    }
    expect(run).toHaveBeenCalledTimes(1);
    expect(inbox.hasPendingWork()).toBe(false);
  });

  it("无预留创建阻塞同一全局位；异常不泄漏排位，无输入号不缓存", async () => {
    const inbox = new CommandInbox(makeHost());
    const first = await inbox.handle(envelope({ type: "createSession", sessionId: null, payload: { workspaceId: "w" } }));
    if (first.kind !== "execute") throw new Error("Expected global create");
    const create = { method: "session/create", params: {} } as const;
    const error = new Error("creation failed");
    const run = vi.fn(async () => { throw error; });
    const pending = inbox.handleLegacyCommand(create, run);
    await inbox.promoteQueuedInput("s-2", async () => {});
    expect(run).not.toHaveBeenCalled();
    first.settle({ status: "accepted" });
    expect(await pending).toEqual({ kind: "error", error });
    expect(await inbox.handleLegacyCommand(create, run)).toEqual({ kind: "error", error });
    expect(run).toHaveBeenCalledTimes(2);
    expect(inbox.hasPendingWork()).toBe(false);
  });

  it("换代中等待的旧写不执行，原失败回放到换代为止", async () => {
    const inbox = new CommandInbox(makeHost());
    const error = new Error("send failed");
    const run = vi.fn(async () => { throw error; });
    expect(await inbox.handleLegacyCommand(send, run)).toEqual({ kind: "error", error });
    expect(await inbox.handleLegacyCommand(send, run)).toEqual({ kind: "error", error });
    const first = await inbox.handle(envelope());
    if (first.kind !== "execute") throw new Error("Expected V4 execution");
    const waiting = inbox.handleLegacyCommand({ ...send, params: { ...params, inputId: "next" } }, run);
    const reset = inbox.resetReleasedSession("s-1");
    first.settle({ status: "accepted" });
    expect(await waiting).toEqual({ kind: "rejected", reasonCode: "fault.sessionLifecycle.stopping" });
    await reset;
    expect(run).toHaveBeenCalledTimes(1);
    expect(await inbox.handleLegacyCommand(send, async () => "new")).toEqual({ kind: "executed", result: "new" });
  });
});

describe("CommandInbox single-flight 与 admission FIFO", () => {
  it.each(["isSessionStopping", "captureExecutionTarget"] as const)(
    "%s 同步重入时原写已占位，重试共享 final，后继不能插队",
    async (hook) => {
      const request = envelope({ payload: { text: "first", requestedDelivery: "startNow" } });
      const order: string[] = [];
      let reentered = false;
      let retry!: Promise<CommandAck>;
      let next!: Promise<CommandAck>;
      const submit = async (command: CommandEnvelope): Promise<CommandAck> => {
        const outcome = await inbox.handle(command);
        if (outcome.kind === "execute") {
          order.push(command.commandId);
          outcome.settle({ status: "accepted", result: { type: "inputAccepted", inputId: command.commandId, delivery: "startNow" } });
        }
        return outcome.ack;
      };
      const reenter = () => {
        if (reentered) return;
        reentered = true;
        retry = submit(request);
        next = submit(envelope({ commandId: "next" }));
      };
      const inbox = new CommandInbox(makeHost({
        isSessionStopping: () => { if (hook === "isSessionStopping") reenter(); return false; },
        captureExecutionTarget: () => { if (hook === "captureExecutionTarget") reenter(); return undefined; },
      }));
      const first = submit(request);
      await Promise.all([first, next]);
      expect(order).toEqual([request.commandId, "next"]);
      await expect(retry).resolves.toMatchObject({ status: "duplicate", result: { inputId: request.commandId } });
      expect(inbox.hasPendingWork()).toBe(false);
    },
  );

  it("查询回调同步重入同键查询与执行时共享一次查账和执行终态", async () => {
    const key = { sessionId: "s-1", commandId: "cmd-1" };
    let nested!: ReturnType<CommandInbox["query"]>;
    let executing!: ReturnType<CommandInbox["handle"]>;
    let reads = 0;
    const inbox = new CommandInbox(makeHost({ lookupTranscriptCommand: () => {
      if (++reads === 1) {
        nested = inbox.query([key]);
        executing = inbox.handle(envelope());
      }
      return null;
    } }));
    const query = inbox.query([key]);
    const admitted = await executing;
    if (admitted.kind !== "execute") throw new Error("expected admission");
    const failure = { status: "failed" as const, reasonCode: "fault.command.executionFailed" };
    admitted.settle(failure);
    for (const results of await Promise.all([query, nested])) expect(results[0]?.result).toMatchObject(failure);
    expect(reads).toBe(1);
    expect(inbox.hasPendingWork()).toBe(false);
  });

  it("查账后的封写探测持续抛错也须释放原 final 和排位，不重复探测故障宿主", async () => {
    let broken = false;
    const inbox = new CommandInbox(makeHost({
      isSessionStopping: () => { if (broken) throw new Error("lifecycle unavailable"); return false; },
      lookupTranscriptCommand: ({ commandId }) => { broken = commandId === "cmd-1"; return null; },
    }));
    const first = inbox.handle(envelope());
    const retry = inbox.handle(envelope());
    const failure = await first;
    expect(failure.ack.reasonCode).toBe("fault.command.queryUnavailable");
    expect((await retry).ack).toEqual(failure.ack);
    broken = false;
    await settleAccepted(inbox, "after-fault");
    expect(inbox.hasPendingWork()).toBe(false);
  });

  it("首次冷读取前已占位，慢查账不让后到输入越过；旁路审批不等待输入", async () => {
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const inbox = new CommandInbox(makeHost({
      lookupTranscriptCommand: async ({ commandId }) => {
        if (commandId === "first") {
          reading.resolve();
          await release.promise;
        }
        return null;
      },
    }));
    const first = inbox.handle(envelope({ commandId: "first" }));
    await reading.promise;
    expect(inbox.clearSession("s-1")).toBe(false);
    const second = inbox.handle(envelope({ commandId: "second" }));
    const retry = inbox.handle(envelope({ commandId: "first", issuedAt: 42 }));
    const conflict = await inbox.handle(envelope({ commandId: "first", payload: { text: "changed" } }));
    expect(conflict.ack.reasonCode).toBe("proto.commandConflict");
    const answer = await inbox.handle(envelope({
      commandId: "answer",
      type: "resolveInteraction",
      payload: { interactionId: "ask", answer: { optionId: "accept" } },
    }));
    if (answer.kind !== "execute") throw new Error("approval must bypass a pending prompt");
    answer.settle({ status: "accepted" });
    release.resolve();
    const admitted = await first;
    if (admitted.kind !== "execute") throw new Error("expected first admission");
    admitted.settle({ status: "accepted" });
    expect((await retry).ack.status).toBe("duplicate");
    const following = await second;
    if (following.kind !== "execute") throw new Error("expected second admission");
    expect(following.admissionSeq).toBeGreaterThan(admitted.admissionSeq);
    following.settle({ status: "accepted" });
  });

  it("不同意图不跟随在途 duplicate；控制命令也保持同键去重并阻止回收", async () => {
    const inbox = new CommandInbox(makeHost());
    const first = await inbox.handle(envelope());
    if (first.kind !== "execute") throw new Error("expected execution");
    const retry = inbox.handle(envelope());
    const conflict = await inbox.handle(envelope({ type: "stop", payload: {} }));
    expect(conflict.ack.reasonCode).toBe("proto.commandConflict");
    const request = envelope({ commandId: "stop-1", type: "stop", payload: { expectedForegroundExecutionId: "run-1" } });
    const stop = await inbox.handle(request);
    if (stop.kind !== "execute") throw new Error("stop must bypass a pending prompt");
    const repeatedStop = inbox.handle(request);
    first.settle({ status: "accepted" });
    expect((await retry).ack.status).toBe("duplicate");
    expect(inbox.hasPinnedSessionState("s-1")).toBe(true);
    stop.settle({ status: "noop", reasonCode: "guard.stopTargetChanged" });
    expect((await repeatedStop).ack).toMatchObject({ status: "duplicate", reasonCode: "guard.stopTargetChanged" });
    expect(inbox.hasPinnedSessionState("s-1")).toBe(false);
  });

  it("换代期间拒绝旧查账、FIFO 等待者与新命令，排空后才能重新准入", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const inbox = new CommandInbox(makeHost({ prepareDecision: async () => {
      started.resolve();
      await release.promise;
    } }));
    const old = inbox.handle(envelope());
    await started.promise;
    const queued = inbox.handle(envelope({ commandId: "queued" }));
    const reset = inbox.resetReleasedSession("s-1");
    const late = await inbox.handle(envelope({ commandId: "late", type: "stop", payload: {} }));
    expect(late.ack.reasonCode).toBe("fault.sessionLifecycle.stopping");
    release.resolve();
    for (const outcome of await Promise.all([old, queued])) {
      expect(outcome).toMatchObject({ kind: "ack", ack: { reasonCode: "fault.sessionLifecycle.stopping" } });
    }
    await reset;
    await settleAccepted(inbox, "new-epoch");
  });

  it("冷回源带原请求摘要时核对所有客户端，摘要不外泄到 ACK/query", async () => {
    const previous = await new CommandInbox(makeHost()).handle(envelope());
    if (previous.kind !== "execute") throw new Error("expected execution");
    previous.settle({ status: "accepted" });
    const inbox = new CommandInbox(makeHost({
      lookupTranscriptCommand: () => ({ ...accepted("cmd-1"), requestIdentity: previous.requestIdentity }),
    }));
    expect((await inbox.handle(envelope({ payload: { text: "different" } }))).ack.reasonCode).toBe("proto.commandConflict");
    expect((await inbox.handle(envelope())).ack).toEqual({ ...accepted("cmd-1"), status: "duplicate" });
    const [query] = await inbox.query([{ sessionId: "s-1", commandId: "cmd-1" }]);
    expect(query?.result).toEqual(accepted("cmd-1"));
  });
  it("query 先发但查账时已被执行占位，仍共享同一读取和终态而非提前回 unknown", async () => {
    const read = Promise.withResolvers<null>();
    const lookup = vi.fn(() => read.promise);
    const inbox = new CommandInbox(makeHost({ lookupTranscriptCommand: lookup }));
    const query = inbox.query([{ sessionId: "s-1", commandId: "cmd-1" }]);
    const pending = inbox.handle(envelope());
    read.resolve(null);
    const first = await pending;
    if (first.kind !== "execute") throw new Error("expected execution");
    first.settle({ status: "failed", reasonCode: "fault.command.executionFailed" });
    expect((await query)[0]?.result).toMatchObject({ status: "failed", reasonCode: "fault.command.executionFailed" });
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it("query 已读到回执但执行仍排在 FIFO 后，不得二次读取并当作未执行", async () => {
    let reads = 0;
    const read = Promise.withResolvers<CommandAck>();
    const inbox = new CommandInbox(makeHost({
      lookupTranscriptCommand: ({ commandId }) => commandId === "cmd-1" && ++reads === 1 ? read.promise : null,
    }));
    const blocker = await inbox.handle(envelope({ commandId: "blocker" }));
    if (blocker.kind !== "execute") throw new Error("expected blocker");
    const query = inbox.query([{ sessionId: "s-1", commandId: "cmd-1" }]);
    const pending = inbox.handle(envelope());
    read.resolve({ ...accepted("cmd-1"), status: "failed", reasonCode: "fault.command.outcomeUnknown" });
    // 让读取彻底完成，但不等待它所跟随的 final。
    await inbox.query([{ sessionId: "s-2", commandId: "unrelated" }]);
    blocker.settle({ status: "accepted" });
    const outcome = await pending;
    expect(outcome).toMatchObject({ kind: "ack", ack: { status: "failed", reasonCode: "fault.command.outcomeUnknown" } });
    expect((await query)[0]?.result).toEqual(outcome.ack);
    expect(reads).toBe(1);
  });

  it("查账中到达的 live pin 不能被抢占请求冒名，原持久摘要随 pin 保留到解除", async () => {
    const prior = await new CommandInbox(makeHost()).handle(envelope());
    if (prior.kind !== "execute") throw new Error("expected prior admission");
    prior.settle({ status: "accepted" });
    const read = Promise.withResolvers<CommandAck & { requestIdentity: string }>();
    const inbox = new CommandInbox(makeHost({ lookupTranscriptCommand: () => read.promise }));
    const changed = envelope({ payload: { text: "different" } });
    const attempt = inbox.handle(changed);
    const follower = inbox.handle(changed);
    inbox.pinLiveInput("s-1", intent("cmd-1"));
    read.resolve({ ...accepted("cmd-1"), requestIdentity: prior.requestIdentity });
    for (const result of await Promise.all([attempt, follower])) expect(result.ack.reasonCode).toBe("proto.commandConflict");
    expect((await inbox.handle(envelope())).ack.status).toBe("duplicate");
    inbox.releaseLiveInput({ sessionId: "s-1", commandId: "cmd-1" });
    expect((await inbox.handle(changed)).ack.reasonCode).toBe("proto.commandConflict");
  });

  it("纯查询与 live pin 交错也保留已查到的原意图摘要，解 pin 后同号改正文仍拒绝", async () => {
    const prior = await new CommandInbox(makeHost()).handle(envelope());
    if (prior.kind !== "execute") throw new Error("expected original admission");
    prior.settle({ status: "accepted" });
    const key = { sessionId: "s-1", commandId: "cmd-1" };
    const read = Promise.withResolvers<CommandAck & { requestIdentity: string }>();
    const inbox = new CommandInbox(makeHost({ lookupTranscriptCommand: () => read.promise }));
    const query = inbox.query([key]);
    inbox.pinLiveInput(key.sessionId, intent(key.commandId), accepted(key.commandId));
    read.resolve({ ...accepted(key.commandId, 0), requestIdentity: prior.requestIdentity });
    expect((await query)[0]?.result).toEqual(accepted(key.commandId));
    const changed = envelope({ payload: { text: "changed" } });
    expect((await inbox.handle(changed)).ack.reasonCode).toBe("proto.commandConflict");
    inbox.releaseLiveInput(key);
    expect((await inbox.handle(changed)).ack.reasonCode).toBe("proto.commandConflict");
    expect((await inbox.handle(envelope())).ack.status).toBe("duplicate");
  });

  it("纯查询等待期间出现 live pin 及取消，不回旧 unknown", async () => {
    const read = Promise.withResolvers<null>();
    const inbox = new CommandInbox(makeHost({ lookupTranscriptCommand: () => read.promise }));
    const key = { sessionId: "s-1", commandId: "cmd-1" };
    const query = inbox.query([key]);
    inbox.pinLiveInput("s-1", intent(key.commandId));
    const cancelled = { ...accepted(key.commandId), status: "failed" as const, reasonCode: "cancelled" };
    inbox.releaseLiveInput(key, cancelled);
    read.resolve(null);
    expect((await query)[0]?.result).toEqual(cancelled);
  });

  it("预留 ID 的 create 首发与同会话写共享准入顺序，重试仍按全局键查重", async () => {
    const inbox = new CommandInbox(makeHost());
    const request = envelope({
      type: "createSession", sessionId: null, commandId: "create",
      payload: { sessionId: "s-1", workspaceId: "/repo", firstInput: { text: "first" } },
    });
    const create = await inbox.handle(request);
    if (create.kind !== "execute") throw new Error("expected create");
    expect(inbox.hasPinnedSessionState("s-1")).toBe(true);
    const write = inbox.handle(envelope());
    const retry = inbox.handle(request);
    const independent = await inbox.handle(envelope({ sessionId: "s-2" }));
    if (independent.kind !== "execute") throw new Error("expected independent session");
    independent.settle({ status: "accepted" });
    create.settle({ status: "accepted", result: { type: "createSession", sessionId: "s-1" } });
    expect((await retry).ack).toMatchObject({ status: "duplicate", result: { sessionId: "s-1" } });
    const next = await write;
    if (next.kind !== "execute") throw new Error("expected write");
    expect(next.admissionSeq).toBeGreaterThan(create.admissionSeq);
    next.settle({ status: "accepted" });
  });

  it("普通写、内部提升与忙时追加共享同一 FIFO，不等 live 输入完成", async () => {
    const inbox = new CommandInbox(makeHost());
    const writing = await inbox.handle(envelope({ type: "renameSession", payload: { title: "new" } }));
    if (writing.kind !== "execute") throw new Error("expected rename");
    const order: string[] = [];
    const promote = inbox.promoteQueuedInput("s-1", async () => { order.push("promote"); });
    const append = inbox.handle(envelope({ commandId: "append" })).then((outcome) => {
      if (outcome.kind !== "execute") throw new Error("expected busy append");
      order.push("append");
      inbox.pinLiveInput("s-1", intent("append"));
      outcome.settle({ status: "accepted" });
    });
    const config = inbox.handle(envelope({
      commandId: "config", type: "setFollowupMode", baseRevision: 7, payload: { mode: "guide" },
    }));
    writing.settle({ status: "accepted" });
    await Promise.all([promote, append]);
    const last = await config;
    if (last.kind !== "execute") throw new Error("expected config");
    expect(order).toEqual(["promote", "append"]);
    last.settle({ status: "accepted" });
    inbox.releaseLiveInput({ sessionId: "s-1", commandId: "append" });
    expect(inbox.hasPendingWork()).toBe(false);
  });

  it("query + execute 同 key 竞态：execute pin 后 query 不会 unknown，重复只执行一次", async () => {
    let releaseLookup!: () => void;
    const lookupBlocked = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    let firstLookup = true;
    const inbox = new CommandInbox(
      makeHost({
        lookupTranscriptCommand: async () => {
          if (firstLookup) {
            firstLookup = false;
            await lookupBlocked;
          }
          return null;
        },
      }),
    );
    const raw = envelope({ commandId: "race" });
    const executePromise = inbox.handle(raw);
    const retryPromise = inbox.handle(raw);
    const queryPromise = inbox.query([{ sessionId: "s-1", commandId: "race" }]);
    releaseLookup();

    const execute = await executePromise;
    expect(execute.kind).toBe("execute");
    if (execute.kind === "execute") {
      execute.settle({
        status: "accepted",
        result: { type: "forkAssistant", sessionId: "race-child" },
      });
    }
    const [retry, query] = await Promise.all([retryPromise, queryPromise]);
    expect(retry.kind).toBe("ack");
    if (retry.kind === "ack") {
      expect(retry.ack).toEqual({
        ...accepted("race"),
        status: "duplicate",
        result: { type: "forkAssistant", sessionId: "race-child" },
      });
    }
    expect(query[0]?.result).toEqual({
      ...accepted("race"),
      result: { type: "forkAssistant", sessionId: "race-child" },
    });
  });

  it("同 session commandId 严格 FIFO，admissionSeq 单调；不同 session 可并行", async () => {
    const inbox = new CommandInbox(makeHost());
    const first = await inbox.handle(envelope({ commandId: "fifo-1" }));
    expect(first.kind).toBe("execute");
    if (first.kind !== "execute") return;
    expect(first.admissionSeq).toBe(1);

    let sameSessionResolved = false;
    const sameSession = inbox.handle(envelope({ commandId: "fifo-2" })).then((outcome) => {
      sameSessionResolved = true;
      return outcome;
    });
    await Promise.resolve();
    expect(sameSessionResolved).toBe(false);

    const otherSession = await inbox.handle(
      envelope({ sessionId: "s-2", commandId: "parallel-1" }),
    );
    expect(otherSession.kind).toBe("execute");
    if (otherSession.kind === "execute") {
      expect(otherSession.admissionSeq).toBe(1);
      otherSession.settle({ status: "accepted" });
    }

    first.settle({ status: "accepted" });
    const second = await sameSession;
    expect(second.kind).toBe("execute");
    if (second.kind === "execute") {
      expect(second.admissionSeq).toBe(2);
      second.settle({ status: "accepted" });
    }
  });

  it("failed settle 也释放 session FIFO，后续 command 不死锁", async () => {
    const inbox = new CommandInbox(makeHost());
    const first = await inbox.handle(envelope({ commandId: "fifo-failed-1" }));
    expect(first.kind).toBe("execute");
    if (first.kind !== "execute") return;
    let secondResolved = false;
    const secondPromise = inbox
      .handle(envelope({ commandId: "fifo-after-failed-2" }))
      .then((outcome) => {
        secondResolved = true;
        return outcome;
      });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(secondResolved).toBe(false);

    first.settle({
      status: "failed",
      reasonCode: "fault.command.executionFailed",
    });
    const second = await secondPromise;
    expect(second.kind).toBe("execute");
    if (second.kind === "execute") second.settle({ status: "accepted" });
  });
});

import { describe, expect, it, vi } from "vitest";
import { createTurnId } from "@zcode/contracts";
import type { CommandAck, CommandEnvelope, ConversationInputIntent } from "@zcode/shared/zcode-protocol-v4";
import { ConversationV4Gateway } from "../src/zcode-protocol-v4/v4-gateway.js";
import { startPromptTurn } from "../src/zcode-protocol-v4/commands/prompt-turn.js";
import {
  V4CommandExecutor,
  V4SelectionSideChatRestrictedCommandError,
} from "../src/zcode-protocol-v4/commands/executor.js";
import type {
  V4CommandCoreHost,
  V4SessionRecordView,
} from "../src/zcode-protocol-v4/commands/types.js";

vi.mock("../src/zcode-protocol-v4/commands/prompt-turn.js", () => ({
  startPromptTurn: vi.fn(),
}));

function record(taskType: V4SessionRecordView["taskType"] = "interactive"): V4SessionRecordView {
  return {
    app: { sessionId: "parent-1" } as V4SessionRecordView["app"],
    persistence: "immediate",
    taskType,
    workspace: { workspacePath: "/workspace" },
  } as V4SessionRecordView;
}

function envelope(
  type: CommandEnvelope["type"],
  payload: unknown = {},
  residentChildBindingId?: string,
): CommandEnvelope {
  return {
    clientId: "client-1",
    commandId: `cmd-${type}`,
    issuedAt: 1,
    payload,
    sessionId: "parent-1",
    type,
    ...(residentChildBindingId ? { residentChildBindingId } : {}),
  } as CommandEnvelope;
}

function admittedFirstInput(text: string, admissionSeq = 1): ConversationInputIntent {
  return {
    sourceCommandId: "cmd-createSelectionSideSession",
    queueItemId: "queue_cmd-createSelectionSideSession",
    clientId: "client-1",
    kind: "sendText",
    text,
    attachments: [],
    delivery: { requested: "startNow", admitted: "startNow" },
    order: { admissionSeq },
    steer: { state: "notRequested" },
    dispatch: { state: "admitted" },
    admittedAt: 1,
  };
}

const childOnly = { type: "createSelectionSideSession", sessionId: "child-1" } as const;

function selectionGateway(host: V4CommandCoreHost, childFact: CommandAck | null = null) {
  const executor = new V4CommandExecutor(host);
  return new ConversationV4Gateway({
    emitWireFrame: () => {},
    sessionExists: (id) => id === "parent-1",
    lookupChildCommand: (key) =>
      key.sessionId === "parent-1" && key.commandId === childFact?.commandId ? childFact : null,
    executeCommand: (command, admission) => executor.execute(command, admission),
  });
}

describe("selection side child 创建回执与首输入分开对账", () => {
  const command = envelope("createSelectionSideSession", { firstInput: { text: "你好" } });
  const key = { sessionId: command.sessionId, commandId: command.commandId };
  const childFact: CommandAck = {
    commandId: command.commandId, revisionAtDecision: 0, status: "accepted", result: childOnly,
  };

  it.each(["bindingFailed", "registrationFailed"] as const)(
    "%s：在途查账、热重试和冷恢复只认同一个 child，不补投输入",
    async (residentChildBindingStatus) => {
      vi.clearAllMocks();
      const parent = record();
      const createSelectionSideSession = vi.fn(async () => ({ sessionId: "child-1", residentChildBindingStatus }));
      const admitInputCommand = vi.fn();
      const host = { getRecord: () => parent, createSelectionSideSession, admitInputCommand };
      const hot = selectionGateway(host);
      const request = { ...command, residentChildBindingId: "binding-1" };
      const first = hot.handleCommand(request);
      const query = hot.queryCommands({ commands: [key] });
      const ack = await first;
      expect(ack).toEqual({ ...childFact, reasonCode: "fault.command.childBindingFailed" });
      expect((await query).results).toEqual([{ key, result: ack }]);
      expect(await hot.handleCommand(request)).toEqual({ ...ack, status: "duplicate" });
      expect((await hot.queryCommands({ commands: [key] })).results[0]?.result).toEqual(ack);
      hot.dispose();

      const cold = selectionGateway(host, childFact);
      expect((await cold.queryCommands({ commands: [key] })).results[0]?.result).toEqual(childFact);
      expect(await cold.handleCommand(request)).toEqual({ ...childFact, status: "duplicate" });
      cold.dispose();
      expect(createSelectionSideSession).toHaveBeenCalledTimes(1);
      expect(admitInputCommand).not.toHaveBeenCalled();
      expect(startPromptTurn).not.toHaveBeenCalled();
    },
  );

  function inputGateway(admitInputCommand: NonNullable<V4CommandCoreHost["admitInputCommand"]>) {
    vi.clearAllMocks();
    const parent = record();
    const child = record("selection_side_chat");
    child.app.sessionId = "child-1";
    const cancelInputCommand = vi.fn();
    const gateway = selectionGateway({
      getRecord: (id) => id === "child-1" ? child : parent,
      createSelectionSideSession: async () => ({ sessionId: "child-1" }),
      admitInputCommand,
      cancelInputCommand,
    });
    return { gateway, cancelInputCommand };
  }

  it("首输入落账抛错不覆盖已提交的 child，也不猜测账本写入结果", async () => {
    const { gateway, cancelInputCommand } = inputGateway(async () => { throw new Error("ledger unavailable"); });
    const ack = await gateway.handleCommand(command);
    expect(ack).toEqual({ ...childFact, reasonCode: "fault.command.outcomeUnknown" });
    expect(startPromptTurn).not.toHaveBeenCalled();
    expect(cancelInputCommand).not.toHaveBeenCalled();
    gateway.dispose();
  });

  it.each([
    ["无准入", null],
    ["错命令", { ...admittedFirstInput("你好"), sourceCommandId: "another" }],
    ["错队列", { ...admittedFirstInput("你好"), queueItemId: "queue_another" }],
    ["错客户端", { ...admittedFirstInput("你好"), clientId: "other-client" }],
    ["错类型", { ...admittedFirstInput("你好"), kind: "compact" }],
    ["错正文", admittedFirstInput("另一条输入")],
    ["已消费", { ...admittedFirstInput("你好"), dispatch: { state: "drained" } }],
  ] as const)("%s：不启动、不取消别人的输入，只回创建事实", async (_label, fact) => {
    const { gateway, cancelInputCommand } = inputGateway(async () => fact);
    const ack = await gateway.handleCommand(command);
    expect(ack.status).toBe("accepted");
    expect(ack.result).toEqual(childOnly);
    expect(startPromptTurn).not.toHaveBeenCalled();
    expect(cancelInputCommand).not.toHaveBeenCalled();
    gateway.dispose();
  });

  it("替代 Host 只错首输入准入序号：保留 child，查账和重试都不补投", async () => {
    const admit = vi.fn<NonNullable<V4CommandCoreHost["admitInputCommand"]>>(
      async (_command, _child, admission) => admittedFirstInput("你好", admission.admissionSeq + 1),
    );
    const { gateway, cancelInputCommand } = inputGateway(admit);
    try {
      const ack = await gateway.handleCommand(command);
      expect(ack).toEqual({ ...childFact, reasonCode: "fault.command.outcomeUnknown" });
      expect((await gateway.queryCommands({ commands: [key] })).results).toEqual([{ key, result: ack }]);
      expect(await gateway.handleCommand(command)).toEqual({ ...ack, status: "duplicate" });
      expect(admit).toHaveBeenCalledTimes(1);
      expect(startPromptTurn).not.toHaveBeenCalled();
      expect(cancelInputCommand).not.toHaveBeenCalled();
    } finally {
      gateway.dispose();
    }
  });

  it.each(["stopping", "disposed"] as const)("%s：迟到的 child 首输入不重建投影", async (gate) => {
    let stopping = false;
    const gateway = new ConversationV4Gateway({
      emitWireFrame: () => {},
      sessionExists: () => true,
      isSessionStopping: (id) => stopping && id === childOnly.sessionId,
      executeCommand: async () => undefined,
    });
    try {
      // 模拟落账后才恢复的 bridge 回调，封写/关闭必须先于该微任务生效。
      const late = Promise.resolve().then(() => gateway.admitPendingInput(childOnly.sessionId, command, 1));
      if (gate === "disposed") gateway.dispose();
      else stopping = true;
      await late;
      expect(gateway.collectMemoryDiagnostics()).toMatchObject({ publishers: 0, rawSeqStates: 0 });
      if (gate === "stopping") {
        gateway.admitPendingInput("other-child", command, 1);
        expect(gateway.collectMemoryDiagnostics()).toMatchObject({ publishers: 1, rawSeqStates: 1 });
      }
    } finally {
      if (gate !== "disposed") gateway.dispose();
    }
  });

  it.each(["modelUnavailable", "fault.command.outcomeUnknown", "fault.command.inputCancelled"])(
    "首输入 %s：只取消明确失败的原准入，重试不再执行",
    async (reasonCode) => {
      const { gateway, cancelInputCommand } = inputGateway(async () => admittedFirstInput("你好"));
      vi.mocked(startPromptTurn).mockRejectedValueOnce(Object.assign(new Error(reasonCode), { reasonCode }));
      const ack = await gateway.handleCommand(command);
      expect(ack).toEqual({ ...childFact, reasonCode });
      expect((await gateway.queryCommands({ commands: [key] })).results[0]?.result).toEqual(ack);
      expect(await gateway.handleCommand(command)).toEqual({ ...ack, status: "duplicate" });
      expect(startPromptTurn).toHaveBeenCalledTimes(1);
      if (reasonCode === "modelUnavailable") {
        expect(cancelInputCommand).toHaveBeenCalledExactlyOnceWith(
          "child-1", `queue_${command.commandId}`, "fault.command.inputRejected",
        );
      } else {
        expect(cancelInputCommand).not.toHaveBeenCalled();
      }
      gateway.dispose();
    },
  );

  it.each([true, false])("Core 队列键匹配=%s：热回放仅在匹配时带原命令号", async (matches) => {
    const { gateway, cancelInputCommand } = inputGateway(async () => admittedFirstInput("你好"));
    vi.mocked(startPromptTurn).mockResolvedValueOnce({
      turnStarted: Promise.resolve(),
      admission: {
        kind: "queued", pendingInputId: matches ? `queue_${command.commandId}` : "queue_other",
        queueLength: 1, turnId: createTurnId("turn-1"),
      },
    });
    const ack = await gateway.handleCommand(command);
    expect(ack.status).toBe("accepted");
    expect(ack.result).toEqual(matches
      ? { ...childOnly, input: { delivery: "queue", inputId: command.commandId } }
      : childOnly);
    expect(await gateway.handleCommand(command)).toEqual({ ...ack, status: "duplicate" });
    expect(startPromptTurn).toHaveBeenCalledTimes(1);
    expect(cancelInputCommand).not.toHaveBeenCalled();
    gateway.dispose();
  });

  it("无事实只查出 unknown；创建本身失败不能伪造 child", async () => {
    const parent = record();
    const createSelectionSideSession = vi.fn().mockRejectedValue(new Error("not committed"));
    const gateway = selectionGateway({ getRecord: () => parent, createSelectionSideSession });
    expect((await gateway.queryCommands({ commands: [key] })).results).toEqual([{ key, result: "unknown" }]);
    expect(createSelectionSideSession).not.toHaveBeenCalled();
    const ack = await gateway.handleCommand(command);
    expect(ack.status).toBe("failed");
    expect(ack).not.toHaveProperty("result");
    gateway.dispose();
  });
});

describe("v4 native selection side chat", () => {
  it("child 首输入落账时换绑，只按原准入键取消，不启动新实例", async () => {
    vi.clearAllMocks();
    const parent = record();
    const child = record("selection_side_chat");
    child.app.sessionId = "child-1";
    const cancelInputCommand = vi.fn();
    const host: V4CommandCoreHost = {
      getRecord: (id) => id === "child-1" ? child : parent,
      createSelectionSideSession: async () => ({ sessionId: "child-1" }),
      admitInputCommand: async (_command, _child, admission) => {
        child.app = { ...child.app };
        return admittedFirstInput("old", admission.admissionSeq);
      },
      cancelInputCommand,
    };
    await expect(new V4CommandExecutor(host).execute(
      envelope("createSelectionSideSession", { firstInput: { text: "old" } }),
    )).rejects.toMatchObject({ reasonCode: "guard.stopTargetChanged" });
    expect(startPromptTurn).not.toHaveBeenCalled();
    expect(cancelInputCommand).toHaveBeenCalledWith(
      "child-1", "queue_cmd-createSelectionSideSession", "fault.command.inputRejected",
    );
  });
  it("从 envelope 父会话创建 child 并返回结构化 ACK result", async () => {
    const parent = record();
    const createSelectionSideSession = vi.fn().mockResolvedValue({
      sessionId: "child-1",
    });
    const host: V4CommandCoreHost = {
      createSelectionSideSession,
      getRecord: (sessionId) => (sessionId === "parent-1" ? parent : undefined),
    };

    const result = await new V4CommandExecutor(host).execute(
      envelope("createSelectionSideSession"),
    );

    expect(createSelectionSideSession).toHaveBeenCalledWith("parent-1", {
      revisionAtDecision: 0,
      sourceCommandId: "cmd-createSelectionSideSession",
    });
    expect(result).toEqual({
      type: "createSelectionSideSession",
      sessionId: "child-1",
    });
  });

  it("有 residentChildBindingId 时把一次性关联号传入 bridge，并在绑定成功后才启动首输入", async () => {
    vi.clearAllMocks();
    const parent = record();
    const child = record();
    child.app.sessionId = "child-1";
    const createSelectionSideSession = vi.fn().mockResolvedValue({
      sessionId: "child-1",
      residentChildBindingStatus: "bound",
    });
    const admitInputCommand = vi.fn<NonNullable<V4CommandCoreHost["admitInputCommand"]>>(
      async (_command, _child, admission) => admittedFirstInput("你好", admission.admissionSeq),
    );
    vi.mocked(startPromptTurn).mockResolvedValue({
      turnStarted: Promise.resolve(),
      admission: {
        completion: Promise.resolve({}),
        kind: "started_turn",
        turnId: createTurnId("turn-1"),
      },
      messageId: "message-1",
    });
    const host: V4CommandCoreHost = {
      createSelectionSideSession,
      admitInputCommand,
      getRecord: (sessionId) =>
        sessionId === "parent-1" ? parent : sessionId === "child-1" ? child : undefined,
    };

    await new V4CommandExecutor(host).execute(
      envelope("createSelectionSideSession", { firstInput: { text: "你好" } }, "binding-1"),
    );

    expect(createSelectionSideSession).toHaveBeenCalledWith("parent-1", {
      revisionAtDecision: 0,
      sourceCommandId: "cmd-createSelectionSideSession",
      residentChildBindingId: "binding-1",
    });
    expect(admitInputCommand).toHaveBeenCalled();
    expect(startPromptTurn).toHaveBeenCalled();
  });

  it("resident child 绑定失败时保留 child PONR，但禁止侧聊首输入冒充 accepted", async () => {
    vi.clearAllMocks();
    const parent = record();
    const createSelectionSideSession = vi.fn().mockResolvedValue({
      sessionId: "child-1",
      residentChildBindingStatus: "bindingFailed",
    });
    const admitInputCommand = vi.fn(async () => null);
    const host: V4CommandCoreHost = {
      createSelectionSideSession,
      admitInputCommand,
      getRecord: (sessionId) => (sessionId === "parent-1" ? parent : undefined),
    };

    await expect(
      new V4CommandExecutor(host).execute(
        envelope("createSelectionSideSession", { firstInput: { text: "不要启动" } }, "binding-1"),
      ),
    ).rejects.toMatchObject({ reasonCode: "fault.command.childBindingFailed" });
    expect(admitInputCommand).not.toHaveBeenCalled();
    expect(startPromptTurn).not.toHaveBeenCalled();
  });

  it("携带 firstInput 时只在 child 上启动首轮普通输入", async () => {
    const parent = record();
    const child = record();
    child.app.sessionId = "child-1";
    const createSelectionSideSession = vi.fn().mockResolvedValue({ sessionId: "child-1" });
    const admitInputCommand = vi.fn<NonNullable<V4CommandCoreHost["admitInputCommand"]>>(
      async (_command, _child, admission) => admittedFirstInput("你好", admission.admissionSeq),
    );
    vi.mocked(startPromptTurn).mockResolvedValue({
      turnStarted: Promise.resolve(),
      admission: {
        completion: Promise.resolve({}),
        kind: "started_turn",
        turnId: createTurnId("turn-1"),
      },
      messageId: "message-1",
    });
    const host: V4CommandCoreHost = {
      createSelectionSideSession,
      admitInputCommand,
      getRecord: (sessionId) =>
        sessionId === "parent-1" ? parent : sessionId === "child-1" ? child : undefined,
    };

    const result = await new V4CommandExecutor(host).execute(
      envelope("createSelectionSideSession", { firstInput: { text: "你好" } }),
    );

    expect(startPromptTurn).toHaveBeenCalledWith(
      host,
      child,
      expect.objectContaining({
        content: "你好",
        inputId: "cmd-createSelectionSideSession",
        intent: expect.objectContaining({
          text: "你好",
          requestedDelivery: "startNow",
        }),
      }),
    );
    expect(admitInputCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "parent-1",
        type: "createSelectionSideSession",
        payload: { firstInput: { text: "你好" } },
      }),
      "child-1",
      expect.objectContaining({ queueItemId: "queue_cmd-createSelectionSideSession" }),
    );
    expect(result).toEqual({
      type: "createSelectionSideSession",
      sessionId: "child-1",
      input: {
        delivery: "startNow",
        inputId: "cmd-createSelectionSideSession",
        messageId: "message-1",
      },
    });
  });

  it("推荐模型随 child 创建一次传入，不修改父会话", async () => {
    const parent = record();
    const child = record();
    child.app.sessionId = "child-1";
    const createSelectionSideSession = vi.fn().mockResolvedValue({ sessionId: "child-1" });
    const admitInputCommand = vi.fn<NonNullable<V4CommandCoreHost["admitInputCommand"]>>(
      async (_command, _child, admission) => admittedFirstInput("你好", admission.admissionSeq),
    );
    vi.mocked(startPromptTurn).mockResolvedValue({
      turnStarted: Promise.resolve(),
      admission: {
        completion: Promise.resolve({}),
        kind: "started_turn",
        turnId: createTurnId("turn-1"),
      },
      messageId: "message-1",
    });
    const host: V4CommandCoreHost = {
      createSelectionSideSession,
      admitInputCommand,
      getRecord: (sessionId) =>
        sessionId === "parent-1" ? parent : sessionId === "child-1" ? child : undefined,
    };

    const result = await new V4CommandExecutor(host).execute(
      envelope("createSelectionSideSession", {
        firstInput: {
          text: "你好",
          modelSelection: {
            providerId: "account:bigmodel-start-plan",
            modelId: "glm-5",
            options: { reasoningLevel: "high" },
          },
        },
      }),
    );

    expect(createSelectionSideSession).toHaveBeenCalledWith(
      "parent-1",
      expect.objectContaining({
        modelSelection: {
          providerId: "account:bigmodel-start-plan",
          modelId: "glm-5",
          options: { reasoningLevel: "high" },
        },
      }),
    );
    expect(startPromptTurn).toHaveBeenCalledWith(
      host,
      child,
      expect.objectContaining({
        content: "你好",
        inputId: "cmd-createSelectionSideSession",
        intent: expect.objectContaining({
          text: "你好",
          requestedDelivery: "startNow",
        }),
      }),
    );
    expect(admitInputCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: "parent-1",
        type: "createSelectionSideSession",
        payload: {
          firstInput: {
            text: "你好",
            modelSelection: {
              providerId: "account:bigmodel-start-plan",
              modelId: "glm-5",
              options: { reasoningLevel: "high" },
            },
          },
        },
      }),
      "child-1",
      expect.objectContaining({ queueItemId: "queue_cmd-createSelectionSideSession" }),
    );
    expect(result).toEqual({
      type: "createSelectionSideSession",
      sessionId: "child-1",
      input: {
        delivery: "startNow",
        inputId: "cmd-createSelectionSideSession",
        messageId: "message-1",
      },
    });
  });

  it.each([
    "sendGoalCommand",
    "resumeGoal",
    "editUserQuery",
    "retryTurn",
    "forkAssistant",
  ] as const)("selection_side_chat 拒绝受限命令 %s", async (command) => {
    const host: V4CommandCoreHost = {
      getRecord: () => record("selection_side_chat"),
    };

    await expect(
      new V4CommandExecutor(host).execute(envelope(command)),
    ).rejects.toMatchObject<V4SelectionSideChatRestrictedCommandError>({
      reasonCode: "guard.selectionSideChatRestrictedCommand",
    });
  });
});

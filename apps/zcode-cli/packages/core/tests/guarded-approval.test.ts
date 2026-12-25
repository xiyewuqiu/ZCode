import { describe, expect, it, vi } from "vitest";
import {
  CoreErrorType,
  createSessionId,
  createToolCallId,
  SessionEventType,
  type CollaborationMode,
  type ExecutionShellSelection,
  type PermissionBrokerResult,
  type PermissionBrokerPort,
  type PermissionBrokerRequest,
  type PermissionRuleset,
  type SessionEvent,
} from "@zcode/contracts";
import { createToolExecutor } from "../src/tool/executor.js";
import { resolveRuntimePermissionCapability } from "../src/tool/executor/permission-capability.js";
import { createToolRegistry } from "../src/tool/registry.js";
import { bashToolEntry } from "../src/tool/handlers/bash.js";
import { matchDangerousCommand } from "../src/tool/handlers/guarded/command.js";
import { PermissionService } from "../src/permission/service.js";
import { createManualPermissionBroker } from "../src/permission/broker.js";
import type {
  ToolEntry,
  ToolExecutionContext,
  ToolRuntimePermissionCapabilityContext,
} from "../src/tool/types.js";

// 本文件围绕「guarded 危险命令单次确认」这条流水线：
//   bash.ts 的 matchDangerousCommand → userApprovalRule → PermissionService 产出
//   approvalMode: "user-once" → user-once 专属的 broker/生命周期语义。
//
// 结论更正（2026-12-22）：上一轮基于 e38b89c4 的删除面，判定这条流水线「生产零产出点、
// 无法救回来」，把断言改成了 approvalMode 永为 undefined 的反向锁。那是错的方向——
// 删除面本身就是权限绕过（guarded 下 rm -rf / 落到 mode.fullAccess 全量放行），
// 权威 spec 一直是「危险命中 → user-once → 单次批准/拒绝」
// （docs/dangerous-command-approval-v1-plan.md:79）与「显式 approvalMode=user-once
// 贯穿 broker/event/投影」（同文件 :238）。生产端已恢复，本文件的正向断言随之恢复。
//
// 两类断言并存，互不替代：
//   1. 安全分类 + 单次确认（本文件顶部与 guarded-mode.test.ts）：危险命令必须被识别，
//      且必须产出 approvalMode: "user-once"。
//   2. 通用审批生命周期（requestId 重写、超时、取消、pending 清理、broker 先登记后发布、
//      输入快照与冻结、拒绝/非法响应映射）：这些机制与 user-once 正交，用 still-live 的
//      ask 来源 `alwaysAsk`（contracts/tools/contract.ts:107）驱动，断言落在当前代码上。
const POSIX: ExecutionShellSelection = {
  dialect: "posix",
  source: "auto-detected",
  display: { name: "bash" },
};

function harness(
  options: {
    mode?: CollaborationMode;
    answer?: (request: PermissionBrokerRequest) => Promise<PermissionBrokerResult>;
    noBroker?: boolean;
    deferredBroker?: PermissionBrokerPort;
    hookInput?: unknown;
    permissionHookInput?: unknown;
    timeoutMs?: number;
    validateInput?: ToolEntry["validateInput"];
    prepareApproval?: ToolEntry["prepareApproval"];
    resolvePermissionCapability?: ToolEntry["resolvePermissionCapability"];
    projectRules?: PermissionRuleset;
    /**
     * 让工具声明 alwaysAsk，从而在非危险命令的通路上产生 ask。
     * 注意：guarded 危险命令（user-once）不需要它——那条通路由 bash.ts 的
     * userApprovalRule 触发，且 permission-flow.ts:281 会以 runHooks:false 直接屏蔽
     * PermissionRequest hook，不需要靠 permissionHookAllow 让 hook 退赛。
     */
    alwaysAsk?: boolean;
    /** PermissionRequest hook 是否自动 allow。alwaysAsk 的用例必须关掉，否则 hook 会赢掉竞速。 */
    permissionHookAllow?: boolean;
    onPublished?: (
      requestId: string,
      broker: ReturnType<typeof createManualPermissionBroker>,
    ) => void;
  } = {},
) {
  const registry = createToolRegistry();
  const handler = vi.fn(async (_input: unknown, _context: ToolExecutionContext) => ({
    stdout: "controlled handler result",
    stderr: "",
    exitCode: 0,
    interrupted: false,
  }));
  registry.register({
    ...bashToolEntry,
    handler,
    outputSchema: undefined,
    ...(options.alwaysAsk
      ? {
          permission: {
            ...bashToolEntry.permission!,
            alwaysAsk: true as const,
            askOptions: { allowAlways: "session" as const },
          },
        }
      : {}),
    ...(options.validateInput ? { validateInput: options.validateInput } : {}),
    ...(options.prepareApproval ? { prepareApproval: options.prepareApproval } : {}),
    ...(options.resolvePermissionCapability
      ? { resolvePermissionCapability: options.resolvePermissionCapability }
      : {}),
  });
  const events: SessionEvent[] = [];
  const requests: PermissionBrokerRequest[] = [];
  const shell = structuredClone(POSIX);
  let mode = options.mode ?? "guarded";
  let cwd = "/workspace/original";
  // alwaysAsk 用例必须让 hook 退赛，才能证明「请求真的送到 broker」而不是被 hook 提前放行。
  // guarded 危险命令（user-once）不受此影响：permission-flow.ts:281 用 runHooks:false
  // 直接把 hook 从竞速里摘掉，这条默认值对它无意义。
  const permissionHookAllow = options.permissionHookAllow ?? !options.alwaysAsk;
  const hooks = vi.fn(async (input: unknown) => {
    const hookEventName = (input as { hookEventName?: string }).hookEventName;
    if (hookEventName === "PermissionRequest") {
      if (options.permissionHookInput !== undefined) {
        return {
          additionalContexts: [],
          permissionRequestResult: {
            behavior: "allow" as const,
            updatedInput: options.permissionHookInput,
          },
        };
      }
      // 修复原因（2026-12-20）：应答链是 responder race，PermissionRequest hook 与 broker
      // 并发启动、先到者胜。alwaysAsk 的用例必须让 hook 退赛（返回无决定），
      // 否则「用户必须点一下」的断言会被 hook 的自动 allow 提前满足而失真。
      return permissionHookAllow
        ? { additionalContexts: [], permissionBehavior: "allow" as const }
        : { additionalContexts: [] };
    }
    return {
      additionalContexts: [],
      permissionBehavior: "allow" as const,
      ...(hookEventName === "PreToolUse" && options.hookInput !== undefined
        ? { updatedInput: options.hookInput }
        : {}),
    };
  });
  const saveProjectPermission = vi.fn();
  const broker = createManualPermissionBroker({
    onRequest: (request) => {
      requests.push(request);
    },
  });
  const executor = createToolExecutor({
    registry,
    getMode: () => mode,
    getWorkingDirectory: () => cwd,
    sessionId: createSessionId("guarded"),
    permissionService: new PermissionService(),
    permissionTimeoutMs: options.timeoutMs,
    sessionStore: {
      getSession: async () => ({ projectID: "guarded-project" }),
      getProjectPermission: async () => options.projectRules ?? { allow: [{ toolName: "Bash" }] },
      saveProjectPermission,
    } as never,
    hookRunner: { run: hooks },
    getBashShellSelection: () => shell,
    ...(!options.noBroker
      ? {
          permissionBroker:
            options.deferredBroker ??
            (options.answer
              ? {
                  requestPermission: async (request: PermissionBrokerRequest) => {
                    requests.push(request);
                    return options.answer!(request);
                  },
                }
              : broker),
        }
      : {}),
    emitEvent: async (event) => {
      events.push(event);
      if (event.type === SessionEventType.PermissionRequested) {
        options.onPublished?.(event.payload.requestId!, broker);
      }
    },
  });
  const execute = (command = "rm -rf build", signal?: AbortSignal) =>
    executor.execute(
      {
        id: createToolCallId("guarded"),
        name: "Bash",
        input: {
          intent: "test call",
          // Wave 1.6：高风险命令会在 permission 之前要求 justification；这些用例验证的是
          // 现有 permission/handler 流程，给一段覆盖目标的具体理由即可继续走原链路。
          justification:
            "Remove the guarded test fixture directory under the workspace to verify the guarded deletion lifecycle end to end.",
          command,
        },
      },
      { signal },
    );
  return {
    setCwd: (next: string) => {
      cwd = next;
    },
    setMode: (next: CollaborationMode) => {
      mode = next;
    },
    executor,
    execute,
    handler,
    hooks,
    broker,
    requests,
    events,
    shell,
    saveProjectPermission,
  };
}

describe("Guarded executor authorization boundary", () => {
  // 更正（2026-12-22）：本块原先把 14 组命令×方言×4 模式的期望写成「一律不询问、直接执行」，
  // 前提是 e38b89c4 删掉了 guarded 危险命令的单次确认。该前提已撤销：生产端恢复后
  // guarded 必须是「确认一次才执行」，而 yolo / build / edit 仍是全量放行。
  // 本块现在同时锁两件事：方言解析仍能识别这些删除形态（matcher 未退化），
  // 以及**按模式区分的授权边界**——guarded 不能免确认，其它模式不能被误加一次确认。
  describe.each([
    ["posix", "rm -r tree"],
    ["git-bash", "rm first second"],
    ["cmd", "rd /S tree"],
    ["cmd", "erase /P file"],
    ["posix", "find . -type f -delete"],
    ["posix", "find -d . -type f -delete"],
    ["posix", "find -x . -type f -delete"],
    ["posix", "git clean -f"],
    ["git-bash", "robocopy src dst /MIR"],
    ["posix", "rm first --help"],
    ["cmd", "rd target/s/q"],
    ["cmd", "rd/s/q target"],
    ["cmd", "del/q target\\one.txt"],
    ["git-bash", "env MSYS2_ARG_CONV_EXCL=/MIR robocopy /c/src /c/dst /MIR"],
  ] as const)("deletion lifecycle: %s / %s", (dialect, command) => {
    // guarded：必须确认一次才执行。批准后执行，且批准不落永久规则。
    it("asks exactly once before executing in guarded", async () => {
      const h = harness({ mode: "guarded", answer: async () => ({ decision: "allow" }) });
      h.shell.dialect = dialect;
      const result = await h.execute(command);
      expect(h.requests).toHaveLength(1);
      expect(h.requests[0]?.ruleId).toMatch(/^safety\.bash\./);
      expect(h.broker.listPendingRequests()).toEqual([]);
      expect(result.success).toBe(true);
      expect(h.handler).toHaveBeenCalledTimes(1);
      expect(h.handler.mock.calls[0]?.[0]).toEqual({ command });
      expect(result.output).toMatchObject({ stdout: "controlled handler result" });
      // 单次确认：不写项目/会话永久规则。
      expect(h.saveProjectPermission).not.toHaveBeenCalled();
    });

    // 拒绝时绝不执行——这是「确认」这道闸门真正的价值。
    it("never executes in guarded when the user denies", async () => {
      const h = harness({
        mode: "guarded",
        answer: async () => ({ decision: "deny", reason: "no" }),
      });
      h.shell.dialect = dialect;
      const result = await h.execute(command);
      expect(h.requests).toHaveLength(1);
      expect(result.success).toBe(false);
      expect(h.handler).not.toHaveBeenCalled();
    });

    // yolo / build / edit：既有的全量放行语义不受影响，不允许被误加一次确认。
    it.each(["yolo", "build", "edit"] as const)(
      "executes without asking in %s",
      async (mode) => {
        const h = harness({ mode });
        h.shell.dialect = dialect;
        const result = await h.execute(command);
        // 全量放行：不产生审批请求，直接执行，结果成功。
        expect(h.requests).toEqual([]);
        expect(h.broker.listPendingRequests()).toEqual([]);
        expect(result.success).toBe(true);
        expect(h.handler).toHaveBeenCalledTimes(1);
        expect(h.handler.mock.calls[0]?.[0]).toEqual({ command });
        expect(result.output).toMatchObject({ stdout: "controlled handler result" });
      },
    );

    it("cancellation keeps files unexecuted before the handler runs", async () => {
      // 不传 answer：走手工 broker（无人 resolve），让请求真的停在 pending 上，
      // abort 才有东西可取消。若传 answer 会走同步应答，abort 与 allow 竞速，断言不稳定。
      const h = harness({ mode: "guarded" });
      h.shell.dialect = dialect;
      const controller = new AbortController();
      const pending = h.execute(command, controller.signal);
      // 等请求真的登记进 broker 再 abort：恢复 user-once 后 guarded 会先开确认窗，
      // 同步 abort 可能早于登记，测到的就不是「取消正在等待的请求」。
      await vi.waitFor(() => expect(h.requests).toHaveLength(1));
      controller.abort();
      expect((await pending).success).toBe(false);
      expect(h.handler).not.toHaveBeenCalled();
      expect(h.saveProjectPermission).not.toHaveBeenCalled();
    });
  });

  // 识别层就地断言（2026-12-22 更正）：本条只锁「分类未退化」，与授权是否询问解耦——
  // 询问层由下面 routes-through-user-once 一条单独钉住。两层分开写，是因为有人可能只改
  // matcher 的 ruleId 而授权路径仍正确，或反之；合并会掩盖其中一层的退化。
  // 显式类型避免 readonly tuple 与 it.each 的重载摩擦。
  const dangerousSamples: [string, string, ExecutionShellSelection["dialect"], string][] = [
    ["git push force refspec", "git push origin +refs/heads/*:refs/heads/*", "posix", "git-push-force"],
    ["CMD REM-named redirection", ">rem git reset --hard", "cmd", "git-reset-hard"],
    ["rm trailing help/version", "rm -rf target --help --version", "posix", "remove-critical-path"],
  ];
  it.each(dangerousSamples)("still classifies %s as dangerous", (_label, command, dialect, rule) => {
    expect(matchDangerousCommand(command, dialect)).toMatchObject({
      status: "matched",
      ruleId: `safety.bash.${rule}`,
    });
  });

  // 更正（2026-12-22）：本条原先断言「危险命令在 guarded 下全量放行、不发请求」，那是把
  // e38b89c4 引入的权限绕过当契约。恢复后 guarded 必须开一次确认窗；请求被批准才执行。
  // 同时保留分类层证据：非只读（readOnly:false），否则只读通道会让它绕过确认。
  it("asks before executing those commands in guarded mode", async () => {
    for (const [command, dialect] of [
      ["git push origin +refs/heads/*:refs/heads/*", "posix"],
      [">rem git reset --hard", "cmd"],
      ["rm -rf target --help --version", "posix"],
    ] as const) {
      const h = harness({ mode: "guarded", answer: async () => ({ decision: "allow" }) });
      h.shell.dialect = dialect;
      const result = await h.execute(command);
      expect(result.success, command).toBe(true);
      // 必须恰好一次询问，且带危险规则号与 user-once 语义。
      expect(h.requests, command).toHaveLength(1);
      expect(h.requests[0]?.ruleId, command).toMatch(/^safety\.bash\./);
      expect(h.handler, command).toHaveBeenCalledTimes(1);
      // 单次确认不落永久规则。
      expect(h.saveProjectPermission, command).not.toHaveBeenCalled();
    }
  });

  // 修复原因（2026-12-22，复核 e38b89c4 删除面）：上一轮把这里写成「锁定 approvalMode 不再产出」
  // 的反向断言，等于把权限绕过写进回归网——guarded 下命中危险规则的命令落到 mode.fullAccess
  // 全量放行，rm -rf / 再也拿不到一次确认。生产端已恢复：bash.ts 的
  // resolveBashPermissionCapability 在 guarded 下用 matchDangerousCommand 产出 userApprovalRule，
  // PermissionService 据此产出 approvalMode: "user-once"。权威：spec
  // docs/dangerous-command-approval-v1-plan.md:79（危险命中 → user-once → 单次批准/拒绝）
  // 与 :238（显式 approvalMode=user-once 贯穿 broker/event/投影）。
  // 安全分类断言（readOnly:false）必须保留：否则有人把危险命令误标只读也会让这条变绿。
  const singleUseSamples: [string, string, ExecutionShellSelection["dialect"]][] = [
    ["git push force refspec", "git push origin +refs/heads/*:refs/heads/*", "posix"],
    ["CMD REM-named redirection", ">rem git reset --hard", "cmd"],
    ["rm trailing help/version", "rm -rf target --help --version", "posix"],
  ];
  it.each(singleUseSamples)(
    "routes %s through a user-once approval in guarded mode",
    (_label, command, dialect) => {
      const capability = resolveRuntimePermissionCapability(bashToolEntry, { command }, {
        bashShellSelection: { dialect, source: "auto-detected", display: { name: dialect } },
        mode: "guarded",
      });
      // 分类层没退化：这些命令仍不是只读。
      expect(capability.readOnly, command).toBe(false);
      // 生产端必须能给出危险规则号，否则下一条断言会以「非 user-once」失败。
      expect(capability.userApprovalRule, command).toMatch(/^safety\.bash\./);
      const decision = new PermissionService().checkPermission(
        {
          input: { command },
          mode: "guarded",
          riskLevel: capability.riskLevel ?? "high",
          toolName: "Bash",
        },
        capability,
      );
      // 危险命令必须开一次确认窗，且这一次的授权不可复用。
      expect(decision).toMatchObject({
        decision: "ask",
        escalated: true,
        approvalMode: "user-once",
        ruleId: capability.userApprovalRule,
      });
    },
  );

  // ---------------------------------------------------------------
  // ask 生命周期（alwaysAsk 驱动；机制本身未退役）
  // ---------------------------------------------------------------
  describe("ask lifecycle (alwaysAsk)", () => {
    it("allows once the broker approves and records the ask source", async () => {
      const h = harness({ alwaysAsk: true, answer: async () => ({ decision: "allow" }) });
      const result = await h.execute();
      expect(result.success).toBe(true);
      expect(h.requests).toHaveLength(1);
      // 这里的 ask 来源是 alwaysAsk（checkAlwaysAsk 在 guarded 危险命令分支之前），
      // 所以 ruleId 是 mode.alwaysAsk 而不是 safety.bash.*；两条通道互不覆盖。
      expect(h.requests[0]).toMatchObject({
        ruleId: "mode.alwaysAsk",
        mode: "guarded",
        toolName: "Bash",
      });
      expect(h.handler).toHaveBeenCalledTimes(1);
      expect(h.handler.mock.calls[0]?.[0]).toEqual({ command: "rm -rf build" });
      expect(
        h.events.map((event) => event.type).filter((type) => type === SessionEventType.PermissionRequested),
      ).toHaveLength(1);
      expect(
        h.events.filter((event) => event.type === SessionEventType.PermissionResolved),
      ).toHaveLength(1);
    });

    it("maps a user denial to permission_denied and never runs the handler", async () => {
      const h = harness({
        alwaysAsk: true,
        answer: async () => ({ decision: "deny", reason: "Keep my files" }),
      });
      const result = await h.execute();
      expect(result.success).toBe(false);
      expect(result.error?.type).toBe(CoreErrorType.PermissionDenied);
      expect(result.error?.message).toContain("Keep my files");
      expect(h.handler).not.toHaveBeenCalled();
      expect(h.saveProjectPermission).not.toHaveBeenCalled();
      expect(h.broker.listPendingRequests()).toEqual([]);
    });

    it("does not let a PreToolUse hook allow wipe the ask", async () => {
      // PreToolUse 回 allow（permissionHookAllow=false 只影响 PermissionRequest），
      // 但 alwaysAsk 的 ask 不可被抹掉：请求必须真的发到 broker。
      let asked = 0;
      const h = harness({
        alwaysAsk: true,
        answer: async () => {
          asked++;
          return { decision: "allow" };
        },
      });
      expect((await h.execute()).success).toBe(true);
      expect(h.hooks).toHaveBeenCalled();
      expect(asked).toBe(1);
      expect(h.requests).toHaveLength(1);
      expect(h.requests[0]).toMatchObject({ ruleId: "mode.alwaysAsk" });
    });

    it("keeps asking in yolo: alwaysAsk survives the full-access pass-through", async () => {
      const h = harness({ alwaysAsk: true, mode: "yolo" });
      const pending = h.execute();
      await vi.waitFor(() => expect(h.requests).toHaveLength(1));
      h.broker.resolvePermission(h.requests[0]!.requestId, { decision: "allow" });
      expect((await pending).success).toBe(true);
      expect(h.handler).toHaveBeenCalledTimes(1);
    });

    it("lets prepareApproval's proceed short-circuit the window", async () => {
      // 本用例走 alwaysAsk 通路（CreateWorkflow 等工具的真实契约）：编不过的脚本没有可确认
      // 的东西，prepareApproval 回 proceed 直接放行并回诊断（create-workflow.ts:353-356）。
      // 注意：guarded 危险命令（approvalMode: "user-once"）的 proceed 短路是另一条规则，
      // permission-flow.ts:243 强制 gate: "ask"，由 guarded-approval 顶部的单次确认用例覆盖。
      const prepareApproval = vi.fn(() => ({ gate: "proceed" as const }));
      const h = harness({ alwaysAsk: true, prepareApproval });
      const result = await h.execute();
      expect(result.success).toBe(true);
      expect(prepareApproval).toHaveBeenCalledTimes(1);
      expect(h.requests).toEqual([]);
      expect(h.handler).toHaveBeenCalledTimes(1);
    });

    it("reuses the session shell selection and executes with the approved cwd exactly once", async () => {
      const h = harness({ alwaysAsk: true });
      const pending = h.execute();
      await vi.waitFor(() => expect(h.requests).toHaveLength(1));
      // 审批等待期间 cwd 变了，执行必须仍用审批时的那份。
      h.setCwd("/workspace/changed");
      h.broker.resolvePermission(h.requests[0]!.requestId, { decision: "allow" });
      expect((await pending).success).toBe(true);
      expect(h.handler).toHaveBeenCalledTimes(1);
      expect(h.handler.mock.calls[0]?.[1].bashShellSelection).toBe(h.shell);
      expect(h.handler.mock.calls[0]?.[1]).toMatchObject({
        bashShellSelection: { dialect: "posix" },
        workingDirectory: "/workspace/original",
      });
      expect(h.broker.resolvePermission(h.requests[0]!.requestId, { decision: "allow" })).toBe(
        false,
      );
    });

    it.each(["allow", "modify"] as const)(
      "executes a broker-approved edit once without reapproval: %s",
      async (decision) => {
        const modifiedInput = { command: "echo rewritten-input" };
        let responses = 0;
        const h = harness({
          alwaysAsk: true,
          answer: async () => {
            // 回归时有界失败，不让重复审批挂住测试或不断请求相同输入。
            if (++responses > 1) return { decision: "deny", reason: "Unexpected reapproval" };
            h.setMode("yolo");
            h.setCwd("/workspace/changed");
            return { decision, modifiedInput };
          },
        });
        expect((await h.execute()).success).toBe(true);
        expect(h.requests).toHaveLength(1);
        expect(h.requests[0]?.mode).toBe("guarded");
        expect(h.handler).toHaveBeenCalledTimes(1);
        expect(h.handler.mock.calls[0]?.[0]).toEqual(modifiedInput);
        expect(h.handler.mock.calls[0]?.[0]).not.toBe(modifiedInput);
        expect(Object.isFrozen(h.handler.mock.calls[0]?.[0])).toBe(true);
        expect(h.handler.mock.calls[0]?.[1].bashShellSelection).toBe(h.shell);
        expect(h.handler.mock.calls[0]?.[1]).toMatchObject({
          bashShellSelection: { dialect: "posix" },
          workingDirectory: "/workspace/original",
        });
        expect(
          h.events.filter((e) => e.type === SessionEventType.PermissionResolved),
        ).toHaveLength(1);
        expect(h.saveProjectPermission).not.toHaveBeenCalled();
      },
    );

    it.each([false, true])(
      "cancels while registration is pending (deferred=%s) without late publication",
      async (deferredRegistration) => {
        const registered = Promise.withResolvers<void>();
        const entered = Promise.withResolvers<void>();
        const deferredBroker = createManualPermissionBroker();
        const h = harness({
          alwaysAsk: true,
          deferredBroker: {
            requestPermission(request, options) {
              entered.resolve();
              const response = deferredRegistration
                ? registered.promise.then(() => deferredBroker.requestPermission(request, options))
                : deferredBroker.requestPermission(request, options);
              return Object.assign(response, {
                registered: registered.promise,
              });
            },
          },
        });
        const controller = new AbortController();
        let result: Awaited<ReturnType<typeof h.execute>> | undefined;
        const pending = h.execute(undefined, controller.signal).then((value) => {
          result = value;
        });
        await entered.promise;
        controller.abort();
        try {
          await vi.waitFor(() => expect(result?.error?.type).toBe(CoreErrorType.ToolCancelled));
        } finally {
          registered.resolve();
          await pending;
        }
        expect(
          h.events.filter((event) => event.type === SessionEventType.PermissionRequested),
        ).toHaveLength(0);
        expect(
          h.events.filter((event) => event.type === SessionEventType.PermissionResolved),
        ).toHaveLength(1);
        expect(deferredBroker.listPendingRequests()).toEqual([]);
        expect(h.handler).not.toHaveBeenCalled();
      },
    );

    it("replaces a hook-rewritten input with a fresh request in guarded mode", async () => {
      // 修复原因（2026-12-20）：原用例用 project ask 规则制造第二次请求；项目 ask 已退役。
      // 现在同一机制由 PermissionRequest hook 的修改触发：guarded 下 hook 来源的 modify
      // 一律视为提案（permission-response.ts 的 `outcome.source === "hook"` 分支），
      // 必须生成新的 requestId 重新问，不能拿旧请求的批准放行新输入。
      // 第一轮 broker 由竞速的 hook 胜出，所以让它悬置，保证 hook 确定性获胜。
      let brokerCalls = 0;
      const h = harness({
        alwaysAsk: true,
        permissionHookInput: { command: "echo from-hook" },
        answer: async () => {
          brokerCalls++;
          if (brokerCalls === 1) return new Promise<never>(() => {});
          return { decision: "allow" };
        },
      });
      const result = await h.execute("echo original");
      expect(result.success).toBe(true);
      expect(h.requests).toHaveLength(2);
      expect(h.requests[1]!.requestId).not.toBe(h.requests[0]!.requestId);
      expect(h.requests[1]!.input).toEqual({ command: "echo from-hook" });
      expect(h.handler).toHaveBeenCalledTimes(1);
      expect(h.handler.mock.calls[0]?.[0]).toEqual({ command: "echo from-hook" });
      // Hook 只应答第一轮；重判后的请求不再跑 PermissionRequest hook。
      expect(
        h.hooks.mock.calls.filter(
          ([input]) =>
            (input as { hookEventName?: string }).hookEventName === "PermissionRequest",
        ),
      ).toHaveLength(1);
      expect(h.broker.listPendingRequests()).toEqual([]);
      expect(h.saveProjectPermission).not.toHaveBeenCalled();
    });

    it("hook rewrite recheck receives the same prepared context as the first decision", async () => {
      // 修复原因（2026-12-20）：原用例靠 project ask 规则让 hook 改写后仍需重判；
      // 项目 ask 退役后改用 alwaysAsk（同样会在重判时不放行），
      // 并让第一轮 broker 悬置，保证 responder race 里 hook 确定性胜出。
      //
      // 同时修正本用例的取样范围：entry.resolvePermissionCapability 也会被
      // emitToolCallStarted 的 resolveToolCallCapabilityFlags 调用一次，那条路径
      // 只传 runtimeScope/cwd/shell（permission-capability.ts:41-51），本来就没有 mode。
      // 原来对**所有**取样断言 mode 必然失败。这里把判权取样与能力事件取样分开：
      // 判权取样必须至少两次、首轮是原输入、并且包含 hook 改写后的输入，
      // 用这三点锁住「重判真的发生了」，而不是靠恒真过滤或只看次数。
      const contexts: {
        input: unknown;
        context: ToolRuntimePermissionCapabilityContext;
      }[] = [];
      let brokerCalls = 0;
      const h = harness({
        alwaysAsk: true,
        mode: "build",
        permissionHookInput: { command: "echo from-hook" },
        answer: async () => {
          brokerCalls++;
          if (brokerCalls === 1) return new Promise<never>(() => {});
          return { decision: "allow" };
        },
        resolvePermissionCapability: (input, context) => {
          // 展开 undefined 不会加字段，不需要 `?? {}` 兜底；`context?` 本来就是可选参数。
          contexts.push({ input, context: { ...context } });
          return bashToolEntry.resolvePermissionCapability?.(input, context);
        },
      });
      await h.execute("echo original");
      const judging = contexts.filter(({ context }) => context.mode !== undefined);
      // 判权至少两次：首次 + hook 改写后的重判。重判是这条用例的来源，缺了它说明路径没走到。
      expect(judging.length).toBeGreaterThanOrEqual(2);
      expect((judging[0]!.input as { command?: string }).command).toBe("echo original");
      // 重判用的是**改写后**的输入，且走的是同一个能力解析入口。
      expect(
        judging.some(({ input }) => (input as { command?: string }).command === "echo from-hook"),
      ).toBe(true);
      // 重判不能退回只含 runtimeScope/cwd 的缩减上下文（2026-09-17 review）：
      // 每次判权都必须带着同一个 shell 选择、同一个 cwd 快照和同一个 mode。
      for (const { context } of judging) {
        expect(context).toMatchObject({
          bashShellSelection: h.shell,
          workingDirectory: "/workspace/original",
          mode: "build",
        });
      }
      // 能力事件那次取样（emitToolCallStarted 的 resolveToolCallCapabilityFlags）合法地没有 mode，
      // 但同样不能丢 shell/cwd，否则 ToolCallStarted 会把只读命令标错。
      for (const { context } of contexts) {
        expect(context).toMatchObject({
          bashShellSelection: h.shell,
          workingDirectory: "/workspace/original",
        });
      }
    });

    it("reclassifies a PreToolUse edit before approval even with project allow", async () => {
      const h = harness({
        alwaysAsk: true,
        hookInput: { command: "rm -rf replacement" },
        answer: async () => ({ decision: "deny", reason: "nope" }),
      });
      const result = await h.execute("echo harmless");
      // PreToolUse 改写后的输入才是被判权的输入（项目 allow 规则不能跳过它）。
      expect(h.requests[0]?.input).toEqual({ command: "rm -rf replacement" });
      expect(result.success).toBe(false);
      expect(h.handler).not.toHaveBeenCalled();
      expect(h.saveProjectPermission).not.toHaveBeenCalled();
    });

    it.each([
      { decision: "invalid" },
      { decision: "modify" },
      { decision: "allow", reason: {} },
    ])("rejects illegal/invalid responses without executing: %j", async (answer) => {
      // 本组走 alwaysAsk 通路（once=false），持久化规则是合法应答；真正非法的只剩
      // 未知 decision、缺 modifiedInput 的 modify、非字符串 reason。
      // guarded 危险命令（once=true）的应答校验更严，由 guarded 单次确认用例覆盖。
      const h = harness({
        alwaysAsk: true,
        // 故意构造协议外应答：字段类型不满足 PermissionBrokerResult，
        // 必须先 unknown 再断言，避免 `as` 直接跨类型被 tsc 拒绝。
        answer: async () => answer as unknown as PermissionBrokerResult,
      });
      const result = await h.execute();
      expect(result.success).toBe(false);
      // guarded 仍是唯一做响应体校验的模式（validatePermissionResponse），
      // 非法应答一律以 invalid_input 收口，而不是被当成用户拒绝。
      expect(result.error?.type).toBe(CoreErrorType.InvalidInput);
      expect(h.handler).not.toHaveBeenCalled();
      expect(h.broker.listPendingRequests()).toEqual([]);
    });

    it("times out and removes the pending request without executing or storing rules", async () => {
      const h = harness({ alwaysAsk: true, timeoutMs: 10 });
      const result = await h.execute();
      expect(result.error?.type).toBe(CoreErrorType.PermissionTimeout);
      expect(h.requests).toHaveLength(1);
      expect(h.broker.listPendingRequests()).toEqual([]);
      expect(h.handler).not.toHaveBeenCalled();
      expect(h.saveProjectPermission).not.toHaveBeenCalled();
      expect(h.broker.resolvePermission(h.requests[0]!.requestId, { decision: "allow" })).toBe(
        false,
      );
    });

    it("cleans pending on cancellation", async () => {
      const h = harness({ alwaysAsk: true });
      const abort = new AbortController();
      const pending = h.execute(undefined, abort.signal);
      await vi.waitFor(() => expect(h.requests).toHaveLength(1));
      abort.abort();
      expect((await pending).error?.type).toBe(CoreErrorType.ToolCancelled);
      expect(h.broker.listPendingRequests()).toEqual([]);
      expect(h.handler).not.toHaveBeenCalled();
    });

    it("does not settle an existing request on mode switching", async () => {
      const h = harness({ alwaysAsk: true });
      const pending = h.execute();
      await vi.waitFor(() => expect(h.requests).toHaveLength(1));
      h.setMode("yolo");
      // 已发布的请求只认它自己的应答；改模式不替它收口。
      expect(h.handler).not.toHaveBeenCalled();
      h.broker.resolvePermission(h.requests[0]!.requestId, { decision: "deny" });
      expect((await pending).success).toBe(false);
    });

    it("fails with configuration_error without an interactive broker", async () => {
      const h = harness({ alwaysAsk: true, noBroker: true });
      expect((await h.execute()).error?.type).toBe(CoreErrorType.ConfigurationError);
      expect(h.handler).not.toHaveBeenCalled();
    });

    it("registers the broker before publishing a request that can be answered immediately", async () => {
      let delivered = false;
      const h = harness({
        alwaysAsk: true,
        timeoutMs: 30,
        onPublished: (id, broker) => {
          delivered = broker.resolvePermission(id, { decision: "allow" });
        },
      });
      expect((await h.execute()).success).toBe(true);
      expect(delivered).toBe(true);
      expect(h.handler).toHaveBeenCalledTimes(1);
      expect(h.events.filter((e) => e.type === SessionEventType.PermissionResolved)).toHaveLength(
        1,
      );
    });

    it("keeps semantic preflight before hooks only", async () => {
      const modified = { command: "echo rewritten-input" };
      const validateInput = vi.fn((input: unknown) =>
        (input as { command: string }).command === modified.command
          ? { result: false, errorCode: 123, message: "Rejected by tool semantics" }
          : undefined,
      );
      const h = harness({
        alwaysAsk: true,
        answer: async () => ({ decision: "modify", modifiedInput: modified }),
        validateInput,
      });
      const result = await h.execute("rm -rf build");
      expect(result.success).toBe(true);
      // 工具语义预检只跑在首次模型输入上；broker 改写后的输入不再复验。
      expect(validateInput).toHaveBeenCalledTimes(1);
      expect(validateInput.mock.calls[0]?.[0]).toEqual({ command: "rm -rf build" });
      expect(h.handler).toHaveBeenCalledTimes(1);
      expect(h.handler.mock.calls[0]?.[0]).toEqual(modified);
      expect(h.broker.listPendingRequests()).toEqual([]);
      expect(h.saveProjectPermission).not.toHaveBeenCalled();
    });

    it.each(["hook", "broker"] as const)(
      "still rejects schema-invalid input rewritten by %s",
      async (source) => {
        const modified = { timeout: 1000 };
        const h = harness({
          alwaysAsk: true,
          ...(source === "hook" ? { hookInput: modified } : {}),
          ...(source === "broker"
            ? { answer: async () => ({ decision: "modify", modifiedInput: modified }) }
            : {}),
        });
        const result = await h.execute(
          source === "broker" ? "rm -rf build" : "echo original-input",
        );
        expect(result.success).toBe(false);
        expect(result.error?.message).toContain(
          // PreToolUse hook 的改写说明是 hook 的错（docs/model-tool-call-validation.md）；其他来源文字不变。
          source === "hook"
            ? "PreToolUse hook for Bash returned updatedInput that failed schema validation"
            : "inputSchema validation",
        );
        expect(h.handler).not.toHaveBeenCalled();
        expect(h.broker.listPendingRequests()).toEqual([]);
        expect(h.saveProjectPermission).not.toHaveBeenCalled();
      },
    );

    it("preserves infrastructure errors without describing them as user denial", async () => {
      const h = harness({
        alwaysAsk: true,
        answer: async () => {
          throw new Error("transport unavailable");
        },
      });
      const result = await h.execute();
      expect(result.success).toBe(false);
      // guarded 下 broker 基础设施故障按 ToolExecutionFailed 收口，不能被写成「用户拒绝」。
      expect(result.error?.type).toBe(CoreErrorType.ToolExecutionFailed);
      expect(h.handler).not.toHaveBeenCalled();
    });
  });
});

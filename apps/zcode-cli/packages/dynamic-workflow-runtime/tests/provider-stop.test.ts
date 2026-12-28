/**
 * 确定性模型侧错误让整个 run 停下（apps/zcode-cli/packages/dynamic-workflow/docs/execution-engine.md「Terminal states」）：driver 经
 * `stopRun(ProviderStop)` 报上来，引擎不结算节点，脚本永远看不到它（`agent()` 不 reject 成模型
 * 失败），在飞的兄弟 ask 一律 abort，结算 stopped(provider) 且 failure 落 journal（可 resume）。
 */

import { describe, expect, it } from "vitest";
import { WorkflowError } from "@zcode/dynamic-workflow";
import { runScript } from "./helpers.js";

const PROVIDER_STOP = new WorkflowError("ProviderStop", "Sign-in to BigModel expired.", {
  providerStop: {
    kind: "auth",
    reason: "auth_failed",
    providerId: "account:bigmodel-coding-plan",
    modelId: "GLM-5.3",
    providerCode: "1006",
    subagent: "ask#1@1",
    rawMessage: "[1006] token expired",
  },
});

describe("provider stop 过界", () => {
  it("脚本的 try/catch 拦不到它：run 以 stopped(provider) 停下，兄弟 ask 被 abort", async () => {
    const script = [
      'const a = agent("a", "You do things.");',
      'const b = agent("b", "You do things.");',
      "try {",
      '  await Promise.all([a.ask("go"), b.ask("go")]);',
      "} catch (e) {",
      '  return "caught";',
      "}",
      'return "done";',
    ].join("\n");

    const { settlement, journal, driver } = await runScript(script, {
      asks: {
        "ask#1": () => ({ type: "stop-run", error: PROVIDER_STOP }),
        // 兄弟 ask 永不应答：只有 run 级 abort 能把它收掉。
        "ask#2": () => [],
      },
    });

    expect(settlement).toEqual({ status: "stopped", reason: "provider", error: PROVIDER_STOP });
    const run = journal.getRun("run");
    expect(run?.status).toBe("stopped");
    expect(run?.stopReason).toBe("provider");
    expect(run?.failure).toEqual(PROVIDER_STOP.toJSON());
    // 停在准入时的 running 记录（resume 可据此重跑），且在飞 ask 必须被 driver 侧取消。
    // 修复原因（2026-12-22，run 50966396177 现场判定）：原先断言 cancels 恒等于
    // ["ask#1","ask#2"]，间歇性失败。取证断言在 e2e.test.ts 同模式用例上给出的现场是
    // `cancels=[] startAsks=["ask#1"]`——ask#2 从未派发。实现据此判定正确：
    //   - abortInFlight（scheduler.ts:345）只在 node.dispatched 时调 cancelAsk；
    //   - dispatch:438 在置 dispatched 之前复查 isRunSettled() || node.settled，
    //     被 abort 的节点不会迟到启动。
    // 是否派发取决于 stop-run 与 ensureSession 的竞速，是合法两态；把它钉成「必须取消」
    // 等于要求慢 turn 一定已建好会话，不是本用例的契约。
    //
    // 真正的不变量：派发过就必须有对应 cancelAsk；没派发就不许凭空出现 cancelAsk。
    // 无论哪种，两个 ask 的 node-settled(cancelled) 都必须落在 run-settled 之前。
    const startedSites = new Set(driver.startAsks.map((s) => s.instance.siteId));
    const cancelSites = new Set(driver.cancels.map((c) => c.siteId));
    for (const siteId of ["ask#1", "ask#2"]) {
      // 派发过就必须取消；没派发就不许凭空出现取消。
      const started = startedSites.has(siteId);
      expect(
        cancelSites.has(siteId),
        `${siteId} started=${started} 期望取消=${started}；` +
          `cancels=${JSON.stringify([...cancelSites])} ` +
          `startAsks=${JSON.stringify([...startedSites])}`,
      ).toBe(started);
    }
    expect(journal.getNode("run", "ask#1", 1)?.status).toBe("running");
    // 修复原因（2026-12-28，Verify run 52251445427）：与上面的 cancels 断言同源的合法两态。
    // stop-run 让 run 结算时，ask#2 可能还没走到 admitLive（没有节点记录），也可能已准入停在
    // running。只有确实存在记录或已派发时才要求停在 running，不能把「尚未准入」判成失败。
    const ask2 = journal.getNode("run", "ask#2", 1);
    if (ask2 !== undefined || startedSites.has("ask#2")) {
      expect(ask2?.status).toBe("running");
    }
    const settled = driver.eventsOfType("run-settled");
    expect(settled).toEqual([
      {
        type: "run-settled",
        status: "stopped",
        stopReason: "provider",
        error: PROVIDER_STOP.toJSON(),
      },
    ]);
  });
});

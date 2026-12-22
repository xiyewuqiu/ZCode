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
    // 两个在飞 ask 都被 driver 侧取消，节点停在准入时的 running 记录（resume 可据此重跑）。
    // 修复原因（2026-12-22，run 50950561633）：本行报
    // `expected [ 'ask#1' ] to deeply equal [ 'ask#1', 'ask#2' ]`——cancels 里缺 ask#2。
    // 同包 e2e.test.ts:426 是同一模式的间歇失败，两个 run 交替红不同用例。
    // 待定性的两种可能对应不同修法：
    //   (i) ask#2 从未 startAsk → 实现正确：abortInFlight 的 `if (node.dispatched)`
    //       （scheduler.ts:345）本就不该对没有 turn 的节点 cancelAsk，而 dispatch:438 的
    //       `node.settled` 守卫保证它不会在被 abort 后再迟到启动；
    //   (ii) ask#2 已 startAsk 却漏了 cancelAsk → 实现缺陷。
    // 先附加实际派发/取消/结算序列，让下一次 CI 直接给出判定依据；断言值不改。
    expect(
      driver.cancels.map((c) => c.siteId).sort(),
      `cancels=${JSON.stringify(driver.cancels.map((c) => c.siteId))} ` +
        `startAsks=${JSON.stringify(driver.startAsks.map((s) => s.instance.siteId))} ` +
        `nodeSettled=${JSON.stringify(
          driver.eventsOfType("node-settled").map((e) => ({
            site: e.instance.siteId,
            outcome: e.outcome,
          })),
        )}`,
    ).toEqual(["ask#1", "ask#2"]);
    expect(journal.getNode("run", "ask#1", 1)?.status).toBe("running");
    expect(journal.getNode("run", "ask#2", 1)?.status).toBe("running");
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

import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  TID_V4_COMPOSER_INPUT, TID_V4_COMPOSER_SEND, TID_V4_SESSION_PANE, TID_V4_STOP, testId,
} from "@zcode/shared/test-ids";
import { countUpstreamRequests, waitForUpstreamRequest } from "#e2e/helpers/conversation-session-network";
import { clearAppData, DEFAULT_WORKSPACE } from "#e2e/helpers/desktop-app";
import { resolveE2ERuntimePath } from "#e2e/helpers/e2e-runtime-paths";
import { ensureProjectExpanded } from "#e2e/helpers/project-sidebar";
import { openSubagentHostWindow } from "#e2e/helpers/subagent-host-window";
import {
  getV4ConfigProjection, getV4PaneSnapshot, prepareV4ConversationE2E, selectV4TaskById,
  sendV4Prompt, switchV4Mode, V4_MAIN_PANE_ID, waitForV4AssistantMessageContaining,
  waitForV4ConversationState,
} from "#e2e/helpers/v4-conversation";

// 单独复用 BGV01 EXPLICIT 回放。屏障只控制原 Bash 的完成时间，不注入权限或后台状态。
const root = resolveE2ERuntimePath("background-bash-output", "中文 空格");
const barriers = [1, 2, 3].map((phase) => join(root, `EXPLICIT.${phase}.release`));
const pane = `[data-testid="${testId(TID_V4_SESSION_PANE, V4_MAIN_PANE_ID)}"]`;
const notice = `${pane} [data-testid="session-access"]`;
const take = `${notice} [data-testid="session-takeover"]`;
const running = `${notice} [data-testid="session-background-running"]`;

async function assertObserver(sessionId: string) {
  expect((await getV4PaneSnapshot()).sessionId).toBe(sessionId);
  expect(await $(notice).getAttribute("role")).toBe("status");
  expect(await $(notice).getText()).not.toMatch(/writeOwner|ownerBusy|leaseId|sessionResident|Runtime|Host/u);
  for (const id of [TID_V4_COMPOSER_INPUT, TID_V4_COMPOSER_SEND, TID_V4_STOP]) {
    expect(await $(`${pane} [data-testid="${id}"]`).isExisting()).toBe(false);
  }
  await $(take).waitForClickable({ timeout: 15_000 });
}

describe("SRA01/02 × BGV01 跨窗状态提示（pending）", () => {
  it("父轮空闲时仍显示真实后台工作，接管被拒后跟随原流收尾但不升权", async function () {
    this.timeout(180_000);
    await prepareV4ConversationE2E();
    const original = await browser.getWindowHandle();
    await mkdir(root, { recursive: true });
    for (const file of barriers) await rm(file, { force: true });
    await copyFile(
      new URL("../../../../fixtures/fs/conversation-session/background-bash-output/writer.cjs", import.meta.url),
      join(root, "writer.cjs"),
    );
    let observer: Awaited<ReturnType<typeof openSubagentHostWindow>> | undefined;
    try {
      await switchV4Mode("yolo");
      await browser.waitUntil(async () => (await getV4ConfigProjection()).mode === "yolo", { timeout: 15_000 });
      await sendV4Prompt("E2E_BGV_EXPLICIT: Run the exact background Bash fixture.");
      await waitForV4AssistantMessageContaining("E2E_BGV_EXPLICIT_DONE", 60_000);
      const { sessionId } = await getV4PaneSnapshot();
      if (!sessionId || sessionId === "draft") throw new Error("原窗口没有进入真实会话");
      await waitForV4ConversationState(
        (state) => state.sessionId === sessionId && state.state === "idle", "父轮尚未结束",
      );
      observer = await openSubagentHostWindow();
      await prepareV4ConversationE2E({ skipProvider: true });
      expect(await browser.getWindowHandle()).toBe(observer.handle);
      await ensureProjectExpanded(DEFAULT_WORKSPACE);
      await selectV4TaskById(sessionId, 30_000);
      await $(`${notice}[data-state="readonly"]`).waitForDisplayed({ timeout: 30_000 });
      await $(running).waitForDisplayed({ timeout: 15_000 });
      expect(await $(notice).getText()).toContain("This window is read-only");
      expect(await $(running).getText()).toBe("Background work is still running.");
      await assertObserver(sessionId);
      await $(take).click();
      await $(`${notice}[data-state="failed"]`).waitForDisplayed({ timeout: 15_000 });
      expect(await $(notice).getText()).toContain("This session is still read-only");
      expect(await $(running).isDisplayed()).toBe(true);
      await assertObserver(sessionId);

      for (const file of barriers) await writeFile(file, "go");
      const notification = { lastUserMessageIncludes: [
        "<task-notification>", "<tool-use-id>toolu_bgv_EXPLICIT</tool-use-id>", "<status>completed</status>",
      ] };
      await waitForUpstreamRequest(notification, "后台工作未发出完成通知");
      await $(running).waitForExist({ reverse: true, timeout: 30_000 });
      await assertObserver(sessionId);
      expect(await $(notice).getText()).not.toContain("Background work is still running");
      expect(await countUpstreamRequests(notification)).toBe(1);
      expect(await countUpstreamRequests({ lastUserMessageIncludes: ["E2E_BGV_EXPLICIT:"] })).toBe(1);
    } finally {
      for (const file of barriers) await writeFile(file, "go");
      if (observer) {
        await browser.electron.execute((electron, id) => electron.BrowserWindow.fromId(id)?.destroy(), observer.windowId);
      }
      await browser.switchToWindow(original);
    }
  });

  after(async () => { await clearAppData(); });
});

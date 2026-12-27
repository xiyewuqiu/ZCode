import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PromptEnhanceResultMetadata } from "@zcode/shared";
import { TID_V4_COMPOSER_INPUT } from "@zcode/shared/test-ids";
import { setInputValueByTestIdDom } from "#e2e/helpers/desktop-app";
import { prepareV4ConversationE2E } from "#e2e/helpers/v4-conversation";

/**
 * CTP03：提示词增强长文本流式性能与"单次透明改写"回归（M6）。
 *
 * 门禁（docs/specs/code-index-v3.md §4 M6）：
 * - 20k 字 / 3000 delta：`maxLongTask < 200ms`、`maxFrameGap < 100ms`；
 * - 流式期间编辑器文本逐字不变（旧实现每个 delta 都重建 Lexical 文档）；
 * - 取消逐字恢复原稿，且 mention 节点存活。
 *
 * 数据源：`window.__zcodePromptEnhanceE2E.installSyntheticService` 装一个合成增强器
 * （VITE_ZCODE_E2E_STORE_BRIDGE=1 才暴露）。用它而不是真实模型，是因为这里要固定
 * "字符总量 + delta 数量 + 到达节奏"，真实模型无法复现。
 */

interface EnhanceStreamProbe {
  dispose: () => {
    longTasksMs: number[];
    frameGapsMs: number[];
    editorTextSamples: string[];
    visibleWindows: string[];
    maxPreviewChars: number;
    maxLongTaskMs: number;
    maxFrameGapMs: number;
  };
}

declare global {
  interface Window {
    __zcodePromptEnhanceStreamProbe?: EnhanceStreamProbe;
    __zcodePromptEnhanceCommitProbe?: {
      textChanges: number;
      restore: () => void;
    };
    /** 由 `usePromptEnhance` 在 E2E 门禁下注册（packages/ui/src/v4/composer/usePromptEnhance.ts）。 */
    __zcodePromptEnhanceE2E?: {
      installSyntheticService: (plan: {
        totalChars: number;
        deltaCount: number;
        tickIntervalMs?: number;
        deltasPerTick?: number;
        metadata?: PromptEnhanceResultMetadata;
      }) => boolean;
    };
  }
}

const LONG_STREAM_CHARS = 20_000;
const LONG_STREAM_DELTAS = 3_000;
const PREVIEW_WINDOW_CHARS = 2_400;
/** 带 plugin mention 的长草稿；取消恢复必须验证 20k 正文和 chip 都没有被破坏。 */
const DRAFT_WITH_MENTION_PREFIX =
  "[@zcf](plugin://zcf@marketplace) 把 auth 中间件改成支持 WSL 远程，别动会话协议。";
const DRAFT_WITH_MENTION = `${DRAFT_WITH_MENTION_PREFIX} ${"远端索引增强 E2E 长文本占位内容。".repeat(
  LONG_STREAM_CHARS,
)}`.slice(0, LONG_STREAM_CHARS);
const MENTION_NODE_TYPE = "prompt-mention";

async function waitForComposerText(expected: string, timeoutMsg: string): Promise<void> {
  await browser.waitUntil(
    async () =>
      Boolean(
        await browser.execute(
          (inputTestId, expectedText) => {
            const input = document.querySelector<
              HTMLElement & { __zcodeLexicalInputE2E?: { getText(): string } }
            >(`[data-testid="${inputTestId}"]`);
            return input?.__zcodeLexicalInputE2E?.getText() === expectedText;
          },
          TID_V4_COMPOSER_INPUT,
          expected,
        ),
      ),
    { timeout: 15_000, timeoutMsg },
  );
}

function countMentionNodes(editorStateJson: string): number {
  return editorStateJson.split(`"type":"${MENTION_NODE_TYPE}"`).length - 1;
}

async function setDraftWithPluginMention() {
  await browser.execute(
    (inputTestId, text) => {
      const input = document.querySelector<
        HTMLElement & {
          __zcodeLexicalInputE2E?: { setTextWithPluginMentions(value: string): void };
        }
      >(`[data-testid="${inputTestId}"]`);
      const bridge = input?.__zcodeLexicalInputE2E;
      if (!bridge) throw new Error("Lexical E2E bridge is unavailable");
      bridge.setTextWithPluginMentions(text);
      input?.focus();
    },
    TID_V4_COMPOSER_INPUT,
    DRAFT_WITH_MENTION,
  );
  await waitForComposerText(
    DRAFT_WITH_MENTION,
    "带 mention 的长草稿没有落入编辑器",
  );
}

/** 把草稿替换成纯文本（重置编辑器，保证每次场景从确定状态开始）。 */
async function resetDraft() {
  await setInputValueByTestIdDom(TID_V4_COMPOSER_INPUT, "", { timeout: 15_000 });
  await waitForComposerText("", "编辑器没有清空，无法开始下一条增强场景");
}

async function installSyntheticEnhancerService() {
  const installed = await browser.execute(
    (totalChars, deltaCount) => {
      const bridge = window.__zcodePromptEnhanceE2E;
      if (!bridge) {
        throw new Error(
          "window.__zcodePromptEnhanceE2E is unavailable; run e2e with VITE_ZCODE_E2E_STORE_BRIDGE=1",
        );
      }
      return bridge.installSyntheticService({
        totalChars, deltaCount,
        metadata: {
          strategy: "agentic", hopsUsed: 1, indexStatus: "partial", groundedFiles: [], groundedSymbols: [],
          lineageCommits: 0, usedLiveDiff: false, usedVectors: false, usedExternalSources: false, durationMs: 1,
        },
      });
    },
    LONG_STREAM_CHARS,
    LONG_STREAM_DELTAS,
  );
  expect(installed).toBe(true);
}

async function installStreamProbe() {
  await browser.execute((inputTestId, windowChars) => {
    const input = document.querySelector<
      HTMLElement & { __zcodeLexicalInputE2E?: { getText(): string } }
    >(`[data-testid="${inputTestId}"]`);
    const bridge = input?.__zcodeLexicalInputE2E;
    if (!bridge) throw new Error("Lexical E2E bridge is unavailable");
    const longTasksMs: number[] = [];
    const frameGapsMs: number[] = [];
    const editorTextSamples = new Set<string>();
    const visibleWindows: string[] = [];
    let maxPreviewChars = 0;
    let previousFrameAt: number | undefined;
    let frame = 0;
    const observer =
      typeof PerformanceObserver === "undefined"
        ? null
        : new PerformanceObserver((list) => {
            longTasksMs.push(...list.getEntries().map((entry) => entry.duration));
          });
    observer?.observe({ type: "longtask" });
    const tick = (now: number) => {
      frame = requestAnimationFrame(tick);
      // 只采流式帧，不能用启动前的空闲帧凑样本，也不能把 done 后的终稿算成中间态。
      if (!document.querySelector('[data-prompt-enhance-state="streaming"]')) return;
      if (previousFrameAt !== undefined) frameGapsMs.push(now - previousFrameAt);
      previousFrameAt = now;
      editorTextSamples.add(bridge.getText());
      const preview = document.querySelector('[data-testid="prompt-enhance-preview"]');
      const pre = preview?.querySelector("pre");
      const container = pre?.parentElement;
      const node = pre?.firstChild;
      if (!preview || !container || !node || node.nodeType !== Node.TEXT_NODE) return;
      const text = node.textContent ?? "";
      maxPreviewChars = Math.max(maxPreviewChars, text.length);
      // 两个不同的满窗才能证明尾窗在推进；只看一次非空文本会放过始终截取开头的实现。
      if (visibleWindows.length >= 2 || text.length !== windowChars || visibleWindows.includes(text)) return;
      const end = text.trimEnd().length;
      if (!end) return;
      const range = document.createRange();
      range.setStart(node, end - 1);
      range.setEnd(node, end);
      const tail = range.getBoundingClientRect();
      const clip = container.getBoundingClientRect();
      const outer = preview.getBoundingClientRect();
      if (
        tail.height > 0 && tail.width > 0 &&
        tail.top >= Math.max(clip.top, outer.top, 0) - 1 &&
        tail.bottom <= Math.min(clip.bottom, outer.bottom, window.innerHeight) + 1 &&
        tail.left >= Math.max(clip.left, outer.left, 0) - 1 &&
        tail.right <= Math.min(clip.right, outer.right, window.innerWidth) + 1
      ) visibleWindows.push(text);
    };
    frame = requestAnimationFrame(tick);
    window.__zcodePromptEnhanceStreamProbe = {
      dispose: () => {
        cancelAnimationFrame(frame);
        if (observer) longTasksMs.push(...observer.takeRecords().map((entry) => entry.duration));
        observer?.disconnect();
        return {
          longTasksMs,
          frameGapsMs,
          editorTextSamples: [...editorTextSamples],
          visibleWindows,
          maxPreviewChars,
          maxLongTaskMs: Math.max(0, ...longTasksMs),
          maxFrameGapMs: Math.max(0, ...frameGapsMs),
        };
      },
    };
  }, TID_V4_COMPOSER_INPUT, PREVIEW_WINDOW_CHARS);
}

async function readStreamProbe() {
  return browser.execute(() => {
    const probe = window.__zcodePromptEnhanceStreamProbe;
    if (!probe) throw new Error("Enhancement stream probe is unavailable");
    const metrics = probe.dispose();
    delete window.__zcodePromptEnhanceStreamProbe;
    return metrics;
  });
}

async function installCommitProbe() {
  await browser.execute((inputTestId) => {
    const input = document.querySelector<HTMLElement & {
      __zcodeLexicalInputE2E?: { getText(): string };
    }>(`[data-testid="${inputTestId}"]`);
    const bridge = input?.__zcodeLexicalInputE2E;
    if (!input || !bridge) throw new Error("Lexical E2E bridge is unavailable");
    window.__zcodePromptEnhanceCommitProbe?.restore();
    // 生产写入走 inputApiRef，不调用 DOM 上夹具的 setter。观察真实编辑器提交后的正文变化，
    // 同一次 Lexical 提交的多条 DOM 记录和原样还原选区都不应重复计数。
    let previous = bridge.getText();
    let pendingTimer: number | null = null;
    let probe: { textChanges: number; restore: () => void };
    const sampleStableText = () => {
      pendingTimer = null;
      const current = bridge.getText();
      if (current !== previous) probe.textChanges += 1;
      previous = current;
    };
    const observer = new MutationObserver(() => {
      // Lexical may emit several DOM records while one editor update is settling. Sample on
      // the next task so a transient clear during setEditorState is not mistaken for a commit.
      if (pendingTimer === null) pendingTimer = window.setTimeout(sampleStableText, 0);
    });
    probe = {
      textChanges: 0,
      restore: () => {
        observer.disconnect();
        if (pendingTimer !== null) window.clearTimeout(pendingTimer);
        pendingTimer = null;
      },
    };
    observer.observe(input, { childList: true, characterData: true, subtree: true });
    window.__zcodePromptEnhanceCommitProbe = probe;
  }, TID_V4_COMPOSER_INPUT);
}

async function readCommitCount(): Promise<number> {
  return browser.execute(() => {
    const probe = window.__zcodePromptEnhanceCommitProbe;
    if (!probe) throw new Error("Enhancement commit probe is unavailable");
    return probe.textChanges;
  });
}

async function restoreCommitProbe() {
  await browser.execute(() => {
    window.__zcodePromptEnhanceStreamProbe?.dispose();
    delete window.__zcodePromptEnhanceStreamProbe;
    window.__zcodePromptEnhanceCommitProbe?.restore();
    delete window.__zcodePromptEnhanceCommitProbe;
  });
}

async function startEnhancement() {
  await browser.execute(() => {
    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-testid="prompt-enhance-trigger"]',
    );
    if (!trigger) throw new Error("Prompt enhance trigger is unavailable");
    if (trigger.hasAttribute("disabled")) {
      throw new Error("Prompt enhance trigger is disabled; the draft must be non-empty");
    }
    trigger.click();
  });
  await browser.waitUntil(
    async () =>
      Boolean(
        await browser.execute(
          () => document.querySelector('[data-prompt-enhance-state="streaming"]') !== null,
        ),
      ),
    { timeout: 15_000, timeoutMsg: "增强没有进入 streaming 状态" },
  );
}

async function waitForStreamPreview() {
  await browser.waitUntil(
    async () =>
      Boolean(
        await browser.execute(() => {
          const preview = document.querySelector('[data-testid="prompt-enhance-preview"]');
          return Boolean(preview?.querySelector("pre")?.textContent?.trim());
        }),
      ),
    { timeout: 15_000, timeoutMsg: "增强没有产生可观察的流式预览，取消时机不确定" },
  );
}

async function waitForEnhancementSettled() {
  await browser.waitUntil(
    async () =>
      Boolean(
        await browser.execute(
          () =>
            document.querySelector('[data-prompt-enhance-state="streaming"]') === null &&
            document.querySelector('[data-testid="prompt-enhance-restore"]') !== null,
        ),
      ),
    { timeout: 60_000, timeoutMsg: "增强没有在超时内完成" },
  );
}

async function readEditorSnapshot() {
  return browser.execute((inputTestId) => {
    const input = document.querySelector<
      HTMLElement & {
        __zcodeLexicalInputE2E?: {
          getText(): string;
          getEditorState(): { toJSON(): unknown };
        };
      }
    >(`[data-testid="${inputTestId}"]`);
    const bridge = input?.__zcodeLexicalInputE2E;
    if (!bridge) throw new Error("Lexical E2E bridge is unavailable");
    return {
      text: bridge.getText(),
      editorStateJson: JSON.stringify(bridge.getEditorState().toJSON()),
    };
  }, TID_V4_COMPOSER_INPUT);
}

async function writeMetrics(value: unknown) {
  const artifactDir = process.env.ZCODE_E2E_ARTIFACT_DIR;
  if (!artifactDir) return;
  await writeFile(
    join(artifactDir, "prompt-enhance-streaming-performance.json"),
    JSON.stringify(value, null, 2),
  );
}

const describeWindows = process.platform === "win32" ? describe : describe.skip;

describeWindows("CTP03 long prompt enhancement streaming", () => {
  before(async () => {
    await prepareV4ConversationE2E({ skipProvider: true });
  });

  it("streams 20k chars / 3000 deltas without freezing and commits exactly once", async () => {
    await resetDraft();
    // 先装合成增强器，再写草稿：写草稿会触发 re-render，让 hook 重新读到被替换的服务。
    await installSyntheticEnhancerService();
    await setDraftWithPluginMention();
    const before = await readEditorSnapshot();

    await installCommitProbe();
    try {
      await installStreamProbe();
      await startEnhancement();
      await waitForStreamPreview();
      expect(await readCommitCount()).toBe(0);
      await waitForEnhancementSettled();
      const metrics = await readStreamProbe();
      const after = await readEditorSnapshot();
      await writeMetrics({ scenario: "commit", before, after, metrics });

      // 1) 尾窗只是预览，最终写入必须是完整的权威正文。
      expect(await readCommitCount()).toBe(1);
      expect(countMentionNodes(before.editorStateJson)).toBe(1);
      expect(after.text).not.toBe(before.text);
      expect(after.text.length).toBe(LONG_STREAM_CHARS);
      expect(metrics.maxPreviewChars).toBe(PREVIEW_WINDOW_CHARS);
      expect(metrics.visibleWindows).toHaveLength(2);
      for (const windowText of metrics.visibleWindows) expect(after.text).toContain(windowText);

      // 2) 每个采样帧都必须保留原稿，采样覆盖流式期间而非只观察最初几个 delta。
      expect(metrics.frameGapsMs.length).toBeGreaterThanOrEqual(9);
      expect(metrics.editorTextSamples).toEqual([before.text]);

      // 3) 长任务与掉帧门禁。
      expect(metrics.maxLongTaskMs).toBeLessThan(200);
      expect(metrics.maxFrameGapMs).toBeLessThan(100);

      // 4) 只看 data 属性会漏掉“服务已报 partial，按钮仍只展示策略”的回归。
      const label = await browser.execute(() => {
        const button = document.querySelector<HTMLButtonElement>('[data-testid="prompt-enhance-compare"]');
        if (!button?.getClientRects().length || button.dataset.indexStatus !== "partial") {
          throw new Error("增强入口未展示 partial");
        }
        const text = button.innerText.trim();
        button.click();
        return text;
      });
      expect(label.length).toBeGreaterThan(0);
      await browser.waitUntil(
        () => browser.execute((reason) => {
          const notice = document.querySelector<HTMLElement>('[data-testid="prompt-enhance-index-notice"]');
          return Boolean(notice?.getClientRects().length && notice.innerText.includes(reason) && notice.innerText.length > reason.length);
        }, label),
        { timeout: 5_000, timeoutMsg: "对比面板没有展示同一降级原因和证据限制" },
      );
      await browser.keys("Escape");
      await browser.waitUntil(
        () => browser.execute(() => document.querySelector('[data-testid="prompt-enhance-index-notice"]') === null),
        { timeout: 5_000, timeoutMsg: "Escape 未关闭对比面板" },
      );
      await browser.execute(() => document.querySelector<HTMLButtonElement>('[data-testid="prompt-enhance-restore"]')?.click());
      await waitForComposerText(before.text, "还原后正文没有恢复");
      expect(await browser.execute(() => document.querySelector('[data-testid="prompt-enhance-compare"]') === null)).toBe(true);
    } finally {
      await restoreCommitProbe();
    }
  });

  it("restores the draft verbatim, mention node included, when cancelled mid-stream", async () => {
    await resetDraft();
    await installSyntheticEnhancerService();
    await setDraftWithPluginMention();
    const before = await readEditorSnapshot();

    await installCommitProbe();
    try {
      await startEnhancement();
      // 不用固定 pause 猜流式进度：先观察到预览确实收到 delta，再取消。
      await waitForStreamPreview();
      const stillStreaming = await readEditorSnapshot();
      expect(stillStreaming.text).toBe(before.text);
      await browser.execute(() => {
        const stop = document.querySelector<HTMLButtonElement>('[data-testid="prompt-enhance-stop"]');
        if (!stop) throw new Error("Prompt enhance stop button is unavailable");
        stop.click();
      });
      await browser.waitUntil(
        async () =>
          Boolean(
            await browser.execute(
              () =>
                document.querySelector('[data-prompt-enhance-state="streaming"]') === null &&
                document.querySelector('[data-testid="prompt-enhance-error"]') !== null,
            ),
          ),
        {
          timeout: 15_000,
          timeoutMsg: "取消后没有退出 streaming 或显示取消结果",
        },
      );
      const restored = await readEditorSnapshot();
      await writeMetrics({ scenario: "cancel", before, restored });

      // 取消不提交终稿：预览消失、还原胶囊不出现，正文逐字恢复且 mention 节点仍在。
      expect(await readCommitCount()).toBe(0);
      expect(restored.text).toBe(before.text);
      expect(countMentionNodes(before.editorStateJson)).toBe(1);
      expect(countMentionNodes(restored.editorStateJson)).toBe(1);
      expect(
        await browser.execute(
          () =>
            !document.querySelector('[data-testid="prompt-enhance-preview"]') &&
            !document.querySelector('[data-testid="prompt-enhance-restore"]'),
        ),
      ).toBe(true);
    } finally {
      await restoreCommitProbe();
    }
  });
});

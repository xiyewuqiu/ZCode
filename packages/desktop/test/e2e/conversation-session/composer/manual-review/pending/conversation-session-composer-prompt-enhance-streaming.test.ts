import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { TID_V4_COMPOSER_INPUT } from "@zcode/shared/test-ids";
import { DEFAULT_WORKSPACE, setInputValueByTestIdDom } from "#e2e/helpers/desktop-app";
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
    maxLongTaskMs: number;
    maxFrameGapMs: number;
  };
  frame: number;
  frameGapsMs: number[];
  longTasksMs: number[];
  observer: PerformanceObserver | null;
  editorTextSamples: string[];
  previousFrameAt: number;
  stop: boolean;
}

declare global {
  interface Window {
    __zcodePromptEnhanceStreamProbe?: EnhanceStreamProbe;
    /** 由 `usePromptEnhance` 在 E2E 门禁下注册（packages/ui/src/v4/composer/usePromptEnhance.ts）。 */
    __zcodePromptEnhanceE2E?: {
      installSyntheticService: (plan: {
        totalChars: number;
        deltaCount: number;
        tickIntervalMs?: number;
        deltasPerTick?: number;
      }) => boolean;
    };
  }
}

const LONG_STREAM_CHARS = 20_000;
const LONG_STREAM_DELTAS = 3_000;
/** 带 plugin mention 的草稿：取消恢复必须保住 chip，而不是退化成普通文本。 */
const DRAFT_WITH_MENTION = "[@zcf](plugin://zcf) 把 auth 中间件改成支持 WSL 远程，别动会话协议。";
const MENTION_NODE_TYPE = "prompt-mention";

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
  await browser.pause(300);
}

/** 把草稿替换成纯文本（重置编辑器，保证每次场景从确定状态开始）。 */
async function resetDraft() {
  await setInputValueByTestIdDom(TID_V4_COMPOSER_INPUT, "", { timeout: 15_000 });
  await browser.pause(300);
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
      return bridge.installSyntheticService({ totalChars, deltaCount });
    },
    LONG_STREAM_CHARS,
    LONG_STREAM_DELTAS,
  );
  expect(installed).toBe(true);
}

async function installStreamProbe() {
  await browser.execute((inputTestId) => {
    const input = document.querySelector<
      HTMLElement & { __zcodeLexicalInputE2E?: { getText(): string } }
    >(`[data-testid="${inputTestId}"]`);
    if (!input) throw new Error("Composer input is unavailable");
    const longTasksMs: number[] = [];
    const frameGapsMs: number[] = [];
    const editorTextSamples: string[] = [];
    let previousFrameAt = performance.now();
    let frame = 0;
    const observer =
      typeof PerformanceObserver === "undefined"
        ? null
        : new PerformanceObserver((list) => {
            longTasksMs.push(...list.getEntries().map((entry) => entry.duration));
          });
    observer?.observe({ type: "longtask" });
    const tick = (now: number) => {
      frameGapsMs.push(now - previousFrameAt);
      previousFrameAt = now;
      // 每帧抓一次编辑器 canonical 文本：流式期间它必须一直是增强前的原稿。
      const text = input.__zcodeLexicalInputE2E?.getText();
      if (text !== undefined) editorTextSamples.push(text);
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    const probe: EnhanceStreamProbe = {
      dispose: () => {
        cancelAnimationFrame(frame);
        if (observer) longTasksMs.push(...observer.takeRecords().map((entry) => entry.duration));
        observer?.disconnect();
        return {
          longTasksMs,
          frameGapsMs,
          editorTextSamples,
          maxLongTaskMs: Math.max(0, ...longTasksMs),
          maxFrameGapMs: Math.max(0, ...frameGapsMs),
        };
      },
      frame,
      frameGapsMs,
      longTasksMs,
      observer,
      editorTextSamples,
      previousFrameAt,
      stop: false,
    };
    window.__zcodePromptEnhanceStreamProbe = probe;
  }, TID_V4_COMPOSER_INPUT);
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

    await installStreamProbe();
    await startEnhancement();
    await waitForEnhancementSettled();
    const metrics = await readStreamProbe();
    const after = await readEditorSnapshot();
    await writeMetrics({ scenario: "commit", before, after, metrics });

    // 1) 一次增强 = 一次写入：编辑器最终就是终稿，且不再是原稿。
    expect(after.text).not.toBe(before.text);
    expect(after.text.length).toBeGreaterThan(1_000);

    // 2) 流式期间编辑器文本逐字不变（旧实现每 delta 重建文档，这里会看到 3000 次变化）。
    const distinctSamples = new Set(metrics.editorTextSamples);
    expect([...distinctSamples]).toEqual([before.text]);

    // 3) 长任务与掉帧门禁。
    expect(metrics.maxLongTaskMs).toBeLessThan(200);
    expect(metrics.maxFrameGapMs).toBeLessThan(100);
  });

  it("restores the draft verbatim, mention node included, when cancelled mid-stream", async () => {
    await resetDraft();
    await installSyntheticEnhancerService();
    await setDraftWithPluginMention();
    const before = await readEditorSnapshot();

    await startEnhancement();
    // 让流式真正跑起来（至少一帧 delta）再取消。
    await browser.pause(120);
    await browser.execute(() => {
      const stop = document.querySelector<HTMLButtonElement>('[data-testid="prompt-enhance-stop"]');
      if (!stop) throw new Error("Prompt enhance stop button is unavailable");
      stop.click();
    });
    await browser.waitUntil(
      async () =>
        Boolean(
          await browser.execute(
            () => document.querySelector('[data-prompt-enhance-state="streaming"]') === null,
          ),
        ),
      { timeout: 15_000, timeoutMsg: "取消后没有退出 streaming 状态" },
    );
    const restored = await readEditorSnapshot();
    await writeMetrics({ scenario: "cancel", before, restored });

    // 逐字恢复：文本一致，mention 节点仍在（editorStateJson 里保留 prompt-mention）。
    expect(restored.text).toBe(before.text);
    expect(before.editorStateJson).toContain(MENTION_NODE_TYPE);
    expect(restored.editorStateJson).toContain(MENTION_NODE_TYPE);
  });
});

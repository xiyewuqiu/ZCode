// @vitest-environment jsdom
/**
 * 冷缓存预警横幅渲染回归（Wave 0.2）。
 *
 * 只钉住三件对外可见的事：token 估算是本地化 compact、关闭入口可点、横幅不带任何阻断语义。
 * 判定规则本身在 prompt-cache-cold-warning.test.ts 里测。
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PromptCacheColdWarning } from "@/v4/composer/PromptCacheColdWarning.js";

// 仓库没有 @testing-library 依赖，沿用 prompt-enhance-stream-state.test.ts 的 act 模式。
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/i18n/IntlProvider.js", () => ({
  useZCodeIntl: () => ({
    locale: "en-US",
    intl: {
      formatMessage: (
        descriptor: { id: string },
        values?: Record<string, string>,
      ): string =>
        values ? `${descriptor.id}|${Object.values(values).join(",")}` : descriptor.id,
    },
  }),
}));

describe("PromptCacheColdWarning", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("展示本地化 token 估算，关闭按钮只回调不阻断", () => {
    const onDismiss = vi.fn();
    act(() => {
      root.render(createElement(PromptCacheColdWarning, { tokens: 38_000, onDismiss }));
    });

    const banner = container.querySelector('[data-testid="v4-prompt-cache-cold-warning"]');
    expect(banner?.getAttribute("role")).toBe("status");
    expect(banner?.textContent).toContain("chat.promptCacheColdWarning.body|38K");

    const dismiss = banner?.querySelector("button");
    expect(dismiss?.textContent).toBe("chat.promptCacheColdWarning.dismiss");
    act(() => dismiss?.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});

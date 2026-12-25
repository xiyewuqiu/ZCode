// @vitest-environment jsdom
/**
 * Prompt Enhancer UI 状态机回归（M6）。
 *
 * 覆盖三条硬约束：
 * 1. 流式期间绝不写编辑器（3000 个 delta → 0 次 setText / setTextWithPluginMentions）；
 * 2. 完成时只写一次，且写的必须是终稿（一次增强 = 一步撤销）；
 * 3. 取消时按增强前快照恢复（editorStateJson 优先，mention 节点存活）。
 *
 * 为什么直接渲染 hook 而不是抽一个"纯 reducer"来测：这里的 bug 恰恰出在
 * "什么时候写编辑器 / 谁恢复原稿"，抽掉 React 生命周期就测不到真实时序。
 * 仓库没有 @testing-library 依赖，所以用 react-dom/client + React.act 起一个最小宿主。
 */
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PromptEnhanceStreamEvent } from "@zcode/shared";
import type { IServiceAccessor } from "@zcode/services";
import { ServiceProvider } from "@/hooks/useServices.js";
import {
  usePromptEnhance,
  type PromptEnhanceController,
  type PromptEnhanceDraftSnapshot,
} from "@/v4/composer/usePromptEnhance.js";

// React 19 要求显式声明"这是测试环境"，否则 act() 不会同步冲刷状态更新（只打印警告）。
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ORIGINAL_DRAFT = "把 auth 中间件改成支持 WSL 远程，别动会话协议。";
const ENHANCED_DRAFT = "@src/auth/session.ts:10-40 改造 auth 中间件，保留会话协议不变。";
const DELTA_COUNT = 3_000;

interface FakeEnhancerService {
  cancel: ReturnType<typeof vi.fn>;
  enhance: ReturnType<typeof vi.fn>;
  emit: (event: PromptEnhanceStreamEvent) => void;
  onDidEnhanceEvent: (listener: (event: PromptEnhanceStreamEvent) => void) => {
    dispose: () => void;
  };
}

function createFakeEnhancerService(): FakeEnhancerService {
  const listeners = new Set<(event: PromptEnhanceStreamEvent) => void>();
  return {
    cancel: vi.fn(),
    // 悬停在"已 started"状态：事件由测试自己推进，模拟真实流式的到达顺序。
    enhance: vi.fn((request: { requestId: string }) => {
      void request;
      return Promise.resolve();
    }),
    emit: (event) => {
      for (const listener of listeners) listener(event);
    },
    onDidEnhanceEvent: (listener) => {
      listeners.add(listener);
      return {
        dispose: () => {
          listeners.delete(listener);
        },
      };
    },
  };
}

interface Harness {
  /** 每次 render 都会换新对象，必须读最新一帧的 controller（否则断言的是首帧快照）。 */
  readonly controller: PromptEnhanceController;
  service: FakeEnhancerService;
  inputApi: {
    getMarkdown: () => string;
    setText: ReturnType<typeof vi.fn>;
    setTextWithPluginMentions: ReturnType<typeof vi.fn>;
  };
  snapshot: PromptEnhanceDraftSnapshot;
  restoreDraftSnapshot: ReturnType<typeof vi.fn>;
}

interface Renderer {
  root: Root;
  container: HTMLDivElement;
  render: (node: ReactNode) => void;
  unmount: () => void;
}

function createRootRenderer(): Renderer {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  return {
    root,
    container,
    render(next) {
      act(() => {
        root.render(next);
      });
    },
    unmount() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

let latest: PromptEnhanceController | null = null;
const renderers: Renderer[] = [];

function Probe(props: {
  inputApi: Harness["inputApi"];
  snapshot: PromptEnhanceDraftSnapshot;
  restoreDraftSnapshot: ReturnType<typeof vi.fn>;
}) {
  const controller = usePromptEnhance({
    enabled: true,
    draftAvailable: true,
    workspacePath: "D:/Project/demo",
    scopeKey: "scope-1",
    inputApiRef: { current: props.inputApi } as never,
    textRef: { current: ORIGINAL_DRAFT } as never,
    enhancerModel: null,
    getDraftSnapshot: () => props.snapshot,
    restoreDraftSnapshot: props.restoreDraftSnapshot as never,
  });
  latest = controller;
  return null;
}

function mountHarness(): Harness {
  const service = createFakeEnhancerService();
  const inputApi = {
    getMarkdown: () => ORIGINAL_DRAFT,
    setText: vi.fn(),
    setTextWithPluginMentions: vi.fn(),
  };
  const snapshot: PromptEnhanceDraftSnapshot = {
    text: ORIGINAL_DRAFT,
    editorStateJson: JSON.stringify({ root: { children: ["mention-node"] } }),
    mention: {
      category: "plugins",
      label: "zcf",
      value: "zcf",
      markdown: "[@zcf](plugin://zcf)",
    } as never,
  };
  const restoreDraftSnapshot = vi.fn();
  const renderer = createRootRenderer();
  renderers.push(renderer);
  renderer.render(
    createElement(ServiceProvider, {
      services: { promptEnhancerService: service } as unknown as IServiceAccessor,
      children: createElement(Probe, { inputApi, snapshot, restoreDraftSnapshot }),
    }),
  );
  if (!latest) throw new Error("hook 未渲染");
  return {
    get controller() {
      if (!latest) throw new Error("hook 已卸载");
      return latest;
    },
    service,
    inputApi,
    snapshot,
    restoreDraftSnapshot,
  };
}

/** 预览是节流发布的（rAF 优先、80ms 兜底），断言前等一拍真实时间。 */
async function waitForPreviewFlush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 200));
  });
}

/** hook 内部生成 requestId；只有匹配的 requestId 事件才会被处理，所以从 enhance 入参反查。 */
function currentRequestId(harness: Harness): string {
  const call = harness.service.enhance.mock.calls.at(-1) as
    | [{ requestId?: string } | undefined]
    | undefined;
  const requestId = call?.[0]?.requestId;
  if (!requestId) throw new Error("增强请求没有带 requestId");
  return requestId;
}

beforeEach(() => {
  latest = null;
});

afterEach(() => {
  for (const renderer of renderers.splice(0)) {
    try {
      renderer.unmount();
    } catch {
      // 卸载失败不应掩盖断言结果。
    }
  }
  document.body.innerHTML = "";
});

describe("usePromptEnhance 流式状态机（M6）", () => {
  it("流式期间绝不写编辑器，done 只写一次终稿", async () => {
    const harness = mountHarness();
    act(() => harness.controller.start());
    expect(harness.controller.streaming).toBe(true);
    const requestId = currentRequestId(harness);

    // 3000 个 delta：旧实现会调用 3000 次 setText（每次重建整棵 Lexical 文档）。
    const chunk = ENHANCED_DRAFT.slice(0, 8);
    act(() => {
      for (let index = 0; index < DELTA_COUNT; index += 1) {
        harness.service.emit({ requestId, type: "delta", text: chunk });
      }
    });
    expect(harness.inputApi.setText).not.toHaveBeenCalled();
    expect(harness.inputApi.setTextWithPluginMentions).not.toHaveBeenCalled();

    await waitForPreviewFlush();
    expect(harness.controller.previewText.length).toBeGreaterThan(0);

    act(() => {
      harness.service.emit({ requestId, type: "done", text: ENHANCED_DRAFT });
    });
    expect(harness.inputApi.setText).not.toHaveBeenCalled();
    expect(harness.inputApi.setTextWithPluginMentions).toHaveBeenCalledTimes(1);
    expect(harness.inputApi.setTextWithPluginMentions).toHaveBeenCalledWith(ENHANCED_DRAFT);
    expect(harness.controller.streaming).toBe(false);
    expect(harness.controller.previewText).toBe("");
  });

  it("预览文本有上限，长流式不会把全文塞进 DOM", async () => {
    const harness = mountHarness();
    act(() => harness.controller.start());
    const requestId = currentRequestId(harness);
    const hugeChunk = "长".repeat(4_000);
    act(() => {
      for (let index = 0; index < 8; index += 1) {
        harness.service.emit({ requestId, type: "delta", text: hugeChunk });
      }
    });
    await waitForPreviewFlush();
    expect(harness.controller.previewText.length).toBeGreaterThan(0);
    expect(harness.controller.previewText.length).toBeLessThanOrEqual(2_400);
  });

  it("取消按快照恢复（editorStateJson 优先），而不是重写 markdown", () => {
    const harness = mountHarness();
    act(() => harness.controller.start());
    const requestId = currentRequestId(harness);
    act(() => {
      harness.service.emit({ requestId, type: "delta", text: "半成品" });
    });
    act(() => harness.controller.cancel());
    expect(harness.restoreDraftSnapshot).toHaveBeenCalledTimes(1);
    expect(harness.restoreDraftSnapshot).toHaveBeenCalledWith(harness.snapshot);
    // 恢复路径不能走 setText：那会把 mention 节点降级成普通文本。
    expect(harness.inputApi.setText).not.toHaveBeenCalled();
    expect(harness.inputApi.setTextWithPluginMentions).not.toHaveBeenCalled();
    expect(harness.controller.streaming).toBe(false);
    expect(harness.controller.snapshotCount).toBe(0);
  });

  it("用户流式期间输入视为接管：保留用户内容、不恢复原稿", () => {
    const harness = mountHarness();
    act(() => harness.controller.start());
    act(() => harness.controller.handleEditorTextChange("用户自己接着写的内容"));
    expect(harness.restoreDraftSnapshot).not.toHaveBeenCalled();
    expect(harness.inputApi.setText).not.toHaveBeenCalled();
    expect(harness.controller.streaming).toBe(false);
    // 快照被丢弃，避免"还原原稿"覆盖用户新写的内容。
    expect(harness.controller.snapshotCount).toBe(0);
  });

  it("进度事件进入时间线，而不是只有一个可变的标签", () => {
    const harness = mountHarness();
    act(() => harness.controller.start());
    const requestId = currentRequestId(harness);
    act(() => {
      harness.service.emit({
        requestId,
        type: "progress",
        stage: "agentic_hop",
        hop: 1,
        maxHops: 4,
        toolName: "search_symbols",
        query: "validateSessionCookie",
        message: "Running search_symbols",
      });
      harness.service.emit({
        requestId,
        type: "progress",
        stage: "drafting",
        message: "Streaming verified prompt synthesis",
      });
    });
    expect(harness.controller.timeline).toHaveLength(2);
    expect(harness.controller.timeline[0]).toMatchObject({
      stage: "agentic_hop",
      toolName: "search_symbols",
      query: "validateSessionCookie",
      hop: 1,
      maxHops: 4,
    });
    expect(harness.controller.timeline[1]?.stage).toBe("drafting");
  });
});

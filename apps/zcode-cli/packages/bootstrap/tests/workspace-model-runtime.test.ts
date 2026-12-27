import { describe, expect, it, vi } from "vitest";
import { OFF_PEAK_PROVIDER_IDS, type ZCodeWorkspaceRef } from "@zcode/shared";
import type { ZCodeAppOptions } from "../src/app/types.js";
import type { ZCodeProtocolAgentServerContext } from "../src/zcode-protocol/server-types.js";
import {
  createWorkspaceZCodeApp,
  hasSessionModelProvider,
  listProviderRemoteModels,
  resolveSessionModelContextWindow,
  testProviderModelConnectivity,
} from "../src/zcode-protocol/workspace-model-runtime.js";

const workspace: ZCodeWorkspaceRef = {
  workspaceKey: "project",
  workspacePath: "/workspace",
  workspaceIdentity: "remote-project",
  remoteSessionId: "connection-b",
};
const selection = { providerId: "team", modelId: "vendor/shared" };
const request = { workspace, providerId: selection.providerId };

function probeApp() {
  return {
    getModelOption: vi.fn((ref: typeof selection) =>
      ref.providerId === selection.providerId && ref.modelId === selection.modelId
        ? { ref, contextWindow: 64_000, properties: { inputFormat: { supportsImage: false } } }
        : undefined,
    ),
    listRemoteModels: vi.fn(async () => ({
      endpoint: "https://example.invalid/v1/models",
      models: [
        { modelId: selection.modelId, contextWindow: 128_000, supportsImage: true },
        { modelId: "unconfigured", supportsImage: true },
        { modelId: "unknown" },
      ],
    })),
    testModelConnectivity: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
}

function setup(existing: ZCodeWorkspaceRef) {
  const resident = probeApp();
  const temporary = probeApp();
  const sessions = new Map([["session", { workspace: existing, app: resident }]]);
  const deps = {
    refreshProviderRegistry: vi.fn(async () => {}),
    createZCodeApp: vi.fn(async (_options: Omit<ZCodeAppOptions, "providerRegistry">) => temporary),
  };
  const context = { sessions, deps } as unknown as ZCodeProtocolAgentServerContext;
  return { context, sessions, resident, temporary, deps };
}

describe("工作区模型探测", () => {
  it("两个 App 异步装配以前分别固定本次模型和档位，不共享调用方的配置对象", async () => {
    const { context, deps } = setup(workspace);
    const modelSelection = { ...selection, options: { reasoningLevel: "low" } };
    const options = {
      configuredDefaultModelSelection: modelSelection,
      runtimeConfig: {
        modelSelection,
        titleGeneration: { modelSelection },
        subagents: { builtInModelSelectionOverrides: { Explore: modelSelection } },
      },
    };
    const first = createWorkspaceZCodeApp(context, workspace, options);
    modelSelection.options.reasoningLevel = "high";
    const second = createWorkspaceZCodeApp(context, workspace, options);
    await Promise.all([first, second]);
    const inputs = deps.createZCodeApp.mock.calls.map(([input]) => input);
    for (const [index, reasoningLevel] of ["low", "high"].entries()) {
      const input = inputs[index]!;
      const config = input.runtimeConfig;
      const expected = { ...selection, options: { reasoningLevel } };
      expect(config?.modelSelection).toEqual(expected);
      expect(input.configuredDefaultModelSelection).toEqual(expected);
      expect(config?.titleGeneration?.modelSelection).toEqual(expected);
      expect(config?.subagents?.builtInModelSelectionOverrides?.Explore).toEqual(expected);
    }
    expect(inputs[0]?.runtimeConfig?.modelSelection?.options)
      .not.toBe(inputs[1]?.runtimeConfig?.modelSelection?.options);
  });

  it("复用精确目标；只有已配置的同供应商成员用生效能力覆盖发现提示", async () => {
    const { context, resident, deps } = setup(workspace);
    const result = await listProviderRemoteModels(context, request);
    expect(result.models).toEqual([
      { modelId: selection.modelId, contextWindow: 64_000, supportsImage: false },
      { modelId: "unconfigured", supportsImage: true },
      { modelId: "unknown" },
    ]);
    expect(resident.getModelOption).toHaveBeenCalledWith(selection);
    expect(deps.refreshProviderRegistry).toHaveBeenCalledWith("provider-list-remote-models");
    expect(deps.createZCodeApp).not.toHaveBeenCalled();
    expect(resident.close).not.toHaveBeenCalled();
  });

  it("旧宿主没有点查时只读一次公开目录；切换后不借同名成员或恢复前的容量", async () => {
    const { context, resident } = setup(workspace);
    const other = { ...selection, providerId: "other" };
    let current: typeof selection | undefined;
    const listModels = vi.fn(() => [
      { ref: other, contextWindow: 32_000, properties: { inputFormat: { supportsImage: true } } },
      { ref: selection, contextWindow: 64_000, properties: { inputFormat: { supportsImage: false } } },
    ]);
    Object.assign(resident, {
      getModelOption: undefined,
      listModels,
      runtime: { getSessionModelSelection: () => current },
    });
    const record = { app: resident, workspace, restoredModelSelection: selection } as unknown as
      Parameters<typeof resolveSessionModelContextWindow>[1];
    const listing = await listProviderRemoteModels(context, request);
    expect(listModels).toHaveBeenCalledTimes(1);
    expect(listing.models[0]).toEqual({ modelId: selection.modelId, contextWindow: 64_000, supportsImage: false });
    expect(listing.models[2]).toEqual({ modelId: "unknown" });
    expect(resolveSessionModelContextWindow(context, record)).toBe(64_000);
    current = other;
    expect(resolveSessionModelContextWindow(context, record)).toBe(32_000);
    current = { ...selection, providerId: "removed" };
    expect(resolveSessionModelContextWindow(context, record)).toBeUndefined();
    // 支持点查时，点查未命中就是最终结果，不能再用列表补回已下架成员。
    Object.assign(resident, { getModelOption: () => undefined });
    current = selection;
    expect(resolveSessionModelContextWindow(context, record)).toBeUndefined();
    expect(listModels).toHaveBeenCalledTimes(4);
  });

  it.each([
    { workspaceIdentity: "other-project" },
    { workspacePath: "/another-worktree" },
    { remoteSessionId: "connection-a" },
    { workspaceKey: "other" },
  ])("不能按同路径或同项目借用错误连接 %j", async (different) => {
    const { context, resident, temporary, deps } = setup({ ...workspace, ...different });
    await listProviderRemoteModels(context, request);
    await testProviderModelConnectivity(context, { workspace, selection });
    expect(resident.listRemoteModels).not.toHaveBeenCalled();
    expect(resident.testModelConnectivity).not.toHaveBeenCalled();
    expect(deps.createZCodeApp).toHaveBeenCalledWith(expect.objectContaining({
      runtimeConfig: expect.objectContaining({
        workingDirectory: workspace.workspacePath,
        workspaceIdentity: workspace.workspaceIdentity,
        remoteSessionId: workspace.remoteSessionId,
      }),
    }));
    expect(temporary.testModelConnectivity).toHaveBeenCalledWith({ selection }, expect.anything());
    expect(temporary.close).toHaveBeenCalledTimes(2);
  });

  it("两窗口共享旧目录，停用和临时执行成员不构成常驻候选或窗口来源", () => {
    const { context, resident } = setup(workspace);
    const temporary = { ...selection, providerId: OFF_PEAK_PROVIDER_IDS.zai };
    const other = { ...selection, providerId: "personal", options: { reasoningLevel: "low" } };
    const listModels = () => [
      { ref: selection, disabledReason: "retired", contextWindow: 128_000 },
      { ref: temporary, contextWindow: 256_000 },
      { ref: other, contextWindow: 64_000 },
    ];
    let current = selection;
    Object.assign(resident, {
      getModelOption: undefined, listModels, runtime: { getSessionModelSelection: () => current },
    });
    const a = context.sessions.get("session")!;
    const second = setup(workspace);
    Object.assign(second.resident, {
      getModelOption: undefined, listModels, runtime: { getSessionModelSelection: () => other },
    });
    const b = second.context.sessions.get("session")!;
    context.sessions.set("second", b);
    for (const target of [selection, temporary]) {
      current = target;
      expect(hasSessionModelProvider(context, a, current.providerId)).toBe(false);
      expect(resolveSessionModelContextWindow(context, a)).toBeUndefined();
      expect(hasSessionModelProvider(context, b, other.providerId)).toBe(true);
      expect(resolveSessionModelContextWindow(context, b)).toBe(64_000);
      expect(other.options.reasoningLevel).toBe("low");
    }
    Object.assign(resident, { getModelOption: () => ({ ref: temporary, contextWindow: 256_000 }) });
    expect(resolveSessionModelContextWindow(context, a)).toBeUndefined();
  });

  it("失效点查不得用另一供应商的能力，也不回退旧列表", async () => {
    const { context, resident } = setup(workspace);
    const listModels = vi.fn(() => []);
    const record = context.sessions.get("session")!;
    Object.assign(resident, { listModels, runtime: { getSessionModelSelection: () => selection } });
    for (const option of [
      { ref: { ...selection, providerId: "other" }, contextWindow: 1_024 },
      { ref: { ...selection, modelId: "other" }, contextWindow: 2_048 },
      { ref: selection, disabledReason: "retired", contextWindow: 4_096 },
    ]) {
      Object.assign(resident, {
        getModelOption: () => ({ ...option, properties: { inputFormat: { supportsImage: false } } }),
      });
      expect(resolveSessionModelContextWindow(context, record)).toBeUndefined();
      const listing = await listProviderRemoteModels(context, request);
      expect(listing.models[0]).toEqual({
        modelId: selection.modelId, contextWindow: 128_000, supportsImage: true,
      });
    }
    expect(listModels).not.toHaveBeenCalled();
  });

  it("无效窗口保持未知，不影响独立的图片能力", async () => {
    const { context, resident } = setup(workspace);
    const record = context.sessions.get("session")!;
    Object.assign(resident, { runtime: { getSessionModelSelection: () => selection } });
    for (const contextWindow of [0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      resident.getModelOption.mockImplementation((ref) => ({
        ref, contextWindow, properties: { inputFormat: { supportsImage: false } },
      }));
      expect(resolveSessionModelContextWindow(context, record)).toBeUndefined();
      const listing = await listProviderRemoteModels(context, request);
      expect(listing.models[0]).toEqual({ modelId: selection.modelId, supportsImage: false });
    }
  });

  it("跳过交接或未就绪的实例；临时探测失败也只关闭本次 App", async () => {
    for (const boundary of [
      { isSessionHandingOff: () => true },
      { sessionLifecycle: { isReady: () => false } },
    ]) {
      const { context, resident, temporary } = setup(workspace);
      Object.assign(context, boundary);
      const failure = new Error("probe failed");
      temporary.testModelConnectivity.mockRejectedValueOnce(failure);
      await expect(testProviderModelConnectivity(context, { workspace, selection })).rejects.toBe(failure);
      expect(resident.testModelConnectivity).not.toHaveBeenCalled();
      expect(resident.close).not.toHaveBeenCalled();
      expect(temporary.close).toHaveBeenCalledTimes(1);
    }
  });

  it("并发探测各持有原实例一次，交接后不再读取迟到发现结果的能力", async () => {
    const { context, resident } = setup(workspace);
    const record = context.sessions.get("session")!;
    let handingOff = false;
    context.isSessionHandingOff = () => handingOff;
    const original = resident.listRemoteModels.getMockImplementation()!;
    resident.listRemoteModels.mockImplementationOnce(async () => {
      expect(record.residencyFinalizationCount).toBe(1);
      resident.testModelConnectivity.mockImplementationOnce(async () => {
        expect(record.residencyFinalizationCount).toBe(2);
      });
      await testProviderModelConnectivity(context, { workspace, selection });
      expect(record.residencyFinalizationCount).toBe(1);
      handingOff = true;
      return original();
    });
    await expect(listProviderRemoteModels(context, request)).rejects.toMatchObject({ code: -32010 });
    expect(resident.getModelOption).not.toHaveBeenCalled();
    expect(record.residencyFinalizationCount).toBe(0);
    expect(resident.close).not.toHaveBeenCalled();
  });

  it("原 App 内的 Runtime 换绑或发现响应迟到取消，均不再读取目录并释放原引用", async () => {
    for (const cancelled of [false, true]) {
      const { context, resident } = setup(workspace);
      const record = context.sessions.get("session")!;
      const controller = new AbortController();
      const list = resident.listRemoteModels.getMockImplementation()!;
      resident.listRemoteModels.mockImplementationOnce(async () => {
        if (cancelled) controller.abort();
        else Object.assign(resident, { runtime: {} });
        return list();
      });
      await expect(listProviderRemoteModels(context, request, controller.signal)).rejects.toMatchObject(
        cancelled ? { name: "AbortError" } : { code: -32010 },
      );
      expect(resident.getModelOption).not.toHaveBeenCalled();
      expect(record.residencyFinalizationCount).toBe(0);
    }
  });

  it("刷新期间取消不创建 App，借用期间替换同名会话不发布旧结果", async () => {
    const cancelled = setup({ ...workspace, remoteSessionId: "old" });
    const controller = new AbortController();
    cancelled.deps.refreshProviderRegistry.mockImplementationOnce(async () => controller.abort());
    await expect(listProviderRemoteModels(cancelled.context, request, controller.signal))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(cancelled.deps.createZCodeApp).not.toHaveBeenCalled();

    const { context, resident, sessions } = setup(workspace);
    resident.testModelConnectivity.mockImplementationOnce(async () => {
      sessions.set("session", { workspace, app: probeApp() });
    });
    await expect(testProviderModelConnectivity(context, { workspace, selection }))
      .rejects.toMatchObject({ code: -32010 });
    expect(resident.close).not.toHaveBeenCalled();
  });
});

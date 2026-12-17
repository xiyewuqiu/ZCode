import { describe, expect, test } from "vitest";
import { projectRemoteModelEntries, projectRemoteModelEntry } from "@zcode/shared";

/**
 * 远程模型条目的协议投影。
 *
 * 为什么值得一组独立用例：这个映射过去在两处各写了一遍
 * （`zcodeAgentService.listRemoteModels` 与 `workspace-model-runtime.listProviderRemoteModels`），
 * 两处都是 `{ modelId, ...(displayName ? { displayName } : {}) }` 的显式重建。
 * 加 models.dev 能力字段时两处都漏了——协议里字段可选，所以类型检查不报错、
 * 运行时无异常，UI 的能力徽标永远空白。同一份逻辑写两遍，就必然漏两遍。
 *
 * 抽取成纯函数后，这里逐字段钉住投影规则，防止再次静默丢字段。
 */

describe("projectRemoteModelEntry", () => {
  test("完整条目原样保留", () => {
    expect(
      projectRemoteModelEntry({
        modelId: "glm-5.3-flash",
        displayName: "GLM-5.3-Flash",
        contextWindow: 1_000_000,
        supportsImage: true,
      }),
    ).toEqual({
      modelId: "glm-5.3-flash",
      displayName: "GLM-5.3-Flash",
      contextWindow: 1_000_000,
      supportsImage: true,
    });
  });

  test("supportsImage=false 必须保留：这是「明确不支持」而不是「未知」", () => {
    // 折叠掉 false 会让 UI 无法区分「目录说只支持文本」与「目录没有记录」，
    // 前者应当显示纯文本提示，后者什么都不该显示。
    expect(projectRemoteModelEntry({ modelId: "text-only", supportsImage: false })).toHaveProperty(
      "supportsImage",
      false,
    );
  });

  test("缺能力字段时两个键都不出现", () => {
    const projected = projectRemoteModelEntry({ modelId: "unknown-model" });
    expect(projected).not.toHaveProperty("contextWindow");
    expect(projected).not.toHaveProperty("supportsImage");
  });

  test("null 能力值等同于未知", () => {
    const projected = projectRemoteModelEntry({
      modelId: "m",
      contextWindow: null,
      supportsImage: null,
    });
    expect(projected).not.toHaveProperty("contextWindow");
    expect(projected).not.toHaveProperty("supportsImage");
  });

  test("非正数上下文窗口被丢弃而不是原样传下去", () => {
    // 0 在 models.dev 表示「未知」。传下去会让自动压缩阈值塌成 0，
    // 等于「上下文一到就被判满」，整段对话立刻被压缩。
    for (const contextWindow of [0, -1]) {
      expect(
        projectRemoteModelEntry({ modelId: "m", contextWindow }),
        `contextWindow=${contextWindow} 不应出现在协议上`,
      ).not.toHaveProperty("contextWindow");
    }
  });

  test("displayName 为 null 时缺席", () => {
    expect(projectRemoteModelEntry({ modelId: "m", displayName: null })).toEqual({ modelId: "m" });
  });
});

describe("projectRemoteModelEntries", () => {
  test("保持顺序、长度，且四种能力组合各自正确", () => {
    const projected = projectRemoteModelEntries([
      { modelId: "vision-big", contextWindow: 1_000_000, supportsImage: true },
      { modelId: "text-only", contextWindow: 128_000, supportsImage: false },
      { modelId: "unknown-cap", contextWindow: 200_000 },
      { modelId: "no-cap-at-all" },
    ]);

    expect(projected.map((model) => model.modelId)).toEqual([
      "vision-big",
      "text-only",
      "unknown-cap",
      "no-cap-at-all",
    ]);
    expect(projected.map((model) => model.supportsImage)).toEqual([
      true,
      false,
      undefined,
      undefined,
    ]);
    expect(projected.map((model) => model.contextWindow)).toEqual([
      1_000_000,
      128_000,
      200_000,
      undefined,
    ]);
  });

  test("空列表得到空列表", () => {
    expect(projectRemoteModelEntries([])).toEqual([]);
  });

  test("false 与数字能活着穿过 JSON（stdio NDJSON 通道）", () => {
    // 协议是 NDJSON：undefined 值的键会在序列化时消失，这是「缺席」的正确语义，
    // 但 false 和数字绝不能被丢掉，否则能力信息到不了 UI。
    const wire = JSON.parse(
      JSON.stringify(
        projectRemoteModelEntries([
          { modelId: "a", contextWindow: 128_000, supportsImage: false },
          { modelId: "b" },
        ]),
      ),
    );
    expect(wire[0].supportsImage).toBe(false);
    expect(wire[0].contextWindow).toBe(128_000);
    expect(wire[1]).not.toHaveProperty("supportsImage");
  });
});

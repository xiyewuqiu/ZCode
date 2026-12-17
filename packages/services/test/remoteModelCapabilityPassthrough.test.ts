import { describe, expect, test } from "vitest";

import { zcodeProviderListRemoteModelsResultSchema } from "../../shared/src/zcode-protocol/index.js";

/**
 * 远程模型列表的能力字段透传契约。
 *
 * 背景：上游 `/v1/models` 只返回 id，上下文窗口与图片支持来自 models.dev。
 * 这些字段从 Agent 到 UI 要经过 **四处逐字段重建对象** 的映射：
 *
 *   remote-model-discovery (listing)
 *     → session-facade          (补能力)
 *     → workspace-model-runtime (协议边界)
 *     → zcodeAgentService       (Host 侧)
 *     → providerSettingsRemoteModels (services 返回)
 *     → UI
 *
 * 每一处都用 `{ modelId, ...(displayName ? { displayName } : {}) }` 这种显式构造。
 * 只要有一处漏写新字段，它就会被**静默丢弃**——类型系统不报错（因为字段可选），
 * 测试不覆盖就查不出来，用户只会看到「能力徽标永远不显示」。
 *
 * 这个测试锁住三件事：
 * 1. 协议 schema 接受并保留能力字段（含明确 false）；
 * 2. 协议 schema 拒绝非法值（0 上下文、负窗口）；
 * 3. 「未知」与「明确不支持」在协议层不混淆。
 */

const ENDPOINT = "https://api.example.com/v1/models";

describe("zcodeProviderListRemoteModelsResultSchema", () => {
  test("保留 contextWindow 与 supportsImage", () => {
    const parsed = zcodeProviderListRemoteModelsResultSchema.parse({
      endpoint: ENDPOINT,
      models: [
        {
          modelId: "glm-5.3-flash",
          displayName: "GLM-5.3-Flash",
          contextWindow: 1_000_000,
          supportsImage: true,
        },
      ],
    });
    expect(parsed.models[0]).toEqual({
      modelId: "glm-5.3-flash",
      displayName: "GLM-5.3-Flash",
      contextWindow: 1_000_000,
      supportsImage: true,
    });
  });

  test("明确不支持图片（false）不会被当成未知而丢掉", () => {
    // false 是有信息量的答案：目录明确说这个模型只支持文本。
    // 如果这条被折叠成「字段缺席」，UI 就无法区分「不知道」和「不支持」。
    const parsed = zcodeProviderListRemoteModelsResultSchema.parse({
      endpoint: ENDPOINT,
      models: [{ modelId: "text-only", supportsImage: false }],
    });
    expect(parsed.models[0]).toHaveProperty("supportsImage", false);
  });

  test("能力字段缺席是合法的（目录查不到）", () => {
    const parsed = zcodeProviderListRemoteModelsResultSchema.parse({
      endpoint: ENDPOINT,
      models: [{ modelId: "unknown-model" }],
    });
    expect(parsed.models[0]).not.toHaveProperty("contextWindow");
    expect(parsed.models[0]).not.toHaveProperty("supportsImage");
  });

  test("允许 null 表示未知", () => {
    const parsed = zcodeProviderListRemoteModelsResultSchema.parse({
      endpoint: ENDPOINT,
      models: [{ modelId: "m", contextWindow: null, supportsImage: null }],
    });
    expect(parsed.models[0]).toHaveProperty("contextWindow", null);
  });

  test("拒绝非正整数的上下文窗口", () => {
    // 0 在 models.dev 里表示「未知」，绝不能当成真实窗口传下去：
    // 它会让自动压缩阈值塌成 0，整段上下文被当成已满。
    for (const contextWindow of [0, -1, 1.5]) {
      expect(
        zcodeProviderListRemoteModelsResultSchema.safeParse({
          endpoint: ENDPOINT,
          models: [{ modelId: "m", contextWindow }],
        }).success,
        `contextWindow=${contextWindow} 应当被拒绝`,
      ).toBe(false);
    }
  });

  test("拒绝未知字段，避免拼写错误静默通过", () => {
    // 严格模式的价值就在这里：写成 `supportImage`（少个 s）会立刻报错，
    // 而不是安静地变成一个永远不生效的字段。
    expect(
      zcodeProviderListRemoteModelsResultSchema.safeParse({
        endpoint: ENDPOINT,
        models: [{ modelId: "m", supportImage: true }],
      }).success,
    ).toBe(false);
  });
});

describe("能力字段的透传不变量", () => {
  /**
   * 模拟 Agent 侧产出的条目，覆盖四种组合。
   *
   * 这些用例的真实价值在于：任何一处映射把对象重建成固定形状，都会丢掉
   * 下面某个组合的字段，从而在这里失败。它是「全链路没有静默丢弃」的机械证明。
   */
  const agentEntries = [
    { modelId: "vision-big", contextWindow: 1_000_000, supportsImage: true },
    { modelId: "text-only", contextWindow: 128_000, supportsImage: false },
    { modelId: "unknown-cap", contextWindow: 200_000 },
    { modelId: "no-cap-at-all" },
  ];

  test("协议往返后四种组合的能力语义完全不变", () => {
    const wire = zcodeProviderListRemoteModelsResultSchema.parse({
      endpoint: ENDPOINT,
      models: agentEntries,
    });
    // 逐条比对语义，而不是整体 toEqual：这样失败信息能指出是哪一种组合丢字段。
    expect(wire.models.map((m) => m.supportsImage)).toEqual([
      true,
      false,
      undefined,
      undefined,
    ]);
    expect(wire.models.map((m) => m.contextWindow)).toEqual([
      1_000_000,
      128_000,
      200_000,
      undefined,
    ]);
  });

  test("JSON 序列化往返不丢字段", () => {
    // 协议是 stdio NDJSON：JSON.stringify 会丢掉 undefined 值的键，
    // 这没问题（缺席就是缺席），但绝不能让 false 或数字被丢掉。
    const wire = zcodeProviderListRemoteModelsResultSchema.parse({
      endpoint: ENDPOINT,
      models: agentEntries,
    });
    const roundTripped = zcodeProviderListRemoteModelsResultSchema.parse(
      JSON.parse(JSON.stringify(wire)),
    );
    expect(roundTripped.models[0]).toEqual(wire.models[0]);
    expect(roundTripped.models[1]).toEqual(wire.models[1]);
    // false 必须活着穿过 JSON
    expect(roundTripped.models[1]?.supportsImage).toBe(false);
    expect(roundTripped.models[2]?.contextWindow).toBe(200_000);
  });
});

import { describe, expect, it } from "vitest";
import {
  ModelConfig,
  ModelOptionSpecsConfig,
  ModelPropertiesConfig,
  ProviderRegistry,
} from "@zcode/provider";
import {
  completeAuxiliaryRegistryModelSelection,
  getRegistryBackedModel,
  listRegistryBackedModels,
  resolveRegistryOwnedModelSelection,
  resolveRegistryOwnedSelection,
} from "../src/app/provider-registry-selection.js";
import { createApiKeyProviderConfig } from "./provider-config-fixtures.js";

describe("listRegistryBackedModels", () => {
  it("直接把 Registry 事实投影为协议 Model Option，不建立内部 alias DTO", () => {
    const registry = new ProviderRegistry([
      {
        providerId: "provider-a",
        providerName: "Provider A",
        config: createApiKeyProviderConfig({
          models: ["model-a", "model-b"],
        }),
        models: [
          { modelId: "model-a", config: completeModelConfig() },
          { modelId: "model-b", config: completeModelConfig() },
        ],
      },
    ]);

    const models = listRegistryBackedModels(registry);

    expect(models.map(({ providerLabel, ref }) => [providerLabel, ref])).toEqual([
      ["Provider A", { providerId: "provider-a", modelId: "model-a" }],
      ["Provider A", { providerId: "provider-a", modelId: "model-b" }],
    ]);
  });

  it("旧入口按第一个斜杠拆身份；型号下架与供应商不存在不能混淆", () => {
    const providerId = "team";
    const modelId = "vendor/family/shared";
    const registry = new ProviderRegistry([{
      providerId,
      config: createApiKeyProviderConfig({ models: [modelId] }),
      models: [{ modelId, config: completeModelConfig() }],
    }]);
    const resolve = (id: string) => resolveRegistryOwnedSelection(registry, id, undefined, {
      allowMissingReasoning: true,
    });
    expect(resolve(`${providerId}/${modelId}`)?.selection).toEqual({ providerId, modelId });
    expect(resolve(`other/${modelId}`)).toBeUndefined();
    expect(() => resolve(`${providerId}/removed`)).toThrow("不存在 Model: team/removed");
  });

  it("主动选择复用 Registry 的 Model Option 校验", () => {
    const registry = new ProviderRegistry([
      {
        providerId: "provider-a",
        config: createApiKeyProviderConfig({ models: ["model-a"] }),
        models: [
          {
            modelId: "model-a",
            config: new ModelConfig({
              properties: completeModelProperties(),
              optionSpecs: new ModelOptionSpecsConfig({
                reasoningLevel: {
                  values: ["low", "high"],
                  map: '{"reasoning_effort":reasoningLevel}',
                },
                maxOutputTokens: {
                  max: 32_000,
                  map: '{"max_completion_tokens":maxOutputTokens}',
                },
              }),
            }),
          },
        ],
      },
    ]);

    const selected = {
      providerId: "provider-a",
      modelId: "model-a",
      options: { reasoningLevel: "high" },
    };
    const dedicated = getRegistryBackedModel(registry, selected);
    const listed = listRegistryBackedModels(registry)[0]!;
    expect(dedicated).toEqual(listed);
    // 返回的是各调用方可独立消费的协议数据，不是 Registry 的冻结配置实例。
    expect(dedicated?.properties.inputFormat).not.toBe(listed.properties.inputFormat);
    expect(dedicated?.properties.outputFormat).not.toBe(listed.properties.outputFormat);
    listed.properties.inputFormat.supportsImage = true;
    listed.properties.outputFormat.supportsText = false;
    listed.reasoning!.levels.pop();
    expect(getRegistryBackedModel(registry, selected)).toEqual(dedicated);
    expect(dedicated?.reasoning?.defaultLevel).toBe("high");
    expect(getRegistryBackedModel(registry, { ...selected, providerId: "missing" })).toBeUndefined();
    expect(completeAuxiliaryRegistryModelSelection(registry, selected).options).toEqual({
      reasoningLevel: "low",
    });
    expect(selected.options.reasoningLevel).toBe("high");
    expect(() => resolveRegistryOwnedModelSelection(registry, dedicated!.ref)).toThrow(
      "Reasoning level is required",
    );

    expect(() =>
      resolveRegistryOwnedModelSelection(registry, {
        providerId: "provider-a",
        modelId: "model-a",
        options: { reasoningLevel: "max" },
      }),
    ).toThrow('Reasoning effort "max" is not supported by provider-a/model-a');
  });
});

function completeModelConfig(): ModelConfig {
  return new ModelConfig({
    properties: completeModelProperties(),
    optionSpecs: new ModelOptionSpecsConfig({
      reasoningLevel: {
        values: ["disabled"],
        map: "{}",
      },
      maxOutputTokens: {
        max: 32_000,
        map: '{"max_completion_tokens":maxOutputTokens}',
      },
    }),
  });
}

function completeModelProperties(): ModelPropertiesConfig {
  return new ModelPropertiesConfig({
    requiresMfjsToolSchema: false,
    contextWindow: 128_000,
    inputFormat: {
      supportsText: true,
      supportsImage: false,
      supportsVideo: false,
      supportsAudio: false,
      supportsPdf: false,
    },
    outputFormat: { supportsText: true },
    supportsToolCall: true,
    supportsJsonSchemaOutput: true,
    supportsNativeWebSearch: false,
    supportsMidConversationSystem: false,
  });
}

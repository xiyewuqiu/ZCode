import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import { tsImport } from "tsx/esm/api";

const root = resolve(import.meta.dirname, "../..");
const { decodeZCodeBuiltinRelease } = await tsImport(
  pathToFileURL(resolve(root, "packages/provider-node/src/zcode-builtin-release.ts")).href,
  import.meta.url,
);

/**
 * 供应商模型名在配置规则里是正则匹配，写法差一点就会静默落到兜底 `.*`。
 *
 * 实际故障：deepseek 的视觉规则写成 `.*deepseek-v4[.-]1-flash.*`，只认带 `v` 的
 * `deepseek-v4.1-flash`。用户实际模型叫 `deepseek-4.1-flash`（无 v），于是匹配到
 * 通配兜底 `.*` 的 `supportsImage: false`，ZCode 把图片替换成
 * 「NO_VISION: [Image attachment omitted]」——模型本身能看图，但用户在界面上
 * 只看到「这个模型不支持图片」。
 *
 * 这类错误没有任何报错，只会表现成「模型能力突然变弱」，所以必须用测试钉住
 * 同一模型的所有常见命名写法。
 */

/** 同一模型的常见写法：带 v / 不带 v、点号 / 横杠。 */
const DEEPSEEK_FLASH_VARIANTS = [
  "deepseek-v4.1-flash",
  "deepseek-4.1-flash",
  "deepseek-v4-1-flash",
  "deepseek-4-1-flash",
];

const CONFIG_FILES = ["zcode-builtin.json", "zcode-builtin.test.json"];

async function resolveModel(filename, modelId) {
  const data = JSON.parse(await readFile(resolve(root, "config/provider", filename), "utf8"));
  const rules = decodeZCodeBuiltinRelease(data).config.modelConfigRules;
  const provider = data.config.providerConfigRules.templateRules.find(
    (entry) => entry.templateId === "tencent-tokenhub-cn",
  );
  if (!provider) throw new Error("tencent-tokenhub-cn 模板必须存在");
  return rules
    .resolve({
      providerId: "custom",
      templateId: provider.templateId,
      apiType: provider.config.api.type,
      baseUrl: provider.config.api.baseUrl,
      modelId,
    })
    .toJSON();
}

describe("deepseek 视觉能力的命名覆盖", () => {
  for (const filename of CONFIG_FILES) {
    test(`${filename}: 4.1 flash 的每种写法都识别为支持图片`, async () => {
      for (const modelId of DEEPSEEK_FLASH_VARIANTS) {
        const resolved = await resolveModel(filename, modelId);
        expect(
          resolved.properties?.inputFormat?.supportsImage,
          `${modelId} 必须支持图片输入；为 false 说明落到了通配兜底规则`,
        ).toBe(true);
      }
    });

    test(`${filename}: v4 pro 仍不支持图片（未被上面的放宽误伤）`, async () => {
      const resolved = await resolveModel(filename, "deepseek-v4-pro");
      expect(resolved.properties?.inputFormat?.supportsImage).toBe(false);
    });
  }
});

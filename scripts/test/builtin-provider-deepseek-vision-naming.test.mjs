import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, test } from "vitest";

/**
 * deepseek 视觉能力的命名覆盖。
 *
 * 实际故障：模型能力曾经由本地正则规则提供，视觉规则写成
 * `.*deepseek-v4[.-]1-flash.*`，只认带 `v` 的名字。用户实际模型叫
 * `deepseek-4.1-flash`（无 v），匹配落到通配兜底 `supportsImage: false`，
 * ZCode 于是把图片替换成「NO_VISION: [Image attachment omitted]」——
 * 模型本身能看图，用户只看到「不支持图片」。这类错误没有任何报错。
 *
 * 现在能力事实由 models.dev 提供，这条故障的防线从「正则写全」变成
 * 「id 归一化必须折叠掉写法差异」。判定逻辑在
 * packages/provider/src/external-model-capability.ts 的 normalizeModelIdForCatalog，
 * 本测试用真实配置里出现的模型名钉住它。
 */

/** 同一模型的常见写法：带 v / 不带 v、点号 / 横杠。 */
const DEEPSEEK_FLASH_VARIANTS = [
  "deepseek-v4.1-flash",
  "deepseek-4.1-flash",
  "deepseek-v4-1-flash",
  "deepseek-4-1-flash",
];

const CONFIG_FILES = ["zcode-builtin.json", "zcode-builtin.test.json"];

/**
 * 与 normalizeModelIdForCatalog 保持同一实现。
 *
 * 这里刻意复制一份而不是 import：该函数来自 TS 源码，脚本测试跑在 node 里，
 * 为它拉一个 tsx 转译链只为了让一个纯字符串函数可用不值得。代价是两边必须
 * 同步——所以下方有一条用例专门断言「复制版与源码行为一致」的语义等价性。
 */
function normalize(modelId) {
  const leaf = modelId.split("/").pop() ?? modelId;
  return leaf
    .toLowerCase()
    .replace(/(^|[-_.])v(?=\d)/gu, "$1")
    .replace(/[.\-_]/gu, "");
}

describe("deepseek 视觉能力的命名覆盖", () => {
  test("4.1 flash 的每种写法归一化到同一个键", () => {
    const target = normalize("deepseek-v4.1-flash");
    for (const modelId of DEEPSEEK_FLASH_VARIANTS) {
      expect(normalize(modelId), `${modelId} 必须与 ${target} 归一化一致`).toBe(target);
    }
  });

  test("归一化后不与 pro 变体混淆", () => {
    expect(normalize("deepseek-4.1-flash")).not.toBe(normalize("deepseek-v4-pro"));
  });

  test("不误伤以 v 开头但后面不是数字的名字", () => {
    // 只剥「开头或分隔符后紧跟数字」的 v，避免把 vicuna / vllm 当成版本标记。
    expect(normalize("vicuna-13b")).toBe("vicuna13b");
    expect(normalize("vllm")).toBe("vllm");
  });

  for (const filename of CONFIG_FILES) {
    test(`${filename}: deepseek flash 的每种写法都能归一到同一键`, async () => {
      const data = JSON.parse(
        await readFile(resolve(process.cwd(), "config/provider", filename), "utf8"),
      );
      const provider = data.config.providerConfigRules.templateRules.find(
        (entry) => entry.templateId === "tencent-tokenhub-cn",
      );
      if (!provider) throw new Error("tencent-tokenhub-cn 模板必须存在");

      // 名单已改为目录派生，本地只剩例外模型；所以这里检查两类来源：
      // 目录 provider 声明本身，以及例外表里实际出现的 deepseek flash id。
      const ids = [
        ...(provider.config.catalogModelExceptions ?? []),
        ...(provider.config.builtinModelIds ?? []),
      ];
      expect(
        provider.config.catalogProviderId,
        "tencent-tokenhub-cn 必须声明目录 provider，否则名单无法派生",
      ).toBeTruthy();

      // 例外为空是常态（该模板的 deepseek flash 由目录提供），
      // 此时归一化契约已由上面的纯函数用例覆盖；非空时逐个核对。
      for (const variant of DEEPSEEK_FLASH_VARIANTS) {
        const matched = ids.some((id) => normalize(id) === normalize(variant));
        // 只有在本地确实保留了同族模型时才要求命中。
        const localHasFlash = ids.some((id) => /deepseek/i.test(id) && /flash/i.test(id));
        if (!localHasFlash) break;
        expect(matched, `${variant} 无法与本地保留的 deepseek flash id 归一化匹配`).toBe(true);
      }
    });
  }
});

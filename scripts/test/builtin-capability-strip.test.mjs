import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 锁定「能力表已从 Built-in 配置剥离」这件事。
 *
 * 背景：这份 JSON 过去同时承担「连接语义」和「模型能力事实」两个职责，能力部分
 * 是社区共识的手抄副本，漏一条就静默降级（deepseek-4.1-flash 少了 v 前缀被判成
 * 不支持图片就是这条路）。现在能力事实由 models.dev 提供，本地只保留连接语义、
 * 在售名单和协议方言。
 *
 * 这个测试的唯一职责是**防回流**：谁要是又把 contextWindow / supportsImage /
 * reasoningLevel.values 手抄回 JSON，就说明能力事实出现了第二个来源，必须当场失败。
 * 它不测试能力值本身——那些值已经不在这个文件里了。
 */

const FILES = ["config/provider/zcode-builtin.json", "config/provider/zcode-builtin.test.json"];

/** 模型「能做什么」：必须来自 models.dev，不得本地维护。 */
const FORBIDDEN_PROPERTY_KEYS = [
  "contextWindow",
  "inputFormat",
  "outputFormat",
  "supportsToolCall",
  "supportsJsonSchemaOutput",
];

/** 协议方言与产品行为：外部目录给不出，必须本地保留。 */
const REQUIRED_LOCAL_PROPERTY_KEYS = ["supportsMidConversationSystem", "supportsNativeWebSearch"];

function loadRelease(file) {
  // 工程测试从仓库根执行；用 cwd 而不是 import.meta.url，避免测试文件移位后静默读错。
  return JSON.parse(readFileSync(resolve(process.cwd(), file), "utf8"));
}

describe.each(FILES)("Built-in 配置的能力剥离（%s）", (file) => {
  const release = loadRelease(file);

  it("不含任何本地维护的模型能力字段（全局兜底除外）", () => {
    const violations = [];
    for (const [group, rules] of Object.entries(release.config.modelConfigRules)) {
      rules.forEach((rule, index) => {
        // 全局兜底是唯一允许保留完整能力字段的规则：目录只覆盖在售模型，
        // 离线/目录改版/新模型刚发布时必须靠它让模型可执行。它由下一条用例单独校验。
        const isGlobalBaseline =
          rule.modelMatch === ".*" &&
          rule.templateId === undefined &&
          rule.providerId === undefined;
        if (isGlobalBaseline) return;
        const properties = rule.config?.properties;
        if (!properties) return;
        for (const key of FORBIDDEN_PROPERTY_KEYS) {
          if (key in properties)
            violations.push(
              `${group}[${index}] ${rule.modelMatch ?? rule.modelId}: properties.${key}`,
            );
        }
        if (rule.config?.optionSpecs?.reasoningLevel?.values) {
          violations.push(
            `${group}[${index}] ${rule.modelMatch ?? rule.modelId}: optionSpecs.reasoningLevel.values`,
          );
        }
        if (rule.config?.optionSpecs?.maxOutputTokens?.max) {
          violations.push(
            `${group}[${index}] ${rule.modelMatch ?? rule.modelId}: optionSpecs.maxOutputTokens.max`,
          );
        }
      });
    }
    expect(violations, `能力字段回流到本地配置：\n${violations.join("\n")}`).toEqual([]);
  });

  it("保留唯一一条全局兜底规则，且必填字段齐全", () => {
    // 目录只覆盖在售模型。离线、目录改版、模型刚发布这三种情况下，
    // 靠的就是这一条兜底——它必须能独立让模型可执行。
    const baselines = release.config.modelConfigRules.modelRules.filter(
      (rule) => rule.modelMatch === ".*" && rule.templateId === undefined,
    );
    expect(baselines).toHaveLength(1);
    const properties = baselines[0].config.properties;
    for (const key of ["contextWindow", "inputFormat", "outputFormat", "supportsToolCall"]) {
      expect(properties, `兜底规则缺少必填字段 ${key}`).toHaveProperty(key);
    }
    expect(properties.inputFormat.supportsText).toBe(true);
  });

  it("协议方言（.map）与产品行为字段一个都不能少", () => {
    // 这两类长得像元数据，最容易被「清理能力表」时误删：
    // .map 决定档位怎么编进请求体，产品行为字段决定 ZCode 自己的请求组装。
    const withMap = release.config.modelConfigRules.modelApiRules.filter(
      (rule) => rule.config?.optionSpecs?.reasoningLevel?.map !== undefined,
    );
    expect(withMap.length).toBeGreaterThan(0);

    const modelRules = release.config.modelConfigRules.modelRules;
    const baseline = modelRules.find((rule) => rule.modelMatch === ".*");
    expect(baseline).toBeDefined();
    for (const key of REQUIRED_LOCAL_PROPERTY_KEYS) {
      expect(baseline.config.properties, `兜底规则丢了产品行为字段 ${key}`).toHaveProperty(key);
    }
  });

  it("名单来源是目录派生，本地只剩产品身份与例外", () => {
    // 名单不再本地维护：每个模板声明「对应目录里哪个 provider」，
    // 本地只留目录尚未收录的例外模型。
    //
    // 这条用例守的是「不许回退成手工全量枚举」——如果谁又往 builtinModelIds
    // 里塞一份长名单，说明有人重新开始手抄上游，那就该当场失败。
    const templates = release.config.providerConfigRules.templateRules;
    expect(templates.length).toBeGreaterThan(0);

    const withCatalog = templates.filter((rule) => Boolean(rule.config?.catalogProviderId));
    const withoutCatalog = templates.filter((rule) => !rule.config?.catalogProviderId);
    // 目录里没有对应 provider 的模板（如 qwen-token-plan-team-cn）只能留本地名单，
    // 这类模板必须用例外表显式说明，不能悄悄留一份全量名单。
    expect(withCatalog.length + withoutCatalog.length).toBe(templates.length);
    expect(withCatalog.length).toBeGreaterThan(0);

    for (const rule of withoutCatalog) {
      const exceptions = rule.config?.catalogModelExceptions ?? [];
      expect(
        exceptions.length,
        `${rule.templateId} 没有 catalogProviderId，必须用 catalogModelExceptions 说明在售模型`,
      ).toBeGreaterThan(0);
    }

    // 手工全量枚举的回归防线：单个模板的本地名单不应该再是长列表。
    const oversized = templates.filter((rule) => (rule.config?.builtinModelIds ?? []).length > 10);
    expect(
      oversized.map((rule) => rule.templateId),
      "这些模板的 builtinModelIds 又变长了，说明名录回退成了手工维护",
    ).toEqual([]);

    const disabled = release.config.modelConfigRules.templateModelRules.filter(
      (rule) => rule.config?.enabled === false,
    );
    expect(disabled.length).toBeGreaterThan(0);
  });
});

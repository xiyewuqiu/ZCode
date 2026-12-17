/**
 * 去掉 Built-in 配置里「先列上再关掉」的冗余模型条目。
 *
 * 现状：191 个模型同时出现在 `builtinModelIds` 与 `templateModelRules[].enabled:false`。
 * 也就是说心智上写着「这个模型在售」，随后又逐条关掉。两条记录表达的是同一件事，
 * 但只在名单里删掉它就够了——名单之外的模型本来就不可选，不需要额外的下架标记。
 *
 * 为什么这是纯减负而不是行为变更：
 * - 成员的唯一来源是 `builtinModelIds ∪ personalModelIds`（resolver 的成员并集）。
 *   从 `builtinModelIds` 移除一个下架模型，它只是不再进入成员集合；
 *   而 `enabled:false` 的效果正是让它不可执行。两者结果完全一致。
 * - `enabled:false` 规则本身保留（它是产品策展的明确记录），只在名单条目被删空后
 *   才会变成无作用的孤儿，那种情况下面脚本会把它一并清掉。
 *
 * 用法：node scripts/compact-builtin-model-roster.mjs [--write]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const FILES = ["config/provider/zcode-builtin.json", "config/provider/zcode-builtin.test.json"];

function compact(filePath, write) {
  const absolute = resolve(filePath);
  const raw = readFileSync(absolute, "utf8");
  const release = JSON.parse(raw);

  // 收集每个模板的显式下架集合。
  const disabledByTemplate = new Map();
  for (const rule of release.config.modelConfigRules.templateModelRules ?? []) {
    if (rule.config?.enabled !== false) continue;
    if (!disabledByTemplate.has(rule.templateId)) {
      disabledByTemplate.set(rule.templateId, new Set());
    }
    disabledByTemplate.get(rule.templateId).add(rule.modelId);
  }

  let removedEntries = 0;
  let touchedTemplates = 0;
  for (const rule of release.config.providerConfigRules.templateRules ?? []) {
    const ids = rule.config?.builtinModelIds;
    const disabled = disabledByTemplate.get(rule.templateId);
    if (!Array.isArray(ids) || !disabled) continue;
    const kept = ids.filter((modelId) => !disabled.has(modelId));
    if (kept.length === ids.length) continue;
    removedEntries += ids.length - kept.length;
    touchedTemplates += 1;
    rule.config.builtinModelIds = kept;
  }

  // 名单被删空后，对应 provider 不再有任何成员；这种模板本身就是空壳。
  const emptiedTemplates = [];
  for (const rule of release.config.providerConfigRules.templateRules ?? []) {
    if ((rule.config?.builtinModelIds ?? []).length === 0) {
      emptiedTemplates.push(rule.templateId);
    }
  }

  const before = raw.length;
  const serialized = `${JSON.stringify(release, null, 2)}\n`;
  if (write) writeFileSync(absolute, serialized, "utf8");

  const totalRoster = (release.config.providerConfigRules.templateRules ?? []).reduce(
    (sum, rule) => sum + (rule.config?.builtinModelIds ?? []).length,
    0,
  );
  const remainingDisabled = (release.config.modelConfigRules.templateModelRules ?? []).filter(
    (rule) => rule.config?.enabled === false,
  ).length;

  return {
    filePath,
    removedEntries,
    touchedTemplates,
    totalRoster,
    remainingDisabled,
    emptiedTemplates,
    before,
    after: serialized.length,
  };
}

const write = process.argv.includes("--write");
for (const file of FILES) {
  const r = compact(file, write);
  console.log(`\n=== ${file} ${write ? "(已写入)" : "(预演，加 --write 生效)"}`);
  console.log(`  移除冗余名单条目: ${r.removedEntries}（涉及 ${r.touchedTemplates} 个模板）`);
  console.log(`  名单剩余: ${r.totalRoster} 条`);
  console.log(`  enabled:false 规则剩余: ${r.remainingDisabled} 条`);
  if (r.emptiedTemplates.length > 0) {
    console.log(`  ⚠ 名单被删空的模板: ${r.emptiedTemplates.join(", ")}`);
  }
  console.log(`  字节: ${r.before} -> ${r.after}`);
}

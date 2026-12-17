/**
 * 校验「名单压缩」不改变任何模型的可选性。
 *
 * 背景：191 个模型同时出现在 `builtinModelIds` 与 `enabled:false`。名单压缩把它们
 * 从名单里删掉，只留下 `enabled:false`。逻辑上等价（成员集合缩小一个本来就被关掉的
 * 模型），但「逻辑上等价」不算证据——这里按真实解析结果逐模型对比。
 *
 * 判定标准：对每一个 (providerId, modelId)，压缩前后的「是否可执行」必须完全一致。
 *
 * 用法：node scripts/verify-builtin-roster-compaction.mjs
 * 需要先准备压缩前的版本：git show <commit>:config/provider/zcode-builtin.json
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const FILES = ["config/provider/zcode-builtin.json", "config/provider/zcode-builtin.test.json"];

/** 取压缩前的版本：HEAD~1 是应用压缩之前的提交。 */
function readPrevious(filePath) {
  const raw = execFileSync("git", ["show", `HEAD:${filePath}`], { encoding: "utf8" });
  return JSON.parse(raw);
}

/**
 * 从 JSON 推演每个 provider 的可选模型集合。
 *
 * 只复刻与本次改动相关的两条规则，不重建整个 resolver：
 * - 成员 = templateRules[].config.builtinModelIds（去重）；
 * - enabled:false 的 templateModelRules 让该模型不可执行。
 * 上一次校验已经证明能力字段与连接语义不在这两条规则里，所以这个投影足够判定等价性。
 */
function selectableModels(release) {
  const disabled = new Set(
    (release.config.modelConfigRules.templateModelRules ?? [])
      .filter((rule) => rule.config?.enabled === false)
      .map((rule) => `${rule.templateId}\u0000${rule.modelId}`),
  );
  const result = new Map();
  for (const rule of release.config.providerConfigRules.templateRules ?? []) {
    const templateId = rule.templateId;
    const enabled = [];
    for (const modelId of rule.config?.builtinModelIds ?? []) {
      if (!disabled.has(`${templateId}\u0000${modelId}`)) enabled.push(modelId);
    }
    result.set(templateId, enabled.sort());
  }
  return result;
}

let failures = 0;
for (const file of FILES) {
  const previous = selectableModels(readPrevious(file));
  const current = selectableModels(JSON.parse(readFileSync(file, "utf8")));

  console.log(`\n=== ${file}`);

  // 模板集合本身不能变（删空模板是另一个决策，不该由压缩脚本顺带做）
  const prevTemplates = [...previous.keys()].sort();
  const currTemplates = [...current.keys()].sort();
  if (JSON.stringify(prevTemplates) !== JSON.stringify(currTemplates)) {
    console.error("  ❌ 模板集合发生变化");
    failures += 1;
  } else {
    console.log(`  ✅ 模板集合未变：${prevTemplates.length} 个`);
  }

  let compared = 0;
  const diffs = [];
  for (const templateId of prevTemplates) {
    const before = previous.get(templateId) ?? [];
    const after = current.get(templateId) ?? [];
    compared += before.length;
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      diffs.push(
        `${templateId}: 过去可选 [${before.join(", ")}] → 现在 [${after.join(", ")}]`,
      );
    }
  }

  if (diffs.length > 0) {
    console.error(`  ❌ ${diffs.length} 个模板的可选集合不同：`);
    for (const line of diffs.slice(0, 10)) console.error(`       ${line}`);
    failures += 1;
  } else {
    console.log(`  ✅ 全部 ${compared} 个模型的可选性完全一致`);
  }
}

if (failures > 0) {
  console.error(`\n❌ 共 ${failures} 项校验失败`);
  process.exitCode = 1;
} else {
  console.log("\n✅ 名单压缩未改变任何模型的可选性");
}

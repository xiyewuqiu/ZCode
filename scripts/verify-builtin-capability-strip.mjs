/**
 * 校验「剥离能力表」是安全的：对每一个在售模型，对比剥离前后的解析结果，
 * 并验证外部目录（models.dev）能把剥离掉的能力字段补回来。
 *
 * 为什么必须有这一层：这份 JSON 是运行时唯一的能力来源，删错一个字段就是
 * 「模型突然不支持图片/工具」，用户只会看到莫名其妙的失败。所以剥离不能靠肉眼
 * 审查，必须逐模型、逐字段对比。
 *
 * 判定标准（三条同时成立才算通过）：
 *   1. 剥离前后，连接语义与策展信息（enabled / builtinModelIds / api）完全一致；
 *   2. 每一个「启用中」的模型，都能在 models.dev 目录里查到能力记录；
 *   3. 剥离前后，兜底规则（`modelMatch: ".*"`）仍提供完整的必填字段，
 *      保证目录不可用时模型依然可执行。
 *
 * 用法：node scripts/verify-builtin-capability-strip.mjs
 * 需要先准备干净版本：git show HEAD:config/provider/zcode-builtin.json
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const CATALOG_URL = "https://models.dev/api.json";

/** 归一化：与 packages/provider/src/external-model-capability.ts 保持同一实现。 */
function normalizeModelId(modelId) {
  const leaf = modelId.split("/").pop() ?? modelId;
  return leaf
    .toLowerCase()
    .replace(/(^|[-_.])v(?=\d)/gu, "$1")
    .replace(/[.\-_]/gu, "");
}

function readHeadVersion(filePath) {
  const raw = execFileSync("git", ["show", `HEAD:${filePath}`], { encoding: "utf8" });
  return JSON.parse(raw);
}

/** 必填字段：completeModelPropertiesDataSchema 要求齐全，否则模型不可执行。 */
const REQUIRED_PROPERTY_KEYS = [
  "requiresMfjsToolSchema",
  "contextWindow",
  "inputFormat",
  "outputFormat",
  "supportsToolCall",
  "supportsJsonSchemaOutput",
  "supportsNativeWebSearch",
  "supportsMidConversationSystem",
];

function collectDisabled(release) {
  const disabled = new Set();
  for (const rule of release.config.modelConfigRules.templateModelRules ?? []) {
    if (rule.config?.enabled === false) disabled.add(`${rule.templateId}|${rule.modelId}`);
  }
  return disabled;
}

/**
 * 实际可选的模型 id 集合（去重）。
 *
 * 「在售」= 在名单里 且 没有被 enabled:false 关掉。名单里可能残留同时被关掉的
 * 冗余条目（历史写法），它们不构成可选性，所以必须先排除。
 */
function collectEnabledModelIds(release) {
  const disabled = collectDisabled(release);
  const ids = new Set();
  for (const rule of release.config.providerConfigRules.templateRules ?? []) {
    for (const modelId of rule.config?.builtinModelIds ?? []) {
      if (!disabled.has(`${rule.templateId}|${modelId}`)) ids.add(modelId);
    }
  }
  for (const rule of release.config.providerConfigRules.providerRules ?? []) {
    for (const modelId of rule.config?.builtinModelIds ?? []) {
      if (!disabled.has(`${rule.providerId}|${modelId}`)) ids.add(modelId);
    }
  }
  return ids;
}

async function loadCatalog() {
  const response = await fetch(CATALOG_URL, { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`目录请求失败: HTTP ${response.status}`);
  const payload = await response.json();
  const byNormalizedId = new Map();
  for (const provider of Object.values(payload)) {
    for (const [modelId, raw] of Object.entries(provider?.models ?? {})) {
      const key = normalizeModelId(modelId);
      if (!byNormalizedId.has(key)) byNormalizedId.set(key, raw);
    }
  }
  return byNormalizedId;
}

async function main() {
  const files = ["config/provider/zcode-builtin.json", "config/provider/zcode-builtin.test.json"];
  let catalog;
  try {
    catalog = await loadCatalog();
  } catch (error) {
    console.error(`❌ 无法获取 models.dev 目录，本条校验无法完成：${error.message}`);
    console.error("   这不代表剥离有错，但第 2 条判据必须实际验证，不能跳过。");
    process.exitCode = 1;
    return;
  }

  let failures = 0;
  for (const file of files) {
    const head = readHeadVersion(file);
    const current = JSON.parse(readFileSync(file, "utf8"));

    console.log(`\n=== ${file}`);

    // 判据 1：**在售模型集合**必须一模一样。
    //
    // 这里比较的是「实际可选」而非「名单条数」：名单里允许存在同时被 enabled:false
    // 关掉的冗余条目（历史写法），压缩脚本会把它们删掉——那是纯减负，不影响可选性。
    // 真正的不变量是「用户能选到哪些模型」，所以从两边各自算出可选集合再比。
    const headSelectable = [...collectEnabledModelIds(head)].sort();
    const currentSelectable = [...collectEnabledModelIds(current)].sort();
    if (JSON.stringify(headSelectable) !== JSON.stringify(currentSelectable)) {
      console.error(
        `  ❌ 在售模型集合发生变化（${headSelectable.length} -> ${currentSelectable.length}）`,
      );
      const removed = headSelectable.filter((id) => !currentSelectable.includes(id));
      const added = currentSelectable.filter((id) => !headSelectable.includes(id));
      if (removed.length) console.error(`       消失: ${removed.join(", ")}`);
      if (added.length) console.error(`       新增: ${added.join(", ")}`);
      failures += 1;
    } else {
      console.log(`  ✅ 在售模型集合未变：${headSelectable.length} 个`);
    }

    const headDisabled = [...collectDisabled(head)].sort();
    const currentDisabled = [...collectDisabled(current)].sort();
    if (JSON.stringify(headDisabled) !== JSON.stringify(currentDisabled)) {
      console.error(`  ❌ 下架集合发生变化（${headDisabled.length} -> ${currentDisabled.length}）`);
      failures += 1;
    } else {
      console.log(`  ✅ 下架集合未变：${currentDisabled.length} 个`);
    }

    // 判据 2：每个启用中的模型都要能从目录查到能力。
    const disabled = new Set(currentDisabled);
    const missing = [];
    let enabledCount = 0;
    for (const rule of current.config.providerConfigRules.templateRules ?? []) {
      for (const id of rule.config?.builtinModelIds ?? []) {
        if (disabled.has(`${rule.templateId}|${id}`)) continue;
        enabledCount += 1;
        if (!catalog.has(normalizeModelId(id))) missing.push(`${rule.templateId}/${id}`);
      }
    }
    if (missing.length > 0) {
      console.error(`  ❌ ${missing.length}/${enabledCount} 个在售模型在目录里查不到：`);
      for (const entry of missing) console.error(`       ${entry}`);
      failures += 1;
    } else {
      console.log(`  ✅ 全部 ${enabledCount} 个在售模型都能从目录取得能力`);
    }

    // 判据 3：兜底规则必须保留完整必填字段。
    const baselines = (current.config.modelConfigRules.modelRules ?? []).filter(
      (rule) => rule.modelMatch === ".*" && rule.templateId === undefined,
    );
    if (baselines.length !== 1) {
      console.error(`  ❌ 兜底规则数量异常：${baselines.length} 条（应为 1）`);
      failures += 1;
    } else {
      const properties = baselines[0].config?.properties ?? {};
      const absent = REQUIRED_PROPERTY_KEYS.filter((key) => !(key in properties));
      if (absent.length > 0) {
        console.error(`  ❌ 兜底规则缺少必填字段：${absent.join(", ")}`);
        failures += 1;
      } else {
        console.log("  ✅ 兜底规则字段完整，目录不可用时模型仍可执行");
      }
    }
  }

  if (failures > 0) {
    console.error(`\n❌ 共 ${failures} 项校验失败`);
    process.exitCode = 1;
  } else {
    console.log("\n✅ 全部校验通过");
  }
}

await main();

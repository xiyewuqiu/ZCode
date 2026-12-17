/**
 * 从 zcode-builtin 配置中剥离「模型能力元数据」，只保留连接语义与产品策展信息。
 *
 * 为什么要这么干：这份 JSON 里的 contextWindow / supportsImage / reasoningLevel.values
 * 是「社区共识的手抄副本」。上游发一个新模型就要手工补规则，漏一条就静默降级——
 * deepseek-4.1-flash 因为少一个 v 前缀被判成不支持图片，就是这条路线的必然结果。
 * 能力事实改由 models.dev 提供（见 packages/provider/src/external-model-capability.ts），
 * 本文件只负责三件本地才有答案的事：
 *   1. 连接语义：api.type / api.baseUrl / access / logo；
 *   2. 产品策展：哪些模型在售（builtinModelIds）、哪些显式下架（enabled:false）；
 *   3. 协议方言：optionSpecs.*.map（把档位翻译成请求体字段），这是任何外部目录都给不出的。
 *
 * 保留 vs 删除的判据（逐字段，不做整体猜测）：
 *   删除：properties.contextWindow / inputFormat.* / outputFormat.* /
 *         supportsToolCall / supportsJsonSchemaOutput，
 *         optionSpecs.reasoningLevel.values / optionSpecs.maxOutputTokens.max
 *   保留：enabled、properties.requiresMfjsToolSchema、supportsMidConversationSystem、
 *         supportsNativeWebSearch、optionSpecs.*.map（全部 .map 一律不动）
 *
 * 用法：node scripts/strip-builtin-model-capabilities.mjs [--write]
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const FILES = ["config/provider/zcode-builtin.json", "config/provider/zcode-builtin.test.json"];

/** 能力字段：模型「能做什么」，由 models.dev 提供。 */
const CAPABILITY_PROPERTY_KEYS = [
  "contextWindow",
  "inputFormat",
  "outputFormat",
  "supportsToolCall",
  "supportsJsonSchemaOutput",
];

/** 产品适配字段：描述 ZCode 自己的请求行为，外部目录无法提供，必须本地保留。 */
const RETAINED_PROPERTY_KEYS = [
  "requiresMfjsToolSchema",
  "supportsMidConversationSystem",
  "supportsNativeWebSearch",
];

/**
 * 剥离单个 ModelConfig 数据块的能力字段。
 *
 * 只动「已知是能力」的键，其余原样保留：这份文件里混着协议方言（.map）和产品行为
 * （supportsMidConversationSystem），它们长得像元数据但绝不是外部目录能替代的东西。
 *
 * `retainBaseline` 为 true 时整块跳过：全局兜底规则（`modelMatch: ".*"`）必须保留完整
 * 能力字段。原因是 `completeModelPropertiesDataSchema` 要求 inputFormat / supportsToolCall
 * 等字段齐全，缺一个模型就不可执行。目录只覆盖在售模型，兜底必须能独立活下来——
 * 离线、目录改版、模型刚发布这三种情况下，靠的就是这一条。
 */
function stripConfig(config, retainBaseline) {
  if (retainBaseline) return { config, changed: false };
  if (!config || typeof config !== "object") return { config, changed: false };
  const next = { ...config };
  let changed = false;

  if (next.properties && typeof next.properties === "object") {
    const properties = { ...next.properties };
    for (const key of CAPABILITY_PROPERTY_KEYS) {
      if (key in properties) {
        delete properties[key];
        changed = true;
      }
    }
    // 保留字段做一次断言式检查：如果有人把能力键和产品行为键搞混，
    // 这里会直接抛错，而不是悄悄删掉 ZCode 自己的请求行为。
    for (const key of RETAINED_PROPERTY_KEYS) {
      if (CAPABILITY_PROPERTY_KEYS.includes(key)) {
        throw new Error(`字段 ${key} 同时被列为能力键与保留键，分类自相矛盾`);
      }
    }
    if (Object.keys(properties).length > 0) next.properties = properties;
    else delete next.properties;
  }

  if (next.optionSpecs && typeof next.optionSpecs === "object") {
    const optionSpecs = { ...next.optionSpecs };
    // reasoningLevel.values 是档位清单（能力）；reasoningLevel.map 是请求方言，保留。
    if (optionSpecs.reasoningLevel && typeof optionSpecs.reasoningLevel === "object") {
      const reasoningLevel = { ...optionSpecs.reasoningLevel };
      if ("values" in reasoningLevel) {
        delete reasoningLevel.values;
        changed = true;
      }
      if (Object.keys(reasoningLevel).length > 0) optionSpecs.reasoningLevel = reasoningLevel;
      else delete optionSpecs.reasoningLevel;
    }
    // maxOutputTokens.max 是上限（能力）；maxOutputTokens.map 同理保留。
    if (optionSpecs.maxOutputTokens && typeof optionSpecs.maxOutputTokens === "object") {
      const maxOutputTokens = { ...optionSpecs.maxOutputTokens };
      if ("max" in maxOutputTokens) {
        delete maxOutputTokens.max;
        changed = true;
      }
      if (Object.keys(maxOutputTokens).length > 0) optionSpecs.maxOutputTokens = maxOutputTokens;
      else delete optionSpecs.maxOutputTokens;
    }
    if (Object.keys(optionSpecs).length > 0) next.optionSpecs = optionSpecs;
    else delete next.optionSpecs;
  }

  return { config: next, changed };
}

/**
 * 剥离一条规则。规则剥离后只剩 `modelMatch`/`templateId` 等匹配键时，
 * 它对能力与请求都没有任何作用（既没有 enabled，也没有 map），应当整条删除——
 * 留着只会让下一次维护者以为它有意义。
 */
function stripRule(rule, keepWhenEmpty, retainBaseline) {
  if (!rule || typeof rule !== "object") return { rule, changed: false, drop: false };
  const { config, changed } = stripConfig(rule.config, retainBaseline);
  if (!changed) return { rule, changed: false, drop: false };
  const empty = !config || Object.keys(config).length === 0;
  if (empty && !keepWhenEmpty) return { rule: null, changed: true, drop: true };
  return { rule: { ...rule, config }, changed: true, drop: false };
}

/** 全局兜底：匹配所有模型、不带站点/协议限定，是「目录不可用时的最后一层」。 */
function isGlobalBaseline(rule) {
  return (
    rule?.modelMatch === ".*" &&
    rule?.templateId === undefined &&
    rule?.providerId === undefined &&
    rule?.baseUrlMatch === undefined
  );
}

function stripFile(filePath, write) {
  const absolute = resolve(filePath);
  const raw = readFileSync(absolute, "utf8");
  const release = JSON.parse(raw);
  const groups = release.config?.modelConfigRules;
  if (!groups) throw new Error(`${filePath}: 缺少 modelConfigRules`);

  const report = [];
  for (const [groupName, rules] of Object.entries(groups)) {
    if (!Array.isArray(rules)) continue;
    // templateModelRules / builtinProviderModelRules 的 config 只有 enabled，剥离后不变；
    // 其余三组剥离后若为空则整条无意义。
    const keepWhenEmpty =
      groupName === "templateModelRules" || groupName === "builtinProviderModelRules";
    const kept = [];
    let dropped = 0;
    let changed = 0;
    let baselines = 0;
    for (const rule of rules) {
      const retainBaseline = isGlobalBaseline(rule);
      if (retainBaseline) baselines += 1;
      const result = stripRule(rule, keepWhenEmpty, retainBaseline);
      if (result.changed) changed += 1;
      if (result.drop) dropped += 1;
      else kept.push(result.rule);
    }
    groups[groupName] = kept;
    report.push({
      groupName,
      before: rules.length,
      after: kept.length,
      changed,
      dropped,
      baselines,
    });
  }

  const before = raw.length;
  const serialized = `${JSON.stringify(release, null, 2)}\n`;
  if (write) writeFileSync(absolute, serialized, "utf8");
  const after = serialized.length;
  return { filePath, report, before, after };
}

const write = process.argv.includes("--write");
let totalBefore = 0;
let totalAfter = 0;
for (const file of FILES) {
  const { report, before, after } = stripFile(file, write);
  totalBefore += before;
  totalAfter += after;
  console.log(`\n=== ${file} ${write ? "(已写入)" : "(预演，加 --write 生效)"}`);
  for (const row of report) {
    console.log(
      `  ${row.groupName.padEnd(26)} ${String(row.before).padStart(4)} -> ${String(row.after).padStart(4)}` +
        `  剥离=${String(row.changed).padStart(4)} 删除条目=${String(row.dropped).padStart(4)}` +
        (row.baselines > 0 ? ` 保留兜底=${row.baselines}` : ""),
    );
  }
}
console.log(
  `\n总计字节: ${totalBefore} -> ${totalAfter}  (减少 ${(((totalBefore - totalAfter) / totalBefore) * 100).toFixed(1)}%)`,
);

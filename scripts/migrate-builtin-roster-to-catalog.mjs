/**
 * 把 Built-in 配置里的在售名单从「手工全量枚举」改成「目录派生 + 例外」。
 *
 * 背景：`builtinModelIds` 是手抄的上游模型表，171 条在售模型全靠人维护。
 * 上游发新模型就得有人改 JSON，改慢了用户就看不到。现在名单由 models.dev 派生，
 * 本地只保留目录还没收录的那几条例外。
 *
 * 迁移规则：
 * 1. 每个模板写 `catalogProviderId`（产品身份：该模板对应目录里哪个 provider）；
 * 2. `builtinModelIds` 里**目录查不到**的模型搬进 `catalogModelExceptions`；
 * 3. `builtinModelIds` 本身清空——它不再是名单来源。
 *
 * 为什么不是无脑清空：有 27 个模型目录里确实没有（trial/预览/区域独家）。
 * 直接清空等于把它们从产品里删掉，那是功能损失而不是减负。
 *
 * 用法：node scripts/migrate-builtin-roster-to-catalog.mjs [--write]
 * 需要网络：会读取 models.dev 目录判断哪些模型能派生。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { tsImport } from "tsx/esm/api";

const root = resolve(import.meta.dirname, "..");
const FILES = ["config/provider/zcode-builtin.json", "config/provider/zcode-builtin.test.json"];
const CATALOG_URL = "https://models.dev/api.json";

const {
  buildCatalogBaseUrlIndex,
  deriveSelectableModelIds,
  resolveCatalogProviderId,
  DEFAULT_CATALOG_PROVIDER_BY_TEMPLATE,
} = await tsImport(
  pathToFileURL(resolve(root, "packages/provider/src/model-roster-derivation.ts")).href,
  import.meta.url,
);

// 归一化住在能力模块里（它是「同一个模型不同写法」的匹配契约），
// 名单派生复用它，避免两处各写一份归一化规则。
const { normalizeModelIdForCatalog } = await tsImport(
  pathToFileURL(resolve(root, "packages/provider/src/external-model-capability.ts")).href,
  import.meta.url,
);

async function loadCatalog() {
  // 支持从本地文件读：目录抓取偶发被中断（HTTP/2 连接重置），迁移脚本不该因此
  // 变成不可复现的操作。CI 与离线环境同样只能用本地快照。
  const fromFile = process.argv.find((arg) => arg.startsWith("--catalog-file="));
  if (fromFile) {
    const path = fromFile.slice("--catalog-file=".length);
    return JSON.parse(readFileSync(resolve(root, path), "utf8"));
  }
  const response = await fetch(CATALOG_URL, { headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`目录请求失败: HTTP ${response.status}`);
  return response.json();
}

const catalog = await loadCatalog();
const baseUrlIndex = buildCatalogBaseUrlIndex(catalog);

const write = process.argv.includes("--write");
let totalExceptions = 0;

for (const file of FILES) {
  const absolute = resolve(root, file);
  const raw = readFileSync(absolute, "utf8");
  const release = JSON.parse(raw);

  // 显式下架的模型不参与名单（它们本来就不该出现）。
  const disabled = new Set(
    (release.config.modelConfigRules.templateModelRules ?? [])
      .filter((rule) => rule.config?.enabled === false)
      .map((rule) => `${rule.templateId}\u0000${rule.modelId}`),
  );

  const rows = [];
  for (const rule of release.config.providerConfigRules.templateRules ?? []) {
    const templateId = rule.templateId;
    const local = (rule.config?.builtinModelIds ?? []).filter(
      (modelId) => !disabled.has(`${templateId}\u0000${modelId}`),
    );

    const catalogProviderId = resolveCatalogProviderId({
      explicitCatalogProviderId: DEFAULT_CATALOG_PROVIDER_BY_TEMPLATE[templateId],
      baseUrl: rule.config?.api?.baseUrl,
      baseUrlIndex,
      catalog,
    });

    if (!catalogProviderId) {
      // 目录里没有对应 provider：整个名单只能留在本地。
      rule.config.catalogModelExceptions = local;
      rule.config.builtinModelIds = [];
      totalExceptions += local.length;
      rows.push({ templateId, catalogProviderId: "(none)", kept: local.length, derived: 0 });
      continue;
    }

    const derived = deriveSelectableModelIds(catalog[catalogProviderId]);
    const derivedNormalized = new Set(derived.map(normalizeModelIdForCatalog));
    const exceptions = local.filter(
      (modelId) => !derivedNormalized.has(normalizeModelIdForCatalog(modelId)),
    );

    rule.config.catalogProviderId = catalogProviderId;
    rule.config.catalogModelExceptions = exceptions;
    rule.config.builtinModelIds = [];
    totalExceptions += exceptions.length;
    rows.push({
      templateId,
      catalogProviderId,
      kept: exceptions.length,
      derived: derived.length,
    });
  }

  const serialized = `${JSON.stringify(release, null, 2)}\n`;
  if (write) writeFileSync(absolute, serialized, "utf8");

  console.log(`\n=== ${file} ${write ? "(已写入)" : "(预演，加 --write 生效)"}`);
  for (const row of rows) {
    const moved = row.kept > 0 ? `  例外=${row.kept}` : "";
    console.log(
      `  ${row.templateId.padEnd(32)} -> ${String(row.catalogProviderId).padEnd(28)} 派生=${String(row.derived).padStart(3)}${moved}`,
    );
  }
  console.log(`  字节: ${raw.length} -> ${serialized.length}`);
}

console.log(`\n例外总数（两个文件合计）: ${totalExceptions}`);

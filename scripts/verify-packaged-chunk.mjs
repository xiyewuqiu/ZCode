/**
 * 从打包后的 app.asar 里抽出 renderer chunk，核对新 UI 代码真实存在。
 *
 * 为什么要做到这一层：会话里出现过「旧 win-unpacked 被打进新安装包」的事故，
 * 所以「构建成功」不能作为证据。这里直接读最终用户会拿到的那个 asar，
 * 把它里面的 chunk 抽出来，在编译后的 JS 里查找新 UI 的字符串常量。
 *
 * 用法：node scripts/verify-packaged-chunk.mjs
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";

const root = resolve(import.meta.dirname, "..");
const archive = join(root, "packages/desktop/dist/win-unpacked/resources/app.asar");

if (!existsSync(archive)) {
  console.error(`❌ 找不到 asar：${archive}`);
  process.exit(1);
}

const require = createRequire(import.meta.url);
const asar = require("@electron/asar");

const files = asar.listPackage(archive);

/**
 * listPackage 在 Windows 返回 `\out\renderer\...` 形式；asar 内部按 header 的
 * 层级查找，接受「去掉单个前导分隔符、保留反斜杠分隔」的形式。
 * 转成正斜杠反而查不到——这是 asar 实现细节，不是我们的路径错误。
 */
function toAsarPath(entry) {
  return entry.replace(/^[\\/]/u, "");
}

// i18n 文案与设置页 UI 分属不同 chunk：文案在 IntlProvider，组件在 SettingsPageContent。
// 两边都要查——只查一个会得到假阴性（这次就踩过：文案不在设置页 chunk 里）。
const CHUNK_PATTERNS = [
  { label: "i18n 文案", pattern: /renderer[\\/]assets[\\/]IntlProvider.*\.js$/u },
  { label: "设置页 UI", pattern: /renderer[\\/]assets[\\/]SettingsPageContent.*\.js$/u },
];

const chunks = CHUNK_PATTERNS.map(({ label, pattern }) => {
  const entry = files.find((f) => pattern.test(f));
  return entry ? { label, entry } : null;
}).filter(Boolean);

if (chunks.length === 0) {
  console.error("❌ asar 里找不到 renderer chunk");
  process.exit(1);
}

console.log(`asar: ${archive}`);
for (const chunk of chunks) console.log(`  ${chunk.label}: ${chunk.entry}`);
console.log("");

/**
 * 在编译后的代码里查找这些字符串。
 *
 * 必须是**用户可见文案或对外契约字符串**：变量名会被 minify（查变量名必然假阴性），
 * 而中文文案与 JSX 属性值会以字符串字面量保留下来。
 */
const MARKERS = [
  // i18n 文案（在 IntlProvider chunk）
  ["搜索框占位符", "搜索模型", "i18n 文案"],
  ["搜索无结果空态", "没有匹配的模型", "i18n 文案"],
  ["汇总计数模板", "共 {total} 个", "i18n 文案"],
  ["图片徽标文案", "图片", "i18n 文案"],
  ["拉取模型面板标题", "远程模型列表", "i18n 文案"],
  // 组件结构（在设置页 chunk）：JSX 属性值保留为字符串字面量
  ["行级锚点 data-model-id", "data-model-id", "设置页 UI"],
];

let total = 0;
let missingTotal = 0;
for (const { label, entry } of chunks) {
  let text;
  try {
    text = asar.extractFile(archive, toAsarPath(entry)).toString("utf8");
  } catch (error) {
    console.error(`❌ 读取失败 ${entry}: ${error.message}`);
    process.exitCode = 1;
    continue;
  }
  console.log(`${label}  (${(text.length / 1024).toFixed(0)} KB)`);
  for (const [name, needle, chunkLabel] of MARKERS) {
    if (chunkLabel !== label) continue;
    total += 1;
    const found = text.includes(needle);
    console.log(`  ${found ? "✅" : "❌"} ${name}`);
    if (!found) missingTotal += 1;
  }
  console.log("");
}

if (missingTotal > 0) {
  console.error(`❌ ${missingTotal}/${total} 项缺失：打包内容与源码不一致`);
  console.error("   检查 dist/win-unpacked 是否为上一轮残留，或重新 electron-builder --win --dir。");
  process.exitCode = 1;
} else {
  console.log(`✅ ${total}/${total} 项命中：新模型列表 UI 已在最终打包产物中`);
}

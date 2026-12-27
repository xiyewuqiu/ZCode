#!/usr/bin/env node
// 校验现行文档里「要执行的 pnpm 命令」指向的脚本都真实存在。
//
// 背景：2026-12-19 审计发现多处现行文档引用全仓不存在的脚本
// （`test:unit`、`rebuild:native`、`dev:web-remote-control`、
// `provider:config:sync-test` 等）。d7b01e79 删除 share/远程开发脚本、1077fd1c
// 删除会话分享之后，文档里的操作指令没跟着改——agent 或人照着跑必然失败，
// 这比没有文档更糟。
//
// 三个层次的边界：
// 1. 只检查代码块与行内代码里的 pnpm 调用。散文里的 "pnpm scripts"、
//    "pnpm if you are using" 不是命令；权限规则示例 `pnpm run lint:*` 是匹配模式。
// 2. 退役脚本单独登记（RETIRED_SCRIPTS）：它们确实不存在，但出现在
//    「验证记录」段落里属于历史证据，改掉就是伪造。登记后允许出现，
//    同时把替代入口写清楚，供 agent 判断该跑什么。
// 3. 明确标为当前状态的文档（CURRENT_DOCS）不允许引用退役脚本——
//    这类文档说「当前有效实现」却让人跑不存在的命令，是最坏的误导。
//
// 2026-12-21 补充：裸脚本名盲区。
// 原实现只识别 `pnpm <name>` / `pnpm run <name>` 前缀，文档里直接写
// `` `test:xxx` `` 完全漏检：docs/testing/unit-test-quality.md 一度同时引用
// `test:auto-update-source-security`、`test:project-token-retry-after`、
// `test:agent-crash-diagnostic`，前两个脚本早已随功能删除，检查器却报「全部可解析」。
//
// 裸名扫描的误报边界（这是本文件最容易腐化的地方，改之前先看这里）：
// - 只认命名空间前缀白名单（BARE_SCRIPT_PREFIXES）里的名字，且必须至少两段。
//   这样 `file:line`、`http://x`、`user:pass`、`foo:bar`、`注意:事项` 天然不触发。
// - 只扫行内代码（反引号跨度），不扫围栏代码块：YAML/JSON 里的 `test:` 一类键名
//   不是命令，扫进来只会制造噪声。
// - 默认只把 CURRENT_DOCS 里的未知裸名算作失败。其他文档的未知裸名在 --all-bare 下
//   也算失败；其中已登记的退役裸名仍只提示。
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

/** pnpm 自身子命令与可直接执行的二进制，不是仓库脚本。 */
const PNPM_SUBCOMMANDS = new Set([
  "add", "audit", "bin", "config", "create", "dedupe", "deploy", "dlx", "doctor",
  "env", "exec", "fetch", "import", "init", "install", "licenses", "link", "list",
  "outdated", "pack", "patch", "prune", "publish", "rebuild", "remove", "root",
  "server", "setup", "store", "unlink", "update", "why", "workspace",
  // pnpm 可以直接跑依赖 bin：`pnpm vitest run ...`、`pnpm tsc -b`。
  "vitest", "tsc", "tsx", "oxlint", "oxfmt", "knip",
]);

/** pnpm 选项中会吃掉下一个 token 的参数。 */
const PNPM_OPTIONS_WITH_VALUE = new Set([
  "--filter",
  "--dir",
  "--workspace-concurrency",
  "--child-concurrency",
  "--reporter",
  "--config",
  "--aggregate-output",
  "--virtual-store-dir",
  "--store-dir",
  "-C",
]);

/**
 * 从 `pnpm` 后面的 token 中取真正的脚本/子命令。
 *
 * 文档里的 `pnpm --filter <包> build`、`pnpm --dir <目录> exec ...` 不能把
 * `--filter` / `--dir` 当成脚本名；旧解析器直接跳过整行，反而让后面的错误命令漏检。
 */
export function parsePnpmScriptName(afterPnpm) {
  const tokens = afterPnpm.trim().split(/\s+/u).filter(Boolean);
  let index = 0;
  while (index < tokens.length && tokens[index].startsWith("-")) {
    const option = tokens[index];
    if (option === "--") {
      index += 1;
      break;
    }
    if (!option.includes("=") && PNPM_OPTIONS_WITH_VALUE.has(option)) index += 1;
    index += 1;
  }
  if (tokens[index] === "run") index += 1;
  const command = tokens[index];
  return command && /^[a-z][\w:-]*$/u.test(command) ? command : null;
}

/**
 * 已退役脚本及其现行替代入口。
 *
 * 出现这些名字不是错误——验证记录里必须保留当时的命令。但如果一份文档
 * 声明自己是「当前状态」还引用它们，就是在骗读者。新增条目时写清替代入口，
 * agent 才知道该跑什么。
 */
export const RETIRED_SCRIPTS = new Map([
  ["test:unit", "pnpm test:engineering（工程 Vitest 全量）/ pnpm test:cli（CLI 全量）"],
  // 修复原因（2026-12-27）：解析只返回脚本名，带参数的独立登记无法命中。--files 接受路径列表而非清单文件。
  [
    "test:unit:affected",
    "推送范围：pnpm test:engineering:affected --scope push；指定改动文件：pnpm test:engineering:affected --files <路径...>（先展开旧清单）",
  ],
  // 修复原因（2026-12-27）：包命令先于归并器和字段合同删除，残留回放夹具不能替代审计。
  [
    "e2e:telemetry:fields",
    "@zcode/desktop 埋点字段审计命令随 d7b01e79 删除，归并器与字段合同分别随 5e226d56、8bb47222 删除，无替代入口",
  ],
  ["build:cua-helper", "Computer Use 已下线，packages/zcode-cua 为 placeholder 包，无 Helper 构建"],
  ["build:cua-helper:dev", "同上，无 Helper 构建"],
  ["rebuild:native", "packages/zcode-cua 不再编译 native addon"],
  ["smoke:windows:frame-composite", "Computer Use 已下线，packages/zcode-cua 为 placeholder 包，无 Windows frame composite smoke"],
  ["dev:web-remote-control", "web-remote-control 包已移除，无替代入口"],
  ["dev:web-share:mock", "会话分享已移除（1077fd1c），无替代入口"],
  ["dev:web-share:test", "会话分享已移除（1077fd1c），无替代入口"],
  ["build:web-share", "会话分享已移除（1077fd1c），无替代入口"],
  ["build:web-remote-control:test", "web-remote-control 包已移除，无替代入口"],
  ["docker:build:web-app", "Web App Docker 镜像方案已移除，无替代入口"],
  ["docker:run:web-app", "Web App Docker 镜像方案已移除，无替代入口"],
  ["doctor:macos-release", "该 macOS 发布诊断脚本未在当前仓库提供"],
  ["provider:config:sync-test", "生产与测试配置是两个独立源文件，不存在派生脚本"],
  ["provider:config:check-test", "生产与测试配置是两个独立源文件，不存在派生脚本"],
  ["dev:relay", "web-remote-control 仓库内 relay 已移除，无替代入口"],
  ["smoke:windows:pointer", "CUA Windows smoke 已随 Computer Use 下线"],
  ["smoke:windows:clipboard", "CUA Windows smoke 已随 Computer Use 下线"],
  ["smoke:windows:screen-capture", "CUA Windows smoke 已随 Computer Use 下线"],
  ["smoke:windows:tool-surface", "CUA Windows smoke 已随 Computer Use 下线"],
  // 2026-12-21 补登：裸名扫描上线时才发现这两个引用长期未被防护。
  // auto-update-source-security-smoke.mjs 随 54939391（改用 Inno Setup、删除 macOS 打包）
  // 一并删除；project-token-retry-after-smoke.mjs 随 e34422e4（accountProjectTokenClient 移除）
  // 删除。两条链路都没有替代入口，恢复需要先恢复被测实现。
  ["test:auto-update-source-security", "回归脚本已随 54939391 删除，无替代入口（恢复需先恢复 smoke 脚本）"],
  ["test:project-token-retry-after", "回归脚本已随 e34422e4 删除，无替代入口（恢复需先恢复 token 客户端）"],
  // desktop 包内的 smoke 变体也一并登记，避免文档改写成 --filter 形式后再次漏检。
  ["test:auto-update-source-security-smoke", "同上，脚本已随 54939391 删除"],
  ["test:auto-update-rollback-pending-smoke", "当前树未提供回滚 pending smoke 脚本，无替代入口（2026-12-27 核对）"],
  ["bump:producer", "CUA producer pin 更新脚本未在当前仓库提供，无替代入口（2026-12-27 核对）"],
]);

/**
 * 裸脚本名允许的前缀白名单。
 *
 * 只认这些前缀是为了把 `file:line`、`http://`、`user:pass`、`foo:bar` 这类
 * 「看起来像 name:name」的普通文本挡在门外。新增脚本命名空间时同步加到这里，
 * 否则新命名空间的裸引用仍然漏检。
 */
export const BARE_SCRIPT_PREFIXES = [
  "test", "build", "lint", "check", "verify", "dev", "prepare", "docs",
  "release", "architecture", "provider", "audit", "db", "bundle", "ci", "dep",
  "fmt", "knip", "pack",
];

/** 形如 `test:engineering:affected` 的裸脚本体，且前缀在白名单内。 */
export function isBareScriptName(raw) {
  const match = /^([a-z][a-z0-9-]*)((?::[a-z0-9][a-z0-9-]*)+)$/u.exec(raw);
  if (!match) return false;
  return BARE_SCRIPT_PREFIXES.includes(match[1]);
}

/**
 * 历史记录与第三方 vendored 文档：整份跳过。
 * 新增例外必须写清理由，不能用目录通配把检查掏空。
 */
export const EXCLUDED_PREFIXES = [
  // 历史计划与重构记录，记录的是当时的命令。
  "docs/plans/",
  "docs/v4-refactor/",
  "docs/superpowers/",
  "docs/working-memory/",
  "docs/issues/",
  // 第三方 vendored 文档：knip 文档站、Electron 官方文档、
  // Vercel react-best-practices skill、design-plugin 的第三方设计系统资源。
  // 它们描述的是上游工具自己的命令，不属于本仓库脚本体系。
  "docs/knip/",
  "docs/electron/",
  ".agents/skills/react-best-practices/",
  "apps/zcode-cli/.agents/skills/vercel-react-best-practices/",
  "apps/zcode-cli/packages/design-plugin/skills/design/design-resources/",
];

/**
 * 声明为「当前有效」的文档：不允许引用退役脚本，也不允许裸引不存在的脚本。
 * 这些文档是 agent 的行为依据，写着已删除的命令等于给出错误前提。
 */
export const CURRENT_DOCS = [
  "AGENTS.md",
  "apps/zcode-cli/AGENTS.md",
  "docs/ci/verify-gate.md",
  "docs/testing/pre-push-hook.md",
  "docs/testing/unit-test-quality.md",
  "docs/testing/react-hooks-lint.md",
  "docs/builtin-provider-maintenance/validation.md",
  "docs/builtin-provider-config-build-environments.md",
  "docs/builtin-provider-maintenance/configuration.md",
  "docs/builtin-provider-maintenance/workflow.md",
  "docs/builtin-provider-maintenance/current-state.md",
  // 2026-12-21 移除：docs/cua/windows-source-development.md 与
  // docs/cua-permission-broker/local-dev-helper-runbook.md 首页已用 ⛔ 自我声明
  // 「不可执行、仅作历史记录」，按 AGENTS.md「已移除功能的 spec 用 ⛔ 标明身份」，
  // 它们不再是当前状态文档；继续留在 CURRENT_DOCS 会与自身声明矛盾，
  // 并且会把「本文引用的命令不存在」这句免责声明当成违规引用。
  "docs/cua-permission-broker/cua-helper-installation.md",
  "docs/web-app-docker-image.md",
  "docs/conversation-share-v1.md",
  "docs/web-remote-control/web-remote-control-architecture.md",
  "docs/web-remote-control/web-remote-login.md",
  "docs/desktop/macos-dmg-signing-notarization.md",
  "docs/highspeed/highspeed-access-mode-migration.md",
  "docs/provider-mimo-templates.md",
];

const SCAN_ROOTS = ["docs", ".agents", "apps/zcode-cli"];
// 根 README 也是仓库入口，不能因为不在 SCAN_ROOTS 下就跳过命令校验。
export const EXTRA_FILES = ["AGENTS.md", "CONTEXT.md", "DESIGN.md", "README.md", "README.en.md"];
const SKIP_DIRECTORIES = new Set(["node_modules", ".git", "dist", ".turbo", "build"]);

/** 递归列出 Markdown 文件。 */
export async function listMarkdownFiles(directory, root = REPO_ROOT) {
  const entries = await readdir(join(root, directory), { withFileTypes: true }).catch(() => []);
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const path = `${directory}/${entry.name}`.replaceAll("\\", "/");
      if (SKIP_DIRECTORIES.has(entry.name)) return [];
      if (EXCLUDED_PREFIXES.some((prefix) => path.startsWith(prefix))) return [];
      if (entry.isDirectory()) return listMarkdownFiles(path, root);
      return entry.name.endsWith(".md") ? [path] : [];
    }),
  );
  return nested.flat();
}

/** 收集全仓所有包声明的脚本名。 */
export async function collectScriptNames(root = REPO_ROOT) {
  const names = new Set();
  const manifests = ["package.json", ...(await findWorkspaceManifests(root))];
  for (const manifest of manifests) {
    try {
      const parsed = JSON.parse(await readFile(join(root, manifest), "utf8"));
      for (const name of Object.keys(parsed.scripts ?? {})) names.add(name);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
  }
  return names;
}

/** 按 pnpm-workspace.yaml 的通配找子包 manifest。 */
async function findWorkspaceManifests(root) {
  const { glob } = await import("node:fs/promises");
  const patterns = [
    "packages/*/package.json",
    "apps/*/package.json",
    "apps/zcode-cli/packages/*/package.json",
    "apps/zcode-cli/tools/*/package.json",
  ];
  const found = new Set();
  for (const pattern of patterns) {
    for await (const entry of glob(pattern, { cwd: root })) {
      if (entry.includes("node_modules")) continue;
      found.add(entry.replaceAll("\\", "/"));
    }
  }
  return [...found];
}

/** 提取所有「可能被执行」的片段：围栏代码块 + 行内代码。 */
export function extractCommandSegments(text) {
  const segments = [];
  for (const match of text.matchAll(/```[^\n]*\n([\s\S]*?)```/gu)) segments.push(match[1]);
  for (const match of text.matchAll(/(?<!`)`([^`\n]+)`(?!`)/gu)) segments.push(match[1]);
  return segments;
}

/**
 * 只提取行内代码（反引号跨度）。
 *
 * 裸脚本名不看围栏代码块：YAML/JSON 里的 `test:`、`build:` 键名不是命令，
 * 把它们当脚本引用会让检查器噪声爆炸，最后被人整体关掉。
 */
export function extractInlineCode(text) {
  return [...text.matchAll(/(?<!`)`([^`\n]+)`(?!`)/gu)].map((match) => match[1]);
}

/** 占位符而非真实脚本名：`<script>`、`…`、`xxx`、`lint:*` 这类写法。 */
function isPlaceholder(raw, segmentAfter) {
  // `pnpm run <script>`：尖括号占位符，紧跟的名字就是占位符本体。
  if (segmentAfter.trimStart().startsWith("<")) return true;
  // 规则模式与空名：`lint:*`、`lint:`
  if (/[:*]$/u.test(raw)) return true;
  // 通用占位符：说「某个脚本」而不是具体脚本名。
  return /^(?:script|scripts|name|cmd|command|xxx|foo|bar|your-script)$/u.test(raw);
}

/**
 * 找出文档里引用的脚本名及其分类。
 * - missing / retired 分别是 `pnpm ...` 引用的未知脚本和已登记退役脚本；
 * - bareMissing / bareRetired 对应行内代码中没有 pnpm 前缀的裸脚本名。
 */
export function analyzeDocument(text, scriptNames, options = {}) {
  const subcommands = options.pnpmSubcommands ?? PNPM_SUBCOMMANDS;
  const retired = options.retiredScripts ?? RETIRED_SCRIPTS;
  const missing = new Set();
  const usedRetired = new Set();
  const bareMissing = new Set();
  const bareRetired = new Set();

  for (const segment of extractCommandSegments(text)) {
    // 按行解析，保留同一代码块中多个 pnpm 调用的边界。
    for (const line of segment.split(/\r?\n/u)) {
      for (const match of line.matchAll(/\bpnpm\b([^\n;&|]*)/gu)) {
        const raw = parsePnpmScriptName(match[1]);
        if (!raw || isPlaceholder(raw, match[1])) continue;
        if (subcommands.has(raw)) continue;
        if (scriptNames.has(raw)) continue;
        if (retired.has(raw)) usedRetired.add(raw);
        else missing.add(raw);
      }
    }
  }

  // 裸名：整段行内代码就是一个脚本名，才算引用。带空格的（`pnpm run x`、
  // `test a b`）已经由上面的 pnpm 分支处理，这里不重复计。
  for (const segment of extractInlineCode(text)) {
    const raw = segment.trim();
    if (!isBareScriptName(raw)) continue;
    if (scriptNames.has(raw)) continue;
    if (retired.has(raw)) bareRetired.add(raw);
    else bareMissing.add(raw);
  }

  return {
    missing: [...missing],
    retired: [...usedRetired],
    bareMissing: [...bareMissing],
    bareRetired: [...bareRetired],
  };
}

/**
 * 「墓碑区」里出现的脚本名：明确标为已删除/已退役的段落，属于历史说明，不是命令。
 *
 * 为什么需要这层：AGENTS.md 要求「已移除功能的 spec 用 ⛔ 标明身份」，退役命令要登记替代入口。
 * 一份当前文档想老老实实写「某某脚本已随 xxx 删除」，就会被本检查器判违规——
 * 于是作者只剩两条路：把真相反着写，或者用不加反引号的方式绕过去。两条都比误报更糟。
 * 判据很窄：只有同一段落里带 ⛔ / 已删除 / 已退役 标记的脚本名才豁免；
 * 段落以空行、新列表项或新标题结束，标记不会外溢到下一段。
 */
export function collectTombstonedScriptNames(text) {
  const names = new Set();
  let inTombstone = false;
  for (const line of text.split("\n")) {
    const startsBlock = /^\s*(?:[-*+]\s|#{1,6}\s)/u.test(line) || line.trim() === "";
    if (startsBlock) inTombstone = false;
    if (!inTombstone && /⛔|已删除|已退役|已下线|已移除/u.test(line)) inTombstone = true;
    if (!inTombstone) continue;
    for (const match of line.matchAll(/(?<!`)`([^`\n]+)`(?!`)/gu)) {
      const raw = match[1].trim();
      if (/^[a-z][a-z0-9-]*(?::[a-z0-9][a-z0-9-]*)+$/u.test(raw)) names.add(raw);
    }
    for (const match of line.matchAll(/\bpnpm(?:\s+run)?\s+([a-z][\w:-]*)/gu)) names.add(match[1]);
  }
  return names;
}

async function main() {
  const reportAllBare = process.argv.includes("--all-bare");
  const scriptNames = await collectScriptNames();
  const files = [...(await Promise.all(SCAN_ROOTS.map((dir) => listMarkdownFiles(dir)))).flat()];
  for (const extra of EXTRA_FILES) {
    try {
      await readFile(join(REPO_ROOT, extra), "utf8");
      files.push(extra);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  const currentDocs = new Set(CURRENT_DOCS);
  const missingFindings = [];
  const retiredFindings = [];
  const bareFindings = [];
  const bareAdvisory = [];

  for (const file of files) {
    const text = await readFile(join(REPO_ROOT, file), "utf8");
    const tombstoned = collectTombstonedScriptNames(text);
    const { missing, retired, bareMissing, bareRetired } = analyzeDocument(text, scriptNames);
    // 墓碑段落里的名字是「说明它已不存在」，不是让人照着跑。
    const keep = (name) => !tombstoned.has(name);
    for (const script of missing) if (keep(script)) missingFindings.push(`${file}: "${script}" 既不是现有脚本也不是已登记退役项`);
    // 只有声明「当前有效」的文档禁止引用退役脚本；验证记录保留当时写法。
    const isCurrent = currentDocs.has(file);
    if (isCurrent) {
      for (const script of retired)
        if (keep(script))
          retiredFindings.push(
            `${file}: 声明为当前文档却引用退役脚本 "${script}"，现行入口：${RETIRED_SCRIPTS.get(script)}`,
          );
      for (const script of bareRetired)
        if (keep(script))
          retiredFindings.push(
            `${file}: 声明为当前文档却裸引退役脚本 "${script}"，现行入口：${RETIRED_SCRIPTS.get(script)}`,
          );
      for (const script of bareMissing)
        if (keep(script))
          bareFindings.push(`${file}: 裸引脚本 "${script}" 不在任何 package.json 的 scripts 里`);
    } else if (reportAllBare) {
      for (const script of bareMissing) bareFindings.push(`${file}: 裸引脚本 "${script}" 不在任何 package.json 的 scripts 里`);
      for (const script of bareRetired) bareAdvisory.push(`${file}: 裸引退役脚本 "${script}"`);
    } else {
      for (const script of [...bareMissing, ...bareRetired]) bareAdvisory.push(`${file}: ${script}`);
    }
  }

  const findings = [...missingFindings, ...retiredFindings, ...bareFindings];
  if (findings.length > 0) {
    console.error(`✗ 文档脚本引用问题（${findings.length} 处）：\n`);
    for (const finding of findings) console.error(`  - ${finding}`);
    console.error(
      [
        "",
        "处理方式：",
        "  - 拼错或已删除的脚本：改文档，或删掉对应操作指令。",
        "  - 确实退役但出现在验证记录里：加进 scripts/check-doc-scripts.mjs 的 RETIRED_SCRIPTS。",
        "  - 声明为当前有效的文档（CURRENT_DOCS）：必须改成现行入口，不能只登记。",
        "  - 其他文档中的未知裸脚本名默认仅提示；--all-bare 将其视为错误，已登记退役项仍只提示。",
      ].join("\n"),
    );
    return 1;
  }
  // 修复原因（2026-12-27）：扫描也包含历史文档，存在非阻断提示时不能声称所有命令都可解析。
  console.log(`✓ 已检查 ${files.length} 份文档的脚本引用，未发现阻断项。`);
  if (bareAdvisory.length > 0) {
    console.log(
      `  · 另有 ${bareAdvisory.length} 处非阻断裸脚本名提示。${reportAllBare ? "" : "使用 --all-bare 严格检查未知裸名。"}`,
    );
    if (reportAllBare) for (const line of bareAdvisory) console.log(`    - ${line}`);
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exit(await main());
}

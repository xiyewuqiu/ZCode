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

/**
 * 已退役脚本及其现行替代入口。
 *
 * 出现这些名字不是错误——验证记录里必须保留当时的命令。但如果一份文档
 * 声明自己是「当前状态」还引用它们，就是在骗读者。新增条目时写清替代入口，
 * agent 才知道该跑什么。
 */
export const RETIRED_SCRIPTS = new Map([
  ["test:unit", "pnpm test:engineering（工程 Vitest 全量）/ pnpm test:cli（CLI 全量）"],
  ["test:unit:affected", "pnpm test:engineering:affected --scope push"],
  ["test:unit:affected --files-manifest", "pnpm test:engineering:affected --files <路径>"],
  ["build:cua-helper", "Computer Use 已下线，packages/zcode-cua 为 placeholder 包，无 Helper 构建"],
  ["build:cua-helper:dev", "同上，无 Helper 构建"],
  ["rebuild:native", "packages/zcode-cua 不再编译 native addon"],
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
]);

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
 * 声明为「当前有效」的文档：不允许引用退役脚本。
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
  "docs/cua/windows-source-development.md",
  "docs/cua/producer/local-dev-helper-runbook.md",
  "docs/cua-permission-broker/cua-helper-installation.md",
  "docs/cua-permission-broker/local-dev-helper-runbook.md",
  "docs/web-app-docker-image.md",
  "docs/conversation-share-v1.md",
  "docs/web-remote-control/web-remote-control-architecture.md",
  "docs/web-remote-control/web-remote-login.md",
  "docs/desktop/macos-dmg-signing-notarization.md",
  "docs/highspeed/highspeed-access-mode-migration.md",
  "docs/provider-mimo-templates.md",
];

const SCAN_ROOTS = ["docs", ".agents", "apps/zcode-cli"];
const EXTRA_FILES = ["AGENTS.md", "CONTEXT.md", "DESIGN.md"];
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
    "apps/zcode-cli/package.json",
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
 * 返回 { missing, retired }：missing 是完全没登记的错名，retired 是已登记退役脚本。
 */
export function analyzeDocument(text, scriptNames, options = {}) {
  const subcommands = options.pnpmSubcommands ?? PNPM_SUBCOMMANDS;
  const retired = options.retiredScripts ?? RETIRED_SCRIPTS;
  const missing = new Set();
  const usedRetired = new Set();

  for (const segment of extractCommandSegments(text)) {
    for (const match of segment.matchAll(/\bpnpm(?:\s+run)?\s+([a-z][\w:-]*)(.*)/gu)) {
      const raw = match[1];
      const rest = match[2] ?? "";
      if (isPlaceholder(raw, rest)) continue;
      if (subcommands.has(raw)) continue;
      if (scriptNames.has(raw)) continue;
      if (retired.has(raw)) usedRetired.add(raw);
      else missing.add(raw);
    }
  }
  return { missing: [...missing], retired: [...usedRetired] };
}

/** 兼容旧调用点：只返回完全未登记的脚本名。 */
export function findMissingScripts(text, scriptNames, options = {}) {
  return analyzeDocument(text, scriptNames, options).missing;
}

async function main() {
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

  for (const file of files) {
    const text = await readFile(join(REPO_ROOT, file), "utf8");
    const { missing, retired } = analyzeDocument(text, scriptNames);
    for (const script of missing) missingFindings.push(`${file}: "${script}" 既不是现有脚本也不是已登记退役项`);
    // 只有声明「当前有效」的文档禁止引用退役脚本；验证记录保留当时写法。
    if (currentDocs.has(file))
      for (const script of retired)
        retiredFindings.push(
          `${file}: 声明为当前文档却引用退役脚本 "${script}"，现行入口：${RETIRED_SCRIPTS.get(script)}`,
        );
  }

  const findings = [...missingFindings, ...retiredFindings];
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
      ].join("\n"),
    );
    return 1;
  }
  console.log(`✓ ${files.length} 份现行文档的 pnpm 命令全部可解析。`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exit(await main());
}

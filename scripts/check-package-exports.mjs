#!/usr/bin/env node
/**
 * 校验每个 workspace 包 `package.json` 的 `exports` 指向的真实文件都存在。
 *
 * 背景：删除功能时常常只删源码、漏改 `package.json` 的 exports 映射。
 * 例如 conversation-share-readonly / oauth-provider-icon 的文件在
 * 1077fd1c、ae4b9870 已被删除，但 exports 一直指向不存在的路径，
 * 任何下游 import 都会在模块解析阶段失败。
 *
 * knip 能顺带发现这类问题，但它的 unresolved 报告同时包含 Vite
 * `page.evaluate` 里的浏览器绝对路径（/packages/ui/src/...），那不是
 * Node 侧可解析路径，属于误报。所以这里只做一件事：exports 映射必须
 * 落到真实文件，既快又零误报，适合进 pre-push。
 */
import { readFile, access } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** pnpm workspace 通配符覆盖的包目录。 */
const PACKAGE_PATTERNS = [
  "packages/*/package.json",
  "apps/*/package.json",
  "apps/zcode-cli/packages/*/package.json",
];

export async function discoverPackages(root) {
  const { glob } = await import("node:fs/promises");
  const found = new Set();
  for (const pattern of PACKAGE_PATTERNS) {
    for await (const entry of glob(pattern, { cwd: root })) {
      // node_modules 里的嵌套包不属于本仓库源码。
      if (entry.includes("node_modules")) continue;
      found.add(entry.replace(/\\/g, "/"));
    }
  }
  return [...found].sort();
}

/** 收集一个 exports 字段里所有指向文件的路径（字符串值、数组与条件对象都算）。 */
export function collectExportTargets(value, out = []) {
  if (typeof value === "string") {
    out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectExportTargets(item, out);
    return out;
  }
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectExportTargets(item, out);
  }
  return out;
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * 检查单个包的 exports 映射。
 *
 * 两条降噪规则都很关键：
 * - 未构建的包没有 dist/，此时 dist/* 缺失是正常状态，不是断链。
 * - 通配符目标（./lib/*.js）只校验前缀目录，不逐文件展开。
 */
export async function checkPackageManifest(packageJsonPath, root) {
  const absolute = join(root, packageJsonPath);
  const failures = [];

  let manifest;
  try {
    manifest = JSON.parse(await readFile(absolute, "utf8"));
  } catch (error) {
    failures.push(`${packageJsonPath}: package.json 不是合法 JSON（${error.message}）`);
    return failures;
  }

  if (!manifest.exports || typeof manifest.exports !== "object") return failures;

  const packageDir = dirname(absolute);

  for (const target of collectExportTargets(manifest.exports)) {
    // 构建产物：仅在对应输出目录已存在时才校验，避免未构建的包被误判为断链。
    // 修复原因：首版只豁免 `dist/`，而 packages/e2e-report 的输出目录是 `dist-node/`。
    // 本地因为构建过而跳过，CI 干净检出时该目录不存在，于是把「尚未构建」误报成
    // 「exports 断链」，门禁在远程恒红。这里按 target 的首段目录判断，兼容任意
    // dist / dist-node / dist-* 产物目录。
    const outputDirectory = /^(?:\.\/)?(dist[\w-]*)\//.exec(target)?.[1];
    if (outputDirectory && !(await exists(join(packageDir, outputDirectory)))) continue;

    const wildcardAt = target.indexOf("*");
    const probe = wildcardAt === -1 ? target : target.slice(0, wildcardAt);
    if (!(await exists(resolve(packageDir, probe)))) {
      failures.push(`${packageJsonPath}: exports 指向不存在的路径 "${target}"`);
    }
  }

  return failures;
}

/** 跑完整个仓库；返回失败清单与包数量。 */
export async function checkPackageExports(root) {
  const packages = await discoverPackages(root);
  const failures = [];
  for (const packageJsonPath of packages) {
    failures.push(...(await checkPackageManifest(packageJsonPath, root)));
  }
  return { packages, failures };
}

async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const { packages, failures } = await checkPackageExports(root);

  if (failures.length > 0) {
    console.error("✗ package exports 存在断链：\n");
    for (const failure of failures) console.error(`  - ${failure}`);
    console.error(`\n共 ${failures.length} 处。删除源文件时必须同步删除或改写对应 exports 映射。`);
    return 1;
  }

  console.log(`✓ package exports 全部可解析（检查 ${packages.length} 个包）`);
  return 0;
}

// 仅在被当作脚本直接执行时跑 main；作为模块被测试 import 时不执行。
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exit(await main());
}

#!/usr/bin/env node
/**
 * 对 UI 浏览器夹具做类型检查，但只在改动触及 UI 包时执行。
 *
 * 背景：packages/ui/tsconfig.json 只 include "src/**"，49 个浏览器夹具在
 * test/browser/manual-review/pending 里，长期不在任何 typecheck / vitest /
 * npm script 的视野内。删功能（conversationShare / offpeak / highspeed /
 * StatusCards）后夹具里指向已删模块的 import 能活整整一年，就是这么烂掉的。
 *
 * 为什么不直接塞进 pnpm typecheck：packages/ui/tsconfig.test.json 是独立
 * `tsc -p`，吃不到 `tsc -b` 的增量缓存，冷跑约 60 秒。pre-push 每次多付一分钟
 * 会把人逼回 --no-verify。所以按改动范围条件触发：只有动了 UI 源码或夹具才跑。
 */
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { git } from "./engineering-tests/process.mjs";
import { resolveScope } from "./engineering-tests/scope.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** 命中这些前缀的改动才需要跑 UI 夹具类型检查。 */
const UI_RELEVANT_PREFIXES = [
  "packages/ui/",
  "packages/shared/",
  "packages/services/",
  "packages/provider/",
];

function isUiRelevant(file) {
  const normalized = file.replace(/\\/g, "/");
  return UI_RELEVANT_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

/** 取当前改动文件清单；任何一步失败都保守地按"需要检查"处理。 */
async function changedFiles(bases) {
  const files = new Set();
  for (const base of bases) {
    // base === true 表示工作区未提交改动。
    const args =
      base === true ? ["diff", "--name-only", "HEAD"] : ["diff", "--name-only", `${base}..HEAD`];
    const output = await git(root, args);
    for (const line of output.toString().split(/\r?\n/u)) {
      if (line.trim()) files.add(line.trim());
    }
  }
  // 未跟踪文件也算改动，避免新夹具绕过检查。
  const untracked = await git(root, ["ls-files", "--others", "--exclude-standard"]);
  for (const line of untracked.toString().split(/\r?\n/u)) {
    if (line.trim()) files.add(line.trim());
  }
  return [...files];
}

function runTypecheck() {
  return new Promise((resolveExit) => {
    // Windows 下 pnpm 是 .cmd，必须走 shell 才能解析；但传参给 shell 会触发
    // Node 的 DEP0190 弃用警告，因此把参数拼进单一命令串而不是走 args 数组。
    const command = "pnpm exec tsc -p packages/ui/tsconfig.test.json --noEmit";
    const child = spawn(command, {
      cwd: root,
      stdio: "inherit",
      shell: true,
    });
    child.on("exit", (code) => resolveExit(code ?? 1));
    child.on("error", () => resolveExit(1));
  });
}

async function main(argv = process.argv.slice(2)) {
  const force = argv.includes("--force");
  const scopeArgs = argv.filter((arg) => arg !== "--force");

  if (!force) {
    let scope;
    try {
      scope = await resolveScope(root, parseScopeArgs(scopeArgs), process.env);
    } catch {
      // 解析不出范围时不要静默跳过；直接跑检查，宁可慢也不漏。
      console.log("[ui-test-typecheck] 无法解析改动范围，直接执行检查");
      return runTypecheck();
    }
    const files = await changedFiles(scope.bases);
    const relevant = files.filter(isUiRelevant);
    if (relevant.length === 0) {
      console.log("[ui-test-typecheck] 改动未触及 UI 包，跳过（用 --force 强制执行）");
      return 0;
    }
    console.log(`[ui-test-typecheck] ${relevant.length} 个 UI 相关改动，执行夹具类型检查`);
  }

  return runTypecheck();
}

/** 只透传 resolveScope 认识的参数，避免把 --force 之类传进去报错。 */
function parseScopeArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--scope") options.scope = argv[++i];
    else if (arg === "--base") options.base = argv[++i];
  }
  return options;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exit(await main());
}

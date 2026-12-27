import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { LOCAL_CHECKS, runLocalChecks } from "../verify-local.mjs";

const root = resolve(import.meta.dirname, "../..");

/** 取一个脚本的全部静态 import / 动态 import / require 说明符。 */
export function collectSpecifiers(source) {
  const specifiers = new Set();
  for (const match of source.matchAll(
    /^\s*(?:import|export)\s[^;]*?from\s+["']([^"']+)["']/gmu,
  ))
    specifiers.add(match[1]);
  for (const match of source.matchAll(/^\s*import\s+["']([^"']+)["']/gmu))
    specifiers.add(match[1]);
  for (const match of source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/gu))
    specifiers.add(match[1]);
  for (const match of source.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/gu))
    specifiers.add(match[1]);
  return [...specifiers];
}

/** 递归读取本地守卫脚本及其相对导入闭包。 */
async function loadClosure(entry, seen = new Map()) {
  const absolute = resolve(root, entry);
  if (seen.has(absolute)) return seen;
  const source = await readFile(absolute, "utf8");
  seen.set(absolute, source);
  for (const specifier of collectSpecifiers(source)) {
    if (!specifier.startsWith(".")) continue;
    // 仓库内脚本都用显式 .mjs/.js 后缀，不需要额外解析扩展名。
    await loadClosure(resolve(dirname(absolute), specifier), seen);
  }
  return seen;
}

test("本地守卫只依赖 node: 内置模块与相对路径", async () => {
  // 守卫通过子进程调用检查脚本，不 import 它们；因此入口和每个检查脚本各自都要校验，
  // 只查 verify-local.mjs 的 import 闭包会漏掉真正干活的脚本。
  const entries = ["scripts/verify-local.mjs", ...LOCAL_CHECKS.map((check) => check.script)];
  const offenders = [];
  let moduleCount = 0;

  for (const entry of entries) {
    const closure = await loadClosure(entry);
    moduleCount += closure.size;
    for (const [file, source] of closure) {
      for (const specifier of collectSpecifiers(source)) {
        const builtin = specifier.startsWith("node:");
        const relative = specifier.startsWith(".");
        if (!builtin && !relative) offenders.push(`${file}: ${specifier}`);
      }
    }
  }

  // 修复原因：本地守卫一旦引入第三方依赖，就等价于要求本地安装 node_modules，
  // 与文档声明的「本地零依赖」冲突，必须在回归里挡住而不是靠评审记得。
  assert.deepEqual(offenders, []);
  assert.ok(moduleCount > entries.length, "检查脚本之间应有相对导入");
});

test("守卫清单覆盖所有本地检查脚本且顺序稳定", () => {
  assert.deepEqual(
    LOCAL_CHECKS.map((check) => check.script),
    [
      "scripts/check-push-worktree.mjs",
      "scripts/check-package-exports.mjs",
      "scripts/check-doc-scripts.mjs",
      "scripts/check-e2e-remote-targets.mjs",
      "scripts/check-stale-doc-phrases.mjs",
      "scripts/check-document-python.mjs",
      "scripts/check-document-libreoffice.mjs",
    ],
  );
  for (const check of LOCAL_CHECKS) assert.ok(check.hint?.length, `${check.name} 缺少修复提示`);
});

test("全部检查通过时返回成功并提示 CI 位置", () => {
  const lines = [];
  const result = runLocalChecks({
    checks: [{ name: "示例", script: "example.mjs", hint: "修它" }],
    spawn: () => ({ status: 0 }),
    out: (line) => lines.push(line),
    err: () => {},
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.failures, []);
  assert.match(lines.join("\n"), /verify-local/u);
  assert.match(lines.join("\n"), /GitHub Actions Verify/u);
  // 修复原因（2026-12-27）：格式检查尚未接入，成功提示不能把它列为 Verify 的任务。
  assert.doesNotMatch(lines.join("\n"), /格式|fmt:check|oxfmt/u);
});

test("任一检查非零退出即整体失败，信号退出也算失败", () => {
  const errors = [];
  const result = runLocalChecks({
    checks: [
      { name: "通过项", script: "ok.mjs", hint: "" },
      { name: "失败项", script: "bad.mjs", hint: "先修 bad" },
      { name: "被杀项", script: "killed.mjs", hint: "" },
    ],
    spawn: (_node, args) => {
      const script = args[0];
      if (script === "bad.mjs") return { status: 1 };
      if (script === "killed.mjs") return { status: null, signal: "SIGTERM" };
      return { status: 0 };
    },
    out: () => {},
    err: (line) => errors.push(line),
  });
  assert.equal(result.ok, false);
  assert.equal(result.failures.length, 2);
  assert.match(errors.join("\n"), /失败项/u);
  assert.match(errors.join("\n"), /先修 bad/u);
  // signal 退出没有 status，不能被当作 0 通过。
  assert.match(errors.join("\n"), /signal SIGTERM/u);
});

test("子进程无法启动时记录错误而不是静默通过", () => {
  const result = runLocalChecks({
    checks: [{ name: "缺失 node", script: "missing.mjs", hint: "" }],
    spawn: () => ({ error: new Error("spawn ENOENT") }),
    out: () => {},
    err: () => {},
  });
  assert.equal(result.ok, false);
  assert.match(result.failures[0].detail, /ENOENT/u);
});

test("守卫清单里的每个脚本都在仓库中存在且已写入推送说明", async () => {
  const guide = await readFile(join(root, "docs/testing/pre-push-hook.md"), "utf8");
  // 清单写错脚本名时，pre-push 会以 MODULE_NOT_FOUND 失败，信息量极低；
  // 这里提前在回归里点名缺哪个文件。
  for (const check of LOCAL_CHECKS) {
    await assert.doesNotReject(readFile(join(root, check.script), "utf8"), check.script);
    assert.ok(guide.includes(check.script), `推送说明遗漏 ${check.script}`);
  }
});

test("verify:ci 与 Verify 工作流的重活步骤逐条一致", async () => {
  // 修复原因：verify:ci 是「本地复现 CI」的唯一入口。它一旦和工作流漂移，
  // 排查 CI 失败时就会得出错误结论，比没有这个脚本更糟。
  const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  const workflow = parseWorkflow(await readFile(join(root, ".github/workflows/verify.yml"), "utf8"));

  const normalize = (command) =>
    command
      .trim()
      .replace(/^pnpm run /u, "")
      .replace(/^pnpm /u, "");

  const ciSteps = pkg.scripts["verify:ci"].split("&&").map(normalize);
  const workflowSteps = collectWorkflowSteps(workflow);

  assert.deepEqual(ciSteps, workflowSteps);
  // 本地守卫本身不在 verify:ci 里重复跑，它是 pre-push 的入口。
  assert.equal(pkg.scripts["verify:pre-push"], "node scripts/verify-local.mjs");
});

/** 极简 YAML 步骤提取：只取 `- name:` 下的单行 `run:`，足够做命令集合比对。 */
function parseWorkflow(source) {
  const jobs = {};
  let currentJob = null;
  for (const line of source.split(/\r?\n/u)) {
    const jobMatch = /^ {2}([a-zA-Z0-9_-]+):$/u.exec(line);
    if (jobMatch) {
      currentJob = jobMatch[1];
      jobs[currentJob] = [];
      continue;
    }
    if (!currentJob) continue;
    // `run: pnpm ...` 与 `run: |` 多行块都要能识别；多行块首行不是命令，跳过。
    const runMatch = /^\s{4,}-?\s*run:\s*(.+)$/u.exec(line);
    if (runMatch) {
      const command = runMatch[1].trim();
      if (command && !command.startsWith("|") && !command.startsWith(">")) {
        jobs[currentJob].push(command);
      }
    }
  }
  return jobs;
}

function collectWorkflowSteps(jobs) {
  const steps = [];
  for (const commands of Object.values(jobs)) {
    for (const command of commands) {
      // 依赖安装和递归工作区构建是工作流前置，不在 verify:ci 的检查命令比对范围内。
      if (/^pnpm install\b/u.test(command)) continue;
      if (/^pnpm -r --filter/u.test(command)) continue;
      if (/^(set -|git |echo )/u.test(command)) continue;
      steps.push(
        command
          .replace(/^pnpm run /u, "")
          .replace(/^pnpm /u, "")
          .trim(),
      );
    }
  }
  return steps;
}

#!/usr/bin/env node
// 本地零依赖静态守卫。
//
// 职责边界（详见 docs/ci/verify-gate.md）：
// - 本地只做「不需要 node_modules、不构建、不装依赖」的静态一致性检查。
// - 类型检查、Lint、knip、schema、架构检查、工程测试、CLI 测试与工作区构建
//   由 GitHub Actions 的 Verify 工作流承担；格式检查尚未接入。
//
// 为什么不在本地跑重活：
// 1) tsc / oxlint / vitest / knip 都依赖 node_modules；本地跑就等于强制安装依赖，
//    与「本地只做纯代码层面优化」的交付方式冲突。
// 2) pre-push 一旦变慢，作者就会用 --no-verify 绕过，门禁反而形同虚设。
//
// 本脚本引用的每个检查脚本都必须只依赖 node: 内置模块和相对路径，
// scripts/test/verify-local.test.mjs 会递归校验这一点，防止以后被悄悄拽进第三方依赖。
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** 本地守卫清单：顺序固定，执行完所有项后统一报告失败。 */
export const LOCAL_CHECKS = [
  {
    name: "推送工作区",
    script: "scripts/check-push-worktree.mjs",
    // 工作区不干净时后续检查的结论没有意义，先挡住。
    hint: "提交或自行保存已暂存、未暂存与未跟踪改动后再推送",
  },
  {
    name: "包导出映射",
    script: "scripts/check-package-exports.mjs",
    hint: "删除源文件时必须同步删除或改写 package.json 的 exports 映射",
  },
  {
    name: "文档脚本引用",
    script: "scripts/check-doc-scripts.mjs",
    hint: "删除或重命名脚本后同步改文档；退役脚本登记到 RETIRED_SCRIPTS",
  },
  {
    name: "远程目标清单",
    script: "scripts/check-e2e-remote-targets.mjs",
    hint: "运行 node harness/remote/sync-target-specs.mjs 并提交结果",
  },
  {
    name: "过时文档措辞",
    script: "scripts/check-stale-doc-phrases.mjs",
    hint: "把旧说法登记进 scripts/check-stale-doc-phrases.mjs 的 STALE_PHRASES",
  },
  {
    name: "文档 Python 调用",
    script: "scripts/check-document-python.mjs",
    hint: "使用选定的解释器，不直接调用系统 python3 / pip",
  },
  {
    name: "文档 LibreOffice 启动器",
    script: "scripts/check-document-libreoffice.mjs",
    hint: "三份文档插件的 launcher 与 profile 必须与 documents 插件逐字节一致",
  },
];

/**
 * 依次执行本地守卫。
 *
 * 用子进程而不是 import：每个检查脚本都以「直接执行」形态维护自身退出码与输出，
 * 主入口再复制一遍逻辑会形成第二条写入路径。
 */
export function runLocalChecks({
  root = REPO_ROOT,
  checks = LOCAL_CHECKS,
  spawn = spawnSync,
  node = process.execPath,
  out = console.log,
  err = console.error,
} = {}) {
  const failures = [];
  for (const check of checks) {
    const result = spawn(node, [check.script], { cwd: root, stdio: "inherit", env: process.env });
    if (result.error) {
      failures.push({ ...check, detail: result.error.message });
      continue;
    }
    // 信号退出（runner 被杀）不能被当成通过。
    if (result.status !== 0) {
      failures.push({ ...check, detail: `退出码 ${result.status ?? `signal ${result.signal}`}` });
    }
  }

  if (failures.length === 0) {
    out(`[verify-local] 本地 ${checks.length} 项零依赖检查通过。`);
    // 修复原因（2026-12-27）：Verify 尚未接入格式检查，不能把未执行的检查列作 CI 任务。
    out(
      "[verify-local] 类型检查 / Lint / knip / schema / 架构 / 工程测试 / CLI 测试 / 构建由 GitHub Actions Verify 执行。",
    );
    out("[verify-local] 查看结果：gh run list --workflow verify.yml --limit 5");
    return { ok: true, failures };
  }

  err(`[verify-local] ${failures.length} 项本地检查失败：`);
  for (const failure of failures) {
    err(`  - ${failure.name}（${failure.script}）：${failure.detail}`);
    if (failure.hint) err(`    ${failure.hint}`);
  }
  err("[verify-local] 本地守卫失败不进入 CI：先修好这些静态一致性问题。");
  return { ok: false, failures };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  process.exit(runLocalChecks().ok ? 0 : 1);
}

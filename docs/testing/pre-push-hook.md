# Pre-push Hook（本地零依赖守卫）

Husky 的 `.husky/pre-push` 使用当前 PATH 中的 Node，转调 `scripts/verify-local.mjs`。
不强制依赖 mise，也不自动安装工具、stash 工作区或跳过失败检查。

**本地不跑类型检查、Lint、测试和构建。** 那些需要 `node_modules` 的重活由
GitHub Actions 的 `Verify` 工作流承担，分工与不变量见 [验证门禁规格](../ci/verify-gate.md)。

```text
Git push ref 输入 → 清理 Git local env → 工作区与推送目标
                                      → 包导出映射 → 文档脚本引用 → 远程目标清单
                                      → 过时文档措辞 → 文档 Python 调用
                                      → 文档 LibreOffice launcher 一致性
                                      → 通过（重活交给 Actions Verify）
```

## 本地检查清单

清单的唯一事实来源是 `scripts/verify-local.mjs` 的 `LOCAL_CHECKS`。当前七项：

| 检查                      | 脚本                                     | 说明                                                                 |
| ------------------------- | ---------------------------------------- | -------------------------------------------------------------------- |
| 推送工作区                | `scripts/check-push-worktree.mjs`        | 已暂存、未暂存、未跟踪改动均阻止 push；忽略 Git 已忽略的文件          |
| 包导出映射                | `scripts/check-package-exports.mjs`      | 删除源文件必须同步删除或改写 `package.json` 的 `exports`              |
| 文档脚本引用              | `scripts/check-doc-scripts.mjs`          | 对照脚本名与退役登记；带包选择器的调用仍须核对目标包                   |
| 远程目标清单              | `scripts/check-e2e-remote-targets.mjs`   | 比较内部队列声明与公开 JSON；私有 harness 缺失时跳过                  |
| 过时文档措辞              | `scripts/check-stale-doc-phrases.mjs`    | 登记已作废说法，扫描 `docs/` 与 `apps/zcode-cli/docs/`                  |
| 文档 Python 调用          | `scripts/check-document-python.mjs`      | 必须使用选定解释器，不直接调用系统 `python3` / `pip`                   |
| 文档 LibreOffice 启动器   | `scripts/check-document-libreoffice.mjs` | 三份文档插件的 launcher 与 profile 必须与 documents 插件逐字节一致     |

- 按清单顺序执行并汇总失败。任一检查非零退出、被信号杀死或无法启动都阻止 push。
- hook 每个非删除目标先解析为 commit，再与当前 HEAD 比较；附注标签可以指向 HEAD；
  删除 ref 可通过目标检查，多 ref 逐项校验。
- Git local env 必须先清理，避免检查脚本里的临时 Git 仓库误操作当前仓库。
- 工作区检查也可独立执行：`node scripts/check-push-worktree.mjs`。
- 过时文档措辞检查：规则改了以后，旧说法常留在复述这条规则的其他文档里。脚本登记
  已作废的说法，出现即失败并指向现行规则；`docs/plans/`、`docs/v4-refactor/` 是历史记录，
  不检查。改规则时把旧说法加进登记表。
- 远程目标清单检查不依赖 affected 的 import 图，有队列时清单缺失、损坏或漂移均阻止 push，
  且检查不改写文件。

## 零依赖约束

本地守卫的每个脚本都**只能** import `node:` 内置模块和仓库内相对路径。
`scripts/test/verify-local.test.mjs` 递归校验该 import 闭包，引入第三方依赖会让 CI 失败。

这条约束是硬的：本地守卫一旦依赖 `node_modules`，就等于要求每次会话先安装完整依赖树，
与 [验证门禁规格](../ci/verify-gate.md) 声明的分工冲突。

## 测试边界

App 单测已按 [测试规格](unit-test-quality.md) 退役；不再提供根 test、test:unit、
test:unit:affected、test:coverage 或 lint-staged 测试入口。

需要排查 CI 失败时，`pnpm verify:ci` 串联检查命令，不包含工作流的安装、基线解析和递归工作区构建。
所需前提见[验证门禁规格](../ci/verify-gate.md#actions-入口)。下列是各项独立入口，不是本地守卫的执行清单。

- 工程 Vitest：`pnpm test:engineering <文件>`，精确清单见 `scripts/engineering-test-files.json`。
- 工程增量：`pnpm test:engineering:affected --base <任务起点>`；`--dry-run` 可预览官方依赖图选中清单。
  仅选择 engineering 项目，CLI/CUA 仍走独立入口。
  全量选择按既有规则报告跳过，不把跳过当通过；显式全量使用 `pnpm test:engineering`。
- 工程执行工具回归：`pnpm test:engineering-tools`。
- 架构及推送工具：`pnpm test:architecture`；schema：`pnpm db:schema:check`。
- 本地守卫回归：`pnpm test:verify-local`。
- CUA 占位包没有 `test` 脚本，使用根 Vitest 已注册的 `pnpm exec vitest run --project cua-placeholder`。
  Agent CLI 全量入口为 `pnpm test:cli`，具体规则见 `apps/zcode-cli/AGENTS.md`。
- 桌面与浏览器验收保留既有入口及生命周期，不由工程检查代替。

工程 Vitest 使用独立进程串行执行真实 IO 测试，避免并发 Git、构建和原生模块互相干扰。
未执行、零收集、平台跳过或环境失败均不代表测试通过。日常只运行受影响工程测试，不默认全量。

## 查看远程结论

```sh
gh run list --workflow verify.yml --limit 5
gh run view <run-id> --log-failed
```

本地通过只代表静态一致性没问题。`Verify` 未跑完或未通过时，不能宣称改动已验证。

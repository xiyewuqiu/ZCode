# Pre-commit Quality Gate

## 现状与文档定位

本文原先定义仓库级 Git pre-commit 质量门（`pnpm lint` + `pnpm test`）。
**该 hook 已不存在**：仓库只保留 `.husky/pre-push`，且本地 pre-push 只做零依赖静态守卫。
本文件记录现行约定：提交不触发任何 hook，验证在推送时由本地静态守卫过滤，
重活在 GitHub Actions 的 `Verify` 工作流执行。

权威分工见 [验证门禁规格](../../../../../docs/ci/verify-gate.md)。

## 目标

- 提交路径保持零摩擦：`git commit` 不运行 lint、test、typecheck 或 build。
- 推送前只跑不需要 `node_modules` 的静态一致性检查。
- 类型检查、Lint、测试与构建由 CI 承担，结论以该 run 为准。
- 复用现有 npm scripts，不在 Git hook 中复制规则。

## 非目标

- 不在任何本地 hook 中运行 build、coverage、端到端测试或依赖安装。
- 不以本地通过替代 CI 通过。
- 不绕过用户显式的 Git 操作；维护者仍可用 `--no-verify`，但会让静态守卫失效，
  不是推荐做法。

## 执行契约

| 时机     | 入口                        | 内容                                                         |
| -------- | --------------------------- | ------------------------------------------------------------ |
| commit   | 无 hook                     | 不执行任何检查                                               |
| push     | `.husky/pre-push`           | 转调 `scripts/verify-local.mjs`（零依赖静态检查）            |
| push / PR | `.github/workflows/verify.yml` | 类型检查、Lint、格式、knip、schema、架构、工程测试、CLI 测试 |

推送守卫任一检查返回非零退出码即阻止推送，并输出失败项与修复提示。
守卫不吞掉错误、不改写退出码、不生成额外文件。

## 安装契约

根 `package.json` 的 `prepare` 脚本运行 `husky`，确保依赖安装后 Git hook shims 被初始化。
`prepare` **不构建任何包**；依赖安装没有构建副作用。若确实需要构建产物，显式运行对应
`build:*` 命令，不把它塞回 `prepare`。

Husky 作为根 devDependency 安装，避免各 workspace package 重复声明。

## 跨平台约束

- hook 脚本只清理 Git local env 后转调 Node 脚本，不使用 POSIX 专属管道或路径拼接。
- Git for Windows 通过自带 shell 执行 Husky hook；脚本保持最小化，降低 Windows shell 差异。
- 检查逻辑本身是 Node 脚本，跨平台行为由 Node 标准库保证。

## 错误行为

- 本地静态守卫失败：阻止推送，输出失败项与修复提示。
- 守卫脚本无法启动（Node 缺失、脚本名写错）：按失败处理，不静默通过。
- CI `Verify` 失败：必须修复或明确记录未通过，不得写成通过后合并。

## 测试覆盖

```sh
node scripts/verify-local.mjs                        # 本地守卫本体
node --test scripts/test/verify-local.test.mjs       # 清单、零依赖约束与失败传播
```

CI 中同一回归由 `pnpm run test:verify-local` 执行。

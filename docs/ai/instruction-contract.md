# 指令契约：面向 AI 接管的仓库自证

本仓库的主要维护者是 AI agent。「接管」意味着 agent 只读仓库就能得到正确的行为前提：
该跑什么命令、哪些功能还在、哪些文档已经作废、验证结论以谁为准。

这份文件定义**仓库必须自证什么**，以及哪些检查在持续保证它。
新增或修改指令、脚本、文档结构时先读本文。

## 问题

2026-12-19 的审计发现四类会直接坑死 agent 的问题：

| 问题                                    | 实例                                                                             | 后果                                   |
| --------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------- |
| 文档让人跑不存在的命令                  | `test:unit`、`rebuild:native`、`provider:config:sync-test`、`dev:web-remote-control` | agent 执行即失败，或以为失败是自己的错 |
| 已删除功能仍声称「当前有效实现」        | 会话分享（`1077fd1c`）、Web App Docker 镜像、`web-remote-control` 包             | agent 按文档去实现或修复不存在的东西   |
| 文档描述的脚本文件根本不存在            | `scripts/sync-test-builtin-provider-config.mjs` 及其端点表、数量断言              | agent 找不到文件，卡在搜索上           |
| 验证职责错位                            | 本地 pre-push 跑全套重活，CI 只跑一个测试文件                                     | 本地慢到被 `--no-verify` 绕过          |

前三类的共同点是：**文档写得越肯定，误导越强**。静态措辞检查（`check-stale-doc-phrases`）
只能抓登记过的旧说法，抓不到「命令不存在」。

## 六条不变量

### 1. 命令必须可执行

任何文档的代码块或行内代码里出现 `pnpm <script>`，该脚本必须存在于某个包的
`package.json`。检查器：`scripts/check-doc-scripts.mjs`。

### 2. 退役命令必须登记替代入口

确实退役的脚本登记在 `RETIRED_SCRIPTS`，并写明现行入口。
出现在验证记录里是允许的（改掉等于伪造历史），但：

- 登记项没有替代说明 → 检查失败。
- 声明为「当前有效」的文档（`CURRENT_DOCS`）引用退役脚本 → 检查失败。

### 3. 历史文档必须自报身份

已移除功能的 spec 在标题后第一个块引用里用 `⛔` 标明：功能已移除、移除提交、
相关文件与脚本不存在、本文仅作历史记录。当前实例：

- `docs/conversation-share-v1.md`
- `docs/web-app-docker-image.md`
- `docs/web-remote-control/web-remote-control-minimal-plan.md`
- `docs/cua/windows-source-development.md`
- `docs/cua-permission-broker/local-dev-helper-runbook.md`
- `docs/cua/producer/local-dev-helper-runbook.md`

### 4. 验证结论只有一个来源

重活（类型检查、Lint、测试、构建）由 GitHub Actions 的 `Verify` 工作流执行；
本地只跑零依赖静态守卫。细则见 [验证门禁规格](../ci/verify-gate.md)。
agent 报告验证结果时必须引用 `Verify` 的 run，不能把本地静态通过写成"已测试"。

### 5. 本地守卫必须零依赖

`scripts/verify-local.mjs` 的 `LOCAL_CHECKS` 项只能 import `node:` 内置模块和
仓库内相对路径。回归会递归校验 import 闭包。理由：本地一旦要求安装依赖，
就等于每次会话都要装完整依赖树，且门禁会慢到被绕过。

### 6. 检查器自身要有回归

每个新增的仓库级检查都要有自己的 `scripts/test/*.test.mjs`，并接入
`test:engineering-tools` 或 `test:architecture`。检查器没有回归，就等于
"目前碰巧能跑"，退化时无人发现。

## 现存检查清单

| 检查                        | 脚本                                     | 抓什么                                     |
| --------------------------- | ---------------------------------------- | ------------------------------------------ |
| 文档脚本引用                | `check-doc-scripts.mjs`                  | 不存在的命令、当前文档引用退役脚本         |
| 过时文档措辞                | `check-stale-doc-phrases.mjs`            | 登记过的作废说法                           |
| 包导出映射                  | `check-package-exports.mjs`              | `exports` 指向已删除文件                   |
| 远程目标清单                | `check-e2e-remote-targets.mjs`           | 内部队列与公开 JSON 漂移                   |
| 文档 Python 调用            | `check-document-python.mjs`              | 绕过选定解释器                             |
| 文档 LibreOffice launcher   | `check-document-libreoffice.mjs`         | 三个插件与 documents 插件不一致            |
| 本地守卫一致性              | `scripts/test/verify-local.test.mjs`     | `verify:ci` 与工作流漂移、守卫引入依赖     |
| 指令契约自检                | `scripts/test/check-doc-scripts.test.mjs` | `CURRENT_DOCS` 引用退役脚本                |

## 新增检查的要求

1. 先写 `scripts/test/<name>.test.mjs`，覆盖正例、反例和"检查器自己没退化"。
2. 检查器只用 `node:` 内置模块，除非明确需要 `node_modules`（那样只能进 CI）。
3. 加入 `LOCAL_CHECKS`（零依赖）或 `verify:ci` + `Verify` 工作流（需依赖），两处同步。
4. 在本文件的检查清单表格里登记。

## 反模式

- **用目录通配扩大例外**。`EXCLUDED_PREFIXES` 收到 `docs/` 就等于关掉检查。
  每个例外都要写清是历史记录还是第三方 vendored。
- **在"修正说明"里写出旧命令名**。讨论历史时用描述性文字（"同步脚本"），
  不要写出 `pnpm xxx` —— 检查器会把它当成本文在推荐该命令。
- **把历史验证记录改成现行命令**。那是伪造证据。正确做法是加 `⛔` 标记说明
  功能已移除，正文原样保留。
- **只改文档不改登记表**。删脚本时同步更新 `RETIRED_SCRIPTS`，否则下一个 agent
  又会在别的文档里踩到同一个坑。

## 验收

```sh
node --test scripts/test/check-doc-scripts.test.mjs   # 指令契约自检
node --test scripts/test/verify-local.test.mjs        # 守卫一致性与漂移
pnpm check:doc-scripts                                 # 全仓文档命令
node scripts/verify-local.mjs                          # 本地守卫整体
```

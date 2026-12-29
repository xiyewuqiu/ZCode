# 文档一致性报告（Wave 5 v2，基线 c3c74240）

**基线：`wave5/wave4-baseline` / `c3c74240`（2026-12-29）。** 本报告由 L31 核对根 `README.md` / `README.en.md`、`AGENTS.md`、`CONTEXT.md`、`DESIGN.md`、`docs/specs/*.md`、`docs/specs/README.md`、`docs/ai/instruction-contract.md` 与仓库当前结构、`package.json`、`scripts/`、配置示例及 `docs/reports/` 现有报告的静态一致性。本轮只创建本报告文件；未修改源码、规格、其他报告或 `HANDOFF.md`，未做 Git 写入，未新增功能、协议语义、默认行为或公共导出签名。

## 判定口径

- **已核实（静态）**：以当前 HEAD 的文件内容、`package.json`、`scripts/` 及白名单静态脚本输出为准；行号从 1 起，路径相对仓库根目录。
- **警告**：活跃文档、检查契约或报告口径之间存在可复核的缺口，可能误导读者或让检查覆盖出现盲区。
- **观察**：历史/生成路径、快照计数、格式一致性等低风险差异，不构成运行时缺陷。
- **未验证**：未运行测试、构建、类型检查、lint、knip、freshness、全量 `architecture:check` 或 CI `Verify`；未联网核验外链；报告基线与 CI run 的断言仅做静态文献核对，无法从当前仓库确认其运行事实。

## 汇总

| 维度 | 静态结论 | 主要缺口与风险 |
| --- | --- | --- |
| 根 README 中英同步 | 命令、版本、仓库结构、打包与安装路径基本一致；`pnpm` 引用全部可解析 | 中文版有「远程功能（SSH/WSL/Docker）」和 macOS DMG 安装两段，英文版缺失（警告） |
| AGENTS.md | 命令表全部在根 `package.json` 存在；路径引用与 `docs/ci/verify-gate.md` 验证分工一致 | 未发现阻断项；`check-doc-scripts` 对脚本名并集的语义边界见指令契约 |
| CONTEXT.md | `Recommended` 退役表述与 `recommendedPlugins.json` 当前内容一致；市场 id 与源码一致 | 未发现冲突 |
| DESIGN.md | `styles.css` 与 `docs/dynamic-workflow/presentation.md` 路径存在；105 个设计 token 名均可在 `styles.css` 找到 | 未发现失效引用 |
| docs/specs/ 索引与专题 | 43 个专题文件全部被 `docs/specs/README.md` 链接；目标文档 407 个相对 Markdown 链接及锚点全部可解析 | 索引第 7 行仍写「Wave 4.0 取证口径」；第 11 行 Verify run 无仓库内佐证；8 个附页缺状态行（警告/观察） |
| docs/ai/instruction-contract.md | 六条不变量、检查清单脚本与 `verify:pre-push` 绑定基本可复核 | 2 个声称已 `⛔` 标明的历史文档实际未按约定标记；`CURRENT_DOCS` 仍列入 2 个已 `⛔` 退役文档；陈旧措辞扫描不覆盖根文档（警告） |
| 配置示例 | 根 `.env.example` 与 README 变量名可对应 | `.env.example:12` 仍保留移除功能变量且源码零引用；README 配置表 2 个变量未出现在 `.env.example`（警告/观察） |
| reports 口径 | 各报告均明确自身为静态判定并声明基线 | 死链统计口径与数量互相不可直接比较；基线 SHA、文档计数随报告落盘时间漂移（警告/观察） |

## 清单（相对路径:行 → 类别 → 一致性结论 → 缺口/风险）

| 位置 | 类别 | 一致性结论 | 缺口 / 风险 |
| --- | --- | --- | --- |
| `README.md:76-78`；`README.en.md:75-76` | 中英文同步 / R7 | 中文版有「远程功能（SSH/WSL/Docker）」初始化说明，英文版从 Desktop 直接跳到 Web Development，无对应段落 | 英文读者缺少 mock-cdn 远程资源准备与「本地下载后上传」说明；警告，建议补齐或显式注明仅中文版维护 |
| `README.md:173-177`；`README.en.md:167-169` | 中英文同步 / R7 | 中文版有 macOS DMG 安装及 `xattr` 去隔离说明，英文版 Desktop 打包段在默认输出说明后直接进入 CLI 发行包章节 | 英文版缺失 macOS 本地构建产物安装步骤；警告 |
| `README.md:78`；`.gitignore:14` | 路径引用 / R7 | `packages/desktop/mock-cdn` 是构建/准备步骤生成的忽略目录，干净检出中不存在 | 文档写「开发态资源取自本地 `packages/desktop/mock-cdn`」但未说明该目录由 `prepare:remote-assets` / 构建生成；观察 |
| `README.md:145-152`；`.env.example:1-22` | 配置文档 / R7 | `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 与 `ZCODE_DIST_BASE_URL` 在示例文件中存在；`ZCODE_DATA_BASE_DIR` 与 `ZCODE_SERVER_WORKSPACE` 仅在 README 配置表出现 | README 先引导复制 `.env.example` 再列配置表，两个运行期变量未在示例中留注释说明；观察，补充注释即可 |
| `.env.example:12`；`docs/conversation-share-v1.md:3-8`；`docs/ai/instruction-contract.md:54` | 已退役功能表述 / R7 | 会话分享已由 `1077fd1c` 移除并登记为历史文档，`ZCODE_CONVERSATION_SHARE_WEB_URL` 在 `.env.example` 仍存在，源码检索无引用 | 示例文件保留失效变量，易让读者以为功能仍可配置；警告，建议删除或注明仅历史导入兼容 |
| `AGENTS.md:11-39`；`package.json:7-9,17-31,51-55,61-62,68,71,81-82` | 命令与路径 / R7 | `typecheck`、`lint`、`lint:fix`、`fmt:check`、`dev:desktop`、`dev:web`、`verify:pre-push`、`verify:ci`、`check:doc-scripts`、`architecture:check`、`architecture:context`、`knip`、`dep:refs`、`test:engineering`、`test:engineering:affected` 均存在 | 命令名全部可解析；`dep:refs --list-exports` 参数在 `scripts/dep-refs.mjs:259,306-307` 有实现；未发现缺口 |
| `AGENTS.md:41-48,52,67,74,89-90` | 路径引用 / R7 | `packages/desktop/build/installer.iss`、`docs/ci/verify-gate.md`、`docs/testing/unit-test-quality.md`、`docs/testing/pre-push-hook.md`、`docs/testing/react-hooks-lint.md`、`.agents/skills/architecture-governance/SKILL.md`、`packages/ui/src/logger.ts`、`packages/services/src/logger/serviceLogger.ts`、`packages/shared/src/platform.ts`、`packages/shared/src/zcode-protocol/index.ts` 均存在 | 未发现失效路径；`AGENTS.md:5` 对 `check-doc-scripts` 的概括弱于 `docs/ai/instruction-contract.md:27-33` 的实际按全仓脚本名并集检查语义，阅读时需以下文契约为准 |
| `CONTEXT.md:54-56`；`packages/ui/src/settings/recommendedPlugins.json:2-4`；`packages/shared/src/plugin-marketplaces.ts:10` | 领域词汇与状态 / R7 | `Recommended` 已退役、JSON 只保留 `marketplace` 默认个人市场 id，源码定义 `ZCODE_OFFICIAL_PLUGIN_MARKETPLACE_ID = "zcode-plugins-official"` | 与源码和配置一致，未发现口径冲突 |
| `DESIGN.md:5-8,163,174`；`packages/ui/src/styles.css`；`docs/dynamic-workflow/presentation.md` | 路径与设计 token / R7 | 文档引用的主题文件与工作流展示规格均存在；文档中 105 个 `--color-*`/`--ui-*` 等 token 名均可在 `styles.css` 找到 | 未发现失效设计引用；数值颜色不在文档复制，符合 DESIGN 自述 |
| `docs/specs/README.md:7`；`docs/reports/spec-implementation-review.md:1,3`；`docs/reports/final-delivery.md:18` | 状态与报告口径 / R7 | 索引称「Wave 4.0 取证口径」，但其链接的复核报告标题与基线均为「Wave 5 v2 / `22b206d8`」，终局报告引用同一报告的 90 项静态结论 | 口径名称冲突，读者可能误以为索引仍指向已存档的 Wave 4.0 运行数字；警告，应改为 Wave 5 v2 或注明取证日期 |
| `docs/specs/README.md:11`；`docs/reports/final-delivery.md:84`；`HANDOFF.md:47` | 状态与报告口径 / R7 | 索引引用 Verify `52216797680` 的 CLI 失败基线；终局报告记录最新 run 为 `52330190160`（`headSha=6f23d1fa`，failure），`HANDOFF.md:47` 另记录 `52276208067`；两处均未记录 `52216797680` | 无当前仓库内佐证，属于无法静态核实的旧 run 断言；警告，建议标注历史来源或替换为主控确认的基线记录 |
| `docs/ai/instruction-contract.md:50-61`；`docs/web-remote-control/web-remote-control-minimal-plan.md:1-3`；`docs/cua/producer/local-dev-helper-runbook.md:1-6` | 退役文档身份 / R7 | 契约要求已移除功能 spec 在标题后第一个块引用用 `⛔` 标明，并列出两份文档为「当前实例」；前者块引用只有「已废弃：」，后者完全没有 `⛔` 或历史身份声明 | 检查者若按契约搜寻 `⛔` 会漏掉这两份历史文档；警告，补齐标记或从实例清单移出 |
| `docs/ai/instruction-contract.md:35-42,50-61`；`scripts/check-doc-scripts.mjs:198-199`；`docs/web-app-docker-image.md:3-6`；`docs/conversation-share-v1.md:3-8` | 检查契约 / R7 | 契约将 `CURRENT_DOCS` 定义为「声明为当前有效」的文档、禁止引用退役脚本；`CURRENT_DOCS` 仍列入两份自带 `⛔ 已移除` 头的历史文档 | 当前有效名单与文档自报身份矛盾，削弱「当前态 vs 历史记录」边界；警告，保留检查覆盖时应按契约拆分名单语义 |
| `docs/ai/instruction-contract.md:84-92`；`scripts/check-stale-doc-phrases.mjs:9,44`；`scripts/check-doc-scripts.mjs:207-209,364-365` | 检查覆盖面 / R7 | 文档脚本检查显式纳入根 `README.md`、`README.en.md`、`AGENTS.md`、`CONTEXT.md`、`DESIGN.md`；陈旧措辞扫描只扫描 `docs` 与 `apps/zcode-cli/docs` | 根目录现行说明被陈旧措辞规则漏扫；警告，建议加入根文件列表或写明该限制 |
| `docs/ai/instruction-contract.md:81-92`；`scripts/verify-local.mjs:23-60` | 检查清单 / R7 | 表中 6 个检查脚本及 `scripts/test/verify-local.test.mjs`、`scripts/test/check-doc-scripts.test.mjs` 均存在；`verify:pre-push` 的 `LOCAL_CHECKS` 包含文档脚本检查 | 未发现检查清单断链；`check-doc-scripts` 提示的 71 处非阻断裸脚本名仍存在，属于已知提示而非阻断 |
| `README.md:35-54,62,72-78,85,122-135,163-171,186-195`；`mise.toml:2-3`；`package.json:127-129`；`apps/zcode-cli/packages/cli/package.json:2` | 命令与工具链 / R7 | Node `24.22.3`、pnpm `10.33.2`、默认 `dev:desktop:prod`、`@zcode/cli` 包名、桌面打包参数与 CLI 发行包选项均可由当前文件复核；Web 端口 `5173/3030` 与代理 `/ws`、`/api` 见 `packages/web/vite.config.ts:44-47`、`packages/server/src/entry-http.ts:13-15` | 未发现错误命令或错误包名；`pnpm --filter @zcode/cli... build` 的目标包位于 `apps/zcode-cli/packages/cli`，工作区包含规则见 `pnpm-workspace.yaml` |
| `docs/specs/README.md:1-72` | 索引覆盖 / R7 | 43 个 `docs/specs/*.md` 全部被索引链接；`docs/specs/README.md:15` 的「不存在路径」与 `apps/zcode-cli/docs/design/v2/desktop-agent-evolution.md` 缺失一致，属于有意否定引用 | 未发现索引漏链或失效链接；观察：`agent-team-runtime-settlement.md:1-2`、`local-central-service-lifecycle.md:1-2`、`local-central-service.md:1-2`、`multi-surface-attach.md:1-2`、`multi-surface-status.md:1-2`、`session-resident-attach.md:1-2`、`source-authority-reconnect-delivery.md:1-2`、`source-session-write-ownership.md:1-2` 未提供 `docs/specs/README.md:5` 所述状态标签 |
| `docs/reports/quality-audit.md:20,123,142`；`docs/reports/hygiene-scan.md:20,48`；`docs/reports/final-delivery.md:92` | 报告口径冲突 / R7 | 质量审计称 `docs/` 下 2,272 个 Markdown、5,458 条相对链接、377 个失效（活跃文档 104、真实失效 67）；卫生扫描称 2,525 个非上游 Markdown、4,424 条相对链接、151 个缺失目标/47 文件；终局报告只引用 151/47 | 两份「手工相对链接扫描」的范围、分母和失效口径不同且未互相说明，直接并列会被误读为数字矛盾；警告，终稿应统一范围或注明两种口径的差异 |
| `docs/reports/architecture-audit.md:1,3`；`docs/reports/quality-audit.md:1,3,151-152`；`docs/reports/spec-implementation-review.md:1,3,163-164`；`docs/reports/hygiene-scan.md:1,3,56-57`；`docs/reports/capability-regression.md:1,3,133-134`；`docs/reports/final-delivery.md:3` | 报告基线 / R7 | 各报告基线依次为 `62c23e83`、`62c23e83`、`22b206d8`、`a3b97873`、`a3b97873`、`c3c74240`；当前 HEAD 为 `c3c74240`；文档扫描计数从 1740/2386 递增到 1745/2391 是因为新报告文件本身进入扫描范围 | 报告结论只对其声明基线有效；`spec-implementation-review` 的 `22b206d8` 早于 L25 文档对齐提交 `5192d679`（改动 README/CONTEXT/DESIGN 与 `docs/specs/code-index-v3.md`），终局报告汇总 90/90 时需保留这一基线说明；观察，不构成已确认源码冲突 |

## 白名单静态证据（实际执行）

| 命令 | 真实输出摘要 | 退出码 |
| --- | --- | ---: |
| `node scripts/architecture/architecture-check.mjs check --changed` | `architecture: OK`；`base: merge-base upstream origin/wave5/wave4-baseline`；`violations: 0`；`baseline: 0`；`new: 0` | 0 |
| `node scripts/check-package-exports.mjs` | `✓ package exports 全部可解析（检查 53 个包）` | 0 |
| `node scripts/check-doc-scripts.mjs` | `✓ 已检查 1746 份文档的脚本引用，未发现阻断项。`；另有 71 处非阻断裸脚本名提示 | 0 |
| `node scripts/check-stale-doc-phrases.mjs` | `No stale doc phrases in 2392 files.` | 0 |
| `git diff --check` | 无输出（当前工作树新增的 L31/L32 报告为未跟踪文件，此命令只检查已跟踪 diff 的空白/冲突标记） | 0 |

补充只读核对：用 Node `fs`/路径解析扫描目标文档 407 个相对 Markdown 链接与锚点、`docs/specs/*.md` 全量索引及引用路径 token，未发现新的断链；对 `git ls-files` 外的当前工作树报告计数按实际落盘为 1746 份文档（含本报告与并行 L32 报告）。以上均为静态文本核对，不是测试或运行时验证。

## 建议与边界

1. 高优先补齐 `README.en.md` 的远程初始化与 macOS DMG 安装说明，并修正 `docs/specs/README.md:7,11` 的时代表述与 Verify 基线来源。
2. 对齐 `docs/ai/instruction-contract.md:50-61` 的退役文档标记与 `scripts/check-doc-scripts.mjs:198-199` 的 `CURRENT_DOCS` 语义，并评估把根 `README*.md`、`AGENTS.md`、`CONTEXT.md`、`DESIGN.md` 纳入陈旧措辞扫描。
3. 清理 `.env.example:12` 的移除功能变量（或明确标注历史兼容），在 `docs/reports/` 终稿统一死链统计口径并保留各报告基线说明；为缺少状态行的专题附页补状态或注明附属于主规格。
4. 本报告不改动任何源码、规格、其他报告或 Git 状态；无法从静态仓库核实的 CI run、运行时场景与外部链接均未验证，未将这些项写成通过。`git diff --check` 不覆盖未跟踪新报告，合并由主控统一收口时需按实际暂存内容复核空白与冲突标记。
